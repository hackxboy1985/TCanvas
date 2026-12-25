import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LongTaskRuntime } from './long-task-runtime.js';
import { createLongTaskHost } from './long-task-service.js';
import { MemoryRunStore } from './long-task-test-store.js';
import type { HostPort, Json } from './long-task-types.js';

const scope = { providerId: 'p', tenantId: 't', runId: 'one' };
const config = { owner: 'worker', leaseMs: 5000, retryMs: 100, batch: 4 };
const start = { requestId: 'one', scopeRef: 'scope', goal: '测试', toolSetRef: 'mock', deadlineAt: '2030-01-01T00:00:00Z' };
const host: HostPort = {
  async execute() { return { decision: { action: 'WAIT', wait: { mode: 'TIMER', timeoutSeconds: 1 } }, taskIds: [] }; },
  async register() { assert.fail(); }, async revoke() { assert.fail(); }, async verify() { assert.fail(); },
};

test('双限额省略、部署默认值、显式边界、非法请求与预检零写入', async () => {
  const store = new MemoryRunStore();
  const runtime = new LongTaskRuntime(store, host, config);
  const deployed = new LongTaskRuntime(store, host, { ...config, maxSteps: 72, maxTurns: 71 });
  const limits = { maxSteps: 60, maxTurns: 60 };
  assert.deepEqual(await runtime.checkLimits(scope, { limits: {} }), { accepted: true, limits });
  assert.deepEqual((await deployed.checkLimits(scope, { limits: { maxSteps: 60 } })).limits, { maxSteps: 60, maxTurns: 71 });
  assert.deepEqual((await deployed.checkLimits(scope, { limits: { maxTurns: 60 } })).limits, { maxSteps: 72, maxTurns: 60 });
  const high = { maxSteps: 2147483647, maxTurns: 2147483647 };
  assert.deepEqual((await runtime.checkLimits(scope, { limits: high })).limits, high);
  const business = { maxSteps: 61, maxTurns: 62, workspaceLimit: 7 };
  assert.deepEqual((await runtime.checkLimits(scope, { limits: business })).limits, business);
  for (const bad of [null, false, [], '60', 59, 60.25, 2147483648, NaN, Infinity]) {
    for (const invalid of [bad, { maxSteps: bad }, { maxTurns: bad }]) {
      await assert.rejects(runtime.checkLimits(scope, { limits: invalid }), /INVALID_LIMITS/);
      await assert.rejects(runtime.start(scope, { ...start, limits: invalid }), /INVALID_LIMITS/);
    }
  }
  await assert.rejects(runtime.checkLimits(scope, { limits, extra: true }), /INVALID_LIMITS/);
  assert.equal(await store.load(scope), null);
  await deployed.start(scope, start);
  const saved = (await store.load(scope))!.data.start as Json;
  assert.deepEqual(saved.limits, { maxSteps: 72, maxTurns: 71 });
  assert.equal((await runtime.start(scope, start)).revision, 1);
  await assert.rejects(runtime.start(scope, { ...start, limits }), /CONFLICT/);
});

test('两个副本切换，61 轮任务与默认任务交替真实领取、唤醒及限次互不影响', async () => {
  const store = new MemoryRunStore();
  const other = { ...scope, runId: 'two' };
  const calls = new Map<string, number>();
  const observed: HostPort = { ...host, async execute(input) {
    const id = input.scope.runId;
    const count = (calls.get(id) ?? 0) + 1;
    assert.equal(input.claimVersion, count);
    assert.deepEqual(input.start.limits, id === scope.runId ? { maxSteps: 60, maxTurns: 60 } : { maxSteps: 64, maxTurns: 61 });
    calls.set(id, count);
    return host.execute(input);
  } };
  const first = new LongTaskRuntime(store, observed, config);
  const second = new LongTaskRuntime(store, observed, { ...config, owner: 'other', maxSteps: 98, maxTurns: 99 });
  await first.start(scope, start);
  await first.start(other, { ...start, requestId: 'two', limits: { maxSteps: 64, maxTurns: 61 } });
  for (let turn = 0; turn < 62; turn++) {
    await first.tick();
    store.advance(1000);
    await second.tick();
  }
  assert.equal(calls.get(scope.runId), 60);
  assert.equal(calls.get(other.runId), 61);
  for (const current of [scope, other]) assert.equal((await second.get(current)).errorCode, 'TURN_LIMIT');
});

test('旧运行快照未传 limits 时省略与显式 60 等价，核对使用旧单限额而非新部署', async () => {
  const store = new MemoryRunStore();
  const runtime = new LongTaskRuntime(store, host, { ...config, maxTurns: 70 });
  await store.create(scope, { status: 'UNKNOWN', revision: 1, claim: 60, dueAt: 0, deadline: Date.parse(start.deadlineAt),
    owner: 'other', attemptId: 'old', leaseUntil: 0, data: { start, sessionId: 'old', errorCode: 'TURN_OUTCOME_UNKNOWN' } });
  assert.equal((await runtime.start(scope, { ...start, limits: { maxTurns: 60, maxSteps: 60 } })).revision, 1);
  await assert.rejects(runtime.reconcile(scope, { commandId: 'test', expectedRevision: 1, attemptId: 'old' }), /CONFLICT/);
});

test('只读预检和直接启动都要校验整单最坏预算，超限不创建任务，幂等重投不重新计费', async () => {
  const store = new MemoryRunStore();
  const paid = (maxRunCostMicros: number) => createLongTaskHost({ ...scope, baseUrl: 'https://host.invalid',
    token: 'peer', hostToken: 'host' }, { maxSteps: 60, maxInputBytes: 8192, maxCallCostMicros: 1, maxRunCostMicros },
    { url: 'https://lens.invalid/api/canvas/agent/llm/v1/chat/completions', token: 'model' }, 5000);
  const limits = { maxSteps: 61, maxTurns: 62 };
  const exact = new LongTaskRuntime(store, paid(9982), config);
  const below = new LongTaskRuntime(store, paid(9981), config);
  assert.deepEqual((await exact.checkLimits(scope, { limits })).limits, limits);
  await assert.rejects(below.checkLimits(scope, { limits }), /INVALID_MODEL_BUDGET/);
  await assert.rejects(below.checkLimits(scope, { limits: { ...limits, maxRunCostMicros: 99999, maxCallCostMicros: 0 } }),
    /INVALID_MODEL_BUDGET/);
  await assert.rejects(below.start(scope, { ...start, limits }), /INVALID_MODEL_BUDGET/);
  assert.equal(await store.load(scope), null);
  await exact.start(scope, { ...start, limits });
  assert.equal((await below.start(scope, { ...start, limits })).revision, 1);
});
