import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LongTaskRuntime } from './long-task-runtime.js';
import { MemoryRunStore } from './long-task-test-store.js';
import { createLongTaskHost } from './long-task-service.js';
import { hostTransport } from './long-task-http.js';
import { CommittedDelivery, outcome, stopId, type Outcome } from './long-task-stop.js';
import type { HostPort } from './long-task-types.js';

const scope = { providerId: 'p', tenantId: 't', runId: 'r' };
const args = { goal: '用户机密', scopeRef: 's', toolSetRef: 'tools', requestId: 'id', deadlineAt: '2031-01-01T00:00:00Z' };

function fixture(message: string) {
  const store = new MemoryRunStore();
  const stops: string[] = [];
  const unknowns: Outcome[] = [];
  const host: HostPort = {
    async execute() { throw new Error(message); },
    async register() { assert.fail(); }, async revoke() { assert.fail(); }, async verify() { assert.fail(); },
    async seal(_scope, reason) { stops.push(reason); },
    async outcome(_scope, event) { unknowns.push(event); },
  };
  const worker = (owner: string) => new LongTaskRuntime(store, host, { owner, retryMs: 10, leaseMs: 5000, batch: 2 });
  return { store, stops, unknowns, host, a: worker('A'), b: worker('B') };
}

test('模型通信失败在封权前写入真实现场，补发不改写、不暴露工具名和凭据', async () => {
  const { a, b, store, host, unknowns } = fixture('MODEL_UNAVAILABLE');
  const messages: (string | undefined)[] = [];
  host.execute = async input => {
    await input.track!({ trace: { phase: 'MODEL', tool: 'gycanvas_private', taskIds: ['42', 'token=private', 'gycanvas_private'] },
      modelNumber: 3, toolNumber: 2, modelHttpStatus: 503, operations: [], errMsg: '较早说明' },
      { status: '已收到任务回执', plan: ['私密计划'] });
    throw new Error('MODEL_UNAVAILABLE');
  };
  host.seal = async (_, _code, text) => {
    messages.push(text);
    if (messages.length === 1) throw new Error('UNAVAILABLE');
  };
  await a.start(scope, args);
  await a.tick();
  const saved = (await store.load(scope))?.data.errMsg;
  assert.match(String(saved), /^CLI:(?!CLI:).*模型回复.*模型交互.*503.*请求序号：3.*操作序号：2.*任务号：42.*已收到任务回执/u);
  assert.doesNotMatch(String(saved), /较早说明|私密计划|gycanvas|private|token/u);
  store.advance(10);
  await b.tick();
  await b.flushOutcomes();
  assert.deepEqual(messages, [saved, saved]);
  assert.equal(unknowns[0].errMsg, saved);
});

test('模型通信额度耗尽后按 MODEL_UNAVAILABLE 封权，保留最后故障和实际重试次数', async () => {
  for (const [failure, reason] of [
    [{ modelHttpStatus: 502 }, '模型服务响应码：502'],
    [{ modelRequestFailure: 'TIMEOUT' }, '模型请求超时'],
    [{ modelRequestFailure: 'DISCONNECTED', modelBodyFailure: true }, '模型响应正文连接断开'],
    [{ modelRequestFailure: 'TIMEOUT', modelBodyFailure: true }, '模型响应正文读取超时'],
  ] as const) {
    const { a, b, host, unknowns, stops } = fixture('unused');
    host.execute = async input => {
      await input.track!({ trace: { phase: 'MODEL', taskIds: [] }, operations: [], modelTransportRetries: 2, ...failure });
      throw new Error('MODEL_UNAVAILABLE');
    };
    await a.start(scope, args);
    await a.tick();
    await b.tick();
    await b.flushOutcomes();
    assert.equal((await a.get(scope)).status, 'FAILED');
    assert.deepEqual(stops, ['MODEL_UNAVAILABLE']);
    assert.equal(unknowns[0].errorCode, 'MODEL_UNAVAILABLE');
    assert.ok(unknowns[0].errMsg?.includes(reason));
    assert.match(unknowns[0].errMsg!, /本轮模型通信已重试 2 次/u);
  }
});

