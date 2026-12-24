import type { ToolCall } from "../types/index.js";
import type { ToolPolicy } from "./background-tools.js";

type EventRole = "progress" | "model" | "assistant" | "call" | "tool" | "result" | "error";
type EventIdentity = {
  attemptId: string; claimVersion: number; scope: string; skill: string; packageDigest: string; sessionId: string;
};
const maxChars = 16000;
const privateField = /^(?:reasoning(?:_?content|_?details)?|thinking|authorization|(?:api|signing)_?key|(?:access|refresh|auth)?_?token|password|secret|cookie|toolSignature|toolGrant)$/iu;

/** 只保留公开段；未闭合的思考块一直隐藏到末尾。 */
export function publicText(text: string): string {
  let depth = 0;
  let start = 0;
  let visible = "";
  for (const tag of text.matchAll(/<\/?think\b[^>]*>/giu)) {
    if (!depth) visible += text.slice(start, tag.index);
    if (tag[0].startsWith("</")) {
      if (!depth) visible = "";
      else depth--;
    } else depth++;
    start = tag.index! + tag[0].length;
  }
  return depth ? visible : visible + text.slice(start);
}

/** 事件不携带原始响应、头部、错误正文或私有字段。 */
export function eventContent(text: string, secrets: string[], role: EventRole): string {
  const clean = (value: string) => {
    let result = publicText(value).replace(/\bBearer\s+[^\s"',;]+/giu, "[已隐藏]");
    for (const secret of secrets) result = result.replaceAll(secret, "[已隐藏]");
    return result;
  };
  let content: string;
  if (/^\s*[\[{]/u.test(text)) {
    try {
      const value: unknown = JSON.parse(text);
      content = JSON.stringify(value, (key, item: unknown) => {
        if (privateField.test(key) || clean(key) !== key) return undefined;
        return typeof item === "string" ? clean(item) : item;
      });
    } catch (error) {
      if (!(error instanceof SyntaxError) || role === "call") throw new Error("INVALID_EVENT_CONTENT");
      content = clean(text);
    }
  } else content = clean(text);
  if (content.length <= maxChars) return content;
  // 参数不能截成无效 JSON，也不能让模型调用使用被截断的参数。
  if (role === "call") return JSON.stringify({ truncated: true, chars: content.length });
  return content.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/u, "");
}

export class SessionCallbackError extends Error {}

/** 身份使用显式白名单；轮号及工具序号来自会话检查点，恢复时不依赖随机值。 */
export function sessionEvents(identity: EventIdentity, policy: ToolPolicy, fetcher: typeof fetch,
                              signal: AbortSignal, credentials: string[]) {
  const endpoint = policy.endpoint.replace(/\/tools\/execute$/u, "/session/events");
  const authorization = policy.authToken.startsWith("Bearer ") ? policy.authToken : "Bearer " + policy.authToken;
  const secrets = [...credentials, authorization.slice(7)].filter(Boolean);
  return async (role: EventRole, sequence: number | `${number}:${number}`, text: string, call?: ToolCall) => {
    signal.throwIfAborted();
    const content = eventContent(text, secrets, role);
    if (role === "assistant" && !content.trim()) return;
    const event = { id: role + ":" + sequence, at: Date.now(), role, content,
      ...(call ? { callId: publicText(call.id), tool: call.name } : {}) };
    // 只检查动态字段，避免短凭证与固定协议字段名相同而误拒合法请求。
    const values = [event.callId, event.tool, ...Object.values(identity)];
    if (secrets.some(secret => values.some(value => typeof value === "string" && value.includes(secret)))) {
      throw new SessionCallbackError("SESSION_EVENT_SECRET");
    }
    const body = JSON.stringify({ ...identity, events: [event] });
    try {
      const response = await fetcher(endpoint, {
        method: "POST", redirect: "error", signal, body,
        headers: { "Content-Type": "application/json", Authorization: authorization },
      });
      await response.body?.cancel();
      if (!response.ok) throw new SessionCallbackError("SESSION_HTTP_" + response.status);
    } catch (error) {
      if (error instanceof SessionCallbackError) throw error;
      throw new SessionCallbackError("SESSION_TRANSPORT");
    }
  };
}
