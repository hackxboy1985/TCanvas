import { createHash } from 'node:crypto';
import type { CheckpointCipher } from './background-checkpoint.js';
import { claimReady } from './long-task-claim.js';
import { runKeys, type createLongTaskCluster } from './long-task-cluster.js';
import type { Row, RunStore, Scope } from './long-task-types.js';

// 每次按运行所属主节点取时；同一脚本内的判断共用一个时间点。
const clock = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local function decimal(n) return string.format('%.0f', n) end
`;

// 每条记录只保留下一次调度。领取脚本会把 READY 成员原子替换为 LEASE 成员。
const writeScript = `${clock}
local run, due = KEYS[1], KEYS[2]
local member, expected, oldStatus, claim, owner, attempt, oldLease, status, revision, at, deadline, data = unpack(ARGV)
local kind = redis.call('TYPE', due).ok
if kind ~= 'none' and kind ~= 'zset' then return redis.error_reply('INVALID_DUE_TYPE') end
local sealed = status == 'CANCELLED' or status == 'FAILED' or status == 'SUCCESS'
local expired = now >= tonumber(deadline)
local delivery = ARGV[15]
local stopping = status == 'STOPPING' or status == 'CANCELLED' or status == 'FAILED'
if status == 'VERIFYING' and delivery == '' then return 0 end
if expired and oldStatus ~= 'VERIFYING' and oldStatus ~= 'STOPPING' and not stopping then return 0 end
local previous
if expected == '0' then
  if redis.call('EXISTS', run) ~= 0 then return 0 end
else
  local version, state, closed, fence, worker, current, lease, limit, phase, original = unpack(redis.call('HMGET', run,
    'revision', 'status', 'sealed', 'claim', 'owner', 'currentAttempt', 'leaseUntil', 'deadline', 'phase', 'delivery'))
  if version ~= expected or state ~= oldStatus or closed ~= '0' or fence ~= claim or limit ~= deadline or
     worker ~= owner or current ~= attempt then return 0 end
  -- 已开始封单不能重开。验收只能核实原交付；禁止先换号再借封单绕过截止。
  if state == 'STOPPING' then
    if not stopping and status ~= 'VERIFYING' then return 0 end
    if delivery ~= original then return 0 end
  elseif state == 'VERIFYING' then
    if expired and status ~= 'VERIFYING' and status ~= 'STOPPING' and status ~= 'SUCCESS' then return 0 end
    if delivery ~= original then return 0 end
  end
  if state == 'RUNNING' then
    if not expired and status ~= 'STOPPING' and status ~= 'CANCELLED' then
      if now >= tonumber(lease) then
        -- 只信当前记录：未出站可以再派，已获出站许可的轮次只能查原账。
        if phase == 'PENDING' then
          if status ~= 'READY' then return 0 end
        elseif phase ~= 'IN_FLIGHT' or status ~= 'UNKNOWN' then return 0 end
      elseif phase ~= 'IN_FLIGHT' or ((status == 'READY' or status == 'UNKNOWN') and now >= tonumber(oldLease)) then
        -- 心跳先于扫描器成功时，不得按失效快照重派或冻结活跃轮次。
        return 0
      end
    end
    previous = member .. ':LEASE:' .. current
  else
    previous = member .. ':' .. state .. ':' .. version
  end
end
local score = tonumber(at)
if score == 0 or (status ~= 'STOPPING' and status ~= 'VERIFYING' and score > tonumber(deadline)) then
  score = tonumber(deadline)
end
redis.call('HSET', run, 'status', status, 'revision', revision, 'claim', claim, 'sealed', sealed and '1' or '0',
  'phase', status == 'READY' and 'PENDING' or '', 'delivery', delivery,
  'deadline', deadline, 'dueAt', at, 'data', data, 'inputRef', revision,
  'owner', ARGV[13], 'currentAttempt', ARGV[14], 'leaseUntil', '0')
if previous then redis.call('ZREM', due, previous) end
if not sealed then redis.call('ZADD', due, decimal(score), member .. ':' .. status .. ':' .. revision) end
return 1`;

// 仅校验执行权，不因普通快照版本变化撤销合法租约；续租不得缩短租期。
const activeLease = `${clock}
local run, due = KEYS[1], KEYS[2]
local index, owner, attempt, claim = unpack(ARGV)
local state, closed, worker, current, fence, lease, deadline = unpack(redis.call('HMGET', run,
  'status', 'sealed', 'owner', 'currentAttempt', 'claim', 'leaseUntil', 'deadline'))
