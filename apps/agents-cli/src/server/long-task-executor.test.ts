import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { createTurnExecutor, withinModelBudget, type LongTaskModelLimits } from './long-task-executor.js';
import { hostTransport } from './long-task-http.js';
import { createLongTaskHost } from './long-task-service.js';
import type { Invocation, Json } from './long-task-types.js';

const peer = { providerId: 'p', tenantId: 't', hostToken: 'host-token', token: 'cli-token', baseUrl: 'https://host.invalid' };
const modelName = 'test';
const model = { maxSteps: 60, maxInputBytes: 1_000_000, maxCallCostMicros: 5, maxRunCostMicros: 1_000_000 } as const;
const paid = { maxSteps: 60, maxInputBytes: 8192, maxCallCostMicros: 5, maxRunCostMicros: 48000 } as const;
const route = { url: 'http://127.0.0.1/api/canvas/agent/llm/v1/chat/completions', token: 'model-token' };
const usage = { prompt_tokens: 10, completion_tokens: 15, total_tokens: 25 };
const tool = { name: 'lookup', description: '查询', parameters: { type: 'object' } };
const grant = { catalogDigest: 'private-ref', contextRefs: { ref: 'asset' }, rules: '核实结果', allowedTools: [tool],
  model: modelName, modelMode: 'METERED' };
const deadlineAt = new Date(Date.now() + 60_000).toISOString();
const invocation: Invocation = { scope: { providerId: 'p', tenantId: 't', runId: 'r' }, attemptId: 'a', claimVersion: 1,
  sessionId: 's', deadlineAt, signal: new AbortController().signal, continuation: { missingCriteria: ['asset'] },
  start: { requestId: 'req', goal: '查询', deadlineAt, scopeRef: 'scope', toolSetRef: 'catalog',
    allowedTools: [{ name: 'denied' }], token: 'secret-input' } };
const call = (id: string, name = tool.name) => ({ id, type: 'function', function: { name, arguments: '{"q":1}' } });
const metered = (reply: Json): Json => ({ model: modelName, usage, ...reply });
const batch = (...calls: Json[]) => metered({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: calls } }] });
const stop = (decision: Json, finish = 'stop') => metered({ choices: [{ finish_reason: finish, message: { content: JSON.stringify(decision) } }] });
const done = { action: 'COMPLETE', evidence: { ref: 'asset' } };

/** 两端都在内存中响应；任何未知路由都使测试失败。 */
function simulate(t: TestContext, answers: Json[], receipt: (request: Json, signal: AbortSignal) => Json, open: Json = grant, close: Json = { closed: true },
                  acknowledge: (event: Json) => Response = () => Response.json({ accepted: true }),
                   budget: LongTaskModelLimits = model) {
  const events: Json[] = [];
  const order: string[] = [];
  const requests: Json[] = [];
  const intents: Json[] = [];
  const paths: string[] = [];
  const host: typeof fetch = async (url, init) => {
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer host-token');
    assert.equal(init?.signal?.aborted, false);
    const path = new URL(String(url)).pathname;
    assert.equal(init?.method, 'POST');
    const body: Json = JSON.parse(String(init?.body));
    if (path === '/api/lens/background-long/session/events') {
      const { events: items, ...identity } = body;
      assert.deepEqual(identity, { runId: 'r', attemptId: 'a', sessionId: 's', claimVersion: 1, deadlineAt,
        scopeRef: 'scope', toolSetRef: 'catalog', catalogDigest: grant.catalogDigest });
      assert.ok(Array.isArray(items) && items.length === 1);
      const event: Json = items[0];
      assert.equal(typeof event.content, 'string');
      assert.ok(Number.isSafeInteger(event.at));
      assert.doesNotMatch(JSON.stringify(event), /private-ref|secret-input|host-token|cli-token|model-token|隐私|<think>/);
      events.push(event);
      order.push(String(event.id));
      return acknowledge(event);
    }
    paths.push(path);
    order.push(path);
    if (path === '/api/lens/background-long/tools/catalog') {
      assert.equal(body.modelMode, 'METERED');
      return Response.json(open);
    }
    assert.equal(body.catalogDigest, grant.catalogDigest);
    if (path === '/api/lens/background-long/turns/close') return Response.json(close);
    assert.equal(path, '/api/lens/background-long/tools/execute');
    assert.equal(body.toolName, 'lookup');
    assert.deepEqual(body.args, { q: 1 });
    assert.notEqual(body.operationId, body.toolCallId);
    intents.push(body);
    assert.ok(init?.signal);
    return Response.json(receipt(body, init.signal));
  };
  t.mock.method(hostTransport, 'fetch', host);
  const infer: typeof fetch = async (url, init) => {
    if (init?.signal?.aborted) throw new Error('ABORTED');
    order.push('infer');
    assert.equal(String(url), route.url);
    assert.equal(new Headers(init?.headers).get('X-Long-Task-Mode'), 'METERED');
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer model-token');
    assert.doesNotMatch(String(init?.body), /private-ref|secret-input|host-token|denied/);
    requests.push(JSON.parse(String(init?.body)));
    assert.ok(answers.length);
    return Response.json(answers.shift());
  };
  return { paths, requests, events, order, intents, infer, execute: createTurnExecutor(peer, budget, route, infer) };
}

