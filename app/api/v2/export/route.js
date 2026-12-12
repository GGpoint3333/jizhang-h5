import { db, json, currentUser, fail } from '@/lib/api.mjs';
import { factQuery, roleOf } from '@/lib/v2.mjs';
import { money, money4 } from '@/lib/money.mjs';
import { adjustmentLabels } from '@/lib/v2-labels.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function quote(value, neutralize = true) {
  let text = value == null ? '' : String(value);
  if (neutralize && typeof value === 'string' && /^(?:[\s\uFEFF]*[=+@-]|[\t\r\n])/u.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

const asYuan = (cent) => cent == null ? '' : money(cent);

export async function GET(req) {
  const user = currentUser(req);
  if (!user) return json({ error: 'UNAUTHORIZED' }, 401);
  try {
    const { searchParams } = new URL(req.url);
    const projectId = Number(searchParams.get('projectId'));
    const filters = Object.fromEntries(['dateFrom', 'dateTo', 'kind', 'keyword', 'supplier', 'categoryName', 'spec']
      .filter((key) => searchParams.has(key)).map((key) => [key, searchParams.get(key)]));
    const database = db();
    const { items, cashRecords } = factQuery(database, user, { projectId, metric: 'items', item: null, browse: true, ...filters });
    const role = roleOf(database, user, projectId);
    const canSeeCash = ['owner', 'finance'].includes(role);
    const columns = [
      ['业务日期', (row) => row.businessDate],
      ['业务号', (row) => row.businessNo],
      ['业务类型', (row) => row.kind ? adjustmentLabels[row.kind] : '成本明细'],
      ['行号', (row) => row.lineIndex == null ? '' : row.lineIndex + 1],
      ['品名', (row) => row.item],
      ['规格', (row) => row.spec],
      ['数量', (row) => row.quantity],
      ['单位', (row) => row.unit],
      ['记账大类', (row) => row.categoryName ?? (row.historySplit ? '历史整单分摊' : '')],
      ['作业部位', (row) => row.workPart],
      ['班次/备注', (row) => row.shiftNote],
      ['供应商', (row) => row.supplier],
      ['签收人', (row) => row.recipient],
      ...(role === 'manager' ? [] : [
        ['成本（元）', (row) => asYuan(row.costCent), false],
        ['进货单价（元）', (row) => row.buyUnitMilli == null ? asYuan(row.buyUnitCent) : money4(row.buyUnitMilli), false],
      ]),
      ...(canSeeCash ? [
        ['结算单价（元）', (row) => row.settleUnitMilli == null ? '' : money4(row.settleUnitMilli), false],
        ['结算参考总额（元）', (row) => asYuan(row.settlementReferenceCent), false],
        ['现金变动（元）', (row) => asYuan(row.amountCent), false],
        ['行实付分摊', (row) => row.paymentAllocation === 'unallocated' ? '未分摊' : ''],
      ] : []),
    ];
    const rows = canSeeCash ? [...items, ...cashRecords] : items;
    const csv = '\uFEFF' + [columns.map(([label]) => quote(label)).join(','),
      ...rows.map((row) => columns.map(([, read, neutralize]) => quote(read(row), neutralize)).join(','))].join('\r\n') + '\r\n';
    return new Response(csv, { headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="project-${projectId}-v2.csv"`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    } });
  } catch (error) {
    return fail(error, req, user, 'v2:export');
  }
}
