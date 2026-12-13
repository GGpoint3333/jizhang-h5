// node scripts/eval-p33.mjs <sealed.xlsx> <04.md> [--verbose]
// Simulated L1 contract tests, not a measure of live model accuracy.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mock } from 'node:test';
import { fixture } from './lib/p33-fixture.mjs';
import { blindCases, workbookCases } from './lib/p33-cases.mjs';
import { queryText, queryConfirm } from '../lib/v2-query.mjs';
import { MONEY_KEYS } from '../lib/v2-project.mjs';
import { roleOf } from '../lib/v2-policy.mjs';
import { units } from '../lib/money.mjs';

const { db, actors, projectId, source, questions, blind } = await fixture(...process.argv.slice(2));
assert.deepEqual([blindCases.length,workbookCases.length],[30,100]);
mock.timers.enable({ apis:['Date'], now:new Date('2026-01-27T04:00:00Z') });
process.env.JIZHANG_LLM_API_KEY = randomUUID();
db.prepare(`UPDATE model_config SET enabled=1, endpoint='https://example.invalid/v1',
  model_version='isolated',api_key_ref='JIZHANG_LLM_API_KEY' WHERE id=1`).run();

// The simulated model chooses its route from the question alone, without case IDs
// or expected results. Entities/metrics are injected fixtures for deterministic replay.
function simulatedRoute(text) {
  if (/核对|逐条重算/.test(text)) return 'reconcile';
  if (/成本最高|前三个/.test(text)) return 'rank';
  if (/往来余额|应收往来|代付应付|两个账户|哪些渠道|备用金\+保证金|算不算项目费用|账户余额/.test(text)) return 'cashSummary';
  if (/按位置|按部位|明细|采购记录|查一下.*哪|小松|怎样|为什么|有没有|拆除|带锤|单价|各多少平方|两笔|预付款|进价|那笔/.test(text)) return 'items';
  if (/花了多少成本|大类|总成本|一共.*成本|结算各是|成本.*一共|多少人天、结算|用了几个台班|签收单位|人数最多|对接人|按分类汇总|合并|并进|SBS防水卷材|防水费用汇总/.test(text)) return 'aggregate';
  return 'items';
}

function proposal(c) {
  return { intentType:c.route, basis:c.basis || 'cost', metric:c.metric || (c.route === 'aggregate' ? 'costVsSettlement' : 'lineList'),
    sort:c.sort || { by:null, order:null }, groupBy:c.groupBy || 'none', limit:c.limit || null,
    period:{ kind:'all', dateFrom:null, dateTo:null, relativePreset:'none' },
    filters:{ category:null, recipient:null, supplier:null, spec:null, businessNo:null, itemKeyword:null, docKind:null, ...c.filters } };
}

function noMoney(obj) {
  for (const [k,v] of Object.entries(obj)) {
    assert.ok(!MONEY_KEYS.has(k) && !/(Cent|Milli|Price|Amount)$/.test(k), 'manager leak ' + k);
    if (v && typeof v === 'object') noMoney(v);
  }
}
const sorted = rows => rows.map(r => JSON.stringify(r)).sort();
const sum = (rows,k) => rows.reduce((n,r)=>n+r[k],0);
const tuple = r => [r.businessDate,r.item,r.spec || null,r.qtyHundredth,r.unit,r.recipient || null];
function checkLines(c,r,manager) {
  const expected = c.ids.map(i => source.get(i));
  assert.equal(r.recordCount,c.ids.length);
  assert.equal(r.rows.length,c.ids.length);
  const kind = c.filters.docKind;
  if (kind) {
    const actual = r.rows.map(x => [x.businessDate,x.item,x.kind,x.amountCent ?? -x.principalCent]);
    assert.deepEqual(sorted(actual),sorted(expected.map(x => [x.businessDate,x.item,kind,
      kind === 'income' ? x.settlementReferenceCent : -x.costCent])));
    if (kind === 'prepay') assert.deepEqual([r.rows[0].contractTotalCent,r.rows[0].contractGapCent],[800000,300000]);
    if (kind === 'counterparty_out' && c.ids.includes(87)) {
      assert.deepEqual(r.rows.map(x=>x.supplier).sort(),['供应商-甲','相关人-寅','出资方-乙'].sort());
      assert.equal(r.cashChangeCent,-3000000);
    }
    if (kind === 'income') assert.equal(r.cashChangeCent,sum(expected,'settlementReferenceCent'));
    return;
  }
  const project = x => manager ? tuple(x) : [...tuple(x),x.categoryName,x.costCent,x.settlementReferenceCent,x.buyUnitMilli];
  const gold = expected.map(x=>project({ ...x,qtyHundredth:units(x.qty ?? 1),unit:x.unit || '笔' }));
  assert.deepEqual(sorted(r.rows.map(project)),sorted(gold));
  if (manager) return;
  if (c.ids.includes(55)) assert.equal(r.rows.find(x=>x.item===source.get(55).item).supplier,'供应商-甲');
  const totals = r.summary || r.itemTotals;
  const [cost,settle] = c.total || [sum(expected,'costCent'),sum(expected,'settlementReferenceCent')];
  assert.deepEqual([totals.costCent,totals.settlementCent,totals.diffCent],[cost,settle,settle-cost]);
  if (new Set(expected.map(x=>x.unit)).size === 1) {
    assert.equal(totals.quantityHundredth,expected.reduce((n,x)=>n+units(x.qty ?? 1),0));
  } else if (expected.every(x=>x.unit)) assert.equal(totals.quantityHundredth,undefined);
  if (c.groupBy) {
    const field = c.groupBy === 'date' ? 'businessDate' : c.groupBy;
    const groups = Map.groupBy(expected,x=>x[field]);
    assert.equal(r.groups.length,groups.size);
    for (const g of r.groups) {
      const lines = groups.get(g.key);
      assert.deepEqual([g.count,g.costCent,g.settlementCent],[lines.length,sum(lines,'costCent'),sum(lines,'settlementReferenceCent')]);
    }
  }
}

