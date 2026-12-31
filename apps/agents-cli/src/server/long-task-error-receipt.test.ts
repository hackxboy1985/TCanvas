import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import { createTurnExecutor } from './long-task-executor.js';
import { HOST_ROOT } from './long-task-http.js';
import { defaultLimit } from './long-task-limits.js';
import { reviewFailure } from './long-task-recovery.js';
import { FAIL_REVIEW_BLOCKER_DECLARATIONS } from './long-task-blockers.js';
import type { Json } from './long-task-types.js';

/** 与 Java 工具枚举对齐，仅作为回环数据。 */
enum Tool {
  Patch = 'gycanvas_free_flow_patch',
  Query = 'gycanvas_free_task_get', Submit = 'gycanvas_free_node_submit', Split = 'gycanvas_split_storyboard_freeform',
}
const model = 'loopback';
const taskId = '9007199254740993';
const failed = { taskId, accepted: true, pending: false, status: 'FAILED' };
const cases = [
  { title: '112 图片过小', tool: Tool.Query, view: { ...failed, nodeId: '112', errorCode: 'INPUT_IMAGE_TOO_SMALL',
    inputIndex: 0, errorSummary: { channelReason: 'INPUT_IMAGE_TOO_SMALL', inputField: 'imageUrls', queueResizeWidth: 300,
      inputPositions: [{ field: 'imageUrls', index: 0 }] } } },
  { title: '114 缺图且明确不可重试', tool: Tool.Submit, view: { nodeId: '114', missingNodeId: '113', accepted: false, pending: true, retryable: false,
    status: 'NOT_SUBMITTED', code: 'MISSING_INPUT_IMAGE', errorCode: 'MISSING_INPUT_IMAGE' } },
  { title: '审核失败', tool: Tool.Query, view: { ...failed, nodeId: '115', errorCode: 'CONTENT_REJECTED',
    errorSummary: { channelReason: 'CONTENT_REJECTED' } } },
  { title: '拆镜失败', tool: Tool.Split, view: { code: 'SPLIT_FAILED', errorCode: 'SPLIT_FAILED', retryable: false } },
  { title: '查询失败', tool: Tool.Query, view: { nodeId: '116', taskId, accepted: true, pending: true, status: 'UNKNOWN',
    code: 'TASK_QUERY_FAILED', errorCode: 'TASK_QUERY_FAILED' } },
] as const;

/** 实际执行器经随机回环端口访问模拟目录、模型及工具。 */
async function loopback(t: TestContext, respond: (path: string | undefined, body: Json) => Json) {
  const server = createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const chunk of req.setEncoding('utf8')) raw += chunk;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(respond(req.url, JSON.parse(raw))));
    } catch (error) {
      res.writeHead(500).end();
      throw error;
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const scope = { providerId: 'test-provider', tenantId: 'test-tenant', runId: 'test-run' };
  const execute = createTurnExecutor({ ...scope, baseUrl, token: 'mock-cli', hostToken: 'mock-host' },
    { maxSteps: defaultLimit, maxInputBytes: 100_000, maxCallCostMicros: 1, maxRunCostMicros: 100_000 },
    { url: baseUrl + '/model', token: 'mock-model' });
  const deadlineAt = new Date(Date.now() + 30_000).toISOString();
  const input = { scope, sessionId: 'session', attemptId: 'attempt', claimVersion: 1, deadlineAt,
    signal: new AbortController().signal, continuation: {}, start: { requestId: 'test', goal: '核实结果',
      deadlineAt, scopeRef: 'scope', toolSetRef: 'catalog', locale: 'zh-CN' } };
  return { execute, input };
}

