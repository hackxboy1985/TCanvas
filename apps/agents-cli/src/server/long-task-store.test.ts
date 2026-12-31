import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CheckpointCipher } from './background-checkpoint.js';
import { runKeys } from './long-task-redis.js';
import { RedisRunStore } from './long-task-store.js';
import { MemoryRunStore } from './long-task-test-store.js';
import type { Row } from './long-task-types.js';

const scope = { providerId: 'p', tenantId: 't', runId: 'r' };
const row: Row = { status: 'READY', revision: 1, claim: 0, dueAt: 100, deadline: 200, owner: '',
  attemptId: '', leaseUntil: 0, data: { goal: 'private-input' } };
const cipher = new CheckpointCipher('42'.repeat(32));
type Options = { keys: string[]; arguments?: string[] };

/** 不创建连接，只替代客户端边界，检查发送的参数和应答处理。 */
function offline(evaluate: (script: string, options: Options) => unknown, fields: Record<string, string> = {}, buckets = 1) {
  const client = { eval: async (script: string, options: Options) => evaluate(script, options), hGetAll: async () => fields };
  return new RedisRunStore(client as unknown as ConstructorParameters<typeof RedisRunStore>[0], 'dev', buckets, cipher);
}

test('检查点按运行和快照版本加密，租户间不可互换', async () => {
  const keys = runKeys('dev', 1, scope);
  const fields: Record<string, string> = {};
  const store = offline((script, options) => {
    assert.deepEqual(options.keys, [keys.run, keys.due]);
    assert.ok(script.includes("redis.call('TIME')"));
    const args = options.arguments!;
    assert.ok(!JSON.stringify(args).includes('private-input'));
    assert.deepEqual(args.slice(0, 11), [keys.member, '0', '', '0', '', '', '0', 'READY', '1', '100', '200']);
    Object.assign(fields, { status: 'READY', revision: '1', inputRef: '1', dueAt: '100', deadline: '200',
      claim: '0', owner: '', currentAttempt: '', leaseUntil: '0', data: args[11] });
    return 1;
  }, fields);
  assert.equal(await store.load(scope), null);
  assert.equal(await store.create(scope, row), true);
  assert.deepEqual(await store.load(scope), row);
  await assert.rejects(store.load({ ...scope, tenantId: 'other' }));
  fields.inputRef = fields.revision = '2';
  await assert.rejects(store.load(scope));
});

test('封权补发改判时加密快照与替换事件同步使用新说明', async () => {
  const { run } = runKeys('dev', 1, scope);
  const data = { sealPending: true, stopAt: 100, errMsg: '原说明' };
  const fields = { status: 'FAILED', revision: '3', inputRef: '3', claim: '1', owner: '', currentAttempt: 'attempt',
    leaseUntil: '0', dueAt: '0', deadline: '200', data: cipher.seal(data, `${run}:3`) };
  const store = offline((_, options) => {
    fields.data = options.arguments![3];
    fields.revision = fields.inputRef = options.arguments![4];
    return 1;
  }, fields);
  const event = { status: 'FAILED' as const, sessionId: 's', runId: scope.runId, attemptId: 'attempt', claimVersion: 1,
    at: 100, eventId: 'old', sealPending: true, errorCode: 'DEADLINE', errMsg: data.errMsg };
  const replacement = { ...event, eventId: 'new', sealPending: false, errorCode: 'DELIVERY_UNCONFIRMED', errMsg: '无法确认交付结果' };
  await store.confirmOutcome({ scope, key: 'old', event }, undefined, replacement);
  assert.equal((await store.load(scope))?.data.errMsg, replacement.errMsg);
});

test('非法版本或更改执行权不落库；CAS 失败与响应不明分开处理', async () => {
  const store = offline(() => assert.fail('不应出站'));
  const next = { ...row, revision: 2 };
  assert.equal(await store.create(scope, next), false);
  for (const invalid of [row, { ...next, revision: 3 }, { ...next, claim: 1 }, { ...next, deadline: 300 }]) {
    assert.equal(await store.save(scope, row, invalid), false);
  }
  assert.equal(await offline(() => 0).save(scope, row, next), false);
  await assert.rejects(offline(() => null).save(scope, row, next), /INVALID_RUN_RESPONSE/u);
});

