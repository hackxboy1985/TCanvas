import assert from 'node:assert/strict';
import test from 'node:test';
import { FailureReview } from './long-task-failure-review.js';
import type { Json } from './long-task-types.js';

const op = 'a'.repeat(64);
const taskTool = 'gycanvas_free_task_get';
const reason = '复核后仍无法继续';
const first = '首次失败';
const review = (over: Json = {}): Json => ({ blocker: 'TASK_FAILED', source: 'RESULT', operationId: op,
  gap: '节点缺少可用的输入图片', evidence: '宿主回执确认任务已失败', requiredFix: '补齐输入图片后重新提交', ...over });
const fail = (failReview: Json, why = reason): Json => ({ action: 'FAIL', reason: why, failReview });
const taskData = (over: Json = {}): Json => ({ operationId: op, kind: 'RESULT',
  tasks: [{ taskId: 't1', status: 'FAILED' }], failBlocker: 'TASK_FAILED', ...over });
const taskContent = JSON.stringify({ taskId: 't1', status: 'FAILED', pending: false });
const noRead = { blocker: 'NO_SAFE_ACTION', source: 'NO_READ_TOOL',
  gap: '节点缺少可用的输入图片', evidence: '授权目录没有只读工具', requiredFix: '补齐输入图片后重新提交' };

test('NO_READ_TOOL 候选只在无只读工具、未派发时存在，begin 后清空', () => {
  const noTool = new FailureReview(false);
  const ok = noTool.decision(fail(noRead), first, []) as Json | undefined;
  assert.ok(ok);
  assert.deepEqual(ok.failReview, noRead);
  assert.equal(new FailureReview(true).decision(fail(noRead), first, []), undefined);
  noTool.begin(false);
  assert.equal(noTool.decision(fail(noRead), first, []), undefined);
});

test('hasReadTool 不提供 NO_READ_TOOL；REJECTED 候选须精确匹配 source/operationId/blocker', () => {
  const denied = new FailureReview(true);
  denied.begin(false);
  denied.record(JSON.stringify({ code: 'TOOL_ACCESS_DENIED', httpStatus: 403 }),
    { operationId: op, kind: 'REJECTED', tasks: [], failBlocker: 'AUTHORIZATION' }, 'any', false);
  const allowed = review({ blocker: 'AUTHORIZATION', source: 'REJECTED' });
  assert.deepEqual((denied.decision(fail(allowed), first, []) as Json).failReview, allowed);
  assert.equal(denied.decision(fail(review({ blocker: 'NO_SAFE_ACTION', source: 'REJECTED' })), first, []), undefined);
  assert.equal(denied.decision(fail(review({ blocker: 'AUTHORIZATION', source: 'REJECTED', operationId: 'b'.repeat(64) })),
    first, []), undefined);
});

test('TASK_FAILED 候选只能在 FAIL 后带 rechecked 的只读批复核中产生', () => {
  const fr = new FailureReview(true);
  fr.begin(false);
  fr.record(taskContent, taskData(), taskTool, true);
  assert.equal(fr.decision(fail(review()), first, []), undefined);
  fr.begin(true);
  fr.record(taskContent, taskData(), taskTool, true);
  assert.deepEqual((fr.decision(fail(review()), first, []) as Json).failReview, review());
  // 无 failBlocker、错工具名或未确认的任务状态不能形成候选
  fr.begin(true);
  fr.record(taskContent, taskData({ failBlocker: undefined }), taskTool, true);
  assert.equal(fr.decision(fail(review()), first, []), undefined);
  fr.begin(true);
  fr.record(taskContent, taskData(), 'lookup', true);
  assert.equal(fr.decision(fail(review()), first, []), undefined);
});

test('重放、同批重复操作、已受理和在途回执会清空本批候选', () => {
  const ok = new FailureReview(true);
  ok.begin(true);
  ok.record(taskContent, taskData(), taskTool, true);
  ok.record(taskContent, taskData(), taskTool, true);
  assert.equal(ok.decision(fail(review()), first, []), undefined);

  const replayed = new FailureReview(true);
  replayed.begin(true);
  replayed.record(taskContent, taskData({ replayed: true }), taskTool, true);
  assert.equal(replayed.decision(fail(review()), first, []), undefined);

  const running = new FailureReview(true);
  running.begin(true);
  running.record(taskContent, taskData(), taskTool, true);
  running.record(JSON.stringify({ taskId: 't1', status: 'RUNNING' }),
    { operationId: 'c'.repeat(64), kind: 'RESULT', tasks: [{ taskId: 't1', status: 'RUNNING' }] }, taskTool, true);
  assert.equal(running.decision(fail(review()), first, []), undefined);
});

for (const count of [15, 32]) {
  test(`复核 ${count} 条候选按整条展示，保留前 15 条和完整 JSON，不影响省略项校验`, () => {
    const fr = new FailureReview(true);
    fr.begin(true);
    const facts = Array.from({ length: count }, (_, index) => ({
      source: 'REJECTED', operationId: index.toString(16).padStart(64, '0'), blocker: 'NO_SAFE_ACTION',
    }));
    for (const { source, operationId, blocker } of facts) {
      fr.record(JSON.stringify({ code: 'CONFIG_INVALID' }),
        { operationId, kind: source, tasks: [], failBlocker: blocker }, 'lookup', false);
    }
    const initial = fr.instruction();
    assert.equal(fr.decision(fail(review()), first, []), undefined);
    for (const message of [initial, fr.instruction(false, false)]) {
      assert.ok(message.length <= 2400);
      const visible = JSON.parse(message.slice(message.indexOf('[')));
      assert.deepEqual(visible, facts.slice(0, 15));
      assert.ok(message.includes(count === 15 ? '无省略' : `省略末尾 ${count - visible.length} 条`));
    }
    assert.equal(fr.diagnostic.candidateCount, count);
    assert.ok(fr.decision(fail(review(facts.at(-1))), first, []));
  });
}

test('复审被拒的 issue 分为缺字段、不安全文本、无效证据与无确认事实', () => {
  const fr = new FailureReview(true);
  fr.begin(true);
  fr.record(taskContent, taskData(), taskTool, true);
  assert.equal(fr.decision({ action: 'FAIL', reason }, first, []), undefined);
  assert.equal(fr.issue, 'MISSING_FIELDS');
  assert.equal(fr.decision(fail(review({ gap: review().evidence })), first, []), undefined);
  assert.equal(fr.issue, 'INVALID_EVIDENCE');
  assert.equal(fr.decision(fail(review({ evidence: 'password' })), first, []), undefined);
  assert.equal(fr.issue, 'UNSAFE_CONTENT');
  assert.equal(fr.decision(fail(review({ operationId: 'b'.repeat(64) })), first, []), undefined);
  assert.equal(fr.issue, 'NO_CONFIRMED_FACT');
});
