import { z } from "zod";
import { ACTIVITY_PHASES, MAX_ACTIVITY_RUN_ID, MAX_ACTIVITY_TASKS } from "./long-task-activity.js";
import type { LongTaskRedis } from "./long-task-redis.js";
import type { Status } from "./long-task-types.js";

// 每条快照最多 24 KiB，另留元数据空间，确保响应低于宿主的 1 MiB 限制。
export const MAX_INSTANCES = 40;
export const MAX_INSTANCE_BYTES = 24 * 1024;
const MAX_BUCKETS = 64;
const MAX_PER_BUCKET = 256;
const count = z.number().int().nonnegative().safe();
const metric = z.number().finite().nonnegative().nullable();
export const instanceName = z.string().regex(/^[A-Za-z0-9._ 一-龥-]{1,64}$/);
export const instanceVersion = z.string().regex(/^[A-Za-z0-9._+-]{1,64}$/);

/** 外部心跳和本地采样共用白名单，绝不透传上下文、请求参数和额外属性。 */
export const instanceSchema = z.object({
  id: z.string().uuid(), name: instanceName, version: instanceVersion,
  startedAt: count, sampledAt: count, online: z.boolean(), uptimeSec: count,
  active: count, capacity: count, modelActive: count, toolActive: count,
  cpuPercent: metric, rssBytes: count, heapUsedBytes: count, heapTotalBytes: count,
  loopDelayMs: metric, redisReady: z.boolean(), redisLatencyMs: metric,
  tasks: z.array(z.object({
    runId: z.string().max(MAX_ACTIVITY_RUN_ID).regex(/^[A-Za-z0-9_~:-][A-Za-z0-9._~:-]*$/),
    phase: z.enum(ACTIVITY_PHASES), startedAt: count,
  })).max(MAX_ACTIVITY_TASKS),
  truncated: z.boolean(),
});

/** 在线实例显示当前值，离线实例只代表最后一次采样。 */
export type Instance = z.infer<typeof instanceSchema>;
export type MonitorSnapshot = {
  sampledAt: number;
  partial: boolean;
  stages: Record<string, number> | null;
  instances: Instance[];
};

const stages = new Set<string>(["READY", "RUNNING", "CHECKING", "REGISTERING", "WAITING",
  "WAITING_TIMER", "WAITING_USER", "STOPPING", "VERIFYING", "UNKNOWN"] satisfies Status[]);

/** 每桶只看未终结调度索引，含尚未到期成员；多取一条检测截断，不访问运行记录。 */
export async function readStages(redis: LongTaskRedis, prefix: string, buckets: number) {
  const totals: Record<string, number> = {};
  let partial = buckets > MAX_BUCKETS;
  const groups = await Promise.all(Array.from({ length: Math.min(buckets, MAX_BUCKETS) },
    (_, bucket) => redis.zRange(`${prefix}:{${bucket}}:due`, 0, MAX_PER_BUCKET)));
  for (const entries of groups) {
    if (entries.length > MAX_PER_BUCKET) partial = true;
    for (const entry of entries.slice(0, MAX_PER_BUCKET)) {
      const state = /^[A-Za-z0-9_-]+:([A-Z_]+):.+$/.exec(entry)?.[1];
      const stage = state === "LEASE" ? "RUNNING" : state;
      if (!stage || !stages.has(stage)) { partial = true; continue; }
      totals[stage] = (totals[stage] ?? 0) + 1;
    }
  }
  // 只有完整读完所有桶且确实无成员，才能以空对象表示没有任务。
  return { stages: partial && !Object.keys(totals).length ? null : totals, partial };
}
