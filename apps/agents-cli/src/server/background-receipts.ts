import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute } from "node:path";

export type StoredReceipt = {
  /** Redis 使用服务端租约，SQLite 仍使用同机进程判断。 */
  leaseActive?: boolean;
  attemptId: string;
  scopeHash: string;
  fingerprint: string;
  receiptJson: string;
  expires: number;
};

// 项目仍使用 Node 20 类型声明，只描述这里实际用到的同步接口。
type Database = {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...args: (string | number)[]): Record<string, unknown>[];
    get(...args: (string | number)[]): Record<string, unknown> | undefined;
    run(...args: (string | number)[]): { changes: number };
  };
  close(): void;
};

/** 仅在可信的本机持久目录中创建专用文件，不接管链接或权限过宽的文件。 */
function ensurePrivateFile(path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    closeSync(openSync(path, "wx", 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600) {
    throw new Error("后台回执库必须是权限为 0600 的专用普通文件");
  }
}

/** 单机多进程共享的后台回执，业务层负责判断运行中的任务是否失联。 */
export class BackgroundReceipts {
  private readonly db: Database;

  constructor(path: string) {
    if (!isAbsolute(path)) throw new Error("后台回执库需要绝对路径");
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
      DatabaseSync: new (path: string) => Database;
    };
    ensurePrivateFile(path);
    this.db = new DatabaseSync(path);
    try {
      this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL");
      if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name <> 'background_receipts'").get()) {
        throw new Error("后台回执库不能与其他业务表共用");
      }
      this.db.exec(
        `CREATE TABLE IF NOT EXISTS background_receipts (
          attemptId TEXT PRIMARY KEY NOT NULL,
          scopeHash TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          receiptJson TEXT NOT NULL CHECK (json_valid(receiptJson)),
          expires INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS background_receipts_expires ON background_receipts(expires)`,
      );
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /** 清理已到期的回执；读取时仍校验有效期，避免并发写入造成过期命中。 */
  get(attemptId: string, now: number): StoredReceipt | undefined {
    this.purge(now);
    const row = this.db.prepare(
      "SELECT attemptId, scopeHash, fingerprint, receiptJson, expires FROM background_receipts WHERE attemptId = ? AND expires > ?",
    ).get(attemptId, now);
    return row && { ...row } as StoredReceipt;
  }

  private purge(now: number): void {
    this.db.prepare("DELETE FROM background_receipts WHERE expires <= ?").run(now);
  }

  /** 过期释放和唯一占位在同一写事务内完成，仅占位成功者可启动任务。 */
  reserve(row: StoredReceipt, now: number): boolean {
    if (row.expires <= now) return false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.purge(now);
      const result = this.db.prepare(
        `INSERT INTO background_receipts (attemptId, scopeHash, fingerprint, receiptJson, expires)
         SELECT ?, ?, ?, ?, ? WHERE json_extract(?, '$.status') = 'RUNNING'
         ON CONFLICT(attemptId) DO NOTHING`,
      ).run(row.attemptId, row.scopeHash, row.fingerprint, row.receiptJson, row.expires, row.receiptJson);
      this.db.exec("COMMIT");
      return result.changes === 1;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** 只读标识，按需逐个取检查点，避免一次性装载全部任务正文。 */
  pending(now: number): string[] {
    this.purge(now);
    return this.db.prepare(
      "SELECT attemptId FROM background_receipts WHERE json_extract(receiptJson, '$.status') = 'RUNNING' ORDER BY expires",
    ).all().map(row => String(row.attemptId));
  }

  /** 认领和推进都比较读取时的整条原记录，旧执行者不能覆盖新执行者。 */
  checkpoint(row: StoredReceipt, previous?: string): boolean {
    return this.db.prepare(
      `UPDATE background_receipts SET receiptJson = ?
       WHERE attemptId = ? AND scopeHash = ? AND fingerprint = ?
         AND (? = '' OR receiptJson = ?)
         AND json_extract(receiptJson, '$.status') = 'RUNNING'
         AND json_extract(?, '$.status') = 'RUNNING'`,
    ).run(row.receiptJson, row.attemptId, row.scopeHash, row.fingerprint, previous ?? "", previous ?? "", row.receiptJson).changes === 1;
  }

  /** 单条条件更新裁决并发完成、取消与未知结果，首个终态不可覆盖。 */
  finish(row: StoredReceipt, previous?: string): boolean {
    return this.db.prepare(
      `UPDATE background_receipts SET receiptJson = ?, expires = ?
       WHERE attemptId = ? AND scopeHash = ? AND fingerprint = ?
         AND (? = '' OR receiptJson = ?)
         AND json_extract(receiptJson, '$.status') = 'RUNNING'
         AND json_extract(?, '$.status') IN ('SUCCESS', 'FAILED', 'CANCELLED', 'UNKNOWN')`,
    ).run(row.receiptJson, row.expires, row.attemptId, row.scopeHash, row.fingerprint, previous ?? "", previous ?? "", row.receiptJson).changes === 1;
  }

  /** 释放本实例的连接，不修改未完成的回执。 */
  close(): void {
    this.db.close();
  }
}
