import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, initSchema, tx } from '../lib/db.mjs';
import { applyMigrations, bootstrapAdmin, createUser } from '../lib/auth.mjs';
import { grantRole, createDraft, submitDraft, decideDraft } from '../lib/v2.mjs';
import { assertLedgerInvariants, captureLedgerSnapshot, assertZeroLedgerDelta } from '../scripts/lib/invariants.mjs';

test('§7.3 ledger invariants hold across create/submit/return/approve/replay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jz-inv-'));
  const db = openDb(join(dir, 'inv.db'));
  try {
    initSchema(db);
    applyMigrations(db);
    const adminId = bootstrapAdmin(db, { loginSubject: 'inv-admin', password: 'Audit-Local-Only-12', displayName: '管理' });
    const admin = { id: adminId, role: 'admin' };
    const { pid, acc } = tx(db, () => {
      const p = Number(db.prepare("INSERT INTO project(code,name) VALUES('INV','恒等式项目')").run().lastInsertRowid);
      for (const name of ['小料', '其他杂费']) {
        db.prepare('INSERT INTO category(project_id,code,name) VALUES(?,?,?)').run(p, name, name);
      }
      const a = Number(db.prepare("INSERT INTO cash_account(code,name,kind) VALUES('C1','现金','company')").run().lastInsertRowid);
      db.prepare('INSERT INTO project_account(project_id,account_id) VALUES(?,?)').run(p, a);
      return { pid: p, acc: a };
    });
    const siteId = createUser(db, admin, { loginSubject: 'inv-site', password: 'Audit-Local-Only-12', displayName: '现场', role: 'material' });
    const finId = createUser(db, admin, { loginSubject: 'inv-fin', password: 'Audit-Local-Only-12', displayName: '财务', role: 'finance' });
    grantRole(db, admin, { userId: siteId, projectId: pid, role: 'site' });
    grantRole(db, admin, { userId: finId, projectId: pid, role: 'finance' });
    const site = { id: siteId, role: 'material' };
    const fin = { id: finId, role: 'finance' };

    const s0 = captureLedgerSnapshot(db);
    const d1 = createDraft(db, site, {
      kind: 'purchase',
      sourceText: null,
      candidate: {
        projectId: pid, businessDate: '2026-12-08', item: '合成旧材料', quantity: '1', unit: '块',
        buyUnitCent: null, costCent: 4500, paidCent: null, supplier: '合成供应', recipient: null,
        settlementReferenceCent: null, accountId: null, oldDebt: null, prepay: null,
      },
    });
    assertZeroLedgerDelta(s0, captureLedgerSnapshot(db), 'createDraft');

    const sub1 = submitDraft(db, site, { draftId: d1.draftId, expectedRevision: d1.revision, requestKey: 'inv-sub-1' });
    assertZeroLedgerDelta(s0, captureLedgerSnapshot(db), 'submitDraft');

    const ret = decideDraft(db, fin, { draftId: d1.draftId, expectedRevision: sub1.revision, requestKey: 'inv-ret-1', approved: false, note: '补单' });
    assert.equal(ret.status, 'returned');
    assertZeroLedgerDelta(s0, captureLedgerSnapshot(db), 'returnDraft');

    const sub2 = submitDraft(db, site, { draftId: d1.draftId, expectedRevision: ret.revision, requestKey: 'inv-sub-2' });
    assertZeroLedgerDelta(s0, captureLedgerSnapshot(db), 'resubmitDraft');

    const dec = decideDraft(db, fin, { draftId: d1.draftId, expectedRevision: sub2.revision, requestKey: 'inv-dec-1', approved: true, note: null });
    assert.equal(dec.status, 'approved');
    const s1 = captureLedgerSnapshot(db);
    assert.equal(s1.postedEvents - s0.postedEvents, 1);
    assert.equal(s1.totalCostCent - s0.totalCostCent, 4500);
    assertLedgerInvariants(db);

    const decReplay = decideDraft(db, fin, { draftId: d1.draftId, expectedRevision: sub2.revision, requestKey: 'inv-dec-1', approved: true, note: null });
    assert.equal(decReplay.replay, true);
    assertZeroLedgerDelta(s1, captureLedgerSnapshot(db), 'replay decideDraft');

    // 75/20/45 full posting
    const d2 = createDraft(db, site, {
      kind: 'purchase',
      sourceText: null,
      candidate: {
        projectId: pid, businessDate: '2026-12-09', item: '合成电表', quantity: '1', unit: '块',
        buyUnitCent: null, costCent: 7500, paidCent: 2000, supplier: '合成供应', recipient: null,
        settlementReferenceCent: null, accountId: acc,
        oldDebt: { amountCent: 4500, targetEventId: dec.receipts[0].eventId, payee: null }, prepay: null,
        items: [
          { item: '合成电表', quantity: '1', unit: '块', buyUnitCent: null, costCent: 6500, settlementReferenceCent: null, recipient: null },
          { item: '合成胶带', quantity: '2', unit: '卷', buyUnitCent: null, costCent: 1000, settlementReferenceCent: null, recipient: null },
        ],
      },
    });
    const sub3 = submitDraft(db, site, { draftId: d2.draftId, expectedRevision: d2.revision, requestKey: 'inv-sub-3' });
    decideDraft(db, fin, { draftId: d2.draftId, expectedRevision: sub3.revision, requestKey: 'inv-dec-2', approved: true, note: null });
    const summary = assertLedgerInvariants(db);
    assert.equal(summary.projectsChecked, 1);
    assert.equal(summary.docsChecked, 2);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
