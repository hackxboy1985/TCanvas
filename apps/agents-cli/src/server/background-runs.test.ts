import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { CheckpointCipher } from "./background-checkpoint.js";
import { longFetch } from "./background-fetch.js";
import { createTodoTool } from "../core/tools/todo.js";
import { TodoManager } from "../core/planner/todo.js";
import { definition, parseCalls, resolveTools, type ToolPolicy } from "./background-tools.js";
import { createBackgroundHandler, createConfiguredBackgroundHandler, hasPrivateBackgroundData } from "./background-runs.js";

const config = {
  AGENTS_BACKGROUND_TOKEN: "test-service",
  AGENTS_BACKGROUND_API_KEY: "test-model",
  AGENTS_BACKGROUND_MODEL_URL: "https://model.invalid/v1/chat/completions",
  AGENTS_BACKGROUND_MODELS: "demo",
};
const headers = { Authorization: "Bearer test-service", "X-Run-Scope": "scope-a" };
const rules = "仅返回 JSON";
const skill = "demo.run@v2";
const usage = { prompt_tokens: 17, completion_tokens: 5 };
const envelope = { choices: [{ finish_reason: "stop", message: { content: '{"ok":true}' } }], usage };

function task(attemptId = "one") {
  return { attemptId, claimVersion: 1, skill, rules, scope: "scope-a", model: "demo", maxTokens: 50,
    deadlineAt: new Date(Date.now() + 30000).toISOString(), input: { sample: "示例" },
    packageDigest: createHash("sha256").update(skill + "\n" + rules).digest("hex") };
}

/** 原独立配置仅用于构造静态工具、模板及持久库测试夹具，不经过生产配置入口。 */
function backgroundTools(env: NodeJS.ProcessEnv): ToolPolicy | null | undefined {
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
  const tools = new Map<string, { definition: NonNullable<ReturnType<typeof definition>>; skills: string[] }>();
  try {
    const entries: unknown = JSON.parse(raw);
    if (!Array.isArray(entries) || !entries.length) return null;
    for (const entry of entries) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
      const tool = definition(entry);
      const { skills } = entry;
      if (!tool || tools.has(tool.name) || !Array.isArray(skills) || !skills.length
          || !skills.every((s: unknown) => typeof s === "string" && s.trim())) return null;
      tools.set(tool.name, { definition: tool, skills });
    }
    return { mode: "static", endpoint: url.href, authToken, tools };
  } catch { return null; }
}

