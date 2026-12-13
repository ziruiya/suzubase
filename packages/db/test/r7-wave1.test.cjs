const assert = require('node:assert/strict');
const { test } = require('node:test');
const { addField, createApp, expectRequest, login, provision, publish } = require('./support.cjs');

// R7 wave 1 (P2 thumbnails; print and F5 are web-surface features with
// browser coverage in test/browser/r7-wave1.test.cjs).
// Real image fixtures, generated with the same pure-JS codecs the API
// ships (pngjs / jpeg-js): PNG 120x80, JPEG 120x90.
const PNG_BYTES = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAHgAAABQCAYAAADSm7GJAAABYUlEQVR4Ae3BgQ2AAAgDsDp2uJ/rH4T24f2CIBgEQRAEQTAIgiAIgmAQBEEQBMEgCIIgCIJBEARBEASDIAiCIAgGQRAEQRAMgiAIgiAYBEEQBEEwCIIgCIJgEARBEATBIAiCIAiCQRAEQRAEgyAIgiAIBkEQ1DiL1TiLVZ3FapzFapzFapzFapzFqs5iNc5iNc5iNc5iNc5iNc5iVWexGmexGmexGmexGmexqrNYjbNYjbNYjbNYjbNY1Vmsxlmsxlmsxlmsxlmsxlms6ixW4yxW4yxW4yxW4yxWdRarcRarcRarcRarcRarOovVOIvVOIvVOIvVOIvVOItVncVqnMVqnMVqnMVqnMWqzmI1zmI1zmI1zmI1zmJVZ7EaZ7EaZ7EaZ7EaZ7EaZ7Gqs1iNs1iNs1iNs1iNs1jVWazGWazGWazGWazGWazqLFbjLFbjLFbjLFbjLFbjLFZ1FqtxFvsBfL4EttNYCeAAAAAASUVORK5CYII=', 'base64');
const JPEG_BYTES = Buffer.from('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', 'base64');
const PDF_BYTES = Buffer.from('%PDF-1.4\n%%EOF\n');

const origin = process.env.TEST_API_URL ?? 'http://api:3000';

function pngSize(buffer) {
  assert.equal(buffer.toString('ascii', 12, 16), 'IHDR');
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function jpegSize(buffer) {
  assert.equal(buffer[0], 0xff);
  assert.equal(buffer[1], 0xd8);
  let offset = 2;
  while (offset < buffer.length - 9) {
    if (buffer[offset] !== 0xff) { offset += 1; continue; }
    const marker = buffer[offset + 1];
    if (marker === 0xc0 || marker === 0xc2) {
      return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) { offset += 2; continue; }
    offset += 2 + buffer.readUInt16BE(offset + 2);
  }
  throw new Error('SOF marker not found');
}

async function fixture() {
  const owner = await provision();
  const outsider = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const outsiderToken = await login(outsider);
  const app = await createApp(token);
  const field = await addField(token, app.id, 'photo', 'attachment');
  await publish(token, app.id);
  const base = '/apps/' + app.id;
  const upload = async (name, type, body) => {
    const response = await fetch(new URL(base + '/files?' + new URLSearchParams({ name, type }), origin), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream' },
      body,
    });
    assert.equal(response.status, 201, name);
    return response.json();
  };
  const attach = async (fileId) => expectRequest(201, base + '/records', {
    method: 'POST', token, body: { data: { [field.fieldId]: JSON.stringify([fileId]) } },
  });
  const get = async (path, auth = token) => {
    const response = await fetch(new URL(path, origin), { headers: { Authorization: 'Bearer ' + auth } });
    return { status: response.status, type: response.headers.get('content-type'), body: Buffer.from(await response.arrayBuffer()) };
  };
  return { token, outsiderToken, app, field, base, upload, attach, get };
}

test('W1-01 PNG thumbnail: downscales to the requested tier, never upscales', async () => {
  const { base, upload, attach, get } = await fixture();
  const file = await upload('photo.png', 'image/png', PNG_BYTES);
  await attach(file.id);
  const thumb = await get(base + '/files/' + file.id + '/thumbnail?size=50');
  assert.equal(thumb.status, 200);
  assert.match(thumb.type, /image\/png/);
  assert.deepEqual(pngSize(thumb.body), { width: 50, height: 33 });
  const large = await get(base + '/files/' + file.id + '/thumbnail?size=500');
  assert.equal(large.status, 200);
  assert.deepEqual(large.body, PNG_BYTES);
  const fallback = await get(base + '/files/' + file.id + '/thumbnail');
  assert.equal(fallback.status, 200);
  assert.deepEqual(fallback.body, PNG_BYTES);
});

test('W1-02 JPEG thumbnail: downscales, keeps JPEG format', async () => {
  const { base, upload, attach, get } = await fixture();
  const file = await upload('photo.jpg', 'image/jpeg', JPEG_BYTES);
  await attach(file.id);
  const thumb = await get(base + '/files/' + file.id + '/thumbnail?size=50');
  assert.equal(thumb.status, 200);
  assert.match(thumb.type, /image\/jpeg/);
  assert.deepEqual(jpegSize(thumb.body), { width: 50, height: 38 });
});

