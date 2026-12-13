import { parseUtterance } from './parse.mjs';
import { units, units4, lineCost, lineCostMilli, money } from './money.mjs';
import { normalizeMaterialText, SPEC_GUARD, stripSpecTokens, UNITS as UNIT_WORDS } from './v2-numeral.mjs';

const value = (x) => (x == null || x === '' ? null : String(x));
const cent = (x) => {
  try {
    return x == null || x === '' ? null : units(String(x));
  } catch {
    return null;
  }
};


// 独立资金语句按单首的明确业务动作分流。采购原话中的“另付”“抵扣”仍按采购解析。
export function detectAdjustmentDirection(raw) {
  const text = String(raw ?? '').trim().replace(/^(?:(?:今天|今日|昨天|昨日|前天|\d{4}[-年/]\d{1,2}[-月/]\d{1,2}[日号]?|\d{1,2}月\d{1,2}[日号])\s*[,，、：:；;]?\s*)/u, '');
  if (/^(?:[^，。；]{1,12})?收到[^，。；]{0,24}备用金/u.test(text)) return { kind: 'income' };
  if (/^(?:给|向|为)[^，。；]{1,60}付了?\s*[\d.万千]+元?预付款/u.test(text)) return { kind: 'prepay' };
  if (/^(?:取现|转账)?[\d.万千元\s]*借给/u.test(text)) return { kind: 'counterparty_out', lotKind: 'loan_out' };
  if (/^(?:交了?|付了?|支付|缴纳)(?:租房|房屋|租赁)[^，。；]{0,12}押金/u.test(text)) return { kind: 'counterparty_out', lotKind: 'deposit_out' };
  if (/^(?:项目收款|收到.{0,12}备用金|备用金(?:收款|到账)|收到(?:甲方|业主)(?:支付的)?工程款|甲方(?:支付|打款))/u.test(text)) return { kind: 'income' };
  if (/^(?:预付登记|预付货款|支付预付款|供应商预付)/u.test(text)) return { kind: 'prepay' };
  if (/^(?:偿还代付款|偿还供应商代付|还代付款)/u.test(text)) return { kind: 'agent_repay' };
  if (/^(?:往来退回|收回借款|收回(?:履约)?保证金|收回押金|收到.{0,12}退回(?:履约保证金|保证金|押金))/u.test(text)) return { kind: 'counterparty_return' };
  if (/^(?:支付了?|付了?|交了?|缴纳了?|垫付了?)?(?:招标|履约)?保证金/u.test(text)) return { kind: 'counterparty_out', lotKind: 'bond_out' };
  if (/^(?:支付了?|付了?|交了?|缴纳了?|垫付了?)?押金/u.test(text)) return { kind: 'counterparty_out', lotKind: 'deposit_out' };
  if (/^(?:借出款|借出借款|借出)/u.test(text)) return { kind: 'counterparty_out', lotKind: 'loan_out' };
  if (/^往来支出/u.test(text)) return { kind: 'counterparty_out' };
  return null;
}

const DOC_PAYMENT_RE = /(?:这单|本单|本次|另)?(?:先付|已付|实付|付了|支付了|付款|现金支付|再付)\s*\d+(?:\.\d{1,2})?\s*(?:元|块)?/g;
const DOC_OLD_DEBT_RE = /(?:另外|另|再|又)?(?:还|偿还)\s*(?:昨天|昨日|前天|上月|之前|上次)?(?:的)?(?:旧欠|旧账|前账|欠款|欠)\s*\d+(?:\.\d{1,2})?\s*(?:元|块)?/g;
const DOC_PREPAY_RE = /(?:用|从)?(?:已有)?(?:预付|预付款|预付货款|定金)?(?:抵扣|冲抵|抵销|核销)\s*\d+(?:\.\d{1,2})?\s*(?:元|块)?/g;
const DOC_LUMP_SETTLE_RE = /(?:整单|全部)?(?:一口价(?:结算)?|结算参考(?:额)?)\s*(\d+(?:\.\d{1,2})?)\s*(?:元|块)?/g;
const DOC_META_RE = /(?:(?:这笔)?(?:记到|笔记到|入到)\s*[^，,。\s]{2,16}|(?:今天|今日|昨天|昨日|前天)|20\d{2}[-年/.]\d{1,2}[-月/.]\d{1,2}[日号]?|\d{1,2}月\d{1,2}[日号]|(?:签收人|供应商)\s*[^，,。\s]{1,12}|给了\s*\S{2,12}?\s*签收)/g;