/** 将旧测试环境转换成显式注入的执行配置。 */
function legacyConfig(env: NodeJS.ProcessEnv) {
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

/** 旧用例显式注入测试配置，避免生产入口兼容旧环境变量。 */
async function start(t: TestContext, model: typeof fetch, env: NodeJS.ProcessEnv = config, chatToken?: string) {
  return serve(t, createConfiguredBackgroundHandler(env, model, legacyConfig(env), chatToken));
}

/** 在本地回环挂载待测处理器，提交、查询与取消共用同一服务身份。 */
async function serve(t: TestContext, handler: ReturnType<typeof createBackgroundHandler>, token = config.AGENTS_BACKGROUND_TOKEN) {
  const headers = { Authorization: `Bearer ${token}`, "X-Run-Scope": "scope-a" };
  const server = createServer(async (req, res) => {
    if (!(await handler(req, res))) res.writeHead(418).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port + "/internal/background/runs";
  const submit = (data: unknown) => fetch(base, { method: "POST", headers, body: JSON.stringify(data) });
  const read = (path = "/one", scope = "scope-a") => fetch(base + path, {
    method: path.endsWith("/cancel") ? "POST" : "GET", headers: { ...headers, "X-Run-Scope": scope },
  });
  return { base, submit, read, shutdown: handler.shutdown };
}

test("持久库配置错误不接受任务，不静默回退内存", async t => {
  let calls = 0;
  const api = await start(t, async () => { calls++; return Response.json(envelope); }, {
    ...config, AGENTS_BACKGROUND_RECEIPT_DB: "relative.sqlite",
  });
  assert.equal((await api.submit(task())).status, 503);
  assert.equal(calls, 0);
});

test("同库执行者存活时另一服务只能查询，不能误判失联、取消或重复执行", async t => {
  const dir = mkdtempSync(join(tmpdir(), "agents-live-"));
  const env = { ...config, AGENTS_BACKGROUND_RECEIPT_DB: join(dir, "receipts.sqlite") };
  let calls = 0;
  const pending: typeof fetch = async (_, init) => {
    calls++;
    await once(init!.signal!, "abort");
    return Response.json(envelope);
  };
  const first = await start(t, pending, env);
  const second = await start(t, pending, env);
  try {
    const data = task();
    assert.equal((await first.submit(data)).status, 202);
    assert.equal((await (await second.submit(data)).json()).status, "RUNNING");
    assert.equal((await second.read("/one/cancel")).status, 409);
    assert.equal((await second.read("/one", "wrong")).status, 404);
    assert.equal((await (await first.read("/one/cancel")).json()).status, "CANCELLED");
    assert.equal((await (await second.read()).json()).status, "CANCELLED");
    assert.equal(calls, 1);
  } finally {
    await Promise.all([first.shutdown(), second.shutdown()]);
    rmSync(dir, { recursive: true });
  }
});

test("默认禁用，聊天路由不受影响", async (t) => {
  const api = await start(t, async () => assert.fail(), {});
  assert.equal((await api.submit(task())).status, 503);
  assert.equal((await fetch(new URL("/chat", api.base))).status, 418);
});

test("拒绝无授权、错误摘要、任意模型和额外上下文", async (t) => {
  let calls = 0;
  const api = await start(t, async () => { calls++; return Response.json(envelope); });
  assert.equal((await fetch(api.base)).status, 401);
  for (const change of [{ model: "other" }, { packageDigest: "bad" }, { tools: [] }, { claimVersion: 0 },
    { input: [] }, { scope: "" }, { deadlineAt: new Date(0).toISOString() }, { maxTokens: -1 }]) {
    assert.equal((await api.submit({ ...task(), ...change })).status, 400);
  }
  assert.equal(calls, 0);
});

test("仅传规则和数据；同请求返回原回执，不同请求冲突", async (t) => {
  const requests: RequestInit[] = [];
  const api = await start(t, async (_, init) => {
    requests.push(init ?? {});
    return Response.json(envelope);
  });
  const data = task();
  const accepted = await api.submit(data);
  assert.equal(accepted.status, 202);
  assert.deepEqual(await accepted.json(), { attemptId: "one", claimVersion: 1, skill, packageDigest: data.packageDigest, status: "RUNNING" });
  assert.equal((await api.submit(data)).status, 200);
  assert.equal((await api.submit({ ...data, claimVersion: 2 })).status, 409);
  assert.equal((await api.read("/one", "scope-b")).status, 404);
  const expected = { attemptId: "one", claimVersion: 1, skill, packageDigest: data.packageDigest, status: "SUCCESS", envelope };
  assert.deepEqual(await (await api.read()).json(), expected);
  assert.deepEqual(await (await api.read("/one/cancel")).json(), expected);
  assert.equal(requests.length, 1);
  assert.deepEqual(JSON.parse(String(requests[0].body)), { model: "demo", max_tokens: 50, stream: true, stream_options: { include_usage: true }, store: false,
    response_format: { type: "json_object" }, messages: [{ role: "system", content: rules }, { role: "user", content: JSON.stringify(data.input) }] });
  assert.equal(new Headers(requests[0].headers).get("Authorization"), "Bearer test-model");
  assert.equal(requests[0].redirect, "error");
});

test("取消限同一作用域，满载不再投递，终态不能被迟到结果覆盖", async (t) => {
  const signals: AbortSignal[] = [];
  const api = await start(t, (_, init) => new Promise<Response>((resolve) => {
    const signal = init?.signal;
    assert.ok(signal);
    signals.push(signal);
    signal.addEventListener("abort", () => resolve(Response.json(envelope)), { once: true });
  }));
  for (let i = 0; i < 8; i++) assert.equal((await api.submit(task(String(i)))).status, 202);
  assert.equal((await api.submit(task("busy"))).status, 429);
  assert.equal((await api.read("/0/cancel", "scope-b")).status, 404);
  assert.equal(signals[0].aborted, false);
  for (let i = 0; i < 8; i++) await api.read("/" + i + "/cancel");
  assert.ok(signals.every((signal) => signal.aborted));
  assert.match(await (await api.read("/0")).text(), /"status":"CANCELLED"/u);
});

test("失联不重发，截断不采纳但保留用量", async (t) => {
  let calls = 0;
  const api = await start(t, async () => {
    if (++calls === 1) throw new Error("模拟断开");
    return Response.json({ choices: [{ finish_reason: "length" }], usage });
  });
  const data = task();
  await api.submit(data);
  assert.match(await (await api.submit(data)).text(), /"status":"UNKNOWN"/u);
  await api.submit(task("two"));
  const text = await (await api.read("/two")).text();
  assert.match(text, /"errorCode":"TRUNCATED"/u);
  assert.match(text, /"completion_tokens":5/u);
  assert.equal(calls, 2);
});

const lookup = { name: "lookup", description: "查询任务数据", parameters: { type: "object" } };
const authorized = {
  ...config, AGENTS_BACKGROUND_TOOL_URL: "https://tools.invalid/run", AGENTS_BACKGROUND_TOOL_TOKEN: "test-callback",
  AGENTS_BACKGROUND_TOOLS: JSON.stringify([{ ...lookup, skills: [skill] }, { ...lookup, name: "other", skills: ["other@v1"] }]),
};
const withTools = () => ({ ...task(), remoteTools: [lookup.name] });
const call = (name = lookup.name, id = "call1") => ({ id, type: "function", function: { name, arguments: '{"q":1}' } });
const requestTools = (...calls: ReturnType<typeof call>[]) => Response.json({
  choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: calls } }], usage,
});

const sessionId = "c9e44418-8948-494c-ab4e-6dd3a91c7578";
const sessionConfig = { ...authorized, AGENTS_BACKGROUND_TOOL_URL: "https://tools.invalid/internal/tools/execute" };
const eventUrl = "https://tools.invalid/internal/session/events";

test("会话仅接受 UUID、已授权策略及固定工具路径，未传不回调", async t => {
  for (const env of [config, authorized, sessionConfig]) {
    const calls: string[] = [];
    const api = await start(t, async url => { calls.push(String(url)); return Response.json(envelope); }, env);
    const data = task();
    for (const id of [null, "", "one", 3, ...(env === sessionConfig ? [] : [sessionId])]) {
      assert.equal((await api.submit({ ...data, sessionId: id })).status, 400);
    }
    assert.equal((await api.submit(data)).status, 202);
    assert.deepEqual(calls, [config.AGENTS_BACKGROUND_MODEL_URL]);
  }
});

