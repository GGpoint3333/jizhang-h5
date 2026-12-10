import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tx } from './db.mjs';

let journalDepth = 0;
let activeReservations = null;

export function businessDbPath(db) {
  try {
    const row = db.prepare('PRAGMA database_list').all().find((r) => r.name === 'main');
    const file = row?.file || '';
    if (!file || file === ':memory:') return null;
    return file;
  } catch {
    return null;
  }
}

export function sidecarPaths(db) {
  const file = businessDbPath(db);
  if (!file) return null;
  return {
    dbFile: file,
    hwmFile: process.env.JIZHANG_HWM_DB || join(dirname(file), 'hwm', 'hwm.db'),
    journalFile: process.env.JIZHANG_JOURNAL_DB || join(dirname(file), 'journal', 'journal.db'),
  };
}

function openHwmDb(hwmFile) {
  mkdirSync(dirname(hwmFile), { recursive: true });
  const hdb = new DatabaseSync(hwmFile);
  hdb.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
  hdb.exec(`CREATE TABLE IF NOT EXISTS v2_revision_hwm (
    draft_id INTEGER PRIMARY KEY,
    max_revision INTEGER NOT NULL CHECK(max_revision > 0),
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) STRICT;`);
  return hdb;
}

function openJournalDb(journalFile) {
  mkdirSync(dirname(journalFile), { recursive: true });
  const jdb = new DatabaseSync(journalFile);
  jdb.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
  jdb.exec(`CREATE TABLE IF NOT EXISTS journal (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    request_key TEXT NOT NULL,
    actor_id INTEGER NOT NULL,
    action TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('intent','committed','aborted')),
    result_json TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) STRICT;`);
  return jdb;
}

export function ensureHwmAndJournal(db) {
  const paths = sidecarPaths(db);
  if (!paths) return null;
  const hdb = openHwmDb(paths.hwmFile);
  hdb.close();
  const jdb = openJournalDb(paths.journalFile);
  jdb.close();
  return paths;
}

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
}

export function getDraftHwm(db, draftId) {
  const paths = sidecarPaths(db);
  if (!paths || !existsSync(paths.hwmFile)) return 0;
  const hdb = openHwmDb(paths.hwmFile);
  try {
    const row = hdb.prepare('SELECT max_revision FROM v2_revision_hwm WHERE draft_id=?').get(Number(draftId));
    return row ? Number(row.max_revision) : 0;
  } finally {
    hdb.close();
  }
}

export function upsertDraftHwm(db, draftId, revision) {
  const paths = sidecarPaths(db);
  if (!paths) return Number(revision);
  const rev = Math.max(1, Number(revision));
  const hdb = openHwmDb(paths.hwmFile);
  try {
    hdb.prepare(
      `INSERT INTO v2_revision_hwm(draft_id, max_revision, updated_at)
       VALUES(?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(draft_id) DO UPDATE SET
         max_revision = max(max_revision, excluded.max_revision),
         updated_at = CURRENT_TIMESTAMP`
    ).run(Number(draftId), rev);
    return hdb.prepare('SELECT max_revision FROM v2_revision_hwm WHERE draft_id=?').get(Number(draftId)).max_revision;
  } finally {
    hdb.close();
  }
}

export function recordCreatedDraftHwm(db, draftId, revision = 1) {
  return upsertDraftHwm(db, draftId, revision);
}

export function reconcileHwmOnRollback(db, reservations) {
  if (!reservations || reservations.length === 0) return;
  const paths = sidecarPaths(db);
  if (!paths || !existsSync(paths.hwmFile)) return;
  const hdb = openHwmDb(paths.hwmFile);
  try {
    for (const { draftId, reservedRev, prevHwm } of reservations) {
      const curDbRev = hasTable(db, 'v2_draft')
        ? (db.prepare('SELECT revision FROM v2_draft WHERE id=?').get(Number(draftId))?.revision ?? 0)
        : 0;
      const target = Math.max(Number(curDbRev), Number(prevHwm || 0));
      if (target <= 0) {
        hdb.prepare('DELETE FROM v2_revision_hwm WHERE draft_id=? AND max_revision=?')
          .run(Number(draftId), Number(reservedRev));
      } else if (target < reservedRev) {
        hdb.prepare('UPDATE v2_revision_hwm SET max_revision=?, updated_at=CURRENT_TIMESTAMP WHERE draft_id=? AND max_revision=?')
          .run(target, Number(draftId), Number(reservedRev));
      }
    }
  } finally {
    hdb.close();
  }
}

