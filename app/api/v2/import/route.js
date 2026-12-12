import { db, json, currentUser, fail } from '@/lib/api.mjs';
import { previewImport, requireImportRole } from '@/lib/v2-excel-import.mjs';
import { MAX_IMPORT_FILE } from '@/lib/v2-xlsx.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function boundedForm(req) {
  const maxBody = MAX_IMPORT_FILE + 64 * 1024;
  if (Number(req.headers.get('content-length')) > maxBody || !req.body) {
    throw Object.assign(new Error('IMPORT_FILE_LIMIT'), { code: 'IMPORT_FILE_LIMIT' });
  }
  const reader = req.body.getReader();
  let size = 0;
  const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBody) {
        await reader.cancel();
        throw Object.assign(new Error('IMPORT_FILE_LIMIT'), { code: 'IMPORT_FILE_LIMIT' });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return await new Response(Buffer.concat(chunks), {
      headers: { 'content-type': req.headers.get('content-type') ?? '' },
    }).formData();
  } catch {
    throw Object.assign(new Error('BAD_INPUT'), { code: 'BAD_INPUT' });
  }
}

export async function POST(req) {
  const user = currentUser(req);
  if (!user) return json({ error: 'UNAUTHORIZED' }, 401);
  try {
    if (!/^multipart\/form-data;/i.test(req.headers.get('content-type') ?? '')) return json({ error: 'BAD_INPUT' }, 400);
    const form = await boundedForm(req);
    const file = form.get('file');
    const projectId = Number(form.get('projectId'));
    if (form.getAll('file').length !== 1 || form.getAll('projectId').length !== 1 ||
      !Number.isSafeInteger(projectId) || projectId <= 0 || !(file instanceof File)) return json({ error: 'BAD_INPUT' }, 400);
    const database = db();
    requireImportRole(database, user, projectId);
    if (file.size > MAX_IMPORT_FILE) return json({ error: 'IMPORT_FILE_LIMIT' }, 413);
    return json(await previewImport(database, user, { projectId, fileName: file.name, buffer: Buffer.from(await file.arrayBuffer()) }), 201);
  } catch (error) {
    return fail(error, req, user, 'v2:import');
  }
}
