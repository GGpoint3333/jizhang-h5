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
  createDraft, decideAdjustment, decideDraft, factQuery, grantRole, ledgerDetail, readDraft,
  recentDuplicate, registerPayment, requestAndApprove, submitDraft,
} from '../lib/v2.mjs';
import { extractCandidate } from '../lib/v2-extract.mjs';
import { assertLedgerInvariants } from '../scripts/lib/invariants.mjs';
import { backupDb } from '../lib/backup.mjs';
import { rehearsePhase0 } from '../scripts/rehearse-v2-phase0.mjs';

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
  assert.equal(managerRows.length, 1);
  assert.equal('amountCent' in managerRows[0], false);
  assert.equal('amountCent' in ledgerDetail(db, manager, { projectId, businessNo: receipt.businessNo }), false);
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
