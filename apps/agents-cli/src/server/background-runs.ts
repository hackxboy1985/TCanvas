import { isIPv4 } from "node:net";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readEnvelope, maxResponseBytes } from "./background-response.js";
import { RedisReceipts } from "./background-redis.js";
import { BackgroundReceipts, type StoredReceipt } from "./background-receipts.js";
import type { IncomingMessage, ServerResponse } from "node:http";

import { runAgentLoop } from "../core/run-agent-loop.js";
import { AgentSessionEngine } from "../core/session/session-engine.js";
import { projectMessageForPersistence } from "../core/memory/session.js";
import { publicText, sessionEvents, SessionCallbackError } from "./background-events.js";
import { executeRemoteTool, toolHistoryFields } from "../core/tools/remote.js";
import { CheckpointCipher } from "./background-checkpoint.js";
import type { TodoItem } from "../core/planner/todo.js";
import type { Message, ToolCall } from "../types/index.js";
import { resolveTools, parseCalls, modelMessage, type ToolPolicy, type ResolvedTools } from "./background-tools.js";

// 不加载聊天配置、工作区、持久化会话和通用本地工具注册表。
const root = "/internal/background/runs";
const maxRequestBytes = 640 * 1024;
const maxConcurrent = 8;
const maxRecords = 128;
const defaultTtlSeconds = 900;
type Store = BackgroundReceipts | RedisReceipts;
// 同一 PID 在容器重启后可能被复用，记录进程启动时间作为第二重判断。
const processStart = Date.now() - Math.floor(process.uptime() * 1000);
const maxDurationMs = 2_400_000;
const attemptPattern = /^(?!\.{1,2}$)[a-zA-Z0-9._:-]{1,160}$/u;
const fields = ["attemptId", "claimVersion", "scope", "skill", "rules", "packageDigest", "input", "model", "deadlineAt"];

type ObjectData = Record<string, unknown>;
type Status = "RUNNING" | "SUCCESS" | "FAILED" | "CANCELLED" | "UNKNOWN";
type Identity = { attemptId: string; claimVersion: number; skill: string; packageDigest: string };
type Submission = Identity & {
  sessionId?: string; toolSignature?: string; toolGrant?: string; remoteTools?: string[]; maxTurns?: number; scope: string; rules: string; input: ObjectData; model: string; maxTokens?: number; deadlineAt: string;
};
type Receipt = Identity & { turnUsage?: unknown[]; status: Status; envelope?: ObjectData; errorCode?: string };
type Progress = {
  version: 1; data: Submission; messages: Message[]; remainingBytes: number; binding: string;
  phase: "READY" | "MODEL" | "TOOL"; pending: ToolCall[]; todos?: TodoItem[];
};
type Run = { progress?: Progress; cipher?: CheckpointCipher; previous?: string; suspended?: boolean; scope: string; fingerprint: string; receipt: Receipt; controller: AbortController; expires: number;
  store?: Store; deadline: number; retentionMs: number };

/** 将加密数据绑定到本次请求及作用域，禁止在不同记录之间移植。 */
function identity(row: Pick<StoredReceipt, "attemptId" | "scopeHash" | "fingerprint">) {
  return [row.attemptId, row.scopeHash, row.fingerprint].join("\n");
}

/** 只有显式配置密钥才保存加密执行状态；终态不再携带检查点。 */
function snapshot(run: Run): StoredReceipt {
  const running = run.receipt.status === "RUNNING";
  const key = { attemptId: run.receipt.attemptId, scopeHash: hash(run.scope).toString("hex"), fingerprint: run.fingerprint };
  const sealed = running && run.progress ? run.cipher!.seal(run.progress, identity(key)) : undefined;
  return { ...key, expires: running ? run.deadline + run.retentionMs : run.expires,
    receiptJson: JSON.stringify(running ? { ...run.receipt, ownerPid: run.suspended ? 0 : process.pid, processStart, sealed } : run.receipt) };
}

