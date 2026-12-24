import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareWait, validateWake } from './long-task-wait.js';
import type { Json } from './long-task-types.js';

const scope = { providerId: 'p', tenantId: 't', runId: 'r1' };
const now = Date.parse('2026-12-24T04:50:00Z');
const taskIds = ['tA', 'tB'];
const wait = { mode: 'ALL', taskIds, timeoutSeconds: 600 };
const prepare = (change: Json = {}, excluded: string[] = [], deadline = now + 900_000) =>
  prepareWait(scope, 'w1', { ...wait, ...change }, taskIds, excluded, 'scope1', now, deadline);
const all = prepare();
const a = { taskId: 'tA', factId: 'fA', status: 'SUCCESS' };
const b = { taskId: 'tB', factId: 'fB', status: 'FAILED' };
const wake = (spec: Json, change: Json = {}) => validateWake(spec, {
  runId: 'r1', waitId: 'w1', notificationId: 'n1', specDigest: spec.specDigest, reason: 'ALL_SETTLED',
  observedAt: '2026-12-24T04:58:00Z', facts: [a, b], remainingTaskIds: [], unknownTaskIds: [], ...change,
});
const reject = (spec: Json, change: Json) =>
  assert.throws(() => wake(spec, change), { message: 'INVALID_WAKE' });

test('固定订阅向量：只使用运行层身份、排除集和绝对期限', () => {
  assert.deepEqual(prepare({ waitId: 'fake', excludedFactIds: ['fB'] }, ['fA']), {
    runId: 'r1', waitId: 'w1', scopeRef: 'scope1', mode: 'ALL', taskIds, excludedFactIds: [],
    deadlineAt: '2026-12-24T05:00:00.000Z',
    specDigest: '1e0434cdff2291a160073037dc9a35f7b63a35eb1138ac98794fdb2535a7ea33',
  });
  assert.equal(prepare({}, [], now + 1).deadlineAt, '2026-12-24T04:50:00.001Z');
  wake(all);
});

test('拒绝越界、重复、非受理任务和非法等待时间', () => {
  for (const ids of [[], ['tA', 'tA'], ['TA'], ['tA', 2], ['other'], null]) {
    assert.throws(() => prepare({ taskIds: ids }), { message: 'INVALID_WAIT' });
  }
  for (const timeoutSeconds of [0, -1, 1.5, '1', Infinity, NaN]) {
    assert.throws(() => prepare({ timeoutSeconds }), { message: 'INVALID_WAIT' });
  }
  for (const excluded of [['fA', 'fA'], ['fA\u001C'], ['\u0085fA'], ['fA\uFEFF'], ['']]) {
    assert.throws(() => prepare({ mode: 'ANY' }, excluded), { message: 'INVALID_WAIT' });
  }
  assert.throws(() => prepare({ mode: 'TIMER' }), { message: 'INVALID_WAIT' });
  assert.throws(() => prepare({}, [], now), { message: 'INVALID_WAIT' });
});

test('通知必须匹配订阅，完整覆盖有序分区且事实编号唯一', () => {
  for (const change of [{ runId: 'r2' }, { waitId: 'w2' }, { notificationId: ' n' }, { specDigest: 'x' },
    { observedAt: '2026-02-30T01:00:00Z' }, { observedAt: '2026-12-24T04:58:00+00:00' },
    { reason: 'ANY_SETTLED' }, { facts: [a] }, { facts: [b, a] }, { facts: [a, b, a] },
    { facts: [a, { ...b, factId: 'fA' }] }, { facts: [a, { ...b, taskId: 'tC' }] },
    { facts: [a, { ...b, status: 'UNKNOWN' }] }, { facts: [a, null] },
    { remainingTaskIds: ['tA'] }, { unknownTaskIds: ['tB'] }]) reject(all, change);
  reject({ ...all, scopeRef: 'other' }, {});
});

test('ANY 只由未排除终态触发，不可漏报已排除项或以耗尽伪装超时', () => {
  const either = prepare({ mode: 'ANY' }, ['fA']);
  const settled = { reason: 'ANY_SETTLED', observedAt: all.deadlineAt };
  wake(either, { ...settled, facts: [a, { ...b, status: 'CANCELLED' }] });
  reject(either, { ...settled, facts: [a], remainingTaskIds: ['tB'] });
  reject(either, { ...settled, facts: [b], remainingTaskIds: ['tA'] });
  reject(either, { ...settled, reason: 'TIMEOUT' });
  const exhausted = prepare({ mode: 'ANY' }, ['fA', 'fB']);
  reject(exhausted, settled);
  reject(exhausted, { ...settled, reason: 'TIMEOUT' });
});

test('超时以宿主观测时刻为准，未决和未知各自保序且条件优先', () => {
  const timeout = { reason: 'TIMEOUT', observedAt: all.deadlineAt, facts: [a], remainingTaskIds: ['tB'], unknownTaskIds: ['tB'] };
  wake(all, timeout);
  wake(prepare({ mode: 'ANY' }, ['fA']), timeout);
  reject(prepare({ mode: 'ANY' }), timeout);
  reject(all, { ...timeout, observedAt: '2026-12-24T04:59:59.999999Z' });
  reject(all, { ...timeout, unknownTaskIds: ['tA'] });
  reject(all, { ...timeout, facts: [], remainingTaskIds: ['tB', 'tA'] });
  reject(all, { ...timeout, facts: [], remainingTaskIds: taskIds, unknownTaskIds: ['tB', 'tA'] });
  reject(all, { reason: 'TIMEOUT', observedAt: all.deadlineAt });
});
