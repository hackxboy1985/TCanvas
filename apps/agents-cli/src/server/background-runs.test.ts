import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { createBackgroundHandler } from "./background-runs.js";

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

/** 只在回环接口创建临时测试服务器，模型传输全部由内存替身接管。 */
async function start(t: TestContext, model: typeof fetch, env: NodeJS.ProcessEnv = config, chatToken?: string) {
  const handler = createBackgroundHandler(env, model, chatToken);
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
    { input: [] }, { scope: "" }, { deadlineAt: new Date(0).toISOString() }, { maxTokens: 32769 }]) {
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
  assert.deepEqual(JSON.parse(String(requests[0].body)), { model: "demo", max_tokens: 50, stream: false, store: false,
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

const template = {
  ...config, AGENTS_BACKGROUND_TEMPLATE_GRANTS: "true",
  AGENTS_BACKGROUND_TOOL_URL: authorized.AGENTS_BACKGROUND_TOOL_URL,
  AGENTS_BACKGROUND_TOOL_TOKEN: authorized.AGENTS_BACKGROUND_TOOL_TOKEN,
};

/** 按发送方的原始字节构造签名，允许测试传入格式错误但已签名的载荷。 */
function signed(data: ReturnType<typeof task>, definitions: typeof lookup[],
    toolGrant = Buffer.from(JSON.stringify(definitions)).toString("base64url")) {
  const { attemptId, claimVersion, scope, skill, packageDigest, deadlineAt } = data;
  const payload = [attemptId, claimVersion, scope, skill, packageDigest, deadlineAt, toolGrant].join("\n");
  const toolSignature = createHmac("sha256", template.AGENTS_BACKGROUND_TOOL_TOKEN).update(payload).digest("hex");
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
  for (const change of [{ remoteToolConfig: {} }, { remoteTools: ["other"] }, { remoteTools: [lookup] }, { maxTurns: 17 }]) {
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
