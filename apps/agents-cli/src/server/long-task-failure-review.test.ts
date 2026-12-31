import assert from 'node:assert/strict';
import test from 'node:test';
import { FailureReview } from './long-task-failure-review.js';
import { receiptContext, type ReviewContext } from './long-task-review-context.js';
import type { Json } from './long-task-types.js';

const op = 'a'.repeat(64);
const taskTool = 'gycanvas_free_task_get';
const reason = '复核后仍无法继续';
const first = '首次失败';
const workflow = '核对台词与音效入点';
const context = (over: Json = {}): ReviewContext => ({ step: 1, tool: taskTool, status: 'FAILED', taskId: 't1',
  errorCode: 'CONTENT_REJECTED', ...over }) as unknown as ReviewContext;
const review = (over: Json = {}): Json => ({ blocker: 'TASK_FAILED', source: 'RESULT', operationId: op,
  gap: '节点缺少可用的输入图片', evidence: '宿主回执确认任务已失败', requiredFix: '补齐输入图片后重新提交',
  context: context(), workflow, ...over });
const fail = (failReview: Json, why = reason): Json => ({ action: 'FAIL', errMsg: '宿主确认受阻', reason: why, failReview });
const taskData = (over: Json = {}): Json => ({ operationId: op, kind: 'RESULT',
  tasks: [{ taskId: 't1', status: 'FAILED' }], failBlocker: 'TASK_FAILED', reviewContext: context(), ...over });
const taskContent = JSON.stringify({ taskId: 't1', status: 'FAILED', pending: false });
const noRead = { blocker: 'NO_SAFE_ACTION', source: 'NO_READ_TOOL',
  gap: '节点缺少可用的输入图片', evidence: '授权目录没有只读工具', requiredFix: '补齐输入图片后重新提交' };

test('NO_READ_TOOL 已不是候选；引用它按无效来源拒绝', () => {
  const fr = new FailureReview([]);
  fr.begin();
  assert.equal(fr.decision(fail(noRead), first, []), undefined);
  assert.equal(fr.detail, 'NO_FAILURE_RECEIPT');
  fr.record(taskContent, taskData(), context());
  assert.equal(fr.decision(fail(noRead), first, []), undefined);
  assert.equal(fr.detail, 'INVALID_CLASSIFICATION');
});

test('REJECTED 候选须精确匹配宿主签发的 source/operationId/blocker 与 context', () => {
  const denied = new FailureReview([]);
  const rejected = context({ status: 'REJECTED', errorCode: 'TOOL_ACCESS_DENIED' });
  denied.begin();
  denied.record(JSON.stringify({ code: 'TOOL_ACCESS_DENIED', httpStatus: 403 }),
    { operationId: op, kind: 'REJECTED', tasks: [], failBlocker: 'AUTHORIZATION' }, rejected);
  const allowed = review({ blocker: 'AUTHORIZATION', source: 'REJECTED', context: rejected });
  assert.deepEqual((denied.decision(fail(allowed), first, []) as Json).failReview, allowed);
  assert.equal(denied.decision(fail(review({ blocker: 'NO_SAFE_ACTION', source: 'REJECTED', context: rejected })), first, []), undefined);
  assert.equal(denied.decision(fail(review({ blocker: 'AUTHORIZATION', source: 'REJECTED', context: rejected,
    operationId: 'b'.repeat(64) })), first, []), undefined);
});

test('CREDIT_INSUFFICIENT 候选须由宿主签发 failBlocker 并按 REJECTED 接受', () => {
  const fr = new FailureReview([]);
  const rejected = context({ status: 'REJECTED', errorCode: 'CREDIT_CHECK_FAILED' });
  fr.begin();
  fr.record(JSON.stringify({ code: 'CREDIT_CHECK_FAILED', stage: 'CREDIT_CHECK', acceptance: 'NOT_DISPATCHED' }),
    { operationId: op, kind: 'REJECTED', tasks: [], failBlocker: 'CREDIT_INSUFFICIENT' }, rejected);
  const allowed = review({ blocker: 'CREDIT_INSUFFICIENT', source: 'REJECTED', context: rejected });
  assert.deepEqual((fr.decision(fail(allowed), first, []) as Json).failReview, allowed);
});