test('W1-03 thumbnail denial surfaces match the download ones', async () => {
  const { base, upload, attach, get, outsiderToken } = await fixture();
  const pdf = await upload('doc.pdf', 'application/pdf', PDF_BYTES);
  await attach(pdf.id);
  assert.equal((await get(base + '/files/' + pdf.id + '/thumbnail')).status, 404);
  const stray = await upload('stray.png', 'image/png', PNG_BYTES);
  assert.equal((await get(base + '/files/' + stray.id + '/thumbnail')).status, 404);
  const png = await upload('photo.png', 'image/png', PNG_BYTES);
  await attach(png.id);
  assert.equal((await get(base + '/files/' + png.id + '/thumbnail', outsiderToken)).status, 404);
  assert.equal((await get(base + '/files/' + png.id + '/thumbnail?size=51')).status, 400);
  assert.equal((await get(base + '/files/00000000-0000-4000-8000-000000000000/thumbnail')).status, 404);
});

test('W1-04 thumbnailsEnabled switch gates thumbnail supply only', async () => {
  const { token, base, upload, attach, get } = await fixture();
  const file = await upload('photo.png', 'image/png', PNG_BYTES);
  await attach(file.id);
  const before = await expectRequest(200, base, { token });
  assert.equal(before.thumbnailsEnabled, true);
  await expectRequest(200, base + '/settings', { method: 'PATCH', token, body: { thumbnailsEnabled: false } });
  const off = await expectRequest(200, base, { token });
  assert.equal(off.thumbnailsEnabled, false);
  assert.equal((await get(base + '/files/' + file.id + '/thumbnail')).status, 404);
  const download = await get(base + '/files/' + file.id);
  assert.equal(download.status, 200);
  assert.deepEqual(download.body, PNG_BYTES);
  await expectRequest(200, base + '/settings', { method: 'PATCH', token, body: { thumbnailsEnabled: true } });
  assert.equal((await get(base + '/files/' + file.id + '/thumbnail')).status, 200);
});

test('W1-05 header probe rejects oversized canvases before decode; responses are no-store', async () => {
  const { token, base, upload, attach } = await fixture();
  // PNG whose IHDR declares 10000x6000 (60MP) over a tiny body: the probe
  // must reject it from the header alone, before any pixel decode.
  const bombPng = Buffer.from(PNG_BYTES);
  bombPng.writeUInt32BE(10000, 16);
  bombPng.writeUInt32BE(6000, 20);
  const bombPngFile = await upload('bomb.png', 'image/png', bombPng);
  await attach(bombPngFile.id);
  const bombResponse = await fetch(new URL(base + '/files/' + bombPngFile.id + '/thumbnail?size=150', origin), {
    headers: { Authorization: 'Bearer ' + token },
  });
  assert.equal(bombResponse.status, 404);
  // JPEG whose SOF0 declares 9000x9000 (81MP): same header-level rejection.
  const bombJpeg = Buffer.from(JPEG_BYTES);
  let offset = 2;
  while (offset < bombJpeg.length - 9) {
    if (bombJpeg[offset] !== 0xff) { offset += 1; continue; }
    const marker = bombJpeg[offset + 1];
    if (marker === 0xc0 || marker === 0xc2) {
      bombJpeg.writeUInt16BE(9000, offset + 5);
      bombJpeg.writeUInt16BE(9000, offset + 7);
      break;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) { offset += 2; continue; }
    offset += 2 + bombJpeg.readUInt16BE(offset + 2);
  }
  const bombJpegFile = await upload('bomb.jpg', 'image/jpeg', bombJpeg);
  await attach(bombJpegFile.id);
  const bombJpegResponse = await fetch(new URL(base + '/files/' + bombJpegFile.id + '/thumbnail?size=150', origin), {
    headers: { Authorization: 'Bearer ' + token },
  });
  assert.equal(bombJpegResponse.status, 404);
  // W1-CODE-02: a normal thumbnail response must be no-store so a browser
  // can never serve it after access is revoked.
  const okFile = await upload('ok.png', 'image/png', PNG_BYTES);
  await attach(okFile.id);
  const okResponse = await fetch(new URL(base + '/files/' + okFile.id + '/thumbnail?size=150', origin), {
    headers: { Authorization: 'Bearer ' + token },
  });
  assert.equal(okResponse.status, 200);
  assert.equal(okResponse.headers.get('cache-control'), 'private, no-store');
});

