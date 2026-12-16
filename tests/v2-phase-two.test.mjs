import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { initSchema, openDb, tx } from '../lib/db.mjs';
import { applyMigrations, bootstrapAdmin, createUser } from '../lib/auth.mjs';
import { adminCreateAccount, adminCreateProject, adminLinkAccount } from '../lib/v2-admin.mjs';
import {
  counterpartyBalances, createAndSubmitDraft, createDraft, decideAdjustment, decideDraft, editDraft, factQuery, openOldDocs, grantRole, ledgerDetail, readDraft,
  lookupReceipt, recentDuplicate, registerPayment, requestAndApprove, submitDraft,
} from '../lib/v2.mjs';
import { lineCostMilli, units4 } from '../lib/money.mjs';
import { queryText, queryConfirm, resolvePeriod } from '../lib/v2-query.mjs';
import { verifyL0Coverage } from '../lib/v2-l0-guard.mjs';
import { projectVocabulary, QueryIntentSchema } from '../lib/v2-llm-query.mjs';
import { logModelRun } from '../lib/v2-llm-client.mjs';
import { extractCandidate } from '../lib/v2-extract.mjs';
import { assertLedgerInvariants } from '../scripts/lib/invariants.mjs';
import { backupDb } from '../lib/backup.mjs';
import { rehearsePhase0 } from '../scripts/rehearse-v2-phase0.mjs';

