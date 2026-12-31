import { createHash, timingSafeEqual } from "node:crypto";
import { adminPage, adminScript, adminStyle } from "./long-task-admin-page.js";
import { authenticate, bindings, type createRunHandler, type Peer } from "./long-task-http.js";
import type { MonitorSnapshot } from "./long-task-snapshot.js";

const INTERNAL = "/internal/background-long/monitor/snapshot";
const ADMIN = "/admin/";
const SNAPSHOT = ADMIN + "api/snapshot";
const assets = new Map<string, [string, () => string]>([
  [ADMIN, ["text/html", adminPage]],
  [ADMIN + "app.js", ["text/javascript", adminScript]],
  [ADMIN + "app.css", ["text/css", adminStyle]],
]);
const policy = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** 比较固定长度摘要，避免按口令长度或匹配前缀提前返回。 */
function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/** 仅接管监控白名单；长任务及其他请求原样交给既有处理器。 */
export function withMonitorRoutes(handle: ReturnType<typeof createRunHandler>, peer: Peer, password: string | undefined,
  snapshot: () => Promise<MonitorSnapshot>): ReturnType<typeof createRunHandler> {
  const routes = bindings([peer]);
  const expected = password ? digest(Buffer.from(`admin:${password}`).toString("base64")) : undefined;
  return async (req, res) => {
    const path = req.url ?? "";
    const asset = assets.get(path);
    if (!asset && path !== "/admin" && path !== SNAPSHOT && path !== INTERNAL) return handle(req, res);

    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", policy);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    const reject = (status: number, code: string): true => {
      if (!req.complete) res.setHeader("Connection", "close");
      res.writeHead(status).end(path === INTERNAL ? JSON.stringify({ code }) : undefined);
      return true;
    };
    if (path === INTERNAL) {
      // 与任务命令共享租户绑定、重复头检查和双向凭据边界。
      try { authenticate(req, routes, "monitor"); }
      catch (error) {
        if (error instanceof Error && error.message === "FORBIDDEN") return reject(403, "FORBIDDEN");
        if (error instanceof Error && error.message === "INVALID_REQUEST_ID") return reject(400, "INVALID_REQUEST_ID");
        return reject(401, "UNAUTHORIZED");
      }
    } else {
      if (!expected) return reject(404, "NOT_FOUND");
      // 先规范化目录，再发起认证，避免浏览器把 Basic 凭据作用域扩展到站点根目录。
      if (path === "/admin" && req.method === "GET") {
        res.writeHead(308, { Location: ADMIN }).end();
        return true;
      }
      const auth = req.headersDistinct.authorization;
      const encoded = auth?.length === 1 ? /^Basic +([^ ]+)$/i.exec(auth[0])?.[1] : undefined;
      if (!timingSafeEqual(digest(encoded ?? ""), expected)) {
        res.setHeader("WWW-Authenticate", 'Basic realm="Agents Monitor", charset="UTF-8"');
        return reject(401, "UNAUTHORIZED");
      }
    }
    if (req.method !== "GET") {
      res.setHeader("Allow", "GET");
      return reject(405, "METHOD_NOT_ALLOWED");
    }
    if (req.headers["transfer-encoding"] || Number(req.headers["content-length"] ?? 0)) return reject(400, "INVALID_BODY");
    try {
      const body = asset ? asset[1]() : JSON.stringify(await snapshot());
      if (asset) res.setHeader("Content-Type", `${asset[0]}; charset=utf-8`);
      res.end(body);
      return true;
    } catch {
      // 不将监控异常、地址或底层原始报错传回浏览器和宿主。
      return reject(503, "UNAVAILABLE");
    }
  };
}
