const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { Client } = require('pg');
const { LocalStorageAdapter } = require('../../../apps/api/dist/storage.js');
const { AttachmentExtractionService } = require('../../../apps/api/dist/attachment-extraction.js');
const { strToU8, unzipSync, zipSync } = require('../../../apps/api/node_modules/fflate');
const { expectRequest, login, provision, publish, request, waitFor } = require('./support.cjs');

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const ALL_TYPES = ['image/png', 'image/jpeg', 'application/pdf', DOCX, XLSX, PPTX, 'text/plain', 'text/csv', 'text/markdown'];
const origin = process.env.TEST_API_URL ?? 'http://api:3000';

async function req(status, method, path, options = {}) {
  const result = await request(path, { ...options, method });
  assert.equal(result.status, status, JSON.stringify(result.body));
  return result.body;
}

async function dbQuery(text, params) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try {
    return (await client.query(text, params)).rows;
  } finally {
    await client.end();
  }
}

function makePdf(text) {
  const stream = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((body, i) => { offsets.push(pdf.length); pdf += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf, 'latin1');
}

async function setup() {
  const admin = await provision({ isAdmin: true });
  const member = await provision({ tenantId: admin.tenantId });
  const outsider = await provision({ tenantId: admin.tenantId });
  return {
    admin, member, outsider,
    adminAuth: await login(admin), memberAuth: await login(member),
    outsiderAuth: await login(outsider),
  };
}

async function makeApp(token, code) {
  const app = await req(201, 'POST', '/apps', { token, body: { code, name: 'App ' + code } });
  await req(200, 'PATCH', '/apps/' + app.id + '/settings', {
    token, body: { attachmentTypes: ALL_TYPES, attachmentMaxCount: 25, attachmentMaxBytes: 8 * 1024 * 1024 },
  });
  return app;
}

async function addField(token, appId, code, type, extra = {}) {
  return req(201, 'POST', '/apps/' + appId + '/fields', { token, body: { name: code, code, type, ...extra } });
}

async function upload(token, appId, name, type, body) {
  const response = await fetch(new URL('/apps/' + appId + '/files?' + new URLSearchParams({ name, type }), origin), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream' },
    body,
  });
  assert.equal(response.status, 201, await response.clone().text().catch(() => ''));
  return response.json();
}

async function createRecord(token, appId, data) {
  return req(201, 'POST', '/apps/' + appId + '/records', { token, body: { data } });
}

async function sync(token) {
  return req(200, 'POST', '/search/admin/sync', { token, body: {} });
}

async function gsearch(token, params) {
  return req(200, 'GET', '/search/global?' + new URLSearchParams(params).toString(), { token });
}

async function extraction(token, appId, fileId) {
  return req(200, 'GET', '/apps/' + appId + '/files/' + fileId + '/extraction', { token });
}

const fixture = (name) => readFile(join(__dirname, 'fixtures', name));

