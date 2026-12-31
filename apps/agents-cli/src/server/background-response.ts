import { createEventStreamParser } from "../llm/client.js";
import type { sessionEvents } from "./background-events.js";

export const maxResponseBytes = 1024 * 1024;
const progressIntervalMs = 2000;
type ModelTurn = { turn: number; report?: ReturnType<typeof sessionEvents> };

/** 模型和工具共用字节限制；仅模型的 SSE 正文逐帧进入普通聊天解析器。 */
export async function readEnvelope(response: Response, signal: AbortSignal, checkAbort: () => void,
  model?: ModelTurn, onReadFailure?: () => void): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("INVALID_ENVELOPE");
  const cancel = () => { void reader.cancel().catch(() => { /* 连接已断开 */ }); };
  signal.addEventListener("abort", cancel, { once: true });
  let size = 0;
  let chars = 0;
  let receivingArgs = false;
  let sequence = 0;
  let lastAt = -Infinity;
  let previous = "";
  const parser = model && /^text\/event-stream\s*(?:;|$)/iu.test(response.headers.get("content-type") ?? "")
    ? createEventStreamParser(text => { chars += Array.from(text).length; }, undefined, {
      onArguments: () => { receivingArgs = true; },
    }) : undefined;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  try {
    while (!parser?.done) {
      checkAbort();
      // 仅标记流读取失败，避免把后续 UTF-8 解码、JSON 或协议解析异常当作断流。
      const { done, value } = await reader.read().catch((error: unknown) => {
        onReadFailure?.();
        throw error;
      });
      checkAbort();
      // SSE 每个增量均带协议头，不能按所有帧的网络字节总和限制业务正文。
      if (!parser && value && (size += value.byteLength) > maxResponseBytes) throw new Error("RESPONSE_LIMIT");
      pending += decoder.decode(value, { stream: !done });
      if (parser) {
        const lines = pending.split("\n");
        pending = done ? "" : lines.pop()!;
        if (pending.length > maxResponseBytes || Buffer.byteLength(pending) > maxResponseBytes) throw new Error("RESPONSE_LIMIT");
        for (const line of lines) {
          if (Buffer.byteLength(line) > maxResponseBytes) throw new Error("RESPONSE_LIMIT");
          parser.pushLine(line);
          if (parser.done) break;
        }
        // 只根据真实增量串行回调，背压由读取端承担，不缓存回调队列。
        if (model?.report && (chars || receivingArgs) && Date.now() - lastAt >= progressIntervalMs) {
          const content = receivingArgs ? "正在接收工具参数" : `已接收 ${chars} 个字符`;
          if (content !== previous) {
            checkAbort();
            await model.report("progress", `${model.turn}:${++sequence}`, content);
            previous = content;
            lastAt = Date.now();
          }
        }
      }
      if (done) break;
    }
    checkAbort();
    if (!parser) return JSON.parse(pending);
    const envelope = parser.finish();
    if (Buffer.byteLength(JSON.stringify(envelope)) > maxResponseBytes) throw new Error("RESPONSE_LIMIT");
    return envelope;
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}
