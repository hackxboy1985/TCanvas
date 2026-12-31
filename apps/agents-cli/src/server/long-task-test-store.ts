import type { Json, Row, RunStore, Scope } from './long-task-types.js';
import type { Outcome, PendingOutcome } from './long-task-stop.js';
import type { Tracking } from './long-task-operations.js';

const terminal = new Set<Row['status']>(['SUCCESS', 'FAILED', 'CANCELLED']);
const stopping = new Set<Row['status']>(['STOPPING', 'FAILED', 'CANCELLED']);

/** 截止后仅允许已有封单或交付的补偿，复用原有交付号。 */
function canSave(current: Row, previous: Row, next: Row, now: number): boolean {
  const expired = now >= current.deadline;
  const sameDelivery = current.data.deliveryId === next.data.deliveryId;
  if (next.status === 'VERIFYING' && (typeof next.data.deliveryId !== 'string' || !next.data.deliveryId.trim())) return false;
  if (current.status === 'STOPPING') return sameDelivery && (stopping.has(next.status) || next.status === 'VERIFYING');
  if (current.status === 'VERIFYING') {
    return sameDelivery && (!expired || ['VERIFYING', 'STOPPING', 'SUCCESS'].includes(next.status));
  }
  if (expired) return stopping.has(next.status);
  if (current.status === 'RUNNING' && (next.data.stopReason === 'LEASE_EXPIRED' || next.data.checkReason === 'LEASE_EXPIRED') &&
      (previous.leaseUntil !== current.leaseUntil || current.leaseUntil > now || JSON.stringify(previous.tracking) !== JSON.stringify(current.tracking))) return false;
  if (current.status !== 'RUNNING' || next.status === 'STOPPING' || next.status === 'CANCELLED') return true;
  if (current.leaseUntil <= now) return current.inFlight ? ['CHECKING', 'UNKNOWN'].includes(next.status) : next.status === 'READY';
  return !!current.inFlight && (previous.leaseUntil > now || !['READY', 'CHECKING', 'UNKNOWN'].includes(next.status));
}

/** 固定字段顺序，避免分隔符碰撞或调用端字段顺序改变作用域。 */
function key({ providerId, tenantId, runId }: Scope): string {
  return JSON.stringify([providerId, tenantId, runId]);
}

/** 仅用于离线测试。不同节点共享同一个实例，每次读写均隔离快照，检查和写入之间不让出执行权。 */
export class MemoryRunStore implements RunStore {
  private readonly entries = new Map<string, { scope: Scope; row: Row }>();
  private readonly outbox = new Map<string, PendingOutcome & { due: number }>();

  /** 起始时间和推进步长均使用毫秒，不依赖实际时钟。 */
  constructor(private clock = Date.parse('2026-12-24T04:00:00Z')) {}

  /** 推进所有节点共享的模拟时间。 */
  advance(ms: number): void {
    if (ms < 0 || !Number.isSafeInteger(ms)) throw new RangeError('INVALID_CLOCK_STEP');
    this.clock += ms;
  }

  /** 所有分桶读取同一时刻。 */
  async now(_scope: Scope): Promise<number> {
    return this.clock;
  }

  /** 返回独立快照，防止修改未提交数据。 */
  async load(scope: Scope): Promise<Row | null> {
    return structuredClone(this.entries.get(key(scope))?.row ?? null);
  }

  /** 同一个作用域只允许创建一次。 */
  async create(scope: Scope, row: Row): Promise<boolean> {
    const id = key(scope);
    if (this.entries.has(id) || row.revision !== 1 || !Number.isSafeInteger(row.claim) || row.claim < 0 || row.status === 'RUNNING' ||
        (row.deadline <= this.clock && !stopping.has(row.status))) return false;
    this.entries.set(id, structuredClone({ scope, row }));
    return true;
  }

  /** 仅当前版本与当前轮次可写回。 */
  async save(scope: Scope, previous: Row, next: Row, notice?: Outcome): Promise<boolean> {
    const item = this.entries.get(key(scope));
    if (!item || item.row.revision !== previous.revision || item.row.status !== previous.status ||
        item.row.claim !== previous.claim || item.row.owner !== previous.owner ||
        item.row.attemptId !== previous.attemptId || next.revision !== previous.revision + 1) return false;
    if (terminal.has(previous.status) || next.status === 'RUNNING' ||
        previous.deadline !== item.row.deadline ||
        next.claim !== previous.claim || next.deadline !== previous.deadline) return false;
    if (!canSave(item.row, previous, next, this.clock)) return false;
    item.row = structuredClone({ ...next, leaseUntil: 0 });
    delete item.row.inFlight;
    delete item.row.tracking;
    if (notice) this.outbox.set(notice.eventId, { scope, key: notice.eventId, event: structuredClone(notice), due: this.clock });
    return true;
  }

