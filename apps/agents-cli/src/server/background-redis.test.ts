import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createClient } from "redis";
import type { StoredReceipt } from "./background-receipts.js";
import { RedisReceipts } from "./background-redis.js";

const url = process.env.AGENTS_TEST_REDIS_URL;

/** 仅使用独立测试库和随机命名空间，测试数据自然过期。 */
function row(status = "RUNNING", attemptId = randomUUID().toString()): StoredReceipt {
  return { attemptId, scopeHash: "scope", fingerprint: "fingerprint",
    receiptJson: JSON.stringify({ status, attemptId }), expires: Date.now() + 60_000 };
}

test("Redis 超时断开，下次重新连接，错误不包含凭证", { timeout: 8_000 }, async t => {
  let connections = 0;
  const server = createServer(socket => {
    connections++;
    socket.on("error", () => socket.destroy());
    socket.resume();
    if (connections > 1) socket.destroy();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const store = new RedisReceipts("redis://:private-password@127.0.0.1:" + address.port, randomUUID());
  t.after(() => store.close());
  await assert.rejects(store.pending(Date.now()), { message: "后台回执 Redis 操作超时" });
  await assert.rejects(store.pending(Date.now()), { message: "后台回执 Redis 操作失败" });
  assert.equal(connections, 2);
  await store.close();
  await assert.rejects(store.pending(Date.now()), /已关闭/u);
});

test("Redis 并发占位、原文比较、跨机取消和不可覆盖终态", { skip: !url }, async t => {
  assert.ok(url);
  const prefix = randomUUID();
  const stores = [new RedisReceipts(url, prefix), new RedisReceipts(url, prefix)];
  for (const store of stores) t.after(() => store.close());
  const initial = row();
  const { attemptId, receiptJson } = initial;
  const success = row("SUCCESS", attemptId);
  const cancelled = row("CANCELLED", attemptId);
  assert.equal(await stores[0].reserve(success, Date.now()), false);
  const wins = await Promise.all(stores.map(store => store.reserve(initial, Date.now())));
  assert.equal(wins.filter(Boolean).length, 1);
  const owner = stores[wins.indexOf(true)];
  const other = stores[wins.indexOf(false)];
  assert.deepEqual(await other.get(attemptId, Date.now() + 30_000), { ...initial, leaseActive: true });
  assert.deepEqual(await other.pending(Date.now() + 30_000), []);
  assert.equal(await owner.renew(attemptId), true);
  assert.equal(await other.renew(attemptId), false);
  const next = { ...initial, receiptJson: receiptJson + " " };
  assert.equal(await other.checkpoint(next, receiptJson), false);
  assert.equal(await owner.checkpoint(next), false);
  assert.equal(await owner.checkpoint({ ...next, scopeHash: "wrong" }, receiptJson), false);
  assert.equal(await owner.checkpoint(next, receiptJson), true);
  assert.equal(await owner.finish(success, receiptJson), false);
  assert.equal(await other.finish(success, next.receiptJson), false);
  assert.equal(await other.cancel(success), false);
  assert.equal(await other.cancel({ ...cancelled, fingerprint: "wrong" }), false);
  assert.equal(await other.cancel({ ...cancelled, scopeHash: "wrong" }), false);
  assert.equal(await other.cancel(cancelled), true);
  assert.equal(await owner.finish(success, next.receiptJson), false);
  assert.equal(await owner.checkpoint(initial, next.receiptJson), false);
  assert.equal(await owner.renew(attemptId), false);
  assert.equal(await other.cancel(cancelled), false);
  assert.deepEqual(await owner.get(attemptId, Date.now()), { ...cancelled, leaseActive: false });
});

test("Redis 失联后仅能认领或写未知，终态按新到期时间自然消失", { skip: !url }, async t => {
  assert.ok(url);
  const prefix = randomUUID();
  const first = new RedisReceipts(url, prefix);
  const second = new RedisReceipts(url, prefix);
  t.after(() => first.close());
  t.after(() => second.close());
  const client = createClient({ url, socket: { reconnectStrategy: false } });
  await client.connect();
  t.after(() => client.disconnect());
  const a = row(), b = row();
  const base = prefix + ":{" + createHash("sha256").update(prefix).digest("hex") + "}:receipts:";
  for (const task of [a, b]) {
    assert.equal(await first.reserve(task, Date.now()), true);
    // 只调整测试租约，避免依赖本机时钟或等待十五秒。
    await client.zAdd(base + "leases", { score: 1, value: task.attemptId });
  }
  assert.deepEqual(new Set(await second.pending(0)), new Set([a.attemptId, b.attemptId]));
  assert.equal((await first.get(a.attemptId, 0))?.leaseActive, false);
  assert.equal(await first.renew(a.attemptId), false);
  assert.equal(await first.finish(row("SUCCESS", a.attemptId), a.receiptJson), false);
  assert.equal(await second.checkpoint(a, a.receiptJson), true);
  assert.equal(await first.checkpoint(a, a.receiptJson), false);
  assert.equal(await first.finish(row("UNKNOWN", a.attemptId), a.receiptJson), false);
  assert.equal(await second.renew(a.attemptId), true);
  assert.equal(await second.finish(row("UNKNOWN", b.attemptId), b.receiptJson), true);
  assert.deepEqual(await second.pending(0), []);
  const terminal = { ...row("SUCCESS", a.attemptId), expires: Date.now() + 300 };
  assert.equal(await second.finish(terminal, a.receiptJson), true);
  assert.equal(await first.cancel(row("CANCELLED", a.attemptId)), false);
  assert.equal(await client.zCard(base + "leases"), 0);
  assert.equal(await client.zCard(base + "expiry"), 0);
  await delay(350);
  assert.equal(await first.get(a.attemptId, 0), undefined);
});
