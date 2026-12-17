import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { runAgentLoop } from "../core/run-agent-loop.js";
import { AgentSessionEngine } from "../core/session/session-engine.js";
import { executeRemoteTool } from "../core/tools/remote.js";
import type { ToolDefinition } from "../types/index.js";
import { backgroundTools, resolveTools, parseCalls, modelMessage, type ToolPolicy } from "./background-tools.js";

// 不加载聊天配置、工作区、持久化会话和本地工具。
const root = "/internal/background/runs";
const maxRequestBytes = 640 * 1024;
const maxResponseBytes = 1024 * 1024;
const maxConcurrent = 8;
const maxRecords = 128;
const retentionMs = 15 * 60_000;
const maxDurationMs = 300_000;
const attemptPattern = /^(?!\.{1,2}$)[a-zA-Z0-9._:-]{1,160}$/u;
const fields = ["attemptId", "claimVersion", "scope", "skill", "rules", "packageDigest", "input", "model", "maxTokens", "deadlineAt"];

type ObjectData = Record<string, unknown>;
type Status = "RUNNING" | "SUCCESS" | "FAILED" | "CANCELLED" | "UNKNOWN";
type Identity = { attemptId: string; claimVersion: number; skill: string; packageDigest: string };
type Submission = Identity & {
  remoteTools?: string[]; maxTurns?: number; scope: string; rules: string; input: ObjectData; model: string; maxTokens: number; deadlineAt: string;
};
type Receipt = Identity & { turnUsage?: unknown[]; status: Status; envelope?: ObjectData; errorCode?: string };
type Run = { scope: string; fingerprint: string; receipt: Receipt; controller: AbortController; expires: number };
type Config = { token: string; url: string; apiKey: string; models: Set<string>; policy?: ToolPolicy };

function config(env: NodeJS.ProcessEnv): Config | undefined {
  const token = env.AGENTS_BACKGROUND_TOKEN?.trim();
  const apiKey = env.AGENTS_BACKGROUND_API_KEY?.trim();
  const models = new Set(env.AGENTS_BACKGROUND_MODELS?.split(",").map((value) => value.trim()).filter(Boolean));
  const endpoint = env.AGENTS_BACKGROUND_MODEL_URL;
  if (!token || !apiKey || token === apiKey || !endpoint || !models.size) return undefined;
  if (!URL.canParse(endpoint)) return undefined;
  const url = new URL(endpoint);
  const loopback = url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
  if ((!loopback && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) return undefined;
  const policy = backgroundTools(env);
  if (policy === null || (policy && [token, apiKey].includes(policy.authToken))) return undefined;
  return { token, apiKey, models, url: url.href, policy };
}

function object(value: unknown): value is ObjectData {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hash(text: string): Buffer {
  return createHash("sha256").update(text, "utf8").digest();
}

function valid(value: unknown, settings: Config): value is Submission {
  const allowed = [...fields, "remoteTools", "maxTurns"];
  if (settings.policy?.mode === "template") allowed.push("toolGrant", "toolSignature");
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key)) || !fields.every((key) => Object.hasOwn(value, key))) return false;
  const { attemptId, claimVersion, scope, skill, rules, packageDigest, input, model, maxTokens, deadlineAt } = value;
  const { remoteTools, maxTurns } = value;
  if (maxTurns !== undefined && (typeof maxTurns !== "number" || !Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 16)) return false;
  if (remoteTools !== undefined && (!Array.isArray(remoteTools) || remoteTools.length > 32
      || new Set(remoteTools).size !== remoteTools.length || remoteTools.some((name: unknown) => typeof name !== "string"))) return false;
  return typeof attemptId === "string" && attemptPattern.test(attemptId)
    && typeof claimVersion === "number" && Number.isSafeInteger(claimVersion) && claimVersion > 0
    && typeof scope === "string" && /^[!-~]{1,256}$/u.test(scope)
    && typeof skill === "string" && /^[a-zA-Z0-9._-]{1,128}@v[1-9][0-9]{0,8}$/u.test(skill)
    && typeof rules === "string" && rules.trim().length > 0 && rules.length <= 16000
    && packageDigest === hash(skill + "\n" + rules).toString("hex") && object(input)
    && typeof model === "string" && settings.models.has(model)
    && typeof maxTokens === "number" && Number.isInteger(maxTokens) && maxTokens > 0 && maxTokens <= 32768
    && typeof deadlineAt === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/u.test(deadlineAt)
    && Number.isFinite(Date.parse(deadlineAt));
}