test('模型请求异常仍归入 TURN_FAILED，封权和补发仅展示受控原因', async () => {
  for (const [modelRequestFailure, reason] of [
    ['TIMEOUT', '模型请求超时'], ['DISCONNECTED', '模型连接断开'], ['NO_RESPONSE', '模型请求未收到响应'],
  ] as const) {
    const { a, b, host, unknowns } = fixture('unused');
    host.execute = async input => {
      await input.track!({ trace: { phase: 'MODEL', taskIds: [] }, operations: [], modelRequestFailure });
      throw new Error('model-token');
    };
    let sealed: string | undefined;
    host.seal = async (_, _code, text) => { sealed = text; };
    await a.start(scope, args);
    await a.tick();
    await b.flushOutcomes();
    assert.equal(unknowns[0].errorCode, 'TURN_FAILED');
    assert.equal(unknowns[0].errMsg, sealed);
    assert.match(sealed!, /^CLI:(?!CLI:)/u);
    assert.ok(sealed!.includes(reason));
    assert.doesNotMatch(JSON.stringify(unknowns), /model-token|modelRequestFailure/u);
  }
});

test('当前已采纳失败和复核耗尽保留原文，空白说明生成诊断', async () => {
  for (const review of [true, false]) for (const errMsg of ['Agent:  真实说明\n第二行  ', 'Agent:CLI:模型说明', '  ']) {
    const { a, host, unknowns } = fixture('unused');
    host.execute = async input => {
      if (review) {
        await input.track!({ trace: { phase: 'MODEL', taskIds: [] }, operations: [], errMsg });
        throw new Error('FAIL_REVIEW_INVALID');
      }
      return { decision: { action: 'FAIL', errMsg, processedEventIds: [] }, taskIds: [], failRetryAttemptId: input.attemptId };
    };
    await a.start(scope, args);
    await a.tick();
    await a.flushOutcomes();
    if (errMsg.trim()) assert.equal(unknowns[0].errMsg, errMsg);
    else assert.match(unknowns[0].errMsg!, review ? /^CLI:(?!CLI:).*失败复核/u : /^CLI:(?!CLI:).*失败决策/u);
  }
});

test('取消和截止抢占复审时不外发旧诊断，不修改原追踪', async () => {
  const { a, store } = fixture("DEADLINE");
  await a.start(scope, args);
  const row = await store.load(scope);
  assert.ok(row);
  const trace = { phase: 'MODEL', taskIds: [], reviewIssue: 'MISSING_FIELDS' };
  row.data.trace = { ...trace, reviewIssue: '非法历史正文', reviewDetail: 'MISSING_REVIEW' };
  assert.deepEqual(outcome(scope, row, 'FAIL_REVIEW_INVALID', 1).trace, { phase: 'MODEL', taskIds: [] });
  const unsafe = { ...trace, reviewIssue: 'UNSAFE_CONTENT', reviewDetail: 'UNSAFE_REASON' };
  for (const invalid of [{ reviewField: 'gap', reviewRule: 'LINK' }, { reviewField: 'reason', reviewRule: '任意正文' }, { reviewRule: 'EMPTY' }]) {
    row.data.trace = { ...unsafe, ...invalid };
    assert.deepEqual(outcome(scope, row, 'FAIL_REVIEW_INVALID', 1).trace, unsafe);
  }
  row.data.trace = { ...trace, reviewDetail: 'MISSING_REVIEW' };
  for (const reason of ['CANCELLED', 'DEADLINE', 'SESSION_EVENT_FAILED']) {
    assert.deepEqual(outcome(scope, row, reason, 1).trace, { phase: 'MODEL', taskIds: [] });
  }
  assert.deepEqual(outcome(scope, row, 'FAIL_REVIEW_INVALID', 1).trace, { ...trace, reviewDetail: 'MISSING_REVIEW' });
  for (const reviewDetail of [undefined, 'UNSAFE_REASON', 'FIRST_FAIL', 'constructor', '用户机密', ['MISSING_REVIEW']]) {
    row.data.trace = { ...trace, reviewDetail };
    assert.deepEqual(outcome(scope, row, 'FAIL_REVIEW_INVALID', 1).trace, trace);
  }
});

