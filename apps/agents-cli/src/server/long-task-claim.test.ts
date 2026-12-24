import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { claimReady } from './long-task-claim.js';
import { runKeys } from './long-task-cluster.js';

const keys = { run: 'long:{b}:run:k', due: 'long:{b}:due', member: 'k' };
const request = { revision: 7, owner: 'node-a', attemptId: 'turn-a', leaseMs: 5000 };

test('仅提交同槽双键和分类型索引，返回本轮冻结输入与执行权', async () => {
  const result = await claimReady({ eval: async (script, options) => {
    assert.deepEqual(options.keys, [keys.run, keys.due]);
    assert.deepEqual(options.arguments, ['k:READY:7', 'k:LEASE:turn-a', '7', 'node-a', 'turn-a', '5000']);
    assert.match(script, /redis.call\('TIME'\)/u);
    return ['8', '9007199254740991', '1234567890123', 'snapshot:4'];
  } }, keys, request);
  assert.deepEqual(result, { owner: 'node-a', attemptId: 'turn-a', revision: 8, claim: Number.MAX_SAFE_INTEGER,
    leaseUntil: 1234567890123, inputRef: 'snapshot:4' });
  assert.equal(await claimReady({ eval: async () => 0 }, keys, request), null);
});

test('跨槽、空标识、无效租期或版本溢出均不发送', async () => {
  const redis = { eval: async () => assert.fail('不应调用 Redis') };
  for (const change of [{ due: 'long:{x}:due' }, { run: keys.due }, { member: '' }]) {
    await assert.rejects(claimReady(redis, { ...keys, ...change }, request), RangeError);
  }
  for (const change of [{ revision: Number.MAX_SAFE_INTEGER }, { revision: -1 }, { leaseMs: 0 },
    { leaseMs: 1.1 }, { leaseMs: Infinity }, { owner: ' ' }, { attemptId: '' }]) {
    await assert.rejects(claimReady(redis, keys, { ...request, ...change }), RangeError);
  }
});

test('同桶混用租户或环境前缀在执行前被拒绝', async () => {
  const scope = { providerId: 'p', tenantId: 't', runId: 'r' };
  const a = runKeys('dev', 1, scope);
  const b = runKeys('dev', 1, { ...scope, tenantId: 'other' });
  const redis = { eval: async () => assert.fail('不得执行脚本') };
  for (const change of [{ member: b.member }, { run: b.run }, { due: runKeys('prod', 1, scope).due }]) {
    await assert.rejects(claimReady(redis, { ...a, ...change }, request), RangeError);
  }
});

test('断连或响应不明时不授权、不重发', async () => {
  for (const reply of [new Error('断连'), null, 1, ['7', '1', '2', 'ref'], ['8', '9007199254740992', '2', 'ref'],
    ['8', '1', '1e6', 'ref'], ['8', '1', '2', '']]) {
    let calls = 0;
    await assert.rejects(claimReady({ eval: async () => {
      calls++;
      if (reply instanceof Error) throw reply;
      return reply;
    } }, keys, request));
    assert.equal(calls, 1);
  }
});

// 仅显式指定独立测试地址时运行，不读取服务配置，不清空数据库。
const url = process.env.AGENTS_LONG_TASK_TEST_REDIS_URL;
test('独立 Redis：错误类型和溢出不改数据，同一 READY 只有一个节点获权', { skip: !url }, async t => {
  assert.ok(url);
  const { createClient } = await import('redis');
  const prefix = `test:{${randomUUID()}}:`;
  const target = { run: prefix + 'run:k', due: prefix + 'due', member: 'k' };
  const clients = [0, 1].map(() => createClient({ url, disableOfflineQueue: true, socket: { reconnectStrategy: false } }));
  const [a, b] = clients;
  t.after(async () => {
    try { if (a.isReady) await a.del([target.run, target.due]); }
    finally { await Promise.all(clients.filter(c => c.isOpen).map(c => c.disconnect())); }
  });
  await Promise.all(clients.map(c => c.connect()));
  const row = { status: 'READY', sealed: '0', revision: '7', claim: '0', dueAt: '1',
    deadline: String(Number.MAX_SAFE_INTEGER), inputRef: 'snapshot:4' };
  await a.hSet(target.run, row);
  await a.set(target.due, 'wrong-type');
  await assert.rejects(claimReady(a, target, request), /INVALID_CLAIM_TYPE/u);
  assert.deepEqual({ ...await a.hGetAll(target.run) }, row);
  await a.del(target.due);
  await a.zAdd(target.due, [{ score: 1, value: 'k:READY:7' }, { score: 1, value: 'k:TIMER:t' }]);
  await a.hSet(target.run, 'claim', String(Number.MAX_SAFE_INTEGER));
  await assert.rejects(claimReady(a, target, request), /INVALID_CLAIM_STATE/u);
  assert.equal(await a.zScore(target.due, 'k:READY:7'), 1);
  for (const change of [{ sealed: '1' }, { deadline: '1' }, { status: 'RUNNING' }, { revision: '8' }]) {
    await a.hSet(target.run, { ...row, ...change });
    assert.equal(await claimReady(a, target, request), null);
  }
  await a.hSet(target.run, row);
  const results = await Promise.all([claimReady(a, target, request),
    claimReady(b, target, { ...request, owner: 'node-b', attemptId: 'turn-b' })]);
  assert.equal(results.filter(Boolean).length, 1);
  const win = results[0] ?? results[1];
  assert.ok(win);
  assert.deepEqual({ ...await a.hGetAll(target.run) }, { ...row, status: 'RUNNING', revision: '8', claim: '1',
    owner: win.owner, currentAttempt: win.attemptId, frozenInputRef: row.inputRef,
    leaseUntil: String(win.leaseUntil), dueAt: String(win.leaseUntil) });
  assert.equal(await a.zScore(target.due, 'k:READY:7'), null);
  assert.equal(await a.zScore(target.due, `k:LEASE:${win.attemptId}`), win.leaseUntil);
  assert.equal(await a.zScore(target.due, 'k:TIMER:t'), 1);
});
