import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import { parseStudentSpreadsheet, SpreadsheetError } from './student-spreadsheet.ts';

test('CSV preserves BOM, quotes, line endings, spaces, zeroes and duplicate headers', () => {
  const data = '\uFEFF\r\n姓名,姓名,姓名 (2),,编号,备注\r\n甲,乙,丙,,"00042"," 前缀,""引用""\r\n第二行 "\r\n,,,,,\r\n丁,,,,00005,\r\n';
  const [sheet] = parseStudentSpreadsheet('学生.CSV', Buffer.from(data));
  assert.deepEqual(sheet.columns.map(({ label }) => label), ['姓名', '姓名 (3)', '姓名 (2)', '列 D', '编号', '备注']);
  assert.deepEqual(sheet.rows, [
    { number: 3, values: ['甲', '乙', '丙', '', '00042', ' 前缀,"引用"\r\n第二行 '] },
    { number: 6, values: ['丁', '', '', '', '00005', ''] },
  ]);
  assert.equal(new Set(sheet.columns.map(({ id }) => id)).size, 6);
});

test('TSV keeps spaces, tabs in quoted cells, and columns beyond the initial header', () => {
  const [sheet] = parseStudentSpreadsheet('表.tsv', Buffer.from('列 B\r  张三  \t"a\tb"\t001\r'));
  assert.deepEqual(sheet.columns.map(({ label }) => label), ['列 B', '列 B (2)', '列 C']);
  assert.deepEqual(sheet.rows, [{ number: 2, values: ['  张三  ', 'a\tb', '001'] }]);
});

test('invalid source, encoding, quoting, row/column/cell lengths fail with actionable import errors', () => {
  const failures = [
    ['legacy.xls', Buffer.from('a,b')],
    ['file.csv', Buffer.from([0xff, 0xfe, 0, 0])],
    ['file.csv', Buffer.from('name\n"missing')],
    ['file.csv', Buffer.from('name\n"closed"unexpected')],
    ['file.csv', Buffer.from('\n\n')],
    ['file.csv', Buffer.from('x'.repeat(121))],
    ['file.csv', Buffer.from('x\n' + 'x'.repeat(4001))],
    ['file.csv', Buffer.from(Array(129).fill('x').join(','))],
    ['file.csv', Buffer.from('姓名\n' + '人\n'.repeat(5001))],
  ] as const;
  for (const [name, bytes] of failures) {
    assert.throws(() => parseStudentSpreadsheet(name, bytes), (error: unknown) =>
      error instanceof SpreadsheetError && /[\u4e00-\u9fa5]/.test(error.message));
  }
});

function zip(parts: Record<string, string>) {
  const content: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [fileName, text] of Object.entries(parts)) {
    const name = Buffer.from(fileName);
    const data = Buffer.from(text);
    const compressed = deflateRawSync(data);
    const checksum = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    content.push(local, name, compressed);
    directory.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(directory.length / 2, 8);
  end.writeUInt16LE(directory.length / 2, 10);
  end.writeUInt32LE(Buffer.concat(directory).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...content, ...directory, end]);
}

const parts = {
  '[Content_Types].xml': '<Types><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>',
  '_rels/.rels': '<Relationships><Relationship Id="book" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
  'xl/workbook.xml': '<workbook xmlns:rel="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><workbookPr date1904="0"/><sheets><sheet name="甲 &amp; 乙" rel:id="a"/><sheet name="二班" rel:id="b"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="b" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/b.xml"/><Relationship Id="a" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/a.xml"/><Relationship Id="s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="style" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="outside" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/externalLink" TargetMode="External" Target="https://example.invalid/data"/></Relationships>',
  'xl/sharedStrings.xml': '<sst><si><r><t>姓</t></r><r><t>名</t></r><rPh sb="0" eb="2"><t>ignored</t></rPh></si><si><t> 空格 &amp; &#x5B57; </t></si></sst>',
  'xl/styles.xml': '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="00000"/></numFmts><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="14"/></cellXfs></styleSheet>',
  'xl/worksheets/a.xml': '<worksheet><sheetData><row r="2"><c r="A2" t="s"><v>0</v></c><c r="B2" t="inlineStr"><is><t>编号</t></is></c><c r="C2" t="inlineStr"><is><t>日期</t></is></c><c r="E2" t="inlineStr"><is><t>缓存</t></is></c></row><row r="8"><c r="A8" t="s"><v>1</v></c><c r="B8" s="1"><v>42</v></c><c r="C8" s="2"><v>45292</v></c><c r="D8"><f>1+2</f></c><c r="E8" t="str"><f>WEBSERVICE(&quot;https://example.invalid&quot;)</f><v>已有缓存</v></c></row></sheetData></worksheet>',
  'xl/worksheets/b.xml': '<worksheet><sheetData><row><c t="inlineStr"><is><t>姓名</t></is></c></row><row><c t="inlineStr"><is><t>小明_x000A_昵称</t></is></c></row></sheetData></worksheet>',
};

