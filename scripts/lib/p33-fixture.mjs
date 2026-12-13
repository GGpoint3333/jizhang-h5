import { randomUUID as uuid, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { initSchema, openDb } from '../../lib/db.mjs';
import { applyMigrations, bootstrapAdmin, createUser } from '../../lib/auth.mjs';
import { adminCreateAccount, adminCreateProject, adminLinkAccount } from '../../lib/v2-admin.mjs';
import { grantRole, requestAndApprove, createDraft, submitDraft, decideDraft } from '../../lib/v2.mjs';
import { units4 } from '../../lib/money.mjs';

function sealed(path, hash) {
  const data = readFileSync(path);
  assert.equal(createHash('sha256').update(data).digest('hex'), hash, '评测来源与封存版本不同');
  return data;
}

function cents(n) {
  const [,whole,frac = ''] = /^(\d+)(?:\.(\d+))?$/.exec(String(n));
  return Number(whole) * 100 + Number(frac.padEnd(2,'0').slice(0,2)) + Number(frac[2] >= '5');
}

// Both source files stay outside git. Never read deployment settings or a persistent DB.
export async function fixture(workbook, task) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(sealed(workbook, '7deb9c5d37f6391da05ca8f6a27c607000fbc14176327a58c4df149321cbfcc6'));
  const blind = sealed(task, '8aa4ec3a2b9a6528c771c96a90686ab511926d33cd0f19056b4c5c99ca7301c5').toString()
    .split(/\r?\n/).filter(s => s.startsWith('| **B')).map(s => s.split('|').map(v => v.trim()));
  assert.equal(blind.length, 30);
  const db = openDb(':memory:');
  initSchema(db);
  applyMigrations(db);
  const admin = { id: bootstrapAdmin(db, { loginSubject: 'p33-admin', displayName: '审批员', password: uuid() }), role: 'admin' };
  const projectId = adminCreateProject(db, admin, { name: '项目 A', code: 'p33' }).projectId;
  const actors = {};
  for (const role of ['owner','finance','manager','outside']) {
    const user = { role: ['outside','manager'].includes(role) ? 'material' : role };
    user.id = createUser(db, admin, { loginSubject: 'p33-' + role, displayName: role, role: user.role, password: uuid() });
    if (role !== 'outside') grantRole(db, admin, { userId: user.id, projectId, role });
    actors[role] = user;
  }
  const accounts = {};
  for (const name of ['微信','中行']) {
    const { accountId } = adminCreateAccount(db, admin, { name, code: 'p33-' + name, kind: 'company' });
    adminLinkAccount(db, admin, { projectId, accountId });
    accounts[name] = accountId;
  }
  const source = new Map();
  for (let i = 1; i <= 90; i++) {
    const [,seq,cat,dt,item,spec,,unit,qty,buy,settle,cost,ref,recipient,part,supplier] = book.worksheets[1].getRow(i+3).values;
    assert.equal(seq,i);
    const businessDate = dt.match(/\d+/g).slice(0,3).map(x => x.padStart(2,'0')).join('-');
    const costCent = cents(cost);
    const settlementReferenceCent = cents(ref);
    // Expense accounts are synthetic. Income uses the actual anonymized channel.
    const income = i >= 82 && i <= 86;
    const accountId = accounts[income ? spec : i % 2 ? '微信' : '中行'];
    assert.ok(accountId);
    const adjust = (kind, amountCent, extra = {}) => requestAndApprove(db, admin, {
      projectId, accountId, kind, amountCent, payDate: businessDate, reason: item, requestKey: uuid(), ...extra,
    });
    const categoryName = i === 90 ? '其他杂费' : cat === '项目部小料' ? '小料' : cat;
    source.set(i, { item, businessDate, categoryName, spec: spec || null, qty, unit, costCent, settlementReferenceCent,
      buyUnitMilli: buy == null ? null : units4(buy), recipient: recipient || null, supplier: supplier || null });
    if (income) adjust('income', settlementReferenceCent);
    else if (i === 18) adjust('prepay', costCent, { contractTotalCent: 800000, itemSummary: item });
    else if ([40,43,45,70,87,88,89].includes(i)) adjust('counterparty_out', costCent, {
      lotKind: i === 43 ? 'loan_out' : [40,70].includes(i) ? 'deposit_out' : 'bond_out',
      counterparty: supplier || item, ...(i === 43 && { repayTo: '出资方-乙' }),
      ...(i === 45 && { agentPayer: '供应商-甲', accountId: undefined }),
    });
    else {
      const paid = i !== 55 && costCent > 0;
      const candidate = { projectId, businessDate, item, spec: spec || null, categoryName,
        quantity: String(qty ?? 1), unit: unit || '笔', costCent, settlementReferenceCent,
        buyUnitCent: null, buyUnitMilli: source.get(i).buyUnitMilli,
        settleUnitMilli: settle == null || qty == null || (settlementReferenceCent === 0 && settle > 0) ? null : units4(settle),
        recipient: recipient || null, supplier: supplier || null, workPart: part || null,
        shiftNote: i === 49 ? '源数量缺失，1笔不代表工程量' : [23,25].includes(i) ? '夜班' : null,
        isZeroMemo: costCent === 0 || settlementReferenceCent === 0, oldDebt: null, prepay: null,
        paidCent: paid ? costCent : null, accountId: paid ? accountId : null, ...(i === 55 && { agentPayer: supplier }) };
      const draft = createDraft(db, admin, { candidate, kind: 'purchase', sourceText: null });
      const p = submitDraft(db, admin, { draftId: draft.draftId, expectedRevision: draft.revision, requestKey: uuid() });
      decideDraft(db, admin, { draftId: p.draftId, expectedRevision: p.revision, requestKey: uuid(), approved: true, note: null });
    }
  }
  const questions = Array.from({ length:100 }, (_,i) => book.worksheets[13].getRow(i+4).getCell(4).text);
  return { db, actors, projectId, source, questions, blind };
}
