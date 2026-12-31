import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { LongTaskActivity } from "./long-task-activity.js";
import { LongTaskMonitor } from "./long-task-monitor.js";
import type { LongTaskRedis } from "./long-task-redis.js";
import { MAX_INSTANCES } from "./long-task-snapshot.js";

const prefix = "unit:provider:tenant";
const env = { AGENTS_INSTANCE_NAME: "测试节点", AGENTS_CLI_VERSION: "v1.2.3", OTHER: "never-export" };

/** 只提供监控命令的内存替身，避免访问真实 Redis 或运行记录。 */
function fixture() {
  const due = new Map<string, string[]>();
  const reports = new Map<string, { age: number; payload: string }>();
  const reads: string[] = [];
  const redis = {
    isReady: true,
    async ping() { return "PONG"; },
    async zRange(key: string, start: number, end: number) {
      reads.push(key);
      return due.get(key)?.slice(start, end + 1) ?? [];
    },
    async eval(script: string, options: { keys: string[]; arguments: string[] }) {
      assert.deepEqual(options.keys, [`${prefix}:{monitor}:index`, `${prefix}:{monitor}:instances`]);
      const args = options.arguments;
      if (args.length === 4) {
        assert.match(script, /PEXPIRE/);
        reports.set(args[0], { age: 0, payload: args[1] });
        return 1;
      }
      assert.match(script, /ZREVRANGE/);
      return [...reports].filter(([, v]) => v.age < Number(args[1])).slice(0, Number(args[0]) + 1)
        .map(([id, v]) => [id, v.age, v.payload]);
    },
  };
  const create = (activity = new LongTaskActivity(), buckets = 2) =>
    new LongTaskMonitor(redis as unknown as LongTaskRedis, prefix, buckets, 500, activity, env);
  return { redis, create, due, reports, reads };
}

test("同名实例按 UUID 区分，共享调度索引只统计一次，本机优先，离线保留最后样本", async t => {
  const { create, reports, due, reads } = fixture();
  const activity = new LongTaskActivity();
  const first = create(activity), second = create();
  t.after(async () => { await first.close(); await second.close(); });
  const slot = activity.open("run-1");
  first.start(); first.start(); second.start();
  await setImmediate();
  assert.equal(reports.size, 2);
  assert.ok([...reports.values()].every(({ payload }) => !payload.includes(env.OTHER)));
  due.set(`${prefix}:{0}:due`, ["aa:LEASE:attempt", "bb:WAITING_TIMER:2"]);
  due.set(`${prefix}:{1}:due`, ["cc:READY:1"]);
  slot.release();
  const [result, concurrent] = await Promise.all([first.snapshot(), first.snapshot()]);
  assert.deepEqual(result, concurrent);
  assert.equal(result.partial, false);
  assert.equal(result.instances.length, 2);
  assert.deepEqual(result.stages, { RUNNING: 1, WAITING_TIMER: 1, READY: 1 });
  assert.deepEqual(reads, [...due.keys()]);
  const [local, remote] = result.instances;
  assert.notEqual(local.id, remote.id);
  assert.equal(local.name, env.AGENTS_INSTANCE_NAME);
  assert.equal(local.version, env.AGENTS_CLI_VERSION);
  assert.equal(local.active, 0);
  assert.equal(local.cpuPercent, null);
  assert.ok(local.rssBytes > 0 && local.heapTotalBytes >= local.heapUsedBytes);
  assert.equal(remote.online, true);
  const peer = reports.get(remote.id)!;
  peer.age = 15_001;
  assert.equal((await first.snapshot()).instances[1].online, false);
  peer.age = 60_000;
  assert.equal((await first.snapshot()).instances.length, 1);
  await second.close();
  assert.equal((await first.snapshot()).instances[1].online, false);
});

test("空索引、不可查和 Redis 故障严格区分，不回显错误信息", async () => {
  const { redis, create } = fixture();
  const activity = new LongTaskActivity();
  activity.open("active-run");
  const monitor = create(activity);
  assert.deepEqual((await monitor.snapshot()).stages, {});
  redis.ping = async () => { throw new Error(env.OTHER); };
  for (const ready of [true, false]) {
    redis.isReady = ready;
    const result = await monitor.snapshot();
    assert.equal(result.partial, true);
    assert.equal(result.stages, null);
    assert.equal(result.instances.length, 1);
    assert.equal(result.instances[0].redisReady, false);
    assert.equal(result.instances[0].redisLatencyMs, null);
    assert.equal(result.instances[0].tasks[0].runId, "active-run");
    assert.ok(!JSON.stringify(result).includes(env.OTHER));
  }
});

test("有界读取：超限明示部分计数，损坏阶段及实例不能穿透白名单", async () => {
  const { create, due, reports, reads } = fixture();
  const monitor = create(undefined, 100_000);
  const template = (await monitor.snapshot()).instances[0];
  assert.equal(reads.length, 64);
  const id = randomUUID();
  reports.set(id, { age: 0, payload: JSON.stringify({ ...template, id, extra: env.OTHER,
    active: 1, tasks: [{ runId: "ok", phase: "MODEL", startedAt: Date.now(), body: env.OTHER }] }) });
  reports.set(randomUUID(), { age: 0, payload: "not-json" });
  due.set(`${prefix}:{0}:due`, Array.from({ length: 300 }, (_, i) => `m${i}:READY:1`));
  due.set(`${prefix}:{1}:due`, ["x:SUCCESS:1", "y:INVALID:2", "z:VERIFYING:3"]);
  const result = await monitor.snapshot();
  assert.equal(result.partial, true);
  assert.deepEqual(result.stages, { READY: 256, VERIFYING: 1 });
  assert.equal(result.instances.length, 2);
  assert.equal(result.instances[1].tasks[0].runId, "ok");
  assert.ok(!JSON.stringify(result).includes(env.OTHER));
});

test("实例与任务明细同时超限仍保留真实计数，结果小于宿主响应上限", async () => {
  const { create, reports } = fixture();
  const activity = new LongTaskActivity();
  for (let i = 0; i < 101; i++) activity.open(String(i).padStart(128, "x"));
  const monitor = create(activity);
  const template = (await monitor.snapshot()).instances[0];
  for (let i = 0; i < MAX_INSTANCES; i++) {
    const id = randomUUID();
    reports.set(id, { age: 0, payload: JSON.stringify({ ...template, id }) });
  }
  const result = await monitor.snapshot();
  assert.ok(result.partial);
  assert.equal(result.instances.length, MAX_INSTANCES);
  assert.ok(result.instances.every(item => item.tasks.length === 100 && item.active === 101 && item.truncated));
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 1024 * 1024);
});