test('XLSX keeps sheet order, original coordinates, date and numeric styles, and only cached formula values', () => {
  const sheets = parseStudentSpreadsheet('roster.xlsx', zip(parts));
  assert.deepEqual(sheets.map(({ name }) => name), ['甲 & 乙', '二班']);
  assert.deepEqual(sheets[0].columns.map(({ label }) => label), ['姓名', '编号', '日期', '列 D', '缓存']);
  assert.deepEqual(sheets[0].rows, [
    { number: 8, values: [' 空格 & 字 ', '00042', '2024-01-01', '', '已有缓存'] },
  ]);
  assert.deepEqual(sheets[1].rows, [{ number: 2, values: ['小明\n昵称'] }]);
});

test('XLSX rows with omitted empty cells still import as dense cells', () => {
  const cell = (ref: string, text: string) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`;
  const file = zip({
    ...parts,
    'xl/worksheets/a.xml': '<worksheet><sheetData>'
      + `<row r="1">${cell('A1', '姓名')}${cell('B1', '班级')}${cell('C1', '座号')}</row>`
      + `<row r="2">${cell('B2', '一班')}${cell('D2', '7')}</row>`
      + `<row r="3">${cell('A3', '张三')}</row>`
      + '</sheetData></worksheet>',
  });
  const [sheet] = parseStudentSpreadsheet('sparse.xlsx', file);
  assert.deepEqual(sheet.columns.map(({ label }) => label), ['姓名', '班级', '座号', '列 D']);
  assert.deepEqual(sheet.rows, [
    { number: 2, values: ['', '一班', '', '7'] },
    { number: 3, values: ['张三', '', '', ''] },
  ]);
  assert.ok(sheet.rows.every(row => row.values.length === sheet.columns.length && row.values.every(value => typeof value === 'string')));
});

test('XLSX handles the 1904 calendar and retains exact unformatted numeric text', () => {
  const file = zip({
    ...parts,
    'xl/workbook.xml': parts['xl/workbook.xml'].replace('date1904="0"', 'date1904="1"'),
    'xl/worksheets/a.xml': parts['xl/worksheets/a.xml']
      .replace('<v>45292</v>', '<v>0</v>')
      .replace('<c r="D8"><f>1+2</f></c>', '<c r="D8"><v>9007199254740993</v></c>'),
  });
  const [sheet] = parseStudentSpreadsheet('1904.xlsx', file);
  assert.deepEqual(sheet.rows, [
    { number: 8, values: [' 空格 & 字 ', '00042', '1904-01-01', '9007199254740993', '已有缓存'] },
  ]);
});

test('XLSX rejects a broken package, external worksheet, DTD, and oversized expanded package', () => {
  for (const bytes of [
    zip({ 'not-workbook.xml': '<xml/>' }),
    zip({ ...parts, 'xl/_rels/workbook.xml.rels': parts['xl/_rels/workbook.xml.rels'].replace('Target="worksheets/a.xml"', 'TargetMode="External" Target="https://example.invalid/a.xml"') }),
    zip({ ...parts, 'xl/worksheets/a.xml': '<!DOCTYPE x SYSTEM "file:///private"><worksheet/>' }),
    zip({ ...parts, 'xl/vbaProject.bin': 'macro marker' }),
    zip({ ...parts, 'unused': '0'.repeat(8 * 1024 * 1024 + 1) }),
  ]) {
    assert.throws(() => parseStudentSpreadsheet('file.xlsx', bytes), SpreadsheetError);
  }
});