/**
 * M22 §5.7/§5.8: 写草稿前先写高水位（条件抬高），业务失败回滚时按当前业务库真实版本与前值重算，防虚高污染；
 * 重放模式下（replay=true）按日志目标 revision 推进，校验单调递增，待重放完成后统一抬高底线。
 */
export function bumpHwmForWrite(db, draftId, dbRevision) {
  if (globalThis.__JIZHANG_REPLAY_ACTIVE) {
    const mapTarget = globalThis.__JIZHANG_REPLAY_TARGET_REVS?.[String(draftId)];
    const target = mapTarget ?? globalThis.__JIZHANG_REPLAY_TARGET_REV;
    if (target != null) {
      if (Number(target) <= Number(dbRevision)) {
        throw new Error(`REPLAY_REVISION_NON_MONOTONIC: target=${target} <= db=${dbRevision}`);
      }
      return Number(target);
    }
    return Number(dbRevision) + 1;
  }
  const prevHwm = getDraftHwm(db, draftId);
  const nextRev = Math.max(Number(dbRevision), prevHwm) + 1;
  const paths = sidecarPaths(db);
  if (paths) {
    const hdb = openHwmDb(paths.hwmFile);
    try {
      hdb.prepare(
        `INSERT INTO v2_revision_hwm(draft_id, max_revision, updated_at)
         VALUES(?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(draft_id) DO UPDATE SET
           max_revision = excluded.max_revision,
           updated_at = CURRENT_TIMESTAMP
         WHERE max_revision < excluded.max_revision`
      ).run(Number(draftId), nextRev);
    } finally {
      hdb.close();
    }
    if (activeReservations) {
      activeReservations.push({ draftId: Number(draftId), reservedRev: nextRev, prevHwm });
    }
  }
  return nextRev;
}

export function applyHwmFloor(db) {
  const paths = sidecarPaths(db);
  if (!paths || !existsSync(paths.hwmFile) || !hasTable(db, 'v2_draft')) return { lifted: 0 };
  const hdb = openHwmDb(paths.hwmFile);
  let lifted = 0;
  try {
    const hwmRows = hdb.prepare('SELECT draft_id, max_revision FROM v2_revision_hwm').all();
    tx(db, () => {
      for (const h of hwmRows) {
        const cur = db.prepare('SELECT revision FROM v2_draft WHERE id=?').get(h.draft_id);
        if (cur && cur.revision < h.max_revision) {
          db.prepare('UPDATE v2_draft SET revision=? WHERE id=? AND revision<?').run(h.max_revision, h.draft_id, h.max_revision);
          lifted++;
        }
      }
    });
    return { lifted };
  } finally {
    hdb.close();
  }
}

/**
 * Fail-closed startup guard (§5.8):
 * 业务库已有 v2_draft 记录但 hwm.db 缺失时，拒绝启动并要求运维显式执行 init-hwm。
 */
export function assertStartupStores(db) {
  const paths = sidecarPaths(db);
  if (!paths) return null;
  const hasDraftTable = hasTable(db, 'v2_draft');
  const draftCount = hasDraftTable ? db.prepare('SELECT count(*) n FROM v2_draft').get().n : 0;
  if (draftCount > 0 && !existsSync(paths.hwmFile)) {
    const err = new Error(`HWM_MISSING: ${paths.dbFile} has ${draftCount} v2_draft row(s) but ${paths.hwmFile} is missing; run init:hwm`);
    err.code = 'HWM_MISSING';
    throw err;
  }
  ensureHwmAndJournal(db);
  reconcileResidualIntents(db, paths);
  applyHwmFloor(db);
  return paths;
}

