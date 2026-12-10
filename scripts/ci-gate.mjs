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
    desc: '禁止对金额使用 ??0 或 ||0 压平四态编码',
    appliesTo: (f) => f.startsWith('app/') || f.startsWith('lib/'),
    regex: /(?:(?:paidCent|costCent|buyUnitCent|settlementReferenceCent|amountCent|payableCent|oldDebtCent|prepayCent)\s*(?:\?\?|\|\|)\s*0|toCent\([^)]*\)\s*\|\|\s*0)/g,
  },
  {
    id: 'K07',
    desc: '禁止依赖 JIZHANG_V2_ENABLED 软开关',
    appliesTo: (f) => f === 'middleware.js' || f.startsWith('app/') || f.startsWith('lib/'),
    regex: /JIZHANG_V2_ENABLED/g,
  },
];

const M24_CLEAN_FILES = new Set([
  'scripts/acceptance.mjs',
  'scripts/lib/invariants.mjs',
  'scripts/ci-gate.mjs',
  'tests/invariants.test.mjs',
  'tests/rg09-baseline.test.mjs',
  'tests/regression/m0-failing-assertions.test.mjs',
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
console.log(JSON.stringify({
  mode: STRICT ? 'strict' : 'baseline',
  totalHits: hits.length,
  m24NewFileHits: m24Hits.length,
  byRule: RULES.map((r) => ({ rule: r.id, desc: r.desc, count: hits.filter((h) => h.rule === r.id).length })),
  hits,
}, null, 2));

if (m24Hits.length > 0) {
  console.error(`CI gate failed: ${m24Hits.length} violations in M24 new files`);
  process.exit(1);
}
if (STRICT && hits.length > 0) {
  console.error(`CI strict gate failed: ${hits.length} violations`);
  process.exit(1);
}
