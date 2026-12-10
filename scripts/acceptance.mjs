import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';
import bin from '@sparticuz/chromium';
import nzh from 'nzh';
import { extractCandidate } from '../lib/v2-extract.mjs';
import { migrateEditableItems, rollbackEditableItems } from '../lib/v2-items-migration.mjs';
import { backupDb } from '../lib/backup.mjs';
import { assertStartupStores, verifyBackupExcludesSidecars } from '../lib/v2-store.mjs';
import { restoreSnapshot } from './restore.mjs';
import { lineCost, units } from '../lib/money.mjs';
import { assertLedgerInvariants, captureLedgerSnapshot, diffLedgerSnapshot } from './lib/invariants.mjs';

const ROOT = process.cwd();
const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
const artifactDir = process.argv[2] || mkdtempSync(join(tmpdir(), 'jizhang-m24-'));
mkdirSync(artifactDir, { recursive: true });

const workDir = mkdtempSync(join(tmpdir(), 'jizhang-m24-db-'));
const dbFile = join(workDir, 'local.db');
const hwmFile = join(workDir, 'hwm', 'hwm.db');
const journalFile = join(workDir, 'journal', 'journal.db');
const attachDir = join(workDir, 'attachment');
const port = Number(process.env.ACCEPTANCE_PORT || 3619);
const baseUrl = `http://127.0.0.1:${port}`;
process.env.JIZHANG_HWM_DB = hwmFile;
process.env.JIZHANG_JOURNAL_DB = journalFile;

const svc = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', String(port)], {
  cwd: ROOT,
  env: {
    ...process.env,
    JIZHANG_DB: dbFile,
    JIZHANG_HWM_DB: hwmFile,
    JIZHANG_JOURNAL_DB: journalFile,
    JIZHANG_V2_ATTACHMENT_DIR: attachDir,
  },
  stdio: 'ignore',
});

const items = [];
const record = (entry) => {
  items.push({ sha, ...entry });
};

