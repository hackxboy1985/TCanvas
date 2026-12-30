import assert from 'node:assert/strict';
import test from 'node:test';
import { FailureReview } from './long-task-failure-review.js';
import { receiptContext } from './long-task-review-context.js';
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

test('同批可重试或未确认的回执阻断已匹配候选，下一批重新取证后才能引用', () => {
  const context = { step: 1, tool: taskTool, status: 'FAILED', taskId: '42', nodeId: '112', errorCode: 'CONTENT_REJECTED' } as const;
  const data = taskData({ tasks: [{ taskId: '42', status: 'FAILED' }], reviewContext: context });
  const content = JSON.stringify({ taskId: '42', status: 'FAILED', pending: false });
  for (const marker of [{ retryable: true }, { unconfirmed: true }]) {
    const strict = new FailureReview(true, true);
    strict.begin(true);
    strict.record(content, data, taskTool, true, context);
    strict.record(content, { ...data, ...marker, operationId: 'b'.repeat(64) }, taskTool, true, { ...context, step: 2 });
    assert.equal(strict.decision(fail(review({ context, workflow: '核对台词与音效入点' })), first, []), undefined);
    assert.equal(strict.location.reviewContextSource, 'LAST_RECEIPT');
    assert.equal(strict.location.reviewContext?.step, 2);
    strict.begin(true);
    strict.record(content, data, taskTool, true, context);
    assert.ok(strict.decision(fail(review({ context, workflow: '核对台词与音效入点' })), first, []));
    assert.equal(strict.location.reviewContextSource, 'MATCHED');
    assert.doesNotMatch(strict.instruction(), /回执明确可重试/u);
  }
});

test('新协议按真实校验规则定位摘要字段；同批成功回执缺少上下文也清空候选', () => {
  const strict = new FailureReview(true, true);
  const context = { step: 1, tool: taskTool, status: 'FAILED', taskId: '42', nodeId: '112', errorCode: 'CONTENT_REJECTED' } as const;
  strict.begin(true);
  strict.record(JSON.stringify({ taskId: '42', status: 'FAILED', pending: false }),
    taskData({ tasks: [{ taskId: '42', status: 'FAILED' }], reviewContext: context }), taskTool, true, context);
  for (const [value, rule] of [['', 'EMPTY'], ['字'.repeat(201), 'TOO_LONG'], ['首行\n次行', 'MULTILINE'],
    ['查询 gycanvas_free_task_get', 'RESERVED_FORMAT'], ['调用 tapcanvas_project_read', 'RESERVED_FORMAT'],
    ['http://host.invalid', 'LINK'], ['口令', 'CREDENTIAL'], ['参数{}', 'RESERVED_FORMAT'], [' 前置空格', 'OTHER_FORMAT']]) {
    assert.equal(strict.decision(fail(review({ context, evidence: value })), first, ['口令']), undefined);
    assert.deepEqual(strict.format, { reviewField: 'evidence', reviewRule: rule });
  }
  assert.ok(strict.decision(fail(review({ context, workflow: '核对台词与音效入点' })), first, []));
  assert.equal(strict.format, undefined);
  strict.record(JSON.stringify({ status: 'SUCCESS' }), { operationId: 'b'.repeat(64), kind: 'RESULT', tasks: [] }, taskTool, true);
  assert.equal(strict.decision(fail(review({ context, workflow: '核对台词与音效入点' })), first, []), undefined);
  assert.equal(strict.detail, 'NO_FAILURE_RECEIPT');
  assert.equal(strict.location.reviewContextSource, 'LAST_RECEIPT');
});

test('业务环节自由填写且只随已采纳的复核发出，不替代真实定位，也不按环节猜测节点', () => {
  const strict = new FailureReview(true, true);
  const context = { step: 1, tool: taskTool, status: 'FAILED', taskId: '42', errorCode: 'CONTENT_REJECTED' } as const;
  const receipt = taskData({ tasks: [{ taskId: '42', status: 'FAILED' }], reviewContext: context });
  strict.begin(true);
  strict.record(JSON.stringify({ taskId: '42', status: 'FAILED', pending: false }), receipt, taskTool, true,
    receiptContext(receipt, taskTool, 1, []));
  for (const workflow of [undefined, '', ' ', '字'.repeat(201), taskTool, '分行\n说明', '包含测试凭据', 'https://host.invalid']) {
    assert.equal(strict.decision(fail(review({ context, workflow })), first, ['测试凭据']), undefined);
    assert.equal(strict.detail, 'MISSING_WORKFLOW');
    assert.equal(strict.issue, 'MISSING_FIELDS');
    assert.match(strict.instruction(), /failReview[.]workflow.*同轮计划/u);
    assert.deepEqual(strict.location, { reviewContext: context, reviewContextSource: 'MATCHED' });
    assert.doesNotMatch(JSON.stringify(strict.diagnostic), /测试凭据|分行|workflow/u);
  }
  for (const workflow of ['逐帧确认片尾字幕入点', '校对色样', '字'.repeat(200)]) {
    const decision = fail(review({ context, workflow }));
    assert.deepEqual(strict.decision(decision, first, []), decision);
    assert.ok(!JSON.stringify(strict.diagnostic).includes(workflow));
  }
});

