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
const { providerId, tenantId, ...defaults } = LONG_TASK_DEFAULTS;
const service = { authorization: `Bearer ${credentials.token}`, "x-provider-id": providerId, "x-tenant-id": tenantId,
  "x-run-id": "monitor", "x-request-id": "request" };

/** 注入未就绪的离线 Redis，仅在回环地址上验证真实服务入口。 */
async function launch(password?: string) {
  const config = { ...defaults, tickMs: 60000, peer: { providerId, tenantId, baseUrl: "https://lens.invalid" } };
  const redis = { isOpen: false, isReady: false,
    async connect() { this.isOpen = true; }, async disconnect() { this.isOpen = false; } };
  const server = await startLongTaskService(JSON.stringify(config), "127.0.0.1", 0, chat, () => redis as unknown as LongTaskRedis, {
    AGENTS_ADMIN_PASSWORD: password, AGENTS_API_KEY: model, AGENTS_REDIS_URL: "redis://offline.invalid",
    AGENTS_API_BASE_URL: "https://lens.invalid/api/canvas/agent/llm/v1",
  });
  return { ...server, redis, get: (path: string, headers?: Record<string, string>, method = "GET") =>
    fetch(server.url + path, { headers, method, redirect: "manual" }) };
}

test("管理口令缺失、空白或复用时关闭管理入口，不影响原服务", async () => {
  for (const password of [undefined, " ", model, chat, credentials.token, credentials.hostToken, longTaskCheckpointKey(chat)]) {
    const server = await launch(password);
    try {
      for (const path of ["/admin/", snapshot]) {
        const res = await server.get(path, basic(password ?? ""));
        assert.equal(res.status, 404);
        assert.equal(res.headers.has("www-authenticate"), false);
      }
      assert.equal((await server.get("/health")).status, 200);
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
  const head = await get("/admin", undefined, "HEAD");
  assert.equal(head.status, 405);
  assert.equal(head.headers.has("www-authenticate"), false);
  for (const [path, type] of [["/admin/", "text/html"], ["/admin/app.js", "text/javascript"],
    ["/admin/app.css", "text/css"], [snapshot, "application/json"]]) {
    const forwarded = { "x-forwarded-user": "admin", "x-forwarded-for": "127.0.0.1", "x-forwarded-proto": "https" };
    for (const headers of [undefined, service, forwarded, basic(admin, "other"), basic(chat)]) {
      const res = await get(path, headers);
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(res.headers.get("vary"), "Authorization");
      assert.equal(res.status, 401);
      assert.match(res.headers.get("www-authenticate") ?? "", /^Basic /);
      assert.equal(await res.text(), "");
    }
    const res = await get(path, basic(admin));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("vary"), "Authorization");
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

test("仅管理页可读取快照；长任务认证仍不提供监控路由", async t => {
  const { get, close } = await launch(admin);
  t.after(close);
  assert.equal((await get(internal, service)).status, 404);
  const res = await get(snapshot, basic(admin));
  assert.equal(res.status, 200);
  const sample = await res.json() as Awaited<ReturnType<LongTaskMonitor["snapshot"]>>;
  assert.equal(sample.partial, true);
  assert.equal(sample.stages, null);
  assert.equal(sample.instances[0].capacity, defaults.batch);
  assert.equal(sample.instances[0].redisReady, false);
});

test("采集异常脱敏、关闭异常不影响连接释放", async t => {
  const failed = async (): Promise<never> => { throw new Error("TEST_PRIVATE_ERROR"); };
  const read = t.mock.method(LongTaskMonitor.prototype, "snapshot", failed);
  t.mock.method(LongTaskMonitor.prototype, "close", failed);
  t.mock.method(LongTaskMonitor.prototype, "start", () => {});
  const { get, close, redis } = await launch(admin);
  try {
    assert.equal((await get(snapshot)).status, 401);
    assert.equal(read.mock.callCount(), 0);
    const res = await get(snapshot, basic(admin));
    assert.equal(res.status, 503);
    assert.equal(await res.text(), "");
    assert.equal((await get("/health")).status, 200);
  } finally { await close(); }
  assert.equal(redis.isOpen, false);
});

test("监控启动失败只令快照不可用，原服务仍能处理请求", async t => {
  t.mock.method(LongTaskMonitor.prototype, "start", () => { throw new Error("TEST_START_FAILED"); });
  const { get, close } = await launch(admin);
  t.after(close);
  assert.equal((await get(snapshot, basic(admin))).status, 503);
  assert.equal((await get("/health")).status, 200);
  assert.equal((await get("/internal/background-long/monitor")).status, 401);
});