const scenarios = [
  ...cases.map(item => ({ ...item, readOnly: false })),
  ...cases.filter(item => item.view.errorCode === 'TASK_QUERY_FAILED').map(item => ({ ...item, readOnly: true })),
];
for (const { title, tool, view, readOnly } of scenarios) {
  const behavior = readOnly ? '只读同号重新查询' : '未授权重查的同号只重放';
  test(`${title}：下一次模型请求可见详情，首个 FAIL 打回后${behavior}`, async t => {
    const args = 'nodeId' in view ? { nodeId: view.nodeId } : { script: '测试分镜' };
    const tasks = 'taskId' in view ? [{ taskId, status: view.status }] : [];
    const kind = tasks.length ? 'RESULT' : 'REJECTED';
    const call = (id: string) => ({ finish_reason: 'tool_calls', message: {
      content: JSON.stringify({ progress: { purpose: '核实回执' } }),
      tool_calls: [{ id, type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }],
    } });
    const fail = (reason: string, failReview?: Json) => ({ finish_reason: 'stop',
      message: { content: JSON.stringify({ action: 'FAIL', errMsg: reason, reason, failReview }) } });
    const finalReason = '复核后仍受阻';
    const choices = [call('first'), fail('首次失败'), call('repeat'),
      fail(finalReason, { blocker: 'NO_SAFE_ACTION', evidence: view.errorCode })];
    const requests: Json[][] = [];
    const executions: Json[] = [];
    const events: Json[] = [];
    const detail = (operationId: unknown) => tool === Tool.Split ? { ...view, requestId: operationId } : view;
    const latest = { ...failed, nodeId: args.nodeId, errorCode: 'CONTENT_REJECTED',
      errorSummary: { channelReason: 'CONTENT_REJECTED' } };
    const latestTasks = [{ taskId, status: latest.status }];

    /** 捕获实际 HTTP 请求而非执行器内部变量。 */
    function respond(path: string | undefined, body: Json): Json {
      if (path === '/model') {
        requests.push(body.messages as Json[]);
        assert.ok(requests.length <= choices.length);
        return { model, usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 }, choices: [choices[requests.length - 1]] };
      }
      if (path === HOST_ROOT + '/tools/catalog') return { model, modelMode: 'METERED', catalogDigest: 'test-digest',
        contextRefs: {}, rules: '核实事实', allowedTools: [{ name: tool, description: title, parameters: { type: 'object' },
          readOnly, historyPolicy: 'placeholder', historyPlaceholder: '测试历史占位' }] };
      if (path === HOST_ROOT + '/session/events') {
        const sent = body.events as Json[];
        events.push(...sent);
        // FAIL 留证要求 Lens 明确回传本条事件与本次尝试的确认，而不只是 accepted。
        return { accepted: true, recordedEventId: sent[0].id, attemptId: body.attemptId };
      }
      if (path === HOST_ROOT + '/turns/close') return { closed: true };
      assert.equal(path, HOST_ROOT + '/tools/execute');
      executions.push(body);
      if (readOnly && executions.length > 1) return { ok: true, content: JSON.stringify(latest),
        data: { operationId: body.operationId, kind, tasks: latestTasks } };
      return { ok: true, content: JSON.stringify(detail(body.operationId)), data: { operationId: body.operationId, kind, tasks } };
    }

    const { execute, input } = await loopback(t, respond);
    const result = await execute(input);

    assert.equal(executions.length, readOnly ? 2 : 1);
    const { operationId, toolName, toolCallId } = executions[0];
    assert.equal(typeof operationId, 'string');
    assert.equal(toolCallId, 'first');
    assert.equal(toolName, tool);
    assert.deepEqual(executions[0].args, args);
    assert.equal(requests.length, choices.length);
    for (const [index, id] of [[1, 'first'], [3, 'repeat']] as const) {
      const message = requests[index].at(-1);
      assert.equal(message?.role, 'tool');
      assert.equal(message.tool_call_id, id);
      const refresh = readOnly && id === 'repeat';
      assert.deepEqual(JSON.parse(String(message.content)), { content: JSON.stringify(refresh ? latest : detail(operationId)),
        data: { kind, operationId, tasks: refresh ? latestTasks : tasks } });
    }
    assert.match(String(requests[2].at(-2)?.content), /首次失败/);
    assert.deepEqual(requests[2].at(-1), { role: 'user', content: reviewFailure });
    assert.doesNotMatch(JSON.stringify(events), /首次失败/);
    assert.equal(result.decision.action, 'FAIL');
    assert.equal(result.decision.reason, finalReason);

    // 恢复时保留同一逻辑会话。查账摘要没有原诊断，只读工具可重查，写工具绝不重复派发。
    if (!readOnly && tool !== Tool.Submit) return;
    const checked = { operationId, status: 'CONFIRMED', tasks: [{ taskId, status: 'RUNNING' }] };
    requests.length = 0;
    await execute({ ...input, attemptId: 'resume', claimVersion: 2, continuation: { checkedOperations: [checked] } });
    assert.equal(executions.length, readOnly ? 4 : 1);
    for (const index of [1, 3]) {
      const message = requests[index].at(-1);
      assert.equal(message?.role, 'tool');
      assert.deepEqual(JSON.parse(String(message.content)), readOnly ? { content: JSON.stringify(latest),
        data: { kind, operationId, tasks: latestTasks } } : checked);
    }
  });
}

