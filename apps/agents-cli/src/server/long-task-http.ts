import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { beginActivityRequest } from "./long-task-activity.js";
import { TRANSIENT_NETWORK_CODES } from './long-task-protocol.js';
import type { IncomingMessage, ServerResponse } from "node:http";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Json, RunCommands, Scope } from "./long-task-types.js";
import { trustedHttpHost } from "./background-runs.js";

/** 双向凭据和目标地址只从受信部署配置取得。 */
export type Peer = { providerId: string; tenantId: string; token: string; hostToken: string; baseUrl: string };

/** 用同一个聊天 token 派生长任务双向凭据；两端 token 只按用途派生，不在 JSON 配置中保存。 */
export function longTaskPeerTokens(chatToken: string): { token: string; hostToken: string } {
  const key = Buffer.from(chatToken.trim(), "utf8");
  const derive = (purpose: "service" | "callback") =>
    createHmac("sha256", key).update(`lens-background-long-v1:${purpose}`, "utf8").digest("hex");
  return { token: derive("service"), hostToken: derive("callback") };
}

export function longTaskCheckpointKey(chatToken: string): string {
  const key = Buffer.from(chatToken.trim(), "utf8");
  return createHmac("sha256", key).update("lens-background-long-v1:checkpoint", "utf8").digest("hex");
}

const MAX_BYTES = 1024 * 1024;
const MAX_STATUS_RUNS = 100;
const API_ROOT = "/internal/background-long";
export const HOST_ROOT = "/api/lens/background-long";
const RUN_ROOT = API_ROOT + "/";
/** 宿主回调中唯一按路径携带 runId 的入口是封权，固定段不能按 runId 解析。 */
const RUN_SEAL = new RegExp("^" + HOST_ROOT + "/runs/([^/]+)/seal$");
const ID = /^[A-Za-z0-9_~:-][A-Za-z0-9._~:-]*$/;

/** 允许本地模拟和可信内网使用明文 HTTP；公网仍必须 HTTPS。 */
function hostBase(peer: Peer): string {
  let url: URL;
  try { url = new URL(peer.baseUrl); } catch { throw new Error("INVALID_PEER"); }
  const trustedHttp = url.protocol === "http:" && trustedHttpHost(url.hostname);
  if ((!trustedHttp && url.protocol !== "https:") || url.username || url.password || /[?#]/.test(url.href) ||
      ![peer.providerId, peer.tenantId].every(id => typeof id === "string" && ID.test(id)) ||
      ![peer.token, peer.hostToken].every(key => typeof key === "string" && /^[!-~]+$/.test(key)) ||
      peer.token === peer.hostToken) throw new Error("INVALID_PEER");
  return url.href.endsWith("/") ? url.href.slice(0, -1) : url.href;
}

/** 双向凭据不能跨租户复用，同一租户也不能存在两条路由。 */
export function bindings(peers: Peer[]) {
  const credentials = new Set<string>();
  const routes = new Map<string, Peer>();
  for (const peer of peers) {
    hostBase(peer);
    const key = JSON.stringify([peer.providerId, peer.tenantId]);
    if (routes.has(key) || credentials.has(peer.token) || credentials.has(peer.hostToken)) {
      throw new Error("INVALID_PEER");
    }
    credentials.add(peer.token);
    credentials.add(peer.hostToken);
    routes.set(key, { ...peer });
  }
  return routes;
}

/** 按读取的字节数限制分块请求和解压后的响应，拒绝非对象及损坏的 UTF-8。 */
async function readObject(stream: AsyncIterable<Uint8Array>, inspectLimits = false, httpStatus?: number): Promise<Json> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) throw new Error("INVALID_SIZE");
    chunks.push(chunk);
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    if (httpStatus !== undefined && !text.trim()) throw new TransientHostError("EMPTY_BODY", httpStatus);
    // 仅标记启动对象的两项限制，避免 JSON.parse 将 60.0、6e1 等浮点字面量折叠成整数。
    const fractional = new WeakSet<object>();
    const value: unknown = JSON.parse(text, inspectLimits ? function(this: object, key: string, field: unknown,
      context?: { source?: string }) {
      if ((key === "maxSteps" || key === "maxTurns") && typeof field === "number" &&
          context?.source !== undefined && context.source !== String(field)) fractional.add(this);
      return field;
    } : undefined);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const body = value as Json;
      if (body.limits && typeof body.limits === "object" && fractional.has(body.limits)) throw new Error("INVALID_LIMITS");
      return body;
    }
  } catch (error) {
    if (error instanceof TransientHostError) throw error;
    if (error instanceof Error && error.message === "INVALID_LIMITS") throw error;
    throw new Error("INVALID_BODY");
  }
  throw new Error("INVALID_BODY");
}

