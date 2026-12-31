import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import type { LongTaskActivity } from "./long-task-activity.js";
import type { LongTaskRedis } from "./long-task-redis.js";
import { instanceName, instanceSchema, instanceVersion, MAX_INSTANCES, MAX_INSTANCE_BYTES, readStages,
  type Instance, type MonitorSnapshot } from "./long-task-snapshot.js";

export type { MonitorSnapshot };

const HEARTBEAT_MS = 5_000;
const OFFLINE_MS = 3 * HEARTBEAT_MS;
const RETENTION_MS = 60_000;
const REDIS_TIMEOUT_MS = 1_000;

// 用 Redis 时钟判断新鲜度，避免主机时钟偏差。额外保留一条作为超过展示上限的标识。
// 同槽索引与快照原子更新；最后一个实例离线后，两键由 Redis 自行过期。
const publish = `
local index, data = KEYS[1], KEYS[2]
local id, payload, ttl, limit = unpack(ARGV)
local time = redis.call("TIME")
local now = time[1] * 1000 + math.floor(time[2] / 1000)
redis.call("ZADD", index, now, id)
redis.call("HSET", data, id, payload)
local function remove(ids)
  if #ids > 0 then
    redis.call("HDEL", data, unpack(ids))
    redis.call("ZREM", index, unpack(ids))
  end
end
remove(redis.call("ZRANGEBYSCORE", index, "-inf", now - ttl, "LIMIT", 0, limit))
remove(redis.call("ZRANGE", index, 0, -limit - 1))
redis.call("PEXPIRE", index, ttl)
redis.call("PEXPIRE", data, ttl)
return 1`;

// 仅读心跳索引和快照，不从任务记录读取正文。
const collect = `
local time = redis.call("TIME")
local now = time[1] * 1000 + math.floor(time[2] / 1000)
local ids = redis.call("ZREVRANGE", KEYS[1], 0, ARGV[1], "WITHSCORES")
local result = {}
for i = 1, #ids, 2 do
  local age = now - ids[i + 1]
  if age < tonumber(ARGV[2]) then
    local payload = redis.call("HGET", KEYS[2], ids[i])
    table.insert(result, {ids[i], age, payload or false})
  end
end
return result`;

/** 限制调用等待时间；底层命令未完成前不再发送同类请求，避免阻塞积压。 */
async function bounded<T>(operation: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("MONITOR_TIMEOUT")), REDIS_TIMEOUT_MS);
  });
  try { return await Promise.race([operation, timeout]); }
  finally { clearTimeout(timer); }
}

/** 仅在长任务服务内采集进程资源与占槽状态，独立于调度和失败门禁。 */
export class LongTaskMonitor {
  private readonly id = randomUUID();
  private readonly name: string;
  private readonly version: string;
  private readonly keys: string[];
  private readonly delay = monitorEventLoopDelay();
  private timer?: NodeJS.Timeout;
  private closed = false;
  private writing = false;
  private reading?: Promise<MonitorSnapshot>;
  private pendingReads = 0;
  private lastProbeOk = false;
  private previous?: { at: number; cpu: NodeJS.CpuUsage };
  private cpuPercent: number | null = null;
  private loopDelayMs: number | null = null;
  private publishFailed = false;

  /** prefix 复用宿主和租户已隔离的运行前缀，连接由服务关闭。 */
  constructor(private readonly redis: LongTaskRedis, private readonly prefix: string,
    private readonly buckets: number, private readonly capacity: number,
    private readonly activity: LongTaskActivity, env: NodeJS.ProcessEnv) {
    this.keys = [`${prefix}:{monitor}:index`, `${prefix}:{monitor}:instances`];
    this.name = instanceName.catch("unknown").parse(env.AGENTS_INSTANCE_NAME?.trim() || hostname());
    this.version = instanceVersion.catch("unknown").parse(env.AGENTS_CLI_VERSION?.trim());
  }

  /** 启动时立即登记，定时采样不随页面访问频率变化。 */
  start(): void {
    if (this.timer || this.closed) return;
    this.delay.enable();
    this.timer = setInterval(() => this.heartbeat(), HEARTBEAT_MS).unref();
    this.heartbeat();
  }