function stripDocClauses(normalized) {
  let body = String(normalized || '');
  body = body.replace(DOC_LUMP_SETTLE_RE, ' ');
  body = body.replace(DOC_OLD_DEBT_RE, ' ');
  body = body.replace(DOC_PREPAY_RE, ' ');
  body = body.replace(DOC_PAYMENT_RE, ' ');
  return body;
}

const ITEM_METADATA = /(?:今天|今日|昨天|昨日|前天)|20\d{2}[-年/.]\d{1,2}[-月/.]\d{1,2}[日号]?|\d{1,2}月\d{1,2}[日号]|合同(?:编号|号)?\s*[:：]?\s*[A-Za-z0-9][A-Za-z0-9_/-]*/g;
const unitAliases = { 平: '平方米', 平方: '平方米', 公斤: '千克' };
const priceUnit = (unit) => unitAliases[unit] || unit;
const cleanItem = (item) => item?.replace(ITEM_METADATA, ' ').replace(/^[\s，,、。；;：:]+|[\s，,、。；;：:]+$/g, '') || null;

function cleanFragmentItem(prefix) {
  return String(prefix || '')
    .replace(/^[，,、。；;\s]+/, '')
    .replace(/^(?:(?:另|再|又|和|及|与|然后|并且)\s*)+/, '')
    .replace(/^(?:采购|购买|买了|买|购|进货|进了|进)\s*/, '')
    .replace(/^(?:(?:另|再|又|和|及|与)\s*)+/, '')
    .replace(/(?<=[\u4e00-\u9fa5])\s+(?=[\u4e00-\u9fa5])/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * 扫描正文中的所有物料行（不依赖采购动词计数，K01 / C1）。
 * 同时支持“品名+数量+单位+[共|合计]总价”和“品名+数量+单位+每个单价”及单行“单价+共N元”冲突检测。
 */
function scanMaterialLines(bodyText) {
  const rawBody = String(bodyText || '');
  // “进价0.433一个”“结算1块5一个”里的计价单位不代表另一笔采购。
  const materialBody = rawBody.replace(/(?:进价|结算(?:单价)?|成本单价)\s*\d+(?:\.\d{1,5}|块\d+)?\s*(?:元?1个(?:人)?|块\d+)(?=\s*[,，。；;]|$)/gu,
    (match) => ' '.repeat(match.length));
  const { stripped: cleanBody, specs: wholeSpecs } = stripSpecTokens(materialBody);
  const qtyUnitRe = new RegExp(`(\\d+(?:\\.\\d{1,2})?)(${UNIT_WORDS})`, 'g');
  const matches = [...cleanBody.matchAll(qtyUnitRe)];
  if (matches.length <= 1) {
    // 尝试前置数量句型：“1块电表65元”
    const upfront = /^\s*(\d+(?:\.\d{1,2})?)\s*(个|块|卷|米|张|套|台|根|箱)\s*([\u4e00-\u9fa5A-Za-z0-9]{2,40}?)\s*(?:共|合计|总价|计)?\s*(\d+(?:\.\d{1,2})?)元\s*$/.exec(cleanBody.trim());
    if (upfront) {
      return {
        lines: [{
          item: upfront[3].trim(),
          spec: wholeSpecs.length ? wholeSpecs.join(' ') : null,
          quantity: upfront[1],
          unit: upfront[2],
          buyUnitCent: null,
          costCent: cent(upfront[4]),
          settlementReferenceCent: null,
          recipient: null,
        }],
        consumedRanges: [[0, rawBody.length]],
        lineConflict: null,
      };
    }
    if (!matches.length) return { lines: [], consumedRanges: [], lineConflict: null };
  }

  const lines = [];
  const consumedRanges = [];
  let lineConflict = null;
  const priceConflicts = [];
  let cursor = 0;

  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const start = m.index;
    const endOfQty = start + m[0].length;
    if (start < cursor) continue;

    const rawPrefix = cleanBody.slice(cursor, start);
    const item = cleanFragmentItem(cleanItem(rawPrefix));
    if (!item || item.length < 2 || /^(?:先付|已付|另还|付了|实付)/.test(item)) {
      continue;
    }

    const nextBound = i + 1 < matches.length ? matches[i + 1].index : cleanBody.length;
    const tail = cleanBody.slice(endOfQty, nextBound);

    let buyUnitCent = null;
    let buyUnitMilli = null;
    let costCent = null;
    let consumedTailLen = 0;

    // 单价句型：每个/每卷/单价 N 元（可能后接“共 M 元”构成冲突校验，NEW-9）
    const unitPriceM = new RegExp(`^\\s*[，,、]?\\s*(?:每\\s*(${UNIT_WORDS})|单价)\\s*(\\d+(?:\\.\\d{1,4})?)(?![0-9.])\\s*元?`).exec(tail);
    if (unitPriceM) {
      const compatible = unitPriceM[1]
        ? priceUnit(unitPriceM[1]) === priceUnit(m[2])
        : m[2] !== '人';
      let computedCent = null;
      if (compatible) {
        try {
          if ((unitPriceM[2].split('.')[1]?.length ?? 0) > 2) {
            buyUnitMilli = units4(unitPriceM[2]);
            computedCent = lineCostMilli(units(m[1]), buyUnitMilli);
          } else {
            buyUnitCent = cent(unitPriceM[2]);
            if (buyUnitCent != null) computedCent = lineCost(units(m[1]), buyUnitCent);
          }
        } catch {
          buyUnitMilli = null;
        }
      }
      consumedTailLen = unitPriceM[0].length;
      const afterUnit = tail.slice(consumedTailLen);
      const statedM = /^\s*[，,、]?\s*(?:共|合计|总价|计)\s*(\d+(?:\.\d{1,2})?)\s*(?:元|块)?/.exec(afterUnit);
      if (statedM) {
        consumedTailLen += statedM[0].length;
        const statedCent = cent(statedM[1]);
        if (statedCent !== null && computedCent !== null && statedCent !== computedCent) {
          lineConflict = { statedCent, computedCent };
          priceConflicts.push({ index: lines.length, ...lineConflict });
          costCent = null;
        } else {
          costCent = statedCent;
        }
      } else {
        costCent = computedCent;
      }
    } else {
      // 总价句型（含“共/合计/总价/计”，M02 ④）
      const totalM = /^\s*(?:[，,、]?\s*)?(?:(?:共|合计|总价|计)\s*)?(\d+(?:\.\d{1,2})?)\s*元/.exec(tail);
      if (totalM) {
        costCent = cent(totalM[1]);
        consumedTailLen = totalM[0].length;
      } else {
        // 允许句末省略“元”且后面紧跟标点或结束（如“买胶带2卷10”）
        const bareEndM = /^\s*(?:共|合计|总价|计)?\s*(\d+(?:\.\d{1,2})?)(?=\s*(?:[，,。；;、]|$))/.exec(tail);
        if (bareEndM) {
          costCent = cent(bareEndM[1]);
          consumedTailLen = bareEndM[0].length;
        }
      }
    }

    const fragEnd = endOfQty + consumedTailLen;
    const rawSlice = rawBody.slice(cursor, fragEnd);
    const { specs: fragSpecs } = stripSpecTokens(rawSlice);

    lines.push({
      item,
      spec: fragSpecs.length ? fragSpecs.join(' ') : null,
      quantity: m[1],
      unit: m[2],
      buyUnitCent,
      ...(buyUnitMilli != null ? { buyUnitMilli } : {}),
      costCent,
      settlementReferenceCent: null,
      recipient: null,
    });
    consumedRanges.push([cursor, fragEnd]);
    cursor = fragEnd;
  }

  return { lines, consumedRanges, lineConflict, priceConflicts };
}

function findUnassignedFragments(bodyText, consumedRanges) {
  let leftover = '';
  let idx = 0;
  for (const [s, e] of consumedRanges) {
    if (s > idx) leftover += ' ' + bodyText.slice(idx, s);
    idx = Math.max(idx, e);
  }
  if (idx < bodyText.length) leftover += ' ' + bodyText.slice(idx);

  leftover = leftover
    .replace(SPEC_GUARD, ' ')
    .replace(DOC_META_RE, ' ')
    .replace(/^(?:另|再|又|和|及|与|采购|购买|买了|买|购)/g, ' ');

  const unassigned = [];
  const qtyUnitRe = new RegExp(`\\d+(?:\\.\\d{1,2})?(?:${UNIT_WORDS})`, 'g');
  for (const m of leftover.matchAll(qtyUnitRe)) {
    unassigned.push(m[0]);
  }
  const leftoverNoQty = leftover.replace(qtyUnitRe, ' ');
  for (const m of leftoverNoQty.matchAll(/\d+(?:\.\d{1,2})?\s*元/g)) {
    unassigned.push(m[0]);
  }
  const leftoverNoYuan = leftoverNoQty.replace(/\d+(?:\.\d{1,2})?\s*元/g, ' ');
  for (const m of leftoverNoYuan.matchAll(/\b\d+(?:\.\d{1,2})?\b/g)) {
    unassigned.push(m[0]);
  }
  return unassigned;
}

export function purchaseSegments(text) {
  const { normalized } = normalizeMaterialText(text);
  const body = stripDocClauses(normalized).replace(ITEM_METADATA, (match) => ' '.repeat(match.length));
  const { lines } = scanMaterialLines(body);
  if (lines.length < 2) return { multiple: false, lines: [] };
  return {
    multiple: true,
    lines: lines.map((line) => ({
      fragment: `${line.item}${line.quantity}${line.unit}`,
      matched: line.costCent !== null && line.costCent > 0,
      line,
    })),
  };
}

export function sourceMaterialEvidence(text) {
  const { normalized } = normalizeMaterialText(text);
  const body = stripDocClauses(normalized).replace(ITEM_METADATA, (match) => ' '.repeat(match.length));
  const { lines } = scanMaterialLines(body);
  const parsedSpec = lines.length === 1 && !lines[0].spec ? (parseUtterance(normalized)?.items?.[0]?.spec ?? null) : null;
  return lines.map((line, i) => ({
    item: line.item,
    spec: line.spec ?? (i === 0 ? parsedSpec : null) ?? null,
    quantity: line.quantity,
    unit: line.unit,
    costCent: line.costCent ?? null,
  }));
}

/**
 * M02 文字抽取：
 * 1. 先走 M03 数词与单位规范化（含“两/俩”→2、“一块”歧义检测）。
 * 2. 多物料不依赖采购动词个数；任何未归属片段（unassigned[]）或 0 元行均拦入草稿核对（costCent:null, question.field='items'）。
 * 3. 整单一口价结算挂单头 settlementReferenceCent（Q-D10）。
 * 4. 纯规则跑通，零外部模型调用（Q-D19）。
 */
export function extractCandidate(text, projectId, today) {
  const raw = String(text || '');
  const { normalized, yiKuaiAmbiguous } = normalizeMaterialText(raw);
  const body = stripDocClauses(normalized).replace(ITEM_METADATA, (match) => ' '.repeat(match.length));
  const scanned = scanMaterialLines(body);
  const unassigned = findUnassignedFragments(body, scanned.consumedRanges);

  const f = parseUtterance(normalized, today);
  const parsedItem = f.items?.[0] || {};
  const supplier = value(f.supplier);
  const recipient = value(f.recipient);
  const cleanRecipient = recipient === supplier ? null : recipient;
  const mark = (role, n) => {
    if (n == null) return null;
    const s = String(n);
    const at = raw.indexOf(s);
    return { role, start: at < 0 ? null : at, end: at < 0 ? null : at + s.length, quote: at < 0 ? null : raw.slice(at, at + s.length) };
  };

  // 一口价结算参考挂单头（Q-D10）
  let lumpSettleCent = null;
  for (const m of normalized.matchAll(DOC_LUMP_SETTLE_RE)) {
    lumpSettleCent = cent(m[1]);
  }

  const ambiguousBare = /([\u4e00-\u9fa5A-Za-z]{2,})\s*(\d+(?:\.\d{1,2})?)\s*(?:先付|已付|付了|付)\s*(\d+(?:\.\d{1,2})?)/.exec(normalized);
  const lines = scanned.lines;
  const isMulti = lines.length >= 2;

  // 若 parseUtterance 有附加字段（如 spec / settle_unit / recipient）而单行扫描未覆盖，合并之
  if (lines.length === 1 && !isMulti) {
    if (parsedItem.spec && !lines[0].spec) lines[0].spec = parsedItem.spec;
    if (cleanRecipient && !lines[0].recipient) lines[0].recipient = cleanRecipient;
    if (f.refSettle && !lines[0].settlementReferenceCent) lines[0].settlementReferenceCent = cent(f.refSettle);
  }

  const hasZeroLine = lines.some((l) => l.costCent === 0) || /(?:^|[^\d.])0(?:\.0{1,2})?\s*元/.test(body);
  const allLinesComplete = lines.length >= 1 &&
    lines.every((l) => l.item && l.item.length >= 2 && l.quantity && l.unit && l.costCent !== null && l.costCent > 0);
  const hasUnassigned = unassigned.length > 0;

  const cost = cent(f.cost);
  // 有第三方代付时，只采信原话中明确归属本单位的本单付款金额。
  const ownPayment = /(?:^|[，,。；;、])\s*(?:(?:本单位|本公司|我方|我们|我)\s*(?:本次|本单)?\s*(?:已付|实付|先付|付了|支付了?|付款)|(?:本次|本单)实付)\s*(\d+(?:\.\d{1,2})?)\s*元/.exec(normalized);
  const paidText = normalized.includes('代付') ? ownPayment?.[1]
    : f.prepayApply?.amount && !normalized.match(DOC_PAYMENT_RE) ? null : f.amount;
  const paid = cent(paidText);
  const singleLine = lines.length === 1 ? lines[0] : null;
  const qty = singleLine ? singleLine.quantity : value(parsedItem.qty);
  const unit = singleLine ? singleLine.unit : value(parsedItem.unit);
  const name = singleLine ? singleLine.item : (ambiguousBare ? ambiguousBare[1] : cleanItem(value(parsedItem.item_name)));

  let computedCostCent = null;
  if (yiKuaiAmbiguous || hasUnassigned || hasZeroLine || scanned.lineConflict) {
    computedCostCent = null;
  } else if (isMulti) {
    computedCostCent = allLinesComplete ? lines.reduce((s, l) => s + l.costCent, 0) : null;
  } else if (singleLine) {
    computedCostCent = singleLine.costCent;
  } else if (ambiguousBare) {
    computedCostCent = null;
  } else {
    computedCostCent = f.costSource === 'text' ? cost : null;
  }

  const project = f.projectUnknown || f.projectAmbiguous || f.projectName || f.projectId;
  let question = null;
  if (project && (!f.projectId || Number(f.projectId) !== Number(projectId))) {
    question = { field: 'projectId', text: '原话指定了哪个实际入账项目？请选择已授权项目。' };
  } else if (yiKuaiAmbiguous) {
    question = { field: 'items', reason: 'ambiguous', text: '“一块”可能是数量（1块）也可能是金额（1元），请核对并补全数量或成本。' };
  } else if (hasZeroLine) {
    question = { field: 'items', text: '检测到 0 元金额，请核对明细并显式确认零成本结算/备忘行。',
      ...(!isMulti && !hasUnassigned && singleLine?.costCent === 0 ? { reason: 'zeroMemo' } : {}) };
  } else if (scanned.lineConflict) {
    question = {
      field: 'costCent',
      text: `总成本与数量乘单价不一致，请核对 ${money(scanned.lineConflict.statedCent)} 与 ${money(scanned.lineConflict.computedCent)} 元。`,
    };
  } else if (lines.length === 0 && ambiguousBare && (!cost || cost === paid)) {
    question = { field: 'costCent', text: `${ambiguousBare[2]} 元是本笔采购的总成本吗？请核对后填写成本。` };
  } else if (hasUnassigned) {
    question = { field: 'items', text: `存在未归属的数量或金额片段（${unassigned.join('、')}），请逐项补齐并核对。` };
  } else if (isMulti) {
    question = {
      field: 'items',
      text: !allLinesComplete
        ? '有采购明细缺少明确金额或数量；请逐项补齐并核对。'
        : '请逐项核对多笔采购的品名、数量、单位和金额，确认全部明细后才能生成草稿。',
    };
  } else if (ambiguousBare && (!cost || cost === paid)) {
    question = { field: 'costCent', text: `${ambiguousBare[2]} 元是本笔采购的总成本吗？请核对后填写成本。` };
  } else if (f.costConflict && singleLine?.buyUnitMilli == null) {
    question = { field: 'costCent', text: `总成本与数量乘单价不一致，请核对 ${f.costConflict.stated} 与 ${f.costConflict.computed} 元。` };
  } else if (!name) {
    question = { field: 'item', text: '这笔采购的品名是什么？' };
  } else if (!qty || !unit) {
    question = { field: 'quantity', text: '采购数量和单位是多少？' };
  } else if (computedCostCent === null) {
    question = { field: 'costCent', text: '本笔采购的总成本是多少？' };
  } else if (f.extraPayments?.some((e) => e.repayOld && !e.linkTargetEventId)) {
    question = { field: 'oldDebt.targetEventId', text: '另还的旧欠抵哪张原单？请在草稿中选择业务号。' };
  }

  return refineRecordCandidate({
    sourceText: raw,
    normalizedText: normalized,
    unassigned,
    question,
    priceConflicts: scanned.priceConflicts || [],
    candidate: {
      projectId: Number(projectId) || null,
      businessDate: value(f.businessDate || f.businessDateHint),
      item: isMulti ? lines[0].item : name,
      spec: isMulti ? (lines[0].spec ?? null) : (singleLine?.spec ?? value(parsedItem.spec)),
      quantity: isMulti ? lines[0].quantity : qty,
      unit: isMulti ? lines[0].unit : unit,
      buyUnitCent: isMulti ? (lines[0].buyUnitCent ?? null) : (singleLine ? singleLine.buyUnitCent : (f.costConflict ? null : cent(parsedItem.buy_unit))),
      ...(lines[0]?.buyUnitMilli != null ? { buyUnitMilli: lines[0].buyUnitMilli } : {}),
      costCent: computedCostCent,
      paidCent: paid,
      supplier,
      recipient: isMulti ? null : cleanRecipient,
      workPart: value(parsedItem.location),
      ...(parsedItem.settle_unit && /^\d+(?:\.\d{1,4})?$/.test(parsedItem.settle_unit)
        ? { settleUnitMilli: units4(parsedItem.settle_unit) } : {}),
      settlementReferenceCent: lumpSettleCent ?? (isMulti ? null : cent(f.refSettle)),
      accountId: null,
      oldDebt: f.extraPayments?.find((e) => e.repayOld)
        ? {
            amountCent: cent(f.extraPayments.find((e) => e.repayOld).amount),
            targetEventId: null,
            payee: value(f.extraPayments.find((e) => e.repayOld).payee),
          }
        : null,
      prepay: f.prepayApply?.amount
        ? { amountCent: cent(f.prepayApply.amount), sourceCashLineId: null }
        : null,
      ...(isMulti ? { items: lines } : {}),
    },
    evidence: {
      item: mark('item', name),
      cost: mark('cost', f.cost),
      paid: mark('paid', paidText),
    },
  }, raw);
}

export function refineRecordCandidate(result, text) {
  const candidate = result.candidate;
  const lines = candidate.items || [candidate];
  const bundle = /打包(?!箱)|一批|含运费|(?<!结算)一口价(?!结算)/u.test(text)
    || (lines.length > 1 && /合计/u.test(text) && lines.some((entry) => entry.costCent == null))
    || (result.bundled && !/一口价结算/u.test(text));
  const explicitTotal = /(?:(?<!结算)一口价(?!结算)|打包(?:价)?|采购合计|总价|合计)\s*(\d+(?:\.\d{1,2})?)\s*元/u.exec(text);
  if (bundle && (explicitTotal || (lines.length === 1 && candidate.costCent != null)) && !result.priceConflicts?.length) {
    const costCent = explicitTotal ? cent(explicitTotal[1]) : candidate.costCent;
    if (costCent != null) {
      const { items, ...doc } = candidate;
      return { ...result, bundled: true, unassigned: [], question: costCent === 0 ? result.question : null,
        candidate: { ...doc, item: items ? items.map((entry) => entry.item).filter(Boolean).join('、').slice(0, 100) : doc.item,
          quantity: '1', unit: '批', buyUnitCent: null, buyUnitMilli: null, settleUnitMilli: null,
          ...(items ? { mergeSourceLines: true } : {}), costCent } };
    }
  }
  let inferredPrice = false;
  if (!bundle && lines.length === 1 && candidate.buyUnitCent == null && candidate.buyUnitMilli == null
    && candidate.costCent > 0 && candidate.unit !== '人' && /^\d+(?:\.\d{1,2})?$/.test(candidate.quantity || '')) {
    try {
      const quantity = BigInt(units(candidate.quantity));
      const inferred = (BigInt(candidate.costCent) * 10000n + quantity / 2n) / quantity;
      if (inferred > 0n && inferred <= BigInt(Number.MAX_SAFE_INTEGER)
        && lineCostMilli(Number(quantity), Number(inferred)) === candidate.costCent) {
        candidate.buyUnitMilli = Number(inferred);
        inferredPrice = true;
      }
    } catch {}
  }
  if (result.question) return { ...result, inferredPrice };
  const question = result.unassigned?.length ? { field: 'items', text: '存在未归属的原话片段，请核对明细。' }
    : lines.some((entry) => entry.costCent === 0 || entry.settlementReferenceCent === 0) ? { field: 'items', reason: 'zeroMemo', text: '请显式确认零成本结算或备忘行。' }
    : result.priceConflicts?.length ? { field: 'costCent', text: '数量乘进货单价与原话总价不一致，请选择。' }
    : lines.some((entry) => !entry.item) ? { field: 'item', text: '这笔单据的品名是什么？' }
    : lines.some((entry) => !entry.quantity || !entry.unit) ? { field: 'quantity', text: '数量和单位是多少？' }
    : lines.some((entry) => entry.costCent == null) ? { field: 'costCent', text: '总成本是多少？' }
    : null;
  return { ...result, inferredPrice, question };
}
