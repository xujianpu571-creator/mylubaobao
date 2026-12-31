import { basename, extname } from 'node:path';
import { studentImportLimits as limits, type StudentImportSheet } from '../../../contracts/students.ts';
import { SpreadsheetError } from './spreadsheet-xml.ts';
import { readWorkbook, type SourceSheet } from './xlsx.ts';

export { SpreadsheetError } from './spreadsheet-xml.ts';

function readDelimited(name: string, bytes: Buffer, separator: string): SourceSheet {
  if (bytes.length > limits.decodedBytes) throw new SpreadsheetError('表格内容超过可解析大小上限。');
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new SpreadsheetError('请将 CSV 或 TSV 另存为 UTF-8 编码。');
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(content)) {
    throw new SpreadsheetError('表格中含有不支持的控制字符。');
  }

  const rows: SourceSheet['rows'] = [];
  let values: string[] = [];
  let value = '';
  let state: 'start' | 'unquoted' | 'quoted' | 'closed' = 'start';
  let line = 1;
  let rowLine = 1;
  let cells = 0;
  const malformed = () => new SpreadsheetError(`第 ${line} 行的引号格式无效。`);
  function addCell() {
    if (values.length >= limits.columnsPerSheet) throw new SpreadsheetError(`第 ${rowLine} 行的列数超过上限。`);
    if (++cells > limits.cells) throw new SpreadsheetError('表格单元格数量超过上限。');
    values.push(value);
    value = '';
    state = 'start';
  }
  function addRow() {
    addCell();
    if (rows.length > limits.rowsPerSheet) throw new SpreadsheetError('工作表数据行数超过上限。');
    rows.push({ number: rowLine, values });
    values = [];
  }

  for (let i = 0; i < content.length; i++) {
    const char = content[i];
    const newline = char === '\r' || char === '\n';
    const crlf = char === '\r' && content[i + 1] === '\n';
    if (state === 'quoted') {
      if (char === '"') {
        if (content[i + 1] === '"') {
          value += '"';
          i++;
        } else {
          state = 'closed';
        }
      } else {
        value += crlf ? '\r\n' : char;
        if (crlf) i++;
        if (newline) line++;
      }
    } else if (newline) {
      addRow();
      if (crlf) i++;
      rowLine = ++line;
    } else if (char === separator) {
      addCell();
    } else if (state === 'start' && char === '"') {
      state = 'quoted';
    } else {
      if (state === 'closed' || char === '"') throw malformed();
      value += char;
      state = 'unquoted';
    }
    if (value.length > limits.cellLength) throw new SpreadsheetError(`第 ${rowLine} 行的单元格文字超过上限。`);
  }
  if (state === 'quoted') throw malformed();
  if (values.length || state !== 'start') addRow();
  return { name, rows };
}

function columnLetter(index: number): string {
  const prefix = index >= 26 ? columnLetter(Math.floor(index / 26) - 1) : '';
  return prefix + String.fromCharCode(65 + index % 26);
}

function labelWithSuffix(label: string, number: number) {
  const suffix = ` (${number})`;
  return label.slice(0, limits.headerLength - suffix.length).replace(/[\ud800-\udbff]$/, '') + suffix;
}

function sheetPreview(source: SourceSheet, index: number): StudentImportSheet {
  const id = `sheet-${index + 1}`;
  const headerIndex = source.rows.findIndex((row) => row.values.some((value) => value.trim() !== ''));
  if (headerIndex < 0) return { id, name: source.name, columns: [], rows: [] };

  const header = source.rows[headerIndex].values.map((value) => value.trim());
  if (header.some((label) => label.length > limits.headerLength)) throw new SpreadsheetError('表头文字超过长度上限。');
  const rows = source.rows.slice(headerIndex + 1).filter((row) => row.values.some((value) => value.trim() !== ''));
  const width = Math.max(header.length, ...rows.map(({ values }) => values.length));
  const reserved = new Set(header.filter(Boolean));
  const used = new Set<string>();
  const columns = Array.from({ length: width }, (_, column) => {
    const original = header[column];
    const base = original || `列 ${columnLetter(column)}`;
    let label = base;
    let number = 2;
    while (used.has(label) || (label !== original && reserved.has(label))) {
      label = labelWithSuffix(base, number++);
    }
    used.add(label);
    return { id: `column-${column + 1}`, label };
  });
  return { id, name: source.name, columns, rows };
}

export function parseStudentSpreadsheet(fileName: string, bytes: Buffer): StudentImportSheet[] {
  if (!bytes.length) throw new SpreadsheetError('请选择有内容的表格文件。');
  if (bytes.length > limits.fileBytes) throw new SpreadsheetError('表格文件不能超过 10 MB。');

  const extension = extname(fileName).toLowerCase();
  let source: SourceSheet[];
  if (extension === '.xlsx') {
    source = readWorkbook(bytes);
  } else if (extension === '.csv' || extension === '.tsv') {
    source = [readDelimited(basename(fileName, extname(fileName)), bytes, extension === '.csv' ? ',' : '\t')];
  } else {
    throw new SpreadsheetError('请选择 CSV、TSV 或 XLSX 文件。');
  }

  const sheets = source.map(sheetPreview);
  if (!sheets.some(({ columns }) => columns.length)) throw new SpreadsheetError('表格中没有可预览的表头。');

  let cells = 0;
  let decodedBytes = 0;
  for (const sheet of sheets) {
    cells += (sheet.rows.length + 1) * sheet.columns.length;
    if (cells > limits.cells) throw new SpreadsheetError('表格单元格数量超过上限。');
    decodedBytes += sheet.columns.reduce((sum, column) => sum + Buffer.byteLength(column.label), 0);
    if (decodedBytes > limits.decodedBytes) throw new SpreadsheetError('表格预览内容超过大小上限。');
    for (const row of sheet.rows) {
      // XLSX 空单元格不会写入 values，数组是稀疏的；先补齐成等宽密排再统计字节，
      // 否则 for...of 会取到 undefined 让 byteLength 抛错（接口变成 500）。
      const values = Array.from({ length: sheet.columns.length }, (_, column) => row.values[column] ?? '');
      row.values = values;
      for (const value of values) {
        decodedBytes += Buffer.byteLength(value);
        if (decodedBytes > limits.decodedBytes) throw new SpreadsheetError('表格预览内容超过大小上限。');
      }
    }
  }
  return sheets;
}
