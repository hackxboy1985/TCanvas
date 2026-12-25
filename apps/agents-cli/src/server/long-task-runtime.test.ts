import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { LongTaskRuntime } from './long-task-runtime.js';
import { CommittedDelivery } from './long-task-stop.js';
import { MemoryRunStore } from './long-task-test-store.js';
import type { HostPort, Invocation, Json, Row, Scope, TurnResult } from './long-task-types.js';

const scope: Scope = { providerId: 'provider', tenantId: 'tenant', runId: 'run' };
const task = 'task-a';
const fact = { taskId: task, factId: 'fact-a', status: 'SUCCESS', resultRef: 'asset-a' };
const wait = { action: 'WAIT', wait: { mode: 'ALL', taskIds: [task], timeoutSeconds: 60 } };
const evidence = { resultRef: fact.resultRef };

/** 模拟可信端口：任务归属来自受理结果，不从模型的等待参数推断。 */
function fixture(first: Json, taskIds: string[] = []) {
  const store = new MemoryRunStore();
  const turns: Invocation[] = [];
  const subscriptions: Json[] = [];
  const deliveries: { scope: Scope; id: string; evidence: Json }[] = [];
  const revoked: string[] = [];
  const host: HostPort = {
    async execute(input): Promise<TurnResult> {
      turns.push(input);
      const decision = turns.length === 1 ? first : { action: 'COMPLETE', evidence };
      return { decision: { ...decision, processedEventIds: input.continuation.deliveredEventIds ?? [] },
        taskIds: turns.length === 1 ? taskIds : [] };
    },
    async register(_scope, spec) { subscriptions.push(spec); },
    async revoke(_scope, id) { revoked.push(id); },
    async verify(scope, id, evidence) {
      deliveries.push({ scope, id, evidence });
      return { accepted: true, result: evidence };
    },
  };
  const node = (owner: string) => new LongTaskRuntime(store, host, {
    owner, leaseMs: 5000, retryMs: 100, batch: 4, maxTurns: 60,
  });
  const a = node('A'), b = node('B'), c = node('C');
  const start = async () => a.start(scope, {
    requestId: 'request', scopeRef: 'scope', goal: '核对已受理的结果', toolSetRef: 'read-only',
    deadlineAt: new Date(await store.now(scope) + 120_000).toISOString(),
  });
  return { store, host, turns, subscriptions, deliveries, revoked, a, b, c, start };
}

/** 有界推进，不休眠、不启动后台线程。 */
async function tick(node: LongTaskRuntime, steps = 6): Promise<void> {
  for (let i = 0; i < steps; i++) await node.tick();
}

/** 通知必须绑定运行时生成的订阅编号与摘要。 */
function notification(spec: Json, now: number): Json {
  return { runId: scope.runId, waitId: spec.waitId, specDigest: spec.specDigest,
    notificationId: 'notification', observedAt: new Date(now).toISOString(), reason: 'ALL_SETTLED',
    facts: [fact], remainingTaskIds: [], unknownTaskIds: [] };
}

test('A 注册期间 B 接收早到和重复通知，仅 C 以原会话新轮次交付一次', async () => {
  const { a, b, c, store, host, start, turns, deliveries } = fixture(wait, [task]);
  const queued: unknown[] = [];
  host.register = async (bound, spec) => {
    const body = notification(spec, await store.now(bound));
    queued.push((await b.get(bound)).status, (await b.wake(bound, body)).disposition,
      (await b.wake(bound, body)).disposition);
  };
  await start();
  const { sessionId } = await a.get(scope);
  assert.ok(sessionId);
  await a.tick();
  if (!queued.length) await a.tick();
  assert.deepEqual(queued, ['REGISTERING', 'ACCEPTED', 'DUPLICATE']);
  assert.equal(turns.length, 1);
  await tick(c);
  assert.equal((await b.get(scope)).status, 'SUCCESS');
  assert.deepEqual(turns.map(t => t.sessionId), [sessionId, sessionId]);
  assert.notEqual(turns[0].attemptId, turns[1].attemptId);
  assert.ok(turns[1].claimVersion > turns[0].claimVersion);
  const { events, deliveredEventIds } = turns[1].continuation;
  assert.ok(Array.isArray(events) && events.length === 1);
  assert.equal(events[0].factId, fact.factId);
  assert.ok(events[0].eventId);
  assert.deepEqual(deliveredEventIds, [events[0].eventId]);
  assert.equal(deliveries.length, 1);
  assert.ok(deliveries[0].id);
  assert.deepEqual(deliveries[0].scope, scope);
  assert.deepEqual(deliveries[0].evidence, evidence);
});

