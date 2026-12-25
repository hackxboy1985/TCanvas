import assert from "node:assert/strict";
import { test } from "node:test";
import { createLongTaskRedis, runKeys } from "./long-task-redis.js";

const prefix = "agent:long:v1";
const scope = { providerId: "p", tenantId: "t", runId: "r" };

test("固定样本锁定跨副本编码、分桶算法和键格式", () => {
  const member = "WyJwIiwidCIsInIiXQ";
  assert.deepEqual(runKeys(prefix, 64, scope), {
    run: `${prefix}:{9}:run:${member}`, due: `${prefix}:{9}:due`, member,
  });
});

test("运行键和到期索引只有一个相同的非空哈希标签，作用域不能注入标签", () => {
  const input = { providerId: "{x}", tenantId: "租户:甲", runId: "}:run:{42}😀" };
  const { run, due, member } = runKeys(prefix, 64, input);
  assert.match(member, /^[A-Za-z0-9_-]+$/);
  const tag = /\{[0-9]+\}/g;
  assert.equal(run.match(tag)?.length, 1);
  assert.deepEqual(run.match(tag), due.match(tag));
  assert.deepEqual(JSON.parse(Buffer.from(member, "base64url").toString()), Object.values(input));
});

test("同桶共用到期索引，不同作用域和包含分隔符的编号互不覆盖", () => {
  const scopes = [scope, { ...scope, providerId: "q" }, { ...scope, tenantId: "u" },
    { ...scope, runId: "s" }, { ...scope, providerId: "p:t", tenantId: "u" },
    { ...scope, tenantId: "t:u" }, { ...scope, tenantId: "t", runId: "u:r" }];
  const keys = scopes.map(input => runKeys(prefix, 1, input));
  assert.equal(new Set(keys.map(k => k.run)).size, scopes.length);
  assert.equal(new Set(keys.map(k => k.member)).size, scopes.length);
  assert.equal(new Set(keys.map(k => k.due)).size, 1);
  const other = runKeys("other", 1, scope);
  assert.notEqual(keys[0].run, other.run);
  assert.notEqual(keys[0].due, other.due);
});

test("拒绝伪造前缀、无效分桶数及空白作用域", () => {
  for (const invalid of ["", " ", "a{", "b}", "{0}", "x\0", "x\n"]) {
    assert.throws(() => runKeys(invalid, 1, scope), TypeError);
  }
  for (const count of [0, -1, 1.5, NaN, Infinity, 2 ** 32 + 1]) {
    assert.throws(() => runKeys(prefix, count, scope), RangeError);
  }
  for (const field of Object.keys(scope)) {
    assert.throws(() => runKeys(prefix, 1, { ...scope, [field]: "  " }), TypeError);
  }
});

test("普通 node-redis 客户端接受 redis/rediss 单个 URL，并注册错误监听", () => {
  for (const url of ["redis://127.0.0.1:6379", "rediss://redis.example:6380/2"]) {
    const client = createLongTaskRedis(url);
    assert.equal(client.isOpen, false);
    assert.equal(client.listenerCount("error"), 1);
  }
});

test("Redis 不可达时 connect 快速 reject 且不重连", async () => {
  const client = createLongTaskRedis("redis://127.0.0.1:1");
  const started = Date.now();
  await assert.rejects(client.connect());
  assert.ok(Date.now() - started < 2000, "Redis 不可达应立即 reject");
  assert.equal(client.isOpen, false);
});