test('复核耗尽被取消或其他错误抢占时，停止重试快照、状态查询和回调一致', async () => {
  for (const reason of ['CANCELLED', 'SESSION_EVENT_FAILED', 'FAIL_REVIEW_INVALID']) {
    const { a, store, host, unknowns } = fixture(reason);
    const trace = { phase: 'MODEL' as const, taskIds: [] };
    const review = { ...trace, reviewIssue: 'MISSING_FIELDS', reviewDetail: 'MISSING_REVIEW',
      reviewContext: { step: 2, tool: 'gycanvas_free_task_get', status: 'SUCCESS', nodeId: '112', taskId: '42' },
      reviewContextSource: 'LAST_RECEIPT' } as const;
    const expected = reason === 'FAIL_REVIEW_INVALID' ? review : trace;
    host.execute = async input => {
      await input.track!({ trace: review, operations: [] });
      if (reason === 'CANCELLED') await a.cancel(scope, { commandId: 'cancel', cancelEpoch: 1, reasonCode: 'USER_CANCEL' });
      throw new Error(reason);
    };
    host.seal = async () => { throw new Error('UNAVAILABLE'); };
    await a.start(scope, args);
    await a.tick();
    assert.equal((await a.get(scope)).status, 'STOPPING');
    assert.deepEqual((await store.load(scope))?.data.trace, expected);
    assert.deepEqual((await a.get(scope)).trace, expected);
    host.seal = async () => {};
    store.advance(10);
    await a.tick();
    await a.flushOutcomes();
    assert.equal((await a.get(scope)).status, reason === 'CANCELLED' ? 'CANCELLED' : 'FAILED');
    assert.deepEqual((await a.get(scope)).trace, expected);
    assert.deepEqual(unknowns[0].trace, expected);
  }
});

test('所有明确框架停止码归入 FAILED，取消和未决结果不混入', async () => {
  for (const reason of [
    'STEP_LIMIT', 'TURN_LIMIT', 'DEADLINE', 'MODEL_INPUT_LIMIT',
    'INVALID_MODEL_BUDGET', 'INVALID_LIMITS', 'TOOL_LIMIT', 'TOOL_DENIED',
    'INVALID_TOOL_ARGS', 'INVALID_TOOL_CALL', 'INVALID_TURN', 'INVALID_GRANT',
    'INVALID_CATALOG', 'INVALID_TOOL', 'INVALID_DECISION', 'INVALID_CONFIRMATION', 'FAIL_REVIEW_INVALID',
    'INVALID_WAIT', 'INVALID_TIMER', 'INVALID_ENVELOPE', 'INVALID_COMPLETION',
    'RESPONSE_LIMIT', 'TRUNCATED', 'CONTENT_FILTER', 'MODEL_UNAVAILABLE', 'CREDIT_INSUFFICIENT',
  ]) {
    const { a, stops, unknowns } = fixture(reason);
    await a.start(scope, args);
    await a.tick();
    const view = await a.get(scope);
    assert.equal(view.status, 'FAILED', reason);
    assert.equal(view.errorCode, reason);
    assert.equal(stops.length, 1);
    assert.equal(stops[0], reason);
    await a.flushOutcomes();
    assert.equal(unknowns.length, 1);
    assert.equal(unknowns[0].attemptId, view.attemptId);
    assert.equal(unknowns[0].claimVersion, 1);
    assert.equal(unknowns[0].status, 'FAILED');
    assert.equal(unknowns[0].errorCode, reason);
  }
});

test('STEP_LIMIT 封权断连后跨实例重投，时间、身份、原因固定且不再执行工具', async () => {
  const { a, b, stops, host, store, unknowns } = fixture('STEP_LIMIT');
  const original = host.seal!;
  host.seal = async (...params) => {
    await original(...params);
    if (stops.length === 1) throw new Error('UNAVAILABLE');
  };
  await a.start(scope, args);
  await a.tick();
  assert.equal((await a.get(scope)).status, 'STOPPING');
  await b.flushOutcomes();
  assert.equal(unknowns.length, 0);
  assert.equal((await a.get(scope)).errorCode, 'STEP_LIMIT');
  const at = await store.now(scope);
  store.advance(10);
  await b.tick();
  assert.equal(stops.length, 2);
  assert.deepEqual(stops[1], stops[0]);
  await b.flushOutcomes();
  assert.equal(unknowns[0].at, at);
  assert.equal((await a.get(scope)).status, 'FAILED');
  assert.equal((await a.get(scope)).errorCode, 'STEP_LIMIT');
  assert.equal((await a.get(scope)).claim, 1);
});

test('无来源的取消快照与待发事件不能凭文案封权或报送', async t => {
  const { a, store, stops, unknowns } = fixture('unused');
  await a.start(scope, args);
  const row = (await store.load(scope))!;
  const at = await store.now(scope);
  const event: Outcome = { sessionId: 'r', runId: 'r', attemptId: null, claimVersion: 0, at,
    eventId: stopId(scope, 'CANCELLED'), status: 'CANCELLED', errorCode: null, errMsg: 'CLI:用户取消', sealPending: true };
  assert.ok(await store.save(scope, row, { ...row, revision: row.revision + 1, status: 'STOPPING', dueAt: at,
    data: { ...row.data, stopReason: event.status, errMsg: event.errMsg } }, event));
  t.mock.method(console, 'error', () => undefined);
  await assert.rejects(a.tick(), /LONG_TASK_TICK_FAILED/);
  await assert.rejects(a.flushOutcomes(), /INVALID_CANCEL/);
  assert.deepEqual(stops, []);
  assert.deepEqual(unknowns, []);
  assert.equal((await store.load(scope))?.status, 'STOPPING');
});

