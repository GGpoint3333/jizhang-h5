import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { subject } from '@casl/ability';
import { db, json, currentUser, fail } from '@/lib/api.mjs';
import { abilityOf } from '@/lib/v2-policy.mjs';
import { audit } from '@/lib/audit.mjs';
import { tx } from '@/lib/db.mjs';
import { withJournal } from '@/lib/v2-store.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const denied = () => { throw Object.assign(new Error('DENIED'), { code: 'DENIED' }); };
const limit = 5 * 1024 * 1024;

function location() {
  const root = process.env.JIZHANG_V2_ATTACHMENT_DIR;
  if (!root || !isAbsolute(root)) throw Object.assign(new Error('ATTACHMENT_CONFIG'), { code: 'ATTACHMENT_CONFIG' });
  return root;
}

function scopeAttachment(d, user, docId, write = false) {
  let row = d.prepare(
    `SELECT v.id draft_id,v.owner_id,v.project_id FROM v2_draft v
     JOIN ledger_event e ON e.id=CAST(json_extract(v.receipt_json,'$.receipts[0].eventId') AS INTEGER)
     WHERE e.doc_id=? AND v.status='approved'`
  ).get(docId);
  if (!row) {
    row = d.prepare(
      `SELECT NULL AS draft_id, d.project_id,
         COALESCE(adj.requested_by, d.recorder) AS owner_id
       FROM business_doc d
       JOIN ledger_event e ON e.doc_id = d.id
       LEFT JOIN v2_adjustment adj ON adj.project_id = d.project_id
         AND json_extract(adj.receipt_json, '$.businessNo') = d.business_no
       WHERE d.id = ? AND e.state = 'posted'
       ORDER BY adj.id DESC
       LIMIT 1`
    ).get(docId);
  }
  if (!row) denied();
  const { role, ability } = abilityOf(d, user, row.project_id);
  if (!role) throw Object.assign(new Error('DENIED'), { code: 'DENIED', projectId: row.project_id });
  const isAssignee = role === 'site'
    ? !!d.prepare('SELECT 1 FROM doc_assignee WHERE doc_id=? AND user_id=?').get(docId, user.id)
    : false;
  const action = write ? 'write' : 'read';
  if (!ability.can(action, subject('Attachment', { ownerId: row.owner_id, isAssignee }))) {
    throw Object.assign(new Error('DENIED'), { code: 'DENIED', projectId: row.project_id });
  }
  return row;
}

export async function POST(req) {
  const user = currentUser(req);
  if (!user) return json({ error: 'UNAUTHORIZED' }, 401);
  let dest;
  try {
    const origin = req.headers.get('origin');
    if (origin && new URL(origin).host !== new URL(req.url).host) denied();
    const d = db();
    const docId = Number(req.headers.get('x-v2-doc-id'));
    if (!Number.isSafeInteger(docId) || docId <= 0) denied();
    const row = scopeAttachment(d, user, docId, true);
    const mediaType = (req.headers.get('content-type') || '').split(';')[0].toLowerCase();
    if (!['application/pdf', 'image/png', 'image/jpeg'].includes(mediaType)) {
      throw Object.assign(new Error('BAD_INPUT'), { code: 'BAD_INPUT' });
    }
    if (Number(req.headers.get('content-length') || 0) > limit) {
      throw Object.assign(new Error('BAD_INPUT'), { code: 'BAD_INPUT' });
    }
    const bytes = Buffer.from(await req.arrayBuffer());
    if (!bytes.length || bytes.length > limit) {
      throw Object.assign(new Error('BAD_INPUT'), { code: 'BAD_INPUT' });
    }
    const key = randomBytes(24).toString('hex') + '.bin';
    const root = location();
    await mkdir(root, { recursive: true });
    dest = join(root, key);
    await writeFile(dest, bytes, { flag: 'wx' });
    const digest = createHash('sha256').update(bytes).digest('hex');
    const reqKey = `uploadAttachment:${docId}:${digest}`;
    const result = withJournal(d, user, 'uploadAttachment', reqKey, { docId, projectId: row.project_id, key, digest, mediaType }, () => tx(d, () => {
      const info = d.prepare('INSERT INTO attachment(doc_id,object_key,sha256,uploader,media_type) VALUES(?,?,?,?,?)')
        .run(docId, key, digest, user.id, mediaType);
      audit(d, {
        requestId: 'v2/attachment/' + info.lastInsertRowid,
        actorId: user.id,
        projectId: row.project_id,
        action: 'v2_attachment',
        objectType: 'attachment',
        objectKey: String(info.lastInsertRowid),
        after: { docId, sha256: digest },
      });
      return { id: Number(info.lastInsertRowid), docId, sha256: digest, mediaType };
    }));
    return json(result, 201);
  } catch (e) {
    if (dest) await unlink(dest).catch(() => {});
    return fail(e, req, user, 'v2:attachment-upload');
  }
}

export async function GET(req) {
  const user = currentUser(req);
  if (!user) return json({ error: 'UNAUTHORIZED' }, 401);
  try {
    const d = db();
    const url = new URL(req.url);
    const id = Number(url.searchParams.get('id'));
    if (Number.isSafeInteger(id) && id > 0) {
      const row = d.prepare('SELECT id,doc_id,object_key,sha256,media_type FROM attachment WHERE id=?').get(id);
      if (!row) denied();
      scopeAttachment(d, user, row.doc_id, false);
      if (!/^[a-f0-9]{48}\.bin$/.test(row.object_key)) denied();
      const bytes = await readFile(join(location(), row.object_key));
      if (createHash('sha256').update(bytes).digest('hex') !== row.sha256) {
        throw Object.assign(new Error('CORRUPT_ATTACHMENT'), { code: 'CORRUPT_ATTACHMENT' });
      }
      return new Response(bytes, {
        headers: {
          'content-type': row.media_type,
          'content-disposition': `attachment; filename="evidence-${row.id}"`,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      });
    }
    const docId = Number(url.searchParams.get('docId'));
    if (!Number.isSafeInteger(docId) || docId <= 0) denied();
    scopeAttachment(d, user, docId, false);
    return json({
      docId,
      attachments: d.prepare('SELECT id,sha256,media_type mediaType FROM attachment WHERE doc_id=? ORDER BY id').all(docId),
    });
  } catch (e) {
    return fail(e, req, user, 'v2:attachment-read');
  }
}
