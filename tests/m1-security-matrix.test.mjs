import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertLedgerInvariants, captureLedgerSnapshot, recordAcceptanceSqlDiff } from '../scripts/lib/invariants.mjs';

const ROOT = process.cwd();
const PORT = 3627;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const MONEY_KEYS = new Set([
  'costCent', 'buyUnitCent', 'paidCent', 'settlementReferenceCent',
  'payableCent', 'oldDebtCent', 'prepayCent', 'totalCent',
  'amountCent', 'linkedCent', 'billedCent', 'feeCent', 'cent',
  'cashOutflowCent', 'cashDeltaCent', 'unappliedCent', 'lineCostCent',
]);

function hasAnyMoneyKey(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (Array.isArray(obj)) return obj.some(hasAnyMoneyKey);
  for (const [k, v] of Object.entries(obj)) {
    if (MONEY_KEYS.has(k)) return true;
    if (hasAnyMoneyKey(v)) return true;
  }
  return false;
}

class Client {
  constructor() { this.cookies = new Map(); }
  async req(path, opts = {}) {
    const cookieHeader = [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    const headers = { ...(opts.headers || {}) };
    if (cookieHeader) headers.cookie = cookieHeader;
    if (opts.json !== undefined && !headers['content-type']) headers['content-type'] = 'application/json';
    const res = await fetch(`${BASE_URL}${path}`, {
      method: opts.method || (opts.json !== undefined ? 'POST' : 'GET'),
      headers,
      body: opts.json !== undefined ? JSON.stringify(opts.json) : opts.body,
    });
    const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const sc of setCookies) {
      const [pair] = sc.split(';');
      const eq = pair.indexOf('=');
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: res.status, ok: res.ok, body, text };
  }
  v2(action, input) { return this.req('/api/v2', { json: { action, input } }); }
}

let workDir;
let dbFile;
let svc;
let pA;
let pB;
let acc;
const clients = {};
const ids = {};
let siteEventId;
let siteDocId;
let siteDraftId;
let otherSiteDocId;
let attachmentId;