test('blocker 枚举以宿主 catalog 传入的声明为准，未声明的取值不能成为候选', () => {
  const rejected = context({ status: 'REJECTED', errorCode: 'CREDIT_CHECK_FAILED' });
  const data = { operationId: op, kind: 'REJECTED', tasks: [], failBlocker: 'CREDIT_INSUFFICIENT' };
  const content = JSON.stringify({ code: 'CREDIT_CHECK_FAILED' });
  const denied = new FailureReview([], ['AUTHORIZATION']);
  denied.begin();
  denied.record(content, data, rejected);
  assert.equal(denied.decision(fail(review({ blocker: 'CREDIT_INSUFFICIENT', source: 'REJECTED', context: rejected })), first, []), undefined);
  const allowed = new FailureReview([], ['CREDIT_INSUFFICIENT']);
  allowed.begin();
  allowed.record(content, data, rejected);
  assert.deepEqual((allowed.decision(fail(review({ blocker: 'CREDIT_INSUFFICIENT', source: 'REJECTED', context: rejected })), first, []) as Json).failReview,
    review({ blocker: 'CREDIT_INSUFFICIENT', source: 'REJECTED', context: rejected }));
});

test('首次 FAIL 仅对 retryable=true 的 blocker 打回复审，确定性 blocker 可直接采纳', () => {
  const rejected = context({ status: 'REJECTED', errorCode: 'CREDIT_CHECK_FAILED' });
  const data = { operationId: op, kind: 'REJECTED', tasks: [], failBlocker: 'CREDIT_INSUFFICIENT' };
  const content = JSON.stringify({ code: 'CREDIT_CHECK_FAILED' });
  const credit = new FailureReview([], ['CREDIT_INSUFFICIENT'], new Set());
  credit.begin(); credit.record(content, data, rejected);
  const creditReview = review({ blocker: 'CREDIT_INSUFFICIENT', source: 'REJECTED', context: rejected });
  for (const errMsg of [undefined, null, 1, {}, '', '  ']) {
    assert.equal(credit.decision({ ...fail(creditReview), errMsg }, undefined, []), undefined);
    assert.equal(credit.issue, 'MISSING_FIELDS');
    assert.equal(credit.detail, undefined);
    assert.equal(Object.hasOwn(credit.diagnostic, 'detail'), false);
  }
  assert.deepEqual((credit.decision(fail(creditReview), undefined, []) as Json).failReview, creditReview);
  const task = new FailureReview([], ['TASK_FAILED'], new Set(['TASK_FAILED']));
  task.begin(); task.record(taskContent, taskData(), context());
  assert.equal(task.decision(fail(review()), undefined, []), undefined);
});

test('TASK_FAILED 候选须由宿主签发 failBlocker 并匹配同一真实任务终态的 context', () => {
  const fr = new FailureReview([]);
  fr.begin();
  fr.record(taskContent, taskData(), context());
  assert.deepEqual((fr.decision(fail(review()), first, []) as Json).failReview, review());
  // 无 failBlocker、任务与上下文不符或缺少上下文都不能形成候选
  fr.begin();
  fr.record(taskContent, taskData({ failBlocker: undefined }), context());
  assert.equal(fr.decision(fail(review()), first, []), undefined);
  fr.begin();
  const other = context({ taskId: 'other' });
  fr.record(taskContent, taskData({ reviewContext: other }), other);
  assert.equal(fr.decision(fail(review({ context: other })), first, []), undefined);
  fr.begin();
  fr.record(taskContent, taskData(), undefined);
  assert.equal(fr.decision(fail(review()), first, []), undefined);
});

test('重放、同批重复操作、已受理和在途回执会清空本批候选', () => {
  const ok = new FailureReview([]);
  ok.begin();
  ok.record(taskContent, taskData(), context());
  ok.record(taskContent, taskData(), context());
  assert.equal(ok.decision(fail(review()), first, []), undefined);

  const replayed = new FailureReview([]);
  replayed.begin();
  replayed.record(taskContent, taskData({ replayed: true }), context());
  assert.equal(replayed.decision(fail(review()), first, []), undefined);

  const running = new FailureReview([]);
  running.begin();
  running.record(taskContent, taskData(), context());
  running.record(JSON.stringify({ taskId: 't1', status: 'RUNNING' }),
    { operationId: 'c'.repeat(64), kind: 'RESULT', tasks: [{ taskId: 't1', status: 'RUNNING' }] },
    context({ status: 'RUNNING' }));
  assert.equal(running.decision(fail(review()), first, []), undefined);
});

