import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { createRunHandler, hostRequest, longTaskCheckpointKey, longTaskPeerTokens } from "./long-task-http.js";
import type { RunCommands } from "./long-task-types.js";

const peer = { providerId: "p", tenantId: "t", token: "in", hostToken: "out", baseUrl: "https://example.invalid/prefix/" };
const scope = { providerId: "p", tenantId: "t", runId: "r" };
const headers = { "Content-Type": "application/json", Authorization: "Bearer in", "X-Provider-Id": "p",
  "X-Tenant-Id": "t", "X-Run-Id": "r", "X-Request-Id": "transport" };

test("长任务双向凭据只由聊天 token 派生（trim 后 UTF8，小写 hex）", () => {
  const tokens = longTaskPeerTokens("  chat  ");
  assert.deepEqual(tokens, {
    token: "a162d61304984b0b7c484f960bf2dc47d3f54fe77b0089ad90b3f82cc6dc1652",
    hostToken: "f96a3266cb44d9d2d94cbbb24cc834179d6900e5fd22840c10c1e77e0d64c787",
  });
  assert.match(tokens.token, /^[0-9a-f]{64}$/);
  assert.match(tokens.hostToken, /^[0-9a-f]{64}$/);
  assert.notEqual(tokens.token, tokens.hostToken);
  assert.equal(longTaskCheckpointKey("  chat  "), "f78f0c4ccab7d58a93cefb9f83e2bb8df5d2047475171022a55315669dec2e1b");
});

test("路由只接受绑定凭据，查询不写入，异常不泄露", async t => {
  const writes: string[] = [];
  const commands: RunCommands = {
    async checkLimits(_s, body) { return { limits: body.limits, accepted: true }; },
    async get(s) { return { ...s }; },
    async start(s, body) { writes.push("start"); return { ...s, requestId: body.requestId }; },
    async wake() { writes.push("wake"); return {}; },
    async reply() { writes.push("reply"); return {}; },
    async reconcile() { writes.push("reconcile"); return {}; },
    async cancel(_s, body) {
      if (body.error) throw new Error(String(body.error));
      writes.push("cancel"); return {};
    },
  };
  assert.doesNotThrow(() => createRunHandler(commands, [{ ...peer, baseUrl: "http://172.17.20.188:9096" }]));
  assert.throws(() => createRunHandler(commands, [{ ...peer, baseUrl: "http://example.invalid" }]), /INVALID_PEER/);
  for (const other of [{ ...peer, token: peer.hostToken }, { ...peer, tenantId: "t2" },
    { ...peer, token: "in2", hostToken: "out2" }]) {
    assert.throws(() => createRunHandler(commands, [peer, other]), /INVALID_PEER/);
  }
  const handle = createRunHandler(commands, [peer]);
  const server = createServer(async (req, res) => { if (!await handle(req, res)) res.writeHead(404).end(); });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const url = `http://127.0.0.1:${addr.port}/internal/background-long/r`;
  const call = (path: string, method: string, body?: string, overrides = {}) =>
    fetch(url + path, { method, headers: { ...headers, ...overrides }, body });
  assert.deepEqual(await (await call("", "GET")).json(), scope);
  for (const [key, value, status] of [["Authorization", "Bearer out", 401], ["X-Tenant-Id", "other", 403],
    ["X-Run-Id", "other", 403], ["X-Request-Id", "", 400]] as const) {
    assert.equal((await call("", "PUT", "{}", { [key]: value })).status, status);
  }
  assert.equal((await call("", "PUT", JSON.stringify({ tenantId: "other" }))).status, 403);
  assert.equal((await call("/wake", "GET")).status, 405);
  assert.equal((await call("", "PUT", "[]")).status, 400);
  assert.equal((await call("", "PUT", "x".repeat(1024 * 1024 + 1))).status, 413);
  assert.deepEqual(writes, []);
  const start = await call("", "PUT", JSON.stringify({ requestId: "business" }));
  assert.deepEqual(await start.json(), { ...scope, requestId: "business" });
  for (const path of ["/wake", "/cancel", "/replies", "/reconcile"]) assert.equal((await call(path, "POST", "{}")).status, 200);
  assert.deepEqual(writes, ["start", "wake", "cancel", "reply", "reconcile"]);
  for (const [error, status] of [["CONFLICT", 409], ["INVALID_GOAL", 400], ["NOT_FOUND", 404], ["private", 503]] as const) {
    const res = await call("/cancel", "POST", JSON.stringify({ error }));
    assert.equal(res.status, status);
    assert.doesNotMatch(await res.text(), /private/);
  }
});

