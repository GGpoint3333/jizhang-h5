import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import fc from 'fast-check';
import ExcelJS from 'exceljs';
import { chromium } from 'playwright';
import bin from '@sparticuz/chromium';
import { decodeCnNumeralStrict, normalizeCnNumeral, normalizeMaterialText } from '../lib/v2-numeral.mjs';
import { extractCandidate } from '../lib/v2-extract.mjs';
import { parseUtterance } from '../lib/parse.mjs';
import { units, lineCost } from '../lib/money.mjs';
import { assertLedgerInvariants, captureLedgerSnapshot, recordAcceptanceSqlDiff } from '../scripts/lib/invariants.mjs';

const ROOT = process.cwd();
const hasBuild = (() => {
  try {
    execFileSync('test', ['-f', '.next/BUILD_ID'], { cwd: ROOT });
    return true;
  } catch {
    return false;
  }
})();

// ---------------- M03: 中文数词严格规范化与“一块”消歧 ----------------

test('M03: decodeCnNumeralStrict & normalizeCnNumeral 处理 两/两百/口语省尾/AMBIGUOUS', () => {
  assert.equal(normalizeCnNumeral('两'), 2);
  assert.equal(normalizeCnNumeral('俩'), 2);
  assert.equal(normalizeCnNumeral('两百'), 200);
  assert.equal(normalizeCnNumeral('两千五'), 2500);
  assert.equal(normalizeCnNumeral('一百二'), 120);
  assert.equal(normalizeCnNumeral('两百五'), 250);
  assert.equal(normalizeCnNumeral('零'), 0);
  assert.deepEqual(decodeCnNumeralStrict('三'), { ok: true, value: 3 });
  assert.deepEqual(decodeCnNumeralStrict('十二'), { ok: true, value: 12 });
  assert.throws(() => normalizeCnNumeral('非数词'), (e) => e.code === 'AMBIGUOUS');
  assert.deepEqual(decodeCnNumeralStrict('不存在的词'), { ok: false, code: 'AMBIGUOUS' });
});

test('M03 / Q-D14: “一块钱/电表一块”标歧义或正确规整，“买电表一块65元另买胶带两卷10元”稳定成 2 项', async () => {
  const q1 = normalizeMaterialText('一块钱电表');
  assert.equal(q1.yiKuaiAmbiguous, true);
  assert.equal(q1.normalized, '一块钱电表');

  const q2 = normalizeMaterialText('电表一块');
  assert.equal(q2.yiKuaiAmbiguous, true);

  const q3 = normalizeMaterialText('一块电表65元');
  assert.equal(q3.yiKuaiAmbiguous, false);
  assert.equal(q3.normalized, '1块电表65元');

  // T-FIX-1 & NEW-2: 直接断言 extractCandidate 对规格后缀的真实输出（禁止仅查正则掩盖粘连）
  const specOut = extractCandidate('买PPR管DN25两根30元', 1, '2026-12-10');
  assert.equal(specOut.candidate.item, 'PPR管');
  assert.equal(specOut.candidate.spec, 'DN25');
  assert.equal(specOut.candidate.quantity, '2');
  assert.equal(specOut.candidate.unit, '根');
  assert.equal(specOut.candidate.costCent, 3000);

  const dn20 = extractCandidate('买水管DN20两根每根30元', 1, '2026-12-10');
  assert.equal(dn20.candidate.item, '水管');
  assert.equal(dn20.candidate.spec, 'DN20');
  assert.equal(dn20.candidate.quantity, '2');
  assert.equal(dn20.candidate.unit, '根');
  assert.equal(dn20.candidate.buyUnitCent, 3000);
  assert.equal(dn20.candidate.costCent, 6000);
  assert.equal(dn20.question, null);

  const dnMulti = extractCandidate('买水管DN20两根60元，水管DN50三根90元', 1, '2026-12-10');
  assert.equal(dnMulti.candidate.items?.length, 2);
  assert.equal(dnMulti.candidate.items[0].spec, 'DN20');
  assert.equal(dnMulti.candidate.items[0].quantity, '2');
  assert.equal(dnMulti.candidate.items[1].spec, 'DN50');
  assert.equal(dnMulti.candidate.items[1].quantity, '3');
  assert.equal(dnMulti.candidate.costCent, 15000);

  // V4-NEW-3: 小数型号及通用工程型号紧邻中文数词不粘连、精确提取 spec 与数量
  for (const [text, item, spec, qty, unit, costCent] of [
    ['买电线ZR-BV2.5两卷每卷100元', '电线', 'ZR-BV2.5', '2', '卷', 20000],
    ['买电线BV4两卷每卷100元', '电线', 'BV4', '2', '卷', 20000],
    ['买钢筋HRB400两吨每吨4000元', '钢筋', 'HRB400', '2', '吨', 800000],
    ['买螺栓M12一百个每个2元', '螺栓', 'M12', '100', '个', 20000],
    ['买空开DZ47十个每个20元', '空开', 'DZ47', '10', '个', 20000],
    ['买电缆YJV22十米每米50元', '电缆', 'YJV22', '10', '米', 50000],
    ['买电缆YJV4*25+1*16两卷每卷500元', '电缆', 'YJV4*25+1*16', '2', '卷', 100000],
    ['买钢筋Φ12十根每根30元', '钢筋', 'Φ12', '10', '根', 30000],
    ['买水泥P.O42.5十袋每袋25元', '水泥', 'P.O42.5', '10', '袋', 25000],
    ['买电缆YJV-4*25两卷每卷500元', '电缆', 'YJV-4*25', '2', '卷', 100000],
    ['买角钢50*50*5两根每根80元', '角钢', '50*50*5', '2', '根', 16000],
    ['买不锈钢管304两根每根60元', '不锈钢管', '304', '2', '根', 12000],
    // V6-NEW-1: 区分连续数量与空白分隔的纯数字型号。
    ['买螺栓15个每个2元', '螺栓', null, '15', '个', 3000],
    ['买钢筋25根每根30元', '钢筋', null, '25', '根', 75000],
    ['买管子12.5米每米10元', '管子', null, '12.5', '米', 12500],
    ['买胶带12卷每卷5元', '胶带', null, '12', '卷', 6000],
    ['买开关10个200元', '开关', null, '10', '个', 20000],
    ['买水泥20袋每袋25元', '水泥', null, '20', '袋', 50000],
    ['买电线100米每米5元', '电线', null, '100', '米', 50000],
    ['买不锈钢管304 2根每根60元', '不锈钢管', '304', '2', '根', 12000],
  ]) {
    const out = extractCandidate(text, 1, '2026-12-10');
    assert.equal(out.candidate.item, item, `${text} item`);
    assert.equal(out.candidate.spec, spec, `${text} spec`);
    assert.equal(out.candidate.quantity, qty, `${text} qty`);
    assert.equal(out.candidate.unit, unit, `${text} unit`);
    assert.equal(out.candidate.costCent, costCent, `${text} costCent`);
    assert.equal(out.question, null, `${text} question`);
  }

  const spacedQty = extractCandidate('买水泥10 袋每袋25元', 1, '2026-12-10');
  assert.equal(spacedQty.candidate.item, '水泥');
  assert.equal(spacedQty.candidate.spec, null);
  assert.equal(spacedQty.candidate.quantity, '10');
  assert.equal(spacedQty.candidate.unit, '袋');
  assert.equal(spacedQty.candidate.costCent, null);
  assert.equal(spacedQty.question?.field, 'items');

  const numericMulti = extractCandidate('买螺栓15个每个2元，另买不锈钢管304两根每根60元', 1, '2026-12-10');
  assert.equal(numericMulti.question?.field, 'items');
  assert.equal(numericMulti.candidate.items?.length, 2);
  assert.deepEqual(
    numericMulti.candidate.items.map(({ item, spec, quantity, unit, costCent }) => ({ item, spec, quantity, unit, costCent })),
    [
      { item: '螺栓', spec: null, quantity: '15', unit: '个', costCent: 3000 },
      { item: '不锈钢管', spec: '304', quantity: '2', unit: '根', costCent: 12000 },
    ],
  );
  assert.equal(numericMulti.candidate.costCent, 15000);

  // NEW-9: 单行单价与共N元冲突提示双金额
  const conflictOut = extractCandidate('买电表2块每块30元共65元', 1, '2026-12-10');
  assert.equal(conflictOut.candidate.costCent, null);
  assert.equal(conflictOut.question?.field, 'costCent');
  assert.match(conflictOut.question?.text, /65\.00/);
  assert.match(conflictOut.question?.text, /60\.00/);

  const multi = extractCandidate('买电表一块65元另买胶带两卷10元', 1, '2026-12-10');
  assert.equal(multi.candidate.items?.length, 2);
  assert.equal(multi.candidate.costCent, 7500);
  assert.notEqual(multi.candidate.item, '元另胶带');

  const ambigExtract = extractCandidate('一块钱的水表', 1, '2026-12-10');
  assert.equal(ambigExtract.candidate.costCent, null);
  assert.equal(ambigExtract.question?.field, 'items');
});