test('TIMER 到期前无续轮，到期后两个节点竞争也只执行一次', async () => {
  const { a, b, c, start, store, turns, subscriptions } = fixture({ action: 'WAIT',
    wait: { mode: 'TIMER', timeoutSeconds: 2 } });
  await start();
  await tick(a);
  store.advance(1999);
  await tick(b);
  assert.equal((await c.get(scope)).status, 'WAITING_TIMER');
  assert.equal(turns.length, 1);
  store.advance(1);
  await Promise.all([tick(c), tick(b)]);
  assert.equal((await a.get(scope)).status, 'SUCCESS');
  assert.equal(turns.length, 2);
  assert.deepEqual(subscriptions, []);
});

test('WAIT_USER 拒绝错误挑战、过期版本及跨租户答复，正确回复只恢复一次', async () => {
  const { a, b, c, start, turns, subscriptions } = fixture({ action: 'WAIT_USER', question: '请补充引用' });
  await start();
  await tick(a);
  const { challengeId, revision, status } = await b.get(scope);
  assert.equal(status, 'WAITING_USER');
  assert.ok(typeof challengeId === 'string' && challengeId && typeof revision === 'number');
  const reply = { replyId: 'reply', challengeId, expectedRevision: revision, answerRef: 'answer' };
  await assert.rejects(b.reply(scope, { ...reply, challengeId: 'wrong' }));
  await assert.rejects(b.reply(scope, { ...reply, expectedRevision: revision - 1 }));
  await assert.rejects(b.reply(scope, { ...reply, approvalRef: 'self-granted' }));
  await assert.rejects(b.reply({ ...scope, tenantId: 'other' }, reply));
  await tick(c);
  assert.equal(turns.length, 1);
  assert.equal((await a.get(scope)).revision, revision);
  await b.reply(scope, reply);
  await b.reply(scope, reply);
  await tick(c);
  assert.deepEqual(turns[1].continuation.userReply, reply);
  assert.equal((await a.get(scope)).status, 'SUCCESS');
  assert.equal(turns.length, 2);
  assert.deepEqual(subscriptions, []);
});

test('取消后重复命令不重复撤销，迟到通知也不能恢复', async () => {
  const { a, b, c, start, store, turns, subscriptions, revoked } = fixture(wait, [task]);
  await start();
  await tick(a);
  assert.equal((await b.get(scope)).status, 'WAITING');
  const body = notification(subscriptions[0], await store.now(scope));
  await assert.rejects(b.wake(scope, { ...body, specDigest: 'wrong' }));
  const cancel = { commandId: 'cancel', cancelEpoch: 1, reasonCode: 'USER_CANCEL' };
  await b.cancel(scope, cancel);
  await c.cancel(scope, cancel);
  assert.equal((await a.wake(scope, body)).disposition, 'STALE');
  await tick(c);
  assert.equal((await a.get(scope)).status, 'CANCELLED');
  assert.deepEqual(revoked, [body.waitId]);
  assert.equal(turns.length, 1);
});

test('决策自行指定的任务未经可信端口受理，不允许订阅', async () => {
  const { a, start, subscriptions } = fixture(wait);
  await start();
  await tick(a);
  assert.equal((await a.get(scope)).errorCode, 'INVALID_WAIT');
  assert.deepEqual(subscriptions, []);
});

const cancelCommand = { commandId: 'cancel', cancelEpoch: 1, reasonCode: 'USER_CANCEL' };

test('验收已接受但缺结果时保持 VERIFYING，跨节点只核对原交付号', async () => {
  const { a, b, c, start, store, turns, host, deliveries } = fixture({ action: 'COMPLETE', evidence });
  const verify = host.verify;
  host.verify = async (...args) => {
    const receipt = await verify(...args);
    return deliveries.length === 1 ? { accepted: true } : receipt;
  };
  await start();
  await a.tick();
  assert.equal((await b.get(scope)).status, 'VERIFYING');
  assert.equal(deliveries.length, 1);
  assert.ok(deliveries[0].id);
  store.advance(100);
  await tick(c);
  assert.equal((await b.get(scope)).status, 'SUCCESS');
  assert.equal(turns.length, 1);
  assert.deepEqual(deliveries, [deliveries[0], deliveries[0]]);
});

