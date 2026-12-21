import { createHmac, timingSafeEqual } from "node:crypto";
import type { LLMResponse, Message, RemoteToolDefinition } from "../types/index.js";

import { createTodoTool } from "../core/tools/todo.js";
import { TodoManager } from "../core/planner/todo.js";

const todoName = "TodoWrite";
const maxRemoteTools = 32;
export type ResolvedTools = {
  definitions: RemoteToolDefinition[];
  remote: RemoteToolDefinition[];
  todo?: { manager: TodoManager; handler: ReturnType<typeof createTodoTool> };
};

type StaticTool = { definition: RemoteToolDefinition; skills: string[] };
export type ToolPolicy = { endpoint: string; authToken: string } & (
  | { mode: "static"; tools: ReadonlyMap<string, StaticTool> }
  | { mode: "template"; signingKey: string }
);

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 两种授权均限制工具形状，只提取模型协议和历史投影字段。 */
function definition(entry: Record<string, unknown>): RemoteToolDefinition | undefined {
  const { name, description, parameters } = entry;
  if (typeof name !== "string" || name === todoName || !/^[a-zA-Z0-9_-]{1,64}$/u.test(name)
      || typeof description !== "string" || !description.trim() || !record(parameters) || parameters.type !== "object") return undefined;
  const { historyPolicy, historyPlaceholder } = entry;
  if (historyPolicy !== undefined && historyPolicy !== "full" && historyPolicy !== "placeholder") return undefined;
  if (historyPlaceholder !== undefined && (typeof historyPlaceholder !== "string" || !historyPlaceholder.trim())) return undefined;
  return { name, description, parameters, ...(historyPolicy ? { historyPolicy } : {}),
    ...(historyPlaceholder ? { historyPlaceholder: historyPlaceholder.trim() } : {}) };
}

/** 回调地址和凭证只取部署配置；静态授权与模板签名互斥。 */
export function backgroundTools(env: NodeJS.ProcessEnv): ToolPolicy | null | undefined {
  const endpoint = env.AGENTS_BACKGROUND_TOOL_URL;
  const authToken = env.AGENTS_BACKGROUND_TOOL_TOKEN?.trim();
  const raw = env.AGENTS_BACKGROUND_TOOLS;
  const flag = env.AGENTS_BACKGROUND_TEMPLATE_GRANTS;
  if (flag !== undefined && flag !== "true" && flag !== "false") return null;
  if (flag !== "true" && endpoint === undefined && authToken === undefined && raw === undefined) return undefined;
  if (!endpoint || !authToken || !URL.canParse(endpoint)) return null;
  const url = new URL(endpoint);
  const local = url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
  if ((!local && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) return null;
  if (flag === "true") {
    if (raw !== undefined || !env.AGENTS_BACKGROUND_TOOL_TOKEN) return null;
    return { mode: "template", endpoint: url.href, authToken, signingKey: env.AGENTS_BACKGROUND_TOOL_TOKEN };
  }
  if (!raw) return null;
  const tools = new Map<string, StaticTool>();
  try {
    const entries: unknown = JSON.parse(raw);
    if (!Array.isArray(entries) || !entries.length) return null;
    for (const entry of entries) {
      if (!record(entry)) return null;
      const tool = definition(entry);
      const { skills } = entry;
      if (!tool || tools.has(tool.name) || !Array.isArray(skills) || !skills.length
          || !skills.every((s: unknown) => typeof s === "string" && s.trim())) return null;
      tools.set(tool.name, { definition: tool, skills });
    }
    return { mode: "static", endpoint: url.href, authToken, tools };
  } catch { return null; }
}

type ToolRequest = {
  attemptId: string; claimVersion: number; scope: string; skill: string; packageDigest: string; deadlineAt: string;
  remoteTools?: string[]; toolGrant?: unknown; toolSignature?: unknown;
};

/** 每次提交独立解析，远程与本地分开派发，校验失败返回 undefined。 */
export function resolveTools(policy: ToolPolicy | undefined, data: ToolRequest): ResolvedTools | undefined {
  const { remoteTools, skill, toolGrant, toolSignature } = data;
  const tools: RemoteToolDefinition[] = [];
  if (remoteTools && (new Set(remoteTools).size !== remoteTools.length
      || remoteTools.length > maxRemoteTools + (remoteTools.at(-1) === todoName ? 1 : 0))) return undefined;
  if (policy?.mode !== "template") {
    for (const name of remoteTools ?? []) {
      const tool = policy?.tools.get(name);
      if (!tool?.skills.includes(skill)) return undefined;
      tools.push(tool.definition);
    }
    return { definitions: tools, remote: tools };
  }
  if (!remoteTools || typeof toolGrant !== "string" || !/^[A-Za-z0-9_-]+$/u.test(toolGrant)
      || typeof toolSignature !== "string" || !/^[a-f0-9]{64}$/u.test(toolSignature)) return undefined;
  const body = [data.attemptId, data.claimVersion, data.scope, skill, data.packageDigest, data.deadlineAt, toolGrant].join("\n");
  const expected = createHmac("sha256", policy.signingKey).update(body).digest();
  if (!timingSafeEqual(expected, Buffer.from(toolSignature, "hex"))) return undefined;
  const bytes = Buffer.from(toolGrant, "base64url");
  if (bytes.toString("base64url") !== toolGrant) return undefined;
  try {
    const entries: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!Array.isArray(entries) || entries.length !== remoteTools.length) return undefined;
    for (const entry of entries) {
      if (!record(entry)) return undefined;
      // 签名只授予内置名称；定义、实现和状态均不能由提交方提供。
      if (entry.name === todoName) {
        if (tools.length !== entries.length - 1 || remoteTools.at(-1) !== todoName
            || entry.sourceType !== "LOCAL" || Object.keys(entry).length !== 2) return undefined;
        const manager = new TodoManager();
        const handler = createTodoTool(manager);
        return { definitions: [...tools, handler.definition], remote: tools, todo: { manager, handler } };
      }
      if (Object.keys(entry).some(key => !["name", "description", "parameters", "historyPolicy", "historyPlaceholder"].includes(key))) return undefined;
      const tool = definition(entry);
      if (!tool || tool.name !== remoteTools[tools.length]) return undefined;
      tools.push(tool);
    }
    return { definitions: tools, remote: tools };
  } catch { return undefined; }
}

