import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { test } from 'node:test';
import { backup } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';
import { initSchema, openDb, tx } from '../lib/db.mjs';
import { applyMigrations, bootstrapAdmin, createUser } from '../lib/auth.mjs';
import { adminCreateProject } from '../lib/v2-admin.mjs';
import { grantRole } from '../lib/v2.mjs';
import { previewImport, editImportRow, commitImport, getImportBatch, rollbackImport } from '../lib/v2-excel-import.mjs';
import { restoreSnapshot } from '../scripts/restore.mjs';
import { assertLedgerInvariants } from '../scripts/lib/invariants.mjs';

function fixture(t, legacyVersion = null) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  initSchema(db);
  if (legacyVersion != null) {
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of readdirSync(dir).filter((f) => /^\d{3}_.*\.sql$/.test(f) && Number(f.slice(0,3)) <= legacyVersion).sort()) {
      tx(db, () => {
        db.exec(readFileSync(new URL(file, dir), 'utf8'));
        db.prepare('INSERT OR IGNORE INTO schema_migration(version,name) VALUES(?,?)').run(Number(file.slice(0,3)), file);
      });
    }
  } else applyMigrations(db);
  const admin = { id: bootstrapAdmin(db, { loginSubject: 'excel-admin', displayName: '合成管理员', password: randomUUID() }), role: 'admin' };
  const projectId = adminCreateProject(db, admin, { code: 'excel-a', name: '合成 A' }).projectId;
  const otherProject = adminCreateProject(db, admin, { code: 'excel-b', name: '合成 B' }).projectId;
  function actor(role, globalRole) {
    const id = createUser(db, admin, { loginSubject: 'excel-' + role, displayName: role, role: globalRole, password: randomUUID() });
    grantRole(db, admin, { userId: id, projectId, role });
    return { id, role: globalRole };
  }
  return { db, admin, projectId, otherProject, finance: actor('finance', 'finance'), manager: actor('manager', 'material') };
}

async function workbook(rows) {
  const file = new ExcelJS.Workbook();
  const sheet = file.addWorksheet('合成明细');
  sheet.addRow(['日期','记账大类','品名','规格','单位','数量','进货单价','成本','结算参考总额','供应商','签收人','作业部位','班次/备注']);
  rows.forEach((r) => sheet.addRow(r));
  return Buffer.from(await file.xlsx.writeBuffer());
}

const row = (item, options = {}) => [
  options.date ?? '2026-01-01', options.category ?? '小料', item, 'D20',
  '个', options.qty ?? '3', options.unitPrice ?? '0.433', options.cost ?? '1.30',
  options.settle ?? '3.00', '合成供应商', '合成签收人', '测试部位', '白班',
];

