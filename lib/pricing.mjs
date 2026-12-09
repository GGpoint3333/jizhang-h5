// 明细计价规则（m10325 P0②）：实物数量与计价数量分开，金额只按「计价数量 × 对应单价」计算。
//
// 草稿卡与入账共用这一套规则（单一真源），避免「页面算出来一个数、服务端算出另一个数」：
//  - effQty：有计价数量就用计价数量，否则用实物数量（普通材料默认两者相同）。
//  - priceUnit：单价所属单位。解析时「每平方 43.50」→ price_unit='平方'；
//    若用户把计价数量改成 5 个却仍保留「每平方」单价，则 priced_unit='个' ≠ price_unit='平方'，
//    视为单位错配，页面阻止确认、服务端也拒绝（PRICED_UNIT）。
//  - validateLines：逐行算成本/结算，并校验整笔成本合计（LINE_SUM）。
import { units, lineCost } from "./money.mjs";

const UNIT_ALIAS = { 只: "支", 平方: "平方米" };
export function normUnit(u) {
  const s = String(u ?? "").trim();
  if (!s) return "";
  return UNIT_ALIAS[s] || s;
}

// 实际参与计价的数量的百分位整数（240 = 2.40），以及它带的单位。
export function effQty(it) {
  const pricedRaw = it.priced_qty ?? it.pricedQty ?? it.priced_qty_hundredth;
  if (pricedRaw != null && String(pricedRaw).trim() !== "") {
    const cent = typeof pricedRaw === "number" && Number.isInteger(pricedRaw) && it.priced_qty_hundredth != null
      ? pricedRaw
      : units(pricedRaw);
    return { cent, unit: normUnit(it.priced_unit ?? it.pricedUnit), priced: true };
  }
  const q = it.qty ?? it.qty_hundredth;
  return { cent: q != null && String(q).trim() !== "" ? units(q) : null, unit: normUnit(it.unit), priced: false };
}

// 逐行校验：返回 { computedCostCent, computedSettleCent, issues }。
// issues 里每项 { index, field, code, message }，field 用于前端标红对应输入框。
export function validateLines(items, costCent) {
  const issues = [];
  let computedCostCent = null;
  let computedSettleCent = null;
  if (!Array.isArray(items) || items.length === 0) return { computedCostCent: null, computedSettleCent: null, issues };

  items.forEach((it, index) => {
    const q = effQty(it);
    const buy = it.buy_unit ?? it.buyUnit ?? it.buy_unit_cent;
    const settle = it.settle_unit ?? it.settleUnit ?? it.settle_unit_cent;
    const buyCent = buy != null && String(buy).trim() !== "" ? units(buy) : null;
    const settleCent = settle != null && String(settle).trim() !== "" ? units(settle) : null;

    // 计价数量必须有单位，否则无法判断单价是「每个」还是「每平方」
    if (q.priced && !q.unit) {
      issues.push({ index, field: "priced_unit", code: "PRICED_UNIT", message: "计价数量缺少计价单位（如平方/个）" });
    }
    // 单价所属单位与计价单位必须一致：把计价数量改成「5 个」却留着「每平方 43.50」→ 拦下
    const priceUnit = normUnit(it.price_unit ?? it.priceUnit);
    if (q.priced && priceUnit && q.unit && priceUnit !== q.unit) {
      issues.push({
        index, field: "priced_qty", code: "PRICED_UNIT",
        message: `单价是每${priceUnit}的，计价数量却是 ${q.cent / 100} ${q.unit}：请按${priceUnit}填计价数量，或改成每${q.unit}的单价`,
      });
    }
    if (q.cent != null && q.cent <= 0 && (buyCent != null || settleCent != null)) {
      issues.push({ index, field: q.priced ? "priced_qty" : "qty", code: "PRICED_QTY", message: "计价数量必须大于 0" });
    }

    // 金额按计价数量 × 单价（不按实物数量）
    if (q.cent != null && buyCent != null) {
      computedCostCent = (computedCostCent ?? 0) + lineCost(q.cent, buyCent);
    }
    if (q.cent != null && settleCent != null) {
      computedSettleCent = (computedSettleCent ?? 0) + lineCost(q.cent, settleCent);
    }
  });

  if (costCent != null && computedCostCent != null && computedCostCent !== costCent) {
    issues.push({
      index: null, field: "cost", code: "LINE_SUM",
      message: `明细按计价数量算出的成本是 ${(computedCostCent / 100).toFixed(2)} 元，与成本金额 ${(costCent / 100).toFixed(2)} 元不一致`,
    });
  }
  return { computedCostCent, computedSettleCent, issues };
}

// 入账前拦截：有任何 issue 就抛错（第一个 issue 的错误码），错单绝不落账。
export function assertLines(items, costCent) {
  const { issues, computedCostCent, computedSettleCent } = validateLines(items, costCent);
  if (issues.length > 0) {
    const e = new Error(issues[0].code);
    e.code = issues[0].code;
    e.detail = issues;
    throw e;
  }
  return { computedCostCent, computedSettleCent };
}
