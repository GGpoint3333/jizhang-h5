import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import bin from '@sparticuz/chromium';
import { assertLedgerInvariants, captureLedgerSnapshot, recordAcceptanceSqlDiff } from '../scripts/lib/invariants.mjs';

const ROOT = process.cwd();
const SCREENSHOT_DIR = process.env.G1_SCREENSHOT_DIR || join(tmpdir(), 'jizhang-m4-screenshots');
mkdirSync(SCREENSHOT_DIR, { recursive: true });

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
const port = 3624;
const baseUrl = `http://127.0.0.1:${port}`;

let adminCtx;
let ownerCtx;
let finCtx;
let mgrCtx;
let siteCtx;
let empCtx;
let revocableCtx;
let pA;
let pB;
let acc;
let siteUserId;
let empUserId;
let revUserId;
let seededEventId;
let seededDraftId;
let seededDocNo;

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

const shot = async (page, name) => {
  const path = join(SCREENSHOT_DIR, `${name}.png`);
  await page.screenshot({ path, fullPage: false });
  assert.ok(existsSync(path), `Screenshot missing: ${path}`);
};

before(async () => {
  if (!hasBuild) {
    execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit' });
  }
  workDir = mkdtempSync(join(tmpdir(), 'jizhang-m4-'));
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
  mgrCtx = await newCtx();
  siteCtx = await newCtx();
  empCtx = await newCtx();
  revocableCtx = await newCtx();

  const pw = 'M4-Audit-Pass-123';
  assert.ok((await apiPost(adminCtx, '/api/auth', { action: 'bootstrap', loginSubject: 'm4-admin', password: pw, displayName: 'M4超管' })).ok);
  pA = (await v2(adminCtx, 'createProject', { code: 'M4A', name: 'A区工程项目' })).body.projectId;
  pB = (await v2(adminCtx, 'createProject', { code: 'M4B', name: 'B区工程项目' })).body.projectId;
  acc = (await v2(adminCtx, 'createAccount', { code: 'M4CASH', name: 'M4现金账户', kind: 'company' })).body.accountId;
  await v2(adminCtx, 'linkAccount', { projectId: pA, accountId: acc });
  await v2(adminCtx, 'linkAccount', { projectId: pB, accountId: acc });

  for (const [ctx, subj, role, userRole, grants] of [
    [ownerCtx, 'm4-owner', 'owner', 'owner', [pA, pB]],
    [finCtx, 'm4-fin', 'finance', 'finance', [pA, pB]],
    [mgrCtx, 'm4-mgr', 'manager', 'material', [pA, pB]],
    [siteCtx, 'm4-site', 'site', 'material', [pA, pB]],
    [empCtx, 'm4-emp', 'employee', 'material', [pA]],
    [revocableCtx, 'm4-rev', 'site', 'material', [pA]],
  ]) {
    const u = await v2(adminCtx, 'createUser', { loginSubject: subj, password: pw, displayName: subj, role: userRole });
    assert.ok(u.ok);
    if (subj === 'm4-site') siteUserId = u.body.userId;
    if (subj === 'm4-emp') empUserId = u.body.userId;
    if (subj === 'm4-rev') revUserId = u.body.userId;
    for (const pid of grants) {
      await v2(adminCtx, 'grant', { userId: u.body.userId, projectId: pid, role });
    }
    assert.ok((await apiPost(ctx, '/api/auth', { action: 'login', loginSubject: subj, password: pw })).ok);
  }

  // Seed one approved purchase in pA for queries, oldDebt selection, and receipts
  const cr = await v2(siteCtx, 'create', {
    kind: 'purchase',
    sourceText: '买电表1块65元，另买胶带2卷10元',
    candidate: {
      projectId: pA, businessDate: '2026-12-08', item: '电表', spec: 'DDS1', quantity: '1', unit: '块',
      buyUnitCent: null, costCent: 7500, paidCent: 2000, supplier: '合成供应商C', recipient: '李工',
      settlementReferenceCent: 8000, accountId: acc, oldDebt: null, prepay: null,
      items: [
        { item: '电表', spec: 'DDS1', quantity: '1', unit: '块', buyUnitCent: null, costCent: 6500, settlementReferenceCent: 8000, recipient: '李工' },
        { item: '胶带', spec: null, quantity: '2', unit: '卷', buyUnitCent: null, costCent: 1000, settlementReferenceCent: null, recipient: '李工' },
      ],
    },
  });
  assert.equal(cr.status, 201);
  seededDraftId = cr.body.draftId;
  const sb = await v2(siteCtx, 'submit', { draftId: seededDraftId, expectedRevision: 1, requestKey: 'm4-seed-sub-1' });
  const dc = await v2(finCtx, 'decide', { draftId: seededDraftId, expectedRevision: sb.body.revision, requestKey: 'm4-seed-dec-1', approved: true, note: null });
  assert.equal(dc.status, 200);
  seededEventId = dc.body.receipts[0].eventId;
  seededDocNo = dc.body.businessNo;
});

