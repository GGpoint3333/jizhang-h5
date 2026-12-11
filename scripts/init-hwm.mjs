import { join } from 'node:path';
import { assertSupportedNodeVersion } from '../lib/node-runtime.mjs';
import { openDb } from '../lib/db.mjs';
import { initHwmFromDb } from '../lib/v2-store.mjs';

assertSupportedNodeVersion();

const args = process.argv.slice(2);
let dbFile = process.env.JIZHANG_DB || join(process.cwd(), 'data', 'jizhang.db');
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--db') dbFile = args[++i];
}

const db = openDb(dbFile);
try {
  const out = initHwmFromDb(db);
  console.log(JSON.stringify({ ok: true, dbFile, ...out }, null, 2));
} finally {
  db.close();
}