// ---------------- M02: 多行抽取 fast-check 属性测试 ----------------

test('M02 fast-check: 1-5 行随机材料与连接词，不漏行且金额正确或退回明细复核', () => {
  const itemNames = ['电表', '胶带', '水表', '截止阀', '镀锌管', '配电箱', '电缆'];
  const unitNames = ['块', '卷', '个', '米', '根', '套'];
  const connectors = ['', '，', '、', '另买', '还有', '再买', '和'];

  const lineArb = fc.record({
    item: fc.constantFrom(...itemNames),
    qty: fc.integer({ min: 1, max: 20 }),
    unit: fc.constantFrom(...unitNames),
    yuan: fc.integer({ min: 5, max: 300 }),
  });

  fc.assert(
    fc.property(
      fc.uniqueArray(lineArb, { selector: (x) => x.item, minLength: 1, maxLength: 5 }),
      fc.array(fc.constantFrom(...connectors), { minLength: 4, maxLength: 4 }),
      (lines, conns) => {
        const text = '买' + lines
          .map((l, idx) => `${idx > 0 ? conns[idx - 1] : ''}${l.item}${l.qty}${l.unit}${l.yuan}元`)
          .join('');
        const out = extractCandidate(text, 1, '2026-12-10');
        const expectedCent = lines.reduce((acc, l) => acc + l.yuan * 100, 0);
        const extractedLines = out.candidate.items ?? (out.candidate.item ? [out.candidate] : []);

        const exactPass = extractedLines.length === lines.length && out.candidate.costCent === expectedCent;
        const safeReview = out.candidate.costCent === null && out.question?.field === 'items';
        assert.ok(exactPass || safeReview, `Unexpected output for "${text}": ${JSON.stringify(out)}`);
      }
    ),
    { numRuns: 50 }
  );
});

test('M02: Q-D09 精确分冲突、Q-D10 整单结算参考、Q-D11 0 元阻断、K01 未归属残留与“共/合计”行总价', () => {
  // Q-D09 exact cent conflict (no 1-yuan tolerance): 0.29 * 50 = 15 cent; 16 cent must conflict
  assert.equal(lineCost(units('0.29'), 50), 15);
  const okParse = parseUtterance('采购按0.29平方米，每平方米0.50元，采购合计0.15元', '2026-12-10');
  assert.equal(okParse.costConflict, undefined);
  const badParse = parseUtterance('采购按0.29平方米，每平方米0.50元，采购合计0.16元', '2026-12-10');
  assert.ok(badParse.costConflict, '0.15 vs 0.16 (1 cent diff) must report costConflict');

  // M02 ④: “共/合计”行总价
  const totalOut = extractCandidate('买水表2块共80元', 1, '2026-12-10');
  assert.equal(totalOut.candidate.costCent, 8000);
  const perUnitOut = extractCandidate('买水表2块每块40元', 1, '2026-12-10');
  assert.equal(perUnitOut.candidate.buyUnitCent, 4000);
  assert.equal(perUnitOut.candidate.costCent, 8000);

  // Q-D10: 句首整单结算词不污染行成本
  const lump = extractCandidate('整单一口价结算100元：买电表1块65元，另买胶带2卷10元', 1, '2026-12-10');
  assert.equal(lump.candidate.items?.length, 2);
  assert.equal(lump.candidate.costCent, 7500);
  assert.equal(lump.candidate.settlementReferenceCent, 10000);

  // Q-D11: 0 元材料不默认 0 过账，置 null 并触发复核
  const zeroCost = extractCandidate('买电表1块0元', 1, '2026-12-10');
  assert.equal(zeroCost.candidate.costCent, null);
  assert.equal(zeroCost.question?.field, 'items');

  // K01: 未归属残留碎片 -> costCent: null + question.field: 'items'
  const frag = extractCandidate('买电表1块65元另有未归属88元', 1, '2026-12-10');
  assert.equal(frag.candidate.costCent, null);
  assert.equal(frag.question?.field, 'items');
});

// ---------------- HTTP + SQLite + Playwright A02/A03 端到端测试 ----------------

let server;
let browser;
let workDir;
let dbFile;
let attachDir;
const port = 3622;
const baseUrl = `http://127.0.0.1:${port}`;

let adminCtx;
let siteCtx;
let finCtx;
let ownerCtx;
let projectId;
let accountId;

const apiPost = async (ctx, path, data) => {
  const r = await ctx.request.post(`${baseUrl}${path}`, { data });
  const body = await r.json().catch(() => ({}));
  return { status: r.status(), ok: r.ok(), body };
};
const v2 = (ctx, action, input) => apiPost(ctx, '/api/v2', { action, input });

