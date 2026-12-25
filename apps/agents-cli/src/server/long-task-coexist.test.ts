import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { isLensLlmProxyBase } from "./background-runs.js";
import { startAgentsHttpServer } from "./http-server.js";
import { longTaskPeerTokens } from "./long-task-http.js";
import type { LongTaskRedis } from "./long-task-redis.js";

const token = "canvas-internal-token";

/** 仅替换本测试相关环境；所有 AGENTS_* 清空后按镜像约定只留 internal token / LLM / Redis。 */
function installCoexistEnv(t: TestContext, tickMs: number) {
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("AGENTS_") || key === "REDIS_URL") delete process.env[key];
  }
  process.env.AGENTS_API_KEY = token;
  process.env.AGENTS_API_BASE_URL = "https://lens.example/api/canvas/agent/llm/v1";
  // 不回连共享 6379；只给旧后台一个立即拒绝的地址，长任务使用注入的离线 mock。
  process.env.AGENTS_REDIS_URL = "redis://127.0.0.1:1";
  process.env.AGENTS_SKILLS_ENABLED = "true";
  process.env.AGENTS_LONG_TASK_CONFIG = JSON.stringify({
    peer: { providerId: "p", tenantId: "t", baseUrl: "https://lens.example" },
    prefix: "coexist", buckets: 2, checkpointKey: "b".repeat(64),
    maxSteps: 60, maxInputBytes: 8192, maxCallCostMicros: 1, maxRunCostMicros: 96000,
    tickMs, leaseMs: 3000, retryMs: 1000, batch: 2, maxTurns: 60, timeoutMs: 3000,
  });
}

/** 离线 Redis 边界：记录连接状态和 eval 次数，不发起真实网络请求。 */
function fakeRedis() {
  let open = false;
  const state = { evalCalls: 0, disconnects: 0 };
  const client = {
    connect: async () => { open = true; },
    disconnect: async () => { open = false; state.disconnects++; },
    eval: async () => { state.evalCalls++; return []; },
    hGetAll: async () => ({}),
  };
  Object.defineProperty(client, "isOpen", { get: () => open });
  return { client: client as unknown as LongTaskRedis, state };
}

