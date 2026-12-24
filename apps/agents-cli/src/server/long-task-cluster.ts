import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { createCluster } from "redis";

/** 宿主、租户和运行编号共同确定一次运行，不能用会话编号替代。 */
type RunScope = { providerId: string; tenantId: string; runId: string };

/**
 * 生成同槽的运行记录键、桶级到期索引键和运行编码。
 * 前缀和桶数是集群共享的持久化约定，变更前需要迁移已有记录。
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

/** 仅接受来自部署配置的种子，认证和传输策略对全部节点一致。 */
export interface LongTaskClusterConfig {
  seeds: readonly { host: string; port: number }[];
  tls: boolean;
  username?: string;
  password?: string;
}

/** 构造主读配置，禁止种子通过连接串或附加字段覆盖集群策略。 */
export function longTaskClusterOptions({ seeds, tls, username, password }: LongTaskClusterConfig) {
  if (!Array.isArray(seeds) || !seeds.length || typeof tls !== "boolean") {
    throw new TypeError("LONG_TASK_INVALID_CLUSTER");
  }
  if ((username !== undefined && (typeof username !== "string" || !username.trim() || !password)) ||
      (password !== undefined && (typeof password !== "string" || !password))) {
    throw new TypeError("LONG_TASK_INVALID_AUTH");
  }
  const rootNodes = Array.from(seeds, (seed: LongTaskClusterConfig["seeds"][number]) => {
    const { host, port } = seed;
    if (typeof host !== "string" || (!isIP(host) && !/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.?$/i.test(host)) ||
        !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new TypeError("LONG_TASK_INVALID_SEED");
    }
    return { socket: { host, port } };
  });
  return {
    rootNodes,
    useReplicas: false,
    defaults: { username, password, socket: { tls, reconnectStrategy: false as const }, disableOfflineQueue: true },
  };
}

/** 仅创建客户端；调用方负责连接、关闭，并通过回调处理节点错误。 */
export function createLongTaskCluster(config: LongTaskClusterConfig, onError: (error: Error) => void) {
  const cluster = createCluster(longTaskClusterOptions(config));
  cluster.on("error", onError);
  return cluster;
}
