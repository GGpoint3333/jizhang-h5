import { randomUUID, timingSafeEqual } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, openSync,
  readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { modelError } from './v2-model-gateway.mjs';

export const ENV_KEY_REF = 'JIZHANG_LLM_API_KEY';
export const DEFAULT_MODEL_KEY_PATH = '/var/lib/jizhang-h5/secrets/llm.key';
const filePattern = /^file:llm-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.key$/u;
const maxSize = 4096;
const validKey = (s) => typeof s === 'string' && s.length >= 1 && s.length <= maxSize && /^[\x21-\x7e]+$/u.test(s);
const owner = () => process.geteuid?.();
const openFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function readOnly(error) {
  return ['EACCES', 'EPERM', 'EROFS', 'ENOENT'].includes(error?.code);
}

function keyLocation(db) {
  const configured = process.env.JIZHANG_LLM_KEY_PATH || DEFAULT_MODEL_KEY_PATH;
  if (!isAbsolute(configured) || configured.endsWith(sep)) throw modelError('MODEL_SECRET_PATH');
  const path = resolve(configured);
  const dir = dirname(path);
  const { file } = db.prepare('PRAGMA database_list').all().find((r) => r.name === 'main');
  const roots = [realpathSync(process.cwd()), ...(file ? [realpathSync(dirname(file))] : [])];
  for (const root of roots) {
    const rel = relative(root, dir);
    if (rel === '' || (!rel.startsWith('..' + sep) && rel !== '..')) throw modelError('MODEL_SECRET_PATH');
  }
  if (realpathSync(dir) !== dir) throw modelError('MODEL_SECRET_PATH');
  const meta = statSync(dir);
  const mode = meta.mode & 0o777;
  if (!meta.isDirectory() || ![0o700, 0o500].includes(mode)) throw modelError('MODEL_SECRET_PATH');
  if (meta.uid !== owner()) throw modelError('EACCES');
  return { dir, path, writable: mode === 0o700 };
}

function sameKey(a, b) {
  if (!validKey(a) || !validKey(b)) return false;
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function readSecure(path, limit) {
  const fd = openSync(path, openFlags);
  try {
    const m = fstatSync(fd);
    if (!m.isFile() || m.nlink !== 1 || m.uid !== owner() || (m.mode & 0o777) !== 0o600 || m.size > limit) {
      throw modelError('MODEL_SECRET_PATH');
    }
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}

function readEnvelope(path) {
  let raw;
  try { raw = readSecure(path, maxSize * 2 + 128); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try {
    const value = JSON.parse(raw);
    if (filePattern.test(value?.ref ?? '') && validKey(value?.key)) return value;
  } catch {}
  throw modelError('MODEL_SECRET_PATH');
}

function stageFile(dir, value) {
  const temp = join(dir, `.llm-${randomUUID()}.pending`);
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, JSON.stringify(value), 'utf8');
    fsyncSync(fd);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  } finally { closeSync(fd); }
  return temp;
}

function syncDirectory(dir) {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function modelKeySource(ref) {
  if (ref === ENV_KEY_REF) return 'environment';
  if (filePattern.test(ref ?? '')) return 'file';
  return null;
}

export function loadModelKey(db, ref) {
  if (ref === ENV_KEY_REF) {
    const env = process.env[ENV_KEY_REF];
    return validKey(env) ? env : null;
  }
  const match = filePattern.exec(ref ?? '');
  if (!match) return null;
  try {
    const { path, dir } = keyLocation(db);
    const entry = readEnvelope(path);
    if (entry?.ref === ref) return entry.key;
    // 兼容同一受控目录内早期版本使用的独立 UUID 文件。
    const oldPath = join(dir, `llm-${match[1]}.key`);
    if (basename(path) === basename(oldPath)) return null;
    const oldKey = readSecure(oldPath, maxSize);
    return validKey(oldKey) ? oldKey : null;
  } catch (error) {
    if (readOnly(error)) return null;
    throw modelError('MODEL_SECRET_PATH');
  }
}

export function prepareModelKey(db, key) {
  if (!validKey(key)) throw modelError('BAD_INPUT');
  const ref = `file:llm-${randomUUID()}.key`;
  let location, pending;
  try {
    location = keyLocation(db);
    if (!location.writable) throw modelError('EACCES');
    pending = stageFile(location.dir, { ref, key });
  } catch (error) {
    if (readOnly(error) && sameKey(key, process.env[ENV_KEY_REF])) {
      return { ref: ENV_KEY_REF, install() {}, rollback() {}, dispose() {} };
    }
    if (readOnly(error)) throw modelError('MODEL_KEY_READ_ONLY');
    throw modelError('MODEL_SECRET_PATH');
  }

  const { path, dir } = location;
  let previous, installed = false, finalized = false;
  return {
    ref,
    install() {
      previous = readEnvelope(path);
      renameSync(pending, path);
      pending = null;
      installed = true;
      syncDirectory(dir);
    },
    rollback() {
      if (!installed || finalized || readEnvelope(path)?.ref !== ref) return;
      if (previous) {
        const temp = stageFile(dir, previous);
        try { renameSync(temp, path); } catch (error) { unlinkSync(temp); throw error; }
      } else {
        unlinkSync(path);
      }
      finalized = true;
      syncDirectory(dir);
    },
    dispose() {
      if (pending) unlinkSync(pending);
      pending = null;
    },
  };
}

export function removeModelKey(db, ref) {
  const match = filePattern.exec(ref ?? '');
  if (!match) return;
  try {
    const { path, dir } = keyLocation(db);
    if (readEnvelope(path)?.ref === ref) {
      unlinkSync(path);
      syncDirectory(dir);
      return;
    }
    const legacy = join(dir, `llm-${match[1]}.key`);
    if (legacy !== path) unlinkSync(legacy);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw modelError('MODEL_SECRET_PATH');
  }
}