test('114 缺图：复审修正依赖后主动同号提交，受理后同批及后续批次都不再派发', async t => {
  const args = { nodeId: '114' };
  const missing = { ...args, missingNodeId: '113', code: 'MISSING_INPUT_IMAGE', errorCode: 'MISSING_INPUT_IMAGE',
    status: 'NOT_SUBMITTED', accepted: false, pending: true };
  const accepted = { ...args, taskId, status: 'RUNNING', accepted: true, pending: true };
  const tasks = [{ taskId, status: accepted.status }];
  const submit = (id: string) => ({ id, type: 'function', function: { name: Tool.Submit, arguments: JSON.stringify(args) } });
  const batch = (...calls: Json[]) => ({ finish_reason: 'tool_calls', message: { tool_calls: calls } });
  const stop = (decision: Json) => ({ finish_reason: 'stop', message: { content: JSON.stringify(decision) } });
  const patch = { id: 'fix', type: 'function', function: { name: Tool.Patch, arguments: JSON.stringify({ nodeId: missing.missingNodeId }) } };
  const choices = [batch(submit('first'), submit('same-batch')), stop({ action: 'FAIL', errMsg: '上游图片未生成', reason: '缺少依赖图片' }), batch(patch),
    batch(submit('resubmit'), submit('duplicate')), batch(submit('later')),
    stop({ action: 'WAIT', wait: { mode: 'ALL', taskIds: [taskId], timeoutSeconds: 10 } })];
  const messages: Json[][] = [];
  const calls: Json[] = [];
  const { execute, input } = await loopback(t, (path, body) => {
    if (path === '/model') {
      messages.push(body.messages as Json[]);
      assert.ok(messages.length <= choices.length);
      return { model, usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 }, choices: [choices[messages.length - 1]] };
    }
    if (path === HOST_ROOT + '/tools/catalog') return { model, modelMode: 'METERED', catalogDigest: 'test-digest',
      contextRefs: {}, rules: '核实事实', allowedTools: [Tool.Submit, Tool.Patch].map(name => ({
        name, description: name, parameters: { type: 'object' } })) };
    if (path === HOST_ROOT + '/session/events') return { accepted: true };
    if (path === HOST_ROOT + '/turns/close') return { closed: true };
    assert.equal(path, HOST_ROOT + '/tools/execute');
    calls.push(body);
    const { operationId, toolCallId } = body;
    if (toolCallId === 'first') return { ok: true, content: JSON.stringify(missing), data: { operationId, kind: 'REJECTED', tasks: [] } };
    if (toolCallId === 'fix') return { ok: true, content: JSON.stringify({ updated: missing.missingNodeId }),
      data: { operationId, kind: 'RESULT', tasks: [] } };
    return { ok: true, content: JSON.stringify(accepted), data: { operationId, kind: 'ACCEPTED', tasks } };
  });
  const result = await execute(input);
  assert.deepEqual(calls.map(c => c.toolCallId), ['first', 'fix', 'resubmit']);
  assert.deepEqual(calls.map(c => c.toolName), [Tool.Submit, Tool.Patch, Tool.Submit]);
  assert.deepEqual(calls[2].args, calls[0].args);
  const { operationId } = calls[0];
  assert.equal(calls[2].operationId, operationId);
  const initial = messages[1].filter(message => message.role === 'tool');
  assert.deepEqual(initial.map(message => message.tool_call_id), ['first', 'same-batch']);
  for (const message of initial) assert.deepEqual(JSON.parse(String(message.content)), {
    content: JSON.stringify(missing), data: { operationId, kind: 'REJECTED', tasks: [] } });
  assert.equal(messages[2].at(-1)?.content, reviewFailure);
  assert.equal(messages[3].at(-1)?.tool_call_id, 'fix');
  const receipts = messages[5].filter(m => m.role === 'tool').slice(-3);
  assert.deepEqual(receipts.map(m => m.tool_call_id), ['resubmit', 'duplicate', 'later']);
  for (const message of receipts) assert.deepEqual(JSON.parse(String(message.content)), {
    content: JSON.stringify(accepted), data: { operationId, kind: 'ACCEPTED', tasks } });
  assert.equal(result.decision.action, 'WAIT');
  assert.deepEqual(result.taskIds, [taskId]);
});

