import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';
import bin from '@sparticuz/chromium';
import { openDb, initSchema, tx } from '../lib/db.mjs';
import { applyMigrations, bootstrapAdmin, createUser } from '../lib/auth.mjs';
import { grantRole, createDraft, editDraft, submitDraft, decideDraft, factQuery } from '../lib/v2.mjs';
import { migrateEditableItems, rollbackEditableItems } from '../lib/v2-items-migration.mjs';
import { backupDb, openBackup, verifyRestore } from '../lib/backup.mjs';
import { assertLedgerInvariants } from '../scripts/lib/invariants.mjs';

const ROOT = process.cwd();

async function startServer({ dbFile, hwmDb, journalDb, attachDir, port }) {
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', String(port)], {
    cwd: ROOT,
    env: {
      ...process.env,
      JIZHANG_DB: dbFile,
      JIZHANG_HWM_DB: hwmDb,
      JIZHANG_JOURNAL_DB: journalDb,
      JIZHANG_V2_ATTACHMENT_DIR: attachDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let exited = false;
  let exitCode = null;
  let stderr = '';
  proc.stderr?.on('data', (d) => { stderr += d.toString(); });
  proc.once('exit', (code) => { exited = true; exitCode = code; });

  let ready = false;
  for (let i = 0; i < 60; i++) {
    if (exited) break;
    try {
      const r = await fetch(`${baseUrl}/api/auth`);
      if (r.ok) { ready = true; break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  return {
    baseUrl,
    proc,
    get exited() { return exited; },
    get exitCode() { return exitCode; },
    get stderr() { return stderr; },
    ready,
    async stop() {
      if (!exited) {
        proc.kill();
        await new Promise((r) => proc.once('exit', r));
      }
    },
  };
}

test('A10 Path 1: 逻辑回退保留递增版本号并阻断旧版本保存 + 增量账目完整保留', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jz-m5-logical-'));
  const hwmDb = join(dir, 'hwm', 'hwm.db');
  const journalDb = join(dir, 'journal', 'journal.db');
  process.env.JIZHANG_HWM_DB = hwmDb;
  process.env.JIZHANG_JOURNAL_DB = journalDb;
  const db = openDb(join(dir, 'logical.db'));
  initSchema(db);
  applyMigrations(db);
  try {
    const adminId = bootstrapAdmin(db, { loginSubject: 'm5l-admin', password: 'M5-Audit-Pass-123', displayName: '超管' });
    const admin = { id: adminId, role: 'admin' };
    const { pidA, pidB, acc } = tx(db, () => {
      const a = Number(db.prepare("INSERT INTO project(code,name) VALUES('L1','逻辑项目A')").run().lastInsertRowid);
      const b = Number(db.prepare("INSERT INTO project(code,name) VALUES('L2','逻辑项目B')").run().lastInsertRowid);
      for (const p of [a, b]) {
        db.prepare("INSERT INTO category(project_id,code,name) VALUES(?,'小料','小料')").run(p);
        db.prepare("INSERT INTO category(project_id,code,name) VALUES(?,'其他杂费','其他杂费')").run(p);
      }
      const ca = Number(db.prepare("INSERT INTO cash_account(code,name,kind) VALUES('LC','现金','company')").run().lastInsertRowid);
      db.prepare('INSERT INTO project_account(project_id,account_id) VALUES(?,?)').run(a, ca);
      db.prepare('INSERT INTO project_account(project_id,account_id) VALUES(?,?)').run(b, ca);
      return { pidA: a, pidB: b, acc: ca };
    });
    const siteId = createUser(db, admin, { loginSubject: 'm5l-site', password: 'M5-Audit-Pass-123', displayName: '现场', role: 'material' });
    const finId = createUser(db, admin, { loginSubject: 'm5l-fin', password: 'M5-Audit-Pass-123', displayName: '财务', role: 'finance' });
    const site = { id: siteId, role: 'material' };
    const fin = { id: finId, role: 'finance' };
    grantRole(db, admin, { userId: siteId, projectId: pidA, role: 'site' });
    grantRole(db, admin, { userId: finId, projectId: pidA, role: 'finance' });

    const legacy = createDraft(db, site, {
      kind: 'purchase',
      sourceText: null,
      candidate: {
        projectId: pidA, businessDate: '2026-12-10', item: '老水泵', quantity: '1', unit: '台',
        buyUnitCent: null, costCent: 12000, paidCent: null, supplier: '厂商甲', recipient: null,
        settlementReferenceCent: null, accountId: null, oldDebt: null, prepay: null,
      },
    });
    const staleRevBeforeMig = legacy.revision;

    const mig = migrateEditableItems(db);
    assert.equal(mig.changed, 1);

    // Insert incremental purchase & approve
    const inc = createDraft(db, site, {
      kind: 'purchase',
      sourceText: null,
      candidate: {
        projectId: pidA, businessDate: '2026-12-10', item: '增量阀门', quantity: '2', unit: '个',
        buyUnitCent: 2500, costCent: 5000, paidCent: 2000, supplier: '厂商乙', recipient: '王工',
        settlementReferenceCent: null, accountId: acc, oldDebt: null, prepay: null,
      },
    });
    const sub = submitDraft(db, site, { draftId: inc.draftId, expectedRevision: inc.revision, requestKey: 'm5l-sub-1' });
    const dec = decideDraft(db, fin, { draftId: inc.draftId, expectedRevision: sub.revision, requestKey: 'm5l-dec-1', approved: true, note: null });

    const rb = rollbackEditableItems(db);
    assert.equal(rb.reverted, 1);
    const revAfterRb = db.prepare('SELECT revision, candidate_json FROM v2_draft WHERE id=?').get(legacy.draftId);
    assert.ok(revAfterRb.revision > staleRevBeforeMig + 1, 'Revision must stay strictly monotonic through migrate + rollback');
    assert.equal(JSON.parse(revAfterRb.candidate_json).items, undefined, 'Logical rollback restored single-line schema');

    // Old expectedRevision must fail with 409 VERSION
    assert.throws(
      () => editDraft(db, site, { draftId: legacy.draftId, expectedRevision: staleRevBeforeMig, candidate: legacy.candidate }),
      (e) => e.code === 'VERSION'
    );

    // Incremental voucher preserved cleanly
    const q = factQuery(db, fin, { projectId: pidA, metric: 'items', item: '增量阀门' });
    assert.equal(q.items.length, 1);
    assert.equal(q.items[0].businessNo, dec.businessNo);
    assert.equal(q.documents[0].paidCent, 2000);
    assertLedgerInvariants(db);
  } finally {
    db.close();
    delete process.env.JIZHANG_HWM_DB;
    delete process.env.JIZHANG_JOURNAL_DB;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A10 Path 2 + M22: 物理快照还原 + hwm.db 抬升版本防旧提交409 + journal.db 重放同业务号 + 缺失hwm.db拒绝启动', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jz-m5-phys-'));
  const dbFile = join(dir, 'live.db');
  const hwmDb = join(dir, 'hwm', 'hwm.db');
  const journalDb = join(dir, 'journal', 'journal.db');
  const snapshotFile = join(dir, 'backups', 'pre-migration.db');
  const attachDir = join(dir, 'attach');
  const port = 3639;
  mkdirSync(join(dir, 'backups'), { recursive: true });
  mkdirSync(attachDir, { recursive: true });

  const { ensureHwmAndJournal, assertStartupStores, initHwmFromDb, verifyBackupExcludesSidecars } = await import('../lib/v2-store.mjs');
  assert.equal(typeof ensureHwmAndJournal, 'function');
  assert.equal(typeof assertStartupStores, 'function');
  assert.equal(typeof initHwmFromDb, 'function');
  assert.equal(typeof verifyBackupExcludesSidecars, 'function');

  let srv = await startServer({ dbFile, hwmDb, journalDb, attachDir, port });
  assert.equal(srv.ready, true, `Initial server failed to start: ${srv.stderr}`);

  const browser = await chromium.launch({ executablePath: await bin.executablePath(), args: bin.args });
  const adminCtx = await browser.newContext();
  const siteCtx = await browser.newContext();
  const finCtx = await browser.newContext();

  const post = async (c, path, data) => {
    const r = await c.request.post(`${srv.baseUrl}${path}`, { data });
    return { status: r.status(), ok: r.ok(), body: await r.json().catch(() => ({})) };
  };
  const v2 = (c, action, input) => post(c, '/api/v2', { action, input });

  try {
    const pw = 'M5-Audit-Pass-123';
    assert.ok((await post(adminCtx, '/api/auth', { action: 'bootstrap', loginSubject: 'm5-admin', password: pw, displayName: 'M5超管' })).ok);
    const pA = (await v2(adminCtx, 'createProject', { code: 'M5A', name: 'M5项目A' })).body.projectId;
    const pB = (await v2(adminCtx, 'createProject', { code: 'M5B', name: 'M5项目B' })).body.projectId;
    const acc = (await v2(adminCtx, 'createAccount', { code: 'M5CASH', name: 'M5现金', kind: 'company' })).body.accountId;
    await v2(adminCtx, 'linkAccount', { projectId: pA, accountId: acc });
    await v2(adminCtx, 'linkAccount', { projectId: pB, accountId: acc });

    const siteU = (await v2(adminCtx, 'createUser', { loginSubject: 'm5-site', password: pw, displayName: 'M5现场', role: 'material' })).body.userId;
    const finU = (await v2(adminCtx, 'createUser', { loginSubject: 'm5-fin', password: pw, displayName: 'M5财务', role: 'finance' })).body.userId;
    for (const pid of [pA, pB]) {
      await v2(adminCtx, 'grant', { userId: siteU, projectId: pid, role: 'site' });
      await v2(adminCtx, 'grant', { userId: finU, projectId: pid, role: 'finance' });
    }
    assert.ok((await post(siteCtx, '/api/auth', { action: 'login', loginSubject: 'm5-site', password: pw })).ok);
    assert.ok((await post(finCtx, '/api/auth', { action: 'login', loginSubject: 'm5-fin', password: pw })).ok);

    // Seed legacy editable draft D0 (before migration & physical snapshot)
    const d0Res = await v2(siteCtx, 'create', {
      kind: 'purchase',
      sourceText: null,
      candidate: {
        projectId: pA, businessDate: '2026-12-09', item: '迁移前老表', quantity: '1', unit: '块',
        buyUnitCent: null, costCent: 4500, paidCent: null, supplier: '老供应商', recipient: null,
        settlementReferenceCent: null, accountId: null, oldDebt: null, prepay: null,
      },
    });
    assert.equal(d0Res.status, 201);
    const d0Id = d0Res.body.draftId;
    const d0PreMigRev = d0Res.body.revision;

    // Take physical pre-migration snapshot via backupDb; verify backup excludes hwm.db & journal.db
    await srv.stop();
    const srcDb = openDb(dbFile);
    await backupDb(srcDb, snapshotFile);
    srcDb.close();
    verifyBackupExcludesSidecars(snapshotFile, { hwmPath: hwmDb, journalPath: journalDb });

    // Apply draft schema migration offline on live.db (bumps D0 rev -> 2, and updates hwm.db!)
    process.env.JIZHANG_HWM_DB = hwmDb;
    process.env.JIZHANG_JOURNAL_DB = journalDb;
    const migDb = openDb(dbFile);
    const migOut = migrateEditableItems(migDb);
    assert.equal(migOut.changed, 1);
    migDb.close();

    // Restart server after migration and execute incremental multi-project writes
    srv = await startServer({ dbFile, hwmDb, journalDb, attachDir, port });
    assert.equal(srv.ready, true);

    // Incremental posted purchase in project A
    const d1Cr = await v2(siteCtx, 'create', {
      kind: 'purchase',
      sourceText: null,
      candidate: {
        projectId: pA, businessDate: '2026-12-10', item: '增量开关', quantity: '2', unit: '只',
        buyUnitCent: 3000, costCent: 6000, paidCent: 2000, supplier: '合成供应商C', recipient: '周工',
        settlementReferenceCent: 7000, accountId: acc, oldDebt: null, prepay: null,
      },
    });
    const d1Id = d1Cr.body.draftId;
    const d1Ed = await v2(siteCtx, 'edit', {
      draftId: d1Id, expectedRevision: d1Cr.body.revision,
      candidate: { ...d1Cr.body.candidate, recipient: '周工改' },
    });
    const d1Sub = await v2(siteCtx, 'submit', { draftId: d1Id, expectedRevision: d1Ed.body.revision, requestKey: 'm5-inc-sub-1' });
    const d1Dec = await v2(finCtx, 'decide', { draftId: d1Id, expectedRevision: d1Sub.body.revision, requestKey: 'm5-inc-dec-1', approved: true, note: null });
    assert.equal(d1Dec.status, 200);
    const expectedBizNoA = d1Dec.body.businessNo;

    // Incremental posted purchase in project B
    const d2Cr = await v2(siteCtx, 'create', {
      kind: 'purchase',
      sourceText: null,
      candidate: {
        projectId: pB, businessDate: '2026-12-10', item: '增量电缆', quantity: '10', unit: '米',
        buyUnitCent: 500, costCent: 5000, paidCent: 1000, supplier: 'B区线缆', recipient: '赵工',
        settlementReferenceCent: null, accountId: acc, oldDebt: null, prepay: null,
      },
    });
    const d2Ed = await v2(siteCtx, 'edit', {
      draftId: d2Cr.body.draftId, expectedRevision: d2Cr.body.revision,
      candidate: { ...d2Cr.body.candidate, spec: 'BV4' },
    });
    assert.equal(d2Ed.status, 200);

    // Editable draft D3 left at rev=2 to prove stale rev=1 is also rejected post-restore
    const d2StaleRev = d2Cr.body.revision;

    // Capture pre-restore balances per project
    const liveRo = new DatabaseSync(dbFile, { readOnly: true });
    const preCostA = liveRo.prepare("SELECT COALESCE(SUM(total_cent),0) n FROM allocation WHERE project_id=? AND basis='cost'").get(pA).n;
    const preCashA = liveRo.prepare('SELECT COALESCE(SUM(amount_cent),0) n FROM posted_cash WHERE project_id=?').get(pA).n;
    const preCostB = liveRo.prepare("SELECT COALESCE(SUM(total_cent),0) n FROM allocation WHERE project_id=? AND basis='cost'").get(pB).n;
    const preCashB = liveRo.prepare('SELECT COALESCE(SUM(amount_cent),0) n FROM posted_cash WHERE project_id=?').get(pB).n;
    liveRo.close();

    // Verify backup restore check works on snapshot vs snapshot before live restore
    const snapChk = openBackup(snapshotFile);
    const vr = verifyRestore(snapChk, snapChk, { projectId: pA });
    assert.equal(vr.ok, true);
    snapChk.close();

    // Stop server & execute physical snapshot restore + journal replay (`npm run restore -- ...`)
    await srv.stop();
    const restoreOut = execFileSync(
      process.execPath,
      ['scripts/restore.mjs', '--snapshot', snapshotFile, '--db', dbFile, '--json'],
      { cwd: ROOT, env: { ...process.env, JIZHANG_HWM_DB: hwmDb, JIZHANG_JOURNAL_DB: journalDb }, encoding: 'utf8' }
    );
    const restoreReport = JSON.parse(restoreOut);
    assert.ok(restoreReport.replayedCount >= 6, 'All incremental journal entries must replay');
    assert.equal(restoreReport.balanceMatch, true, 'Per-project balances must match pre-restore');

    // Restart server on physically restored DB
    srv = await startServer({ dbFile, hwmDb, journalDb, attachDir, port });
    assert.equal(srv.ready, true);

    // 1) Old pre-migration revision on D0 MUST return 409 VERSION
    const staleD0 = await v2(siteCtx, 'edit', {
      draftId: d0Id, expectedRevision: d0PreMigRev, candidate: d0Res.body.candidate,
    });
    assert.equal(staleD0.status, 409);
    assert.equal(staleD0.body.error, 'VERSION');

    // 2) Old stale revision on replayed D2 MUST return 409 VERSION
    const staleD2 = await v2(siteCtx, 'edit', {
      draftId: d2Cr.body.draftId, expectedRevision: d2StaleRev, candidate: d2Cr.body.candidate,
    });
    assert.equal(staleD2.status, 409);
    assert.equal(staleD2.body.error, 'VERSION');

    // 3) Replayed posted voucher D1 preserves exact original businessNo, items, payment & receipt
    const qAfter = await v2(finCtx, 'query', { projectId: pA, metric: 'items', item: '增量开关' });
    assert.equal(qAfter.status, 200);
    assert.equal(qAfter.body.items[0].businessNo, expectedBizNoA);
    assert.equal(qAfter.body.documents[0].paidCent, 2000);
    const recAfter = await finCtx.request.get(`${srv.baseUrl}/api/v2?resource=receipt&requestKey=m5-inc-dec-1`);
    assert.equal(recAfter.status(), 200);
    const recJson = await recAfter.json();
    assert.equal(recJson.businessNo, expectedBizNoA);

    // 4) Per-project balances equal pre-restore
    const postRo = new DatabaseSync(dbFile, { readOnly: true });
    assert.equal(postRo.prepare("SELECT COALESCE(SUM(total_cent),0) n FROM allocation WHERE project_id=? AND basis='cost'").get(pA).n, preCostA);
    assert.equal(postRo.prepare('SELECT COALESCE(SUM(amount_cent),0) n FROM posted_cash WHERE project_id=?').get(pA).n, preCashA);
    assert.equal(postRo.prepare("SELECT COALESCE(SUM(total_cent),0) n FROM allocation WHERE project_id=? AND basis='cost'").get(pB).n, preCostB);
    assert.equal(postRo.prepare('SELECT COALESCE(SUM(amount_cent),0) n FROM posted_cash WHERE project_id=?').get(pB).n, preCashB);
    assertLedgerInvariants(postRo);
    postRo.close();

    // 5) Deleting hwm.db MUST cause service startup to fail closed!
    await srv.stop();
    rmSync(hwmDb, { force: true });
    const chkDb = openDb(dbFile);
    assert.throws(() => assertStartupStores(chkDb), (e) => e.code === 'HWM_MISSING');
    chkDb.close();

    const failSrv = await startServer({ dbFile, hwmDb, journalDb, attachDir, port });
    // Either next start exits non-zero or /api/auth refuses with non-ok due to HWM_MISSING
    if (failSrv.ready) {
      await failSrv.stop();
      assert.fail('Server must refuse to start / serve when hwm.db is missing and v2_draft is non-empty');
    }

    // Ops init-hwm recovers startup cleanly with version+1 floor
    execFileSync(
      process.execPath,
      ['scripts/init-hwm.mjs', '--db', dbFile],
      { cwd: ROOT, env: { ...process.env, JIZHANG_HWM_DB: hwmDb, JIZHANG_JOURNAL_DB: journalDb }, encoding: 'utf8' }
    );
    assert.ok(existsSync(hwmDb));
    srv = await startServer({ dbFile, hwmDb, journalDb, attachDir, port });
    assert.equal(srv.ready, true);
  } finally {
    await srv.stop().catch(() => {});
    await browser.close();
    delete process.env.JIZHANG_HWM_DB;
    delete process.env.JIZHANG_JOURNAL_DB;
    rmSync(dir, { recursive: true, force: true });
  }
});