/** 全局 fetch 的 300 秒响应头超时会截断分钟级工具调用；原生 HTTP 客户端只受显式 signal 约束。 */
function transmit(target: URL, method: string, headers: Record<string, string>, payload: string | undefined,
                 signal: AbortSignal): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const client = target.protocol === "https:" ? httpsRequest : httpRequest;
    const request = client(target, { method, headers, signal }, response => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BYTES) { request.destroy(new Error("INVALID_SIZE")); return; }
        chunks.push(chunk);
      });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks) }));
      response.on("error", reject);
    });
    request.on("error", reject);
    if (payload !== undefined) request.write(payload);
    request.end();
  });
}

/** 宿主传输可注入测试替身；默认不经过全局 fetch，避免 300 秒响应头超时。 */
export const hostTransport = {
  fetch: async (target: URL, init: { method?: string; headers?: Record<string, string>; body?: string;
                                   signal?: AbortSignal }): Promise<Response> => {
    const reply = await transmit(target, init.method ?? "GET", init.headers ?? {},
        init.body === undefined ? undefined : String(init.body), init.signal ?? new AbortController().signal);
    if (reply.status === 204 || reply.status === 205 || reply.status === 304) {
      return new Response(null, { status: reply.status });
    }
    return new Response(new Uint8Array(reply.body), { status: reply.status });
  },
};

/** 正文不能覆盖认证绑定；业务 requestId 与每次传输标识相互独立。 */
function checkScope(scope: Scope, body: Json): void {
  for (const field of ["providerId", "tenantId", "runId"] as const) {
    if (field in body && body[field] !== scope[field]) throw new Error("FORBIDDEN");
  }
}

/** 重复头不能经 Node 合并或丢弃后变为可接受的凭据。 */
function header(req: IncomingMessage, name: string): string {
  const list = req.headersDistinct[name];
  return list?.length === 1 ? list[0] : "";
}

/** 命令与只读监控共用同一套凭据和作用域校验。 */
export function authenticate(req: IncomingMessage, routes: Map<string, Peer>, runId: string): Scope {
  const providerId = header(req, "x-provider-id");
  const tenantId = header(req, "x-tenant-id");
  const peer = routes.get(JSON.stringify([providerId, tenantId]));
  const auth = Buffer.from(header(req, "authorization"));
  if (!auth.length) throw new Error("UNAUTHORIZED");
  if (!peer) throw new Error("FORBIDDEN");
  const expected = Buffer.from(`Bearer ${peer.token}`);
  if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) throw new Error("UNAUTHORIZED");
  if (header(req, "x-run-id") !== runId) throw new Error("FORBIDDEN");
  if (!ID.test(header(req, "x-request-id"))) throw new Error("INVALID_REQUEST_ID");
  return { providerId, tenantId, runId };
}

const STATUS = new Map([
  ["UNAUTHORIZED", 401], ["FORBIDDEN", 403], ["NOT_FOUND", 404], ["METHOD_NOT_ALLOWED", 405],
  ["CONFLICT", 409], ["TURN_LIMIT", 409], ["INVALID_SIZE", 413], ["UNAVAILABLE", 503],
]);

