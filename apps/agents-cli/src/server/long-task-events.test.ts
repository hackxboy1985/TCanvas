import assert from 'node:assert/strict';
import test from 'node:test';
import { eventErrorCode, publicDecision, publicPlan, publicReceipt } from './long-task-events.js';

test('查询失败保留协议错误码，不透出附带的异常正文', () => {
  assert.equal(eventErrorCode(new Error('TASK_LOOKUP_FAILED')), 'TASK_LOOKUP_FAILED');
  assert.equal(eventErrorCode(new Error('TASK_LOOKUP_FAILED: private')), 'TURN_FAILED');
});

test('工具批次只投影公开字段，标明摘要缺失和截断，不将注入的状态或证据作为事实', () => {
  for (const text of ['', '普通文本', '{', '{"action":"COMPLETE"}']) {
    assert.deepEqual(JSON.parse(publicPlan(1, text)([])), { action: 'PLAN', batch: 1, progress: {}, summaryMissing: true });
  }
  const raw = { progress: { plan: ['核对', 'https://example.invalid'], purpose: 'password: private',
    todo: [], status: 'private' }, reasoning_content: 'private' };
  assert.deepEqual(JSON.parse(publicPlan(2, JSON.stringify(raw))([])), {
    action: 'PLAN', batch: 2, progress: { plan: ['核对'], todo: [] }, summaryMissing: true, truncated: true,
  });
});

test('回执编号脱敏后不替代真实编号，并限制数量', () => {
  const event = publicReceipt(2, 3, 'call', 'op', 'REPLAY', ['private', 'a'.repeat(257), ...Array(30).fill('task')])(['private']);
  assert.deepEqual(JSON.parse(event), { action: 'RECEIPT', batch: 2, step: 3, callId: 'call', operationId: 'op',
    kind: 'REPLAY', taskIds: Array(10).fill('task'), truncated: true });
});

test('公开进度不透出续轮状态、推理、凭据、链接或参数', () => {
  const decision = { action: 'WAIT', wait: { taskIds: ['private'] }, evidence: 'private', progress: {
    plan: ['执行<think>private</think>', { title: 'private' }, 'https://example.invalid/private',
      'Bearer private', 'password: private', '参数 {"id":"private"}', 'private-key'],
    status: '已核对', todo: ['复查', '<reasoning>private</reasoning>', '//example.invalid/private'],
    reasoning: 'private', args: { raw: 'private' },
  } };
  const before = structuredClone(decision);
  const event = publicDecision(decision)(['private-key']);
  assert.doesNotMatch(event, /private/);
  assert.deepEqual(JSON.parse(event), { action: 'WAIT', truncated: true,
    progress: { plan: ['执行', '…', '…'], status: '已核对', todo: ['复查'] } });
  assert.deepEqual(decision, before);
});

test('转义膨胀与裁剪仍保留三组进度和可解析的完整决策', () => {
  const quote = '"'.repeat(1000);
  const entries = Array(30).fill(quote);
  const event = publicDecision({ action: 'FAIL', reason: quote, progress: {
    plan: entries, status: 'a'.repeat(199) + '📌', todo: entries,
  } })([]);
  assert.ok(event.length <= 16000);
  const expected = Array(12).fill(quote.slice(0, 200));
  assert.deepEqual(JSON.parse(event), { action: 'FAIL', truncated: true, reason: quote.slice(0, 200),
    progress: { plan: expected, status: 'a'.repeat(199), todo: expected } });
});

test('先移除凭据再限长，保留空待办而不推断任务状态', () => {
  const status = 'a'.repeat(196) + 'private-key';
  const event = publicDecision({ action: 'COMPLETE', progress: { status, todo: [] } })(['private-key']);
  assert.deepEqual(JSON.parse(event), { action: 'COMPLETE', progress: { status: 'a'.repeat(196) + '…', todo: [] } });
});


