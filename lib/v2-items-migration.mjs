import { tx } from './db.mjs';
import { Candidate } from './v2.mjs';
import { protectedV2Write } from './v2-control.mjs';

// Only editable legacy drafts are rewritten. Pending and approved rows retain their original
// evidence and are read through the backwards-compatible Candidate parser.
export function migrateEditableItems(db) {
  return protectedV2Write(db,()=>tx(db, () => {
    db.exec(`CREATE TABLE IF NOT EXISTS v2_items_migration (
      draft_id INTEGER PRIMARY KEY, previous_json TEXT NOT NULL, migrated_json TEXT NOT NULL,
      previous_revision INTEGER NOT NULL)`);
    let changed=0;
    for(const row of db.prepare("SELECT id,revision,candidate_json FROM v2_draft WHERE status IN ('editing','returned') ORDER BY id").all()) {
      const c=JSON.parse(row.candidate_json);
      if(c.items) continue;
      if(!Candidate.safeParse(c).success) throw new Error(`INVALID_DRAFT_${row.id}`);
      const next={...c,items:[{item:c.item,quantity:c.quantity,unit:c.unit,buyUnitCent:c.buyUnitCent,
        costCent:c.costCent,settlementReferenceCent:c.settlementReferenceCent,recipient:c.recipient}]};
      if(!Candidate.safeParse(next).success) throw new Error(`INVALID_MIGRATION_${row.id}`);
      const nextJson=JSON.stringify(next);
      db.prepare('INSERT OR IGNORE INTO v2_items_migration(draft_id,previous_json,migrated_json,previous_revision) VALUES(?,?,?,?)')
        .run(row.id,row.candidate_json,nextJson,row.revision);
      db.prepare('UPDATE v2_draft SET candidate_json=?,revision=revision+1 WHERE id=? AND revision=?')
        .run(nextJson,row.id,row.revision);
      changed++;
    }
    return {changed};
  }));
}

// Revert only untouched converted drafts. Revision is monotonic: stale clients cannot reuse
// a pre-migration expectedRevision. New approvals and ledger rows are never deleted.
export function rollbackEditableItems(db) {
  return protectedV2Write(db,()=>tx(db, () => {
    let reverted=0,retained=0;
    for(const row of db.prepare('SELECT * FROM v2_items_migration ORDER BY draft_id').all()) {
      const current=db.prepare('SELECT revision,status,candidate_json FROM v2_draft WHERE id=?').get(row.draft_id);
      if(current && ['editing','returned'].includes(current.status) &&
          current.revision===row.previous_revision+1 && current.candidate_json===row.migrated_json) {
        db.prepare('UPDATE v2_draft SET candidate_json=?,revision=revision+1 WHERE id=? AND revision=?')
          .run(row.previous_json,row.draft_id,current.revision);
        db.prepare('DELETE FROM v2_items_migration WHERE draft_id=?').run(row.draft_id);
        reverted++;
      } else retained++;
    }
    return {reverted,retained};
  }));
}
