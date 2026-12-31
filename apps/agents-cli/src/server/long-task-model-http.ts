import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { beginActivityRequest } from './long-task-activity.js';

type ModelRequest = { method: 'POST'; redirect: 'error'; signal: AbortSignal; body: string; headers: Record<string, string> };

export const modelRouteHeader = 'X-Long-Task-Route';

/** 计量代理仅允许单个固定格式的路由指纹；合并后的多值头也不合法。 */
export function validModelRoute(value: string | null | undefined): string | undefined {
  return value && /^[0-9a-f]{64}$/u.test(value) ? value : undefined;
}

/** 只供长任务计量请求使用。等待响应头和读取正文共用外部信号，不经过全局 fetch 的隐式响应头时限。 */
export const modelTransport = {
  fetch(url: string, { method, signal, body, headers }: ModelRequest): Promise<Response> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const target = new URL(url);
      const request = target.protocol === 'https:' ? httpsRequest : httpRequest;
      // 单次直连，不自动重试或跟随重定向；响应头一到就交给执行器，正文由其按需限时限量读取。
      const req = request(target, { method, signal, agent: false,
        headers: { ...headers, 'Accept-Encoding': 'identity', 'Content-Length': Buffer.byteLength(body) } }, res => {
        // 收到响应头不表示请求完成；正文消费、取消和断流分别由结束或关闭事件收尾。
        if (finish) {
          res.once('end', finish);
          res.once('close', finish);
        }
        const status = res.statusCode ?? 0;
        try {
          if (status === 204 || status === 205 || status === 304) {
            res.destroy();
            resolve(new Response(null, { status }));
            return;
          }
          // 零预取，取消读取会销毁底层响应，断流则向读取方抛错。
          const stream = Readable.toWeb(res, { strategy: { highWaterMark: 0 } });
          const routes = res.headersDistinct[modelRouteHeader.toLowerCase()];
          const route = status >= 200 && status < 300 && routes?.length === 1 ? validModelRoute(routes[0]) : undefined;
          resolve(new Response(stream as ReadableStream<Uint8Array>, { status, headers: route ? { [modelRouteHeader]: route } : {} }));
        } catch (error) {
          res.destroy();
          reject(error);
        }
      });
      const finish = beginActivityRequest('MODEL');
      if (finish) req.once('close', finish);
      req.on('error', reject);
      // 101 不经过普通响应回调，必须主动关闭升级连接并结束这次请求。
      req.once('upgrade', (_, socket) => {
        socket.destroy();
        reject(new Error('INVALID_ENVELOPE'));
      });
      req.end(body);
    });
  },
};
