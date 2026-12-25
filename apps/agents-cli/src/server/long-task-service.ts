import { randomUUID } from "node:crypto";
import { CommittedDelivery, stopId } from "./long-task-stop.js";
import { reportFrameworkStop } from "./long-task-events.js";
import { once } from "node:events";
import { createServer } from "node:http";
import { z } from "zod";
import { CheckpointCipher } from "./background-checkpoint.js";
import { createLongTaskCluster } from "./long-task-cluster.js";
import { createTurnExecutor, longTaskModelLimits, withinModelBudget, type LongTaskModelLimits, type LongTaskModelRoute } from "./long-task-executor.js";
import { sharedModelConnection } from "./background-runs.js";
import { createRunHandler, hostRequest, HOST_ROOT, type Peer } from "./long-task-http.js";
import { LongTaskRuntime } from "./long-task-runtime.js";
import { RedisRunStore } from "./long-task-store.js";
import { defaultLimit, longTaskLimit } from "./long-task-limits.js";
import type { HostPort, Json, Scope } from "./long-task-types.js";

const local = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const text = z.string().min(1).refine(value => value.trim() === value);
const token = z.string().regex(/^[!-~]+$/);
// Node 计时器超出有符号整型会缩短到 1 毫秒，不能允许配置溢出。
const positive = z.number().int().positive().max(0x7fffffff);
const configSchema = z.object({
  peer: z.object({ providerId: text, tenantId: text, token, hostToken: token, baseUrl: text }).strict(),
  cluster: z.object({
    seeds: z.array(z.object({ host: text, port: positive.max(65535) }).strict()).nonempty(),
    tls: z.boolean(), username: z.string(), password: z.string(),
  }).strict(),
  prefix: text, buckets: positive, checkpointKey: z.string().regex(/^[a-fA-F0-9]{64}$/),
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
  const { cluster, peer, checkpointKey } = cfg;
  if (!withinModelBudget(cfg, cfg.maxTurns)) throw new Error("INVALID_MODEL_BUDGET");
  const secrets = [peer.token, peer.hostToken, connection.apiKey, checkpointKey, cluster.password].filter(Boolean);
  if (new Set(secrets).size !== secrets.length ||
      (chatToken && secrets.some(secret => secret !== connection.apiKey && secret === chatToken)) ||
      (cluster.username && !cluster.password) ||
      (cluster.seeds.some(seed => !local.has(seed.host)) && (!cluster.tls || !cluster.password.trim()))) {
    throw new Error("INVALID_CREDENTIALS");
  }
  return { ...cfg, connection };
}

type SealingHost = HostPort & Required<Pick<HostPort, "seal" | "outcome">>;

/** 使用同一 Lens 模型连接与运行限额；模型名只从本轮目录取得，不接受请求覆盖。 */
export function createLongTaskHost(binding: Peer, limits: LongTaskModelLimits, route: LongTaskModelRoute,
  timeoutMs: number, shutdown?: AbortSignal): SealingHost {
  const peer = { ...binding };
  const execute = createTurnExecutor(peer, limits, route);
  const signal = (...extra: AbortSignal[]) => AbortSignal.any([
    AbortSignal.timeout(timeoutMs), ...extra, ...(shutdown ? [shutdown] : []),
  ]);
  const request = (scope: Scope, method: "PUT" | "DELETE", path: string, body: Json) =>
    hostRequest(peer, scope, method, `${HOST_ROOT}/${path}`, body, signal());
  return {
    checkBudget({ maxSteps, maxTurns }) {
      if (!withinModelBudget(limits, maxTurns, maxSteps)) throw new Error("INVALID_MODEL_BUDGET");
    },
    execute(input) {
      return execute({ ...input, signal: signal(input.signal) });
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
      await reportFrameworkStop(peer, scope, event, signal());
    },
    async seal(scope, reasonCode) {
      // 同一作用域和原因重试时，宿主看到的封权键和正文必须相同。
      const { runId } = scope;
      const sealId = stopId(scope, reasonCode);
      const receipt = await request(scope, "PUT", `runs/${encodeURIComponent(runId)}/seal`, { runId, sealId, reasonCode });
      if (receipt.delivered === true) {
        if (receipt.sealed !== false) throw new CommittedDelivery(undefined, undefined);
        throw new CommittedDelivery(receipt.deliveryId, receipt.receipt);
      }
      if (receipt.sealed !== true || receipt.delivered !== false) throw new Error("INVALID_SEAL");
    },
  };
}

/** 单进程不重叠扫描；关闭先停止排程，再等待已领取批次收尾。 */
export function scheduleLongTasks(tick: () => Promise<void>, tickMs: number) {
  let running: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (running) return;
    running = tick().catch(() => {
      console.error("[agents] LONG_TASK_TICK_FAILED");
    }).finally(() => { running = undefined; });
  }, tickMs).unref();
  return async () => {
    clearInterval(timer);
    await running;
  };
}

