// 一句话记账的草稿解析（本地规则引擎，亦作隔离环境 mock 模型）。
import nzh from "nzh";
import { units, money, lineCost } from "./money.mjs";
// 只产出建议字段，一切以用户确认为准；确认前不写库。
// 工单整改：①实付金额只认显式付款词，绝不把「单价/金额」标签数字当支出；
// ②结构化采购句（规格/数量单位/进货单价/进货金额/交付(结算)单价/结算金额/位置/签收人）解析为可核对 items；
// ③句中无付款事实→amount 留空待确认，若有进货/结算金额→kind=cost_only（只确认成本不动现金）。
// m04891 整改：④「位置…用的 + 品名…买了 N 单位」句式（防爆插头），拆「三相四针」进规格、取完整位置「地库排水」；
// ⑤「每套进价 / 进货合计 / 交付每套 / 结算合计」等口语单价/金额写法可与结构化字段同权识别。
const CAT_WORDS = ["小料", "广告", "人工", "机械", "项目部其他", "其他杂费", "防水费用", "防水辅助材料"];
// 长单位在前，避免「100平方米」被拆成「100米」；m17015 补「方/袋/包/组」等口语单位，
// 否则「沙子20方」「砂浆20袋」的数量单位抽不出来，会整段并进品名。
const UNIT_WORDS = "平方米|平方|工日|公斤|千克|方|袋|包|组|支|张|只|个|套|桶|卷|米|平|件|台|班|吨|块|盒|箱|人|对";
const UNIT_ONE = "一整套支个张只卷桶件台班吨米块人对";
// m17015：裸「每X N元」的 X 也要认口语单位（每方90/每袋25），否则 buy_unit 抽不到。
const UNIT_ONE_EXT = UNIT_ONE + "方袋包组盒箱平";
const UNIT_CLS = "[" + UNIT_ONE + "]";
const NUM = "([0-9]+(?:\\.[0-9]{1,2})?)";
// 机械时间单位只有口语「时/小时」的差别；台班与小时之间没有默认换算率。
function machineDurationUnit(u) {
  const s = String(u || "").trim();
  if (s === "时" || s === "小时") return "小时";
  if (s === "台班") return "台班";
  return s || "";
}
function priceUnitFromMatch(m) {
  if (!m || !m[0]) return "";
  const s = String(m[0]);
  const per = s.match(/每\s*(平方米|平方|工日|公斤|千克|台班|小时|平|时|米|方)/);
  if (per) return per[1] === "时" ? "小时" : per[1];
  const label = s.match(/(台班|小时|时|工日|平方米|平方)\s*单价/);
  if (label) return label[1] === "时" ? "小时" : label[1];
  return "";
}

// 把「三相四针防爆插头」拆成 spec=三相四针、name=防爆插头（规格量词串前置，只拆明确形态）。
export function splitSpec(name) {
  const n = String(name || "");
  const m = n.match(/([0-9一二三四五六七八九十两]+相[0-9一二三四五六七八九十两]*针)(.+)/);
  if (m && m[2].length >= 2) return { spec: m[1], name: m[2] };
  return { name: n };
}

// 品名清洗（P0①）：剥掉粘在品名尾部的数量+单位（「材料接头10个」→「材料接头」），
// 只剥尾部、只在剥完仍剩 ≥2 字时生效，避免把「5个」这类纯数量当品名或剥空。
export function cleanItemName(name) {
  const n0 = String(name || "").trim();
  if (!n0) return n0;
  let n = n0;
  // m17015：反复剥尾部「数量+单位」与「费/租金+金额」——
  // 「沙子20方」→沙子、「租脚手架一套」→租脚手架、「广告喷绘制作费1200元」→广告喷绘。
  for (let i = 0; i < 3; i++) {
    const before = n;
    n = n.replace(new RegExp("\\s*(?:[0-9]+(?:\\.[0-9]{1,2})?|[一二两三四五六七八九十]+)\\s*(?:" + UNIT_WORDS + ")$"), "").trim();
    // m18048 §4：「免钉胶4支共60元」尾巴要整体剥掉，否则品名吞掉数量+金额。
    n = n.replace(new RegExp("\\s*" + NUM + "\\s*(?:" + UNIT_WORDS + ")\\s*(?:共|总共|合计|总计)\\s*" + NUM + "\\s*(?:元|块)?$"), "").trim();
    // m24193 ④：「买电表65元」这种只给金额、不给数量/单价的说法，品名后面不能挂着「65元」。
    n = n.replace(new RegExp("\\s*" + NUM + "\\s*(?:元|块)$"), "").trim();
    n = n.replace(/(?:采购)?成本$/, "").trim();
    n = n.replace(new RegExp("(?:制作费|喷绘费|台班费|租金|人工费|工资|运费|加工费)\\s*" + NUM + "\\s*(?:元|块)?$"), "").trim();
    n = n.replace(/[，,、；;\s]+$/, "").trim();
    if (n === before) break;
  }
  // 剥掉粘在前面的动词或机械前缀（「租脚手架」→脚手架、「机械吊车」→吊车），剥完仍 ≥2 字才生效。
  const lead = n.replace(/^(?:租|买|采购|进|机械|人工)/, "").trim();
  if (lead.length >= 2 && lead !== n) n = lead;
  const stripped = n;
  return stripped.length >= 2 ? stripped : n0;
}

// m21307 §20 中文数字归一化（复用决策：不引入 Recognizers-Text JS 运行时——其 npm 端口 1.3.1
// 冻结于 2023-07、2MB、bundle 内「每平方米」命中 0、「卷」只出现在歧义量词白名单；nzh
// 仅处理可往返验证的明确财务大写元金额，口语尾位省略仍走下方原有规则，见 DELIVERY §6）。
// 三条硬约束（工单原文）：①不得把「一块电表」记成额外 1 元；②不得把型号「三相四线」当数量；
// ③不得把未识别的值补成 0（识别不出就留空，交给澄清）。
const CN_D = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_U = { 十: 10, 百: 100, 千: 1000 };
const CN_RUN = "[零〇一二两三四五六七八九十百千]+";
// 型号/规格里的数字汉字：先屏蔽，绝不参与数字归一化。
const SPEC_GUARD = /(?:[一二三四五六七八九十两]+相[一二三四五六七八九十两]*[线针]|[三四五]孔|[一二三]进[三二]出|DN\d+|P[VC][A-Z]?|ZR-?[A-Z0-9]+)/g;

function cnToNumber(seg) {
  let total = 0, num = 0, seen = false;
  for (const c of seg) {
    if (CN_D[c] != null) { num = CN_D[c]; seen = true; }
    else if (CN_U[c] != null) { total += (num === 0 ? 1 : num) * CN_U[c]; num = 0; seen = true; }
    else return null;
  }
  if (!seen) return null;
  total += num;
  // 尾位省略（口语「一百二」=120、「三千八」=3800）：末位是个位数字、且前面出现过 ≥百 的单位时，
  // 它代表的是**该单位的下一档**（百→十、千→百），不是同级，否则会算成 300/11000 这种错账。
  const last = seg[seg.length - 1];
  if (CN_D[last] != null && CN_D[last] > 0) {
    const units = [...seg.slice(0, -1)].filter((c) => CN_U[c] != null);
    const lastUnit = units.length ? CN_U[units[units.length - 1]] : 0;
    if (lastUnit >= 100) total = total - CN_D[last] + CN_D[last] * (lastUnit / 10);
  }
  return total;
}

// 只在「数字后面不是汉字名词」这类明确计量/金额位置替换；量词「一块 + 名词」保留量词本身。
// 转换门槛：串内含 十/百/千/万（两百/十一/一万二），或紧跟 元/角/分/万 或计量单位（三吨）。
// 量词用法（一块电表、两卷胶带）整体保留不折算成钱——「块/卷」在这里是名词量词，不是货币。
// 其余情况一律不动，避免把品牌/规格名（三棵树、一站式）里的汉字数字改掉。
const CN_RUN_RE = /[零〇一二两三四五六七八九十百千]+(?:万[零〇一二两三四五六七八九十百千]*)?/g;
// 财务大写只在紧邻「元」的完整金额中转换；不改写品名、数量和整句。
// 拒绝不规范的尾位省略及重复单位，避免把未知金额猜成确定金额。
function decodeFormalYuan(value) {
  if (!/[壹贰叁肆伍陆柒捌玖拾佰仟]/.test(value)) return null;
  const result = nzh.cn.decodeB(value);
  return Number.isSafeInteger(result) && result > 0 && nzh.cn.encodeB(result) === value ? result : null;
}
export function normalizeFormalYuan(text) {
  return String(text || "").replace(/[零壹贰叁肆伍陆柒捌玖拾佰仟万]+(?=元)/g, (segment, offset, whole) => {
    if (/[一二两三四五六七八九十百千万\d]/.test(whole[offset - 1] || "")) return segment;
    return String(decodeFormalYuan(segment) ?? segment);
  });
}
export function normalizeCnNumbers(text) {
  let s = normalizeFormalYuan(text);
  const guarded = [];
  s = s.replace(SPEC_GUARD, (m) => { guarded.push(m); return `\u0001${guarded.length - 1}\u0001`; });
  // 先整段处理金额口语「两块五 / 三块二」= 2.5元 / 3.2元（必须整段换，只换「两」会把品名切成「块五的胶带」）。
  // 后接「的」的定语用法（两块五的胶带）不改写：那既是单价也可能是总价，属于未知，留空让用户核对。
  s = s.replace(new RegExp(CN_RUN_RE.source + "\\s*块\\s*[零一二三四五六七八九](?!\\s*(?:的|[\\d]|" + UNIT_WORDS + "))", "g"), (whole) => {
    const [headStr, tailStr] = whole.split("块");
    const head = cnToNumber(String(headStr).trim());
    const tail = CN_D[String(tailStr).trim()];
    return head == null || tail == null ? whole : `${head + tail / 10}元`;
  });
  s = s.replace(CN_RUN_RE, (seg, off, whole) => {
    const after = whole.slice(off + seg.length, off + seg.length + 3);
    // 门槛：串内含 十/百/千/万，或紧跟 元/角/分/万 或计量单位。
    // 「块」有两种身份：钱（三块二，上面已整段折算成元）与量词（一块电表、三块砖）。
    // 只有量词后接名词时，才把汉字数量写成阿拉伯数字，让既有数量正则能认出 qty/unit；
    // 「一块」绝不会被当成 1 元——本函数从不凭空造金额（工单 §20 红线）。
    const moneyOrUnit = /^\s*(?:元|角|分|万)/.test(after) || new RegExp("^\\s*(?:" + UNIT_WORDS.replace("块|", "") + ")").test(after);
    // 量词用法「一块电表 / 三块砖」：块后是名词时只把汉字数量写成数字，供既有数量正则识别 qty/unit。
    // 块后紧跟数字或元角分（三块二/一块五）是金额，已在上面整段折算，这里绝不重复处理。
    if (/^\s*块\s*(?![\d元角分零一二三四五六七八九])/.test(after) && CN_D[seg] != null) return String(CN_D[seg]);
    if (/^\s*块/.test(after)) return seg;
    if (!/[十百千万]/.test(seg) && !moneyOrUnit) return seg;
    const wanAt = seg.indexOf("万");
    let v;
    if (wanAt >= 0) {
      const hi = cnToNumber(seg.slice(0, wanAt));
      const lo = cnToNumber(seg.slice(wanAt + 1));
      if (lo == null) return seg;
      // 「两万五」= 25000（万后单字是下一级单位简写），「一万零五」= 10005
      const scaled = lo > 0 && lo < 10 && !/[十百千零〇]/.test(seg.slice(wanAt + 1)) ? lo * 1000 : lo;
      v = (hi == null ? 1 : hi) * 10000 + scaled;
    } else v = cnToNumber(seg);
    return v == null ? seg : String(v);
  });
  // 金额口语「2块5」= 2.5 元：块后紧跟单个数字、且后面不是别的计量单位时才折算；
  // 「两块五的胶带」这类定语用法（后接「的」）不改写，避免把价格词粘进品名。
  s = s.replace(/(\d+(?:\.\d+)?)\s*块\s*([零一二三四五六七八九1-9])(?![\d]|米|方|袋|包|卷|支|张|只|个|套|桶|件|台|砖|板)(?!\s*的)/g, (m2, a, b) => {
    const tail = CN_D[b] != null ? CN_D[b] : Number(b);
    return `${Number(a) + tail / 10}元`;
  });
  // 「7元5角」= 7.5 元；单独「5角」不动（交由金额正则按分处理）。
  s = s.replace(/(\d+(?:\.\d+)?)\s*元\s*([0-9零一二三四五六七八九])\s*角(?!\s*分)/g, (m2, a, b) => {
    const tail = CN_D[b] != null ? CN_D[b] : Number(b);
    return `${Number(a) + tail / 10}元`;
  });

  s = s.replace(/\u0001(\d+)\u0001/g, (_m, i) => guarded[Number(i)] ?? "");
  return s;
}

