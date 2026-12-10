import { db, json, currentUser, fail } from '@/lib/api.mjs';
import { abilityOf } from '@/lib/v2-policy.mjs';
import { localAsrUrl, transcribeV2 } from '@/lib/v2-asr.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req) {
  const user = currentUser(req);
  if (!user) return json({ error: 'UNAUTHORIZED' }, 401);
  try {
    const origin = req.headers.get('origin');
    const rawPid = Number(req.headers.get('x-v2-project-id'));
    const projectId = Number.isSafeInteger(rawPid) && rawPid > 0 ? rawPid : null;
    if (origin && new URL(origin).host !== new URL(req.url).host) {
      throw Object.assign(new Error('DENIED'), { code: 'DENIED', projectId });
    }
    if (!projectId || !abilityOf(db(), user, projectId).ability.can('create', 'Draft')) {
      throw Object.assign(new Error('DENIED'), { code: 'DENIED', projectId });
    }
    if (Number(req.headers.get('content-length') || 0) > 8 * 1024 * 1024) return json({ error: 'BAD_INPUT' }, 400);
    const audio = Buffer.from(await req.arrayBuffer());
    return json(await transcribeV2(audio, req.headers.get('content-type') || ''));
  } catch (e) {
    return fail(e, req, user, 'v2:audio');
  }
}

export async function GET(req) {
  const user = currentUser(req);
  if (!user) return json({ error: 'UNAUTHORIZED' }, 401);
  try {
    return json({ available: !!localAsrUrl(), provider: 'local-funasr' });
  } catch (e) {
    return fail(e, req, user, 'v2:audio-status');
  }
}