test('用户取消抢占旧轮次说明，封权及跨实例补发保持同一来源', async () => {
  const { a, b, store, host, unknowns } = fixture('unused');
  const messages: (string | undefined)[] = [];
  host.execute = async input => {
    await input.track!({ trace: { phase: 'MODEL', taskIds: [] }, operations: [], errMsg: 'Agent:旧说明' });
    await b.cancel(scope, { commandId: 'cancel', cancelEpoch: 1, reasonCode: 'USER_CANCEL' });
    throw new Error('CANCELLED');
  };
  host.seal = async (_, code, text, cancelReason) => {
    assert.equal(code, 'CANCELLED');
    assert.equal(cancelReason, 'USER_CANCEL');
    messages.push(text);
    if (messages.length <= 3) throw new Error('UNAVAILABLE');
  };
  await a.start(scope, args);
  await a.tick();
  assert.equal((await store.load(scope))?.data.errMsg, 'CLI:用户取消');
  for (const worker of [b, a]) { store.advance(10); await worker.tick(); }
  await b.flushOutcomes();
  assert.deepEqual(messages, Array(4).fill('CLI:用户取消'));
  assert.equal(unknowns[0].errMsg, 'CLI:用户取消');
  assert.equal(unknowns[0].errorCode, null);
  assert.equal((await a.get(scope)).status, 'CANCELLED');
});

test('从未领取的任务也有准确截止或取消日志，允许空轮次且取消不标失败', async () => {
  for (const cancelled of [true, false]) {
    const { a, stops, store, unknowns } = fixture('unused');
    const deadline = await store.now(scope) + 100;
    await a.start(scope, { ...args, deadlineAt: new Date(deadline).toISOString() });
    if (cancelled) await a.cancel(scope, { commandId: 'cancel', cancelEpoch: 1, reasonCode: 'USER_CANCEL' });
    else store.advance(100);
    await a.tick();
    assert.equal((await a.get(scope)).status, cancelled ? 'CANCELLED' : 'FAILED');
    await a.flushOutcomes();
    const reason = cancelled ? 'CANCELLED' : 'DEADLINE';
    assert.deepEqual(stops, [reason]);
    assert.deepEqual(unknowns, [{
      status: cancelled ? 'CANCELLED' : 'FAILED', errorCode: cancelled ? null : reason,
      sessionId: 'r', runId: 'r', attemptId: null, claimVersion: 0, at: await store.now(scope),
      ...(cancelled ? { cancelReason: 'USER_CANCEL' } : {}),
      errMsg: cancelled ? 'CLI:用户取消' : 'CLI:已到任务截止时间，系统停止执行；阶段：等待执行。',
      eventId: stopId(scope, reason),
      trace: { phase: 'RUNTIME', module: 'runtime', method: 'advance', taskIds: [] },
    }]);
  }
});

test('失败日志跨实例补发不污染状态版本，不重派操作', async () => {
  const { a, b, stops, store, host, unknowns } = fixture('PRIVATE_TOKEN');
  const report = host.outcome!;
  host.outcome = async (...params) => {
    await report(...params);
    if (unknowns.length === 1) throw new Error('SECRET');
  };
  await a.start(scope, args);
  await a.tick();
  const view = await a.get(scope);
  assert.equal(view.status, 'FAILED');
  await a.flushOutcomes();
  assert.equal(view.errorCode, 'TURN_FAILED');
  assert.equal(unknowns.length, 1);
  assert.doesNotMatch(JSON.stringify(unknowns), /PRIVATE_TOKEN|SECRET|用户机密/);
  assert.equal(unknowns[0].eventId, stopId(scope, 'TURN_FAILED'));
  const after = await a.get(scope);
  store.advance(10);
  await Promise.all([a.flushOutcomes(), b.flushOutcomes()]);
  assert.deepEqual(unknowns, [unknowns[0], unknowns[0]]);
  assert.deepEqual(await a.get(scope), after);
  store.advance(10);
  await a.flushOutcomes();
  assert.equal(unknowns.length, 2);
  assert.deepEqual(stops, ['TURN_FAILED']);
});

