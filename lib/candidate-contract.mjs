// 仅为草稿构建可核对的候选视图；正式入账仍由 confirmDraft 校验。
// 缺失值保持 null，绝不把未知实付伪装成零。
const value = (v) => v === undefined || v === null || v === "" ? null : String(v);
export function candidateContract(fields, projectId) {
  const f = fields || {};
  const items = Array.isArray(f.items) ? f.items : [];
  const payments = Array.isArray(f.extraPayments) ? f.extraPayments : [];
  const missing = [];
  if (f.projectUnknown || f.projectAmbiguous || !projectId) missing.push("project");
  if (!items.length && !f.labor && !f.machine && !f.op && f.direction !== "in") missing.push("item");
  if (!f.businessDate && !f.businessDateHint) missing.push("businessDate");
  if (!value(f.cost) && !value(f.amount) && f.direction !== "in") missing.push("cost");
  if (f.kind !== "cost_only" && !value(f.amount)) missing.push("paid");
  if (f.costConflict || f.splitRequired) missing.push("conflict");
  return {
    version: 1,
    project: { id: projectId == null ? null : Number(projectId), stated: value(f.projectName), unresolved: !!(f.projectUnknown || f.projectAmbiguous) },
    items: items.map((it) => ({ name: value(it.item_name), quantity: value(it.qty), unit: value(it.unit),
      buyUnit: value(it.buy_unit), buyAmount: value(it.buy_amount), settleUnit: value(it.settle_unit), settleAmount: value(it.settle_amount) })),
    amounts: {
      cost: value(f.cost), paid: value(f.amount),
      oldDebtPayments: payments.filter((p) => p?.repayOld).map((p) => ({ amount: value(p.amount), payee: value(p.payee),
        targetEventId: p.linkTargetEventId == null ? null : Number(p.linkTargetEventId),
        targetDate: value(p.repayDate || p.targetDate) })),
      prepayApplied: value(f.prepayApply?.amount), settlementReference: value(f.refSettle),
    },
    evidence: { text: value(f.sourceText || f.description), source: value(f.costSource),
      conflict: f.costConflict || null },
    missing,
  };
}