function checkCash(r,early=false) {
  const b=r.closingBalances;
  assert.equal(r.asOfDate,early?'2026-01-18':'2026-01-27');
  assert.deepEqual([b.receivableTotalCent,b.agentPayableOutstandingCent,b.prepayUnappliedCent],
    [early?8190000:12558000, early?1980000:6348000,500000]);
  assert.deepEqual(b.receivableOutstandingCent,{ depositCent:190000,bondCent:early?3000000:7368000,loanOutCent:5000000 });
  assert.deepEqual(b.lots.filter(l=>l.direction==='payable').map(l=>[l.counterparty,l.outstandingCent]).sort(),
    (early?[1980000]:[1980000,4368000]).map(n=>['供应商-甲',n]));
  const loan=b.lots.find(l=>l.lotKind==='loan_out');
  assert.deepEqual([loan.counterparty,loan.repayTo,loan.outstandingCent],['监理-丙','出资方-乙',5000000]);
  assert.deepEqual(r.periodFlow,{ cashInflowCent:27000000,cashOutflowCent:18350078,periodNetCashCent:8649922 });
  assert.equal(b.totalCashBalanceCent,8649922);
  assert.deepEqual(b.accounts.map(a=>[a.accountName,a.inflowCount,a.cashInflowCent,a.cashOutflowCent,a.balanceCent]),
    [['微信',3,15000000,11809658,3190342],['中行',2,12000000,6540420,5459580]]);
}

