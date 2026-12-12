import { inflateRawSync } from 'node:zlib';
import ExcelJS from 'exceljs';

export const MAX_IMPORT_FILE = 10 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 5000;
const MAX_EXPANDED = 48 * 1024 * 1024;
const MAX_ENTRIES = 512;

export const importHeaders = {
  日期: 'businessDate', 记账大类: 'categoryName', 品名: 'item', 规格: 'spec',
  单位: 'unit', 数量: 'quantity', 进货单价: 'buyUnit', 成本: 'cost',
  结算参考总额: 'settlementReference', 供应商: 'supplier', 签收人: 'recipient',
  作业部位: 'workPart', '班次/备注': 'shiftNote',
};
const aliases = {
  业务日期: 'businessDate', 大类: 'categoryName', 类别: 'categoryName', 材料名称: 'item',
  单价: 'buyUnit', 成本金额: 'cost', 金额: 'cost', 行成本: 'cost', 结算金额: 'settlementReference',
  部位: 'workPart', 备注: 'shiftNote',
};

function reject(code = 'IMPORT_INVALID_FILE') {
  throw Object.assign(new Error(code), { code });
}

// ExcelJS 展开 XML 前先验证 ZIP 成员的实际解压体积，防止小文件耗尽内存。
function inspectArchive(b) {
  let end = b.length - 22;
  const first = Math.max(0, end - 65535);
  while (end >= first && (b.readUInt32LE(end) !== 0x06054b50 || end + 22 + b.readUInt16LE(end + 20) !== b.length)) end--;
  if (end < first || b.readUInt32LE(end + 4) !== 0) reject();
  const count = b.readUInt16LE(end + 10);
  const start = b.readUInt32LE(end + 16);
  if (!count || count > MAX_ENTRIES || b.readUInt16LE(end + 8) !== count || start + b.readUInt32LE(end + 12) !== end) reject();
  let offset = start;
  let expanded = 0;
  const names = new Set();
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || b.readUInt32LE(offset) !== 0x02014b50) reject();
    const flags = b.readUInt16LE(offset + 8);
    const method = b.readUInt16LE(offset + 10);
    const packed = b.readUInt32LE(offset + 20);
    const size = b.readUInt32LE(offset + 24);
    const nameSize = b.readUInt16LE(offset + 28);
    const local = b.readUInt32LE(offset + 42);
    const next = offset + 46 + nameSize + b.readUInt16LE(offset + 30) + b.readUInt16LE(offset + 32);
    if (next > end || !nameSize || flags & 1 || ![0, 8].includes(method)
      || local + 30 > start || b.readUInt32LE(local) !== 0x04034b50
      || b.readUInt16LE(local + 6) !== flags || b.readUInt16LE(local + 8) !== method
      || b.readUInt16LE(local + 26) !== nameSize) reject();
    const filename = b.subarray(offset + 46, offset + 46 + nameSize);
    const name = filename.toString('utf8');
    if (!filename.equals(b.subarray(local + 30, local + 30 + nameSize)) || names.has(name)
      || /^[/\\]|(^|\/)\.\.(\/|$)|[\\\x00]|vbaProject\.bin|(?:^|\/)externalLinks\//i.test(name)) reject();
    names.add(name);
    const data = local + 30 + nameSize + b.readUInt16LE(local + 28);
    if (data + packed > start || expanded + size > MAX_EXPANDED) reject('IMPORT_FILE_LIMIT');
    if (method === 0) {
      if (size !== packed) reject();
    } else {
      if (inflateRawSync(b.subarray(data, data + packed), { maxOutputLength: Math.max(1, size) }).length !== size) reject();
    }
    expanded += size;
    offset = next;
  }
  if (offset !== end || !names.has('[Content_Types].xml') || !names.has('xl/workbook.xml')) reject();
}

function cellValue(cell, key, date1904) {
  const v = cell.value;
  if (v == null) return null;
  if (v instanceof Date) return key === 'businessDate' && Number.isFinite(v.getTime()) ? v.toISOString().slice(0, 10) : '<非预期日期>';
  if (typeof v === 'number') {
    if (key !== 'businessDate') return v;
    if (!Number.isInteger(v) || v <= 60 || v > 2957000) return '<非法日期>';
    return new Date(Date.UTC(1899, 11, 30) + (v + (date1904 ? 1462 : 0)) * 86400000).toISOString().slice(0, 10);
  }
  if (typeof v === 'string') return v.trim().slice(0, 1001);
  // Excel 富文本是静态文字，公式、外链和错误单元格一律要求人工修正。
  if (Array.isArray(v.richText)) return v.richText.map(({ text }) => text).join('').trim().slice(0, 1001);
  return { invalidCell: true };
}

export async function parseImportWorkbook(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) reject();
  if (buffer.length > MAX_IMPORT_FILE) reject('IMPORT_FILE_LIMIT');
  const workbook = new ExcelJS.Workbook();
  try {
    inspectArchive(buffer);
    await workbook.xlsx.load(buffer);
  } catch (error) {
    reject(error.code?.startsWith('IMPORT_') ? error.code : 'IMPORT_INVALID_FILE');
  }
  // 每个批次接受一个有数据的工作表，避免调用方误以为其它工作表也入账。
  const populated = workbook.worksheets.filter((sheet) => sheet.actualRowCount > 0);
  if (populated.length !== 1) reject('IMPORT_LAYOUT');
  const [sheet] = populated;
  if (sheet.rowCount > MAX_IMPORT_ROWS + 1 || sheet.columnCount > 64) reject('IMPORT_FILE_LIMIT');

  const columns = new Map();
  sheet.getRow(1).eachCell((cell, col) => {
    const header = cell.text.trim().replace(/[（(]元[）)]$/u, '');
    const key = Object.hasOwn(importHeaders, header) ? importHeaders[header] : Object.hasOwn(aliases, header) ? aliases[header] : null;
    if (!key || columns.has(key)) reject('IMPORT_LAYOUT');
    columns.set(key, col);
  });
  if (!['businessDate', 'categoryName', 'item', 'unit', 'quantity', 'cost'].every((key) => columns.has(key))) reject('IMPORT_LAYOUT');
  const rows = [];
  const knownColumns = new Set(columns.values());
  sheet.eachRow((row, rowNo) => {
    if (rowNo === 1) return;
    let extra = false;
    row.eachCell((_, col) => { if (!knownColumns.has(col)) extra = true; });
    const raw = Object.fromEntries([...columns].map(([k, col]) => [k, cellValue(row.getCell(col), k, workbook.properties.date1904)]));
    if (extra) raw.extraCells = true;
    if (extra || Object.values(raw).some((value) => value != null && value !== '')) rows.push({ rowNo, raw });
  });
  if (!rows.length) reject('IMPORT_LAYOUT');
  return rows;
}