test('公开 FAIL 事件按 V33 白名单投影 failReview，文本经 publicFact 限长脱敏，非法结构整项省略', () => {
  const context = { step: 1, tool: 'gycanvas_free_task_get', status: 'FAILED', taskId: '42', errorCode: 'CONTENT_REJECTED' };
  const failReview = { blocker: 'TASK_FAILED', source: 'RESULT', operationId: 'a'.repeat(64),
    gap: '节点缺少可用的输入图片', evidence: '宿主回执确认任务已失败', requiredFix: '补齐输入图片后重新提交',
    context, workflow: '核对台词与音效入点' };
  assert.deepEqual(JSON.parse(publicDecision({ action: 'FAIL', reason: '无法继续', failReview, secret: '隐私' })([])),
    { action: 'FAIL', reason: '无法继续', failReview });
  const extra = JSON.parse(publicDecision({ action: 'FAIL', reason: '无法继续',
    failReview: { ...failReview, extra: '隐私' } })([]));
  assert.deepEqual(extra.failReview, failReview, '只保留 Java parse 白名单字段');

  const long = JSON.parse(publicDecision({ action: 'FAIL', reason: '无法继续',
    failReview: { ...failReview, evidence: 'a'.repeat(250) } })([]));
  assert.equal(long.failReview, undefined, '超过 publicFact 上限的文本不能截短冒充事实');
  assert.equal(long.truncated, true);

  const credential = JSON.parse(publicDecision({ action: 'FAIL', reason: '无法继续',
    failReview: { ...failReview, evidence: 'password private-key' } })(['private-key']));
  assert.equal(credential.failReview, undefined, '含凭据的 evidence 不得进入事件');
  assert.equal(credential.truncated, true);

  for (const bad of [
    { ...failReview, blocker: 'OTHER' },
    { ...failReview, blocker: undefined },
    { ...failReview, context: undefined },
    { ...failReview, context: { ...context, status: 'UNKNOWN' } },
    { ...failReview, source: 'REJECTED' },
    { ...failReview, operationId: undefined },
    { ...failReview, operationId: 'not-a-receipt' },
    { blocker: 'NO_SAFE_ACTION', source: 'NO_READ_TOOL',
      gap: failReview.gap, evidence: failReview.evidence, requiredFix: failReview.requiredFix },
    { ...failReview, gap: failReview.evidence },
    { ...failReview, requiredFix: '' },
  ]) {
    const value = JSON.parse(publicDecision({ action: 'FAIL', reason: '无法继续', failReview: bad })([]));
    assert.equal(value.failReview, undefined, JSON.stringify(bad));
  }
});

test('公开 FAIL 事件保留 workflow 的业务描述，仍拒绝等于已匹配 context.tool 或格式坏文本', () => {
  const context = { step: 1, tool: 'gycanvas_free_task_get', status: 'FAILED', taskId: '42', errorCode: 'CONTENT_REJECTED' };
  const review = { blocker: 'TASK_FAILED', source: 'RESULT', operationId: 'a'.repeat(64),
    gap: '节点缺少可用的输入图片', evidence: '宿主回执确认任务已失败', requiredFix: '补齐输入图片后重新提交',
    context, workflow: '核对 gycanvas_free_extract_assets 返回的资产清单' };
  assert.deepEqual(JSON.parse(publicDecision({ action: 'FAIL', reason: '无法继续', failReview: review })([])).failReview, review);
  for (const workflow of [context.tool, undefined, '', '字'.repeat(201), '两行\n说明', 'https://host.invalid']) {
    const visible = JSON.parse(publicDecision({ action: 'FAIL', reason: '无法继续',
      failReview: { ...review, workflow } })([]));
    assert.equal(visible.failReview, undefined);
  }
  const credential = JSON.parse(publicDecision({ action: 'FAIL', reason: '无法继续',
    failReview: { ...review, workflow: '包含私密口令' } })(['私密口令']));
  assert.equal(credential.failReview, undefined);
});
