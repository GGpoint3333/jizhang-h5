import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { initSchema, openDb, tx } from '../lib/db.mjs';
import { applyMigrations, bootstrapAdmin, createUser } from '../lib/auth.mjs';
import { adminCreateAccount, adminCreateProject, adminLinkAccount } from '../lib/v2-admin.mjs';
import {
  createDraft, decideAdjustment, decideDraft, factQuery, grantRole, ledgerDetail, readDraft,
  recentDuplicate, registerPayment, requestAndApprove, submitDraft,
} from '../lib/v2.mjs';
import { queryText } from '../lib/v2-query.mjs';
import { extractCandidate } from '../lib/v2-extract.mjs';
import { assertLedgerInvariants } from '../scripts/lib/invariants.mjs';

function fixture(t, legacy = false) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  initSchema(db);
  if (legacy) {
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.sql') && Number(name.slice(0, 3)) <= 30).sort()) {
      tx(db, () => {
        db.exec(readFileSync(new URL(file, dir), 'utf8'));
        db.prepare('INSERT OR IGNORE INTO schema_migration(version,name) VALUES(?,?)').run(Number(file.slice(0, 3)), file);
      });
    }
  } else applyMigrations(db);
  const admin = { id: bootstrapAdmin(db, { loginSubject: 'phase-admin', displayName: '测试主管', password: randomUUID() }), role: 'admin' };
  const projects = ['甲', '乙', '丙'].map((name) => adminCreateProject(db, admin, { code: 'phase-' + name, name }).projectId);
  const accountId = adminCreateAccount(db, admin, { code: 'phase-cash', name: '合成账户', kind: 'company' }).accountId;
  for (const projectId of projects) adminLinkAccount(db, admin, { projectId, accountId });
  function user(name, role, projectRole) {
    const id = createUser(db, admin, { loginSubject: 'phase-' + name, displayName: name, role, password: randomUUID() });
    grantRole(db, admin, { userId: id, projectId: projects[2], role: projectRole });
    return { id, role };
  }
  return { db, admin, projects, accountId, finance: user('财务', 'finance', 'finance'), manager: user('项目管理', 'material', 'manager') };
}

const businessDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' }).format(new Date());
const emptyFields = { buyUnitCent: null, paidCent: null, supplier: null, recipient: null,
  settlementReferenceCent: null, accountId: null, oldDebt: null, prepay: null };
const query = (db, who, projectId, metric, extra = {}) => factQuery(db, who, { projectId, metric, item: null, ...extra });

function approveDraft(db, actor, projectId, accountId, { item, amount, paid, kind = 'purchase' }) {
  const draft = createDraft(db, actor, {
    kind, sourceText: null, candidate: {
      ...emptyFields, projectId, businessDate, item, quantity: '1', unit: '个', buyUnitCent: null,
      costCent: amount, paidCent: paid, accountId, supplier: '合成供应方',
    },
  });
  const sub = submitDraft(db, actor, { draftId: draft.draftId, expectedRevision: draft.revision, requestKey: randomUUID() });
  return decideDraft(db, actor, { draftId: sub.draftId, expectedRevision: sub.revision, approved: true, note: null, requestKey: randomUUID() });
}

test('031 保留旧调整单、退款绑定和触发器，并允许正向收款', (t) => {
  const { db, admin, projects, accountId, finance, manager } = fixture(t, true);
  const projectId = projects[2];
  const pay = { projectId, accountId, payDate: businessDate, reason: '合成验收' };
  const prepaid = requestAndApprove(db, admin, { ...pay, kind: 'prepay', amountCent: 200000, requestKey: randomUUID() });
  requestAndApprove(db, admin, { ...pay, kind: 'standalone', amountCent: 7452876, requestKey: randomUUID() });
  const refund = requestAndApprove(db, admin, { ...pay, kind: 'refund', amountCent: 50000, sourceCashLineId: prepaid.cashLineIds[0], requestKey: randomUUID() });
  const oldRows = db.prepare('SELECT * FROM v2_adjustment ORDER BY id').all();
  const oldRefunds = db.prepare('SELECT * FROM v2_prepay_refund ORDER BY id').all();
  applyMigrations(db);
  assert.deepEqual(db.prepare('SELECT * FROM v2_adjustment ORDER BY id').all(), oldRows);
  assert.deepEqual(db.prepare('SELECT * FROM v2_prepay_refund ORDER BY id').all(), oldRefunds);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.throws(() => db.prepare('DELETE FROM v2_adjustment WHERE id=?').run(refund.adjustmentId), /append-only/);
  const cash = query(db, admin, projectId, 'cashNet');
  assert.deepEqual([cash.outflowCent, cash.inflowCent, cash.totalCent], [7652876, 50000, -7602876]);
  assert.equal(query(db, admin, projectId, 'cash').totalCent, 7652876);
  assert.equal(query(db, admin, projects[0], 'cashNet').totalCent, 0);

  const pending = registerPayment(db, finance, { ...pay, kind: 'income', amountCent: 12345, requestKey: randomUUID() });
  assert.equal(query(db, admin, projectId, 'cashNet').totalCent, -7602876);
  const approve = { adjustmentId: pending.adjustmentId, approved: true, note: null, requestKey: randomUUID() };
  assert.throws(() => decideAdjustment(db, finance, approve), /DENIED/);
  const receipt = decideAdjustment(db, admin, approve);
  assert.equal(decideAdjustment(db, admin, approve).businessNo, receipt.businessNo);
  assert.equal(query(db, admin, projectId, 'cashNet').totalCent, -7590531);
  assert.equal(query(db, admin, projectId, 'cost').totalCent, 0);
  const managerRows = query(db, manager, projectId, 'items', { browse: true, kind: 'income' }).cashRecords;
  assert.deepEqual(managerRows, []);
  assert.throws(() => ledgerDetail(db, manager, { projectId, businessNo: receipt.businessNo }), /NOT_FOUND/);
  assertLedgerInvariants(db);
});

