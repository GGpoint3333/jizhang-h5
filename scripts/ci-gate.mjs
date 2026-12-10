import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = process.cwd();
const STRICT = process.argv.includes('--strict');
const SCOPES = ['app', 'lib', 'scripts', 'tests', 'middleware.js'];
const EXTS = new Set(['.js', '.jsx', '.mjs', '.ts', '.tsx']);

function walk(target) {
  const full = join(ROOT, target);
  let st;
  try {
    st = statSync(full);
  } catch {
    return [];
  }
  if (st.isFile()) return [target];
  const files = [];
  for (const name of readdirSync(full)) {
    const rel = join(target, name);
    const child = statSync(join(ROOT, rel));
    if (child.isDirectory()) {
      files.push(...walk(rel));
    } else if (EXTS.has(rel.slice(rel.lastIndexOf('.')))) {
      files.push(rel);
    }
  }
  return files;
}

const files = SCOPES.flatMap(walk).sort();

const RULES = [
  {
    id: 'K08',
    desc: '禁止在 lib/ledger-writer.mjs 之外 import ledger.mjs / payment.mjs',
    appliesTo: (f) => !['lib/ledger-writer.mjs', 'scripts/ci-gate.mjs'].includes(f),
    regex: /(?:from\s+['"][^'"]*(?:ledger|payment)\.mjs['"]|import\(\s*['"][^'"]*(?:ledger|payment)\.mjs['"]\s*\))/g,
  },
  {
    id: 'K03',
    desc: '禁止出现 Number(...) 浮点乘除 100（前后端共用 lib/money.mjs）',
    appliesTo: (f) => (f.startsWith('app/') || f.startsWith('lib/')) && f !== 'lib/money.mjs',
    regex: /Number\([^)]*\)\s*\*\s*100|Number\([^)]*\)\s*\*\s*[a-zA-Z_.]+Cent/g,
  },
  {
    id: 'K04',
    desc: '禁止对金额使用 ??0 或 ||0 或三元压平四态编码',
    appliesTo: (f) => f.startsWith('app/') || f.startsWith('lib/'),
    regex: /(?:(?:paidCent|costCent|buyUnitCent|settlementReferenceCent|amountCent|payableCent|oldDebtCent|prepayCent)\s*(?:\?\?|\|\|)\s*0|toCent\([^)]*\)\s*\|\|\s*0|(?:paidCent|costCent|buyUnitCent|settlementReferenceCent|amountCent|payableCent|oldDebtCent|prepayCent|totalCent)\s*(?:===|==)\s*null\s*\?\s*0\s*:|(?:paidCent|costCent|buyUnitCent|settlementReferenceCent|amountCent|payableCent|oldDebtCent|prepayCent|totalCent)\s*(?:!==|!=)\s*null\s*\?[^:]+:\s*0)/g,
  },
  {
    id: 'K07',
    desc: '禁止依赖 JIZHANG_V2_ENABLED 软开关',
    appliesTo: (f) => f === 'middleware.js' || f.startsWith('app/') || f.startsWith('lib/'),
    regex: /JIZHANG_V2_ENABLED/g,
  },
];

const M24_CLEAN_FILES = new Set([
  'app/v2/page.jsx',
  'components/MoneyInput.jsx',
  'instrumentation.js',
  'lib/audit.mjs',
  'lib/ledger-writer.mjs',
  'lib/v2-admin.mjs',
  'lib/v2-context.mjs',
  'lib/v2-extract.mjs',
  'lib/v2-numeral.mjs',
  'lib/v2-outbox.mjs',
  'lib/v2-policy.mjs',
  'lib/v2-project.mjs',
  'lib/v2-query.mjs',
  'lib/v2-store.mjs',
  'lib/v2.mjs',
  'scripts/acceptance.mjs',
  'scripts/ci-gate.mjs',
  'scripts/init-hwm.mjs',
  'scripts/lib/invariants.mjs',
  'scripts/restore.mjs',
  'tests/invariants.test.mjs',
  'tests/m1-security-matrix.test.mjs',
  'tests/m2-text-draft.test.mjs',
  'tests/m3-accounting.test.mjs',
  'tests/m4-ui-offline.test.mjs',
  'tests/m5-migration-restore.test.mjs',
  'tests/regression/m0-failing-assertions.test.mjs',
  'tests/rg09-baseline.test.mjs',
]);

const hits = [];
for (const file of files) {
  const lines = readFileSync(join(ROOT, file), 'utf8').split('\n');
  for (const rule of RULES) {
    if (!rule.appliesTo(file)) continue;
    lines.forEach((line, idx) => {
      rule.regex.lastIndex = 0;
      if (rule.regex.test(line)) {
        hits.push({
          rule: rule.id,
          file,
          line: idx + 1,
          text: line.trim(),
          inNewM24File: M24_CLEAN_FILES.has(file),
        });
      }
    });
  }
}

const m24Hits = hits.filter((h) => h.inNewM24File);
const m1GateHits = hits.filter((h) => h.rule === 'K07' || h.rule === 'K08');
console.log(JSON.stringify({
  mode: STRICT ? 'strict' : 'm1-enforced',
  totalHits: hits.length,
  m24NewFileHits: m24Hits.length,
  m1SecurityGateHits: m1GateHits.length,
  byRule: RULES.map((r) => ({ rule: r.id, desc: r.desc, count: hits.filter((h) => h.rule === r.id).length })),
  hits,
}, null, 2));

if (m24Hits.length > 0) {
  console.error(`CI gate failed: ${m24Hits.length} violations in M24/M1 clean files`);
  process.exit(1);
}
if (m1GateHits.length > 0) {
  console.error(`CI M1 security gate failed: ${m1GateHits.length} K07/K08 violations`);
  process.exit(1);
}
if (STRICT && hits.length > 0) {
  console.error(`CI strict gate failed: ${hits.length} violations`);
  process.exit(1);
}