async function freePort(): Promise<number> {
  const probe = createNetServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

test("--token 复用缺省 API Key 只接受 Lens LLM 代理基址", () => {
  assert.equal(isLensLlmProxyBase("https://lens.example/api/canvas/agent/llm/v1"), true);
  assert.equal(isLensLlmProxyBase(" http://127.0.0.1:9096/api/canvas/agent/llm/v1/ "), true);
  assert.equal(isLensLlmProxyBase("http://172.17.20.188:9096/api/canvas/agent/llm/v1"), true);
  for (const bad of ["https://right.codes/codex/v1", "https://lens.example/v1",
    "https://lens.example/api/canvas/agent/llm/v1?x=1", "http://example.invalid/api/canvas/agent/llm/v1",
    "https://user@lens.example/api/canvas/agent/llm/v1", "not-a-url", undefined]) {
    assert.equal(isLensLlmProxyBase(bad), false);
  }
});

test("chat、旧后台与新长任务同实例同端口并存且各自鉴权", async (t) => {
  installCoexistEnv(t, 60000);
  const cwd = mkdtempSync(path.join(tmpdir(), "agents-coexist-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const redis = fakeRedis();
  const port = await freePort();
  const server = await startAgentsHttpServer(
    {
      cwd, memoryDir: ".agents/coexist-memory",
      runner: { async run(): Promise<string> { return "同实例聊天可用"; } } as never,
    },
    { host: "127.0.0.1", port, token, longTaskCreateRedis: () => redis.client },
  );
  t.after(() => server.close());

  const health = (await (await fetch(server.url + "/health")).json()) as {
    ok: boolean; capabilities: Record<string, unknown>;
  };
  assert.equal(health.ok, true);
  assert.equal(health.capabilities.longTasks, true);
  assert.equal(health.capabilities.skillsEnabled, false);
  assert.equal(health.capabilities.remoteToolHistoryPolicy, true);
  assert.equal(health.capabilities.remoteToolTracePolicy, true);

  const drain = (response: Response) => response.arrayBuffer();
  const noChatAuth = await fetch(server.url + "/sessions?userId=u1");
  assert.equal(noChatAuth.status, 401); await drain(noChatAuth);
  const sessions = await fetch(server.url + "/sessions?userId=u1", {
    headers: { Authorization: "Bearer " + token },
  });
  assert.equal(sessions.status, 200); await drain(sessions);
  const collab = await fetch(server.url + "/collab/status", {
    headers: { Authorization: "Bearer " + token },
  });
  assert.equal(collab.status, 200); await drain(collab);
  const chat = await fetch(server.url + "/chat", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token, "x-agents-user-id": "u1" },
    body: JSON.stringify({ prompt: "ping", userId: "u1" }),
  });
  assert.equal(chat.status, 200);
  assert.equal(((await chat.json()) as { text: string }).text, "同实例聊天可用");

  const derived = longTaskPeerTokens(token);
  const longHeaders = { "X-Provider-Id": "p", "X-Tenant-Id": "t", "X-Run-Id": "r", "X-Request-Id": "req" };
  const noAuth = await fetch(server.url + "/internal/background-long/r/bogus", { headers: longHeaders });
  assert.equal(noAuth.status, 401);
  assert.equal(((await noAuth.json()) as { code: string }).code, "UNAUTHORIZED");
  const withChatToken = await fetch(server.url + "/internal/background-long/r/bogus", {
    headers: { ...longHeaders, Authorization: "Bearer " + token },
  });
  assert.equal(withChatToken.status, 401); await drain(withChatToken);
  const withLongToken = await fetch(server.url + "/internal/background-long/r/bogus", {
    headers: { ...longHeaders, Authorization: "Bearer " + derived.token },
  });
  assert.equal(withLongToken.status, 404);
  assert.equal(((await withLongToken.json()) as { code: string }).code, "NOT_FOUND");
  const chatWithLongToken = await fetch(server.url + "/sessions?userId=u1", {
    headers: { Authorization: "Bearer " + derived.token },
  });
  assert.equal(chatWithLongToken.status, 401); await drain(chatWithLongToken);

  const oldBackground = await fetch(server.url + "/internal/background/runs/nope", {
    headers: { Authorization: "Bearer " + token },
  });
  assert.equal(oldBackground.status, 401);
  assert.equal(((await oldBackground.json()) as { errorCode: string }).errorCode, "UNAUTHORIZED");
  assert.equal(redis.state.evalCalls, 0);
});

test("Lens 模式无 AGENTS_LONG_TASK_CONFIG 默认开启，false 关闭仅关长任务", async (t) => {
  installCoexistEnv(t, 60000);
  delete process.env.AGENTS_LONG_TASK_CONFIG;
  // 复用可信内网 HTTP 地址；不发起真实网络请求。
  process.env.AGENTS_API_BASE_URL = "http://172.17.20.188:9096/api/canvas/agent/llm/v1";
  const cwd = mkdtempSync(path.join(tmpdir(), "agents-default-long-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const input = { cwd, memoryDir: ".agents/default-long",
    runner: { async run(): Promise<string> { return "默认开启聊天可用"; } } as never };
  const derived = longTaskPeerTokens(token);

  const firstRedis = fakeRedis();
  const first = await startAgentsHttpServer(input,
    { host: "127.0.0.1", port: await freePort(), token, longTaskCreateRedis: () => firstRedis.client });
  try {
    const health = (await (await fetch(first.url + "/health")).json()) as { capabilities: Record<string, unknown> };
    assert.equal(health.capabilities.longTasks, true);
    const headers = { Authorization: "Bearer " + derived.token, "X-Provider-Id": "lens",
      "X-Tenant-Id": "default", "X-Run-Id": "r", "X-Request-Id": "req" };
    const missing = await fetch(first.url + "/internal/background-long/r/bogus", { headers });
    assert.equal(missing.status, 404);
    assert.equal(((await missing.json()) as { code: string }).code, "NOT_FOUND");
  } finally { await first.close(); }

  process.env.AGENTS_LONG_TASK_ENABLED = "true";
  const forcedRedis = fakeRedis();
  const forced = await startAgentsHttpServer(input,
    { host: "127.0.0.1", port: await freePort(), token, longTaskCreateRedis: () => forcedRedis.client });
  try {
    const health = (await (await fetch(forced.url + "/health")).json()) as { capabilities: Record<string, unknown> };
    assert.equal(health.capabilities.longTasks, true);
  } finally { await forced.close(); }

  process.env.AGENTS_LONG_TASK_ENABLED = "false";
  const secondRedis = fakeRedis();
  const second = await startAgentsHttpServer(input,
    { host: "127.0.0.1", port: await freePort(), token, longTaskCreateRedis: () => secondRedis.client });
  try {
    const health = (await (await fetch(second.url + "/health")).json()) as { capabilities: Record<string, unknown> };
    assert.equal("longTasks" in health.capabilities, false);
    const noToken = await fetch(second.url + "/internal/background-long/r/bogus");
    assert.equal(noToken.status, 401);
    assert.equal(((await noToken.json()) as { error: string }).error, "unauthorized");
    const chat = await fetch(second.url + "/sessions?userId=u1", {
      headers: { Authorization: "Bearer " + token },
    });
    assert.equal(chat.status, 200); await chat.arrayBuffer();
    const oldBackground = await fetch(second.url + "/internal/background/runs/nope", {
      headers: { Authorization: "Bearer " + token },
    });
    assert.equal(oldBackground.status, 401);
    assert.equal(((await oldBackground.json()) as { errorCode: string }).errorCode, "UNAUTHORIZED");
  } finally { await second.close(); }
});

test("监听失败不提前领取长任务并释放 Redis 连接", async (t) => {
  installCoexistEnv(t, 1);
  const cwd = mkdtempSync(path.join(tmpdir(), "agents-coexist-fail-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const occupied = createNetServer();
  await new Promise<void>((resolve) => occupied.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>((resolve) => occupied.close(() => resolve())));
  const port = (occupied.address() as AddressInfo).port;
  const redis = fakeRedis();
  await assert.rejects(startAgentsHttpServer(
    { cwd, memoryDir: ".agents/coexist-fail", runner: { async run(): Promise<string> { return "unused"; } } as never },
    { host: "127.0.0.1", port, token, longTaskCreateRedis: () => redis.client },
  ));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(redis.state.evalCalls, 0);
  assert.equal(redis.state.disconnects, 1);
});