test('普通请求各自计时，长工具跨过短超时后只提交一次并继续决策', async t => {
  const short: AbortController[] = [];
  const timeoutMs = 100;
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    if (ms !== timeoutMs) return timeout(ms);
    const timer = new AbortController();
    short.push(timer);
    return timer.signal;
  });
  const sim = simulate(t, [batch(call('x')), stop(done)], ({ operationId }) => {
    // 模拟已超过此前所有普通请求的预算，不能影响在途工具或后续请求。
    short.forEach(timer => timer.abort());
    return { ok: true, content: 'ok', data: { kind: 'RESULT', operationId, tasks: [] } };
  });
  t.mock.method(globalThis, 'fetch', sim.infer);
  const host = createLongTaskHost(peer, model, route, timeoutMs);
  assert.deepEqual((await host.execute(invocation)).decision, done);
  assert.equal(sim.intents.length, 1);
  assert.equal(sim.requests.length, 2);
  assert.equal(short.length, 1 + sim.events.length + sim.requests.length);
});

test('普通事件超时立即停止，不重报错误或继续计费', async t => {
  let timer: AbortController;
  t.mock.method(AbortSignal, 'timeout', () => (timer = new AbortController()).signal);
  const sim = simulate(t, [], assert.fail, grant, undefined, () => {
    timer.abort();
    return Response.json({ accepted: true });
  });
  t.mock.method(globalThis, 'fetch', sim.infer);
  const host = createLongTaskHost(peer, model, route, 100);
  await assert.rejects(host.execute(invocation), /SESSION_EVENT_FAILED/);
  assert.equal(sim.events.length, 1);
  assert.equal(sim.requests.length, 0);
  assert.equal(sim.intents.length, 0);
});

for (const reason of ['deadline', 'shutdown', 'lease'] as const) {
  test(`工具执行期间 ${reason} 中止在途信号，不重发也不继续调用模型`, async t => {
    const deadline = new AbortController();
    const lease = new AbortController();
    const shutdown = new AbortController();
    t.mock.method(AbortSignal, 'timeout', (ms: number) => ms > 5000 ? deadline.signal : new AbortController().signal);
    let aborted = false;
    const sim = simulate(t, [batch(call('x'))], (_, signal) => {
      ({ deadline, shutdown, lease })[reason].abort();
      aborted = signal.aborted;
      signal.throwIfAborted();
      return assert.fail();
    });
    t.mock.method(globalThis, 'fetch', sim.infer);
    const host = createLongTaskHost(peer, model, route, 100, shutdown.signal);
    await assert.rejects(host.execute({ ...invocation, signal: lease.signal }), /UNAVAILABLE/);
    assert.equal(aborted, true);
    assert.equal(sim.intents.length, 1);
    assert.equal(sim.requests.length, 1);
    assert.equal(sim.paths.at(-1), '/api/lens/background-long/turns/close');
  });
}

test('计费轮固定模型和输出上限，保留完整计划、真实任务字符串和完成事件', async t => {
  const taskId = '9007199254740993';
  const progress = { plan: [{ nodeId: 'node', taskId }] };
  const continuation = { progress, taskIds: [taskId], deliveredEventIds: ['1'],
    events: [{ eventId: '1', taskId, status: 'SUCCESS' }] };
  const decision = { action: 'COMPLETE', processedEventIds: ['1'], evidence: { taskIds: [taskId] }, progress };
  const open = { ...grant, modelMode: 'METERED', contextRefs: { nodes: progress.plan } };
  const sim = simulate(t, [batch(call('x')), stop(decision)],
    ({ operationId }) => ({ ok: true, content: 'ok', data: { kind: 'RESULT', operationId, tasks: continuation.events } }),
    open, undefined, undefined, paid);
  const start = { ...invocation.start, model: 'other', locale: 'en-US' };
  assert.deepEqual(await sim.execute({ ...invocation, continuation, start }), { decision, safeProgress: {}, taskIds: [taskId] });
  for (const req of sim.requests) {
    assert.equal(req.model, modelName);
    assert.equal(Object.hasOwn(req, 'max_tokens'), false);
    assert.equal(req.stream, false);
    const context = JSON.parse(String((req.messages as Json[])[1].content));
    assert.deepEqual(context.continuation, continuation);
    assert.deepEqual(context.contextRefs, open.contextRefs);
    assert.equal(context.locale, start.locale);
  }
  const summary = JSON.parse(String(sim.events.at(-1)?.content));
  assert.equal(summary.action, 'COMPLETE');
  assert.equal(summary.truncated, true);
  assert.equal(summary.progress?.plan, undefined);
  assert.equal(summary.evidence, undefined);
});