test('失租后不再执行：独立上报 LEASE_EXPIRED', async () => {
  const { a, store, unknowns, stops } = fixture('unused');
  await a.start(scope, args);
  const claimed = await store.claim(scope, 1, 'worker', 'attempt', 10);
  assert.ok(claimed && await store.fence(scope, claimed));
  store.advance(10);
  await a.tick();
  await a.flushOutcomes();
  assert.equal((await a.get(scope)).status, 'FAILED');
  assert.equal(unknowns[0].errorCode, 'LEASE_EXPIRED');
  assert.deepEqual(stops, ['LEASE_EXPIRED']);
});

test('核账到期明确系统停止，保留等待超时和查账失败的专项码', async () => {
  for (const lookupFailed of [false, true]) {
    const { a, b, store, host, unknowns } = fixture('unused');
    const op = { operationId: 'a'.repeat(64), tool: 'submit', callId: 'first', taskIds: ['101'] };
    host.execute = async input => {
      await input.track!({ trace: { phase: 'MODEL', taskIds: [] }, operations: [op], errMsg: 'Agent:旧说明' });
      throw new Error('UNAVAILABLE');
    };
    host.inspect = async () => {
      if (lookupFailed) throw new Error('UNAVAILABLE');
      return { operations: [{ operationId: op.operationId, status: 'CONFIRMED', tasks: [{ taskId: '101', status: 'RUNNING' }] }] };
    };
    await a.start(scope, { ...args, deadlineAt: new Date(await store.now(scope) + 100).toISOString() });
    await a.tick(); await b.tick();
    store.advance(100);
    await a.tick(); await b.flushOutcomes();
    assert.equal(unknowns[0].errorCode, lookupFailed ? 'TASK_LOOKUP_FAILED' : 'TASK_WAIT_TIMEOUT');
    assert.match(unknowns[0].errMsg!, /^CLI:已到任务截止时间，系统停止执行；.*阶段：核对操作结果/u);
    assert.doesNotMatch(unknowns[0].errMsg!, /旧说明/u);
  }
});

test('查账成功后模型故障显示原始阶段而不是查账阶段', async () => {
  const { a, b, host, unknowns } = fixture('unused');
  const op = { operationId: 'a'.repeat(64), tool: 'submit', callId: 'first', taskIds: ['101'] };
  host.execute = async input => {
    await input.track!({ trace: { phase: 'MODEL', taskIds: [] }, operations: [op], modelHttpStatus: 503 });
    throw new Error('MODEL_UNAVAILABLE');
  };
  host.inspect = async () => ({ operations: [{ operationId: op.operationId, status: 'CONFIRMED',
    tasks: [{ taskId: '101', status: 'SUCCESS' }] }] });
  await a.start(scope, args);
  await a.tick(); await b.tick(); await b.flushOutcomes();
  assert.match(unknowns[0].errMsg!, /^CLI:(?!CLI:).*阶段：模型交互.*503.*任务号：101/u);
});

test('查账等待后仍使用本轮复核耗尽说明，不用历史等待原文', async () => {
  const { a, b, store, host, unknowns } = fixture('unused');
  const op = { operationId: 'a'.repeat(64), tool: 'submit', callId: 'first', taskIds: ['101'] };
  const errMsg = 'Agent:复核仍未提供失败依据';
  let checks = 0;
  host.execute = async input => {
    await input.track!({ trace: { phase: 'MODEL', taskIds: [] }, operations: [op], errMsg });
    throw new Error('FAIL_REVIEW_INVALID');
  };
  host.inspect = async () => ({ operations: [{ operationId: op.operationId, status: 'CONFIRMED',
    tasks: [{ taskId: '101', status: ++checks === 1 ? 'RUNNING' : 'SUCCESS' }] }] });
  await a.start(scope, args);
  await a.tick(); await b.tick();
  store.advance(10);
  await a.tick(); await b.flushOutcomes();
  assert.equal(unknowns[0].errMsg, errMsg);
});

