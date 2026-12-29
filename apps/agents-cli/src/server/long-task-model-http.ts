import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';

type ModelRequest = { method: 'POST'; redirect: 'error'; signal: AbortSignal; body: string; headers: Record<string, string> };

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
        const status = res.statusCode ?? 0;
        try {
          if (status === 204 || status === 205 || status === 304) {
            res.destroy();
            resolve(new Response(null, { status }));
            return;
          }
          // 零预取，取消读取会销毁底层响应，断流则向读取方抛错。
          const stream = Readable.toWeb(res, { strategy: { highWaterMark: 0 } });
          resolve(new Response(stream as ReadableStream<Uint8Array>, { status }));
        } catch (error) {
          res.destroy();
          reject(error);
        }
      });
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
