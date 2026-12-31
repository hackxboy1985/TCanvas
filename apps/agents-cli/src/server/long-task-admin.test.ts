import assert from "node:assert/strict";
import { test } from "node:test";
import { longTaskCheckpointKey, longTaskPeerTokens } from "./long-task-http.js";
import { LongTaskMonitor } from "./long-task-monitor.js";
import type { LongTaskRedis } from "./long-task-redis.js";
import { LONG_TASK_DEFAULTS, startLongTaskService } from "./long-task-service.js";

const chat = "test-chat";
const credentials = longTaskPeerTokens(chat);
const admin = "test-admin:中文";
const model = "test-model";
const internal = "/internal/background-long/monitor/snapshot";
const snapshot = "/admin/api/snapshot";
const basic = (password: string, user = "admin") => ({
  authorization: `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`,
});
const service = { authorization: `Bearer ${credentials.token}`, "x-provider-id": "p", "x-tenant-id": "t",
  "x-run-id": "monitor", "x-request-id": "request" };

/** 注入未就绪的离线 Redis，仅在回环地址上验证真实服务入口。 */
async function launch(password?: string) {
  const config = { ...LONG_TASK_DEFAULTS, tickMs: 60000, peer: { providerId: "p", tenantId: "t", baseUrl: "https://lens.invalid" } };
  const redis = { isOpen: false, isReady: false,
    async connect() { this.isOpen = true; }, async disconnect() { this.isOpen = false; } };
  const server = await startLongTaskService(JSON.stringify(config), "127.0.0.1", 0, chat, () => redis as unknown as LongTaskRedis, {
    AGENTS_ADMIN_PASSWORD: password, AGENTS_API_KEY: model, AGENTS_REDIS_URL: "redis://offline.invalid",
    AGENTS_API_BASE_URL: "https://lens.invalid/api/canvas/agent/llm/v1",
  });
  return { ...server, redis, get: (path: string, headers?: Record<string, string>, method = "GET") =>
    fetch(server.url + path, { headers, method, redirect: "manual" }) };
}

test("管理口令缺失、空白或复用时只关闭管理入口；内部快照仍可读取", async t => {
  const sample = { sampledAt: 123, partial: true, stages: null, instances: [] };
  t.mock.method(LongTaskMonitor.prototype, "snapshot", async () => sample);
  for (const password of [undefined, " ", model, chat, credentials.token, credentials.hostToken, longTaskCheckpointKey(chat)]) {
    const server = await launch(password);
    try {
      for (const path of ["/admin/", snapshot]) {
        const res = await server.get(path, basic(password ?? ""));
        assert.equal(res.status, 404);
        assert.equal(res.headers.has("www-authenticate"), false);
      }
      assert.deepEqual(await (await server.get(internal, service)).json(), sample);
    } finally { await server.close(); }
  }
});

test("页面、静态资源和快照仅接受独立 Basic；监控认证不能操作任务", async t => {
  const sample = { sampledAt: 123, partial: false, stages: {}, instances: [] };
  const read = t.mock.method(LongTaskMonitor.prototype, "snapshot", async () => sample);
  const { get, close } = await launch(admin);
  t.after(close);
  const redirect = await get("/admin");
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get("location"), "/admin/");
  for (const [path, type] of [["/admin/", "text/html"], ["/admin/app.js", "text/javascript"],
    ["/admin/app.css", "text/css"], [snapshot, "application/json"]]) {
    for (const headers of [undefined, service, basic(admin, "other"), basic(chat)]) {
      const res = await get(path, headers);
      assert.equal(res.status, 401);
      assert.match(res.headers.get("www-authenticate") ?? "", /^Basic /);
      assert.equal(await res.text(), "");
    }
    const res = await get(path, basic(admin));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type")?.split(";")[0], type);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    const policy = res.headers.get("content-security-policy") ?? "";
    assert.match(policy, /frame-ancestors 'none'/);
    assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval/);
    if (path === snapshot) assert.deepEqual(await res.json(), sample);
    else assert.ok((await res.text()).length > 0);
  }
  assert.equal((await get(snapshot, basic(admin), "POST")).status, 405);
  assert.equal((await get("/internal/background-long/monitor", { ...service, ...basic(admin) })).status, 401);
  assert.equal(read.mock.callCount(), 1);
});

test("内部快照严格校验原服务认证和作用域；采集异常脱敏、关闭异常不影响连接释放", async t => {
  const failed = async (): Promise<never> => { throw new Error("TEST_PRIVATE_ERROR"); };
  const read = t.mock.method(LongTaskMonitor.prototype, "snapshot", failed);
  t.mock.method(LongTaskMonitor.prototype, "close", failed);
  t.mock.method(LongTaskMonitor.prototype, "start", () => {});
  const { get, close, redis } = await launch(admin);
  try {
    for (const authorization of [basic(admin).authorization, `Bearer ${chat}`, `Bearer ${credentials.hostToken}`]) {
      assert.equal((await get(internal, { ...service, authorization })).status, 401);
    }
    for (const key of ["x-provider-id", "x-tenant-id", "x-run-id"]) {
      assert.equal((await get(internal, { ...service, [key]: "other" })).status, 403);
    }
    assert.equal((await get(internal, { ...service, "x-request-id": "" })).status, 400);
    assert.equal((await get(internal, service, "POST")).status, 405);
    assert.equal(read.mock.callCount(), 0);
    const res = await get(internal, service);
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { code: "UNAVAILABLE" });
    assert.equal((await get(snapshot, basic(admin))).status, 503);
    assert.equal((await get("/health")).status, 200);
  } finally { await close(); }
  assert.equal(redis.isOpen, false);
});
