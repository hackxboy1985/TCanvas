import assert from "node:assert/strict";
import { test } from "node:test";
import { createLongTaskRedis, type LongTaskRedis } from "./long-task-redis.js";
import { createLongTaskHost, createLongTaskService, LONG_TASK_DEFAULTS, resolveLongTaskConfig, scheduleLongTasks, startLongTaskService } from "./long-task-service.js";
import { hostTransport, longTaskPeerTokens } from "./long-task-http.js";

const chatToken = "chat";
const peerConfig = { providerId: "p", tenantId: "t", baseUrl: "https://example.invalid/root" };
const derived = longTaskPeerTokens(chatToken);
const peer = { ...peerConfig, ...derived };
const limits = { maxSteps: 60, maxInputBytes: 8192, maxCallCostMicros: 1, maxRunCostMicros: 96000 } as const;
const route = { url: "https://lens.example/api/canvas/agent/llm/v1/chat/completions", token: "model-key" };
const redisUrl = "redis://redis.test:6379/2";
const env = { AGENTS_API_KEY: route.token, AGENTS_API_BASE_URL: "https://lens.example/api/canvas/agent/llm/v1",
  AGENTS_REDIS_URL: `  ${redisUrl}  ` };
const scope = { providerId: "p", tenantId: "t", runId: "r" };
const config = { peer: peerConfig, ...limits, checkpointKey: "a".repeat(64), prefix: "test", buckets: 2,
  leaseMs: 3000, tickMs: 60000, batch: 2, retryMs: 1000, maxTurns: 60, timeoutMs: 3000 };

type RedisFactory = NonNullable<Parameters<typeof startLongTaskService>[4]>;
const launch = (raw: string, connection: NodeJS.ProcessEnv = env, createRedis: RedisFactory = assert.fail) =>
  startLongTaskService(raw, "127.0.0.1", 0, chatToken, createRedis, connection);

test("Lens 模式默认开启：从可信内网 AGENTS_API_BASE_URL 推导宿主根与集中默认参数", () => {
  const raw = resolveLongTaskConfig({ ...env, AGENTS_API_BASE_URL: "http://172.17.20.188:9096/api/canvas/agent/llm/v1",
    AGENTS_LONG_TASK_ENABLED: undefined });
  assert.ok(raw);
  const derived = JSON.parse(raw) as Record<string, unknown>;
  assert.deepEqual(derived.peer, { providerId: "lens", tenantId: "default", baseUrl: "http://172.17.20.188:9096" });
  for (const key of ["prefix", "buckets", "maxSteps", "maxInputBytes", "maxCallCostMicros", "maxRunCostMicros",
    "tickMs", "leaseMs", "retryMs", "batch", "maxTurns", "timeoutMs"] as const) {
    assert.equal(derived[key], LONG_TASK_DEFAULTS[key]);
  }
  assert.equal(derived.maxInputBytes, 500000);
  assert.equal("checkpointKey" in derived, false);
  const explicitTrue = resolveLongTaskConfig({ ...env, AGENTS_API_BASE_URL: "https://lens.example/api/canvas/agent/llm/v1",
    AGENTS_LONG_TASK_ENABLED: "true" });
  assert.ok(explicitTrue);
  assert.deepEqual((JSON.parse(explicitTrue) as { peer: unknown }).peer,
    { providerId: "lens", tenantId: "default", baseUrl: "https://lens.example" });
  assert.ok(resolveLongTaskConfig({ ...env, AGENTS_LONG_TASK_ENABLED: "  " }));
  assert.equal(resolveLongTaskConfig({ ...env, AGENTS_REDIS_URL: "", REDIS_URL: "" }), undefined,
    "Lens 代理但无 Redis 的旧本地/测试脚本保持原 chat，不自动启用长任务");
  assert.throws(() => resolveLongTaskConfig({ ...env, AGENTS_LONG_TASK_ENABLED: "yes" }), /INVALID_LONG_TASK_CONFIG/);
});