test("会话按序记录公开正文和工具历史，模型仍读取原文并支持 32768", async t => {
  const data = { ...withTools(), sessionId, maxTokens: 32768 };
  const requests: { url: string; body: string; auth: string | null; method?: string }[] = [];
  let turns = 0;
  const api = await start(t, async (url, init) => {
    requests.push({ url: String(url), body: String(init?.body), auth: new Headers(init?.headers).get("authorization"), method: init?.method });
    if (url === eventUrl) return new Response(null, { status: 204 });
    if (url === sessionConfig.AGENTS_BACKGROUND_TOOL_URL) return Response.json({ content: "工具原文" });
    if (turns++) return Response.json({ choices: [{ finish_reason: "stop", message: {
      content: '<think>隐私</think>{"ok":true}', reasoning_content: "私有" } }] });
    const invocation = call();
    invocation.function.arguments = '{"q":1,"apiKey":"秘密"}';
    return Response.json({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [invocation],
      content: "<THINK>隐私</THINK>公开 test-model<THINK>未闭合", reasoning_content: "私有" } }] });
  }, { ...sessionConfig, AGENTS_BACKGROUND_TOOLS: JSON.stringify([{ ...lookup, skills: [skill],
    historyPolicy: "placeholder", historyPlaceholder: "已省略" }]) });
  assert.equal((await api.submit(data)).status, 202);
  const receipt = await (await api.read()).json();
  assert.equal(receipt.status, "SUCCESS");
  assert.doesNotMatch(JSON.stringify(receipt), /私有|隐私|reasoning_content/u);
  const callbacks = requests.filter(req => req.url === eventUrl);
  const events = callbacks.map(req => {
    assert.equal(req.auth, "Bearer test-callback");
    assert.equal(req.method, "POST");
    assert.doesNotMatch(req.body, /隐私|未闭合|私有|工具原文|秘密|test-model|test-service|test-callback|示例|仅返回 JSON/u);
    const { events, ...identity } = JSON.parse(req.body);
    assert.deepEqual(identity, { attemptId: data.attemptId, scope: data.scope, skill, packageDigest: data.packageDigest,
      claimVersion: 1, sessionId });
    assert.equal(events.length, 1);
    assert.ok(Number.isSafeInteger(events[0].at));
    return events[0];
  });
  assert.deepEqual(events.map(e => e.id), ["model:1", "assistant:1", "call:1", "tool:1", "result:1", "model:2", "assistant:2"]);
  assert.deepEqual(events.map(e => e.role), ["model", "assistant", "call", "tool", "result", "model", "assistant"]);
  for (const e of events.slice(2, 5)) { assert.equal(e.callId, "call1"); assert.equal(e.tool, lookup.name); }
  assert.match(events[1].content, /^公开/u);
  assert.deepEqual(JSON.parse(events[2].content), { q: 1 });
  assert.equal(events[4].content, "已省略");
  assert.equal(events[6].content, '{"ok":true}');
  const models = requests.filter(req => req.url === config.AGENTS_BACKGROUND_MODEL_URL);
  assert.equal(models.length, 2);
  for (const req of models) {
    assert.equal(JSON.parse(req.body).max_tokens, 32768);
    assert.doesNotMatch(req.body, /historyPolicy|已省略|sessionId/u);
  }
  assert.match(models[1].body, /工具原文/u);
  assert.equal((await api.submit(data)).status, 200);
  assert.equal(requests.length, 10);
});

test("会话事件限长，模型失败仅回传错误码，回调故障不继续执行", async t => {
  for (const mode of ["long", "model", "http", "network"]) {
    const events: { role: string; content: string }[] = [];
    let models = 0;
    const api = await start(t, async (url, init) => {
      if (url === eventUrl) {
        events.push(...JSON.parse(String(init?.body)).events);
        if (mode === "network") throw new Error("私有");
        return new Response("私有", { status: mode === "http" ? 403 : 200 });
      }
      models++;
      if (mode === "model") return new Response("私有", { status: 400 });
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ text: "长".repeat(20000) }) } }] });
    }, sessionConfig);
    assert.equal((await api.submit({ ...task(), sessionId })).status, 202);
    const receipt = await (await api.read()).json();
    assert.doesNotMatch(JSON.stringify({ events, receipt }), /私有/u);
    if (mode === "long") {
      assert.equal(receipt.status, "SUCCESS");
      assert.equal(events[1].content.length, 16000);
    } else if (mode === "model") {
      assert.equal(receipt.status, "FAILED");
      assert.equal(events[1].role, "error");
      assert.equal(events[1].content, "MODEL_HTTP_400");
    } else {
      assert.equal(models, 0);
      assert.equal(events.length, 1);
      assert.equal(receipt.status, "UNKNOWN");
      assert.equal(receipt.errorCode, mode === "http" ? "SESSION_HTTP_403" : "SESSION_TRANSPORT");
    }
  }
});

const template = {
  ...config, AGENTS_BACKGROUND_TEMPLATE_GRANTS: "true",
  AGENTS_BACKGROUND_TOOL_URL: authorized.AGENTS_BACKGROUND_TOOL_URL,
  AGENTS_BACKGROUND_TOOL_TOKEN: authorized.AGENTS_BACKGROUND_TOOL_TOKEN,
};

/** 按发送方的原始字节构造签名，允许测试传入格式错误但已签名的载荷。 */
function signed(data: ReturnType<typeof task>, definitions: Array<typeof lookup | { name: string; sourceType: string }>,
    toolGrant = Buffer.from(JSON.stringify(definitions)).toString("base64url"), signingKey = template.AGENTS_BACKGROUND_TOOL_TOKEN) {
  const { attemptId, claimVersion, scope, skill, packageDigest, deadlineAt } = data;
  const payload = [attemptId, claimVersion, scope, skill, packageDigest, deadlineAt, toolGrant].join("\n");
  const toolSignature = createHmac("sha256", signingKey).update(payload).digest("hex");
  return { ...data, remoteTools: definitions.map(tool => tool.name), toolGrant, toolSignature };
}

test("模板授权与静态配置互斥，未开启时拒绝签名字段", async t => {
  for (const env of [{ ...authorized, ...template }, { ...config, AGENTS_BACKGROUND_TEMPLATE_GRANTS: "true" }]) {
    const api = await start(t, fetch, env);
    assert.equal((await api.submit(signed(task(), []))).status, 503);
  }
  for (const env of [config, authorized]) {
    const api = await start(t, fetch, env);
    assert.equal((await api.submit(signed(task(), []))).status, 400);
  }
});