test('模型模式与目录模型必须有效，未获整单额度或输入越限时不向模型出站', async t => {
  for (const [budget, authority, claimVersion, error] of [
    [paid, { ...grant, modelMode: 'FREE' }, 1, /INVALID_GRANT/],
    [paid, { ...grant, modelMode: undefined }, 1, /INVALID_GRANT/],
    [paid, { ...grant, model: undefined }, 1, /INVALID_CATALOG/],
    [{ ...paid, maxRunCostMicros: 47999 }, grant, 1, /INVALID_MODEL_BUDGET/],
    [{ ...paid, maxInputBytes: 1 }, grant, 1, /MODEL_INPUT_LIMIT/],
  ] as const) {
    const sim = simulate(t, [], () => assert.fail(), authority, undefined, undefined, budget);
    await assert.rejects(sim.execute({ ...invocation, claimVersion }), error);
    assert.equal(sim.requests.length, 0);
    if (sim.paths.length) assert.equal(sim.paths.at(-1), '/api/lens/background-long/turns/close');
    t.mock.restoreAll();
  }
});

test('代理切换模型、非法用量都冻结，不换端点、不派发工具', async t => {
  for (const invalid of [{ model: 'other' }, { usage: undefined }, { usage: { ...usage, total_tokens: 0 } },
    { usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 } }]) {
    const sim = simulate(t, [{ ...batch(call('x')), ...invalid }], () => assert.fail(),
      { ...grant, modelMode: 'METERED' }, undefined, undefined, paid);
    await assert.rejects(sim.execute(invocation), /INVALID_ENVELOPE/);
    assert.equal(sim.requests.length, 1);
    assert.deepEqual(sim.paths, ['/api/lens/background-long/tools/catalog', '/api/lens/background-long/turns/close']);
    t.mock.restoreAll();
  }
});

test('以本轮授权驱动工具循环，回灌验收缺口并保留全部真实任务', async t => {
  const decision = { action: 'WAIT', wait: { mode: 'ANY', taskIds: ['a'], timeoutSeconds: 10 } };
  const tasks = [{ taskId: 'a', status: 'RUNNING' }, { taskId: 'b', status: 'RUNNING' }];
  const sim = simulate(t, [batch(call('x')), stop(decision)], ({ operationId }) => ({
    ok: true, content: 'taskId=not-a-task', data: { kind: 'ACCEPTED', operationId, tasks },
  }));
  assert.deepEqual(await sim.execute(invocation), { decision, taskIds: ['a', 'b'] });
  assert.deepEqual(sim.order, ['/api/lens/background-long/tools/catalog', 'model:1', 'infer', 'assistant:1', 'call:1', 'tool:1',
    '/api/lens/background-long/tools/execute', 'result:1', 'assistant:2', 'model:2', 'infer', 'assistant:3', '/api/lens/background-long/turns/close']);
  assert.ok(sim.events.slice(2, 5).every(e => e.callId === 'x' && e.tool === tool.name));
  assert.equal(sim.events[4].content, 'taskId=not-a-task');
  assert.deepEqual(JSON.parse(String(sim.events[1].content)), { action: 'PLAN', batch: 1, progress: {}, summaryMissing: true });
  assert.deepEqual(JSON.parse(String(sim.events[5].content)), { action: 'RECEIPT', kind: 'ACCEPTED', batch: 1, step: 1,
    callId: 'x', operationId: sim.intents[0].operationId, taskIds: ['a', 'b'] });
  assert.deepEqual(JSON.parse(String(sim.events[7].content)), { action: 'WAIT' });
  assert.deepEqual(sim.paths, ['/api/lens/background-long/tools/catalog', '/api/lens/background-long/tools/execute', '/api/lens/background-long/turns/close']);
  assert.deepEqual(sim.requests[0].tools, [{ type: 'function', function: tool }]);
  const messages = sim.requests[1].messages as Json[];
  assert.deepEqual(JSON.parse(String(messages[1].content)).continuation, invocation.continuation);
  assert.deepEqual(messages[2].tool_calls, [call('x')]);
  assert.equal(messages[3].tool_call_id, 'x');
  assert.deepEqual(JSON.parse(String(messages[3].content)).data.tasks, tasks);
});

