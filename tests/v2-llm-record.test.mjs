import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { initSchema, openDb } from '../lib/db.mjs';
import { applyMigrations, bootstrapAdmin } from '../lib/auth.mjs';
import { adminCreateAccount, adminCreateProject, adminLinkAccount } from '../lib/v2-admin.mjs';
import { createAndSubmitDraft, decideDraft, counterpartyBalances, factQuery, requestAndApprove, projects } from '../lib/v2.mjs';
import { test } from 'node:test';
import { detectAdjustmentDirection, extractCandidate, refineRecordCandidate } from '../lib/v2-extract.mjs';
import { LlmRecordSchema, readLlmRecord, recordCandidate } from '../lib/v2-llm-record.mjs';

const today = '2026-12-12';
const line = {
  item: '弯头', spec: null, quantity: '3', unit: '个', buyUnitText: '0.433',
  settleUnitText: '0.625', costText: null, settlementText: null, recipient: '模拟签收人',
  categoryHint: '小料', workPart: '二层东侧', shiftNote: null, isZeroCostMemo: false, isBundledLumpSum: false,
};
const purchase = {
  kind: 'purchase', counterpartyKind: null, dateRelativePreset: 'yesterday', businessDate: today,
  dueDate: null, repayTo: null, contractTotalText: null, categoryHint: null, supplier: '供应商-甲',
  counterparty: null, recipient: null, paymentMode: 'none', paidAmountText: null, prepayAmountText: null,
  agentPayer: null, lumpSettlementText: null, oldDebtAmountText: null, oldDebtPayee: null,
  channel: null, itemSummary: null, adjustmentSpec: null, adjustmentLocation: null, adjustmentQuantity: null, adjustmentUnit: null,
  lines: [line], unparsedFragments: [],
};
const input = {
  projectId: 1, today, categoryNames: ['小料'], itemNames: [],
  text: '昨天从供应商-甲买弯头3个，进货单价0.433元，结算单价0.625元，用在二层东侧，模拟签收人签收。',
};
const config = { endpoint: 'https://model.example/v1', model: 'test-model', apiKey: 'synthetic-placeholder', timeoutMs: 5000 };

test('三位小数双单价、供货和签收不串列、施工部位与确定性日期', async () => {
  let calls = 0;
  const result = await readLlmRecord(config, input, { generate: async (options) => {
    calls++;
    assert.equal(options.maxRetries, 0);
    assert.deepEqual(JSON.parse(options.prompt), {
      text: input.text, today, categoryNames: ['小料'], itemNames: [],
    });
    return { object: purchase };
  } });
  const { candidate } = recordCandidate(result.record, input);
  assert.equal(calls, 1);
  assert.equal(result.status, 'OK');
  assert.deepEqual(
    [candidate.buyUnitMilli, candidate.costCent, candidate.settleUnitMilli, candidate.settlementReferenceCent],
    [4330, 130, 6250, 188],
  );
  assert.deepEqual([candidate.supplier, candidate.recipient, candidate.workPart, candidate.businessDate],
    ['供应商-甲', '模拟签收人', '二层东侧', '2026-12-11']);
});

test('严格结构涵盖资金方向并拒绝越界字段、无明细采购、无金额的收款', async () => {
  for (const kind of ['income', 'prepay', 'counterparty_out', 'counterparty_return', 'agent_repay']) {
    const record = { ...purchase, kind, lines: [], paidAmountText: '100',
      counterpartyKind: kind === 'counterparty_out' ? 'deposit_out' : null };
    const valid = LlmRecordSchema.parse(record);
    assert.equal(recordCandidate(valid, input).adjustment.amountCent, 10000);
  }
  assert.equal(LlmRecordSchema.safeParse({ ...purchase, lines: [] }).success, false);
  assert.equal(LlmRecordSchema.safeParse({ ...purchase, kind: 'income', lines: [] }).success, false);
  const result = await readLlmRecord(config, input, {
    generate: async () => ({ object: { ...purchase, accountId: 99 } }),
  });
  assert.deepEqual(result, { record: null, status: 'SCHEMA_INVALID' });
  assert.equal(detectAdjustmentDirection('今天收到测试甲方备用金100元').kind, 'income');
});

