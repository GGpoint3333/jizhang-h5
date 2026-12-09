import { openDb } from './db.mjs';
import { sensitiveNames, redactPayload } from './privacy.mjs';
import { parseUtterance } from './parse.mjs';
import { extractCandidate } from './v2-extract.mjs';

export function shadowCompare(db, input) {
  const destination=process.env.JIZHANG_V2_SHADOW_DB;
  if(process.env.JIZHANG_V2_SHADOW!=='1'||!destination||destination===process.env.JIZHANG_DB)
    throw Object.assign(new Error('V2_SHADOW_DISABLED'),{code:'DENIED'});
  const {redacted}=redactPayload({text:input.text,today:input.today},sensitiveNames(db));
  const old=parseUtterance(redacted.text,input.today);
  const next=extractCandidate(redacted.text,input.projectId,input.today);
  const diagnostic=openDb(destination);
  try {
    diagnostic.exec(`CREATE TABLE IF NOT EXISTS candidate_comparison(
      id INTEGER PRIMARY KEY,project_id INTEGER NOT NULL,input_redacted TEXT NOT NULL,
      old_json TEXT NOT NULL,candidate_json TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP) STRICT`);
    const result=diagnostic.prepare(`INSERT INTO candidate_comparison(project_id,input_redacted,old_json,candidate_json)
      VALUES(?,?,?,?)`).run(input.projectId,redacted.text,JSON.stringify(old),JSON.stringify(next));
    return {comparisonId:Number(result.lastInsertRowid),question:next.question,ledgerWrites:0};
  } finally { diagnostic.close(); }
}