/** 同一认证范围内只读批查；只忽略不存在的记录，不外发轨迹、结果等详情。 */
async function statuses(commands: RunCommands, scope: Scope, body: Json) {
  const { runIds } = body;
  if (!Array.isArray(runIds) || !runIds.length || runIds.length > MAX_STATUS_RUNS ||
      !runIds.every((id: unknown): id is string => typeof id === "string" && ID.test(id))) {
    throw new Error("INVALID_RUN_IDS");
  }
  if (runIds[0] !== scope.runId) throw new Error("FORBIDDEN");
  const runs = await Promise.all([...new Set(runIds)].map(async runId => {
    const target = { ...scope, runId };
    try {
      const row = await commands.get(target);
      checkScope(target, row);
      const { sessionId, status, revision, attemptId, errorCode, waitReason } = row;
      return { runId, sessionId, status, revision, attemptId, errorCode, waitReason };
    } catch (error) {
      if (error instanceof Error && error.message === "NOT_FOUND") return null;
      throw error;
    }
  }));
  return { runs: runs.filter(row => row !== null) };
}

/** 仅对固定路由开放命令；单查和批查均不触发写入。 */
export function createRunHandler(commands: RunCommands, peers: Peer[]) {
  const routes = bindings(peers);
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const url = req.url ?? "";
    if (!url.startsWith(RUN_ROOT)) return false;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    try {
      if (/[?#]/.test(url)) throw new Error("INVALID_PATH");
      const [rawId, action, extra] = url.slice(RUN_ROOT.length).split("/");
      let runId: string;
      try { runId = decodeURIComponent(rawId); } catch { throw new Error("INVALID_PATH"); }
      if (!ID.test(runId)) throw new Error("INVALID_PATH");
      const scope = authenticate(req, routes, runId);
      if (extra !== undefined || (action !== undefined && !["wake", "cancel", "replies", "reconcile", "check-limits", "statuses"].includes(action))) {
        throw new Error("NOT_FOUND");
      }
      if (action === undefined && req.method === "GET") {
        if (req.headers["transfer-encoding"] || Number(req.headers["content-length"] ?? 0)) throw new Error("INVALID_BODY");
        res.end(JSON.stringify(await commands.get(scope)));
        return true;
      }
      if (req.method !== (action === undefined ? "PUT" : "POST")) throw new Error("METHOD_NOT_ALLOWED");
      if (Number(req.headers["content-length"]) > MAX_BYTES) throw new Error("INVALID_SIZE");
      if (header(req, "content-type").split(";")[0].trim().toLowerCase() !== "application/json") {
        throw new Error("INVALID_CONTENT_TYPE");
      }
      const body = await readObject(req.iterator({ destroyOnReturn: false }), action === undefined || action === "check-limits");
      checkScope(scope, body);
      if (action === "statuses") {
        res.end(JSON.stringify(await statuses(commands, scope, body)));
        return true;
      }
      const command = action === "check-limits" ? "checkLimits"
        : action === undefined ? "start" : action === "wake" ? "wake" : action === "cancel" ? "cancel"
        : action === "reconcile" ? "reconcile" : "reply";
      res.end(JSON.stringify(await commands[command](scope, body)));
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      const code = STATUS.has(message) || /^INVALID_[A-Z0-9_]+$/.test(message) ? message : "UNAVAILABLE";
      res.statusCode = STATUS.get(code) ?? 400;
      if (!req.complete) res.setHeader("Connection", "close");
      res.end(JSON.stringify({ code, retryable: res.statusCode === 503, traceId: randomUUID(), details: {} }));
    }
    return true;
  };
}

/** 保留可恢复的传输分类，不暴露宿主响应或底层错误正文。 */
export class TransientHostError extends Error {
  constructor(readonly reason: "NO_RESPONSE" | "EMPTY_BODY" | "HTTP_ERROR" = "NO_RESPONSE",
              readonly httpStatus?: number) { super("UNAVAILABLE"); }

  /** 只在明确的瞬断场景快速重试，其他服务错误仅提供通信事实。 */
  get fastRetry(): boolean {
    return this.reason !== "HTTP_ERROR" || [502, 503, 504].includes(this.httpStatus!);
  }
}

const transientNetworkCodes = new Set<string>(TRANSIENT_NETWORK_CODES);

/** 目标必须在受信前缀下；请求不跟随跳转，不重试副作用操作。 */
export async function hostRequest(peer: Peer, scope: Scope, method: string, path: string, body: Json, signal: AbortSignal): Promise<Json> {
  const base = hostBase(peer);
  if (peer.providerId !== scope.providerId || peer.tenantId !== scope.tenantId || !ID.test(scope.runId)) {
    throw new Error("FORBIDDEN");
  }
  checkScope(scope, body);
  const target = new URL(base + path);
  const [pathname] = path.split("?");
  if (!path.startsWith(HOST_ROOT + "/") || /#|%(?:2f|5c|25)/i.test(path) || target.href !== base + path ||
      !["GET", "POST", "PUT", "DELETE"].includes(method)) throw new Error("INVALID_PATH");
  const seal = RUN_SEAL.exec(pathname);
  if (seal) {
    let sealRunId: string;
    try { sealRunId = decodeURIComponent(seal[1]); } catch { throw new Error("INVALID_PATH"); }
    if (sealRunId !== scope.runId) throw new Error("FORBIDDEN");
  }
  for (const [key, value] of target.searchParams) checkScope(scope, { [key]: value });
  const payload = method === "GET" || method === "DELETE" ? undefined : JSON.stringify(body);
  if (payload && Buffer.byteLength(payload) > MAX_BYTES) throw new Error("INVALID_SIZE");
  // 宿主传输读完正文才返回；目录、查账、订阅和重试间隔均不是在途工具请求。
  const finish = method === "POST" && pathname === HOST_ROOT + "/tools/execute" ? beginActivityRequest("TOOL") : undefined;
  try {
    const response = await hostTransport.fetch(target, {
      method, signal, body: payload,
      headers: {
        Authorization: `Bearer ${peer.hostToken}`, "Content-Type": "application/json",
        "X-Provider-Id": scope.providerId, "X-Tenant-Id": scope.tenantId,
        "X-Run-Id": scope.runId, "X-Request-Id": randomUUID(),
      },
    });
    finish?.();
    if (!response.ok) {
      if (response.status === 422 && method === "PUT" && pathname.startsWith(HOST_ROOT + "/subscriptions/") && response.body) {
        const rejection = await readObject(response.body);
        if (rejection.code === "NO_WAITABLE_TASK") throw new Error("NO_WAITABLE_TASK");
        throw new Error("INVALID_WAIT");
      }
      await response.body?.cancel();
      if (response.status >= 500 || response.status === 408 || response.status === 429) {
        throw new TransientHostError("HTTP_ERROR", response.status);
      }
      throw new Error("UNAVAILABLE");
    }
    if (response.status === 204 && method === "DELETE") return {};
    if (!response.body) throw new TransientHostError("EMPTY_BODY", response.status);
    const reply = await readObject(response.body, false, response.status);
    checkScope(scope, reply);
    return reply;
  } catch (error) {
    finish?.();
    if (error instanceof TransientHostError) throw error;
    if (signal.aborted && signal.reason?.name === "TimeoutError") throw new TransientHostError();
    if (error instanceof Error && "code" in error && typeof error.code === "string" && transientNetworkCodes.has(error.code)) {
      throw new TransientHostError();
    }
    if (error instanceof Error && ["NO_WAITABLE_TASK", "INVALID_WAIT"].includes(error.message)) throw error;
    throw new Error("UNAVAILABLE");
  }
}
