import { randomUUID } from "node:crypto";
import { cancelMessage, CommittedDelivery, stopId, stopTrace } from "./long-task-stop.js";
import { reportFrameworkStop } from "./long-task-events.js";
import { once } from "node:events";
import { createServer } from "node:http";
import { z } from "zod";
import { CheckpointCipher } from "./background-checkpoint.js";
import { createLongTaskRedis, type LongTaskRedis } from "./long-task-redis.js";
import { createTurnExecutor, longTaskModelLimits, withinModelBudget, type LongTaskModelLimits, type LongTaskModelRoute } from "./long-task-executor.js";
import { lensLlmHostRoot, sharedModelConnection } from "./background-runs.js";
import { createRunHandler, hostRequest, HOST_ROOT, longTaskCheckpointKey, longTaskPeerTokens, type Peer } from "./long-task-http.js";
import { LongTaskRuntime } from "./long-task-runtime.js";
import { LongTaskActivity } from "./long-task-activity.js";
import { LongTaskMonitor } from "./long-task-monitor.js";
import { withMonitorRoutes } from "./long-task-admin.js";
import { RedisRunStore } from "./long-task-store.js";
import { defaultLimit, longTaskLimit } from "./long-task-limits.js";
import type { HostPort, Json, Scope } from "./long-task-types.js";

const text = z.string().min(1).refine(value => value.trim() === value);
// Node 计时器超出有符号整型会缩短到 1 毫秒，不能允许配置溢出。
const positive = z.number().int().positive().max(0x7fffffff);

/** Lens 长任务默认运行参数集中定义；显式 AGENTS_LONG_TASK_CONFIG 的字段优先。 */
export const LONG_TASK_DEFAULTS = {
  providerId: "lens", tenantId: "default",
  prefix: "lens:canvas:agent:long", buckets: 16,
  maxSteps: defaultLimit, maxInputBytes: 500000, maxCallCostMicros: 1, maxRunCostMicros: 9600,
  tickMs: 1000, leaseMs: 60000, retryMs: 1000, batch: 500, maxTurns: defaultLimit, timeoutMs: 600000,
} as const;

/** 按环境解析是否启用长任务并返回配置 JSON；false 显式关闭，非 Lens 普通 chat 不自动启用。 */
export function resolveLongTaskConfig(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const rawEnabled = env.AGENTS_LONG_TASK_ENABLED?.trim().toLowerCase();
  let enabled: boolean | undefined;
  if (rawEnabled === undefined || rawEnabled === "") enabled = undefined;
  else if (rawEnabled === "true") enabled = true;
  else if (rawEnabled === "false") enabled = false;
  else throw new Error("INVALID_LONG_TASK_CONFIG");
  if (enabled === false) return undefined;
  if (env.AGENTS_LONG_TASK_CONFIG !== undefined) return env.AGENTS_LONG_TASK_CONFIG;
  const baseUrl = lensLlmHostRoot(env.AGENTS_API_BASE_URL);
  const hasRedis = Boolean(env.AGENTS_REDIS_URL?.trim() || env.REDIS_URL?.trim());
  // 默认自动启用只在既有 Lens 代理与 Redis 都已配齐时生效，避免影响本地/测试通用 chat。
  if (baseUrl && hasRedis) {
    const d = LONG_TASK_DEFAULTS;
    return JSON.stringify({
      peer: { providerId: d.providerId, tenantId: d.tenantId, baseUrl },
      prefix: d.prefix, buckets: d.buckets,
      maxSteps: d.maxSteps, maxInputBytes: d.maxInputBytes, maxCallCostMicros: d.maxCallCostMicros, maxRunCostMicros: d.maxRunCostMicros,
      tickMs: d.tickMs, leaseMs: d.leaseMs, retryMs: d.retryMs, batch: d.batch, maxTurns: d.maxTurns, timeoutMs: d.timeoutMs,
    });
  }
  if (enabled === true) throw new Error("INVALID_LONG_TASK_CONFIG");
  return undefined;
}

const configSchema = z.object({
  peer: z.object({ providerId: text, tenantId: text, baseUrl: text }).strict(),
  prefix: text, buckets: positive, checkpointKey: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
  ...longTaskModelLimits.shape,
  tickMs: positive, leaseMs: positive, retryMs: positive, batch: positive, maxTurns: longTaskLimit.default(defaultLimit), timeoutMs: positive,
}).strict();

