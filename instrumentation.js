export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.NEXT_PHASE === 'phase-production-build') return;
  const { existsSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { openDb } = await import('./lib/db.mjs');
  const { assertStartupStores } = await import('./lib/v2-store.mjs');
  const dbPath = process.env.JIZHANG_DB || join(process.cwd(), 'data', 'jizhang.db');
  if (!existsSync(dbPath)) return;
  const d = openDb(dbPath);
  try {
    assertStartupStores(d);
  } catch (err) {
    console.error(`[startup-fail-closed] ${err?.message || err}`);
    d.close();
    process.exit(1);
  }
  d.close();
}