async function score(c, text, role, id) {
  const actor=actors[role];
  assert.equal(roleOf(db,actor,projectId),role==='outside'?null:role);
  const input={projectId,conversationId:randomUUID()};
  const model=proposal(c);
  const confirm=(intent,who=actor)=>queryConfirm(db,who,{...input,intent});
  let called=false;
  const run=()=>queryText(db,actor,{...input,text},{generate:async ({prompt})=>{
    called=true;
    assert.equal(JSON.parse(prompt).text,text);
    return {object:{ ...model, intentType:simulatedRoute(text) }};
  }});
  if (c.denied) {
    await assert.rejects(run,{ code:'DENIED' });
    assert.equal(called,false);
    assert.throws(()=>confirm({...model,projectId}),{code:'DENIED'});
    return;
  }
  const env=await run();
  if (c.missing) {
    assert.equal(called,false);
    for (const x of [env,confirm({...model,projectId})]) {
      assert.equal(x.status,'missing');
      assert.deepEqual(Object.keys(x).sort(),['message','projectId','queryId','status']);
    }
    return;
  }
  if (c.route==='clarify') {
    assert.equal(env.status,'needDateClarification');
    assert.equal(env.decision,'CONFIRM_REQUIRED');
    assert.equal(called,false);
    return;
  }
  assert.equal(env.status,'confirmRequired');
  assert.equal(env.parseSource,'l1_llm');
  assert.equal(env.needsInput,false);
  assert.equal(env.intent.intentType,c.route);
  assert.equal(env.intent.metric,model.metric);
  assert.equal(confirm(env.intent,actors.outside).status,'missing');
  if (role!=='manager' && (c.route!=='items' || c.metric==='buyUnit')) {
    assert.throws(()=>confirm(env.intent,actors.manager),{code:'DENIED'});
  }
  const r=confirm(env.intent);
  if (role==='manager') { noMoney(env); noMoney(r); }
  if (c.empty) {
    assert.equal(r.periodFrom,c.empty);
    assert.equal(r.periodTo,id==='B24'?'2026-03-31':c.empty);
    assert.equal(r.status,'empty');
    assert.equal(r.message,'当前条件下未查到相关记录');
    assert.equal(r.rows,undefined);
    return;
  }
  assert.equal(r.status,'ok');
  const boundary = { B03:['2025-10-01','2025-10-31'], B04:['2025-11-01','2025-11-30'],
    B05:['2025-12-01','2025-12-31'], B09:['2025-01-01','2025-12-31'] }[id];
  if (boundary) assert.deepEqual([r.periodFrom,r.periodTo],boundary);
  if (c.route==='rank') {
    assert.deepEqual(r.rows.map(x=>[x.rank,x.label,x.valueCent]),c.limit===1 ?
      [[1,'钢筋网片 6*200',385000]] : [[1,'防水费用',4029000],[2,'其他杂费',2969500],[3,'项目部其他',1985200]]);
  } else if (c.route==='cashSummary') {
    checkCash(r);
    if (id==='T95') {
      const tender=r.closingBalances.lots.filter(l=>l.lotKind==='bond_out' && l.businessDate==='2026-01-17');
      assert.equal(tender.length,3);
      assert.equal(r.periodFlow.cashInflowCent+sum(tender,'outstandingCent'),30000000);
    }
  } else if (c.route==='reconcile') {
    assert.deepEqual([r.checkedCount,r.issueCount,r.issues],[9,0,[]]);
  } else checkLines(c,r,role==='manager');
  if (id==='T38') {
    const rates = [...new Set(r.rows.map(x=>x.buyUnitMilli))].sort((a,b)=>a-b);
    assert.deepEqual(rates,[9600000,17600000]);
  }
  if (id==='T45') assert.deepEqual(r.groups.map(x=>x.costCent).sort((a,b)=>a-b),[44100,100000,200400,2625000]);
  if (id==='T58') assert.match(r.rows[0].shiftNote,/源数量缺失/);
  if (id==='T28') assert.equal(sum(r.rows.filter(x=>x.shiftNote==='夜班'),'qtyHundredth'),400);
}

// Do not award exact answer credit for source-only classifications, absent unit
// semantics or a mixed-direction grand total derived only in the verifier.
const manual = new Set(['T46','T66','T70','T80','T87','T95']);
const counts={pass:0,review:0,fail:0};
for (const [prefix,cases] of [['B',blindCases],['T',workbookCases]]) {
  for (const [i,c] of cases.entries()) {
    const id=prefix+String(i+1).padStart(2,'0');
    const row=prefix==='B'?blind[i]:null;
    if (row) assert.equal(row[1],'**'+id+'**');
    const role=row ? (row[2]==='无项目权限用户'?'outside':row[2]) : 'owner';
    try {
      // Trailing annotations belong to the test harness, not the utterance. In particular
      // the B29 annotation itself contains the blocked word 金额.
      const text=row ? row[3].replace(/（(?:负例：空结果|缺年份边界|权限负例|合法非金额查询|跨项目权限负例)）$/u,'') : questions[i];
      await score(c,text,role,id);
      const state=manual.has(id)?'review':'pass';
      counts[state]++;
      if (process.argv.includes('--verbose') || manual.has(id)) console.log(id,role,c.route,state);
    } catch (err) {
      counts.fail++;
      console.error(id,role,c.route,err.message.slice(0,230));
    }
  }
}
const early=proposal({route:'cashSummary',metric:'netCash',basis:'cash'});
early.period={kind:'range',relativePreset:'none',dateFrom:'2015-01-01',dateTo:'2026-01-18'};
checkCash(queryConfirm(db,actors.owner,{projectId,conversationId:randomUUID(),intent:{...early,projectId}}),true);
for (const question of ['2025年13月成本','2025年2月末成本','2025年10月至2025年12月成本','2025年2月30号成本']) {
  const x=await queryText(db,actors.owner,{projectId,conversationId:randomUUID(),text:question},
    {generate:async()=>{ throw new Error('invalid date reached L1'); }});
  assert.equal(x.status,'needDateClarification');
}
db.close();
mock.timers.reset();
console.log('Simulated L1 structured facts, not live accuracy',counts);
if (counts.fail || counts.pass<124) process.exitCode=1;
