import { createHash, timingSafeEqual } from "node:crypto";
import { adminPage, adminScript, adminStyle } from "./long-task-admin-page.js";
import type { createRunHandler } from "./long-task-http.js";
import type { MonitorSnapshot } from "./long-task-snapshot.js";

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
export function withMonitorRoutes(handle: ReturnType<typeof createRunHandler>, password: string | undefined,
  snapshot: () => Promise<MonitorSnapshot>): ReturnType<typeof createRunHandler> {
  const expected = password ? digest(Buffer.from(`admin:${password}`).toString("base64")) : undefined;
  return async (req, res) => {
    const path = req.url ?? "";
    const asset = assets.get(path);
    if (!asset && path !== "/admin" && path !== SNAPSHOT) return handle(req, res);

    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Vary", "Authorization");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Content-Security-Policy", policy);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    const reject = (status: number): true => {
      if (!req.complete) res.setHeader("Connection", "close");
      res.writeHead(status).end();
      return true;
    };
    if (!expected) return reject(404);
    // 先规范化目录，再发起认证，避免浏览器把 Basic 凭据作用域扩展到站点根目录。
    if (path === "/admin") {
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        return reject(405);
      }
      res.writeHead(308, { Location: ADMIN }).end();
      return true;
    }
    const auth = req.headersDistinct.authorization;
    const encoded = auth?.length === 1 ? /^Basic +([^ ]+)$/i.exec(auth[0])?.[1] : undefined;
    if (!timingSafeEqual(digest(encoded ?? ""), expected)) {
      res.setHeader("WWW-Authenticate", 'Basic realm="Agents Monitor", charset="UTF-8"');
      return reject(401);
    }
    if (req.method !== "GET") {
      res.setHeader("Allow", "GET");
      return reject(405);
    }
    if (req.headers["transfer-encoding"] || Number(req.headers["content-length"] ?? 0)) return reject(400);
    try {
      const body = asset ? asset[1]() : JSON.stringify(await snapshot());
      if (asset) res.setHeader("Content-Type", `${asset[0]}; charset=utf-8`);
      res.end(body);
      return true;
    } catch {
      // 浏览器不接收监控异常、地址或底层原始报错。
      return reject(503);
    }
  };
}
