import { createHash } from "node:crypto";
import { createClient } from "redis";

/** 宿主、租户和运行编号共同确定一次运行，不能用会话编号替代。 */
type RunScope = { providerId: string; tenantId: string; runId: string };

/** node-redis 普通客户端类型；连接生命周期由调用方管理。 */
export type LongTaskRedis = ReturnType<typeof createClient>;

/**
 * 生成同桶的运行记录键、桶级到期索引键和运行编码。
 * 前缀和桶数是共享的持久化约定，变更前需要迁移已有记录。
 */
export function runKeys(prefix: string, bucketCount: number, scope: RunScope) {
  if (typeof prefix !== "string" || !prefix || /[{}\s\p{Cc}\p{Cs}]/u.test(prefix)) {
    throw new TypeError("LONG_TASK_INVALID_PREFIX");
  }
  // 分桶只读取 32 位，不接受存在不可达桶的配置。
  if (!Number.isSafeInteger(bucketCount) || bucketCount < 1 || bucketCount > 2 ** 32) {
    throw new RangeError("LONG_TASK_INVALID_BUCKET_COUNT");
  }
  const parts = [scope?.providerId, scope?.tenantId, scope?.runId];
  if (parts.some(value => typeof value !== "string" || !value || /\p{Cs}|^[\s\u0085\u001c-\u001f]|[\s\u0085\u001c-\u001f]$/u.test(value))) {
    throw new TypeError("LONG_TASK_INVALID_SCOPE");
  }

  // 固定顺序的元组保留字段边界和原值；编码后不含冒号、花括号等键语法。
  const member = Buffer.from(JSON.stringify(parts)).toString("base64url");
  const bucket = createHash("sha256").update(member).digest().readUInt32BE(0) % bucketCount;
  const base = `${prefix}:{${bucket}}`;
  return { run: `${base}:run:${member}`, due: `${base}:due`, member };
}

/**
 * 使用与 chat 相同的单地址 Redis 创建独立客户端；URL 原样交给 node-redis。
 * 不解析种子、TLS 或认证字段，错误日志只输出固定码，不带连接串或密码。
 */
export function createLongTaskRedis(url: string): LongTaskRedis {
  // 不重连（失败即返回）且不积压离线命令，保持长任务启动 fail-fast。
  const client = createClient({ url, disableOfflineQueue: true, socket: { reconnectStrategy: false } });
  client.on("error", () => console.error("[agents] LONG_TASK_REDIS_ERROR"));
  return client;
}