test('拒绝整批越权、截断、内容过滤、缺证据和耗尽步数，始终关权', async t => {
  for (const [answers, error] of [
    [[batch(call('x'), call('y', 'denied'))], /TOOL_DENIED/],
    [[stop(done, 'length')], /TRUNCATED/],
    [[stop(done, 'content_filter')], /CONTENT_FILTER/],
    [Array.from({ length: 60 }, (_, n) => batch(call(String(n)))), /STEP_LIMIT/],
  ] as const) {
    const sim = simulate(t, [...answers], ({ operationId }) => ({ ok: true, content: 'ok', data: { kind: 'RESULT', operationId, tasks: [] } }));
    await assert.rejects(sim.execute(invocation), error);
    assert.ok(!sim.events.some(event => event.role === 'error'));
    assert.equal(sim.paths.length, answers.length + 1);
    assert.equal(sim.paths.at(-1), '/api/lens/background-long/turns/close');
    t.mock.restoreAll();
  }
});

test('达到 STEP_LIMIT 后即使关轮签收失败也保留原因，交由框架异步上报', async t => {
  const sim = simulate(t, Array.from({ length: 60 }, (_, n) => batch(call(String(n)))), ({ operationId }) => ({
    ok: true, content: 'done', data: { operationId, kind: 'RESULT', tasks: [] },
  }), grant, { closed: false });
  await assert.rejects(sim.execute(invocation), /STEP_LIMIT/);
  assert.equal(sim.intents.length, 59);
  assert.equal(sim.events.some(event => event.role === 'error'), false);
});

test('单份受理回执不得为空、重复编号或以数字冒充字符串编号', async t => {
  const task = { taskId: 'task', status: 'RUNNING' };
  for (const tasks of [[], [task, task], [{ ...task, taskId: 1 }]]) {
    const sim = simulate(t, [batch(call('x'), call('y'))], ({ operationId }) => ({
      ok: true, content: task.taskId, data: { operationId, kind: 'ACCEPTED', tasks },
    }));
    await assert.rejects(sim.execute(invocation), /INVALID_RECEIPT/);
    assert.equal(sim.requests.length, 1);
    assert.deepEqual(sim.paths, ['/api/lens/background-long/tools/catalog', '/api/lens/background-long/tools/execute', '/api/lens/background-long/turns/close']);
    t.mock.restoreAll();
  }
});

test('未知、超时或错配的回执均冻结后续工具，不请求模型重试', async t => {
  for (const kind of ['UNKNOWN', 'TIMEOUT', 'MISMATCH']) {
    const sim = simulate(t, [batch(call('x'), call('y'))], ({ operationId }) => {
      if (kind === 'TIMEOUT') throw new Error('TIMEOUT');
      return { ok: true, content: '', data: { operationId: kind === 'MISMATCH' ? 'other' : operationId, kind, tasks: [] } };
    });
    await assert.rejects(sim.execute(invocation), /OPERATION_UNKNOWN|UNAVAILABLE|INVALID_RECEIPT/);
    assert.equal(sim.events.at(-1)?.id, 'error:1');
    assert.equal(sim.events.at(-1)?.callId, 'x');
    assert.equal(sim.events.at(-1)?.errorCode, sim.events.at(-1)?.content);
    assert.deepEqual(sim.paths, ['/api/lens/background-long/tools/catalog', '/api/lens/background-long/tools/execute', '/api/lens/background-long/turns/close']);
    assert.equal(sim.requests.length, 1);
    t.mock.restoreAll();
  }
});

test('取消后仍用独立信号关权，授权目录冲突时禁止请求模型', async t => {
  const controller = new AbortController();
  const sim = simulate(t, [batch(call('x'))], ({ operationId }) => {
    controller.abort();
    return { ok: true, content: '', data: { kind: 'RESULT', operationId, tasks: [] } };
  });
  await assert.rejects(sim.execute({ ...invocation, deadlineAt: new Date(0).toISOString() }), /INVALID_DEADLINE/);
  assert.equal(sim.paths.length, 0);
  await assert.rejects(sim.execute({ ...invocation, signal: controller.signal }), { name: 'AbortError' });
  assert.equal(sim.paths.at(-1), '/api/lens/background-long/turns/close');
  t.mock.restoreAll();
  const bad = simulate(t, [], () => assert.fail(), { ...grant, allowedTools: [tool, tool] });
  await assert.rejects(bad.execute(invocation), /INVALID_TOOL/);
  assert.equal(bad.requests.length, 0);
  assert.equal(bad.paths.at(-1), '/api/lens/background-long/turns/close');
});