test('模型忽略取消时仍单次调用，五秒切回原话', async () => {
  let calls = 0;
  const start = performance.now();
  const hold = setTimeout(() => {}, 6200);
  try {
    const result = await readLlmRecord({ ...config, timeoutMs: 6000 }, input, {
      generate: () => {
        calls++;
        return new Promise(() => {});
      },
    });
    assert.deepEqual(result, { record: null, status: 'TIMEOUT' });
    assert.equal(calls, 1);
    assert.ok(performance.now() - start < 6000);
    assert.equal(extractCandidate(input.text, 1, today).sourceText, input.text);
  } finally {
    clearTimeout(hold);
  }
});

test('反算、打包与精确分冲突保留两个口径', () => {
  const offset = extractCandidate('买合成抵扣板2张共8元，用预付款抵扣2元', 1, today);
  assert.equal(offset.candidate.prepay.amountCent, 200);
  assert.equal(offset.candidate.paidCent, null);
  const infer = extractCandidate('买钢筋3根共10元', 1, today);
  assert.equal(infer.inferredPrice, true);
  assert.equal(infer.candidate.buyUnitMilli, 33333);
  const bundle = extractCandidate('买扫把2把、燕尾夹1盒，打包46元', 1, today);
  assert.deepEqual([bundle.candidate.quantity, bundle.candidate.unit, bundle.candidate.costCent, bundle.candidate.buyUnitMilli],
    ['1', '批', 4600, null]);
  const conflict = extractCandidate('买弯头3个每个0.433元共1.31元', 1, today);
  assert.deepEqual(conflict.priceConflicts, [{ index: 0, statedCent: 131, computedCent: 130 }]);
  assert.equal(conflict.candidate.costCent, null);
});

test('十个工地量词、半台班、供应商代付及单位错配', () => {
  for (const unit of ['台班', '把', '本', '批', '车', '扇', '天', '立方', '次', '罐']) {
    const result = extractCandidate(`买模拟材料2${unit}每${unit}3元`, 1, today);
    assert.deepEqual([result.candidate.unit, result.candidate.costCent], [unit, 600]);
  }
  for (const [raw, quantity] of [['租模拟机械1个台班共90元', '1'], ['租模拟机械半台班共90元', '0.5']]) {
    const result = extractCandidate(raw, 1, today);
    assert.deepEqual([result.candidate.quantity, result.candidate.unit], [quantity, '台班']);
  }
  const original = { ...input, text: input.text + ' 模拟代付人代付。' };
  const paid = recordCandidate({ ...purchase, paymentMode: 'agent', paidAmountText: '100', agentPayer: '模拟代付人' }, original);
  assert.deepEqual([paid.candidate.agentPayer, paid.candidate.paidCent], ['模拟代付人', null]);
  const mismatch = recordCandidate({ ...purchase, lines: [{ ...line, unit: '人' }] }, input);
  assert.equal(mismatch.candidate.costCent, null);
  assert.equal(refineRecordCandidate(mismatch, input.text).question.field, 'costCent');
});

// 使用隔离传输固定模型响应，验证 SDK、候选转换和实际过账。该组不计入模型提取准确率。
function simulatedTransport(record, original) {
  return {
    resolve: async () => [{ family: 4, address: '93.184.216.34' }],
    connect(url, options, receive) {
      const request = new EventEmitter();
      request.end = (body) => {
        const messages = JSON.parse(body).messages;
        assert.deepEqual(JSON.parse(body).response_format, { type: 'json_object' });
        assert.equal(JSON.parse(messages.at(-1).content).text, original);
        assert.match(messages[0].content, /dateRelativePreset/);
        const response = Readable.from([Buffer.from(JSON.stringify({
          id: 'test', object: 'chat.completion', created: 1, model: config.model,
          choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(record) }, finish_reason: 'stop' }],
        }))]);
        response.statusCode = 200;
        response.headers = {};
        receive(response);
      };
      return request;
    },
  };
}

