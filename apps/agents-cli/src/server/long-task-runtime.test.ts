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
    assert.equal((await b.get(bound)).waitReason, 'TASK_ALL');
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
  assert.equal((await b.get(scope)).waitReason, undefined);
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

test('每轮执行都记录完整 deliveredEventIds（含空数组）', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const { a, b, store, host, start, turns } = fixture(wait, [task]);
  host.register = async (bound, spec) => {
    await b.wake(bound, notification(spec, await store.now(bound)));
  };
  await start();
  await tick(a, 10);
  assert.equal(turns.length, 2);
  const calls = log.mock.calls
    .filter(call => call.arguments[0] === 'LONG_TASK_DELIVERED_EVENT_IDS')
    .map(call => JSON.parse(String(call.arguments[1])) as Json);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(call => call.deliveredEventIds),
    turns.map(turn => turn.continuation.deliveredEventIds));
  assert.deepEqual(calls[0].deliveredEventIds, []);
  assert.equal(calls[0].runId, scope.runId);
  assert.equal(calls[0].attemptId, turns[0].attemptId);
  assert.equal(calls[0].claimVersion, turns[0].claimVersion);
  assert.equal(calls[0].wakeReason, null);
  assert.equal((calls[1].deliveredEventIds as unknown[]).length, 1);
});

test('TIMER 到期前无续轮，到期后两个节点竞争也只执行一次', async () => {
  const { a, b, c, start, store, turns, subscriptions } = fixture({ action: 'WAIT',
    wait: { mode: 'TIMER', timeoutSeconds: 2 } });
  await start();
  await tick(a);
  store.advance(1999);
  await tick(b);
  assert.equal((await c.get(scope)).status, 'WAITING_TIMER');
  assert.equal((await c.get(scope)).waitReason, 'TIMER');
  assert.equal(turns.length, 1);
  store.advance(1);
  await Promise.all([tick(c), tick(b)]);
  assert.equal((await a.get(scope)).status, 'SUCCESS');
  assert.equal(turns.length, 2);
  assert.deepEqual(subscriptions, []);
});

test('状态仅公开等待类别，不泄露订阅、原文或遗留等待', async () => {
  const { a, start, store } = fixture({ ...wait, wait: { ...wait.wait, mode: 'ANY' }, progress: { status: 'private-status' } }, [task]);
  await start();
  await a.tick();
  const view = await a.get(scope);
  assert.equal(view.waitReason, 'TASK_ANY');
  assert.doesNotMatch(JSON.stringify(view), /task-a|private-status|waitId|specDigest/);
  const row = await store.load(scope);
  assert.ok(row && row.status === 'WAITING');
  assert.ok(await store.save(scope, row, { ...row, status: 'CHECKING', revision: row.revision + 1 }));
  assert.equal((await a.get(scope)).waitReason, 'OPERATION_CHECK');
  assert.equal((await a.cancel(scope, { commandId: 'cancel', cancelEpoch: 1, reasonCode: 'USER_CANCEL' })).waitReason, undefined);
});

test('绕过执行器提交 WAIT_USER 也不能创建用户等待、注册订阅或交付', async () => {
  const { a, b, start, store, turns, subscriptions, deliveries } = fixture({ action: 'WAIT_USER', question: '请确认' });
  await start();
  await a.tick();
  const row = await store.load(scope);
  assert.ok(row && row.status === 'FAILED');
  assert.equal(row.data.errorCode, 'INVALID_DECISION');
  assert.equal(row.data.challengeId, undefined);
  assert.equal(row.data.question, undefined);
  await tick(b);
  assert.equal(turns.length, 1);
  assert.deepEqual(subscriptions, []);
  assert.deepEqual(deliveries, []);
});

test('存量用户等待拒绝全部回复，即使挑战与版本匹配也只能封权失败', async () => {
  const { a, b, c, start, store, turns, subscriptions } = fixture(wait);
  await start();
  const initial = await store.load(scope);
  assert.ok(initial);
  const challengeId = 'legacy';
  const revision = initial.revision + 1;
  assert.ok(await store.save(scope, initial, { ...initial, revision, dueAt: 0, status: 'WAITING_USER',
    data: { ...initial.data, challengeId, question: '请确认' } }));
  const reply = { replyId: 'reply', challengeId, expectedRevision: revision, answerRef: 'answer' };
  await assert.rejects(b.reply(scope, { ...reply, challengeId: 'wrong' }));
  await assert.rejects(b.reply(scope, { ...reply, expectedRevision: revision - 1 }));
  await assert.rejects(b.reply(scope, { ...reply, approvalRef: 'self-granted' }));
  await assert.rejects(b.reply({ ...scope, tenantId: 'other' }, reply));
  await assert.rejects(b.reply(scope, reply), /CONFLICT/);
  const before = await store.load(scope);
  const view = await a.get(scope);
  assert.equal(view.revision, revision);
  assert.equal(view.challengeId, undefined);
  assert.equal(view.question, undefined);
  assert.deepEqual(await store.load(scope), before);
  store.advance(initial.deadline - await store.now(scope));
  await tick(c);
  const failed = await a.get(scope);
  assert.equal(failed.status, 'FAILED');
  assert.equal(failed.errorCode, 'INVALID_DECISION');
  assert.deepEqual(turns, []);
  assert.deepEqual(subscriptions, []);
});

