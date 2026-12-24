import assert from "node:assert/strict";
import { test } from "node:test";
import { createLongTaskCluster, longTaskClusterOptions, runKeys } from "./long-task-cluster.js";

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

const config = {
  seeds: [{ host: "redis.example", port: 6379 }, { host: "::1", port: 6380 }],
  tls: true, username: "acl", password: "fixture",
};

test("种子只指定地址，主读、认证、TLS 和禁离线排队由集群统一配置", () => {
  const options = longTaskClusterOptions(config);
  assert.deepEqual(options.rootNodes, config.seeds.map(socket => ({ socket })));
  assert.equal(options.useReplicas, false);
  assert.deepEqual(options.defaults, {
    username: config.username, password: config.password, socket: { tls: true, reconnectStrategy: false }, disableOfflineQueue: true,
  });
  const cluster = createLongTaskCluster(config, assert.fail);
  assert.equal(cluster.isOpen, false);
  assert.equal(cluster.listenerCount("error"), 1);
});

test("没有显式种子、地址无效或认证信息不全时不创建集群", () => {
  assert.throws(() => longTaskClusterOptions({ ...config, seeds: [] }), TypeError);
  assert.throws(() => longTaskClusterOptions({ ...config, password: undefined }), TypeError);
  for (const host of ["", " ", "redis://host", "user:pass@host", "host:6379"]) {
    assert.throws(() => longTaskClusterOptions({ ...config, seeds: [{ host, port: 6379 }] }), TypeError);
  }
  for (const port of [0, -1, 65536, 1.5]) {
    assert.throws(() => longTaskClusterOptions({ ...config, seeds: [{ host: "redis", port }] }), TypeError);
  }
});