test('领取后已被取消不再执行；续租发送执行权三元组，不修改版本', async () => {
  const { run, member } = runKeys('dev', 1, scope);
  const fields = { status: 'CANCELLED', revision: '3', inputRef: '3', claim: '1', owner: '', currentAttempt: '',
    leaseUntil: '0', dueAt: '0', deadline: '200', data: cipher.seal({}, `${run}:3`) };
  const store = offline(() => ['2', '1', '150', '1'], fields);
  assert.equal(await store.claim(scope, 1, 'node', 'attempt', 50), null);
  const lease = offline((script, options) => {
    assert.deepEqual(options.arguments, [`${member}:LEASE:attempt`, 'node', 'attempt', '1', '50']);
    assert.doesNotMatch(script, /revision/u);
    return 1;
  });
  assert.equal(await lease.renew(scope, row, 50), false);
  assert.equal(await lease.renew(scope, { ...row, status: 'RUNNING', claim: 1, revision: 2, owner: 'node',
    attemptId: 'attempt', leaseUntil: 150, dueAt: 150 }, 50), true);
});

test('连续满批不会饿死其他桶，未到期的空结果不阻塞后续桶', async () => {
  const candidates = Array.from({ length: 64 }, (_, n) => ({ ...scope, runId: String(n) }));
  const keys = (s: typeof scope) => runKeys('dev', 2, s);
  const a = candidates.find(s => keys(s).due === 'dev:{0}:due')!;
  const b = candidates.find(s => keys(s).due === 'dev:{1}:due')!;
  let empty = false;
  const store = offline((script, options) => {
    assert.match(script, /ZRANGEBYSCORE/u);
    assert.deepEqual(options.arguments, ['1']);
    if (options.keys[0] === keys(a).due) return empty ? [] : [`${keys(a).member}:READY:1`];
    return [`${keys(b).member}:LEASE:attempt`];
  }, {}, 2);
  assert.deepEqual(await store.due(1), [a]);
  assert.deepEqual(await store.due(1), [b]);
  empty = true;
  assert.deepEqual(await store.due(1), [b]);
  await assert.rejects(offline(() => [`${keys(b).member}:READY:1`], {}, 2).due(1), /INVALID_DUE_BUCKET/u);
});

/** 只构造目标快照，执行权始终交由存储的当前记录判定。 */
function move(previous: Row, status: Row['status'], dueAt = 0): Row {
  return { ...previous, status, dueAt, revision: previous.revision + 1 };
}

test('出站栅栏仅一个胜者，续租后的旧快照不能冻结执行，失租后不能重发', async () => {
  const store = new MemoryRunStore(100);
  await store.create(scope, row);
  const active = await store.claim(scope, 1, 'a', 'one', 10);
  assert.ok(active);
  assert.equal(active.inFlight, false);
  for (const change of [{ owner: 'b' }, { attemptId: 'two' }, { claim: 2 }, { revision: 3 }]) {
    assert.equal(await store.fence(scope, { ...active, ...change }), false);
  }
  assert.deepEqual(await Promise.all([store.fence(scope, active), store.fence(scope, active)]), [true, false]);
  assert.deepEqual(await store.load(scope), { ...active, inFlight: true });
  assert.ok(await store.renew(scope, active, 20));
  store.advance(10);
  assert.equal(await store.save(scope, active, move(active, 'UNKNOWN')), false);
  assert.equal(await store.save(scope, active, move(active, 'READY', 110)), false);
  store.advance(10);
  assert.equal(await store.renew(scope, active, 10), false);
  assert.equal(await store.save(scope, active, move(active, 'READY', 120)), false);
  assert.equal(await store.save(scope, active, move(active, 'FAILED')), false);
  assert.ok(await store.save(scope, active, move(active, 'UNKNOWN')));
});

