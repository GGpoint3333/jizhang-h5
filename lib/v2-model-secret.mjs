import { randomUUID, timingSafeEqual } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, openSync,
  readFileSync, realpathSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { modelError } from './v2-model-gateway.mjs';

export const ENV_KEY_REF = 'JIZHANG_LLM_API_KEY';
const filePattern = /^file:(llm-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.key)$/u;
const maxSize = 4096;
const validKey = (s) => typeof s === 'string' && s.length >= 1 && s.length <= maxSize && /^[\x21-\x7e]+$/u.test(s);
const owner = () => process.geteuid?.();

function readOnly(error) {
  return ['EACCES', 'EPERM', 'EROFS', 'ENOENT'].includes(error?.code);
}

function secureDirectory(db) {
  const configured = process.env.JIZHANG_LLM_KEY_DIR || '/var/lib/jizhang/secrets';
  if (!isAbsolute(configured)) throw modelError('MODEL_SECRET_PATH');
  const dir = resolve(configured);
  if (realpathSync(dir) !== dir) throw modelError('MODEL_SECRET_PATH');
  const { file } = db.prepare('PRAGMA database_list').all().find((r) => r.name === 'main');
  const roots = [realpathSync(process.cwd()), ...(file ? [realpathSync(dirname(file))] : [])];
  for (const root of roots) {
    const rel = relative(root, dir);
    if (rel === '' || (!rel.startsWith('..' + sep) && rel !== '..')) throw modelError('MODEL_SECRET_PATH');
  }
  const meta = statSync(dir);
  const mode = meta.mode & 0o777;
  if (!meta.isDirectory() || ![0o700, 0o500].includes(mode)) throw modelError('MODEL_SECRET_PATH');
  if (meta.uid !== owner()) throw modelError('EACCES');
  return { dir, writable: mode === 0o700 };
}

function sameKey(a, b) {
  if (!validKey(a) || !validKey(b)) return false;
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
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
    const fd = openSync(join(secureDirectory(db).dir, match[1]), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const m = fstatSync(fd);
      if (!m.isFile() || m.nlink !== 1 || m.uid !== owner() || (m.mode & 0o777) !== 0o600 || m.size > maxSize) {
        throw modelError('MODEL_SECRET_PATH');
      }
      const key = readFileSync(fd, 'utf8');
      return validKey(key) ? key : null;
    } finally { closeSync(fd); }
  } catch (error) {
    if (readOnly(error)) return null;
    throw modelError('MODEL_SECRET_PATH');
  }
}

export function storeModelKey(db, key) {
  if (!validKey(key)) throw modelError('BAD_INPUT');
  const filename = `llm-${randomUUID()}.key`;
  let path;
  let owned = false;
  try {
    const { dir, writable } = secureDirectory(db);
    if (!writable) throw modelError('EACCES');
    path = join(dir, filename);
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    owned = true;
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, key, 'utf8');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    const directoryFd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
    return 'file:' + filename;
  } catch (error) {
    if (owned) {
      try { unlinkSync(path); } catch { throw modelError('MODEL_SECRET_PATH'); }
    }
    if (readOnly(error) && sameKey(key, process.env[ENV_KEY_REF])) return ENV_KEY_REF;
    if (readOnly(error)) throw modelError('MODEL_KEY_READ_ONLY');
    throw modelError('MODEL_SECRET_PATH');
  }
}

export function removeModelKey(db, ref) {
  const match = filePattern.exec(ref ?? '');
  if (!match) return;
  try {
    unlinkSync(join(secureDirectory(db).dir, match[1]));
  } catch (error) {
    if (error?.code !== 'ENOENT') throw modelError('MODEL_SECRET_PATH');
  }
}
