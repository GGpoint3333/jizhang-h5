// 金额与数值算法。与基线 algorithm/reference.py 同语义：
// 金额/单价=整数分，数量=百分位，比例=基点；十进制文本入，两位小数校验。
export class Reject extends Error {
  constructor(code) { super(code); this.code = code; }
}
export function require(ok, code) { if (!ok) throw new Reject(code); }

const DEC2 = /^[0-9]+(?:\.[0-9]{1,2})?$/;
// 十进制文本 → 百分位整数（拒绝超过两位、负号、非数值）。
// 兼容 JSON 数字型金额：外部模型/LLM 常把 amount 返回成 number（如 20、20.5），
// 与手输文本同权校验——凡「最多两位小数」都接受，>2 位仍按 PRECISION 拒绝，
// 避免「金额本身合法却因类型是 number 被误报 PRECISION」。
export function units(text) {
  if (typeof text === "number") {
    require(Number.isFinite(text), "PRECISION");
    text = String(text);
  }
  require(typeof text === "string" && DEC2.test(text), "PRECISION");
  const [whole, fraction = ""] = text.split(".");
  const centVal = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  require(Number.isSafeInteger(centVal), "OVERFLOW");
  return centVal;
}
// 四位小数单价文本转为整数万分元。BigInt 保证在转回 Number 前值可精确表示。
export function units4(value) {
  const text = typeof value === "number" ? String(value) : value;
  require(typeof text === "string" && /^[0-9]+(?:\.[0-9]{1,4})?$/.test(text), "PRECISION");
  const [whole, fraction = ""] = text.split(".");
  const result = BigInt(whole) * 10000n + BigInt(fraction.padEnd(4, "0"));
  require(result <= BigInt(Number.MAX_SAFE_INTEGER), "OVERFLOW");
  return Number(result);
}

// 数量百分位 × 单价万分元，逐行 half-up 到分。
export function lineCostMilli(qtyHundredth, unitMilli) {
  require(Number.isSafeInteger(qtyHundredth) && qtyHundredth >= 0
    && Number.isSafeInteger(unitMilli) && unitMilli >= 0, "PRECISION");
  const cost = (BigInt(qtyHundredth) * BigInt(unitMilli) + 5000n) / 10000n;
  require(cost <= BigInt(Number.MAX_SAFE_INTEGER), "OVERFLOW");
  return Number(cost);
}

// 单价万分元 → 十进制字符串，保留至多四位小数。
export function money4(n) {
  return Math.floor(n / 10000) + "." + String(n % 10000).padStart(4, "0");
}

// 分 → 两位小数字符串
export function money(n) {
  const a = Math.abs(n);
  return (n < 0 ? "-" : "") + Math.floor(a / 100) + "." + String(a % 100).padStart(2, "0");
}
// 对称四舍五入 round(n/d)，d>0；负半分取 -0.01 方向
export function halfUp(numerator, denominator) {
  require(denominator > 0, "DIVISOR");
  const rounded = Math.floor((2 * Math.abs(numerator) + denominator) / (2 * denominator));
  return numerator < 0 ? -rounded : rounded;
}
// 行成本（分）= round(数量百分位 × 单价分 / 100)
export function lineCost(qtyHundredth, unitCent) {
  return halfUp(qtyHundredth * unitCent, 100);
}
// 权重分摊：最大余数法，同余按不可变 key 升序；Σ结果=total 精确守恒
export function apportion(total, weights) {
  const keys = Object.keys(weights);
  require(total >= 0 && keys.length > 0 && keys.every((k) => Number.isInteger(weights[k]) && weights[k] > 0), "WEIGHTS");
  const W = keys.reduce((s, k) => s + weights[k], 0);
  const q = {}, r = {};
  for (const k of keys) {
    const prod = total * weights[k];
    q[k] = Math.floor(prod / W);
    r[k] = prod % W;
  }
  const priority = keys.slice().sort((a, b) => (r[b] - r[a]) || (a < b ? -1 : a > b ? 1 : 0));
  let left = total - keys.reduce((s, k) => s + q[k], 0);
  for (const k of priority) { if (left <= 0) break; q[k] += 1; left -= 1; }
  return q;
}
// 手工拆分：Σ分项必须精确等于总额，否则 SPLIT_SUM
export function manualSplit(total, entries) {
  const keys = Object.keys(entries);
  const parts = {};
  for (const k of keys) parts[k] = units(entries[k]);
  require(keys.length > 0 && keys.reduce((s, k) => s + parts[k], 0) === total, "SPLIT_SUM");
  return parts;
}
// 票上支付比例（基点）：开票为零 → 待核，不做除法
export function invoiceRate(billedCent, paidCent) {
  if (billedCent === 0) return { rate: "待核", gapCent: billedCent - paidCent };
  return { rateBp: halfUp(paidCent * 10000, billedCent), gapCent: billedCent - paidCent };
}
