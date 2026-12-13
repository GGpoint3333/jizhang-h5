// Controlled L1 proposals. Row IDs are independent expectations, never sent to queryText.
const span = (a,b) => Array.from({ length: b-a+1 }, (_,i) => a+i);
const materials = '小料', other = '项目部其他', misc = '其他杂费', water = '防水费用', aux = '防水辅助材料';
const small = span(1,9), ads = span(10,17), labor = span(19,27), machines = span(28,36);
const fees = [37,38,39,41,42,44,90], tools = span(73,81), waterproof = span(55,63);
const accessories = [64,65,66,67,68,69,71,72];
const costs = [...small,...ads,...labor,...machines,...fees,...span(46,54),...waterproof,...accessories,...tools];
const agg = (category, ids, total, extra = {}) => ({ route:'aggregate', filters:{ category }, ids, total, ...extra });
const lines = (filters, ids, extra = {}) => ({ route:'items', filters, ids, ...extra });
const names = (itemNames, ids, extra) => lines({ itemNames }, ids, extra);
const one = (name, id) => names([name],[id]);
const cash = { route:'cashSummary', metric:'netCash', basis:'cash' };
const due = (itemKeyword, ids) => lines({ docKind:'counterparty_out', itemKeyword }, ids);
const deposit = due('招标保证金',[87,88,89]);
const prepay = lines({ docKind:'prepay', itemKeyword:'铁艺大门' },[18]);
const check = { route:'reconcile', filters:{ category:materials }, metric:'reconcileDiff' };
const clar = { route:'clarify' };
const day = (category,date) => ({ route:'items', filters:{ category }, empty:date });
const income = lines({ docKind:'income' },span(82,86));
const rank = (category, groupBy, limit) => ({ route:'rank', filters:{ category }, groupBy, limit,
  metric:'totalCost', sort: { by:'amount', order:'desc' } });
const adsTotal = agg('广告',ads,[221678,402375]);
const steel = names(['钢筋网片'],[6,7]);
const ppr = names(['25ppr弯头'],[4,5],{metric:'buyUnit'});
const recipient = { category:materials,recipient:'班组长-己' };
const laborTotal = agg('人工',labor,[54000,412000]);
const machineTotal = agg('机械',machines,[968000,968000]);
const miscTotal = agg(misc,fees,[2969500,0]);
const toolTotal = agg('工具',tools,[148400,0]);
const auxTotal = agg(aux,accessories,[498550,498550]);
const half = lines({category:'机械'},[35,36]);
const waterproofTotal = agg(water,waterproof,[4029000,4029000]);
const rankCategories = rank(null,'category',3);

export const blindCases = [
  agg(null,costs,[11640078,8300325]), rankCategories,
  agg(materials,[1],[101000,136000]), agg(materials,[2,3],[6500,12500]), agg(materials,[4,5,6,7,8,9],[658250,1071900]),
  agg('人工',[22,23],[0,130000]), agg('机械',[29,30,32,33],[544000,544000]), half, machineTotal,
  miscTotal, auxTotal, toolTotal, steel, ppr, one('围挡',10), one('拆除围挡',17),
  cash, cash, cash, cash, deposit, prepay, check,
  { route:'items', filters:{ itemKeyword:'钢筋' }, empty:'2026-03-01' }, day('人工','2026-10-20'),
  { ...agg(materials,small), denied:true }, { ...cash, denied:true }, { ...ppr, denied:true },
  lines(recipient,[2,3,4,5],{metric:'quantity'}), { ...waterproofTotal, missing:true },
];

// Each block corresponds to ten questions in sheet 13. Currency literals are cents.
export const workbookCases = [
  rank(materials,'none',1), agg(materials,small,[765750,1220400]), steel, one('铸铁地沟盖板',9),
  names(['接线铝管'],[2,3]), lines({category:materials,zeroSettlement:true},[8]),
  agg(materials,[2,3,4,5],[6750,13400],{ filters:recipient }), clar, ppr, check,

  adsTotal, one('彩旗',16), { ...adsTotal, groupBy:'recipient' }, one('主楼复工条幅（含人工）',12),
  lines({category:'广告'},ads), one('拆除围挡',17), prepay, one('围挡',10),
  names(['门牌','黑胶车贴'],[14,15]), prepay,

  laborTotal, lines({category:'人工'},labor), names(['男工','女工'],[19,20]), day('人工','2026-10-20'),
  { ...laborTotal, groupBy:'date' }, { ...laborTotal, groupBy:'recipient' }, one('冲洗地面',21),
  ...Array.from({length:3},()=>names(['地库排水'],span(22,27))),

  machineTotal, lines({category:'机械'},machines), day('机械','2026-08-10'), names(['小松60'],[28,29,30,31,34,35]),
  names(['小松60锤'],[32,33,36]), lines({category:'机械'},machines), clar,
  names(['小松60','小松60锤'],machines), lines({category:'机械',qtyHundredth:50},[35,36]),
  names(['小松60锤','60小挖带锤'],[32,33,36,50]),

  miscTotal, names(['采暖费','房屋中介费'],[41,42]), one('一年房租',39), one('车辆4加油',38),
  { ...miscTotal, groupBy:'spec' }, lines({category:misc},fees), cash, due('押金',[40,70]), one('茶具三套',44),
  due('履约保证金',[45]),

  agg(other,span(46,54),[1985200,770000]), one('入库单',48), one('水洗米石',52), one('打包箱',46),
  one('打包箱窗扇',47), one('打井',51), lines({category:other,zeroSettlement:true},[46,49,54]),
  one('修打包箱人工',49), one('60小挖带锤',50), lines({itemKeyword:'洗车平台'},[54]),

  waterproofTotal, one('水性渗透结晶防水涂料',57), one('非固化橡胶沥青防水涂料',56),
  one('防水工人工资',60), lines({itemKeyword:'丙烷'},[63]), lines({category:water},waterproof),
  agg(null,[55,58],[2296000,2296000],{filters:{itemKeyword:'SBS 防水卷材'}}),
  ...Array.from({length:3},()=>lines({category:water},waterproof)),

  auxTotal, one('钢丝轮',72), names(['土工布','无纺布'],[64,65]), one('蓄排水板',66), one('镀锌压条',68),
  one('抹面砂浆',69), one('铺设土工布蓄水板人工',67), lines({itemKeyword:'热得快'},[71]),
  due('气瓶押金',[70]), lines({category:aux},accessories),

  toolTotal, lines({itemKeyword:'篷布'},[81]), lines({itemKeyword:'床头柜'},[77]), lines({itemKeyword:'灯泡'},[78]),
  lines({itemKeyword:'扫把'},[79]), lines({itemKeyword:'铁锹'},[80]), lines({category:'工具'},tools),
  lines({itemKeyword:'床+垫'},[76]), one('电饭煲',75),
  agg(null,[...fees,...tools],[3117900,0],{filters:{categories:['工具',misc]}}),

  income,cash,deposit,lines({itemKeyword:'竞标报名费'},[90]),cash,income,lines({docKind:'income'},[86]),
  deposit,due('履约保证金',[45]),income,
];
