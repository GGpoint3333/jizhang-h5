import { randomBytes } from 'node:crypto';

export function audit(db, {
  requestId,
  seq = 1,
  actorId = null,
  projectId = null,
  action,
  objectType,
  objectKey = null,
  before = null,
  after = null,
  reason = null,
  outcome = 'ok',
}) {
  db.prepare(
    `INSERT INTO audit_log(request_id,seq,actor_id,project_id,action,object_type,object_key,before_json,after_json,reason,outcome)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    requestId || `aud/${randomBytes(6).toString('hex')}`,
    seq,
    actorId,
    projectId,
    action,
    objectType,
    objectKey,
    before === null ? null : JSON.stringify(before),
    after === null ? null : JSON.stringify(after),
    reason,
    outcome
  );
}

export function auditDenied(db, args) {
  try {
    audit(db, { ...args, outcome: args.outcome || 'denied' });
  } catch {}
}
