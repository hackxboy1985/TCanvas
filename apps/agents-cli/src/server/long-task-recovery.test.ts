import assert from 'node:assert/strict';
import { test } from 'node:test';
import { InvalidToolArguments, parseTurnCalls } from './long-task-recovery.js';
import type { Json } from './long-task-types.js';

const integer = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const digits = { type: 'string', pattern: '^[1-9][0-9]*$' };
const exact = { anyOf: [digits, integer] };

/** 从原始参数文本进入整批校验，避免测试数据先经过 JavaScript 数值转换。 */
function parse(text: string, field: Json, ids = new Set<string>()) {
  const tool = { name: 'lookup', description: '查询', parameters: { type: 'object', properties: { code: field } } };
  const call = { id: 'a', type: 'function', function: { name: tool.name, arguments: text } };
  const raw = { choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [call] } }] };
  return parseTurnCalls(raw, [tool], ids)?.toolCalls[0].arguments;
}

test('未授权双类型、嵌套同名、无关数字及已加引号的参数原文不变', () => {
  const large = '{"code":99999999999999999}';
  for (const field of [integer, digits, { oneOf: [digits, integer] }, { anyOf: [integer, { type: 'string' }] },
    { anyOf: [digits, { ...integer, maximum: 99 }] }, { anyOf: [digits, { ...integer, minimum: 0 }] }]) {
    assert.equal(parse(large, field), large);
  }
  const untouched = '{ "code":"99999999999999999", "nested":{"code":99999999999999999}, "other":99999999999999999 }';
  assert.equal(parse(untouched, exact), untouched);
});

test('转换顶层长号时其他字段或嵌套仍含不安全整数，整批纠错且不占用调用号', () => {
  const tool = { name: 'lookup', description: '查询', parameters: { type: 'object', properties: { code: exact } } };
  const call = (id: string, text: string) => ({ id, type: 'function', function: { name: tool.name, arguments: text } });
  const ids = new Set<string>();
  const run = (other: string) => parseTurnCalls({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [
    call('a', '{"code":1}'), call('b', `{"code":99999999999999999,"other":${other}}`),
  ] } }] }, [tool], ids);
  for (const other of ['9007199254740993', '{"code":99999999999999999}', '[1,{"value":-9007199254740993}]']) {
    assert.throws(() => run(other), (error: unknown) => error instanceof InvalidToolArguments &&
      error.message === 'INVALID_TOOL_ARGS' && error.position === 2 && error.tool === tool.name);
    assert.equal(ids.size, 0);
  }
  const corrected = run('[{"code":42,"value":1.5},"9007199254740993"]');
  assert.equal(corrected?.toolCalls[1].arguments,
    '{"code":"99999999999999999","other":[{"code":42,"value":1.5},"9007199254740993"]}');
  assert.deepEqual([...ids], ['a', 'b']);
});

test('没有原始词法时拒绝猜测数字，调用号可在纠错后重用', t => {
  const original = JSON.parse;
  const ids = new Set<string>();
  // 模拟不提供 reviver 第三个参数的旧运行时。
  t.mock.method(JSON, 'parse', (text: string, revive?: (this: Json, key: string, value: unknown) => unknown) =>
    original(text, revive && function (this: Json, key: string, value: unknown) { return revive.call(this, key, value); }));
  assert.throws(() => parse('{"code":99999999999999999}', exact, ids), InvalidToolArguments);
  assert.equal(ids.size, 0);
  const quoted = '{"code":"99999999999999999"}';
  assert.equal(parse(quoted, exact, ids), quoted);
});
