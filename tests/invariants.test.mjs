import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, initSchema, tx } from '../lib/db.mjs';
import { applyMigrations, bootstrapAdmin, createUser } from '../lib/auth.mjs';
import { grantRole, createDraft, editDraft, readDraft, submitDraft, decideDraft, requestAndApprove } from '../lib/v2.mjs';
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

test('Batch 2: ADV-2 double return audit, NEW-1 prepay refund & supplier guard, NEW-3 manual edit, NEW-6 multi-line settlement', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jz-b2-'));
  const db = openDb(join(dir, 'b2.db'));
  try {
    initSchema(db);
    applyMigrations(db);
    const adminId = bootstrapAdmin(db, { loginSubject: 'b2-admin', password: 'Audit-Local-Only-12', displayName: '管理' });
    const admin = { id: adminId, role: 'admin' };
    const { pid, acc } = tx(db, () => {
      const p = Number(db.prepare("INSERT INTO project(code,name) VALUES('B2','Batch2项目')").run().lastInsertRowid);
      for (const name of ['小料', '其他杂费']) {
        db.prepare('INSERT INTO category(project_id,code,name) VALUES(?,?,?)').run(p, name, name);
      }
      const a = Number(db.prepare("INSERT INTO cash_account(code,name,kind) VALUES('C2','对公','company')").run().lastInsertRowid);
      db.prepare('INSERT INTO project_account(project_id,account_id) VALUES(?,?)').run(p, a);
      return { pid: p, acc: a };
    });
    const siteId = createUser(db, admin, { loginSubject: 'b2-site', password: 'Audit-Local-Only-12', displayName: '现场', role: 'material' });
    const finId = createUser(db, admin, { loginSubject: 'b2-fin', password: 'Audit-Local-Only-12', displayName: '财务', role: 'finance' });
    grantRole(db, admin, { userId: siteId, projectId: pid, role: 'site' });
    grantRole(db, admin, { userId: finId, projectId: pid, role: 'finance' });
    const site = { id: siteId, role: 'material' };
    const fin = { id: finId, role: 'finance' };

    // ADV-2: double return on same draft must not hit UNIQUE(request_id, seq)
    // NEW-3: editing single-line item/quantity/unit keeps sourceText and sets manualEdited=true
    const d1 = createDraft(db, site, {
      kind: 'purchase',
      sourceText: '买电表1块65元',
      candidate: {
        projectId: pid, businessDate: '2026-12-10', item: '电表', quantity: '1', unit: '块',
        buyUnitCent: null, costCent: 6500, paidCent: null, supplier: null, recipient: null,
        settlementReferenceCent: null, accountId: null, oldDebt: null, prepay: null,
      },
    });
    const s1 = submitDraft(db, site, { draftId: d1.draftId, expectedRevision: d1.revision, requestKey: 'b2-sub-1' });
    const r1 = decideDraft(db, fin, { draftId: d1.draftId, expectedRevision: s1.revision, requestKey: 'b2-ret-1', approved: false, note: '第一次退回' });
    const e1 = editDraft(db, site, {
      draftId: d1.draftId, expectedRevision: r1.revision,
      candidate: {
        projectId: pid, businessDate: '2026-12-10', item: '三相电表', quantity: '2', unit: '只',
        buyUnitCent: null, costCent: 6500, paidCent: null, supplier: null, recipient: null,
        settlementReferenceCent: null, accountId: null, oldDebt: null, prepay: null,
      },
    });
    assert.equal(e1.sourceText, '买电表1块65元');
    assert.equal(e1.manualEdited, true);
    const read1 = readDraft(db, site, { draftId: d1.draftId });
    assert.equal(read1.manualEdited, true);
    assert.ok(read1.manualDiffs.some((d) => d.field === 'item' && d.to === '三相电表'));

    const s2 = submitDraft(db, site, { draftId: d1.draftId, expectedRevision: e1.revision, requestKey: 'b2-sub-2' });
    const r2 = decideDraft(db, fin, { draftId: d1.draftId, expectedRevision: s2.revision, requestKey: 'b2-ret-2', approved: false, note: '第二次退回' });
    assert.equal(r2.status, 'returned');

    // NEW-3 negative: dropping 2nd line without omittedItems must still fail
    assert.throws(() => createDraft(db, site, {
      kind: 'purchase',
      sourceText: '买电表1块65元另买胶带2卷10元',
      candidate: {
        projectId: pid, businessDate: '2026-12-10', item: '电表', quantity: '1', unit: '块',
        buyUnitCent: null, costCent: 6500, paidCent: null, supplier: null, recipient: null,
        settlementReferenceCent: null, accountId: null, oldDebt: null, prepay: null,
      },
    }), /MULTI_ITEM_REQUIRES_REVIEW/);

    // NEW-6: multi-line with header settlementReferenceCent=60000 and null line settlementReferenceCent
    const dMulti = createDraft(db, site, {
      kind: 'purchase',
      sourceText: '买电表1块65元胶带2卷10元，一口价结算600元',
      candidate: {
        projectId: pid, businessDate: '2026-12-10', item: '电表', quantity: '1', unit: '块',
        buyUnitCent: null, costCent: 7500, paidCent: null, supplier: null, recipient: null,
        settlementReferenceCent: 60000, accountId: null, oldDebt: null, prepay: null,
        items: [
          { item: '电表', quantity: '1', unit: '块', buyUnitCent: null, costCent: 6500, settlementReferenceCent: null, recipient: null },
          { item: '胶带', quantity: '2', unit: '卷', buyUnitCent: null, costCent: 1000, settlementReferenceCent: null, recipient: null },
        ],
      },
    });
    const sMulti = submitDraft(db, site, { draftId: dMulti.draftId, expectedRevision: dMulti.revision, requestKey: 'b2-multi-sub' });
    const decMulti = decideDraft(db, fin, { draftId: dMulti.draftId, expectedRevision: sMulti.revision, requestKey: 'b2-multi-dec', approved: true, note: null });
    const docMeta = db.prepare('SELECT settlement_reference_cent FROM v2_doc_meta WHERE draft_id=?').get(dMulti.draftId);
    assert.equal(docMeta.settlement_reference_cent, 60000);
    const lineSettles = db.prepare('SELECT line_settle_cent FROM item_line il JOIN ledger_event e ON e.id=il.event_id WHERE e.id=?').all(decMulti.receipts[0].eventId);
    assert.ok(lineSettles.every((row) => row.line_settle_cent === null));

    // NEW-1: prepay -> refund -> unapplied=0 -> cross-supplier / depleted prepay blocked -> invariants green
    const prepayRes = requestAndApprove(db, admin, {
      kind: 'prepay', projectId: pid, amountCent: 30000, accountId: acc, payDate: '2026-12-10',
      counterparty: '甲五金店', reason: '甲五金预付', requestKey: 'b2-prepay-1',
    });
    const prepayCashLineId = prepayRes.cashLineIds[0];

    // Cross-supplier draft must fail at submit with COUNTERPARTY_MISMATCH
    const dCross = createDraft(db, site, {
      kind: 'purchase',
      sourceText: null,
      candidate: {
        projectId: pid, businessDate: '2026-12-10', item: '水泥', quantity: '1', unit: '吨',
        buyUnitCent: null, costCent: 80000, paidCent: null, supplier: '乙水泥厂', recipient: null,
        settlementReferenceCent: null, accountId: null, oldDebt: null,
        prepay: { amountCent: 30000, sourceCashLineId: prepayCashLineId },
      },
    });
    assert.throws(
      () => submitDraft(db, site, { draftId: dCross.draftId, expectedRevision: dCross.revision, requestKey: 'b2-cross-sub' }),
      /COUNTERPARTY_MISMATCH/
    );

    // Refund without sourceCashLineId must fail BAD_INPUT
    assert.throws(
      () => requestAndApprove(db, admin, {
        kind: 'refund', projectId: pid, amountCent: 30000, accountId: acc, payDate: '2026-12-10',
        counterparty: '甲五金店', reason: '无源退款', requestKey: 'b2-refund-nosrc',
      }),
      /BAD_INPUT/
    );

    // Refund full 30000 bound to prepayCashLineId
    requestAndApprove(db, admin, {
      kind: 'refund', projectId: pid, sourceCashLineId: prepayCashLineId, amountCent: 30000, accountId: acc,
      payDate: '2026-12-10', counterparty: '甲五金店', reason: '甲五金退款', requestKey: 'b2-refund-ok',
    });
    assert.equal(db.prepare('SELECT unapplied_cent FROM v_prepay_paid WHERE cash_line_id=?').get(prepayCashLineId).unapplied_cent, 0);

    // Over-refund must fail PAYMENT_OVERAPPLY
    assert.throws(
      () => requestAndApprove(db, admin, {
        kind: 'refund', projectId: pid, sourceCashLineId: prepayCashLineId, amountCent: 1000, accountId: acc,
        payDate: '2026-12-10', counterparty: '甲五金店', reason: '超额退款', requestKey: 'b2-refund-over',
      }),
      /PAYMENT_OVERAPPLY/
    );

    // Same supplier after full refund must fail PAYMENT_OVERAPPLY
    const dSameAfterRefund = createDraft(db, site, {
      kind: 'purchase',
      sourceText: null,
      candidate: {
        projectId: pid, businessDate: '2026-12-10', item: '五金', quantity: '1', unit: '批',
        buyUnitCent: null, costCent: 80000, paidCent: null, supplier: '甲五金店', recipient: null,
        settlementReferenceCent: null, accountId: null, oldDebt: null,
        prepay: { amountCent: 30000, sourceCashLineId: prepayCashLineId },
      },
    });
    assert.throws(
      () => submitDraft(db, site, { draftId: dSameAfterRefund.draftId, expectedRevision: dSameAfterRefund.revision, requestKey: 'b2-same-after-ref' }),
      /PAYMENT_OVERAPPLY/
    );

    assertLedgerInvariants(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
