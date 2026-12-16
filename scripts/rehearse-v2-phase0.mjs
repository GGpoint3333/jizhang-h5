import { deepStrictEqual } from 'node:assert/strict';
import { copyFileSync, existsSync, lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { applyMigrations } from '../lib/auth.mjs';
import { openDb } from '../lib/db.mjs';
import { assertSupportedNodeVersion } from '../lib/node-runtime.mjs';
import { assertLedgerInvariants } from './lib/invariants.mjs';

const migration31 = 'v2_project_income';
class RehearsalError extends Error {}

const reconciliation = {
  cost: "SELECT category_id, SUM(amount_cent) AS cents FROM posted_allocation WHERE project_id=? AND basis='cost' GROUP BY category_id ORDER BY category_id",
  cash: `SELECT account_id, SUM(CASE WHEN amount_cent > 0 THEN amount_cent ELSE 0 END) AS inflow,
                SUM(CASE WHEN amount_cent < 0 THEN -amount_cent ELSE 0 END) AS outflow
         FROM posted_cash WHERE project_id=? GROUP BY account_id ORDER BY account_id`,
  payable: 'SELECT target_event_id, payable_cent FROM v_payable WHERE project_id=? ORDER BY target_event_id',
  prepayment: 'SELECT cash_line_id, unapplied_cent FROM v_prepay_paid WHERE project_id=? ORDER BY cash_line_id',
  receivable: 'SELECT lot_id, outstanding_cent FROM receivable_balance WHERE project_id=? ORDER BY lot_id',
};

function verifyDatabase(db, stage) {
  const [integrity] = db.prepare('PRAGMA integrity_check(1)').all();
  if (integrity?.integrity_check !== 'ok') throw new RehearsalError(`${stage}: integrity_check failed`);
  if (db.prepare('PRAGMA foreign_key_check').get()) throw new RehearsalError(`${stage}: foreign_key_check failed`);
  try {
    assertLedgerInvariants(db);
  } catch (cause) {
    throw new RehearsalError(`${stage}: ledger invariants failed`, { cause });
  }
}

function readProject(db, id) {
  if (!db.prepare('SELECT 1 FROM project WHERE id=?').get(id)) throw new RehearsalError('Project ID missing from snapshot');
  return Object.fromEntries(Object.entries(reconciliation).map(([metric, sql]) => {
    const statement = db.prepare(sql);
    statement.setReadBigInts(true);
    return [metric, statement.all(id)];
  }));
}

function readStandaloneSnapshot(path) {
  const info = lstatSync(path, { bigint: true });
  if (!info.isFile() || ['-wal', '-shm', '-journal'].some((suffix) => existsSync(path + suffix))) {
    throw new RehearsalError('Expected a standalone snapshot file without SQLite sidecars');
  }
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs];
}

export function rehearsePhase0({ snapshot, projectIds }) {
  assertSupportedNodeVersion();
  if (!snapshot || projectIds?.length !== 3 || new Set(projectIds).size !== 3 ||
      !projectIds.every((id) => Number.isSafeInteger(id) && id > 0)) {
    throw new RehearsalError('Provide a snapshot and three distinct positive project IDs');
  }
  const sourceInfo = readStandaloneSnapshot(snapshot);
  const directory = mkdtempSync(join(tmpdir(), 'jizhang-031-'));
  try {
    const copy = join(directory, 'rehearsal.db');
    copyFileSync(snapshot, copy);
    deepStrictEqual(readStandaloneSnapshot(snapshot), sourceInfo, 'Snapshot changed during copy');
    const db = openDb(copy);
    try {
      const versions = () => db.prepare('SELECT version, name FROM schema_migration ORDER BY version').all();
      const baseline = versions();
      if (baseline.length !== 30 || !baseline.every(({ version }, index) => version === index + 1)) {
        throw new RehearsalError('Snapshot must contain exactly migrations 001 through 030');
      }
      verifyDatabase(db, 'Before migration');
      const originals = projectIds.map((id) => readProject(db, id));
      applyMigrations(db);
      const expected = [...baseline, { version: 31, name: migration31 }];
      deepStrictEqual(versions().map((row) => ({ ...row })), expected.map((row) => ({ ...row })), 'Unexpected migration history');
      verifyDatabase(db, 'After migration');
      for (const [index, id] of projectIds.entries()) {
        const before = originals[index];
        const after = readProject(db, id);
        for (const metric of Object.keys(reconciliation)) {
          try {
            deepStrictEqual(after[metric], before[metric]);
          } catch (cause) {
            throw new RehearsalError(`Reconciliation failed for project ${index + 1}: ${metric}`, { cause });
          }
        }
      }
      return { status: 'passed', migration: 31, reconciledProjects: 3, checks: Object.keys(reconciliation) };
    } finally {
      db.close();
    }
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { snapshot: { type: 'string' }, project: { type: 'string', multiple: true } } });
    const projectIds = values.project?.map((value) => /^[1-9][0-9]*$/.test(value) ? Number(value) : NaN);
    console.log(JSON.stringify(rehearsePhase0({ snapshot: values.snapshot, projectIds })));
  } catch (error) {
    const message = error instanceof RehearsalError ? error.message : 'Check snapshot access, schema or migration execution';
    console.error(`Migration rehearsal failed. ${message}.`);
    process.exitCode = 1;
  }
}