for (const revise of [false, true]) {
  test(`原位${revise ? '修改描述并' : '同参'}重试：恢复后只派发一次新操作，只等待新任务`, async t => {
    const nodeId = '114';
    const nextId = '9007199254740994';
    const retryPatch = revise ? { prompt: '修订后的角色描述' } : undefined;
    const retry = { nodeId, retryOfTaskId: taskId, ...(revise ? { retryPatch } : {}) };
    const parameters = { type: 'object', required: ['nodeId'], properties: { nodeId: { type: 'string' },
      retryOfTaskId: { type: 'string' }, retryPatch: { type: 'object', properties: { prompt: { type: 'string' } } } } };
    const tool = { name: Tool.Submit, description: '提交节点', parameters };
    const submit = (id: string, args: Json) => ({ finish_reason: 'tool_calls', message: { tool_calls: [
      { id, type: 'function', function: { name: tool.name, arguments: JSON.stringify(args) } },
    ] } });
    const wait = { mode: 'ALL', taskIds: [nextId], timeoutSeconds: 10 };
    const stop = (id: string) => ({ finish_reason: 'stop', message: { content: JSON.stringify({ action: 'WAIT', wait: { ...wait, taskIds: [id] } }) } });
    const choices = [submit('initial', { nodeId }), stop(taskId), submit('old', { nodeId }), submit('retry', retry),
      submit('duplicate', { retryPatch, retryOfTaskId: taskId, nodeId }),
      stop(nextId)];
    const calls: Json[] = [];
    const messages: Json[][] = [];
    const { execute, input } = await loopback(t, (path, body) => {
      if (path === '/model') {
        assert.deepEqual(body.tools, [{ type: 'function', function: tool }]);
        messages.push(body.messages as Json[]);
        const choice = choices.shift();
        assert.ok(choice);
        return { model, usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 }, choices: [choice] };
      }
      if (path === HOST_ROOT + '/tools/catalog') return { model, modelMode: 'METERED', catalogDigest: 'test-digest',
        contextRefs: {}, rules: '核实事实', allowedTools: [tool] };
      if (path === HOST_ROOT + '/session/events') return { accepted: true };
      if (path === HOST_ROOT + '/turns/close') return { closed: true };
      assert.equal(path, HOST_ROOT + '/tools/execute');
      calls.push(body);
      const id = body.toolCallId === 'initial' ? taskId : nextId;
      const tasks = [{ taskId: id, status: 'RUNNING' }];
      return { ok: true, content: JSON.stringify({ nodeId, ...tasks[0] }), data: { operationId: body.operationId, kind: 'ACCEPTED', tasks } };
    });
    assert.deepEqual((await execute(input)).taskIds, [taskId]);
    const checked = { operationId: calls[0].operationId, status: 'CONFIRMED', tasks: [{ taskId, status: 'FAILED' }] };
    const result = await execute({ ...input, attemptId: 'resume', claimVersion: 2, continuation: { checkedOperations: [checked] } });
    assert.deepEqual(calls.map(call => call.toolCallId), ['initial', 'retry']);
    assert.deepEqual(calls[1].args, retry);
    assert.notEqual(calls[0].operationId, calls[1].operationId);
    assert.deepEqual(JSON.parse(String(messages[3].at(-1)?.content)), checked);
    assert.equal(messages[4].at(-1)?.content, messages[5].at(-1)?.content);
    assert.deepEqual(result.taskIds, [nextId]);
    assert.equal(result.decision.action, 'WAIT');
    assert.deepEqual(result.decision.wait, wait);
  });
}