export function reconcileResidualIntents(db, paths = sidecarPaths(db)) {
  if (!paths || !existsSync(paths.journalFile)) return { committed: 0, aborted: 0 };
  const jdb = openJournalDb(paths.journalFile);
  let committed = 0;
  let aborted = 0;
  try {
    const intents = jdb.prepare("SELECT seq, actor_id, action, request_key FROM journal WHERE status='intent' ORDER BY seq").all();
    const hasAppliedTable = hasTable(db, 'v2_journal_applied');
    const hasReqTable = hasTable(db, 'v2_request');
    for (const row of intents) {
      const applied = hasAppliedTable
        ? db.prepare('SELECT result_json FROM v2_journal_applied WHERE seq=?').get(row.seq)
        : null;
      if (applied) {
        jdb.prepare("UPDATE journal SET status='committed', result_json=? WHERE seq=? AND status='intent'")
          .run(applied.result_json, row.seq);
        committed++;
        continue;
      }
      const found = hasReqTable
        ? db.prepare('SELECT response_json FROM v2_request WHERE actor_id=? AND action=? AND request_key=?')
            .get(row.actor_id, row.action, row.request_key)
        : null;
      if (found) {
        jdb.prepare("UPDATE journal SET status='committed', result_json=? WHERE seq=? AND status='intent'")
          .run(found.response_json, row.seq);
        committed++;
      } else {
        jdb.prepare("UPDATE journal SET status='aborted', result_json=? WHERE seq=? AND status='intent'")
          .run(JSON.stringify({ error: 'INTERRUPTED' }), row.seq);
        aborted++;
      }
    }
    return { committed, aborted };
  } finally {
    jdb.close();
  }
}

export function initHwmFromDb(db) {
  const paths = sidecarPaths(db);
  if (!paths) throw new Error('BAD_DB_PATH');
  const hdb = openHwmDb(paths.hwmFile);
  let initialized = 0;
  try {
    if (hasTable(db, 'v2_draft')) {
      const rows = db.prepare('SELECT id, revision FROM v2_draft ORDER BY id').all();
      tx(db, () => {
        for (const r of rows) {
          const floor = Number(r.revision) + 1;
          hdb.prepare(
            `INSERT INTO v2_revision_hwm(draft_id, max_revision, updated_at)
             VALUES(?, ?, CURRENT_TIMESTAMP)
             ON CONFLICT(draft_id) DO UPDATE SET
               max_revision = max(max_revision, excluded.max_revision),
               updated_at = CURRENT_TIMESTAMP`
          ).run(r.id, floor);
          const actual = hdb.prepare('SELECT max_revision FROM v2_revision_hwm WHERE draft_id=?').get(r.id).max_revision;
          db.prepare('UPDATE v2_draft SET revision=? WHERE id=?').run(actual, r.id);
          initialized++;
        }
      });
    }
  } finally {
    hdb.close();
  }
  const jdb = openJournalDb(paths.journalFile);
  jdb.close();
  return { hwmFile: paths.hwmFile, journalFile: paths.journalFile, initialized };
}

export function setLastJournalSeq(db, seq) {
  if (!hasTable(db, 'v2_meta')) return;
  db.prepare(
    `INSERT INTO v2_meta(key, value) VALUES('last_journal_seq', ?)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value`
  ).run(String(seq));
}

export function recordJournalApplied(db, seq, action, requestKey, result) {
  if (!hasTable(db, 'v2_journal_applied')) return;
  db.prepare(
    `INSERT OR IGNORE INTO v2_journal_applied(seq, action, request_key, result_json) VALUES(?, ?, ?, ?)`
  ).run(Number(seq), String(action), String(requestKey || ''), JSON.stringify(result ?? {}));
}

export function getLastJournalSeq(db) {
  if (!hasTable(db, 'v2_meta')) return 0;
  const row = db.prepare("SELECT value FROM v2_meta WHERE key='last_journal_seq'").get();
  return row ? Number(row.value) : 0;
}

