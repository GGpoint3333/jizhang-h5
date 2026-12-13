import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertSupportedNodeVersion } from '../lib/node-runtime.mjs';
import { openDb } from '../lib/db.mjs';
import { applyMigrations } from '../lib/auth.mjs';
import {
  applyHwmFloor, getLastJournalSeq, readCommittedJournalAfter, setLastJournalSeq, sidecarPaths,
} from '../lib/v2-store.mjs';
import {
  createDraft, createAndSubmitDraft, editDraft, reextractDraft, submitDraft, decideDraft,
  grantRole, revokeRole, requestPrepayUndo, decidePrepayUndo,
  registerPayment, requestAdjustment, decideAdjustment, requestAndApprove,
} from '../lib/v2.mjs';
import {
  adminCreateProject, adminCreateAccount, adminLinkAccount,
  applyCreateUserWithHash, applyResetPasswordWithHash,
} from '../lib/v2-admin.mjs';
import { v2SaveInvoice } from '../lib/v2-invoice.mjs';
import { recordImportPreview, editImportRow, commitImport, rollbackImport } from '../lib/v2-excel-import.mjs';
import { migrateEditableItems, rollbackEditableItems } from '../lib/v2-items-migration.mjs';
import { audit } from '../lib/audit.mjs';
import { replayModelConfig } from '../lib/v2-model-config.mjs';
import { assertLedgerInvariants } from './lib/invariants.mjs';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--snapshot') args.snapshot = argv[++i];
    else if (a === '--db') args.db = argv[++i];
    else if (a === '--json') args.json = true;
  }
  return args;
}

function projectBalances(db) {
  const hasProj = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project'").get();
  if (!hasProj) return {};
  const out = {};
  for (const p of db.prepare('SELECT id, code, name FROM project ORDER BY id').all()) {
    const costCent = db.prepare("SELECT COALESCE(SUM(total_cent),0) n FROM allocation WHERE project_id=? AND basis='cost'").get(p.id).n;
    const cashCent = db.prepare('SELECT COALESCE(SUM(amount_cent),0) n FROM posted_cash WHERE project_id=?').get(p.id).n;
    out[p.id] = { projectId: p.id, code: p.code, name: p.name, costCent, cashCent };
  }
  return out;
}

function installBusinessNoReplay(db, logged) {
  const queue = [];
  if (Array.isArray(logged?.receipts)) {
    for (const r of logged.receipts) {
      if (r?.businessNo) queue.push(r.businessNo);
    }
  } else if (logged?.businessNo) {
    queue.push(logged.businessNo);
  }
  if (queue.length === 0) return () => {};
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS _v2_replay_bizno (seq INTEGER PRIMARY KEY AUTOINCREMENT, business_no TEXT NOT NULL)`);
  db.exec(`DELETE FROM _v2_replay_bizno`);
  for (const bno of queue) {
    db.prepare('INSERT INTO _v2_replay_bizno(business_no) VALUES(?)').run(bno);
  }
  db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS _v2_replay_bizno_trg
    AFTER INSERT ON business_doc
    WHEN EXISTS(SELECT 1 FROM _v2_replay_bizno)
    BEGIN
      UPDATE business_doc
      SET business_no = (SELECT business_no FROM _v2_replay_bizno ORDER BY seq LIMIT 1)
      WHERE id = NEW.id;
      DELETE FROM _v2_replay_bizno
      WHERE seq = (SELECT min(seq) FROM _v2_replay_bizno);
    END;`);
  return () => {
    const remaining = db.prepare('SELECT count(*) n FROM _v2_replay_bizno').get().n;
    db.exec('DROP TRIGGER IF EXISTS _v2_replay_bizno_trg');
    db.exec('DROP TABLE IF EXISTS _v2_replay_bizno');
    if (remaining !== 0) {
      throw new Error(`REPLAY_BIZNO_MISMATCH: ${remaining} expected businessNo value(s) unconsumed`);
    }
  };
}

function resolveUser(db, actorId) {
  if (Number(actorId) === 0) {
    return { id: 0, role: 'admin', displayName: 'system', loginSubject: 'system' };
  }
  const u = db.prepare('SELECT id, global_role AS role, display_name AS displayName, login_subject AS loginSubject FROM app_user WHERE id=?').get(Number(actorId));
  if (!u) throw new Error(`REPLAY_ACTOR_MISSING:${actorId}`);
  return u;
}

