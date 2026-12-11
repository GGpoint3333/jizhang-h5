import test from 'node:test';
import assert from 'node:assert/strict';
import {extractCandidate} from '../lib/v2-extract.mjs';
import {Candidate} from '../lib/v2.mjs';
import fc from 'fast-check';

test('synthetic purchase quantities and amounts', () => {
  const one=extractCandidate('一块电表65元',1,'2026-12-08');
  assert.equal(one.candidate.item,'电表');
  assert.equal(one.candidate.costCent,6500);
  const switchItem=extractCandidate('买三相四线开关2个，每个45元',1,'2026-12-08');
  assert.equal(switchItem.candidate.item,'三相四线开关');
  assert.equal(switchItem.candidate.costCent,9000);
});
test('multi purchase is explicitly blocked pending line review', () => {
  const result=extractCandidate('买电表1块65元，另买胶带2卷10元',1,'2026-12-08');
  assert.equal(result.question?.field,'items');
  assert.equal(result.candidate.items.length,2);
  assert.equal(result.candidate.costCent,7500);
});
test('multi-line contract rejects missing lines and wrong total',()=>{
  const c={projectId:1,businessDate:'2026-12-08',item:'合成电表',quantity:'1',unit:'块',
    buyUnitCent:null,costCent:7500,paidCent:null,supplier:null,recipient:null,settlementReferenceCent:null,
    accountId:null,oldDebt:null,prepay:null,items:[
      {item:'合成电表',quantity:'1',unit:'块',buyUnitCent:null,costCent:6500,settlementReferenceCent:null,recipient:null},
      {item:'合成胶带',quantity:'2',unit:'卷',buyUnitCent:null,costCent:1000,settlementReferenceCent:null,recipient:null}]};
  assert.equal(Candidate.safeParse(c).success,true);
  assert.equal(Candidate.safeParse({...c,costCent:6500}).success,false);
  assert.equal(Candidate.safeParse({...c,items:[c.items[0]]}).success,false);
  assert.equal(Candidate.safeParse({...c,items:[{...c.items[0],extra:'unknown'},c.items[1]]}).success,false);
});
test('unpunctuated and variant delimiters cannot silently truncate purchases',()=>{
  for(const text of ['买电表1块65元另买胶带2卷10元','买电表1块65元和胶带2卷10元','买电表1块65元、另买胶带2卷10元','买电表1块65元。另买胶带2卷10元']) {
    const r=extractCandidate(text,1,'2026-12-09');
    assert.equal(r.candidate.items?.length,2,text);
    assert.equal(r.candidate.costCent,7500,text);
  }
  const missing=extractCandidate('买电表1块65元另买胶带2卷',1,'2026-12-09');
  assert.equal(missing.question?.field,'items');
  assert.equal(missing.candidate.items?.[1].costCent,null);
  const full=extractCandidate('买电表1块65元另买胶带2卷10元，这单先付20元，另还昨天旧欠45元',1,'2026-12-09');
  assert.equal(full.candidate.costCent,7500);
  assert.equal(full.candidate.paidCent,2000);
  assert.equal(full.candidate.oldDebt?.amountCent,4500);
});
test('fixed-seed multi-item punctuation and cent conservation',()=>{
  fc.assert(fc.property(fc.integer({min:1,max:999}),fc.integer({min:1,max:999}),
    fc.constantFrom('','，','、','。','；'),(a,b,sep)=>{
      const r=extractCandidate(`买合成电表1块${a}元${sep}另买合成胶带2卷${b}元`,1,'2026-12-09');
      assert.equal(r.candidate.items?.length,2);
      assert.equal(r.candidate.costCent,(a+b)*100);
      assert.equal(r.candidate.items.reduce((n,line)=>n+line.costCent,0),r.candidate.costCent);
    }),{seed:20261209,numRuns:50});
});

test('计价单位不匹配或人数无计价口径时不推算总额', () => {
  for (const input of ['采购人工3人每工日200元', '采购人工3人单价200元', '买电线3卷每米20元']) {
    const result = extractCandidate(input, 1, '2026-12-11');
    assert.equal(result.candidate.costCent, null, input);
    assert.ok(result.question, input);
  }
  assert.equal(extractCandidate('买电线3卷每卷20元', 1, '2026-12-11').candidate.costCent, 6000);
  const clean = extractCandidate('12月11日，合同A-123，买电线3卷共60元，供应商合成电材', 1, '2026-12-11');
  assert.equal(clean.candidate.item, '电线');
  assert.equal(clean.candidate.supplier, '合成电材');
  assert.equal(clean.candidate.recipient, null);
});

test('Case 06 人数与无计价单位的结算单价不能生成结算总额', () => {
  const result = extractCandidate('2025年11月23号修打包箱人工2人1天，只有结算单价280元，数量和成本未填', 1, '2026-12-11');
  assert.equal(result.candidate.costCent, null);
  assert.equal(result.candidate.settlementReferenceCent, null);
  assert.ok(result.question);
  for (const [source, expected] of [
    ['人工2人，结算金额560元', 56000],
    ['人工2人，结算单价每人280元', 56000],
    ['人工2人，4工日，结算每工日280元', 112000],
    ['人工2人，结算每工日280元', null],
  ]) {
    assert.equal(extractCandidate(source, 1, '2026-12-11').candidate.settlementReferenceCent, expected, source);
  }
});

test('Case 07 代付和编号不会成为本单位实付', () => {
  const source = '2025年10月1号SBS改性沥青耐根穿刺防水卷材4.0mm，1000平方米，单价19.8元，供应商-甲代付（测试A90-07）';
  const result = extractCandidate(source, 1, '2026-12-11');
  assert.equal(result.candidate.costCent, 1980000);
  assert.equal(result.candidate.paidCent, null);
  assert.equal(result.evidence.paid, null);
  assert.equal(extractCandidate(source + '，我方本次已付120元', 1, '2026-12-11').candidate.paidCent, 12000);
});