test('关权回执必须明确返回布尔真，否则不提交本轮决策也不重试', async t => {
  for (const close of [{}, { closed: false }, { closed: 'true' }, { closed: 1 }]) {
    const sim = simulate(t, [stop(done)], () => assert.fail(), grant, close);
    await assert.rejects(sim.execute(invocation), /TURN_CLOSE_UNCONFIRMED/);
    assert.deepEqual(sim.paths, ['/api/lens/background-long/tools/catalog', '/api/lens/background-long/turns/close']);
    t.mock.restoreAll();
  }
});

test('WAIT_USER 只触发无工具纠错，拒绝纠错轮派单，仅上报修正后的结构化业务进度', async t => {
  const progress = { plan: ['核对受理任务'], status: '任务已受理', todo: ['检查任务结果'] };
  const decision = { action: 'WAIT', wait: { mode: 'ALL', taskIds: ['accepted'], timeoutSeconds: 60 },
    progress: { ...progress, memo: '隐私' }, processedEventIds: [] };
  const sim = simulate(t, [stop({ action: 'WAIT_USER', question: '隐私' }), batch(call('x')), stop(decision)],
    () => assert.fail());
  const input = { ...invocation, continuation: { taskIds: ['accepted'] } };
  assert.deepEqual(await sim.execute(input), { decision, safeProgress: progress, taskIds: [] });
  assert.equal(sim.requests.length, 3);
  assert.ok(sim.requests.slice(1).every(req => !Object.hasOwn(req, 'tools')));
  for (const message of [(sim.requests[0].messages as Json[])[0], (sim.requests[1].messages as Json[]).at(-1)]) {
    const content = String(message?.content);
    assert.match(content, /WAIT、FAIL、COMPLETE/);
    assert.doesNotMatch(content, /WAIT_USER/);
    assert.match(content, /plan.*status.*todo/);
    assert.match(content, /不得默认用户同意计费/);
  }
  assert.deepEqual(sim.paths, ['/api/lens/background-long/tools/catalog', '/api/lens/background-long/turns/close']);
  assert.deepEqual(sim.intents, []);
  assert.deepEqual(sim.events.map(e => e.id), ['model:1', 'model:2', 'model:3', 'assistant:3']);
  assert.deepEqual(JSON.parse(String(sim.events.at(-1)?.content)), { action: 'WAIT', progress });
});

test('模型决定失败或交付，仅返回待运行层处理的决策', async t => {
  for (const decision of [{ action: 'FAIL', reason: 'denied' }, done]) {
    const sim = simulate(t, [stop(decision)], () => assert.fail(), { ...grant, allowedTools: [] });
    assert.deepEqual(await sim.execute(invocation), { decision, taskIds: [] });
    assert.deepEqual(sim.paths, ['/api/lens/background-long/tools/catalog', '/api/lens/background-long/turns/close']);
    t.mock.restoreAll();
  }
});

test('模型读取原文，事件隐藏推理、私密字段和凭据，并使用宿主历史占位', async t => {
  const open = { ...grant, allowedTools: [{ ...tool, historyPolicy: 'placeholder', historyPlaceholder: '历史占位' }] };
  const first = batch(call('x'), call('y'));
  const progress = { plan: ['核对'], purpose: '确认结果', todo: ['整理'] };
  Object.assign((first.choices as Json[])[0].message as Json, { content: JSON.stringify({ progress, extra: '隐私' }), reasoning_content: '隐私' });
  const decision = { ...done, progress: '公开<think>隐私</think> private-ref host-token cli-token model-token Bearer 隐私',
    reasoning_details: '隐私', diagnostics: '隐私', nested: { authorization: '隐私' } };
  const sim = simulate(t, [first, stop(decision)], ({ operationId }) => ({
    ok: true, content: '隐私工具正文', data: { operationId, kind: 'RESULT', tasks: [] },
  }), open);
  const snapshots: Json[] = [];
  const result = await sim.execute({ ...invocation, track: async (_, safe) => {
    if (safe) {
      assert.equal(sim.intents.length, 0);
      snapshots.push(safe);
    }
  } });
  assert.deepEqual(snapshots, [{ plan: progress.plan, todo: progress.todo }]);
  const summary = JSON.parse(String(sim.events.at(-1)?.content));
  assert.deepEqual(result, { decision, taskIds: [], safeProgress: { status: summary.progress } });
  assert.deepEqual(Object.keys(summary), ['action', 'progress']);
  assert.match(summary.progress, /^公开/);
  assert.deepEqual(sim.events.map(e => e.id), ['model:1', 'assistant:1', 'call:1', 'tool:1', 'result:1', 'assistant:2',
    'call:2', 'tool:2', 'result:2', 'assistant:3', 'model:2', 'assistant:4']);
  const plan = { action: 'PLAN', batch: 1, progress, summaryMissing: false };
  assert.deepEqual(JSON.parse(String(sim.events[1].content)), plan);
  assert.deepEqual(JSON.parse(String((sim.requests[1].messages as Json[])[2].content)), plan);
  assert.deepEqual(sim.events.filter(e => e.role === 'result').map(e => e.content), ['历史占位', '历史占位']);
  assert.match(JSON.stringify(sim.requests[1].messages), /隐私工具正文/);
  assert.deepEqual(sim.requests[0].tools, [{ type: 'function', function: tool }]);
});