test('交付回包丢失且封权返回已提交时，只凭原交付号恢复成功', async () => {
  const { a, b, c, start, store, turns, host, deliveries } = fixture({ action: 'COMPLETE', evidence });
  const verify = host.verify;
  let sealed = false;
  host.verify = async (...args) => {
    const receipt = await verify(...args);
    if (!sealed) throw new Error('UNAVAILABLE');
    return receipt;
  };
  host.seal = async () => {
    sealed = true;
    throw new CommittedDelivery(deliveries[0].id, { accepted: true, result: evidence });
  };
  await start();
  await a.tick();
  assert.equal((await b.get(scope)).status, 'VERIFYING');
  assert.equal(deliveries.length, 1);
  assert.ok(deliveries[0].id);
  await b.cancel(scope, cancelCommand);
  store.advance(100);
  await tick(c);
  const view = await a.get(scope);
  assert.ok(sealed);
  assert.equal(view.status, 'SUCCESS');
  assert.deepEqual(view.result, evidence);
  assert.equal(turns.length, 1);
  assert.equal(deliveries.length, 1);
});

test('领取后尚未登记出站即失租，恢复 READY 后只能由新轮次执行', async () => {
  const { a, b, c, start, store, turns } = fixture({ action: 'COMPLETE', evidence });
  const { revision } = await start();
  assert.ok(typeof revision === 'number');
  const abandoned = await store.claim(scope, revision, 'A', 'abandoned', 5000);
  assert.ok(abandoned);
  store.advance(abandoned.leaseUntil - await store.now(scope));
  await b.tick();
  assert.equal((await c.get(scope)).status, 'READY');
  assert.equal(turns.length, 0);
  await Promise.all([b.tick(), c.tick()]);
  assert.equal((await a.get(scope)).status, 'SUCCESS');
  assert.equal(turns.length, 1);
  assert.notEqual(turns[0].attemptId, abandoned.attemptId);
  assert.ok(turns[0].claimVersion > abandoned.claim);
});

test('取消先于启动时保留墓碑，迟到启动和重复取消均不执行模型', async () => {
  const { a, b, c, start, turns } = fixture(wait, [task]);
  assert.equal((await b.cancel(scope, cancelCommand)).status, 'CANCELLED');
  assert.equal((await start()).status, 'CANCELLED');
  assert.equal((await c.cancel(scope, cancelCommand)).status, 'CANCELLED');
  await tick(c);
  assert.equal((await a.get(scope)).status, 'CANCELLED');
  assert.equal(turns.length, 0);
});

test('撤订失败保留 STOPPING，另一节点重试同一订阅成功后才取消', async () => {
  const { a, b, c, start, store, host, subscriptions, revoked, turns } = fixture(wait, [task]);
  host.revoke = async (_scope, id) => {
    revoked.push(id);
    if (revoked.length === 1) throw new Error('UNAVAILABLE');
  };
  await start();
  await a.tick();
  assert.equal((await b.get(scope)).status, 'WAITING');
  const { waitId } = subscriptions[0];
  await b.cancel(scope, cancelCommand);
  assert.equal((await a.get(scope)).status, 'STOPPING');
  assert.deepEqual(revoked, [waitId]);
  store.advance(100);
  await tick(c);
  assert.equal((await a.get(scope)).status, 'CANCELLED');
  assert.deepEqual(revoked, [waitId, waitId]);
  assert.equal(turns.length, 1);
});

