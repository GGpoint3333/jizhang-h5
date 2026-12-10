import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, initSchema, tx } from '../lib/db.mjs';
import { applyMigrations, bootstrapAdmin, createUser } from '../lib/auth.mjs';
import {
  grantRole, revokeRole, createDraft, reextractDraft, submitDraft, decideDraft, factQuery,
} from '../lib/v2.mjs';
import { extractCandidate } from '../lib/v2-extract.mjs';
import { migrateEditableItems, rollbackEditableItems } from '../lib/v2-items-migration.mjs';
import { assertLedgerInvariants, captureLedgerSnapshot, diffLedgerSnapshot } from '../scripts/lib/invariants.mjs';

function setupEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'jz-rg09-'));
  const db = openDb(join(dir, 'rg09.db'));
  initSchema(db);
  applyMigrations(db);
  const adminId = bootstrapAdmin(db, { loginSubject: 'rg09-admin', password: 'Audit-Local-Only-12', displayName: '管理' });
  const admin = { id: adminId, role: 'admin' };
  const { pidA, pidB, acc } = tx(db, () => {
    const a = Number(db.prepare("INSERT INTO project(code,name) VALUES('A','合成项目A')").run().lastInsertRowid);
    const b = Number(db.prepare("INSERT INTO project(code,name) VALUES('B','合成项目B')").run().lastInsertRowid);
    for (const p of [a, b]) {
      for (const name of ['小料', '其他杂费']) {
        db.prepare('INSERT INTO category(project_id,code,name) VALUES(?,?,?)').run(p, name, name);
      }
    }
    const ca = Number(db.prepare("INSERT INTO cash_account(code,name,kind) VALUES('C1','现金','company')").run().lastInsertRowid);
    db.prepare('INSERT INTO project_account(project_id,account_id) VALUES(?,?)').run(a, ca);
    db.prepare('INSERT INTO project_account(project_id,account_id) VALUES(?,?)').run(b, ca);
    return { pidA: a, pidB: b, acc: ca };
  });
  const mkUser = (sub, gRole, pRole) => {
    const uid = createUser(db, admin, { loginSubject: sub, password: 'Audit-Local-Only-12', displayName: sub, role: gRole });
    grantRole(db, admin, { userId: uid, projectId: pidA, role: pRole });
    grantRole(db, admin, { userId: uid, projectId: pidB, role: pRole });
    return { id: uid, role: gRole };
  };
  const site = mkUser('rg09-site', 'material', 'site');
  const fin = mkUser('rg09-fin', 'finance', 'finance');
  const manager = mkUser('rg09-mgr', 'material', 'manager');
  const owner = mkUser('rg09-owner', 'owner', 'owner');
  return { dir, db, admin, pidA, pidB, acc, site, fin, manager, owner };
}

