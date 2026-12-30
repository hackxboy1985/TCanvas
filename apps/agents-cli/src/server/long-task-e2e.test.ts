import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type RequestListener } from 'node:http';
import { test, type TestContext } from 'node:test';
import { CheckpointCipher } from './background-checkpoint.js';
import { createLongTaskRedis, runKeys } from './long-task-redis.js';
import { createLongTaskHost } from './long-task-service.js';
import { createRunHandler, type Peer } from './long-task-http.js';
import { LongTaskRuntime } from './long-task-runtime.js';
import { RedisRunStore } from './long-task-store.js';
import { MemoryRunStore } from './long-task-test-store.js';
import type { Json, RunStore } from './long-task-types.js';

const scope = { providerId: 'reports', tenantId: 'offline', runId: 'run-export' };
const token = randomUUID(), hostToken = randomUUID(), modelToken = randomUUID();
const tool = { name: 'report_export', description: '导出测试报表', parameters: { type: 'object', properties: {} } };
const fact = { taskId: 'job-1', factId: 'fact-1', status: 'SUCCESS', resultRef: 'file-1' };
const progress = { submitted: [fact.taskId] };
const result = { fileRef: fact.resultRef };

/** 每个端点独占临时回环端口，测试失败时也关闭连接。 */
async function listen(t: TestContext, handler: RequestListener): Promise<string> {
  const server = createServer(handler).listen(0, '127.0.0.1');
  t.after(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

/** 模拟端的协议断言必须回传到测试线程，不能被运行时的失败状态掩盖。 */
async function fixture(t: TestContext, respond: (req: IncomingMessage, body: Json) => Json) {
  const failures: unknown[] = [];
  t.after(() => { assert.deepEqual(failures, []); });
  return listen(t, async (req, res) => {
    try {
      let text = '';
      for await (const chunk of req.setEncoding('utf8')) text += chunk;
      const reply = respond(req, JSON.parse(text));
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply));
    } catch (error) {
      failures.push(error);
      res.writeHead(500).end();
    }
  });
}

