const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { test } = require('node:test');
const { addField, createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');

// R6-6B restore pressure: a record with 200 subtable rows and 10 attachments
// must restore exactly, survive a concurrent write race with a single winner,
// and roll back completely when a failure is injected mid-transaction.
const ROWS = 200;
const FILES = 10;

async function withSql(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

async function fixture() {
  const owner = await provision();
  const token = await login(owner);
  const app = await createApp(token, 'r6c-stress');
  const base = '/apps/' + app.id;
  const name = await addField(token, app.id, 'name', 'text');
  const sku = randomUUID();
  const qty = randomUUID();
  const table = await expectRequest(201, base + '/fields', {
    method: 'POST', token,
    body: {
      code: 'lines', name: 'Lines', type: 'table',
      table: {
        fields: [
          { fieldId: sku, name: 'SKU', code: 'sku', type: 'text', required: true },
          { fieldId: qty, name: 'Qty', code: 'qty', type: 'number', required: true },
        ],
        minRows: 0, maxRows: 500, addRows: true, deleteRows: true, reorderRows: true,
      },
    },
  });
  const files = await addField(token, app.id, 'docs', 'attachment');
  await publish(token, app.id);
  // The per-app attachment cap defaults to 5; the stress fixture needs 10.
  await expectRequest(200, base + '/settings', {
    method: 'PATCH', token, body: { attachmentMaxCount: 20 },
  });
  const origin = process.env.TEST_API_URL ?? 'http://127.0.0.1:13000';
  const fileIds = [];
  for (let i = 0; i < FILES; i++) {
    const posted = await fetch(new URL(base + '/files?' + new URLSearchParams({
      name: 'doc-' + i + '.pdf', type: 'application/pdf',
    }), origin), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('%PDF-1.4\n%%EOF\n'),
    });
    assert.equal(posted.status, 201);
    fileIds.push((await posted.json()).id);
  }
  const rows = Array.from({ length: ROWS }, (_, i) => ({
    rowId: randomUUID(), data: { [sku]: 'SKU-' + i, [qty]: String(i + 1) },
  }));
  const record = await expectRequest(201, base + '/records', {
    method: 'POST', token,
    body: { data: { [name.fieldId]: 'v1', [table.fieldId]: JSON.stringify(rows), [files.fieldId]: JSON.stringify(fileIds) } },
  });
  return { owner, token, app, base, name, table, files, sku, qty, rows, fileIds, record };
}

const parseRows = (record, table) => JSON.parse(record.data[table.fieldId]);
const parseFiles = (record, files) => JSON.parse(record.data[files.fieldId]);

test('R6C-B4 restore rewinds 200 subtable rows and 10 attachments exactly', { timeout: 180000 }, async () => {
  const ctx = await fixture();
  const entry = ctx.base + '/records/' + ctx.record.id;
  // v2: rename, drop one row, change a qty, drop half the attachments.
  const v2rows = ctx.rows.slice(1).map((row, i) => i === 0
    ? { ...row, data: { ...row.data, [ctx.qty]: '999' } } : row);
  const v2 = await expectRequest(200, entry, {
    method: 'PUT', token: ctx.token,
    body: {
      revision: ctx.record.revision,
      data: {
        [ctx.name.fieldId]: 'v2', [ctx.table.fieldId]: JSON.stringify(v2rows),
        [ctx.files.fieldId]: JSON.stringify(ctx.fileIds.slice(0, 5)),
      },
    },
  });
  assert.equal(parseRows(v2, ctx.table).length, ROWS - 1);
  const restored = await expectRequest(201, entry + '/restore-revision', {
    method: 'POST', token: ctx.token,
    body: { revision: v2.revision, targetRevision: 1 },
  });
  assert.equal(restored.data[ctx.name.fieldId], 'v1');
  assert.deepEqual(parseRows(restored, ctx.table), ctx.rows);
  assert.deepEqual(parseFiles(restored, ctx.files), ctx.fileIds);
  const history = await expectRequest(200, entry + '/history', { token: ctx.token });
  assert.equal(history.events.at(-1).kind, 'restored');
  assert.equal(history.events.at(-1).restoredFromRevision, 1);
});

test('R6C-B5 concurrent restore vs update: exactly one winner, state stays whole', { timeout: 180000 }, async () => {
  const ctx = await fixture();
  const entry = ctx.base + '/records/' + ctx.record.id;
  const v2 = await expectRequest(200, entry, {
    method: 'PUT', token: ctx.token,
    body: {
      revision: ctx.record.revision,
      data: {
        [ctx.name.fieldId]: 'v2', [ctx.table.fieldId]: JSON.stringify(ctx.rows),
        [ctx.files.fieldId]: JSON.stringify(ctx.fileIds),
      },
    },
  });
  const [restore, update] = await Promise.all([
    request(entry + '/restore-revision', {
      method: 'POST', token: ctx.token,
      body: { revision: v2.revision, targetRevision: 1 },
    }),
    request(entry, {
      method: 'PUT', token: ctx.token,
      body: {
        revision: v2.revision,
        data: {
          [ctx.name.fieldId]: 'concurrent', [ctx.table.fieldId]: JSON.stringify(ctx.rows),
          [ctx.files.fieldId]: JSON.stringify(ctx.fileIds),
        },
      },
    }),
  ]);
  const winners = [restore, update].filter((r) => r.status === 200 || r.status === 201);
  const losers = [restore, update].filter((r) => r.status === 409);
  assert.equal(winners.length, 1, 'restore=' + restore.status + ' update=' + update.status);
  assert.equal(losers.length, 1, 'restore=' + restore.status + ' update=' + update.status);
  const final = await expectRequest(200, entry, { token: ctx.token });
  assert.equal(final.revision, v2.revision + 1);
  assert.ok(['v1', 'concurrent'].includes(final.data[ctx.name.fieldId]),
    'final state is one whole outcome: ' + final.data[ctx.name.fieldId]);
  assert.deepEqual(parseRows(final, ctx.table), ctx.rows);
  assert.deepEqual(parseFiles(final, ctx.files), ctx.fileIds);
});

test('R6C-B6 injected mid-restore failure rolls back record and history completely', { timeout: 180000 }, async () => {
  const ctx = await fixture();
  const entry = ctx.base + '/records/' + ctx.record.id;
  const v2 = await expectRequest(200, entry, {
    method: 'PUT', token: ctx.token,
    body: {
      revision: ctx.record.revision,
      data: {
        [ctx.name.fieldId]: 'v2', [ctx.table.fieldId]: JSON.stringify(ctx.rows),
        [ctx.files.fieldId]: JSON.stringify(ctx.fileIds),
      },
    },
  });
  const historyBefore = await expectRequest(200, entry + '/history', { token: ctx.token });
  await withSql((db) => db.query(`
    CREATE OR REPLACE FUNCTION r6c_fail_restore() RETURNS trigger AS $f$
    BEGIN RAISE EXCEPTION 'r6c injected failure'; END $f$ LANGUAGE plpgsql;
    CREATE TRIGGER r6c_fail_restore BEFORE UPDATE ON records
    FOR EACH ROW WHEN (OLD.id = '${ctx.record.id}') EXECUTE FUNCTION r6c_fail_restore();
  `));
  try {
    const failed = await request(entry + '/restore-revision', {
      method: 'POST', token: ctx.token,
      body: { revision: v2.revision, targetRevision: 1 },
    });
    assert.equal(failed.status, 500, JSON.stringify(failed.body));
  } finally {
    await withSql((db) => db.query('DROP TRIGGER IF EXISTS r6c_fail_restore ON records'));
  }
  const after = await expectRequest(200, entry, { token: ctx.token });
  assert.equal(after.revision, v2.revision);
  assert.equal(after.data[ctx.name.fieldId], 'v2');
  assert.deepEqual(parseRows(after, ctx.table), ctx.rows);
  const historyAfter = await expectRequest(200, entry + '/history', { token: ctx.token });
  assert.equal(historyAfter.events.length, historyBefore.events.length);
  // And the same restore succeeds once the fault is gone.
  const restored = await expectRequest(201, entry + '/restore-revision', {
    method: 'POST', token: ctx.token,
    body: { revision: v2.revision, targetRevision: 1 },
  });
  assert.equal(restored.data[ctx.name.fieldId], 'v1');
});