test("模板授权绑定尝试、顺序和定义，空列表也必须签名", async t => {
  const requests: string[] = [];
  const api = await start(t, async (_, init) => { requests.push(String(init?.body)); return Response.json(envelope); }, template);
  const data = task();
  const grant = signed(data, [lookup, { ...lookup, name: "second" }]);
  const empty = signed(data, []);
  for (const change of [{ toolSignature: undefined }, { toolGrant: undefined }, { toolSignature: grant.toolSignature.toUpperCase() },
    { attemptId: "two" }, { claimVersion: 2 }, { scope: "scope-b" }, { deadlineAt: new Date(Date.now() + 60000).toISOString() },
    { remoteTools: undefined }, { remoteTools: ["second", lookup.name] }, { remoteTools: [lookup.name] },
    { toolGrant: empty.toolGrant }, { remoteToolConfig: {} }]) {
    assert.equal((await api.submit({ ...grant, ...change })).status, 400);
  }
  for (const invalid of [data, { ...data, remoteTools: [] }, signed(data, [lookup, lookup]),
    signed(data, [{ ...lookup, description: "" }]), signed(data, [{ ...lookup, parameters: { type: "array" } }]),
    signed(data, [], empty.toolGrant + "="), signed(data, [], "W11"), signed(data, [], "e30"),
    signed(data, [lookup], Buffer.from(JSON.stringify([{ ...lookup, endpoint: "https://other.invalid" }])).toString("base64url"))]) {
    assert.equal((await api.submit(invalid)).status, 400);
  }
  assert.equal(requests.length, 0);
  assert.equal((await api.submit(empty)).status, 202);
  assert.equal(JSON.parse(requests[0]).tools, undefined);
  assert.equal((await api.submit(grant)).status, 409);
});

const localTodo = { name: "TodoWrite", sourceType: "LOCAL" };

test("待办仅接受签名末项的精确本地标记，远程名额独立限制为 32", async t => {
  const api = await start(t, async () => Response.json(envelope), template);
  const data = task();
  const remote = Array.from({ length: 32 }, (_, i) => ({ ...lookup, name: "lookup" + i }));
  const valid = signed(data, [...remote, localTodo]);
  for (const invalid of [signed(data, [localTodo, lookup]), signed(data, [localTodo, localTodo]),
    signed(data, [{ ...localTodo, name: "bash" }]), signed(data, [{ ...localTodo, sourceType: "REMOTE" }]),
    signed(data, [{ ...lookup, name: localTodo.name }]), signed(data, [{ ...lookup, ...localTodo }]),
    signed(data, [...remote, lookup]), signed(data, [...remote, lookup, localTodo]),
    { ...valid, remoteTools: [...remote.map(tool => tool.name), "other"] }, { ...valid, toolSignature: undefined }]) {
    assert.equal((await api.submit(invalid)).status, 400);
  }
  assert.equal((await api.submit(valid)).status, 202);
  assert.equal(backgroundTools({ ...authorized, AGENTS_BACKGROUND_TOOLS: JSON.stringify([
    { ...lookup, name: localTodo.name, skills: [skill] },
  ]) }), null);
});

test("待办管理器按尝试隔离，加密检查点中的清单可无调用地恢复", () => {
  const policy = backgroundTools(template);
  assert.ok(policy);
  const grant = signed(task(), [localTodo]);
  const first = resolveTools(policy, grant);
  const second = resolveTools(policy, signed(task("two"), [localTodo]));
  assert.ok(first?.todo && second?.todo);
  assert.deepEqual(first.remote, []);
  first.todo.manager.update([{ content: "核对", activeForm: "核对中", status: "in_progress" }]);
  assert.deepEqual(second.todo.manager.snapshot(), []);
  const restored = resolveTools(policy, grant);
  assert.ok(restored?.todo);
  const cipher = new CheckpointCipher("ab".repeat(32));
  const sealed = cipher.seal({ todos: first.todo.manager.snapshot() }, grant.attemptId);
  const progress = cipher.open(sealed, grant.attemptId) as { todos: ReturnType<TodoManager["snapshot"]> };
  restored.todo.manager.update(progress.todos);
  assert.equal(restored.todo.manager.render(), first.todo.manager.render());
});

test("待办使用内置定义、会话事件与结果，混合批次只回调远程工具", async t => {
  const events: Array<{ role: string; tool: string; callId: string; content: string }> = [];
  const remotes: string[] = [];
  const models: string[] = [];
  const todoCall = call(localTodo.name, "todo1");
  todoCall.function.arguments = JSON.stringify({ items: [{ content: "核对", activeForm: "核对中", status: "completed" }] });
  const api = await start(t, async (url, init) => {
    const raw = String(init?.body);
    if (url === eventUrl) {
      events.push(...JSON.parse(raw).events);
      return new Response(null, { status: 204 });
    }
    if (url === sessionConfig.AGENTS_BACKGROUND_TOOL_URL) {
      remotes.push(JSON.parse(raw).toolName);
      return Response.json({ content: "远程结果" });
    }
    models.push(raw);
    return models.length === 1 ? requestTools(todoCall, call()) : Response.json(envelope);
  }, { ...template, AGENTS_BACKGROUND_TOOL_URL: sessionConfig.AGENTS_BACKGROUND_TOOL_URL });
  assert.equal((await api.submit({ ...signed(task(), [lookup, localTodo]), sessionId })).status, 202);
  assert.equal((await (await api.read()).json()).status, "SUCCESS");
  assert.deepEqual(remotes, [lookup.name]);
  assert.deepEqual(JSON.parse(models[0]).tools.map((tool: { function: unknown }) => tool.function),
    [lookup, createTodoTool(new TodoManager()).definition]);
  const todoEvents = events.filter(event => event.tool === localTodo.name);
  assert.deepEqual(todoEvents.map(event => event.role), ["call", "tool", "result"]);
  assert.ok(todoEvents.every(event => event.callId === todoCall.id));
  assert.deepEqual(JSON.parse(todoEvents[0].content), JSON.parse(todoCall.function.arguments));
  assert.deepEqual(JSON.parse(todoEvents[2].content), JSON.parse(todoCall.function.arguments));
  assert.ok(JSON.parse(models[1]).messages.at(-2).content.startsWith("[x] 核对"));
  assert.deepEqual(JSON.parse(models[1]).messages.at(-2), {
    role: "tool", tool_call_id: todoCall.id, content: JSON.parse(models[1]).messages.at(-2).content,
  });
});

