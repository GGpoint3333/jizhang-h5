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
test('frozen synthetic omitted verbs, quantity money, settlement and unrelated tail',()=>{
  for(const text of ['买电表1块65元，胶带2卷共10元','买电表1块65元另胶带2卷10元']){
    const r=extractCandidate(text,1,'2026-12-09');
    assert.deepEqual(r.candidate.items.map(x=>[x.item,x.costCent]),[['电表',6500],['胶带',1000]]);
  }
  assert.equal(extractCandidate('买水表1块88元',1,'2026-12-09').candidate.costCent,8800);
  const settle=extractCandidate('买水泥10袋，约定一口价结算600元',1,'2026-12-09');
  assert.equal(settle.candidate.settlementReferenceCent,60000);
  assert.equal(settle.candidate.costCent,null);
  assert.equal(extractCandidate('买电表1块65元，顺便说一下明天开会',1,'2026-12-09').question?.field,'unattributed');
});
