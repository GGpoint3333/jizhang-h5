import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { backup, DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { applyMigrations, bootstrapAdmin, createUser } from '../lib/auth.mjs';
import { backupDb } from '../lib/backup.mjs';
import { initSchema, openDb } from '../lib/db.mjs';
import { isPublicAddress, normalizeModelEndpoint, pinnedModelFetch, resolveModelEndpoint } from '../lib/v2-model-gateway.mjs';
import { readModelConfig, saveModelConfig, testModelConfig } from '../lib/v2-model-config.mjs';
import { DEFAULT_MODEL_KEY_PATH, loadModelKey } from '../lib/v2-model-secret.mjs';
import { restoreSnapshot } from '../scripts/restore.mjs';

const validIp = { address: '8.8.8.8', family: 4 };
const resolve = async () => [validIp];
const requestData = {
  providerType: 'openai_compatible', endpoint: 'https://models.example.com/v1/', model: 'test-model',
  timeoutMs: 1000, enabled: true,
};
const syntheticKey = 'synthetic-only-' + randomUUID();

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'jizhang-model-'));
  const businessDir = join(dir, 'business');
  const secrets = join(dir, 'secrets');
  mkdirSync(businessDir);
  mkdirSync(secrets, { mode: 0o700 });
  const preserved = ['JIZHANG_LLM_KEY_PATH', 'JIZHANG_LLM_API_KEY', 'JIZHANG_HWM_DB', 'JIZHANG_JOURNAL_DB'];
  const original = Object.fromEntries(preserved.map((key) => [key, process.env[key]]));
  process.env.JIZHANG_LLM_KEY_PATH = join(secrets, 'override.key');
  delete process.env.JIZHANG_LLM_API_KEY;
  delete process.env.JIZHANG_HWM_DB;
  delete process.env.JIZHANG_JOURNAL_DB;
  const db = openDb(join(businessDir, 'db.sqlite'));
  initSchema(db);
  applyMigrations(db);
  const admin = { id: bootstrapAdmin(db, { loginSubject: 'model-admin', displayName: '合成超管', password: randomUUID() }), role: 'admin' };
  const owner = { id: createUser(db, admin, { loginSubject: 'model-owner', displayName: '合成老板', role: 'owner', password: randomUUID() }), role: 'owner' };
  let open = true;
  const close = () => { if (open) { db.close(); open = false; } };
  t.after(() => {
    close();
    for (const key of preserved) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db, admin, owner, secrets, businessDir, close };
}

const save = (db, user, patch = {}) => saveModelConfig(db, user, { ...requestData, requestKey: randomUUID(), ...patch }, { resolve });

test('配置仅超管可读写，密钥只写 0600 文件，审计、日志和备份不包含明文', async (t) => {
  const { dir, db, admin, owner, secrets, businessDir } = fixture(t);
  assert.throws(() => readModelConfig(db, owner), /DENIED/);
  await assert.rejects(save(db, owner, { apiKey: syntheticKey }), /DENIED/);
  await assert.rejects(testModelConfig(db, owner), /DENIED/);
  await assert.rejects(save(db, admin), /KEY_REQUIRED_ON_ENDPOINT_CHANGE/);
  const requestKey = randomUUID();
  const result = await save(db, admin, { requestKey, apiKey: syntheticKey });
  assert.equal(result.hasKey, true);
  assert.equal(result.keyMask, '••••••••');
  assert.equal(result.endpoint, 'https://models.example.com/v1');
  assert.equal(readModelConfig(db, admin).keySource, 'file');
  assert.equal(JSON.stringify(result).includes(syntheticKey), false);
  assert.equal(DEFAULT_MODEL_KEY_PATH, '/var/lib/jizhang-h5/secrets/llm.key');
  const [file] = readdirSync(secrets);
  assert.equal(file, 'override.key');
  assert.equal(statSync(join(secrets, file)).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(join(secrets, file), 'utf8')).key, syntheticKey);
  assert.equal((await save(db, admin, { requestKey, apiKey: syntheticKey })).replay, true);
  await assert.rejects(save(db, admin, { requestKey, timeoutMs: 1500, apiKey: syntheticKey }), /KEY_CONFLICT/);
  await assert.rejects(save(db, admin, { endpoint: 'https://other.example.com/v1' }), /KEY_REQUIRED_ON_ENDPOINT_CHANGE/);
  await assert.rejects(save(db, admin, { timeoutMs: 5001, apiKey: syntheticKey }), /BAD_INPUT/);
  const snapshotPath = join(dir, 'copy.sqlite');
  await backupDb(db, snapshotPath);
  const journal = new DatabaseSync(join(businessDir, 'journal', 'journal.db'));
  try {
    const screens = [
      db.prepare('SELECT * FROM model_config').all(),
      db.prepare('SELECT * FROM audit_log').all(),
      db.prepare('SELECT * FROM v2_request').all(),
      journal.prepare('SELECT payload_json,result_json FROM journal').all(),
    ];
    for (const rows of screens) assert.equal(JSON.stringify(rows).includes(syntheticKey), false);
    assert.equal(readFileSync(snapshotPath).includes(syntheticKey), false);
  } finally { journal.close(); }

  const rotated = await save(db, admin, { endpoint: 'https://other.example.com/v1', apiKey: syntheticKey + '2' });
  assert.equal(rotated.endpoint, 'https://other.example.com/v1');
  assert.equal(readdirSync(secrets).length, 1);
  assert.equal(readdirSync(secrets)[0], file);
  assert.equal(JSON.parse(readFileSync(join(secrets, file), 'utf8')).key, syntheticKey + '2');
  const ref = db.prepare('SELECT api_key_ref FROM model_config').get().api_key_ref;
  chmodSync(join(secrets, readdirSync(secrets)[0]), 0o644);
  assert.throws(() => loadModelKey(db, ref), /MODEL_SECRET_PATH/);
});