/** 只在同一主机和 PID 命名空间使用。不能确认原执行者退出时，不抢占、不重放。 */
async function restore(store: Store, row: StoredReceipt, retentionMs: number,
                 resume?: (sealed: string, receipt: Receipt) => Promise<Receipt> | Receipt): Promise<Receipt> {
  const { ownerPid, processStart: start, sealed, ...receipt } = JSON.parse(row.receiptJson) as Receipt & {
    ownerPid?: number; processStart?: number; sealed?: string;
  };
  const reusedPid = ownerPid === process.pid && start !== undefined && processStart > start + 10;
  if (receipt.attemptId !== row.attemptId) throw new Error("INVALID_RECEIPT");
  if (receipt.status !== "RUNNING") return receipt;
  // Redis 由服务端时钟裁决租约，不能拿另一台机器的 PID 判断存活。
  if (row.leaseActive === true) return receipt;
  if (row.leaseActive === undefined && !reusedPid && Date.now() < row.expires - retentionMs && ownerPid && Number.isSafeInteger(ownerPid) && ownerPid > 0) {
    try {
      process.kill(ownerPid, 0);
      return receipt;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return receipt;
    }
  }
  if (sealed && resume) return resume(sealed, receipt);
  const unknown: Receipt = { ...receipt, status: "UNKNOWN", errorCode: "EXECUTOR_LOST" };
  if (await store.finish({ ...row, receiptJson: JSON.stringify(unknown), expires: Date.now() + retentionMs }, row.receiptJson)) return unknown;
  // 原执行进程可能刚好先提交了终态，以数据库裁决为准。
  const latest = await store.get(row.attemptId, Date.now());
  if (!latest || latest.fingerprint !== row.fingerprint || latest.scopeHash !== row.scopeHash) throw new Error("RECEIPT_CONFLICT");
  const saved = JSON.parse(latest.receiptJson) as Receipt;
  if (saved.status === "RUNNING") throw new Error("RECEIPT_CONFLICT");
  return saved;
}
type Config = { token: string; url: string; apiKey: string; models?: Set<string>; policy?: ToolPolicy; shared?: boolean };

/** 明文 HTTP 仅允许回环、私网 IP 和部署约定的 Docker、ALB 主机。 */
export function trustedHttpHost(host: string): boolean {
  if (host === "localhost" || host === "[::1]" || host === "host.docker.internal") return true;
  if (host.endsWith(".alb.aliyuncsslbintl.com")) return true;
  if (!isIPv4(host)) return false;
  const [first, second] = host.split(".").map(Number);
  return first === 127 || first === 10 || (first === 192 && second === 168)
    || (first === 172 && second >= 16 && second <= 31);
}