function fixture(t, legacyVersion = null) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  initSchema(db);
  if (legacyVersion != null) {
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.sql') && Number(name.slice(0, 3)) <= legacyVersion).sort()) {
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
  const { db, admin, projects, accountId, finance, manager } = fixture(t, 30);
  const projectId = projects[2];
  const pay = { projectId, accountId, payDate: businessDate, reason: '合成验收' };
  const prepaid = requestAndApprove(db, admin, { ...pay, kind: 'prepay', amountCent: 200000, requestKey: randomUUID() });
  requestAndApprove(db, admin, { ...pay, kind: 'standalone', amountCent: 7452876, requestKey: randomUUID() });
  const refund = requestAndApprove(db, admin, { ...pay, kind: 'refund', amountCent: 50000, sourceCashLineId: prepaid.cashLineIds[0], requestKey: randomUUID() });
  const oldRows = db.prepare('SELECT * FROM v2_adjustment ORDER BY id').all();
  const oldRefunds = db.prepare('SELECT * FROM v2_prepay_refund ORDER BY id').all();
  applyMigrations(db);
  const migratedRows = db.prepare('SELECT * FROM v2_adjustment ORDER BY id').all();
  assert.deepEqual(migratedRows.map((row) => Object.fromEntries(Object.keys(oldRows[0]).map((key) => [key, row[key]]))), oldRows.map((row) => ({ ...row })));
  assert.ok(migratedRows.every((row) => row.contract_total_cent === null && row.item_summary === null));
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

test('031 离线演练核对三个项目并保留原快照，拒绝不完整输入', async (t) => {
  const { db, admin, projects, accountId } = fixture(t, true);
  const directory = mkdtempSync(join(tmpdir(), 'jizhang-031-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const snapshot = join(directory, 'snapshot.db');
  for (const [index, projectId] of projects.entries()) {
    requestAndApprove(db, admin, {
      projectId, accountId, kind: 'prepay', amountCent: 2000 + index, payDate: businessDate,
      reason: '合成迁移演练', requestKey: randomUUID(),
    });
    approveDraft(db, admin, projectId, accountId, { item: '合成材料', amount: 4000 + index, paid: 1000 });
  }
  await backupDb(db, snapshot);
  const original = readFileSync(snapshot);
  const result = rehearsePhase0({ snapshot, projectIds: projects });
  assert.deepEqual(result, {
    status: 'passed', migration: 31, reconciledProjects: 3,
    checks: ['cost', 'cash', 'payable', 'prepayment', 'receivable'],
  });
  const cli = spawnSync(process.execPath, [
    fileURLToPath(new URL('../scripts/rehearse-v2-phase0.mjs', import.meta.url)),
    '--snapshot', snapshot, ...projects.flatMap((id) => ['--project', String(id)]),
  ], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout), result);
  assert.deepEqual(readFileSync(snapshot), original);
  assert.throws(() => rehearsePhase0({ snapshot, projectIds: [projects[0], projects[0], projects[1]] }), /distinct/);
  assert.throws(() => rehearsePhase0({ snapshot, projectIds: [projects[0], projects[1], 999] }), /missing/);
  writeFileSync(`${snapshot}-wal`, 'unexpected sidecar');
  assert.throws(() => rehearsePhase0({ snapshot, projectIds: projects }), /sidecars/);
  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare('INSERT INTO project_account(project_id, account_id) VALUES(?, ?)').run(999, accountId);
  const broken = join(directory, 'invalid-foreign-key.db');
  await backupDb(db, broken);
  assert.throws(() => rehearsePhase0({ snapshot: broken, projectIds: projects }), /foreign_key_check failed/);
  db.prepare('DELETE FROM project_account WHERE project_id=?').run(999);
  db.exec('PRAGMA foreign_keys = ON');
  applyMigrations(db);
  const migrated = join(directory, 'already-migrated.db');
  await backupDb(db, migrated);
  assert.throws(() => rehearsePhase0({ snapshot: migrated, projectIds: projects }), /001 through 030/);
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


test('指定日期查账取闭区间，含结束日；非法范围不会查询全期', async (t) => {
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
  const ask = async (text, user = admin) => {
    const conversationId = randomUUID();
    const result = await queryText(db, user, { projectId, conversationId, text });
    if (result.status !== 'confirmRequired') return result;
    assert.equal(result.costCent, undefined);
    return queryConfirm(db, user, { projectId, conversationId, intent: result.intent });
  };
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
    const answer = await ask(text);
    assert.deepEqual([answer.costCent, answer.cashOutflowCent, answer.periodFrom, answer.periodTo], [2500, 300, `${year}-12-01`, `${year}-12-03`], text);
  }
  const single = await ask('12月3日花了多少钱');
  assert.deepEqual([single.costCent, single.cashOutflowCent], [1500, 200]);
  assert.equal((await ask('12月1日至12月3日合成地板成本')).rows.length, 2);
  const slashDay = await ask('这个项目12/1花了多少钱');
  assert.deepEqual([slashDay.periodFrom, slashDay.periodTo, slashDay.costCent, slashDay.cashOutflowCent],
    ['2026-12-01', '2026-12-01', 1000, 100]);
  for (const period of ['本年度', '本年', '今年']) {
    const annual = await ask(`这个项目${period}花了多少钱`);
    assert.deepEqual([annual.periodFrom, annual.periodTo, annual.costCent, annual.cashOutflowCent],
      ['2026-01-01', '2026-12-12', 15500, 1600]);
  }
  const all = await ask('这个项目花了多少钱');
  assert.deepEqual([all.periodLabel, all.costCent, all.cashOutflowCent], ['全项目累计', 24500, 2500]);
  for (const text of [
    '2026年2月30日花了多少钱', '12月5日至12月1日花了多少钱',
    '12月1日之后花了多少钱', '12月1日至花了多少钱', '2026-12花了多少钱', '前天到今天花了多少钱',
    '这个项目十二月一日至十二月三日花了多少钱',
    '这个项目2026.2.30花了多少钱', '这个项目12/32花了多少钱', '这个项目上年度花了多少钱',
    '这个项目近7天花了多少钱', '这个项目12/1到花了多少钱', '这个项目今年到12/1花了多少钱',
    '这个项目2026/12.1花了多少钱', '这个项目12/1/2花了多少钱',
    '这个项目7天内花了多少钱', '这个项目12月3日为止花了多少钱', '这个项目从12月1日开始花了多少钱',
    '这个项目7 天以内花了多少钱', '这个项目从昨天开始花了多少钱', '这个项目12月3日， 为止花了多少钱',
  ]) {
    const answer = await ask(text);
    assert.equal(answer.status, 'needDateClarification', text);
    assert.equal(Object.hasOwn(answer, 'costCent'), false);
    assert.equal(Object.hasOwn(answer, 'cashOutflowCent'), false);
  }
  await assert.rejects(() => ask('12月1日至12月3日花了多少钱', manager), /DENIED/);
});


test('032 从 031 回填唯一类别，历史多类保留原分摊，回滚保留原数据', (t) => {
  const { db, admin, projects, accountId } = fixture(t, 31);
  const projectId = projects[2];
  const legacy = approveDraft(db, admin, projectId, accountId, { item: '历史唯一类别', amount: 130, paid: null });
  const category = db.prepare("SELECT id FROM category WHERE project_id=? AND code=?");
  const miscId = category.get(projectId, '其他杂费').id;
  const laborId = category.get(projectId, '人工').id;
  const mixedEventId = tx(db, () => {
    const docId = db.prepare("INSERT INTO business_doc(project_id,recorder,business_no,description) VALUES(?,?,?,?)")
      .run(projectId, admin.id, 'SYN-032-MIXED', '合成多类').lastInsertRowid;
    const eventId = db.prepare(`INSERT INTO ledger_event(doc_id,project_id,revision,kind,business_date,request_key,payload_hash,actor_id)
       VALUES(?,?,1,'cost_only',?,?,?,?)`).run(docId, projectId, businessDate, 'syn-032-mixed', 'synthetic', admin.id).lastInsertRowid;
    const groupId = db.prepare("INSERT INTO allocation(project_id,event_id,basis,total_cent,method) VALUES(?,?,'cost',100,'manual')")
      .run(projectId, eventId).lastInsertRowid;
    const addAllocation = db.prepare('INSERT INTO allocation_line(group_id,project_id,line_key,category_id,amount_cent) VALUES(?,?,?,?,?)');
    addAllocation.run(groupId, projectId, '0', miscId, 40);
    addAllocation.run(groupId, projectId, '1', laborId, 60);
    db.prepare('INSERT INTO item_line(event_id,item_name,qty_hundredth,buy_unit_cent,settle_unit_cent,line_cost_cent) VALUES(?,?,?,?,?,?)')
      .run(eventId, '历史整单分摊', 100, 100, 120, 100);
    db.prepare("UPDATE ledger_event SET state='posted',posted_at=CURRENT_TIMESTAMP WHERE id=?").run(eventId);
    return Number(eventId);
  });
  const legacyEventId = legacy.receipts.find((row) => row.role === 'cost').eventId;
  const before = db.prepare("SELECT category_id,SUM(amount_cent) AS cents FROM posted_allocation WHERE basis='cost' GROUP BY category_id ORDER BY category_id").all();
  const migration = readFileSync(new URL('../db/migrations/032_v21_categories_and_lines.sql', import.meta.url), 'utf8');
  assert.throws(() => tx(db, () => {
    db.exec(migration);
    throw new Error('synthetic rollback');
  }), /synthetic rollback/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('item_line') WHERE name='category_id'").get().n, 0);
  assert.deepEqual(db.prepare("SELECT category_id,SUM(amount_cent) AS cents FROM posted_allocation WHERE basis='cost' GROUP BY category_id ORDER BY category_id").all(), before);

  applyMigrations(db);
  applyMigrations(db);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  const migrated = db.prepare('SELECT category_id,buy_unit_milli,settle_unit_milli FROM item_line WHERE event_id=?');
  assert.equal(migrated.get(legacyEventId).category_id, category.get(projectId, '小料').id);
  assert.deepEqual({ ...migrated.get(mixedEventId) }, { category_id: null, buy_unit_milli: 10000, settle_unit_milli: 12000 });
  assert.equal(db.prepare('SELECT is_cost_category FROM category WHERE project_id=? AND code=?').get(projectId, '保证金').is_cost_category, 0);
  const after = db.prepare('SELECT category_id,SUM(amount_cent) AS cents FROM v_v2_cost_by_category GROUP BY category_id ORDER BY category_id').all();
  assert.deepEqual(after, before);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM v_v2_cost_by_category WHERE event_id=? AND item_line_id IS NULL').get(mixedEventId).n, 2);
  assert.throws(() => db.prepare('UPDATE item_line SET work_part=? WHERE event_id=?').run('禁止覆盖', legacyEventId), /posted lines immutable/);
  assertLedgerInvariants(db);
});

test('万分元单价按明细精确四舍五入到分', () => {
  assert.equal(units4('0.433'), 4330);
  assert.equal(units4('136.833'), 1368330);
  assert.equal(lineCostMilli(300, units4('0.433')), 130);
  assert.equal(lineCostMilli(100, units4('136.833')), 13683);
  assert.equal(lineCostMilli(100, units4('0.005')), 1);
  assert.equal(lineCostMilli(100, 0), 0);
  assert.throws(() => units4('1.00001'), /PRECISION/);
  assert.throws(() => units4('900719925474.0992'), /OVERFLOW/);
  assert.throws(() => lineCostMilli(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER), /OVERFLOW/);
});

test('P1-1 逐行计价、分类物化、零成本、权限筛选与冲销', (t) => {
  const { db, admin, projects, manager } = fixture(t);
  const projectId = projects[2];
  const first = {
    item: '合成垫片', quantity: '3', unit: '个', spec: 'DN20', buyUnitCent: null,
    buyUnitMilli: units4('0.433'), costCent: 130, categoryName: '小料',
    settleUnitMilli: units4('0.5555'), settlementReferenceCent: 167, recipient: null,
    workPart: '=不执行公式', shiftNote: '夜班',
  };
  const second = {
    item: '合成备忘', quantity: '1', unit: '台班', buyUnitCent: null,
    buyUnitMilli: 0, costCent: 0, settlementReferenceCent: null, categoryName: '机械', recipient: null,
  };
  const third = {
    item: '合成门窗', quantity: '1', unit: '扇', buyUnitCent: null,
    buyUnitMilli: units4('136.833'), costCent: 13683, settlementReferenceCent: null,
    categoryName: '机械', recipient: null,
  };
  const otherProjectCategory = '合成跨项目分类';
  db.prepare('INSERT INTO category(project_id,code,name) VALUES(?,?,?)').run(projects[0], 'other-only', otherProjectCategory);
  const single = { ...emptyFields, ...first, projectId, businessDate };
  for (const categoryName of ['保证金', '备用金', otherProjectCategory]) {
    assert.throws(() => createDraft(db, admin, { kind: 'purchase', sourceText: null,
      candidate: { ...single, categoryName },
    }), /CATEGORY/);
  }
  const draft = createDraft(db, admin, {
    kind: 'purchase', sourceText: null, candidate: {
      ...single, costCent: 13813, settlementReferenceCent: null, items: [first, second, third],
    },
  });
  const submit = (revision) => submitDraft(db, admin, { draftId: draft.draftId, expectedRevision: revision, requestKey: randomUUID() });
  assert.throws(() => submit(draft.revision), /ZERO_MEMO_CONFIRMATION/);
  const edited = editDraft(db, admin, {
    draftId: draft.draftId, expectedRevision: draft.revision,
    candidate: { ...draft.candidate, items: [first, { ...second, isZeroMemo: true }, third] },
  });
  assert.throws(() => submit(draft.revision), /VERSION/);
  const pending = submit(edited.revision);
  const decision = { draftId: draft.draftId, expectedRevision: pending.revision, requestKey: randomUUID(), approved: true, note: null };
  const receipt = decideDraft(db, admin, decision);
  assert.deepEqual(decideDraft(db, admin, decision), { ...receipt, replay: true });
  assert.equal(receipt.receipts.length, 1);
  const eventId = receipt.receipts[0].eventId;
  const materialized = db.prepare(`SELECT c.name, l.amount_cent FROM posted_allocation l
    JOIN category c ON c.id=l.category_id WHERE l.event_id=? ORDER BY c.name`).all(eventId);
  assert.deepEqual(materialized.map((r) => [r.name, r.amount_cent]), [['小料', 130], ['机械', 13683]]);
  const found = query(db, admin, projectId, 'items', { categoryName: '小料', spec: 'DN20', browse: true });
  assert.equal(found.items.length, 1);
  assert.deepEqual(found.cashRecords, []);
  assert.deepEqual(
    [found.items[0].buyUnitMilli, found.items[0].settleUnitMilli, found.items[0].settlementReferenceCent,
     found.items[0].workPart, found.items[0].shiftNote], [4330, 5555, 167, '=不执行公式', '夜班'],
  );
  assert.equal(query(db, admin, projectId, 'cost', { categoryName: '机械' }).totalCent, 13683);
  assert.equal(query(db, admin, projectId, 'cost', { categoryName: '小料', item: '垫片' }).totalCent, 130);
  assert.equal(query(db, admin, projectId, 'cost', { categoryName: '小料', spec: 'DN50' }).totalCent, 0);
  const managed = query(db, manager, projectId, 'items', { categoryName: '机械' }).items;
  assert.equal(managed.length, 2);
  for (const row of managed) {
    for (const key of ['costCent', 'buyUnitMilli', 'settleUnitMilli', 'isZeroMemo']) {
      assert.equal(Object.hasOwn(row, key), false);
    }
  }
  assert.throws(() => query(db, manager, projectId, 'cost', { categoryName: '机械' }), /DENIED/);
  requestAndApprove(db, admin, { kind: 'reversal', projectId, draftId: draft.draftId,
    targetEventId: eventId, reason: '合成撤销', requestKey: randomUUID() });
  assert.equal(query(db, admin, projectId, 'cost', { categoryName: '机械' }).totalCent, 0);
  assert.equal(query(db, admin, projectId, 'items', { categoryName: '小料' }).items.length, 0);
  assertLedgerInvariants(db);
});

test('P1-1 明示全零成本不生成现金，口述识别四位单价和工地量词', (t) => {
  const { db, admin, projects } = fixture(t);
  const projectId = projects[2];
  const { candidate: parsed } = extractCandidate('租升降机半台班每台班136.833元', projectId, businessDate);
  assert.deepEqual([parsed.quantity, parsed.unit, parsed.buyUnitMilli, parsed.costCent], ['0.5', '台班', 1368330, 6842]);
  assert.equal(extractCandidate('买垫片3个单价0.43331元', projectId, businessDate).candidate.costCent, null);
  for (const unit of ['台班', '把', '本', '批', '车', '扇', '天', '立方', '次', '罐']) {
    const result = extractCandidate(`买合成用品2${unit}共10元`, projectId, businessDate);
    assert.equal(result.candidate.unit, unit, unit);
    assert.equal(result.candidate.costCent, 1000, unit);
  }
  const zero = extractCandidate('买样品1个0元', projectId, businessDate);
  assert.equal(zero.candidate.costCent, null);
  assert.equal(zero.question.reason, 'zeroMemo');
  const draft = createDraft(db, admin, { kind: 'purchase', sourceText: null,
    candidate: { ...emptyFields, projectId, businessDate, item: '合成全零', quantity: '1', unit: '个',
      costCent: 0, categoryName: '小料', isZeroMemo: true },
  });
  const savedCategory = db.prepare('SELECT category_name,category_source FROM v2_draft WHERE id=?').get(draft.draftId);
  assert.deepEqual({ ...savedCategory }, { category_name: '小料', category_source: 'manual' });
  const pending = submitDraft(db, admin, { draftId: draft.draftId, expectedRevision: draft.revision, requestKey: randomUUID() });
  const posted = decideDraft(db, admin, { draftId: draft.draftId, expectedRevision: pending.revision,
    requestKey: randomUUID(), approved: true, note: null });
  assert.equal(posted.costCent, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM cash_line').get().n, 0);
  assert.equal(query(db, admin, projectId, 'items', { categoryName: '小料' }).items[0].isZeroMemo, true);
  assertLedgerInvariants(db);
});

test('033 从 032 原子升级，保留历史调整单、退款和账本金额', (t) => {
  const { db, admin, projects, accountId } = fixture(t, 32);
  const projectId = projects[2];
  const input = { projectId, accountId, payDate: businessDate, reason: '隔离验收' };
  const prepay = requestAndApprove(db, admin, { ...input, kind: 'prepay', amountCent: 6000, requestKey: randomUUID() });
  requestAndApprove(db, admin, { ...input, kind: 'refund', amountCent: 1000,
    sourceCashLineId: prepay.cashLineIds[0], requestKey: randomUUID() });
  approveDraft(db, admin, projectId, accountId, { item: '合成定额', amount: 500, paid: null });
  const snapshot = () => ({
    adjustments: db.prepare('SELECT id,kind,status,receipt_json FROM v2_adjustment ORDER BY id').all(),
    refunds: db.prepare('SELECT * FROM v2_prepay_refund ORDER BY id').all(),
    prepays: db.prepare('SELECT * FROM v_prepay_paid ORDER BY cash_line_id').all(),
    cash: db.prepare('SELECT * FROM posted_cash ORDER BY id').all(),
    costs: db.prepare('SELECT * FROM posted_allocation ORDER BY event_id,basis,line_key').all(),
  });
  const before = snapshot();
  const migration = readFileSync(new URL('../db/migrations/033_v21_counterparty_and_agent_pay.sql', import.meta.url), 'utf8');
  assert.throws(() => tx(db, () => {
    db.exec(migration);
    throw new Error('synthetic rollback');
  }), /synthetic rollback/);
  assert.equal(db.prepare('SELECT MAX(version) AS n FROM schema_migration').get().n, 32);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='v2_counterparty_lot'").get(), undefined);
  assert.deepEqual(snapshot(), before);

  applyMigrations(db);
  applyMigrations(db);
  assert.deepEqual(snapshot(), before);
  assert.equal(db.prepare('SELECT version FROM schema_migration WHERE version=33').get()?.version, 33);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  const metadata = db.prepare('SELECT contract_total_cent,item_summary FROM v2_adjustment ORDER BY id').all();
  assert.ok(metadata.length > 0 && metadata.every((r) => r.contract_total_cent === null && r.item_summary === null));
  assertLedgerInvariants(db);
});

test('033 只接受同项目有效往来，代付金额有上限，超额及重复核销被拒', (t) => {
  const { db, admin, projects, accountId } = fixture(t);
  const projectId = projects[2];
  const [otherProject] = projects;
  const cost = approveDraft(db, admin, projectId, accountId, { item: '合成工程材料', amount: 8000, paid: null });
  const source = cost.receipts[0].eventId;
  const addLot = db.prepare(`INSERT INTO v2_counterparty_lot
    (project_id, lot_no, lot_kind, direction, counterparty, source_event_id, principal_cent, created_by)
    VALUES (?, ?, 'agent_payable', 'payable', '合成代付供应商', ?, ?, ?)`);
  const lotId = Number(addLot.run(projectId, 'TEST-033-1', source, 6000, admin.id).lastInsertRowid);
  assert.throws(() => addLot.run(projectId, 'TEST-033-2', source, 2001, admin.id), /COUNTERPARTY_AGENT_LIMIT/);
  assert.throws(() => addLot.run(otherProject, 'TEST-033-3', source, 10, admin.id), /COUNTERPARTY_SOURCE/);
  const settle = db.prepare(`INSERT INTO v2_counterparty_settle
    (project_id,lot_id,settle_event_id,amount_cent,created_by) VALUES (?,?,?,?,?)`);
  const spend = (amountCent, pid=projectId) => requestAndApprove(db, admin, {
    kind: 'standalone', projectId: pid, accountId, amountCent,
    reason: '隔离测试代付偿还', payDate: businessDate, requestKey: randomUUID(),
  }).eventIds[0];

  const part = spend(2500);
  settle.run(projectId, lotId, part, 2500, admin.id);
  const balance = () => ({ ...db.prepare('SELECT status,outstanding_cent FROM v2_counterparty_balance WHERE id=?').get(lotId) });
  assert.deepEqual(balance(), { status: 'open', outstanding_cent: 3500 });
  assert.throws(() => settle.run(projectId, lotId, part, 2500, admin.id), /UNIQUE/);
  assert.throws(() => tx(db, () => settle.run(projectId, lotId, spend(3501), 3501, admin.id)), /COUNTERPARTY_OVERAPPLY/);
  assert.throws(() => tx(db, () => settle.run(projectId, lotId, spend(100, otherProject), 100, admin.id)), /COUNTERPARTY_SETTLEMENT_SOURCE/);
  const final = spend(3500);
  settle.run(projectId, lotId, final, 3500, admin.id);
  assert.deepEqual(balance(), { status: 'settled', outstanding_cent: 0 });
  const reverse = (targetEventId) => requestAndApprove(db, admin, {
    projectId, kind: 'reversal', targetEventId, reason: '隔离测试冲销', requestKey: randomUUID(),
  });
  assert.throws(() => reverse(source), /COUNTERPARTY_SETTLEMENT_EXISTS/);
  reverse(final);
  assert.deepEqual(balance(), { status: 'open', outstanding_cent: 3500 });
  assert.throws(() => db.prepare('UPDATE v2_counterparty_settle SET amount_cent=10 WHERE settle_event_id=?').run(part), /COUNTERPARTY_IMMUTABLE/);
  assertLedgerInvariants(db);
});

test('P1-2 审批闭环：采购代付、保证金代付、自付往来退回、预付合同参考与权限', (t) => {
  const { db, admin, projects, accountId, finance, manager } = fixture(t);
  const projectId = projects[2];
  const required = { projectId, accountId, payDate: businessDate, reason: '合成往来验收' };
  const request = (kind, amountCent, extra = {}) => ({
    ...required, kind, amountCent, ...extra, requestKey: randomUUID(),
  });
  const approve = (kind, amountCent, extra) => requestAndApprove(db, admin, request(kind, amountCent, extra));
  const balances = () => counterpartyBalances(db, finance, projectId);
  const cash = () => query(db, admin, projectId, 'cashNet').totalCent;
  const costs = () => query(db, admin, projectId, 'cost').totalCent;
  const candidate = { ...emptyFields, projectId, businessDate, item: '合成门窗', quantity: '1', unit: '扇',
    costCent: 80000, settlementReferenceCent: 95000, supplier: '合成门窗供应商', agentPayer: '合成代付方' };
  const d = createDraft(db, admin, { kind: 'purchase', sourceText: null, candidate });
  const s = submitDraft(db, admin, { draftId: d.draftId, expectedRevision: d.revision, requestKey: randomUUID() });
  decideDraft(db, admin, { draftId: s.draftId, expectedRevision: s.revision, requestKey: randomUUID(), approved: true, note: null });
  assert.deepEqual([costs(), cash(), balances().agentPayableCent], [80000, 0, 80000]);
  assert.deepEqual(openOldDocs(db, admin, { projectId }).docs, []);

  const agent = balances().lots[0];
  const repay = request('agent_repay', 30000, { lotId: agent.id });
  const pending = registerPayment(db, finance, repay);
  assert.equal(cash(), 0);
  const decision = { adjustmentId: pending.adjustmentId, approved: true, note: null, requestKey: randomUUID() };
  assert.throws(() => decideAdjustment(db, finance, decision), /DENIED/);
  const paid = decideAdjustment(db, admin, decision);
  assert.equal(decideAdjustment(db, admin, decision).businessNo, paid.businessNo);
  assert.deepEqual([cash(), balances().agentPayableCent, costs()], [-30000, 50000, 80000]);
  assert.throws(() => approve('agent_repay', 50001, { lotId: agent.id }), /COUNTERPARTY_OVERAPPLY/);
  assert.throws(() => requestAndApprove(db, admin, request('agent_repay', 10, { projectId: projects[0], lotId: agent.id })), /NOT_FOUND/);
  assert.throws(() => counterpartyBalances(db, manager, projectId), /DENIED/);
  assert.deepEqual(openOldDocs(db, admin, { projectId }).docs, []);

  const bond = approve('counterparty_out', 30000, { accountId: undefined, lotKind: 'bond_out',
    counterparty: '合成项目甲方', agentPayer: '合成保证金代付方', dueDate: '2027-01-01', repayTo: '合成归还对象' });
  assert.equal(bond.cashLineIds.length, 0);
  const bondLot = balances().lots.find((lot) => lot.id === bond.lotId);
  assert.deepEqual([bondLot.dueDate, bondLot.repayTo, balances().receivableCent, balances().agentPayableCent],
    ['2027-01-01', '合成归还对象', 30000, 80000]);

  for (const lotKind of ['deposit_out', 'loan_out']) {
    const out = approve('counterparty_out', 4000, { lotKind, counterparty: '合成往来方' });
    const returned = approve('counterparty_return', 4000, { lotId: out.lotId });
    assert.equal(balances().lots.find((lot) => lot.id === out.lotId).outstandingCent, 0);
    assert.equal(ledgerDetail(db, finance, { projectId, businessNo: returned.businessNo }).kind, 'counterparty_return');
  }
  assert.deepEqual([cash(), costs(), balances().receivableCent], [-30000, 80000, 30000]);
  assert.deepEqual([balances().costCent, balances().settlementReferenceCent, balances().settlementGapCent], [80000, 95000, 15000]);
  const prepay = approve('prepay', 17000, { contractTotalCent: 20000, itemSummary: '合成钢材' });
  const detail = ledgerDetail(db, finance, { projectId, businessNo: prepay.businessNo });
  assert.deepEqual([detail.amountCent, detail.contractTotalCent, detail.contractGapCent, detail.itemSummary],
    [-17000, 20000, 3000, '合成钢材']);
  assert.throws(() => ledgerDetail(db, manager, { projectId, businessNo: prepay.businessNo }), /NOT_FOUND/);
  assert.equal(query(db, admin, projectId, 'items', { browse: true, kind: 'agent_repay' }).cashRecords.length, 1);
  assertLedgerInvariants(db);
});

test('P2-2 合并提审原子写入、幂等、重复确认及业务权限', (t) => {
  const { db, admin, manager, projects, accountId } = fixture(t);
  const projectId = projects[2];
  const candidate = { ...emptyFields, projectId, businessDate, item: '合成双轨材料', quantity: '1', unit: '个', costCent: 4180 };
  const input = { kind: 'purchase', candidate, sourceText: null, requestKey: randomUUID() };
  const count = () => db.prepare('SELECT COUNT(*) AS n FROM v2_draft').get().n;
  assert.throws(() => createAndSubmitDraft(db, manager, input), /DENIED/);
  assert.throws(() => createAndSubmitDraft(db, admin, { ...input, candidate: { ...candidate, paidCent: 100 } }), /NEED_ACCOUNT/);
  assert.throws(() => createAndSubmitDraft(db, admin, { ...input, sourceText: '收到甲方工程款 41.80 元' }), /USE_ADJUSTMENT/);
  assert.equal(count(), 0);
  db.exec(`CREATE TEMP TRIGGER stop_atomic_receipt BEFORE INSERT ON v2_request
    WHEN NEW.action='createAndSubmit' BEGIN SELECT RAISE(ABORT,'synthetic receipt failure'); END;`);
  assert.throws(() => createAndSubmitDraft(db, admin, input), /synthetic receipt failure/);
  db.exec('DROP TRIGGER stop_atomic_receipt');
  assert.equal(count(), 0);
  assert.throws(() => lookupReceipt(db, admin, { requestKey: input.requestKey }), /NOT_FOUND/);
  const first = createAndSubmitDraft(db, admin, input);
  assert.equal(first.status, 'pending');
  assert.equal(first.revision, 1);
  assert.ok(db.prepare('SELECT submitted_at FROM v2_draft WHERE id=?').get(first.draftId).submitted_at);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ledger_event').get().n, 0);
  assert.deepEqual(createAndSubmitDraft(db, admin, input), { ...first, replay: true });
  assert.throws(() => createAndSubmitDraft(db, admin, { ...input, candidate: { ...candidate, costCent: 4181 } }), /KEY_CONFLICT/);
  const second = { ...input, requestKey: randomUUID() };
  assert.throws(() => createAndSubmitDraft(db, admin, second), /DUPLICATE_CONFIRMATION/);
  assert.equal(count(), 1);
  assert.equal(createAndSubmitDraft(db, admin, { ...second, duplicateConfirmed: true }).status, 'pending');
  assert.equal(count(), 2);
  const paidSource = requestAndApprove(db, admin, { kind: 'prepay', projectId: projects[0], accountId,
    amountCent: 5000, payDate: businessDate, reason: '隔离合成预付', requestKey: randomUUID() });
  assert.throws(() => createAndSubmitDraft(db, admin, { ...input, requestKey: randomUUID(),
    candidate: { ...candidate, item: '不同材料', prepay: { amountCent: 500, sourceCashLineId: paidSource.cashLineIds[0] } },
  }), /NEED_TARGET/);
  assert.equal(count(), 2);
});

test('P3-1 覆盖门禁、确认后追问、SBS 不得丢失筛选及经理权限复核', async (t) => {
  const { db, admin, projects, accountId, manager } = fixture(t);
  const projectId = projects[2];
  const conversationId = randomUUID();
  const ask = (text, actor = admin) => queryText(db, actor, { projectId, conversationId, text });
  for (const item of ['SBS防水卷材', '电表', '电表箱']) {
    approveDraft(db, admin, projectId, accountId, { item, amount: 120, paid: null });
  }
  const direct = await ask('电表成本');
  assert.equal(direct.decision, 'AUTO_EXECUTE');
  assert.deepEqual(direct.rows.map((row) => row.item), ['电表']);
  const env = { intent: direct.intent, parseSource: 'l0_rule', itemNames: ['电表'] };
  assert.equal(verifyL0Coverage('电表成本', env), true);
  for (const raw of ['电表和灯泡成本', '电表成本2', '谁的电表成本', '电表一共成本', '电表成本多少钱', '电表成本'.padStart(26)]) {
    assert.equal(verifyL0Coverage(raw, env), false);
  }
  assert.equal(verifyL0Coverage('电表成本', { ...env, parseSource: 'l1_llm' }), false);
  assert.equal(verifyL0Coverage('电表成本', { ...env, ambiguities: ['多义'] }), false);
  assert.equal(QueryIntentSchema.safeParse({ ...direct.intent, periodLabel: '上月' }).success, false);
  assert.equal((await ask('那结算价呢')).item, '电表');
  const complex = await ask('SBS 防水卷材一共买了多少、花了多少钱？这些主材是不是咱们自己掏的现金？');
  assert.equal(complex.decision, 'CONFIRM_REQUIRED');
  assert.equal(complex.item, 'SBS防水卷材');
  assert.equal(complex.costCent, undefined);
  assert.equal((await ask('那结算价呢')).item, null);
  await assert.rejects(() => ask('备用金余额', manager), /DENIED/);
  assert.throws(() => queryConfirm(db, manager, { projectId, conversationId, intent: direct.intent }), /DENIED/);
  const quantities = await ask('电表数量', manager);
  assert.equal(quantities.rows.length, 1);
  assert.doesNotMatch(JSON.stringify(quantities), /Cent"|Milli"/);
  assert.deepEqual(projectVocabulary(db, admin, projects[0]), []);
  assert.equal(projectVocabulary(db, admin, projectId).length, 3);
  assert.deepEqual(projectVocabulary(db, manager, projects[0]), []);
});

test('P3-1 相对日期由服务器覆盖，036 允许老板写模型日志', (t) => {
  const { db, admin, projects } = fixture(t, 35);
  const owner = { id: createUser(db, admin, { loginSubject: 'audit-owner', displayName: '审计老板', role: 'owner', password: randomUUID() }), role: 'owner' };
  const log = () => logModelRun(db, owner, projects[0], 'record', 'synthetic-model', 'TIMEOUT');
  assert.throws(log, /read only/);
  applyMigrations(db);
  log();
  assert.equal(db.prepare('SELECT fallback_reason FROM llm_run WHERE user_id=?').get(owner.id).fallback_reason, 'TIMEOUT');
  for (const [relativePreset, start, end] of [
    ['this_month', '2026-01-01', '2026-01-02'], ['this_week', '2025-12-29', '2026-01-02'],
    ['last_week', '2025-12-22', '2025-12-28'], ['last_month', '2025-12-01', '2025-12-31'],
    ['this_year', '2026-01-01', '2026-01-02'], ['day_before_yesterday', '2025-12-31', '2025-12-31'],
  ]) {
    const period = resolvePeriod({ relativePreset, dateFrom: '2030-01-01', dateTo: '2030-02-01' }, '2026-01-02');
    assert.deepEqual([period.dateFrom, period.dateTo], [start, end]);
  }
});

test('P3-2 查询按正式成本、期间现金、截止日往来分别计算，管理角色无法反查金额', async t => {
  const { db, admin, projects, accountId, manager } = fixture(t);
  const projectId = projects[2];
  const conversationId = randomUUID();
  const base = { projectId, conversationId };
  const pay = (kind, amountCent, payDate, extra = {}) => requestAndApprove(db, admin,
    { projectId, accountId, payDate, reason: '测试款项', kind, amountCent, requestKey: randomUUID(), ...extra });
  pay('income', 27000000, '2025-01-01');
  pay('prepay', 500000, '2025-01-02', { contractTotalCent: 800000, itemSummary: '大门' });
  const bond = pay('counterparty_out', 4368000, '2025-01-02', { accountId: undefined, lotKind: 'bond_out',
    counterparty: '保证金方', agentPayer: '代付方', dueDate: '2026-01-01', repayTo: '项目方' });
  assert.equal(bond.cashLineIds.length, 0);
  const agent = counterpartyBalances(db, admin, projectId).lots.find(l => l.direction === 'payable');
  pay('agent_repay', 10000, '2025-01-03', { lotId: agent.id });
  for (const [item, amount] of [['电表', 100], ['电表箱', 200]]) {
    approveDraft(db, admin, projectId, accountId, { item, amount, paid: null });
  }
  const { intent } = await queryText(db, admin, { ...base, text: '电表成本' });
  const run = (intentType, metric, filters = {}, patch = {}, who = admin) => queryConfirm(db, who,
    { ...base, intent: { ...intent, intentType, metric, filters: { ...intent.filters, itemKeyword: null, ...filters }, ...patch } });
  assert.equal(run('aggregate', 'totalCost').summary.costCent, 300);
  assert.equal(run('rank', 'totalCost', {}, { limit: 1 }).rows[0].valueCent, 200);
  assert.equal(run('reconcile', 'reconcileDiff').checkedCount, 2);
  assert.equal(run('items', 'lineList', { docKind: 'prepay' }).rows[0].contractGapCent, 300000);
  assert.equal(run('items', 'lineList', { docKind: 'counterparty_out' }).rows[0].principalCent, 4368000);
  assert.equal(run('items', 'lineList', { zeroSettlement: true }).status, 'empty');
  const cash = run('cashSummary', 'netCash', {}, { period: { kind: 'range', relativePreset: 'none',
    dateFrom: '2025-01-02', dateTo: '2025-01-02' } });
  assert.equal(cash.periodFlow.periodNetCashCent, -500000);
  assert.equal(cash.closingBalances.totalCashBalanceCent, 26500000);
  assert.equal(cash.closingBalances.prepayUnappliedCent, 500000);
  assert.equal(cash.closingBalances.agentPayableOutstandingCent, 4368000);
  assert.equal(run('cashSummary', 'netCash').closingBalances.agentPayableOutstandingCent, 4358000);
  assert.equal(run('items', 'lineList', { docKind: 'income' }, {}, manager).status, 'missing');
  assert.doesNotMatch(JSON.stringify(run('items', 'lineList', {}, {}, manager)), /Cent"|Milli"|isZeroMemo"/);
  assert.throws(() => run('items', 'lineList', { zeroSettlement: true }, {}, manager), /DENIED/);
});

test('08 B20 模型空条件与未知大类不放行，B04 数字规格与空字符串清洗', async t => {
  const { db, admin, projects, accountId } = fixture(t);
  const base = { projectId: projects[2], conversationId: randomUUID() };
  const previous = process.env.JIZHANG_LLM_API_KEY;
  t.after(() => {
    if (previous == null) delete process.env.JIZHANG_LLM_API_KEY;
    else process.env.JIZHANG_LLM_API_KEY = previous;
  });
  process.env.JIZHANG_LLM_API_KEY = randomUUID();
  db.prepare("UPDATE model_config SET enabled=1,endpoint='https://example.invalid/v1',model_version='isolated',api_key_ref='JIZHANG_LLM_API_KEY' WHERE id=1").run();
  const ask = (text, patch = {}) => queryText(db, admin, { ...base, text }, { generate: async () => ({ object: {
    intentType: 'aggregate', metric: 'totalCost', basis: 'cost', groupBy: 'none', limit: '',
    period: { kind: 'all', relativePreset: 'none', dateFrom: '', dateTo: '' }, sort: { by: '', order: '' },
    filters: { itemKeyword: '', category: '', recipient: '', supplier: '', spec: '', docKind: 'all', businessNo: '', ...patch },
  } }) });
  for (const [word, expected] of [['工具类','工具'], ['其他机械','机械'], ['其他人工','人工'],
    ['项目部小料','小料'], ['广告','广告'], ['防水','防水费用']]) {
    const r = await ask(word + '一共多少成本？');
    assert.equal(r.parseSource, 'l1_llm');
    assert.equal(r.intent.filters.category, expected);
    assert.equal(r.needsInput, false);
  }
  const blocked = await ask('未知胶带一共多少成本？');
  assert.equal(blocked.needsInput, true);
  assert.equal(queryConfirm(db, admin, { ...base, intent: blocked.intent }).status, 'missing');
  assert.equal((await ask('全项目总成本')).needsInput, false);
  const elbows = await ask('弯头双单价', { itemKeyword: '弯头', spec: 25 });
  assert.equal(elbows.intent.filters.spec, '25');
  for (const item of ['SBS改性沥青防水卷材', '普通防水卷材', '接线铝管185型', '接线铝管95型', '接线铝管195型']) {
    approveDraft(db, admin, base.projectId, accountId, { item, amount: 120, paid: null });
  }
  for (const [keyword, count] of [['SBS 防水卷材',1], ['接线铝管 185/95',2]]) {
    const { intent } = await ask(keyword, { itemKeyword: keyword });
    const result = queryConfirm(db, admin, { ...base, intent: { ...intent, intentType: 'items', metric: 'buyUnit' } });
    assert.equal(result.rows.length, count);
  }
});

test('09 R04 与 R07 分栏，预付、保证金、退款分别改变对应余额', async t => {
  const { db, admin, projects, accountId, manager } = fixture(t);
  const projectId = projects[2];
  const base = { projectId, conversationId: randomUUID() };
  const pay = (kind, amountCent, extra = {}) => requestAndApprove(db, admin, {
    projectId, accountId, payDate: businessDate, reason: '合成收口', requestKey: randomUUID(), kind, amountCent, ...extra,
  });
  pay('income', 2000000);
  const { intent } = await queryText(db, admin, { ...base, text: '项目余额' });
  const verify = (prepay, receivable) => {
    const card = counterpartyBalances(db, admin, projectId);
    assert.deepEqual([card.prepayUnappliedCent, card.receivableCent, card.costCent], [prepay, receivable, 0]);
    const { closingBalances: b } = queryConfirm(db, admin, { ...base,
      intent: { ...intent, intentType: 'cashSummary', basis: 'cash', metric: 'netCash' } });
    assert.deepEqual([b.prepayUnappliedCent, b.receivableTotalCent, b.receivableOutstandingCent.bondCent],
      [prepay, receivable, receivable]);
  };
  verify(0, 0);
  const advance = pay('prepay', 500000, { itemSummary: '合成大门', contractTotalCent: 800000 });
  verify(500000, 0);
  pay('counterparty_out', 1000000, { lotKind: 'bond_out', counterparty: '合成保证金方',
    dueDate: '2030-01-27', repayTo: '项目方' });
  verify(500000, 1000000);
  pay('refund', 100000, { sourceCashLineId: advance.cashLineIds[0] });
  verify(400000, 1000000);
  assert.equal(counterpartyBalances(db, admin, projects[0]).prepayUnappliedCent, 0);
  assert.throws(() => counterpartyBalances(db, manager, projectId), /DENIED/);
});

test('09 管理签收数量与金额隔离，重复品名多规格仅在未命中时回退', async t => {
  const { db, admin, projects, manager } = fixture(t);
  const projectId = projects[2];
  const base = { projectId, conversationId: randomUUID() };
  const post = (item, spec, recipient) => {
    const draft = createAndSubmitDraft(db, admin, { kind: 'purchase', sourceText: null, duplicateConfirmed: true, requestKey: randomUUID(),
      candidate: { ...emptyFields, projectId, businessDate, item, spec, recipient, categoryName: '小料',
        quantity: '2', unit: '个', buyUnitCent: 125, costCent: 250 } });
    decideDraft(db, admin, { draftId: draft.draftId, expectedRevision: draft.revision, approved: true,
      note: null, requestKey: randomUUID() });
  };
  post('接线铝管', '185型', '班组长-己');
  post('接线铝管', '95型', '班组长-己');
  post('接线铝管', '195型', '施工员-丁');
  const ask = text => queryText(db, manager, { ...base, text });
  for (const word of ['多少个','多少件','多少平方','多少米','多少吨','数量']) {
    const parsed = await ask('班组长-己签收了哪些小料、各' + word);
    const result = queryConfirm(db, manager, { ...base, intent: parsed.intent });
    assert.equal(result.rows.length, 2);
    assert.ok(result.rows.every(r => r.recipient === '班组长-己' && Number(r.quantity) === 2));
    assert.doesNotMatch(JSON.stringify([parsed, result]), /(?:Cent|Milli|Price|Amount)"/u);
  }
  for (const word of ['多少钱','金额','成本','单价','价','元','余额','费用','花了','结算','应付','应收']) {
    await assert.rejects(ask('班组长-己签收了哪些小料、各多少个，' + word), /DENIED/);
  }
  const { intent } = await ask('班组长-己签收了哪些小料');
  const search = itemKeyword => queryConfirm(db, admin, { ...base,
    intent: { ...intent, filters: { ...intent.filters, itemKeyword, recipient: null } } });
  assert.deepEqual(search('接线铝管185 接线铝管95').rows.map(r => r.spec).sort(), ['185型','95型']);
  assert.equal(search('接线铝管185 接线铜管95').status, 'empty');
  const pair = await queryText(db, admin, { ...base, text: '接线铝管 185 型和 95 型' });
  assert.equal(queryConfirm(db, admin, { ...base, intent: pair.intent }).rows.length, 2);
  post('接线铝管185 接线铝管95', null, '班组长-己');
  assert.equal(search('接线铝管185 接线铝管95').rows.length, 1);
});