// 递归排序使相同请求的对象键顺序无关；数组顺序、身份、作用域和时限均参与幂等判断。
function canonical(value: unknown, depth = 0): string {
  if (depth > 32 || (typeof value === "number" && !Number.isFinite(value))) throw new Error("INVALID_INPUT");
  if (Array.isArray(value)) return "[" + value.map((item: unknown) => canonical(item, depth + 1)).join(",") + "]";
  if (!object(value)) return JSON.stringify(value);
  return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + canonical(value[key], depth + 1)).join(",") + "}";
}

async function submission(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(chunk) || (size += chunk.length) > maxRequestBytes) {
      req.resume();
      throw new Error("REQUEST_LIMIT");
    }
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}

async function readEnvelope(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if ((size += value.byteLength) > maxResponseBytes) {
      await reader.cancel();
      throw new Error("RESPONSE_LIMIT");
    }
    chunks.push(value);
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}

/** 只有正常结束的单条结构化输出可被接收，领域 Schema 仍由调用端验收。 */
function completionError(envelope: ObjectData): string | undefined {
  const choices = envelope.choices;
  if (envelope.error != null || !Array.isArray(choices) || choices.length !== 1) return "INVALID_ENVELOPE";
  const choice: unknown = choices[0];
  if (!object(choice)) return "INVALID_CHOICE";
  if (choice.finish_reason === "length") return "TRUNCATED";
  const message = choice.message;
  if (choice.finish_reason !== "stop" || !object(message) || message.refusal != null || message.tool_calls != null
      || message.function_call != null || typeof message.content !== "string") return "INVALID_COMPLETION";
  try {
    if (!object(JSON.parse(message.content))) return "INVALID_OUTPUT";
  } catch {
    return "INVALID_OUTPUT";
  }
  return undefined;
}

/** 终态单向转换；取消、超时后的迟到响应不得覆盖原决定。 */
function finish(run: Run, status: Exclude<Status, "RUNNING">, errorCode?: string, envelope?: ObjectData): void {
  if (run.receipt.status !== "RUNNING") return;
  const receipt = { ...run.receipt, status, errorCode, envelope };
  // 身份、逐轮用量和供应商信封都计入最终响应，超限不得误报为未执行。
  run.receipt = Buffer.byteLength(JSON.stringify(receipt)) <= maxResponseBytes
    ? receipt : { ...run.receipt, status: "UNKNOWN", errorCode: "RESPONSE_LIMIT" };
  run.expires = Date.now() + retentionMs;
}