test('未出站失租可重派一次，原尝试无法抢回执行权', async () => {
  const store = new MemoryRunStore(100);
  await store.create(scope, row);
  const first = await store.claim(scope, 1, 'a', 'one', 10);
  assert.ok(first);
  const ready = move(first, 'READY', 110);
  assert.equal(await store.save(scope, first, ready), false);
  store.advance(10);
  assert.equal(await store.fence(scope, first), false);
  assert.deepEqual(await Promise.all([store.save(scope, first, ready), store.save(scope, first, ready)]), [true, false]);
  const second = await store.claim(scope, ready.revision, 'b', 'two', 200);
  assert.ok(second);
  assert.equal(second.leaseUntil, row.deadline);
  assert.equal(second.claim, first.claim + 1);
  assert.equal(await store.fence(scope, first), false);
  assert.equal(await store.renew(scope, first, 10), false);
  assert.ok(await store.fence(scope, second));
});

test('截止后封单和验收按各自到期时间重试，只允许原交付号完成', async () => {
  const store = new MemoryRunStore(100);
  const verifying: Row = { ...row, status: 'VERIFYING', data: { deliveryId: 'd1' }, dueAt: 210 };
  assert.ok(await store.create(scope, verifying));
  store.advance(100);
  assert.deepEqual(await store.due(1), []);
  store.advance(10);
  assert.deepEqual(await store.due(1), [scope]);
  for (const status of ['READY', 'CANCELLED', 'FAILED'] as const) {
    assert.equal(await store.save(scope, verifying, move(verifying, status)), false);
  }
  const retry = move(verifying, 'VERIFYING', 220);
  assert.equal(await store.save(scope, verifying, { ...retry, data: { deliveryId: 'd2' } }), false);
  assert.ok(await store.save(scope, verifying, retry));
  const stopping = move(retry, 'STOPPING', 230);
  assert.ok(await store.save(scope, retry, stopping));
  assert.deepEqual(await store.due(1), []);
  store.advance(20);
  assert.deepEqual(await store.due(1), [scope]);
  assert.equal(await store.save(scope, stopping, move(stopping, 'SUCCESS')), false);
  assert.equal(await store.save(scope, stopping, move(stopping, 'READY', 230)), false);
  const resumed = move(stopping, 'VERIFYING', 230);
  assert.equal(await store.save(scope, stopping, { ...resumed, data: { deliveryId: 'd2' } }), false);
  assert.ok(await store.save(scope, stopping, resumed));
  assert.ok(await store.save(scope, resumed, move(resumed, 'SUCCESS')));
  assert.deepEqual(await store.due(1), []);
});

test('持久化栅栏使用同槽租约键，出站应答不明时不重发，读取可区分出站阶段', async () => {
  const { run, due, member } = runKeys('dev', 1, scope);
  const fields = { status: 'RUNNING', revision: '2', inputRef: '1', frozenInputRef: '1', phase: 'PENDING',
    claim: '1', owner: 'a', currentAttempt: 'one', leaseUntil: '110', dueAt: '110', deadline: '200',
    data: cipher.seal({}, `${run}:1`) };
  let calls = 0;
  const store = offline((_, args) => {
    calls++;
    assert.deepEqual(args.keys, [run, due]);
    assert.deepEqual(args.arguments, [`${member}:LEASE:one`, 'a', 'one', '1', '2']);
    fields.phase = 'IN_FLIGHT';
    return null;
  }, fields);
  const active = await store.load(scope);
  assert.ok(active && !active.inFlight);
  await assert.rejects(store.fence(scope, active), /INVALID_RUN_RESPONSE/u);
  assert.equal(calls, 1);
  assert.equal((await store.load(scope))?.inFlight, true);
  fields.phase = '';
  await assert.rejects(store.load(scope), /INVALID_RUN_STATE/u);
});
