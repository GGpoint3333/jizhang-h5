import { abilityOf } from './v2.mjs';
import { stripMoneyKeys } from './v2-project.mjs';
import { queryAggregate, queryRank, queryItems, queryReconcile, queryCashSummary } from './v2-query-tools.mjs';

const routes = { aggregate: queryAggregate, rank: queryRank, items: queryItems,
  reconcile: queryReconcile, cashSummary: queryCashSummary };

export function routeQuery(db, user, intent, cutoff) {
  const { role } = abilityOf(db, user, intent.projectId);
  const full = ['owner', 'finance'].includes(role);
  const message = '当前条件下未查到相关记录';
  const f = intent.filters;
  if (!role || (!full && (intent.intentType !== 'items' || intent.sort.by === 'amount'
    || f.zeroSettlement || (f.docKind && !['all', 'purchase', 'reimbursement'].includes(f.docKind))
    || intent.basis === 'settlement' || intent.basis === 'both'
    || !['quantity', 'lineList', 'totalCost', 'buyUnit', 'ownPaid'].includes(intent.metric)))
    || (role === 'manager' && (!['quantity', 'lineList'].includes(intent.metric) || intent.basis !== 'cost'))) {
    return { status: 'missing', message };
  }
  if (f.accountNames && intent.intentType !== 'cashSummary') return { status: 'missing', message };
  const data = routes[intent.intentType]({ db, user, intent, cutoff, full });
  if (data.status === 'empty') return data;
  if (!data.recordCount) return { status: 'empty', message };
  return { status: 'ok', ...(role === 'manager' ? stripMoneyKeys(data) : data) };
}