/** 仅解析受信部署配置；错误不含原始 JSON、密码、地址或目录。 */
function parseConfig(raw: string, chatToken: string, env: NodeJS.ProcessEnv = process.env) {
  let cfg;
  try {
    cfg = configSchema.parse(JSON.parse(raw));
  } catch (error) {
    if (error instanceof z.ZodError && error.issues.some(issue =>
      issue.path.join(".") === "maxTurns" || issue.path.join(".") === "maxSteps")) {
      throw new Error("INVALID_LIMITS");
    }
    throw new Error("INVALID_LONG_TASK_CONFIG");
  }
  const connection = sharedModelConnection(env, chatToken);
  if (!connection) throw new Error("INVALID_MODEL_CONFIG");
  const { peer: configuredPeer } = cfg;
  if (!withinModelBudget(cfg, cfg.maxTurns)) throw new Error("INVALID_MODEL_BUDGET");
  // 显式 JSON checkpointKey 优先，其次可选环境变量，最后从同一 internal token 的独立域派生。
  const envCheckpoint = env.AGENTS_LONG_TASK_CHECKPOINT_KEY?.trim();
  const checkpointKey = cfg.checkpointKey ?? (envCheckpoint || longTaskCheckpointKey(chatToken));
  if (!/^[a-fA-F0-9]{64}$/.test(checkpointKey)) throw new Error("INVALID_LONG_TASK_CONFIG");
  // 三路只配置一个聊天 token；长任务双向凭据从它按用途派生，不再允许 JSON 配置 token/hostToken。
  const credentials = longTaskPeerTokens(chatToken);
  const secrets = [credentials.token, credentials.hostToken, connection.apiKey, checkpointKey].filter(Boolean);
  if (new Set(secrets).size !== secrets.length ||
      (chatToken && secrets.some(secret => secret !== connection.apiKey && secret === chatToken))) {
    throw new Error("INVALID_CREDENTIALS");
  }
  // 与 chat 一样只取一个 Redis 地址，优先 AGENTS_REDIS_URL，否则 REDIS_URL。
  const redisUrl = env.AGENTS_REDIS_URL?.trim() || env.REDIS_URL?.trim();
  if (!redisUrl) throw new Error("INVALID_REDIS_CONFIG");
  const peer: Peer = { ...configuredPeer, ...credentials };
  return { ...cfg, peer, connection, redisUrl, checkpointKey };
}

type SealingHost = HostPort & Required<Pick<HostPort, "seal" | "outcome">>;