test("显式关闭不影响普通 chat，非 Lens 不自动启用，显式 JSON 覆盖默认身份与持久化配置", () => {
  assert.equal(resolveLongTaskConfig({ ...env, AGENTS_LONG_TASK_ENABLED: " false ",
    AGENTS_LONG_TASK_CONFIG: JSON.stringify(config) }), undefined);
  assert.equal(resolveLongTaskConfig({ ...env, AGENTS_API_BASE_URL: "https://right.codes/codex/v1" }), undefined);
  const custom = JSON.stringify({ ...config, peer: { ...peerConfig, providerId: "custom", tenantId: "t2" } });
  assert.equal(resolveLongTaskConfig({ ...env, AGENTS_LONG_TASK_CONFIG: custom }), custom);
  assert.throws(() => resolveLongTaskConfig({ ...env, AGENTS_API_BASE_URL: "", AGENTS_LONG_TASK_ENABLED: "true" }),
    /INVALID_LONG_TASK_CONFIG/);
});

test("配置缺失、凭据复用、旧 model/cluster 字段或 Redis 地址缺失在连接前拒启", async () => {
  for (const invalid of [null, {}, { ...config, tickMs: 0 }, { ...config, timeoutMs: 2 ** 31 },
    { ...config, checkpointKey: "" }, { ...config, peer: { ...peerConfig, token: "chat" } },
    { ...config, peer: { ...peerConfig, hostToken: "out" } },
    { ...config, model: { url: "https://model.invalid", token: "old", name: "mock", maxSteps: 60 } },
    { ...config, maxInputBytes: -1 }, { ...config, maxCallCostMicros: 0 },
    { ...config, cluster: { seeds: [{ host: "127.0.0.1", port: 6379 }], tls: false, username: "", password: "" } }]) {
    await assert.rejects(launch(JSON.stringify(invalid)), /INVALID_/);
  }
  await assert.rejects(launch(JSON.stringify(config), { ...env, AGENTS_REDIS_URL: "   " }), /INVALID_REDIS_CONFIG/);
  await assert.rejects(launch(JSON.stringify(config), { ...env, AGENTS_REDIS_URL: undefined }), /INVALID_REDIS_CONFIG/);
  await assert.rejects(launch(JSON.stringify(config), {}), /INVALID_MODEL_CONFIG/);
  for (const connection of [{ ...env, AGENTS_API_KEY: "" }, { ...env, AGENTS_API_BASE_URL: "" },
    { ...env, AGENTS_API_BASE_URL: "http://lens.example/api/canvas/agent/llm/v1" },
    { ...env, AGENTS_API_BASE_URL: "https://lens.example/v1" }, { ...env, AGENTS_API_BASE_URL: "https://lens.example/api/canvas/agent/llm/v1?x=1" },
    { ...env, AGENTS_API_KEY: derived.token }, { ...env, AGENTS_API_KEY: derived.hostToken }]) {
    await assert.rejects(launch(JSON.stringify(config), connection), /INVALID_/);
  }
  for (const connection of [{ ...env, AGENTS_API_BASE_URL: "http://127.0.0.1/api/canvas/agent/llm/v1" },
    { ...env, AGENTS_API_KEY: "chat" }]) {
    await assert.rejects(launch(JSON.stringify(config), connection, () => { throw new Error("OFFLINE_STOP"); }), /OFFLINE_STOP/);
  }
});

test("Redis 地址优先 AGENTS_REDIS_URL，缺失回退 REDIS_URL 并 trim", async () => {
  const seen: string[] = [];
  const offline = (url: string): never => { seen.push(url); throw new Error("OFFLINE_STOP"); };
  await assert.rejects(launch(JSON.stringify(config), { ...env, AGENTS_REDIS_URL: "  redis://primary:6379/1  ",
    REDIS_URL: "redis://fallback:6379" }, offline), /OFFLINE_STOP/);
  await assert.rejects(launch(JSON.stringify(config), { ...env, AGENTS_REDIS_URL: "   ",
    REDIS_URL: " redis://fallback:6379/2 " }, offline), /OFFLINE_STOP/);
  assert.deepEqual(seen, ["redis://primary:6379/1", "redis://fallback:6379/2"]);
});

test("Redis 不可达时启动失败（connect reject，不进入监听）", async () => {
  const started = Date.now();
  await assert.rejects(launch(JSON.stringify(config), { ...env, AGENTS_REDIS_URL: "redis://127.0.0.1:1" },
    createLongTaskRedis), /LONG_TASK_START_FAILED/);
  assert.ok(Date.now() - started < 2000, "启动应快速失败");
});

