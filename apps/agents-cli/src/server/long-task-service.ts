import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { z } from "zod";
import { CheckpointCipher } from "./background-checkpoint.js";
import { createLongTaskCluster } from "./long-task-cluster.js";
import { createTurnExecutor, longTaskModel, withinModelBudget } from "./long-task-executor.js";
import { createRunHandler, hostRequest, type Peer } from "./long-task-http.js";
import { LongTaskRuntime } from "./long-task-runtime.js";
import { RedisRunStore } from "./long-task-store.js";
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
  model: longTaskModel,
  tickMs: positive, leaseMs: positive, retryMs: positive, batch: positive, maxTurns: positive, timeoutMs: positive,
}).strict();

/** 仅解析受信部署配置；错误不含原始 JSON、密码、地址或目录。 */
function parseConfig(raw: string, chatToken: string) {
  try {
    const cfg = configSchema.parse(JSON.parse(raw));
    const { cluster, peer, model, checkpointKey } = cfg;
    if (!withinModelBudget(model, cfg.maxTurns)) throw new Error("INVALID_MODEL_BUDGET");
    const secrets = [peer.token, peer.hostToken, model.token, checkpointKey, cluster.password, chatToken].filter(Boolean);
    if (new Set(secrets).size !== secrets.length ||
        (cluster.username && !cluster.password) ||
        (cluster.seeds.some(seed => !local.has(seed.host)) && (!cluster.tls || !cluster.password.trim()))) {
      throw new Error("INVALID_CREDENTIALS");
    }
    return cfg;
  } catch {
    throw new Error("INVALID_LONG_TASK_CONFIG");
  }
}

type Model = z.infer<typeof configSchema>["model"];
type SealingHost = HostPort & { seal(scope: Scope, reasonCode: string): Promise<void> };

/** 两种模式共享同一执行器，凭据和模型均不从任务请求或聊天配置读取。 */
export function createLongTaskHost(binding: Peer, model: Model, timeoutMs: number, shutdown?: AbortSignal): SealingHost {
  const peer = { ...binding };
  const execute = createTurnExecutor(peer, model);
  const signal = (...extra: AbortSignal[]) => AbortSignal.any([
    AbortSignal.timeout(timeoutMs), ...extra, ...(shutdown ? [shutdown] : []),
  ]);
  const request = (scope: Scope, method: "PUT" | "DELETE", path: string, body: Json) =>
    hostRequest(peer, scope, method, `/agent/v1/${path}`, body, signal());
  return {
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
    async seal(scope, reasonCode) {
      // 同一作用域和原因重试时，宿主看到的封权键和正文必须相同。
      const { providerId, tenantId, runId } = scope;
      const sealId = createHash("sha256").update(JSON.stringify([providerId, tenantId, runId, reasonCode])).digest("hex");
      const receipt = await request(scope, "PUT", `runs/${encodeURIComponent(runId)}/seal`, { runId, sealId, reasonCode });
      if (receipt.delivered === true) throw new Error("ALREADY_COMMITTED");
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
  createCluster = createLongTaskCluster) {
  const config = parseConfig(raw, chatToken);
  const { peer, cluster, leaseMs, retryMs, batch, maxTurns } = config;
  const shutdown = new AbortController();
  const adapter = createLongTaskHost(peer, config.model, config.timeoutMs, shutdown.signal);
  const redis = createCluster({ ...cluster, username: cluster.username || undefined,
    password: cluster.password || undefined }, () => console.error("[agents] LONG_TASK_CLUSTER_ERROR"));
  const namespace = Buffer.from(JSON.stringify([peer.providerId, peer.tenantId])).toString("base64url");
  const store = new RedisRunStore(redis, `${config.prefix}:${namespace}`, config.buckets, new CheckpointCipher(config.checkpointKey));
  const runtime = new LongTaskRuntime(store, adapter, { owner: randomUUID(), leaseMs, retryMs, batch, maxTurns });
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
  const address = server.address();
  const boundPort = address && typeof address === "object" ? address.port : port;
  let closing: Promise<void> | undefined;
  const close = async () => {
    shutdown.abort();
    const stopped = new Promise<void>(resolve => server.close(() => resolve()));
    try { await Promise.all([stopped, drain()]); }
    finally { if (redis.isOpen) await redis.disconnect(); }
  };
  return { url: `http://${host}:${boundPort}`, close: () => closing ??= close() };
}
