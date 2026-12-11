import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertSupportedNodeVersion } from '../lib/node-runtime.mjs';

test('运行时版本门禁拒绝低于 Node.js 22.16 的版本', () => {
  for (const version of ['20.19.0', '22.14.0', '22.15.9']) {
    assert.throws(() => assertSupportedNodeVersion(version), {
      message: `工程记账 H5 需要 Node.js 22.16 或更高版本，当前版本为 ${version}。`,
    });
  }
});

test('运行时版本门禁允许最低支持版本及后续主版本', () => {
  for (const version of ['22.16.0', '22.24.0', '23.0.0', '24.0.0']) {
    assert.doesNotThrow(() => assertSupportedNodeVersion(version));
  }
});
