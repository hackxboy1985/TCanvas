import assert from 'node:assert/strict';
import test from 'node:test';
import { publicDecision, publicPlan, publicReceipt } from './long-task-events.js';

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
