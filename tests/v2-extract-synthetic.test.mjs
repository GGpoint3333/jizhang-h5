import test from 'node:test';
import assert from 'node:assert/strict';
import {extractCandidate} from '../lib/v2-extract.mjs';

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
});
