import { createHash } from 'node:crypto';
import { z } from 'zod';
import { tx } from './db.mjs';
import { audit } from './audit.mjs';
import { checkModelGateway, modelError, normalizeModelEndpoint, resolveModelEndpoint } from './v2-model-gateway.mjs';
import { loadModelKey, modelKeySource, prepareModelKey, removeModelKey } from './v2-model-secret.mjs';
import { once, parse } from './v2.mjs';
import { withJournal } from './v2-store.mjs';

const action = 'saveModelConfig';
const protocol = z.literal('openai_compatible');
const configInput = z.strictObject({
  providerType: protocol,
  endpoint: z.string().trim().min(1).max(2048),
  model: z.string().trim().min(1).max(200).regex(/^[\x21-\x7e]+$/u),
  timeoutMs: z.number().int().min(1000).max(5000),
  enabled: z.boolean(),
});
const saveInput = configInput.extend({
  apiKey: z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/u).optional(),
  requestKey: z.string().min(8).max(128),
});
const configRow = (db) => db.prepare(`SELECT id,enabled,endpoint,model_version,provider_type,timeout_ms,api_key_ref,updated_at
  FROM model_config WHERE id=1`).get();

function requireAdmin(db, user) {
  if (!user || !db.prepare("SELECT 1 FROM app_user WHERE id=? AND active=1 AND global_role='admin'").get(user.id)) {
    throw modelError('DENIED');
  }
}

function view(db) {
  const r = configRow(db);
  let endpoint = null;
  let hasKey = false;
  try { endpoint = normalizeModelEndpoint(r.endpoint); } catch {}
  try { hasKey = Boolean(loadModelKey(db, r.api_key_ref)); } catch {}
  return { enabled: Boolean(r.enabled), endpoint, model: r.model_version, providerType: r.provider_type,
    timeoutMs: r.timeout_ms, hasKey, keyMask: hasKey ? '••••••••' : null, keySource: modelKeySource(r.api_key_ref),
    updatedAt: r.updated_at };
}

export function readModelConfig(db, user) {
  requireAdmin(db, user);
  return view(db);
}

export function replayModelConfig(db, user, { info, keyRef }, previous = null, installKey = null) {
  requireAdmin(db, user);
  return withJournal(db, user, action, info.requestKey, { info, keyRef }, () => once(db, user, action, info.requestKey, info, () => {
    requireAdmin(db, user);
    if (previous && JSON.stringify(previous) !== JSON.stringify(configRow(db))) throw modelError('VERSION');
    installKey?.();
    db.prepare(`UPDATE model_config SET provider_type=?,endpoint=?,model_version=?,timeout_ms=?,enabled=?,api_key_ref=?,
      updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE id=1`)
      .run(info.providerType, info.endpoint, info.model, info.timeoutMs, Number(info.enabled), keyRef, user.id);
    audit(db, { actorId: user.id, action: 'v2_model_config_save', objectType: 'model_config', objectKey: '1',
      after: { providerType: info.providerType, endpointHost: new URL(info.endpoint).hostname, model: info.model,
        timeoutMs: info.timeoutMs, enabled: info.enabled, keyRotated: info.rotateKey } });
    return view(db);
  }));
}

export async function saveModelConfig(db, user, input, { resolve } = {}) {
  requireAdmin(db, user);
  const { apiKey, ...fields } = parse(saveInput, input);
  const info = { ...fields, endpoint: normalizeModelEndpoint(fields.endpoint), rotateKey: apiKey != null };
  const prior = db.prepare('SELECT payload_hash,response_json FROM v2_request WHERE actor_id=? AND action=? AND request_key=?')
    .get(user.id, action, info.requestKey);
  if (prior) {
    if (prior.payload_hash !== createHash('sha256').update(JSON.stringify(info)).digest('hex')) throw modelError('KEY_CONFLICT');
    return { ...JSON.parse(prior.response_json), replay: true };
  }
  const old = configRow(db);
  if (old.endpoint !== info.endpoint && !apiKey) throw modelError('KEY_REQUIRED_ON_ENDPOINT_CHANGE');
  try {
    await resolveModelEndpoint(info.endpoint, AbortSignal.timeout(info.timeoutMs), resolve);
  } catch {
    throw modelError('INVALID_ENDPOINT');
  }
  requireAdmin(db, user);
  if (JSON.stringify(old) !== JSON.stringify(configRow(db))) throw modelError('VERSION');
  if (info.enabled && !apiKey && !loadModelKey(db, old.api_key_ref)) throw modelError('MODEL_KEY_REQUIRED');

  // 固定位置内容带有随机引用。文件和数据库引用不一致时，探测拒绝读取密钥。
  const currentRef = modelKeySource(old.api_key_ref) ? old.api_key_ref : null;
  const pending = apiKey ? prepareModelKey(db, apiKey) : null;
  const keyRef = pending?.ref ?? currentRef;
  let result;
  try {
    result = replayModelConfig(db, user, { info, keyRef }, old, pending?.install);
  } catch (error) {
    tx(db, () => {
      if (configRow(db).api_key_ref !== keyRef) pending?.rollback();
    });
    throw error;
  } finally {
    pending?.dispose();
  }
  if (keyRef !== currentRef) {
    try {
      tx(db, () => { if (configRow(db).api_key_ref === keyRef) removeModelKey(db, currentRef); });
    } catch { return { ...result, keyCleanupPending: true }; }
  }
  return result;
}

export function recordModelConfig(db) {
  const row = configRow(db);
  if (!row?.enabled || row.provider_type !== 'openai_compatible') return null;
  try {
    const apiKey = loadModelKey(db, row.api_key_ref);
    if (!apiKey) return null;
    return { endpoint: normalizeModelEndpoint(row.endpoint), model: row.model_version, apiKey, timeoutMs: row.timeout_ms };
  } catch {
    return null;
  }
}

export async function testModelConfig(db, user, transport) {
  requireAdmin(db, user);
  const row = configRow(db);
  const endpoint = normalizeModelEndpoint(row.endpoint);
  const apiKey = loadModelKey(db, row.api_key_ref);
  if (!apiKey) throw modelError('MODEL_KEY_REQUIRED');
  const result = await checkModelGateway({ endpoint, model: row.model_version, apiKey, timeoutMs: row.timeout_ms }, transport);
  requireAdmin(db, user);
  return result;
}