test('助手按动作投影字段，不公开未知字段、未知进度字段、证据或跨动作参数', async t => {
  for (const [decision, expected] of [
    [{ action: 'FAIL', reason: '缺少资料<think>隐私', question: '隐私' }, { action: 'FAIL', reason: '缺少资料' }],
    [{ action: 'WAIT', wait: { mode: 'ANY', taskIds: ['a'], timeoutSeconds: 10, extra: '隐私' }, progress: { memo: '隐私' } }, { action: 'WAIT' }],
    [{ action: 'COMPLETE', evidence: { internal: '隐私' } }, { action: 'COMPLETE' }],
  ] as const) {
    const full = { ...decision, extension: '隐私', reasoning_content: '隐私', processedEventIds: ['隐私'] };
    const sim = simulate(t, [stop(full)], () => assert.fail());
    assert.deepEqual(await sim.execute({ ...invocation, continuation: { ...invocation.continuation, taskIds: ['a'] } }), { decision: full, taskIds: [], ...('progress' in full ? { safeProgress: {} } : {}) });
    assert.deepEqual(sim.events.filter(e => e.role === 'assistant').map(e => JSON.parse(String(e.content))), [expected]);
    t.mock.restoreAll();
  }
});

test('工具轮不能通过助手内容注入未经验证的决策对象', async t => {
  const first = batch(call('x'));
  Object.assign((((first.choices as Json[])[0]) as Json).message as Json, { content: '<think>隐私</think> ' + JSON.stringify({ extra: '隐私' }) });
  const sim = simulate(t, [first, stop(done)], ({ operationId }) => ({
    ok: true, content: 'ok', data: { operationId, kind: 'RESULT', tasks: [] },
  }));
  await sim.execute(invocation);
  assert.deepEqual(JSON.parse(String(sim.events[1].content)), { action: 'PLAN', batch: 1, progress: {}, summaryMissing: true });
});

test('报送被拒或传输失败时立即中断，不重报错误、不重放工具，独立关权', async t => {
  for (const [role, accepted] of [['model', false], ['call', 'true'], ['tool', 1], ['result', undefined], ['result', null]] as const) {
    const sim = simulate(t, [batch(call('x'), call('y'))], ({ operationId }) => ({
      ok: true, content: 'ok', data: { kind: 'RESULT', operationId, tasks: [] },
    }), grant, { closed: true }, event => {
      if (event.role !== role) return Response.json({ accepted: true });
      if (accepted === null) throw new Error('隐私');
      return Response.json({ accepted });
    });
    await assert.rejects(sim.execute(invocation), accepted === null ? /SESSION_EVENT_FAILED/ : /SESSION_EVENT_UNCONFIRMED/);
    assert.equal(sim.requests.length, role === 'model' ? 0 : 1);
    assert.equal(sim.paths.filter(path => path === '/api/lens/background-long/tools/execute').length, role === 'result' ? 1 : 0);
    assert.deepEqual(sim.order.slice(-2), [role + ':1', '/api/lens/background-long/turns/close']);
    t.mock.restoreAll();
  }
});

test('非法决策回灌协议错误后同轮重试成功', async t => {
  const sim = simulate(t, [stop({ action: 'WAIT' }), stop(done)], () => assert.fail());
  assert.deepEqual(await sim.execute(invocation), { decision: done, taskIds: [] });
  assert.equal(sim.requests.length, 2);
  assert.equal(Object.hasOwn(sim.requests[1], 'tools'), false);
  const messages = sim.requests[1].messages as Json[];
  const prior = messages[messages.length - 2];
  const fix = messages[messages.length - 1];
  assert.equal(prior.role, 'assistant');
  assert.equal(JSON.parse(String(prior.content)).action, 'WAIT');
  assert.equal(fix.role, 'user');
  assert.match(String(fix.content), /WAIT 必须带顶层 wait 对象/u);
  assert.match(String(fix.content), /progress\.wait 文本不算/u);
  assert.match(String(fix.content), /timeoutSeconds/u);
  assert.deepEqual(sim.events.map(e => e.id), ['model:1', 'model:2', 'assistant:2']);
});