/** 仅 Lens 画布 LLM 计量代理基址允许把 --token 复用为缺省 API Key；其他地址绝不接收该 token。 */
export function isLensLlmProxyBase(raw: string | undefined): boolean {
  const apiBase = raw?.trim().replace(/\/+$/u, "");
  if (!apiBase || !/^https?:\/\/[^/]+\//iu.test(apiBase) || /[?#@\\\s]/u.test(apiBase) || !URL.canParse(apiBase)) return false;
  const url = new URL(apiBase);
  return url.pathname.endsWith("/api/canvas/agent/llm/v1") && !url.username && !url.password
    && (url.protocol === "https:" || trustedHttpHost(url.hostname));
}

/** 从 Lens LLM 代理地址推导宿主根（保留反向代理上下文路径）；仅可信 Lens 基址返回，否则 undefined。 */
export function lensLlmHostRoot(apiBase: string | undefined): string | undefined {
  const base = apiBase?.trim().replace(/\/+$/u, "");
  if (!base || !isLensLlmProxyBase(base)) return undefined;
  const suffix = "/api/canvas/agent/llm/v1";
  const root = base.slice(0, -suffix.length);
  return root.endsWith("/") ? root.slice(0, -1) : root;
}

/** 后台仅连接聊天的 Lens 代理，保留反向代理的上下文路径。 */
function sharedConfig(env: NodeJS.ProcessEnv, chatToken?: string): Config | undefined {
  const token = chatToken?.trim();
  const apiKey = env.AGENTS_API_KEY?.trim();
  const apiBase = env.AGENTS_API_BASE_URL?.trim().replace(/\/+$/u, "");
  const suffix = "/api/canvas/agent/llm/v1";
  if (!token || !apiKey || !apiBase || !/^https?:\/\/[^/]+\//iu.test(apiBase)
      || /[?#@\\\s]/u.test(apiBase) || !URL.canParse(apiBase)) return undefined;
  const url = new URL(apiBase);
  if (!url.pathname.endsWith(suffix) || url.username || url.password
      || (url.protocol !== "https:" && !trustedHttpHost(url.hostname))) return undefined;
  const endpoint = new URL(url);
  endpoint.pathname = url.pathname.slice(0, -suffix.length) + "/api/lens/background-agent/tools/execute";
  // 与 Java 保持一致：按用途派生，授权签名使用小写十六进制字符串作为密钥。
  const derive = (purpose: "service" | "callback" | "grant") =>
    createHmac("sha256", token).update("lens-background-v1:" + purpose, "utf8").digest("hex");
  const policy: ToolPolicy = {
    mode: "template", endpoint: endpoint.href, authToken: derive("callback"), signingKey: derive("grant"),
  };
  return { token: derive("service"), apiKey, url: url.href + "/chat/completions", policy, shared: true };
}

/** 长任务与聊天共用 Lens 画布 LLM 代理地址和鉴权，不保存单独模型密钥。 */
export function sharedModelConnection(env: NodeJS.ProcessEnv, chatToken?: string):
  { url: string; apiKey: string } | undefined {
  const configured = sharedConfig(env, chatToken);
  return configured ? { url: configured.url, apiKey: configured.apiKey } : undefined;
}

function object(value: unknown): value is ObjectData {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hash(text: string): Buffer {
  return createHash("sha256").update(text, "utf8").digest();
}

function valid(value: unknown, settings: Config): value is Submission {
  const allowed = [...fields, "sessionId", "remoteTools", "maxTurns", "maxTokens"];
  if (settings.policy?.mode === "template") allowed.push("toolGrant", "toolSignature");
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key)) || !fields.every((key) => Object.hasOwn(value, key))) return false;
  const { attemptId, claimVersion, scope, skill, rules, packageDigest, input, model, maxTokens, deadlineAt } = value;
  const { remoteTools, maxTurns, sessionId } = value;
  if (sessionId !== undefined && (typeof sessionId !== "string"
      || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(sessionId)
      || !settings.policy?.endpoint.endsWith("/tools/execute"))) return false;
  if (maxTurns !== undefined && (typeof maxTurns !== "number" || !Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 64)) return false;
  if (remoteTools !== undefined && (!Array.isArray(remoteTools) || remoteTools.some((name: unknown) => typeof name !== "string"))) return false;
  return typeof attemptId === "string" && attemptPattern.test(attemptId)
    && typeof claimVersion === "number" && Number.isSafeInteger(claimVersion) && claimVersion > 0
    && typeof scope === "string" && /^[!-~]{1,256}$/u.test(scope)
    && typeof skill === "string" && /^[a-zA-Z0-9._-]{1,128}@v[1-9][0-9]{0,8}$/u.test(skill)
    && typeof rules === "string" && rules.trim().length > 0 && rules.length <= 65536
    && packageDigest === hash(skill + "\n" + rules).toString("hex") && object(input)
    && typeof model === "string" && model.trim().length > 0 && (settings.models === undefined || settings.models.has(model))
    && (maxTokens === undefined || (typeof maxTokens === "number" && Number.isSafeInteger(maxTokens) && maxTokens > 0))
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
async function finish(run: Run, status: Exclude<Status, "RUNNING">, errorCode?: string, envelope?: ObjectData): Promise<void> {
  if (run.suspended || run.receipt.status !== "RUNNING") return;
  const receipt = { ...run.receipt, status, errorCode, envelope };
  // 身份、逐轮用量和供应商信封都计入最终响应，超限不得误报为未执行。
  run.receipt = Buffer.byteLength(JSON.stringify(receipt)) <= maxResponseBytes
    ? receipt : { ...run.receipt, status: "UNKNOWN", errorCode: "RESPONSE_LIMIT" };
  run.expires = Date.now() + run.retentionMs;
  if (run.store) {
    try {
      if (!await run.store.finish(snapshot(run), run.previous)) {
        const saved = await run.store.get(run.receipt.attemptId, Date.now());
        if (!saved || saved.fingerprint !== run.fingerprint) throw new Error("RECEIPT_CONFLICT");
        run.receipt = await restore(run.store, saved, run.retentionMs, (_, receipt) => receipt);
      }
    } catch {
      // 已有 RUNNING 占位保护，不能报告一个未持久化的成功结果。
      console.error("[agents] 后台终态回执写入失败");
      run.receipt = { ...run.receipt, status: "UNKNOWN", errorCode: "RECEIPT_WRITE_FAILED", envelope: undefined };
    }
  }
  run.previous = undefined;
  run.progress = undefined;
}

/** 只有持有当前检查点的执行者才可以继续。 */
async function persist(run: Run) {
  if (!run.store) return;
  const row = snapshot(run);
  if (!await run.store.checkpoint(row, run.previous)) throw new Error("RECEIPT_WRITE_FAILED");
  run.previous = row.receiptJson;
}

async function execute(run: Run, data: Submission, settings: Config, resolved: ResolvedTools, fetcher: typeof fetch, chatToken?: string): Promise<void> {
  const { definitions: tools, remote, todo } = resolved;
  if (todo && run.progress?.todos) todo.manager.update(run.progress.todos);
  const deadline = Date.parse(data.deadlineAt);
  const timeout = setTimeout(() => {
    void finish(run, "UNKNOWN", "DEADLINE");
    run.controller.abort();
  }, Math.max(0, deadline - Date.now()));
  const { attemptId, claimVersion, scope, skill, packageDigest } = data;
  const prompt = JSON.stringify(data.input);
  const progress = run.progress;
  const messages = progress?.messages ?? [];
  const session = new AgentSessionEngine(messages, {}, {
    runId: attemptId, cwd: "", workspaceRoot: "", prompt, requiredSkills: [skill], toolCalls: [],
    workspaceContext: { rootDir: "", files: [], evidenceBundles: [], promptFragment: "", summary: "" },
  });
  if (!messages.length) session.appendUserPrompt(prompt);
  const policy = settings.policy;
  // 多轮累计限制，避免工具正文和供应商附加字段反复放大。
  let remainingBytes = progress?.remainingBytes ?? 4 * maxResponseBytes;
  const readTurn = async (response: Response, model = false) => {
    const value = await readEnvelope(response, signal, checkAbort, model ? { turn: turnNumber, report } : undefined);
    if (value !== undefined) {
      try { remainingBytes -= Buffer.byteLength(JSON.stringify(value)); }
      catch { throw new Error("INVALID_ENVELOPE"); }
    }
    if (remainingBytes < 0) throw new Error("RESPONSE_LIMIT");
    return value;
  };
  const maxTurns = data.maxTurns ?? (tools.length ? 8 : 1);
  const signal = run.controller.signal;
  const report = data.sessionId && policy ? sessionEvents(
    { attemptId, claimVersion, scope, skill, packageDigest, sessionId: data.sessionId }, policy, fetcher, signal,
    [settings.token, settings.apiKey, chatToken ?? "", policy.mode === "template" ? policy.signingKey : "",
      data.toolSignature ?? "", data.toolGrant ?? ""],
  ) : undefined;
  const ids = new Set(messages.flatMap(message => message.toolCalls?.map(call => call.id) ?? []));
  const completedTurns = messages.filter(message => message.role === "assistant").length;
  let turnNumber = completedTurns;
  let toolNumber = messages.filter(message => message.role === "tool").length;
  let currentCall: ToolCall | undefined;
  let attemptedTool = toolNumber > 0;
  let envelope: ObjectData | undefined;
  const checkpoint = async () => {
    if (!run.store) return;
    try {
      if (progress) progress.remainingBytes = remainingBytes;
      await persist(run);
      return;
    } catch { /* 无法确认授权占位，停止外部调用。 */ }
    // 失去 Redis 租约后由共享记录决定下一步，旧进程不得代替新执行者提交终态。
    if (run.store instanceof RedisReceipts) {
      run.suspended = true;
      run.controller.abort();
    } else await finish(run, "UNKNOWN", "RECEIPT_WRITE_FAILED");
    throw new Error("RECEIPT_WRITE_FAILED");
  };
  const checkAbort = () => {
    signal.throwIfAborted();
    if (Date.now() >= deadline) throw new Error("DEADLINE");
  };
  const dispatch = async (calls: ToolCall[]) => {
    if (!policy) throw new Error("TOOL_DENIED");
    for (const call of calls) {
      checkAbort();
      currentCall = call;
      toolNumber++;
      if (report) {
        await report("call", toolNumber, call.arguments, call);
        await report("tool", toolNumber, "开始调用工具", call);
        checkAbort();
      }
      if (progress || run.store instanceof RedisReceipts) {
        if (progress) progress.phase = "TOOL";
        await checkpoint();
        checkAbort();
      }
      attemptedTool = true;
      const local = todo && call.name === todo.handler.definition.name;
      const result = local ? await todo.handler.execute(JSON.parse(call.arguments), {
        cwd: "", depth: 0, state: session.getState(),
      }, call.id) : await executeRemoteTool({
        name: call.name, args: JSON.parse(call.arguments), toolCallId: call.id,
        meta: { remoteTools: remote, remoteToolConfig: { endpoint: policy.endpoint, authToken: policy.authToken } },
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
      if (local) {
        remainingBytes -= Buffer.byteLength(JSON.stringify(result));
        if (remainingBytes < 0) throw new Error("RESPONSE_LIMIT");
        if (progress) progress.todos = todo.manager.snapshot();
      }
      checkAbort();
      const message = { role: "tool" as const, ...result,
        ...toolHistoryFields(call.name, result.content, tools.find(tool => tool.name === call.name)) };
      session.appendToolMessage(message);
      if (report) {
        // 模型继续读取原工具文本；会话只投影校验通过的结构化快照，失败不能展示旧清单。
        const recorded = local && !result.content.startsWith("Error:")
          ? JSON.stringify({ items: todo.manager.snapshot() }) : projectMessageForPersistence(message).content;
        await report("result", toolNumber, recorded, call);
        checkAbort();
      }
      currentCall = undefined;
      if (progress) {
        progress.pending.shift();
        progress.phase = "READY";
        await checkpoint();
      }
    }
  };
  try {
    if (progress?.pending.length) await dispatch([...progress.pending]);
    const result = await runAgentLoop({
      session, maxTurns: maxTurns - completedTurns, checkAbort,
      infer: async () => {
        turnNumber++;
        if (report) {
          await report("model", turnNumber, data.model);
          checkAbort();
        }
        // 发起请求即占一格，失联、取消或超限均保留未知用量。
        if (progress) progress.phase = "MODEL";
        const usage = tools.length || progress ? (run.receipt.turnUsage ??= []) : undefined;
        usage?.push(null);
        if (usage || run.store instanceof RedisReceipts) await checkpoint();
        checkAbort();
        const response = await fetcher(settings.url, {
          method: "POST", redirect: "error", signal,
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + settings.apiKey },
          body: JSON.stringify({
            model: data.model, max_tokens: data.maxTokens, stream: true, stream_options: { include_usage: true }, store: false,
            response_format: { type: "json_object" },
            messages: [{ role: "system", content: data.rules }, ...session.getMessages().map(modelMessage)],
            ...(tools.length ? { tools: tools.map(({ name, description, parameters }) => ({ type: "function", function: { name, description, parameters } })) } : {}),
          }),
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error("MODEL_HTTP_" + response.status);
        }
        const raw = await readTurn(response, true);
        checkAbort();
        if (!object(raw)) throw new Error("INVALID_ENVELOPE");
        try { canonical(raw); } catch { throw new Error("INVALID_ENVELOPE"); }
        if (Buffer.byteLength(JSON.stringify(raw.usage ?? null)) > 8192) throw new Error("RESPONSE_LIMIT");
        if (usage) {
          usage[usage.length - 1] = raw.usage ?? null;
          if (!progress) await checkpoint();
        }
        envelope = raw;
        if (Array.isArray(raw.choices) && raw.choices.length === 1) {
          const message: unknown = raw.choices[0]?.message;
          if (object(message)) {
            delete message.reasoning;
            delete message.reasoning_content;
            delete message.reasoning_details;
            delete message.thinking;
            if (typeof message.content === "string") message.content = publicText(message.content);
          }
        }
        const calls = parseCalls(raw, tools, ids);
        if (calls) return calls;
        const error = completionError(raw);
        if (error) throw new Error(error);
        const [choice] = raw.choices as [{ message: { content: string } }];
        return { text: choice.message.content, toolCalls: [] };
      },
      inspect: report ? async ({ text }) => {
        if (text.trim()) await report("assistant", turnNumber, text);
        return "accept";
      } : undefined,
      execute: async (calls, turn) => {
        if (!policy || completedTurns + turn + 1 >= maxTurns) throw new Error("TURN_LIMIT");
        if (progress) progress.pending = [...calls];
        await dispatch(calls);
        return "next";
      },
    });
    checkAbort();
    if (!result.finished || !envelope) throw new Error("TURN_LIMIT");
    await finish(run, "SUCCESS", undefined, envelope);
  } catch (error: unknown) {
    const code = error instanceof SyntaxError ? "INVALID_ENVELOPE" : error instanceof Error ? error.message : "";
    const known = /^(?:INVALID_[A-Z_]+|TRUNCATED|RESPONSE_LIMIT|TURN_LIMIT|TOOL_DENIED|TOOL_LIMIT|DEADLINE|(?:MODEL|TOOL)_HTTP_\d{3})$/u.test(code);
    const unknown = attemptedTool || !known || /^(?:DEADLINE|MODEL_HTTP_(?:5\d\d|408))$/u.test(code);
    const failure = known ? code : attemptedTool ? "RUN_TRANSPORT" : "MODEL_TRANSPORT";
    if (error instanceof SessionCallbackError) return finish(run, "UNKNOWN", error.message);
    if (report && !signal.aborted && run.receipt.status === "RUNNING") {
      try { await report("error", turnNumber, failure, currentCall); }
      catch (callbackError) {
        return finish(run, "UNKNOWN", callbackError instanceof SessionCallbackError ? callbackError.message : "SESSION_EVENT_FAILED");
      }
    }
    await finish(run, unknown ? "UNKNOWN" : "FAILED", failure,
      !unknown && envelope ? { usage: envelope.usage } : undefined);
  } finally {
    clearTimeout(timeout);
  }
}

/** 共享后台配置有效且使用 Redis 回执，或显式配置专用回执/检查点时，隔离本地资源。 */
export function hasPrivateBackgroundData(env: NodeJS.ProcessEnv, chatToken?: string): boolean {
  if (env.AGENTS_BACKGROUND_RECEIPT_DB !== undefined || env.AGENTS_BACKGROUND_CHECKPOINT_KEY !== undefined) return true;
  const redisUrl = env.AGENTS_REDIS_URL?.trim() || env.REDIS_URL?.trim();
  return !!redisUrl && sharedConfig(env, chatToken) !== undefined;
}

/** 每个 HTTP 服务仅创建一次。未匹配时交给原路由，后台请求绝不进入聊天鉴权及会话链路。 */
export function createBackgroundHandler(env: NodeJS.ProcessEnv = process.env, fetcher: typeof fetch = fetch, chatToken?: string) {
  return createConfiguredBackgroundHandler(env, fetcher, sharedConfig(env, chatToken), chatToken?.trim());
}

/** 显式注入已解析的设置，便于独立验证调度、授权及持久化行为。 */
export function createConfiguredBackgroundHandler(
  env: NodeJS.ProcessEnv, fetcher: typeof fetch, configured: Config | undefined, chatToken?: string,
) {
  const signingKey = configured?.policy?.mode === "template" ? configured.policy.signingKey : undefined;
  const credentials = [configured?.token, configured?.policy?.authToken, signingKey];
  // 共享模式的模型代理沿用原聊天 API Key，后台三种凭证则必须独立。
  const settings = configured && !credentials.includes(configured.apiKey)
    && !(chatToken && (credentials.includes(chatToken) || (!configured.shared && configured.apiKey === chatToken)))
    ? configured : undefined;
  const dbPath = env.AGENTS_BACKGROUND_RECEIPT_DB;
  const secret = env.AGENTS_BACKGROUND_CHECKPOINT_KEY;
  const redisUrl = env.AGENTS_REDIS_URL?.trim() || env.REDIS_URL?.trim();
  const prefix = env.AGENTS_BACKGROUND_RECEIPT_PREFIX?.trim() ?? "agents:background:v1";
  const ttl = Number(env.AGENTS_BACKGROUND_RECEIPT_TTL_SECONDS ?? defaultTtlSeconds);
  const retentionMs = ttl * 1000;
  let cipher: CheckpointCipher | undefined;
  let store: Store | undefined;
  const persistent = !!redisUrl || dbPath !== undefined || secret !== undefined;
  if (settings && persistent) {
    try {
      if (secret !== undefined) {
        if ([...credentials, settings.apiKey, chatToken].includes(secret)) throw new Error("KEY_REUSED");
        cipher = new CheckpointCipher(secret);
      }
      if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 86400 || !prefix) throw new Error("INVALID_RECEIPT_CONFIG");
      if (redisUrl) store = new RedisReceipts(redisUrl, prefix);
      else if (dbPath) store = new BackgroundReceipts(dbPath);
      else throw new Error("RECEIPT_DB_REQUIRED");
    }
    catch { console.error("[agents] 后台回执存储配置无效，已拒绝受理"); }
  }
  const redis = store instanceof RedisReceipts ? store : undefined;
  const runs = new Map<string, Run>();
  const active = new Set<Promise<void>>();
  let closing = false;
  let reserving = 0;
  const full = () => active.size + reserving >= maxConcurrent || runs.size + reserving >= maxRecords;
  const binding = ({ definitions: tools }: ResolvedTools) => hash(canonical({ tools, url: settings?.url,
    endpoint: settings?.policy?.endpoint ?? null, mode: settings?.policy?.mode ?? null })).toString("hex");
  const launch = (run: Run, data: Submission, tools: ResolvedTools) => {
    runs.set(data.attemptId, run);
    // 租约由共享端裁决，丢失或无法核实即停止本地执行，不覆盖对端的取消或接管。
    const heartbeat = redis ? setInterval(async () => {
      if (run.suspended || run.receipt.status !== "RUNNING") return;
      try { if (await redis.renew(data.attemptId)) return; } catch { /* 无法确认租约 */ }
      if (run.receipt.status === "RUNNING") {
        run.suspended = true;
        run.controller.abort();
      }
    }, 4000).unref() : undefined;
    const task = execute(run, data, settings!, tools, fetcher, chatToken)
      .catch(() => finish(run, "UNKNOWN", "RUN_ERROR"))
      .finally(() => {
        clearInterval(heartbeat);
        active.delete(task);
        if (redis && runs.get(data.attemptId) === run) runs.delete(data.attemptId);
      });
    active.add(task);
  };

  /** 只有原进程失联、授权与端点未变、剩余时间充足时才认领。 */
  const recover = (db: Store, row: StoredReceipt) => restore(db, row, retentionMs, async (sealed, receipt) => {
    const stop = async (errorCode: string) => {
      const terminal: Receipt = { ...receipt, status: "UNKNOWN", errorCode };
      if (await db.finish({ ...row, receiptJson: JSON.stringify(terminal), expires: Date.now() + retentionMs }, row.receiptJson)) return terminal;
      return current();
    };
    async function current() {
      const latest = await db.get(row.attemptId, Date.now());
      if (!latest || latest.fingerprint !== row.fingerprint) throw new Error("RECEIPT_CONFLICT");
      return restore(db, latest, retentionMs, (_, other) => other);
    }
    if (closing || full() || runs.has(row.attemptId)) return receipt;
    if (!cipher || !settings) throw new Error("CHECKPOINT_KEY_REQUIRED");
    const progress = cipher.open(sealed, identity(row)) as Progress;
    const data = progress.data;
    if (progress.version !== 1 || !valid(data, settings) || hash(canonical(data)).toString("hex") !== row.fingerprint
        || hash(data.scope).toString("hex") !== row.scopeHash || data.attemptId !== row.attemptId) return stop("GRANT_CHANGED");
    if (progress.phase === "TOOL") return stop("TOOL_OUTCOME_UNKNOWN");
    const deadline = Date.parse(data.deadlineAt);
    if (deadline <= Date.now()) return stop("DEADLINE");
    const tools = resolveTools(settings.policy, data);
    if (!tools || progress.binding !== binding(tools)) return stop("GRANT_CHANGED");
    if (progress.phase === "MODEL") return stop("MODEL_OUTCOME_UNKNOWN");
    const run: Run = { scope: data.scope, fingerprint: row.fingerprint, controller: new AbortController(),
      receipt, store: db, deadline, cipher, progress, expires: Infinity, retentionMs };
    const claimed = snapshot(run);
    reserving++;
    try {
      if (!await db.checkpoint(claimed, row.receiptJson)) return current();
    } finally { reserving--; }
    if (closing) return receipt;
    run.previous = claimed.receiptJson;
    launch(run, data, tools);
    return run.receipt;
  });
  let scanning = false;
  const scan = async () => {
    if (closing || !store || (!cipher && !redis) || scanning) return;
    scanning = true;
    try {
      const now = Date.now();
      for (const [id, run] of runs) if (run.expires <= now) runs.delete(id);
      for (const id of await store.pending(now)) {
        if (runs.has(id)) continue;
        if (closing || full()) break;
        const row = await store.get(id, now);
        if (!row) continue;
        try { await recover(store, row); }
        catch { console.error("[agents] 无法恢复后台检查点，原记录已保留"); }
      }
    } catch { console.error("[agents] 后台检查点扫描失败"); }
    finally { scanning = false; }
  };
  void scan();
  const timer = (cipher || redis) && store ? setInterval(scan, 5000).unref() : undefined;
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
    const unavailable = () => send(503, { errorCode: "RECEIPT_STORE_UNAVAILABLE" });
    if ((persistent && !store) || !Number.isSafeInteger(ttl) || ttl < 1 || ttl > 86400) return unavailable();
    const now = Date.now();
    for (const [id, run] of runs) if (run.expires <= now) runs.delete(id);
    if (path === root && req.method === "POST") {
      let data: unknown;
      let fingerprint: string;
      let tools: ResolvedTools | undefined;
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
      const previous = redis ? undefined : runs.get(attemptId);
      if (previous) {
        if (previous.fingerprint !== fingerprint) return send(409, { errorCode: "ATTEMPT_CONFLICT" });
        return send(200, previous.receipt);
      }
      const existing = async () => {
        if (!store) return false;
        try {
          const row = await store.get(attemptId, Date.now());
          if (!row) return false;
          if (row.fingerprint !== fingerprint || row.scopeHash !== hash(scope).toString("hex")) {
            return send(409, { errorCode: "ATTEMPT_CONFLICT" });
          }
          return send(200, await recover(store, row));
        } catch { return unavailable(); }
      };
      if (await existing()) return true;
      if (closing) return unavailable();
      const remaining = Date.parse(data.deadlineAt) - Date.now();
      if (remaining <= 0 || remaining > maxDurationMs) return send(400, { errorCode: "INVALID_DEADLINE" });
      if (full()) return send(429, { errorCode: "CAPACITY" });
      const run: Run = { scope, fingerprint, store, retentionMs, deadline: Date.parse(data.deadlineAt), controller: new AbortController(), expires: Infinity,
        receipt: { attemptId, claimVersion, skill, packageDigest, status: "RUNNING" } };
      if (store) {
        reserving++;
        try {
          if (cipher) {
            run.cipher = cipher;
            run.progress = { version: 1, data, messages: [], phase: "READY", pending: [],
              remainingBytes: 4 * maxResponseBytes, binding: binding(tools) };
          }
          const initial = snapshot(run);
          if (!await store.reserve(initial, Date.now())) return await existing() || unavailable();
          if (closing) return unavailable();
          run.previous = initial.receiptJson;
          if (Date.now() >= run.deadline) {
            await finish(run, "UNKNOWN", "DEADLINE");
            return send(200, run.receipt);
          }
        } catch { return unavailable(); }
        finally { reserving--; }
      }
      send(202, run.receipt);
      launch(run, data, tools);
      return true;
    }
    const match = /^\/internal\/background\/runs\/([^/]+)(\/cancel)?$/u.exec(path);
    if (match && req.method === (match[2] ? "POST" : "GET")) {
      let id: string;
      try { id = decodeURIComponent(match[1]); } catch { return send(400, { errorCode: "INVALID_ID" }); }
      const run = redis ? undefined : runs.get(id);
      const scope = req.headers["x-run-scope"];
      if (!run && store && typeof scope === "string") {
        try {
          const row = await store.get(id, Date.now());
          if (row && row.scopeHash === hash(scope).toString("hex")) {
            if (match[2] && redis) {
              // 取消先于恢复，避免取消请求本身重新启动失联任务。
              const { ownerPid, processStart, sealed, ...saved } = JSON.parse(row.receiptJson);
              if (saved.status !== "RUNNING") return send(200, saved);
              const cancelled: Receipt = { ...saved, status: "CANCELLED" };
              if (await redis.cancel({ ...row, receiptJson: JSON.stringify(cancelled), expires: Date.now() + retentionMs })) {
                const local = runs.get(id);
                if (local) { local.suspended = true; local.controller.abort(); }
                return send(200, cancelled);
              }
              const latest = await redis.get(id, Date.now());
              if (!latest || latest.fingerprint !== row.fingerprint) return unavailable();
              return send(200, await restore(redis, latest, retentionMs, (_, other) => other));
            }
            const receipt = await recover(store, row);
            if (match[2] && receipt.status === "RUNNING") return send(409, { errorCode: "NOT_EXECUTOR" });
            return send(200, receipt);
          }
        } catch { return unavailable(); }
      }
      if (run && run.scope === req.headers["x-run-scope"]) {
        if (match[2] && run.receipt.status === "RUNNING") {
          await finish(run, "CANCELLED");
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
      clearInterval(timer);
      for (const run of runs.values()) {
        if (run.receipt.status !== "RUNNING") continue;
        if (run.progress?.phase === "READY") {
          run.suspended = true;
          try { await persist(run); }
          catch { run.suspended = false; }
        }
        if (!run.suspended) await finish(run, "UNKNOWN", "SERVER_CLOSING");
        run.controller.abort();
      }
      await Promise.all(active);
      await store?.close();
      store = undefined;
    },
  });
}