function replayUploadAttachment(db, user, payload, logged) {
  const id = logged?.id ?? null;
  const existing = db.prepare('SELECT id FROM attachment WHERE object_key=?').get(payload.key);
  if (existing) return { id: existing.id, docId: payload.docId, sha256: payload.digest, mediaType: payload.mediaType };
  const info = id != null
    ? db.prepare('INSERT OR IGNORE INTO attachment(id,doc_id,object_key,sha256,uploader,media_type) VALUES(?,?,?,?,?,?)')
        .run(id, payload.docId, payload.key, payload.digest, user.id, payload.mediaType)
    : db.prepare('INSERT OR IGNORE INTO attachment(doc_id,object_key,sha256,uploader,media_type) VALUES(?,?,?,?,?)')
        .run(payload.docId, payload.key, payload.digest, user.id, payload.mediaType);
  const insertedId = id ?? Number(info.lastInsertRowid);
  audit(db, {
    requestId: 'v2/attachment/' + insertedId,
    actorId: user.id,
    projectId: payload.projectId ?? null,
    action: 'v2_attachment',
    objectType: 'attachment',
    objectKey: String(insertedId),
    after: { docId: payload.docId, sha256: payload.digest },
  });
  return { id: insertedId, docId: payload.docId, sha256: payload.digest, mediaType: payload.mediaType };
}

function dispatchReplay(db, entry, logged) {
  const user = resolveUser(db, entry.actor_id);
  const payload = JSON.parse(entry.payload_json);
  switch (entry.action) {
    case 'saveModelConfig': return replayModelConfig(db, user, payload);
    case 'recordImportPreview': return recordImportPreview(db, user, payload);
    case 'editImportRow': return editImportRow(db, user, payload.x, payload.at);
    case 'commitImport': return commitImport(db, user, payload.x, payload.at);
    case 'rollbackImport': return rollbackImport(db, user, payload.x, payload.at);
    case 'createProject': return adminCreateProject(db, user, payload);
    case 'createAccount': return adminCreateAccount(db, user, payload);
    case 'linkAccount': return adminLinkAccount(db, user, payload);
    case 'createUser': return applyCreateUserWithHash(db, user, payload);
    case 'resetPassword': return applyResetPasswordWithHash(db, user, payload);
    case 'grant': return grantRole(db, user, payload);
    case 'revoke': return revokeRole(db, user, payload);
    case 'migrateEditableItems': return migrateEditableItems(db, user);
    case 'rollbackEditableItems': return rollbackEditableItems(db, user);
    case 'uploadAttachment': return replayUploadAttachment(db, user, payload, logged);
    case 'createAndSubmit': return createAndSubmitDraft(db, user, payload);
    case 'create': return createDraft(db, user, payload);
    case 'edit': return editDraft(db, user, payload);
    case 'reextract': return reextractDraft(db, user, payload);
    case 'submit': return submitDraft(db, user, payload);
    case 'decide': return decideDraft(db, user, payload);
    case 'requestPrepayUndo': return requestPrepayUndo(db, user, payload);
    case 'decidePrepayUndo': return decidePrepayUndo(db, user, payload);
    case 'registerPayment': return registerPayment(db, user, payload);
    case 'requestAdjustment': return requestAdjustment(db, user, payload);
    case 'decideAdjustment': return decideAdjustment(db, user, payload);
    case 'requestAndApprove': return requestAndApprove(db, user, payload);
    case 'saveInvoice': return v2SaveInvoice(db, user, payload);
    default: throw new Error(`UNKNOWN_JOURNAL_ACTION:${entry.action}`);
  }
}

