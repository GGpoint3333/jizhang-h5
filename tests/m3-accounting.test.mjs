import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import bin from '@sparticuz/chromium';
import { assertLedgerInvariants, captureLedgerSnapshot, diffLedgerSnapshot, recordAcceptanceSqlDiff } from '../scripts/lib/invariants.mjs';

const ROOT = process.cwd();
const hasBuild = (() => {
  try {
    execFileSync('test', ['-f', '.next/BUILD_ID'], { cwd: ROOT });
    return true;
  } catch {
    return false;
  }
})();

let server;
let browser;
let workDir;
let dbFile;
let attachDir;
const port = 3623;
const baseUrl = `http://127.0.0.1:${port}`;

let adminCtx;
let ownerCtx;
let finCtx;
let fin2Ctx;
let siteCtx;
let mgrCtx;
let projectId;
let accountId;

const apiPost = async (ctx, path, data) => {
  const r = await ctx.request.post(`${baseUrl}${path}`, { data });
  const body = await r.json().catch(() => ({}));
  return { status: r.status(), ok: r.ok(), body };
};
const apiGet = async (ctx, path) => {
  const r = await ctx.request.get(`${baseUrl}${path}`);
  const body = await r.json().catch(() => ({}));
  return { status: r.status(), ok: r.ok(), body };
};
const v2 = (ctx, action, input) => apiPost(ctx, '/api/v2', { action, input });

