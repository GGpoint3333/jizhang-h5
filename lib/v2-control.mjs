import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';

const error=code=>Object.assign(new Error(code),{code});
let connection=null,connectedPath=null;
function control(db) {
  const path=process.env.JIZHANG_V2_CONTROL_DB;
  if(!path)throw error('CONTROL_UNINITIALIZED');
  if(!isAbsolute(path)||resolve(path)===resolve(process.env.JIZHANG_DB||''))throw error('CONTROL_UNINITIALIZED');
  if(connectedPath!==path){connection?.close();mkdirSync(dirname(path),{recursive:true});connection=new DatabaseSync(path);
    connection.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;');
    connection.exec(`CREATE TABLE IF NOT EXISTS state(id INTEGER PRIMARY KEY CHECK(id=1),account_uuid TEXT NOT NULL,pending INTEGER NOT NULL CHECK(pending IN (0,1)));
      CREATE TABLE IF NOT EXISTS draft_watermark(draft_id INTEGER PRIMARY KEY,revision INTEGER NOT NULL,business_no TEXT);
      CREATE TABLE IF NOT EXISTS attachment_watermark(id INTEGER PRIMARY KEY,sha256 TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS invoice_watermark(id INTEGER PRIMARY KEY,revision INTEGER NOT NULL);`);
    connectedPath=path;
  }
  let identity=db.prepare('SELECT account_uuid FROM v2_control_identity WHERE id=1').get()?.account_uuid;
  if(!identity){
    if(db.prepare('SELECT count(*) n FROM v2_draft').get().n)throw error('CONTROL_UNINITIALIZED');
    identity=randomUUID();db.prepare('INSERT INTO v2_control_identity(id,account_uuid) VALUES(1,?)').run(identity);
  }
  const state=connection.prepare('SELECT account_uuid,pending FROM state WHERE id=1').get();
  if(!state)connection.prepare('INSERT INTO state(id,account_uuid,pending) VALUES(1,?,0)').run(identity);
  else if(state.account_uuid!==identity||state.pending)throw error('RECOVERY_REQUIRED');
  for(const w of connection.prepare('SELECT * FROM draft_watermark').all()){
    const current=db.prepare('SELECT revision,status,receipt_json FROM v2_draft WHERE id=?').get(w.draft_id);
    if(!current||current.revision<w.revision||
      (w.business_no&&(current.status!=='approved'||JSON.parse(current.receipt_json||'null')?.businessNo!==w.business_no)))
      throw error('RECOVERY_REQUIRED');
  }
  for(const w of connection.prepare('SELECT * FROM attachment_watermark').all())
    if(db.prepare('SELECT sha256 FROM attachment WHERE id=?').get(w.id)?.sha256!==w.sha256)throw error('RECOVERY_REQUIRED');
  for(const w of connection.prepare('SELECT * FROM invoice_watermark').all())
    if((db.prepare('SELECT max(revision) revision FROM invoice_version WHERE invoice_id=?').get(w.id)?.revision??0)<w.revision)
      throw error('RECOVERY_REQUIRED');
  return connection;
}
export function assertControl(db){control(db)}
export function protectedV2Write(db,fn){
  const c=control(db);
  c.prepare('UPDATE state SET pending=1 WHERE id=1').run();
  let result;
  try { result=fn() } catch(e){c.prepare('UPDATE state SET pending=0 WHERE id=1').run();throw e}
  // A process death after the business commit leaves pending=1. Restart fails closed for manual
  // reconciliation instead of silently accepting a restored old snapshot.
  c.exec('BEGIN IMMEDIATE');
  try {
    const put=c.prepare(`INSERT INTO draft_watermark(draft_id,revision,business_no) VALUES(?,?,?)
      ON CONFLICT(draft_id) DO UPDATE SET revision=max(revision,excluded.revision),
      business_no=COALESCE(excluded.business_no,business_no)`);
    for(const r of db.prepare('SELECT id,revision,status,receipt_json FROM v2_draft').all())
      put.run(r.id,r.revision,r.status==='approved'?JSON.parse(r.receipt_json||'null')?.businessNo??null:null);
    const attachment=c.prepare('INSERT INTO attachment_watermark(id,sha256) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET sha256=excluded.sha256');
    for(const r of db.prepare('SELECT id,sha256 FROM attachment').all())attachment.run(r.id,r.sha256);
    const invoice=c.prepare('INSERT INTO invoice_watermark(id,revision) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET revision=max(revision,excluded.revision)');
    for(const r of db.prepare('SELECT invoice_id id,max(revision) revision FROM invoice_version GROUP BY invoice_id').all())
      invoice.run(r.id,r.revision);
    c.prepare('UPDATE state SET pending=0 WHERE id=1').run();c.exec('COMMIT');
  }catch(e){c.exec('ROLLBACK');throw e}
  return result;
}