test('034 从 033 原子升级，保留项目与类别并可安全重跑', (t) => {
  const { db } = fixture(t, 33);
  const before = db.prepare('SELECT * FROM category ORDER BY id').all();
  assert.equal(db.prepare('SELECT MAX(version) AS n FROM schema_migration').get().n, 33);
  const sql = readFileSync(new URL('../db/migrations/034_v21_excel_import.sql', import.meta.url), 'utf8');
  assert.throws(() => tx(db, () => {
    db.exec(sql);
    throw new Error('synthetic rollback');
  }), /synthetic rollback/);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='v2_import_batch'").get(), undefined);
  applyMigrations(db);
  applyMigrations(db);
  assert.equal(db.prepare('SELECT version FROM schema_migration WHERE version=34').get().version, 34);
  assert.deepEqual(db.prepare('SELECT * FROM category ORDER BY id').all(), before);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('Excel 七条规则、在线修正、权限、幂等及 24 小时过期', async (t) => {
  const { db, admin, projectId, finance, manager, otherProject } = fixture(t);
  const file = await workbook([
    row(null), row('历史日期', { date: '2015-01-01' }), row('无效日期', { date: '2026-02-30' }),
    row('精度超限', { qty: '3.001' }), row('金额不符', { cost: '1.31' }),
    row('零成本', { unitPrice: '0', cost: '0' }), row('同样品名'), row('同样品名'), row('未知大类', { category: '合成未知类' }),
  ]);
  const upload = { projectId, fileName: '规则验收.xlsx', buffer: file };
  await assert.rejects(previewImport(db, manager, upload), /DENIED/);
  await assert.rejects(previewImport(db, finance, { ...upload, projectId: otherProject }), /DENIED/);
  const b = await previewImport(db, finance, upload);
  assert.deepEqual([...new Set(b.rows.flatMap((r) => r.issues.map((i) => i.code)))].sort(),
    ['IMP-01','IMP-02','IMP-03','IMP-04','IMP-05','IMP-06','IMP-07']);
  assert.equal((await previewImport(db, finance, upload)).batchId, b.batchId);
  const input = { projectId, batchId: b.batchId, requestKey: randomUUID() };
  assert.throws(() => commitImport(db, finance, input), /IMPORT_VALIDATION_FAILED/);
  const corrections = [
    { item: '补齐品名' }, {}, { businessDate: '2026-01-01' },
    { quantity: '3' }, { costCent: 130 }, { isZeroCostMemo: true }, {}, {}, { categoryName: '小料' },
  ];
  for (const [index, patch] of corrections.entries()) {
    editImportRow(db, finance, { projectId, batchId: b.batchId, rowNo: index+2, patch, userConfirmed: true });
  }
  const committed = commitImport(db, finance, input);
  assert.equal(committed.receipts.length, 9);
  assert.deepEqual(commitImport(db, finance, input), { ...committed, replay: true });
  assert.throws(() => commitImport(db, finance, { ...input, requestKey: randomUUID() }), /IMPORT_BATCH_LOCKED/);
  await assert.rejects(previewImport(db, admin, upload), /DUPLICATE_IMPORT_FILE/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM cash_line').get().n, 0);

  const expiring = await previewImport(db, finance, { projectId, fileName: '作废验收.xlsx', buffer: await workbook([row('作废验收')]) });
  const expireInput = { projectId, batchId: expiring.batchId, requestKey: randomUUID() };
  assert.throws(() => commitImport(db, finance, expireInput, expiring.expiresAt), /IMPORT_BATCH_EXPIRED/);
  assert.equal(getImportBatch(db, finance, { projectId, batchId: expiring.batchId }).status, 'expired');
  const pending = await previewImport(db, finance, { projectId, fileName: '作废验收.xlsx', buffer: await workbook([row('另行作废')]) });
  const cancel = { projectId, batchId: pending.batchId, requestKey: randomUUID() };
  assert.equal(rollbackImport(db, finance, cancel).status, 'rolled_back');
  assert.equal(rollbackImport(db, finance, cancel).replay, true);
  assert.equal(db.prepare("SELECT count(*) AS n FROM ledger_event WHERE state='posted'").get().n, 9);
});

test('Excel 90 条合成逐笔对账，整批写入故障不留半单或回执', async (t) => {
  const { db, finance, projectId } = fixture(t);
  const rows = Array.from({ length: 90 }, (_, i) => {
    const qty = i + 1;
    return row(`合成材料 ${qty}`, { qty, cost: (Math.floor((qty * 433 + 5) / 10) / 100).toFixed(2) });
  });
  const b = await previewImport(db, finance, { projectId, fileName: '合成九十条.xlsx', buffer: await workbook(rows) });
  assert.equal(b.errorCount + b.warningCount, 0);
  const input = { projectId, batchId: b.batchId, requestKey: randomUUID() };
  db.exec(`CREATE TEMP TRIGGER stop_third BEFORE INSERT ON item_line
    WHEN NEW.item_name='合成材料 3' BEGIN SELECT RAISE(ABORT,'synthetic post failure'); END;`);
  assert.throws(() => commitImport(db, finance, input), /synthetic post failure/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ledger_event').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM business_doc').get().n, 0);
  assert.ok(getImportBatch(db, finance, { projectId, batchId: b.batchId }).rows.every((r) => r.postedEventId == null));
  db.exec('DROP TRIGGER stop_third');

  const out = commitImport(db, finance, input);
  assert.equal(out.receipts.length, 90);
  const actual = db.prepare(`SELECT i.*, c.name AS category FROM item_line i JOIN category c ON c.id=i.category_id ORDER BY i.id`).all();
  assert.deepEqual(actual.map((r) => [r.item_name,r.spec,r.unit,r.qty_hundredth,r.buy_unit_milli,r.line_cost_cent,r.line_settle_cent,
    r.category,r.recipient,r.work_part,r.shift_note]), rows.map((r, i) => [r[2],r[3],r[4],r[5]*100,4330,Math.floor(((i + 1) * 433 + 5) / 10),
    300,'小料','合成签收人','测试部位','白班']));
  assert.equal(db.prepare('SELECT SUM(amount_cent) AS n FROM v_v2_cost_by_category').get().n, actual.reduce((n,r) => n+r.line_cost_cent,0));
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assertLedgerInvariants(db);
});

test('Excel 预检拒用公式结果，错误附件与多工作表不入预览', async (t) => {
  const { db, finance, projectId } = fixture(t);
  const preview = (buffer) => previewImport(db, finance, { projectId, fileName: '附件验证.xlsx', buffer });
  await assert.rejects(preview(Buffer.from('not an xlsx')), /IMPORT_INVALID_FILE/);
  const formula = await workbook([row('合成公式', { cost: { formula: '1+2', result: 3 } })]);
  const out = await preview(formula);
  assert.ok(out.rows[0].issues.some(({ code }) => code === 'IMP-01'));
  const multi = new ExcelJS.Workbook();
  for (const name of ['第一张','第二张']) multi.addWorksheet(name).addRow(['任意字段']);
  await assert.rejects(preview(Buffer.from(await multi.xlsx.writeBuffer())), /IMPORT_LAYOUT/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM v2_import_batch').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ledger_event').get().n, 0);
});

test('Excel 文件库的预检、修正、确认可从全量快照和日志恢复', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'jizhang-import-restore-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbFile = join(dir, 'ledger.sqlite');
  const snapshotFile = join(dir, 'snapshot.sqlite');
  const db = openDb(dbFile);
  let outcome;
  try {
    initSchema(db);
    applyMigrations(db);
    const admin = { id: bootstrapAdmin(db, { loginSubject: 'excel-restore', displayName: '合成管理员', password: randomUUID() }), role: 'admin' };
    const projectId = adminCreateProject(db, admin, { code: 'restore-excel', name: '合成恢复项目' }).projectId;
    await backup(db, snapshotFile);
    const b = await previewImport(db, admin, { projectId, fileName: '恢复演练.xlsx', buffer: await workbook([row('恢复明细乙'), row('恢复明细甲')]) });
    editImportRow(db, admin, { projectId, batchId: b.batchId, rowNo: 2, patch: { workPart: '恢复验证部位' } });
    outcome = commitImport(db, admin, { projectId, batchId: b.batchId, requestKey: randomUUID() });
  } finally {
    db.close();
  }
  const result = restoreSnapshot({ dbFile, snapshotFile });
  assert.equal(result.balanceMatch, true);
  assert.deepEqual(result.replayed.map(({ action }) => action), ['recordImportPreview','editImportRow','commitImport']);
  const restored = openDb(dbFile);
  try {
    const numbers = restored.prepare('SELECT business_no FROM business_doc ORDER BY id').all().map(({ business_no }) => business_no);
    assert.deepEqual(numbers, outcome.receipts.map(({ businessNo }) => businessNo));
    assert.equal(restored.prepare('SELECT work_part FROM item_line ORDER BY id LIMIT 1').get().work_part, '恢复验证部位');
  } finally {
    restored.close();
  }
});