/** 使用同一 Lens 模型连接与运行限额；模型名只从本轮目录取得，不接受请求覆盖。 */
export function createLongTaskHost(binding: Peer, limits: LongTaskModelLimits, route: LongTaskModelRoute,
  timeoutMs: number, shutdown?: AbortSignal): SealingHost {
  const peer = { ...binding };
  const signal = (parent = shutdown) => AbortSignal.any([
    AbortSignal.timeout(timeoutMs), ...(parent ? [parent] : []),
  ]);
  const execute = createTurnExecutor(peer, limits, route, undefined, signal);
  const request = (scope: Scope, method: "PUT" | "DELETE", path: string, body: Json) =>
    hostRequest(peer, scope, method, `${HOST_ROOT}/${path}`, body, signal());
  return {
    checkBudget({ maxSteps, maxTurns }) {
      if (!withinModelBudget(limits, maxTurns, maxSteps)) throw new Error("INVALID_MODEL_BUDGET");
    },
    execute(input) {
      // 整轮只合并停机和租约取消；执行器按任务绝对截止时间控制工具预算。
      return execute(shutdown ? { ...input, signal: AbortSignal.any([input.signal, shutdown]) } : input);
    },
    async register(scope, spec) {
      if (typeof spec.waitId !== "string" || !spec.waitId || spec.runId !== scope.runId || !spec.specDigest) {
        throw new Error("INVALID_WAIT");
      }
      const receipt = await request(scope, "PUT", `subscriptions/${encodeURIComponent(spec.waitId)}`, spec);
      if (receipt.waitId !== spec.waitId || receipt.specDigest !== spec.specDigest || receipt.runId !== scope.runId) {
        throw new Error("INVALID_SUBSCRIPTION");
      }
      if (receipt.state === "REJECTED" && receipt.errorCode === "NO_WAITABLE_TASK") throw new Error("NO_WAITABLE_TASK");
      if (typeof receipt.state !== "string" || !["ACTIVE", "FIRED", "ACKED"].includes(receipt.state)) {
        throw new Error("INVALID_SUBSCRIPTION");
      }
    },
    async revoke(scope, waitId) {
      const receipt = await request(scope, "DELETE", `subscriptions/${encodeURIComponent(waitId)}?runId=${encodeURIComponent(scope.runId)}`, {});
      if (receipt.waitId !== waitId || receipt.runId !== scope.runId || typeof receipt.state !== "string" ||
          !["REVOKED", "FIRED", "ACKED", "REJECTED"].includes(receipt.state)) throw new Error("INVALID_REVOKE");
    },
    async verify(scope, deliveryId, evidence) {
      const receipt = await request(scope, "PUT", `deliveries/${encodeURIComponent(deliveryId)}`, {
        runId: scope.runId, deliveryId, evidence,
      });
      if (typeof receipt.accepted !== "boolean" || (receipt.deliveryId !== undefined && receipt.deliveryId !== deliveryId)) {
        throw new Error("INVALID_DELIVERY");
      }
      return receipt;
    },
    async inspect(scope, body) {
      return hostRequest(peer, scope, "POST", `${HOST_ROOT}/tools/receipts`, body, signal());
    },
    async outcome(scope, event) {
      // 旧实例的待发事件可能直接从队列恢复，不经过本次运行的停止快照。
      const trace = stopTrace(event.trace, event.errorCode);
      await reportFrameworkStop(peer, scope, { ...event, trace }, signal());
    },
    async seal(scope, reasonCode, errMsg, cancelReason) {
      if (reasonCode === "CANCELLED") errMsg = cancelMessage(cancelReason);
      // 同一作用域和原因重试时，宿主看到的封权键和正文必须相同。
      const { runId } = scope;
      const sealId = stopId(scope, reasonCode);
      const receipt = await request(scope, "PUT", `runs/${encodeURIComponent(runId)}/seal`, { runId, sealId, reasonCode,
        ...(reasonCode === "CANCELLED" ? { cancelReason } : {}),
        ...(errMsg !== undefined ? { errMsg } : {}) });
      if (receipt.delivered === true) {
        if (receipt.sealed !== false) throw new CommittedDelivery(undefined, undefined);
        throw new CommittedDelivery(receipt.deliveryId, receipt.receipt);
      }
      if (receipt.sealed !== true || receipt.delivered !== false) throw new Error("INVALID_SEAL");
    },
  };
}

/** 扫描互斥；关闭先阻止新派发，再等扫描和在途任务全部收尾。 */
export function scheduleLongTasks(tick: (signal: AbortSignal) => Promise<void>, tickMs: number, drain?: () => Promise<void>) {
  const controller = new AbortController();
  let running: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (running) return;
    running = tick(controller.signal).catch(() => {
      console.error("[agents] LONG_TASK_TICK_FAILED");
    }).finally(() => { running = undefined; });
  }, tickMs).unref();
  return async () => {
    clearInterval(timer);
    controller.abort();
    await running;
    await drain?.();
  };
}

/** 可挂载到同实例 HTTP server 的长任务协议服务；start() 必须在监听成功后调用。 */
export type LongTaskService = {
  handle: ReturnType<typeof createRunHandler>;
  start: () => void;
  close: () => Promise<void>;
  capabilities: { longTasks: true };
};

