import { z } from 'zod';
import { generateCandidate, logModelRun } from './v2-llm-client.mjs';
import { recordModelConfig } from './v2-model-config.mjs';
import { roleOf } from './v2-policy.mjs';

const word = z.string().trim().min(1).max(100).nullable();
const queryShape = z.strictObject({
  intentType: z.enum(['aggregate', 'rank', 'items', 'reconcile', 'cashSummary']),
  projectId: z.number().int().positive(),
  period: z.strictObject({
    kind: z.enum(['all', 'range']),
    relativePreset: z.enum(['none', 'today', 'yesterday', 'day_before_yesterday', 'this_week', 'last_week', 'this_month', 'last_month', 'this_year']),
    dateFrom: z.iso.date().nullable(), dateTo: z.iso.date().nullable(),
  }).refine((p) => p.relativePreset !== 'none' || (p.kind === 'all'
    ? !p.dateFrom && !p.dateTo : Boolean(p.dateFrom && p.dateTo && p.dateFrom <= p.dateTo))),
  basis: z.enum(['cost', 'settlement', 'cash', 'both']),
  metric: z.enum(['totalCost', 'totalSettlement', 'costVsSettlement', 'cashIn', 'cashOut', 'netCash', 'prepayBalance',
    'receivableBalance', 'agentPayableBalance', 'buyUnit', 'settleUnit', 'quantity', 'lineList', 'reconcileDiff', 'costAndCash', 'ownPaid']),
  groupBy: z.enum(['none', 'category', 'date', 'month', 'recipient', 'supplier', 'spec', 'kind']),
  filters: z.strictObject({
    accountNames: z.array(word.unwrap()).min(1).max(20).optional(),
    itemNames: z.array(word.unwrap()).min(1).max(10).optional(),
    categories: z.array(word.unwrap()).min(1).max(10).optional(),
    qtyHundredth: z.number().int().positive().optional(),
    zeroSettlement: z.boolean().optional(), itemKeyword: word, spec: word, category: word, supplier: word, recipient: word,
    docKind: z.enum(['purchase', 'reimbursement', 'income', 'prepay', 'refund', 'counterparty_out', 'counterparty_return', 'agent_repay', 'standalone_payment', 'all']).nullable(),
    businessNo: z.string().trim().min(1).max(64).nullable(),
  }),
  sort: z.strictObject({ by: z.enum(['amount', 'date', 'quantity']).nullable(), order: z.enum(['desc', 'asc']).nullable() }),
  limit: z.number().int().min(1).max(100).nullable(),
});

export function projectVocabulary(db, user, projectId) {
  const role = roleOf(db, user, projectId);
  if (!role) return [];
  const restricted = role === 'employee' || role === 'site';
  const rows = db.prepare(`SELECT i.item_name AS name FROM item_line i
    JOIN ledger_event e ON e.id=i.event_id JOIN business_doc d ON d.id=e.doc_id
    LEFT JOIN v2_doc_meta m ON m.event_id=e.id LEFT JOIN v2_draft v ON v.id=m.draft_id
    WHERE e.project_id=? AND e.state='posted' AND e.kind IN ('expense','cost_only')
      AND NOT EXISTS (SELECT 1 FROM ledger_event r WHERE r.reverses=e.id AND r.state='posted')
      AND length(trim(i.item_name)) BETWEEN 1 AND 100
      AND (?=0 OR COALESCE(v.owner_id,d.recorder)=? OR (?=1 AND EXISTS (
        SELECT 1 FROM doc_assignee a WHERE a.doc_id=d.id AND a.user_id=?)))
    GROUP BY i.item_name ORDER BY count(*) DESC,i.item_name LIMIT 100`)
    .all(projectId, Number(restricted), user.id, Number(role === 'site'), user.id);
  return rows.map((row) => row.name);
}

const modelShape = queryShape.omit({ projectId: true });
function cleanQuery(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const out = { ...value };
  for (const key of ['period', 'sort', 'filters']) {
    const part = value[key];
    if (!part || typeof part !== 'object' || Array.isArray(part)) continue;
    out[key] = { ...part };
    for (const [field, raw] of Object.entries(part)) {
      if (typeof raw === 'string' && !raw.trim()) out[key][field] = null;
      if (key !== 'filters') continue;
      if (['itemKeyword','spec','category','supplier','recipient','businessNo'].includes(field)
        && typeof raw === 'number') out.filters[field] = String(raw);
      if (['itemNames','categories','accountNames'].includes(field) && Array.isArray(raw)) {
        out.filters[field] = raw.map(v => typeof v === 'number' ? String(v) : v);
      }
    }
  }
  if (typeof out.limit === 'string' && !out.limit.trim()) out.limit = null;
  return out;
}
const modelSchema = z.preprocess(cleanQuery, modelShape);
export const QueryIntentSchema = z.preprocess(cleanQuery, queryShape.extend({ requiresFilter: z.boolean().optional() }));
const system = '只把问题解析为查询条件 JSON。不得选工具、计算、写 SQL、生成答案或期间标签。日期以输入为准，未指定则全期。不要省略筛选条件。仅结算额明确为零时设 zeroSettlement=true。大类去类后缀，工具类→工具，项目部小料/小料→小料，其他人工→人工，其他机械→机械，防水→防水费用，广告→广告。例：查弯头各笔进货和结算双单价，用items、lineList、basis=both、itemKeyword=弯头，列出全部匹配行。汇总并列明细用 aggregate，仅按数量筛选时传百分位整数 qtyHundredth。精确品名用 itemNames 数组，多大类用 categories 数组。itemKeyword 只提取核心品名，例如接线铝管185型和95型用接线铝管，不要把多种规格拼进品名。签收明细或各多少个用 items、quantity、basis=cost，保留完整签收人和大类。模糊关键词用 itemKeyword，多关键词用空格分隔。预付款明细用 items 及 docKind=prepay。项目资金余额用 cashSummary，指定账户名原样放 accountNames。押金、借款、保证金余额用 receivableBalance，供应商代付余额用 agentPayableBalance，预付余额用 prepayBalance，明细用 items 和对应单据类型。严格遵守 ' +
  JSON.stringify(z.toJSONSchema(modelShape));

export async function readQueryIntent(db, user, input, today, categories, options) {
  const config = recordModelConfig(db);
  if (!config) return null;
  const result = await generateCandidate(config, {
    name: 'jizhang-query', schema: modelSchema, system,
    prompt: { text: input.text, today, categories, itemNames: projectVocabulary(db, user, input.projectId) },
  }, options);
  logModelRun(db, user, input.projectId, 'query', config.model, result.status);
  return result.record ? { ...result.record, projectId: input.projectId } : { fallbackReason: result.status };
}