test("普通配置不可沿用旧小值或截断；部署省略两项时默认各 60", async () => {
  for (const invalid of [{ ...config, maxTurns: 4 }, { ...config, maxSteps: 2 },
    { ...config, maxTurns: 2 ** 31 }, { ...config, maxSteps: 60.5 }]) {
    await assert.rejects(launch(JSON.stringify(invalid)), /INVALID_LIMITS/);
  }
  const omitted = { ...config, maxTurns: undefined, maxSteps: undefined };
  await assert.rejects(launch(JSON.stringify(omitted), env, () => {
    throw new Error("OFFLINE_STOP");
  }), /OFFLINE_STOP/);
});

test("旧独立模型配置移除，只允许共享聊天代理，且预算上界在连接前校验", async () => {
  for (const override of [{ maxCallCostMicros: 0 }, { maxRunCostMicros: 9599 },
    { maxRunCostMicros: Number.MAX_SAFE_INTEGER + 1 }, { maxInputBytes: 0 }]) {
    await assert.rejects(launch(JSON.stringify({ ...config, ...override })), /INVALID_/);
  }
  // 正好达到允许的上界应通过配置校验，但不建立任何连接。
  await assert.rejects(launch(JSON.stringify(config), env, () => {
    throw new Error("OFFLINE_STOP");
  }), /OFFLINE_STOP/);
});

test("checkpointKey 可选：缺省用 internal token 独立域派生，显式 env 覆盖但错误值拒启", async t => {
  let open = false;
  const redis = {
    connect: async () => { open = true; }, eval: assert.fail, hGetAll: async () => ({}),
    disconnect: async () => { open = false; },
  };
  Object.defineProperty(redis, "isOpen", { get: () => open });
  const without = { ...config } as Partial<typeof config>;
  delete without.checkpointKey;
  const service = await createLongTaskService(JSON.stringify(without), chatToken,
    () => redis as unknown as LongTaskRedis, env);
  assert.equal(service.capabilities.longTasks, true);
  await service.close();
  await assert.rejects(createLongTaskService(JSON.stringify(without), chatToken,
    () => redis as unknown as LongTaskRedis, { ...env, AGENTS_LONG_TASK_CHECKPOINT_KEY: "not-hex" }),
  /INVALID_LONG_TASK_CONFIG/);
  const overridden = await createLongTaskService(JSON.stringify(without), chatToken,
    () => redis as unknown as LongTaskRedis, { ...env, AGENTS_LONG_TASK_CHECKPOINT_KEY: "c".repeat(64) });
  await overridden.close();
});

test("仅监听长任务和健康检查，拒绝聊天、目录访问和串租户，重复关闭只释放一次", async t => {
  // 只创建离线客户端；连接、扫描和释放均由测试截获。
  let open = false;
  const redis = {
    connect: t.mock.fn(async () => { open = true; }),
    eval: t.mock.fn(assert.fail),
    hGetAll: t.mock.fn(async () => ({})),
    disconnect: t.mock.fn(async () => { open = false; }),
  };
  Object.defineProperty(redis, "isOpen", { get: () => open });
  const urls: string[] = [];
  const server = await launch(JSON.stringify(config), env, url => {
    urls.push(url);
    return redis as unknown as LongTaskRedis;
  });
  try {
    const health = await fetch(server.url + "/health");
    assert.deepEqual(await health.json(), { ok: true, capabilities: { longTasks: true, skillsEnabled: false } });
    for (const path of ["/sessions", "/collab/status", "/chat", "/background/runs"]) {
      const result = await fetch(server.url + path, { method: path === "/chat" ? "POST" : "GET" });
      assert.equal(result.status, 404);
    }
    const target = server.url + "/internal/background-long/r";
    const headers = { Authorization: `Bearer ${derived.token}`, "X-Tenant-Id": "t", "X-Provider-Id": "p",
      "X-Run-Id": "r", "X-Request-Id": "request", "Content-Type": "application/json" };
    for (const reasonCode of [undefined, "SYSTEM"]) {
      const result = await fetch(target + "/cancel", { method: "POST", headers,
        body: JSON.stringify({ commandId: "cancel", cancelEpoch: 1, reasonCode }) });
      assert.equal(result.status, 400);
      const error = await result.json() as { code: string; retryable: boolean };
      assert.equal(error.code, "INVALID_CANCEL");
      assert.equal(error.retryable, false);
    }
    assert.equal(redis.hGetAll.mock.callCount(), 0);
    const endpoint = target + "/check-limits";
    const body = JSON.stringify({ limits: { maxSteps: 61 } });
    assert.equal((await fetch(endpoint, { method: "POST", body })).status, 401);
    const checked = await fetch(endpoint, { method: "POST", headers, body });
    assert.equal(checked.status, 200);
    assert.deepEqual(await checked.json(), { accepted: true, limits: { maxSteps: 61, maxTurns: 60 } });
    for (const invalid of ["60.0", "6e1", "60.01", "true", "null", "59", "2147483648"]) {
      const result = await fetch(endpoint, { method: "POST", headers, body: `{"limits":{"maxTurns":${invalid}}}` });
      assert.equal(result.status, 400);
      assert.equal((await result.json() as { code: string }).code, "INVALID_LIMITS");
    }
    assert.equal((await fetch(target)).status, 401);
    assert.equal((await fetch(target, { headers: { Authorization: `Bearer ${derived.token}`, "X-Tenant-Id": "other",
      "X-Provider-Id": "p", "X-Run-Id": "r", "X-Request-Id": "request" } })).status, 403);
  } finally {
    await Promise.all([server.close(), server.close()]);
  }
  assert.equal(redis.disconnect.mock.callCount(), 1);
  assert.deepEqual(urls, [redisUrl]);
});