test("并发模板同名工具定义逐轮隔离，签名不进入模型和固定回调", async t => {
  const models: string[] = [];
  const callbacks: string[] = [];
  let release!: () => void;
  const bothStarted = new Promise<void>(resolve => { release = resolve; });
  const api = await start(t, async (url, init) => {
    const raw = String(init?.body);
    if (url === template.AGENTS_BACKGROUND_TOOL_URL) {
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer test-callback");
      callbacks.push(raw);
      return Response.json({ content: JSON.parse(raw).attemptId });
    }
    assert.equal(url, config.AGENTS_BACKGROUND_MODEL_URL);
    models.push(raw);
    if (models.length === 2) release();
    await bothStarted;
    return JSON.parse(raw).messages.length === 2 ? requestTools(call()) : Response.json(envelope);
  }, template);
  const tasks = ["a", "b"].map(id => signed({ ...task(id), input: { sample: id } }, [{ ...lookup, description: id }]));
  await Promise.all(tasks.map(async data => assert.equal((await api.submit(data)).status, 202)));
  for (const data of tasks) {
    const id = data.attemptId;
    assert.match(await (await api.read("/" + id)).text(), /"status":"SUCCESS"/u);
    const turns = models.map(raw => JSON.parse(raw)).filter(body => JSON.parse(body.messages[1].content).sample === id);
    assert.equal(turns.length, 2);
    for (const turn of turns) assert.deepEqual(turn.tools, [{ type: "function", function: { ...lookup, description: id } }]);
    assert.equal(turns[1].messages.at(-1).content, id);
    assert.deepEqual(callbacks.map(raw => JSON.parse(raw)).find(body => body.attemptId === id), {
      attemptId: id, claimVersion: 1, scope: data.scope, skill, packageDigest: data.packageDigest,
      toolName: lookup.name, toolCallId: "call1", providerKind: "remote", args: { q: 1 },
    });
    for (const raw of models) assert.ok(!raw.includes(data.toolGrant) && !raw.includes(data.toolSignature));
  }
});

test("聊天令牌不得兼作后台服务、模型或回调凭证", async t => {
  for (const token of [config.AGENTS_BACKGROUND_TOKEN, config.AGENTS_BACKGROUND_API_KEY, authorized.AGENTS_BACKGROUND_TOOL_TOKEN]) {
    const api = await start(t, async () => assert.fail(), authorized, token);
    assert.equal((await api.submit(withTools())).status, 503);
  }
});

/** 按跨端协议独立生成测试期望值，不复用被测实现。 */
function sharedKeys(chatToken: string) {
  const derive = (purpose: "service" | "callback" | "grant") => createHmac("sha256", chatToken)
    .update("lens-background-v1:" + purpose, "utf8").digest("hex");
  return { service: derive("service"), callback: derive("callback"), grant: derive("grant") };
}

const chatPath = "/api/canvas/agent/llm/v1";
const callbackPath = "/api/lens/background-agent";

test("聊天配置缺失或路径错误时不回退到旧后台配置", async t => {
  const chatToken = randomUUID();
  const base = "https://lens.invalid" + chatPath;
  const invalidBases = ["https://lens.invalid/v1", "http://lens.invalid" + chatPath, base + "?q=1", base + "#fragment"];
  for (const env of [authorized, { ...authorized, AGENTS_API_BASE_URL: base },
    ...invalidBases.map(url => ({ ...authorized, AGENTS_API_KEY: chatToken, AGENTS_API_BASE_URL: url }))]) {
    const api = await serve(t, createBackgroundHandler(env, async () => assert.fail(), chatToken));
    assert.equal((await api.submit(withTools())).status, 503);
  }
});

test("共享后台使用 Redis 回执时启用本地能力隔离，普通聊天不启用", () => {
  const chatToken = randomUUID();
  const shared = { AGENTS_API_KEY: randomUUID(), AGENTS_API_BASE_URL: "https://lens.invalid" + chatPath };
  const redisUrl = "redis://127.0.0.1:6379";
  assert.equal(hasPrivateBackgroundData(shared, chatToken), false);
  assert.equal(hasPrivateBackgroundData({ ...shared, AGENTS_REDIS_URL: redisUrl }, chatToken), true);
  assert.equal(hasPrivateBackgroundData({ ...shared, REDIS_URL: redisUrl }, chatToken), true);
  assert.equal(hasPrivateBackgroundData({ ...shared, AGENTS_REDIS_URL: "   " }, chatToken), false);
  assert.equal(hasPrivateBackgroundData({ ...shared, AGENTS_REDIS_URL: redisUrl }), false);
  assert.equal(hasPrivateBackgroundData({ ...shared, AGENTS_API_BASE_URL: "https://lens.invalid/v1", AGENTS_REDIS_URL: redisUrl }, chatToken), false);
  assert.equal(hasPrivateBackgroundData({ AGENTS_BACKGROUND_RECEIPT_DB: "receipts.sqlite" }, chatToken), true);
  assert.equal(hasPrivateBackgroundData({ AGENTS_BACKGROUND_CHECKPOINT_KEY: "secret" }, chatToken), true);
});