test('纠错轮模型仍返回 tool_calls 时被拒不派发，继续回灌决策', async t => {
  const sim = simulate(t, [stop({ action: 'WAIT' }), batch(call('x')), stop(done)], () => assert.fail());
  assert.deepEqual(await sim.execute(invocation), { decision: done, taskIds: [] });
  assert.equal(sim.requests.length, 3);
  assert.equal(Object.hasOwn(sim.requests[1], 'tools'), false);
  assert.equal(Object.hasOwn(sim.requests[2], 'tools'), false);
  assert.equal(sim.paths.filter(p => p === '/api/lens/background-long/tools/execute').length, 0);
  assert.ok(sim.events.every(e => e.role !== 'call'));
});


test('operationKey 以稳定 sessionId 而非 runId 计算（恢复换 run 仍同操作号）', async t => {
  const sim = simulate(t, [batch(call('x')), stop(done)], ({ operationId }) => ({
    ok: true, content: 'ok', data: { kind: 'RESULT', operationId, tasks: [] } }));
  await sim.execute(invocation);
  const hash = (id: string) => createHash('sha256').update(JSON.stringify(
    ['p', 't', id, 'scope', 'lookup', { q: 1 }])).digest('hex');
  assert.equal(sim.intents[0].operationId, hash('s'));
  assert.notEqual(sim.intents[0].operationId, hash('r'));
});

test('非法决策首次错误后可额外纠错100次，第100次纠错成功', async t => {
  const answers = Array.from({ length: 100 }, () => stop({ action: 'WAIT' })).concat([stop(done)]);
  const sim = simulate(t, answers, () => assert.fail());
  assert.deepEqual(await sim.execute(invocation), { decision: done, taskIds: [] });
  assert.equal(sim.requests.length, 101);
  assert.equal(sim.events.at(-1)?.id, 'assistant:101');
  assert.ok(sim.requests.slice(1).every(r => !Object.hasOwn(r, 'tools')));
});

test('非法决策纠错100次耗尽后仍以 INVALID_DECISION 终止', async t => {
  const sim = simulate(t, Array.from({ length: 101 }, () => stop({ action: 'WAIT' })), () => assert.fail());
  await assert.rejects(sim.execute(invocation), /INVALID_DECISION/);
  assert.equal(sim.requests.length, 101);
  assert.equal(sim.events.at(-1)?.id, 'model:101');
});

test('模板第 61 步可以继续派工具，第 62 步的非法决策仍可额外纠错', async t => {
  const steps = Array.from({ length: 61 }, (_, n) => batch(call(String(n))));
  const sim = simulate(t, [...steps, stop({ action: 'WAIT' }), stop(done)], ({ operationId }) => ({
    ok: true, content: 'ok', data: { kind: 'RESULT', operationId, tasks: [] },
  }));
  const limits = { maxSteps: 62, maxTurns: 70 };
  const input = { ...invocation, start: { ...invocation.start, limits } };
  assert.deepEqual(await sim.execute(input), { decision: done, taskIds: [] });
  assert.equal(sim.intents.length, 61);
  assert.equal(sim.requests.length, 63);
  assert.deepEqual(JSON.parse(String((sim.requests[0].messages as Json[])[1].content)).limits, limits);
  assert.equal(sim.requests[62].tools, undefined);
});

test('计量执行前复核任务整单上界，超标不请求宿主或模型', async t => {
  const sim = simulate(t, [], () => assert.fail(), grant, undefined, undefined, paid);
  for (const limits of [{ maxSteps: 61 }, { maxTurns: 61 }]) {
    await assert.rejects(sim.execute({ ...invocation, start: { ...invocation.start, limits } }), /INVALID_MODEL_BUDGET/);
  }
  assert.deepEqual(sim.paths, []);
  assert.deepEqual(sim.requests, []);
});

test('纠错期间取消（signal aborted）后不再调用模型', async t => {
  const controller = new AbortController();
  const acknowledge = (event: Json) => {
    if (event.id === 'model:2') controller.abort();
    return Response.json({ accepted: true });
  };
  const sim = simulate(t, [stop({ action: 'WAIT' }), stop(done)], () => assert.fail(), grant, undefined, acknowledge);
  await assert.rejects(sim.execute({ ...invocation, signal: controller.signal }), /abort/i);
  assert.equal(sim.requests.length, 1);
});

test('withinModelBudget 最坏上界把100次纠错计入（两项均按启动值计算）', () => {
  assert.equal(withinModelBudget(paid, 60), true);
  assert.equal(withinModelBudget({ ...paid, maxRunCostMicros: 47999 }, 60), false);
  assert.equal(withinModelBudget(paid, 61), false);
  assert.equal(withinModelBudget({ ...paid, maxCallCostMicros: 1, maxRunCostMicros: 16000 }, 100), true);
});