test('筛选、录入、疑似重复与整张已付采购单冲销沿用权限和账本不变量', (t) => {
  const { db, admin, projects, accountId, manager } = fixture(t);
  const projectId = projects[2];
  const posted = approveDraft(db, admin, projectId, accountId, { item: '合成涂料', amount: 200001, paid: 100000 });
  approveDraft(db, admin, projectId, accountId, { item: '合成涂料二', amount: 220149, paid: null });
  const filtered = query(db, admin, projectId, 'items', { browse: true, keyword: '合成供应方', dateFrom: businessDate, kind: 'purchase', sortByAmount: true });
  assert.deepEqual(filtered.items.map((row) => row.costCent), [220149, 200001]);
  assert.equal(query(db, admin, projectId, 'cost', { item: '涂料' }).totalCent, 420150);
  assert.throws(() => query(db, manager, projectId, 'items', { sortByAmount: true }), /DENIED/);
  assert.equal(query(db, admin, projects[1], 'items', { browse: true }).items.length, 0);

  const receipt = createDraft(db, admin, {
    kind: 'reimbursement', sourceText: null,
    candidate: { ...emptyFields, projectId, businessDate, item: '合成涂料', quantity: '1', unit: '桶', costCent: 200001 },
  });
  assert.equal(readDraft(db, admin, { draftId: receipt.draftId }).kind, 'reimbursement');
  assert.deepEqual(recentDuplicate(db, admin, receipt.draftId), { duplicate: true });
  const glove = extractCandidate('买手套20副每副6元', projectId, businessDate);
  assert.deepEqual([glove.candidate.quantity, glove.candidate.unit, glove.candidate.costCent, glove.question], ['20', '副', 12000, null]);

  const detail = ledgerDetail(db, admin, { projectId, businessNo: posted.businessNo });
  const reversed = requestAndApprove(db, admin, {
    kind: 'reversal', projectId, draftId: detail.draftId, targetEventId: detail.targetEventId, reason: '合成整单冲销', requestKey: randomUUID(),
  });
  assert.equal(reversed.eventIds.length, 2);
  assert.equal(query(db, admin, projectId, 'cost').totalCent, 220149);
  assert.equal(query(db, admin, projectId, 'cashNet').totalCent, 0);
  assert.throws(() => ledgerDetail(db, admin, { projectId, businessNo: posted.businessNo }), /NOT_FOUND/);
  assertLedgerInvariants(db);
});

test('B90-08/09 单笔合并保留原话并通过保存与提审', (t) => {
  const { db, admin, projects } = fixture(t);
  const projectId = projects[0];
  for (const [sourceText, item, costCent] of [
    ['土工布2米×85米，850平方，单价1.35元', '土工布一批', 114750],
    ['2个扫把一盒燕尾夹一盒曲别针，1批共46元', '清洁文具一批', 4600],
  ]) {
    const candidate = { ...emptyFields, projectId, businessDate, item, quantity: '1', unit: '批', costCent };
    const result = createDraft(db, admin, { kind: 'purchase', sourceText, candidate: { ...candidate, mergeSourceLines: true } });
    assert.equal(readDraft(db, admin, { draftId: result.draftId }).sourceText, sourceText);
    const submitted = submitDraft(db, admin, { draftId: result.draftId, expectedRevision: result.revision, requestKey: randomUUID() });
    assert.equal(submitted.status, 'pending');
  }
  assert.throws(() => createDraft(db, admin, {
    kind: 'purchase', sourceText: '买电表1块65元，另买胶带2卷10元，另买螺栓3个每个2元',
    candidate: { ...emptyFields, projectId, businessDate, item: '电表', quantity: '1', unit: '块', costCent: 6500 },
  }), /MULTI_ITEM_REQUIRES_REVIEW/);
});