/** 宿主以独立的入站凭据调用任意副本，不共享副本内部状态。 */
async function request(url: string, method: string, body?: Json): Promise<Json> {
  const response = await fetch(url, { method, redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`,
      'X-Provider-Id': scope.providerId, 'X-Tenant-Id': scope.tenantId,
      'X-Run-Id': scope.runId, 'X-Request-Id': randomUUID() },
    body: JSON.stringify(body) });
  const reply: Json = await response.json();
  assert.equal(response.status, 200, JSON.stringify(reply));
  return reply;
}

test('跨副本 HTTP：逐条推送脱敏执行日志，通知唤醒另一副本续跑并由宿主验收', async t => {
  const store = new MemoryRunStore(Date.now());
  await runScenario(t, store, store);
});

// 仅显式指定独立测试 Redis URL 时运行，不读取服务配置。
const redisUrl = process.env.AGENTS_LONG_TASK_TEST_REDIS_URL;
test('本机 Redis：独立客户端跨副本 HTTP 唤醒、去重与验收', { skip: !redisUrl }, async t => {
  assert.ok(redisUrl);
  const prefix = `test:${randomUUID()}`, buckets = 8;
  const key = randomBytes(32).toString('hex');
  const errors: Error[] = [];
  const connect = async () => {
    const client = createLongTaskRedis(redisUrl);
    client.on('error', error => errors.push(error));
    t.after(async () => { if (client.isOpen) await client.disconnect(); });
    await client.connect();
    return client;
  };
  const a = await connect(), b = await connect();
  const { run, due } = runKeys(prefix, buckets, scope);
  try {
    await runScenario(t, new RedisRunStore(a, prefix, buckets, new CheckpointCipher(key)),
      new RedisRunStore(b, prefix, buckets, new CheckpointCipher(key)));
    assert.deepEqual(errors, []);
  } finally {
    // 本次随机命名空间只写入这一对同桶键，不清库或扫描其他前缀。
    await a.del([run, due]);
  }
});

/** 两种存储复用同一 HTTP 场景，跨副本可见性由外部请求断言。 */
async function runScenario(t: TestContext, store: RunStore, otherStore: RunStore) {
  const start = { requestId: 'start-1', goal: '导出测试报表', scopeRef: 'owner-1', toolSetRef: 'tools-1',
    limits: { maxSteps: 83, maxTurns: 65 },
    locale: 'zh-CN', expectedDelivery: { type: 'file' }, deadlineAt: new Date(await store.now(scope) + 120000).toISOString() };
  const turns: Json[] = [], closes: Json[] = [], subscriptions: Json[] = [], deliveries: Json[] = [];
  const args = { format: 'csv', apiKey: randomUUID() };
  const hidden = randomUUID(), reasoning = randomUUID(), bearer = randomUUID();
  const logs: Json[] = [];
  const firstIds = ['model:1', 'assistant:1', 'call:1', 'tool:1', 'result:1', 'assistant:2', 'model:2', 'assistant:3'];
  let operationId: unknown;
  const baseUrl = await fixture(t, (req, body) => {
    assert.equal(req.headers.authorization, `Bearer ${hostToken}`);
    assert.equal(req.headers['x-provider-id'], scope.providerId);
    assert.equal(req.headers['x-tenant-id'], scope.tenantId);
    assert.equal(req.headers['x-run-id'], scope.runId);
    assert.ok(req.headers['x-request-id']);
    assert.equal(body.runId, scope.runId);
    switch (`${req.method} ${req.url}`) {
      case 'POST /api/lens/background-long/tools/catalog':
        turns.push(body);
        assert.equal(body.scopeRef, start.scopeRef);
        assert.equal(body.toolSetRef, start.toolSetRef);
        assert.equal(body.claimVersion, turns.length);
        return { catalogDigest: `digest-${turns.length}`, contextRefs: {}, model: 'offline-model', modelMode: 'METERED',
          rules: '只可使用本轮授权的工具', allowedTools: turns.length === 1 ? [tool] : [] };
      case 'POST /api/lens/background-long/session/events': {
        // 每个请求只接收一条日志，身份必须属于尚未关闭的本轮授权。
        assert.equal(turns.length, closes.length + 1);
        const { events, ...identity } = body;
        const expectedIdentity: Record<string, unknown> = { ...(turns.at(-1) as Record<string, unknown>),
          catalogDigest: `digest-${turns.length}` };
        assert.equal(expectedIdentity.modelMode, 'METERED');
        delete expectedIdentity.modelMode;
        // 能力协商只属于开轮请求，不能混入后续身份字段。
        assert.equal(expectedIdentity.reviewContextSupported, true);
        delete expectedIdentity.reviewContextSupported;
        assert.deepEqual(identity, expectedIdentity);
        assert.ok(Array.isArray(events));
        assert.equal(events.length, 1);
        const event: Json = events[0];
        assert.ok(Number.isSafeInteger(event.at));
        assert.equal(typeof event.content, 'string');
        assert.equal(event.role, String(event.id).split(':')[0]);
        if (['call', 'tool', 'result'].includes(String(event.role))) {
          assert.equal(event.callId, 'call-1');
          assert.equal(event.tool, tool.name);
        }
        const payload = JSON.stringify(body);
        for (const secret of [token, hostToken, modelToken, args.apiKey, hidden, reasoning, bearer]) {
          assert.ok(!payload.includes(secret), '事件请求不得包含私有内容或凭据');
        }
        logs.push(event);
        return { accepted: true };
      }
      case 'POST /api/lens/background-long/tools/execute':
        assert.deepEqual(logs.map(log => log.id), firstIds.slice(0, 4));
        assert.deepEqual(body.args, args);
        assert.equal(operationId, undefined);
        assert.equal(body.toolName, tool.name);
        assert.equal(body.toolCallId, 'call-1');
        assert.equal(body.attemptId, turns[0].attemptId);
        assert.equal(body.catalogDigest, 'digest-1');
        assert.ok(typeof body.operationId === 'string' && body.operationId);
        operationId = body.operationId;
        return { ok: true, content: `已受理 Bearer ${bearer} ${hostToken}`, data: { kind: 'ACCEPTED', operationId,
          tasks: [{ taskId: fact.taskId, status: 'RUNNING' }] } };
      case 'POST /api/lens/background-long/turns/close':
        closes.push(body);
        assert.equal(body.attemptId, turns[closes.length - 1].attemptId);
        assert.equal(body.catalogDigest, `digest-${closes.length}`);
        return { closed: true };
      case `PUT /api/lens/background-long/subscriptions/${body.waitId}`:
        assert.equal(closes.length, 1);
        subscriptions.push(body);
        return { runId: scope.runId, waitId: body.waitId, state: 'ACTIVE', specDigest: body.specDigest };
      case `PUT /api/lens/background-long/deliveries/${body.deliveryId}`:
        assert.equal(closes.length, 2);
        assert.deepEqual(body.evidence, { factId: fact.factId, resultRef: fact.resultRef });
        deliveries.push(body);
        return { accepted: true, result };
      default: assert.fail(`非预期宿主请求：${req.method} ${req.url}`);
    }
  });

  let calls = 0;
  const modelUrl = await fixture(t, (req, body) => {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/api/canvas/agent/llm/v1/chat/completions');
    assert.equal(req.headers.authorization, `Bearer ${modelToken}`);
    assert.equal(req.headers['x-long-task-mode'], 'METERED');
    assert.equal(body.model, 'offline-model');
    const messages = body.messages as Json[];
    const input: Json = JSON.parse(String(messages[1].content));
    assert.equal(input.locale, start.locale);
    assert.equal(input.goal, start.goal);
    assert.deepEqual(input.limits, start.limits);
    const continuation = input.continuation as Json;
    const metered = (reply: Json): Json => ({ model: 'offline-model',
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, ...reply });
    const finish = (decision: Json) => metered({ choices: [{ finish_reason: 'stop',
      message: { role: 'assistant', content: JSON.stringify(decision) } }] });
    switch (++calls) {
      case 1:
        assert.deepEqual(body.tools, [{ type: 'function', function: tool }]);
        return metered({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', reasoning_content: reasoning,
          content: JSON.stringify({ progress: { plan: [`<think>${hidden}</think>导出 ${modelToken} ${token}`],
            purpose: '生成报表', todo: ['核实结果'] } }),
          tool_calls: [{ id: 'call-1', type: 'function', function: { name: tool.name, arguments: JSON.stringify(args) } }] } }] });
      case 2: {
        const receipt = messages.at(-1)!;
        assert.equal(receipt.role, 'tool');
        assert.equal(receipt.tool_call_id, 'call-1');
        const { data } = JSON.parse(String(receipt.content)) as { data: { tasks: Json[] } };
        assert.deepEqual(data, { kind: 'ACCEPTED', operationId, tasks: [{ taskId: fact.taskId, status: 'RUNNING' }] });
        return finish({ action: 'WAIT', processedEventIds: [], progress,
          wait: { mode: 'ALL', taskIds: data.tasks.map(task => task.taskId), timeoutSeconds: 60 } });
      }
      case 3: {
        // 续轮仅消费真实通知里的结果引用，不能重发上一轮的导出工具。
        assert.equal(body.tools, undefined);
        assert.deepEqual(continuation.progress, { ...progress, plan: ['导出 … …'], todo: ['核实结果'] });
        assert.equal(continuation.wakeReason, 'ALL_SETTLED');
        const [event] = continuation.events as Json[];
        assert.ok(event.eventId);
        assert.deepEqual(continuation.events, [{ ...fact, eventId: event.eventId }]);
        assert.deepEqual(continuation.deliveredEventIds, [event.eventId]);
        return finish({ action: 'COMPLETE', processedEventIds: [event.eventId],
          evidence: { factId: event.factId, resultRef: event.resultRef } });
      }
      default: assert.fail('不应额外调用模型');
    }
  });

  const peer: Peer = { providerId: scope.providerId, tenantId: scope.tenantId, token, hostToken, baseUrl };
  const limits = { maxSteps: 83, maxInputBytes: 200000, maxCallCostMicros: 1, maxRunCostMicros: 120000 };
  const route = { url: `${modelUrl}/api/canvas/agent/llm/v1/chat/completions`, token: modelToken };
  // 两个副本只共享存储，分别构造端口、执行器、运行时和 HTTP 入口；手动推进调度，不依赖轮询。
  async function replica(owner: string, runStore: RunStore) {
    const runtime = new LongTaskRuntime(runStore, createLongTaskHost(peer, limits, route, 5000),
      { owner, leaseMs: 30000, retryMs: 1000, batch: 1, maxTurns: 60 });
    const handler = createRunHandler(runtime, [peer]);
    const url = await listen(t, async (req, res) => { if (!await handler(req, res)) res.writeHead(404).end(); });
    return { runtime, url: `${url}/internal/background-long/${scope.runId}` };
  }
  const a = await replica('node-a', store), b = await replica('node-b', otherStore);
  const started = await request(a.url, 'PUT', start);
  assert.equal(started.status, 'READY');
  assert.equal(calls, 0);
  await a.runtime.tick();
  assert.deepEqual(logs.map(log => log.id), firstIds);
  assert.equal(logs[0].content, 'offline-model');
  const plan = JSON.parse(String(logs[1].content));
  assert.equal(plan.action, 'PLAN');
  assert.equal(plan.summaryMissing, false);
  assert.match(plan.progress.plan[0], /^导出/u);
  assert.deepEqual(JSON.parse(String(logs[2].content)), { format: args.format });
  assert.equal(logs[3].content, 'TOOL_START');
  assert.match(String(logs[4].content), /^已受理/u);
  const receipt = JSON.parse(String(logs[5].content));
  assert.equal(receipt.action, 'RECEIPT');
  assert.equal(receipt.kind, 'ACCEPTED');
  assert.equal(receipt.callId, logs[2].callId);
  assert.deepEqual(receipt.taskIds, [fact.taskId]);
  assert.equal(JSON.parse(String(logs[7].content)).action, 'WAIT');
  assert.equal((await request(b.url, 'GET')).status, 'WAITING');
  assert.equal(subscriptions.length, 1);
  const [spec] = subscriptions;
  assert.ok(spec.waitId && spec.specDigest);
  assert.equal(spec.mode, 'ALL');
  assert.deepEqual(spec.taskIds, [fact.taskId]);
  const wake = { runId: scope.runId, waitId: spec.waitId, specDigest: spec.specDigest, notificationId: 'notice-1',
    reason: 'ALL_SETTLED', observedAt: new Date(await store.now(scope)).toISOString(),
    facts: [fact], remainingTaskIds: [], unknownTaskIds: [] };
  assert.equal((await request(`${b.url}/wake`, 'POST', wake)).disposition, 'ACCEPTED');
  // 唤醒事实只进入续轮上下文，首次送达和重复通知均不产生执行日志。
  assert.equal(logs.length, firstIds.length);
  assert.equal((await request(`${a.url}/wake`, 'POST', wake)).disposition, 'DUPLICATE');
  assert.equal(logs.length, firstIds.length);
  assert.equal((await request(a.url, 'GET')).status, 'READY');
  assert.equal(calls, 2);
  assert.equal(deliveries.length, 0);
  await b.runtime.tick();
  const done = await request(a.url, 'GET');
  assert.equal(done.status, 'SUCCESS');
  assert.deepEqual(done.result, result);
  assert.equal(turns.length, 2);
  assert.deepEqual(turns.map(turn => turn.sessionId), [started.sessionId, started.sessionId]);
  assert.notEqual(turns[0].attemptId, turns[1].attemptId);
  assert.deepEqual(logs.map(log => log.id), [...firstIds, 'model:1', 'assistant:1']);
  assert.equal(JSON.parse(String(logs.at(-1)!.content)).action, 'COMPLETE');
  assert.equal(deliveries.length, 1);
  assert.ok(deliveries[0].deliveryId);
  assert.equal(calls, 3);
}