/** 单实例绑定一个宿主租户。命名空间隔离扫描索引，避免先领取再发现属于其他租户。 */
export async function startLongTaskService(raw: string, host: string, port: number, chatToken: string,
  createCluster = createLongTaskCluster, env: NodeJS.ProcessEnv = process.env) {
  const config = parseConfig(raw, chatToken, env);
  const { peer, cluster, leaseMs, retryMs, batch, maxTurns } = config;
  const shutdown = new AbortController();
  const budget = { maxSteps: config.maxSteps, maxInputBytes: config.maxInputBytes,
    maxCallCostMicros: config.maxCallCostMicros, maxRunCostMicros: config.maxRunCostMicros };
  const adapter = createLongTaskHost(peer, budget, { url: config.connection.url, token: config.connection.apiKey }, config.timeoutMs, shutdown.signal);
  const redis = createCluster({ ...cluster, username: cluster.username || undefined,
    password: cluster.password || undefined }, () => console.error("[agents] LONG_TASK_CLUSTER_ERROR"));
  const namespace = Buffer.from(JSON.stringify([peer.providerId, peer.tenantId])).toString("base64url");
  const store = new RedisRunStore(redis, `${config.prefix}:${namespace}`, config.buckets, new CheckpointCipher(config.checkpointKey));
  const runtime = new LongTaskRuntime(store, adapter, { owner: randomUUID(), leaseMs, retryMs, batch, maxTurns,
    maxSteps: config.maxSteps });
  const handle = createRunHandler(runtime, [peer]);
  // 独立入口不创建后台处理器，不回落到聊天、技能、工作区或会话文件路由。
  const server = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        ok: true, capabilities: { longTasks: true, skillsEnabled: false },
      }));
      return;
    }
    if (!await handle(req, res)) res.writeHead(404).end();
  });
  try {
    await redis.connect();
    server.listen(port, host);
    await once(server, "listening");
  } catch {
    if (redis.isOpen) await redis.disconnect();
    throw new Error("LONG_TASK_START_FAILED");
  }
  const drain = scheduleLongTasks(() => runtime.tick(), config.tickMs);
  // 两个调度器各自只允许一个批次在途，共享进程、停止信号、连接池和关闭屏障。
  const drainOutcomes = scheduleLongTasks(() => runtime.flushOutcomes(), config.tickMs);
  const address = server.address();
  const boundPort = address && typeof address === "object" ? address.port : port;
  let closing: Promise<void> | undefined;
  const close = async () => {
    shutdown.abort();
    const stopped = new Promise<void>(resolve => server.close(() => resolve()));
    try { await Promise.all([stopped, drain(), drainOutcomes()]); }
    finally { if (redis.isOpen) await redis.disconnect(); }
  };
  return { url: `http://${host}:${boundPort}`, close: () => closing ??= close() };
}
