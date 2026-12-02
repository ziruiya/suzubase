const { test } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { Client } = require('pg');
const { provision, request, expectRequest, login } = require('./support.cjs');

async function sql(text, params = []) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, params)).rows; } finally { await client.end(); }
}

const b64 = (data) => Buffer.from(data).toString('base64');

// --- minimal stored-zip builder for the .xlsx fixture ----------------------
function zipStored(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const crc = zlib.crc32(buf) >>> 0;
    const nameBuf = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(buf.length, 18); local.writeUInt32LE(buf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, buf);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(buf.length, 20); central.writeUInt32LE(buf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + buf.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(Buffer.concat(centrals).length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

const serial = (y, mo, d, h = 0, mi = 0) => (Date.UTC(y, mo - 1, d, h, mi) / 86400000) + 25569;

function buildXlsx() {
  const strings = ['名前', '金額', '日付', '日時', '合計', '田中', '佐藤'];
  const sharedStrings = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${strings.length}" uniqueCount="${strings.length}">${strings.map((value) => `<si><t>${value}</t></si>`).join('')}</sst>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="1"><fill><patternFill patternType="none"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" xfId="0"/><xf numFmtId="14" xfId="0" applyNumberFormat="1"/><xf numFmtId="22" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>`;
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>`
    + `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c><c r="E1" t="s"><v>4</v></c></row>`
    + `<row r="2"><c r="A2" t="s"><v>5</v></c><c r="B2"><v>1500</v></c><c r="C2" s="1"><v>${serial(2026, 4, 1)}</v></c><c r="D2" s="2"><v>${serial(2026, 4, 1, 9, 0)}</v></c><c r="E2"><f>B2*2</f><v>3000</v></c></row>`
    + `<row r="3"><c r="A3" t="s"><v>6</v></c><c r="B3"><v>2500</v></c><c r="C3" s="1"><v>${serial(2026, 4, 2)}</v></c><c r="D3" s="2"><v>${serial(2026, 4, 2, 18, 30)}</v></c><c r="E3"><f>B3*2</f><v>5000</v></c></row>`
    + `</sheetData></worksheet>`;
  return zipStored([
    { name: '[Content_Types].xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>` },
    { name: '_rels/.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: 'xl/workbook.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
    { name: 'xl/sharedStrings.xml', data: sharedStrings },
    { name: 'xl/styles.xml', data: styles },
    { name: 'xl/worksheets/sheet1.xml', data: sheet },
  ]);
}

function zonedWallToUtcIso(y, mo, d, h, mi, timeZone) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, 0);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(guess));
  const got = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const asUtc = Date.UTC(+got.year, +got.month - 1, +got.day, +got.hour, +got.minute, +got.second);
  return new Date(guess - (asUtc - guess)).toISOString();
}

async function fieldByCode(token, appId, code) {
  const app = await expectRequest(200, '/apps/' + appId, { token });
  const schema = app.publishedSchemaVersion
    ? await expectRequest(200, `/apps/${appId}/schemas/${app.publishedSchemaVersion}`, { token })
    : app;
  const fields = schema.fields ?? app.fields ?? [];
  return fields.find((field) => field.code === code);
}

test('D-01: CSV wizard infers types deterministically and imports through the job pipeline', async () => {
  const identity = await provision();
  const token = await login(identity);
  const csv = [
    '名前,金額,日付,日時,区分,フラグ,備考',
    '田中,1500,2026-04-01,2026-04-01T09:00:00+09:00,10,TRUE,',
    '佐藤,2500,2026-04-02,2026-04-02T18:30:00+09:00,abc,FALSE,',
  ].join('\n');
  const preview = await expectRequest(201, '/app-creation/preview', {
    method: 'POST', token, body: { kind: 'csv', contentBase64: b64(csv) },
  });
  assert.equal(preview.encoding, 'utf-8');
  assert.equal(preview.rowCount, 2);
  const byHeader = Object.fromEntries(preview.columns.map((column) => [column.header, column]));
  assert.equal(byHeader['名前'].type, 'text'); assert.equal(byHeader['名前'].mixed, false);
  assert.equal(byHeader['金額'].type, 'number');
  assert.equal(byHeader['日付'].type, 'date');
  assert.equal(byHeader['日時'].type, 'datetime');
  assert.equal(byHeader['区分'].type, 'text'); assert.equal(byHeader['区分'].mixed, true);
  assert.equal(byHeader['フラグ'].type, 'text'); assert.match(byHeader['フラグ'].note, /boolean/);
  assert.equal(byHeader['備考'].type, 'text'); assert.match(byHeader['備考'].note, /empty/);

  const created = await expectRequest(201, '/app-creation', {
    method: 'POST', token,
    body: {
      kind: 'csv', contentBase64: b64(csv), name: '取込アプリ', code: 'wizard-csv',
      columns: preview.columns.map(({ header, name, type }) => ({ header, name, type })),
    },
  });
  assert.equal(created.import.imported, 2);
  assert.equal(created.import.failed, 0);
  const amount = await fieldByCode(token, created.app.id, 'col_2');
  const day = await fieldByCode(token, created.app.id, 'col_3');
  const stamp = await fieldByCode(token, created.app.id, 'col_4');
  assert.equal(amount.type, 'number'); assert.equal(day.type, 'date'); assert.equal(stamp.type, 'datetime');
  const list = await expectRequest(200, `/apps/${created.app.id}/records?limit=10`, { token });
  const first = list.items.find((record) => record.data[amount.fieldId] === '1500');
  assert.ok(first, 'the 1500 row was imported');
  assert.equal(first.data[day.fieldId], '2026-04-01');
  assert.equal(first.data[stamp.fieldId], '2026-04-01T00:00:00.000Z', 'datetimes are stored canonicalized to UTC');
});

test('D-02: Shift_JIS CSV is detected, decoded, and imported', async () => {
  const identity = await provision();
  const token = await login(identity);
  // 名前,金額 / 田中,100 in Shift_JIS bytes.
  const bytes = Buffer.concat([
    Buffer.from([0x96, 0xbc, 0x91, 0x4f, 0x2c, 0x8b, 0xe0, 0x8a, 0x7a, 0x0a]),
    Buffer.from([0x93, 0x63, 0x92, 0x86, 0x2c]),
    Buffer.from('100\n', 'ascii'),
  ]);
  const preview = await expectRequest(201, '/app-creation/preview', {
    method: 'POST', token, body: { kind: 'csv', contentBase64: bytes.toString('base64') },
  });
  assert.equal(preview.encoding, 'shift_jis');
  assert.deepEqual(preview.columns.map((column) => column.header), ['名前', '金額']);
  assert.equal(preview.columns[1].type, 'number');
  const created = await expectRequest(201, '/app-creation', {
    method: 'POST', token,
    body: {
      kind: 'csv', contentBase64: bytes.toString('base64'), name: 'SJIS取込', code: 'wizard-sjis',
      columns: preview.columns.map(({ header, name, type }) => ({ header, name, type })),
    },
  });
  assert.equal(created.import.imported, 1);
  const nameField = await fieldByCode(token, created.app.id, 'col_1');
  const list = await expectRequest(200, `/apps/${created.app.id}/records?limit=10`, { token });
  assert.equal(list.items[0].data[nameField.fieldId], '田中');
});

test('D-03: oversized row counts and duplicate headers are refused at preview', async () => {
  const identity = await provision();
  const token = await login(identity);
  const big = ['a,b', ...Array.from({ length: 1001 }, (_, i) => `${i},x`)].join('\n');
  const refused = await request('/app-creation/preview', {
    method: 'POST', token, body: { kind: 'csv', contentBase64: b64(big) },
  });
  assert.equal(refused.status, 400);
  const duplicate = await request('/app-creation/preview', {
    method: 'POST', token, body: { kind: 'csv', contentBase64: b64('a,a\n1,2') },
  });
  assert.equal(duplicate.status, 400);
});

test('D-04: without the app-creation right both wizard endpoints refuse', async () => {
  const identity = await provision({ canCreateApps: false });
  const token = await login(identity);
  const preview = await request('/app-creation/preview', {
    method: 'POST', token, body: { kind: 'csv', contentBase64: b64('a\n1') },
  });
  assert.equal(preview.status, 403);
  const create = await request('/app-creation', {
    method: 'POST', token,
    body: {
      kind: 'csv', contentBase64: b64('a\n1'), name: 'Nope', code: 'nope-app',
      columns: [{ header: 'a', name: 'a', type: 'text' }],
    },
  });
  assert.equal(create.status, 403);
});

test('D-05: XLSX wizard reads the first sheet, style dates, and formula cached values', async () => {
  const identity = await provision();
  const token = await login(identity);
  const [tenant] = await sql('SELECT time_zone FROM tenants WHERE id = $1', [identity.tenantId]);
  const contentBase64 = buildXlsx().toString('base64');
  const preview = await expectRequest(201, '/app-creation/preview', {
    method: 'POST', token, body: { kind: 'xlsx', contentBase64 },
  });
  assert.deepEqual(preview.columns.map((column) => [column.header, column.type]), [
    ['名前', 'text'], ['金額', 'number'], ['日付', 'date'], ['日時', 'datetime'], ['合計', 'number'],
  ]);
  const created = await expectRequest(201, '/app-creation', {
    method: 'POST', token,
    body: {
      kind: 'xlsx', contentBase64, name: 'Excel取込', code: 'wizard-xlsx',
      columns: preview.columns.map(({ header, name, type }) => ({ header, name, type })),
    },
  });
  assert.equal(created.import.imported, 2);
  assert.equal(created.import.failed, 0);
  const day = await fieldByCode(token, created.app.id, 'col_3');
  const stamp = await fieldByCode(token, created.app.id, 'col_4');
  const total = await fieldByCode(token, created.app.id, 'col_5');
  const list = await expectRequest(200, `/apps/${created.app.id}/records?limit=10`, { token });
  const first = list.items.find((record) => record.data[day.fieldId] === '2026-04-01');
  assert.ok(first, 'the 2026-04-01 row was imported');
  assert.equal(first.data[stamp.fieldId], zonedWallToUtcIso(2026, 4, 1, 9, 0, tenant.time_zone));
  assert.equal(first.data[total.fieldId], '3000', 'formula cell imported its cached value');
});

test('D-06: a user-forced wrong type surfaces the import error receipt, keeping valid state explicit', async () => {
  const identity = await provision();
  const token = await login(identity);
  const csv = '名前,金額\n田中,abc\n佐藤,def';
  const created = await expectRequest(201, '/app-creation', {
    method: 'POST', token,
    body: {
      kind: 'csv', contentBase64: b64(csv), name: 'エラー確認', code: 'wizard-errors',
      columns: [
        { header: '名前', name: '名前', type: 'text' },
        { header: '金額', name: '金額', type: 'number' },
      ],
    },
  });
  assert.equal(created.import.failed, 2);
  assert.equal(created.import.imported, 0);
  assert.ok(created.import.errorReport.length >= 1);
  const app = await expectRequest(200, '/apps/' + created.app.id, { token });
  assert.ok(app.id, 'the application itself was created');
});

// --- R2 additions: D-CODE-01..04 regression coverage ------------------------

function zipDeflated(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const buf = zlib.deflateRawSync(raw);
    const crc = zlib.crc32(raw) >>> 0;
    const nameBuf = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(buf.length, 18); local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, buf);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(buf.length, 20); central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + buf.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(Buffer.concat(centrals).length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

function xlsxFromParts({ strings, workbookExtra = '', sheet }) {
  const sharedStrings = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${strings.length}" uniqueCount="${strings.length}">${strings.map((value) => `<si><t>${value}</t></si>`).join('')}</sst>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="1"><fill><patternFill patternType="none"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" xfId="0"/><xf numFmtId="14" xfId="0" applyNumberFormat="1"/><xf numFmtId="22" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>`;
  return zipDeflated([
    { name: '[Content_Types].xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>` },
    { name: '_rels/.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: 'xl/workbook.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${workbookExtra}<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
    { name: 'xl/sharedStrings.xml', data: sharedStrings },
    { name: 'xl/styles.xml', data: styles },
    { name: 'xl/worksheets/sheet1.xml', data: sheet },
  ]);
}

const serial1904 = (y, mo, d, h = 0, mi = 0) =>
  (Date.UTC(y, mo - 1, d, h, mi) - Date.UTC(1904, 1, 1)) / 86400000;

test('D-07: values starting with =, +, -, @ survive the internal transfer verbatim (D-CODE-01)', async () => {
  const identity = await provision();
  const token = await login(identity);
  const csv = [
    'メモ,値',
    '=ABC,-123.45',
    '@example,-7',
    '+123,0.5',
    '-123.45,42',
  ].join('\n');
  const preview = await expectRequest(201, '/app-creation/preview', {
    method: 'POST', token, body: { kind: 'csv', contentBase64: b64(csv) },
  });
  const memo = preview.columns.find((column) => column.header === 'メモ');
  assert.equal(memo.type, 'text'); assert.equal(memo.mixed, true);
  const created = await expectRequest(201, '/app-creation', {
    method: 'POST', token,
    body: {
      kind: 'csv', contentBase64: b64(csv), name: '保真確認', code: 'wizard-fidelity',
      columns: preview.columns.map(({ header, name, type }) => ({ header, name, type })),
    },
  });
  assert.equal(created.import.failed, 0);
  assert.equal(created.import.imported, 4);
  const memoField = await fieldByCode(token, created.app.id, 'col_1');
  const valueField = await fieldByCode(token, created.app.id, 'col_2');
  const list = await expectRequest(200, `/apps/${created.app.id}/records?limit=10`, { token });
  const byMemo = Object.fromEntries(list.items.map((record) => [record.data[memoField.fieldId], record.data[valueField.fieldId]]));
  assert.deepEqual(byMemo, { '=ABC': '-123.45', '@example': '-7', '+123': '0.5', '-123.45': '42' });
});

test('D-08: a high-compression XLSX whose expansion exceeds the budget is refused (D-CODE-03)', async () => {
  const identity = await provision();
  const token = await login(identity);
  const rows = ['<row r="1"><c r="A1" t="s"><v>0</v></c></row>'];
  for (let i = 2; i <= 120001; i++) rows.push(`<row r="${i}"><c r="A${i}"><v>1</v></c></row>`);
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows.join('')}</sheetData></worksheet>`;
  const contentBase64 = xlsxFromParts({ strings: ['値'], sheet }).toString('base64');
  const refused = await request('/app-creation/preview', {
    method: 'POST', token, body: { kind: 'xlsx', contentBase64 },
  });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.match(JSON.stringify(refused.body), /expands beyond/);
});

test('D-09: a 1904-date-system workbook converts serials on the 1904 epoch (D-CODE-04)', async () => {
  const identity = await provision();
  const token = await login(identity);
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>`
    + `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>`
    + `<row r="2"><c r="A2" s="1"><v>${serial1904(2026, 4, 1)}</v></c><c r="B2" s="2"><v>${serial1904(2026, 4, 1, 9, 0)}</v></c></row>`
    + `</sheetData></worksheet>`;
  const contentBase64 = xlsxFromParts({
    strings: ['日付', '日時'], workbookExtra: '<workbookPr date1904="1"/>', sheet,
  }).toString('base64');
  const preview = await expectRequest(201, '/app-creation/preview', {
    method: 'POST', token, body: { kind: 'xlsx', contentBase64 },
  });
  assert.deepEqual(preview.columns.map((column) => column.type), ['date', 'datetime']);
  assert.equal(preview.columns[0].samples[0], '2026-04-01');
  const created = await expectRequest(201, '/app-creation', {
    method: 'POST', token,
    body: {
      kind: 'xlsx', contentBase64, name: '1904確認', code: 'wizard-1904',
      columns: preview.columns.map(({ header, name, type }) => ({ header, name, type })),
    },
  });
  assert.equal(created.import.failed, 0);
  const day = await fieldByCode(token, created.app.id, 'col_1');
  const stamp = await fieldByCode(token, created.app.id, 'col_2');
  const list = await expectRequest(200, `/apps/${created.app.id}/records?limit=10`, { token });
  assert.equal(list.items[0].data[day.fieldId], '2026-04-01');
  assert.equal(list.items[0].data[stamp.fieldId], '2026-04-01T00:00:00.000Z');
});

