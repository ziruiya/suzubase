'use strict';
// CORE-B3 (contract 2.4, CSV/XLSX item): creating an application from a
// file must not force the author to hand-type the internal management
// code. The server assigns a unique code; when the caller sends the
// request digest (SHA-256 over the file bytes and the confirmed column
// mapping, exactly as the web wizard computes it) the code is derived
// from it, so a repeated submit of the same file + mapping returns the
// application the first submit created instead of building a second
// one or importing the rows twice. Changing the mapping is a new task.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { expectRequest, login, provision, request } = require('./support.cjs');

const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');
const digestOf = (bytes, columns) => createHash('sha256')
  .update(Buffer.concat([bytes, Buffer.from([10]), Buffer.from(JSON.stringify(columns), 'utf8')]))
  .digest('hex');
const confirmed = (preview) => preview.columns.map(({ header, name, type }) => ({ header, name, type }));

async function appList(token) {
  const body = await expectRequest(200, '/apps', { token });
  return Array.isArray(body) ? body : body.items;
}

const CSV = ['顧客名,単価,数量', '試験顧客A,250,4', '試験顧客B,100,2'].join('\n');

test('B3-CSV-01: create without a code assigns a digest-derived code and imports the rows', async () => {
  const identity = await provision();
  const token = await login(identity);
  const preview = await expectRequest(201, '/app-creation/preview', {
    method: 'POST', token, body: { kind: 'csv', contentBase64: b64(CSV) },
  });
  const columns = confirmed(preview);
  const digest = digestOf(Buffer.from(CSV, 'utf8'), columns);
  const created = await expectRequest(201, '/app-creation', {
    method: 'POST', token,
    body: { kind: 'csv', contentBase64: b64(CSV), name: '見積取込', requestDigest: digest, columns },
  });
  assert.equal(created.app.code, 'app-' + digest.slice(0, 24));
  assert.equal(created.deduplicated, undefined);
  assert.equal(created.import.imported, 2);
  assert.equal(created.import.failed, 0);
});

test('B3-CSV-02: an identical resubmit returns the same app -- no second app, no duplicate rows', async () => {
  const identity = await provision();
  const token = await login(identity);
  const preview = await expectRequest(201, '/app-creation/preview', {
    method: 'POST', token, body: { kind: 'csv', contentBase64: b64(CSV) },
  });
  const columns = confirmed(preview);
  const body = {
    kind: 'csv', contentBase64: b64(CSV), name: '見積取込',
    requestDigest: digestOf(Buffer.from(CSV, 'utf8'), columns), columns,
  };
  const first = await expectRequest(201, '/app-creation', { method: 'POST', token, body });
  const second = await expectRequest(201, '/app-creation', { method: 'POST', token, body });
  assert.equal(second.app.id, first.app.id);
  assert.equal(second.deduplicated, true);
  assert.equal(second.import.imported, 2);
  const mine = (await appList(token)).filter((app) => app.code === first.app.code);
  assert.equal(mine.length, 1, 'exactly one app carries the derived code');
  const records = await expectRequest(200, `/apps/${first.app.id}/records?limit=10`, { token });
  assert.equal(records.items.length, 2, 'rows were imported once, not twice');
});

test('B3-CSV-03: a changed mapping is a new task and creates a second app', async () => {
  const identity = await provision();
  const token = await login(identity);
  const preview = await expectRequest(201, '/app-creation/preview', {
    method: 'POST', token, body: { kind: 'csv', contentBase64: b64(CSV) },
  });
  const columns = confirmed(preview);
  const first = await expectRequest(201, '/app-creation', {
    method: 'POST', token,
    body: {
      kind: 'csv', contentBase64: b64(CSV), name: '見積取込',
      requestDigest: digestOf(Buffer.from(CSV, 'utf8'), columns), columns,
    },
  });
  const renamed = columns.map((column) => column.header === '顧客名' ? { ...column, name: 'お客様名' } : column);
  const second = await expectRequest(201, '/app-creation', {
    method: 'POST', token,
    body: {
      kind: 'csv', contentBase64: b64(CSV), name: '見積取込',
      requestDigest: digestOf(Buffer.from(CSV, 'utf8'), renamed), columns: renamed,
    },
  });
  assert.notEqual(second.app.id, first.app.id);
  assert.notEqual(second.app.code, first.app.code);
  assert.equal(second.deduplicated, undefined);
});