for (const count of [15, 32]) {
  test(`复核 ${count} 条候选按整条展示，完整 JSON 不影响省略项校验`, () => {
    const fr = new FailureReview([]);
    fr.begin();
    const facts = Array.from({ length: count }, (_, index) => ({
      source: 'REJECTED', operationId: index.toString(16).padStart(64, '0'), blocker: 'NO_SAFE_ACTION',
      context: context({ status: 'REJECTED', errorCode: 'CONFIG_INVALID' }),
    }));
    for (const { source, operationId, blocker, context: factContext } of facts) {
      fr.record(JSON.stringify({ code: 'CONFIG_INVALID' }),
        { operationId, kind: source, tasks: [], failBlocker: blocker }, factContext);
    }
    const initial = fr.instruction();
    assert.equal(fr.decision(fail(review()), first, []), undefined);
    for (const message of [initial, fr.instruction(false, false)]) {
      assert.ok(message.length <= 2400);
      assert.match(message, /再次 FAIL 必须在顶层提供非空 errMsg.*1–200 字符.*当前语言.*不得写凭据.*否则不会被采纳/u);
      const visible = JSON.parse(message.slice(message.indexOf('['))) as Json[];
      assert.ok(visible.length > 0 && visible.length < count);
      assert.deepEqual(visible, facts.slice(0, visible.length));
      assert.ok(message.includes(`省略末尾 ${count - visible.length} 条`));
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
    const strict = new FailureReview();
    strict.begin();
    strict.record(content, data, context);
    strict.record(content, { ...data, ...marker, operationId: 'b'.repeat(64) }, { ...context, step: 2 });
    assert.equal(strict.decision(fail(review({ context, workflow: '核对台词与音效入点' })), first, []), undefined);
    assert.equal(strict.location.reviewContextSource, 'LAST_RECEIPT');
    assert.equal(strict.location.reviewContext?.step, 2);
    strict.begin();
    strict.record(content, data, context);
    assert.ok(strict.decision(fail(review({ context, workflow: '核对台词与音效入点' })), first, []));
    assert.equal(strict.location.reviewContextSource, 'MATCHED');
    assert.doesNotMatch(strict.instruction(), /回执明确可重试/u);
  }
});

test('新协议按真实校验规则定位摘要字段；同批成功回执缺少上下文也清空候选', () => {
  const strict = new FailureReview();
  const context = { step: 1, tool: taskTool, status: 'FAILED', taskId: '42', nodeId: '112', errorCode: 'CONTENT_REJECTED' } as const;
  strict.begin();
  strict.record(JSON.stringify({ taskId: '42', status: 'FAILED', pending: false }),
    taskData({ tasks: [{ taskId: '42', status: 'FAILED' }], reviewContext: context }), context);
  for (const [value, rule] of [['', 'EMPTY'], ['字'.repeat(201), 'TOO_LONG'], ['首行\n次行', 'MULTILINE'],
    ['查询 gycanvas_free_task_get', 'RESERVED_FORMAT'], ['调用 tapcanvas_project_read', 'RESERVED_FORMAT'],
    ['http://host.invalid', 'LINK'], ['口令', 'CREDENTIAL'], ['参数{}', 'RESERVED_FORMAT'], [' 前置空格', 'OTHER_FORMAT']]) {
    assert.equal(strict.decision(fail(review({ context, evidence: value })), first, ['口令']), undefined);
    assert.deepEqual(strict.format, { reviewField: 'evidence', reviewRule: rule });
  }
  assert.ok(strict.decision(fail(review({ context, workflow: '核对台词与音效入点' })), first, []));
  assert.equal(strict.format, undefined);
  strict.record(JSON.stringify({ status: 'SUCCESS' }), { operationId: 'b'.repeat(64), kind: 'RESULT', tasks: [] });
  assert.equal(strict.decision(fail(review({ context, workflow: '核对台词与音效入点' })), first, []), undefined);
  assert.equal(strict.detail, 'NO_FAILURE_RECEIPT');
  assert.equal(strict.location.reviewContextSource, 'LAST_RECEIPT');
});

test('业务环节自由填写且只随已采纳的复核发出，不替代真实定位，也不按环节猜测节点', () => {
  const strict = new FailureReview();
  const context = { step: 1, tool: taskTool, status: 'FAILED', taskId: '42', errorCode: 'CONTENT_REJECTED' } as const;
  const receipt = taskData({ tasks: [{ taskId: '42', status: 'FAILED' }], reviewContext: context });
  strict.begin();
  strict.record(JSON.stringify({ taskId: '42', status: 'FAILED', pending: false }), receipt,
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
    assert.deepEqual(strict.decision(decision, first, []), { action: 'FAIL', reason, failReview: decision.failReview });
    assert.ok(!JSON.stringify(strict.diagnostic).includes(workflow));
  }
});

test('workflow 不能只填本轮任一授权工具名，普通业务描述与未授权名称可通过', () => {
  const otherTool = 'gycanvas_free_extract_assets';
  const strict = new FailureReview([taskTool, otherTool]);
  const context = { step: 1, tool: taskTool, status: 'FAILED', taskId: '42', errorCode: 'CONTENT_REJECTED' } as const;
  const receipt = taskData({ tasks: [{ taskId: '42', status: 'FAILED' }], reviewContext: context });
  strict.begin();
  strict.record(JSON.stringify({ taskId: '42', status: 'FAILED', pending: false }), receipt,
    receiptContext(receipt, taskTool, 1, []));
  for (const workflow of [taskTool, otherTool]) {
    assert.equal(strict.decision(fail(review({ context, workflow })), first, []), undefined);
    assert.equal(strict.detail, 'MISSING_WORKFLOW');
    assert.equal(strict.issue, 'MISSING_FIELDS');
  }
  for (const workflow of ['逐帧确认片尾字幕入点', '核对 gycanvas_free_extract_assets 返回的资产清单', 'gycanvas_unknown_tool']) {
    const decision = fail(review({ context, workflow }));
    assert.deepEqual(strict.decision(decision, first, []), { action: 'FAIL', reason, failReview: decision.failReview });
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
  const strict = new FailureReview();
  strict.begin();
  strict.record('{}', receipt, receiptContext(receipt, tool, 2, []));
  const reference = { source: 'REJECTED', blocker: 'AUTHORIZATION', context };
  assert.equal(strict.decision(fail(review({ ...reference, workflow: tool })), first, []), undefined);
  assert.equal(strict.detail, 'MISSING_WORKFLOW');
  const decision = fail(review({ ...reference, workflow: '终版字幕逐句核对' }));
  assert.deepEqual(strict.decision(decision, first, []), { action: 'FAIL', reason, failReview: decision.failReview });
  strict.begin();
  strict.record('{}', { ...receipt, failBlocker: undefined }, receiptContext(receipt, tool, 2, []));
  assert.equal(strict.decision(decision, first, []), undefined);
  assert.equal(strict.detail, 'NO_FAILURE_RECEIPT');
});

test('新协议不采纳无回执、无定位、无错误码或从其他步骤复制的失败', () => {
  const strict = new FailureReview();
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
    strict.begin();
    strict.record(content, data, receiptContext(data, taskTool, 2, []));
    assert.equal(strict.decision(fail(review({ context: data.reviewContext })), first, []), undefined);
    assert.equal(strict.detail, 'NO_FAILURE_RECEIPT');
    assert.equal(strict.location.reviewContextSource, 'LAST_RECEIPT');
  }
  const data = { ...receipt, reviewContext: context };
  strict.begin();
  strict.record(content, data, receiptContext(data, taskTool, 2, []));
  for (const mismatch of [{ ...context, extra: '私密' }, { ...context, taskId: 42 }, { ...context, step: 1 }]) {
    assert.equal(strict.decision(fail(review({ context: mismatch })), first, []), undefined);
    assert.equal(strict.detail, 'CONTEXT_MISMATCH');
    assert.deepEqual(strict.location, { reviewContext: context, reviewContextSource: 'LAST_RECEIPT' });
  }
  assert.ok(strict.decision(fail(review({ context, workflow: '核对台词与音效入点' })), first, []));
  strict.begin();
  assert.equal(strict.decision(fail(review({ context, workflow: '核对台词与音效入点' })), first, []), undefined);
  assert.equal(strict.detail, 'NO_FAILURE_RECEIPT');
  assert.match(strict.instruction(), /仅供定位，不能证明失败/u);
});

test('复审被拒的 issue 分为缺字段、不安全文本、无效证据与无确认事实', () => {
  const fr = new FailureReview([]);
  fr.begin();
  fr.record(taskContent, taskData(), context());
  assert.equal(fr.decision({ action: 'FAIL', reason }, first, []), undefined);
  assert.equal(fr.issue, 'MISSING_FIELDS');
  assert.equal(fr.decision(fail(review({ gap: review().evidence })), first, []), undefined);
  assert.equal(fr.issue, 'INVALID_EVIDENCE');
  assert.equal(fr.decision(fail(review({ evidence: 'password' })), first, []), undefined);
  assert.equal(fr.issue, 'UNSAFE_CONTENT');
  assert.equal(fr.decision(fail(review({ operationId: 'b'.repeat(64) })), first, []), undefined);
  assert.equal(fr.issue, 'NO_CONFIRMED_FACT');
});