test("共享模式拒绝错误服务身份与错误授权签名，不派发模型或工具", async t => {
  const chatToken = randomUUID();
  const keys = sharedKeys(chatToken);
  const env = { ...authorized, AGENTS_API_KEY: chatToken, AGENTS_API_BASE_URL: "https://lens.invalid" + chatPath };
  let calls = 0;
  const api = await serve(t, createBackgroundHandler(env, async () => { calls++; return Response.json(envelope); }, chatToken), keys.service);
  const data = task();
  const valid = signed(data, [lookup], undefined, keys.grant);
  for (const key of [chatToken, keys.callback, keys.grant, config.AGENTS_BACKGROUND_TOKEN]) {
    const response = await fetch(api.base, { method: "POST", body: JSON.stringify(valid),
      headers: { ...headers, Authorization: `Bearer ${key}` } });
    assert.equal(response.status, 401);
  }
  for (const key of [chatToken, keys.service, keys.callback, authorized.AGENTS_BACKGROUND_TOOL_TOKEN]) {
    assert.equal((await api.submit(signed(data, [lookup], undefined, key))).status, 400);
  }
  assert.equal((await api.submit(withTools())).status, 400);
  assert.equal(calls, 0);
  // 聊天代理允许 API Key 与聊天令牌相同；合法空授权仍须签名。
  assert.equal((await api.submit(signed(data, [], undefined, keys.grant))).status, 202);
  assert.equal(calls, 1);
});

test("仅聊天配置：真实回环核对模型、签名工具和会话事件的路径与身份", { timeout: 8000 }, async t => {
  const chatToken = randomUUID();
  const keys = sharedKeys(chatToken);
  const modelKey = randomUUID();
  const prefix = "/lens";
  const modelPath = prefix + chatPath + "/chat/completions";
  const toolPath = prefix + callbackPath + "/tools/execute";
  const eventPath = prefix + callbackPath + "/session/events";
  const events: string[] = [];
  const models: string[] = [];
  const tools: string[] = [];
  const data = { ...task(), sessionId, model: "deepseek-flash" };
  const grant = signed(data, [lookup], undefined, keys.grant);
  const server = createServer(async (req, res) => {
    const expected = req.url === modelPath ? modelKey : keys.callback;
    if (req.method !== "POST" || req.headers.authorization !== `Bearer ${expected}`) return res.writeHead(403).end();
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    if ([chatToken, modelKey, ...Object.values(keys), grant.toolSignature, grant.toolGrant].some(value => body.includes(value))) {
      return res.writeHead(400).end();
    }
    res.setHeader("Content-Type", "application/json");
    if (req.url === modelPath) {
      models.push(body);
      return res.end(models.length === 1 ? await requestTools(call()).text() : JSON.stringify(envelope));
    }
    if (req.url === toolPath) {
      tools.push(body);
      return res.end(JSON.stringify({ content: "回环工具结果" }));
    }
    if (req.url !== eventPath) return res.writeHead(404).end();
    const event = JSON.parse(body);
    if (event.sessionId !== sessionId || event.attemptId !== data.attemptId) return res.writeHead(400).end();
    events.push(...event.events.map((item: { id: string }) => item.id));
    res.writeHead(204).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const env = { AGENTS_API_BASE_URL: `http://127.0.0.1:${address.port}${prefix}${chatPath}/`, AGENTS_API_KEY: modelKey };
  const api = await serve(t, createBackgroundHandler(env, fetch, chatToken), keys.service);
  assert.equal((await api.submit(grant)).status, 202);
  const deadline = Date.now() + 5000;
  let receipt = await (await api.read()).json();
  while (receipt.status === "RUNNING" && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
    receipt = await (await api.read()).json();
  }
  assert.equal(receipt.status, "SUCCESS");
  assert.equal(models.length, 2);
  assert.equal(JSON.parse(models[0]).model, data.model);
  assert.deepEqual(JSON.parse(models[0]).tools, [{ type: "function", function: lookup }]);
  assert.equal(tools.length, 1);
  assert.equal(JSON.parse(tools[0]).toolName, lookup.name);
  assert.equal(JSON.parse(models[1]).messages.at(-1).content, "回环工具结果");
  assert.deepEqual(events, ["model:1", "call:1", "tool:1", "result:1", "model:2", "assistant:2"]);
});

test("共用循环只暴露任务工具，携带独立身份回调，结果仅回注本次尝试", async t => {
  const requests: RequestInit[] = [];
  const api = await start(t, async (url, init) => {
    requests.push(init!);
    if (url === authorized.AGENTS_BACKGROUND_TOOL_URL) return Response.json({ content: "仅本次可见", hidden: true });
    return requests.length === 1 ? requestTools(call()) : Response.json(envelope);
  }, authorized);
  const data = withTools();
  assert.equal((await api.submit(data)).status, 202);
  const receipt = await (await api.read()).json();
  assert.equal(receipt.status, "SUCCESS");
  assert.deepEqual(receipt.turnUsage, [usage, usage]);
  assert.deepEqual(receipt.envelope, envelope);
  assert.equal((await api.submit({ ...data, remoteTools: [] })).status, 409);
  assert.equal(requests.length, 3);
  const [first, callback, final] = requests;
  const initial = [{ role: "system", content: rules }, { role: "user", content: JSON.stringify(data.input) }];
  assert.deepEqual(JSON.parse(String(first.body)).messages, initial);
  assert.deepEqual(JSON.parse(String(first.body)).tools, [{ type: "function", function: lookup }]);
  assert.equal(new Headers(callback.headers).get("Authorization"), "Bearer test-callback");
  assert.equal(callback.redirect, "error");
  assert.deepEqual(JSON.parse(String(callback.body)), {
    attemptId: "one", claimVersion: 1, scope: data.scope, skill, packageDigest: data.packageDigest,
    toolName: lookup.name, toolCallId: "call1", providerKind: "remote", args: { q: 1 },
  });
  assert.deepEqual(JSON.parse(String(final.body)).messages, [...initial,
    { role: "assistant", content: "", tool_calls: [call()] },
    { role: "tool", content: "仅本次可见", tool_call_id: "call1" },
  ]);
  assert.doesNotMatch(String(final.body), /test-callback|scope-a|hidden/u);
  await api.submit(task("two"));
  assert.deepEqual(JSON.parse(String(requests[3].body)).messages, initial);
  assert.equal(JSON.parse(String(requests[3].body)).tools, undefined);
});

test("拒绝越权配置、跨技能工具及包含非法调用的整个批次", async t => {
  let count = 0;
  const api = await start(t, async () => { count++; return requestTools(call(), call("bash", "bad")); }, authorized);
  for (const change of [{ remoteToolConfig: {} }, { remoteTools: ["other"] }, { remoteTools: [lookup] }, { maxTurns: 65 }]) {
    assert.equal((await api.submit({ ...withTools(), ...change })).status, 400);
  }
  await api.submit(withTools());
  assert.match(await (await api.read()).text(), /TOOL_DENIED/u);
  assert.equal(count, 1);
});

test("最后一轮不派发工具，回调失联不重试", async t => {
  let count = 0;
  const api = await start(t, async url => {
    if (url === authorized.AGENTS_BACKGROUND_TOOL_URL) { count++; throw new Error("断开"); }
    return requestTools(call());
  }, authorized);
  await api.submit({ ...withTools(), maxTurns: 1 });
  assert.match(await (await api.read()).text(), /TURN_LIMIT/u);
  assert.equal(count, 0);
  const data = { ...withTools(), attemptId: "two" };
  await api.submit(data);
  assert.match(await (await api.submit(data)).text(), /UNKNOWN/u);
  assert.equal(count, 1);
});

test("取消会中断远程工具，不再进入下一轮", async t => {
  let calls = 0;
  let signal: AbortSignal | undefined;
  const api = await start(t, async (url, init) => {
    calls++;
    if (url !== authorized.AGENTS_BACKGROUND_TOOL_URL) return requestTools(call());
    signal = init?.signal ?? undefined;
    return new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(new Error("取消"))));
  }, authorized);
  await api.submit(withTools());
  assert.match(await (await api.read("/one/cancel")).text(), /CANCELLED/u);
  assert.equal(signal?.aborted, true);
  assert.equal(calls, 2);
});