/** 只序列化当前尝试内的协议字段。 */
export function modelMessage(message: Message) {
  return {
    role: message.role, content: message.content,
    ...(message.toolCallId ? { tool_call_id: message.toolCallId } : {}),
    ...(message.toolCalls ? { tool_calls: message.toolCalls.map(({ id, name, arguments: args }) => ({
      id, type: "function", function: { name, arguments: args },
    })) } : {}),
  };
}

/** 在派发第一个工具之前检查整批调用，禁止重复调用号、未知工具和非法参数。 */
export function parseCalls(raw: Record<string, unknown>, tools: RemoteToolDefinition[], ids: Set<string>): LLMResponse | undefined {
  const choice: unknown = Array.isArray(raw.choices) && raw.choices.length === 1 ? raw.choices[0] : null;
  if (!tools.length || !record(choice) || choice.finish_reason !== "tool_calls") return undefined;
  const message = choice.message;
  if (raw.error != null || !record(message) || message.refusal != null || message.function_call != null
      || (message.content != null && typeof message.content !== "string") || !Array.isArray(message.tool_calls)
      || !message.tool_calls.length) throw new Error("INVALID_COMPLETION");
  if (ids.size + message.tool_calls.length > 128) throw new Error("TOOL_LIMIT");
  const toolCalls = message.tool_calls.map((call: unknown) => {
    if (!record(call) || call.type !== "function" || typeof call.id !== "string" || !/^[!-~]{1,256}$/u.test(call.id)
        || ids.has(call.id) || !record(call.function)) throw new Error("INVALID_TOOL_CALL");
    const { name, arguments: args } = call.function;
    if (typeof name !== "string" || !tools.some(tool => tool.name === name)) throw new Error("TOOL_DENIED");
    if (typeof args !== "string") throw new Error("INVALID_TOOL_ARGS");
    try {
      const parsed: unknown = JSON.parse(args, (_key, value: unknown) => {
        if (typeof value === "number" && !Number.isFinite(value)) throw new Error("INVALID_TOOL_ARGS");
        return value;
      });
      if (!record(parsed)) throw new Error("INVALID_TOOL_ARGS");
    } catch { throw new Error("INVALID_TOOL_ARGS"); }
    ids.add(call.id);
    return { id: call.id, name, arguments: args };
  });
  return { text: message.content ?? "", toolCalls };
}