test('密钥目录不可写时可绑定只读环境变量，地址切换须重新确认密钥', async (t) => {
  const { db, admin, secrets, businessDir } = fixture(t);
  chmodSync(secrets, 0o500);
  process.env.JIZHANG_LLM_API_KEY = syntheticKey;
  await assert.rejects(save(db, admin, { apiKey: syntheticKey + 'wrong' }), /MODEL_KEY_READ_ONLY/);
  assert.equal((await save(db, admin, { apiKey: syntheticKey })).keySource, 'environment');
  assert.equal((await save(db, admin, { model: 'different-model' })).hasKey, true);
  await assert.rejects(save(db, admin, { endpoint: 'https://other.example.com/v1' }), /KEY_REQUIRED_ON_ENDPOINT_CHANGE/);
  const invalid = join(businessDir, 'secret');
  mkdirSync(invalid, { mode: 0o700 });
  process.env.JIZHANG_LLM_KEY_PATH = join(invalid, 'llm.key');
  await assert.rejects(save(db, admin, { apiKey: syntheticKey }), /MODEL_SECRET_PATH/);
});

test('HTTPS 地址归一化，DNS 解析约束和请求地址绑定适用于 IPv4 和 IPv6', async () => {
  assert.equal(normalizeModelEndpoint('https://EXAMPLE.com:443/v1/'), 'https://example.com/v1');
  for (const address of ['127.0.0.1', '10.2.3.4', '100.64.0.2', '169.254.169.254', '192.0.0.1', '192.0.2.2',
    '198.18.0.1', '224.0.0.1', '::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1', '2001:db8::1']) {
    assert.equal(isPublicAddress(address), false, address);
  }
  assert.equal(isPublicAddress('2606:4700:4700::1111'), true);
  for (const url of ['http://example.com', 'https://localhost', 'https://user@example.com', 'https://example.com/?key=x',
    'https://example.com/#', 'https://127.1/v1', 'https://[::1]', 'https://internal.home.arpa', 'https://example.com.']) {
    assert.throws(() => normalizeModelEndpoint(url), /INVALID_ENDPOINT/, url);
  }
  await assert.rejects(resolveModelEndpoint('https://example.com', AbortSignal.timeout(1000), async () => [
    validIp, { address: '::1', family: 6 },
  ]), /INVALID_ENDPOINT/);
  let calls = 0;
  const fetch = pinnedModelFetch('https://example.com/v1', {
    resolve: async () => [{ address: '10.0.0.1', family: 4 }],
    connect: () => { calls += 1; },
  });
  await assert.rejects(fetch('https://other.example.com/v1/chat/completions', { method: 'POST' }), /INVALID_ENDPOINT/);
  await assert.rejects(fetch('https://example.com/v1/chat/completions', { method: 'POST' }), /INVALID_ENDPOINT/);
  assert.equal(calls, 0);
});

