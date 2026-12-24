import assert from "node:assert/strict";
import { test } from "node:test";
import { createLongTaskCluster } from "./long-task-cluster.js";
import { createLongTaskHost, scheduleLongTasks, startLongTaskService } from "./long-task-service.js";
import { hostTransport } from "./long-task-http.js";

const peer = { providerId: "p", tenantId: "t", token: "in", hostToken: "out", baseUrl: "https://example.invalid/root" };
const model = { name: "mock", url: "http://127.0.0.1/mock", free: true, token: "model", maxSteps: 2 } as const;
const scope = { providerId: "p", tenantId: "t", runId: "r" };
const cluster = { seeds: [{ host: "127.0.0.1", port: 6379 }], username: "", password: "", tls: false };
const config = { peer, model, cluster, checkpointKey: "a".repeat(64), prefix: "test", buckets: 2,
  leaseMs: 3000, tickMs: 60000, batch: 2, retryMs: 1000, maxTurns: 4, timeoutMs: 3000 };

test("配置缺失、凭据复用、非回环模型或非安全集群在连接前拒启", async () => {
  for (const invalid of [null, {}, { ...config, tickMs: 0 }, { ...config, timeoutMs: 2 ** 31 },
    { ...config, checkpointKey: "" }, { ...config, peer: { ...peer, token: "chat" } },
    { ...config, model: { ...model, free: false } }, { ...config, model: { ...model, url: "https://example.invalid" } },
    { ...config, cluster: { ...cluster, seeds: [{ host: "redis.invalid", port: 6379 }] } },
    { ...config, cluster: { ...cluster, password: undefined } }]) {
    await assert.rejects(startLongTaskService(JSON.stringify(invalid), "127.0.0.1", 0, "chat", assert.fail), /INVALID_/);
  }
});

test("计费模型必须明确授权，且独立凭据和整单上界在连接前校验", async () => {
  const paid = { ...model, free: false, allowPaid: true, url: "https://proxy.invalid/v1/chat/completions",
    maxInputBytes: 8192, maxCallCostMicros: 3, maxRunCostMicros: 1224 } as const;
  for (const override of [{ free: true }, { free: undefined }, { allowPaid: false }, { allowPaid: undefined },
    { token: "chat" }, { token: peer.token }, { token: peer.hostToken }, { maxInputBytes: -1 },
    { maxCallCostMicros: 0 }, { maxRunCostMicros: 1223 }, { maxRunCostMicros: Number.MAX_SAFE_INTEGER + 1 },
    { url: "http://proxy.invalid" }, { url: paid.url + "?credential=x" }, { url: "https://user@proxy.invalid" }]) {
    const raw = JSON.stringify({ ...config, model: { ...paid, ...override } });
    await assert.rejects(startLongTaskService(raw, "127.0.0.1", 0, "chat", assert.fail), /INVALID_LONG_TASK_CONFIG/);
  }
  // 正好达到允许的上界应通过配置校验，但不建立任何连接。
  const accepted = JSON.stringify({ ...config, model: paid });
  await assert.rejects(startLongTaskService(accepted, "127.0.0.1", 0, "chat", () => {
    throw new Error("OFFLINE_STOP");
  }), /OFFLINE_STOP/);
});

test("仅监听长任务和健康检查，拒绝聊天、目录访问和串租户，重复关闭只释放一次", async t => {
  // 只创建离线客户端；连接、扫描和释放均由测试截获。
  const redis = createLongTaskCluster({ seeds: cluster.seeds, tls: false }, assert.fail);
  t.mock.method(redis, "connect", async () => undefined);
  t.mock.method(redis, "eval", assert.fail);
  Object.defineProperty(redis, "isOpen", { value: true });
  const release = t.mock.method(redis, "disconnect", async () => undefined);
  const server = await startLongTaskService(JSON.stringify(config), "127.0.0.1", 0, "chat", () => redis);
  try {
    const health = await fetch(server.url + "/health");
    assert.deepEqual(await health.json(), { ok: true, capabilities: { longTasks: true, skillsEnabled: false } });
    for (const path of ["/sessions", "/collab/status", "/chat", "/background/runs"]) {
      const result = await fetch(server.url + path, { method: path === "/chat" ? "POST" : "GET" });
      assert.equal(result.status, 404);
    }
    const target = server.url + "/agent/v1/runs/r";
    assert.equal((await fetch(target)).status, 401);
    assert.equal((await fetch(target, { headers: { Authorization: "Bearer in", "X-Tenant-Id": "other",
      "X-Provider-Id": "p", "X-Run-Id": "r", "X-Request-Id": "request" } })).status, 403);
  } finally {
    await Promise.all([server.close(), server.close()]);
  }
  assert.equal(release.mock.callCount(), 1);
});

test("宿主仅使用固定凭据，校验订阅回执、验收正文与封权重试标识", async t => {
  const host = createLongTaskHost(peer, model, config.timeoutMs);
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
  await host.seal(scope, "CANCELLED");
  await host.seal(scope, "CANCELLED");
  await assert.rejects(host.seal(scope, "CANCELLED"), /ALREADY_COMMITTED/);
  const calls = requests.mock.calls.map(call => call.arguments);
  assert.equal(String(calls[2][0]), peer.baseUrl + "/agent/v1/subscriptions/w?runId=r");
  assert.equal(calls[2][1]?.method, "DELETE");
  assert.deepEqual(JSON.parse(String(calls[3][1]?.body)), { runId: "r", deliveryId: "d", evidence });
  assert.equal(calls[4][1]?.body, calls[5][1]?.body);
  for (const [, init] of calls) assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer out");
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