  /** 停止采样，显式标记下线；连接故障时依靠过期机制回收。 */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.delay.disable();
    if (!this.timer) return;
    clearInterval(this.timer);
    if (!this.redis.isReady) return;
    try { await bounded(this.write(false, null)); }
    catch { console.error("[agents] MONITOR_OFFLINE_FAILED"); }
  }

  /** CPU 按单核 100% 计算，首个采样区间未完成时不填零。 */
  private heartbeat(): void {
    const at = performance.now(), cpu = process.cpuUsage();
    if (this.previous && at > this.previous.at) {
      const micros = cpu.user - this.previous.cpu.user + cpu.system - this.previous.cpu.system;
      this.cpuPercent = micros / (at - this.previous.at) / 10;
    }
    this.previous = { at, cpu };
    this.loopDelayMs = Number.isFinite(this.delay.mean) ? this.delay.mean / 1e6 : null;
    this.delay.reset();
    if (!this.redis.isReady || this.writing) return;
    this.writing = true;
    void bounded(this.sendHeartbeat().finally(() => { this.writing = false; }))
      .then(() => { this.publishFailed = false; }, () => { this.publishFailed = true; });
  }

  /** 只记录本次 Redis 往返耗时，不保存地址、命令参数或错误详情。 */
  private async latency(): Promise<number> {
    const start = performance.now();
    await this.redis.ping();
    return performance.now() - start;
  }

  /** 停机时跳过尚未完成探测的心跳，防止重新上线。 */
  private async sendHeartbeat(): Promise<void> {
    const latency = await this.latency();
    if (!this.closed && latency < REDIS_TIMEOUT_MS) await this.write(true, latency);
  }

  /** 由活动计量器提供真实在途数，内存与运行时长为整个进程指标。 */
  private local(online: boolean, redisReady: boolean, redisLatencyMs: number | null): Instance {
    const { rss, heapUsed, heapTotal } = process.memoryUsage();
    return instanceSchema.parse({
      id: this.id, name: this.name, version: this.version, online, startedAt: Math.floor(performance.timeOrigin),
      sampledAt: Date.now(), uptimeSec: Math.floor(process.uptime()), capacity: this.capacity,
      cpuPercent: this.cpuPercent, loopDelayMs: this.loopDelayMs, rssBytes: rss,
      heapUsedBytes: heapUsed, heapTotalBytes: heapTotal, redisReady, redisLatencyMs,
      ...this.activity.snapshot(),
    });
  }

  /** 写入最新采样，额外的一条索引用于读端识别实例截断。 */
  private async write(online: boolean, latency: number | null): Promise<void> {
    const payload = JSON.stringify(this.local(online, true, latency));
    if (Buffer.byteLength(payload) > MAX_INSTANCE_BYTES) throw new Error("MONITOR_INSTANCE_TOO_LARGE");
    await this.redis.eval(publish, { keys: this.keys,
      arguments: [this.id, payload, String(RETENTION_MS), String(MAX_INSTANCES + 1)] });
  }

  /** 超时只结束本轮等待；底层命令真正结束前保留屏障，迟到结果不能进入下一轮。 */
  private async read<T>(run: () => Promise<T>): Promise<T | null> {
    this.pendingReads++;
    const operation = Promise.resolve().then(run).finally(() => { this.pendingReads--; });
    try { return await bounded(operation); }
    catch { return null; }
  }

  /** 并发刷新共用同一轮和截止时间，上一轮超时未排空时只取本机现场值。 */
  async snapshot(): Promise<MonitorSnapshot> {
    if (!this.closed && this.redis.isReady) {
      if (this.reading) return this.reading;
      if (!this.pendingReads) {
        this.reading = this.aggregate().finally(() => { this.reading = undefined; });
        return this.reading;
      }
    }
    // 连接就绪不代表探测成功；上轮命令滞留时，不能把超时误报成恢复。
    if (this.closed || !this.redis.isReady) this.lastProbeOk = false;
    const local = this.local(!this.closed, this.lastProbeOk, null);
    return { sampledAt: local.sampledAt, partial: true, stages: null, instances: [local] };
  }

  /** 本机现场值优先；每个同租户进程至多一条，过期只展示最后样本。 */
  private async aggregate(): Promise<MonitorSnapshot> {
    const [latency, index, summary] = await Promise.all([
      this.read(() => this.latency()),
      this.read(() => this.redis.eval(collect, { keys: this.keys,
        arguments: [String(MAX_INSTANCES), String(RETENTION_MS)] })),
      readStages(this.prefix, this.buckets, (key, end) => this.read(() => this.redis.zRange(key, 0, end))),
    ]);
    this.lastProbeOk = latency !== null;
    const local = this.local(!this.closed, this.lastProbeOk, latency);
    if (latency === null) return { sampledAt: local.sampledAt, partial: true, stages: null, instances: [local] };
    const entries = Array.isArray(index) ? index : [];
    const instances = [local];
    let partial = !Array.isArray(index) || summary.partial || this.publishFailed || local.truncated;
    for (const entry of entries) {
      if (!Array.isArray(entry)) { partial = true; continue; }
      const [id, age, payload] = entry;
      if (id === this.id) continue;
      if (instances.length >= MAX_INSTANCES || typeof age !== 'number' || !Number.isFinite(age) || age < 0 ||
          typeof payload !== "string" || Buffer.byteLength(payload) > MAX_INSTANCE_BYTES) {
        partial = true; continue;
      }
      try {
        const remote = instanceSchema.parse(JSON.parse(payload));
        if (remote.id !== id) { partial = true; continue; }
        if (remote.truncated) partial = true;
        instances.push({ ...remote, online: remote.online && age <= OFFLINE_MS });
      } catch { partial = true; }
    }
    return { sampledAt: local.sampledAt, partial, stages: summary.stages, instances };
  }
}