test('RG09 T1/T4: 10 cross-project tx + 75/20/45 example & idempotent replay', () => {
  const { dir, db, pidA, pidB, acc, site, fin } = setupEnv();
  try {
    let oldEventId;
    const expectedCost = [0, 0];
    const expectedOutflow = [0, 0];
    const pids = [pidA, pidB];
    for (let i = 0; i < 10; i++) {
      const j = i < 2 ? 0 : i % 2;
      const pid = pids[j];
      const cost = i === 0 ? 4500 : i === 1 ? 6500 : 5100 + 37 * i;
      const paid = i === 0 ? 0 : i === 1 ? 2000 : 100 * i;
      const extra = i === 1 ? 4500 : 0;
      const d = createDraft(db, site, {
        kind: 'purchase',
        sourceText: null,
        candidate: {
          projectId: pid, businessDate: i === 0 ? '2026-12-07' : '2026-12-08',
          item: '合成材料' + i, quantity: '1', unit: '块', buyUnitCent: null, costCent: cost,
          paidCent: paid, supplier: '合成供应' + i, recipient: '合成签收' + i,
          settlementReferenceCent: null, accountId: acc,
          oldDebt: extra ? { amountCent: extra, targetEventId: oldEventId, payee: null } : null,
          prepay: null,
        },
      });
      const s = submitDraft(db, site, { draftId: d.draftId, expectedRevision: d.revision, requestKey: `t1-sub-${i}` });
      const r = decideDraft(db, fin, { draftId: d.draftId, expectedRevision: s.revision, requestKey: `t1-dec-${i}`, approved: true, note: null });
      const replay = decideDraft(db, fin, { draftId: d.draftId, expectedRevision: s.revision, requestKey: `t1-dec-${i}`, approved: true, note: null });
      assert.equal(replay.replay, true);
      assert.equal(replay.businessNo, r.businessNo);
      if (i === 0) oldEventId = r.receipts.find((x) => x.role === 'cost').eventId;
      expectedCost[j] += cost;
      expectedOutflow[j] += paid + extra;
    }

    // 75/20/45 full example
    const old2 = createDraft(db, site, {
      kind: 'purchase', sourceText: null,
      candidate: {
        projectId: pidA, businessDate: '2026-12-08', item: '合成旧单', quantity: '1', unit: '块',
        buyUnitCent: null, costCent: 4500, paidCent: null, supplier: '合成供应甲', recipient: null,
        settlementReferenceCent: null, accountId: null, oldDebt: null, prepay: null,
      },
    });
    const old2Sub = submitDraft(db, site, { draftId: old2.draftId, expectedRevision: old2.revision, requestKey: 't4-old-sub' });
    const old2Dec = decideDraft(db, fin, { draftId: old2.draftId, expectedRevision: old2Sub.revision, requestKey: 't4-old-dec', approved: true, note: null });

    const before = captureLedgerSnapshot(db);
    const full = createDraft(db, site, {
      kind: 'purchase', sourceText: null,
      candidate: {
        projectId: pidA, businessDate: '2026-12-09', item: '合成电表', quantity: '1', unit: '块',
        buyUnitCent: null, costCent: 7500, paidCent: 2000, supplier: '合成供应甲', recipient: null,
        settlementReferenceCent: null, accountId: acc,
        oldDebt: { amountCent: 4500, targetEventId: old2Dec.receipts[0].eventId, payee: null }, prepay: null,
        items: [
          { item: '合成电表', quantity: '1', unit: '块', buyUnitCent: null, costCent: 6500, settlementReferenceCent: null, recipient: null },
          { item: '合成胶带', quantity: '2', unit: '卷', buyUnitCent: null, costCent: 1000, settlementReferenceCent: null, recipient: null },
        ],
      },
    });
    const fullSub = submitDraft(db, site, { draftId: full.draftId, expectedRevision: full.revision, requestKey: 't4-full-sub' });
    const fullDec = decideDraft(db, fin, { draftId: full.draftId, expectedRevision: fullSub.revision, requestKey: 't4-full-dec', approved: true, note: null });
    const fullReplay = decideDraft(db, fin, { draftId: full.draftId, expectedRevision: fullSub.revision, requestKey: 't4-full-dec', approved: true, note: null });
    assert.equal(fullReplay.replay, true);
    assert.equal(fullReplay.businessNo, fullDec.businessNo);

    const diff = diffLedgerSnapshot(before, captureLedgerSnapshot(db));
    assert.equal(diff.eventDelta, 3);
    assert.equal(diff.costDelta, 7500);
    assert.equal(diff.cashDelta, -6500);
    assert.equal(db.prepare('SELECT payable_cent FROM v_payable WHERE target_event_id=?').get(fullDec.receipts[0].eventId).payable_cent, 5500);
    assert.equal(db.prepare('SELECT payable_cent FROM v_payable WHERE target_event_id=?').get(old2Dec.receipts[0].eventId).payable_cent, 0);
    assertLedgerInvariants(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RG09 T2a/T2b: single & punctuated/joined multi-item extraction', () => {
  const single = extractCandidate('一块电表65元', 1, '2026-12-08');
  assert.equal(single.candidate.item, '电表');
  assert.equal(single.candidate.costCent, 6500);

  for (const text of ['买电表1块65元，另买胶带2卷10元', '买电表1块65元和胶带2卷10元']) {
    const multi = extractCandidate(text, 1, '2026-12-09');
    assert.equal(multi.candidate.items.length, 2);
    assert.equal(multi.candidate.costCent, 7500);
    assert.equal(multi.question?.field, 'items');
  }
});

test('RG09 T3a/T5a/T6/T7b: reextract, unallocated document payment, migration rollback, manager projection & revocation', () => {
  const { dir, db, admin, pidA, acc, site, fin, manager, owner } = setupEnv();
  try {
    // T3a: same-draft reextract preserves source_revision and updates candidate
    const d = createDraft(db, site, {
      kind: 'purchase', sourceText: '买电表1块65元和胶带2卷10元',
      candidate: {
        projectId: pidA, businessDate: '2026-12-09', item: '电表', quantity: '1', unit: '块',
        buyUnitCent: null, costCent: 7500, paidCent: null, supplier: null, recipient: null,
        settlementReferenceCent: null, accountId: null, oldDebt: null, prepay: null,
        items: [
          { item: '电表', quantity: '1', unit: '块', buyUnitCent: null, costCent: 6500, settlementReferenceCent: null, recipient: null },
          { item: '胶带', quantity: '2', unit: '卷', buyUnitCent: null, costCent: 1000, settlementReferenceCent: null, recipient: null },
        ],
      },
    });
    const re = reextractDraft(db, site, {
      draftId: d.draftId, expectedRevision: d.revision, sourceText: '一块水表88元',
      candidate: {
        projectId: pidA, businessDate: '2026-12-09', item: '水表', quantity: '1', unit: '块',
        buyUnitCent: null, costCent: 8800, paidCent: null, supplier: null, recipient: null,
        settlementReferenceCent: null, accountId: null, oldDebt: null, prepay: null,
      },
    });
    assert.equal(re.revision, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM v2_source_revision WHERE draft_id=?').get(d.draftId).n, 1);

    // T5a: document-level payment unallocated to item lines
    const partial = createDraft(db, site, {
      kind: 'purchase', sourceText: null,
      candidate: {
        projectId: pidA, businessDate: '2026-12-09', item: '合成表', quantity: '1', unit: '块',
        buyUnitCent: null, costCent: 7500, paidCent: 2000, supplier: '供应甲', recipient: null,
        settlementReferenceCent: null, accountId: acc, oldDebt: null, prepay: null,
        items: [
          { item: '合成表', quantity: '1', unit: '块', buyUnitCent: null, costCent: 6500, settlementReferenceCent: null, recipient: null },
          { item: '合成带', quantity: '2', unit: '卷', buyUnitCent: null, costCent: 1000, settlementReferenceCent: null, recipient: null },
        ],
      },
    });
    const ps = submitDraft(db, site, { draftId: partial.draftId, expectedRevision: partial.revision, requestKey: 'rg09-t5a-sub' });
    decideDraft(db, fin, { draftId: partial.draftId, expectedRevision: ps.revision, requestKey: 'rg09-t5a-dec', approved: true, note: null });
    const qPaid = factQuery(db, owner, { projectId: pidA, metric: 'ownPaid', item: '合成带' });
    assert.equal(qPaid.totalCent, null);
    assert.equal(qPaid.unallocated, true);
    assert.equal(qPaid.documents[0].paidCent, 2000);
    assert.equal(qPaid.items[0].paidCent, null);

    // T6: migration + rollback monotonic revision
    const mig = migrateEditableItems(db);
    assert.equal(mig.changed, 1);
    const rb = rollbackEditableItems(db);
    assert.equal(rb.reverted, 1);
    assert.equal(db.prepare('SELECT revision FROM v2_draft WHERE id=?').get(d.draftId).revision, 4);

    // T7b: manager projection + 403 on cost + live revocation
    const mgrItems = factQuery(db, manager, { projectId: pidA, metric: 'items', item: null });
    assert.ok(mgrItems.items.length >= 2);
    assert.equal('costCent' in mgrItems.items[0], false);
    assert.throws(() => factQuery(db, manager, { projectId: pidA, metric: 'cost', item: null }), (e) => e.code === 'DENIED');
    revokeRole(db, admin, { userId: site.id, projectId: pidA });
    assert.throws(() => factQuery(db, site, { projectId: pidA, metric: 'items', item: null }), (e) => e.code === 'DENIED');
    assertLedgerInvariants(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
