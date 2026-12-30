import assert from 'node:assert/strict';
import { test } from 'node:test';
import { confirmationCorrection, confirmationIssue, confirmationLog, withoutPreviousConfirmation } from './long-task-confirmation.js';
import { withoutFlow } from './long-task-model-recovery.js';
import type { Json } from './long-task-types.js';

test('确认集合只能是本轮 deliveredEventIds 的无重复子集', () => {
  assert.equal(confirmationIssue(undefined, ['1']), undefined);
  assert.equal(confirmationIssue(null, ['1']), undefined);
  assert.equal(confirmationIssue([], ['1']), undefined);
  assert.equal(confirmationIssue(['1'], ['1']), undefined);
  assert.equal(confirmationIssue('1', ['1']), 'NOT_ARRAY');
  assert.equal(confirmationIssue({ 0: '1' }, ['1']), 'NOT_ARRAY');
  assert.equal(confirmationIssue(['1', '1'], ['1']), 'DUPLICATE');
  assert.equal(confirmationIssue(['2'], ['1']), 'NOT_DELIVERED');
  assert.equal(confirmationIssue([1], ['1']), 'NOT_DELIVERED');
});

test('历史 continuation.output 的 processedEventIds 在交给模型前剔除且不修改原对象', () => {
  const original: Json = { deliveredEventIds: [], output: { action: 'WAIT', wait: { mode: 'TIMER', timeoutSeconds: 30 },
    processedEventIds: ['3'], progress: { status: '旧状态' } }, progress: { status: '旧状态' } };
  const visible = withoutPreviousConfirmation(original);
  assert.deepEqual(visible.deliveredEventIds, []);
  assert.equal(Object.hasOwn(visible.output as Json, 'processedEventIds'), false);
  assert.deepEqual((visible.output as Json).wait, { mode: 'TIMER', timeoutSeconds: 30 });
  assert.deepEqual((original.output as Json).processedEventIds, ['3']);
  assert.notEqual(visible, original);
});

test('上下文压缩路径同样剔除历史 processedEventIds', () => {
  const messages: Json[] = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'old' }, { role: 'assistant', content: 'batch' }];
  const out = withoutFlow(messages, {}, {}, { deliveredEventIds: [], output: { action: 'WAIT', processedEventIds: ['3'] },
    flow: { nodes: [] } }, { modelError: { reasonCode: 'MODEL_INPUT_LIMIT' } }, { status: '旧状态' });
  const first = JSON.parse(String(out[1].content)) as Json;
  assert.equal(Object.hasOwn((first.continuation as Json).output as Json, 'processedEventIds'), false);
  assert.deepEqual((first.continuation as Json).deliveredEventIds, []);
  assert.equal(Object.hasOwn(first.continuation as Json, 'flow'), false);
});

test('确认纠错和日志只使用本轮 ID，不回显模型正文', () => {
  assert.match(confirmationCorrection([], 'NOT_DELIVERED'), /本轮 deliveredEventIds=\[\]/u);
  assert.match(confirmationCorrection([], 'NOT_DELIVERED'), /必须是 \[\]/u);
  assert.match(confirmationCorrection(['1'], 'DUPLICATE'), /未列出的事件不能填/u);
  const log = JSON.parse(confirmationLog('run-1', 'WAIT', [], ['3'], 'NOT_DELIVERED')) as Json;
  assert.deepEqual(log, { runId: 'run-1', action: 'WAIT', issue: 'NOT_DELIVERED', deliveredEventIds: [], processedEventIds: ['3'] });
  const bounded = JSON.parse(confirmationLog('run-1', 'WAIT', [], Array.from({ length: 100 }, (_, i) => 'x'.repeat(200) + i), 'NOT_DELIVERED')) as Json;
  assert.equal((bounded.processedEventIds as Json[]).length, 32);
  assert.deepEqual((bounded.processedEventIds as Json[])[0], { type: 'string', length: 201 });
  const unsafe = confirmationLog('run-1', 'WAIT', [], ['secret@token'], 'NOT_DELIVERED');
  assert.equal(unsafe.includes('secret'), false);
  assert.ok(unsafe.includes('"type":"string","length":12'));
});
