import nzh from 'nzh';

export const UNITS = '平方米|平方|台班|立方|把|本|批|车|扇|天|次|罐|工日|公斤|千克|方|袋|包|组|支|张|只|个|套|桶|卷|米|平|件|台|班|吨|根|条|块|盒|箱|人|对|副|双|顶';
const ENG_SPEC = '[A-Za-zΦφ]{1,8}(?:[.-][A-Za-z]{1,8})*-?\\d+(?:[.*×xX/+-]\\d+)*[A-Za-z]{0,2}';
const DIM_SPEC = '\\d+(?:[*×xX/]\\d+){1,3}';
const TAIL_MODEL_SPEC = `(?<=[\\u4e00-\\u9fa5])\\d+(?=(?:\\s+\\d+(?:\\.\\d{1,2})?|\\s*[一二两俩三四五六七八九十百千万]+)\\s*(?:${UNITS}))`;

export const SPEC_GUARD = new RegExp(
  `(?:[一二三四五六七八九十两]+相[一二三四五六七八九十两]*[线针]|[三四五]孔|[一二三]进[三二]出|${ENG_SPEC}|${DIM_SPEC}|${TAIL_MODEL_SPEC}|P[VC][A-Z]?|\\d+分(?=[管阀弯头丝口]|$))`,
  'g'
);
const ITEM_SPEC_RE = new RegExp(
  `(?:${ENG_SPEC}|${DIM_SPEC}|${TAIL_MODEL_SPEC}|P[VC][A-Z]?|\\d+分(?=[管阀弯头丝口]|$))`,
  'g'
);

export function stripSpecTokens(text) {
  const specs = [];
  const stripped = String(text || '').replace(ITEM_SPEC_RE, (m) => {
    specs.push(m);
    return ' '.repeat(m.length);
  });
  return { stripped, specs };
}
const CN_SIMPLE = /^[零〇一二两俩三四五六七八九十百千万]+$/;
const CN_FORMAL = /^[零壹贰叁肆伍陆柒捌玖拾佰仟万]+$/;
const CN_DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 俩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_UNIT_VAL = { 十: 10, 百: 100, 千: 1000, 万: 10000 };
const BOUNDARY_PREV = /[0-9A-Za-z.*×xXΦφ/-]/;

/**
 * M03 数词规范化（RG11）：
 * 1. 先将 "两"/"俩" 映射为 "二"，避免 nzh@1.0.14 对 "两" / "两百" 静默返回 0。
 * 2. 处理口语尾位省略（如 "一百二" -> 120、"两百五" -> 250、"一万二" -> 12000）。
 * 3. 当 nzh 返回 0 但原文不是 "零"/"〇" 时，拒绝返回 0，判为 AMBIGUOUS。
 */
export function decodeCnNumeralStrict(raw) {
  const s0 = String(raw || '').trim();
  if (!s0) return { ok: false, code: 'AMBIGUOUS' };
  if (/^\d+$/.test(s0)) return { ok: true, value: Number(s0) };
  if (s0 === '零' || s0 === '〇') return { ok: true, value: 0 };

  if (CN_FORMAL.test(s0)) {
    const val = nzh.cn.decodeB(s0);
    if (!Number.isSafeInteger(val) || val <= 0 || nzh.cn.encodeB(val) !== s0) {
      return { ok: false, code: 'AMBIGUOUS' };
    }
    return { ok: true, value: val };
  }

  if (!CN_SIMPLE.test(s0)) return { ok: false, code: 'AMBIGUOUS' };

  // 先处理 "两"/"俩" -> "二"（RG11）
  const normalized = s0.replace(/[两俩]/g, '二').replace(/〇/g, '零');
  if (normalized === '零') return { ok: true, value: 0 };

  // 口语尾位省略：如 一百二 -> 120, 二千五 -> 2500, 一万二 -> 12000
  const tailMatch = /^(.+?)([百千万])([一二三四五六七八九])$/.exec(normalized);
  if (tailMatch) {
    const headRes = decodeCnNumeralStrict(tailMatch[1] + tailMatch[2]);
    const tailDigit = CN_DIGITS[tailMatch[3]];
    const unitVal = CN_UNIT_VAL[tailMatch[2]];
    if (headRes.ok && tailDigit && unitVal >= 100) {
      return { ok: true, value: headRes.value + tailDigit * (unitVal / 10) };
    }
  }

  const decoded = nzh.cn.decodeS(normalized);
  if (!Number.isSafeInteger(decoded) || decoded <= 0) {
    return { ok: false, code: 'AMBIGUOUS' };
  }
  return { ok: true, value: decoded };
}

export function normalizeCnNumeral(raw) {
  const res = decodeCnNumeralStrict(raw);
  if (!res.ok) {
    const e = new Error('AMBIGUOUS');
    e.code = 'AMBIGUOUS';
    throw e;
  }
  return res.value;
}

