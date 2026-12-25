// 在 agents-cli 编译后运行：node scripts/verify-background-resume.mjs
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { on, once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const timeout = 10_000;
const tool = { name: "lookup", description: "查询测试数据", parameters: { type: "object", properties: {} } };
const model = "resume-fixture";
const chatPath = "/api/canvas/agent/llm/v1";
const callbackPath = "/api/lens/background-agent";

function sharedKeys(chatToken) {
  const derive = purpose => createHmac("sha256", chatToken).update("lens-background-v1:" + purpose).digest("hex");
  return { service: derive("service"), callback: derive("callback"), grant: derive("grant") };
}

function signed(run, definitions, grantKey) {
  const toolGrant = Buffer.from(JSON.stringify(definitions)).toString("base64url");
  const payload = [run.attemptId, run.claimVersion, run.scope, run.skill, run.packageDigest, run.deadlineAt, toolGrant].join("\n");
  return { ...run, remoteTools: definitions.map(item => item.name), toolGrant,
    toolSignature: createHmac("sha256", grantKey).update(payload).digest("hex") };
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
}

function attempt() {
  const skill = "resume.check@v1";
  const rules = "恢复测试/" + randomUUID();
  return {
    attemptId: randomUUID(), claimVersion: 1, scope: randomUUID(), skill, rules,
    packageDigest: createHash("sha256").update(skill + "\n" + rules).digest("hex"),
    input: { marker: randomUUID() }, model, maxTokens: 256, remoteTools: [tool.name], maxTurns: 2,
    deadlineAt: new Date(Date.now() + 120_000).toISOString(),
  };
}

function client(url, token) {
  return async (run, method = "GET", expected = 200) => {
    const submit = method === "POST";
    const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
    if (!submit) headers["X-Run-Scope"] = run.scope;
    const response = await fetch(url + "/internal/background/runs" + (submit ? "" : "/" + run.attemptId), {
      method, headers, redirect: "error", signal: AbortSignal.timeout(timeout),
      body: submit ? JSON.stringify(run) : undefined,
    });
    const receipt = await response.json();
    assert.equal(response.status, expected, method + ": " + JSON.stringify(receipt));
    if (response.ok) {
      for (const key of ["attemptId", "claimVersion", "skill", "packageDigest"]) {
        assert.equal(receipt[key], run[key]);
      }
      if (expected === 202) assert.equal(receipt.status, "RUNNING");
    }
    return receipt;
  };
}

// 仅终止本轮 fork 的进程，确认退出后才允许下一轮打开同一数据库。
async function withWorker(directory, env, check) {
  const child = fork(new URL(import.meta.url), ["--worker"], { cwd: directory, env, execArgv: [] });
  const exited = once(child, "exit");
  try {
    const [url] = await Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(timeout) }),
      exited.then(([code, signal]) => { throw new Error("子进程启动失败：" + (signal ?? code)); }),
    ]);
    return await check(client(url, sharedKeys(env.VERIFY_BACKGROUND_CHAT_TOKEN).service));
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    const [, signal] = await exited;
    assert.equal(signal, "SIGKILL", "子进程意外退出");
  }
}

function completion(message, finish_reason) {
  return {
    id: randomUUID(), object: "chat.completion", model,
    choices: [{ index: 0, finish_reason, message: { role: "assistant", ...message } }],
    usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 },
  };
}

// 父进程按顺序接收真实请求。启动前就订阅，避免恢复请求比子进程就绪消息更早到达。
async function receive(requests, path, token) {
  const { value: [req, res] } = await requests.next();
  assert.equal(req.method, "POST");
  assert.equal(req.url, path);
  assert.equal(req.headers.authorization, "Bearer " + token);
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  return { body, res };
}

function reply(res, data) {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
}

