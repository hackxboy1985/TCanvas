import assert from "node:assert/strict";
import { test } from "node:test";
import { CheckpointCipher } from "./background-checkpoint.js";

const key = "aB01".repeat(16);
const identity = "租户甲/任务1";
const cipher = new CheckpointCipher(key);
const failure = { message: "检查点处理失败" };

test("只接受恰好 64 个十六进制字符，不裁剪或忽略非法字符", () => {
  for (const invalid of ["", key.slice(1), key + "0", key + "\n", " " + key, "g" + key.slice(1)]) {
    assert.throws(() => new CheckpointCipher(invalid), failure);
  }
});

test("相同检查点每次使用新随机数，可用相同密钥跨实例还原", () => {
  const value = { secret: "敏感内容", state: [1, null, false] };
  const first = cipher.seal(value, identity);
  const second = cipher.seal(value, identity);
  assert.notEqual(first.slice(0, 16), second.slice(0, 16));
  assert.deepEqual(new CheckpointCipher(key.toLowerCase()).open(first, identity), value);
  assert.deepEqual(cipher.open(second, identity), value);
});

test("错误身份、错误密钥、篡改和非规范编码均拒绝且错误一致", () => {
  const text = cipher.seal("敏感内容", identity);
  assert.throws(() => cipher.open(text, identity + "2"), failure);
  assert.throws(() => new CheckpointCipher("00".repeat(32)).open(text, identity), failure);
  for (const index of [0, 12, 28]) {
    const data = Buffer.from(text, "base64url");
    data[index] ^= 1;
    assert.throws(() => cipher.open(data.toString("base64url"), identity), failure);
  }
  for (const invalid of ["", "敏感内容", text.slice(1), text + "=", text + "\n"]) {
    assert.throws(() => cipher.open(invalid, identity), failure);
  }
});

test("序列化失败不暴露原始异常", () => {
  const value = { toJSON() { throw new Error("敏感内容"); } };
  assert.throws(() => cipher.seal(value, identity), failure);
  assert.throws(() => cipher.seal(undefined, identity), failure);
});

test("按 UTF-8 JSON 字节数允许恰好 8 MiB，拒绝超限输入", () => {
  const value = "中".repeat((8 * 1024 * 1024 - 2) / 3);
  const text = cipher.seal(value, identity);
  assert.equal(cipher.open(text, identity), value);
  assert.throws(() => cipher.seal(value + "x", identity), failure);
  assert.throws(() => cipher.open(text + "A", identity), failure);
});
