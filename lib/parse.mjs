// 一句话记账的草稿解析（本地规则引擎，亦作隔离环境 mock 模型）。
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
// 冻结于 2023-07、2MB、bundle 内「每平方米」命中 0、「卷」只出现在歧义量词白名单；nzh 也
// 不支持「一百二→120」的尾位省略与「块/几卷」。这里只借它的**分层思路**自建，见 DELIVERY §6）。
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
export function normalizeCnNumbers(text) {
  let s = String(text || "");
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
    const parts = t.split(/[，,。.;；、]+/).map((s) => s.trim()).filter(Boolean);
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
  // 业务日期：句中无日期时**留空**并给出「建议今天」提示，不擅自填当天（避免记错期间）。
  // 由 missingFields 提示「业务日期」，确认卡标出「建议今天」让用户核对/修改。
  const out = { description: t, direction: "out", amount: "", businessDate: "", category: "", kind: "expense" };

  // 实付金额：付款动词后允许短宾语（材料款/运费），但不得跨逗号、不得含「价」——
  // 「进货单价/交付单价 N 元」绝不能当实付；「给了项目部测试甲签收」无数字不命中。
  // 「交付」的「付」不是付款，须用负向后视排除，否则「交付每套33元」会被当成实付 33。
  // m14807：口语「已付2000」常省略「元」——金额单位设为可选，否则部分付款识别不到（会误判成 cost_only）。
  const spendM = t.match(new RegExp("支出\\s*" + NUM + "\\s*(?:元|块)?"));
  const pay = t.match(new RegExp("(?:花了|实付|付了|支付了|支付|付给|给了|(?<!交)付)\\s*([^价\\d，,。]{0,6}?)\\s*" + NUM + "\\s*(?:元|块)?"));
  if (pay) out.amount = pay[2];
  else if (spendM) out.amount = spendM[1];

  if (/收入|收到|回款|收回|退款/.test(t)) out.direction = "in";
  // m17015：收入侧也要抽金额（「收到甲方工程款50000元」），否则 direction=in 但 amount 空。
  if (out.direction === "in") {
    const incM = t.match(new RegExp("(?:收到|收了|回款|到账|进账|收入)[^0-9]{0,12}?" + NUM + "\\s*(万)?\\s*(?:元|块)?"));
    if (incM) out.amount = incM[2] ? String(Number(incM[1]) * 10000) : incM[1];
  }
  const d = t.match(/(20\d{2})[-年/.](\d{1,2})[-月/.](\d{1,2})/);
  if (d) {
    out.businessDate = `${d[1]}-${String(d[2]).padStart(2, "0")}-${String(d[3]).padStart(2, "0")}`;
  } else {
    // 「11月3日/11月3号」这类无年份日期：用建议今天所在年份补全年月日（用户口语常省年份）。
    const md = t.match(/(\d{1,2})月(\d{1,2})[日号]/);
    if (md && today) {
      const year = String(today).slice(0, 4);
      out.businessDate = `${year}-${String(md[1]).padStart(2, "0")}-${String(md[2]).padStart(2, "0")}`;
    }
  }
  // 缺日期时给出「建议今天」，让用户核对后再决定（问题3：不擅自填当天）。
  // 「今天/昨天/前天」是常见口径，必须落成具体业务日期（按日核对现金依赖它）。
  if (!out.businessDate && today) {
    // 有采购词（买/采购/成本）时，「昨天」多半是在说旧欠的业务日，不是本笔业务日 ——
    // 本笔按「建议今天」处理，付款日仍由各付款段自己决定（m24193 ④）。
    const hasPurchase = /买|采购|成本|进价/.test(t);
    const shift = /今天|今日/.test(t) ? 0
      : (hasPurchase ? null : (/昨天|昨日/.test(t) ? -1 : (/前天/.test(t) ? -2 : null)));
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
  const supplierM = t.match(/供应商\s*([^，,。\s]{2,16})/);
  if (supplierM) out.supplier = supplierM[1];
  // 签收人两种说法：「签收人X」优先，其次「给了X签收」（取全名，不得截成单字）。
  const recipient = t.match(/签收人\s*([^，,。\s]{2,12})/) || t.match(/给了\s*(\S{2,12}?)\s*签收/);
  // 剥除已被识别为项目/供应商/签收人的片段，剩余文本才用于类别判定与品名抽取。
  let catText = t;
  if (projM) catText = catText.replace(projM[0], " ");
  if (supplierM) catText = catText.replace(supplierM[0], " ");
  if (recipient) catText = catText.replace(recipient[0], " ");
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
    if (lotM) out.amount = lotM[2] ? String(Number(lotM[1]) * 10000) : lotM[1];
    else {
      const lotM2 = t.match(new RegExp("(?:交了?|交给|付给|给)\\s*[^\\d，,。]{0,8}?\\s*" + NUM + "\\s*(万)?\\s*(?:元|块)"));
      if (lotM2) out.amount = lotM2[2] ? String(Number(lotM2[1]) * 10000) : lotM2[1];
    }
  }
  // m21307 §24-C「先预付300、次日到货800、用预付抵300」：预付是**现金流出但不是成本**，
  // 必须落成 pay_only（DDL :133-134 禁止 pay_only 带 cost 分摊），不能被成本推断链染成 expense/cost_only。
  // 「用预付抵N」不是新的现金动作，是把已有预付现金行关联到到货原单 → prepayApply（确认时写 payment_link）。
  if (/预付|预付款|预付货款|定金/.test(t) && !/抵扣|用预付抵|预付抵/.test(t)) {
    const pp = t.match(new RegExp("(?:预付给|预付|预付款|预付货款|定金)[^0-9]{0,10}?" + NUM + "\\s*(?:万)?\\s*(?:元|块)?"));
    if (pp) {
      out.prepay = true;
      out.kind = "pay_only";
      out.amount = pp[2] ? String(Number(pp[1]) * 10000) : pp[1];
      out.cost = "";
      const supP = t.match(/(?:预付给|给)\s*([^，,。元\s]{2,12}?)(?=[，,。]|付|\d|$)/);
      if (supP && !out.supplier) out.supplier = supP[1];
    }
  }
  const prepayApply = t.match(new RegExp("(?:用|从)?预付(?:款)?(?:里)?(?:抵扣|抵|冲|核销)\\s*" + NUM + "\\s*(?:元|块)?"));
  if (prepayApply) {
    out.prepayApply = { amount: prepayApply[1], quote: prepayApply[0] };
    // 「抵300」不是新的现金动作：上面的付款正则会把「预付抵300」的 300 当实付（(?<!交)付 命中「预付」的付）。
    // 抵扣额恰等于已抽到的 amount 时清掉，本笔只记成本（到货日新增流出 0），抵扣由确认时写 payment_link 表达。
    // 只有「抵的正是句里唯一的付款数」时才把 amount 清零并转 cost_only；
    // 「到货800付800再抵300」这类另有真实付款的句子必须保留 amount=800，否则漏记现金流出。
    if (String(out.amount) === String(prepayApply[1])) {
      out.amount = "";
      if (out.cost && out.kind !== "lot" && out.kind !== "transfer") out.kind = "cost_only";
    }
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
    new RegExp("每\\s*(?:平方米|平方|小时|台班|平|时)\\s*" + NUM + "\\s*(?:元|块)?"),
    new RegExp("(?:进货单价|成本单价|成本价)\\s*" + NUM + "\\s*(?:元|块)?"),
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
  const buyAmount = t.match(new RegExp("(?:采购总价|采购金额|采购合计|采购|进货金额|进货合计|成本金额|成本合计|成本|(?<!结算)(?<!交付)合计)\\s*" + NUM + "(?!\\s*(?:平方米|平方|米|平|个|支|张|套|箱|盒|袋|桶|卷|人|套))\\s*(?:元|块)?"));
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
    .replace(/(?:今天|昨天|前天|上周|这周|本周|本月|这个月|上月|上个月|今年|去年|下个季度|上个季度)/g, " ")
    // m14807 R1：剥掉项目指令（「这笔记到测试项目」「记到项目4」），防 lead/品名正则吞进品名。
    .replace(/(?:这笔)?(?:记到|笔记到|入到)\s*[^，,。\s]{2,16}/g, " ")
    // m14807 R3：剥掉供应商/签收人片段，防其残片（如「广告」「丁」）污染品名。
    .replace(/供应商\s*[^，,。\s]{2,16}/g, " ")
    .replace(/签收人\s*[^，,。\s]{2,12}/g, " ")
    .replace(/(?:做了|做|买来|买了|买|购|采购|进了|进|用了|拿去|拿到|送到|(?<=^|[，,。;；\s])(?:给|发给))\s*/g, " ")
    .replace(/\s+/g, " ").trim();
  const tn = stripName(t);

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
            if (lead && !/^\d/.test(lead[1]) && !/^[0-9]+[相线芯针]/.test(lead[1])) itemName = lead[1];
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
      && Math.abs(Number(pricedQty ?? itemQty) * Number(buyUnit[1]) - Number(buyAmount[1])) > 0.005;
    if (buyUnit && !pricedBuyDisagrees) line.buy_unit = buyUnit[1];
    if (buyAmount) line.buy_amount = buyAmount[1];
    if (settleUnit) line.settle_unit = settleUnit[1];
    if (settleAmount) line.settle_amount = settleAmount[1];
    if (recipient) { line.recipient = recipient[1]; out.recipient = recipient[1]; }
    if (itemLoc) { line.location = itemLoc; out.location = itemLoc; }
    out.items = [line];
    // m24193 ④：「买电表65元，付20元」——只给一个金额、没数量没单价时，这个数是成本。
    // 有数量/单价/计价的原句走既有规则，不在这里抢。
    if (!line.qty && !line.buy_unit && !line.buy_amount && !line.settle_unit && !line.settle_amount && !isPriced) {
      const mBuyOnly = t.match(new RegExp("(?:买了?|采购|进了?|进货)\\s*[^，,。；;0-9]{1,14}?\\s*" + NUM + "\\s*(?:元|块)(?!\\s*/)"));
      if (mBuyOnly && !/花了|支付|付了|已付/.test(t)) { line.buy_amount = mBuyOnly[1]; if (!out.cost) out.cost = mBuyOnly[1]; }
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
  const totalM = t.match(new RegExp("(?:共|总共|一共|(?<!进货)(?<!采购)(?<!成本)(?<!结算)(?<!交付)合计|总计)\\s*" + NUM + "\\s*(?:元|块)?"));
  const feeM = t.match(new RegExp("(?:租金|制作费|喷绘费|台班费|机械费|运费|工资|人工费|工钱)\\s*" + NUM + "\\s*(?:元|块)?"));
  const paidFlag = /已付|已结清|已结|付清|结清/.test(t);
  const unpaidFlag = /未付|没付|还没付|未结|没结/.test(t);
  const statedTotal = totalM ? Number(totalM[1]) : (feeM ? Number(feeM[1]) : null);
  if (unpaidFlag && out.kind !== "lot" && out.kind !== "transfer") out.kind = "cost_only";
  if (out.direction !== "in" && (out.kind === "expense" || out.kind === "cost_only")) {
    if (!out.cost && statedTotal != null) out.cost = statedTotal.toFixed(2);
    // m18048 §4：「买免钉胶4支共60元」这类只说总价、没说已付/支付的，只确认成本，现金流为 0。
    // 只有明确「已付/支付/付/结清」或明确实付额时才填 amount；「买了X共N元」的「共N元」是采购成本口径。
    const explicitPaid = paidFlag || /已支付|支付了|付款|付了|付现|现付|现金支付/.test(t);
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
  }

  // m18048 §4：采购口径同口径冲突（不依赖明细行）。
  // 「采购按3平方米，每平方米100元，采购合计150元」：采购数量×采购单价=300，与明示采购合计150冲突，
  // 必须标记 costConflict 交确认卡追问并阻止直接确认，不能静默写入（与按量结算口径区分）。
  const pcQty = t.match(/采购\s*(?:按)?\s*([0-9]+(?:\.[0-9]{1,2})?)\s*(平方米|平方|米|平|个|块|支|张|套|箱|盒|袋|桶|卷)/);
  const pcUnitPrice = t.match(/每\s*(平方米|平方|米|平|个|块|支|张|套|箱|盒|袋|桶|卷)\s*([0-9]+(?:\.[0-9]{1,2})?)\s*(?:元|块)?/);
  const pcTotal = t.match(/采购合计\s*([0-9]+(?:\.[0-9]{1,2})?)\s*(?:元|块)?/);
  if (pcQty && pcUnitPrice && pcTotal && out.cost) {
    const computed = Math.round(Number(pcQty[1]) * Number(pcUnitPrice[2]) * 100) / 100;
    if (Math.abs(computed - Number(out.cost)) > 0.005) {
      out.costConflict = { stated: String(out.cost), computed: computed.toFixed(2) };
    }
  }
  // 材料结算参考额：实物/计价数量 × 结算单价（仅作参考，绝不入已确认结算）。
  if (Array.isArray(out.items) && out.items[0] && out.items[0].settle_unit) {
    const q = Number(out.items[0].priced_qty ?? out.items[0].qty);
    const su = Number(out.items[0].settle_unit);
    if (Number.isFinite(q) && Number.isFinite(su) && q > 0) out.refSettle = (Math.round(q * su * 100) / 100).toFixed(2);
  }
  // 明细成本自动对齐（m09211 优先修①）：原话只给「数量×进货单价」而没写「进货金额」字面量时，
  // 从 items 的计价数量（有 priced_qty 用计价数量，否则用实物数量）×单价 算出进货合计，
  // 若 cost 为空则直接填计算值；若已填且≠计算值则记冲突供追问。
  if ((out.kind === "cost_only" || !out.amount) && Array.isArray(out.items) && out.items.length > 0) {
    let computed = null;
    for (const it of out.items) {
      const q = Number(it.priced_qty ?? it.qty);
      const bu = Number(it.buy_unit);
      if (Number.isFinite(q) && Number.isFinite(bu) && q > 0 && bu > 0) {
        computed = (computed ?? 0) + Math.round(q * bu * 100) / 100;
      }
    }
    if (computed != null) {
      const computedStr = computed.toFixed(2);
      if (!out.cost) {
        // cost 为空（原话没写进货金额，只给了单价×数量）→ 直接填计算值
        out.cost = computedStr;
        if (out.kind !== "cost_only") out.kind = "cost_only";
      } else if (Math.abs(Number(out.cost) - computed) > 0.001) {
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
  if ((out.labor || out.machine) && !out.amount) {
    const lm = out.labor || out.machine;
    const lq = lm.qty != null ? Number(lm.qty) : null;
    const bu = buyUnit ? Number(buyUnit[1]) : null;
    const ba = buyAmount ? Number(buyAmount[1]) : null;
    // m14807 R2：无「N人」无单价时，用人工/机械口语成本字面量（labor.buy_amount / machine.buy_amount）兜底成本。
    const lba = lm.buy_amount != null ? Number(lm.buy_amount) : null;
    const su = settleUnit ? Number(settleUnit[1]) : null;
    const sa = settleAmount ? Number(settleAmount[1]) : null;
    // 成本 = 成本金额字面量(buyAmount) → 口语成本字面量(labor/machine.buy_amount) → 成本单价×数量
    let costNum = ba != null ? ba : (lba != null ? lba : (bu != null && lq != null ? Math.round(bu * lq * 100) / 100 : null));
    if (costNum != null) { out.cost = costNum.toFixed(2); out.kind = "cost_only"; }
    // 结算参考额 = 结算金额字面量，其次 结算单价×数量（仅作 refSettle 参考，不入成本/不动现金）
    let settleNum = sa != null ? sa : (su != null && lq != null ? Math.round(su * lq * 100) / 100 : null);
    if (settleNum != null) out.refSettle = settleNum.toFixed(2);
  }
  // m21307 §11：一句话里除主业务外还有独立付款动作（另还/再付/另外支付/抵前欠）时，
  // 每笔单独成段进 out.extraPayments——它们是独立业务（pay_only），必须能单独编辑、
  // 取消、确认、查回；绝不允许并进主业务的实付，也不允许丢失（红线：第二笔丢失）。
  // 只在逗号分句后以「另/另外/再/还/抵/顺带/附带」开头的从句里找「还付结抵 + 金额」，
  // 与主实付同数字的跳过（「先付20，另付20」是两笔，金额同为 20 也要各自成立——
  // 故只与「本段已抽取的其它段」按整句片段去重，不按金额去重）。
  const extra = [];
  const repayOldFlag = (c) => /欠|旧账|前账|上次|之前/.test(c) || /^另?还/.test(c);
  const clauses = t.split(/[，,。.;；、]+/).map((s) => s.trim()).filter(Boolean);
  const primaryQuote = pay ? pay[0] : (spendM ? spendM[0] : null);
  for (let i = 0; i < clauses.length; i++) {
    const c = clauses[i];
    if (primaryQuote && c && primaryQuote.includes(c)) continue;
    if (c === primaryQuote || (buyClause && c === buyClause)) continue;
    // 「昨天已还老王45元，今天付电表20元」：日期引导的独立付款句也要成为一笔付款，
    // 但必须能区分「付款发生日」（昨天=12-01 付了钱）和「被偿还原单日」。
    const dateLed = /^(?:昨天|昨日|前天|今天|今日)/.test(c);
    const isPayOnly = dateLed && /还|付|支付|给/.test(c) && !/买|采购|成本|进价|合计|购|做|装/.test(c);
    if (!/^(?:另|另外|再|还|抵|顺带|附带)/.test(c) && !isPayOnly) continue;
    const m = c.match(new RegExp("(?:还|付|支付|付款|结|抵)[^0-9]{0,10}?" + NUM + "\\s*(?:元|块)?"));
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
  // m24193 ⑤：金额来源标记——「系统按数量×单价推算」与「原话明示/用户手填」必须可区分。
  // 前端只在 derived 时随数量变化自动重算；原话写明的总价冲突时保留原值让用户选择。
  if (out.cost) {
    const explicitCost = /(?:成本|采购|进价|合计|总价|共)\s*(?:是|为|:|：)?\s*\d/.test(t);
    out.costSource = explicitCost ? "text" : "derived";
  }
  if (out.amount) out.amountSource = "text";
  // 品名不应带日期/付款动词前缀（「今天付电表20元」→「电表」）。
  if (out.items && out.items[0] && out.items[0].item_name) {
    const cleaned = String(out.items[0].item_name).replace(/^(?:今天|昨天|前天|今日|昨日)?(?:已)?(?:付了|付|给|买了|买|采购)/, "").trim();
    if (cleaned.length >= 2) out.items[0].item_name = cleaned;
  }
  return out;
}