/** 与真实宿主同结构，验证从工具到模型、诊断落账、执行结果三处事实闭环。 */
for (const mode of ['权限拒绝', '业务失败', '查询不明', '无关成功', '宿主回放', '过期确认', '缺少确认', '伪造来源', '敏感摘要', '取消'] as const) {
  test(`严格宿主留证：${mode}`, async t => {
    const rejected = ['权限拒绝', '伪造来源'].includes(mode);
    const status = mode === '查询不明' ? 'UNKNOWN' : mode === '无关成功' ? 'SUCCESS' : 'FAILED';
    const source = rejected ? 'REJECTED' : 'RESULT';
    const blocker = rejected ? 'AUTHORIZATION' : status === 'UNKNOWN' ? 'NO_SAFE_ACTION' : 'TASK_FAILED';
    const contextStatus = rejected ? 'REJECTED' : status;
    const errorCode = rejected ? 'TOOL_ACCESS_DENIED' : status === 'UNKNOWN' ? 'TASK_QUERY_FAILED' : 'CONTENT_REJECTED';
    const abort = new AbortController();
    const emitted: Json[] = [];
    const calls: Json[] = [];
    let modelCount = 0;
    const { input, execute } = await loopback(t, (path, body) => {
      if (path === HOST_ROOT + '/tools/catalog') return { model, modelMode: 'METERED', catalogDigest: 'test-digest',
        failReviewRequired: true, reviewContextRequired: true, failReviewBlockers: FAIL_REVIEW_BLOCKER_DECLARATIONS,
        contextRefs: {}, rules: '核实', allowedTools: [{ name: Tool.Query, readOnly: true,
          parameters: { type: 'object' }, description: '查询' }] };
      if (path === HOST_ROOT + '/session/events') {
        const event = (body.events as Json[])[0];
        if (event.role !== 'assistant') return { accepted: true };
        const content: Json = JSON.parse(String(event.content));
        if (content.action !== 'FAIL') return { accepted: true };
        emitted.push(content);
        if (mode === '取消') abort.abort();
        if (mode === '缺少确认') return { accepted: true };
        return { accepted: true, recordedEventId: event.id, attemptId: mode === '过期确认' ? 'old' : body.attemptId };
      }
      if (path === HOST_ROOT + '/turns/close') return { closed: true };
      if (path === HOST_ROOT + '/tools/execute') {
        calls.push(body);
        const content = rejected ? { code: 'TOOL_ACCESS_DENIED', httpStatus: 403 } : { taskId, status,
          pending: status === 'UNKNOWN', errorCode: status === 'UNKNOWN' ? 'TASK_QUERY_FAILED' : undefined };
        return { ok: true, content: JSON.stringify(content), data: { operationId: body.operationId, kind: source,
          tasks: rejected ? [] : [{ taskId, status }], failBlocker: status === 'SUCCESS' ? undefined : blocker,
          replayed: mode === '宿主回放',
          reviewContext: { step: body.reviewStep, tool: body.toolName, status: contextStatus,
            ...(rejected ? {} : { taskId }), errorCode } } };
      }
      assert.equal(path, '/model');
      modelCount++;
      const stop = (payload: Json) => ({ finish_reason: 'stop', message: { content: JSON.stringify(payload) } });
      const choice = modelCount === 1 ? stop({ action: 'FAIL', errMsg: '输入资料缺失', reason: '未取得输入' })
        : modelCount === 2 ? { finish_reason: 'tool_calls', message: { content: JSON.stringify({ progress: { purpose: '检查失败状态' } }),
          tool_calls: [{ id: 'read', type: 'function', function: { name: Tool.Query, arguments: '{}' } }] } }
        : stop({ action: 'FAIL', errMsg: '当前节点缺少所需资产', reason: '已核实仍有缺口', privateNote: '不可外发', progress: { status: '文'.repeat(300) },
          failReview: { blocker, source, operationId: mode === '伪造来源' ? '1'.repeat(64) : calls[0].operationId,
            context: { step: calls[0].reviewStep, tool: Tool.Query, status: contextStatus,
              ...(rejected ? {} : { taskId }), errorCode }, workflow: '核对当前任务状态',
            gap: '当前节点缺少所需资产', evidence: mode === '敏感摘要' ? 'mock-host' : '宿主未返回成片', requiredFix: '恢复节点输入后重新检查' } });
      return { model, usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 }, choices: [choice] };
    });
    const traces: Json[] = [];
    const turn = execute({ ...input, signal: abort.signal, track: async tracking => { traces.push(tracking.trace); } });
    if (['无关成功', '宿主回放', '伪造来源', '敏感摘要', '查询不明'].includes(mode)) {
      await assert.rejects(turn, /FAIL_REVIEW_INVALID/);
      assert.equal(traces.at(-1)?.reviewIssue, mode === '敏感摘要' ? 'UNSAFE_CONTENT' : 'NO_CONFIRMED_FACT');
      assert.deepEqual(emitted, []);
    } else if (mode === '取消') await assert.rejects(turn, { name: 'AbortError' });
    else if (mode === '过期确认' || mode === '缺少确认') await assert.rejects(turn, /SESSION_EVENT_UNCONFIRMED/);
    else {
      const result = await turn;
      assert.equal(result.failRetryAttemptId, input.attemptId);
      const { errMsg, ...visible } = result.decision;
      assert.equal(errMsg, 'Agent:当前节点缺少所需资产');
      assert.deepEqual(emitted, [visible]);
      assert.doesNotMatch(JSON.stringify(result), /不可外发|truncated/);
      assert.equal((result.decision.failReview as Json).blocker, blocker);
    }
    assert.deepEqual(calls.map(item => item.failReviewBatch), [2]);
  });
}
