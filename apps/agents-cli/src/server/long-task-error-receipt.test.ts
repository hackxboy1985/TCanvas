import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import { createTurnExecutor } from './long-task-executor.js';
import { HOST_ROOT } from './long-task-http.js';
import { defaultLimit } from './long-task-limits.js';
import { reviewFailure } from './long-task-recovery.js';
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
      message: { content: JSON.stringify({ action: 'FAIL', reason, failReview }) } });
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
        events.push(...body.events as Json[]);
        return { accepted: true };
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
  const choices = [batch(submit('first'), submit('same-batch')), stop({ action: 'FAIL', reason: '缺少依赖图片' }), batch(patch),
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
