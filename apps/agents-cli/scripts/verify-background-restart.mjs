// 在 agents-cli 编译后运行：node scripts/verify-background-restart.mjs
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const timeout = 10_000;
const model = "restart-fixture";
const chatPath = "/api/canvas/agent/llm/v1";

function sharedKeys(chatToken) {
  const derive = purpose => createHmac("sha256", chatToken).update("lens-background-v1:" + purpose).digest("hex");
  return { service: derive("service"), callback: derive("callback"), grant: derive("grant") };
}

function signed(run, grantKey) {
  const toolGrant = Buffer.from("[]").toString("base64url");
  const payload = [run.attemptId, run.claimVersion, run.scope, run.skill, run.packageDigest, run.deadlineAt, toolGrant].join("\n");
  return { ...run, remoteTools: [], toolGrant, toolSignature: createHmac("sha256", grantKey).update(payload).digest("hex") };
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
}

function attempt() {
  const skill = "restart.check@v1";
  const rules = "重启测试/" + randomUUID();
  return {
    attemptId: randomUUID(), claimVersion: 1, scope: randomUUID(), skill, rules,
    packageDigest: createHash("sha256").update(skill + "\n" + rules).digest("hex"),
    input: { marker: randomUUID() }, model, maxTokens: 256,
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

async function verify() {
  const chatToken = randomUUID();
  const modelKey = randomUUID();
  const keys = sharedKeys(chatToken);
  const done = signed(attempt(), keys.grant);
  const pending = signed(attempt(), keys.grant);
  const calls = [];
  const envelope = {
    id: randomUUID(), object: "chat.completion", model,
    choices: [{ index: 0, finish_reason: "stop", message: {
      role: "assistant", content: JSON.stringify({ result: randomUUID() }),
    } }],
    usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 },
  };
  // 由父进程跨重启统计所有请求；第二个请求读完后不返回，避免靠定时猜测在途状态。
  const server = createServer((req, res) => {
    const index = calls.push(null) - 1;
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString());
        calls[index] = body.messages[1].content;
      } catch (error) {
        calls[index] = String(error);
        res.writeHead(400).end();
        return;
      }
      if (calls[index] === JSON.stringify(pending.input)) {
        server.emit("inFlight", res);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(envelope));
    });
  });
  const directory = await mkdtemp(resolve(tmpdir(), "agents-restart-"));
  try {
    const env = {
      HOME: directory, TMPDIR: directory,
      AGENTS_BACKGROUND_RECEIPT_DB: resolve(directory, "receipts.sqlite"),
      AGENTS_API_KEY: modelKey, AGENTS_API_BASE_URL: await listen(server) + chatPath,
      VERIFY_BACKGROUND_CHAT_TOKEN: chatToken,
    };
    const success = await withWorker(directory, env, async request => {
      await request(done, "POST", 202);
      const until = Date.now() + timeout;
      let receipt;
      do {
        receipt = await request(done);
        if (receipt.status !== "RUNNING") break;
        await delay(20);
      } while (Date.now() < until);
      assert.equal(receipt.status, "SUCCESS");
      assert.deepEqual(receipt.envelope, envelope);
      return receipt;
    });
    assert.ok((await stat(env.AGENTS_BACKGROUND_RECEIPT_DB)).isFile());

    await withWorker(directory, env, async request => {
      assert.deepEqual(await request(done), success);
      assert.deepEqual(await request(done, "POST"), success);
      await request({ ...done, scope: randomUUID() }, "GET", 404);
      await request({ ...done, input: {} }, "POST", 409);
      assert.deepEqual(calls, [JSON.stringify(done.input)]);

      const [[response]] = await Promise.all([
        once(server, "inFlight", { signal: AbortSignal.timeout(timeout) }),
        request(pending, "POST", 202),
      ]);
      assert.equal((await request(pending)).status, "RUNNING");
      assert.equal(response.destroyed, false);
    });

    await withWorker(directory, env, async request => {
      const unknown = await request(pending);
      assert.equal(unknown.status, "UNKNOWN");
      assert.equal(unknown.envelope, undefined);
      assert.deepEqual(await request(pending, "POST"), unknown);
      assert.deepEqual(await request(done), success);
      // 给错误触发的异步重放留出到达回环端口的时间，再复查终态。
      await delay(200);
      assert.deepEqual(await request(pending), unknown);
    });
    assert.deepEqual(calls, [JSON.stringify(done.input), JSON.stringify(pending.input)]);
  } finally {
    server.close();
    server.closeAllConnections();
    await rm(directory, { recursive: true, force: true });
  }
  console.log("后台重启验证通过：成功回执一致、幂等、作用域隔离、冲突及在途 UNKNOWN；模型共调用两次，无重放。");
}

if (process.argv[2] === "--worker") {
  assert.ok(process.connected, "子进程需要父进程 IPC");
  process.once("disconnect", () => process.exit(1));
  const { createBackgroundHandler } = await import("../dist/server/background-runs.js");
  process.send(await listen(createServer(createBackgroundHandler(process.env, undefined, process.env.VERIFY_BACKGROUND_CHAT_TOKEN))));
} else {
  await verify();
}