/** 续租后的持权者自报异常必须能写 UNKNOWN；续租前旧快照仍不得越过租约写。 */
test('续租成功后无操作的执行异常进入 FAILED，旧租约快照仍被拒', async () => {
  const store = new MemoryRunStore(1000);
  let began!: () => void;
  const beganPromise = new Promise<void>(resolve => { began = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const host = {
    async execute() { began(); await gate; throw new Error('HOST_FAILED'); },
    async register() {}, async revoke() {},
    async verify() { return { accepted: true, result: {} }; },
  } as unknown as HostPort;
  const runtime = new LongTaskRuntime(store, host, { owner: 'A', leaseMs: 30, retryMs: 10, batch: 4, maxTurns: 60 });
  await runtime.start(scope, { requestId: 'renew-fail', scopeRef: 'scope', goal: 'goal', toolSetRef: 'toolset',
    deadlineAt: new Date(await store.now(scope) + 60_000).toISOString() });
  const running = runtime.tick();
  await beganPromise;
  store.advance(10);
  let refreshed = await store.load(scope);
  for (let i = 0; i < 200 && refreshed!.leaseUntil <= 1030; i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
    refreshed = await store.load(scope);
  }
  assert.ok(refreshed!.leaseUntil > 1030, '续租应把租期推进');
  store.advance(20);
  // 续租前快照仍不能写 UNKNOWN（旧扫描快照保护不放宽）。
  assert.equal(await store.save(scope, { ...refreshed!, leaseUntil: 1030 }, moveStatus(refreshed!, 'UNKNOWN')), false);
  release();
  await running;
  const view = await runtime.get(scope);
  assert.equal(view.status, 'FAILED');
  assert.equal(view.errorCode, 'TURN_FAILED');
});

function moveStatus(row: Row, status: Row['status']): Row {
  return { ...row, status, dueAt: 0, revision: row.revision + 1 };
}

test('异常自报 STOPPING 首写 CAS 冲突后重读同一执行权再试成功', async () => {
  const store = new MemoryRunStore(1000);
  let began!: () => void;
  const beganPromise = new Promise<void>(resolve => { began = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const host = {
    async execute() { began(); await gate; throw new Error('HOST_FAILED'); },
    async register() {}, async revoke() {},
    async verify() { return { accepted: true, result: {} }; },
  } as unknown as HostPort;
  const runtime = new LongTaskRuntime(store, host, { owner: 'A', leaseMs: 30, retryMs: 10, batch: 4, maxTurns: 60 });
  await runtime.start(scope, { requestId: 'renew-conflict', scopeRef: 'scope', goal: 'goal', toolSetRef: 'toolset',
    deadlineAt: new Date(await store.now(scope) + 60_000).toISOString() });
  const running = runtime.tick();
  await beganPromise;
  store.advance(10);
  let refreshed = await store.load(scope);
  for (let i = 0; i < 200 && refreshed!.leaseUntil <= 1030; i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
    refreshed = await store.load(scope);
  }
  assert.ok(refreshed!.leaseUntil > 1030);
  store.advance(20);
  const realSave = store.save.bind(store);
  let conflicts = 1;
  store.save = async (target, previous, next, notice) => {
    if (next.status === 'STOPPING' && conflicts > 0) { conflicts--; return false; }
    return realSave(target, previous, next, notice);
  };
  release();
  await running;
  assert.equal(conflicts, 0);
  const view = await runtime.get(scope);
  assert.equal(view.status, 'FAILED');
  assert.equal(view.errorCode, 'TURN_FAILED');
  await runtime.tick();
  assert.equal((await runtime.get(scope)).errorCode, 'TURN_FAILED');
});

test('WAIT 后 continuation.output 带入下一轮并清上一轮瞬时字段', async () => {
  const { a, store, start, turns, subscriptions } = fixture(wait, [task]);
  await start();
  const before = await store.load(scope);
  assert.ok(before);
  const marked = { ...before, revision: before.revision + 1,
    data: { ...before.data, wakeReason: 'STALE', userReply: { answer: 'old' } } };
  assert.ok(await store.save(scope, before, marked));
  await a.tick();
  const waiting = await store.load(scope);
  assert.equal(waiting!.status, 'WAITING');
  assert.equal((waiting!.data.output as Json).action, 'WAIT');
  assert.equal(waiting!.data.wakeReason, undefined);
  assert.equal(waiting!.data.userReply, undefined);
  assert.deepEqual(waiting!.data.processed, []);
  assert.equal(waiting!.data.pending, undefined);
  const spec = subscriptions[0];
  assert.ok(spec && typeof spec.waitId === 'string');
  const wake = await a.wake(scope, notification(spec, await store.now(scope)));
  assert.equal(wake.disposition, 'ACCEPTED');
  await a.tick();
  assert.equal(turns.length, 2);
  const output = turns[1].continuation.output as Json;
  assert.equal(output.action, 'WAIT');
  assert.deepEqual(output.wait, wait.wait);
  assert.deepEqual(output.processedEventIds, []);
});

test('显式 recoveryOf 只校验并关联旧 FAILED 执行，不复制旧状态', async () => {
  const store = new MemoryRunStore();
  const host = {
    async execute() { throw new Error('INVALID_DECISION'); },
    async register() {}, async revoke() {},
    async verify() { return { accepted: true, result: {} }; },
  } as unknown as HostPort;
  const a = new LongTaskRuntime(store, host, { owner: 'A', leaseMs: 5000, retryMs: 100, batch: 4, maxTurns: 60 });
  const deadlineAt = new Date(await store.now(scope) + 60_000).toISOString();
  const oldStart = { requestId: 'recover-old', scopeRef: 'scope-recover', goal: 'goal-recover',
    limits: { maxSteps: 70, maxTurns: 75 },
    toolSetRef: 'toolset-recover', entryRef: 'entry-recover', inputRefs: ['synthetic-canvas-1'], locale: 'en-US', deadlineAt };
  await a.start(scope, oldStart);
  await a.tick();
  assert.equal((await a.get(scope)).status, 'FAILED');
  // 让旧快照带有已处理事件/输出，验证恢复不会复制
  const entries = (store as unknown as { entries: Map<string, { row: Row }> }).entries;
  const oldRow = entries.get(JSON.stringify([scope.providerId, scope.tenantId, scope.runId]))!.row;
  oldRow.data.processed = ['event-old'];
  oldRow.data.output = { action: 'WAIT' };

  const recoveredRunId = createHash('sha256').update(JSON.stringify(
    ['canvas-recovery', scope.providerId, scope.tenantId, scope.runId])).digest('hex').slice(0, 32);
  const nextScope = { ...scope, runId: recoveredRunId };
  const body = { ...oldStart, requestId: 'recover-' + recoveredRunId, recoveryOf: scope.runId };
  await assert.rejects(a.start({ ...scope, runId: 'recovered-bad' }, body), /INVALID_RECOVERY/);
  await assert.rejects(a.start(nextScope, { ...body, requestId: 'recover-wrong' }), /INVALID_RECOVERY/);
  await assert.rejects(a.start(nextScope, { ...body, goal: 'other' }), /INVALID_RECOVERY/);
  await assert.rejects(a.start(nextScope, { ...body, inputRefs: ['999'] }), /INVALID_RECOVERY/);
  await assert.rejects(a.start(nextScope, { ...body, locale: 'zh-CN' }), /INVALID_RECOVERY/);
  await assert.rejects(a.start(nextScope, { ...body, limits: { maxTurns: 99 } }), /INVALID_RECOVERY/);
  await assert.rejects(a.start(nextScope, { ...body, expectedDelivery: { x: 1 } }), /INVALID_RECOVERY/);
  await assert.rejects(a.start(nextScope,
    { ...body, deadlineAt: new Date(Date.parse(deadlineAt) + 1000).toISOString() }), /INVALID_RECOVERY/);
  await assert.rejects(a.start(nextScope, { ...body, recoveryOf: 'missing-old' }), /INVALID_RECOVERY/);
  const view = await a.start(nextScope, body);
  assert.equal(view.runId, nextScope.runId);
  assert.equal(view.sessionId, scope.runId);
  assert.equal(view.status, 'READY');
  const row = await store.load(nextScope);
  assert.equal(row!.claim, 1);
  assert.equal((row!.data.start as Json).recoveryOf, scope.runId);
  assert.deepEqual((row!.data.start as Json).limits, oldStart.limits);
  assert.deepEqual(row!.data.processed, []);
  assert.deepEqual(row!.data.tasks, []);
  assert.deepEqual(row!.data.facts, []);
  assert.equal(row!.data.output, undefined);
  assert.deepEqual(await a.start(nextScope, body), view);
  await assert.rejects(a.start(nextScope, { ...body, goal: 'other' }), /CONFLICT/);
});

/** 仅构造旧版本已持久化的 UNKNOWN；新执行绝不再产生这一状态。 */
async function legacyUnknown(store: MemoryRunStore) {
  const ready = await store.load(scope);
  assert.ok(ready);
  const row = await store.claim(scope, ready.revision, 'legacy', `legacy-${ready.revision}`, 5000);
  assert.ok(row && await store.fence(scope, row));
  assert.ok(await store.save(scope, row, { ...moveStatus(row, 'UNKNOWN'), data: { ...row.data, errorCode: 'TURN_OUTCOME_UNKNOWN' } }));
}

test('UNKNOWN 受控核对恢复绑定 claim/revision，原子转 READY 且并发幂等，旧核对不能重启后续 UNKNOWN', async () => {
  const store = new MemoryRunStore(1000);
  const host = {
    async execute() { throw new Error('HOST_FAILED'); },
    async register() {}, async revoke() {},
    async verify() { return { accepted: true, result: {} }; },
  } as unknown as HostPort;
  const runtime = new LongTaskRuntime(store, host, { owner: 'A', leaseMs: 5000, retryMs: 100, batch: 4, maxTurns: 60 });
  await runtime.start(scope, { requestId: 'reconcile-1', scopeRef: 'scope', goal: 'goal', toolSetRef: 'toolset',
    deadlineAt: new Date(await store.now(scope) + 60_000).toISOString() });
  await legacyUnknown(store);
  const unknown = await runtime.get(scope);
  assert.equal(unknown.status, 'UNKNOWN');
  assert.equal(unknown.errorCode, 'TURN_OUTCOME_UNKNOWN');
  assert.ok(typeof unknown.attemptId === 'string' && unknown.attemptId.length > 0);
  const body = { commandId: 'reconcile-cmd-1', expectedRevision: unknown.revision, attemptId: unknown.attemptId };
  await assert.rejects(runtime.reconcile(scope, { ...body, attemptId: 'another-attempt' }), /CONFLICT/);
  await assert.rejects(runtime.reconcile(scope, { ...body, expectedRevision: Number(unknown.revision) + 1 }), /CONFLICT/);
  await assert.rejects(runtime.reconcile(scope, { commandId: '' }), /INVALID_RECONCILE/);
  await assert.rejects(runtime.reconcile(scope, { ...body, extra: 1 }), /INVALID_RECONCILE/);
  const [one, two] = await Promise.all([runtime.reconcile(scope, body), runtime.reconcile(scope, body)]);
  assert.equal(one.status, 'READY');
  assert.equal(two.status, 'READY');
  assert.equal(one.revision, 4);
  assert.equal(two.revision, 4);
  assert.equal((await runtime.get(scope)).errorCode, undefined);
  assert.equal((await runtime.reconcile(scope, body)).status, 'READY');
  await assert.rejects(runtime.reconcile(scope, { ...body, attemptId: 'other-attempt' }), /CONFLICT/);
  await legacyUnknown(store);
  const unknown2 = await runtime.get(scope);
  assert.equal(unknown2.status, 'UNKNOWN');
  assert.equal(unknown2.errorCode, 'TURN_OUTCOME_UNKNOWN');
  await assert.rejects(runtime.reconcile(scope, body), /CONFLICT/);
  await assert.rejects(runtime.reconcile(scope, { commandId: body.commandId,
    expectedRevision: unknown2.revision, attemptId: unknown2.attemptId }), /CONFLICT/);
  const ready2 = await runtime.reconcile(scope, { commandId: 'reconcile-cmd-2', expectedRevision: unknown2.revision, attemptId: unknown2.attemptId });
  assert.equal(ready2.status, 'READY');
  await legacyUnknown(store);
  const unknown3 = await runtime.get(scope);
  assert.equal(unknown3.status, 'UNKNOWN');
  await assert.rejects(runtime.reconcile(scope, { commandId: 'reconcile-cmd-1',
    expectedRevision: unknown3.revision, attemptId: unknown3.attemptId }), /CONFLICT/);
  assert.equal((await runtime.reconcile(scope, { commandId: 'reconcile-cmd-3',
    expectedRevision: unknown3.revision, attemptId: unknown3.attemptId })).status, 'READY');
});

test('reconcile 只允许未过期 UNKNOWN：READY 拒绝，过期拒绝', async () => {
  const store = new MemoryRunStore(1000);
  const host = {
    async execute() { throw new Error('HOST_FAILED'); },
    async register() {}, async revoke() {},
    async verify() { return { accepted: true, result: {} }; },
  } as unknown as HostPort;
  const runtime = new LongTaskRuntime(store, host, { owner: 'A', leaseMs: 5000, retryMs: 100, batch: 4, maxTurns: 60 });
  await runtime.start(scope, { requestId: 'reconcile-2', scopeRef: 'scope', goal: 'goal', toolSetRef: 'toolset',
    deadlineAt: new Date(await store.now(scope) + 60_000).toISOString() });
  await assert.rejects(runtime.reconcile(scope, { commandId: 'c', expectedRevision: 0, attemptId: 'a' }), /INVALID_RECONCILE/);
  await assert.rejects(runtime.reconcile(scope, { commandId: 'c', expectedRevision: 1, attemptId: 'a' }), /CONFLICT/);
  await legacyUnknown(store);
  const unknown = await runtime.get(scope);
  store.advance(60_000);
  await assert.rejects(runtime.reconcile(scope, { commandId: 'c', expectedRevision: unknown.revision, attemptId: unknown.attemptId }), /CONFLICT/);
});

test('verify 缺 EVIDENCE 时把宿主的 missingEvidence 具体契约回灌下一轮 continuation', async () => {
  const { a, start, host, turns } = fixture({ action: 'COMPLETE', evidence });
  const gap = { requiredOneOf: ['taskIds', 'nodeIds', 'summary'], example: { taskIds: ['task-a'] } };
  let calls = 0;
  host.verify = async () => (++calls === 1
    ? { accepted: false, missingCriteria: ['EVIDENCE'], missingEvidence: gap }
    : { accepted: true, result: evidence });
  await start();
  await a.tick();
  assert.equal((await a.get(scope)).status, 'READY');
  await a.tick();
  assert.equal((await a.get(scope)).status, 'SUCCESS');
  assert.equal(turns.length, 2);
  assert.deepEqual(turns[1].continuation.missingEvidence, gap);
  assert.deepEqual(turns[1].continuation.missingCriteria, ['EVIDENCE']);
});

test('catalog 连接 UNAVAILABLE 走受控延迟 READY 重试（不进入 UNKNOWN），重试后成功', async () => {
  const store = new MemoryRunStore(1000);
  let executes = 0;
  const host = {
    async execute() { executes++; if (executes === 1) throw new Error('CATALOG_UNAVAILABLE');
      return { decision: { action: 'COMPLETE', evidence: { ref: 'asset' }, processedEventIds: [] }, taskIds: [] }; },
    async register() {}, async revoke() {},
    async verify() { return { accepted: true, result: { ok: true } }; },
  } as unknown as HostPort;
  const runtime = new LongTaskRuntime(store, host, { owner: 'A', leaseMs: 5000, retryMs: 100, batch: 4, maxTurns: 60 });
  await runtime.start(scope, { requestId: 'cat-retry', scopeRef: 'scope', goal: 'goal', toolSetRef: 'toolset',
    deadlineAt: new Date(await store.now(scope) + 60_000).toISOString() });
  await runtime.tick();
  let view = await runtime.get(scope);
  assert.equal(view.status, 'READY');
  assert.equal(view.errorCode, undefined);
  await runtime.tick();
  assert.equal(executes, 1);
  store.advance(100);
  await runtime.tick();
  assert.equal(executes, 2);
  assert.equal((await runtime.get(scope)).status, 'SUCCESS');
});

test('catalog 连接 UNAVAILABLE 重试3次仍失败才以 CATALOG_UNAVAILABLE 终止', async () => {
  const store = new MemoryRunStore(1000);
  let executes = 0;
  const host = {
    async execute() { executes++; throw new Error('CATALOG_UNAVAILABLE'); },
    async register() {}, async revoke() {},
    async verify() { return { accepted: true, result: {} }; },
  } as unknown as HostPort;
  const runtime = new LongTaskRuntime(store, host, { owner: 'A', leaseMs: 5000, retryMs: 100, batch: 4, maxTurns: 60 });
  await runtime.start(scope, { requestId: 'cat-exhaust', scopeRef: 'scope', goal: 'goal', toolSetRef: 'toolset',
    deadlineAt: new Date(await store.now(scope) + 60_000).toISOString() });
  for (let i = 0; i < 4; i++) { await runtime.tick(); if (i < 3) store.advance(100); }
  assert.equal(executes, 4);
  const view = await runtime.get(scope);
  assert.equal(view.status, 'FAILED');
  assert.equal(view.errorCode, 'CATALOG_UNAVAILABLE');
});