const scenarios = [
  { text: '12月2号班组长-己签收了3个25ppr弯头，规格Φ25，进价0.433一个，结算1块5一个', date: '2025-12-02',
    detail: { item: '25ppr弯头', quantity: '3', unit: '个', spec: 'Φ25', recipient: '班组长-己', categoryHint: '项目部小料',
      buyUnitText: '0.433', settleUnitText: '1.5' }, expected: [4330, 130, 450] },
  { text: '11月10号施工员-丁签收围挡，规格2.8*1.8，一共25.2平方，成本单价20.1984，没有结算价', date: '2025-11-10',
    detail: { item: '围挡', spec: '2.8*1.8', quantity: '25.2', unit: '平方', recipient: '施工员-丁', categoryHint: '广告',
      buyUnitText: '20.1984', settlementText: '0' }, expected: [201984, 50900, 0] },
  { text: '2026年1月1号给新建东门铁艺大门付了5000预付款，锌钢电动的，合同总价8000，1套', date: '2026-01-01',
    fields: { kind: 'prepay', paidAmountText: '5000', contractTotalText: '8000', categoryHint: '广告',
      itemSummary: '铁艺大门预付款', adjustmentSpec: '锌钢电动', adjustmentLocation: '新建东门', adjustmentUnit: '套', adjustmentQuantity: '1' },
    amount: 500000 },
  { text: '10月20号夜班地库排水，施工员-丁对接，劳务-癸1和癸2共2个人，自家工人成本0，结算260一个人', date: '2025-10-20',
    detail: { item: '地库排水', quantity: '2', unit: '人', shiftNote: '夜班', recipient: '施工员-丁', workPart: '劳务-癸1和癸2',
      categoryHint: '人工', buyUnitText: '0', costText: '0', settleUnitText: '260' }, expected: [0, 0, 52000] },
  { text: '2025年8月12号机械队-丙的小松60锤干了半个台班，路灯电缆那块，单价1760，成本结算一样', date: '2025-08-12',
    fields: { supplier: '机械队-丙' },
    detail: { item: '小松60锤', quantity: '0.5', unit: '台班', workPart: '路灯电缆', categoryHint: '机械',
      buyUnitText: '1760', settleUnitText: '1760' }, expected: [17600000, 88000, 88000] },
  { text: '10月27号取现5万借给监理-丙，说好2月4号还给出资方-乙', date: '2025-10-27',
    fields: { kind: 'counterparty_out', counterpartyKind: 'loan_out', counterparty: '监理-丙', paidAmountText: '50000',
      dueDate: '2026-02-04', repayTo: '出资方-乙' }, amount: 5000000 },
  { text: '10月23号付了租房一个月押金1850块，退租能退回来', date: '2025-10-23',
    fields: { kind: 'counterparty_out', counterpartyKind: 'deposit_out', paidAmountText: '1850' }, amount: 185000 },
  { text: '10月1号进了1000平方4.0mm的SBS改性沥青耐根穿刺防水卷材，19.8一平方，供应商-甲代付的', date: '2025-10-01',
    fields: { agentPayer: '供应商-甲', supplier: '供应商-甲', paymentMode: 'agent' },
    detail: { item: 'SBS改性沥青耐根穿刺防水卷材', spec: '4.0mm', quantity: '1000', unit: '平方米', categoryHint: '防水费用',
      buyUnitText: '19.8' }, expected: [198000, 1980000, null] },
  { text: '10月28号买了4个床头柜，一共花了270块钱，记工具', date: '2025-10-28',
    detail: { item: '床头柜', quantity: '4', unit: '个', categoryHint: '工具', costText: '270' }, expected: [675000, 27000, null] },
  { text: '2026年1月17号中行收到出资方-乙打来的7万备用金，项目经理-甲收的', date: '2026-01-17',
    fields: { kind: 'income', paidAmountText: '70000', counterparty: '出资方-乙', recipient: '项目经理-甲', channel: '中行' },
    amount: 7000000 },
];

