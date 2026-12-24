/** 同一分桶的键；member 是作用域编码 k，不含动作类型和逻辑编号。 */
export type ClaimKeys = { run: string; due: string; member: string };

/** 调用方在发起前生成唯一 attemptId，响应丢失时据此核实，禁止自动重放。 */
export type ClaimRequest = { revision: number; owner: string; attemptId: string; leaseMs: number };

/** 仅依赖共享 Redis 的单次脚本执行能力，不在存储层创建连接。 */
export interface ClaimRedis {
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
}

export type ReadyClaim = {
  owner: string; attemptId: string; revision: number; claim: number; leaseUntil: number; inputRef: string;
};

// READY 必须预存不可变的共享输入引用（快照版本和本轮实际下发集合），首次 claim 为 0。
const claimScript = `
local run, due = KEYS[1], KEYS[2]
local ready, lease, expected, owner, attempt, duration = unpack(ARGV)
local max = ${Number.MAX_SAFE_INTEGER}

-- 只接受规范的非负十进制整数，拒绝浮点、科学计数及超出双精度安全范围的值。
local function uint(s)
  if not s or #s > 16 or not string.match(s, '^%d+$') then return nil end
  if #s > 1 and string.sub(s, 1, 1) == '0' then return nil end
  local n = tonumber(s)
  if n <= max then return n end
end

-- 脚本异常没有回滚，所有读取、类型检查和数值计算必须在第一次写入前完成。
local runType, dueType = redis.call('TYPE', run).ok, redis.call('TYPE', due).ok
if runType == 'none' or dueType == 'none' then return 0 end
if runType ~= 'hash' or dueType ~= 'zset' then return redis.error_reply('INVALID_CLAIM_TYPE') end
local status, sealed, revision, claim, dueAt, deadline, input = unpack(redis.call('HMGET', run,
  'status', 'sealed', 'revision', 'claim', 'dueAt', 'deadline', 'inputRef'))
if status ~= 'READY' or sealed ~= '0' or revision ~= expected then return 0 end
local version, fence, at, limit, ttl = uint(revision), uint(claim), uint(dueAt), uint(deadline), uint(duration)
if not version or version >= max or not fence or fence >= max or not at or not limit or
   not ttl or ttl == 0 or not input or not string.match(input, '^[!-~]+$') then
  return redis.error_reply('INVALID_CLAIM_STATE')
end
local score = redis.call('ZSCORE', due, ready)
if not score or tonumber(score) ~= at then return 0 end
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
if at > now or now >= limit then return 0 end

-- 先截短再相加，避免超出安全整数；大整数不可用 Lua 默认的 tostring。
local untilMs = string.format('%.0f', now + math.min(ttl, limit - now))
local nextVersion = string.format('%.0f', version + 1)
local nextClaim = string.format('%.0f', fence + 1)
redis.call('HSET', run, 'status', 'RUNNING', 'revision', nextVersion, 'claim', nextClaim,
  'owner', owner, 'currentAttempt', attempt, 'leaseUntil', untilMs, 'dueAt', untilMs, 'frozenInputRef', input)
redis.call('ZADD', due, untilMs, lease)
redis.call('ZREM', due, ready)
return {nextVersion, nextClaim, untilMs, input}`;

/** 仅解码脚本返回的规范正整数；未知应答绝不当作成功。 */
function positive(value: unknown): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0 || String(n) !== value) throw new Error('CLAIM_RESPONSE_UNKNOWN');
  return n;
}

/** 仅明确未领取时返回 null；超时、协议异常等结果不明时抛错，由上层按原号核实。 */
export async function claimReady(redis: ClaimRedis, keys: ClaimKeys, request: ClaimRequest): Promise<ReadyClaim | null> {
  const { run, due, member } = keys;
  const { revision, owner, attemptId, leaseMs } = request;
  // 仅验证同槽不足以防止混用同桶不同租户或不同环境的索引。
  const base = typeof due === "string" && /^([^{}\s]+:\{[A-Za-z0-9_-]+\}):due$/u.exec(due)?.[1];
  const valid = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9_-]+$/u.test(s);
  if (!base || !valid(member) || run !== `${base}:run:${member}` ||
      !valid(owner) || !valid(attemptId) || !Number.isSafeInteger(revision) || revision < 0 ||
      revision >= Number.MAX_SAFE_INTEGER || !Number.isSafeInteger(leaseMs) || leaseMs <= 0) {
    throw new RangeError('INVALID_CLAIM_REQUEST');
  }
  const reply: unknown = await redis.eval(claimScript, {
    keys: [run, due],
    arguments: [`${member}:READY:${revision}`, `${member}:LEASE:${attemptId}`, String(revision), owner, attemptId, String(leaseMs)],
  });
  if (reply === 0) return null;
  if (!Array.isArray(reply) || reply.length !== 4 || positive(reply[0]) !== revision + 1 ||
      typeof reply[3] !== 'string' || !/^[!-~]+$/u.test(reply[3])) throw new Error('CLAIM_RESPONSE_UNKNOWN');
  return { owner, attemptId, revision: revision + 1, claim: positive(reply[1]), leaseUntil: positive(reply[2]), inputRef: reply[3] };
}
