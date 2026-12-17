import { createHash, randomUUID } from "node:crypto";
import { createClient } from "redis";
import type { StoredReceipt } from "./background-receipts.js";

const timeoutMs = 2_000;

// 两个有序集合分别按租约和回执到期时间排序，统一使用 Redis 时钟。
const script = `local leases, expiry, key = KEYS[1], KEYS[2], KEYS[3]
local op, id, owner = ARGV[1], ARGV[2], ARGV[3]
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local leaseEnd, batch, capacity = now + 15000, 256, 16384

-- 自然过期不会触发写操作，分批回收索引；无流量时索引本身也会过期。
local function remove(member)
  redis.call('ZREM', leases, member)
  redis.call('ZREM', expiry, member)
end
if op == 'pending' or op == 'reserve' then
  local stale = redis.call('ZRANGEBYSCORE', expiry, '-inf', now, 'LIMIT', 0, batch)
  for _, member in ipairs(stale) do remove(member) end
end
if op == 'pending' then
  local ids = redis.call('ZRANGEBYSCORE', leases, '-inf', now, 'LIMIT', 0, batch)
  local result = {}
  for _, member in ipairs(ids) do
    if tonumber(redis.call('ZSCORE', expiry, member) or 0) > now then
      table.insert(result, member)
    else
      remove(member)
    end
  end
  return result
end

local current = redis.call('HMGET', key, 'scope', 'fingerprint', 'receipt', 'expires', 'owner')
local active = tonumber(redis.call('ZSCORE', leases, id) or 0) > now
if op == 'get' then
  if not current[1] then return nil end
  return {current[1], current[2], current[3], current[4], active and 1 or 0}
end
if op == 'renew' then
  if not active or current[5] ~= owner then return 0 end
  redis.call('ZADD', leases, leaseEnd, id)
  return 1
end

local scope, fingerprint, receipt, expires, previous, ttl = unpack(ARGV, 4, 9)
local status = cjson.decode(receipt).status
if op == 'reserve' then
  if current[1] or status ~= 'RUNNING' then return 0 end
  if redis.call('ZCARD', expiry) >= capacity then return redis.error_reply('INDEX_FULL') end
  redis.call('HSET', key, 'scope', scope, 'fingerprint', fingerprint, 'receipt', receipt,
    'expires', expires, 'owner', owner)
  redis.call('PEXPIRE', key, ttl)
  redis.call('ZADD', leases, leaseEnd, id)
  redis.call('ZADD', expiry, now + tonumber(ttl), id)
  local last = redis.call('ZREVRANGE', expiry, 0, 0, 'WITHSCORES')[2]
  redis.call('PEXPIREAT', expiry, last)
  redis.call('PEXPIREAT', leases, last)
  return 1
end

if current[1] ~= scope or current[2] ~= fingerprint or cjson.decode(current[3]).status ~= 'RUNNING' then
  return 0
end
if op == 'cancel' then
  if status ~= 'CANCELLED' then return 0 end
else
  -- 精确比较原始字节。失联后只能重新认领或裁决为未知。
  if current[3] ~= previous or (active and current[5] ~= owner) then return 0 end
  if op == 'checkpoint' then
    if status ~= 'RUNNING' then return 0 end
    redis.call('HSET', key, 'receipt', receipt, 'owner', owner)
    redis.call('ZADD', leases, leaseEnd, id)
    return 1
  end
  if not active and status ~= 'UNKNOWN' then return 0 end
  if status ~= 'SUCCESS' and status ~= 'FAILED' and status ~= 'CANCELLED' and status ~= 'UNKNOWN' then return 0 end
end
redis.call('HSET', key, 'receipt', receipt, 'expires', expires)
redis.call('HDEL', key, 'owner')
redis.call('PEXPIRE', key, ttl)
remove(id)
return 1`;

type Connection = { client: ReturnType<typeof createClient>; ready: Promise<unknown> };

/** 多机共享的后台回执；每个实例独立持有租约，不依赖进程号。 */
export class RedisReceipts {
  readonly #url: string;
  readonly #owner = randomUUID();
  private readonly base: string;
  #connection?: Connection;
  private closed = false;

  constructor(url: string, prefix: string) {
    this.#url = url;
    // 非空哈希标签保证同槽，不受前缀或任务标识中的花括号影响。
    this.base = prefix.replaceAll("{", "%7B") + ":{" + createHash("sha256").update(prefix).digest("hex") + "}:receipts:";
  }