test('混合回执乱序：先等已受理任务完成，随后精准报告未确认项，保留已核事实', async () => {
  const { a, store, host, unknowns } = fixture('unused');
  const first = { operationId: 'a'.repeat(64), tool: 'submit', callId: 'first', taskIds: ['101'] };
  const second = { operationId: 'b'.repeat(64), tool: 'upload', callId: 'second', taskIds: [] };
  let checks = 0;
  host.execute = async input => {
    await input.track!({ trace: { ...second, providerKind: 'remote', phase: 'TOOL_DISPATCH' }, operations: [first, second] });
    throw new Error('UNAVAILABLE');
  };
  host.inspect = async () => ({ operations: [
    { operationId: second.operationId, status: 'UNCONFIRMED', code: 'OPERATION_UNCONFIRMED', tasks: [] },
    { operationId: first.operationId, status: 'CONFIRMED', tasks: [{ taskId: '101', status: ++checks === 1 ? 'RUNNING' : 'SUCCESS' }] },
  ] });
  await a.start(scope, args);
  await a.tick(); await a.tick();
  assert.equal((await a.get(scope)).status, 'CHECKING');
  for (let n = 0; n < 3; n++) { store.advance(10); await a.tick(); }
  await a.flushOutcomes();
  assert.equal((await a.get(scope)).status, 'FAILED');
  assert.equal(checks, 4);
  assert.equal(unknowns[0].errorCode, 'OPERATION_UNCONFIRMED');
  assert.match(unknowns[0].errMsg!, /^CLI:(?!CLI:).*阶段：核对操作结果/u);
  assert.deepEqual(unknowns[0].trace, { ...second, providerKind: 'remote', phase: 'TOOL_RECEIPT' });
  const saved = await store.load(scope);
  assert.deepEqual(saved?.data.tasks, ['101']);
  assert.match(JSON.stringify(saved?.data.checkedFacts), /SUCCESS/);
});

test('多次封权无响应时原失败先终止，后续同号补投确认后清除待核标志', async () => {
  const { a, host, store, unknowns } = fixture('STEP_LIMIT');
  let tries = 0;
  host.seal = async () => { if (++tries <= 3) throw new Error('UNAVAILABLE'); };
  await a.start(scope, args);
  for (let i = 0; i < 3; i++) { await a.tick(); store.advance(10); }
  const waiting = await a.get(scope);
  assert.equal(waiting.status, 'FAILED');
  assert.equal(waiting.sealPending, true);
  await a.flushOutcomes();
  assert.equal(unknowns.length, 1);
  assert.equal(unknowns[0].sealPending, true);
  assert.equal((await a.get(scope)).sealPending, undefined);
  assert.equal((await a.get(scope)).errorCode, 'STEP_LIMIT');
});

test('封权补投发现已交付，只用原交付号恢复成功，禁止假失败事件', async () => {
  const { a, host, store, unknowns } = fixture('unused');
  let seal = 0;
  const ids: string[] = [];
  host.execute = async () => ({ decision: { action: 'COMPLETE', evidence: { ok: true } }, taskIds: [] });
  host.verify = async (_, id) => {
    ids.push(id);
    if (seal < 4) throw new Error('UNAVAILABLE');
    return { accepted: true, result: { file: 'ok' } };
  };
  host.seal = async () => {
    if (++seal <= 3) throw new Error('UNAVAILABLE');
    throw new CommittedDelivery(ids[0], { accepted: true, result: { file: 'ok' } });
  };
  await a.start(scope, args); await a.tick();
  await a.cancel(scope, { commandId: 'cancel', cancelEpoch: 1, reasonCode: 'USER_CANCEL' });
  for (let i = 0; i < 2; i++) { store.advance(10); await a.tick(); }
  assert.equal((await a.get(scope)).sealPending, true);
  await a.flushOutcomes();
  const delivered = await a.get(scope);
  assert.equal(delivered.status, 'SUCCESS');
  assert.equal(delivered.sealPending, undefined);
  assert.deepEqual(delivered.result, { file: 'ok' });
  assert.equal(unknowns.length, 0);
  assert.equal(new Set(ids).size, 1);
});

test('异步封权发现已交付但无有效凭证，仅核三次后明确停止，跨副本不再请求交付', async () => {
  const {a,b,host,store,unknowns} = fixture('unused');
  let seals = 0, deliveries = 0, deliveryId = '';
  host.execute = async () => ({decision:{action:'COMPLETE',evidence:{file:true}},taskIds:[]});
  host.verify = async (_, id) => { deliveries++; deliveryId = id; throw new Error('UNAVAILABLE'); };
  host.seal = async () => {
    if (++seals <= 3) throw new Error('UNAVAILABLE');
    throw new CommittedDelivery(deliveryId, undefined);
  };
  await a.start(scope,args); await a.tick();
  await b.cancel(scope,{commandId:'cancel',cancelEpoch:1,reasonCode:'USER_CANCEL'});
  for (let i=0;i<2;i++) { store.advance(10); await a.tick(); }
  for (let i=0;i<6;i++) { store.advance(10); await (i%2===0?a:b).flushOutcomes(); }
  assert.equal(deliveries,1); assert.equal(seals,6);
  const view = await b.get(scope);
  assert.equal(view.status,'FAILED'); assert.equal(view.errorCode,'DELIVERY_UNCONFIRMED');
  assert.equal(view.sealPending, undefined);
  assert.equal(unknowns.length,1); assert.equal(unknowns[0].trace?.deliveryId,deliveryId);
  assert.match(unknowns[0].errMsg!, /^CLI:(?!CLI:).*无法确认交付结果/u);
  assert.equal((await store.load(scope))?.data.errMsg, unknowns[0].errMsg);
});

