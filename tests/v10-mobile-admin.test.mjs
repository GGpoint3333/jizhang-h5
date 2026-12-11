import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import chromiumBin from '@sparticuz/chromium';
import { chromium } from 'playwright';
import { assertLedgerInvariants } from '../scripts/lib/invariants.mjs';

test('V10: 空库纯前端建项目、授权、过账与移动端脱敏', { timeout: 60000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'jizhang-v10-'));
  const dbFile = join(dir, 'empty.db');
  const origin = 'http://127.0.0.1:3360';
  const server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', '3360'], {
    env: { ...process.env, JIZHANG_DB: dbFile, JIZHANG_V2_ATTACHMENT_DIR: join(dir, 'attachments') },
    stdio: 'ignore',
  });
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) {
      const stopped = new Promise((resolve) => server.once('exit', resolve));
      server.kill();
      await stopped;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  let ready = false;
  for (let i = 0; i < 80; i++) {
    if (await fetch(origin + '/api/auth').then((res) => res.ok, () => false)) {
      ready = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.ok(ready, '隔离实例启动成功');

  const browser = await chromium.launch({ executablePath: await chromiumBin.executablePath(), args: chromiumBin.args });
  t.after(() => browser.close());
  const errors = [];
  const password = randomUUID();
  const changedPassword = password + '-changed';
  const click = (page, name) => page.getByRole('button', { name, exact: true }).click();

  async function newPage() {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(7000);
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (entry) => { if (entry.type() === 'error') errors.push(entry.text()); });
    page.on('response', (res) => { if (res.status() >= 400) errors.push(`${res.status()} ${res.url()}`); });
    return page;
  }

  async function layout(page) {
    for (const viewport of [{ width: 360, height: 740 }, { width: 390, height: 844 }, { width: 500, height: 881 }]) {
      await page.setViewportSize(viewport);
      const measure = await page.evaluate(() => {
        const visible = (element) => element.getClientRects().length > 0;
        return {
          over: document.documentElement.scrollWidth - window.innerWidth,
          undersized: [...document.querySelectorAll('input, select, textarea')].filter(visible)
            .filter((el) => parseFloat(getComputedStyle(el).fontSize) < 16).map((el) => el.outerHTML.split('>')[0]),
          short: [...document.querySelectorAll('button')].filter(visible)
            .filter((el) => el.getBoundingClientRect().height < 38).map((el) => el.textContent.trim()),
        };
      });
      assert.ok(measure.over <= 0, `${viewport.width}px: overflow ${measure.over}`);
      assert.deepEqual(measure.undersized, []);
      assert.deepEqual(measure.short, []);
    }
  }

  async function login(account, secret = password, bootstrap = false) {
    const page = await newPage();
    const res = await page.goto(origin);
    assert.equal(res.headers()['x-powered-by'], undefined);
    await page.getByTestId('login-subject').fill(account);
    await layout(page);
    if (bootstrap) await page.getByTestId('login-display').fill('隔离超管');
    await page.getByTestId('login-password').fill(secret);
    await page.getByTestId('login-submit').click();
    await page.waitForURL('**/v2');
    return page;
  }

  const admin = await login('v10-local-admin', password, true);
  await admin.getByTestId('v2-empty-admin-guide').waitFor();
  await admin.getByTestId('screen-admin').waitFor();
  await layout(admin);
  await admin.getByLabel('项目编码').fill('V10-A');
  await admin.getByLabel('项目名称').fill('V10隔离工程');
  await click(admin, '创建项目');
  await admin.getByTestId('v2-active-project-name').getByText('V10隔离工程').waitFor();
  await admin.getByLabel('资金账户编码').fill('V10-FUNDS');
  await admin.getByLabel('资金账户名称').fill('V10隔离资金');
  await click(admin, '创建资金账户');
  await admin.getByLabel('绑定账户').locator('option', { hasText: 'V10隔离资金' }).waitFor({ state: 'attached' });
  // 未绑定账户重进页面后仍可选择。
  await admin.reload();
  await click(admin, '⑥ 管理');
  await admin.getByLabel('绑定账户').selectOption({ label: 'V10隔离资金（V10-FUNDS）' });
  await click(admin, '绑定资金账户');
  await admin.getByText('资金账户已绑定', { exact: true }).waitFor();

  for (const [role, globalRole] of [['site', 'field'], ['finance', 'finance'], ['manager', 'material']]) {
    const account = 'v10-local-' + role;
    await admin.getByLabel('用户登录名').fill(account);
    await admin.getByLabel('用户显示名').fill('V10-' + role);
    await admin.getByLabel('用户基础角色').selectOption(globalRole);
    await admin.getByLabel('初始密码').fill(password);
    await click(admin, '创建用户');
    assert.equal(await admin.getByLabel('初始密码').inputValue(), '');
    await admin.getByLabel('授权用户').selectOption({ label: `V10-${role}（${account}）` });
    await admin.getByLabel('项目角色').selectOption(role);
    await click(admin, '保存项目授权');
    await admin.locator('form.row').filter({ hasText: 'V10-' + role }).waitFor();
  }
  await admin.getByLabel('重置密码用户').selectOption({ label: 'V10-site（v10-local-site）' });
  await admin.getByLabel('新密码').fill(changedPassword);
  await click(admin, '重置密码');
  await admin.getByText('密码已重置', { exact: true }).waitFor();
  assert.equal(await admin.getByLabel('新密码').inputValue(), '');

  await click(admin, '⑤ 查账');
  await admin.getByTestId('v2-facts-empty').waitFor();
  const site = await login('v10-local-site', changedPassword);
  await site.getByTestId('screen-2').waitFor();
  assert.equal(await site.getByRole('button', { name: '⑥ 管理' }).count(), 0);
  await click(site, '① 入口');
  const dock = site.getByTestId('bottomnav');
  await dock.getByRole('link', { name: '记账', exact: true }).click();
  assert.equal(new URL(site.url()).hash, '#screen-2');
  await site.getByTestId('screen-2').waitFor();
  await site.getByLabel('原话证据').fill('买螺栓15个每个2元');
  await click(site, '从文字提取候选');
  await site.waitForFunction(() => document.querySelector('[aria-label="成本"]')?.value === '30.00');
  await layout(site);
  await click(site, '生成草稿');
  const status = site.getByTestId('v2-draft-status');
  await status.waitFor();
  const draftId = (await status.innerText()).match(/#(\d+)/)[1];
  await site.goto(origin + '/v2?screen=5&draftId=' + draftId);
  await site.getByTestId('v2-draft-status').waitFor();
  assert.equal(await site.getByTestId('screen-5').count(), 0);
  await click(site, '提交财务审批');
  await status.getByText(/pending/).waitFor();

  const fin = await login('v10-local-finance');
  const pending = fin.getByTestId('v2-pending').locator('article').filter({ hasText: '螺栓' });
  await pending.waitFor();
  await layout(fin);
  await pending.getByRole('button', { name: '审批过账' }).click();
  await pending.waitFor({ state: 'detached' });
  await click(fin, '② 草稿');
  assert.equal(await fin.getByRole('button', { name: '从文字提取候选' }).count(), 0);
  await fin.getByRole('button', { name: '前往 ③ 待办审批' }).waitFor();
  await click(fin, '前往 ⑤ 查账');
  await fin.getByTestId('screen-5').getByText(/行成本 30\.00 元/).waitFor();
  await click(fin, '累计成本');
  await fin.getByTestId('v2-query').getByText('累计成本 · 30.00 元').waitFor();
  await click(fin, '现金流出');
  await fin.getByTestId('v2-query').getByText('现金流出 · 0.00 元').waitFor();
  await layout(fin);

  const manager = await login('v10-local-manager');
  const managerFacts = manager.getByTestId('screen-5');
  await managerFacts.getByText('螺栓', { exact: true }).waitFor();
  assert.equal(await managerFacts.getByRole('navigation', { name: '查账指标' }).getByRole('button').count(), 1);
  assert.doesNotMatch(await managerFacts.innerText(), /(?:\d+\.\d{2}\s*元|行成本|实付|结算参考)/);
  await manager.getByText('操作审计', { exact: true }).click();
  const managerAudit = manager.locator('.shark-audit');
  await managerAudit.locator('article').first().waitFor();
  assert.doesNotMatch(await managerAudit.innerText(), /\d+\.\d{2}\s*元/);
  await layout(manager);
  await admin.getByRole('button', { name: '全部', exact: true }).click();
  await admin.getByTestId('screen-1').waitFor();
  await layout(admin);
  await click(admin, '④ 回执');
  await admin.getByTestId('screen-4').waitFor();
  await layout(admin);
  await click(admin, '⑥ 管理');
  const grant = admin.locator('form.row').filter({ hasText: 'V10-manager' });
  await grant.getByRole('button', { name: '收回授权' }).click();
  await grant.waitFor({ state: 'detached' });
  await manager.reload();
  await manager.getByTestId('v2-no-projects').waitFor();
  assert.equal(await manager.getByTestId('screen-admin').count(), 0);

  const firstProject = await admin.getByLabel('绑定项目').inputValue();
  await admin.getByLabel('项目编码').fill('V10-B');
  await admin.getByLabel('项目名称').fill('V10第二工程');
  await click(admin, '创建项目');
  await admin.getByTestId('v2-active-project-name').getByText('V10第二工程').waitFor();
  await click(admin, '全部');
  await admin.getByTestId('v2-facts-empty').waitFor();
  const selector = admin.getByTestId('v2-project');
  await selector.selectOption(firstProject);
  await admin.getByTestId('screen-5').getByText(/行成本 30\.00 元/).waitFor();

  let releaseOld;
  let signalCaptured;
  const oldGate = new Promise((resolve) => { releaseOld = resolve; });
  const oldCaptured = new Promise((resolve) => { signalCaptured = resolve; });
  await admin.route('**/api/v2', async (route) => {
    const request = route.request();
    const data = request.method() === 'POST' && request.postDataJSON();
    if (data?.action !== 'query' || data.input.projectId !== Number(firstProject)) return route.continue();
    const response = await route.fetch();
    signalCaptured();
    await oldGate;
    await route.fulfill({ response });
  });
  try {
    await click(admin, '查询当前项目');
    await Promise.race([oldCaptured, new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('旧项目查账请求未捕获')), 7000);
      timer.unref();
    })]);
    await selector.selectOption({ label: 'V10第二工程' });
    await admin.getByTestId('v2-facts-empty').waitFor();
    const stale = admin.waitForResponse((res) => res.request().method() === 'POST'
      && res.request().postDataJSON()?.action === 'query'
      && res.request().postDataJSON().input.projectId === Number(firstProject));
    releaseOld();
    await (await stale).finished();
    await admin.getByTestId('v2-facts-empty').waitFor();
    assert.equal(await admin.getByTestId('screen-5').getByText('螺栓', { exact: true }).count(), 0);
  } finally {
    releaseOld();
    await admin.unrouteAll({ behavior: 'wait' });
  }

  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM item_line WHERE item_name = ?').get('螺栓').count, 1);
    assertLedgerInvariants(db);
  } finally {
    db.close();
  }
  assert.deepEqual(errors, []);
});
