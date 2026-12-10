import Dexie from 'dexie';

let dbInstance = null;

function getOfflineDb() {
  if (typeof window === 'undefined' || typeof indexedDB === 'undefined') return null;
  if (!dbInstance) {
    dbInstance = new Dexie('jizhang_v2_offline');
    dbInstance.version(1).stores({
      draftBuffer: '&key, userId, projectId, updatedAt',
      outbox: '&requestKey, [userId+projectId], createdAt, status',
      abandoned: '++id, [userId+projectId], draftId, createdAt',
      receiptCache: '&requestKey, [userId+projectId], createdAt',
    });
  }
  return dbInstance;
}

const bufKey = (userId, projectId) => `${Number(userId)}:${Number(projectId)}`;

export async function saveDraftBuffer({ userId, projectId, draftId = null, revision = null, status = 'editing', candidate, sourceText = '' }) {
  const d = getOfflineDb();
  if (!d || !userId || !projectId) return;
  await d.draftBuffer.put({
    key: bufKey(userId, projectId),
    userId: Number(userId),
    projectId: Number(projectId),
    draftId,
    revision,
    status,
    candidate,
    sourceText,
    updatedAt: Date.now(),
  });
}

export async function loadDraftBuffer(userId, projectId) {
  const d = getOfflineDb();
  if (!d || !userId || !projectId) return null;
  return (await d.draftBuffer.get(bufKey(userId, projectId))) || null;
}

export async function clearDraftBuffer(userId, projectId) {
  const d = getOfflineDb();
  if (!d || !userId || !projectId) return;
  await d.draftBuffer.delete(bufKey(userId, projectId));
}

export async function enqueueOutbox({ requestKey, userId, projectId, action, draftId = null, expectedRevision = null, payload, errorCode = 'NETWORK' }) {
  const d = getOfflineDb();
  if (!d) return;
  await d.outbox.put({
    requestKey,
    userId: Number(userId),
    projectId: Number(projectId),
    action,
    draftId,
    expectedRevision,
    payload,
    errorCode,
    status: 'queued',
    createdAt: Date.now(),
  });
}

export async function listOutbox(userId, projectId) {
  const d = getOfflineDb();
  if (!d || !userId || !projectId) return [];
  const rows = await d.outbox.where('[userId+projectId]').equals([Number(userId), Number(projectId)]).toArray();
  return rows.sort((a, b) => a.createdAt - b.createdAt);
}

export async function removeOutbox(requestKey) {
  const d = getOfflineDb();
  if (!d) return;
  await d.outbox.delete(requestKey);
}

export async function updateOutboxStatus(requestKey, status, errorCode = null) {
  const d = getOfflineDb();
  if (!d) return;
  await d.outbox.update(requestKey, { status, errorCode });
}

export async function saveAbandoned({ userId, projectId, draftId = null, sourceText = '', candidate, serverRevision = null }) {
  const d = getOfflineDb();
  if (!d || !userId || !projectId) return;
  await d.abandoned.add({
    userId: Number(userId),
    projectId: Number(projectId),
    draftId,
    sourceText,
    candidate,
    serverRevision,
    createdAt: Date.now(),
  });
}

export async function listAbandoned(userId, projectId) {
  const d = getOfflineDb();
  if (!d || !userId || !projectId) return [];
  const rows = await d.abandoned.where('[userId+projectId]').equals([Number(userId), Number(projectId)]).toArray();
  return rows.sort((a, b) => b.createdAt - a.createdAt);
}

export async function deleteAbandoned(id) {
  const d = getOfflineDb();
  if (!d) return;
  await d.abandoned.delete(Number(id));
}

export async function saveReceiptPending({ requestKey, userId, projectId, draftId = null, action }) {
  const d = getOfflineDb();
  if (!d || !requestKey) return;
  await d.receiptCache.put({
    requestKey,
    userId: Number(userId),
    projectId: Number(projectId),
    draftId,
    action,
    createdAt: Date.now(),
  });
}

export async function listReceiptPending(userId, projectId) {
  const d = getOfflineDb();
  if (!d || !userId || !projectId) return [];
  return d.receiptCache.where('[userId+projectId]').equals([Number(userId), Number(projectId)]).toArray();
}

export async function clearReceiptPending(requestKey) {
  const d = getOfflineDb();
  if (!d || !requestKey) return;
  await d.receiptCache.delete(requestKey);
}

export async function clearOfflineForUser(userId) {
  const d = getOfflineDb();
  if (!d || !userId) return;
  const uid = Number(userId);
  await d.transaction('rw', [d.draftBuffer, d.outbox, d.abandoned, d.receiptCache], async () => {
    await d.draftBuffer.where('userId').equals(uid).delete();
    await d.outbox.filter((r) => Number(r.userId) === uid).delete();
    await d.abandoned.filter((r) => Number(r.userId) === uid).delete();
    await d.receiptCache.filter((r) => Number(r.userId) === uid).delete();
  });
}