/**
 * M03 文本规范化（Q-D14）：
 * - 屏蔽规格型号（如 三相四线、ZR-BV2.5、HRB400、M12）
 * - 识别 "一块" 歧义：紧跟 "钱" 或句末/无后续品名+金额语境时标记 yiKuaiAmbiguous=true
 * - 物料语境下把中文数词转为阿拉伯数字（如 两卷->2卷，电表一块65元->电表1块65元），并与前序型号数字隔开空格
 */
export function normalizeMaterialText(text) {
  let s = String(text || '').replace(/([\d一二两俩三四五六七八九十半])\s*个\s*(?=台班)/gu, '$1');
  const guarded = [];
  s = s.replace(SPEC_GUARD, (m) => {
    guarded.push(m);
    return `\u0001${guarded.length - 1}\u0001`;
  });

  // 财务大写金额：仅在紧邻 "元" 时替换
  s = s.replace(/[零壹贰叁肆伍陆柒捌玖拾佰仟万]+(?=元)/g, (seg, off, whole) => {
    if (/[一二两俩三四五六七八九十百千万\d]/.test(whole[off - 1] || '')) return seg;
    const res = decodeCnNumeralStrict(seg);
    if (!res.ok) return seg;
    const sep = off > 0 && BOUNDARY_PREV.test(whole[off - 1]) ? ' ' : '';
    return `${sep}${res.value}`;
  });

  // Q-D14: 检测 "一块" 歧义
  let yiKuaiAmbiguous = false;
  if (/一块钱/.test(s)) {
    yiKuaiAmbiguous = true;
  }
  // 句末或标点/付款词前的裸 "一块"（如 "电表一块" / "买电表一块，先付..." / "花了一块"）
  if (/(?:^|[\u4e00-\u9fa5A-Za-z0-9\u0001])一块(?=[，,。；;\s]*(?:$|先付|已付|付了|再付|另|钱))/.test(s)) {
    yiKuaiAmbiguous = true;
  }

  // 口语金额 "两块五" / "三块二"（不带后续量词/的） -> 2.5元
  s = s.replace(
    new RegExp(`[零一二两俩三四五六七八九十百千万]+\\s*块\\s*[零一二三四五六七八九](?!\\s*(?:的|[\\d]|${UNITS}))`, 'g'),
    (whole, off, orig) => {
      const [headStr, tailStr] = whole.split('块');
      const head = decodeCnNumeralStrict(headStr.trim());
      const tail = CN_DIGITS[tailStr.trim()];
      if (!head.ok || tail == null) return whole;
      const sep = off > 0 && BOUNDARY_PREV.test(orig[off - 1]) ? ' ' : '';
      return `${sep}${head.value + tail / 10}元`;
    }
  );

  // "一块" 歧义未命中时，在明确物料量词位置转换为 "1块"：
  // 1) "一块" 后紧跟非 "钱/的" 的汉字品名且句内有金额（如 "一块电表65元"、"一块水表88元"）
  // 2) "品名+一块+数字+元"（如 "电表一块65元"）
  if (!yiKuaiAmbiguous) {
    s = s.replace(/一块(?=[0-9]+(?:\.[0-9]{1,2})?\s*(?:共|合计|总价|计)?\s*元?|[\u4e00-\u9fa5]{2,})/g, (m, off, whole) => {
      const after = whole.slice(off + 2);
      if (/^(?:钱|的)/.test(after)) {
        yiKuaiAmbiguous = true;
        return m;
      }
      const sep = off > 0 && BOUNDARY_PREV.test(whole[off - 1]) ? ' ' : '';
      return `${sep}1块`;
    });
  }

  // 其它中文数词 + 单位（排除 块，避免误改上面已判定的 一块，但允许 两块/三块 + 单位或品名或金额）
  s = s.replace(/半\s*(台班|个)(?![\d.])/g, ' 0.5$1');
  const NON_KUAI_UNITS = UNITS.replace('块|', '');
  s = s.replace(
    new RegExp(`([一二两俩三四五六七八九十百千万]+)\\s*(${NON_KUAI_UNITS}|元)`, 'g'),
    (whole, numStr, unit, off, orig) => {
      const res = decodeCnNumeralStrict(numStr);
      if (!res.ok) return whole;
      const sep = off > 0 && BOUNDARY_PREV.test(orig[off - 1]) ? ' ' : '';
      return `${sep}${res.value}${unit}`;
    }
  );
  s = s.replace(/([二两俩三四五六七八九十百千万]+)\s*(块)/g, (whole, numStr, unit, off, orig) => {
    const res = decodeCnNumeralStrict(numStr);
    if (!res.ok) return whole;
    const sep = off > 0 && BOUNDARY_PREV.test(orig[off - 1]) ? ' ' : '';
    return `${sep}${res.value}${unit}`;
  });

  // 还原规格占位：若规格以数字/字母/点结尾且后紧跟数字，插入空格防止粘连
  s = s.replace(/\u0001(\d+)\u0001/g, (m, idx, offset, whole) => {
    const spec = guarded[Number(idx)];
    const nextCh = whole[offset + m.length] || '';
    return /[0-9A-Za-z.]$/.test(spec) && /^\d/.test(nextCh) ? `${spec} ` : spec;
  });

  return { normalized: s, yiKuaiAmbiguous };
}