function makeMultiPagePdf(text, pages) {
  const stream = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`;
  const kids = Array.from({ length: pages }, (_, i) => `${4 + i} 0 R`).join(' ');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${kids}] /Count ${pages} >>`,
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    ...Array.from({ length: pages }, () =>
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 3 0 R /Resources << /Font << /F1 ${4 + pages} 0 R >> >> >>`),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((body, i) => { offsets.push(pdf.length); pdf += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf, 'latin1');
}

/** Rewrite the declared uncompressed size of one zip entry (local +
 * central headers) so the archive lies about its expansion. */
function patchDeclaredSizes(zip, targetName, fakeSize) {
  const buf = Buffer.from(zip);
  const scan = (signature, nameLenAt, nameAt, sizeAt) => {
    let from = 0;
    for (;;) {
      const at = buf.indexOf(signature, from);
      if (at < 0) return;
      const nameLen = buf.readUInt16LE(at + nameLenAt);
      const name = buf.subarray(at + nameAt, at + nameAt + nameLen).toString();
      if (name === targetName) buf.writeUInt32LE(fakeSize, at + sizeAt);
      from = at + 4;
    }
  };
  scan(Buffer.from([0x50, 0x4b, 0x03, 0x04]), 26, 30, 22);
  scan(Buffer.from([0x50, 0x4b, 0x01, 0x02]), 28, 46, 24);
  return buf;
}

test('R5B-01 pdf/docx/xlsx/pptx/txt bodies become searchable with file-name sources', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminAuth, 'r5b-formats');
  const docs = await addField(ctx.adminAuth, app.id, 'docs', 'attachment');
  await publish(ctx.adminAuth, app.id);

  const pdf = await upload(ctx.adminAuth, app.id, 'report.pdf', 'application/pdf', makePdf('ZEBRAATTACHTOKEN42'));
  const docx = await upload(ctx.adminAuth, app.id, 'doc.docx', DOCX, await fixture('r5b-sample.docx'));
  const xlsx = await upload(ctx.adminAuth, app.id, 'sheet.xlsx', XLSX, await fixture('r5b-sample.xlsx'));
  const pptx = await upload(ctx.adminAuth, app.id, 'slides.pptx', PPTX, await fixture('r5b-sample.pptx'));
  const txt = await upload(ctx.adminAuth, app.id, 'notes.txt', 'text/plain', Buffer.from('テキスト添付トークン', 'utf8'));
  const record = await createRecord(ctx.adminAuth, app.id, {
    [docs.fieldId]: JSON.stringify([pdf.id, docx.id, xlsx.id, pptx.id, txt.id]),
  });

  // Before any sync the current version has no extraction row: pending.
  assert.equal((await extraction(ctx.adminAuth, app.id, pdf.id)).status, 'pending');

  await sync(ctx.adminAuth);
  for (const file of [pdf, docx, xlsx, pptx, txt]) {
    const status = await extraction(ctx.adminAuth, app.id, file.id);
    assert.equal(status.status, 'done', file.id + ' ' + JSON.stringify(status));
    assert.ok(status.extractedChars > 0);
  }

  const cases = [
    ['ZEBRAATTACHTOKEN42', 'report.pdf'],
    ['添付文書トークン', 'doc.docx'],
    ['添付シートトークン', 'sheet.xlsx'],
    ['添付スライドトークン', 'slides.pptx'],
    ['テキスト添付トークン', 'notes.txt'],
  ];
  for (const [tokenText, fileName] of cases) {
    const found = await gsearch(ctx.adminAuth, { q: tokenText });
    assert.equal(found.count, '1', tokenText);
    assert.equal(found.items[0].recordId, record.id);
    const source = found.items[0].sources.find(({ kind }) => kind === 'attachment');
    assert.ok(source, tokenText + ' attachment source');
    assert.equal(source.fileName, fileName);
    assert.equal(source.fileId, { 'report.pdf': pdf.id, 'doc.docx': docx.id, 'sheet.xlsx': xlsx.id, 'slides.pptx': pptx.id, 'notes.txt': txt.id }[fileName]);
    assert.ok(source.segments.some(({ hit }) => hit));
  }

  const status = await req(200, 'GET', '/search/admin/status', { token: ctx.adminAuth });
  assert.ok(status.attachmentExtraction.done >= 5, JSON.stringify(status.attachmentExtraction));
  assert.equal(status.attachmentExtraction.pending, 0);
});

test('R5B-02 unsupported and corrupt files fail explicitly and never block other files', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminAuth, 'r5b-failures');
  const docs = await addField(ctx.adminAuth, app.id, 'docs', 'attachment');
  await publish(ctx.adminAuth, app.id);

  const pngBytes = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(64, 7)]);
  const png = await upload(ctx.adminAuth, app.id, 'img.png', 'image/png', pngBytes);
  const broken = await upload(ctx.adminAuth, app.id, 'broken.pdf', 'application/pdf',
    Buffer.from('%PDF-1.4\nthis is not a real pdf body at all', 'latin1'));
  const good = await upload(ctx.adminAuth, app.id, 'ok.txt', 'text/plain', Buffer.from('RECOVERYTOKENHERE', 'utf8'));
  await createRecord(ctx.adminAuth, app.id, { [docs.fieldId]: JSON.stringify([png.id, broken.id, good.id]) });

  await sync(ctx.adminAuth);

  const pngStatus = await extraction(ctx.adminAuth, app.id, png.id);
  assert.equal(pngStatus.status, 'unsupported');
  assert.equal(pngStatus.reasonCode, 'format_unsupported');
  const brokenStatus = await extraction(ctx.adminAuth, app.id, broken.id);
  assert.equal(brokenStatus.status, 'failed');
  assert.equal(brokenStatus.reasonCode, 'parse_error');
  assert.equal((await extraction(ctx.adminAuth, app.id, good.id)).status, 'done');

  // The good file in the same batch is fully searchable.
  assert.equal((await gsearch(ctx.adminAuth, { q: 'RECOVERYTOKENHERE' })).count, '1');
  const status = await req(200, 'GET', '/search/admin/status', { token: ctx.adminAuth });
  assert.ok(status.attachmentExtraction.failed >= 1, JSON.stringify(status.attachmentExtraction));
  assert.ok(status.attachmentExtraction.unsupported >= 1, JSON.stringify(status.attachmentExtraction));
});

test('R5B-03 field ACL hides attachment sources, hits and counts', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminAuth, 'r5b-acl');
  const title = await addField(ctx.adminAuth, app.id, 'title', 'text', { searchMode: 'name' });
  const docs = await addField(ctx.adminAuth, app.id, 'docs', 'attachment');
  await publish(ctx.adminAuth, app.id);
  const docx = await upload(ctx.adminAuth, app.id, 'secret.docx', DOCX, await fixture('r5b-sample.docx'));
  const record = await createRecord(ctx.adminAuth, app.id, {
    [title.fieldId]: '共通タイトル', [docs.fieldId]: JSON.stringify([docx.id]),
  });

  const adminSubject = { kind: 'user', id: ctx.admin.userId };
  const memberSubject = { kind: 'user', id: ctx.member.userId };
  await req(200, 'PUT', '/apps/' + app.id + '/draft/acl', {
    token: ctx.adminAuth,
    body: {
      app: [{ action: 'view', subject: adminSubject }, { action: 'view', subject: memberSubject }],
      record: [
        { action: 'view', subject: adminSubject, conditions: [] },
        { action: 'view', subject: memberSubject, conditions: [] },
      ],
      field: [
        { action: 'view', subject: adminSubject, fieldId: title.fieldId },
        { action: 'view', subject: adminSubject, fieldId: docs.fieldId },
        { action: 'view', subject: memberSubject, fieldId: title.fieldId },
      ],
    },
  });
  await publish(ctx.adminAuth, app.id);
  await sync(ctx.adminAuth);

  // Readiness convention (hygiene batch 2026-12-14, R5-09 family):
  // sync() returning does not prove the attachment text is searchable
  // yet on a loaded stack. Poll the ADMIN view -- which must converge
  // to the attachment hit -- BEFORE asserting the member's empty view,
  // so the '0' below can never pass vacuously against an index that
  // simply has not caught up.
  await waitFor('R5B-03 attachment text searchable for the admin', async () => {
    const hit = await gsearch(ctx.adminAuth, { q: '添付文書トークン' });
    return hit.count === '1' ? hit : null;
  });

  // The member cannot see the attachment field: its content must not hit,
  // must not count, and must not appear as a source on other hits.
  assert.equal((await gsearch(ctx.memberAuth, { q: '添付文書トークン' })).count, '0');
  const byTitle = await gsearch(ctx.memberAuth, { q: '共通タイトル' });
  assert.equal(byTitle.count, '1');
  assert.equal(byTitle.items[0].recordId, record.id);
  assert.ok(byTitle.items[0].sources.every(({ kind }) => kind === 'field'));

  // The admin sees the attachment hit with its source.
  const adminHit = await gsearch(ctx.adminAuth, { q: '添付文書トークン' });
  assert.equal(adminHit.count, '1');
  assert.ok(adminHit.items[0].sources.some(({ kind, fileName }) => kind === 'attachment' && fileName === 'secret.docx'));

  // A tenant member with no app grant finds nothing and cannot read the
  // per-file extraction status either.
  assert.equal((await gsearch(ctx.outsiderAuth, { q: '添付文書トークン' })).count, '0');
  const denied = await request('/apps/' + app.id + '/files/' + docx.id + '/extraction', { token: ctx.outsiderAuth });
  assert.equal(denied.status, 404);
});

test('R5B-04 unlink hides instantly; content replacement swaps the searchable version', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminAuth, 'r5b-version');
  const docs = await addField(ctx.adminAuth, app.id, 'docs', 'attachment');
  await publish(ctx.adminAuth, app.id);
  const file = await upload(ctx.adminAuth, app.id, 'versioned.txt', 'text/plain',
    Buffer.from('OLDVERSIONTOKEN', 'utf8'));
  const record = await createRecord(ctx.adminAuth, app.id, { [docs.fieldId]: JSON.stringify([file.id]) });
  await sync(ctx.adminAuth);
  assert.equal((await gsearch(ctx.adminAuth, { q: 'OLDVERSIONTOKEN' })).count, '1');

  // Unlink: no sync -- the query-time reference check must hide it at once,
  // and the unreferenced file's extraction status is no longer readable.
  const unlinked = await req(200, 'PUT', '/apps/' + app.id + '/records/' + record.id, {
    token: ctx.adminAuth, body: { revision: record.revision, data: { [docs.fieldId]: '[]' } },
  });
  assert.equal((await gsearch(ctx.adminAuth, { q: 'OLDVERSIONTOKEN' })).count, '0');
  const orphaned = await request('/apps/' + app.id + '/files/' + file.id + '/extraction', { token: ctx.adminAuth });
  assert.equal(orphaned.status, 404);

  // A fresh upload carries the next version of the document.
  const file2 = await upload(ctx.adminAuth, app.id, 'versioned2.txt', 'text/plain',
    Buffer.from('REPLACEMENTTOKEN', 'utf8'));
  const relinked = await req(200, 'PUT', '/apps/' + app.id + '/records/' + record.id, {
    token: ctx.adminAuth, body: { revision: unlinked.revision, data: { [docs.fieldId]: JSON.stringify([file2.id]) } },
  });
  assert.ok(relinked.id);
  await sync(ctx.adminAuth);
  assert.equal((await gsearch(ctx.adminAuth, { q: 'REPLACEMENTTOKEN' })).count, '1');

  // Replace the stored bytes and the recorded version (a new content
  // version of the same file). The old text must vanish immediately --
  // the extraction row no longer matches files.sha256 -- and the new
  // text must not appear until the pipeline extracts the new version.
  const storage = new LocalStorageAdapter(join(process.cwd(), 'attachments'));
  const key = [ctx.admin.tenantId, app.id, file2.id, 1].join('/').toLowerCase();
  const newBytes = Buffer.from('NEWVERSIONTOKEN', 'utf8');
  await storage.remove(key);
  const { sha256 } = await storage.put(key, newBytes);
  await dbQuery('UPDATE files SET sha256 = $1, bytes = $2 WHERE tenant_id = $3 AND id = $4',
    [sha256, newBytes.length, ctx.admin.tenantId, file2.id]);
  assert.equal((await gsearch(ctx.adminAuth, { q: 'REPLACEMENTTOKEN' })).count, '0');
  assert.equal((await gsearch(ctx.adminAuth, { q: 'NEWVERSIONTOKEN' })).count, '0');
  assert.equal((await extraction(ctx.adminAuth, app.id, file2.id)).status, 'pending');

  await sync(ctx.adminAuth);
  assert.equal((await gsearch(ctx.adminAuth, { q: 'NEWVERSIONTOKEN' })).count, '1');
  assert.equal((await gsearch(ctx.adminAuth, { q: 'REPLACEMENTTOKEN' })).count, '0');
  const status = await extraction(ctx.adminAuth, app.id, file2.id);
  assert.equal(status.status, 'done');
  const [row] = await dbQuery('SELECT sha256 FROM file_extractions WHERE tenant_id = $1 AND file_id = $2',
    [ctx.admin.tenantId, file2.id]);
  assert.equal(row.sha256, sha256);
});

test('R5B-05 pipeline size cap is explicit and attachments survive an index rebuild', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminAuth, 'r5b-guards');
  const docs = await addField(ctx.adminAuth, app.id, 'docs', 'attachment');
  await publish(ctx.adminAuth, app.id);

  // A file whose recorded size exceeds the 20MB extraction-pipeline cap:
  // the pipeline must refuse it with an explicit reason, without reading
  // storage (the upload limits stay lower; this cap is the pipeline's own).
  const hugeId = randomUUID();
  await dbQuery(
    `INSERT INTO files (tenant_id, app_id, id, uploaded_by, name, content_type, bytes, sha256, state, reference_count)
     VALUES ($1, $2, $3, $4, 'huge.txt', 'text/plain', 21000000, $5, 'ATTACHED', 1)`,
    [ctx.admin.tenantId, app.id, hugeId, ctx.admin.userId, 'f'.repeat(64)]);

  const docx = await upload(ctx.adminAuth, app.id, 'keep.docx', DOCX, await fixture('r5b-sample.docx'));
  await createRecord(ctx.adminAuth, app.id, { [docs.fieldId]: JSON.stringify([docx.id]) });
  await sync(ctx.adminAuth);

  const [hugeRow] = await dbQuery(
    'SELECT status, reason_code FROM file_extractions WHERE tenant_id = $1 AND file_id = $2',
    [ctx.admin.tenantId, hugeId]);
  assert.deepEqual(hugeRow, { status: 'failed', reason_code: 'file_too_large' });

  assert.equal((await gsearch(ctx.adminAuth, { q: '添付文書トークン' })).count, '1');
  await req(200, 'POST', '/search/admin/rebuild', { token: ctx.adminAuth, body: {} });
  await sync(ctx.adminAuth);
  const after = await gsearch(ctx.adminAuth, { q: '添付文書トークン' });
  assert.equal(after.count, '1');
  assert.ok(after.items[0].sources.some(({ kind, fileName }) => kind === 'attachment' && fileName === 'keep.docx'));
});

test('R5B-06 subtable attachment bodies are searchable through the table field', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminAuth, 'r5b-subtable');
  const childSku = randomUUID();
  const childProof = randomUUID();
  const lines = await req(201, 'POST', '/apps/' + app.id + '/fields', {
    token: ctx.adminAuth,
    body: {
      code: 'lines', name: 'Lines', type: 'table',
      table: {
        fields: [
          { fieldId: childSku, code: 'sku', name: 'SKU', type: 'text', required: true, uniqueValue: false, options: [] },
          { fieldId: childProof, code: 'proof', name: 'Proof', type: 'attachment', required: false, uniqueValue: false, options: [] },
        ],
        minRows: 0, maxRows: 25, addRows: true, deleteRows: true, reorderRows: true,
      },
    },
  });
  await publish(ctx.adminAuth, app.id);
  const file = await upload(ctx.adminAuth, app.id, 'proof.txt', 'text/plain',
    Buffer.from('サブテーブル添付トークン', 'utf8'));
  const record = await createRecord(ctx.adminAuth, app.id, {
    [lines.fieldId]: JSON.stringify([
      { rowId: randomUUID(), data: { [childSku]: 'A-1', [childProof]: JSON.stringify([file.id]) } },
    ]),
  });
  await sync(ctx.adminAuth);
  const found = await gsearch(ctx.adminAuth, { q: 'サブテーブル添付トークン' });
  assert.equal(found.count, '1');
  assert.equal(found.items[0].recordId, record.id);
  const source = found.items[0].sources.find(({ kind }) => kind === 'attachment');
  assert.ok(source);
  assert.equal(source.fileName, 'proof.txt');
  assert.equal(source.fieldId, lines.fieldId);
});

test('R5B-07 claim generations: one winner per version, stale reclaim, late commit discarded', async () => {
  const ctx = await setup();
  const context = { tenantId: ctx.admin.tenantId, userId: ctx.admin.userId };
  const svcA = new AttachmentExtractionService();
  const svcB = new AttachmentExtractionService();
  const app = await makeApp(ctx.adminAuth, 'r5b-claims');
  const docs = await addField(ctx.adminAuth, app.id, 'docs', 'attachment');
  await publish(ctx.adminAuth, app.id);

  // Two workers racing over the same six candidates: the atomic claim
  // must give each file version to exactly one of them.
  const files = [];
  for (let i = 0; i < 6; i++) {
    files.push(await upload(ctx.adminAuth, app.id, 'claim-' + i + '.txt', 'text/plain',
      Buffer.from('CLAIMTOKEN' + i, 'utf8')));
  }
  await createRecord(ctx.adminAuth, app.id, { [docs.fieldId]: JSON.stringify(files.map(({ id }) => id)) });
  const [a, b] = await Promise.all([svcA.process(context, 6), svcB.process(context, 6)]);
  assert.equal(a.processed + b.processed, 6, JSON.stringify({ a, b }));
  assert.equal(a.done + b.done, 6);
  await sync(ctx.adminAuth);
  assert.equal((await gsearch(ctx.adminAuth, { q: 'CLAIMTOKEN3' })).count, '1');

  // Stale reclaim: plant an abandoned claim (11 minutes old) for a fresh
  // file; the next pass must reclaim it under a NEW token and finish it.
  const stale = await upload(ctx.adminAuth, app.id, 'stale.txt', 'text/plain',
    Buffer.from('STALETOKEN', 'utf8'));
  const staleRecord = await createRecord(ctx.adminAuth, app.id, { [docs.fieldId]: JSON.stringify([stale.id]) });
  const oldToken = randomUUID();
  await dbQuery(
    `INSERT INTO file_extractions (tenant_id, app_id, file_id, sha256, status, claim_token, extracted_chars, updated_at)
     SELECT tenant_id, app_id, id, sha256, 'processing', $3, 0, now() - interval '11 minutes'
     FROM files WHERE tenant_id = $1 AND id = $2`,
    [ctx.admin.tenantId, stale.id, oldToken]);
  const reclaimed = await svcA.process(context, 5);
  assert.equal(reclaimed.done, 1);
  const [row] = await dbQuery(
    'SELECT status, claim_token FROM file_extractions WHERE tenant_id = $1 AND file_id = $2',
    [ctx.admin.tenantId, stale.id]);
  assert.equal(row.status, 'done');
  assert.notEqual(row.claim_token, oldToken);
  assert.ok(staleRecord.id);

  // The abandoned worker's late commit (old token) must be discarded:
  // no status change and no new search-index event.
  const [fileRow] = await dbQuery('SELECT sha256 FROM files WHERE tenant_id = $1 AND id = $2',
    [ctx.admin.tenantId, stale.id]);
  const eventsBefore = await dbQuery('SELECT count(*)::int AS n FROM search_index_outbox WHERE tenant_id = $1',
    [ctx.admin.tenantId]);
  await svcA.commitOutcome(context,
    { appId: app.id, fileId: stale.id, name: 'stale.txt', contentType: 'text/plain', bytes: 9, sha256: fileRow.sha256 },
    oldToken,
    { status: 'failed', reasonCode: 'parse_error', text: '', truncated: false });
  const [rowAfter] = await dbQuery(
    'SELECT status, claim_token FROM file_extractions WHERE tenant_id = $1 AND file_id = $2',
    [ctx.admin.tenantId, stale.id]);
  assert.equal(rowAfter.status, 'done');
  assert.equal(rowAfter.claim_token, row.claim_token);
  const eventsAfter = await dbQuery('SELECT count(*)::int AS n FROM search_index_outbox WHERE tenant_id = $1',
    [ctx.admin.tenantId]);
  assert.equal(eventsAfter[0].n, eventsBefore[0].n);
});

test('R5B-08 hostile documents: lying zip bomb capped mid-expansion, slow pdf hard-timed-out', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminAuth, 'r5b-hostile');
  const docs = await addField(ctx.adminAuth, app.id, 'docs', 'attachment');
  await publish(ctx.adminAuth, app.id);

  // Zip bomb: word/document.xml really inflates to ~73MB but the archive
  // declares 1000 bytes. The pass-1 metadata pre-check must be fooled
  // (asserted), so only the streaming byte counter can stop it.
  const docXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>'
    + 'x'.repeat(70 * 1024 * 1024)
    + '</w:t></w:r></w:p></w:body></w:document>';
  const honest = zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    '_rels/.rels': strToU8('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>'),
    'word/document.xml': strToU8(docXml),
  }, { level: 6 });
  const bomb = patchDeclaredSizes(honest, 'word/document.xml', 1000);
  const declared = [];
  unzipSync(bomb, { filter: (file) => { declared.push([file.name, file.originalSize]); return false; } });
  assert.equal(declared.find(([name]) => name === 'word/document.xml')[1], 1000);

  const evil = await upload(ctx.adminAuth, app.id, 'evil.docx', DOCX, bomb);
  const good = await upload(ctx.adminAuth, app.id, 'good.txt', 'text/plain', Buffer.from('GOODAFTERBOMB', 'utf8'));
  await createRecord(ctx.adminAuth, app.id, { [docs.fieldId]: JSON.stringify([evil.id, good.id]) });
  await sync(ctx.adminAuth);
  const evilStatus = await extraction(ctx.adminAuth, app.id, evil.id);
  assert.equal(evilStatus.status, 'failed');
  assert.equal(evilStatus.reasonCode, 'archive_too_large');
  assert.equal((await extraction(ctx.adminAuth, app.id, good.id)).status, 'done');
  assert.equal((await gsearch(ctx.adminAuth, { q: 'GOODAFTERBOMB' })).count, '1');

  // Slow PDF under a tiny parse budget, driven in-process: the worker is
  // hard-terminated, the outcome is parse_timeout, and the pipeline is
  // not poisoned -- a replacement version extracts normally afterwards.
  const slow = await upload(ctx.adminAuth, app.id, 'slow.pdf', 'application/pdf',
    makeMultiPagePdf('SLOWPDFTOKEN', 600));
  const record = await createRecord(ctx.adminAuth, app.id, { [docs.fieldId]: JSON.stringify([slow.id]) });
  assert.ok(record.id);
  const svc = new AttachmentExtractionService();
  const context = { tenantId: ctx.admin.tenantId, userId: ctx.admin.userId };
  process.env.SUZUBASE_PARSE_TIMEOUT_MS = '200';
  let rushed;
  try {
    rushed = await svc.process(context, 5);
  } finally {
    delete process.env.SUZUBASE_PARSE_TIMEOUT_MS;
  }
  assert.equal(rushed.processed, 1);
  assert.equal(rushed.failed, 1);
  const timedOut = await extraction(ctx.adminAuth, app.id, slow.id);
  assert.equal(timedOut.status, 'failed');
  assert.equal(timedOut.reasonCode, 'parse_timeout');

  const storage = new LocalStorageAdapter(join(process.cwd(), 'attachments'));
  const key = [ctx.admin.tenantId, app.id, slow.id, 1].join('/').toLowerCase();
  const small = makePdf('SLOWPDFTOKEN');
  await storage.remove(key);
  const { sha256 } = await storage.put(key, small);
  await dbQuery('UPDATE files SET sha256 = $1, bytes = $2 WHERE tenant_id = $3 AND id = $4',
    [sha256, small.length, ctx.admin.tenantId, slow.id]);
  const patient = await svc.process(context, 5);
  assert.equal(patient.done, 1);
  await sync(ctx.adminAuth);
  assert.equal((await gsearch(ctx.adminAuth, { q: 'SLOWPDFTOKEN' })).count, '1');
});