before(async () => {
  if (!hasBuild) {
    execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit' });
  }
  workDir = mkdtempSync(join(tmpdir(), 'jizhang-m3-'));
  dbFile = join(workDir, 'local.db');
  attachDir = join(workDir, 'attachment');

  server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', String(port)], {
    cwd: ROOT,
    env: { ...process.env, JIZHANG_DB: dbFile, JIZHANG_V2_ATTACHMENT_DIR: attachDir },
    stdio: 'ignore',
  });

  let ready = false;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${baseUrl}/api/auth`);
      if (r.ok) { ready = true; break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(ready, 'Next.js server failed to start');

  browser = await chromium.launch({
    executablePath: await bin.executablePath(),
    args: bin.args,
  });

  const newCtx = () => browser.newContext({ viewport: { width: 500, height: 881 } });
  adminCtx = await newCtx();
  ownerCtx = await newCtx();
  finCtx = await newCtx();
  fin2Ctx = await newCtx();
  siteCtx = await newCtx();
  mgrCtx = await newCtx();

  const pw = 'M3-Audit-Pass-123';
  assert.ok((await apiPost(adminCtx, '/api/auth', { action: 'bootstrap', loginSubject: 'm3-admin', password: pw, displayName: 'M3超管' })).ok);
  projectId = (await v2(adminCtx, 'createProject', { code: 'M3P', name: 'M3账务项目' })).body.projectId;
  accountId = (await v2(adminCtx, 'createAccount', { code: 'M3CASH', name: 'M3现金户', kind: 'company' })).body.accountId;
  await v2(adminCtx, 'linkAccount', { projectId, accountId });

  for (const [ctx, subj, role, userRole] of [
    [ownerCtx, 'm3-owner', 'owner', 'owner'],
    [finCtx, 'm3-fin', 'finance', 'finance'],
    [fin2Ctx, 'm3-fin2', 'finance', 'finance'],
    [siteCtx, 'm3-site', 'site', 'material'],
    [mgrCtx, 'm3-mgr', 'manager', 'material'],
  ]) {
    const u = await v2(adminCtx, 'createUser', { loginSubject: subj, password: pw, displayName: subj, role: userRole });
    assert.ok(u.ok);
    await v2(adminCtx, 'grant', { userId: u.body.userId, projectId, role });
    assert.ok((await apiPost(ctx, '/api/auth', { action: 'login', loginSubject: subj, password: pw })).ok);
  }
});

after(async () => {
  await browser?.close();
  if (server) {
    server.kill();
    await new Promise((r) => server.once('exit', r));
  }
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

test('C6 四态 & RG05: explicit 0 stays 0, unstated null stays null, never flattened; concurrent approve posts exactly once (M08)', async () => {
  // 1) Explicit zero paidCent: 0 vs unstated paidCent: null
  const cNull = {
    projectId, businessDate: '2026-12-08', item: 'C6未说明材料', quantity: '1', unit: '个',
    buyUnitCent: null, costCent: 4500, paidCent: null, supplier: '供应A', recipient: null,
    settlementReferenceCent: null, accountId: null, oldDebt: null, prepay: null,
  };
  const cZero = {
    projectId, businessDate: '2026-12-08', item: 'C6明确零付材料', quantity: '1', unit: '个',
    buyUnitCent: null, costCent: 3000, paidCent: 0, supplier: '供应A', recipient: null,
    settlementReferenceCent: null, accountId: null, oldDebt: null, prepay: null,
  };

  const dNull = (await v2(siteCtx, 'create', { kind: 'purchase', candidate: cNull, sourceText: null })).body;
  const sNull = (await v2(siteCtx, 'submit', { draftId: dNull.draftId, expectedRevision: dNull.revision, requestKey: 'c6-sub-null' })).body;

  // Concurrent approval race with two distinct requestKeys by fin & fin2: only one succeeds (200), other gets 409!
  const [race1, race2] = await Promise.all([
    v2(finCtx, 'decide', { draftId: dNull.draftId, expectedRevision: sNull.revision, requestKey: 'c6-race-1', approved: true, note: null }),
    v2(fin2Ctx, 'decide', { draftId: dNull.draftId, expectedRevision: sNull.revision, requestKey: 'c6-race-2', approved: true, note: null }),
  ]);
  const statuses = [race1.status, race2.status].sort();
  assert.deepEqual(statuses, [200, 409]);
  const okRace = race1.status === 200 ? race1.body : race2.body;
  assert.equal(okRace.paidCent, null, 'paidCent:null must remain null in receipt');

  const dZero = (await v2(siteCtx, 'create', { kind: 'purchase', candidate: cZero, sourceText: null })).body;
  const sZero = (await v2(siteCtx, 'submit', { draftId: dZero.draftId, expectedRevision: dZero.revision, requestKey: 'c6-sub-zero' })).body;
  const rZero = (await v2(finCtx, 'decide', { draftId: dZero.draftId, expectedRevision: sZero.revision, requestKey: 'c6-dec-zero', approved: true, note: null })).body;
  assert.equal(rZero.paidCent, 0, 'explicit paidCent:0 must remain 0');

  const qNull = (await v2(finCtx, 'query', { projectId, metric: 'items', item: 'C6未说明材料' })).body;
  const qZero = (await v2(finCtx, 'query', { projectId, metric: 'items', item: 'C6明确零付材料' })).body;
  assert.equal(qNull.documents[0].paidCent, null);
  assert.equal(qZero.documents[0].paidCent, 0);

  // Manager has keys stripped cleanly
  const qMgr = (await v2(mgrCtx, 'query', { projectId, metric: 'items', item: 'C6明确零付材料' })).body;
  assert.equal('paidCent' in qMgr.documents[0], false);
  assert.equal('costCent' in qMgr.items[0], false);
});

test('A04 + A07: §3 75/20/45 算例全链路 + 幂等重放 + 分摊追问 unallocated:true 与 documents[paidCent=2000] 只一次', async () => {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  const oldTarget = db.prepare("SELECT id FROM ledger_event WHERE project_id=? AND kind='cost_only' AND state='posted' LIMIT 1").get(projectId);
  db.close();

  const dbRo = new DatabaseSync(dbFile, { readOnly: true });
  const before = captureLedgerSnapshot(dbRo);
  dbRo.close();

  const cand = {
    projectId, businessDate: '2026-12-09', item: '电表', quantity: '1', unit: '块',
    buyUnitCent: null, costCent: 7500, paidCent: 2000, supplier: 'A04供应', recipient: null,
    settlementReferenceCent: null, accountId,
    oldDebt: { amountCent: 4500, targetEventId: oldTarget.id, payee: null }, prepay: null,
    items: [
      { item: '电表', quantity: '1', unit: '块', buyUnitCent: null, costCent: 6500, settlementReferenceCent: null, recipient: null },
      { item: '胶带', quantity: '2', unit: '卷', buyUnitCent: null, costCent: 1000, settlementReferenceCent: null, recipient: null },
    ],
  };
  const drRes = await v2(siteCtx, 'create', { kind: 'purchase', candidate: cand, sourceText: null });
  assert.equal(drRes.status, 201);
  const dr = drRes.body;
  const sbRes = await v2(siteCtx, 'submit', { draftId: dr.draftId, expectedRevision: dr.revision, requestKey: 'a04-submit-1' });
  assert.equal(sbRes.status, 200);
  const sb = sbRes.body;
  const dec1Res = await v2(finCtx, 'decide', { draftId: dr.draftId, expectedRevision: sb.revision, requestKey: 'a04-decide-1', approved: true, note: null });
  assert.equal(dec1Res.status, 200);
  const dec1 = dec1Res.body;
  const dec2 = (await v2(finCtx, 'decide', { draftId: dr.draftId, expectedRevision: sb.revision, requestKey: 'a04-decide-1', approved: true, note: null })).body;

  assert.equal(dec2.replay, true);
  assert.equal(dec2.businessNo, dec1.businessNo);
  assert.equal(dec1.costCent, 7500);
  assert.equal(dec1.paidCent, 2000);
  assert.equal(dec1.oldDebtCent, 4500);

  const dbCheck = new DatabaseSync(dbFile, { readOnly: true });
  const diff = diffLedgerSnapshot(before, captureLedgerSnapshot(dbCheck));
  assert.equal(diff.eventDelta, 3);
  assert.equal(diff.costDelta, 7500);
  assert.equal(diff.cashDelta, -6500);
  assert.equal(dbCheck.prepare('SELECT payable_cent FROM v_payable WHERE target_event_id=?').get(dec1.receipts[0].eventId).payable_cent, 5500);
  assert.equal(dbCheck.prepare('SELECT payable_cent FROM v_payable WHERE target_event_id=?').get(oldTarget.id).payable_cent, 0);
  assertLedgerInvariants(dbCheck);
  const a07Before = captureLedgerSnapshot(dbCheck);
  dbCheck.close();
  await recordAcceptanceSqlDiff('A04', diff);

  // A07: Query paid for 电表 & 胶带 -> item-level paidCent:null + paymentAllocation:'unallocated', doc paidCent:2000 once
  for (const itemName of ['电表', '胶带']) {
    const qPaid = (await v2(finCtx, 'query', { projectId, metric: 'ownPaid', item: itemName })).body;
    assert.equal(qPaid.totalCent, null);
    assert.equal(qPaid.unallocated, true);
    assert.equal(qPaid.items[0].paidCent, null);
    assert.equal(qPaid.items[0].paymentAllocation, 'unallocated');
    const matchDocs = qPaid.documents.filter((d) => d.businessNo === dec1.businessNo);
    assert.equal(matchDocs.length, 1);
    assert.equal(matchDocs[0].paidCent, 2000);
  }
  const dbA07After = new DatabaseSync(dbFile, { readOnly: true });
  await recordAcceptanceSqlDiff('A07', a07Before, captureLedgerSnapshot(dbA07After));
  dbA07After.close();
});

test('A05 + RG07 + RG08 + M11/M12/M15: 预付300 -> 抵扣800(payable 500) -> 老板撤销抵扣(800,300) + 自批audit + 财务403 + 退款 + 红字冲销(payment_link只增不删)', async () => {
  const dbBefore = new DatabaseSync(dbFile, { readOnly: true });
  const a05Before = captureLedgerSnapshot(dbBefore);
  const initLinks = dbBefore.prepare('SELECT count(*) c FROM payment_link').get().c;
  const initCash = dbBefore.prepare('SELECT count(*) c, COALESCE(SUM(amount_cent),0) s FROM cash_line').get();
  dbBefore.close();

  // 1) Finance registers 300 yuan prepay (RG07) -> status pending; finance tries to approve -> 403!
  const reg = await v2(finCtx, 'registerPayment', {
    kind: 'prepay', projectId, amountCent: 30000, accountId,
    payDate: '2026-12-08', counterparty: '预付厂甲', requestKey: 'a05-reg-prepay-300',
  });
  assert.equal(reg.status, 201);
  assert.equal(reg.body.status, 'pending');

  const finApproveForbidden = await v2(finCtx, 'decideAdjustment', {
    adjustmentId: reg.body.adjustmentId, approved: true, note: null, requestKey: 'a05-fin-try-approve',
  });
  assert.equal(finApproveForbidden.status, 403);

  // Owner approves pending prepay -> cash outflow -30000 & is_prepay=1
  const ownerApprovePrepay = await v2(ownerCtx, 'decideAdjustment', {
    adjustmentId: reg.body.adjustmentId, approved: true, note: null, requestKey: 'a05-owner-app-prepay',
  });
  assert.equal(ownerApprovePrepay.status, 200);
  assert.equal(ownerApprovePrepay.body.status, 'approved');
  const prepayCashLineId = ownerApprovePrepay.body.cashLineIds[0];
  assert.ok(prepayCashLineId > 0);

  // 2) Create & approve 800 yuan purchase using 300 prepay deduction + "一口价结算600" (Q-D10)
  const pur800 = {
    projectId, businessDate: '2026-12-09', item: '防爆配电箱', spec: 'PZ30', quantity: '1', unit: '台',
    buyUnitCent: null, costCent: 80000, paidCent: null, supplier: '预付厂甲', recipient: null,
    settlementReferenceCent: 60000, accountId: null, oldDebt: null,
    prepay: { amountCent: 30000, sourceCashLineId: prepayCashLineId },
  };
  const d800 = (await v2(siteCtx, 'create', { kind: 'purchase', candidate: pur800, sourceText: null })).body;
  const s800 = (await v2(siteCtx, 'submit', { draftId: d800.draftId, expectedRevision: d800.revision, requestKey: 'a05-sub-800' })).body;
  const dec800 = (await v2(finCtx, 'decide', { draftId: d800.draftId, expectedRevision: s800.revision, requestKey: 'a05-dec-800', approved: true, note: null })).body;
  const e800Id = dec800.receipts[0].eventId;
  const linkId = dec800.receipts.find((r) => r.role === 'prepay').linkId;

  const dbMid = new DatabaseSync(dbFile, { readOnly: true });
  assert.equal(dbMid.prepare('SELECT payable_cent FROM v_payable WHERE target_event_id=?').get(e800Id).payable_cent, 50000);
  assert.equal(dbMid.prepare('SELECT unapplied_cent FROM v_prepay_paid WHERE cash_line_id=?').get(prepayCashLineId).unapplied_cent, 0);
  const cashAfterDeduct = dbMid.prepare('SELECT count(*) c FROM cash_line').get().c;
  const linksAfterDeduct = dbMid.prepare('SELECT count(*) c FROM payment_link').get().c;
  assert.equal(linksAfterDeduct, initLinks + 1);
  assertLedgerInvariants(dbMid);
  dbMid.close();

  // Check settlementReferenceCent 60000 is independent of costCent 80000 in ledger-backed query
  const qSettle = (await v2(finCtx, 'query', { projectId, metric: 'items', item: '防爆配电箱' })).body;
  assert.equal(qSettle.items[0].costCent, 80000);
  assert.equal(qSettle.items[0].settlementReferenceCent, 60000);

  // 3) Owner uses requestAndApprove to undo prepay deduction (self-approved = 1, finance would get 403)
  const finReqAndApp = await v2(finCtx, 'requestAndApprove', {
    kind: 'prepay_undo', projectId, draftId: d800.draftId, linkId, reason: '核对退回抵扣', requestKey: 'a05-fin-raa',
  });
  assert.equal(finReqAndApp.status, 403);

  const ownerUndo = await v2(ownerCtx, 'requestAndApprove', {
    kind: 'prepay_undo', projectId, draftId: d800.draftId, linkId, reason: '老板自批解除抵扣', requestKey: 'a05-owner-undo',
  });
  assert.equal(ownerUndo.status, 200);
  assert.equal(ownerUndo.body.selfApproved, true);

  // Verify audit shows self_approved=1 & payment_link kept row with revoked_at set & payable 800 & prepay 300 & cash count unchanged
  const auditRes = await apiGet(ownerCtx, `/api/v2?resource=audit&projectId=${projectId}&selfApprovedOnly=1`);
  assert.equal(auditRes.status, 200);
  assert.ok(auditRes.body.logs.some((l) => l.selfApproved === true && l.objectKey === String(ownerUndo.body.adjustmentId)));

  const dbAfterUndo = new DatabaseSync(dbFile, { readOnly: true });
  assert.equal(dbAfterUndo.prepare('SELECT count(*) c FROM cash_line').get().c, cashAfterDeduct);
  assert.equal(dbAfterUndo.prepare('SELECT count(*) c FROM payment_link').get().c, linksAfterDeduct);
  const linkRow = dbAfterUndo.prepare('SELECT revoked_at, revoke_adjustment_id FROM payment_link WHERE id=?').get(linkId);
  assert.ok(linkRow.revoked_at);
  assert.equal(linkRow.revoke_adjustment_id, ownerUndo.body.adjustmentId);
  assert.equal(dbAfterUndo.prepare('SELECT payable_cent FROM v_payable WHERE target_event_id=?').get(e800Id).payable_cent, 80000);
  assert.equal(dbAfterUndo.prepare('SELECT unapplied_cent FROM v_prepay_paid WHERE cash_line_id=?').get(prepayCashLineId).unapplied_cent, 30000);
  assertLedgerInvariants(dbAfterUndo);
  dbAfterUndo.close();

  // Trigger guard: DELETE FROM payment_link MUST fail!
  const rwDb = new DatabaseSync(dbFile);
  assert.throws(() => rwDb.prepare('DELETE FROM payment_link WHERE id=?').run(linkId));
  rwDb.close();

  // 4) Refund 300 yuan -> separate income cash_line bound to prepayCashLineId (NEW-1)
  const refBad = await v2(adminCtx, 'requestAndApprove', {
    kind: 'refund', projectId, amountCent: 30000, accountId, payDate: '2026-12-09',
    counterparty: '预付厂甲', reason: '无源预付退款应拒', requestKey: 'a05-admin-refund-missing-src',
  });
  assert.equal(refBad.status, 400);

  const refRes = await v2(adminCtx, 'requestAndApprove', {
    kind: 'refund', projectId, sourceCashLineId: prepayCashLineId, amountCent: 30000, accountId, payDate: '2026-12-09',
    counterparty: '预付厂甲', reason: '预付原路退款', requestKey: 'a05-admin-refund',
  });
  assert.equal(refRes.status, 200);
  assert.ok(refRes.body.cashLineIds[0] > 0);

  const dbAfterRef = new DatabaseSync(dbFile, { readOnly: true });
  assert.equal(dbAfterRef.prepare('SELECT unapplied_cent FROM v_prepay_paid WHERE cash_line_id=?').get(prepayCashLineId).unapplied_cent, 0);
  assertLedgerInvariants(dbAfterRef);
  dbAfterRef.close();

  const refOver = await v2(adminCtx, 'requestAndApprove', {
    kind: 'refund', projectId, sourceCashLineId: prepayCashLineId, amountCent: 10000, accountId, payDate: '2026-12-09',
    counterparty: '预付厂甲', reason: '超退应拒', requestKey: 'a05-admin-refund-over',
  });
  assert.equal(refOver.status, 409);

  // 5) Reversal (RG08 + Q-D18 + Q-D29): create & pay a purchase (cost 5000, paid 2000), then reverse the purchase!
  // Per Q-D29: payment_link is revoked cleanly, payment 2000 becomes available prepay, M15 item query excludes reversed cost!
  const revCand = {
    projectId, businessDate: '2026-12-10', item: '拟冲销阀门', quantity: '2', unit: '个',
    buyUnitCent: 2500, costCent: 5000, paidCent: 2000, supplier: '阀门厂', recipient: null,
    settlementReferenceCent: null, accountId, oldDebt: null, prepay: null,
  };
  const dRevRes = await v2(siteCtx, 'create', { kind: 'purchase', candidate: revCand, sourceText: null });
  assert.equal(dRevRes.status, 201);
  const dRev = dRevRes.body;
  const sRevRes = await v2(siteCtx, 'submit', { draftId: dRev.draftId, expectedRevision: dRev.revision, requestKey: 'a05-rev-submit-1' });
  assert.equal(sRevRes.status, 200);
  const sRev = sRevRes.body;
  const pRevRes = await v2(finCtx, 'decide', { draftId: dRev.draftId, expectedRevision: sRev.revision, requestKey: 'a05-rev-decide-1', approved: true, note: null });
  assert.equal(pRevRes.status, 200);
  const pRev = pRevRes.body;
  const costEvId = pRev.receipts.find((r) => r.role === 'cost').eventId;
  const paidEvId = pRev.receipts.find((r) => r.role === 'paid').eventId;

  const adjReq = await v2(finCtx, 'requestAdjustment', {
    kind: 'reversal', projectId, targetEventId: costEvId, reason: '重复录单冲销', requestKey: 'a05-req-rev',
  });
  assert.equal(adjReq.status, 201);
  const adjDec = await v2(ownerCtx, 'decideAdjustment', {
    adjustmentId: adjReq.body.adjustmentId, approved: true, note: null, requestKey: 'a05-dec-rev',
  });
  assert.equal(adjDec.status, 200);

  // Check M15 ledger query matches net cost (reversed item excluded) & Q-D29 unlinked paid cash is now prepay source!
  const qAfterRev = (await v2(finCtx, 'query', { projectId, metric: 'items', item: '拟冲销阀门' })).body;
  assert.equal(qAfterRev.items.length, 0, 'M15 query must reflect general ledger after reversal');

  const dbEnd = new DatabaseSync(dbFile, { readOnly: true });
  const paidCashRow = dbEnd.prepare('SELECT id FROM cash_line WHERE event_id=?').get(paidEvId);
  const prepayAfterRev = dbEnd.prepare('SELECT unapplied_cent FROM v_prepay_paid WHERE cash_line_id=?').get(paidCashRow.id);
  assert.equal(prepayAfterRev.unapplied_cent, 2000, 'Q-D29: unlinked payment from reversed purchase must become available prepay');
  const revEvent = dbEnd.prepare("SELECT kind, state FROM ledger_event WHERE reverses=?").get(costEvId);
  assert.equal(revEvent.kind, 'reverse');
  assert.equal(revEvent.state, 'posted');
  assertLedgerInvariants(dbEnd);
  await recordAcceptanceSqlDiff('A05', a05Before, captureLedgerSnapshot(dbEnd));
  dbEnd.close();

  // Verify A05 Browser E2E UI: finance registers standalone payment via MoneyInput, owner approves in UI (500x881 viewport)
  const finPg = await finCtx.newPage();
  await finPg.goto(`${baseUrl}/v2`);
  const adjBox = finPg.locator('[data-testid="v2-adjustments"]');
  await adjBox.waitFor();
  await adjBox.getByLabel('登记类型').selectOption('standalone');
  const amtInput = adjBox.getByLabel('调整单金额');
  await amtInput.fill('');
  await amtInput.pressSequentially('150.00');
  await adjBox.getByLabel('登记账户').selectOption(String(accountId));
  await adjBox.getByLabel('登记说明').fill('现场零星独立付款');
  await adjBox.getByRole('button', { name: '提交登记（待老板审批）' }).click();
  await adjBox.locator('article').filter({ hasText: '现场零星独立付款' }).waitFor();
  assert.equal(await adjBox.getByRole('button', { name: '批准调整' }).count(), 0, 'finance must not see adjustment approve buttons');
  await finPg.close();

  const ownerPg = await ownerCtx.newPage();
  await ownerPg.goto(`${baseUrl}/v2?screen=3`);
  await ownerPg.getByRole('button', { name: '刷新待办' }).click();
  const ownerAdjCard = ownerPg.locator('[data-testid="v2-adjustments"] article').filter({ hasText: '现场零星独立付款' });
  await ownerAdjCard.waitFor();
  await ownerAdjCard.getByRole('button', { name: '批准调整' }).click();
  await ownerPg.waitForFunction(() =>
    Array.from(document.querySelectorAll('[data-testid="v2-adjustments"] article')).some(
      (el) => el.textContent?.includes('现场零星独立付款') && el.textContent?.includes('approved')
    )
  );
  await ownerPg.close();
});
