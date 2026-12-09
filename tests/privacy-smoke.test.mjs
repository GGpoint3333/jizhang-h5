import test from 'node:test';
import assert from 'node:assert/strict';
import {units,money} from '../lib/money.mjs';
test('synthetic money smoke',()=>assert.equal(money(units('12.34')),'12.34'));
