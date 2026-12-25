// 在 agents-cli 下运行：node --loader ts-node/esm scripts/verify-background-runs.mjs
// 只验证运行时 HTTP 边界与聊天模型出口，不连接真实模型、会话库或账本。
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { LLMClient } from "../src/llm/client.ts";
import { createBackgroundHandler } from "../src/server/background-runs.ts";

const route = "/internal/background/runs";
const chatToken = randomUUID();
const modelKey = randomUUID();
const chatPath = "/api/canvas/agent/llm/v1";
const derive = (purpose) => createHmac("sha256", chatToken).update("lens-background-v1:" + purpose).digest("hex");
const serviceToken = derive("service");
const grantKey = derive("grant");
const model = "local-fixture";
const usage = { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 };
const servers = [];
let calls = 0;
const expected = new Map();
const errors = [];
const timeout = 5000;

// 全部使用操作系统分配的回环端口，结束时关闭包括仍在等待的连接。
async function listen(handler) {
  const server = createServer((req, res) => {
    Promise.resolve().then(() => handler(req, res)).catch((error) => {
      errors.push(error);
      res.destroy();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  servers.push(server);
  return "http://127.0.0.1:" + server.address().port;
}

function attempt(label, references = {}, claimVersion = 1) {
  const skill = "asset.extract@v1";
  const rules = "合成规则/" + label + "/" + randomUUID();
  return granted({
    attemptId: randomUUID(), claimVersion, scope: randomUUID(), skill, rules,
    packageDigest: createHash("sha256").update(skill + "\n" + rules).digest("hex"),
    input: { ...references, marker: label + "/" + randomUUID() }, model,
    maxTokens: 256, deadlineAt: new Date(Date.now() + 60_000).toISOString(),
  }, []);
}

/** 每次提交必须按当前请求的固定字段签名，不能沿用改变内容后的旧签名。 */
function granted(run, definitions) {
  const toolGrant = Buffer.from(JSON.stringify(definitions)).toString("base64url");
  const payload = [run.attemptId, run.claimVersion, run.scope, run.skill, run.packageDigest, run.deadlineAt, toolGrant].join("\n");
  return { ...run, remoteTools: definitions.map(item => item.name), toolGrant,
    toolSignature: createHmac("sha256", grantKey).update(payload).digest("hex") };
}

function completion(marker) {
  return {
    id: randomUUID(), object: "chat.completion", model, usage,
    choices: [{ index: 0, finish_reason: "stop", message: {
      role: "assistant", content: JSON.stringify({ marker }),
    } }],
  };
}

// 每个期望调用只允许抵达一次。调用方主动释放响应，使并发和取消不依赖定时碰撞。
function expectCall(run) {
  let arrive;
  const received = new Promise((resolve) => { arrive = resolve; });
  expected.set(run.rules, { run, arrive });
  return () => Promise.race([received, delay(timeout, null, { ref: false }).then(() => {
    throw errors[0] ?? new Error("模拟模型未收到请求");
  })]);
}

async function modelEndpoint(req, res) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  calls++;
  assert.equal(req.method, "POST");
  assert.equal(req.url, chatPath + "/chat/completions");
  const entry = expected.get(body.messages[0].content);
  assert.ok(entry, "模型请求未授权、重复或含非预期系统消息");
  const { run, arrive } = entry;
  expected.delete(run.rules);
  assert.equal(req.headers.authorization, "Bearer " + modelKey);
  assert.equal(req.headers["x-run-scope"], undefined);
  // 全量比对出口，而不是只在结果或单个消息内搜索私有标记。
  assert.deepEqual(body, run.chat ? run.body : {
    model, max_tokens: run.maxTokens, stream: true, stream_options: { include_usage: true }, store: false,
    response_format: { type: "json_object" },
    messages: [{ role: "system", content: run.rules }, { role: "user", content: JSON.stringify(run.input) }],
  });
  arrive({
    closed: once(res, "close"),
    disconnect: () => res.destroy(),
    reply(status = 200, envelope = completion(run.input.marker)) {
      const data = status === 200 ? envelope : { error: { message: "临时内容/" + randomUUID() } };
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    },
  });
}

function client(server) {
  return async (run, operation = "submit", status = 202, auth = serviceToken, scope = run.scope) => {
    const submit = operation === "submit";
    const path = submit ? "" : "/" + run.attemptId + (operation === "cancel" ? "/cancel" : "");
    const headers = { "content-type": "application/json" };
    if (auth) headers.authorization = "Bearer " + auth;
    if (!submit && scope) headers["X-Run-Scope"] = scope;
    const reply = await fetch(server + route + path, {
      method: operation === "get" ? "GET" : "POST", headers, redirect: "error",
      body: submit ? JSON.stringify(run) : undefined, signal: AbortSignal.timeout(timeout),
    });
    const result = await reply.json();
    assert.equal(reply.status, status, operation + ": " + JSON.stringify(result));
    if (status >= 400) {
      assert.deepEqual(Object.keys(result), ["errorCode"]);
      assert.ok(result.errorCode);
      return result;
    }
    for (const key of ["attemptId", "claimVersion", "skill", "packageDigest"]) assert.equal(result[key], run[key]);
    assert.equal(result.scope, undefined);
    if (status === 202) assert.equal(result.status, "RUNNING");
    if (result.status === "FAILED" && result.envelope) assert.deepEqual(result.envelope, { usage });
    else if (result.status !== "SUCCESS") assert.equal(result.envelope, undefined);
    return result;
  };
}

async function terminal(request, run, state) {
  const until = Date.now() + timeout;
  let result;
  do {
    result = await request(run, "get", 200);
    if (result.status !== "RUNNING") break;
    await delay(10);
  } while (Date.now() < until);
  assert.equal(result.status, state);
  if (state === "SUCCESS") {
    assert.deepEqual(result.envelope.usage, usage);
    assert.deepEqual(JSON.parse(result.envelope.choices[0].message.content), { marker: run.input.marker });
  }
  return result;
}

async function begin(request, run) {
  const received = expectCall(run);
  await request(run);
  return received();
}

async function parallel(request, runs) {
  const replies = await Promise.all(runs.map((run) => begin(request, run)));
  for (const reply of replies.reverse()) reply.reply();
  await Promise.all(runs.map((run) => terminal(request, run, "SUCCESS")));
}

// 通过实际聊天客户端发起工具结果续轮，双向验证后台和聊天模型消息不交叉。
async function chatAlongside(url, request) {
  const rules = "聊天规则/" + randomUUID();
  const input = { marker: "聊天私有/" + randomUUID() };
  const tool = { name: "fixture", description: randomUUID(), parameters: { type: "object" } };
  const call = { id: randomUUID(), name: tool.name, arguments: "{}" };
  const history = [
    { role: "user", content: "历史、检索和附件/" + randomUUID() },
    { role: "assistant", content: "", toolCalls: [call] },
    { role: "tool", toolCallId: call.id, content: "工具结果/" + randomUUID() },
    { role: "user", content: input.marker },
  ];
  const body = { model, stream: false, tools: [{ type: "function", function: tool }], messages: [
    { role: "system", content: rules }, history[0],
    { role: "assistant", content: "", tool_calls: [{ id: call.id, type: "function", function: { name: call.name, arguments: "{}" } }] },
    { role: "tool", tool_call_id: call.id, content: history[2].content }, history[3],
  ] };
  const chat = new LLMClient({ apiStyle: "chat", apiBaseUrl: url + chatPath, apiKey: modelKey, model, stream: false });
  const received = expectCall({ chat: true, rules, input, body });
  const pending = chat.call({ system: rules, messages: history, tools: [tool] });
  const run = attempt("聊天并行");
  const [chatReply, background] = await Promise.all([received(), begin(request, run)]);
  background.reply();
  await terminal(request, run, "SUCCESS");
  chatReply.reply();
  assert.deepEqual(JSON.parse((await pending).text), input);
}

// 丢弃已受理的 HTTP 回执；只允许凭原句柄核对，不能再发模型请求。
async function lostAcknowledgement(env) {
  const handler = createBackgroundHandler(env, undefined, chatToken);
  const request = client(await listen((req, res) => {
    if (req.url === route) res.end = () => res.destroy();
    return handler(req, res);
  }));
  const run = attempt("回执丢失");
  const received = expectCall(run);
  await assert.rejects(request(run), { name: "TypeError" });
  const pending = await received();
  assert.equal((await request(run, "get", 200)).status, "RUNNING");
  pending.reply();
  await terminal(request, run, "SUCCESS");
}

async function verify() {
  const url = await listen(modelEndpoint);
  const env = { AGENTS_API_KEY: modelKey, AGENTS_API_BASE_URL: url + chatPath };
  const request = client(await listen(createBackgroundHandler(env, undefined, chatToken)));
  const disabled = client(await listen(createBackgroundHandler({})));
  const probe = attempt("门禁");
  await disabled(probe, "submit", 503);
  await request(probe, "submit", 401, null);
  await request({ ...probe, claimVersion: 0 }, "submit", 400);
  await request({ ...probe, rules: "变更" }, "submit", 400);
  await request(granted({ ...probe, model: "" }, []), "submit", 400);
  assert.equal(calls, 0);

  const held = await begin(request, probe);
  await request(granted({ ...probe, scope: randomUUID() }, []), "submit", 409);
  assert.equal((await request(probe, "submit", 200)).status, "RUNNING");
  await request(granted({ ...probe, input: {} }, []), "submit", 409);
  await request(granted({ ...probe, claimVersion: 2 }, []), "submit", 409);
  for (const operation of ["get", "cancel"]) {
    await request(probe, operation, 401, null);
    await request(probe, operation, 404, serviceToken, randomUUID());
    await request(probe, operation, 404, serviceToken, null);
  }
  held.reply();
  await terminal(request, probe, "SUCCESS");
  assert.equal((await request(probe, "submit", 200)).status, "SUCCESS");
  assert.equal(calls, 1);

  const project = randomUUID();
  const flow = randomUUID();
  const subject = randomUUID();
  await parallel(request, [attempt("同用户任务一", { subject }), attempt("同用户任务二", { subject })]);
  await parallel(request, [attempt("不同用户一", { subject }), attempt("不同用户二", { subject: randomUUID() })]);
  await parallel(request, [attempt("同项目流程一", { project, flow }), attempt("同项目流程二", { project, flow: randomUUID() })]);
  await parallel(request, [attempt("同流程工作项一", { flow }), attempt("同流程工作项二", { flow })]);
  await chatAlongside(url, request);

  const checkpoint = randomUUID();
  const failed = attempt("失败", { checkpoint, temporary: randomUUID() });
  (await begin(request, failed)).reply(400);
  await terminal(request, failed, "FAILED");
  const retry = attempt("明确重试", { checkpoint }, 2);
  (await begin(request, retry)).reply();
  await terminal(request, retry, "SUCCESS");

  const tool = attempt("模型越界工具");
  const envelope = completion(tool.input.marker);
  envelope.choices[0].message.tool_calls = [{ id: randomUUID() }];
  (await begin(request, tool)).reply(200, envelope);
  assert.equal((await terminal(request, tool, "FAILED")).errorCode, "INVALID_COMPLETION");

  await lostAcknowledgement(env);
  const overdue = granted({ ...attempt("在途超时"), deadlineAt: new Date(Date.now() + 500).toISOString() }, []);
  const stalled = await begin(request, overdue);
  assert.equal((await terminal(request, overdue, "UNKNOWN")).errorCode, "DEADLINE");
  await stalled.closed;
  const lost = attempt("模型断连");
  (await begin(request, lost)).disconnect();
  await terminal(request, lost, "UNKNOWN");
  assert.equal((await request(lost, "submit", 200)).status, "UNKNOWN");
  const peer = client(await listen(createBackgroundHandler(env, undefined, chatToken)));
  await peer(lost, "get", 404);
  await peer(lost, "cancel", 404);
  const resident = attempt("接管节点原有任务", { temporary: randomUUID() });
  (await begin(peer, resident)).reply();
  await terminal(peer, resident, "SUCCESS");
  const resumed = attempt("异机已确认检查点", { checkpoint }, 3);
  (await begin(peer, resumed)).reply();
  await terminal(peer, resumed, "SUCCESS");

  const stop = attempt("取消");
  const stopping = await begin(request, stop);
  for (let i = 0; i < 2; i++) assert.equal((await request(stop, "cancel", 200)).status, "CANCELLED");
  await Promise.race([stopping.closed, delay(timeout, null, { ref: false }).then(() => {
    throw new Error("取消后没有中止模型连接");
  })]);
  await terminal(request, stop, "CANCELLED");
  assert.equal((await request(stop, "submit", 200)).status, "CANCELLED");
  assert.equal(expected.size, 0);
  assert.equal(calls, 20);
  if (errors.length) throw errors[0];
  console.log("后台 HTTP 模拟验收通过：逐次核对模型出口 " + calls + " 次；未连接外部服务。");
}

try {
  await verify();
} finally {
  await Promise.all(servers.map((server) => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    return closed;
  }));
}