test("宿主仅使用固定凭据，校验订阅回执、验收正文与封权重试标识", async t => {
  const host = createLongTaskHost(peer, limits, route, config.timeoutMs);
  const spec = { runId: "r", waitId: "w", specDigest: "digest" };
  const receipts = [{ ...spec, state: "ACTIVE" }, { ...spec, state: "FIRED", waitId: "other" },
    { ...spec, state: "REVOKED" }, { accepted: true, result: { ref: "verified" } },
    { sealed: true, delivered: false }, { sealed: true, delivered: false }, { sealed: false, delivered: true }];
  const requests = t.mock.method(hostTransport, "fetch", async () => Response.json(receipts.shift()));
  await assert.rejects(host.register({ ...scope, tenantId: "other" }, spec), /FORBIDDEN/);
  assert.equal(requests.mock.callCount(), 0);
  await host.register(scope, spec);
  await assert.rejects(host.register(scope, spec), /INVALID_SUBSCRIPTION/);
  await host.revoke(scope, "w");
  const evidence = { ref: "asset" };
  assert.deepEqual(await host.verify(scope, "d", evidence), { accepted: true, result: { ref: "verified" } });
  await assert.rejects(host.seal(scope, "CANCELLED"), /INVALID_CANCEL/);
  const seal = () => host.seal(scope, "CANCELLED", "CLI:用户取消", "USER_CANCEL");
  await seal();
  await seal();
  await assert.rejects(seal(), /ALREADY_COMMITTED/);
  const calls = requests.mock.calls.map(call => call.arguments);
  assert.equal(String(calls[2][0]), peer.baseUrl + "/api/lens/background-long/subscriptions/w?runId=r");
  assert.equal(calls[2][1]?.method, "DELETE");
  assert.deepEqual(JSON.parse(String(calls[3][1]?.body)), { runId: "r", deliveryId: "d", evidence });
  assert.equal(String(calls[4][0]), peer.baseUrl + "/api/lens/background-long/runs/r/seal");
  const payload = JSON.parse(String(calls[4][1]?.body));
  assert.equal(payload.cancelReason, "USER_CANCEL");
  assert.equal(payload.errMsg, "CLI:用户取消");
  assert.equal(calls[4][1]?.body, calls[5][1]?.body);
  for (const [, init] of calls) assert.equal(new Headers(init?.headers).get("Authorization"), `Bearer ${derived.hostToken}`);
});

test("慢批次不重叠，关闭等待在途批次且不再扫描", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const tick = t.mock.fn(() => gate);
  const drain = scheduleLongTasks(tick, 10);
  t.mock.timers.tick(30);
  assert.equal(tick.mock.callCount(), 1);
  let stopped = false;
  const closing = drain().then(() => { stopped = true; });
  await Promise.resolve();
  assert.equal(stopped, false);
  finish();
  await closing;
  t.mock.timers.tick(30);
  assert.equal(tick.mock.callCount(), 1);
});