test("真实回环 HTTP：并发任务使用同名工具和调用号，模型只收到各自的回调结果", async t => {
  const seen: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const payload = JSON.parse(body);
    const key = req.headers.authorization;
    if (req.url === "/tool" && key === "Bearer test-callback") {
      seen.push(payload.attemptId);
      res.end(JSON.stringify({ content: payload.scope }));
    } else if (req.url === "/model" && key === "Bearer test-model") {
      const messages = payload.messages;
      if (messages.length === 2) return res.end(await requestTools(call()).text());
      const expected = JSON.parse(messages[1].content).sample;
      if (messages.length !== 4 || messages[3].content !== expected) return res.writeHead(400).end();
      res.end(JSON.stringify(envelope));
    } else res.writeHead(403).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  const api = await start(t, fetch, { ...authorized, AGENTS_BACKGROUND_MODEL_URL: url + "/model", AGENTS_BACKGROUND_TOOL_URL: url + "/tool" });
  await Promise.all(["a", "b"].map(async id => {
    const scope = "scope-" + id;
    const response = await api.submit({ ...withTools(), attemptId: id, scope, input: { sample: scope } });
    assert.equal(response.status, 202);
    const deadline = Date.now() + 5000;
    do {
      const receipt = await (await api.read("/" + id, scope)).json();
      if (receipt.status !== "RUNNING") return assert.equal(receipt.status, "SUCCESS");
      await new Promise(resolve => setTimeout(resolve, 10));
    } while (Date.now() < deadline);
    assert.fail("未收到终态");
  }));
  assert.deepEqual(seen.sort(), ["a", "b"]);
});

test("服务关闭等待在途模型取消，迟到调用不派发，拒绝新任务", async t => {
  let count = 0;
  const api = await start(t, async (_, init) => {
    count++;
    await once(init!.signal!, "abort");
    return requestTools(call());
  }, authorized);
  await api.submit(withTools());
  await api.shutdown();
  const receipt = await (await api.read()).json();
  assert.equal(receipt.errorCode, "SERVER_CLOSING");
  assert.deepEqual(receipt.turnUsage, [null]);
  assert.equal((await api.submit(task("later"))).status, 503);
  assert.equal(count, 1);
});

test("批内非有限数值不能变成 null 发送给工具", async t => {
  let count = 0;
  const bad = call(lookup.name, "bad");
  bad.function.arguments = '{"nested":[1e400]}';
  const api = await start(t, async () => { count++; return requestTools(call(), bad); }, authorized);
  await api.submit(withTools());
  assert.match(await (await api.read()).text(), /INVALID_TOOL_ARGS/u);
  assert.equal(count, 1);
});

test("首轮及后续超限用量记为未知，不泄漏超限原文", async t => {
  const oversized = { ...envelope, usage: "x".repeat(8191) };
  let index = 0;
  const api = await start(t, async url => {
    if (url === authorized.AGENTS_BACKGROUND_TOOL_URL) return Response.json({ content: "数据" });
    return ++index === 2 ? requestTools(call()) : Response.json(oversized);
  }, authorized);
  await api.submit(withTools());
  const first = await (await api.read()).json();
  assert.deepEqual(first.turnUsage, [null]);
  assert.equal(first.envelope, undefined);
  assert.equal(first.errorCode, "RESPONSE_LIMIT");
  await api.submit({ ...withTools(), attemptId: "second" });
  const second = await (await api.read("/second")).json();
  assert.equal(second.errorCode, "RESPONSE_LIMIT");
  assert.deepEqual(second.turnUsage, [usage, null]);
  assert.equal(second.status, "UNKNOWN");
});