export function parseUtterance(text, today) {
  const tRaw = String(text || "");
  // §20：先做中文数字归一化，再走原有确定性正则；归一化只做「同一个数」的写法转换，
  // 不新增任何金额（识别不到仍留空 → missingFields 澄清），因此不违反「未知不置 0」。
  let t = normalizeCnNumbers(tRaw);
  // m24193 ④：「昨天已还老王45元，今天付电表20元」——首段是纯付款、后段才是采购时，
  // 主业务不能错取首段（否则品名=「已还老王45元」、金额 20 重复成两笔）。
  // 这里只在「首段是日期引导的纯付款句、后段含采购词」时把采购段提到最前，其余原样。
  let tt = t; let buyClause = null;
  {
    const parts = t.split(/[，,。；;、]+|\.(?!\d)/).map((s) => s.trim()).filter(Boolean);
    if (parts.length > 1
      && /^(?:昨天|昨日|前天|今天|今日)/.test(parts[0])
      && /还|付|支付|给/.test(parts[0])
      && !/买|采购|成本|进价|合计|购|做|装/.test(parts[0])
      && parts.slice(1).some((p) => /买|采购|成本|进价|做|装|电表|材料/.test(p))) {
      const rest = parts.slice(1);
      const buyIdx = rest.findIndex((p) => /买|采购|成本|进价|做|装|电表|材料/.test(p));
      const buy = rest.splice(buyIdx, 1)[0];
      buyClause = buy;
      tt = [buy, ...rest, parts[0]].join("，");
    }
  }
  if (tt !== t) t = tt;
  // m27015 B1/stage49：旧欠的偿还是独立付款，不能拿它的「已付清/已付」推断本单状态，
  // 也不能让「旧欠未付」把本单误判为未付。按逗号分句识别，无法可靠归属的无标点长句不在这里猜。
  const clauseParts = t.split(/[，,。；;、]+|\.(?!\d)/).map((s) => s.trim()).filter(Boolean);
  const oldDebtMarker = /旧欠|旧账|前账|(?:昨天|昨日|前天|上次|之前)[^，,。]{0,12}欠|(?:另|另外|再|又|还)[^，,。]{0,10}欠/;
  const oldDebtStatusVerb = /已还|还了|已付|未付|没付|已结|未结|结清|付清|偿还|^(?:另|另外|再|又|还|随后|接着|随即)?还/;
  // 只有“纯旧欠状态/还款从句”才从本单付款口径中剔除。若旧欠和采购/本单付款挤在
  // 同一个无标点从句里，不能整段剔除或猜测归属；保留标记，稍后要求人工确认。
  const currentRemainderClause = (c) =>
    // 「已还欠款100元 / 另还昨天欠老王45元」是实际还款，不是仍欠。
    !/已还|还了|已付|偿还|结清|付清/.test(c)
    && !/^(?:另|另外|再|又|随后|接着|随即)?(?:还|偿还)(?!欠|差)/.test(c)
    // 「还欠旧账35 / 另还欠旧欠35」虽有旧账标记，仍是未付余额，不是已还款；
    // 这里不能先按旧欠排除，否则 oldDebtSettledClause 会把段首「还」误判成还款。
    && (/还欠|仍欠|尚欠|还差|仍差|尚差|欠款|欠着/.test(c)
      // 无「还欠/仍欠」等明确状态时，「旧欠100」是名词短语，不能只凭「欠+数字」判成余额。
      || (!oldDebtMarker.test(c) && /欠(?:了)?\s*(?:\d|[零一二两三四五六七八九十])/.test(c)));
  const oldDebtStatusClause = (c) => oldDebtMarker.test(c) && oldDebtStatusVerb.test(c)
    && !currentRemainderClause(c)
    && !/买|采购|成本|进价|合计|做|装/.test(c)
    // 同一从句在旧欠之前还有「已付30」等本单动作时，不能整段剔除；保留歧义交人工拆分。
    && !/^(?:已付|付了|先付|支付|付款)/.test(c);
  const oldDebtSettledClause = (c) => oldDebtStatusClause(c)
    && !/未付|没付|未结|没结/.test(c)
    && /已付|已还|已结|结清|付清|偿还|^(?:另|另外|再|又|还|随后|接着|随即)?(?:还|偿还)/.test(c);
  const oldDebtExcluded = new Set();
  clauseParts.forEach((c, i) => {
    if (!oldDebtStatusClause(c)) return;
    oldDebtExcluded.add(i);
    // 「又还旧欠100元，已结清」后一个无金额的结清状态属于旧欠从句，不能回头推断本单。
    if (i + 1 < clauseParts.length && /^(?:已)?(?:结清|付清|付讫|已付|已还|还了)$/.test(clauseParts[i + 1])) {
      oldDebtExcluded.add(i + 1);
    }
  });
  const mainPaymentText = clauseParts.filter((_, i) => !oldDebtExcluded.has(i)).join("，");
  // 「还欠35」是本单未付余额，不是旧欠归属歧义；只有无法排除的旧欠标记才要求人工拆分。
  const currentRemainderText = clauseParts.filter(currentRemainderClause).join("，");
  const attributionText = clauseParts
    .filter((c, i) => !oldDebtExcluded.has(i) && !currentRemainderClause(c))
    .join("，");
  // 「未付20元 / 未支付20元」里的「付20」不是实付。先识别未付金额，再把否定付款
  // 动词从实付匹配文本中遮掉；金额本身留在原句供成本/品名解析，不拿来反推已付金额。
  const unpaidVerbPattern = "(?:尚未|还没|还未|仍未|暂未|未|没)(?:有)?(?:支付|付款|付清|付|结清|结)";
  const unpaidAmountM = mainPaymentText.match(new RegExp(unpaidVerbPattern
    + "\\s*(?:[^价\\d，,。]{0,6}?)?\\s*" + NUM + "\\s*(?:元|块)?"));
  const remainderAmountM = currentRemainderText.match(new RegExp("(?:还欠|仍欠|尚欠|还差|欠款|欠)"
    + "\\s*(?:[^价\\d，,。]{0,6}?)?\\s*" + NUM + "\\s*(?:元|块)?"));
  const paidPaymentText = mainPaymentText
    .replace(new RegExp(unpaidVerbPattern, "g"), " ")
    // 「还欠35」里的「还」不是付款；把欠款从句从实付匹配文本中整体遮掉。
    .replace(/(?:^|[，,。；;])\s*(?:还欠|仍欠|尚欠|还差|欠款)[^，,。；;]*/g, " ");
  // 抵扣不是新现金。支持「用预付抵300 / 用预付款50元抵扣 / 用50元预付款抵扣」三种语序，
  // 并在通用 pay 正则之前把整个抵扣片段遮掉，避免把预付金额误当本单实付。
  const applyVerb = "(?:抵扣|冲抵|抵销|核销|抵|冲)";
  const prepayApplyPatterns = [
    new RegExp("(?:用|从|拿)?\\s*预付款?(?:里)?\\s*" + applyVerb + "\\s*" + NUM + "\\s*(?:元|块)?"),
    new RegExp("(?:用|从|拿)?\\s*预付款?(?:里)?\\s*" + NUM + "\\s*(?:元|块)?\\s*" + applyVerb),
    new RegExp("(?:用|从|拿)?\\s*" + NUM + "\\s*(?:元|块)?\\s*预付款?\\s*" + applyVerb),
  ];
  const prepayApplyM = prepayApplyPatterns.map((re) => paidPaymentText.match(re)).find(Boolean);
  const cashPaymentText = prepayApplyM ? paidPaymentText.replace(prepayApplyM[0], " ") : paidPaymentText;
  // 「剩余15元已付清 / 余款35元已结清」是金额在前、状态在后；「结清剩余35元」
  // 则是状态在前。通用 pay 只认动词在前，需分别识别，且不能把「未结清」当已付。
  const remainingPrefix = "(?:剩余|其余|剩下|余下|余款|尾款)";
  const remainingAmountRe = new RegExp(remainingPrefix
    + "[^0-9，,。]{0,6}?" + NUM + "\\s*(?:元|块)?", "g");
  const remainingAmountMatches = [...cashPaymentText.matchAll(remainingAmountRe)];
  const remainingAmountM = remainingAmountMatches[0] || null;
  const remainingPaidReverseRe = new RegExp(remainingPrefix
    + "[^0-9，,。]{0,6}?" + NUM + "\\s*(?:元|块)?[^0-9，,。]{0,8}?"
    + "(?:已付清|已支付|已付|付了|支付了|付清|结清)", "g");
  const remainingPaidForwardRe = new RegExp("(?:结清|付清|结讫|付讫)\\s*(?:" + remainingPrefix
    + "\\s*)?[^0-9，,。]{0,4}?" + NUM + "\\s*(?:元|块)?", "g");
  const negativeSettlement = /未付|没付|尚未|还没|未结清/;
  const remainingPaidMatches = [
    ...cashPaymentText.matchAll(remainingPaidReverseRe),
    ...cashPaymentText.matchAll(remainingPaidForwardRe),
  ].filter((m) => !negativeSettlement.test(m[0])
    // 「结清旧欠100」是旧债还款，不是本单尾款槽位；无标点混合句仍由 attribution 冲突拦截。
    && !oldDebtMarker.test(m[0])
    && !/(?:未|没|尚未)\s*$/.test(cashPaymentText.slice(Math.max(0, m.index - 3), m.index)))
    .sort((a, b) => a.index - b.index);
  const remainingPaid = remainingPaidMatches.length > 0;
  // 无标签的「电表65元」也是采购成本；只接受首个采购/品名从句，且排除付款、欠款、
  // 预付、优惠等动作开头，绝不能把「已付30元」里的30当成本。
  const bareGoodsAmountM = (clauseParts[0] || "").match(new RegExp(
    "^\\s*(?:买了?|采购|进了?)?\\s*([^，,。；;0-9]{1,14}?)\\s*" + NUM + "\\s*(?:元|块)(?!\\s*/)"));
  const bareGoodsIsCost = Boolean(bareGoodsAmountM)
    && !/^(?:已付|付了|先付|首付|支付|付给|另付|再付|又付|付|给了|花了|实付|结清|付清|偿还|归还|还|欠|未|没|用|拿|预付|定金|优惠|折扣|减免|退还|收到|收入)/.test(bareGoodsAmountM[1].trim());
  // 与 buyAmount 保持相同的 [完整片段, 金额] 形状，供成本/明细复用。
  const bareGoodsCostM = bareGoodsIsCost ? [bareGoodsAmountM[0], bareGoodsAmountM[2]] : null;
  // 业务日期：句中无日期时**留空**并给出「建议今天」提示，不擅自填当天（避免记错期间）。
  // 由 missingFields 提示「业务日期」，确认卡标出「建议今天」让用户核对/修改。
  const out = { description: t, direction: "out", amount: "", businessDate: "", category: "", kind: "expense" };

  // 实付金额：付款动词后允许短宾语（材料款/运费），但不得跨逗号、不得含「价」——
  // 「进货单价/交付单价 N 元」绝不能当实付；「给了项目部测试甲签收」无数字不命中。
  // 「交付」的「付」不是付款，须用负向后视排除，否则「交付每套33元」会被当成实付 33。
  // m14807：口语「已付2000」常省略「元」——金额单位设为可选，否则部分付款识别不到（会误判成 cost_only）。
  const spendM = cashPaymentText.match(new RegExp("支出\\s*" + NUM + "\\s*(?:元|块)?"));
  const payRe = new RegExp("(?:花了|实付|付了|支付了|支付|付给|给了|(?<!交)付)\\s*([^价\\d，,。]{0,6}?)\\s*" + NUM + "\\s*(?:元|块)?", "g");
  const payMatches = [...cashPaymentText.matchAll(payRe)];
  // 「又还35 / 又偿还35 / 随后还35」也是真实付款动作，但「还」可能指旧债。
  // 先完整收集，后面只有无对手方/旧债标记且能与本单成本对账时才并入主金额；
  // 其余保留为冲突或交给下方既有 extraPayments 旧债槽位，绝不静默丢失。
  const repayRe = new RegExp("(?<!退)(?:偿还|归还|还清|还掉|还了|还)(?!有|欠|差|没|未|是)\\s*([^价\\d，,。]{0,8}?)\\s*" + NUM + "\\s*(?:元|块)?", "g");
  const repayMatches = [...cashPaymentText.matchAll(repayRe)];
  const overlaps = (a, b) => a.index != null && b.index != null
    && a.index < b.index + b[0].length && b.index < a.index + a[0].length;
  // 「付清剩余35」同时符合普通 pay 和尾款反向语序，只能计一次。
  const ordinaryPayMatches = payMatches.filter((m) =>
    !remainingPaidMatches.some((r) => overlaps(m, r)));
  const clausePrefixAt = (index) => cashPaymentText
    .slice(Math.max(cashPaymentText.lastIndexOf("，", index), cashPaymentText.lastIndexOf(",", index)) + 1, index)
    .trim();
  const independentPayMatch = (m) => /^(?:另|另外|再|还|抵|顺带|附带)/.test(clausePrefixAt(m.index));
  // 「又还35 / 随后还35」没有旧欠标记时可能是本单尾款，也可能是另笔还款。
  // 只有不带旧欠标记、不带还款对象（如“老王”）且不是既有“另/再/还”独立槽位时，
  // 才作为候选与本单已付金额对账；无法可靠归属的交给 payment_attribution 冲突。
  const separateExtraRepayMatch = (m) => {
    const prefix = clausePrefixAt(m.index);
    const dateLedPayOnly = /^(?:昨天|昨日|前天|今天|今日)/.test(prefix)
      && !/买|采购|成本|进价|合计|购|做|装/.test(prefix);
    return independentPayMatch(m) || dateLedPayOnly;
  };
  const ambiguousRepayMatches = repayMatches.filter((m) => {
    if (separateExtraRepayMatch(m)) return false;
    const object = (m[1] || "").trim();
    return oldDebtMarker.test(m[0])
      || (object && !/^(?:剩余|其余|剩下|余下|余款|尾款)$/.test(object));
  });
  const currentRepayMatches = repayMatches.filter((m) => !ambiguousRepayMatches.includes(m)
    && !separateExtraRepayMatch(m));
  const repayTotal = currentRepayMatches.reduce((sum, m) => sum + Number(m[2]), 0);
  // 「再付/另付/另还」沿用既有 extraPayments 独立付款结构，不在此合并；「又付35」、
  // 「又还35 / 随后还35」和「结清剩余35」没有可靠的既有 extra 槽位，聚合进本单现金。
  const currentPayMatches = ordinaryPayMatches.filter((m) => !independentPayMatch(m));
  // 「成本65，另付30给老王」的30属于独立付款槽位，绝不能同时填进主单 amount；
  // 只有本单普通付款才允许作为主单实付。pay 保留首笔本单付款供金额来源/展示使用。
  const pay = currentPayMatches[0] || null;
  const payTotal = currentPayMatches.reduce((sum, m) => sum + Number(m[2]), 0);
  const remainingPaidTotal = remainingPaidMatches.reduce((sum, m) => {
    const amount = m[0].match(new RegExp(NUM));
    return sum + (amount ? Number(amount[1]) : 0);
  }, 0);
  const combinedCurrentCash = Math.round((payTotal + remainingPaidTotal + repayTotal) * 100) / 100;
  // 整句就是「再付80元 / 另付30元给老王」时，它本身是一笔纯付款，不是“采购主单 +
  // 额外付款”。只有同句另有采购/成本/费用对象时，独立从句才进入 extraPayments。
  const hasPurchaseSubject = /买|采购|进货|购|成本|进价|租金|人工费|工钱|制作费|台班费/.test(t);
  const standalonePayOnly = !hasPurchaseSubject && !oldDebtMarker.test(t)
    && payMatches.length > 0 && repayMatches.length === 0
    && remainingPaidMatches.length === 0
    && ((payMatches.length === 1 && payMatches[0] === ordinaryPayMatches[0]
      && independentPayMatch(payMatches[0])) || payMatches.length > 1);
  const hasCombinedCurrentCash = currentPayMatches.length > 1
    || (currentPayMatches.length > 0 && (remainingPaidMatches.length > 0 || currentRepayMatches.length > 0))
    || (remainingPaidMatches.length > 0 && !pay)
    || (currentRepayMatches.length > 0 && !pay && !spendM)
    || currentRepayMatches.length > 1;
  if (pay) out.amount = pay[2];
  else if (spendM) out.amount = spendM[1];
  // 本单多笔现金（30+35）必须都进入主金额；不能只保留第一笔而静默丢尾款。
  // 归属有旧欠/预付歧义时不聚合，下面的 costConflict 会阻止直接确认。
  // 有预付抵扣且同时出现普通付款和尾款时，各笔是否都属于本单无法可靠核验；
  // 保留第一笔已识别现金，交由 remaining_settlement 冲突，不擅自加总。
  if (hasCombinedCurrentCash && !prepayApplyM) {
    out.amount = String(Number(combinedCurrentCash.toFixed(2)));
  }
  // 「预付50抵扣后，剩余15已付清」的15是本单新增现金；若没有其他普通付款，
  // 由 remainingPaidTotal 填入（支持“结清剩余35”等状态在前的语序）。
  if (remainingPaid && remainingAmountM && !out.amount) out.amount = remainingAmountM[1];
  if (unpaidAmountM) out.unpaidAmount = unpaidAmountM[1];
  if (remainderAmountM) out.unpaidAmount = remainderAmountM[1];

  if (/收入|收到|回款|收回|退款/.test(t)) out.direction = "in";
  // m17015：收入侧也要抽金额（「收到甲方工程款50000元」），否则 direction=in 但 amount 空。
  if (out.direction === "in") {
    const incM = t.match(new RegExp("(?:收到|收了|回款|到账|进账|收入)[^0-9]{0,12}?" + NUM + "\\s*(万)?\\s*(?:元|块)?"));
    if (incM) out.amount = incM[2] ? money(units(incM[1]) * 10000) : incM[1];
  }
  // 同一笔采购的日期只从本单从句取；独立旧欠段在下方另算付款日与原单日。
  const dateText = (mainPaymentText || t).replace(/(?:另外|另|再|又)(?:还|偿还)[^，,。；;、]*(?:旧欠|旧账|前账|欠)[^，,。；;、]*/g, "");
  const d = dateText.match(/(20\d{2})[-年/.](\d{1,2})[-月/.](\d{1,2})/);
  if (d) {
    out.businessDate = `${d[1]}-${String(d[2]).padStart(2, "0")}-${String(d[3]).padStart(2, "0")}`;
  } else {
    // 「11月3日/11月3号」这类无年份日期：用建议今天所在年份补全年月日（用户口语常省年份）。
    const md = dateText.match(/(\d{1,2})月(\d{1,2})[日号]/);
    if (md && today) {
      const year = String(today).slice(0, 4);
      out.businessDate = `${year}-${String(md[1]).padStart(2, "0")}-${String(md[2]).padStart(2, "0")}`;
    }
  }
  // 缺日期时给出「建议今天」，让用户核对后再决定（问题3：不擅自填当天）。
  // 「今天/昨天/前天」是常见口径，必须落成具体业务日期（按日核对现金依赖它）。
  if (!out.businessDate && today) {
    const shift = /今天|今日/.test(dateText) ? 0
      : /昨天|昨日/.test(dateText) ? -1 : /前天/.test(dateText) ? -2 : null;
    if (shift != null) {
      const dd = new Date(String(today) + "T12:00:00+08:00");
      dd.setDate(dd.getDate() + shift);
      out.businessDate = dd.toISOString().slice(0, 10);
    }
  }
  if (!out.businessDate && today) out.businessDateHint = String(today);
  // m14807：项目指令 / 供应商 / 签收人先抽取，并从「类别扫描 + 品名抽取」用文本中剥除，
  // 防止：①「这笔记到测试项目」被吞进品名（R1）；②供应商名里的分类词（如「广告」）误判费用类别（R3）。
  const projM = t.match(/(?:这笔)?(?:记到|笔记到|入到)\s*([^，,。\s]{2,16}?)(?=[，,、]|$)/);
  if (projM) out.projectName = projM[1];
  // 「测试供应商甲买了…」中“测试供应商”是名称前缀；通用「供应商X」则必须在
  // 采购动词/数量前结束，不能把「甲买了测试配电箱5个」吞成供应商名。
  const supplierBeforeBuyM = t.match(/(?:从|在)\s*([^\s，,。从在]{1,8}供应商[^\s，,。]{1,4}?)(?=买了?|采购)/)
    || t.match(/([^\s，,。从在]{1,8}供应商[^\s，,。]{1,4}?)(?=买了?|采购)/);
  // 「供应商甲买…」的名称只能是购买动词前的短名称；通用正则不得把“甲买配电箱1个”吞进去。
  const supplierM = supplierBeforeBuyM
    || t.match(/供应商\s*([^，,。\s买购进出供提]{1,16}?)(?=买了?|采购|进了?|供货|供的|提供|供材|[，,。]|$)/);
  if (supplierM) out.supplier = supplierM[1].replace(/^供应商(?=[\u4e00-\u9fa5A-Za-z0-9])/, "");
  // 签收人两种说法：「签收人X」优先（X 可只是“乙”），其次「给了X签收」（后者取全名，不得截成单字）。
  const recipient = t.match(/签收人\s*([^，,。\s]{1,12})/) || t.match(/给了\s*(\S{2,12}?)\s*签收/);
  // m27015 B2：自然说法的对手方识别（此前只认「供应商X」字面模板）。
  //   ①「从海川买了/在海川那里买/进海川的货」→ 处所式供应商；
  //   ②「海川供货的电表」→ 主语式供应商；
  //   ③「李文签收」（无「人/了」字面）→ 签收人，限 2-4 个汉字防吞品名。
  // 均只作候选：已有「供应商X/签收人X」字面识别时不覆盖；名字以金额/单位等噪声结尾的丢弃。
  const supFrom = t.match(/(?:从|在)\s*([^\s，,。、]{2,12}?)\s*(?:那里)?(?:买了?|采购|进的?|进货|供货|供的|提供的)的?/);
  const rcSup = t.match(/([^\s，,。、]{2,12}?)供货的/);
  const rcpBare = t.match(/(?:^|[\s，,。、;；])([\u4e00-\u9fa5]{2,4}?)\s*签收(?![人A-Za-z])/);
  const partyNoise = /[0-9元块年月日个支张套箱盒袋桶卷米平]$/;
  // stage49：地点方位和“材料/货物”等普通名词不是对手方。未采纳的候选绝不从品名文本剥除。
  const locationParty = /附近|旁边|周边|门口|楼下|楼上|工地|项目部|仓库|车上|路边|对面|院内|院里/;
  const genericRecipient = /^(?:材料|材料款|货物|货|东西|物料|物资|用品|商品|设备)(?:已|未)?$/;
  const validSupplier = (m) => !!m && !partyNoise.test(m[1]) && !locationParty.test(m[1]);
  const validRecipient = (m) => !!m && !partyNoise.test(m[1]) && !genericRecipient.test(m[1]);
  let supplierSpan = null;
  if (!out.supplier && validSupplier(supFrom)) { out.supplier = supFrom[1]; supplierSpan = supFrom[0]; }
  if (!out.supplier && validSupplier(rcSup)) { out.supplier = rcSup[1]; supplierSpan = rcSup[0]; }
  let recipientName = recipient ? recipient[1] : null;
  let recipientSpan = null;
  if (recipient) recipientSpan = recipient[0];
  if (!recipientName && validRecipient(rcpBare)) { recipientName = rcpBare[1]; recipientSpan = rcpBare[0]; }
  const acceptedNaturalSpans = [supplierSpan, recipientSpan].filter(Boolean);
  const stripAcceptedSpans = (s) => acceptedNaturalSpans.reduce((x, span) => x.split(span).join(" "), String(s || ""));
  const stripLocationSpans = (s) => String(s || "")
    .replace(/(?:在|到)\s*[^\s，,。、]{0,12}?(?:附近|旁边|周边|门口|楼下|楼上|工地|仓库|车上|路边|对面|院内|院里)/g, " ")
    .replace(/(?:在|到)\s*(?:项目部|工地|仓库|车上|路边|对面|院内|院里)(?=[，,。\s]|买|购)/g, " ");
  // 剥除已被识别为项目/供应商/签收人的片段，剩余文本才用于类别判定与品名抽取。
  let catText = t;
  if (projM) catText = catText.replace(projM[0], " ");
  if (supplierM) catText = catText.replace(supplierM[0], " ");
  if (recipient) catText = catText.replace(recipient[0], " ");
  catText = stripLocationSpans(stripAcceptedSpans(catText));
  // 收集句中命中的全部类别词：唯一命中→确定；多个命中→歧义，留空并给出候选（反问澄清，不硬猜）。
  const catHits = [];
  for (const c of CAT_WORDS) if (catText.includes(c)) catHits.push(c);
  if (catHits.length === 1) out.category = catHits[0];
  else if (catHits.length > 1) { out.category = ""; out.categoryCandidates = catHits; }
  // m17015：口语品名直接对应费用类别（「防水材料」→防水费用），否则会兜底成「小料」而记错分类。
  if (!out.category && !out.categoryCandidates && /防水材料|防水卷材|防水层/.test(catText)) out.category = "防水费用";
  // m17015：伙食费/餐费属项目部其他（B-rec-08「项目部伙食费支出800元」）。
  if (!out.category && !out.categoryCandidates && /伙食费|餐费|伙食/.test(catText)) out.category = "项目部其他";
  if (/保证金|押金|借款|借出/.test(t)) {
    out.kind = "lot";
    // 退回/收回/退还 → 专户收回 recovery；否则为专户付出 advance。
    out.op = /(?:退回|收回|退还|退付|退)/.test(t) ? "recovery" : "advance";
    // 保证金/借款金额：优先「保证金 N 元/万元」，其次「交给…N 元」。中文「万」折算。
    const lotM = t.match(new RegExp("(?:保证金|押金|借款|借出)\\s*" + NUM + "\\s*(万)?\\s*(?:元|块)?"));
    if (lotM) out.amount = lotM[2] ? money(units(lotM[1]) * 10000) : lotM[1];
    else {
      const lotM2 = t.match(new RegExp("(?:交了?|交给|付给|给)\\s*[^\\d，,。]{0,8}?\\s*" + NUM + "\\s*(万)?\\s*(?:元|块)"));
      if (lotM2) out.amount = lotM2[2] ? money(units(lotM2[1]) * 10000) : lotM2[1];
    }
  }
  // m21307 §24-C「先预付300、次日到货800、用预付抵300」：预付是**现金流出但不是成本**，
  // 必须落成 pay_only（DDL :133-134 禁止 pay_only 带 cost 分摊），不能被成本推断链染成 expense/cost_only。
  // 「用预付抵N」不是新的现金动作，是把已有预付现金行关联到到货原单 → prepayApply（确认时写 payment_link）。
  if (/预付|预付款|预付货款|定金/.test(t) && !/抵扣|冲抵|抵销|核销|抵|冲/.test(t)) {
    const pp = t.match(new RegExp("(?:预付给|预付|预付款|预付货款|定金)[^0-9]{0,10}?" + NUM + "\\s*(万)?\\s*(?:元|块)?"));
    if (pp) {
      out.prepay = true;
      out.kind = "pay_only";
      out.amount = pp[2] ? money(units(pp[1]) * 10000) : pp[1];
      out.cost = "";
      const supP = t.match(/(?:预付给|给)\s*([^，,。元\s]{2,12}?)(?=[，,。]|付|\d|$)/);
      if (supP && !out.supplier) out.supplier = supP[1];
    }
  }
  if (prepayApplyM) {
    out.prepayApply = { amount: prepayApplyM[1], quote: prepayApplyM[0] };
    // 抵扣片段已在 cashPaymentText 中整体遮掉，out.amount 只会来自其它真实现金动作。
    // 因此即使现金金额恰好等于抵扣额，也不能清空；本笔新增现金与预付关联分别确认。
  }
  if (/调拨|转账|转到|从[^，,。]{0,12}?转/.test(t)) {
    out.kind = "transfer";
    const trM = t.match(new RegExp("(?:转|调拨)\\s*" + NUM + "\\s*(?:元|块)?"));
    if (trM) out.amount = trM[1];
  }
  // 付款账户名称：句中明确给出账户时抽出来，供后续在「当前用户有权、本项目可用」账户中精确匹配。
  const acctM = t.match(/(?:付款账户|付款账号|账户|账号)\s*(?:为|是|＝|=)\s*([^，,。\s]+)/);
  if (acctM) out.accountName = acctM[1].replace(/[。]+$/, "");

  // 结构化字段（各自独立正则，缺失留空不推造）。口语「每套进价/进货合计/交付每套/结算合计」同等识别。
  // 人工类口径：材料叫「进货单价/进货金额」，人工叫「成本单价/成本金额」，两者都是成本侧（buy），
  // 「结算单价/结算金额」恒是结算侧（settle）。「成本」绝不能落到结算侧（否则成本/结算串栏）。
  let spec = t.match(/规格\s*([^，,。\s]+)/);
  // m14807 #3：计价模式（「按X计价/结算」）先于单价判定——此模式下「每<计价单位>N元」是结算单价，
  // 绝不能当进货单价（否则会用计价数量×该单价去对齐成本，造成误报冲突且漏算 refSettle）。
  const pricedM = t.match(new RegExp("按\\s*(?:面积|平方|体积)?\\s*" + NUM + "\\s*(" + UNIT_WORDS + ")\\s*(?:计价|算|结算|计)?"));
  const isPriced = !!pricedM;
  // 单价：成本侧（进货/成本）与结算侧（交付/结算）严格分开，绝不串栏。
  // 口语写法覆盖：「每套进价 / 进货单价 / 成本单价」以及「每对3元」→ 成本侧；
  //            「交付每套 / 结算单价 / 结算每对 / 每对结算价 / 每对5元结算」→ 结算侧。
  // 只在明确带「进货/成本/结算/交付」标签，或「每X N元」后紧跟结算词时才归结算侧；
  // 裸「每对3元」在没有结算标签时按成本侧（进货价）记，避免把进价当结算价。
  const firstMatch = (...res) => { for (const re of res) { const m = t.match(re); if (m) return m; } return null; };
  const buyUnit = firstMatch(
    // m14807 #3：计价模式（按X计价/结算）下，「每平方米/每小时/每台班 N元」是结算单价（由 settleUnit 捕获），
    // 但仍保留为 buy_unit 以便：①当成本未明示时用计价数量×该单价填成本；②当成本明示且两者相等时证明无冲突。
    // 仅在「成本明示 + 计价模式」且 computed≠stated 时，把它视作结算口径而不报错冲突（见下方 costConflict 判定）。
    new RegExp("每\\s*(?:平方米|平方|小时|台班|工日|平|时)\\s*" + NUM + "\\s*(?:元|块)?"),
    new RegExp("(?:进货单价|成本单价|成本价)\\s*" + NUM + "\\s*(?:元|块)?"),
    // 「台班单价1000 / 小时单价200」也要保留价格单位，供机械小时/台班错配检查。
    new RegExp("(?<!结算)(?<!交付)(?:台班|小时|时)\\s*单价\\s*" + NUM + "\\s*(?:元|块)?"),
    new RegExp("每" + UNIT_CLS + "{0,2}?(?:进价|成本价|成本)\\s*" + NUM + "\\s*(?:元|块)?"),
    // m17015：「进价每箱80 / 进货价每桶180」——品牌标签在前、单位在中间。
    new RegExp("(?:进价|进货价|成本价|成本单价)\\s*每?[" + UNIT_ONE_EXT + "]{0,3}\\s*" + NUM + "\\s*(?:元|块)?"),
    // 裸「每X N元」：前面不能紧贴「结算/交付」（那是结算价）；后面若紧跟「结算/交付」且其后
    // 不是另一个价目（每X/单价/价），说明这一句本身就是结算价（「每对5元结算」）→ 不归成本侧。
    // 但「每对3元 结算每对5元」是两个价目，前者仍是进货价。
    new RegExp("(?<!结算)(?<!交付)每[" + UNIT_ONE_EXT + "]{1,3}\\s*" + NUM + "\\s*(?:元|块)?(?![^，,。]{0,6}(?:结算|交付)(?!每|单价|价))"),
    // m13940：采购句里裸「单价N元」按成本侧（进货价）记；前不能紧贴「结算/交付」。
    new RegExp("(?<!结算)(?<!交付)单价\\s*" + NUM + "\\s*(?:元|块)?")
  );
  const settleUnit = firstMatch(
    // m14807 #3：计价模式下「每<计价单位>N元」直接是结算单价（无「结算/交付」后缀也成立，
    // 因为「按X计价」已定性），捕获它使 refSettle=计价数量×结算单价 能正确算出。
    // m18048 §4：只有当「按X计价/结算」明确是结算口径时才捕获每X单价为结算价；
    // 「采购按3平方米…每平方米100元，采购合计150元」是采购口径，不能当结算价，否则同口径冲突被静默掩盖。
    ...(isPriced && !/采购按|进货按|采购合计|进货合计/.test(t)
      ? [new RegExp("每\\s*" + (pricedM[2] === "只" ? "支" : pricedM[2]) + "\\s*" + NUM + "\\s*(?:元|块)?")] : []),
    new RegExp("(?:(?:交付|结算)单价|结算每" + UNIT_CLS + "{1,2}|(?:交付|交货)每[" + UNIT_ONE_EXT + "]{0,3}?)\\s*" + NUM + "\\s*(?:元|块)?"),
    new RegExp("每[" + UNIT_ONE_EXT + "]{1,3}\\s*" + NUM + "\\s*(?:元|块)?\\s*(?:结算|交付|交货)")
  );
  // m19642 §3：裸「采购/成本」后跟数字时，若数字紧跟数量单位则它是数量不是金额
  // （「采购3平方米，每平方米100元，采购合计150元」不能把 3 当成本）。
  const buyAmount = t.match(new RegExp("(?:采购总价|采购金额|采购合计|采购|进货金额|进货合计|成本金额|成本合计|成本|(?<!结算)(?<!交付)合计)\\s*" + NUM + "(?!\\s*(?:平方米|平方|米|平|个|支|张|套|箱|盒|袋|桶|卷|人|套))\\s*(?:元|块)?")) || bareGoodsCostM;
  const settleAmount = t.match(new RegExp("(?:(?:交付|结算)金额|(?:交付|结算)合计|结算)\\s*" + NUM + "\\s*(?:元|块)?"));
  // recipient 已在顶部抽取（含「签收人X」与「给了X签收」两种说法），此处不重复声明。
  const locTrail = t.match(/([^，,。\s]{2,12}?)来用的/); // 地下车库来用的
  // 「地库排水用，」句式：位置在「用」后紧跟逗号/句末（不吞后面的品名）。
  const locHead = t.match(/(?:^|[，,、])\s*([^，,。\s]{2,12}?)用(?=[，,、]|$)/);
  // 单价所属单位（m10325 P0②）：口语「每对3元 / 每平方43.5元」直接说出单价是每什么。
  // 与计价数量单位比对，不一致就是单位错配（把计价数量改成 5 个却留每平方单价）。
  const priceUnitM = t.match(new RegExp("每(" + UNIT_WORDS + ")\\s*" + NUM));

  // 品名抽取专用的清洗文本：先剥掉日期（"12月2日"/"2026-11-04"/"11月"）、相对时间词、
  // 以及紧贴品名前的动作动词（"做设备贴纸"→"设备贴纸"），避免日期前缀或动词并进品名。
  // 数量/单价/位置等仍在原文 t 上抽取（清洗只服务品名匹配，不影响其它字段）。
  const stripName = (s) => String(s || "")
    // m21307 §13：不能把小数数量当点分日期吃掉。「0.5吨 / 2.4平方米 / 43.5元」后面紧跟单位或元块，
    // 是数量/金额；「11.30 付款」「2026.11.30」才是日期。仅对**无年份**的点分形式加护栏。
    .replace(/(?:20\d{2}[-年/.])?\d{1,2}[-月/.]\d{1,2}[日号]?/g, (m, off, str) => {
      if (/^20\d{2}/.test(m)) return " ";                 // 带年份一定是日期
      const after = str.slice(off + m.length, off + m.length + 4);
      if (/^\d/.test(after)) return m;                    // 「43.50」是两位小数金额，不是 43.5 日期
      if (/^\s*(?:元|块|[/·]|[-–])/.test(after)) return m; // 「43.5元」金额
      if (new RegExp("^\\s*(?:" + UNIT_WORDS + ")").test(after)) return m; // 「0.5吨」「2.4平方」数量
      if (/[日号]/.test(m)) return " ";                    // 「11.30日」日期
      return " ";
    })
    .replace(/\d{1,2}月/g, " ")
    .replace(/(?:在|到)\s*[^\s，,。、]{0,12}?(?:附近|旁边|周边|门口|楼下|楼上|工地|仓库|车上|路边|对面|院内|院里)/g, " ")
    .replace(/(?:在|到)\s*(?:项目部|工地|仓库|车上|路边|对面|院内|院里)(?=[，,。\s]|买|购)/g, " ")
    // 「UI1206从供应商甲买配电箱」「从甲买电表」中的从……是采购来源，不是品名。
    .replace(/从[^，,。]{0,16}?(?=买|采购|进|购)/g, " ")
    .replace(/(?:今天|昨天|前天|上周|这周|本周|本月|这个月|上月|上个月|今年|去年|下个季度|上个季度)/g, " ")
    // m14807 R1：剥掉项目指令（「这笔记到测试项目」「记到项目4」），防 lead/品名正则吞进品名。
    .replace(/(?:这笔)?(?:记到|笔记到|入到)\s*[^，,。\s]{2,16}/g, " ")
    // m14807 R3：只剥上方已采纳的完整供应商片段；不能用宽松「供应商.*」把
    // 后面的「买了测试配电箱5个」一起删掉（R11 品名因此只剩“测试”）。
    .replace(supplierM ? supplierM[0] : /$^/, " ")
    .replace(/签收人\s*[^，,。\s]{2,12}/g, " ")
    // m27015 B2/stage49：自然对手方片段只在上方候选被采纳后，由 stripAcceptedSpans 剥除；
    // 未通过地点/普通名词校验的候选必须保留，不能把「材料已签收」整段从品名上下文删掉。
    .replace(/(?:做了|做|买来|买了|买|购|采购|进了|进|用了|拿去|拿到|送到|(?<=^|[，,。;；\s])(?:给|发给))\s*/g, " ")
    .replace(/\s+/g, " ")
    .replace(/(?<=[\u4e00-\u9fa5])\s+(?=[\u4e00-\u9fa5])/g, "")
    .replace(/\s+([，,。、；;])/g, "$1")
    .replace(/^[\s，,。、；;]+/, "")
    .trim();
  // stage49：首从句只是旧欠/签收/付款状态时，品名优先从后面的采购从句抽，
  // 避免把「本单未付」「材料已签收」当品名；只调整抽取顺序，不删除原句任何类别词。
  let itemOrderParts = clauseParts;
  const firstIsStatus = /未付|没付|已付|付清|结清|旧欠|签收/.test(clauseParts[0] || "");
  const purchaseIdx = clauseParts.findIndex((c) => /买|采购|进货|购/.test(c));
  if (firstIsStatus && purchaseIdx > 0) {
    itemOrderParts = [clauseParts[purchaseIdx], ...clauseParts.filter((_, i) => i !== purchaseIdx)];
  }
  const tn = stripName(stripAcceptedSpans(itemOrderParts.join("，")));

  // 品名/数量/单位：优先「位置…用的 + 品名…买了 N 单位」（防爆插头），再经典「买/购 N单位」，再结构化。
  let itemName = null, itemQty = null, itemUnit = null, itemLoc = null;
  const trailBuy = t.match(new RegExp("([^，,。\\s]{2,12}?)用的\\s*([^，,。\\s]+?)\\s*买了\\s*" + NUM + "\\s*(" + UNIT_WORDS + ")"));
  if (trailBuy) {
    itemLoc = trailBuy[1];
    itemName = trailBuy[2];
    itemQty = trailBuy[3];
    itemUnit = trailBuy[4];
  } else {
    const classic = tn.match(new RegExp("(?:买了|买|购|采购)\\s*([^\\d\\s，,。]{1,12}?)\\s*" + NUM + "\\s*(" + UNIT_WORDS + ")"));
    if (classic) { itemName = classic[1]; itemQty = classic[2]; itemUnit = classic[3]; }
    else {
      const useM = t.match(new RegExp("([^，,。\\s]{2,12}?)用([^，,。\\s]{2,12}?)[，,、]")); // 地库排水用铜电线，
      if (useM) { itemLoc = useM[1]; itemName = useM[2]; }
      else {
        const useM2 = t.match(new RegExp("([^，,。\\s]{2,12}?)用([^，,。\\s]{2,12}?)" + NUM + "\\s*(" + UNIT_WORDS + ")")); // 打井接水路用PPR活接1个（无逗号）
        if (useM2) { itemLoc = useM2[1]; itemName = useM2[2]; }
        else {
          const specM = tn.match(new RegExp("([^，,。\\s]{2,12}?)[，,、]\\s*规格")); // 铜电线，规格…
          if (specM) itemName = specM[1];
          else {
            // P1③：无动词的「品名[，规格/描述]，N单位」清单句（"电表，三相四线，1块" / "三相四线电表 1块"）。
            // 逗号分隔：取第一个逗号前的名词作品名（排除纯数量/日期/位置词）。
            const lead = tn.match(/^([^，,。\s]{1,12}?)[，,、]/);
            if (lead && !/^\d/.test(lead[1]) && !/^[0-9]+[相线芯针]/.test(lead[1])
              && !/^(?:买|采购|购|进)$/.test(lead[1])) itemName = lead[1];
            // 无逗号：紧贴「N单位」前的名词（"三相四线电表 1块"）。用清洗后的 tn，避免「日做」并进品名。
            if (!itemName) {
              const bare = tn.match(new RegExp("([^\\d\\s，,。、]{2,12}?)\\s*" + NUM + "\\s*(" + UNIT_WORDS + ")"));
              if (bare) itemName = bare[1];
            }
          }
        }
      }
      // 数量+单位：跳过规格里的「3*4平方」，命中「100米」
      const qu = t.match(new RegExp("(?<![*×xX\\d])" + NUM + "\\s*(" + UNIT_WORDS + ")(?![方])"));
      if (qu) { itemQty = qu[1]; itemUnit = qu[2]; }
    }
  }
  if (locTrail) itemLoc = locTrail[1];
  else if (locHead) itemLoc = locHead[1];

  // P0②：实物数量与计价数量分开。普通材料默认两者相同（不出现第二组字段）；
  // 只有原话明确「N 个，按 M 平方（米/套…）计价」时才记计价数量与计价单位，
  // 金额一律由「计价数量 × 对应单价」计算（不允许用实物数量乘每平方单价）。
  // pricedM / isPriced 已在上方单价判定前声明（m14807 #3：计价模式需先于 buyUnit 判定）。
  let pricedQty = null, pricedUnit = null;
  if (pricedM) { pricedQty = pricedM[1]; pricedUnit = pricedM[2] === "只" ? "支" : pricedM[2]; }

  // 人工/机械（提前判定，避免把「男工2人」误抽成材料 item）：识别工种与数量。
  // m14807 R2：工种表补齐常见口语工种（搬运工/力工/装卸工 等），否则会被当材料处理、
  // 结算一口价还会误进成本。
  const laborM = t.match(/(男工|女工|大工|小工|技工|普工|杂工|壮工|人工|点工|工人|搬运工|力工|装卸工|临时工|架子工|钢筋工|木工|瓦工|电工|焊工|管道工|油漆工|混凝土工)\s*([0-9]+(?:\.[0-9]{1,2})?)\s*人/);
  const machineM = t.match(/(挖掘机|挖机|铲车|吊车|推土机|装载机|机械)(?:工作|作业|干了|干|施工)?\s*([0-9]+(?:\.[0-9]{1,2})?)\s*(台班|小时|时)/);
  // m14807 R2：无「N人」但出现人工费/工钱等口语 → 仍按人工处理，不造材料 item、不把结算额当成本。
  const laborHint = /(?:人工费|工钱|工资|点工|小工|搬运工|力工|装卸工|人工)/.test(t);
  const isLaborMachine = !!(laborM || machineM || laborHint);
  // 人工成本字面量（无单价×数量时兜底用）：「人工费480 / 工钱480 / 工资480」。
  const laborCostM = t.match(/(?:人工费|工钱|工资|人工成本)\s*([0-9]+(?:\.[0-9]{1,2})?)\s*(?:元|块)?/);

  // m17015：「买了点材料，记一下」只有泛称、没有任何数量/单价/金额 → 不生成明细行。
  // 否则会拼出一个「点材料」草稿行，让页面以为信息齐全（正确行为是提示补金额/具体品名）。
  // 「UI1206电表 成本41元」「电缆线成本100元」没有数量/单位，前面的 lead/bare 数量
  // 抽取可能失败。首个从句已被识别为可靠采购成本时，保留这个整包品名，使 item_cost
  // 能按原品名回查；费用/人工/机械等有专门类别与结构，不伪装成材料明细。
  if (!itemName && !isLaborMachine && (bareGoodsIsCost || buyAmount)) {
    let rawGoodsName = "";
    if (bareGoodsIsCost && bareGoodsAmountM) rawGoodsName = bareGoodsAmountM[1] || "";
    else if (buyAmount && Number.isInteger(buyAmount.index)) {
      const beforeCost = buyAmount.index;
      const clauseStart = Math.max(
        t.lastIndexOf("，", beforeCost), t.lastIndexOf(",", beforeCost),
        t.lastIndexOf("。", beforeCost), t.lastIndexOf("；", beforeCost),
        t.lastIndexOf(";", beforeCost), t.lastIndexOf("、", beforeCost),
      );
      rawGoodsName = t.slice(clauseStart + 1, beforeCost);
    }
    const candidate = cleanItemName(stripName(rawGoodsName).replace(/(?:的)?(?:采购)?成本$/, ""));
    if (candidate.length >= 2
      && !/^(?:成本|采购|进货|合计|总计|金额|总价|材料|东西|货|物料|用品)$/.test(candidate)
      && !/运费|人工费|工钱|工资|租金|机械费|台班费|制作费|加工费|广告费/.test(candidate)) {
      itemName = candidate;
    }
  }
  if (itemName && !isLaborMachine) {
    const genericOnly = /^(?:点|些|批|种)?(?:材料|东西|货|物料|用品|料)$/.test(cleanItemName(itemName))
      && !itemQty && !itemUnit && !buyUnit && !buyAmount && !settleUnit && !settleAmount && !pricedQty;
    if (genericOnly) itemName = null;
  }

  if (itemName && !isLaborMachine) {
    itemName = cleanItemName(itemName);
    const sp = splitSpec(itemName);
    if (sp.spec) { itemName = sp.name; if (!spec) spec = [null, sp.spec]; }
    const line = { item_name: itemName };
    if (itemUnit) line.unit = itemUnit === "只" ? "支" : itemUnit;
    // 实物数量（qty）永远保留用户说的个数；计价数量另存 priced_qty/priced_unit，两者互不覆盖。
    if (itemQty) line.qty = itemQty;
    if (pricedQty) {
      line.priced_qty = pricedQty; line.priced_unit = pricedUnit;
      // 只说了「成本单价 43.5 元」而计价数量是 2.4 平方，单价实际就是「每平方 43.5」——
      // 记下 price_unit，这样用户把计价数量改成 5 个时能立刻判出单位错配并拦住。
      line.price_unit = line.price_unit || (pricedUnit === "只" ? "支" : pricedUnit);
    }
    // 单价所属单位：说了「每X N元」就记下来，供服务端/前端校验计价单位是否错配。
    if (priceUnitM) line.price_unit = priceUnitM[1] === "只" ? "支" : priceUnitM[1];
    if (spec) line.spec = spec[1];
    // m14807 #3：计价模式（按X计价/结算）+ 原话另给了「采购成本/成本金额」且与
    // 「计价数量×每X单价」不相等时，该单价是**结算口径**（settle_unit 已捕获），
    // 成本是另一笔明示金额 → 不把该单价记成 buy_unit，否则入账会按 计价数量×单价
    // 校验成本（LINE_SUM）而误拒（例：按3㎡×80结算但采购成本150）。
    // 相等时（如 2.4㎡×43.50=104.40=合计）仍记 buy_unit，供成本核对证明无冲突。
    // m18048 §4：「采购按…每平方米100元…采购合计150元」是采购口径，单价与合计同口径冲突，
    // 必须保留 buy_unit 让下方成本对齐标记 costConflict 并阻止写入；结算口径才剔除以免 LINE_SUM 误拒。
    const purchasePriced = /采购按|进货按|采购合计|进货合计/.test(t);
    const pricedBuyDisagrees = isPriced && buyUnit && buyAmount && !purchasePriced
      && Number.isFinite(Number(pricedQty ?? itemQty)) && Number.isFinite(Number(buyUnit[1]))
      && lineCost(units(String(pricedQty ?? itemQty)), units(buyUnit[1])) !== units(buyAmount[1]);
    if (buyUnit && !pricedBuyDisagrees) line.buy_unit = buyUnit[1];
    if (buyAmount) line.buy_amount = buyAmount[1];
    if (settleUnit) line.settle_unit = settleUnit[1];
    if (settleAmount) line.settle_amount = settleAmount[1];
    if (recipientName) { line.recipient = recipientName; out.recipient = recipientName; }
    if (itemLoc) { line.location = itemLoc; out.location = itemLoc; }
    out.items = [line];
    // m24193 ④：「买电表65元，付20元」——只给一个金额、没数量没单价时，这个数是成本。
    // 有数量/单价/计价的原句走既有规则，不在这里抢。
    if (!line.qty && !line.buy_unit && !line.buy_amount && !line.settle_unit && !line.settle_amount && !isPriced) {
      const mBuyOnly = t.match(new RegExp("(?:买了?|采购|进了?|进货)\\s*[^，,。；;0-9]{1,14}?\\s*" + NUM + "\\s*(?:元|块)(?!\\s*/)"));
      // 只检查「买…N元」这一片段本身是否为付款短语；同句后文的「已付20元」
      // 不应阻止把前面紧邻品名的 65 元识别为成本。
      if (mBuyOnly && !/花了|支付|付了|已付/.test(mBuyOnly[0])) { line.buy_amount = mBuyOnly[1]; if (!out.cost) out.cost = mBuyOnly[1]; }
    }
    // 材料明细默认「小料」是项目既有映射规则（防堵网/铜电线/防爆插头→项目部小料），
    // 但仅当句中无类别词、也无歧义候选时才兜底；有歧义候选时保留空 + 候选，交会话反问澄清。
    if (!out.category && !out.categoryCandidates) { out.category = "小料"; out.categoryHint = "项目部小料"; }
  }

  // 无付款事实但有进货/结算金额 → 只确认成本（cost_only），实付金额与账户留待确认。
  // m14807 R2：成本只认成本侧（buyAmount / 进货 / 成本），**结算侧金额（settleAmount，含「一口价结算 600」）
  // 绝不兜底进 cost**——它是结算参考额，进 refSettle，不该与成本冲突。
  if (!out.amount && out.kind === "expense" && (buyAmount || settleAmount)) {
    out.kind = "cost_only";
    out.cost = (buyAmount && buyAmount[1]) || "";
  }
  // 有付款但明确给了采购总价/成本 → 成本取总价、实付取付款额；两者不同即部分已付，绝不互相覆盖。
  if (out.amount && out.kind === "expense" && buyAmount && buyAmount[1]) {
    out.cost = buyAmount[1];
  }
  // m17015（第二条/第三条失败批次）：口语「总价」与「已付/已结」事实。
  // 此前只认「采购成本/采购金额/进货金额」，导致「买X…花了25元」「租金600元，已付」
  // 「共60元」「人工费3500，已结」只填了实付、成本为空 → 确认卡缺成本。
  // 口径（写入 docs/agent-rules.md C-07/C-08）：
  //   * 明示成本/采购金额 > 合计/总共/一共/总计 > 租金/制作费/台班费/工资/人工费 > 实付额；
  //   * 有成本无实付且「已付/已结（清）/付清」→ 实付=成本（业务规则，需在确认卡核对账户）；
  //   * 「未付/没付/未结」→ 只记成本（cost_only），实付留空，绝不动现金。
  // 「进货合计/采购合计/成本合计/结算合计/交付合计」是成本或结算口径，不是付款依据。
  // 「共2工日/共2人/共2台班」是数量，不是总价。只有后接元/块，或没有数量单位时，
  // 才允许把「共NUM」当金额；否则「共2工日」的 2 会被误当明示总成本，与 2×300 冲突。
  const totalM = mainPaymentText.match(new RegExp(
    "(?:共|总共|一共|(?<!进货)(?<!采购)(?<!成本)(?<!结算)(?<!交付)合计|总计)\\s*" + NUM
    + "\\s*(?!工日|台班|小时|公斤|千克|平方米|平方|立方|方|个|支|张|只|套|桶|卷|米|平|件|台|人|吨|盒|箱|袋|包|组|对)(?:元|块)?"));
  const feeM = mainPaymentText.match(new RegExp("(?:租金|制作费|喷绘费|台班费|机械费|运费|工资|人工费|工钱)\\s*" + NUM + "\\s*(?:元|块)?"));
  const paidFlag = /已付|已支付|已结清|已结|付清|结清|付讫/.test(paidPaymentText);
  const fullPaymentFlag = /已付|已支付|已结清|已结|付清|结清|付讫|支付完毕|付款完毕/.test(paidPaymentText);
  const unpaidFlag = /未付|没付|还没付|未结|没结|欠着|尚未支付|未支付/.test(mainPaymentText);
  // stage49：同句仍有尾款/另笔旧欠时，「已付/结清」可能属于另一笔或只针对部分款，
  // 没有明确本单全额依据就不得把 cost 回填成 amount。
  const unresolvedRemainder = /(?:其余|剩余|剩下|还欠|仍欠|尚欠|还差|余\s*[0-9一二两三四五六七八九十]|下周(?:给|付|结)|改天(?:给|付)|以后(?:给|付)|稍后(?:给|付))/.test(mainPaymentText);
  const explicitPaymentAmount = new RegExp("(?:已付|付了|先付|首付|支付|付款|付现)[^0-9，,。]{0,8}?" + NUM).test(mainPaymentText);
  let repayAttributionAmbiguous = ambiguousRepayMatches.length > 0;
  // 「本单未付款，又还35」同时声称未付和已还款，且没有独立旧欠/日期/对象可将两笔分开。
  // 保留已识别金额供人工核对，但必须用 costConflict 阻止直接确认，不能静默按零现金过账。
  const unpaidCurrentRepayAmbiguous = unpaidFlag && repayMatches.length > 0;
  const paymentAttributionAmbiguous = (oldDebtMarker.test(attributionText)
    && (paidFlag || unpaidFlag)) || repayAttributionAmbiguous || unpaidCurrentRepayAmbiguous;
  const prepayApplyAmbiguous = /预付|定金/.test(mainPaymentText)
    && /抵扣|冲抵|抵销|核销|抵|冲/.test(mainPaymentText)
    && new RegExp(NUM).test(mainPaymentText)
    && !out.prepayApply;
  const remainingSettledTotalMatches = remainingPaidMatches.length > 0;
  const remainingPaymentReconciled = remainingSettledTotalMatches && out.cost && out.amount
    && Math.abs(Number(out.amount) - Number(out.cost)) <= 0.005
    && !paymentAttributionAmbiguous && !prepayApplyAmbiguous;
  const remainingPrepayReconciled = remainingPaid && out.prepayApply && out.amount && out.cost
    && Math.abs(Number(out.prepayApply.amount) + Number(out.amount) - Number(out.cost)) <= 0.005;
  const remainingPaymentAmbiguous = remainingPaid && Boolean(remainingAmountM)
    && !remainingPaymentReconciled && !remainingPrepayReconciled;
  const remainingSettlementMismatch = remainingPaid && out.prepayApply && out.amount && out.cost
    && Math.abs(Number(out.prepayApply.amount) + Number(out.amount) - Number(out.cost)) > 0.005;
  // 「又还35/随后还35」只有和前面的本单付款凑成成本时才敢并入主金额；
  // 对不上成本（例如成本80、30+35）或只有一笔孤立“还35”时，不猜它是本单部分款还是旧债。
  const repayPaymentReconciled = currentRepayMatches.length > 0 && out.cost && out.amount
    && Math.abs(Number(out.amount) - Number(out.cost)) <= 0.005
    && !prepayApplyM && !paymentAttributionAmbiguous;
  const repaySettlementAmbiguous = currentRepayMatches.length > 0 && !repayPaymentReconciled;
  // stage49：优惠/折扣可能改变应付口径；没有单独明示实付额时，绝不能把原成本当成折后实付。
  const discountAmbiguous = /优惠|折扣|打折|减免|让利|抹零/.test(mainPaymentText)
    && !out.amount
    && (paidFlag || /付款|付了|支付/.test(mainPaymentText));
  const statedTotal = totalM ? Number(totalM[1]) : (feeM ? Number(feeM[1]) : null);
  // 同句「其余未付/旧欠未付」不能把已经识别出的本单实付20抹掉：有可靠本单金额时
  // 保持 expense + amount20，由成本与实付差额表达未付尾款；完全没有本单实付才转 cost_only。
  const hasReliablePaidAmount = Boolean(out.amount) && Boolean(pay || spendM || remainingPaid);
  if (unpaidFlag && !hasReliablePaidAmount && out.kind !== "lot" && out.kind !== "transfer") out.kind = "cost_only";
  const fillFullPaymentFromCost = () => {
    if (fullPaymentFlag && !unpaidFlag && !unresolvedRemainder && !explicitPaymentAmount
      && !paymentAttributionAmbiguous && !discountAmbiguous
      && !out.amount && out.cost && out.kind === "cost_only") {
      out.amount = Number(out.cost).toFixed(2);
      out.kind = "expense";
    }
  };
  if (out.direction !== "in" && (out.kind === "expense" || out.kind === "cost_only")) {
    if (!out.cost && statedTotal != null) out.cost = statedTotal.toFixed(2);
    // m18048 §4：「买免钉胶4支共60元」这类只说总价、没说已付/支付的，只确认成本，现金流为 0。
    // 只有明确「已付/支付/付/结清」或明确实付额时才填 amount；「买了X共N元」的「共N元」是采购成本口径。
    const explicitPaid = paidFlag || /已支付|支付了|付款|付了|付现|现付|现金支付/.test(paidPaymentText);
    if (!out.amount && !unpaidFlag && statedTotal != null && explicitPaid) {
      out.amount = statedTotal.toFixed(2);
    }
    // m19642 §4：部分付款（「买X件，每件Y元…已付Z元」）时，成本必须是数量×单价，
    // 不能用实付额冒充成本（否则确认时明细行合计≠成本 → LINE_SUM，且成本少记）。
    if (!out.cost && out.amount && Array.isArray(out.items) && out.items.length === 1) {
      const it0 = out.items[0];
      const q0 = Number(it0.qty);
      const b0 = Number(it0.buy_unit);
      if (Number.isFinite(q0) && q0 > 0 && Number.isFinite(b0) && b0 > 0) out.cost = (q0 * b0).toFixed(2);
    }
    if (!out.cost && out.amount) out.cost = Number(out.amount).toFixed(2);
    if (!explicitPaid && !unpaidFlag && totalM && statedTotal != null && out.amount && out.amount === statedTotal.toFixed(2)) {
      // 「共N元」被别处当成实付填了，且没有任何付款动词 → 归位为纯成本，现金流不动。
      out.amount = "";
      out.kind = "cost_only";
    }
    // m19642 §3①：有成本、无任何付款事实 → 只记成本（cost_only）。否则 kind 停在 expense，
    // 确认时会因缺实付/账户被拦，用户无法「未付款也记账」。
    if (!out.amount && out.cost && out.kind === "expense") out.kind = "cost_only";
    // m27015 B1：「已付清」且本单总额唯一确定（成本已明确、无另外实付额）→ 实付=成本，
    // kind 回转 expense（付款账户缺失不拦解析，确认卡上让用户选）。
    // 修复「买电表，成本65元，已付清」被 :472 先转 cost_only 后再无人回填实付、
    // 确认后现金 0、合计少记 394 元的问题。显式实付额（pay 正则已命中）时不覆盖。
    // 只有「本单已付清」的明确全量状态才允许把成本等同实付；旧欠、尾款、
    // 部分付款或归属不明时保持 cost_only/amount 空，交由确认页核实。
    fillFullPaymentFromCost();
    // stage49：已识别到本单部分付款时，明确 payHint=paid，避免草稿状态被同句「其余未付/旧欠」带偏。
    if (out.amount && /已付|付了|支付了|付款|付现|现金支付|又还|偿还|随后还/.test(mainPaymentText)) out.payHint = "paid";
  }

  // m18048 §4：采购口径同口径冲突（不依赖明细行）。
  // 「采购按3平方米，每平方米100元，采购合计150元」：采购数量×采购单价=300，与明示采购合计150冲突，
  // 必须标记 costConflict 交确认卡追问并阻止直接确认，不能静默写入（与按量结算口径区分）。
  const pcQty = t.match(/采购\s*(?:按)?\s*([0-9]+(?:\.[0-9]{1,2})?)\s*(平方米|平方|米|平|个|块|支|张|套|箱|盒|袋|桶|卷)/);
  const pcUnitPrice = t.match(/每\s*(平方米|平方|米|平|个|块|支|张|套|箱|盒|袋|桶|卷)\s*([0-9]+(?:\.[0-9]{1,2})?)\s*(?:元|块)?/);
  const pcTotal = t.match(/采购合计\s*([0-9]+(?:\.[0-9]{1,2})?)\s*(?:元|块)?/);
  if (pcQty && pcUnitPrice && pcTotal && out.cost) {
    const computedCent = lineCost(units(pcQty[1]), units(pcUnitPrice[2]));
    if (computedCent !== units(out.cost)) {
      out.costConflict = { stated: String(out.cost), computed: money(computedCent) };
    }
  }
  // 材料结算参考额：实物/计价数量 × 结算单价（仅作参考，绝不入已确认结算）。
  if (Array.isArray(out.items) && out.items[0] && out.items[0].settle_unit) {
    const qRaw = out.items[0].priced_qty ?? out.items[0].qty;
    if (qRaw != null && String(qRaw).trim() !== "" && units(String(qRaw)) > 0) {
      out.refSettle = money(lineCost(units(String(qRaw)), units(String(out.items[0].settle_unit))));
    }
  }
  // 明细成本自动对齐（m09211 优先修①）：原话只给「数量×进货单价」而没写「进货金额」字面量时，
  // 从 items 的计价数量（有 priced_qty 用计价数量，否则用实物数量）×单价 算出进货合计，
  // 若 cost 为空则直接填计算值；若已填且≠计算值则记冲突供追问。
  if ((out.kind === "cost_only" || !out.amount) && Array.isArray(out.items) && out.items.length > 0) {
    let computedCent = null;
    for (const it of out.items) {
      const qRaw = it.priced_qty ?? it.qty;
      const buRaw = it.buy_unit;
      if (qRaw != null && buRaw != null && Number(qRaw) > 0 && Number(buRaw) > 0) {
        try {
          computedCent = (computedCent ?? 0) + lineCost(units(String(qRaw)), units(String(buRaw)));
        } catch {}
      }
    }
    if (computedCent != null) {
      const computedStr = money(computedCent);
      if (!out.cost) {
        // cost 为空（原话没写进货金额，只给了单价×数量）→ 直接填计算值
        out.cost = computedStr;
        if (out.kind !== "cost_only") out.kind = "cost_only";
      } else if (units(String(out.cost)) !== computedCent) {
        // m14807 #3：计价模式（按X计价/结算）且已捕获结算单价（settle_unit）时，
        // 「每<计价单位>N元」是结算口径单价，与明示成本不一致是正常的（成本=实际采购价，
        // 结算价=计费基准，二者本就可不同，如按3㎡×80结算但采购成本150）。
        // 此时不报冲突，明示成本为准；只有非计价模式、或计价但无结算单价时，才把 computed 当进货合计核对。
        const pricedWithSettle = isPriced && out.items[0] && out.items[0].settle_unit;
        // m18048 §4：「采购按3平方米，每平方米100元，采购合计150元」的「每平方米100元」是采购口径，
        // 与明示「采购合计150元」同口径冲突（3×100=300 ≠ 150）→ 必须标记冲突、阻止写入，不能当结算价放过。
        const purchasePriced = /采购按|进货按|采购合计|进货合计|采购 costing/.test(t);
        if (!pricedWithSettle || purchasePriced) {
          // 原话金额与明细计算不一致 → 记冲突，交确认卡追问（不静默覆盖）
          out.costConflict = { stated: String(out.cost), computed: computedStr };
        }
      }
    }
  }
  // 数量×进货单价的成本在上面的明细对齐后才确定（R16）；此时再尝试一次全额回填。
  // 只使用进货侧 buy_unit，结算单价15×2只进 refSettle，不会被当成实付30。
  fillFullPaymentFromCost();

  // stage49：无标点把采购与旧欠付款挤在同一从句、无法可靠归属时，同样复用 costConflict
  // 阻止直接确认；至少保留成本65和空 amount，绝不把旧欠金额当本单实付。
  const settlementAmbiguous = prepayApplyAmbiguous || remainingPaymentAmbiguous
    || remainingSettlementMismatch || repaySettlementAmbiguous;
  if ((paymentAttributionAmbiguous || settlementAmbiguous) && !out.costConflict) {
    const reason = prepayApplyAmbiguous ? "prepay_apply"
      : (remainingPaymentAmbiguous || remainingSettlementMismatch || repaySettlementAmbiguous) ? "remaining_settlement"
        : "payment_attribution";
    out.costConflict = { stated: String(out.cost || ""), computed: "", reason };
  }
  // stage49：折扣/优惠只说明原成本可能变化，不能自动认定折后应付就是 65，也不能猜成 60。
  // 复用既有 costConflict 确认拦截契约；reason 供前端/草稿层显示准确文案（现有版本会显示通用冲突）。
  if (discountAmbiguous) {
    if (!out.costConflict) out.costConflict = { stated: String(out.cost || ""), computed: "", reason: "discount" };
    else out.costConflict.reason = "discount";
    out.amount = "";
    out.kind = "cost_only";
    delete out.payHint;
  }

  // 人工/机械：识别工种与数量、成本单价/结算单价（成本侧=buy、结算侧=settle，不串栏）。
  // 「男工2人」「女工/小工/大工/技工/普工 N 人」→ labor；「挖机/铲车/吊车 N 台班」→ machine。
  if (laborM) {
    out.labor = { workType: laborM[1], qty: laborM[2], unit: "人" };
    if (buyUnit) out.labor.buy_unit = buyUnit[1];
    if (buyAmount) out.labor.buy_amount = buyAmount[1];
    if (settleUnit) out.labor.settle_unit = settleUnit[1];
    if (settleAmount) out.labor.settle_amount = settleAmount[1];
    out.category = "人工";
    delete out.categoryCandidates;
  } else if (laborHint) {
    // 无「N人」但有人工费/工钱等口语 → 按人工处理：记 note、归人工类别、人工成本字面量进 buy_amount。
    out.labor = { note: t };
    if (laborCostM) out.labor.buy_amount = laborCostM[1];
    out.category = "人工";
    delete out.categoryCandidates;
  }
  if (machineM) {
    out.machine = { workType: machineM[1], qty: machineM[2], unit: machineM[3] };
    if (buyUnit) out.machine.buy_unit = buyUnit[1];
    if (buyAmount) out.machine.buy_amount = buyAmount[1];
    if (settleUnit) out.machine.settle_unit = settleUnit[1];
    if (settleAmount) out.machine.settle_amount = settleAmount[1];
    out.category = "机械";
    delete out.categoryCandidates;
  } else if (/机械|挖机|铲车|吊车|台班/.test(t)) {
    out.machine = { note: t };
  }
  // m17015：机械也要有可核对明细（「吊车一台」），单位固定 台/台班；人工不生成（stage7 契约）。
  if (out.machine && Array.isArray(out.items) && out.items[0] && !out.items[0].qty) {
    const qm3 = t.match(/([一二两三四五六七八九十\d]+)\s*(台|台班|辆)/);
    if (qm3) { out.items[0].qty = String(Number(qm3[1].replace(/[一二两三四五六七八九十]/, (c) => ({一:1,二:2,两:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9,十:10}[c] || c)))); out.items[0].unit = qm3[2] === "台班" ? "台班" : "台"; }
  }
  if (out.machine && (!Array.isArray(out.items) || out.items.length === 0)) {
    const nm = t.match(/(挖掘机|挖机|铲车|吊车|推土机|装载机|塔吊)/);
    if (nm) {
      const qm2 = t.match(/([一二两三四五六七八九十\d]+)\s*(台|台班|辆)/);
      out.items = [{ item_name: nm[1], qty: qm2 ? String(Number(qm2[1].replace(/[一二两三四五六七八九十]/, (c) => ({一:1,二:2,两:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9,十:10}[c] || c)))) : "1", unit: qm2 && qm2[2] === "台班" ? "台班" : "台" }];
    }
  }
  // 人工/机械的成本侧金额（成本单价×数量 或 成本金额）→ 顶层 cost，结算侧 → refSettle（不入成本）。
  // 成本单价/成本金额 = buy 侧；结算单价/结算金额 = settle 侧，绝不混。
  // 即使已有部分实付也必须重算：:747 曾在明细生成前用 amount 临时充当 cost（如已付100），
  // 不能因 out.amount 非空就跳过 300×2=600 的可靠推导。
  if (out.labor || out.machine) {
    const lm = out.labor || out.machine;
    const lq = lm.qty != null ? Number(lm.qty) : null;
    const bu = buyUnit ? Number(buyUnit[1]) : null;
    const ba = buyAmount ? Number(buyAmount[1]) : null;
    // m14807 R2：无「N人」无单价时，用人工/机械口语成本字面量（labor.buy_amount / machine.buy_amount）兜底成本。
    const lba = lm.buy_amount != null ? Number(lm.buy_amount) : null;
    const laborSettleRate = out.labor
      ? t.match(/(?:结算|交付)(?:单价)?\s*每\s*(人|工日)\s*([0-9]+(?:\.[0-9]{1,2})?)\s*(?:元|块)/)
      : null;
    const su = laborSettleRate ? Number(laborSettleRate[2]) : (settleUnit ? Number(settleUnit[1]) : null);
    const sa = settleAmount ? Number(settleAmount[1]) : null;
    const workdayPricing = /每\s*工日/.test(t);
    const workdayQtyM = t.match(new RegExp(NUM + "\\s*工日"));
    const workdayQty = workdayQtyM ? Number(workdayQtyM[1]) : null;
    if (workdayPricing) {
      lm.price_unit = "工日";
      // 「男工2人」不等于「2工日」。只有原话明确给出工日数，才能用每工日单价×工日；
      // 明示总人工费仍可独立采用，绝不能拿部分实付额临时冒充总成本。
      if (workdayQty != null && workdayQty > 0) lm.workday_qty = String(workdayQty);
    }
    const machineDuration = out.machine ? machineDurationUnit(lm.unit) : "";
    const buyPriceUnit = out.machine ? priceUnitFromMatch(buyUnit) : "";
    const settlePriceUnit = out.machine ? priceUnitFromMatch(settleUnit) : "";
    const buyUnitMismatch = Boolean(machineDuration && buyPriceUnit && machineDuration !== buyPriceUnit);
    const settleUnitMismatch = Boolean(machineDuration && settlePriceUnit && machineDuration !== settlePriceUnit);
    if (buyPriceUnit) lm.price_unit = buyPriceUnit;
    if ((buyUnitMismatch || settleUnitMismatch) && !out.costConflict) {
      out.costConflict = {
        stated: machineDuration,
        computed: buyPriceUnit || settlePriceUnit,
        reason: "unit_mismatch",
      };
    }
    const costQty = workdayPricing && workdayQty != null ? workdayQty : lq;
    const buyRateIsSettlement = laborSettleRate && buyUnit && buyUnit.index >= laborSettleRate.index
      && buyUnit.index < laborSettleRate.index + laborSettleRate[0].length;
    const derivedCostCent = bu != null && costQty != null && !buyRateIsSettlement
      && !(workdayPricing && workdayQty == null) && !buyUnitMismatch
      ? lineCost(units(String(costQty)), units(String(bu))) : null;
    // 明示总成本优先于单价×数量；statedTotal 覆盖「人工费/工钱/台班费/总共」等已有总价。
    const explicitTotalNum = ba != null ? ba : (lba != null ? lba : statedTotal);
    const explicitTotalRaw = buyAmount ? buyAmount[1]
      : (laborCostM ? laborCostM[1] : (statedTotal != null ? String(statedTotal) : null));
    const explicitTotalCent = explicitTotalRaw != null ? units(String(explicitTotalRaw)) : null;
    let costCent = explicitTotalCent != null ? explicitTotalCent : derivedCostCent;
    if (costCent != null) {
      out.cost = money(costCent);
      // 有实付时保持 expense；只有完全没有现金动作才是 cost_only。
      if (!out.amount) out.kind = "cost_only";
    } else if (workdayPricing && laborM && workdayQty == null && explicitTotalNum == null) {
      out.cost = "";
      out.costConflict = { stated: "", computed: "", reason: "workday_quantity" };
    } else if (buyUnitMismatch && explicitTotalNum == null) {
      out.cost = "";
    }
    // 明示总成本与成本单价×数量不一致时，不能用推导值静默覆盖，也不能让 LINE_SUM 才发现。
    if (explicitTotalCent != null && derivedCostCent != null
      && explicitTotalCent !== derivedCostCent && !out.costConflict) {
      out.costConflict = {
        stated: explicitTotalRaw != null ? String(explicitTotalRaw) : String(explicitTotalNum),
        computed: money(derivedCostCent),
      };
    }
    // 人数仅能与明确的每人结算单价相乘；工日也必须明确给出数量。
    const laborSettleUnit = laborSettleRate?.[1] || (out.labor ? priceUnitFromMatch(settleUnit) : "");
    const settleQty = lm.unit === "人"
      ? (laborSettleUnit === "人" ? lq : laborSettleUnit === "工日" ? workdayQty : null)
      : lq;
    const settleCent = sa != null ? units(String(sa))
      : (su != null && settleQty != null ? lineCost(units(String(settleQty)), units(String(su))) : null);
    if (settleCent != null) out.refSettle = money(settleCent);
  }
  // 人工/机械成本在上面才确定；与材料 R16 相同，明确“已付清”时需再回填一次。
  // 函数内部仍检查未付、尾款、显式部分额、归属/折扣歧义，不会把部分付款或旧欠改成全额。
  fillFullPaymentFromCost();
  // m21307 §11：一句话里除主业务外还有独立付款动作（另还/再付/另外支付/抵前欠）时，
  // 每笔单独成段进 out.extraPayments——它们是独立业务（pay_only），必须能单独编辑、
  // 取消、确认、查回；绝不允许并进主业务的实付，也不允许丢失（红线：第二笔丢失）。
  // 只在逗号分句后以「另/另外/再/还/抵/顺带/附带」开头的从句里找「还付结抵 + 金额」，
  // 与主实付同数字的跳过（「先付20，另付20」是两笔，金额同为 20 也要各自成立——
  // 故只与「本段已抽取的其它段」按整句片段去重，不按金额去重）。
  const extra = [];
  const repayOldFlag = (c) => !currentRemainderClause(c)
    && (/旧欠|旧账|前账|昨天|昨日|前天|上次|之前/.test(c) || /^(?:另|另外|再|又)?还/.test(c));
  const clauses = t.split(/[，,。；;、]+|\.(?!\d)/).map((s) => s.trim()).filter(Boolean);
  const primaryQuote = pay ? pay[0] : (spendM ? spendM[0] : null);
  const aggregatedPaymentMatches = [...currentRepayMatches, ...remainingPaidMatches];
  for (let i = 0; i < clauses.length; i++) {
    const c = clauses[i];
    // 「已付30，还清/结清剩余35」的35已经计入主单 combinedCurrentCash；
    // 不能再因从句以「还」开头生成 pay_only，否则同一笔钱记两次。
    if (aggregatedPaymentMatches.some((m) => m[0] && c.includes(m[0]))) continue;
    // 「还欠35 / 仍欠35 / 欠35」是本单未付余额，不是另一笔已付款。
    // 必须在入口和金额抽取之前跳过，绝不能生成 extraPayments/repayOld。
    if (currentRemainderClause(c)) continue;
    if (primaryQuote && c && primaryQuote.includes(c)) continue;
    if (c === primaryQuote || (buyClause && c === buyClause)) continue;
    // 「昨天已还老王45元，今天付电表20元」：日期引导的独立付款句也要成为一笔付款，
    // 但必须能区分「付款发生日」（昨天=12-01 付了钱）和「被偿还原单日」。
    const dateLed = /^(?:昨天|昨日|前天|今天|今日)/.test(c);
    const isPayOnly = dateLed && /还|付|支付|给/.test(c) && !/买|采购|成本|进价|合计|购|做|装/.test(c);
    const isOldDebtPay = oldDebtSettledClause(c);
    if (!/^(?:另|另外|再|还|抵|顺带|附带)/.test(c) && !isPayOnly && !isOldDebtPay) continue;
    let m = c.match(new RegExp("(?:还|付|支付|付款|结|抵)[^0-9]{0,10}?" + NUM + "\\s*(?:元|块)?"));
    // 「另笔旧欠100元已付清」的金额在状态动词之前；仅对已确认的纯旧欠从句使用这个反向语序。
    if (!m && isOldDebtPay) {
      m = c.match(new RegExp(NUM + "\\s*(?:元|块)?[^0-9，,。]{0,10}?(?:已付|已还|已结|结清|付清|偿还)"));
    }
    if (!m) continue;
    let segDate = "";
    if (today && /昨天/.test(c)) { const dd = new Date(String(today) + "T12:00:00+08:00"); dd.setDate(dd.getDate() - 1); segDate = dd.toISOString().slice(0, 10); }
    else if (today && /前天/.test(c)) { const dd = new Date(String(today) + "T12:00:00+08:00"); dd.setDate(dd.getDate() - 2); segDate = dd.toISOString().slice(0, 10); }
    const dm = c.match(/(20\d{2})[-年/.](\d{1,2})[-月/.](\d{1,2})/);
    if (dm) segDate = `${dm[1]}-${String(dm[2]).padStart(2, "0")}-${String(dm[3]).padStart(2, "0")}`;
    // m24193 ④：三种日期严格分开——
    // payDate=钱实际付出的那天（现金口径用这个）；repayDate=被偿还原单的业务日期（核销用这个）。
    // 「另还昨天欠老王的45元」→ 今天付钱、抵 12-01 的旧单；不能把 12-01 当现金发生日。
    // payDate：钱实际付出的那天。日期引导的付款句（「昨天已还…」）用句中日期；
    // 「另还昨天欠…」的「昨天」说的是旧单日期，钱是今天付的 —— 用主业务日期。
    const clausePayDate = dateLed && /已还|已付|付了|支付了|还了/.test(c) && !/欠/.test(c) ? (segDate || payDateFallback()) : payDateFallback();
    function payDateFallback() { return out.businessDate || (today ? String(today).slice(0, 10) : ""); }
    const payDate = clausePayDate;
    const repayDate = segDate || "";
    const pm = c.match(/(?:欠|给|付给)\s*([^\s，,。；;？?0-9]{1,8})/);
    extra.push({
      kind: "pay_only", amount: m[1], quote: c,
      businessDate: payDate, payDate, repayDate: repayOldFlag(c) ? repayDate : "",
      payee: pm ? pm[1].replace(/的$/, "") : undefined,
      repayOld: repayOldFlag(c),
    });
  }
  if (extra.length) out.extraPayments = extra;
  if (standalonePayOnly) {
    // 独立纯付款没有采购成本对象；主单保留第一笔，其余付款仍逐笔保留，不能造出
    // “成本10元”，也不能为了改成单笔而丢掉第二笔现金。
    const firstPayText = payMatches[0][0];
    const firstExtraIdx = extra.findIndex((e) => e.quote && e.quote.includes(firstPayText));
    const kept = extra.filter((_, i) => i !== firstExtraIdx);
    const consumed = new Set();
    for (let pi = 1; pi < payMatches.length; pi++) {
      const m = payMatches[pi];
      const clause = clauses.find((c) => c.includes(m[0])) || "";
      let idx = kept.findIndex((e, ei) => !consumed.has(ei)
        && ((e.quote && e.quote.includes(m[0])) || (e.quote === clause && Number(e.amount) === Number(m[2]))));
      if (idx < 0) {
        kept.push({
          kind: "pay_only", amount: m[2], quote: clause || m[0],
          businessDate: out.businessDate || (today ? String(today).slice(0, 10) : ""),
          payDate: out.businessDate || (today ? String(today).slice(0, 10) : ""),
          payee: (m[1] || "").trim() || undefined,
          repayOld: false,
        });
        idx = kept.length - 1;
      }
      consumed.add(idx);
    }
    out.kind = "pay_only";
    out.amount = payMatches[0][2];
    out.cost = "";
    out.items = [];
    out.payHint = "paid";
    delete out.costSource;
    if (kept.length) out.extraPayments = kept;
    else delete out.extraPayments;
  }
  // m24193 ⑤：金额来源标记——「系统按数量×单价推算」与「原话明示/用户手填」必须可区分。
  // 前端只在 derived 时随数量变化自动重算；原话写明的总价冲突时保留原值让用户选择。
  if (out.cost) {
    const explicitCost = /(?:成本|采购|进价|合计|总价|共)\s*(?:是|为|:|：)?\s*\d/.test(t);
    out.costSource = explicitCost ? "text" : "derived";
  }
  if (out.amount) out.amountSource = "text";
  // 即使该句没有生成明细行（例如只有「买电表」+ 成本），显式/自然识别的签收人
  // 仍是单据级字段，不能只在 items[0] 存在时才输出。
  if (recipientName) out.recipient = recipientName;
  // 品名不应带日期/付款动词前缀（「今天付电表20元」→「电表」）。
  if (out.items && out.items[0] && out.items[0].item_name) {
    const cleaned = String(out.items[0].item_name).replace(/^(?:今天|昨天|前天|今日|昨日)?(?:已)?(?:付了|付|给|买了|买|采购)/, "").trim();
    if (cleaned.length >= 2) out.items[0].item_name = cleaned;
  }
  // 收入不是采购成本：direction=in 时必须使用 income，否则 ledger 会按 expense
  // 写负现金；同时清掉由“金额=成本”兜底生成的 cost/items，避免回执虚增成本。
  if (out.direction === "in" && out.kind !== "lot" && out.kind !== "transfer") {
    out.kind = "income";
    out.cost = "";
    out.items = [];
    delete out.costConflict;
  }
  return out;
}


