// 语音口令解析（3.0 真实语音闭环）：把口语指令映射为会话动作，支持中文数字。
// 覆盖最小完整演示里的：确认记账 / 确认记成本 / 金额改二十二 / 示例单位付的 / 结束会话 / 查一下 / 那结算价呢。
const CN_NUM = { "零": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9 };
const CN_UNIT = { "十": 10, "百": 100, "千": 1000, "万": 10000 };

// 中文数字 → 阿拉伯数字整数值。只处理整数「二十二」「一百零一」「两万五」等。
// 「两万五」= 2×10000 + 5×1000 = 25000（万 后无「零」的单数字是下一级单位简写）；
// 「一万零五」= 10005（有「零」则字面相加）。
export function cnNum(s) {
  const t = String(s || "").replace(/元|块|角|分/g, "");
  const D = { "零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9 };
  const U = { "十": 10, "百": 100, "千": 1000 };
  const sec = (seg) => {
    let total = 0, num = 0;
    for (const c of seg) {
      if (D[c] != null) num = D[c];
      else if (U[c] != null) { total += (num === 0 ? 1 : num) * U[c]; num = 0; }
    }
    return total + num;
  };
  const wanAt = t.indexOf("万");
  if (wanAt < 0) return sec(t);
  const hi = t.slice(0, wanAt);
  const lo = t.slice(wanAt + 1);
  let loV = sec(lo);
  // 万后段无「零」且无十/百/千单位 → 单位简写（两万五 = 25000 而非 20005）
  if (lo && !/零|〇/.test(lo) && !/[十百千]/.test(lo) && loV > 0 && loV < 1000) loV *= 1000;
  return (sec(hi) || 1) * 10000 + loV;
}

// 把「22」「22.5」规范为两位小数字符串（line.money units 要求 DEC2）。
function hostNumber(v) {
  const n = String(v || "").trim();
  if (/^[0-9]+$/.test(n)) return n + ".00";
  if (/^[0-9]+\.[0-9]{1,2}$/.test(n)) { const [a, b] = n.split("."); return a + "." + (b + "00").slice(0, 2); }
  return "";
}

// 解析一句话是「业务叙述」还是「会话口令」。
export function parseCommand(text) {
  const t = String(text || "").replace(/\s+/g, "").trim();
  if (!t) return { cmd: "utterance" };

  const deny = /不要|别|不用|免了|取消/.test(t);
  const CN = "([0-9]+(?:\\.[0-9]{1,2})?|[一二三四五六七八九十两零百千万]+)";
  const toAmt = (raw) => {
    const v = /^[0-9]/.test(raw) ? raw : String(cnNum(raw));
    return v && v !== "0" ? hostNumber(v) : "";
  };

  // 确认口令：仅明确口令触发；「不要确认记账」等否定不触发（A07/自触发防护）。
  if (/确认记账/.test(t) && !deny) return { cmd: "confirm", mode: "paid" };
  if (/(?:确认记成本|只记成本|仅记成本)/.test(t) && !deny) return { cmd: "confirm", mode: "cost" };

  // 结束/退出会话。
  if (/^(?:结束|退出|关闭)(?:会话|记账|账本)?$/.test(t) || /^结束/.test(t)) return { cmd: "end" };

  // 定向纠错（E02/R02）：先按「结算价/成本/实付」区分目标字段，只改目标，不动其它字段。
  const settleM = t.match(new RegExp("(?:结算价|结算单价|交付价|交付单价|结算金额|结算合计|交付金额|交付合计)\\s*(?:改成|改为|改|是)\\s*" + CN));
  if (settleM) { const v = toAmt(settleM[1]); if (v) return { cmd: "settle_unit", value: v }; }
  const costM = t.match(new RegExp("(?:成本|进货金额|进货合计|进货价|进货单价)\\s*(?:改成|改为|改|是)\\s*" + CN));
  if (costM) { const v = toAmt(costM[1]); if (v) return { cmd: "cost", value: v }; }
  const paidM = t.match(new RegExp("实付\\s*(?:改成|改为|改|是)\\s*" + CN));
  if (paidM) { const v = toAmt(paidM[1]); if (v) return { cmd: "amount", target: "paid", amount: v }; }

  // m13039 品名/材料纠错：「品名改成示例管材」「材料改为X」→ 只改品名，不动数量/单价/成本/入账方式。
  // 必须在兜底「金额改/改成」之前识别，否则「品名改成X」会被当成改金额或落到普通解析覆盖明细。
  const itemM = t.match(/^(?:品名|材料|物品|商品|货品)\s*(?:改成|改为|改|是)\s*(.+)$/);
  if (itemM && itemM[1]) {
    const v = itemM[1].trim().replace(/[，,。.\s]+$/g, "");
    if (v) return { cmd: "item", value: v };
  }

  // m13039 付款补充：「已支付18元，付款账户为测试记账账户」→ 只改实付金额 + 可选账户，不碰采购明细。
  const payAmtM = t.match(new RegExp("(?:已支付|已付|付了|已经付|付款|实付)\\s*" + CN + "\\s*元?"));
  if (payAmtM) {
    const v = toAmt(payAmtM[1]);
    if (v) {
      const accM = t.match(/(?:付款账户|账户|账号)\s*(?:为|是|＝|=)\s*([^，,。]+)$/);
      const acct = accM ? accM[1].trim().replace(/[，,。.\s]+$/g, "") : "";
      return { cmd: "payment", amount: v, accountName: acct || undefined };
    }
  }

  // 用途/位置：加上=追加；改成/是=替换（E02 追加与替换语义分开）。
  const locAppend = t.match(/^(?:用途|位置|部位)\s*(?:加上|增加|补充|还要|再)\s*(.+)$/);
  if (locAppend && locAppend[1]) return { cmd: "location", mode: "append", value: locAppend[1].trim() };
  const locReplace = t.match(/^(?:用途|位置|部位)\s*(?:改成|改为|是|：|:)\s*(.+)$/);
  if (locReplace && locReplace[1]) return { cmd: "location", mode: "replace", value: locReplace[1].trim() };

  // 金额改二十二 / 实付改二十二元 / 改成 22.5（兜底：只动实付金额）。
  const am = t.match(new RegExp("(?:金额改|实付改|改成|改为|改)[^\\d一二三四五六七八九十两]*" + CN));
  if (am) { const v = toAmt(am[1]); if (v) return { cmd: "amount", target: "any", amount: v }; }

  // 账户：示例单位付的 / 经管人A支付 / 项目部付现。
  const acct = t.match(/([^，,。]{2,12}?)(?:付的|支付|付$|付，|付。)/);
  if (acct && !/账户|账号/.test(acct[1])) return { cmd: "account", accountName: acct[1].trim() };

  // 费用类别澄清：「小料」「归到小料」「算小料」「类别是广告」等，把类别定下来（用于反问后的补充）。
  const catM = t.match(new RegExp("^(?:类别|分类|归到|归入|算|计入|属于)?\\s*(?:是|改成|改为)?\\s*(小料|广告|人工|机械|项目部其他|其他杂费|防水费用|防水辅助材料)$"));
  if (catM) return { cmd: "category", category: catM[1] };

  // 专户澄清（保证金/借款）：「挂在XX保证金专户」「XX保证金专户」「投标保证金」→ 用对方/单号定位专户。
  const lotM = t.match(/(?:挂在|挂到|放到|记在|选)?\s*([^，,。]{2,16}?)(?:专户|保证金专户|借款专户|押金专户)?\s*$/);
  if (lotM && /保证金|押金|借款|借出|专户/.test(t) && !/^(?:结束|退出|关闭|确认)/.test(t)) {
    return { cmd: "lot", lotName: lotM[1].trim() };
  }

  return { cmd: "utterance" };
}