test("最终回执按 UTF-8 编码计算身份和信封的总长度", async t => {
  const raw = JSON.stringify({ ...envelope, padding: "" });
  const padding = "中".repeat(Math.floor((1024 * 1024 - Buffer.byteLength(raw)) / 3));
  const api = await start(t, async () => Response.json({ ...envelope, padding }));
  await api.submit(task());
  const receipt = await (await api.read()).json();
  assert.equal(receipt.errorCode, "RESPONSE_LIMIT");
  assert.equal(receipt.status, "UNKNOWN");
  assert.equal(receipt.envelope, undefined);
});

const frame = (delta: object, finish_reason: string | null = null) =>
  "data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + "\r\n\r\n";
const trailer = "data: " + JSON.stringify({ choices: [], usage }) + "\n\ndata: [DONE]\n\n";
const sse = (body: BodyInit) => new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } });

test("回环 HTTP 在模型结束前收到进度，分帧工具整批校验后才执行并保留尾帧用量", { timeout: 5000 }, async t => {
  const events: { role: string; content: string; id: string }[] = [];
  let models = 0;
  let executions = 0;
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (++models === 1) {
      res.write(frame({ reasoning_content: "私有" }) + frame({ tool_calls: [{ ...call(), index: 0,
        function: { name: lookup.name, arguments: '{"q":' } }] }));
      // 首次回调后再放行剩余帧，整包缓冲会导致超时。
      release = () => res.end(frame({ tool_calls: [{ index: 0, function: { arguments: "1}" } }] }, "tool_calls") + trailer);
    } else {
      res.write(frame({ content: "<thi" }) + frame({ content: "nk>秘密</think>{" }));
      release = () => res.end(frame({ content: '"ok":true}' }, "stop") + trailer);
    }
  });
  let release: () => void;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const api = await start(t, async (url, init) => {
    if (url === eventUrl) {
      const [event] = JSON.parse(String(init?.body)).events;
      events.push(event);
      if (event.role === "progress") {
        assert.equal(executions, models - 1);
        release();
      }
      return new Response(null, { status: 204 });
    }
    if (url === sessionConfig.AGENTS_BACKGROUND_TOOL_URL) {
      executions++;
      assert.deepEqual(JSON.parse(String(init?.body)).args, { q: 1 });
      return Response.json({ content: "结果" });
    }
    return longFetch(url, init);
  }, { ...sessionConfig, AGENTS_BACKGROUND_MODEL_URL: "http://127.0.0.1:" + address.port + "/model" });
  const data = { ...withTools(), sessionId, maxTurns: 64, deadlineAt: new Date(Date.now() + 1800000).toISOString() };
  assert.equal((await api.submit({ ...data, deadlineAt: new Date(Date.now() + 2410000).toISOString() })).status, 400);
  assert.equal((await api.submit(data)).status, 202);
  let receipt;
  do { receipt = await (await api.read()).json(); } while (receipt.status === "RUNNING");
  assert.equal(receipt.status, "SUCCESS");
  assert.deepEqual(receipt.turnUsage, [usage, usage]);
  assert.deepEqual(receipt.envelope.usage, usage);
  assert.equal(executions, 1);
  assert.equal(models, 2);
  assert.doesNotMatch(JSON.stringify([receipt, events]), /秘密|私有|reasoning/u);
  assert.deepEqual(events.filter(e => e.role === "progress").map(e => [e.id, e.content]),
    [["progress:1:1", "正在接收工具参数"], ["progress:2:1", "已接收 1 个字符"]]);
});

test("不完整、截断、错误、超限和断流不执行工具也不重发", async t => {
  const content = frame({ tool_calls: [{ ...call(), index: 0 }] });
  const cases = [
    [content, "MODEL_TRANSPORT"],
    [content + frame({}, "length") + trailer, "TRUNCATED"],
    [content + 'data: {"error":"敏感"}\n\n' + frame({}, "tool_calls"), "INVALID_ENVELOPE"],
    [content + "data: {\n\n" + frame({}, "tool_calls"), "INVALID_ENVELOPE"],
    [content + frame({ tool_calls: [{ index: 0, function: { arguments: "{" } }] }, "tool_calls") + trailer, "INVALID_TOOL_ARGS"],
    [content + ":".repeat(1024 * 1024 + 1), "RESPONSE_LIMIT"],
  ];
  let count = 0;
  const api = await start(t, async () => sse(cases[count++][0]), authorized);
  for (const [i, [, code]] of cases.entries()) {
    const data = { ...withTools(), attemptId: "stream" + i };
    await api.submit(data);
    const receipt = await (await api.submit(data)).json();
    assert.equal(receipt.errorCode, code);
    if (code === "TRUNCATED") assert.deepEqual(receipt.turnUsage, [usage]);
    assert.doesNotMatch(JSON.stringify(receipt), /敏感|lookup/u);
    assert.equal(count, i + 1);
  }
});

test("取消挂起的 SSE 即释放 reader，不等待网关收尾", { timeout: 3000 }, async t => {
  let cancelled = false;
  const api = await start(t, async () => sse(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(frame({ content: "{" }))); },
    cancel() { cancelled = true; },
  })));
  await api.submit(task());
  await api.read("/one/cancel");
  await api.shutdown();
  assert.equal(cancelled, true);
});

test("128 次工具预算跨轮累计，超限整批拒绝", () => {
  const raw = { choices: [{ finish_reason: "tool_calls", message: { tool_calls: [call()] } }] };
  const ids = new Set(Array.from({ length: 127 }, (_, i) => String(i)));
  assert.equal(parseCalls(raw, [lookup], ids)?.toolCalls.length, 1);
  assert.throws(() => parseCalls(raw, [lookup], ids), /TOOL_LIMIT/u);
});
