import { Readable } from "node:stream";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

/** 后台 Agent 每次请求都有任务总期限兜底，长耗时拆镜工具可等待超过 360 秒。 */
export const longFetch: typeof fetch = (input, init) => new Promise<Response>((resolve, reject) => {
  const request = input instanceof Request ? input : null;
  const urlText = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const target = new URL(urlText);
  const method = init?.method ?? request?.method ?? "GET";
  const headers = new Headers(init?.headers ?? request?.headers);
  const signal = init?.signal ?? request?.signal ?? undefined;
  let body: string | Buffer | undefined;
  if (init?.body != null) {
    if (typeof init.body === "string") body = init.body;
    else if (init.body instanceof URLSearchParams) body = init.body.toString();
    else if (Buffer.isBuffer(init.body)) body = init.body;
    else if (init.body instanceof ArrayBuffer) body = Buffer.from(init.body);
    else { reject(new Error("UNSUPPORTED_BODY")); return; }
  }
  if (signal?.aborted) {
    reject(new DOMException("Aborted", "AbortError"));
    return;
  }
  const client = target.protocol === "https:" ? httpsRequest : httpRequest;
  const req = client(target, { method, headers: Object.fromEntries(headers.entries()), signal }, res => {
    // 收到响应头即交给调用者；Web 流按需读取，取消和断流均传播到底层连接。
    try {
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) for (const item of value) responseHeaders.append(key, item);
        else responseHeaders.append(key, value);
      }
      const status = res.statusCode ?? 502;
      const empty = method === "HEAD" || [204, 205, 304].includes(status);
      if (empty) res.resume();
      const stream = empty ? null : Readable.toWeb(res) as ReadableStream<Uint8Array>;
      resolve(new Response(stream, { status, statusText: res.statusMessage, headers: responseHeaders }));
    } catch (error) {
      res.destroy();
      reject(error);
    }
  });
  req.on("error", reject);
  if (body !== undefined) req.write(body);
  req.end();
});