  /** 共享首次连接；不排队重放失败写入，下一次操作才重新建连。 */
  private connect(): Connection {
    if (this.#connection) return this.#connection;
    const client = createClient({ url: this.#url, disableOfflineQueue: true,
      socket: { connectTimeout: timeoutMs, reconnectStrategy: false } });
    client.on("error", () => {
      if (this.#connection?.client === client) this.#connection = undefined;
    });
    return this.#connection = { client, ready: client.connect() };
  }

  /** 限制连接和执行总耗时，不传递可能含凭证的原始错误。 */
  private async execute(op: string, id: string, row?: StoredReceipt, previous?: string): Promise<unknown> {
    if (this.closed) throw new Error("后台回执连接已关闭");
    let connection: Connection;
    try { connection = this.connect(); }
    catch { throw new Error("后台回执 Redis 配置无效"); }
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        connection.ready.then(() => {
          // 建连可能耗时，发送前再计算相对有效期。
          const args = [op, id, this.#owner];
          if (row) {
            const ttl = row.expires - Date.now();
            if (!Number.isSafeInteger(ttl) || ttl <= 0) return 0;
            args.push(row.scopeHash, row.fingerprint, row.receiptJson, String(row.expires), previous ?? "", String(ttl));
          }
          return connection.client.eval(script, {
            keys: [this.base + "leases", this.base + "expiry", this.base + "row:" + id],
            arguments: args,
          });
        }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("TIMEOUT")), timeoutMs); }),
      ]);
    } catch (error) {
      if (error instanceof Error && error.message === "INDEX_FULL") throw new Error("后台回执索引已满");
      if (connection === this.#connection) this.#connection = undefined;
      if (connection.client.isOpen) await connection.client.disconnect();
      throw new Error(error instanceof Error && error.message === "TIMEOUT"
        ? "后台回执 Redis 操作超时" : "后台回执 Redis 操作失败");
    } finally {
      clearTimeout(timer);
    }
  }

  /** 读取回执及 Redis 实时判定的租约状态。 */
  async get(attemptId: string, _now: number): Promise<StoredReceipt | undefined> {
    const result = await this.execute("get", attemptId);
    if (result === null) return undefined;
    if (!Array.isArray(result)) throw new Error("后台回执格式异常");
    const [scopeHash, fingerprint, receiptJson, expires, active]: unknown[] = result;
    if (typeof scopeHash !== "string" || typeof fingerprint !== "string" || typeof receiptJson !== "string"
        || !Number.isSafeInteger(Number(expires)) || (active !== 0 && active !== 1)) throw new Error("后台回执字段异常");
    return { attemptId, scopeHash, fingerprint, receiptJson, expires: Number(expires), leaseActive: active === 1 };
  }

  /** 运行态由调用者传入截止时间加保留期；检查点不延长原有效期。 */
  private async write(op: "reserve" | "checkpoint" | "finish" | "cancel", row: StoredReceipt, previous?: string): Promise<boolean> {
    if ((op === "checkpoint" || op === "finish") && !previous) return false;
    return await this.execute(op, row.attemptId, row, previous) === 1;
  }

  /** 唯一占位，成功后才可启动。 */
  async reserve(row: StoredReceipt, now: number): Promise<boolean> {
    return row.expires > now && this.write("reserve", row);
  }

  /** 推进检查点或接管已失联的执行者。 */
  async checkpoint(row: StoredReceipt, previous?: string): Promise<boolean> {
    return this.write("checkpoint", row, previous);
  }

  /** 按旧检查点裁决首个终态。 */
  async finish(row: StoredReceipt, previous?: string): Promise<boolean> {
    return this.write("finish", row, previous);
  }

  /** 跨机取消不要求持有租约。 */
  async cancel(row: StoredReceipt): Promise<boolean> {
    return this.write("cancel", row);
  }

  /** 仅续本实例仍有效的租约。 */
  async renew(attemptId: string): Promise<boolean> {
    return await this.execute("renew", attemptId) === 1;
  }

  /** 每次仅返回一批失联任务标识，不读取检查点正文。 */
  async pending(_now: number): Promise<string[]> {
    const ids = await this.execute("pending", "");
    if (!Array.isArray(ids) || !ids.every(id => typeof id === "string")) throw new Error("后台回执索引格式异常");
    return ids;
  }

  /** 断开连接，不删除正在执行的回执。 */
  async close(): Promise<void> {
    this.closed = true;
    const connection = this.#connection;
    this.#connection = undefined;
    if (connection?.client.isOpen) await connection.client.disconnect();
  }
}