after(async () => {
  await browser?.close();
  if (server) {
    server.kill();
    await new Promise((r) => server.once('exit', r));
  }
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

test('M01: ctxToken pure helpers & API echo', async () => {
  const mod = await import('../lib/v2-context.mjs');
  const t1 = mod.buildCtxToken({ userId: 1, sessionId: 's1', projectId: 10, seq: 1 });
  const t2 = mod.buildCtxToken({ userId: 1, sessionId: 's1', projectId: 10, seq: 2 });
  assert.notEqual(t1, t2);
  assert.equal(mod.shouldAcceptCtxResponse(t1, t1), true);
  assert.equal(mod.shouldAcceptCtxResponse(t1, t2), false);

  const ex = await v2(siteCtx, 'extract', { text: '买电表1块65元', projectId: pA, today: '2026-12-10', ctxToken: t1 });
  assert.equal(ex.status, 200);
  assert.equal(ex.body.ctxToken, t1);
});

test('M16 / Q-D13: 默认全项目累计标明期间、成本现金双指标、追问上下文与不泄露存在性', async () => {
  const conv = crypto.randomUUID();
  // No date -> 全项目累计 + both cost & cash
  const q1 = await v2(finCtx, 'queryText', { projectId: pA, conversationId: conv, text: '这个项目花了多少钱' });
  assert.equal(q1.status, 200);
  assert.equal(q1.body.metric, 'costAndCash');
  assert.equal(q1.body.periodLabel, '全项目累计');
  assert.equal(q1.body.status, 'confirmRequired');
  assert.equal(q1.body.costCent, undefined);
  const confirmed = await v2(finCtx, 'queryConfirm', { projectId: pA, conversationId: conv, intent: q1.body.intent });
  assert.equal(confirmed.body.costCent, 7500);
  assert.equal(confirmed.body.cashOutflowCent, 2000);

  // Ask 电表 成本 -> follow-up 那结算价呢？ inherits item 电表
  const q2 = await v2(finCtx, 'queryText', { projectId: pA, conversationId: conv, text: '电表成本多少' });
  assert.equal(q2.status, 200);
  assert.equal(q2.body.item, '电表');
  assert.equal(q2.body.status, 'confirmRequired');
  const accepted = await v2(finCtx, 'queryConfirm', { projectId: pA, conversationId: conv, intent: q2.body.intent });
  assert.equal(accepted.body.status, 'ok');
  const q3 = await v2(finCtx, 'queryText', { projectId: pA, conversationId: conv, text: '那结算价呢' });
  assert.equal(q3.status, 200);
  assert.equal(q3.body.item, '电表');
  assert.equal(q3.body.metric, 'settleUnit');

  // Switch item -> context switches cleanly; missing item & unauthorized item share same 'missing' shape
  const qMiss = await v2(finCtx, 'queryText', { projectId: pA, conversationId: conv, text: '不存在物料成本' });
  assert.equal(qMiss.status, 200);
  assert.equal(qMiss.body.status, 'missing');

  // Employee cannot probe whether '电表' (owned by siteCtx) exists via settleUnit -> returns same missing or non-leaking 403 before item query
  const empProbeExist = await v2(empCtx, 'queryText', { projectId: pA, conversationId: conv, text: '电表的成本' });
  const empProbeFake = await v2(empCtx, 'queryText', { projectId: pA, conversationId: conv, text: '假材料成本' });
  assert.equal(empProbeExist.status, 200);
  assert.equal(empProbeFake.status, 200);
  assert.equal(empProbeExist.body.status, 'missing');
  assert.equal(empProbeFake.body.status, 'missing');
  assert.deepEqual(Object.keys(empProbeExist.body).sort(), Object.keys(empProbeFake.body).sort());
});

test('A01 Browser E2E: A->B 与 A->B->A 迟到响应拦截（3s delay）+ 500x881 首屏可见性 boundingBox', async () => {
  const dbBeforeA01 = new DatabaseSync(dbFile, { readOnly: true });
  const snapBeforeA01 = captureLedgerSnapshot(dbBeforeA01);
  dbBeforeA01.close();

  const page = await siteCtx.newPage();
  let delayA = true;
  await page.route('**/api/v2', async (route) => {
    const req = route.request();
    if (req.method() === 'POST') {
      const data = req.postDataJSON();
      if (data?.action === 'extract' && Number(data?.input?.projectId) === pA && delayA) {
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    await route.continue().catch(() => {});
  });

  await page.goto(`${baseUrl}/v2?screen=2`);
  await page.locator('[data-testid="v2-project"]').selectOption(String(pA));
  await page.getByLabel('原话证据').fill('买电表1块65元');
  await page.getByRole('button', { name: '从文字提取候选' }).click();

  // Immediately switch A -> B -> A while delayed A#1 response is still in flight
  await page.locator('[data-testid="v2-project"]').selectOption(String(pB));
  await page.locator('[data-testid="v2-project"]').selectOption(String(pA));
  delayA = false;
  await page.getByLabel('原话证据').fill('一块水表88元');
  await page.getByRole('button', { name: '从文字提取候选' }).click();

  await page.waitForFunction(() => document.querySelector('[aria-label="品名"]')?.value === '水表');
  // Wait long enough for stale delayed A#1 ("电表" / 65.00) response to arrive; it must be discarded!
  await page.waitForTimeout(1800);
  assert.equal(await page.getByLabel('品名').inputValue(), '水表');
  assert.equal(await page.getByLabel('成本').inputValue(), '88.00');

  // Verify 500x881 visibility & boundingBox on Screen 2 focus view
  await page.getByRole('button', { name: '记账 +', exact: true }).click();
  for (const loc of [
    page.locator('[data-testid="v2-active-project-name"]'),
    page.getByLabel('成本'),
    page.getByRole('button', { name: '仅保存草稿' }),
  ]) {
    await loc.evaluate(el => el.scrollIntoView({ block: 'center' }));
    const box = await loc.boundingBox();
    assert.ok(box && box.width > 0 && box.height > 0, 'Element must have non-zero boundingBox');
    assert.ok(box.y >= 0 && box.y + box.height <= 881, `Element exceeds 881px viewport height: ${JSON.stringify(box)}`);
  }

  await page.close();
  const dbAfterA01 = new DatabaseSync(dbFile, { readOnly: true });
  await recordAcceptanceSqlDiff('A01', snapBeforeA01, captureLedgerSnapshot(dbAfterA01));
  dbAfterA01.close();
});

test('A08 + M17 + M20 Browser E2E: 双标签 409 版本冲突二选一 + Dexie 已放弃找回 + 断网本地队列重放 + 审批截断查回同一业务号', async () => {
  const dbBeforeA08 = new DatabaseSync(dbFile, { readOnly: true });
  const snapBeforeA08 = captureLedgerSnapshot(dbBeforeA08);
  dbBeforeA08.close();

  // 1) Two tabs open the same editing draft
  const draftRes = await v2(siteCtx, 'create', {
    kind: 'purchase',
    sourceText: '买电表1块65元',
    candidate: {
      projectId: pA, businessDate: '2026-12-10', item: '电表', spec: 'T1', quantity: '1', unit: '块',
      buyUnitCent: null, costCent: 6500, paidCent: null, supplier: null, recipient: '甲',
      settlementReferenceCent: null, accountId: null, oldDebt: null, prepay: null,
    },
  });
  const dId = draftRes.body.draftId;

  const tab1 = await siteCtx.newPage();
  const tab2 = await siteCtx.newPage();
  for (const t of [tab1, tab2]) {
    await t.goto(`${baseUrl}/v2`);
    await t.getByRole('button', { name: '记账 +', exact: true }).click();
    await t.getByRole('button', { name: '打开我的草稿' }).click();
    await t.getByRole('button', { name: new RegExp(`#${dId}\\b`) }).click();
    await t.locator('[data-testid="v2-draft-status"]').waitFor();
  }

  // Tab1 saves first -> rev 2
  await tab1.getByLabel('签收人').fill('先保存甲');
  await tab1.getByRole('button', { name: '保存本页修改' }).click();
  await tab1.waitForFunction(() => document.querySelector('[data-testid="v2-draft-status"]')?.textContent?.includes('第 2 版'));

  // Tab2 modifies & saves stale rev 1 -> 409 conflict panel appears, choose server, local kept in Dexie abandoned, then recover!
  await tab2.getByLabel('签收人').fill('冲突本地乙');
  await tab2.getByRole('button', { name: '保存本页修改' }).click();
  await tab2.locator('[data-testid="v2-conflict"]').waitFor();
  await shot(tab2, 'screen2-version-conflict');
  await tab2.getByRole('button', { name: '采用服务端版本' }).click();
  assert.equal(await tab2.getByLabel('签收人').inputValue(), '先保存甲');

  // Verify abandoned local version in Dexie can be recovered!
  await tab2.locator('[data-testid="v2-abandoned"]').waitFor();
  await tab2.getByRole('button', { name: /找回此版本/ }).first().click();
  assert.equal(await tab2.getByLabel('签收人').inputValue(), '冲突本地乙');
  await tab1.close();

  // 2) Offline / network failure queued in Dexie outbox, persists across reload, replays cleanly!
  await tab2.route('**/api/v2', (route) => {
    if (route.request().method() === 'POST') return route.abort('failed');
    return route.continue();
  });
  await tab2.getByLabel('签收人').fill('断网保留丙');
  await tab2.getByRole('button', { name: '保存本页修改' }).click();
  await tab2.locator('[data-testid="v2-outbox"]').waitFor();
  await shot(tab2, 'screen2-save-failed-offline');

  // Reload page -> local buffered & queued outbox persists via Dexie!
  await tab2.unroute('**/api/v2');
  await tab2.reload();
  await tab2.getByRole('button', { name: '记账 +', exact: true }).click();
  await tab2.locator('[data-testid="v2-outbox"]').waitFor();
  await tab2.getByRole('button', { name: '立即重发离线队列' }).click();
  await tab2.waitForFunction(() => !document.querySelector('[data-testid="v2-outbox"]'));
  assert.equal(await tab2.getByLabel('签收人').inputValue(), '断网保留丙');

  // Submit from tab2
  await tab2.getByRole('button', { name: '提交财务审批' }).click();
  await tab2.waitForFunction(() => document.querySelector('[data-testid="v2-draft-status"]')?.textContent?.includes('待审批'));
  await tab2.close();

  // 3) Finance approves via UI with response aborted mid-flight -> retry/lookup receipt by requestKey -> exact same businessNo & 1 ledger post!
  const dbBefore = new DatabaseSync(dbFile, { readOnly: true });
  const eventsBefore = dbBefore.prepare("SELECT count(*) c FROM ledger_event WHERE state='posted'").get().c;
  dbBefore.close();

  const finPg = await finCtx.newPage();
  await finPg.goto(`${baseUrl}/v2`);
  await finPg.getByRole('button', { name: '待办', exact: true }).click();
  await finPg.getByRole('button', { name: '刷新待办' }).click();
  const card = finPg.locator('[data-testid="v2-pending"] article').filter({ hasText: `#${dId}` });
  await card.waitFor();

  let abortDecideOnce = true;
  await finPg.route('**/api/v2', async (route) => {
    const req = route.request();
    if (req.method() === 'POST' && abortDecideOnce) {
      const body = req.postDataJSON();
      if (body?.action === 'decide') {
        abortDecideOnce = false;
        // Let server commit decide, then abort delivering HTTP response to client!
        const resp = await route.fetch();
        await resp.body();
        return route.abort('failed');
      }
    }
    return route.continue();
  });

  await card.getByRole('button', { name: '审批过账' }).click();
  await finPg.locator('[data-testid="v2-lost-receipt"]').waitFor();
  await shot(finPg, 'screen3-response-lost');

  await finPg.unroute('**/api/v2');
  await finPg.getByRole('button', { name: '按原请求标识查回' }).click();
  await finPg.locator('[data-testid="v2-receipt"]').waitFor();
  const bizNoMatch = (await finPg.locator('[data-testid="v2-receipt"]').innerText()).match(/业务号：\s*(B[0-9A-Z]+)/);
  assert.ok(bizNoMatch, 'Receipt must display businessNo');
  await shot(finPg, 'screen4-receipt-recovered');

  // Also test GET /api/v2?resource=receipt isolation (other user gets 404)
  const reqKey = (await finPg.locator('[data-testid="v2-receipt-reqkey"]').innerText()).trim();
  const finRec = await apiGet(finCtx, `/api/v2?resource=receipt&requestKey=${encodeURIComponent(reqKey)}`);
  assert.equal(finRec.status, 200);
  assert.equal(finRec.body.businessNo, bizNoMatch[1]);
  const siteRec = await apiGet(siteCtx, `/api/v2?resource=receipt&requestKey=${encodeURIComponent(reqKey)}`);
  assert.equal(siteRec.status, 404);
  await finPg.close();

  const dbAfter = new DatabaseSync(dbFile, { readOnly: true });
  const eventsAfter = dbAfter.prepare("SELECT count(*) c FROM ledger_event WHERE state='posted'").get().c;
  assert.equal(eventsAfter - eventsBefore, 1, 'Approval posted exactly once despite aborted response + retry');
  assertLedgerInvariants(dbAfter);
  await recordAcceptanceSqlDiff('A08', snapBeforeA08, captureLedgerSnapshot(dbAfter));
  dbAfter.close();
});

test('A06 + G1 全 5 屏 × 7 态 (24+ 格) Playwright 校验与 500x881 截图证据包', async () => {
  // ---- Screen 1: Entry / Project Selection ----
  const s1Page = await empCtx.newPage();
  // Hold /api/v2?resource=projects briefly to capture Loading state (disabled buttons mounted in DOM)
  let releaseProjects;
  const projectsGate = new Promise((r) => { releaseProjects = r; });
  await s1Page.route('**/api/v2?resource=projects', async (route) => {
    await projectsGate;
    await route.continue().catch(() => {});
  });
  await s1Page.goto(`${baseUrl}/v2`);
  await s1Page.getByRole('button', { name: '查账', exact: true }).click();
  const s1LoadingBtn = s1Page.getByRole('button', { name: '同步', exact: true });
  await s1LoadingBtn.waitFor({ state: 'visible' });
  assert.equal(await s1LoadingBtn.isDisabled(), true);
  await shot(s1Page, 'screen1-loading');
  releaseProjects();
  await s1Page.unroute('**/api/v2?resource=projects');
  await s1Page.locator('[data-testid="v2-project"]').waitFor();

  // Screen 1 Empty: user with 0 authorized projects
  await s1Page.route('**/api/v2?resource=projects', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ projects: [] }) })
  );
  await s1Page.reload();
  await s1Page.getByRole('button', { name: '查账', exact: true }).click();
  await s1Page.locator('[data-testid="v2-no-projects"]').waitFor();
  await shot(s1Page, 'screen1-empty');
  await s1Page.unroute('**/api/v2?resource=projects');

  // Screen 1 Clarify: authorized multi-project user names another project B while in A (ADV-3 keeps unauthorized projects hidden)
  await s1Page.close();
  const s1ClarifyPg = await siteCtx.newPage();
  await s1ClarifyPg.goto(`${baseUrl}/v2`);
  await s1ClarifyPg.getByRole('button', { name: '查账', exact: true }).click();
  await s1ClarifyPg.getByLabel('查账问题').fill('B区工程项目花了多少钱');
  await s1ClarifyPg.getByRole('button', { name: '提问查账' }).click();
  await s1ClarifyPg.locator('[data-testid="v2-query-answer"]').waitFor();
  await shot(s1ClarifyPg, 'screen1-clarify');
  await s1ClarifyPg.close();

  const entry = await finCtx.newPage();
  await entry.goto(`${baseUrl}/v2`);
  await entry.getByRole('button', { name: '查账', exact: true }).click();
  for (const width of [360, 390]) {
    await entry.setViewportSize({ width, height: 820 });
    await entry.getByLabel('查账问题').fill('电表花了多少钱');
    await entry.getByRole('button', { name: '提问查账' }).click();
    const card = entry.getByTestId('v2-query-answer').first();
    await card.getByText(/未按物料分摊/).waitFor();
    await card.getByText('修改更多条件').click();
    await card.getByLabel('规格').fill('无匹配规格');
    await card.getByRole('button', { name: '确认查询' }).click();
    await card.getByText('当前条件下未查到相关记录').waitFor();
    assert.equal(await entry.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.equal(await card.evaluate(el => el.scrollWidth <= el.clientWidth), true);
  }
  // Only stub transport here. The separate evaluator exercises the SQLite-backed query service.
  const marker = '长规格'.repeat(32);
  const total = { costCent: 12345, settlementCent: 20000, diffCent: 7655 };
  const samples = {
    items: { rows: [{ item: marker, businessNo: 'sample', costCent: 12345 }] },
    aggregate: { summary: total, recordCount: 1, groups: [{ ...total, key: 'key', label: marker, count: 1 }] },
    rank: { rows: [{ ...total, rank: 1, count: 1, label: marker }] },
    reconcile: { checkedCount: 1, issueCount: 1, issues: [{ item: marker, statedCent: 12345, computedCent: 10000 }] },
    cashSummary: { periodFlow: { cashInflowCent: 12345, cashOutflowCent: 0, periodNetCashCent: 12345 },
      closingBalances: { accounts: [{ accountId: 1, accountName: marker, balanceCent: 12345 }], lots: [] } },
  };
  for (const width of [360, 390]) {
    await entry.setViewportSize({ width, height: 820 });
    for (const [intentType, sample] of Object.entries(samples)) {
      const question = intentType + '-' + width;
      await entry.route('**/api/v2', async route => {
        const { action } = route.request().postDataJSON();
        if (action !== 'queryText') return route.continue();
        const intent = { intentType, filters: { itemKeyword: marker }, sort: {}, period: {}, metric: 'lineList' };
        return route.fulfill({ json: { ...sample, queryId: crypto.randomUUID(), status: 'ok', intent } });
      });
      await entry.getByLabel('查账问题').fill(question);
      await entry.getByRole('button', { name: '提问查账' }).click();
      const card = entry.getByTestId('v2-query-answer').first();
      await card.getByText('问：' + question, { exact: true }).waitFor();
      await card.locator('p').filter({ hasText: marker }).first().waitFor();
      const fits = () => card.evaluate(el => document.documentElement.scrollWidth <= innerWidth &&
        [el, ...el.querySelectorAll('p,summary,label,button')].every(node =>
          !node.clientWidth || (node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight + 1)));
      assert.ok(await fits(), question);
      await card.locator('summary').first().click();
      await card.getByRole('button', { name: '确认查询' }).waitFor();
      assert.ok(await fits(), question + ' 核对条');
      await entry.unroute('**/api/v2');
    }
  }
  await entry.close();

  // Screen 1 Denied: live revoke mid-session (A06) -> refresh / query returns 403 revoked state
  const revPg = await revocableCtx.newPage();
  await revPg.goto(`${baseUrl}/v2`);
  await revPg.getByRole('button', { name: '查账', exact: true }).click();
  await v2(adminCtx, 'revoke', { userId: revUserId, projectId: pA });
  await revPg.getByRole('button', { name: '同步', exact: true }).click();
  await revPg.locator('[data-testid="v2-error"]').waitFor();
  assert.match(await revPg.locator('[data-testid="v2-error"]').innerText(), /权限|撤|DENIED/);
  await shot(revPg, 'screen1-denied-revoked');
  await revPg.close();

  // ---- Screen 2: Drafts (remaining states: loading, empty extract, clarify, returned, denied) ----
  const s2Pg = await siteCtx.newPage();
  await s2Pg.goto(`${baseUrl}/v2`);
  await s2Pg.getByRole('button', { name: '记账 +', exact: true }).click();

  // Empty extract
  await s2Pg.getByLabel('原话证据').fill('今天天气不错');
  await s2Pg.getByRole('button', { name: '从文字提取候选' }).click();
  await s2Pg.locator('[data-testid="v2-question"]').waitFor();
  await shot(s2Pg, 'screen2-empty-extract');

  // Clarify multi-line
  await s2Pg.getByLabel('原话证据').fill('买电表1块65元，另买胶带2卷10元');
  await s2Pg.getByRole('button', { name: '从文字提取候选' }).click();
  await s2Pg.locator('[data-testid="v2-items"]').waitFor();
  await shot(s2Pg, 'screen2-clarify');

  // Loading on extract
  await s2Pg.route('**/api/v2', async (route) => {
    const req = route.request();
    if (req.method() === 'POST' && req.postDataJSON()?.action === 'extract') {
      await new Promise((r) => setTimeout(r, 800));
    }
    await route.continue().catch(() => {});
  });
  await s2Pg.getByRole('button', { name: '从文字提取候选' }).click();
  await shot(s2Pg, 'screen2-loading');
  await s2Pg.unroute('**/api/v2');

  // T-FIX-3 Screen 2 Denied: employee attempts to open non-owned draft (site's seededDraftId) -> real 403 DENIED
  const empS2 = await empCtx.newPage();
  await empS2.goto(`${baseUrl}/v2?draftId=${seededDraftId}`);
  await empS2.getByRole('button', { name: '记账 +', exact: true }).click();
  await empS2.locator('[data-testid="v2-error"]').filter({ hasText: '无权' }).waitFor();
  await shot(empS2, 'screen2-denied');
  await empS2.close();

  // Screen 2 Returned: create -> submit -> return with reason -> reopen on Screen 2
  const rD = await v2(siteCtx, 'create', {
    kind: 'purchase', sourceText: null,
    candidate: {
      projectId: pA, businessDate: '2026-12-09', item: '待退回阀门', quantity: '1', unit: '个',
      buyUnitCent: null, costCent: 2200, paidCent: null, supplier: null, recipient: null,
      settlementReferenceCent: null, accountId: null, oldDebt: null, prepay: null,
    },
  });
  const rS = await v2(siteCtx, 'submit', { draftId: rD.body.draftId, expectedRevision: 1, requestKey: 'g1-ret-sub-1' });
  await v2(finCtx, 'decide', { draftId: rD.body.draftId, expectedRevision: rS.body.revision, requestKey: 'g1-ret-dec-1', approved: false, note: '请补充供应商' });
  await s2Pg.getByRole('button', { name: '打开我的草稿' }).click();
  await s2Pg.getByRole('button', { name: new RegExp(`#${rD.body.draftId}\\b`) }).click();
  await s2Pg.locator('[data-testid="v2-return-reason"]').waitFor();
  await shot(s2Pg, 'screen2-returned');
  await s2Pg.close();

  // ---- Screen 3: Pending Approval & Adjustments ----
  const finS3 = await finCtx.newPage();
  await finS3.goto(`${baseUrl}/v2`);
  await finS3.getByRole('button', { name: '待办', exact: true }).click();

  // Empty pending
  await finS3.getByRole('button', { name: '刷新待办' }).click();
  await finS3.locator('[data-testid="v2-pending-empty"]').waitFor();
  await shot(finS3, 'screen3-empty');

  // T-FIX-3 Finance adjustment denied state: register prepay, refresh async list, wait for item card + readonly banner in viewport
  await v2(finCtx, 'registerPayment', {
    kind: 'prepay', projectId: pA, amountCent: 10000, accountId: acc, payDate: '2026-12-10',
    reason: 'G1财务只读限制展示', requestKey: 'g1-adj-deny-1',
  });
  await finS3.getByRole('button', { name: '刷新待办' }).click();
  const adjCard = finS3.locator('[data-testid="v2-adjustments"] article').filter({ hasText: 'G1财务只读限制展示' });
  await adjCard.waitFor();
  await finS3.locator('[data-testid="v2-adj-finance-readonly"]').scrollIntoViewIfNeeded();
  await adjCard.scrollIntoViewIfNeeded();
  await shot(finS3, 'screen3-denied-adjustment');
  await finS3.getByRole('button', { name: '待办', exact: true }).scrollIntoViewIfNeeded();

  // Pending card with oldDebt -> shows businessNo (never raw eventId), real NEED_TARGET, real return-reason error, real 409 VERSION
  const oldCand = {
    projectId: pA, businessDate: '2026-12-10', item: '核销采购', quantity: '1', unit: '批',
    buyUnitCent: null, costCent: 3000, paidCent: null, supplier: '合成供应商C', recipient: null,
    settlementReferenceCent: null, accountId: acc,
    oldDebt: { amountCent: 5000, targetEventId: seededEventId, payee: null }, prepay: null,
  };
  const odCr = await v2(siteCtx, 'create', { kind: 'purchase', sourceText: null, candidate: oldCand });
  const odSb = await v2(siteCtx, 'submit', { draftId: odCr.body.draftId, expectedRevision: 1, requestKey: 'g1-od-sub-1' });

  await finS3.getByRole('button', { name: '刷新待办' }).click();
  const odCard = finS3.locator('[data-testid="v2-pending"] article').filter({ hasText: `#${odCr.body.draftId}` });
  await odCard.waitFor();
  const cardTxt = await odCard.innerText();
  assert.ok(cardTxt.includes(seededDocNo), `Pending card must display businessNo ${seededDocNo}, got: ${cardTxt}`);
  assert.equal(cardTxt.includes(`eventId`), false);

  // Loading on refresh
  await finS3.route('**/api/v2?resource=pending*', async (route) => {
    await new Promise((r) => setTimeout(r, 600));
    await route.continue().catch(() => {});
  });
  await finS3.getByRole('button', { name: '刷新待办' }).click();
  await shot(finS3, 'screen3-loading');
  await finS3.unroute('**/api/v2?resource=pending*');

  // Return requires non-empty reason
  await odCard.getByLabel('退回原因').fill('');
  await odCard.getByRole('button', { name: '退回' }).click();
  await finS3.locator('[data-testid="v2-error"]').waitFor();
  await shot(finS3, 'screen3-return-required');

  // T-FIX-1 Real backend 409 NEED_TARGET: owner pays remaining 5500 of seededDoc first -> approve fails NEED_TARGET
  await odCard.getByLabel('退回原因').fill('退回补正');
  const clearOld = await v2(ownerCtx, 'requestAndApprove', {
    kind: 'standalone', projectId: pA, targetEventId: seededEventId, amountCent: 5500, accountId: acc,
    payDate: '2026-12-10', counterparty: '合成供应商C', reason: '提前清偿触发旧单余额不足', requestKey: 'g1-pay-seeded-full',
  });
  assert.equal(clearOld.status, 200);
  await odCard.getByRole('button', { name: '审批过账' }).click();
  await finS3.locator('[data-testid="v2-error"]').filter({ hasText: '旧单可核销余额不足' }).waitFor();
  await shot(finS3, 'screen3-clarify-old-target');

  // T-FIX-1 Real backend 409 VERSION: owner returns draft concurrently (rev 2 -> rev 3) -> stale finance click hits real VERSION
  const concRet = await v2(ownerCtx, 'decide', {
    draftId: odCr.body.draftId, expectedRevision: odSb.body.revision, requestKey: 'g1-owner-ret-concurrent',
    approved: false, note: '老板已退回推进版本',
  });
  assert.equal(concRet.status, 200);
  await odCard.getByRole('button', { name: '审批过账' }).click();
  await finS3.locator('[data-testid="v2-error"]').filter({ hasText: '草稿已被修改' }).waitFor();
  await shot(finS3, 'screen3-conflict');
  await finS3.close();

  // ---- Screen 4: Receipts (loading & real backend revoked 403 DENIED) ----
  const s4RevCtx = await browser.newContext({ viewport: { width: 500, height: 881 } });
  const s4UserRes = await v2(adminCtx, 'createUser', {
    loginSubject: 'm4-s4-rev', password: 'M4-Audit-Pass-123', displayName: 'M4回执撤权', role: 'owner',
  });
  assert.ok(s4UserRes.ok);
  const s4RevUserId = s4UserRes.body.userId;
  await v2(adminCtx, 'grant', { userId: s4RevUserId, projectId: pA, role: 'owner' });
  assert.ok((await apiPost(s4RevCtx, '/api/auth', { action: 'login', loginSubject: 'm4-s4-rev', password: 'M4-Audit-Pass-123' })).ok);
  const s4RealRec = await v2(s4RevCtx, 'requestAndApprove', {
    kind: 'prepay', projectId: pA, amountCent: 1000, accountId: acc, payDate: '2026-12-10',
    counterparty: '合成供应商C', reason: 'S4撤权实测回执', requestKey: 'g1-s4-rev-req-1',
  });
  assert.equal(s4RealRec.status, 200);

  const s4Pg = await s4RevCtx.newPage();
  await s4Pg.goto(`${baseUrl}/v2`);
  await s4Pg.getByRole('button', { name: '待办', exact: true }).click();
  await s4Pg.getByRole('button', { name: '④ 回执' }).click();
  await s4Pg.route('**/api/v2?resource=receipt*', async (route) => {
    await new Promise((r) => setTimeout(r, 600));
    await route.continue().catch(() => {});
  });
  await s4Pg.getByLabel('按请求标识查回回执').fill('g1-s4-rev-req-1');
  await s4Pg.getByRole('button', { name: '查回回执' }).click();
  await shot(s4Pg, 'screen4-loading');
  await s4Pg.unroute('**/api/v2?resource=receipt*');

  // Real backend revocation -> lookupReceipt returns real 403 DENIED
  await v2(adminCtx, 'revoke', { userId: s4RevUserId, projectId: pA });
  await s4Pg.getByRole('button', { name: '查回回执' }).click();
  await s4Pg.locator('[data-testid="v2-error"]').filter({ hasText: '无权' }).waitFor();
  await shot(s4Pg, 'screen4-denied');
  await s4Pg.close();
  await s4RevCtx.close();

  // ---- Screen 5: Query Results & Manager Money-Stripped View ----
  // Manager view: NO money keys or "0 元" / "成本" money numbers anywhere!
  const mgrPg = await mgrCtx.newPage();
  await mgrPg.goto(`${baseUrl}/v2`);
  await mgrPg.getByRole('button', { name: '查账', exact: true }).click();
  await mgrPg.locator('[data-testid="v2-query"] article').first().waitFor();
  const mgrText = await mgrPg.locator('[data-testid="v2-query"]').innerText();
  assert.equal(mgrText.includes('行成本'), false, 'Manager Screen 5 must not render cost amount');
  assert.equal(/\d+\.\d{2}\s*元/.test(mgrText), false, 'Manager Screen 5 must not render any formatted yuan amounts or 0.00 元 placeholders');
  assert.ok(mgrText.includes('合成供应商C'), 'Q-D28 manager sees supplier name');
  await shot(mgrPg, 'screen5-manager-no-money');

  // Manager Denied: asks explicit money
  await mgrPg.getByLabel('查账问题').fill('电表花了多少钱');
  await mgrPg.getByRole('button', { name: '提问查账' }).click();
  await mgrPg.locator('[data-testid="v2-error"]').waitFor();
  await shot(mgrPg, 'screen5-denied-manager');
  await mgrPg.close();

  // Finance Screen 5: loading, missing, clarify (needMetric)
  const finS5 = await finCtx.newPage();
  await finS5.goto(`${baseUrl}/v2`);
  await finS5.getByRole('button', { name: '查账', exact: true }).click();
  await finS5.getByLabel('查账问题').fill('不存在测试件成本');
  await finS5.getByRole('button', { name: '提问查账' }).click();
  await finS5.locator('[data-testid="v2-query-answer"]').filter({ hasText: '未查到' }).waitFor();
  await shot(finS5, 'screen5-empty-missing');

  await finS5.getByLabel('查账问题').fill('电表花了多少钱');
  await finS5.getByRole('button', { name: '提问查账' }).click();
  await finS5.locator('[data-testid="v2-query-answer"]').filter({ hasText: '未按物料分摊' }).waitFor();
  await shot(finS5, 'screen5-clarify-metric');

  await finS5.route('**/api/v2', async (route) => {
    if (route.request().method() === 'POST' && route.request().postDataJSON()?.action === 'queryText') {
      await new Promise((r) => setTimeout(r, 600));
    }
    await route.continue().catch(() => {});
  });
  await finS5.getByLabel('查账问题').fill('这个项目花了多少钱');
  await finS5.getByRole('button', { name: '提问查账' }).click();
  await shot(finS5, 'screen5-loading');
  await finS5.unroute('**/api/v2');
  await finS5.close();
});

test('V4-NEW-2 + V4-NEW-7 + V4-NEW-8(2) Browser E2E: 屏3退款选源预付审批、多行整单结算与附件调整单下拉', async () => {
  // 1) 登记一笔 150.00 元预付款（由老板自批生效）
  const preRes = await v2(ownerCtx, 'requestAndApprove', {
    kind: 'prepay', projectId: pA, amountCent: 15000, accountId: acc, payDate: '2026-12-10',
    counterparty: '合成供应商G', reason: 'V4屏3退款测试预付', requestKey: 'v4-ui-prepay-src-1',
  });
  assert.equal(preRes.status, 200);
  const srcCashLineId = preRes.body.cashLineIds[0];
  const srcBizNo = preRes.body.businessNo;

  // 2) V4-NEW-2: 财务在屏③切到退款登记，从下拉选中源预付单、填写 40.00 元并提交（不再报 BAD_INPUT）
  const finPg = await finCtx.newPage();
  await finPg.goto(`${baseUrl}/v2`);
  await finPg.getByRole('button', { name: '待办', exact: true }).click();
  await finPg.getByLabel('登记类型').selectOption('refund');
  const srcSelect = finPg.getByLabel('选择源预付款单');
  await srcSelect.waitFor();
  await srcSelect.locator(`option[value="${srcCashLineId}"]`).waitFor({ state: 'attached' });
  await srcSelect.selectOption(String(srcCashLineId));
  assert.equal(await finPg.getByLabel('往来方').inputValue(), '合成供应商G');
  await finPg.getByLabel('调整单金额').fill('40.00');
  await finPg.getByLabel('调整单金额').blur();
  await finPg.getByLabel('登记账户').selectOption(String(acc));
  await finPg.getByLabel('登记说明').fill('V4屏3UI退款40元');
  await finPg.getByRole('button', { name: '提交登记（待老板审批）' }).click();

  await finPg.locator('[data-testid="v2-adjustments"] article').filter({ hasText: '预付退款 · 待审批 · 40.00 元' }).waitFor();
  assert.equal(await finPg.locator('[data-testid="v2-error"]').count(), 0);
  await finPg.close();

  // 老板在屏③批准该笔退款，校验源预付余额扣减至 110.00 元
  const ownerPg = await ownerCtx.newPage();
  await ownerPg.goto(`${baseUrl}/v2`);
  await ownerPg.getByRole('button', { name: '待办', exact: true }).click();
  await ownerPg.getByRole('button', { name: '刷新待办' }).click();
  const pendingRefundCard = ownerPg.locator('[data-testid="v2-adjustments"] article').filter({ hasText: '预付退款 · 待审批 · 40.00 元' }).first();
  await pendingRefundCard.waitFor();
  await pendingRefundCard.getByRole('button', { name: '批准调整' }).click();
  await ownerPg.locator('[data-testid="v2-adjustments"] article').filter({ hasText: '预付退款 · 已过账 · 40.00 元' }).first().waitFor();

  // V4-NEW-8(2): 屏⑤附件关联业务号下拉含已批准预付业务号
  await ownerPg.getByRole('button', { name: '查账', exact: true }).click();
  const attSelect = ownerPg.getByLabel('附件关联业务号');
  await attSelect.click();
  await ownerPg.getByLabel('搜索附件关联单据').fill(srcBizNo);
  await ownerPg.locator('dialog .picker-row').first().waitFor();
  const attOpts = await ownerPg.locator('dialog .picker-row').allInnerTexts();
  assert.ok(attOpts.some((txt) => txt.includes(srcBizNo.slice(-6))), `Attachment dropdown should include approved prepay ${srcBizNo}`);
  await ownerPg.close();

  const db = new DatabaseSync(dbFile, { readOnly: true });
  assert.equal(db.prepare('SELECT unapplied_cent FROM v_prepay_paid WHERE cash_line_id=?').get(srcCashLineId).unapplied_cent, 11000);
  assertLedgerInvariants(db);
  db.close();

  // 3) V4-NEW-7: 屏②多行模式填写整单结算参考 600.00 元 -> 审批 -> 屏⑤查结算价展示 整单结算参考 600.00 元
  const sitePg = await siteCtx.newPage();
  await sitePg.goto(`${baseUrl}/v2`);
  await sitePg.getByLabel('原话证据').fill('买电表1块65元，另买胶带2卷10元');
  await sitePg.getByRole('button', { name: '从文字提取候选' }).click();
  await sitePg.locator('[data-testid="v2-items"]').waitFor();
  await sitePg.getByLabel('整单结算参考').fill('600.00');
  await sitePg.getByLabel('整单结算参考').blur();
  await sitePg.getByRole('button', { name: '确认全部明细' }).click();
  await sitePg.getByRole('button', { name: '仅保存草稿' }).click();
  await sitePg.locator('[data-testid="v2-draft-status"]').waitFor();
  const draftTxt = await sitePg.locator('[data-testid="v2-draft-status"]').innerText();
  const draftId = Number(draftTxt.match(/#(\d+)/)[1]);
  sitePg.once('dialog', async (dialog) => {
    assert.match(dialog.message(), /近期已有同品名同金额记录/);
    await dialog.accept();
  });
  await sitePg.getByRole('button', { name: '提交财务审批' }).click();
  await sitePg.waitForFunction(() => document.querySelector('[data-testid="v2-draft-status"]')?.textContent?.includes('待审批'));
  assert.equal(await sitePg.getByLabel('第 1 项品名').isDisabled(), true);
  assert.equal(await sitePg.getByRole('button', { name: '新建另一笔' }).isEnabled(), true);
  await sitePg.close();

  const finAppPg = await finCtx.newPage();
  await finAppPg.goto(`${baseUrl}/v2`);
  await finAppPg.getByRole('button', { name: '待办', exact: true }).click();
  await finAppPg.getByRole('button', { name: '刷新待办' }).click();
  const card = finAppPg.locator('[data-testid="v2-pending"] article').filter({ hasText: `#${draftId}` });
  await card.waitFor();
  await card.getByRole('button', { name: '审批过账' }).click();
  await card.waitFor({ state: 'detached' });

  await finAppPg.getByRole('button', { name: '查账', exact: true }).click();
  await finAppPg.locator('[data-testid="v2-query"]').filter({ hasText: '整单结算参考 600.00 元' }).waitFor();
  await finAppPg.getByLabel('查账问题').fill('胶带结算价是多少');
  await finAppPg.getByRole('button', { name: '提问查账' }).click();
  await finAppPg.getByRole('button', { name: '确认查询', exact: true }).click();
  await finAppPg.locator('[data-testid="v2-query-answer"]').filter({ hasText: '整单结算参考 600.00 元' }).waitFor();

  // V5-SUG-1: 在屏③选择 refund 源预付后切换项目，adjForm 必须清空 sourceCashLineId 与金额，禁用提交
  await finAppPg.getByRole('button', { name: '待办', exact: true }).click();
  await finAppPg.getByLabel('登记类型').selectOption('refund');
  const pSrcSelect = finAppPg.getByLabel('选择源预付款单');
  await pSrcSelect.locator(`option[value="${srcCashLineId}"]`).waitFor({ state: 'attached' });
  await pSrcSelect.selectOption(String(srcCashLineId));
  await finAppPg.getByLabel('调整单金额').fill('20.00');
  await finAppPg.getByLabel('调整单金额').blur();
  await finAppPg.locator('[data-testid="v2-project"]').selectOption(String(pB));
  assert.equal(await finAppPg.getByLabel('登记类型').inputValue(), 'prepay');
  assert.equal(await finAppPg.getByLabel('选择源预付款单').count(), 0);
  assert.equal(await finAppPg.getByLabel('调整单金额').inputValue(), '');
  await finAppPg.getByLabel('登记类型').selectOption('refund');
  assert.equal(await finAppPg.getByLabel('选择源预付款单').inputValue(), '');
  assert.equal(await finAppPg.getByRole('button', { name: '提交登记（待老板审批）' }).isDisabled(), true);

  await finAppPg.close();
});