async function execute(run: Run, data: Submission, settings: Config, tools: ToolDefinition[], fetcher: typeof fetch): Promise<void> {
  const deadline = Date.parse(data.deadlineAt);
  const timeout = setTimeout(() => {
    finish(run, "UNKNOWN", "DEADLINE");
    run.controller.abort();
  }, Math.max(0, deadline - Date.now()));
  const { attemptId, claimVersion, scope, skill, packageDigest } = data;
  const prompt = JSON.stringify(data.input);
  const session = new AgentSessionEngine([], {}, {
    runId: attemptId, cwd: "", workspaceRoot: "", prompt, requiredSkills: [skill], toolCalls: [],
    workspaceContext: { rootDir: "", files: [], evidenceBundles: [], promptFragment: "", summary: "" },
  });
  session.appendUserPrompt(prompt);
  const policy = settings.policy;
  // 多轮累计限制，避免工具正文和供应商附加字段反复放大。
  let remainingBytes = 4 * maxResponseBytes;
  const readTurn = async (response: Response) => {
    const value = await readEnvelope(response);
    if (value !== undefined) {
      try { remainingBytes -= Buffer.byteLength(JSON.stringify(value)); }
      catch { throw new Error("INVALID_ENVELOPE"); }
    }
    if (remainingBytes < 0) throw new Error("RESPONSE_LIMIT");
    return value;
  };
  const maxTurns = data.maxTurns ?? (tools.length ? 8 : 1);
  const signal = run.controller.signal;
  const ids = new Set<string>();
  let attemptedTool = false;
  let envelope: ObjectData | undefined;
  const checkAbort = () => {
    signal.throwIfAborted();
    if (Date.now() >= deadline) throw new Error("DEADLINE");
  };
  try {
    const result = await runAgentLoop({
      session, maxTurns, checkAbort,
      infer: async () => {
        // 发起请求即占一格，失联、取消或超限均保留未知用量。
        const usage = tools.length ? (run.receipt.turnUsage ??= []) : undefined;
        usage?.push(null);
        const response = await fetcher(settings.url, {
          method: "POST", redirect: "error", signal,
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + settings.apiKey },
          body: JSON.stringify({
            model: data.model, max_tokens: data.maxTokens, stream: false, store: false,
            response_format: { type: "json_object" },
            messages: [{ role: "system", content: data.rules }, ...session.getMessages().map(modelMessage)],
            ...(tools.length ? { tools: tools.map(definition => ({ type: "function", function: definition })) } : {}),
          }),
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error("MODEL_HTTP_" + response.status);
        }
        const raw = await readTurn(response);
        checkAbort();
        if (!object(raw)) throw new Error("INVALID_ENVELOPE");
        try { canonical(raw); } catch { throw new Error("INVALID_ENVELOPE"); }
        if (usage) {
          if (Buffer.byteLength(JSON.stringify(raw.usage ?? null)) > 8192) throw new Error("RESPONSE_LIMIT");
          usage[usage.length - 1] = raw.usage ?? null;
        }
        envelope = raw;
        const calls = parseCalls(raw, tools, ids);
        if (calls) return calls;
        const error = completionError(raw);
        if (error) throw new Error(error);
        const [choice] = raw.choices as [{ message: { content: string } }];
        return { text: choice.message.content, toolCalls: [] };
      },
      execute: async (calls, turn) => {
        if (!policy || turn + 1 >= maxTurns) throw new Error("TURN_LIMIT");
        for (const call of calls) {
          checkAbort();
          attemptedTool = true;
          const result = await executeRemoteTool({
            name: call.name, args: JSON.parse(call.arguments), toolCallId: call.id,
            meta: { remoteTools: tools, remoteToolConfig: { endpoint: policy.endpoint, authToken: policy.authToken } },
            transport: {
              fetcher, signal, identity: { attemptId, claimVersion, scope, skill, packageDigest },
              readContent: async response => {
                if (!response.ok) {
                  await response.body?.cancel();
                  throw new Error("TOOL_HTTP_" + response.status);
                }
                const payload = await readTurn(response);
                if (!object(payload) || payload.error != null || payload.isError === true || payload.success === false
                    || typeof payload.content !== "string" || !payload.content.trim()) throw new Error("INVALID_TOOL_RESULT");
                return payload.content;
              },
            },
          });
          if (!result) throw new Error("TOOL_DENIED");
          session.appendToolMessage({ role: "tool", ...result });
        }
        return "next";
      },
    });
    checkAbort();
    if (!result.finished || !envelope) throw new Error("TURN_LIMIT");
    finish(run, "SUCCESS", undefined, envelope);
  } catch (error: unknown) {
    const code = error instanceof SyntaxError ? "INVALID_ENVELOPE" : error instanceof Error ? error.message : "";
    const known = /^(?:INVALID_[A-Z_]+|TRUNCATED|RESPONSE_LIMIT|TURN_LIMIT|TOOL_DENIED|TOOL_LIMIT|DEADLINE|(?:MODEL|TOOL)_HTTP_\d{3})$/u.test(code);
    const unknown = attemptedTool || !known || /^(?:DEADLINE|MODEL_HTTP_(?:5\d\d|408))$/u.test(code);
    finish(run, unknown ? "UNKNOWN" : "FAILED", known ? code : attemptedTool ? "RUN_TRANSPORT" : "MODEL_TRANSPORT",
      !unknown && envelope ? { usage: envelope.usage } : undefined);
  } finally {
    clearTimeout(timeout);
  }
}