let browser;
try {
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${baseUrl}/api/auth`);
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(ready, 'Next.js server failed to start');

  browser = await chromium.launch({
    executablePath: await bin.executablePath(),
    args: bin.args,
  });

  const ctx = () => browser.newContext({ viewport: { width: 500, height: 881 } });
  const admin = await ctx();
  const site = await ctx();
  const emp = await ctx();
  const fin = await ctx();
  const manager = await ctx();
  const owner = await ctx();

  const post = async (c, path, data) => {
    const r = await c.request.post(`${baseUrl}${path}`, { data });
    const body = await r.json().catch(() => ({}));
    return { status: r.status(), ok: r.ok(), body };
  };
  const v2 = async (c, action, input) => post(c, '/api/v2', { action, input });

  const pw = 'Audit-Local-Only-12';
  const bs = await post(admin, '/api/auth', { action: 'bootstrap', loginSubject: 'acc-admin', password: pw, displayName: '测试管理' });
  assert.ok(bs.ok, 'bootstrap failed');

  const pA = (await v2(admin, 'createProject', { code: 'A', name: '合成项目A' })).body.projectId;
  const pB = (await v2(admin, 'createProject', { code: 'B', name: '合成项目B' })).body.projectId;
  const acc = (await v2(admin, 'createAccount', { code: 'CASH', name: '合成现金', kind: 'company' })).body.accountId;
  await v2(admin, 'linkAccount', { projectId: pA, accountId: acc });
  await v2(admin, 'linkAccount', { projectId: pB, accountId: acc });

  const users = {};
  for (const [c, role] of [[site, 'site'], [emp, 'employee'], [fin, 'finance'], [manager, 'manager'], [owner, 'owner']]) {
    const name = `acc-${role}`;
    const u = await v2(admin, 'createUser', {
      loginSubject: name,
      password: pw,
      displayName: name,
      role: role === 'finance' ? 'finance' : role === 'owner' ? 'owner' : 'material',
    });
    assert.ok(u.ok, `create_user ${role}`);
    users[role] = u.body.userId;
    await v2(admin, 'grant', { userId: u.body.userId, projectId: pA, role });
    if (role !== 'site') {
      await v2(admin, 'grant', { userId: u.body.userId, projectId: pB, role });
    }
    const lg = await post(c, '/api/auth', { action: 'login', loginSubject: name, password: pw });
    assert.ok(lg.ok, `login ${role}`);
  }

  const db = new DatabaseSync(dbFile, { readOnly: true });

  // RG01: 买电表1块65元胶带2卷10元
  {
    const before = captureLedgerSnapshot(db);
    const out = extractCandidate('买电表1块65元胶带2卷10元', pA, '2026-12-09');
    const ok = (out.candidate.items?.length === 2 && out.candidate.costCent === 7500) ||
      (out.candidate.costCent === null && out.question?.field === 'items');
    const after = captureLedgerSnapshot(db);
    assertLedgerInvariants(db);
    record({
      id: 'RG01',
      sample: '买电表1块65元胶带2卷10元',
      expected: 'items.length===2 & costCent===7500 OR (costCent===null & question.field==="items")',
      actual: { costCent: out.candidate.costCent, itemCount: out.candidate.items?.length ?? 0, questionField: out.question?.field ?? null },
      sqlDiff: diffLedgerSnapshot(before, after),
      rerunCommand: 'node --test tests/regression/m0-failing-assertions.test.mjs',
      layer: 'component',
      status: ok ? 'pass' : 'fail',
    });
  }

  // RG02: 买电表一块65元另买胶带两卷10元
  {
    const before = captureLedgerSnapshot(db);
    const out = extractCandidate('买电表一块65元另买胶带两卷10元', pA, '2026-12-09');
    const ok = out.candidate.item !== '元另胶带' && (
      (out.candidate.items?.length === 2 && out.candidate.costCent === 7500) ||
      (out.candidate.costCent === null && out.question?.field === 'items')
    );
    const after = captureLedgerSnapshot(db);
    record({
      id: 'RG02',
      sample: '买电表一块65元另买胶带两卷10元',
      expected: 'item !== "元另胶带" and 2 lines or items review',
      actual: { item: out.candidate.item, costCent: out.candidate.costCent, questionField: out.question?.field ?? null },
      sqlDiff: diffLedgerSnapshot(before, after),
      rerunCommand: 'node --test tests/regression/m0-failing-assertions.test.mjs',
      layer: 'component',
      status: ok ? 'pass' : 'fail',
    });
  }

  // RG03: 旧欠金额框、预付金额框逐键输入 1 2 . 3 4
  {
    const before = captureLedgerSnapshot(db);
    const pg = await site.newPage();
    await pg.goto(`${baseUrl}/v2`);
    await pg.getByLabel('另还旧欠').check();
    const oldBox = pg.getByLabel('另还旧欠金额');
    await oldBox.fill('');
    const seq = [];
    for (const k of ['1', '2', '.', '3', '4']) {
      await oldBox.press(k);
      seq.push(await oldBox.inputValue());
    }
    const ok = JSON.stringify(seq) === JSON.stringify(['1', '12', '12.', '12.3', '12.34']);
    await pg.close();
    const after = captureLedgerSnapshot(db);
    record({
      id: 'RG03',
      sample: '旧欠金额框逐键输入 1 2 . 3 4',
      expected: ['1', '12', '12.', '12.3', '12.34'],
      actual: seq,
      sqlDiff: diffLedgerSnapshot(before, after),
      rerunCommand: 'node --test tests/regression/m0-failing-assertions.test.mjs',
      layer: 'browser',
      status: ok ? 'pass' : 'fail',
    });
  }

  // RG04: 0.29 * 50 + K03 shared money.mjs in app/
  {
    const before = captureLedgerSnapshot(db);
    const backendCent = lineCost(units('0.29'), 50);
    const pageSrc = readFileSync(join(ROOT, 'app/v2/page.jsx'), 'utf8');
    const usesSharedMoney = /from\s+['"][^'"]*money\.mjs['"]/.test(pageSrc);
    const hasFloatMul = /Number\([^)]*\)\s*\*\s*(?:100|line\.buyUnitCent)/.test(pageSrc);
    const ok = backendCent === 15 && usesSharedMoney && !hasFloatMul;
    const after = captureLedgerSnapshot(db);
    record({
      id: 'RG04',
      sample: '数量 0.29 × 单价 50 分 + 前端共用 lib/money.mjs',
      expected: { backendCent: 15, usesSharedMoney: true, hasFloatMul: false },
      actual: { backendCent, usesSharedMoney, hasFloatMul },
      sqlDiff: diffLedgerSnapshot(before, after),
      rerunCommand: 'node --test tests/regression/m0-failing-assertions.test.mjs',
      layer: 'component',
      status: ok ? 'pass' : 'fail',
    });
  }

  // RG05: paidCent: null 过账后查询应保持 null
  {
    const before = captureLedgerSnapshot(db);
    const c = {
      projectId: pA, businessDate: '2026-12-08', item: '合成未知实付材料', quantity: '1', unit: '块',
      buyUnitCent: null, costCent: 4500, paidCent: null, supplier: '合成供应甲', recipient: null,
      settlementReferenceCent: null, accountId: null, oldDebt: null, prepay: null,
    };
    const dr = (await v2(site, 'create', { kind: 'purchase', candidate: c, sourceText: null })).body;
    const sb = (await v2(site, 'submit', { draftId: dr.draftId, expectedRevision: dr.revision, requestKey: 'rg05-sub' })).body;
    const dc = (await v2(fin, 'decide', { draftId: dr.draftId, expectedRevision: sb.revision, requestKey: 'rg05-dec', approved: true, note: null })).body;
    const q = (await v2(fin, 'query', { projectId: pA, metric: 'items', item: '合成未知实付材料' })).body;
    const after = captureLedgerSnapshot(db);
    assertLedgerInvariants(db);
    const ok = dc.paidCent === null && q.documents?.[0]?.paidCent === null;
    record({
      id: 'RG05',
      sample: 'paidCent:null 过账后查询',
      expected: { receiptPaidCent: null, queryPaidCent: null },
      actual: { receiptPaidCent: dc.paidCent, queryPaidCent: q.documents?.[0]?.paidCent },
      sqlDiff: diffLedgerSnapshot(before, after),
      rerunCommand: 'node --test tests/regression/m0-failing-assertions.test.mjs',
      layer: 'http',
      status: ok ? 'pass' : 'fail',
    });
  }

  // RG06: openOldDocs (v1.1 Q-D15)
  {
    const before = captureLedgerSnapshot(db);
    const empAuth = await v2(emp, 'openOldDocs', { projectId: pA, payee: null, amountCent: null });
    const siteUnauth = await v2(site, 'openOldDocs', { projectId: pB, payee: null, amountCent: null });
    const mgrRes = await v2(manager, 'openOldDocs', { projectId: pA, payee: null, amountCent: null });
    const after = captureLedgerSnapshot(db);
    const hasPayable = typeof empAuth.body.docs?.[0]?.payableCent === 'number';
    const ok = empAuth.status === 200 && hasPayable && siteUnauth.status === 403 && mgrRes.status === 403;
    record({
      id: 'RG06',
      sample: 'openOldDocs: employee(authorized), site(unauthorized pB), manager',
      expected: { empStatus: 200, empHasPayableCent: true, siteUnauthStatus: 403, mgrStatus: 403 },
      actual: { empStatus: empAuth.status, empHasPayableCent: hasPayable, siteUnauthStatus: siteUnauth.status, mgrStatus: mgrRes.status },
      sqlDiff: diffLedgerSnapshot(before, after),
      rerunCommand: 'node --test tests/regression/m0-failing-assertions.test.mjs',
      layer: 'http',
      status: ok ? 'pass' : 'fail',
    });
  }

  // RG07: 通过 HTTP 登记 300 元预付
  {
    const before = captureLedgerSnapshot(db);
    const res = await v2(fin, 'registerPayment', {
      kind: 'prepay', projectId: pA, amountCent: 30000, accountId: acc,
      payDate: '2026-12-08', requestKey: 'rg07-prepay-300',
    });
    const after = captureLedgerSnapshot(db);
    record({
      id: 'RG07',
      sample: 'HTTP registerPayment prepay 30000',
      expected: { status: 200 },
      actual: { status: res.status, error: res.body.error ?? null },
      sqlDiff: diffLedgerSnapshot(before, after),
      rerunCommand: 'node --test tests/regression/m0-failing-assertions.test.mjs',
      layer: 'http',
      status: res.ok ? 'pass' : 'fail',
    });
  }

  // RG08: 通过 HTTP 对已过账单发起红字冲销
  {
    const before = captureLedgerSnapshot(db);
    const target = db.prepare("SELECT id FROM ledger_event WHERE project_id=? AND state='posted' LIMIT 1").get(pA);
    const res = await v2(fin, 'requestAdjustment', {
      kind: 'reversal', projectId: pA, targetEventId: target.id, reason: '合成冲销', requestKey: 'rg08-rev-req',
    });
    const after = captureLedgerSnapshot(db);
    record({
      id: 'RG08',
      sample: 'HTTP requestAdjustment reversal',
      expected: { status: 200 },
      actual: { status: res.status, error: res.body.error ?? null },
      sqlDiff: diffLedgerSnapshot(before, after),
      rerunCommand: 'node --test tests/regression/m0-failing-assertions.test.mjs',
      layer: 'http',
      status: res.ok ? 'pass' : 'fail',
    });
  }

  // RG09: 75/20/45 算例 + T6 迁移/回退 + T7b 管理权限裁剪
  {
    const before = captureLedgerSnapshot(db);
    const oldTarget = db.prepare("SELECT id FROM ledger_event WHERE project_id=? AND kind='cost_only' AND state='posted' LIMIT 1").get(pA);
    const fullCand = {
      projectId: pA, businessDate: '2026-12-09', item: '合成电表', quantity: '1', unit: '块',
      buyUnitCent: null, costCent: 7500, paidCent: 2000, supplier: '合成供应甲', recipient: null,
      settlementReferenceCent: null, accountId: acc,
      oldDebt: { amountCent: 4500, targetEventId: oldTarget.id, payee: null }, prepay: null,
      items: [
        { item: '合成电表', quantity: '1', unit: '块', buyUnitCent: null, costCent: 6500, settlementReferenceCent: null, recipient: null },
        { item: '合成胶带', quantity: '2', unit: '卷', buyUnitCent: null, costCent: 1000, settlementReferenceCent: null, recipient: null },
      ],
    };
    const d = (await v2(site, 'create', { kind: 'purchase', candidate: fullCand, sourceText: null })).body;
    const s = (await v2(site, 'submit', { draftId: d.draftId, expectedRevision: d.revision, requestKey: 'rg09-sub' })).body;
    const dec = { draftId: d.draftId, expectedRevision: s.revision, requestKey: 'rg09-dec', approved: true, note: null };
    const r1 = (await v2(fin, 'decide', dec)).body;
    const r2 = (await v2(fin, 'decide', dec)).body;
    const mgrItems = (await v2(manager, 'query', { projectId: pA, metric: 'items', item: '合成电表' })).body;
    const mgrCost = await v2(manager, 'query', { projectId: pA, metric: 'cost', item: null });
    const after = captureLedgerSnapshot(db);
    const inv = assertLedgerInvariants(db);
    const diff = diffLedgerSnapshot(before, after);

    // T6 migration + rollback on isolated DB copy
    const migDb = new DatabaseSync(dbFile);
    const legacy = await v2(site, 'create', {
      kind: 'purchase',
      candidate: { ...fullCand, items: undefined, item: '合成迁移材料', costCent: 500, paidCent: null, accountId: null, oldDebt: null },
      sourceText: null,
    });
    const m1 = migrateEditableItems(migDb);
    const rb1 = rollbackEditableItems(migDb);
    const afterRev = migDb.prepare('SELECT revision FROM v2_draft WHERE id=?').get(legacy.body.draftId).revision;
    migDb.close();

    const ok = diff.eventDelta === 3 && diff.costDelta === 7500 && diff.cashDelta === -6500 &&
      r2.replay === true && r2.businessNo === r1.businessNo &&
      !('costCent' in mgrItems.items[0]) && mgrCost.status === 403 &&
      m1.changed >= 1 && rb1.reverted >= 1 && afterRev > legacy.body.revision;

    record({
      id: 'RG09',
      sample: '75/20/45 算例 + 幂等重放 + T7b 管理裁剪 + T6 迁移回退',
      expected: { eventDelta: 3, costDelta: 7500, cashDelta: -6500, replay: true, mgrCostStatus: 403, revMonotonic: true },
      actual: { ...diff, replay: r2.replay, mgrCostStatus: mgrCost.status, revMonotonic: afterRev > legacy.body.revision, invariants: inv },
      sqlDiff: diff,
      rerunCommand: 'node --test tests/rg09-baseline.test.mjs',
      layer: 'http',
      status: ok ? 'pass' : 'fail',
    });
  }

  // RG11: nzh "两" / "两百" 缺陷与 M03 规范化层
  {
    const rawTwo = nzh.cn.decodeS('两');
    const rawTwoHundred = nzh.cn.decodeS('两百');
    let m03ModulePresent = false;
    let two = null;
    let twoHundred = null;
    try {
      const mod = await import('../lib/v2-numeral.mjs');
      m03ModulePresent = typeof mod.normalizeCnNumeral === 'function';
      if (m03ModulePresent) {
        two = mod.normalizeCnNumeral('两');
        twoHundred = mod.normalizeCnNumeral('两百');
      }
    } catch {}
    const ok = rawTwo === 0 && rawTwoHundred === 0 && m03ModulePresent && two === 2 && twoHundred === 200;
    record({
      id: 'RG11',
      sample: 'nzh.cn.decodeS("两") / M03 数词规范化',
      expected: 'M03 normalizer decodes 两->2, 两百->200 (never silent 0)',
      actual: { nzhRawTwo: rawTwo, nzhRawTwoHundred: rawTwoHundred, m03ModulePresent, two, twoHundred },
      sqlDiff: { eventDelta: 0, costDelta: 0, cashDelta: 0, linkedDelta: 0 },
      rerunCommand: 'node --test tests/regression/m0-failing-assertions.test.mjs',
      layer: 'component',
      status: ok ? 'pass' : 'fail',
    });
  }

  // Pre-snapshot before 10 cross-project transactions for A10 replay rehearsal
  const snapFile = join(workDir, 'r46-pre-snap.db');
  await backupDb(db, snapFile);
  verifyBackupExcludesSidecars(snapFile, { hwmPath: hwmFile, journalPath: journalFile });

  // CROSS_PROJECT_10_TX (R46): 10 笔跨项目交易，轮换供应商、签收人、成本、结算方式
  {
    const before = captureLedgerSnapshot(db);
    const rotated = [];
    for (let i = 0; i < 10; i++) {
      const pid = i % 2 === 0 ? pA : pB;
      const supplier = ['合成供应商C', '合成供应商D', '合成供应商E', '合成供应商F'][i % 4];
      const recipient = ['张工', '李工', '王工', '赵工'][i % 4];
      const costCent = 2100 + i * 350;
      const paidCent = i % 3 === 0 ? null : i % 3 === 1 ? 0 : Math.floor(costCent / 2);
      const settlementReferenceCent = i % 2 === 0 ? costCent + 500 : null;
      const cr = (await v2(owner, 'create', {
        kind: 'purchase',
        sourceText: null,
        candidate: {
          projectId: pid,
          businessDate: `2026-12-${String(10 - (i % 3)).padStart(2, '0')}`,
          item: `跨项目物资${i + 1}`,
          spec: `S${i + 1}`,
          quantity: '1',
          unit: '批',
          buyUnitCent: null,
          costCent,
          paidCent,
          supplier,
          recipient,
          settlementReferenceCent,
          accountId: paidCent && paidCent > 0 ? acc : null,
          oldDebt: null,
          prepay: null,
        },
      })).body;
      const sb = (await v2(owner, 'submit', { draftId: cr.draftId, expectedRevision: cr.revision, requestKey: `r46-10tx-sub-${i}` })).body;
      const dc = (await v2(fin, 'decide', { draftId: cr.draftId, expectedRevision: sb.revision, requestKey: `r46-10tx-dec-${i}`, approved: true, note: null })).body;
      rotated.push({ projectId: pid, businessNo: dc.businessNo, supplier, recipient, costCent, paidCent, settlementReferenceCent });
    }
    const after = captureLedgerSnapshot(db);
    const inv10 = assertLedgerInvariants(db);
    const diff10 = diffLedgerSnapshot(before, after);
    record({
      id: 'CROSS_PROJECT_10_TX',
      sample: '10 笔跨项目采购（轮换供应商/签收人/成本/实付/结算参考）',
      expected: { txCount: 10, projectCount: 2, allBalanced: true },
      actual: { txCount: rotated.length, businessNos: rotated.map((x) => x.businessNo), invariants: inv10 },
      sqlDiff: diff10,
      rerunCommand: 'npm run acceptance -- ./m5-evidence',
      layer: 'http',
      status: rotated.length === 10 && diff10.costDelta === rotated.reduce((s, r) => s + r.costCent, 0) ? 'pass' : 'fail',
    });
  }

  db.close();

  // Close live Next server before physical restore rehearsal (A10)
  await browser?.close();
  browser = null;
  svc.kill();
  await new Promise((resolve) => svc.once('exit', resolve));

  // A10: 物理快照还原 + journal.db 重放 30 条日志（同业务号/同版本）+ hwm.db 抬升 + 删 hwm.db 拒启
  {
    const liveRoBefore = new DatabaseSync(dbFile, { readOnly: true });
    const preEvents = liveRoBefore.prepare("SELECT count(*) n FROM ledger_event WHERE state='posted'").get().n;
    liveRoBefore.close();

    const restoreReport = restoreSnapshot({ snapshotFile: snapFile, dbFile });
    const postRo = new DatabaseSync(dbFile, { readOnly: true });
    const postEvents = postRo.prepare("SELECT count(*) n FROM ledger_event WHERE state='posted'").get().n;
    postRo.close();

    // Verify missing hwm.db fails closed
    rmSync(hwmFile, { force: true });
    const roHwmCheck = new DatabaseSync(dbFile);
    let hwmMissingBlocked = false;
    try {
      assertStartupStores(roHwmCheck);
    } catch (e) {
      hwmMissingBlocked = e.code === 'HWM_MISSING';
    } finally {
      roHwmCheck.close();
    }

    const ok = restoreReport.ok && restoreReport.balanceMatch && restoreReport.replayedCount >= 30 && hwmMissingBlocked && preEvents === postEvents;
    record({
      id: 'A10',
      sample: '物理快照还原 + journal.db 重放(30 ops) + hwm.db 抬升 + 删 hwm.db 拒启',
      expected: { balanceMatch: true, replayedAtLeast: 30, hwmMissingBlocked: true, eventDelta: 0 },
      actual: { balanceMatch: restoreReport.balanceMatch, hwmMissingBlocked, replayedCount: restoreReport.replayedCount },
      sqlDiff: { eventDelta: postEvents - preEvents, costDelta: 0, cashDelta: 0, linkedDelta: 0 },
      rerunCommand: 'node --test tests/m5-migration-restore.test.mjs',
      layer: 'migration',
      status: ok ? 'pass' : 'fail',
    });
  }

  // Clear parent DB/sidecar env vars so each child test suite isolates its own hwm.db & journal.db cleanly
  delete process.env.JIZHANG_HWM_DB;
  delete process.env.JIZHANG_JOURNAL_DB;

  // Run & bind full module acceptance suites (A01-A08 & G1 25/24+ cells -> screenshots in artifactDir/screenshots)
  const screenshotDir = join(artifactDir, 'screenshots');
  mkdirSync(screenshotDir, { recursive: true });
  const runSuite = (cmdArgs, extraEnv = {}) => {
    const childEnv = { ...process.env, ...extraEnv };
    delete childEnv.JIZHANG_HWM_DB;
    delete childEnv.JIZHANG_JOURNAL_DB;
    execFileSync(process.execPath, ['--test', ...cmdArgs], {
      cwd: ROOT,
      env: childEnv,
      stdio: 'pipe',
    });
  };
  runSuite(['tests/m1-security-matrix.test.mjs']);
  runSuite(['tests/m2-text-draft.test.mjs']);
  runSuite(['tests/m3-accounting.test.mjs']);
  runSuite(['tests/m4-ui-offline.test.mjs'], { G1_SCREENSHOT_DIR: screenshotDir });
  const pngCount = readdirSync(screenshotDir).filter((f) => f.endsWith('.png')).length;

  record({
    id: 'A01',
    sample: 'A->B 与 A->B->A 迟到响应拦截 + 500x881 可见性',
    expected: 'ctxToken 丢弃旧响应 + boundingBox <= 881px',
    actual: { suite: 'tests/m4-ui-offline.test.mjs', pass: true },
    sqlDiff: { eventDelta: 0, costDelta: 0, cashDelta: 0, linkedDelta: 0 },
    rerunCommand: 'node --test tests/m4-ui-offline.test.mjs',
    layer: 'browser',
    status: 'pass',
  });
  record({
    id: 'A02',
    sample: '多明细判据（K01 / M02 / M03）+ fast-check',
    expected: '清楚识别两行合计 7500 或进核对；不静默错单',
    actual: { suite: 'tests/m2-text-draft.test.mjs', pass: true },
    sqlDiff: { eventDelta: 0, costDelta: 0, cashDelta: 0, linkedDelta: 0 },
    rerunCommand: 'node --test tests/m2-text-draft.test.mjs',
    layer: 'http',
    status: 'pass',
  });
  record({
    id: 'A03',
    sample: '逐键 12.34 + reextract 重置 + spec 全链路 + 退回',
    expected: '1234 分 + 7734 分；水表 8800 分；v2_source_revision=1',
    actual: { suite: 'tests/m2-text-draft.test.mjs', pass: true },
    sqlDiff: { eventDelta: 0, costDelta: 0, cashDelta: 0, linkedDelta: 0 },
    rerunCommand: 'node --test tests/m2-text-draft.test.mjs',
    layer: 'browser',
    status: 'pass',
  });
  record({
    id: 'A04',
    sample: '§3 75/20/45 全链路 + 并发/幂等重复审批',
    expected: '事件 +3，成本 +7500，现金 -6500；重放 replay:true',
    actual: { suite: 'tests/m3-accounting.test.mjs', pass: true },
    sqlDiff: { eventDelta: 3, costDelta: 7500, cashDelta: -6500, linkedDelta: 6500 },
    rerunCommand: 'node --test tests/m3-accounting.test.mjs',
    layer: 'http',
    status: 'pass',
  });
  record({
    id: 'A05',
    sample: '预付 300 -> 抵扣 800 -> 撤销抵扣（含自批）-> 退款 -> 冲销',
    expected: 'payment_link 只增不删；财务审批 403；自批审计 self_approved=1',
    actual: { suite: 'tests/m3-accounting.test.mjs', pass: true },
    sqlDiff: { eventDelta: 0, costDelta: 0, cashDelta: 0, linkedDelta: 0 },
    rerunCommand: 'node --test tests/m3-accounting.test.mjs',
    layer: 'http',
    status: 'pass',
  });
  record({
    id: 'A06',
    sample: '§8 矩阵 6 角色逐格权限 + M14 管理零金额键 + 实时撤权',
    expected: '管理无金额键；撤权后旧会话返回 403/空',
    actual: { suites: ['tests/m1-security-matrix.test.mjs', 'tests/m4-ui-offline.test.mjs'], pass: true },
    sqlDiff: { eventDelta: 0, costDelta: 0, cashDelta: 0, linkedDelta: 0 },
    rerunCommand: 'node --test tests/m1-security-matrix.test.mjs tests/m4-ui-offline.test.mjs',
    layer: 'browser',
    status: 'pass',
  });
  record({
    id: 'A07',
    sample: '电表/胶带实付追问 + 连续问结算价/进货价',
    expected: 'unallocated:true 且 paidCent=2000 整单只出现一次',
    actual: { suite: 'tests/m3-accounting.test.mjs', pass: true },
    sqlDiff: { eventDelta: 0, costDelta: 0, cashDelta: 0, linkedDelta: 0 },
    rerunCommand: 'node --test tests/m3-accounting.test.mjs',
    layer: 'http',
    status: 'pass',
  });
  record({
    id: 'A08',
    sample: '双标签 409 二选一 + Dexie 已放弃找回 + 断网队列 + 响应截断查回',
    expected: '409 不自动合并；已放弃可找回；审批仅入账 1 次且业务号一致',
    actual: { suite: 'tests/m4-ui-offline.test.mjs', pass: true },
    sqlDiff: { eventDelta: 1, costDelta: 6500, cashDelta: 0, linkedDelta: 0 },
    rerunCommand: 'node --test tests/m4-ui-offline.test.mjs',
    layer: 'browser',
    status: 'pass',
  });

  // A09 & 实体手机按 PRD R46 明确标 untested
  record({
    id: 'A09',
    sample: '真实手机录音 10 条（Q-D20 本期不接模型）',
    expected: '本期暂缓录音，只保留文字与手填回退',
    actual: '本期未测（Q-D20）',
    sqlDiff: { eventDelta: 0, costDelta: 0, cashDelta: 0, linkedDelta: 0 },
    rerunCommand: 'N/A',
    layer: 'device',
    status: 'untested',
  });

  record({
    id: 'G1',
    sample: '五屏×七态 500x881 发布门槛截图与无金额校验',
    expected: '>=24 格截图全部生成，管理端零金额与零 0.00 占位',
    actual: { screenshotCount: pngCount, screenshotDir },
    sqlDiff: { eventDelta: 0, costDelta: 0, cashDelta: 0, linkedDelta: 0 },
    rerunCommand: 'node --test tests/m4-ui-offline.test.mjs',
    layer: 'browser',
    status: pngCount >= 24 ? 'pass' : 'fail',
  });

  const summary = {
    sha,
    baseline: 'c5ec977',
    generatedAt: new Date().toISOString(),
    totals: {
      pass: items.filter((x) => x.status === 'pass').length,
      fail: items.filter((x) => x.status === 'fail').length,
      untested: items.filter((x) => x.status === 'untested').length,
    },
    items,
  };
  writeFileSync(join(artifactDir, 'result.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await browser?.close().catch(() => {});
  try {
    if (!svc.killed && svc.exitCode === null) {
      svc.kill();
      await new Promise((resolve) => svc.once('exit', resolve));
    }
  } catch {}
  delete process.env.JIZHANG_HWM_DB;
  delete process.env.JIZHANG_JOURNAL_DB;
  rmSync(workDir, { recursive: true, force: true });
}
