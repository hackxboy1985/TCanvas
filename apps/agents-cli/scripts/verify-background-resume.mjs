// 在 agents-cli 编译后运行：node scripts/verify-background-resume.mjs
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { on, once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const timeout = 10_000;
const tool = { name: "lookup", description: "查询测试数据", parameters: { type: "object", properties: {} } };
const model = "resume-fixture";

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
    return await check(client(url, env.AGENTS_BACKGROUND_TOKEN));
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
  const run = attempt();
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
      AGENTS_BACKGROUND_TOKEN: randomUUID(), AGENTS_BACKGROUND_API_KEY: randomUUID(),
      AGENTS_BACKGROUND_MODELS: model, AGENTS_BACKGROUND_MODEL_URL: url + "/model",
      AGENTS_BACKGROUND_TOOL_URL: url + "/tool", AGENTS_BACKGROUND_TOOL_TOKEN: randomUUID(),
      AGENTS_BACKGROUND_TOOLS: JSON.stringify([{ ...tool, skills: [skill] }]),
    };
    const nextModel = () => receive(requests, "/model", env.AGENTS_BACKGROUND_API_KEY);
    let secondTurn;
    await withWorker(directory, env, async request => {
      await request(run, "POST", 202);
      const first = await nextModel();
      const initial = [{ role: "system", content: run.rules }, { role: "user", content: JSON.stringify(run.input) }];
      assert.deepEqual(first.body.messages, initial);
      assert.deepEqual(first.body.tools, [{ type: "function", function: tool }]);
      reply(first.res, completion({ content: null, tool_calls: [call] }, "tool_calls"));
      const callback = await receive(requests, "/tool", env.AGENTS_BACKGROUND_TOOL_TOKEN);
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
    const before = interruptTool ? ["/model", "/tool"] : ["/model", "/tool", "/model"];
    assert.deepEqual(paths, before);

    await withWorker(directory, env, async request => {
      if (interruptTool) {
        const unknown = await request(run);
        assert.equal(unknown.status, "UNKNOWN");
        assert.equal(unknown.envelope, undefined);
        assert.deepEqual(await request(run, "POST"), unknown);
        await delay(200);
        assert.deepEqual(await request(run), unknown);
        return;
      }
      // 重启后先等模型请求，不能通过查询或重新提交触发恢复。
      const resumed = await nextModel();
      assert.deepEqual(resumed.body, secondTurn);
      const envelope = completion({ content: JSON.stringify({ result }) }, "stop");
      reply(resumed.res, envelope);
      const until = Date.now() + timeout;
      let receipt;
      do {
        receipt = await request(run);
        if (receipt.status !== "RUNNING") break;
        await delay(20);
      } while (Date.now() < until);
      assert.equal(receipt.status, "SUCCESS");
      assert.deepEqual(receipt.envelope, envelope);
    });
    assert.deepEqual(paths, interruptTool ? before : [...before, "/model"]);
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
  process.send(await listen(createServer(createBackgroundHandler(process.env))));
} else {
  await verify(false);
  await verify(true);
  console.log("后台恢复验证通过：第二轮自动续推并成功，工具仅执行一次；工具在途重启后为 UNKNOWN，无重放。");
}
