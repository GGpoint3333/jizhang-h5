import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';
import bin from '@sparticuz/chromium';
import nzh from 'nzh';
import { extractCandidate } from '../../lib/v2-extract.mjs';
import { lineCost, units } from '../../lib/money.mjs';

const ROOT = process.cwd();
const PORT = 3625;
const BASE_URL = `http://127.0.0.1:${PORT}`;

let workDir;
let dbFile;
let svc;
let browser;
let admin;
let site;
let emp;
let fin;
let manager;
let pA;
let pB;
let acc;

async function post(ctx, path, data) {
  const r = await ctx.request.post(`${BASE_URL}${path}`, { data });
  const body = await r.json().catch(() => ({}));
  return { status: r.status(), ok: r.ok(), body };
}
const v2 = (ctx, action, input) => post(ctx, '/api/v2', { action, input });

before(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'jz-m0-fail-'));
  dbFile = join(workDir, 'm0.db');
  svc = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', String(PORT)], {
    cwd: ROOT,
    env: {
      ...process.env,
      JIZHANG_DB: dbFile,
      JIZHANG_V2_ENABLED: '1',
      JIZHANG_V2_ATTACHMENT_DIR: join(workDir, 'attachment'),
    },
    stdio: 'ignore',
  });
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${BASE_URL}/api/auth`);
      if (r.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  browser = await chromium.launch({
    executablePath: await bin.executablePath(),
    args: bin.args,
  });
  const ctx = () => browser.newContext({ viewport: { width: 500, height: 881 } });
  admin = await ctx();
  site = await ctx();
  emp = await ctx();
  fin = await ctx();
  manager = await ctx();

  const pw = 'Audit-Local-Only-12';
  await post(admin, '/api/auth', { action: 'bootstrap', loginSubject: 'm0-admin', password: pw, displayName: '管理' });
  pA = (await post(admin, '/api/admin', { action: 'create_project', code: 'A', name: '合成项目A' })).body.projectId;
  pB = (await post(admin, '/api/admin', { action: 'create_project', code: 'B', name: '合成项目B' })).body.projectId;
  acc = (await post(admin, '/api/admin', { action: 'create_account', code: 'CASH', name: '合成现金', kind: 'company' })).body.accountId;
  await post(admin, '/api/admin', { action: 'link_account', projectId: pA, accountId: acc });
  await post(admin, '/api/admin', { action: 'link_account', projectId: pB, accountId: acc });

  for (const [c, role] of [[site, 'site'], [emp, 'employee'], [fin, 'finance'], [manager, 'manager']]) {
    const name = `m0-${role}`;
    const u = await post(admin, '/api/users', {
      action: 'create_user',
      loginSubject: name,
      password: pw,
      displayName: name,
      role: role === 'finance' ? 'finance' : 'material',
    });
    await v2(admin, 'grant', { userId: u.body.userId, projectId: pA, role });
    if (role !== 'site') {
      await v2(admin, 'grant', { userId: u.body.userId, projectId: pB, role });
    }
    await post(c, '/api/auth', { action: 'login', loginSubject: name, password: pw });
  }
});

after(async () => {
  await browser?.close();
  if (svc) {
    svc.kill();
    await new Promise((resolve) => svc.once('exit', resolve));
  }
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

test('RG01: 无标点无第二动词 "买电表1块65元胶带2卷10元" 不得产出 costCent:100', () => {
  const out = extractCandidate('买电表1块65元胶带2卷10元', 1, '2026-12-09');
  const validTwoLine = out.candidate.items?.length === 2 && out.candidate.costCent === 7500;
  const validReview = out.candidate.costCent === null && out.question?.field === 'items';
  assert.ok(
    validTwoLine || validReview,
    `RG01 failed: got costCent=${out.candidate.costCent}, items=${out.candidate.items?.length ?? 0}, question=${JSON.stringify(out.question)}`
  );
});

test('RG02: "买电表一块65元另买胶带两卷10元" item 不得为 "元另胶带" 且需识别两行或拦入核对', () => {
  const out = extractCandidate('买电表一块65元另买胶带两卷10元', 1, '2026-12-09');
  assert.notEqual(out.candidate.item, '元另胶带', 'RG02 failed: item was polluted as 元另胶带');
  const validTwoLine = out.candidate.items?.length === 2 && out.candidate.costCent === 7500;
  const validReview = out.candidate.costCent === null && out.question?.field === 'items';
  assert.ok(validTwoLine || validReview, `RG02 failed: ${JSON.stringify(out)}`);
});

test('RG03: 旧欠金额框、预付金额框逐键输入 1 2 . 3 4 保持字符串缓冲 12.34', async () => {
  const pg = await site.newPage();
  try {
    await pg.goto(`${BASE_URL}/v2`);
    await pg.getByLabel('另还旧欠').check();
    const oldBox = pg.getByLabel('另还旧欠金额');
    await oldBox.fill('');
    for (const [key, expected] of [['1', '1'], ['2', '12'], ['.', '12.'], ['3', '12.3'], ['4', '12.34']]) {
      await oldBox.press(key);
      assert.equal(await oldBox.inputValue(), expected, `oldDebt box broke on key "${key}"`);
    }

    await pg.getByLabel('抵扣已有预付款').check();
    const prepayBox = pg.getByLabel('预付抵扣金额');
    await prepayBox.fill('');
    for (const [key, expected] of [['1', '1'], ['2', '12'], ['.', '12.'], ['3', '12.3'], ['4', '12.34']]) {
      await prepayBox.press(key);
      assert.equal(await prepayBox.inputValue(), expected, `prepay box broke on key "${key}"`);
    }
  } finally {
    await pg.close();
  }
});

test('RG04: 0.29 × 50 分前后端统一走 lib/money.mjs（无浮点 Number()*100）', () => {
  assert.equal(lineCost(units('0.29'), 50), 15);
  const pageSrc = readFileSync(join(ROOT, 'app/v2/page.jsx'), 'utf8');
  assert.match(pageSrc, /from\s+['"][^'"]*money\.mjs['"]/, 'app/v2/page.jsx must import lib/money.mjs');
  assert.doesNotMatch(pageSrc, /Number\([^)]*\)\s*\*\s*(?:100|line\.buyUnitCent)/, 'app/v2/page.jsx must not use float Number()*100');
});

test('RG05: paidCent:null 过账后回执与查询均保持 null（不压平为 0）', async () => {
  const c = {
    projectId: pA, businessDate: '2026-12-08', item: '合成未知实付', quantity: '1', unit: '块',
    buyUnitCent: null, costCent: 4500, paidCent: null, supplier: '合成供应甲', recipient: null,
    settlementReferenceCent: null, accountId: null, oldDebt: null, prepay: null,
  };
  const d = (await v2(site, 'create', { kind: 'purchase', candidate: c, sourceText: null })).body;
  const s = (await v2(site, 'submit', { draftId: d.draftId, expectedRevision: d.revision, requestKey: 'rg05-sub-t' })).body;
  const dec = (await v2(fin, 'decide', { draftId: d.draftId, expectedRevision: s.revision, requestKey: 'rg05-dec-t', approved: true, note: null })).body;
  assert.equal(dec.paidCent, null, 'receipt.paidCent must remain null, not 0');
  const q = (await v2(fin, 'query', { projectId: pA, metric: 'items', item: '合成未知实付' })).body;
  assert.equal(q.documents[0].paidCent, null, 'query documents[0].paidCent must remain null, not 0');
});

test('RG06 (v1.1 Q-D15): employee/site 授权项目 openOldDocs 返回 200 且含 payableCent；未授权/管理返回 403', async () => {
  const empAuth = await v2(emp, 'openOldDocs', { projectId: pA, payee: null, amountCent: null });
  assert.equal(empAuth.status, 200);
  assert.ok(empAuth.body.docs.length >= 1, 'expected at least 1 open old doc');
  assert.equal(typeof empAuth.body.docs[0].payableCent, 'number', 'Q-D15 requires payableCent for authorized employee/site');

  const siteUnauth = await v2(site, 'openOldDocs', { projectId: pB, payee: null, amountCent: null });
  assert.equal(siteUnauth.status, 403);

  const mgrRes = await v2(manager, 'openOldDocs', { projectId: pA, payee: null, amountCent: null });
  assert.equal(mgrRes.status, 403);
});

test('RG07: 通过正常 HTTP /api/v2 入口登记 300 元预付（不直写库）', async () => {
  const res = await v2(fin, 'registerPayment', {
    kind: 'prepay', projectId: pA, amountCent: 30000, accountId: acc,
    payDate: '2026-12-08', requestKey: 'rg07-http-prepay',
  });
  assert.equal(res.ok, true, `registerPayment failed with status ${res.status}: ${JSON.stringify(res.body)}`);
});

test('RG08: 通过正常 HTTP /api/v2 入口发起并批准红字冲销', async () => {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  const target = db.prepare("SELECT id FROM ledger_event WHERE project_id=? AND state='posted' LIMIT 1").get(pA);
  db.close();
  assert.ok(target, 'expected a posted event to reverse');
  const reqRes = await v2(fin, 'requestAdjustment', {
    kind: 'reversal', projectId: pA, targetEventId: target.id, reason: '合成红字冲销', requestKey: 'rg08-http-rev',
  });
  assert.equal(reqRes.ok, true, `requestAdjustment failed with status ${reqRes.status}: ${JSON.stringify(reqRes.body)}`);
});

test('RG11: M03 数词规范化层必须把 "两"/"两百" 转为 2/200（不可被 nzh 静默解析为 0）', async () => {
  assert.equal(nzh.cn.decodeS('两'), 0, 'sanity check: raw nzh returns 0 for 两');
  const modPath = join(ROOT, 'lib/v2-numeral.mjs');
  assert.ok(existsSync(modPath), 'M03 numeral normalization module lib/v2-numeral.mjs is missing');
  const mod = await import('../../lib/v2-numeral.mjs');
  assert.equal(mod.normalizeCnNumeral('两'), 2);
  assert.equal(mod.normalizeCnNumeral('两百'), 200);
});