test('D-10: DST gap and ambiguity follow the fixed policy (D-CODE-04)', async () => {
  const identity = await provision({ isAdmin: true });
  const token = await login(identity);
  await expectRequest(200, '/tenant/settings', {
    method: 'PUT', token,
    body: { allowAppCreation: true, passwordMinimum: 12, passwordComplexity: true, timeZone: 'America/New_York' },
  });
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>`
    + `<row r="1"><c r="A1" t="s"><v>0</v></c></row>`
    + `<row r="2"><c r="A2" s="2"><v>${serial(2026, 3, 8, 2, 30)}</v></c></row>`
    + `<row r="3"><c r="A3" s="2"><v>${serial(2026, 11, 1, 1, 30)}</v></c></row>`
    + `</sheetData></worksheet>`;
  const contentBase64 = xlsxFromParts({ strings: ['時刻'], sheet }).toString('base64');
  const preview = await expectRequest(201, '/app-creation/preview', {
    method: 'POST', token, body: { kind: 'xlsx', contentBase64 },
  });
  assert.equal(preview.columns[0].type, 'datetime');
  const created = await expectRequest(201, '/app-creation', {
    method: 'POST', token,
    body: {
      kind: 'xlsx', contentBase64, name: 'DST確認', code: 'wizard-dst',
      columns: preview.columns.map(({ header, name, type }) => ({ header, name, type })),
    },
  });
  assert.equal(created.import.failed, 0);
  const stamp = await fieldByCode(token, created.app.id, 'col_1');
  const list = await expectRequest(200, `/apps/${created.app.id}/records?limit=10`, { token });
  const values = list.items.map((record) => record.data[stamp.fieldId]).sort();
  // Gap 2026-03-08 02:30 (never occurred) -> post-transition offset (EDT, UTC-4) -> 06:30Z.
  // Ambiguous 2026-11-01 01:30 (occurs twice) -> first occurrence (EDT, UTC-4) -> 05:30Z.
  assert.deepEqual(values, ['2026-03-08T06:30:00.000Z', '2026-11-01T05:30:00.000Z']);
});
