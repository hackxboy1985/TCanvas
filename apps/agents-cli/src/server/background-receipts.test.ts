import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BackgroundReceipts, type StoredReceipt } from "./background-receipts.js";

const running: StoredReceipt = {
  attemptId: "attempt-1", scopeHash: "scope", fingerprint: "fingerprint",
  receiptJson: JSON.stringify({ status: "RUNNING" }), expires: 100,
};
const done = { ...running, receiptJson: JSON.stringify({ status: "SUCCESS" }), expires: 200 };

/** 每个测试只使用独立临时目录，关闭所有连接后再清理。 */
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "background-receipts-"));
  const path = join(dir, "receipts.sqlite");
  const connections: BackgroundReceipts[] = [];
  t.after(() => {
    for (const db of connections) db.close();
    rmSync(dir, { recursive: true });
  });
  return { path, open() {
    const db = new BackgroundReceipts(path);
    connections.push(db);
    return db;
  } };
}

test("只接受私有绝对路径，不接管链接或公开文件", (t) => {
  const { path } = fixture(t);
  assert.throws(() => new BackgroundReceipts("relative.sqlite"), /绝对路径/);
  writeFileSync(path, "", { mode: 0o600 });
  symlinkSync(path, path + ".link");
  assert.throws(() => new BackgroundReceipts(path + ".link"), /专用/);
  chmodSync(path, 0o644);
  assert.throws(() => new BackgroundReceipts(path), /0600/);
});

test("重启不改写 RUNNING，终态和新期限也可恢复", (t) => {
  const { path, open } = fixture(t);
  const first = new BackgroundReceipts(path);
  try {
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(first.reserve(running, 1), true);
  } finally {
    first.close();
  }
  const second = new BackgroundReceipts(path);
  try {
    assert.deepEqual(second.get(running.attemptId, 2), running);
    assert.equal(second.finish(done), true);
  } finally {
    second.close();
  }
  assert.deepEqual(open().get(done.attemptId, 150), done);
});

test("两个连接只能占位一次，作用域和指纹必须匹配，首个终态胜出", (t) => {
  const { open } = fixture(t);
  const a = open(), b = open();
  assert.equal(a.reserve(done, 1), false);
  assert.equal(a.reserve(running, 1), true);
  assert.equal(b.reserve({ ...running, scopeHash: "other" }, 2), false);
  assert.equal(b.finish({ ...done, scopeHash: "other" }), false);
  assert.equal(b.finish({ ...done, fingerprint: "other" }), false);
  assert.equal(b.finish(running), false);
  assert.equal(b.finish({ ...done, receiptJson: '{"status":"INVALID"}' }), false);
  for (const status of ["CANCELLED", "FAILED", "UNKNOWN", "SUCCESS"]) {
    const terminal = { ...done, receiptJson: JSON.stringify({ status }) };
    assert.equal(b.finish(terminal), true);
    assert.equal(a.finish(done), false);
    assert.deepEqual(a.get(done.attemptId, 3), terminal);
    assert.equal(a.get(done.attemptId, done.expires), undefined);
    assert.equal(b.get(done.attemptId, 3), undefined);
    assert.equal(a.reserve(running, 1), true);
  }
});

test("占位失败回滚过期清理，之后可原子复用到期键", (t) => {
  const db = fixture(t).open();
  assert.equal(db.reserve(running, 1), true);
  const next = { ...running, expires: 300, fingerprint: "next" };
  assert.throws(() => db.reserve({ ...next, receiptJson: "{" }, 100));
  assert.deepEqual(db.get(running.attemptId, 99), running);
  assert.equal(db.reserve(running, 100), false);
  assert.equal(db.reserve(next, 100), true);
  assert.equal(db.finish(done), false);
  assert.deepEqual(db.get(next.attemptId, 100), next);
});