if state ~= 'RUNNING' or closed ~= '0' or worker ~= owner or current ~= attempt or fence ~= claim then return 0 end
local limit = tonumber(deadline)
if now >= limit or now >= tonumber(lease) or tonumber(redis.call('ZSCORE', due, index)) ~= tonumber(lease) then return 0 end
`;

const fenceScript = `${activeLease}
if redis.call('HGET', run, 'revision') ~= ARGV[5] or redis.call('HGET', run, 'phase') ~= 'PENDING' then return 0 end
redis.call('HSET', run, 'phase', 'IN_FLIGHT')
return 1`;

const renewScript = `${activeLease}
local untilMs = decimal(math.max(tonumber(lease), now + math.min(limit - now, tonumber(ARGV[5]))))
redis.call('HSET', run, 'leaseUntil', untilMs, 'dueAt', untilMs)
redis.call('ZADD', due, untilMs, index)
return 1`;

const dueScript = `${clock}
return redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', decimal(now), 'LIMIT', 0, ARGV[1])`;

const statuses = new Set<Row['status']>(['READY', 'RUNNING', 'REGISTERING', 'WAITING', 'WAITING_TIMER',
  'WAITING_USER', 'STOPPING', 'VERIFYING', 'UNKNOWN', 'CANCELLED', 'FAILED', 'SUCCESS']);

/** Lua 仅需核对同一交付号，无需在索引或元数据中保存明文。 */
function deliveryRef(row: Row): string {
  const id = row.data.deliveryId;
  return typeof id === 'string' && id.trim() ? createHash('sha256').update(JSON.stringify(id)).digest('hex') : '';
}

/** 只接受规范整数，损坏的计数器或日期不能变成可执行的记录。 */
function integer(value: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0 || String(n) !== value) throw new Error('INVALID_RUN_NUMBER');
  return n;
}

/** 不将脚本响应不明误判为竞争失败。 */
function changed(result: unknown): boolean {
  if (result !== 0 && result !== 1) throw new Error('INVALID_RUN_RESPONSE');
  return result === 1;
}

/** 同槽维护单个运行与桶级到期索引，连接的生命周期由宿主管理。 */
export class RedisRunStore implements RunStore {
  private cursor = 0;

  constructor(
    private readonly redis: ReturnType<typeof createLongTaskCluster>,
    private readonly prefix: string,
    private readonly buckets: number,
    private readonly cipher: CheckpointCipher,
  ) {
    // 扫描前也必须验证部署配置，不能直接把未经检查的前缀作为集群键。
    this.keys({ providerId: 'check', tenantId: 'check', runId: 'check' });
  }

  private keys(scope: Scope) {
    return runKeys(this.prefix, this.buckets, scope);
  }

  /** 当前 node-redis 集群版无法从 eval(script, options) 正确提取首键；始终显式指定主槽。 */
  private readonly scripts = {
    eval: (script: string, options: {keys: string[]; arguments?: string[]}) => {
      const [route] = options.keys;
      if (!route) throw new Error("MISSING_SCRIPT_ROUTE");
      return this.redis.sendCommand(route, false, ["EVAL", script, String(options.keys.length),
        ...options.keys, ...(options.arguments ?? [])]);
    },
  };

  /** 用运行键路由到正确的主节点。 */
  async now(scope: Scope): Promise<number> {
    const result = await this.scripts.eval(`${clock}return decimal(now)`, { keys: [this.keys(scope).run] });
    if (typeof result !== 'string') throw new Error('INVALID_RUN_CLOCK');
    return integer(result);
  }

  /** 输入引用标识最近一次密文保存的版本，领取加版但不改密文。 */
  async load(scope: Scope): Promise<Row | null> {
    const { run } = this.keys(scope);
    const fields = await this.redis.hGetAll(run);
    if (!Object.keys(fields).length) return null;
    const status = fields.status as Row['status'];
    const revision = integer(fields.revision);
    const input = integer(fields.inputRef);
    if (!statuses.has(status) || !input || input + Number(status === 'RUNNING') !== revision ||
        (status === 'RUNNING' && (fields.frozenInputRef !== fields.inputRef ||
          !['PENDING', 'IN_FLIGHT'].includes(fields.phase))) ||
        typeof fields.owner !== 'string' || typeof fields.currentAttempt !== 'string') {
      throw new Error('INVALID_RUN_STATE');
    }
    const data = this.cipher.open(fields.data, `${run}:${input}`);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('INVALID_RUN_DATA');
    return { status, revision, claim: integer(fields.claim), deadline: integer(fields.deadline),
      ...(status === 'RUNNING' ? { inFlight: fields.phase === 'IN_FLIGHT' } : {}),
      dueAt: integer(fields.dueAt), leaseUntil: integer(fields.leaseUntil), owner: fields.owner,
      attemptId: fields.currentAttempt, data: data as Row['data'] };
  }

