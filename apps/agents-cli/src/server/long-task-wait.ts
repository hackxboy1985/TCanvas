import { createHash } from 'node:crypto';
import { TERMINAL_TASK_STATES } from './long-task-protocol.js';
import type { Json, Scope } from './long-task-types.js';

const terminal = new Set<string>(TERMINAL_TASK_STATES);
const msPerSecond = 1000;

/** 标识大小写敏感，不裁剪、不转换；覆盖双方协议约定的全部边界空白。 */
function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 &&
    !/^[\p{White_Space}\uFEFF\u001C-\u001F]|[\p{White_Space}\uFEFF\u001C-\u001F]$/u.test(value);
}

/** 校验有序编号列表，保留原序，不静默去重。 */
function isIds(value: unknown): value is string[] {
  return Array.isArray(value) && [...value].every(isId) && new Set(value).size === value.length;
}

/** 仅接受 UTC 时间；检查日历回写，拒绝自动进位的非法日期。截止精度为毫秒。 */
function utc(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(value)) return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19) ? ms : NaN;
}

/** 以固定字段顺序、原序数组及紧凑 UTF-8 JSON 计算摘要，排除摘要字段本身。 */
function digest({ runId, waitId, scopeRef, mode, taskIds, excludedFactIds, deadlineAt }: Json): string {
  const fields = { runId, waitId, scopeRef, mode, taskIds, excludedFactIds, deadlineAt };
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

/** 仅采纳模型的模式、目标和等待建议；受理归属、排除集合与整单期限均来自运行层。 */
export function prepareWait(scope: Scope, waitId: string, wait: Json, knownTaskIds: string[],
  excludedFactIds: string[], scopeRef: string, now: number, deadline: number): Json {
  const { mode, taskIds, timeoutSeconds } = wait ?? {};
  if (!Array.isArray(knownTaskIds)) throw new Error('INVALID_WAIT');
  const known = new Set(knownTaskIds);
  if (![scope?.providerId, scope?.tenantId, scope?.runId, waitId, scopeRef].every(isId) ||
      (mode !== 'ALL' && mode !== 'ANY') || !isIds(taskIds) || !taskIds.length || taskIds.some(id => !known.has(id)) ||
      !isIds(excludedFactIds) || (mode === 'ANY' && excludedFactIds.length > taskIds.length) ||
      typeof timeoutSeconds !== 'number' || !Number.isSafeInteger(timeoutSeconds) || timeoutSeconds <= 0 ||
      !Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(deadline) || deadline <= now ||
      !Number.isFinite(new Date(deadline).getTime()) || new Date(deadline).getUTCFullYear() > 9999) {
    throw new Error('INVALID_WAIT');
  }
  const deadlineAt = new Date(Math.min(deadline, now + timeoutSeconds * msPerSecond)).toISOString();
  const spec = { runId: scope.runId, waitId, scopeRef, mode, taskIds: [...taskIds],
    excludedFactIds: mode === 'ANY' ? [...excludedFactIds] : [], deadlineAt };
  return { ...spec, specDigest: digest(spec) };
}

/** 与 prepareWait 共用同一字段约束的纯校验；只用于回灌可执行纠错，不创建等待或订阅。 */
export function waitDraftError(wait: Json, knownTaskIds: readonly string[]): string | null {
  if (!wait || typeof wait !== 'object' || Array.isArray(wait)) return 'INVALID_WAIT';
  const { mode, taskIds, timeoutSeconds } = wait;
  if (mode === 'TIMER') {
    const delay = Number(wait.wakeAfterSeconds ?? timeoutSeconds);
    if (!Number.isSafeInteger(delay) || delay <= 0 || wait.taskIds !== undefined) return 'INVALID_TIMER';
    return null;
  }
  if (mode !== 'ALL' && mode !== 'ANY') return 'INVALID_WAIT';
  if (!isIds(taskIds) || !taskIds.length) return 'INVALID_WAIT';
  const known = new Set(knownTaskIds);
  if (taskIds.some(id => !known.has(id))) return 'INVALID_WAIT';
  if (typeof timeoutSeconds !== 'number' || !Number.isSafeInteger(timeoutSeconds) || timeoutSeconds <= 0)
    return 'INVALID_WAIT';
  return null;
}

/** 按原始订阅验证冻结通知；跨轮事实一致性与投递幂等由收件事务负责。 */
export function validateWake(spec: Json, body: Json): void {
  const { runId, waitId, mode, taskIds, excludedFactIds, deadlineAt, specDigest } = spec ?? {};
  const { facts, remainingTaskIds, unknownTaskIds, observedAt, reason } = body ?? {};
  const observed = utc(observedAt);
  const deadline = utc(deadlineAt);
  if (![runId, waitId, spec?.scopeRef, body?.notificationId].every(isId) || body.runId !== runId ||
      body.waitId !== waitId || (mode !== 'ALL' && mode !== 'ANY') || !isIds(taskIds) || !taskIds.length ||
      !isIds(excludedFactIds) || (mode === 'ALL' && excludedFactIds.length !== 0) ||
      !Number.isFinite(observed) || !Number.isFinite(deadline) || specDigest !== body.specDigest || specDigest !== digest(spec) ||
      !Array.isArray(facts) || !isIds(remainingTaskIds) || !isIds(unknownTaskIds)) {
    throw new Error('INVALID_WAKE');
  }

  // 同时推进三个游标：每个目标恰好在一处分区，未知项只能来自有序未决子集。
  const seen = new Set<string>();
  let settled = 0, remaining = 0, unknown = 0;
  for (const id of taskIds) {
    if (remainingTaskIds[remaining] === id) {
      remaining++;
      if (unknownTaskIds[unknown] === id) unknown++;
      continue;
    }
    const fact: unknown = facts[settled++];
    if (!fact || typeof fact !== 'object' || !('taskId' in fact) || fact.taskId !== id ||
        !('factId' in fact) || !isId(fact.factId) || seen.has(fact.factId) ||
        !('status' in fact) || typeof fact.status !== 'string' || !terminal.has(fact.status)) {
      throw new Error('INVALID_WAKE');
    }
    seen.add(fact.factId);
  }
  if (settled !== facts.length || remaining !== remainingTaskIds.length || unknown !== unknownTaskIds.length ||
      excludedFactIds.some(id => !seen.has(id))) {
    throw new Error('INVALID_WAKE');
  }

  // 先判终态，后判超时。ANY 全耗尽时无未决也无新事实，任何通知均不合法。
  if (mode === 'ALL' && !remaining && reason === 'ALL_SETTLED') return;
  if (mode === 'ANY' && seen.size > excludedFactIds.length && reason === 'ANY_SETTLED') return;
  if (remaining && observed >= deadline && reason === 'TIMEOUT' &&
      (mode === 'ALL' || seen.size === excludedFactIds.length)) return;
  throw new Error('INVALID_WAKE');
}