export function restoreSnapshot({ snapshotFile, dbFile }) {
  assertSupportedNodeVersion();
  if (!snapshotFile || !existsSync(snapshotFile)) {
    throw new Error(`SNAPSHOT_NOT_FOUND:${snapshotFile}`);
  }
  let preBalances = null;
  if (existsSync(dbFile)) {
    const preDb = new DatabaseSync(dbFile, { readOnly: true });
    try { preBalances = projectBalances(preDb); } catch {} finally { preDb.close(); }
  }

  mkdirSync(dirname(dbFile), { recursive: true });
  rmSync(`${dbFile}-wal`, { force: true });
  rmSync(`${dbFile}-shm`, { force: true });
  copyFileSync(snapshotFile, dbFile);

  const db = openDb(dbFile);
  try {
    applyMigrations(db);
    const paths = sidecarPaths(db);
    const draftCount = db.prepare('SELECT count(*) n FROM v2_draft').get().n;
    if (draftCount > 0 && (!paths || !existsSync(paths.hwmFile))) {
      const err = new Error('HWM_MISSING: cannot restore drafts without hwm.db');
      err.code = 'HWM_MISSING';
      throw err;
    }

    const lastSeq = getLastJournalSeq(db);
    const pendingEntries = readCommittedJournalAfter(db, lastSeq);
    const replayed = [];

    globalThis.__JIZHANG_REPLAY_ACTIVE = true;
    try {
      for (const entry of pendingEntries) {
        const logged = JSON.parse(entry.result_json || '{}');
        globalThis.__JIZHANG_REPLAY_SEQ = entry.seq;
        globalThis.__JIZHANG_REPLAY_TARGET_REV = logged.revision ?? null;
        globalThis.__JIZHANG_REPLAY_TARGET_REVS = logged.revisions ?? null;
        const cleanupTrigger = installBusinessNoReplay(db, logged);
        let actual;
        try {
          actual = dispatchReplay(db, entry, logged);
          cleanupTrigger();
        } catch (err) {
          try { db.exec('DROP TRIGGER IF EXISTS _v2_replay_bizno_trg; DROP TABLE IF EXISTS _v2_replay_bizno;'); } catch {}
          throw err;
        } finally {
          delete globalThis.__JIZHANG_REPLAY_TARGET_REV;
          delete globalThis.__JIZHANG_REPLAY_TARGET_REVS;
        }
        if (logged.revision != null && actual.revision !== logged.revision) {
          throw new Error(`REPLAY_REVISION_MISMATCH at seq ${entry.seq}: expected ${logged.revision}, got ${actual.revision}`);
        }
        if (logged.businessNo != null && actual.businessNo !== logged.businessNo) {
          throw new Error(`REPLAY_BIZNO_MISMATCH at seq ${entry.seq}: expected ${logged.businessNo}, got ${actual.businessNo}`);
        }
        if (Array.isArray(logged.receipts) && Array.isArray(actual.receipts)) {
          assert.equal(actual.receipts.length, logged.receipts.length);
          for (let i = 0; i < logged.receipts.length; i++) {
            assert.equal(actual.receipts[i].businessNo, logged.receipts[i].businessNo);
          }
        }
        setLastJournalSeq(db, entry.seq);
        replayed.push({ seq: entry.seq, action: entry.action, businessNo: actual.businessNo ?? null, revision: actual.revision ?? null });
      }
    } finally {
      delete globalThis.__JIZHANG_REPLAY_ACTIVE;
      delete globalThis.__JIZHANG_REPLAY_SEQ;
      delete globalThis.__JIZHANG_REPLAY_TARGET_REV;
      delete globalThis.__JIZHANG_REPLAY_TARGET_REVS;
    }

    const { lifted } = applyHwmFloor(db);
    const postBalances = projectBalances(db);
    const invariants = assertLedgerInvariants(db);
    const balanceMatch = preBalances == null
      ? true
      : JSON.stringify(postBalances) === JSON.stringify(preBalances);
    if (!balanceMatch) {
      throw new Error(`BALANCE_MISMATCH: pre=${JSON.stringify(preBalances)} post=${JSON.stringify(postBalances)}`);
    }

    return {
      ok: true,
      snapshotFile,
      dbFile,
      lastSeqBeforeReplay: lastSeq,
      replayedCount: replayed.length,
      replayed,
      hwmLiftedCount: lifted,
      balanceMatch,
      preBalances,
      postBalances,
      invariants,
    };
  } finally {
    db.close();
  }
}

const isCli = process.argv[1] && process.argv[1].endsWith('restore.mjs');
if (isCli) {
  const args = parseArgs(process.argv.slice(2));
  const dbFile = args.db || process.env.JIZHANG_DB || join(process.cwd(), 'data', 'jizhang.db');
  const report = restoreSnapshot({ snapshotFile: args.snapshot, dbFile });
  console.log(JSON.stringify(report, null, 2));
}