test('W1-06 search windows traverse all matches, honor category, and cap at 10000', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'r7w1-search');
  const base = '/apps/' + app.id;
  const tag = await expectRequest(201, base + '/fields', {
    method: 'POST', token, body: { name: 'tag', code: 'tag', type: 'text', searchMode: 'name' },
  });
  await publish(token, app.id);
  const CAT = '11111111-1111-4111-8111-111111111111';
  await expectRequest(200, base + '/draft/categories', {
    method: 'PUT', token,
    body: { enabled: true, nodes: [{ id: CAT, parentId: null, name: 'Cat', sortOrder: 0 }] },
  });
  await publish(token, app.id);
  for (let i = 0; i < 120; i += 1) {
    await expectRequest(201, base + '/records', {
      method: 'POST', token,
      body: { data: { [tag.fieldId]: 'BulkPrint' }, ...(i < 30 && { categoryIds: [CAT] }) },
    });
  }
  const search = (extra) => new URLSearchParams({ field: tag.fieldId, query: 'BulkPrint', mode: 'exact', ...extra });
  const get = async (params) => {
    const response = await fetch(new URL(base + '/records/search?' + params, origin), {
      headers: { Authorization: 'Bearer ' + token },
    });
    return { status: response.status, body: JSON.parse(await response.text()) };
  };
  // Default window stays 50 (existing UI contract), total is reported.
  const first = await get(search({}));
  assert.equal(first.status, 200);
  assert.equal(first.body.items.length, 50);
  assert.equal(first.body.count, '120');
  // Windowed traversal collects every match exactly once.
  const seen = new Set();
  for (const offset of [0, 50, 100]) {
    const page = await get(search({ limit: '50', offset: String(offset) }));
    assert.equal(page.status, 200);
    assert.equal(page.body.count, '120');
    for (const item of page.body.items) seen.add(item.id);
  }
  assert.equal(seen.size, 120);
  // Category narrows inside the same authorized search.
  const categorized = await get(search({ category: CAT, limit: '200' }));
  assert.equal(categorized.status, 200);
  assert.equal(categorized.body.count, '30');
  assert.equal(categorized.body.items.length, 30);
  const unknownCategory = await get(search({ category: '22222222-2222-4222-8222-222222222222' }));
  assert.equal(unknownCategory.status, 400);
  // The window cap is enforced: offset+limit must stay within 10000.
  const atCap = await get(search({ limit: '200', offset: '9800' }));
  assert.equal(atCap.status, 200);
  assert.equal(atCap.body.items.length, 0);
  const beyondCap = await get(search({ limit: '200', offset: '9900' }));
  assert.equal(beyondCap.status, 400);
});

test('W1-07 traversal over 10001 matches stops at the 10000 print cap', async () => {
  const { Client } = require('pg');
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'r7w1-seed');
  const base = '/apps/' + app.id;
  const tag = await expectRequest(201, base + '/fields', {
    method: 'POST', token, body: { name: 'tag', code: 'tag', type: 'text', searchMode: 'name' },
  });
  await publish(token, app.id);
  const db = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await db.connect();
  try {
    const { rows: [appRow] } = await db.query(
      'SELECT published_schema_version FROM apps WHERE tenant_id=$1 AND id=$2', [owner.tenantId, app.id]);
    // History-consistent seeding (the P3-C backfill fixture convention):
    // bulk rows bypass the API, so their 'created' history events are
    // inserted with them -- the audit tool samples formal-population
    // records against their events (B2B-P3-4 root cause, 2026-12-13).
    await db.query(
      `WITH inserted AS (
         INSERT INTO records (tenant_id, app_id, id, record_no, data, schema_version, revision, status, created_by, updated_by)
         SELECT $1, $2, gen_random_uuid(), n, jsonb_build_object($3::text, 'SeedPrint'), $4, 1, 'active', $5, $5
         FROM generate_series(1, 10001) AS n
         RETURNING id, data
       )
       INSERT INTO record_events (tenant_id, app_id, event_id, record_id, record_revision, schema_version, actor_id, source, kind, changes, snapshot_data)
       SELECT $1, $2, gen_random_uuid(), id, 1, $4, $5, 'api', 'created', '[]'::jsonb, data FROM inserted`,
      [owner.tenantId, app.id, tag.fieldId, appRow.published_schema_version, owner.userId]);
    await db.query(
      `INSERT INTO record_search_values (tenant_id, app_id, record_id, field_id, kind, value)
       SELECT tenant_id, app_id, id, $3, 'name', 'seedprint' FROM records WHERE tenant_id=$1 AND app_id=$2`,
      [owner.tenantId, app.id, tag.fieldId]);
    // Bulk SQL seeding bypasses the app, so refresh planner statistics
    // exactly like the R5 search-performance harness does; without this
    // the planner picks a catastrophic plan for the new app's slice.
    await db.query('ANALYZE records');
    await db.query('ANALYZE record_search_values');
  } finally {
    await db.end();
  }
  // The exact loop ListPrint runs: windows of 200 until the cap, with
  // the client's bounded retry on the endpoint's designed 503 (statement
  // budget exceeded under load; the window fetch is idempotent).
  let collected = 0;
  let total = 0;
  for (let offset = 0; offset < 10000; offset += 200) {
    let response;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      response = await fetch(new URL(base + '/records/search?' + new URLSearchParams({
        field: tag.fieldId, query: 'SeedPrint', mode: 'exact', limit: '200', offset: String(offset),
      }), origin), { headers: { Authorization: 'Bearer ' + token } });
      if (response.status !== 503) break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    assert.equal(response.status, 200);
    const page = JSON.parse(await response.text());
    total = Number(page.count);
    collected += page.items.length;
    if (page.items.length < 200) break;
  }
  assert.equal(total, 10001);
  assert.equal(collected, 10000);
});
