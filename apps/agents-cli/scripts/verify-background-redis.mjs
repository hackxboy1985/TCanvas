// 编译 agents-cli 后运行：node scripts/verify-background-redis.mjs，可用 REDIS_SERVER_BIN 指定本机二进制。
import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { on, once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection, createServer as createProxy } from "node:net";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createClient } from "redis";

const timeout = 10_000;
const tool = { name: "lookup", description: "查询测试数据", parameters: { type: "object", properties: {} } };
const model = "redis-fixture";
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
  const skill = "redis.check@v1";
  const rules = "多实例测试/" + randomUUID();
  return {
    attemptId: randomUUID(), claimVersion: 1, scope: randomUUID(), skill, rules,
    packageDigest: createHash("sha256").update(skill + "\n" + rules).digest("hex"),
    input: { marker: randomUUID() }, model, maxTokens: 256, remoteTools: [tool.name], maxTurns: 2,
    deadlineAt: new Date(Date.now() + 120_000).toISOString(),
  };
}

const ttl = 3;
const leaseMs = 15_000;
const scanMs = 5_000;

// Redis 禁用 TCP，仅在本次创建的私有目录监听。父进程独占随机回环端口，始终只转发至该套接字。
async function withRedis(directory, check) {
  const socket = resolve(directory, "redis.sock");
  const password = randomBytes(32).toString("hex");
  const binary = process.env.REDIS_SERVER_BIN || "redis-server";
  const redis = spawn(binary.includes("/") ? resolve(binary) : binary, [
    "--port", "0", "--unixsocket", socket, "--unixsocketperm", "700", "--requirepass", password,
    "--dir", directory, "--save", "", "--appendonly", "no", "--daemonize", "no",
  ], { cwd: directory, env: { PATH: process.env.PATH, HOME: directory }, stdio: ["ignore", "inherit", "inherit"] });
  const closed = new Promise(done => redis.once("close", done));
  const proxy = createProxy(client => {
    const upstream = createConnection(socket);
    client.on("error", () => upstream.destroy()).on("close", () => upstream.destroy());
    upstream.on("error", () => client.destroy()).on("close", () => client.destroy());
    client.pipe(upstream).pipe(client);
  });
  const db = createClient({ socket: { path: socket, reconnectStrategy: false }, password });
  let failure;
  db.on("error", error => { failure = error; });
  try {
    await once(redis, "spawn");
    const until = Date.now() + timeout;
    while (true) {
      assert.ok(redis.exitCode === null && redis.signalCode === null, "测试 Redis 启动失败");
      try {
        if ((await stat(socket)).isSocket()) break;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      assert.ok(Date.now() < until, "测试 Redis 套接字启动超时");
      await delay(25);
    }
    await db.connect();
    assert.equal(await db.ping(), "PONG");
    await listen(proxy);
    await check("redis://:" + password + "@127.0.0.1:" + proxy.address().port, db);
    if (failure) throw failure;
  } finally {
    proxy.close();
    try {
      if (db.isOpen) await db.disconnect();
    } finally {
      if (redis.pid && redis.exitCode === null && redis.signalCode === null) redis.kill("SIGKILL");
      await closed;
    }
  }
}

async function worker(directory, env, children) {
  const child = fork(new URL(import.meta.url), ["--worker"], { cwd: directory, env, execArgv: [] });
  children.add(child);
  const [url] = await Promise.race([
    once(child, "message", { signal: AbortSignal.timeout(timeout) }),
    once(child, "exit").then(([code, signal]) => { throw new Error("子进程启动失败：" + (signal ?? code)); }),
  ]);
  async function request(run, action = "get", expected = 200) {
    const submit = action === "submit";
    const path = submit ? "" : "/" + run.attemptId + (action === "cancel" ? "/cancel" : "");
    const headers = { authorization: "Bearer " + sharedKeys(env.VERIFY_BACKGROUND_CHAT_TOKEN).service, "content-type": "application/json" };
    if (!submit) headers["X-Run-Scope"] = run.scope;
    const response = await fetch(url + "/internal/background/runs" + path, {
      method: action === "get" ? "GET" : "POST", headers, redirect: "error", signal: AbortSignal.timeout(timeout),
      body: submit ? JSON.stringify(run) : undefined,
    });
    const receipt = await response.json();
    assert.ok([expected].flat().includes(response.status), action + " " + response.status + ": " + JSON.stringify(receipt));
    if (response.ok) {
      for (const key of ["attemptId", "claimVersion", "skill", "packageDigest"]) assert.equal(receipt[key], run[key]);
      assert.equal(receipt.scope, undefined);
    } else {
      assert.deepEqual(receipt, { errorCode: expected === 404 ? "NOT_FOUND" : "ATTEMPT_CONFLICT" });
    }
    return { code: response.status, receipt };
  }
  return { child, request };
}

async function kill(child) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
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

// 先检查 Redis 本身的剩余生存时间，再静置到过期；不通过 HTTP 查询触发清理。
async function expires(db, prefix, workers, run) {
  const keys = await db.keys(prefix + ":{" + createHash("sha256").update(prefix).digest("hex") + "}:receipts:row:" + run.attemptId);
  const expiring = [];
  for (const key of keys) {
    const remaining = await db.pTTL(key);
    if (remaining > (ttl - 1) * 1000 && remaining <= ttl * 1000) expiring.push(key);
  }
  assert.ok(expiring.length, "未发现带终态 TTL 的 Redis 回执");
  await delay(ttl * 1000 + 250);
  for (const key of expiring) assert.equal(await db.pTTL(key), -2);
  for (const { request } of workers) await request(run, "get", 404);
}

async function verify(directory, redisUrl, db) {
  const paths = [];
  const server = createServer(req => paths.push(req.url));
  const requests = on(server, "request", { signal: AbortSignal.timeout(90_000) });
  const children = new Set();
  try {
    const url = await listen(server);
    const prefix = "verify-" + randomUUID();
    const chatToken = randomUUID();
    const keys = sharedKeys(chatToken);
    const modelKey = randomUUID();
    const run = signed(attempt(), [tool], keys.grant);
    const env = {
      HOME: directory, TMPDIR: directory, AGENTS_REDIS_URL: redisUrl,
      AGENTS_BACKGROUND_RECEIPT_DB: "invalid-relative-sqlite-path",
      AGENTS_BACKGROUND_RECEIPT_PREFIX: prefix, AGENTS_BACKGROUND_RECEIPT_TTL_SECONDS: String(ttl),
      AGENTS_BACKGROUND_CHECKPOINT_KEY: randomBytes(32).toString("hex"),
      AGENTS_API_KEY: modelKey, AGENTS_API_BASE_URL: url + chatPath, VERIFY_BACKGROUND_CHAT_TOKEN: chatToken,
    };
    const nextModel = () => receive(requests, chatPath + "/chat/completions", modelKey);
    const workers = await Promise.all([worker(directory, env, children), worker(directory, env, children)]);
    const submitted = await Promise.all(workers.map(w => w.request(run, "submit", [200, 202])));
    assert.deepEqual(submitted.map(r => r.code).sort(), [200, 202]);
    // 受理与首轮占位之间 turnUsage 会从未产生变为 [null]，比较不变的身份和状态。
    const identity = ({ turnUsage, ...receipt }) => {
      if (turnUsage !== undefined) assert.deepEqual(turnUsage, [null]);
      return receipt;
    };
    assert.deepEqual(identity(submitted[0].receipt), identity(submitted[1].receipt));
    assert.equal(submitted[0].receipt.status, "RUNNING");
    const pending = await nextModel();
    assert.equal(pending.body.messages[0].content, run.rules);
    const wrong = signed({ ...run, scope: randomUUID() }, [tool], keys.grant);
    for (const { request } of workers) {
      await request(wrong, "get", 404);
      await request(wrong, "cancel", 404);
      await request(wrong, "submit", 409);
      assert.deepEqual((await request(run)).receipt, { ...submitted[0].receipt, turnUsage: [null] });
    }
    // 只让未赢得首次提交的进程取消，避免误测成本机取消。
    const peer = workers[submitted.findIndex(r => r.code === 200)];
    const cancelled = (await peer.request(run, "cancel")).receipt;
    assert.equal(cancelled.status, "CANCELLED");
    // 即使执行实例尚未收到取消通知，迟到的模型结果也不能覆盖终态。
    if (!pending.res.destroyed) reply(pending.res, completion({ content: "{}" }, "stop"));
    await delay(100);
    for (const { request } of workers) assert.deepEqual((await request(run)).receipt, cancelled);
    await expires(db, prefix, workers, run);
    assert.deepEqual(paths, [chatPath + "/chat/completions"]);

    const [owner, survivor] = workers;
    const recovery = signed(attempt(), [tool], keys.grant);
    const { attemptId, claimVersion, scope, skill, packageDigest } = recovery;
    const call = { id: randomUUID(), type: "function", function: { name: tool.name, arguments: "{}" } };
    const result = randomUUID();
    await owner.request(recovery, "submit", 202);
    const first = await nextModel();
    const initial = [{ role: "system", content: recovery.rules }, { role: "user", content: JSON.stringify(recovery.input) }];
    assert.deepEqual(first.body.messages, initial);
    assert.deepEqual(first.body.tools, [{ type: "function", function: tool }]);
    reply(first.res, completion({ content: null, tool_calls: [call] }, "tool_calls"));
    const callback = await receive(requests, callbackPath + "/tools/execute", keys.callback);
    assert.deepEqual(callback.body, {
      attemptId, claimVersion, scope, skill, packageDigest,
      toolName: tool.name, toolCallId: call.id, providerKind: "remote", args: {},
    });
    reply(callback.res, { content: result });
    const second = await nextModel();
    const secondTurn = second.body;
    assert.deepEqual(secondTurn.messages, [...initial,
      { role: "assistant", content: "", tool_calls: [call] },
      { role: "tool", tool_call_id: call.id, content: result },
    ]);
    assert.equal(second.res.destroyed, false);
    assert.equal(second.res.writableEnded, false);
    await kill(owner.child);
    assert.equal(owner.child.signalCode, "SIGKILL");
    // 在途请求失联，租约过期后只能确认未知结果，不允许重发。
    const until = Date.now() + leaseMs + scanMs + timeout;
    let receipt;
    do {
      ({ receipt } = await survivor.request(recovery));
      if (receipt.status !== "RUNNING") break;
      await delay(25);
    } while (Date.now() < until);
    assert.equal(receipt.status, "UNKNOWN");
    assert.equal(receipt.errorCode, "MODEL_OUTCOME_UNKNOWN");
    await expires(db, prefix, [survivor], recovery);
    assert.deepEqual(paths, [chatPath + "/chat/completions", chatPath + "/chat/completions", callbackPath + "/tools/execute", chatPath + "/chat/completions"]);
  } finally {
    await Promise.all([...children].map(kill));
    await requests.return();
    server.close();
    server.closeAllConnections();
  }
}

if (process.argv[2] === "--worker") {
  assert.ok(process.connected, "子进程需要父进程 IPC");
  process.once("disconnect", () => process.exit(1));
  const { createBackgroundHandler } = await import("../dist/server/background-runs.js");
  process.send(await listen(createServer(await createBackgroundHandler(process.env, undefined, process.env.VERIFY_BACKGROUND_CHAT_TOKEN))));
} else {
  // 使用短路径，避免 macOS 的 Unix 套接字路径长度限制。
  const directory = await mkdtemp("/tmp/agents-redis-");
  try {
    await withRedis(directory, (url, db) => verify(directory, url, db));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  console.log("Redis 多进程验收通过：并发去重、跨实例查询与取消、作用域隔离、终态过期、强杀后不重发在途模型和工具。");
}