test('过期扫描持旧快照不能封掉已续租并登记新操作的活跃领取', async () => {
  const { a, store } = fixture('unused');
  await a.start(scope,args);
  const active = await store.claim(scope,1,'worker','a',10);
  assert.ok(active && await store.fence(scope,active));
  const old = (await store.load(scope))!;
  store.advance(5);
  assert.ok(await store.renew(scope,active,100));
  assert.ok(await store.track(scope,active,{ trace:{phase:'MODEL',taskIds:[]},operations:[] }));
  store.advance(5);
  assert.equal(await store.save(scope,old,{ ...old, status:'STOPPING',revision:old.revision+1,
    data:{...old.data,stopReason:'LEASE_EXPIRED'} }),false);
  assert.equal((await a.get(scope)).status,'RUNNING');
});

test('无可用同号已验收回执时封权最多三次，不重调交付、不伪造成片', async () => {
  const { a, host, store, unknowns } = fixture('unused');
  let verifies = 0, seals = 0;
  host.execute = async () => ({ decision: { action: 'COMPLETE', evidence: { ok: true } }, taskIds: [] });
  host.verify = async () => { verifies++; throw new Error('UNAVAILABLE'); };
  host.seal = async () => { seals++; throw new CommittedDelivery('wrong', { accepted: true, result: { unsafe: true } }); };
  await a.start(scope,args); await a.tick();
  await a.cancel(scope,{ commandId:'cancel',cancelEpoch:1,reasonCode:'USER_CANCEL' });
  for (let i=0;i<4;i++) { store.advance(10); await a.tick(); }
  await a.flushOutcomes();
  assert.equal((await a.get(scope)).errorCode,'DELIVERY_UNCONFIRMED');
  assert.equal(seals,3); assert.equal(verifies,1);
  assert.equal(unknowns.length,1);
  assert.ok(unknowns[0].trace?.deliveryId);
});

test('核账按128项分批，已失败任务事实由模型续轮处理', async () => {
  const { a, host } = fixture('unused');
  const batches: number[] = [];
  const operations = Array.from({length:129},(_,i)=>({
    operationId:String(i).padStart(64,'0'),tool:'tool',callId:`id-${i}`,taskIds:[String(i+1)] }));
  host.execute = async input => {
    if (input.claimVersion === 1) {
      await input.track!({trace:{...operations[128],phase:'TOOL_DISPATCH',providerKind:'remote'},operations});
      throw new Error('UNAVAILABLE');
    }
    const checked = input.continuation.checkedOperations;
    assert.ok(Array.isArray(checked) && checked.length===129 && checked[0].tasks[0].status==='FAILED');
    return {decision:{ action: 'WAIT', wait: { mode: 'TIMER', timeoutSeconds: 1 } },taskIds:[]};
  };
  host.inspect = async (_,body) => {
    const batch = body.operations as typeof operations;
    batches.push(batch.length);
    return { operations:batch.map(op=>({operationId:op.operationId,status:'CONFIRMED',tasks:[{taskId:op.taskIds[0],status:'FAILED'}]})) };
  };
  await a.start(scope,args); await a.tick(); await a.tick(); await a.tick();
  assert.deepEqual(batches,[128,1]);
  assert.equal((await a.get(scope)).status,'WAITING_TIMER');
});

test('审计请求尚未返回时，同一副本可领取正常任务且不会重复预留同条通知', async () => {
  const { a, host, unknowns } = fixture('OPERATION_UNKNOWN');
  await a.start(scope, args);
  await a.tick();
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  host.outcome = async (_, event) => { unknowns.push(event); started(); await gate; };
  const sending = a.flushOutcomes();
  await entered;
  try {
    const other = { ...scope, runId: 'next' };
    host.execute = async () => ({ decision: { action: 'WAIT', wait: { mode: 'TIMER', timeoutSeconds: 1 } }, taskIds: [] });
    await a.start(other, { ...args, requestId: 'next' });
    await a.tick();
    assert.equal((await a.get(other)).status, 'WAITING_TIMER');
    await a.flushOutcomes();
    assert.equal(unknowns.length, 1);
  } finally { release(); await sending; }
});