test("批查绑定首条与租户，先整批校验，再只读返回状态白名单", async t => {
  const reads: typeof scope[] = [];
  const writes: string[] = [];
  const write = async () => { writes.push("unexpected"); return {}; };
  const handle = createRunHandler({
    start: write, wake: write, cancel: write, reply: write, reconcile: write, checkLimits: write,
    async get(s) {
      reads.push(s);
      if (s.runId === "missing") throw new Error("NOT_FOUND");
      if (s.runId === "failed") throw new Error("UNAVAILABLE");
      if (s.runId === "foreign") return { ...s, tenantId: "other" };
      return { ...s, sessionId: s.runId, status: "WAITING_TIMER", revision: 2, attemptId: "a",
        waitReason: "TIMER", result: {}, trace: [], progress: {} };
    },
  }, [peer]);
  const server = createServer((req, res) => { void handle(req, res); });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const url = `http://127.0.0.1:${addr.port}/internal/background-long/r/statuses`;
  const query = (runIds: unknown, overrides = {}, fields = {}) => fetch(url, {
    method: "POST", headers: { ...headers, ...overrides }, body: JSON.stringify({ runIds, ...fields }),
  });
  assert.equal((await fetch(url, { headers })).status, 405);
  for (const ids of [undefined, "r", [], ["r", 1], ["r", "a/b"], ["r", { tenantId: "other" }], Array(101).fill("r")]) {
    assert.equal((await query(ids)).status, 400);
  }
  assert.equal((await query(["other", "r"])).status, 403);
  assert.equal((await query(["r"], { "X-Run-Id": "other" })).status, 403);
  assert.equal((await query(["r"], { Authorization: "Bearer out" })).status, 401);
  assert.equal((await query(["r"], {}, { providerId: "other" })).status, 403);
  assert.deepEqual(reads, []);
  const result = await query(["r", "missing", "r2", "r"]);
  assert.deepEqual(await result.json(), { runs: ["r", "r2"].map(runId => ({
    runId, sessionId: runId, status: "WAITING_TIMER", revision: 2, attemptId: "a", waitReason: "TIMER",
  })) });
  assert.deepEqual(reads, ["r", "missing", "r2"].map(runId => ({ ...scope, runId })));
  assert.equal((await query(["r", "foreign"])).status, 403);
  assert.equal((await query(["r", "failed"])).status, 503);
  assert.equal((await query(["r", ...Array.from({ length: 99 }, (_, i) => `r${i}`)])).status, 200);
  assert.deepEqual(writes, []);
});

test("宿主请求使用独立凭据和受信前缀，禁止跳转及范围冲突", async t => {
  const seen: Array<{ method?: string; url?: string; headers: IncomingHttpHeaders; body: string }> = [];
  let redirect = false;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
      if (redirect) { res.statusCode = 302; res.setHeader("Location", "https://other.invalid"); res.end(); return; }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(scope));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const local = { ...peer, baseUrl: `http://127.0.0.1:${address.port}/prefix/` };
  const signal = new AbortController().signal;
  const path = "/api/lens/background-long/tools/catalog";
  const invoke = (target = path) => hostRequest(local, scope, "POST", target, scope, signal);
  await assert.rejects(invoke("https://other.invalid"), /INVALID_PATH/);
  await assert.rejects(invoke("/api/lens/background-long/../other"), /INVALID_PATH/);
  await assert.rejects(invoke("/internal/background-long/tools/catalog"), /INVALID_PATH/);
  await assert.rejects(invoke(path + "?runId=other"), /FORBIDDEN/);
  await assert.rejects(hostRequest(local, { ...scope, tenantId: "t2" }, "POST", path, {}, signal), /FORBIDDEN/);
  await assert.rejects(invoke("/api/lens/background-long/runs/other/seal"), /FORBIDDEN/);
  await assert.rejects(invoke("/api/lens/background-long/runs/r%2fseal"), /INVALID_PATH/);
  assert.equal(seen.length, 0);
  assert.deepEqual(await invoke(), scope);
  const request = seen[0];
  assert.equal(request.method, "POST");
  assert.equal(request.url, "/prefix" + path);
  assert.equal(request.headers.authorization, "Bearer out");
  assert.ok(request.headers["x-request-id"]);
  assert.equal(request.headers["x-provider-id"], "p");
  assert.equal(request.headers["x-tenant-id"], "t");
  assert.equal(request.headers["x-run-id"], "r");
  assert.deepEqual(await invoke("/api/lens/background-long/runs/r/seal"), scope);
  assert.equal(seen[1].url, "/prefix/api/lens/background-long/runs/r/seal");
  redirect = true;
  await assert.rejects(invoke(), /UNAVAILABLE/);
  assert.equal(seen.length, 3);
});

test("默认宿主传输不依赖全局 fetch，仍受显式 signal 约束", async t => {
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(scope));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const local = { ...peer, baseUrl: `http://127.0.0.1:${address.port}/prefix/` };
  const stub = t.mock.method(globalThis, "fetch", () => { throw new Error("GLOBAL_FETCH_USED"); });
  assert.deepEqual(await hostRequest(local, scope, "POST", "/api/lens/background-long/tools/catalog", {}, new AbortController().signal), scope);
  assert.equal(stub.mock.callCount(), 0);
  await assert.rejects(hostRequest(local, scope, "POST", "/api/lens/background-long/tools/catalog", {},
    AbortSignal.abort()), /UNAVAILABLE/);
});