test('R01–R10 原句通过 SDK 模拟响应验证，核对 6 笔采购和 4 笔资金方向', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  initSchema(db);
  applyMigrations(db);
  const admin = { id: bootstrapAdmin(db, { loginSubject: 'record-test', displayName: '隔离测试', password: randomUUID() }), role: 'admin' };
  const projectId = adminCreateProject(db, admin, { code: 'test-r', name: '隔离项目' }).projectId;
  const accountId = adminCreateAccount(db, admin, { code: 'test-bank', name: '中行', kind: 'company' }).accountId;
  adminLinkAccount(db, admin, { projectId, accountId });
  const categoryNames = projects(db, admin)[0].categories;
  const emptyLine = Object.fromEntries(Object.keys(line).map((key) => [key, null]));
  for (const [index, scenario] of scenarios.entries()) {
    const { text, date, fields, detail, expected, amount } = scenario;
    const source = { ...input, text, projectId, categoryNames, today: '2026-01-18' };
    const record = { ...purchase, supplier: null, dateRelativePreset: 'none', businessDate: null, ...fields,
      lines: detail ? [{ ...emptyLine, ...detail, isZeroCostMemo: false, isBundledLumpSum: false }] : [] };
    const response = await readLlmRecord(config, source, { transport: simulatedTransport(record, text) });
    assert.equal(response.status, 'OK', 'R' + (index + 1));
    const mapped = recordCandidate(response.record, source);
    if (detail) {
      const { candidate } = refineRecordCandidate(mapped, text);
      assert.deepEqual([candidate.buyUnitMilli, candidate.costCent, candidate.settlementReferenceCent], expected);
      assert.equal(candidate.businessDate, date);
      assert.equal(candidate.item, detail.item);
      assert.equal(candidate.categoryName, detail.categoryHint === '项目部小料' ? '小料' : detail.categoryHint);
      assert.equal(candidate.recipient, detail.recipient ?? null);
      assert.equal(candidate.workPart, detail.workPart ?? null);
      assert.equal(candidate.spec, detail.spec ?? null);
      assert.equal(candidate.shiftNote, detail.shiftNote ?? null);
      // R08、R09 原话未提结算，先留空，再由测试人员按验收单补录。零金额另行确认。
      if (index === 7) candidate.settlementReferenceCent = 1980000;
      if (index === 8) candidate.settlementReferenceCent = 0;
      if (candidate.costCent === 0 || candidate.settlementReferenceCent === 0) candidate.isZeroMemo = true;
      const draft = createAndSubmitDraft(db, admin, { kind: 'purchase', candidate, sourceText: text, requestKey: randomUUID() });
      assert.equal(draft.status, 'pending');
      decideDraft(db, admin, { draftId: draft.draftId, expectedRevision: draft.revision, approved: true, note: null, requestKey: randomUUID() });
    } else {
      const a = mapped.adjustment;
      assert.equal(detectAdjustmentDirection(text)?.kind, fields.kind);
      assert.deepEqual([a.amountCent, a.payDate, a.kind], [amount, date, fields.kind]);
      const payment = { projectId, accountId, kind: a.kind, amountCent: a.amountCent, payDate: a.payDate,
        counterparty: a.counterparty || null, reason: a.reason, requestKey: randomUUID() };
      if (a.kind === 'counterparty_out') {
        // R07 未说收押金的对方，手动补录测试对方才能提交。
        payment.counterparty ||= '隔离测试出租人';
        Object.assign(payment, { lotKind: a.lotKind, dueDate: a.dueDate || null, repayTo: a.repayTo || null });
      }
      if (a.kind === 'prepay') {
        assert.equal(a.contractTotalCent - amount, 300000);
        assert.match(a.itemSummary, /广告.*铁艺大门预付款.*锌钢电动.*新建东门.*1套/);
        Object.assign(payment, { contractTotalCent: a.contractTotalCent, itemSummary: a.itemSummary });
      }
      if (a.kind === 'income') {
        assert.deepEqual([a.channel, a.payee, a.counterparty], ['中行', '项目经理-甲', '出资方-乙']);
        payment.payee = a.payee;
      }
      assert.equal(requestAndApprove(db, admin, payment).status, 'approved');
    }
  }
  const summary = counterpartyBalances(db, admin, projectId);
  assert.equal(summary.agentPayableCent, 1980000);
  assert.equal(summary.receivableCent, 5185000);
  assert.equal(summary.costCent, 2146030);
  const cash = factQuery(db, admin, { projectId, metric: 'cashNet', item: null });
  assert.deepEqual([cash.inflowCent, cash.outflowCent], [7000000, 5685000]);
});