export function readCommittedJournalAfter(db, afterSeq) {
  const paths = sidecarPaths(db);
  if (!paths || !existsSync(paths.journalFile)) return [];
  const jdb = openJournalDb(paths.journalFile);
  try {
    return jdb.prepare(
      "SELECT seq, request_key, actor_id, action, payload_json, result_json FROM journal WHERE status='committed' AND seq>? ORDER BY seq"
    ).all(Number(afterSeq || 0));
  } finally {
    jdb.close();
  }
}

/**
 * M22 重做日志外包：write 动作先写 journal(intent)，在业务库事务内同步写 v2_meta.last_journal_seq 与 v2_journal_applied；
 * 提交成功后改 committed，失败改 aborted 并回算退回本次 HWM 预占（防止业务失败污染高水位）。
 */
export function withJournal(db, user, action, requestKey, payload, work) {
  if (payload && typeof payload === 'object' && 'password' in payload) {
    throw new Error('PLAINTEXT_PASSWORD_FORBIDDEN_IN_JOURNAL');
  }
  if (journalDepth > 0) return work();
  const paths = sidecarPaths(db);
  if (!paths) return work();

  if (globalThis.__JIZHANG_REPLAY_ACTIVE) {
    journalDepth++;
    try {
      return tx(db, () => {
        const res = work();
        if (globalThis.__JIZHANG_REPLAY_SEQ != null) {
          setLastJournalSeq(db, globalThis.__JIZHANG_REPLAY_SEQ);
          recordJournalApplied(db, globalThis.__JIZHANG_REPLAY_SEQ, action, requestKey, res);
        }
        return res;
      });
    } finally {
      journalDepth--;
    }
  }

  const jdb = openJournalDb(paths.journalFile);
  const info = jdb.prepare(
    `INSERT INTO journal(request_key, actor_id, action, payload_json, status)
     VALUES(?, ?, ?, ?, 'intent')`
  ).run(String(requestKey || ''), Number(user?.id || 0), String(action), JSON.stringify(payload ?? {}));
  const seq = Number(info.lastInsertRowid);
  jdb.close();

  journalDepth++;
  const prevReservations = activeReservations;
  const myReservations = [];
  activeReservations = myReservations;
  try {
    const result = tx(db, () => {
      const res = work();
      setLastJournalSeq(db, seq);
      recordJournalApplied(db, seq, action, requestKey, res);
      return res;
    });
    const jdb2 = openJournalDb(paths.journalFile);
    try {
      jdb2.prepare("UPDATE journal SET status='committed', result_json=? WHERE seq=? AND status='intent'")
        .run(JSON.stringify(result ?? {}), seq);
    } finally {
      jdb2.close();
    }
    return result;
  } catch (err) {
    reconcileHwmOnRollback(db, myReservations);
    const jdb2 = openJournalDb(paths.journalFile);
    try {
      jdb2.prepare("UPDATE journal SET status='aborted', result_json=? WHERE seq=? AND status='intent'")
        .run(JSON.stringify({ error: err?.code || String(err?.message || err) }), seq);
    } finally {
      jdb2.close();
    }
    throw err;
  } finally {
    activeReservations = prevReservations;
    journalDepth--;
  }
}

export function verifyBackupExcludesSidecars(backupPath, { hwmPath, journalPath } = {}) {
  if (!existsSync(backupPath)) throw new Error('BACKUP_NOT_FOUND');
  const absBak = resolve(backupPath);
  if (hwmPath && dirname(absBak) === dirname(resolve(hwmPath))) {
    throw new Error('BACKUP_DIR_CONTAINS_HWM');
  }
  if (journalPath && dirname(absBak) === dirname(resolve(journalPath))) {
    throw new Error('BACKUP_DIR_CONTAINS_JOURNAL');
  }
  const bdb = new DatabaseSync(absBak, { readOnly: true });
  try {
    const tables = bdb.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map((r) => r.name);
    if (tables.includes('v2_revision_hwm')) throw new Error('BACKUP_CONTAINS_HWM_TABLE');
    if (tables.includes('journal')) throw new Error('BACKUP_CONTAINS_JOURNAL_TABLE');
    return { ok: true, excludedSidecars: ['hwm.db', 'journal.db'], tablesCount: tables.length };
  } finally {
    bdb.close();
  }
}
