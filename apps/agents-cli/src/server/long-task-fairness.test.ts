import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { LongTaskRuntime } from './long-task-runtime.js';
import { scheduleLongTasks } from './long-task-service.js';
import { MemoryRunStore } from './long-task-test-store.js';
import type { HostPort, Scope } from './long-task-types.js';

/** 手动释放同步工具回执，不依赖墙钟时长。 */
function gate() {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  return { pending, release };
}

/** 仅模拟外部端口，真实推进领取、执行和验收。 */
function fixture(batch = 2) {
  const store = new MemoryRunStore();
  const calls: string[] = [];
  const tools = new Map<string, Promise<void>>();
  const host: HostPort = {
    async execute({ scope: { runId } }) {
      calls.push(runId);
      await tools.get(runId);
      return { decision: { action: 'COMPLETE', evidence: { runId } }, taskIds: [] };
    },
    async register() { throw new Error('UNEXPECTED_REGISTER'); },
    async revoke() { throw new Error('UNEXPECTED_REVOKE'); },
    async verify(_scope, _id, evidence) { return { accepted: true, result: evidence }; },
  };
  const runtime = new LongTaskRuntime(store, host, { owner: 'worker', leaseMs: 6000, retryMs: 100, batch });
  const start = async (runId: string, tool?: Promise<void>) => {
    const scope: Scope = { providerId: 'provider', tenantId: 'tenant', runId };
    if (tool) tools.set(runId, tool);
    await runtime.start(scope, { requestId: runId, scopeRef: 'scope', goal: '核验工具结果',
      deadlineAt: new Date(await store.now(scope) + 120_000).toISOString() });
    return scope;
  };
  return { store, host, calls, runtime, start };
}

test('慢工具未返回时后到的 READY 单可交付，关闭等待慢单且不再领取', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { runtime, start, calls } = fixture();
  const tool = gate();
  const slow = await start('slow', tool.pending);
  const period = 10;
  const stop = scheduleLongTasks(signal => runtime.dispatch(signal), period, () => runtime.drain());
  let closed = false;
  let closing: Promise<void> | undefined;
  try {
    t.mock.timers.tick(period);
    await settle();
    assert.deepEqual(calls, ['slow']);
    const fast = await start('fast');
    t.mock.timers.tick(period);
    await settle();
    assert.equal((await runtime.get(fast)).status, 'SUCCESS');
    assert.equal((await runtime.get(slow)).status, 'RUNNING');
    closing = stop().then(() => { closed = true; });
    await start('late');
    t.mock.timers.tick(period);
    await settle();
    assert.equal(closed, false);
  } finally {
    tool.release();
    await (closing ?? stop());
  }
  assert.equal(closed, true);
  assert.equal((await runtime.get(slow)).status, 'SUCCESS');
  assert.deepEqual(calls, ['slow', 'fast']);
});

test('并发扫描共享 batch 名额，满载不超领，释放一个只补一个', async () => {
  const { runtime, calls, start } = fixture();
  const first = gate(), rest = gate();
  await start('a', first.pending);
  await start('b', rest.pending);
  const c = await start('c', rest.pending);
  const d = await start('d', rest.pending);
  const scan = async () => {
    await Promise.all([runtime.dispatch(), runtime.dispatch()]);
    await settle();
  };
  try {
    await scan();
    await scan();
    assert.deepEqual(calls, ['a', 'b']);
    assert.equal((await runtime.get(c)).status, 'READY');
    first.release();
    await settle();
    await scan();
    assert.deepEqual(calls, ['a', 'b', 'c']);
    assert.equal((await runtime.get(d)).status, 'READY');
  } finally {
    first.release();
    rest.release();
    await runtime.drain();
  }
  await runtime.tick();
  assert.deepEqual(calls, ['a', 'b', 'c', 'd']);
});

test('验收未返回时同一执行仍在到期索引中，重复扫描不重复验收', async () => {
  const { runtime, host, calls, start } = fixture();
  const receipt = gate();
  const attempts: string[] = [];
  host.verify = async (_scope, id, evidence) => {
    attempts.push(id);
    await receipt.pending;
    return { accepted: true, result: evidence };
  };
  const run = await start('checking');
  try {
    await runtime.dispatch();
    await settle();
    assert.equal((await runtime.get(run)).status, 'VERIFYING');
    const next = await start('next');
    await runtime.dispatch();
    await settle();
    assert.equal((await runtime.get(next)).status, 'VERIFYING');
    assert.equal(attempts.length, 2);
    assert.equal(new Set(attempts).size, 2);
  } finally {
    receipt.release();
    await runtime.drain();
  }
  assert.deepEqual(calls, ['checking', 'next']);
});

test('后台推进失败只记录作用域摘要，释放名额后可重试', async t => {
  const { runtime, store, start, calls } = fixture(1);
  const scope = await start('private-run');
  const errors = t.mock.method(console, 'error', () => {});
  const load = t.mock.method(store, 'load', async () => { throw new Error('private-error'); });
  await runtime.dispatch();
  await runtime.drain();
  assert.equal(errors.mock.callCount(), 1);
  const [code, digest] = errors.mock.calls[0].arguments;
  assert.equal(code, 'LONG_TASK_ADVANCE_FAILED');
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.equal(errors.mock.calls[0].arguments.length, 2);
  await assert.rejects(runtime.tick(), /LONG_TASK_TICK_FAILED/);
  load.mock.restore();
  await runtime.tick();
  assert.equal((await runtime.get(scope)).status, 'SUCCESS');
  assert.deepEqual(calls, ['private-run']);
});

test('扫描失败可观测，重试扫描中关闭会等待扫描且不再派发', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { runtime, store, start, calls } = fixture();
  const scope = await start('queued');
  const errors = t.mock.method(console, 'error', () => {});
  const scan = gate();
  let scans = 0;
  store.due = async () => {
    if (++scans === 1) throw new Error('private-scan-error');
    await scan.pending;
    return [scope];
  };
  const period = 10;
  const stop = scheduleLongTasks(signal => runtime.dispatch(signal), period, () => runtime.drain());
  let closing: Promise<void> | undefined;
  let stopped = false;
  try {
    t.mock.timers.tick(period);
    await settle();
    assert.deepEqual(errors.mock.calls.map(call => call.arguments), [['[agents] LONG_TASK_TICK_FAILED']]);
    t.mock.timers.tick(period);
    await settle();
    assert.equal(scans, 2);
    closing = stop().then(() => { stopped = true; });
    await settle();
    assert.equal(stopped, false);
  } finally {
    scan.release();
    await (closing ?? stop());
  }
  assert.equal(stopped, true);
  assert.deepEqual(calls, []);
  assert.equal((await runtime.get(scope)).status, 'READY');
});