/** 解析配置、连接 Redis 并构造长任务 handler；调度由调用方在监听成功后 start()。 */
export async function createLongTaskService(raw: string, chatToken: string,
  createRedis: (url: string) => LongTaskRedis = createLongTaskRedis, env: NodeJS.ProcessEnv = process.env): Promise<LongTaskService> {
  const config = parseConfig(raw, chatToken, env);
  const { peer, leaseMs, retryMs, batch, maxTurns, redisUrl } = config;
  const shutdown = new AbortController();
  const budget = { maxSteps: config.maxSteps, maxInputBytes: config.maxInputBytes,
    maxCallCostMicros: config.maxCallCostMicros, maxRunCostMicros: config.maxRunCostMicros };
  const adapter = createLongTaskHost(peer, budget, { url: config.connection.url, token: config.connection.apiKey }, config.timeoutMs, shutdown.signal);
  const redis = createRedis(redisUrl);
  const namespace = Buffer.from(JSON.stringify([peer.providerId, peer.tenantId])).toString("base64url");
  const prefix = `${config.prefix}:${namespace}`;
  const store = new RedisRunStore(redis, prefix, config.buckets, new CheckpointCipher(config.checkpointKey));
  const activity = new LongTaskActivity();
  const runtime = new LongTaskRuntime(store, adapter, { owner: randomUUID(), leaseMs, retryMs, batch, maxTurns,
    maxSteps: config.maxSteps }, activity);
  // 管理入口单独启用；口令与受信凭据冲突时只关闭管理入口，不改变已有服务认证。
  const password = env.AGENTS_ADMIN_PASSWORD;
  const reserved = [chatToken.trim(), peer.token, peer.hostToken, config.connection.apiKey, config.checkpointKey,
    env.AGENTS_BACKGROUND_CHECKPOINT_KEY, redisUrl];
  const enabled = password?.trim() && !reserved.includes(password.trim());
  let monitor: LongTaskMonitor | undefined;
  let monitoring = false;
  const handle = withMonitorRoutes(createRunHandler(runtime, [peer]), enabled ? password : undefined, async () => {
    if (!monitoring || !monitor) throw new Error("MONITOR_UNAVAILABLE");
    return monitor.snapshot();
  });
  try {
    await redis.connect();
  } catch {
    if (redis.isOpen) await redis.disconnect();
    throw new Error("LONG_TASK_START_FAILED");
  }
  let stopTick: (() => Promise<void>) | undefined;
  let stopOutcomes: (() => Promise<void>) | undefined;
  let started = false;
  let closed = false;
  const start = () => {
    if (started || closed) return;
    started = true;
    // 任务按空位补充，通知独立成批投递；两者共用连接关闭屏障。
    stopTick = scheduleLongTasks(signal => runtime.dispatch(signal), config.tickMs, () => runtime.drain());
    stopOutcomes = scheduleLongTasks(() => runtime.flushOutcomes(), config.tickMs);
    // 监听和调度完成后再启动旁路采样，监控不可用不影响任务派发。
    try {
      monitor = new LongTaskMonitor(redis, prefix, config.buckets, batch, activity, env);
      monitor.start();
      monitoring = true;
    } catch {
      console.error("[agents] LONG_TASK_MONITOR_START_FAILED");
    }
  };
  let closing: Promise<void> | undefined;
  const close = async () => {
    closed = true;
    shutdown.abort();
    try { await Promise.all([stopTick?.(), stopOutcomes?.()]); }
    finally {
      try { await monitor?.close(); }
      catch { console.error("[agents] LONG_TASK_MONITOR_CLOSE_FAILED"); }
      if (redis.isOpen) await redis.disconnect();
    }
  };
  return { handle, start, close: () => closing ??= close(), capabilities: { longTasks: true } };
}

/** 独立推进入口：与 createLongTaskService 相同，但自带 server 和 health；同实例挂载由 http-server 负责。 */
export async function startLongTaskService(raw: string, host: string, port: number, chatToken: string,
  createRedis: (url: string) => LongTaskRedis = createLongTaskRedis, env: NodeJS.ProcessEnv = process.env) {
  const service = await createLongTaskService(raw, chatToken, createRedis, env);
  const server = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        ok: true, capabilities: { ...service.capabilities, skillsEnabled: false },
      }));
      return;
    }
    if (!await service.handle(req, res)) res.writeHead(404).end();
  });
  try {
    server.listen(port, host);
    await once(server, "listening");
  } catch {
    await service.close().catch(() => undefined);
    throw new Error("LONG_TASK_START_FAILED");
  }
  service.start();
  const address = server.address();
  const boundPort = address && typeof address === "object" ? address.port : port;
  let closing: Promise<void> | undefined;
  const close = async () => {
    const stopped = new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.all([stopped, service.close()]);
  };
  return { url: `http://${host}:${boundPort}`, close: () => closing ??= close() };
}