test('WAIT 强约束写入模型请求体 system（顶层 wait/示例/范围/TIMER/自检）', async t => {
  const sim = simulate(t, [batch(call('x')), stop(done)], ({ operationId }) => ({
    ok: true, content: 'ok', data: { kind: 'RESULT', operationId, tasks: [] } }));
  await sim.execute(invocation);
  const system = String((sim.requests[0].messages as Json[])[0].content);
  assert.match(system, /WAIT 必须带顶层 wait 对象/);
  assert.ok(system.includes('{"action":"WAIT","wait":{"mode":"ANY","taskIds":["<真实已受理taskId>"],"timeoutSeconds":120}'));
  assert.match(system, /progress 里写 wait\/waiting 文本不能替代/);
  assert.match(system, /mode 只能是 ALL 或 ANY/);
  assert.match(system, /timeoutSeconds 必须是正整数/);
  assert.match(system, /整单 deadline 的较小值/);
  assert.match(system, /不得含 taskIds/);
  assert.match(system, /按模式自检/);
  assert.match(system, /纯定时（mode=TIMER）只须 mode\/timeoutSeconds 合法且必须不带 taskIds/);
  assert.doesNotMatch(system, /mode\/taskIds\/timeoutSeconds 齐全合法。/, 'WAIT 自检不应统一要求齐全');
});

test('WAIT 格式错误（空wait/未受理taskId/timeout0/TIMER带taskIds）进入纠错并可改对', async t => {
  const inv = { ...invocation, continuation: { ...invocation.continuation, taskIds: ['t-accepted'] } };
  const variants = [
    { action: 'WAIT', wait: {} },
    { action: 'WAIT', wait: { mode: 'ANY', taskIds: ['not-accepted'], timeoutSeconds: 10 } },
    { action: 'WAIT', wait: { mode: 'ANY', taskIds: ['t-accepted'], timeoutSeconds: 0 } },
    { action: 'WAIT', wait: { mode: 'TIMER', taskIds: ['t-accepted'], timeoutSeconds: 10 } },
  ];
  for (const bad of variants) {
    const sim = simulate(t, [stop(bad), stop(done)], () => assert.fail());
    assert.deepEqual(await sim.execute(inv), { decision: done, taskIds: [] });
    assert.equal(sim.requests.length, 2);
    assert.match(String((sim.requests[1].messages as Json[]).at(-1)?.content), /WAIT 的 wait 未通过校验/);
    t.mock.restoreAll();
  }
});

test('WAIT 合法 taskIds 与 TIMER 独立契约直接通过', async t => {
  const inv = { ...invocation, continuation: { ...invocation.continuation, taskIds: ['t-accepted'] } };
  const business = { action: 'WAIT', wait: { mode: 'ANY', taskIds: ['t-accepted'], timeoutSeconds: 10 } };
  const sim = simulate(t, [stop(business)], () => assert.fail());
  assert.deepEqual(await sim.execute(inv), { decision: business, taskIds: [] });
  assert.equal(sim.requests.length, 1);
  t.mock.restoreAll();
  const timer = { action: 'WAIT', wait: { mode: 'TIMER', timeoutSeconds: 60 } };
  const tim = simulate(t, [stop(timer)], () => assert.fail());
  assert.deepEqual(await tim.execute(inv), { decision: timer, taskIds: [] });
  assert.equal(tim.requests.length, 1);
});

test('宿主 deliveryEvidence 契约进入每轮 system 消息', async t => {
  const contract = { requiredOneOf: ['taskIds', 'nodeIds'], example: { taskIds: ['task-a'] } };
  const open = { ...grant, contextRefs: { ...grant.contextRefs, deliveryEvidence: contract } };
  const sim = simulate(t, [stop(done)], () => assert.fail(), open);
  await sim.execute(invocation);
  const system = String((sim.requests[0].messages as Json[])[0].content);
  assert.ok(system.includes('宿主本轮 COMPLETE 证据契约'));
  assert.ok(system.includes(JSON.stringify(contract)));
});

test('catalog 连接失败映射 CATALOG_UNAVAILABLE 且不调用模型', async t => {
  t.mock.method(hostTransport, 'fetch', async () => { throw new Error('connect ECONNREFUSED'); });
  let modelCalls = 0;
  const run = createTurnExecutor(peer, model, route, async () => { modelCalls++; throw new Error('model should not be called'); });
  await assert.rejects(run(invocation), /CATALOG_UNAVAILABLE/);
  assert.equal(modelCalls, 0);
});
