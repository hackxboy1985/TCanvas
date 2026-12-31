import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { test } from 'node:test';
import { LongTaskActivity, MAX_ACTIVITY_RUN_ID, MAX_ACTIVITY_TASKS, beginActivityRequest } from './long-task-activity.js';
import { HOST_ROOT, hostRequest, hostTransport } from './long-task-http.js';
import { modelTransport } from './long-task-model-http.js';
import { LongTaskRuntime } from './long-task-runtime.js';
import { MemoryRunStore } from './long-task-test-store.js';
import type { HostPort } from './long-task-types.js';

const idle = { active: 0, modelActive: 0, toolActive: 0, tasks: [], truncated: false };

/** 手动通过检查点，避免依赖请求时长或定时轮询。 */
function gate() {
  let open!: () => void;
  const ready = new Promise<void>(resolve => { open = resolve; });
  return { ready, open };
}

test('只统计已派发槽；并发工具、目录与验收互不串单，重试等待和持久等待不计请求', async t => {
  const activity = new LongTaskActivity();
  const store = new MemoryRunStore();
  const peer = { providerId: 'p', tenantId: 't', baseUrl: 'http://127.0.0.1', token: 'mock-a', hostToken: 'mock-b' };
  const tools = gate(), catalog = gate(), retry = gate(), verifying = gate();
  const entered = gate(), waiting = gate(), checking = gate();
  let calls = 0;
  t.mock.method(hostTransport, 'fetch', async (target: URL) => {
    if (++calls === 3) entered.open();
    if (target.pathname.endsWith('/catalog')) await catalog.ready;
    else { await tools.ready; throw new Error('模拟连接失败'); }
    return new Response('{}');
  });
  const host: HostPort = {
    async execute({ scope, signal }) {
      const send = (action: string) => hostRequest(peer, scope, 'POST', HOST_ROOT + '/tools/' + action, {}, signal);
      if (scope.runId === 'a') {
        await Promise.all([assert.rejects(send('execute'), /UNAVAILABLE/), assert.rejects(send('execute'), /UNAVAILABLE/)]);
        waiting.open();
        await retry.ready;
        return { decision: { action: 'WAIT', wait: { mode: 'TIMER', wakeAfterSeconds: 1 } }, taskIds: [] };
      }
      await send('catalog');
      return { decision: { action: 'COMPLETE', evidence: {} }, taskIds: [] };
    },
    async register() { assert.fail(); },
    async revoke() { assert.fail(); },
    async verify() { checking.open(); await verifying.ready; return { accepted: true, result: { ok: true } }; },
  };
  const runtime = new LongTaskRuntime(store, host, { owner: 'worker', leaseMs: 6000, retryMs: 100, batch: 2 }, activity);
  const scopes = ['a', 'b', 'c'].map(runId => ({ providerId: 'p', tenantId: 't', runId }));
  for (const scope of scopes) await runtime.start(scope, { requestId: scope.runId, scopeRef: 'local', goal: '不可投影',
    deadlineAt: new Date(await store.now(scope) + 60_000).toISOString() });
  assert.deepEqual(activity.snapshot(), idle);
  const before = Date.now();
  try {
    await runtime.dispatch();
    await entered.ready;
    await runtime.dispatch();
    const snap = activity.snapshot();
    const [a, b] = snap.tasks;
    assert.ok(a.startedAt >= before && b.startedAt >= before);
    assert.deepEqual(snap, { active: 2, modelActive: 0, toolActive: 2, truncated: false, tasks: [
      { runId: 'a', phase: 'TOOL', startedAt: a.startedAt }, { runId: 'b', phase: 'EXECUTING', startedAt: b.startedAt },
    ] });
    tools.open(); catalog.open();
    await Promise.all([waiting.ready, checking.ready]);
    assert.deepEqual(activity.snapshot(), { ...snap, toolActive: 0, tasks: [
      { ...a, phase: 'EXECUTING' }, { ...b, phase: 'VERIFYING' },
    ] });
  } finally {
    tools.open(); catalog.open(); retry.open(); verifying.open();
    await runtime.drain();
  }
  assert.deepEqual(activity.snapshot(), idle);
  assert.equal((await runtime.get(scopes[0])).status, 'WAITING_TIMER');
  assert.equal((await runtime.get(scopes[1])).status, 'SUCCESS');
  assert.equal((await runtime.get(scopes[2])).status, 'READY');
});

test('模型等待响应头和正文期间均在途，完成或中止后只释放一次', { timeout: 5000 }, async t => {
  const activity = new LongTaskActivity();
  const slot = activity.open('model');
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  for (const abort of [false, true]) {
    const incoming = new Promise<ServerResponse>(resolve => server.once('request', (_, res) => resolve(res)));
    const controller = new AbortController();
    const pending: Promise<Response> = slot.run(() => modelTransport.fetch(`http://127.0.0.1:${address.port}/model`, {
      method: 'POST', redirect: 'error', signal: controller.signal, body: '{}', headers: {},
    }));
    const response = await incoming;
    assert.equal(activity.snapshot().modelActive, 1);
    response.flushHeaders();
    const reading = (await pending).text();
    assert.equal(activity.snapshot().tasks[0].phase, 'MODEL');
    if (abort) {
      const closed = once(response, 'close');
      controller.abort();
      await assert.rejects(reading);
      await closed;
    } else {
      response.end('{}');
      assert.equal(await reading, '{}');
    }
    assert.equal(activity.snapshot().modelActive, 0);
    assert.equal(activity.snapshot().tasks[0].phase, 'ADVANCING');
  }
  slot.release();
  assert.deepEqual(activity.snapshot(), idle);
});

test('非法与超量明细不外发，计数完整；释放后旧回调不影响同号新槽', () => {
  const activity = new LongTaskActivity();
  assert.equal(beginActivityRequest('TOOL'), undefined);
  const old = activity.open('same');
  const finish = old.run(() => beginActivityRequest('MODEL'));
  old.release();
  const fresh = activity.open('same');
  finish?.();
  finish?.();
  assert.equal(activity.snapshot().modelActive, 0);
  activity.open('含敏感空格 /');
  activity.open('x'.repeat(MAX_ACTIVITY_RUN_ID + 1));
  for (let i = 0; i < MAX_ACTIVITY_TASKS; i++) activity.open(String(i)).run(() => beginActivityRequest('TOOL'));
  const snap = activity.snapshot();
  assert.equal(snap.active, MAX_ACTIVITY_TASKS + 3);
  assert.equal(snap.toolActive, MAX_ACTIVITY_TASKS);
  assert.equal(snap.tasks.length, MAX_ACTIVITY_TASKS);
  assert.equal(snap.tasks[1].runId, '0');
  assert.equal(snap.truncated, true);
  fresh.release();
});