test('统一事件只携带稳定身份与安全错误码，失败必须被明确接受', async t => {
  const host = createLongTaskHost({ ...scope, baseUrl: 'https://host.invalid', token: 'peer', hostToken: 'secret' },
    { maxSteps: 60, maxInputBytes: 8192, maxCallCostMicros: 1, maxRunCostMicros: 9600 },
    { url: 'http://localhost/api/canvas/agent/llm/v1/chat/completions', token: 'model' }, 5000);
  const identity = { sessionId: 'r', attemptId: 'a', claimVersion: 1, at: 123 };
  const event: Outcome = { ...identity, runId: 'r', eventId: stopId(scope, 'LEASE_EXPIRED'),
    status: 'FAILED', errorCode: 'LEASE_EXPIRED' };
  const replies = [{ accepted: true }, { accepted: false }, { accepted: true }, { sealed: true, delivered: false }, { accepted: true }, { accepted: true }];
  const requests = t.mock.method(hostTransport, 'fetch', async () => Response.json(replies.shift()));
  const cancelled: Outcome = { ...event, status: 'CANCELLED', errorCode: null, eventId: stopId(scope, 'CANCELLED') };
  await assert.rejects(host.outcome(scope, cancelled), /INVALID_CANCEL/);
  await host.outcome(scope, { ...cancelled, cancelReason: 'USER_CANCEL' });
  assert.equal(JSON.parse(String(requests.mock.calls[0].arguments[1]?.body)).events[0].cancelReason, 'USER_CANCEL');
  requests.mock.resetCalls();
  await assert.rejects(host.outcome(scope, event), /SESSION_EVENT_UNCONFIRMED/);
  await host.outcome(scope, event);
  await host.seal(scope, 'STEP_LIMIT');
  // 直接重放历史队列，不能让与错误码无关的复核子因穿过实际序列化边界。
  await host.outcome(scope, { ...event, trace: { phase: 'MODEL', taskIds: [], reviewIssue: 'MISSING_FIELDS', reviewDetail: 'MISSING_REVIEW' } });
  const trace = { phase: 'MODEL' as const, taskIds: [], reviewIssue: 'MISSING_FIELDS' as const, reviewDetail: 'MISSING_REASON' as const,
    reviewContextSource: 'MATCHED' as const, reviewContext: { step: 2, tool: 'gycanvas_free_task_get',
      nodeId: '112', taskId: '42', status: 'FAILED' as const, errorCode: 'INPUT_IMAGE_TOO_SMALL' } };
  await host.outcome(scope, { ...event, trace, eventId: stopId(scope, 'FAIL_REVIEW_INVALID'), errorCode: 'FAIL_REVIEW_INVALID' });
  const calls = requests.mock.calls.map(call => call.arguments);
  assert.doesNotMatch(String(calls[3][1]?.body), /reviewIssue|reviewDetail/);
  assert.deepEqual(JSON.parse(String(calls[4][1]?.body)).events, [{ type: 'FRAMEWORK_STOP', id: stopId(scope, 'FAIL_REVIEW_INVALID'),
    role: 'status', at: 123, status: 'FAILED', errorCode: 'FAIL_REVIEW_INVALID', ...trace }]);
  assert.equal(calls[0][1]?.method, 'POST');
  assert.equal(new URL(String(calls[0][0])).pathname, '/api/lens/background-long/session/events');
  assert.equal(calls[0][1]?.body, calls[1][1]?.body);
  assert.deepEqual(JSON.parse(String(calls[0][1]?.body)), { runId: 'r', sessionId: 'r', attemptId: 'a', claimVersion: 1,
    events: [{ type: 'FRAMEWORK_STOP', id: event.eventId, role: 'status', at: 123, status: 'FAILED', errorCode: 'LEASE_EXPIRED' }] });
  assert.equal(calls[2][1]?.method, 'PUT');
  assert.equal(new URL(String(calls[2][0])).pathname, '/api/lens/background-long/runs/r/seal');
  assert.deepEqual(JSON.parse(String(calls[2][1]?.body)), { runId: 'r',
    sealId: stopId(scope, 'STEP_LIMIT'), reasonCode: 'STEP_LIMIT' });
});