before(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'jz-m1-mat-'));
  dbFile = join(workDir, 'm1.db');
  // Intentionally do NOT set JIZHANG_V2_ENABLED (K07)
  const cleanEnv = { ...process.env, JIZHANG_DB: dbFile, JIZHANG_V2_ATTACHMENT_DIR: join(workDir, 'attach') };
  delete cleanEnv.JIZHANG_V2_ENABLED;
  svc = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', String(PORT)], {
    cwd: ROOT,
    env: cleanEnv,
    stdio: 'ignore',
  });
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${BASE_URL}/api/auth`);
      if (r.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }

  const pw = 'Audit-Local-Only-12';
  for (const r of ['admin', 'owner', 'finance', 'manager', 'site', 'site2', 'employee']) {
    clients[r] = new Client();
  }
  const bs = await clients.admin.req('/api/auth', { json: { action: 'bootstrap', loginSubject: 'm1-admin', password: pw, displayName: '超管' } });
  assert.equal(bs.status, 201);
  ids.admin = bs.body.userId;

  pA = (await clients.admin.v2('createProject', { code: 'PA', name: 'M1项目A' })).body.projectId;
  pB = (await clients.admin.v2('createProject', { code: 'PB', name: 'M1项目B' })).body.projectId;
  acc = (await clients.admin.v2('createAccount', { code: 'C1', name: '现金户', kind: 'company' })).body.accountId;
  await clients.admin.v2('linkAccount', { projectId: pA, accountId: acc });
  await clients.admin.v2('linkAccount', { projectId: pB, accountId: acc });

  const defs = [
    ['owner', 'owner', 'owner'],
    ['finance', 'finance', 'finance'],
    ['manager', 'material', 'manager'],
    ['site', 'material', 'site'],
    ['site2', 'material', 'site'],
    ['employee', 'material', 'employee'],
  ];
  for (const [name, gRole, pRole] of defs) {
    const u = await clients.admin.v2('createUser', { loginSubject: `m1-${name}`, password: pw, displayName: name, role: gRole });
    assert.equal(u.status, 201);
    ids[name] = u.body.userId;
    await clients.admin.v2('grant', { userId: u.body.userId, projectId: pA, role: pRole });
    if (name !== 'site' && name !== 'employee') {
      await clients.admin.v2('grant', { userId: u.body.userId, projectId: pB, role: pRole });
    }
    const lg = await clients[name].req('/api/auth', { json: { action: 'login', loginSubject: `m1-${name}`, password: pw } });
    assert.equal(lg.status, 200);
  }

  // Create & approve a site purchase on pA (plus a site2 purchase assigned via doc_assignee to site for Q-D16b)
  const cand = {
    projectId: pA, businessDate: '2026-12-08', item: '合成线管', quantity: '2', unit: '根',
    buyUnitCent: 2500, costCent: 5000, paidCent: 1000, supplier: '合成供应商甲', recipient: '张三',
    settlementReferenceCent: 6000, accountId: acc, oldDebt: null, prepay: null,
  };
  const d1 = await clients.site.v2('create', { kind: 'purchase', candidate: cand, sourceText: null });
  assert.equal(d1.status, 201);
  siteDraftId = d1.body.draftId;
  const s1 = await clients.site.v2('submit', { draftId: siteDraftId, expectedRevision: 1, requestKey: 'm1-sub-001' });
  const dec1 = await clients.finance.v2('decide', { draftId: siteDraftId, expectedRevision: s1.body.revision, requestKey: 'm1-dec-001', approved: true, note: null });
  assert.equal(dec1.status, 200);
  siteEventId = dec1.body.receipts[0].eventId;

  const d2 = await clients.site2.v2('create', { kind: 'purchase', candidate: { ...cand, item: '分配电缆', costCent: 3300, buyUnitCent: null, paidCent: null, accountId: null }, sourceText: null });
  const s2 = await clients.site2.v2('submit', { draftId: d2.body.draftId, expectedRevision: 1, requestKey: 'm1-sub-002' });
  const dec2 = await clients.finance.v2('decide', { draftId: d2.body.draftId, expectedRevision: s2.body.revision, requestKey: 'm1-dec-002', approved: true, note: null });
  const event2 = dec2.body.receipts[0].eventId;

  const d3 = await clients.site2.v2('create', { kind: 'purchase', candidate: { ...cand, item: '未分配电缆', costCent: 4400, buyUnitCent: null, paidCent: null, accountId: null }, sourceText: null });
  const s3 = await clients.site2.v2('submit', { draftId: d3.body.draftId, expectedRevision: 1, requestKey: 'm1-sub-003' });
  const dec3 = await clients.finance.v2('decide', { draftId: d3.body.draftId, expectedRevision: s3.body.revision, requestKey: 'm1-dec-003', approved: true, note: null });
  const event3 = dec3.body.receipts[0].eventId;

  const db = new DatabaseSync(dbFile);
  siteDocId = db.prepare('SELECT doc_id FROM ledger_event WHERE id=?').get(siteEventId).doc_id;
  otherSiteDocId = db.prepare('SELECT doc_id FROM ledger_event WHERE id=?').get(event2).doc_id;
  const unassignedDocId = db.prepare('SELECT doc_id FROM ledger_event WHERE id=?').get(event3).doc_id;
  assert.ok(unassignedDocId > 0);
  // Assign doc2 explicitly to site (Q-D16b)
  db.prepare('INSERT INTO doc_assignee(project_id,doc_id,user_id) VALUES(?,?,?)').run(pA, otherSiteDocId, ids.site);
  db.close();

  // Upload attachment on siteDocId as site
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1]);
  const up = await clients.site.req('/api/v2/attachment', {
    method: 'POST',
    headers: { 'content-type': 'image/png', 'x-v2-doc-id': String(siteDocId) },
    body: png,
  });
  assert.equal(up.status, 201);
  attachmentId = up.body.id;
});

after(async () => {
  if (svc) {
    svc.kill();
    await new Promise((resolve) => svc.once('exit', resolve));
  }
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

test('M23/K07: without JIZHANG_V2_ENABLED, all legacy /api/* routes return 404 and /api/v2 is active', async () => {
  const legacyPaths = [
    ['/api/ledger', 'POST'],
    ['/api/ledger/list', 'GET'],
    ['/api/approval', 'POST'],
    ['/api/ai', 'POST'],
    ['/api/settlement', 'POST'],
    ['/api/invoice', 'POST'],
    ['/api/voice', 'POST'],
    ['/api/summary', 'GET'],
    ['/api/accounts', 'GET'],
    ['/api/projects', 'GET'],
    ['/api/admin', 'GET'],
    ['/api/users', 'GET'],
  ];
  for (const [path, method] of legacyPaths) {
    const r = await clients.admin.req(path, { method, ...(method === 'POST' ? { json: {} } : {}) });
    assert.equal(r.status, 404, `Expected 404 for ${method} ${path}, got ${r.status}`);
  }
  const authRes = await clients.admin.req('/api/auth');
  assert.equal(authRes.status, 200);
  assert.equal('v2Enabled' in authRes.body, false, 'v2Enabled flag must be removed');
});

test('M19/Q-D07/T7c: superadmin auto-derives owner on all projects, query(cost)=200, self-grant finance & resetPassword audited', async () => {
  // Admin never received v2_project_role row on pA or pB yet
  const projRes = await clients.admin.req('/api/v2?resource=projects');
  assert.equal(projRes.status, 200);
  assert.equal(projRes.body.projects.length, 2);
  assert.ok(projRes.body.projects.every((p) => p.role === 'owner'));

  const costQ = await clients.admin.v2('query', { projectId: pA, metric: 'cost', item: null });
  assert.equal(costQ.status, 200);
  assert.equal(costQ.body.totalCent, 12700);

  // T7c: admin grants self finance role (allowed and audited)
  const selfGrant = await clients.admin.v2('grant', { userId: ids.admin, projectId: pA, role: 'finance' });
  assert.equal(selfGrant.status, 200);

  // Admin can still query(cost) and reset password with audit
  const pwReset = await clients.admin.v2('resetPassword', { userId: ids.site2, password: 'New-Password-123' });
  assert.equal(pwReset.status, 200);

  const aud = await clients.admin.req(`/api/v2?resource=audit&projectId=${pA}`);
  assert.equal(aud.status, 200);
  assert.ok(aud.body.logs.some((l) => l.action === 'v2_grant' && l.objectKey === String(ids.admin)));
  assert.ok(aud.body.logs.some((l) => l.action === 'v2_reset_password' && l.objectKey === String(ids.site2)));

  // Non-admin cannot call admin operations
  for (const role of ['owner', 'finance', 'manager', 'site', 'employee']) {
    const g = await clients[role].v2('grant', { userId: ids.site, projectId: pA, role: 'owner' });
    assert.equal(g.status, 403, `${role} must not grant`);
    const cu = await clients[role].v2('createUser', { loginSubject: 'x-bad', password: 'Password-123', displayName: 'x', role: 'material' });
    assert.equal(cu.status, 403, `${role} must not createUser`);
  }
});

test('§8.1/§8.2 Q-D08: owner/admin can create & self-approve drafts; finance cannot create or self-approve', async () => {
  const finCreate = await clients.finance.v2('create', {
    kind: 'purchase',
    sourceText: null,
    candidate: {
      projectId: pA, businessDate: '2026-12-08', item: '财务禁建', quantity: '1', unit: '个',
      buyUnitCent: null, costCent: 100, paidCent: null, supplier: null, recipient: null,
      settlementReferenceCent: null, accountId: null, oldDebt: null, prepay: null,
    },
  });
  assert.equal(finCreate.status, 403);

  const mgrCreate = await clients.manager.v2('create', {
    kind: 'purchase',
    sourceText: null,
    candidate: {
      projectId: pA, businessDate: '2026-12-08', item: '管理禁建', quantity: '1', unit: '个',
      buyUnitCent: null, costCent: 100, paidCent: null, supplier: null, recipient: null,
      settlementReferenceCent: null, accountId: null, oldDebt: null, prepay: null,
    },
  });
  assert.equal(mgrCreate.status, 403);

  // Site cannot create reimbursement; employee cannot create purchase
  const siteReimb = await clients.site.v2('create', {
    kind: 'reimbursement', sourceText: null,
    candidate: {
      projectId: pA, businessDate: '2026-12-08', item: '现场禁报销', quantity: '1', unit: '个',
      buyUnitCent: null, costCent: 100, paidCent: null, supplier: null, recipient: null,
      settlementReferenceCent: null, accountId: null, oldDebt: null, prepay: null,
    },
  });
  assert.equal(siteReimb.status, 403);

  const empPurch = await clients.employee.v2('create', {
    kind: 'purchase', sourceText: null,
    candidate: {
      projectId: pA, businessDate: '2026-12-08', item: '员工禁采购', quantity: '1', unit: '个',
      buyUnitCent: null, costCent: 100, paidCent: null, supplier: null, recipient: null,
      settlementReferenceCent: null, accountId: null, oldDebt: null, prepay: null,
    },
  });
  assert.equal(empPurch.status, 403);

  // Owner creates and self-approves a purchase draft (Q-D08 + migration 025 triggers)
  const ownerD = await clients.owner.v2('create', {
    kind: 'purchase', sourceText: null,
    candidate: {
      projectId: pA, businessDate: '2026-12-08', item: '老板自建材料', quantity: '1', unit: '个',
      buyUnitCent: null, costCent: 2000, paidCent: 500, supplier: '老板供应', recipient: null,
      settlementReferenceCent: null, accountId: acc, oldDebt: null, prepay: null,
    },
  });
  assert.equal(ownerD.status, 201);
  const ownerSub = await clients.owner.v2('submit', { draftId: ownerD.body.draftId, expectedRevision: 1, requestKey: 'm1-owner-sub' });
  assert.equal(ownerSub.status, 200);
  const ownerDec = await clients.owner.v2('decide', { draftId: ownerD.body.draftId, expectedRevision: 2, requestKey: 'm1-owner-dec', approved: true, note: null });
  assert.equal(ownerDec.status, 200);
  assert.equal(ownerDec.body.status, 'approved');

  // Site/employee/manager cannot approve drafts
  const empD = await clients.employee.v2('create', {
    kind: 'reimbursement', sourceText: null,
    candidate: {
      projectId: pA, businessDate: '2026-12-08', item: '员工差旅报销', quantity: '1', unit: '笔',
      buyUnitCent: null, costCent: 800, paidCent: null, supplier: null, recipient: null,
      settlementReferenceCent: null, accountId: null, oldDebt: null, prepay: null,
    },
  });
  const empSub = await clients.employee.v2('submit', { draftId: empD.body.draftId, expectedRevision: 1, requestKey: 'm1-emp-sub-1' });
  for (const r of ['manager', 'site', 'employee']) {
    const badDec = await clients[r].v2('decide', { draftId: empD.body.draftId, expectedRevision: empSub.body.revision, requestKey: `m1-bad-dec-${r}`, approved: true, note: null });
    assert.equal(badDec.status, 403, `${r} must not approve`);
  }
  const finDec = await clients.finance.v2('decide', { draftId: empD.body.draftId, expectedRevision: empSub.body.revision, requestKey: 'm1-fin-dec-1', approved: true, note: null });
  assert.equal(finDec.status, 200);
});

test('§8.1/§8.2 M14/Q-D12/Q-D16/Q-D16b/Q-D28: manager strips money & keeps supplier; site sees doc_assignee money; audit visibility', async () => {
  // Manager: query(items) keeps supplier, has ZERO money keys recursively
  const mgrItems = await clients.manager.v2('query', { projectId: pA, metric: 'items', item: null });
  assert.equal(mgrItems.status, 200);
  assert.ok(mgrItems.body.items.length >= 1);
  assert.ok(mgrItems.body.items.some((it) => it.supplier === '合成供应商甲'), 'Q-D28: manager must see supplier');
  assert.equal(hasAnyMoneyKey(mgrItems.body), false, 'M14: manager query response must contain zero money keys');

  // Manager: money metrics 403 (Q-D12)
  for (const metric of ['cost', 'cash', 'cashNet', 'ownPaid']) {
    const r = await clients.manager.v2('query', { projectId: pA, metric, item: null });
    assert.equal(r.status, 403, `manager query(${metric}) must return 403`);
  }

  // Manager: attachment GET allowed (Q-D16 / K-R8), POST denied
  const mgrAttGet = await clients.manager.req(`/api/v2/attachment?id=${attachmentId}`);
  assert.equal(mgrAttGet.status, 200);
  const mgrAttPost = await clients.manager.req('/api/v2/attachment', {
    method: 'POST', headers: { 'content-type': 'image/png', 'x-v2-doc-id': String(siteDocId) },
    body: Buffer.from([137, 80, 78, 71]),
  });
  assert.equal(mgrAttPost.status, 403);

  // Manager: audit GET allowed with money keys stripped (Q-D16); owner sees money keys; finance/site/employee 403
  const ownerAud = await clients.owner.req(`/api/v2?resource=audit&projectId=${pA}`);
  assert.equal(ownerAud.status, 200);
  assert.ok(ownerAud.body.logs.some((l) => l.afterJson && 'costCent' in l.afterJson));

  const mgrAud = await clients.manager.req(`/api/v2?resource=audit&projectId=${pA}`);
  assert.equal(mgrAud.status, 200);
  assert.equal(hasAnyMoneyKey(mgrAud.body.logs), false, 'Q-D16: manager audit must strip all money keys');

  for (const r of ['finance', 'site', 'employee']) {
    const res = await clients[r].req(`/api/v2?resource=audit&projectId=${pA}`);
    assert.equal(res.status, 403, `${r} audit must return 403`);
  }

  // Site (Q-D16b): sees own doc + assigned doc_assignee doc WITH money directly visible, NOT unassigned site2 doc
  const siteItems = await clients.site.v2('query', { projectId: pA, metric: 'items', item: null });
  assert.equal(siteItems.status, 200);
  const names = siteItems.body.items.map((x) => x.item);
  assert.ok(names.includes('合成线管'), 'site sees own item');
  assert.ok(names.includes('分配电缆'), 'Q-D16b: site sees assigned doc_assignee item');
  assert.equal(names.includes('未分配电缆'), false, 'site must not see unassigned other doc');
  const assignedRow = siteItems.body.items.find((x) => x.item === '分配电缆');
  assert.equal(assignedRow.costCent, 3300, 'Q-D16b: assigned doc money directly visible to site');

  // Employee: sees own reimbursements only, cannot query cost/cash
  const empItems = await clients.employee.v2('query', { projectId: pA, metric: 'items', item: null });
  assert.equal(empItems.status, 200);
  assert.deepEqual(empItems.body.items.map((x) => x.item), ['员工差旅报销']);
  assert.equal((await clients.employee.v2('query', { projectId: pA, metric: 'cost', item: null })).status, 403);
  assert.equal((await clients.site.v2('query', { projectId: pA, metric: 'cost', item: null })).status, 403);

  // Q-D15 openOldDocs: site & employee get 200 + payableCent on pA (with amountCent filter), 403 on pB; manager 403
  const siteOld = await clients.site.v2('openOldDocs', { projectId: pA, payee: null, amountCent: 3000 });
  assert.equal(siteOld.status, 200);
  assert.ok(siteOld.body.docs.length >= 1);
  assert.equal(typeof siteOld.body.docs[0].payableCent, 'number');
  assert.equal((await clients.site.v2('openOldDocs', { projectId: pB, payee: null, amountCent: null })).status, 403);
  assert.equal((await clients.employee.v2('openOldDocs', { projectId: pA, payee: null, amountCent: 3000 })).status, 200);
  assert.equal((await clients.manager.v2('openOldDocs', { projectId: pA, payee: null, amountCent: null })).status, 403);

  // Live revocation (R32 / A06)
  const dbBeforeA06 = new DatabaseSync(dbFile, { readOnly: true });
  const snapBeforeA06 = captureLedgerSnapshot(dbBeforeA06);
  dbBeforeA06.close();

  await clients.admin.v2('revoke', { userId: ids.employee, projectId: pA });
  assert.equal((await clients.employee.v2('query', { projectId: pA, metric: 'items', item: null })).status, 403);
  assert.equal((await clients.employee.v2('openOldDocs', { projectId: pA, payee: null, amountCent: null })).status, 403);

  const db = new DatabaseSync(dbFile, { readOnly: true });
  assertLedgerInvariants(db);
  await recordAcceptanceSqlDiff('A06', snapBeforeA06, captureLedgerSnapshot(db));
  db.close();
});

test('Batch 5: ADV-3 queryText secret project isolation, NEW-7 404 enumeration + prepaySources DTO, NEW-8 audit completeness, NEW-10 create idempotency & attachment', async () => {
  // NEW-8 create_user after_json must contain loginSubject
  const dbAudCheck = new DatabaseSync(dbFile, { readOnly: true });
  const cuRow = dbAudCheck.prepare("SELECT after_json FROM audit_log WHERE action='create_user' ORDER BY id DESC LIMIT 1").get();
  assert.ok(cuRow && JSON.parse(cuRow.after_json).loginSubject);
  dbAudCheck.close();

  // ADV-3: pA-only user (employee revoked earlier; grant back on pA only, pB is ungranted) asks about pB by name -> missing, never projectSelectionRequired
  await clients.admin.v2('grant', { userId: ids.employee, projectId: pA, role: 'employee' });
  const pBName = '项目B';
  const qtLeak = await clients.employee.v2('queryText', {
    projectId: pA, conversationId: '11111111-1111-4111-8111-111111111111', text: `${pBName}电表多少钱`,
  });
  assert.equal(qtLeak.status, 200);
  assert.equal(qtLeak.body.status, 'missing');
  assert.equal(qtLeak.body.question, undefined);

  // NEW-7: site2 on pA only (assuming pB has drafts from admin/owner) probes existing vs missing draft on pB -> identical 404 NOT_FOUND
  const pBDraft = await clients.admin.v2('create', {
    kind: 'purchase', sourceText: null,
    candidate: {
      projectId: pB, businessDate: '2026-12-10', item: '绝密B项物料', quantity: '1', unit: '个',
      buyUnitCent: null, costCent: 1000, paidCent: null, supplier: null, recipient: null,
      settlementReferenceCent: null, accountId: null, oldDebt: null, prepay: null,
    },
  });
  assert.equal(pBDraft.status, 201);
  // Revoke employee on pB (was never granted) and probe existing vs nonexistent draft
  const probeExist = await clients.employee.req(`/api/v2?resource=draft&id=${pBDraft.body.draftId}`);
  const probeMissing = await clients.employee.req('/api/v2?resource=draft&id=999999');
  assert.equal(probeExist.status, 404);
  assert.equal(probeMissing.status, 404);
  assert.deepEqual(probeExist.body, probeMissing.body);

  // NEW-7: 预付款来源仅限财务、老板和超管
  const ppRes = await clients.admin.v2('requestAndApprove', {
    kind: 'prepay', projectId: pA, amountCent: 2000, accountId: acc, payDate: '2026-12-10',
    counterparty: '预付DTO厂', reason: 'B5预付DTO', requestKey: 'b5-pp-dto-1',
  });
  assert.equal(ppRes.status, 200);
  for (const actor of [clients.employee, clients.site, clients.manager]) {
    for (const resource of ['prepaySources', 'openCounterpartyLots']) {
      const denied = await actor.req(`/api/v2?resource=${resource}&projectId=${pA}`);
      assert.equal(denied.status, 403);
      assert.equal(denied.body.sources, undefined);
      assert.equal(denied.body.lots, undefined);
    }
  }
  for (const actor of [clients.finance, clients.admin]) {
    const allowed = await actor.req(`/api/v2?resource=prepaySources&projectId=${pA}`);
    assert.equal(allowed.status, 200);
    assert.ok(allowed.body.sources.some((source) => source.unappliedCent === 2000));
  }

  // NEW-8: trigger 403 extract + 409 VERSION conflict in pA -> audit_log records project_id=pA, denied / conflict
  const extDenied = await clients.finance.v2('extract', { text: '买电表1块65元', projectId: pA, today: '2026-12-10' });
  assert.equal(extDenied.status, 403);
  const subConflict = await clients.site.v2('submit', { draftId: siteDraftId, expectedRevision: 99, requestKey: 'b5-ver-conflict-1' });
  assert.equal(subConflict.status, 409);

  const audRes = await clients.owner.req(`/api/v2?resource=audit&projectId=${pA}`);
  assert.equal(audRes.status, 200);
  assert.ok(audRes.body.logs.some((l) => l.projectId === pA && l.outcome === 'denied' && l.action === 'v2:extract'));
  assert.ok(audRes.body.logs.some((l) => l.projectId === pA && l.outcome === 'conflict' && l.objectKey === 'VERSION'));

  // NEW-10: createDraft with same requestKey returns same draftId & replay:true
  const idemPayload = {
    kind: 'purchase', requestKey: 'b5-create-idem-1', sourceText: null,
    candidate: {
      projectId: pA, businessDate: '2026-12-10', item: '幂等草稿料', quantity: '1', unit: '个',
      buyUnitCent: null, costCent: 1200, paidCent: null, supplier: null, recipient: null,
      settlementReferenceCent: null, accountId: null, oldDebt: null, prepay: null,
    },
  };
  const c1 = await clients.site.v2('create', idemPayload);
  const c2 = await clients.site.v2('create', idemPayload);
  assert.equal(c1.status, 201);
  assert.equal(c2.status, 201);
  assert.equal(c2.body.draftId, c1.body.draftId);
  assert.equal(c2.body.replay, true);

  // NEW-10: attachment upload/download on approved prepay adjustment business_doc (non-v2_draft)
  const dbDoc = new DatabaseSync(dbFile, { readOnly: true });
  const adjDocId = dbDoc.prepare('SELECT id FROM business_doc WHERE business_no=?').get(ppRes.body.businessNo).id;
  dbDoc.close();
  const attUp = await clients.admin.req('/api/v2/attachment', {
    method: 'POST',
    headers: { 'content-type': 'application/pdf', 'x-v2-doc-id': String(adjDocId) },
    body: Buffer.from('%PDF-1.4\n%adjustment-receipt\n'),
  });
  assert.equal(attUp.status, 201);
  const attList = await clients.manager.req(`/api/v2/attachment?docId=${adjDocId}`);
  assert.equal(attList.status, 200);
  assert.equal(attList.body.attachments.length, 1);
});

test('CSV 与查账共享项目和行级范围，按角色移除金额字段', async () => {
  const adjustment = await clients.owner.v2('requestAndApprove', {
    kind: 'standalone', projectId: pA, accountId: acc, amountCent: 1234, payDate: '2026-12-11',
    counterparty: '合成付款方', reason: 'CSV 合成验收', requestKey: 'm1-csv-cash',
  });
  assert.ok(adjustment.ok, JSON.stringify(adjustment.body));
  const detail = await clients.owner.req(`/api/v2?resource=ledgerDetail&projectId=${pA}&businessNo=${adjustment.body.businessNo}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.amountCent, -1234);
  for (const role of ['admin', 'owner', 'finance', 'manager', 'site', 'employee']) {
    const response = await clients[role].req(`/api/v2/export?projectId=${pA}`);
    const source = await clients[role].v2('query', { projectId: pA, metric: 'items', item: null, browse: true });
    assert.equal(response.status, 200, role);
    assert.equal(source.status, 200, role);
    const [header, ...rows] = response.text.trimEnd().split('\r\n');
    const financial = ['admin', 'owner', 'finance'].includes(role);
    assert.equal(rows.length, source.body.items.length + (financial ? source.body.cashRecords.length : 0), role);
    assert.match(header, /业务日期.*业务号.*供应商.*签收人/);
    if (financial) {
      assert.match(header, /结算参考总额（元）.*现金变动（元）/);
      assert.ok(rows.some((row) => row.includes('"独立付款"') && row.includes('"-12.34"')), role);
    } else {
      assert.doesNotMatch(header, /结算|现金|实付/);
      assert.ok(rows.every((row) => !row.includes('合成付款方')), role);
    }
    if (role === 'manager') assert.doesNotMatch(header, /成本|单价|金额/);
    if (role === 'site') {
      assert.ok(rows.some((row) => row.includes('分配电缆') && row.includes('"33.00"')));
      assert.ok(rows.every((row) => !row.includes('未分配电缆')));
    }
    if (role === 'employee') assert.ok(rows.every((row) => !row.includes('分配电缆')));
  }
  const filtered = await clients.owner.req(`/api/v2/export?projectId=${pA}&keyword=${encodeURIComponent('分配电缆')}`);
  assert.equal(filtered.status, 200);
  assert.match(filtered.text, /分配电缆/);
  assert.doesNotMatch(filtered.text, /合成线管/);
  const denied = await clients.site.req(`/api/v2/export?projectId=${pB}`);
  assert.equal(denied.status, 403);
});