test('UAT DeepSeek 根路径和 /v1 路径均仅发一次 JSON 请求', async () => {
  for (const suffix of ['', '/v1']) {
    const endpoint = 'https://api.deepseek.com' + suffix;
    const transport = simulatedTransport(purchase,input.text);
    const connect = transport.connect;
    let calls=0;
    transport.connect = (url,options,receive) => {
      calls++;
      assert.equal(url, endpoint + '/chat/completions');
      const req=connect(url,options,receive);
      const end=req.end;
      req.end=raw=>{
        assert.deepEqual(JSON.parse(raw).thinking,{type:'disabled'});
        end(raw);
      };
      return req;
    };
    const result=await readLlmRecord({...config,endpoint:endpoint+'/'},input,{transport});
    assert.equal(result.status,'OK');
    assert.equal(calls,1);
  }
});

test('UAT 账户筛选在入口和确认处均生效，缺失与歧义不回退总余额',async t=>{
  const { queryText,queryConfirm }=await import('../lib/v2-query.mjs');
  const db=openDb(':memory:');
  t.after(()=>db.close());
  initSchema(db);
  applyMigrations(db);
  const admin={id:bootstrapAdmin(db,{loginSubject:'uat-accounts',displayName:'测试主管',password:randomUUID()}),role:'admin'};
  const projectId=adminCreateProject(db,admin,{code:'uat',name:'合成项目'}).projectId;
  for(const [name,amountCent] of [['公司基本户',1500],['中行一户',2000],['中行二户',3000]]) {
    const accountId=adminCreateAccount(db,admin,{code:name,name,kind:'company'}).accountId;
    adminLinkAccount(db,admin,{projectId,accountId});
    requestAndApprove(db,admin,{kind:'income',accountId,amountCent,projectId,payDate:'2025-01-01',reason:'合成收款',requestKey:randomUUID()});
  }
  const base={projectId,conversationId:randomUUID()};
  const ask=text=>queryText(db,admin,{...base,text});
  const {intent}=await ask('查询公司基本户余额');
  const selected=queryConfirm(db,admin,{...base,intent});
  assert.equal(selected.closingBalances.totalCashBalanceCent,1500);
  assert.equal(selected.closingBalances.accounts.length,1);
  for(const name of ['微信','中行']) {
    const direct=await ask(name+'账户余额');
    const confirmed=queryConfirm(db,admin,{...base,intent:{...intent,filters:{...intent.filters,accountNames:[name]}}});
    for(const result of [direct,confirmed]){
      assert.equal(result.status,'empty');
      assert.match(result.message,/当前可用账户：公司基本户/);
      assert.equal(result.closingBalances,undefined);
      assert.equal(result.periodFlow,undefined);
    }
  }
});

test('08 R04 单行预付保留摘要和实付，缺金额、越权字段或多行不放行', () => {
  const raw = { ...purchase, kind: 'prepay', paidAmountText: 5000, contractTotalText: 8000,
    itemSummary: '', recipient: ' ', lines: [{ item: '铁艺大门', costText: 8000 }] };
  const parsed = LlmRecordSchema.parse(raw);
  assert.deepEqual(parsed.lines, []);
  assert.equal(parsed.itemSummary, '铁艺大门');
  assert.equal(recordCandidate(parsed, input).adjustment.amountCent, 500000);
  for (const patch of [{ paidAmountText: '' }, { paidAmountText: 0 }, { lines: [line, line] },
    { lines: [{ ...line, accountId: 1 }] }, { paidAmountText: 1.234 }]) {
    assert.equal(LlmRecordSchema.safeParse({ ...raw, ...patch }).success, false);
  }
});

test('08 R01 岗位前缀保留、R07 保证金与押金分流', () => {
  for (const name of ['施工员-丁', '班组长-己']) {
    const raw = { ...purchase, lines: [{ ...line, recipient: name.at(-1), buyUnitText: 0.433 }] };
    const parsed = LlmRecordSchema.parse(raw);
    assert.equal(recordCandidate(parsed, { ...input, text: name + '签收弯头' }).candidate.recipient, name);
  }
  for (const label of ['保证金', '履约保证金', '招标保证金', '押金']) {
    assert.equal(detectAdjustmentDirection('昨天付了' + label + '500元').lotKind,
      label === '押金' ? 'deposit_out' : 'bond_out');
  }
  assert.equal(detectAdjustmentDirection('收回履约保证金500元').kind, 'counterparty_return');
});
