import { tx } from './db.mjs';
import { Candidate } from './v2.mjs';
import { bumpHwmForWrite, withJournal } from './v2-store.mjs';

function ensureMigrationColumns(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS v2_items_migration (
    draft_id INTEGER PRIMARY KEY, previous_json TEXT NOT NULL, migrated_json TEXT NOT NULL,
    previous_revision INTEGER NOT NULL, migrated_revision INTEGER) STRICT`);
  const cols = db.prepare('PRAGMA table_info(v2_items_migration)').all().map((c) => c.name);
  if (!cols.includes('migrated_revision')) {
    db.exec('ALTER TABLE v2_items_migration ADD COLUMN migrated_revision INTEGER');
    db.exec('UPDATE v2_items_migration SET migrated_revision = previous_revision + 1 WHERE migrated_revision IS NULL');
  }
}

// Only editable legacy drafts are rewritten. Pending and approved rows retain their original
// evidence and are read through the backwards-compatible Candidate parser.
export function migrateEditableItems(db, actor = { id: 0 }) {
  return withJournal(db, actor, 'migrateEditableItems', `migrateEditableItems:${Date.now()}`, {}, () => tx(db, () => {
    ensureMigrationColumns(db);
    let changed = 0;
    const revisions = {};
    for (const row of db.prepare("SELECT id,revision,candidate_json FROM v2_draft WHERE status IN ('editing','returned') ORDER BY id").all()) {
      const c = JSON.parse(row.candidate_json);
      if (c.items) continue;
      if (!Candidate.safeParse(c).success) throw new Error(`INVALID_DRAFT_${row.id}`);
      const next = {
        ...c,
        items: [{
          item: c.item,
          spec: c.spec ?? null,
          quantity: c.quantity,
          unit: c.unit,
          buyUnitCent: c.buyUnitCent,
          costCent: c.costCent,
          settlementReferenceCent: c.settlementReferenceCent,
          recipient: c.recipient,
        }],
      };
      if (!Candidate.safeParse(next).success) throw new Error(`INVALID_MIGRATION_${row.id}`);
      const nextJson = JSON.stringify(next);
      const nextRev = bumpHwmForWrite(db, row.id, row.revision);
      db.prepare('INSERT OR IGNORE INTO v2_items_migration(draft_id,previous_json,migrated_json,previous_revision,migrated_revision) VALUES(?,?,?,?,?)')
        .run(row.id, row.candidate_json, nextJson, row.revision, nextRev);
      db.prepare('UPDATE v2_draft SET candidate_json=?,revision=? WHERE id=? AND revision=?')
        .run(nextJson, nextRev, row.id, row.revision);
      revisions[row.id] = nextRev;
      changed++;
    }
    return { changed, revisions };
  }));
}

// Revert only untouched converted drafts. Revision is monotonic: stale clients cannot reuse
// a pre-migration expectedRevision. New approvals and ledger rows are never deleted.
export function rollbackEditableItems(db, actor = { id: 0 }) {
  return withJournal(db, actor, 'rollbackEditableItems', `rollbackEditableItems:${Date.now()}`, {}, () => tx(db, () => {
    ensureMigrationColumns(db);
    let reverted = 0, retained = 0;
    const revisions = {};
    for (const row of db.prepare('SELECT * FROM v2_items_migration ORDER BY draft_id').all()) {
      const expectedRev = row.migrated_revision ?? (row.previous_revision + 1);
      const current = db.prepare('SELECT revision,status,candidate_json FROM v2_draft WHERE id=?').get(row.draft_id);
      if (current && ['editing', 'returned'].includes(current.status) &&
          current.revision === expectedRev && current.candidate_json === row.migrated_json) {
        const nextRev = bumpHwmForWrite(db, row.draft_id, current.revision);
        db.prepare('UPDATE v2_draft SET candidate_json=?,revision=? WHERE id=? AND revision=?')
          .run(row.previous_json, nextRev, row.draft_id, current.revision);
        db.prepare('DELETE FROM v2_items_migration WHERE draft_id=?').run(row.draft_id);
        revisions[row.draft_id] = nextRev;
        reverted++;
      } else retained++;
    }
    return { reverted, retained, revisions };
  }));
}