  async pendingOutcomes(limit: number, retryMs: number): Promise<PendingOutcome[]> {
    const due = [...this.outbox.values()].filter(item => item.due <= this.clock).slice(0, limit);
    for (const item of due) item.due = this.clock + retryMs;
    return structuredClone(due);
  }

  async confirmOutcome(entry: PendingOutcome, delivered?: Json, replacement?: Outcome) {
    if (!this.outbox.has(entry.key)) return;
    if (entry.event.sealPending) {
      const row = this.entries.get(key(entry.scope))?.row;
      if (!row || !row.data.sealPending || row.status !== entry.event.status || row.data.stopAt !== entry.event.at) return;
      row.revision++;
      delete row.data.sealPending;
      if (delivered) {
        row.status = 'SUCCESS';
        row.data.result = structuredClone(delivered);
        delete row.data.errorCode;
        delete row.data.trace;
      }
    }
    const due = this.outbox.get(entry.key)!.due;
    this.outbox.delete(entry.key);
    if (replacement) {
      const row = this.entries.get(key(entry.scope))!.row;
      row.status = replacement.status;
      row.data.sealPending = replacement.sealPending;
      row.data.errorCode = replacement.errorCode ?? undefined;
      row.data.errMsg = replacement.errMsg;
      row.data.trace = replacement.trace;
      this.outbox.set(replacement.eventId, { scope:entry.scope, key:replacement.eventId, event:structuredClone(replacement), due });
    }
  }

  /** 模拟原子领取，租期不会越过整单截止时间。 */
  async claim(scope: Scope, revision: number, owner: string, attemptId: string, leaseMs: number): Promise<Row | null> {
    const row = this.entries.get(key(scope))?.row;
    if (!row || row.status !== 'READY' || row.revision !== revision || !row.dueAt ||
        row.dueAt > this.clock || this.clock >= row.deadline) return null;
    const leaseUntil = Math.min(this.clock + leaseMs, row.deadline);
    Object.assign(row, { status: 'RUNNING', revision: revision + 1, claim: row.claim + 1,
      owner, attemptId, leaseUntil, dueAt: leaseUntil, inFlight: false });
    return structuredClone(row);
  }

  /** 栅栏与续租使用同一份执行权判定，不信任调用方传入的过期时间。 */
  private active(scope: Scope, row: Row): Row | null {
    const current = this.entries.get(key(scope))?.row;
    if (!current || row.status !== 'RUNNING' || current.status !== 'RUNNING' || current.claim !== row.claim ||
        current.owner !== row.owner || current.attemptId !== row.attemptId || current.leaseUntil <= this.clock ||
        current.deadline <= this.clock) return null;
    return current;
  }

  /** 标记出站与检查权限之间不能异步让出执行权。 */
  async track(scope: Scope, row: Row, tracking: Tracking) {
    const current = this.active(scope, row);
    if (!current?.inFlight || current.revision !== row.revision) return false;
    current.tracking = structuredClone(tracking);
    return true;
  }

  async fence(scope: Scope, row: Row): Promise<boolean> {
    const current = this.active(scope, row);
    if (!current || current.revision !== row.revision || current.inFlight !== false) return false;
    current.inFlight = true;
    return true;
  }

  /** 心跳不增加快照版本，也不能复活过期执行权。 */
  async renew(scope: Scope, row: Row, leaseMs: number): Promise<boolean> {
    const current = this.active(scope, row);
    if (!current || !Number.isSafeInteger(leaseMs) || leaseMs <= 0) return false;
    current.leaseUntil = Math.min(current.deadline, Math.max(current.leaseUntil, this.clock + leaseMs));
    current.dueAt = current.leaseUntil;
    return true;
  }

  /** 读取不消费调度项，最终由领取或条件写入决定胜者。 */
  async due(limit: number): Promise<Scope[]> {
    return [...this.entries.values()]
      .filter(({ row }) => !terminal.has(row.status))
      .map(({ scope, row }) => ({ scope, at: row.status === 'VERIFYING' || row.status === 'STOPPING'
        ? row.dueAt || row.deadline : Math.min(row.dueAt || row.deadline, row.deadline) }))
      .filter(({ at }) => at <= this.clock)
      .sort((a, b) => a.at - b.at)
      .slice(0, limit)
      .map(({ scope }) => structuredClone(scope));
  }
}
