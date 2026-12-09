// 数据库连接与建库。node:sqlite（Node 22+ 内置），零原生依赖。
// schema.sql 与基线包逐字节一致（SHA256 1B3648EE…），业务不变量由 DDL 触发器强制。
import { DatabaseSync } from "node:sqlite";
import { readFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const SCHEMA_PATH = join(here, "..", "db", "schema.sql");

export function openDb(path) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL;");
  return db;
}

// 空库建库：执行基线 schema.sql（自带 BEGIN IMMEDIATE/COMMIT）。
export function initSchema(db) {
  db.exec(readFileSync(SCHEMA_PATH, "utf8"));
}

export function isInitialized(db) {
  const r = db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name='app_user'").get();
  return r.n > 0;
}

export function hasAdmin(db) {
  const r = db.prepare("SELECT count(*) AS n FROM app_user WHERE global_role='admin' AND active=1").get();
  return r.n > 0;
}

let singleton = null;
export function getDb() {
  if (!singleton) {
    const path = process.env.JIZHANG_DB || join(process.cwd(), "data", "jizhang.db");
    singleton = openDb(path);
    if (!isInitialized(singleton)) initSchema(singleton);
  }
  return singleton;
}

// 短写事务：BEGIN IMMEDIATE 串行化写入，失败整体回滚。
// 可重入：已在事务内时用 SAVEPOINT，嵌套调用不重复 BEGIN。
let txDepth = 0;
export function tx(db, fn) {
  if (txDepth > 0) {
    const name = "sp" + txDepth;
    db.exec("SAVEPOINT " + name);
    txDepth++;
    try {
      const out = fn();
      db.exec("RELEASE " + name);
      return out;
    } catch (err) {
      try { db.exec("ROLLBACK TO " + name); db.exec("RELEASE " + name); } catch {}
      throw err;
    } finally {
      txDepth--;
    }
  }
  db.exec("BEGIN IMMEDIATE");
  txDepth = 1;
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch {}
    throw err;
  } finally {
    txDepth = 0;
  }
}