// 每个场景独占数据库、密钥、回环端口和进程，只在该场景的两次启动间复用配置。
async function verify(interruptTool) {
  const chatToken = randomUUID();
  const keys = sharedKeys(chatToken);
  const modelKey = randomUUID();
  const run = signed(attempt(), [tool], keys.grant);
  const { attemptId, claimVersion, scope, skill, packageDigest } = run;
  const call = { id: randomUUID(), type: "function", function: { name: tool.name, arguments: "{}" } };
  const result = randomUUID();
  const paths = [];
  const server = createServer(req => paths.push(req.url));
  const directory = await mkdtemp(resolve(tmpdir(), "agents-resume-"));
  const requests = on(server, "request", { signal: AbortSignal.timeout(3 * timeout) });
  try {
    const url = await listen(server);
    const env = {
      HOME: directory, TMPDIR: directory,
      AGENTS_BACKGROUND_RECEIPT_DB: resolve(directory, "receipts.sqlite"),
      AGENTS_BACKGROUND_CHECKPOINT_KEY: randomBytes(32).toString("hex"),
      AGENTS_API_KEY: modelKey, AGENTS_API_BASE_URL: url + chatPath, VERIFY_BACKGROUND_CHAT_TOKEN: chatToken,
    };
    const nextModel = () => receive(requests, chatPath + "/chat/completions", modelKey);
    let secondTurn;
    await withWorker(directory, env, async request => {
      await request(run, "POST", 202);
      const first = await nextModel();
      const initial = [{ role: "system", content: run.rules }, { role: "user", content: JSON.stringify(run.input) }];
      assert.deepEqual(first.body.messages, initial);
      assert.deepEqual(first.body.tools, [{ type: "function", function: tool }]);
      reply(first.res, completion({ content: null, tool_calls: [call] }, "tool_calls"));
      const callback = await receive(requests, callbackPath + "/tools/execute", keys.callback);
      assert.deepEqual(callback.body, {
        attemptId, claimVersion, scope, skill, packageDigest,
        toolName: tool.name, toolCallId: call.id, providerKind: "remote", args: {},
      });
      let pending = callback.res;
      if (!interruptTool) {
        reply(callback.res, { content: result });
        const second = await nextModel();
        secondTurn = second.body;
        assert.deepEqual(secondTurn.messages, [...initial,
          { role: "assistant", content: "", tool_calls: [call] },
          { role: "tool", tool_call_id: call.id, content: result },
        ]);
        pending = second.res;
      }
      // 请求体已全部收到，但不写响应，退出回调立即强杀当前子进程。
      assert.equal(pending.destroyed, false);
      assert.equal(pending.writableEnded, false);
    });
    assert.ok((await stat(env.AGENTS_BACKGROUND_RECEIPT_DB)).isFile());
    const before = interruptTool ? [chatPath + "/chat/completions", callbackPath + "/tools/execute"]
      : [chatPath + "/chat/completions", callbackPath + "/tools/execute", chatPath + "/chat/completions"];
    assert.deepEqual(paths, before);

    await withWorker(directory, env, async request => {
      const unknown = await request(run);
      assert.equal(unknown.status, "UNKNOWN");
      assert.equal(unknown.errorCode, interruptTool ? "TOOL_OUTCOME_UNKNOWN" : "MODEL_OUTCOME_UNKNOWN");
      assert.equal(unknown.envelope, undefined);
      assert.deepEqual(await request(run, "POST"), unknown);
      await delay(200);
      assert.deepEqual(await request(run), unknown);
    });
    assert.deepEqual(paths, before);
  } finally {
    await requests.return();
    server.close();
    server.closeAllConnections();
    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--worker") {
  assert.ok(process.connected, "子进程需要父进程 IPC");
  process.once("disconnect", () => process.exit(1));
  const { createBackgroundHandler } = await import("../dist/server/background-runs.js");
  process.send(await listen(createServer(createBackgroundHandler(process.env, undefined, process.env.VERIFY_BACKGROUND_CHAT_TOKEN))));
} else {
  await verify(false);
  await verify(true);
  console.log("后台恢复验证通过：模型或工具在途重启后均为 UNKNOWN，无重放。");
}