test('历史回复已排队也不得重新调用模型或交付', async () => {
  const { a, start, store, turns, deliveries } = fixture(wait);
  await start();
  const initial = await store.load(scope);
  assert.ok(initial);
  assert.ok(await store.save(scope, initial, { ...initial, revision: initial.revision + 1,
    data: { ...initial.data, wakeReason: 'USER_REPLY', userReply: { answerRef: 'legacy' } } }));
  await tick(a);
  assert.equal((await a.get(scope)).errorCode, 'INVALID_DECISION');
  assert.deepEqual(turns, []);
  assert.deepEqual(deliveries, []);
});

test('缺失或伪造取消原因在任务读写和墓碑前一律拒绝', async t => {
  const { a, store } = fixture(wait);
  const access = [t.mock.method(store, 'load'), t.mock.method(store, 'now'), t.mock.method(store, 'create'), t.mock.method(store, 'save')];
  for (const reasonCode of [undefined, null, '', 'SYSTEM', 'user_cancel', 'USER_CANCEL ', ['USER_CANCEL']]) {
    const body = { commandId: 'cancel', cancelEpoch: 1, ...(reasonCode === undefined ? {} : { reasonCode }) };
    await assert.rejects(a.cancel(scope, body), { message: 'INVALID_CANCEL' });
  }
  for (const method of access) assert.equal(method.mock.callCount(), 0);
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

test('决策返回时已截止，使用截止诊断，不把完成决策或旧追踪当成失败原因', async () => {
  for (const errMsg of ['', '  新说明\nhttps://example.org/mock  ']) {
    const { a, start, store, host, deliveries } = fixture({ action: 'COMPLETE', evidence, errMsg });
    const execute = host.execute;
    const sealed: (string | undefined)[] = [];
    host.seal = async (_scope, _reason, text) => { sealed.push(text); };
    host.execute = async input => {
      await input.track?.({ trace: { phase: 'MODEL', taskIds: [] }, operations: [], errMsg: '较早说明' });
      store.advance(120_000);
      return execute(input);
    };
    await start();
    await a.tick();
    assert.equal((await a.get(scope)).errorCode, 'DEADLINE');
    assert.deepEqual(deliveries, []);
    assert.deepEqual(sealed, [(await store.load(scope))?.data.errMsg]);
    assert.match(sealed[0]!, /^CLI:(?!CLI:).*(任务截止时间|执行租约已到期)/u);
    assert.doesNotMatch(sealed[0]!, /较早说明|新说明|跨节点|https/u);
  }
});

test('执行中被其他节点按截止或失租停止时不把追踪原文或空串当成失败说明', async () => {
  for (const [elapsed, code, errMsg] of [[5001, 'LEASE_EXPIRED', ''], [120_000, 'DEADLINE', '  跨节点\n原文  ']] as const) {
    const { a, b, start, store, host } = fixture(wait);
    const sealed: (string | undefined)[] = [];
    host.seal = async (_scope, _reason, text) => { sealed.push(text); };
    host.execute = async input => {
      await input.track?.({ trace: { phase: 'MODEL', taskIds: [] }, operations: [], errMsg });
      store.advance(elapsed);
      await b.tick();
      return { decision: { action: 'COMPLETE', evidence }, taskIds: [] };
    };
    await start();
    await a.tick();
    assert.equal((await a.get(scope)).errorCode, code);
    assert.deepEqual(sealed, [(await store.load(scope))?.data.errMsg]);
    assert.match(sealed[0]!, /^CLI:(?!CLI:).*(任务截止时间|执行租约已到期)/u);
    assert.doesNotMatch(sealed[0]!, /较早说明|新说明|跨节点|https/u);
  }
});

test('跨轮非定时等待注册保留最新原文，截止时只封存本次诊断', async () => {
  for (const errMsg of ['', 'Agent:  新说明\nhttps://example.org/mock?token=mock-only  ', undefined]) {
    const { a, b, start, store, host } = fixture({ action: 'WAIT', errMsg: 'Agent:旧说明',
      wait: { mode: 'TIMER', timeoutSeconds: 2 } });
    await start();
    await tick(a);
    assert.equal((await store.load(scope))?.data.errMsg, 'Agent:旧说明');
    const sealed: (string | undefined)[] = [];
    host.seal = async (_scope, _reason, text) => { sealed.push(text); };
    host.execute = async () => ({ decision: { ...wait, errMsg }, taskIds: [task] });
    store.advance(2000);
    await tick(b);
    assert.equal((await b.get(scope)).status, 'WAITING');
    const expected = errMsg ?? 'Agent:旧说明';
    assert.equal((await store.load(scope))?.data.errMsg, expected);
    store.advance(120_000);
    await tick(a);
    assert.equal((await a.get(scope)).errorCode, 'DEADLINE');
    assert.match(sealed[0]!, /^CLI:(?!CLI:).*任务截止时间.*等待任务通知.*task-a/u);
    assert.doesNotMatch(sealed[0]!, /旧说明|新说明|token/u);
  }
});

test('成功 COMPLETE 的 errMsg 原样保存在 CLI 运行状态，不在验收时丢失', async () => {
  const raw = 'Agent:  成功交付，工具 gycanvas_split_storyboard_freeform_v2，地址 https://example.org/a.png\n第二行 ';
  const { a, start, store } = fixture({ ...{ action: 'COMPLETE', evidence }, errMsg: raw });
  await start();
  await a.tick();
  await tick(a);
  assert.equal((await a.get(scope)).status, 'SUCCESS');
  const row = await store.load(scope);
  assert.equal(row?.data.errMsg, raw);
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
  const { a, b, c, start, turns, store } = fixture(wait, [task]);
  assert.equal((await b.cancel(scope, cancelCommand)).status, 'CANCELLED');
  assert.equal((await store.load(scope))?.data.errMsg, 'CLI:用户取消');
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

/** 恢复编号固定绑定原租户和执行，重投不得分叉。 */
const recoveredRunId = createHash('sha256').update(JSON.stringify(
  ['canvas-recovery', scope.providerId, scope.tenantId, scope.runId])).digest('hex').slice(0, 32);
const nextScope = { ...scope, runId: recoveredRunId };

test('批中中断保留最近安全计划，跨节点核对原操作后只续轮一次', async () => {
  const { a, b, c, host, start, store, turns } = fixture(wait);
  const latest = { plan: ['检查结果'], todo: ['验收'] };
  const operation = { operationId: 'op', callId: 'call', tool: 'tool', taskIds: [task] };
  const receipt = { operationId: operation.operationId, status: 'CONFIRMED', tasks: [{ taskId: task, status: 'SUCCESS' }] };
  const execute = host.execute;
  host.execute = async input => {
    const result = await execute(input);
    if (turns.length > 1) return result;
    const trace = { phase: 'MODEL' as const, taskIds: [] };
    await input.track?.({ trace, operations: [] }, { plan: ['旧计划'] });
    await input.track?.({ trace, operations: [] }, { ...latest, private: 'hidden' });
    await input.track?.({ trace: { ...operation, phase: 'TOOL_DISPATCH' }, operations: [operation] });
    throw new Error('TURN_FAILED');
  };
  host.inspect = async (_scope, body) => {
    assert.deepEqual(body.operations, [operation]);
    return { operations: [receipt] };
  };
  await start();
  await a.tick();
  const interrupted = await store.load(scope);
  assert.equal(interrupted?.status, 'CHECKING');
  assert.deepEqual(interrupted?.data.safeProgress, latest);
  await b.tick();
  assert.equal(turns.length, 1);
  await Promise.all([tick(b), tick(c)]);
  assert.equal(turns.length, 2);
  assert.deepEqual(turns[1].continuation.progress, latest);
  assert.deepEqual(turns[1].continuation.checkedOperations, [receipt]);
  assert.equal((await a.get(scope)).status, 'SUCCESS');
});

test('批中失租后从共享检查点恢复计划，不重跑原轮', async () => {
  const { a, b, c, host, start, store, turns } = fixture(wait);
  const plan = { plan: ['核对回执'], todo: ['验收'] };
  const execute = host.execute;
  host.execute = async input => {
    const result = await execute(input);
    if (turns.length === 1) {
      await input.track?.({ trace: { phase: 'MODEL', taskIds: [] }, operations: [] }, plan);
      store.advance(5001);
      await b.tick();
    }
    return result;
  };
  await start();
  await a.tick();
  const old = await store.load(scope);
  assert.ok(old && old.status === 'FAILED');
  assert.deepEqual(old.data.safeProgress, plan);
  await b.start(nextScope, { ...old.data.start as Json, recoveryOf: scope.runId, requestId: 'recover-' + recoveredRunId });
  await tick(c);
  assert.equal(turns.length, 2);
  assert.deepEqual(turns[1].continuation.progress, plan);
  assert.equal(turns[1].claimVersion, old.claim + 1);
});

test('FAILED/DEADLINE 到期后可换未来截止，跨节点重投只按原会话和剩余轮次执行一次', async () => {
  const { a, b, c, store, turns, deliveries } = fixture({ action: 'WAIT', wait: { mode: 'TIMER', timeoutSeconds: 120 } });
  const duration = 60_000;
  const original = { requestId: 'old', scopeRef: 'scope', goal: 'goal', toolSetRef: 'tools',
    inputRefs: ['input'], locale: 'en-US', limits: { maxSteps: 70, maxTurns: 75 },
    deadlineAt: new Date(await store.now(scope) + duration).toISOString() };
  await a.start(scope, original);
  await a.tick();
  assert.equal((await a.get(scope)).status, 'WAITING_TIMER');
  store.advance(duration);
  await tick(b);
  const old = await store.load(scope);
  assert.ok(old && old.status === 'FAILED' && old.data.errorCode === 'DEADLINE');
  assert.equal(old.claim, 1);
  const body = { ...original, recoveryOf: scope.runId, requestId: 'recover-' + recoveredRunId,
    deadlineAt: new Date(old.deadline + duration).toISOString() };
  await assert.rejects(b.start(nextScope, { ...body, deadlineAt: original.deadlineAt }), /INVALID_DEADLINE/);
  await assert.rejects(b.start(nextScope, { ...body, scopeRef: 'other' }), /INVALID_RECOVERY/);
  await assert.rejects(b.start(nextScope, { ...body, limits: { ...original.limits, maxTurns: 76 } }), /INVALID_RECOVERY/);
  assert.equal(await store.load(nextScope), null);

  const [first, duplicate] = await Promise.all([b.start(nextScope, body), c.start(nextScope, body)]);
  assert.deepEqual(duplicate, first);
  assert.equal(first.status, 'READY');
  assert.equal(first.claim, old.claim);
  assert.equal(first.sessionId, old.data.sessionId);
  await assert.rejects(a.start(nextScope, { ...body, deadlineAt: new Date(old.deadline + duration + 1).toISOString() }), /CONFLICT/);
  await Promise.all([tick(a), tick(c)]);
  assert.equal((await b.start(nextScope, body)).status, 'SUCCESS');
  await tick(b);
  assert.equal(turns.length, 2);
  assert.deepEqual(turns[1].scope, nextScope);
  assert.deepEqual(turns[1].start, body);
  assert.equal(turns[1].sessionId, turns[0].sessionId);
  assert.equal(turns[1].claimVersion, old.claim + 1);
  assert.equal(turns[1].deadlineAt, body.deadlineAt);
  // 并发节点可重复核验，但只能对应同一个交付号。
  assert.equal(new Set(deliveries.map(item => item.id)).size, 1);
  assert.deepEqual(await store.load(scope), old);
});

test('旧 DEADLINE 未到期、其他 FAILED 已到期均不得延长截止', async () => {
  for (const code of ['DEADLINE', 'INVALID_DECISION']) {
    const { a, b, host, store, start } = fixture(wait);
    host.execute = async () => { throw new Error(code); };
    await start();
    await tick(a);
    const old = await store.load(scope);
    assert.ok(old && old.status === 'FAILED' && old.data.errorCode === code);
    if (code !== 'DEADLINE') store.advance(old.deadline - await store.now(scope));
    const body = { ...old.data.start as Json, requestId: 'recover-' + recoveredRunId, recoveryOf: scope.runId,
      deadlineAt: new Date(old.deadline + 60_000).toISOString() };
    await assert.rejects(b.start(nextScope, body), /INVALID_RECOVERY/);
    assert.equal(await store.load(nextScope), null);
  }
});

test('FAILED/DEADLINE 已过期但封权未决，拒绝续期且不创建后继', async () => {
  const { a, b, store, host, start } = fixture({ action: 'WAIT', wait: { mode: 'TIMER', timeoutSeconds: 120 } });
  host.seal = async () => { throw new Error('UNAVAILABLE'); };
  await start();
  await a.tick();
  const waiting = await store.load(scope);
  assert.ok(waiting && waiting.status === 'WAITING_TIMER');
  store.advance(waiting.deadline - await store.now(scope));
  await a.tick();
  const old = await store.load(scope);
  assert.ok(old && old.status === 'FAILED' && old.data.errorCode === 'DEADLINE');
  assert.equal(old.data.sealPending, true);
  const body = { ...old.data.start as Json, requestId: 'recover-' + recoveredRunId, recoveryOf: scope.runId,
    deadlineAt: new Date(old.deadline + 60_000).toISOString() };
  await assert.rejects(b.start(nextScope, body), /INVALID_RECOVERY/);
  assert.equal(await store.load(nextScope), null);
  assert.deepEqual(await store.load(scope), old);
});

test('仅本次执行器确认的纠偏可终止为 AGENT_FAILED，模型伪造或跨轮复用一律拒绝', async () => {
  for (const proof of ['missing', 'stale', 'current']) {
    const { host, a, start, deliveries, subscriptions } = fixture({});
    host.execute = async input => ({
      decision: { action: 'FAIL', reason: 'blocked', failRetryAttemptId: input.attemptId,
        failReview: { blocker: 'AUTHORIZATION', evidence: '不可写' } },
      taskIds: [],
      ...(proof === 'missing' ? {} : { failRetryAttemptId: proof === 'current' ? input.attemptId : 'old-attempt' }),
    });
    await start();
    await tick(a);
    const view = await a.get(scope);
    assert.equal(view.status, 'FAILED');
    assert.equal(view.errorCode, proof === 'current' ? 'AGENT_FAILED' : 'INVALID_DECISION');
    assert.deepEqual(deliveries, []);
    assert.deepEqual(subscriptions, []);
  }
});

test('积分不足 blocker 已采纳时以 CREDIT_INSUFFICIENT 专用码停止', async () => {
  const { host, a, start } = fixture({});
  host.execute = async input => ({
    decision: { action: 'FAIL', reason: '积分不足无法提交该镜', failRetryAttemptId: input.attemptId,
      failReview: { blocker: 'CREDIT_INSUFFICIENT', source: 'REJECTED' } },
    taskIds: [], failRetryAttemptId: input.attemptId,
  });
  await start();
  await tick(a);
  const view = await a.get(scope);
  assert.equal(view.status, 'FAILED');
  assert.equal(view.errorCode, 'CREDIT_INSUFFICIENT');
});

test('跨执行只接续已脱敏计划，保留累计轮次，不继承旧授权或已消费事实', async () => {
  const { a, b, start, store, host, subscriptions, turns } = fixture(wait, [task]);
  const plan = ['核对任务'], todo = ['核对结果'];
  const execute = host.execute;
  host.execute = async input => {
    const result = await execute(input);
    if (turns.length === 1) return { ...result, safeProgress: { plan, todo, authorization: 'private' } };
    if (turns.length === 2) return { taskIds: [], failRetryAttemptId: input.attemptId, safeProgress: { status: '已核对', todo: [] },
      decision: { action: 'FAIL', reason: 'blocked', progress: { status: 'private-status' }, processedEventIds: input.continuation.deliveredEventIds } };
    return result;
  };
  await start();
  await a.tick();
  await b.wake(scope, notification(subscriptions[0], await store.now(scope)));
  await b.tick();
  const old = await store.load(scope);
  assert.ok(old && old.status === 'FAILED' && old.claim === 2);
  assert.equal(old.data.errorCode, 'AGENT_FAILED');
  assert.deepEqual(old.data.processed, ['1']);
  await a.start(nextScope, { ...old.data.start as Json, recoveryOf: scope.runId, requestId: 'recover-' + recoveredRunId });
  const next = await store.load(nextScope);
  assert.ok(next);
  assert.deepEqual(next.data.receipts, []);
  assert.deepEqual(next.data.processed, []);
  await b.tick();
  assert.equal(turns[2].claimVersion, old.claim + 1);
  const continuation = turns[2].continuation;
  assert.deepEqual(continuation.progress, { plan, status: '已核对', todo: [] });
  assert.deepEqual(continuation.events, []);
  assert.deepEqual(continuation.taskIds, []);
  assert.equal(continuation.output, undefined);
  assert.equal(continuation.checkedOperations, undefined);
  assert.deepEqual(await store.load(scope), old);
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
  oldRow.data.progress = { plan: ['private-plan'], todo: ['private-todo'] };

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
  assert.equal(row!.data.progress, undefined);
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
