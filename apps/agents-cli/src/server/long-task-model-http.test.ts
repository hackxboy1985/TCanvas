import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import { test, type TestContext } from 'node:test';
import { maxResponseBytes, readEnvelope } from './background-response.js';
import { modelTransport } from './long-task-model-http.js';

/** 本地回环只接收一条计量请求，禁止误用全局 fetch。 */
async function loop(t: TestContext, listener: RequestListener) {
  t.mock.method(globalThis, 'fetch', () => assert.fail('不能经过全局 fetch'));
  const server = createServer(listener);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const controller = new AbortController();
  const response = modelTransport.fetch(`http://127.0.0.1:${address.port}/model`, { method: 'POST', redirect: 'error',
    signal: controller.signal, body: '中文', headers: { 'X-Request-Id': 'mock' } });
  return { controller, response };
}

test('正常 200 分块 JSON 响应可由原读取器完整消费', { timeout: 5000 }, async t => {
  const route = '0123456789abcdef'.repeat(4);
  const { controller, response } = await loop(t, (req, res) => {
    assert.equal(req.method, 'POST');
    res.writeHead(200, { 'Content-Type': 'application/json', 'x-long-task-route': route, 'X-Other': 'secret' });
    res.write('{"message":');
    res.end('"已完成"}');
  });
  const reply = await response;
  assert.equal(reply.status, 200);
  assert.deepEqual([...reply.headers], [['x-long-task-route', route]]);
  assert.deepEqual(await readEnvelope(reply, controller.signal, () => controller.signal.throwIfAborted()),
    { message: '已完成' });
});

test('不复制重复、非法或错误响应的路由头', { timeout: 5000 }, async t => {
  const valid = 'a'.repeat(64);
  const cases: [number, string | string[]][] = [
    [200, [valid, valid]], [200, valid.toUpperCase()], [200, valid.slice(1)],
    [200, valid + 'a'], [200, 'g' + valid.slice(1)], [502, valid],
  ];
  for (const [status, route] of cases) {
    await t.test(`${status} ${route}`, async sub => {
      const { response } = await loop(sub, (_, res) => res.writeHead(status, { 'X-Long-Task-Route': route }).end('{}'));
      const reply = await response;
      assert.equal(reply.headers.has('X-Long-Task-Route'), false);
      assert.equal(await reply.text(), '{}');
    });
  }
});

test('101 协议升级立即拒绝并关闭连接，不等待外部中止', { timeout: 5000 }, async t => {
  let closed: Promise<unknown> | undefined;
  const { response } = await loop(t, (req, res) => {
    closed = once(req.socket, 'close');
    res.writeHead(101, { Connection: 'Upgrade', Upgrade: 'websocket' }).flushHeaders();
  });
  await assert.rejects(response, { message: 'INVALID_ENVELOPE' });
  assert.ok(closed);
  await closed;
});

test('收到响应头立即返回，重定向不跟随，取消正文关闭连接', { timeout: 5000 }, async t => {
  let calls = 0;
  let closed: Promise<unknown> | undefined;
  const { response } = await loop(t, (req, res) => {
    calls++;
    assert.equal(req.headers['x-request-id'], 'mock');
    assert.equal(req.headers['content-length'], '6');
    closed = once(res, 'close');
    res.writeHead(307, { Location: '/other' }).flushHeaders();
  });
  const reply = await response;
  assert.equal(reply.status, 307);
  await reply.body!.cancel();
  await closed;
  assert.equal(calls, 1);
});

test('等待响应头及正文期间均可由同一外部信号中止', { timeout: 5000 }, async t => {
  for (const sent of [false, true]) {
    await t.test(sent ? '正文阶段' : '等待响应头', async sub => {
      let closed: Promise<unknown> | undefined;
      const { controller, response } = await loop(sub, (_, res) => {
        closed = once(res, 'close');
        if (sent) res.flushHeaders();
        else controller.abort();
      });
      if (sent) {
        const reading = (await response).text();
        controller.abort();
        await assert.rejects(reading);
      } else {
        await assert.rejects(response, { name: 'AbortError' });
      }
      await closed;
    });
  }
});

test('断流不能当作完整响应；读取超限主动取消', { timeout: 5000 }, async t => {
  for (const large of [false, true]) {
    await t.test(large ? '超限' : '断流', async sub => {
      let closed: Promise<unknown> | undefined;
      const { controller, response } = await loop(sub, (_, res) => {
        closed = once(res, 'close');
        if (large) res.write('x'.repeat(maxResponseBytes + 1));
        else res.write('{}', () => res.destroy());
      });
      const read = readEnvelope(await response, controller.signal, () => controller.signal.throwIfAborted());
      if (large) await assert.rejects(read, /RESPONSE_LIMIT/);
      else await assert.rejects(read);
      await closed;
    });
  }
});