test('workflow 不能只填本轮任一授权工具名，普通业务描述与未授权名称可通过', () => {
  const otherTool = 'gycanvas_free_extract_assets';
  const strict = new FailureReview(true, true, [taskTool, otherTool]);
  const context = { step: 1, tool: taskTool, status: 'FAILED', taskId: '42', errorCode: 'CONTENT_REJECTED' } as const;
  const receipt = taskData({ tasks: [{ taskId: '42', status: 'FAILED' }], reviewContext: context });
  strict.begin(true);
  strict.record(JSON.stringify({ taskId: '42', status: 'FAILED', pending: false }), receipt, taskTool, true,
    receiptContext(receipt, taskTool, 1, []));
  for (const workflow of [taskTool, otherTool]) {
    assert.equal(strict.decision(fail(review({ context, workflow })), first, []), undefined);
    assert.equal(strict.detail, 'MISSING_WORKFLOW');
    assert.equal(strict.issue, 'MISSING_FIELDS');
  }
  for (const workflow of ['逐帧确认片尾字幕入点', '核对 gycanvas_free_extract_assets 返回的资产清单', 'gycanvas_unknown_tool']) {
    const decision = fail(review({ context, workflow }));
    assert.deepEqual(strict.decision(decision, first, []), decision);
  }
  for (const workflow of [undefined, '', '字'.repeat(201), '两行\n说明', 'https://host.invalid', '<参数>']) {
    assert.equal(strict.decision(fail(review({ context, workflow })), first, []), undefined);
    assert.equal(strict.detail, 'MISSING_WORKFLOW');
  }
});

test('动态工具的同步拒绝只认本轮宿主签发；标识有界且不接受链接、空白与控制字符', () => {
  const tool = 'Confirm-Clip_Review';
  const context = { step: 2, tool, status: 'REJECTED', nodeId: '场记.甲#2', errorCode: 'TOOL_ACCESS_DENIED' };
  const receipt = { kind: 'REJECTED', operationId: op, tasks: [], failBlocker: 'AUTHORIZATION', reviewContext: context };
  for (const nodeId of ['', '节点 一', '换行\n', 'a\u200fb', '\ud800', '字'.repeat(257), 'https://example.invalid']) {
    assert.equal(receiptContext({ ...receipt, reviewContext: { ...context, nodeId } }, tool, 2, []), undefined);
  }
  const strict = new FailureReview(false, true);
  strict.begin(false);
  strict.record('{}', receipt, tool, false, receiptContext(receipt, tool, 2, []));
  const reference = { source: 'REJECTED', blocker: 'AUTHORIZATION', context };
  assert.equal(strict.decision(fail(review({ ...reference, workflow: tool })), first, []), undefined);
  assert.equal(strict.detail, 'MISSING_WORKFLOW');
  const decision = fail(review({ ...reference, workflow: '终版字幕逐句核对' }));
  assert.deepEqual(strict.decision(decision, first, []), decision);
  strict.begin(false);
  strict.record('{}', { ...receipt, failBlocker: undefined }, tool, false, receiptContext(receipt, tool, 2, []));
  assert.equal(strict.decision(decision, first, []), undefined);
  assert.equal(strict.detail, 'NO_FAILURE_RECEIPT');
});

test('新协议不采纳无回执、无定位、无错误码或从其他步骤复制的失败', () => {
  const strict = new FailureReview(false, true);
  assert.equal(strict.decision(fail(noRead), first, []), undefined);
  assert.equal(strict.detail, 'NO_FAILURE_RECEIPT');
  assert.deepEqual(strict.location, {});
  const context = { step: 2, tool: taskTool, status: 'FAILED', taskId: '42', nodeId: '112', errorCode: 'CONTENT_REJECTED' };
  const receipt = taskData({ tasks: [{ taskId: '42', status: 'FAILED' }] });
  const content = JSON.stringify({ taskId: '42', status: 'FAILED', pending: false });
  for (const changes of [{ tool: 'gycanvas_other' }, { step: 1 }, { step: '2' }, { nodeId: 'secret' }, { taskId: '43' },
    { nodeId: 'https://host.invalid' }, { text: '私密' }, { errorCode: '任意正文' }, { workflow: 'OTHER' }]) {
    assert.equal(receiptContext({ ...receipt, reviewContext: { ...context, ...changes } }, taskTool, 2, ['secret']), undefined);
  }
  for (const changes of [{ errorCode: undefined }, { errorCode: 'UNKNOWN' }, { errorCode: 'FAILED' }]) {
    const data = { ...receipt, reviewContext: { ...context, ...changes } };
    strict.begin(true);
    strict.record(content, data, taskTool, true, receiptContext(data, taskTool, 2, []));
    assert.equal(strict.decision(fail(review({ context: data.reviewContext })), first, []), undefined);
    assert.equal(strict.detail, 'NO_FAILURE_RECEIPT');
    assert.equal(strict.location.reviewContextSource, 'LAST_RECEIPT');
  }
  const data = { ...receipt, reviewContext: context };
  strict.begin(true);
  strict.record(content, data, taskTool, true, receiptContext(data, taskTool, 2, []));
  for (const mismatch of [{ ...context, extra: '私密' }, { ...context, taskId: 42 }, { ...context, step: 1 }]) {
    assert.equal(strict.decision(fail(review({ context: mismatch })), first, []), undefined);
    assert.equal(strict.detail, 'CONTEXT_MISMATCH');
    assert.deepEqual(strict.location, { reviewContext: context, reviewContextSource: 'LAST_RECEIPT' });
  }
  assert.ok(strict.decision(fail(review({ context, workflow: '核对台词与音效入点' })), first, []));
  strict.begin(true);
  assert.equal(strict.decision(fail(review({ context, workflow: '核对台词与音效入点' })), first, []), undefined);
  assert.equal(strict.detail, 'NO_FAILURE_RECEIPT');
  assert.match(strict.instruction(), /仅供定位，不能证明失败/u);
});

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