  /** 新建及取消墓碑均从第一版开始，不能覆盖已有记录。 */
  async create(scope: Scope, row: Row): Promise<boolean> {
    if (row.revision !== 1 || !Number.isSafeInteger(row.claim) || row.claim < 0) return false;
    return this.write(scope, null, row);
  }

  /** 版本递增与执行权互相独立；只有领取脚本可新增执行权。 */
  async save(scope: Scope, previous: Row, next: Row): Promise<boolean> {
    if (previous.revision < 1 || next.revision !== previous.revision + 1 ||
        next.claim !== previous.claim || next.deadline !== previous.deadline) return false;
    return this.write(scope, previous, next);
  }

  private async write(scope: Scope, previous: Row | null, row: Row): Promise<boolean> {
    const { run, due, member } = this.keys(scope);
    if (row.status === 'RUNNING' || !statuses.has(row.status) ||
        ![row.revision, row.claim, row.dueAt, row.deadline].every(n => Number.isSafeInteger(n) && n >= 0)) {
      throw new Error('INVALID_RUN_WRITE');
    }
    const data = this.cipher.seal(row.data, `${run}:${row.revision}`);
    return changed(await this.scripts.eval(writeScript, { keys: [run, due], arguments: [
      member, String(previous?.revision ?? 0), previous?.status ?? '', String(row.claim),
      previous?.owner ?? '', previous?.attemptId ?? '', String(previous?.leaseUntil ?? 0), row.status,
      String(row.revision), String(row.dueAt), String(row.deadline), data, row.owner, row.attemptId,
      deliveryRef(row),
    ] }));
  }

  /** 领取后复查执行权，防止读取到其他节点已取消或推进的记录。 */
  async claim(scope: Scope, revision: number, owner: string, attemptId: string, leaseMs: number): Promise<Row | null> {
    const result = await claimReady(this.scripts, this.keys(scope), { revision, owner, attemptId, leaseMs });
    if (!result) return null;
    const row = await this.load(scope);
    if (!row || row.status !== 'RUNNING' || row.revision !== result.revision || row.claim !== result.claim ||
        row.owner !== owner || row.attemptId !== attemptId || result.inputRef !== String(revision) ||
        row.leaseUntil <= await this.now(scope)) return null;
    return row;
  }

  /** 每次领取只有一个调用方可以取得出站许可；不改变版本或租期。 */
  async fence(scope: Scope, row: Row): Promise<boolean> {
    if (row.status !== 'RUNNING') return false;
    const { run, due, member } = this.keys(scope);
    return changed(await this.scripts.eval(fenceScript, { keys: [run, due], arguments: [
      `${member}:LEASE:${row.attemptId}`, row.owner, row.attemptId, String(row.claim), String(row.revision),
    ] }));
  }

  /** 不增加快照版本，过期后不可重新取得原执行权。 */
  async renew(scope: Scope, row: Row, leaseMs: number): Promise<boolean> {
    if (row.status !== 'RUNNING' || !Number.isSafeInteger(leaseMs) || leaseMs <= 0) return false;
    const { run, due, member } = this.keys(scope);
    return changed(await this.scripts.eval(renewScript, { keys: [run, due], arguments: [
      `${member}:LEASE:${row.attemptId}`, row.owner, row.attemptId, String(row.claim), String(leaseMs),
    ] }));
  }

  /** 非破坏性读取，每批从上次停止的下一桶开始，空桶或未到期桶也继续扫描。 */
  async due(limit: number): Promise<Scope[]> {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('INVALID_DUE_LIMIT');
    const result: Scope[] = [];
    let bucket = this.cursor;
    for (let visited = 0; visited < this.buckets && result.length < limit; visited++) {
      const due = `${this.prefix}:{${bucket}}:due`;
      bucket = (bucket + 1) % this.buckets;
      this.cursor = bucket;
      const entries = await this.scripts.eval(dueScript, { keys: [due], arguments: [String(limit - result.length)] });
      if (!Array.isArray(entries)) throw new Error('INVALID_DUE_RESPONSE');
      for (const entry of entries) {
        if (typeof entry !== 'string') throw new Error('INVALID_DUE_ENTRY');
        const [member] = entry.split(':');
        const tuple: unknown = JSON.parse(Buffer.from(member, 'base64url').toString('utf8'));
        if (!Array.isArray(tuple) || tuple.length !== 3) throw new Error('INVALID_DUE_SCOPE');
        const scope = { providerId: tuple[0], tenantId: tuple[1], runId: tuple[2] };
        const keys = this.keys(scope);
        if (keys.due !== due || keys.member !== member) throw new Error('INVALID_DUE_BUCKET');
        result.push(scope);
      }
    }
    return result;
  }
}
