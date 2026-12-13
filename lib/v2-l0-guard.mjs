import { QueryIntentSchema } from './v2-llm-query.mjs';

const excluded = /和|与|及|还有|除了|最|排|前|多少种|算不算|是不是|哪个|谁|为什么|差多少|尾款|代付|借款|预付|押金|保证金|备用金|收款|一共|总计|花费|花了/u;
const datePrefix = /^(?:本周|这周|上周|本月|这个月|上月|上个月|本年|今年|本年度|今天|今日|昨天|昨日|(?:\d{4}年)?\d{1,2}月\d{1,2}[号日]?|(?:\d{4}[-./])?\d{1,2}[-./]\d{1,2})$/u;
const metrics = { totalCost: '成本', buyUnit: '进货单价', quantity: '数量' };

export function verifyL0Coverage(rawText, env) {
  if (env.parseSource !== 'l0_rule' || [...rawText].length > 25 || excluded.test(rawText)
    || env.missingRequired?.length || env.ambiguities?.length || env.unparsedFragments?.length) return false;
  const parsed = QueryIntentSchema.safeParse(env.intent);
  if (!parsed.success) return false;
  const { filters, metric, intentType, basis, groupBy, sort, limit, period } = parsed.data;
  if (intentType !== 'items' || basis !== 'cost' || !metrics[metric] || groupBy !== 'none' || sort.by || sort.order || limit) return false;
  if (Object.values(filters).filter(Boolean).length !== 1) return false;
  const target = filters.itemKeyword || filters.businessNo;
  const known = filters.itemKeyword ? env.itemNames : env.businessNos;
  if (!target || !known?.includes(target)) return false;
  const date = env.dateText || '';
  if (date && !datePrefix.test(date)) return false;
  if (Boolean(date) !== (period.kind === 'range') || !rawText.startsWith(date)) return false;
  const rest = rawText.slice(date.length).trim().replace(/^(?:请)?(?:查|问|看)?(?:一下)?/u, '');
  if (!rest.startsWith(target)) return false;
  const tail = rest.slice(target.length).trim().replace(/^的/u, '').replace(/[吗呢？?]+$/u, '');
  return tail === metrics[metric];
}