test('B90-05/10 已过账资金调整按类型、说明和往来方可查，管理权限保持不变', (t) => {
  const { db, admin, projects, accountId, finance, manager } = fixture(t);
  const projectId = projects[2];
  for (const [kind, filter, reason, counterparty] of [
    ['prepay', 'prepay', '合成租房押金', '合成出租方'],
    ['standalone', 'standalone_payment', '合成招标保证金', '合成招标方'],
  ]) {
    const receipt = requestAndApprove(db, admin, { kind, projectId, accountId, reason, counterparty,
      payDate: businessDate, amountCent: 1234, requestKey: randomUUID() });
    for (const keyword of [reason, counterparty, receipt.businessNo]) {
      const result = query(db, finance, projectId, 'items', { browse: true, kind: filter, keyword });
      assert.deepEqual(result.cashRecords.map((row) => row.businessNo), [receipt.businessNo]);
      assert.deepEqual(result.items, []);
    }
    assert.equal(ledgerDetail(db, admin, { projectId, businessNo: receipt.businessNo }).amountCent, -1234);
    assert.deepEqual(query(db, manager, projectId, 'items', { browse: true, keyword: reason }).cashRecords, []);
  }
  assertLedgerInvariants(db);
});


test('指定日期查账取闭区间，含结束日；非法范围不会查询全期', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-12T04:00:00Z') });
  const { db, admin, projects, accountId, manager } = fixture(t);
  const projectId = projects[2];
  const year = '2026';
  for (const [businessDate, costCent, paidCent] of [
    ['2025-12-20', 9000, 900], ['2026-11-30', 8000, 800], ['2026-12-01', 1000, 100],
    ['2026-12-03', 1500, 200], ['2026-12-04', 5000, 500],
  ]) {
    const draft = createDraft(db, admin, {
      kind: 'purchase', sourceText: null,
      candidate: { ...emptyFields, projectId, item: '合成地板', unit: '批', quantity: '1',
        businessDate, costCent, paidCent, accountId },
    });
    const pending = submitDraft(db, admin, { draftId: draft.draftId, expectedRevision: draft.revision, requestKey: randomUUID() });
    decideDraft(db, admin, { draftId: draft.draftId, expectedRevision: pending.revision, approved: true, note: null, requestKey: randomUUID() });
  }
  const ask = (text, user = admin) => queryText(db, user, { projectId, conversationId: randomUUID(), text });
  for (const text of [
    '12月1日至12月3日花了多少钱',
    '这个项目从12月1日至12月3日花了多少钱',
    '这个项目12/1至12/3花了多少钱',
    '这个项目2026.12.1到2026.12.3花了多少钱',
    '这个项目12月1到12月3花了多少钱',
    `${year}-12-01到${year}-12-03花了多少钱`,
    `${year}-12-01-${year}-12-03花了多少钱`,
    `${year}/12/1~${year}/12/3花了多少钱`,
    `${year}年12月1日—${year}年12月3日花了多少钱`,
  ]) {
    const answer = ask(text);
    assert.deepEqual([answer.costCent, answer.cashOutflowCent, answer.periodFrom, answer.periodTo], [2500, 300, `${year}-12-01`, `${year}-12-03`], text);
  }
  const single = ask('12月3日花了多少钱');
  assert.deepEqual([single.costCent, single.cashOutflowCent], [1500, 200]);
  assert.equal(ask('12月1日至12月3日合成地板成本').rows.length, 2);
  const slashDay = ask('这个项目12/1花了多少钱');
  assert.deepEqual([slashDay.periodFrom, slashDay.periodTo, slashDay.costCent, slashDay.cashOutflowCent],
    ['2026-12-01', '2026-12-01', 1000, 100]);
  for (const period of ['本年度', '本年', '今年']) {
    const annual = ask(`这个项目${period}花了多少钱`);
    assert.deepEqual([annual.periodFrom, annual.periodTo, annual.costCent, annual.cashOutflowCent],
      ['2026-01-01', '2026-12-12', 15500, 1600]);
  }
  const all = ask('这个项目花了多少钱');
  assert.deepEqual([all.periodLabel, all.costCent, all.cashOutflowCent], ['全项目累计', 24500, 2500]);
  for (const text of [
    '2026年2月30日花了多少钱', '12月5日至12月1日花了多少钱', '上周花了多少钱',
    '12月1日之后花了多少钱', '12月1日至花了多少钱', '2026-12花了多少钱', '前天到今天花了多少钱',
    '这个项目十二月一日至十二月三日花了多少钱',
    '这个项目2026.2.30花了多少钱', '这个项目12/32花了多少钱', '这个项目上年度花了多少钱',
    '这个项目近7天花了多少钱', '这个项目12/1到花了多少钱', '这个项目今年到12/1花了多少钱',
    '这个项目2026/12.1花了多少钱', '这个项目12/1/2花了多少钱',
    '这个项目7天内花了多少钱', '这个项目12月3日为止花了多少钱', '这个项目从12月1日开始花了多少钱',
    '这个项目7 天以内花了多少钱', '这个项目从昨天开始花了多少钱', '这个项目12月3日， 为止花了多少钱',
  ]) {
    const answer = ask(text);
    assert.equal(answer.status, 'needDateClarification', text);
    assert.equal(Object.hasOwn(answer, 'costCent'), false);
    assert.equal(Object.hasOwn(answer, 'cashOutflowCent'), false);
  }
  assert.throws(() => ask('12月1日至12月3日花了多少钱', manager), /DENIED/);
});