/** 每个 HTTP 服务仅创建一次。未匹配时交给原路由，后台请求绝不进入聊天鉴权及会话链路。 */
export function createBackgroundHandler(env: NodeJS.ProcessEnv = process.env, fetcher: typeof fetch = fetch, chatToken?: string) {
  const configured = config(env);
  // 聊天鉴权配置错误时也不能让聊天令牌获得后台访问权限。
  const settings = chatToken && configured && [configured.token, configured.apiKey, configured.policy?.authToken].includes(chatToken)
    ? undefined : configured;
  const runs = new Map<string, Run>();
  const active = new Set<Promise<void>>();
  let closing = false;
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const path = req.url ?? "";
    if (!path.startsWith(root)) return false;
    const send = (code: number, body: Receipt | { errorCode: string }): true => {
      res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
      return true;
    };
    if (!settings) return send(503, { errorCode: "BACKGROUND_DISABLED" });
    if (!timingSafeEqual(hash(req.headers.authorization ?? ""), hash("Bearer " + settings.token))) {
      return send(401, { errorCode: "UNAUTHORIZED" });
    }
    const now = Date.now();
    for (const [id, run] of runs) if (run.expires <= now) runs.delete(id);
    if (path === root && req.method === "POST") {
      let data: unknown;
      let fingerprint: string;
      let tools: ToolDefinition[] | undefined;
      try {
        data = await submission(req);
        if (closing) return send(503, { errorCode: "BACKGROUND_CLOSING" });
        if (!valid(data, settings)) return send(400, { errorCode: "INVALID_SUBMISSION" });
        tools = resolveTools(settings.policy, data);
        if (!tools) return send(400, { errorCode: "INVALID_SUBMISSION" });
        fingerprint = hash(canonical(data)).toString("hex");
      } catch (error: unknown) {
        if (error instanceof Error && error.message === "REQUEST_LIMIT") return send(413, { errorCode: "REQUEST_LIMIT" });
        return send(400, { errorCode: "INVALID_JSON" });
      }
      const { attemptId, claimVersion, skill, packageDigest, scope } = data;
      const previous = runs.get(attemptId);
      if (previous) {
        if (previous.fingerprint !== fingerprint) return send(409, { errorCode: "ATTEMPT_CONFLICT" });
        return send(200, previous.receipt);
      }
      const remaining = Date.parse(data.deadlineAt) - Date.now();
      if (remaining <= 0 || remaining > maxDurationMs) return send(400, { errorCode: "INVALID_DEADLINE" });
      if (active.size >= maxConcurrent || runs.size >= maxRecords) return send(429, { errorCode: "CAPACITY" });
      const run: Run = { scope, fingerprint, controller: new AbortController(), expires: Infinity,
        receipt: { attemptId, claimVersion, skill, packageDigest, status: "RUNNING" } };
      runs.set(attemptId, run);
      send(202, run.receipt);
      const task = execute(run, data, settings, tools, fetcher)
        .catch(() => finish(run, "UNKNOWN", "RUN_ERROR"))
        .finally(() => { active.delete(task); });
      active.add(task);
      return true;
    }
    const match = /^\/internal\/background\/runs\/([^/]+)(\/cancel)?$/u.exec(path);
    if (match && req.method === (match[2] ? "POST" : "GET")) {
      let id: string;
      try { id = decodeURIComponent(match[1]); } catch { return send(400, { errorCode: "INVALID_ID" }); }
      const run = runs.get(id);
      if (run && run.scope === req.headers["x-run-scope"]) {
        if (match[2] && run.receipt.status === "RUNNING") {
          finish(run, "CANCELLED");
          run.controller.abort();
        }
        return send(200, run.receipt);
      }
    }
    return send(404, { errorCode: "NOT_FOUND" });
  };
  // 先封住新提交，再中止正在等待的模型和工具，防止服务关闭后继续派发。
  return Object.assign(handle, {
    async shutdown() {
      closing = true;
      for (const run of runs.values()) {
        if (run.receipt.status !== "RUNNING") continue;
        finish(run, "UNKNOWN", "SERVER_CLOSING");
        run.controller.abort();
      }
      await Promise.all(active);
    },
  });
}