before(async () => {
  if (!hasBuild) {
    execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit' });
  }
  workDir = mkdtempSync(join(tmpdir(), 'jizhang-m2-'));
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
  siteCtx = await newCtx();
  finCtx = await newCtx();
  ownerCtx = await newCtx();

  const pw = 'M2-Audit-Pass-123';
  assert.ok((await apiPost(adminCtx, '/api/auth', { action: 'bootstrap', loginSubject: 'm2-admin', password: pw, displayName: 'M2管理' })).ok);
  projectId = (await v2(adminCtx, 'createProject', { code: 'M2P', name: 'M2测试项目' })).body.projectId;
  accountId = (await v2(adminCtx, 'createAccount', { code: 'M2CASH', name: 'M2现金户', kind: 'company' })).body.accountId;
  await v2(adminCtx, 'linkAccount', { projectId, accountId });

  for (const [ctx, subj, role, userRole] of [
    [siteCtx, 'm2-site', 'site', 'material'],
    [finCtx, 'm2-fin', 'finance', 'finance'],
    [ownerCtx, 'm2-owner', 'owner', 'owner'],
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

test('M06 HTTP: spec 落库 item_line.spec、退回原因落库与再编辑、reextract 记录修订历史、版本单调与 409', async () => {
  const cand = {
    projectId, businessDate: '2026-12-10',
    item: '镀锌钢管', spec: 'DN25*3m', quantity: '2', unit: '根',
    buyUnitCent: 3000, costCent: 6000, paidCent: null,
    supplier: '华东管材', recipient: null, settlementReferenceCent: null,
    accountId: null, oldDebt: null, prepay: null,
  };
  const cr = await v2(siteCtx, 'create', { kind: 'purchase', candidate: cand, sourceText: '买镀锌钢管两根每根30元' });
  assert.equal(cr.status, 201);
  assert.equal(cr.body.candidate.spec, 'DN25*3m');

  // Stale revision returns 409 VERSION
  const stale = await v2(siteCtx, 'edit', {
    draftId: cr.body.draftId,
    expectedRevision: cr.body.revision + 99,
    candidate: { ...cand, spec: 'DN32' },
  });
  assert.equal(stale.status, 409);

  // Reextract records v2_source_revision & increments revision monotonically
  const re = await v2(siteCtx, 'reextract', {
    draftId: cr.body.draftId,
    expectedRevision: cr.body.revision,
    sourceText: '买镀锌钢管两根共60元',
    candidate: cand,
  });
  assert.equal(re.status, 200);
  assert.equal(re.body.revision, cr.body.revision + 1);
  assert.equal(re.body.sourceRevisionCount, 1);

  const sub = await v2(siteCtx, 'submit', { draftId: cr.body.draftId, expectedRevision: re.body.revision, requestKey: 'm06-sub-1' });
  assert.equal(sub.status, 200);

  // Return with reason
  const ret = await v2(finCtx, 'decide', {
    draftId: cr.body.draftId, expectedRevision: sub.body.revision,
    requestKey: 'm06-ret-1', approved: false, note: '请补充管道壁厚规格',
  });
  assert.equal(ret.status, 200);
  assert.equal(ret.body.returnReason, '请补充管道壁厚规格');

  // Returned draft can be edited cleanly (status returned -> editing) and keeps return_reason in DB
  const ed = await v2(siteCtx, 'edit', {
    draftId: cr.body.draftId,
    expectedRevision: ret.body.revision,
    candidate: { ...cand, spec: 'DN25*3.2mm' },
  });
  assert.equal(ed.status, 200);
  assert.equal(ed.body.returnReason, '请补充管道壁厚规格');

  const sub2 = await v2(siteCtx, 'submit', { draftId: cr.body.draftId, expectedRevision: ed.body.revision, requestKey: 'm06-sub-2' });
  assert.equal(sub2.status, 200);
  const app = await v2(finCtx, 'decide', {
    draftId: cr.body.draftId, expectedRevision: sub2.body.revision,
    requestKey: 'm06-app-2', approved: true, note: null,
  });
  assert.equal(app.status, 200);

  const db = new DatabaseSync(dbFile, { readOnly: true });
  const row = db.prepare('SELECT spec FROM item_line WHERE event_id=?').get(app.body.receipts[0].eventId);
  const revRow = db.prepare('SELECT source_revision_count, return_reason FROM v2_draft WHERE id=?').get(cr.body.draftId);
  const hist = db.prepare('SELECT count(*) c FROM v2_source_revision WHERE draft_id=?').get(cr.body.draftId);
  assert.equal(row.spec, 'DN25*3.2mm');
  assert.equal(revRow.source_revision_count, 1);
  assert.equal(revRow.return_reason, '请补充管道壁厚规格');
  assert.equal(hist.c, 1);

  // V4-NEW-6: computeSourceDiffs on untouched DN20 returns manualEdited=false; editing costCent returns manualEdited=true
  const dnSrc = '买水管DN20两根60元';
  const dnCand = { ...extractCandidate(dnSrc, projectId, '2026-12-10').candidate, projectId, businessDate: '2026-12-10' };
  const dnDraft = await v2(siteCtx, 'create', { kind: 'purchase', candidate: dnCand, sourceText: dnSrc });
  assert.equal(dnDraft.status, 201);
  const dnRead = await (await siteCtx.request.get(`${baseUrl}/api/v2?resource=draft&id=${dnDraft.body.draftId}`)).json();
  assert.equal(dnRead.manualEdited, false, 'Untouched DN20 must not flag manualEdited');
  assert.deepEqual(dnRead.manualDiffs, []);

  for (const sourceText of [
    '买水泥P.O42.5十袋每袋25元',
    '买螺栓15个每个2元',
    '买螺栓15个每个2元，另买不锈钢管304两根每根60元',
  ]) {
    const { candidate } = extractCandidate(sourceText, projectId, '2026-12-10');
    const draft = await v2(siteCtx, 'create', { kind: 'purchase', candidate, sourceText });
    assert.equal(draft.status, 201, sourceText);
    const response = await siteCtx.request.get(`${baseUrl}/api/v2?resource=draft&id=${draft.body.draftId}`);
    assert.equal(response.status(), 200, sourceText);
    const read = await response.json();
    assert.equal(read.manualEdited, false, sourceText);
    assert.deepEqual(read.manualDiffs, [], sourceText);
  }

  const costEditSrc = '买电表1块65元';
  const costEditCand = { ...extractCandidate(costEditSrc, projectId, '2026-12-10').candidate, projectId, businessDate: '2026-12-10' };
  const costDraft = await v2(siteCtx, 'create', { kind: 'purchase', candidate: costEditCand, sourceText: costEditSrc });
  const costEd = await v2(siteCtx, 'edit', {
    draftId: costDraft.body.draftId,
    expectedRevision: costDraft.body.revision,
    candidate: { ...costEditCand, costCent: 99000, buyUnitCent: null },
  });
  assert.equal(costEd.status, 200);
  assert.equal(costEd.body.manualEdited, true, 'Cost change must flag manualEdited');
  assert.ok(costEd.body.manualDiffs.some((d) => d.field === 'costCent' && d.from === 6500 && d.to === 99000));

  // Trigger guard: SQLite rejects decreasing revision directly
  db.close();
  const rwDb = new DatabaseSync(dbFile);
  assert.throws(() => rwDb.prepare('UPDATE v2_draft SET revision=0 WHERE id=?').run(cr.body.draftId));
  assertLedgerInvariants(rwDb);
  rwDb.close();
});

test('A02 Browser E2E: 多行文字提取“买电表1块65元，另买胶带2卷10元” -> 提审 -> 审批过账 SQL sum=7500', async () => {
  const dbBeforeA02 = new DatabaseSync(dbFile, { readOnly: true });
  const snapBeforeA02 = captureLedgerSnapshot(dbBeforeA02);
  dbBeforeA02.close();

  const sitePage = await siteCtx.newPage();
  await sitePage.goto(`${baseUrl}/v2`);
  await sitePage.getByLabel('原话证据').fill('买电表1块65元，另买胶带2卷10元');
  await sitePage.getByRole('button', { name: '从文字提取候选' }).click();

  await sitePage.locator('[data-testid="v2-items"]').waitFor();
  assert.equal(await sitePage.locator('[data-testid="v2-item-line"]').count(), 2);
  assert.equal(await sitePage.getByLabel('第 1 项品名').inputValue(), '电表');
  assert.equal(await sitePage.getByLabel('第 1 项成本').inputValue(), '65.00');
  assert.equal(await sitePage.getByLabel('第 2 项品名').inputValue(), '胶带');
  assert.equal(await sitePage.getByLabel('第 2 项成本').inputValue(), '10.00');

  const dock = await sitePage.getByTestId('bottomnav').boundingBox();
  for (const control of [sitePage.getByLabel('第 2 项成本'), sitePage.getByText('75.00 元', { exact: true }), sitePage.getByRole('button', { name: '仅保存草稿' })]) {
    await control.evaluate(el => el.scrollIntoView({ block: 'center' }));
    const box = await control.boundingBox();
    assert.ok(dock && box && box.y >= 0 && box.y + box.height <= dock.y, `两行草稿被 500×881 底栏遮挡：${JSON.stringify({ box, dock })}`);
  }

  await sitePage.getByRole('button', { name: '确认全部明细' }).click();
  await sitePage.getByRole('button', { name: '仅保存草稿' }).click();
  await sitePage.locator('[data-testid="v2-draft-status"]').waitFor();
  const statusText = await sitePage.locator('[data-testid="v2-draft-status"]').innerText();
  const m = statusText.match(/#(\d+)/);
  assert.ok(m, `Expected draft ID in status "${statusText}"`);
  const draftId = Number(m[1]);

  await sitePage.getByRole('button', { name: '提交财务审批' }).click();
  await sitePage.waitForFunction(
    () => document.querySelector('[data-testid="v2-draft-status"]')?.textContent?.includes('待审批')
  );
  await sitePage.close();

  const finPage = await finCtx.newPage();
  await finPage.goto(`${baseUrl}/v2`);
  await finPage.getByRole('button', { name: '刷新待办' }).click();
  const card = finPage.locator('[data-testid="v2-pending"] article').filter({ hasText: `#${draftId}` });
  await card.waitFor();
  await card.getByRole('button', { name: '审批过账' }).click();
  await card.waitFor({ state: 'detached' });
  await finPage.close();

  const db = new DatabaseSync(dbFile, { readOnly: true });
  const dr = db.prepare('SELECT status, receipt_json FROM v2_draft WHERE id=?').get(draftId);
  assert.equal(dr.status, 'approved');
  const eventId = JSON.parse(dr.receipt_json).receipts[0].eventId;
  const lines = db.prepare('SELECT item_name, line_cost_cent FROM item_line WHERE event_id=? ORDER BY id').all(eventId);
  assert.equal(lines.length, 2);
  assert.equal(lines.reduce((s, r) => s + r.line_cost_cent, 0), 7500);
  assertLedgerInvariants(db);
  await recordAcceptanceSqlDiff('A02', snapBeforeA02, captureLedgerSnapshot(db));
  db.close();
});

test('A03 Browser E2E: 逐键 12.34 (第2项/旧欠/预付) 过账7734分 + reextract 原话修订 + 退回原因展示并保存新版本', async () => {
  const dbBeforeA03 = new DatabaseSync(dbFile, { readOnly: true });
  const snapBeforeA03 = captureLedgerSnapshot(dbBeforeA03);
  dbBeforeA03.close();
  // 1) 逐键输入 12.34 + 过账 65.00 + 12.34 = 7734 分
  const sitePage = await siteCtx.newPage();
  await sitePage.goto(`${baseUrl}/v2`);

  await sitePage.getByLabel('另还旧欠', { exact: true }).check();
  const oldBox = sitePage.getByLabel('另还旧欠金额');
  await oldBox.fill('');
  const oldSeq = [];
  for (const ch of ['1', '2', '.', '3', '4']) {
    await oldBox.press(ch);
    oldSeq.push(await oldBox.inputValue());
  }
  assert.deepEqual(oldSeq, ['1', '12', '12.', '12.3', '12.34']);
  await sitePage.getByLabel('另还旧欠', { exact: true }).uncheck();

  await sitePage.getByLabel('抵扣已有预付款', { exact: true }).check();
  const prepayBox = sitePage.getByLabel('预付抵扣金额');
  await prepayBox.fill('');
  const prepaySeq = [];
  for (const ch of ['1', '2', '.', '3', '4']) {
    await prepayBox.press(ch);
    prepaySeq.push(await prepayBox.inputValue());
  }
  assert.deepEqual(prepaySeq, ['1', '12', '12.', '12.3', '12.34']);
  await sitePage.getByLabel('抵扣已有预付款', { exact: true }).uncheck();

  // Extract 2-line draft, then type 12.34 sequentially into line 2 cost -> 7734 cent
  await sitePage.getByLabel('原话证据').fill('买电表1块65元，另买胶带2卷10元');
  await sitePage.getByRole('button', { name: '从文字提取候选' }).click();
  await sitePage.locator('[data-testid="v2-items"]').waitFor();
  await sitePage.getByRole('button', { name: '确认全部明细' }).click();

  const line2Cost = sitePage.getByLabel('第 2 项成本');
  await line2Cost.fill('');
  const lineSeq = [];
  for (const ch of ['1', '2', '.', '3', '4']) {
    await line2Cost.press(ch);
    lineSeq.push(await line2Cost.inputValue());
  }
  assert.deepEqual(lineSeq, ['1', '12', '12.', '12.3', '12.34']);
  await sitePage.getByLabel('第 1 项规格').fill('DDS238');

  await sitePage.getByRole('button', { name: '仅保存草稿' }).click();
  await sitePage.locator('[data-testid="v2-draft-status"]').waitFor();
  const draft1Id = Number((await sitePage.locator('[data-testid="v2-draft-status"]').innerText()).match(/#(\d+)/)[1]);

  // 2) Reextract the same draft to "一块水表88元" -> 1 line 8800 cent, source_revision_count = 1
  sitePage.once('dialog', (d) => d.accept());
  await sitePage.getByLabel('原话证据').fill('一块水表88元');
  await sitePage.getByRole('button', { name: '重新提取当前草稿' }).click();
  await sitePage.waitForFunction(() => document.querySelector('[aria-label="品名"]')?.value === '水表');
  assert.equal(await sitePage.getByLabel('成本').inputValue(), '88.00');
  await sitePage.getByRole('button', { name: '保存本页修改' }).click();
  await sitePage.waitForFunction(
    () => document.querySelector('[data-testid="v2-draft-status"]')?.textContent?.includes('第 2 版')
  );

  // Submit -> Finance returns -> Site opens & sees return reason -> edits back to 7734 cent & saves -> approves
  await sitePage.getByRole('button', { name: '提交财务审批' }).click();
  await sitePage.waitForFunction(
    () => document.querySelector('[data-testid="v2-draft-status"]')?.textContent?.includes('待审批')
  );
  await sitePage.close();

  const finPage = await finCtx.newPage();
  await finPage.goto(`${baseUrl}/v2`);
  await finPage.getByRole('button', { name: '刷新待办' }).click();
  const retCard = finPage.locator('[data-testid="v2-pending"] article').filter({ hasText: `#${draft1Id}` });
  await retCard.waitFor();
  await retCard.getByRole('button', { name: '退回' }).click();
  await retCard.waitFor({ state: 'detached' });

  // Site reopens returned draft, verifies return reason shown, fills 65 + 12.34 = 77.34 & submits
  const sitePage2 = await siteCtx.newPage();
  await sitePage2.goto(`${baseUrl}/v2`);
  await sitePage2.getByRole('button', { name: '打开我的草稿' }).click();
  const pickBtn = sitePage2.getByRole('button', { name: new RegExp(`#${draft1Id}\\b`) });
  await pickBtn.waitFor();
  await pickBtn.click();

  await sitePage2.locator('[data-testid="v2-return-reason"]').waitFor();
  assert.match(await sitePage2.locator('[data-testid="v2-return-reason"]').innerText(), /退回补正/);

  sitePage2.once('dialog', (d) => d.accept());
  await sitePage2.getByLabel('原话证据').fill('买电表1块65元，另买胶带2卷10元');
  await sitePage2.getByRole('button', { name: '重新提取当前草稿' }).click();
  await sitePage2.locator('[data-testid="v2-items"]').waitFor();
  await sitePage2.getByRole('button', { name: '确认全部明细' }).click();

  const l2Cost = sitePage2.getByLabel('第 2 项成本');
  await l2Cost.fill('');
  await l2Cost.pressSequentially('12.34');
  await sitePage2.getByLabel('第 1 项规格').fill('DDS238');
  await sitePage2.getByRole('button', { name: '保存本页修改' }).click();
  await sitePage2.waitForFunction(
    () => !document.querySelector('[data-testid="v2-draft-status"]')?.textContent?.includes('有未保存修改') &&
      document.querySelector('[data-testid="v2-draft-status"]')?.textContent?.includes('编辑中')
  );
  await sitePage2.getByRole('button', { name: '提交财务审批' }).click();
  await sitePage2.waitForFunction(
    () => document.querySelector('[data-testid="v2-draft-status"]')?.textContent?.includes('待审批')
  );
  await sitePage2.close();

  await finPage.getByRole('button', { name: '刷新待办' }).click();
  const appCard = finPage.locator('[data-testid="v2-pending"] article').filter({ hasText: `#${draft1Id}` });
  await appCard.waitFor();
  await appCard.getByRole('button', { name: '审批过账' }).click();
  await appCard.waitFor({ state: 'detached' });
  await finPage.close();

  const db = new DatabaseSync(dbFile, { readOnly: true });
  const dr = db.prepare('SELECT status, return_reason, source_revision_count, receipt_json FROM v2_draft WHERE id=?').get(draft1Id);
  assert.equal(dr.status, 'approved');
  assert.equal(dr.return_reason, '退回补正');
  assert.ok(dr.source_revision_count >= 2);
  const revCount = db.prepare('SELECT count(*) c FROM v2_source_revision WHERE draft_id=?').get(draft1Id).c;
  assert.equal(revCount, dr.source_revision_count);
  const eventId = JSON.parse(dr.receipt_json).receipts[0].eventId;
  const lines = db.prepare('SELECT item_name, spec, line_cost_cent FROM item_line WHERE event_id=? ORDER BY id').all(eventId);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].spec, 'DDS238');
  assert.equal(lines.reduce((s, r) => s + r.line_cost_cent, 0), 7734);
  assertLedgerInvariants(db);
  await recordAcceptanceSqlDiff('A03', snapBeforeA03, captureLedgerSnapshot(db));
  db.close();
});

test('P1-1 Browser E2E: 手机草稿四位单价、零成本确认、分类过账与 CSV', async () => {
  const page = await siteCtx.newPage();
  try {
    await page.goto(`${baseUrl}/v2`);
    await page.getByLabel('品名', { exact: true }).fill('P11合成垫片');
    await page.getByLabel('规格', { exact: true }).fill('P11-DN20');
    await page.getByLabel('数量', { exact: true }).fill('3');
    await page.getByLabel('成本', { exact: true }).fill('1.30');
    await page.getByLabel('进货单价', { exact: true }).fill('0.4330');
    await page.getByText('记账大类、结算单价、作业部位与零成本确认', { exact: true }).click();
    await page.getByLabel('记账大类', { exact: true }).selectOption('防水辅助材料');
    await page.getByLabel('结算单价', { exact: true }).fill('0');
    await page.getByLabel('作业部位', { exact: true }).fill('=合成标记');
    await page.getByLabel('班次/备注', { exact: true }).fill('白班');
    await page.getByRole('button', { name: '仅保存草稿' }).click();
    await page.getByText(/请确认零成本结算\/备忘行/).waitFor();
    assert.equal(await page.getByTestId('v2-draft-status').count(), 0);
    await page.getByRole('checkbox', { name: /确认本行为零成本/ }).check();
    await page.getByRole('button', { name: '仅保存草稿' }).click();
    await page.getByTestId('v2-draft-status').waitFor();
    const draftId = Number((await page.getByTestId('v2-draft-status').innerText()).match(/#(\d+)/)[1]);
    await page.getByRole('button', { name: '提交财务审批' }).click();
    await page.waitForFunction(() => document.querySelector('[data-testid="v2-draft-status"]')?.textContent?.includes('待审批'));

    const finance = await finCtx.newPage();
    try {
      await finance.goto(`${baseUrl}/v2`);
      await finance.getByRole('button', { name: '刷新待办' }).click();
      const card = finance.locator('[data-testid="v2-pending"] article').filter({ hasText: `#${draftId} P11合成垫片` });
      await card.getByText(/已确认零成本/).waitFor();
      await card.getByRole('button', { name: '审批过账' }).click();
      await card.waitFor({ state: 'detached' });
    } finally {
      await finance.close();
    }
    const x = await ownerCtx.request.get(`${baseUrl}/api/v2/export?${new URLSearchParams({
      projectId: String(projectId), categoryName: '防水辅助材料', spec: 'P11-DN20',
    })}`);
    assert.equal(x.status(), 200);
    const csv = await x.text();
    assert.match(csv, /记账大类/);
    assert.match(csv, /"P11合成垫片".*"防水辅助材料".*"'=合成标记".*"白班".*"1\.30","0\.4330","0\.0000","0\.00"/);
  } finally {
    await page.close();
  }
});

test('P1-2 Browser E2E: 财务登记押金、老板审批、查账可见余额和归还对象', async () => {
  const finance = await finCtx.newPage();
  const owner = await ownerCtx.newPage();
  try {
    await finance.goto(`${baseUrl}/v2`);
    await finance.getByRole('button', { name: '待办', exact: true }).click();
    await finance.getByLabel('登记类型').selectOption('counterparty_out');
    await finance.getByLabel('调整单金额', { exact: true }).fill('45');
    await finance.getByLabel('登记账户').selectOption(String(accountId));
    await finance.getByLabel('往来方', { exact: true }).fill('P12合成押金方');
    await finance.getByLabel('约定归还日期', { exact: true }).fill('2027-12-01');
    await finance.getByLabel('约定归还对象', { exact: true }).fill('P12合成归还方');
    await finance.getByRole('button', { name: '提交登记（待老板审批）' }).click();
    await finance.getByText('往来方：P12合成押金方', { exact: true }).waitFor();

    await owner.goto(`${baseUrl}/v2`);
    await owner.getByRole('button', { name: '待办', exact: true }).click();
    const card = owner.getByTestId('v2-adjustments').locator('article').filter({ hasText: 'P12合成押金方' });
    await card.getByRole('button', { name: '批准调整' }).click();
    await owner.getByRole('button', { name: '查账', exact: true }).click();
    const balance = owner.getByText(/往来余额 · 应收 45\.00 元/);
    assert.match(await balance.innerText(), /不含预付.*未核销预付/);
    await balance.click();
    await owner.getByText(/P12合成押金方.*未结 45\.00 元.*2027-12-01.*P12合成归还方/).waitFor();
  } finally {
    await owner.close();
    await finance.close();
  }
});

test('P1-3 Browser E2E: 财务上传工作簿、修正本行、并确认批次入账', async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('合成表');
  sheet.addRow(['日期','记账大类','品名','单位','数量','进货单价','成本']);
  sheet.addRow(['2026-01-01','小料','P13合成垫片','个',3,'0.433','1.31']);
  const p = await finCtx.newPage();
  try {
    await p.goto(`${baseUrl}/v2`);
    await p.getByRole('button', { name: '我的', exact: true }).click();
    await p.getByText('Excel 历史成本导入', { exact: true }).click();
    const panel = p.getByTestId('v2-excel-import');
    await panel.getByLabel('历史成本工作簿').setInputFiles({
      name: '合成导入.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: Buffer.from(await workbook.xlsx.writeBuffer()),
    });
    await panel.getByRole('button', { name: '预检文件' }).click();
    await panel.getByText(/IMP-04/).waitFor();
    assert.equal(await panel.getByRole('button', { name: '整批入账' }).isDisabled(), true);
    await panel.getByRole('button', { name: '修正第 2 行' }).click();
    await panel.getByLabel('成本', { exact: true }).fill('1.30');
    await panel.getByRole('button', { name: '保存本行' }).click();
    await panel.getByText(/P13合成垫片 · 可入账/).waitFor();
    p.once('dialog', (dialog) => dialog.accept());
    await panel.getByRole('button', { name: '整批入账' }).click();
    await panel.getByText('已入账 1 行。', { exact: true }).waitFor();
    const actual = await v2(finCtx, 'query', { projectId, metric: 'cost', item: 'P13合成垫片' });
    assert.equal(actual.body.totalCent, 130);
  } finally {
    await p.close();
  }
});

test('P2-1 Browser E2E: 仅超管看见模型配置，接口拒绝越权和非公网地址', async () => {
  const page = await adminCtx.newPage();
  try {
    await page.goto(`${baseUrl}/v2?screen=admin`);
    const panel = page.getByTestId('v2-model-config');
    await panel.getByText('大模型配置', { exact: true }).click();
    await panel.getByLabel('Base URL').waitFor();
    assert.equal(await panel.getByLabel('API Key').getAttribute('type'), 'password');
    assert.equal(await panel.getByLabel('超时（毫秒）').getAttribute('max'), '5000');
    assert.equal(await panel.getByRole('button', { name: '测试连接' }).isDisabled(), true);
    await panel.getByLabel('Base URL').fill('https://127.0.0.1/v1');
    await panel.getByLabel('模型名称').fill('synthetic');
    await panel.getByLabel('API Key').fill('synthetic-input-only');
    await panel.getByRole('button', { name: '保存模型配置' }).click();
    await panel.getByText('请输入可公开访问的 HTTPS Base URL。', { exact: true }).waitFor();
    const denied = await ownerCtx.request.get(`${baseUrl}/api/v2?resource=modelConfig`);
    assert.equal(denied.status(), 403);
    assert.equal((await v2(finCtx, 'testModelConfig', {})).status, 403);
    const resp = await adminCtx.request.get(`${baseUrl}/api/v2?resource=modelConfig`);
    assert.equal(resp.status(), 200);
    assert.equal(resp.headers()['cache-control'], 'no-store');
    assert.equal((await resp.json()).hasKey, false);
    await page.route('**/api/v2?resource=modelConfig', route => route.fulfill({json:{
      hasKey:true,enabled:true,providerType:'openai_compatible',endpoint:'https://models.example.com/v1',
      model:'synthetic',timeoutMs:5000,keyMask:'••••••••',keySource:'environment',
    }}));
    await page.reload();
    await panel.getByText('大模型配置', {exact:true}).click();
    let probes=0;
    await page.route('**/api/v2', async route => {
      if (route.request().postDataJSON()?.action!=='testModelConfig') return route.continue();
      probes++;
      return route.fulfill({json:{ok:false,httpStatus:401,latencyMs:37,reason:'HTTP_401_AUTH'}});
    });
    await panel.getByRole('button',{name:'测试连接'}).click({timeout:6000});
    await panel.getByText(/HTTP 401.*37 ms.*HTTP_401_AUTH/).waitFor({timeout:6000});
    assert.equal(probes,1);
  } finally { await page.close(); }
});

test('P2-2 Browser E2E: 普通记录一键建单提审，资金句子按角色分流', async () => {
  const site = await siteCtx.newPage();
  try {
    await site.goto(`${baseUrl}/v2?screen=2`);
    await site.getByLabel('原话证据').fill('买合成原子垫片3个共8元');
    await site.getByRole('button', { name: '从文字提取候选' }).click();
    await site.waitForFunction(() => document.querySelector('[aria-label="成本"]')?.value === '8.00');
    const requests = [];
    site.on('request', (q) => {
      const action = q.method() === 'POST' && q.url().endsWith('/api/v2') ? q.postDataJSON()?.action : null;
      if (['create','submit','createAndSubmit'].includes(action)) requests.push(action);
    });
    await site.getByRole('button', { name: '确认并提交审批' }).click();
    await site.waitForFunction(() => document.querySelector('[data-testid="v2-draft-status"]')?.textContent?.includes('待审批'));
    assert.deepEqual(requests, ['createAndSubmit']);
    const denied = await v2(siteCtx, 'extract', { projectId, text: '收到甲方工程款 800 元' });
    const allowed = await v2(finCtx, 'extract', { projectId, text: '支付履约保证金 800 元' });
    assert.equal(denied.body.permissionBlocked, true);
    assert.deepEqual(allowed.body.adjustment, { kind: 'counterparty_out', lotKind: 'bond_out' });
    const mixed = await v2(siteCtx, 'extract', { projectId, text: '买合成材料3个共8元，这单预付抵扣2元' });
    assert.equal(mixed.body.adjustment, undefined);
  } finally { await site.close(); }
});

test('P2-2 Browser E2E: 价格冲突与账户各确认一次，共四步完成提审', async () => {
  const page = await siteCtx.newPage();
  try {
    await page.goto(`${baseUrl}/v2?screen=2`);
    await page.getByLabel('原话证据').fill('买合成冲突弯头3个每个0.433元共1.31元，本次实付1元');
    await page.getByRole('button', { name: '从文字提取候选' }).click();
    await page.getByRole('button', { name: '按单价重算金额 1.30 元' }).waitFor({ timeout: 8000 });
    await page.getByRole('button', { name: '采用原话总价 1.31 元' }).click();
    await page.getByLabel('付款账户', { exact: true }).selectOption(String(accountId));
    await page.getByRole('button', { name: '确认并提交审批' }).click();
    await page.waitForFunction(() => document.querySelector('[data-testid="v2-draft-status"]')?.textContent?.includes('待审批'));
    assert.equal(await page.getByLabel('成本', { exact: true }).inputValue(), '1.31');
  } finally {
    await page.close();
  }
});

test('P2-2 Browser E2E: 老板唯一预付源待确认，现场提取不自动关联', async () => {
  const counterparty = '合成抵扣商';
  const payment = await v2(ownerCtx, 'requestAndApprove', {
    kind: 'prepay', projectId, accountId, amountCent: 1200, counterparty,
    payDate: new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }),
    reason: '测试预付来源', requestKey: 'synthetic-p22-prepay-browser',
  });
  assert.equal(payment.ok, true, JSON.stringify(payment.body));
  const sources = await ownerCtx.request.get(`${baseUrl}/api/v2?resource=prepaySources&projectId=${projectId}`);
  const match = (await sources.json()).sources.find((source) => source.counterparty === counterparty);
  assert.ok(match);
  const raw = `买合成抵扣板2张共8元，预付抵扣2元，供应商${counterparty}`;
  const site = await v2(siteCtx, 'extract', { projectId, text: raw });
  assert.equal(site.body.candidate.prepay.sourceCashLineId, null);
  assert.equal(site.body.prepaySources, undefined);
  const page = await ownerCtx.newPage();
  try {
    await page.goto(`${baseUrl}/v2?screen=2`);
    await page.getByLabel('原话证据').fill(raw);
    await page.getByRole('button', { name: '从文字提取候选' }).click();
    await page.getByText('已预选唯一可用预付款单，请核对后提交。', { exact: true }).waitFor({ timeout: 8000 });
    assert.equal(await page.getByLabel('选择预付款单', { exact: true }).inputValue(), String(match.cashLineId));
  } finally {
    await page.close();
  }
});

test('P2-2 财务可以提取资金登记，现场无法把备用金和押金填成采购', async () => {
  const page = await finCtx.newPage();
  try {
    await page.goto(`${baseUrl}/v2?screen=3`);
    const income = '2026年1月17号中行收到出资方-乙打来的7万备用金，项目经理-甲收的';
    await page.getByLabel('资金登记原话').fill(income);
    await page.getByRole('button', { name: '提取资金登记' }).click();
    await page.waitForFunction(() => document.querySelector('[aria-label="登记类型"]')?.value === 'income', null, { timeout: 6000 });
    for (const text of [income, '10月23号付了租房一个月押金1850块，退租能退回来']) {
      const denied = await v2(siteCtx, 'extract', { projectId, text });
      assert.equal(denied.body.permissionBlocked, true);
      assert.equal(denied.body.candidate, undefined);
    }
  } finally {
    await page.close();
  }
});

test('UAT R09 从明确零成本原话确认后可直接提审或仅保存', async () => {
  for (const [button, action, name] of [['确认并提交审批','createAndSubmit','合成拆除围挡'],['仅保存草稿','create','合成样品零件']]) {
    const page = await siteCtx.newPage();
    try {
      await page.goto(`${baseUrl}/v2?screen=2`);
      await page.getByLabel('原话证据').fill('买' + name + '1个0元');
      await page.getByRole('button',{ name:'从文字提取候选' }).click();
      await page.getByTestId('record-origin').filter({hasText:'基础规则'}).waitFor({timeout:6000});
      await page.getByText('记账大类、结算单价、作业部位与零成本确认',{exact:true}).click();
      const check = page.getByRole('checkbox',{name:/确认本行为零成本/});
      await check.check({timeout:5000});
      const posted = page.waitForResponse(r => r.url().endsWith('/api/v2') && r.request().method()==='POST'
        && r.request().postDataJSON()?.action===action,{timeout:6000});
      await page.getByRole('button',{ name:button }).click();
      const reply = await posted;
      const data = await reply.json();
      assert.equal(reply.ok(),true,JSON.stringify(data));
      assert.equal(data.candidate.costCent,0);
      assert.equal(data.candidate.isZeroMemo,true);
      assert.equal(data.status,action==='create'?'editing':'pending');
    } finally { await page.close(); }
  }
});

test('UAT 指定不存在的账户不返回金额，澄清和失败后可连续提问', async () => {
  const page=await finCtx.newPage();
  try {
    await page.goto(`${baseUrl}/v2?screen=5`);
    const input=page.getByLabel('查账问题');
    const ask=page.getByRole('button',{name:'提问查账'});
    const card=page.getByTestId('v2-query-answer').first();
    for (const [text,expected] of [['查一下微信账户余额','当前项目未找到『微信』账户'],['10月花了多少钱','日期范围不明确'],['2025年10月花了多少钱','请核对查询条件']]) {
      await input.fill(text);
      await ask.click();
      await card.getByText(expected,{exact:false}).first().waitFor({timeout:6000});
      assert.equal(await input.isEnabled(),true);
      if (text.includes('微信')) assert.doesNotMatch(await card.innerText(),/\d+\.\d{2} 元/);
    }
    await page.route('**/api/v2',route=>route.fulfill({status:500,json:{error:'INTERNAL'}}),{times:1});
    await input.fill('查询费用');
    await ask.click();
    await page.getByTestId('v2-error').waitFor({timeout:6000});
    assert.equal(await ask.isEnabled(),true);
  } finally { await page.close(); }
});

test('UAT 列表优先展示万分元单价，旧分值和未知保留', async () => {
  const page=await finCtx.newPage();
  try {
    await page.route('**/api/v2**',async route=>{
      const response=await route.fetch();
      const reply=await response.json();
      if (!Array.isArray(reply.items)) return route.fulfill({response});
      const items=[201984,4330,null,null].map((buyUnitMilli,i)=>({
        businessNo:'UAT-price-'+i, item:'单价样本'+i, quantity:'1',unit:'件',costCent:100,
        buyUnitMilli,buyUnitCent:i===2?123:null,projectId,
      }));
      await route.fulfill({response,json:{...reply,items}});
    });
    await page.goto(`${baseUrl}/v2?screen=5`);
    for (const [i,label] of ['20.1984 元','0.4330 元','1.23 元','未知'].entries()) {
      const row=page.locator('.shark-line-row').filter({hasText:'单价样本'+i});
      await row.waitFor({timeout:6000});
      assert.ok((await row.textContent()).includes('进货单价 '+label));
    }
  } finally { await page.close(); }
});

test('08 R02 未归属备注显式确认后按原动作保存或提审，页脚展示实际构建号', async () => {
  const { readFileSync } = await import('node:fs');
  const build = readFileSync(ROOT + '/.next/BUILD_ID', 'utf8').trim();
  for (const [button, action, suffix] of [['确认并提交审批','createAndSubmit','提交'],['仅保存草稿','create','保存']]) {
    const page = await siteCtx.newPage();
    try {
      await page.goto(baseUrl + '/v2?screen=2');
      assert.equal(await page.getByTestId('build-id').innerText({ timeout: 6000 }), 'BUILD_ID ' + build);
      await page.route('**/api/v2', async route => {
        if (route.request().postDataJSON()?.action !== 'extract') return route.continue();
        const response = await route.fetch();
        const data = await response.json();
        await route.fulfill({ response, json: { ...data, unassigned: ['合成备注'],
          question: { field: 'items', text: '存在未归属的原话片段，请核对明细。' } } });
      });
      await page.getByLabel('原话证据').fill('买合成' + suffix + '管件1个12元');
      await page.getByRole('button', { name: '从文字提取候选' }).click();
      await page.getByTestId('record-origin').waitFor({ timeout: 6000 });
      await page.getByRole('button', { name: button }).click();
      await page.getByTestId('fragment-warning').waitFor({ timeout: 4000 });
      const posted = page.waitForResponse(r => r.url().endsWith('/api/v2') && r.request().postDataJSON()?.action === action,
        { timeout: 6000 });
      await page.getByRole('button', { name: '忽略未归属备注继续' + suffix }).click({ timeout: 4000 });
      const reply = await posted;
      const data = await reply.json();
      assert.equal(reply.ok(), true, JSON.stringify(data));
      assert.equal(data.status, action === 'create' ? 'editing' : 'pending');
    } finally { await page.close(); }
  }
});

test('08 资金登记展示基础规则来源和招标保证金分类', async () => {
  const page = await ownerCtx.newPage();
  try {
    await page.goto(baseUrl + '/v2?screen=2');
    await page.getByLabel('原话证据').fill('缴纳招标保证金500元');
    await page.getByRole('button', { name: '从文字提取候选' }).click();
    await page.getByTestId('adjustment-origin').filter({ hasText: '基础规则' }).waitFor({ timeout: 6000 });
    assert.equal(await page.getByLabel('登记类型').inputValue(), 'counterparty_out');
    assert.equal(await page.locator('option[value="bond_out"]:checked').count(), 1);
  } finally { await page.close(); }
});

test('UX P0 移动端触控、导航保留、B03 仅命中已有规格', async () => {
  const candidate = { projectId, businessDate: '2026-01-27', item: '接线铝管', spec: '185型', quantity: '1', unit: '件',
    buyUnitCent: null, costCent: 800, paidCent: null, supplier: null, recipient: null, settlementReferenceCent: null,
    accountId: null, oldDebt: null, prepay: null };
  const draft = await v2(siteCtx, 'createAndSubmit', { kind: 'purchase', sourceText: null, candidate, requestKey: crypto.randomUUID() });
  assert.ok(draft.ok, JSON.stringify(draft.body));
  const mine = await siteCtx.request.get(baseUrl + '/api/v2?resource=myDrafts&projectId=' + projectId);
  const waiting = (await mine.json()).drafts.find(row => row.draftId === draft.body.draftId);
  assert.deepEqual([waiting.status, waiting.item, waiting.businessDate], ['pending', candidate.item, candidate.businessDate]);
  const approved = await v2(finCtx, 'decide', { draftId: draft.body.draftId, expectedRevision: draft.body.revision,
    approved: true, note: null, requestKey: crypto.randomUUID() });
  assert.ok(approved.ok, JSON.stringify(approved.body));
  const page = await ownerCtx.newPage();
  page.setDefaultTimeout(6000);
  try {
    await page.goto(baseUrl + '/v2?screen=2');
    const dock = page.getByTestId('bottomnav');
    const go = name => dock.getByRole('button', { name, exact: true }).click();
    const primary = page.getByRole('button', { name: '确认并提交审批' });
    await primary.waitFor();
    for (const width of [360, 390]) {
      await page.setViewportSize({ width, height: 800 });
      await primary.evaluate(el => el.scrollIntoView({ block: 'center' }));
      const a = await primary.boundingBox();
      const b = await page.getByRole('button', { name: '仅保存草稿' }).boundingBox();
      assert.ok(a.height >= 52 && b.height >= 48 && b.y - (a.y + a.height) >= 16);
      assert.ok(b.y + b.height <= (await dock.boundingBox()).y);
      assert.equal(await page.locator('.v2-submit-bar').evaluate(el => getComputedStyle(el).position), 'static');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.equal(await dock.locator('[aria-current=page]').count(), 1);
      assert.equal(await page.locator('.record-circle').evaluate(el => el.offsetHeight), 56);
      await go('查账');
      await page.route('**/api/v2', async route => {
        const body = route.request().postDataJSON();
        if (body.action !== 'queryText') return route.continue();
        const intent = { projectId, intentType: 'items', basis: 'cost', metric: 'lineList', limit: null, groupBy: 'none',
          period: { kind: 'all', dateFrom: null, dateTo: null, relativePreset: 'none' }, sort: { by: null, order: null },
          filters: { itemKeyword: width === 360 ? '接线铝管185/95' : '接线铝管185、95', category: null, recipient: null,
            docKind: null, businessNo: null, supplier: null, spec: null } };
        await route.fulfill({ json: { intent, status: 'confirmRequired', parseSource: 'l1_llm', question: '核对规格' } });
      });
      await page.getByLabel('查账问题').fill('接线铝管 185 型和 95 型');
      await page.getByRole('button', { name: '提问查账' }).click();
      const card = page.getByTestId('v2-query-answer').first();
      await card.getByRole('button', { name: '确认查询' }).click();
      await card.getByText('仅查到 185 型记录，95 型无记录').waitFor();
      assert.equal(await page.getByLabel('查账问题').inputValue(), '接线铝管 185 型和 95 型');
      await page.getByLabel('清空原句').click();
      assert.equal(await page.getByLabel('查账问题').inputValue(), '');
      await go('待办');
      await page.getByRole('button', { name: '④ 回执' }).click();
      await page.locator('.picker-row').filter({ hasText: '接线铝管' }).first().click();
      await page.getByTestId('v2-receipt').getByText(/接线铝管/).waitFor();
      await go('我的');
      await go('查账');
      await card.getByText('仅查到 185 型记录，95 型无记录').waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.unroute('**/api/v2');
      await go('记账 +');
    }
  } finally { await page.close(); }
});
