import { z } from "zod";
import { ACTIVITY_PHASES, MAX_ACTIVITY_RUN_ID, MAX_ACTIVITY_TASKS } from "./long-task-activity.js";
import type { Status } from "./long-task-types.js";

// 每条快照最多 24 KiB，另留元数据空间，确保响应低于宿主的 1 MiB 限制。
export const MAX_INSTANCES = 40;
export const MAX_INSTANCE_BYTES = 24 * 1024;
const MAX_BUCKETS = 64;
const MAX_PER_BUCKET = 256;
const count = z.number().int().nonnegative().safe();
const concurrency = count.max(0x7fffffff);
const timestamp = count.positive();
const metric = z.number().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable();
// 先核验完整名称再按 Unicode 字符截断，避免拆开扩展汉字或放过非法后缀。
const validName = z.string().trim().regex(/^[A-Za-z0-9._ \p{Script=Han}-]+$/u);
export const instanceName = validName.transform(name => Array.from(name).slice(0, 64).join("").trimEnd());
export const instanceVersion = z.string().regex(/^[A-Za-z0-9._+-]{1,64}$/);

/** 外部心跳和本地采样共用白名单，绝不透传上下文、请求参数和额外属性。 */
export const instanceSchema = z.object({
  id: z.string().uuid(), name: instanceName, version: instanceVersion,
  startedAt: timestamp, sampledAt: timestamp, online: z.boolean(), uptimeSec: count,
  active: concurrency, capacity: concurrency.positive(), modelActive: concurrency, toolActive: concurrency,
  cpuPercent: metric, rssBytes: count, heapUsedBytes: count, heapTotalBytes: count,
  loopDelayMs: metric, redisReady: z.boolean(), redisLatencyMs: metric,
  tasks: z.array(z.object({
    runId: z.string().max(MAX_ACTIVITY_RUN_ID).regex(/^[A-Za-z0-9_~:-][A-Za-z0-9._~:-]*$/),
    phase: z.enum(ACTIVITY_PHASES), startedAt: timestamp,
  })).max(MAX_ACTIVITY_TASKS),
  truncated: z.boolean(),
}).refine(({ active, capacity, tasks, truncated }) => active <= capacity && tasks.length <= active &&
  (tasks.length === active || truncated));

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
export async function readStages(prefix: string, buckets: number,
  readBucket: (key: string, end: number) => Promise<string[] | null>) {
  const totals: Record<string, number> = {};
  let partial = buckets > MAX_BUCKETS;
  const groups = await Promise.all(Array.from({ length: Math.min(buckets, MAX_BUCKETS) },
    (_, bucket) => readBucket(`${prefix}:{${bucket}}:due`, MAX_PER_BUCKET)));
  for (const entries of groups) {
    // 错误或超时仅影响本桶。未知不能作零计数，也不能抹掉其他桶的结果。
    if (!Array.isArray(entries)) { partial = true; continue; }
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