test('B3-CSV-04: a caller-chosen code still works, and a clash is refused with 409', async () => {
  const identity = await provision();
  const token = await login(identity);
  const preview = await expectRequest(201, '/app-creation/preview', {
    method: 'POST', token, body: { kind: 'csv', contentBase64: b64(CSV) },
  });
  const columns = confirmed(preview);
  const created = await expectRequest(201, '/app-creation', {
    method: 'POST', token,
    body: { kind: 'csv', contentBase64: b64(CSV), name: '手動番号', code: 'my-estimates', columns },
  });
  assert.equal(created.app.code, 'my-estimates');
  const clash = await request('/app-creation', {
    method: 'POST', token,
    body: { kind: 'csv', contentBase64: b64(CSV), name: '別のアプリ', code: 'my-estimates', columns },
  });
  assert.equal(clash.status, 409);
  const mine = (await appList(token)).filter((app) => app.code === 'my-estimates');
  assert.equal(mine.length, 1);
});

test('B3-CSV-05: no code and no digest still creates with a server-assigned code', async () => {
  const identity = await provision();
  const token = await login(identity);
  const preview = await expectRequest(201, '/app-creation/preview', {
    method: 'POST', token, body: { kind: 'csv', contentBase64: b64(CSV) },
  });
  const created = await expectRequest(201, '/app-creation', {
    method: 'POST', token,
    body: { kind: 'csv', contentBase64: b64(CSV), name: '番号なし', columns: confirmed(preview) },
  });
  assert.match(created.app.code, /^app-[0-9a-f]{24}$/);
  assert.equal(created.import.imported, 2);
});

test('B3-XLSX-01: the xlsx path also creates without a hand-typed code', async () => {
  const identity = await provision();
  const token = await login(identity);
  // Build a minimal but complete workbook in-test: the repo fixture for
  // the record-import path ships no xl/_rels/workbook.xml.rels part, which
  // the creation parser rightly requires before it trusts a workbook.
  const { zipSync, strToU8 } = require('../../../apps/api/node_modules/fflate');
  const cell = (ref, value) => typeof value === 'number'
    ? `<c r="${ref}"><v>${value}</v></c>`
    : `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
  const rowXml = (r, values) => `<row r="${r}">`
    + values.map((value, i) => cell(String.fromCharCode(65 + i) + r, value)).join('') + '</row>';
  const sheet = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
    + rowXml(1, ['顧客名', '単価', '数量'])
    + rowXml(2, ['試験顧客A', 250, 4])
    + rowXml(3, ['試験顧客B', 100, 2])
    + '</sheetData></worksheet>';
  const bytes = Buffer.from(zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'),
    '_rels/.rels': strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'),
    'xl/workbook.xml': strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
    'xl/worksheets/sheet1.xml': strToU8(sheet),
  }));
  const contentBase64 = bytes.toString('base64');
  const preview = await expectRequest(201, '/app-creation/preview', {
    method: 'POST', token, body: { kind: 'xlsx', contentBase64 },
  });
  const columns = confirmed(preview);
  const created = await expectRequest(201, '/app-creation', {
    method: 'POST', token,
    body: {
      kind: 'xlsx', contentBase64, name: 'XLSX取込',
      requestDigest: digestOf(bytes, columns), columns,
    },
  });
  assert.match(created.app.code, /^app-[0-9a-f]{24}$/);
  assert.equal(created.import.imported, 2);
  assert.equal(created.import.failed, 0);
});