function mockConnect({ status = 200, assertRequest = () => {}, waitForAbort = false }) {
  return (url, options, receive) => {
    assert.equal(url, 'https://models.example.com/v1/chat/completions');
    options.lookup('models.example.com', {}, (err, address, family) => {
      assert.ifError(err);
      assert.equal(address, validIp.address);
      assert.equal(family, 4);
    });
    const req = new EventEmitter();
    req.end = (raw) => {
      assertRequest(JSON.parse(raw), options.headers);
      if (waitForAbort) {
        const pending = setTimeout(() => {}, 1500);
        options.signal.addEventListener('abort', () => { clearTimeout(pending); req.emit('error', options.signal.reason); }, { once: true });
        return;
      }
      const response = Readable.from([Buffer.from(JSON.stringify({
        id: 'test-completion', object: 'chat.completion', created: 1, model: 'test-model',
        choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      }))]);
      response.statusCode = status;
      response.headers = status === 302 ? { location: 'https://other.example.com' } : {};
      receive(response);
    };
    return req;
  };
}

test('真实 SDK 只发固定探测文本，校验重定向拒绝与总超时', async (t) => {
  const { db, admin } = fixture(t);
  await save(db, admin, { apiKey: syntheticKey });
  let attempts = 0;
  const connect = mockConnect({ assertRequest(body, headers) {
    attempts += 1;
    assert.equal(headers.authorization, 'Bearer ' + syntheticKey);
    assert.equal(body.model, 'test-model');
    assert.deepEqual(body.messages, [{ role: 'user', content: 'Reply with OK.' }]);
  } });
  assert.equal((await testModelConfig(db, admin, { resolve, connect })).ok, true);
  assert.equal(attempts, 1);
  await assert.rejects(testModelConfig(db, admin, { resolve, connect: mockConnect({ status: 302 }) }), /MODEL_TEST_FAILED/);
  await assert.rejects(testModelConfig(db, admin, { resolve, connect: mockConnect({ waitForAbort: true }) }), /MODEL_TEST_TIMEOUT/);
});

test('业务库快照和日志恢复模型配置引用，不将明文写入快照', async (t) => {
  const { dir, db, admin, businessDir, close } = fixture(t);
  const snapshotFile = join(dir, 'snapshot.sqlite');
  await backup(db, snapshotFile);
  await save(db, admin, { apiKey: syntheticKey });
  close();
  const dbFile = join(businessDir, 'db.sqlite');
  const restored = restoreSnapshot({ dbFile, snapshotFile });
  assert.ok(restored.replayed.some((r) => r.action === 'saveModelConfig'));
  const recovered = openDb(dbFile);
  try {
    assert.equal(readModelConfig(recovered, admin).hasKey, true);
    assert.equal(readModelConfig(recovered, admin).endpoint, 'https://models.example.com/v1');
  } finally { recovered.close(); }
});

test('固定密钥路径轮换失败恢复旧配置，引用错位不加载密钥', async (t) => {
  const { db, admin, secrets } = fixture(t);
  const path = join(secrets, 'override.key');
  await save(db, admin, { apiKey: syntheticKey });
  const original = readFileSync(path, 'utf8');
  const row = db.prepare('SELECT endpoint,api_key_ref FROM model_config').get();
  db.exec(`CREATE TEMP TRIGGER stop_rotation BEFORE UPDATE ON model_config
    BEGIN SELECT RAISE(ABORT,'synthetic rotation failure'); END;`);
  await assert.rejects(save(db, admin, { endpoint: 'https://other.example.com/v1', apiKey: syntheticKey + '2' }), /synthetic rotation failure/);
  assert.deepEqual(db.prepare('SELECT endpoint,api_key_ref FROM model_config').get(), row);
  assert.equal(readFileSync(path, 'utf8'), original);
  assert.deepEqual(readdirSync(secrets), ['override.key']);
  assert.equal(loadModelKey(db, `file:llm-${randomUUID()}.key`), null);
});

test('UAT 连接诊断保留状态和耗时，不回显服务商内容且不重试', async t => {
  const { db, admin } = fixture(t);
  await save(db, admin, { apiKey: syntheticKey });
  for (const [status, reason] of [[400,'HTTP_400_MODEL_NOT_FOUND'],[401,'HTTP_401_AUTH'],[429,'HTTP_429'],[503,'HTTP_503']]) {
    let calls = 0;
    const connect = (url, options, receive) => {
      const req = new EventEmitter();
      req.end = () => {
        calls++;
        const res = Readable.from([Buffer.from(JSON.stringify({error:{code:'model_not_found',message:syntheticKey}}))]);
        res.statusCode = status;
        res.headers = {};
        receive(res);
      };
      return req;
    };
    await assert.rejects(testModelConfig(db,admin,{resolve,connect}), error => {
      assert.equal(error.diagnostic.reason,reason);
      assert.equal(error.diagnostic.httpStatus,status);
      assert.ok(error.diagnostic.latencyMs >= 0);
      assert.equal(JSON.stringify(error).includes(syntheticKey),false);
      return true;
    });
    assert.equal(calls,1);
  }
});
