import test from 'node:test';
import assert from 'node:assert/strict';
import {extractCandidate} from '../lib/v2-extract.mjs';
import {Candidate} from '../lib/v2.mjs';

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