test('035 从 034 增量升级与事务回滚，既有模型和查账信息保留', (t) => {
  const { db, admin, projectId } = fixture(t, 34);
  db.prepare("UPDATE model_config SET endpoint=?,api_key_ref=?,model_version=? WHERE id=1")
    .run('https://example.com/v1', 'JIZHANG_LLM_API_KEY', 'synthetic-model');
  db.prepare("INSERT INTO v2_query_context(user_id,conversation_id,project_id,item) VALUES(?,?,?,?)")
    .run(admin.id, 'synthetic-035', projectId, '合成品名');
  const oldConfig = db.prepare('SELECT enabled,endpoint,api_key_ref,model_version FROM model_config').get();
  const sql = readFileSync(new URL('../db/migrations/035_v21_llm_and_query.sql', import.meta.url), 'utf8');
  assert.throws(() => tx(db, () => {
    db.exec(sql);
    throw new Error('synthetic rollback');
  }), /synthetic rollback/);
  assert.equal(db.prepare("SELECT 1 FROM pragma_table_info('model_config') WHERE name='timeout_ms'").get(), undefined);
  assert.equal(db.prepare('SELECT MAX(version) AS n FROM schema_migration').get().n, 34);
  applyMigrations(db);
  applyMigrations(db);
  assert.equal(db.prepare('SELECT MAX(version) AS n FROM schema_migration').get().n, 35);
  assert.deepEqual(db.prepare('SELECT enabled,endpoint,api_key_ref,model_version FROM model_config').get(), oldConfig);
  assert.deepEqual({ ...db.prepare('SELECT provider_type,timeout_ms FROM model_config').get() },
    { provider_type: 'openai_compatible', timeout_ms: 5000 });
  assert.deepEqual({ ...db.prepare('SELECT item,intent_json,confirmed_at FROM v2_query_context').get() },
    { item: '合成品名', intent_json: null, confirmed_at: null });
  assert.throws(() => db.exec('UPDATE model_config SET timeout_ms=5001'), /CHECK/);
  assert.throws(() => db.exec("UPDATE v2_query_context SET intent_json='invalid'"), /CHECK/);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});
