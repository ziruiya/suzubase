const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { Client } = require('../../packages/db/node_modules/pg');
const { chromium } = require('playwright');
const { zipSync, strToU8 } = require('../../apps/api/node_modules/fflate');
const {
  addField, configureRuntime, createApp, expectRequest, login, provision, publish, request,
} = require('../../packages/db/test/support.cjs');

configureRuntime();
const apiOrigin = process.env.TEST_API_URL ?? 'http://127.0.0.1:3000';
const webOrigin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';
const evidenceDir = join(__dirname, '..', '..', 'exceed-evidence', 'core-b1');
mkdirSync(evidenceDir, { recursive: true });

// CORE-B1 (contract SB-CORE-20261219 SS4): "publish makes a new app usable
// by everyone in the workspace" -- the six product creation funnels start
// with the colleague-sharing preset on the draft, the first publish
// carries it, ZIP import stays faithful to the source package, and a
// members-only space placement is an explicit, confirmed exception.

async function db(sqlText, params) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return (await client.query(sqlText, params)).rows; } finally { await client.end(); }
}

async function listApps(token) {
  const body = await expectRequest(200, '/apps', { token });
  return Array.isArray(body) ? body : body.apps ?? [];
}

async function listRecords(token, appId) {
  const { body } = await request(`/apps/${appId}/records`, { token });
  return body?.records ?? body?.items ?? (Array.isArray(body) ? body : []);
}

async function addFieldFull(token, appId, code, type, extra = {}) {
  return expectRequest(201, `/apps/${appId}/fields`, {
    method: 'POST', token, body: { code, name: code, type, ...extra },
  });
}

async function raw(token, path, { method = 'GET', body, contentType } = {}) {
  const response = await fetch(new URL(path, apiOrigin), {
    method,
    headers: {
      ...(token && { Authorization: 'Bearer ' + token }),
      ...(contentType && { 'Content-Type': contentType }),
      ...(body && !contentType && { 'Content-Type': 'application/json' }),
    },
    body: body ? (contentType ? body : JSON.stringify(body)) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* binary */ }
  return { status: response.status, body: parsed, raw: text };
}

test('B1-01/B1-02 from-scratch: unpublished invisible, one publish makes everyone view+create', async () => {
  const tenantId = (await provision({})).tenantId;
  const a = await provision({ tenantId });
  const b = await provision({ tenantId, canCreateApps: false });
  const aToken = await login(a);
  const bToken = await login(b);

  const app = await createApp(aToken, 'b1-scratch');
  assert.notEqual(app.draftSchemaVersion, null, 'creation opens a draft carrying the default');
  const base = '/apps/' + app.id;

  // B1-01: before publish, B can neither discover nor read the app.
  assert.ok(!(await listApps(bToken)).some(({ id }) => id === app.id), 'unpublished app not in B list');
  assert.equal((await request(base, { token: bToken })).status, 404);

  const customer = await addFieldFull(aToken, app.id, 'customer', 'text', { required: true });
  const price = await addField(aToken, app.id, 'price', 'number');
  const qty = await addField(aToken, app.id, 'qty', 'number');

  // The impact statement prices the audience in, server-side.
  const impact = await expectRequest(201, base + '/publish/impact', { method: 'POST', token: aToken, body: {} });
  assert.equal(impact.audience.viewEveryone, true);
  assert.equal(impact.audience.createEveryone, true);
  assert.equal(impact.audience.spaceRestricted, false);

  await publish(aToken, app.id);

  // B1-02: B finds the app with no extra setting and records the first row.
  assert.ok((await listApps(bToken)).some(({ id }) => id === app.id), 'published app in B list');
  const created = await expectRequest(201, base + '/records', {
    method: 'POST', token: bToken,
    body: { data: { [customer.fieldId]: '試験顧客', [price.fieldId]: '250', [qty.fieldId]: '4' } },
  });
  assert.ok(created.id);
  const rows = await listRecords(aToken, app.id);
  assert.ok(rows.some((row) => row.id === created.id), 'A reads back the record B created');
});

test('B1-03 designer templates: sample-data publishes shared; draft template shares at first publish; explicit self stays restricted', async () => {
  const tenantId = (await provision({})).tenantId;
  const a = await provision({ tenantId });
  const b = await provision({ tenantId, canCreateApps: false });
  const aToken = await login(a);
  const bToken = await login(b);

  // (2) sampleData template: created already published, audience omitted.
  const sample = await expectRequest(201, '/apps/designer', {
    method: 'POST', token: aToken, body: { language: 'ja', templateId: 'customer', sampleData: true },
  });
  assert.equal((await request('/apps/' + sample.id, { token: bToken })).status, 200,
    'sample-data template app is visible to B immediately');

  // (7) template without sample data: draft first, shares at first publish.
  const draft = await expectRequest(201, '/apps/designer', {
    method: 'POST', token: aToken, body: { language: 'ja', templateId: 'deal' },
  });
  assert.equal((await request('/apps/' + draft.id, { token: bToken })).status, 404);
  await publish(aToken, draft.id);
  assert.equal((await request('/apps/' + draft.id, { token: bToken })).status, 200);

  // Explicit self: the restriction is honoured, not overridden by the default.
  const own = await expectRequest(201, '/apps/designer', {
    method: 'POST', token: aToken, body: { language: 'ja', templateId: 'deal', audience: 'self' },
  });
  await publish(aToken, own.id);
  assert.equal((await request('/apps/' + own.id, { token: bToken })).status, 404,
    'explicit audience=self keeps the app creator-only after publish');
});

test('B1-03 Excel/CSV funnels publish with the workspace default', async () => {
  const tenantId = (await provision({})).tenantId;
  const a = await provision({ tenantId });
  const b = await provision({ tenantId, canCreateApps: false });
  const aToken = await login(a);
  const bToken = await login(b);
  const columns = [
    { header: 'name', name: 'Name', type: 'text' },
    { header: 'price', name: 'Price', type: 'number' },
  ];

  const csv = Buffer.from('name,price\napple,100\n', 'utf-8').toString('base64');
  const fromCsv = await expectRequest(201, '/app-creation', {
    method: 'POST', token: aToken,
    body: { kind: 'csv', contentBase64: csv, name: 'CsvApp', code: 'b1-csv', columns },
  });
  assert.equal((await request('/apps/' + fromCsv.app.id, { token: bToken })).status, 200,
    'CSV-created app is visible to B right after creation');

  const sheet = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
    + '<row r="1"><c r="A1" t="inlineStr"><is><t>name</t></is></c><c r="B1" t="inlineStr"><is><t>price</t></is></c></row>'
    + '<row r="2"><c r="A2" t="inlineStr"><is><t>apple</t></is></c><c r="B2"><v>100</v></c></row>'
    + '</sheetData></worksheet>';
  const workbook = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
    + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + '<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>';
  const rels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>';
  const types = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>';
  const xlsx = Buffer.from(zipSync({
    '[Content_Types].xml': strToU8(types),
    'xl/workbook.xml': strToU8(workbook),
    'xl/_rels/workbook.xml.rels': strToU8(rels),
    'xl/worksheets/sheet1.xml': strToU8(sheet),
  })).toString('base64');
  const fromXlsx = await expectRequest(201, '/app-creation', {
    method: 'POST', token: aToken,
    body: { kind: 'xlsx', contentBase64: xlsx, name: 'XlsxApp', code: 'b1-xlsx', columns },
  });
  assert.equal((await request('/apps/' + fromXlsx.app.id, { token: bToken })).status, 200,
    'Excel-created app is visible to B right after creation');
});

test('B1-03 copy: born published with the default; source ACL is not inherited', async () => {
  const tenantId = (await provision({})).tenantId;
  const a = await provision({ tenantId });
  const b = await provision({ tenantId, canCreateApps: false });
  const aToken = await login(a);
  const bToken = await login(b);

  // Copy of a restricted (audience=self) app: the copy starts from the
  // product default, NOT from the source ACL.
  const own = await expectRequest(201, '/apps/designer', {
    method: 'POST', token: aToken, body: { language: 'ja', templateId: 'deal', audience: 'self' },
  });
  await publish(aToken, own.id);
  assert.equal((await request('/apps/' + own.id, { token: bToken })).status, 404);
  const copy = await expectRequest(201, '/apps/' + own.id + '/copy', {
    method: 'POST', token: aToken, body: { code: 'b1-copy', name: 'Copy of deal' },
  });
  assert.equal((await request('/apps/' + copy.id, { token: bToken })).status, 200,
    'copy is visible to B immediately (born published, default audience)');
  assert.match(JSON.stringify(copy.outcome ?? {}), /default permissions/);
});

test('B1-03 ZIP import stays faithful: no workspace default is applied to a package', async () => {
  const tenantId = (await provision({})).tenantId;
  const a = await provision({ tenantId });
  const aToken = await login(a);
  // Source: a published app whose ACL is empty (explicit self).
  const own = await expectRequest(201, '/apps/designer', {
    method: 'POST', token: aToken, body: { language: 'ja', templateId: 'deal', audience: 'self' },
  });
  await publish(aToken, own.id);

  const job = await expectRequest(201, '/apps/' + own.id + '/exports', { method: 'POST', token: aToken });
  const run = await expectRequest(201, `/apps/${own.id}/exports/${job.id}/run`, { method: 'POST', token: aToken });
  assert.equal(run.status, 'sealed');
  const pkgResponse = await fetch(new URL(`/apps/${own.id}/exports/${job.id}/package`, apiOrigin), {
    headers: { Authorization: 'Bearer ' + aToken }, signal: AbortSignal.timeout(30000),
  });
  assert.equal(pkgResponse.status, 200);
  const archive = Buffer.from(await pkgResponse.arrayBuffer());

  const z = await provision({ isAdmin: true });
  const tenant2 = z.tenantId;
  const w = await provision({ tenantId: tenant2, canCreateApps: false });
  const zToken = await login(z);
  const wToken = await login(w);
  const uploaded = await raw(zToken, '/imports/upload', {
    method: 'POST', body: archive, contentType: 'application/octet-stream',
  });
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
  const importJob = uploaded.body;
  const validated = await expectRequest(201, `/imports/${importJob.id}/validate`, { method: 'POST', token: zToken });
  assert.equal(validated.status, 'staging', JSON.stringify(validated.errorReport ?? validated));
  const issued = await expectRequest(201, `/imports/${importJob.id}/migration-token`, { method: 'POST', token: zToken });
  const ran = await expectRequest(201, `/imports/${importJob.id}/run`, { method: 'POST', token: issued.token });
  assert.equal(ran.status, 'ready', JSON.stringify(ran.error ?? ran));
  await expectRequest(201, `/imports/${importJob.id}/activate`, { method: 'POST', token: zToken });

  const [imported] = await db(
    'SELECT id FROM apps WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 1', [tenant2]);
  assert.ok(imported, 'import created an app in the target tenant');
  const [aclRow] = await db(
    `SELECT v.acl_configuration AS acl FROM app_versions v JOIN apps a
       ON a.tenant_id = v.tenant_id AND a.id = v.app_id AND a.published_schema_version = v.version
      WHERE v.tenant_id = $1 AND v.app_id = $2`, [tenant2, imported.id]);
  const acl = typeof aclRow.acl === 'string' ? JSON.parse(aclRow.acl) : aclRow.acl;
  assert.ok(!acl.app.some((rule) => rule.action === 'view' && rule.subject.kind === 'everyone'),
    'imported app did NOT gain the workspace default (package fidelity)');
  assert.equal((await request('/apps/' + imported.id, { token: wToken })).status, 404,
    'a member of the target tenant cannot open the faithfully imported restricted app');
});

test('B1-04 pre-existing apps keep their ACL: the default is never retro-applied', async () => {
  const tenantId = (await provision({})).tenantId;
  const a = await provision({ tenantId });
  const b = await provision({ tenantId, canCreateApps: false });
  const aToken = await login(a);
  const bToken = await login(b);
  const app = await createApp(aToken, 'b1-legacy');
  // Simulate a pre-B1 app: empty ACL everywhere, no open draft.
  await db('UPDATE app_versions SET acl_configuration = $1 WHERE tenant_id = $2 AND app_id = $3',
    [JSON.stringify({ app: [], record: [], field: [] }), tenantId, app.id]);
  await db('UPDATE apps SET draft_schema_version = NULL, draft_status = NULL WHERE tenant_id = $1 AND id = $2',
    [tenantId, app.id]);
  await addField(aToken, app.id, 'amount', 'number');
  await publish(aToken, app.id);
  assert.equal((await request('/apps/' + app.id, { token: bToken })).status, 404,
    'editing and republishing a legacy app does not widen its ACL');
});

test('B1-05 dynamic membership: later joiners gain the two rights; disabled and foreign-tenant users do not', async () => {
  const tenantId = (await provision({})).tenantId;
  const a = await provision({ tenantId });
  const aToken = await login(a);
  const app = await createApp(aToken, 'b1-dynamic');
  const memo = await addField(aToken, app.id, 'memo', 'text');
  await publish(aToken, app.id);

  const d = await provision({ tenantId, canCreateApps: false });
  const dToken = await login(d);
  assert.equal((await request('/apps/' + app.id, { token: dToken })).status, 200,
    'a member who joined after publish can view immediately');
  await expectRequest(201, '/apps/' + app.id + '/records', {
    method: 'POST', token: dToken, body: { data: { [memo.fieldId]: 'joined later' } },
  });

  await db("UPDATE tenant_members SET disabled_at = clock_timestamp(), status = 'inactive' WHERE tenant_id = $1 AND user_id = $2",
    [tenantId, d.userId]);
  assert.notEqual((await request('/apps/' + app.id, { token: dToken })).status, 200,
    'a disabled member loses access');

  const otherTenant = (await provision({})).tenantId;
  const z = await provision({ tenantId: otherTenant });
  const zToken = await login(z);
  assert.equal((await request('/apps/' + app.id, { token: zToken })).status, 404,
    'a member of another tenant cannot see the app');
});

test('B1-06 members-only space: unconfirmed create refused; confirmed placement restricted; public space unaffected', async () => {
  const tenantId = (await provision({})).tenantId;
  const a = await provision({ tenantId });
  const b = await provision({ tenantId, canCreateApps: false });
  const aToken = await login(a);
  const bToken = await login(b);

  const vault = await expectRequest(201, '/spaces', {
    method: 'POST', token: aToken, body: { name: 'B1 Vault', visibility: 'members-only' },
  });
  const refused = await request('/apps', {
    method: 'POST', token: aToken, body: { code: 'b1-vault-app', name: 'Vault app', spaceId: vault.id },
  });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, 'SPACE_AUDIENCE_CONFLICT');

  const placed = await expectRequest(201, '/apps', {
    method: 'POST', token: aToken,
    body: { code: 'b1-vault-app', name: 'Vault app', spaceId: vault.id, acceptRestrictedSpacePlacement: true },
  });
  const memo = await addField(aToken, placed.id, 'memo', 'text');
  assert.ok(memo.fieldId);
  const impact = await expectRequest(201, '/apps/' + placed.id + '/publish/impact', {
    method: 'POST', token: aToken, body: {},
  });
  assert.equal(impact.audience.spaceRestricted, true, 'impact names the space cap');
  assert.equal(impact.audience.viewEveryone, false, 'confirmed restricted placement does not seed the default');
  await publish(aToken, placed.id);
  assert.equal((await request('/apps/' + placed.id, { token: bToken })).status, 404,
    'a non-member cannot reach the app inside the members-only space');

  const open = await expectRequest(201, '/spaces', {
    method: 'POST', token: aToken, body: { name: 'B1 Plaza', visibility: 'public' },
  });
  const plazaApp = await expectRequest(201, '/apps', {
    method: 'POST', token: aToken, body: { code: 'b1-plaza-app', name: 'Plaza app', spaceId: open.id },
  });
  await addField(aToken, plazaApp.id, 'memo', 'text');
  await publish(aToken, plazaApp.id);
  assert.equal((await request('/apps/' + plazaApp.id, { token: bToken })).status, 200,
    'public space: a non-space-member still gets the workspace default');
});

test('B1-07 no附带 rights: everyone view/create does not leak edit/delete/manage', async () => {
  const tenantId = (await provision({})).tenantId;
  const a = await provision({ tenantId });
  const b = await provision({ tenantId, canCreateApps: false });
  const aToken = await login(a);
  const bToken = await login(b);
  const app = await createApp(aToken, 'b1-rights');
  const memo = await addField(aToken, app.id, 'memo', 'text');
  await publish(aToken, app.id);
  const base = '/apps/' + app.id;
  const mine = await expectRequest(201, base + '/records', {
    method: 'POST', token: aToken, body: { data: { [memo.fieldId]: 'A record' } },
  });
  const his = await expectRequest(201, base + '/records', {
    method: 'POST', token: bToken, body: { data: { [memo.fieldId]: 'B record' } },
  });
  const edit = await request(base + '/records/' + mine.id, {
    method: 'PATCH', token: bToken, body: { data: { [memo.fieldId]: 'tampered' } },
  });
  assert.ok([403, 404].includes(edit.status), 'B cannot edit A record: ' + edit.status);
  const del = await request(base + '/records/' + his.id, {
    method: 'DELETE', token: bToken, body: { revision: his.revision ?? 1 },
  });
  assert.ok([403, 404].includes(del.status), 'B cannot delete even his own record: ' + del.status);
  const acl = await request(base + '/draft/acl', {
    method: 'PUT', token: bToken, body: { app: [], record: [], field: [] },
  });
  assert.ok([403, 404].includes(acl.status), 'B cannot touch the ACL: ' + acl.status);
  const exp = await request(base + '/exports', { method: 'POST', token: bToken });
  assert.ok([403, 404].includes(exp.status), 'B cannot export: ' + exp.status);
});

test('B1-09 draft ACL edits do not leak into the published version until publish', async () => {
  const tenantId = (await provision({})).tenantId;
  const a = await provision({ tenantId });
  const b = await provision({ tenantId, canCreateApps: false });
  const aToken = await login(a);
  const bToken = await login(b);
  const app = await createApp(aToken, 'b1-draftacl');
  await addField(aToken, app.id, 'memo', 'text');
  await publish(aToken, app.id);
  assert.equal((await request('/apps/' + app.id, { token: bToken })).status, 200);
  await expectRequest(200, '/apps/' + app.id + '/draft/acl', {
    method: 'PUT', token: aToken, body: { app: [], record: [], field: [] },
  });
  assert.equal((await request('/apps/' + app.id, { token: bToken })).status, 200,
    'draft-only ACL change leaves the published version untouched');
  await publish(aToken, app.id);
  assert.equal((await request('/apps/' + app.id, { token: bToken })).status, 404,
    'after publish the tightened ACL takes effect');
});

test('B1-02/B1-11 UI: publish receipt in the designer, first-record CTA, second member records from the portal', async () => {
  const tenantId = (await provision({})).tenantId;
  const a = await provision({ tenantId });
  const b = await provision({ tenantId, canCreateApps: false });
  const aToken = await login(a);
  const app = await expectRequest(201, '/apps', {
    method: 'POST', token: aToken, body: { code: 'b1-ui', name: 'UI見積' },
  });
  const customer = await addFieldFull(aToken, app.id, 'customer', 'text', { required: true, name: '顧客名' });
  const price = await addFieldFull(aToken, app.id, 'price', 'number', { name: '単価' });
  const qty = await addFieldFull(aToken, app.id, 'qty', 'number', { name: '数量' });
  assert.ok(customer.fieldId && price.fieldId && qty.fieldId);

  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1200 } });
    page.setDefaultTimeout(20000);
    const button = (name) => page.getByRole('button', { name, exact: true });
    await page.goto(webOrigin);
    await page.getByLabel('メールアドレス').fill(a.email);
    await page.getByLabel('パスワード', { exact: true }).fill(a.password);
    await button('ログイン').click();
    await page.locator('.sb-approw').filter({ hasText: 'UI見積' }).click();
    await button('その他').click();
    await page.getByRole('menuitem', { name: '設定', exact: true }).click();
    await button('公開する').click();
    // Impact panel (first publish changes permissions): confirm it, and
    // check the audience line tells the truth before confirming.
    const confirm = button('この内容で公開する');
    const receipt = page.getByTestId('publish-receipt');
    await confirm.or(receipt).first().waitFor();
    if (await confirm.isVisible().catch(() => false)) {
      await page.getByText('公開すると、ワークスペースの全員が閲覧・登録できます。').waitFor();
      // The designer autosave can land after the impact computation; the
      // gate then answers staleImpact with a recomputed impact and the
      // user confirms once more (pre-existing impact-gate behaviour).
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await confirm.click();
        const done = await receipt.waitFor({ timeout: 5000 }).then(() => true).catch(() => false);
        if (done) break;
        assert.ok(await confirm.isVisible().catch(() => false),
          'publish neither completed nor offered a recomputed impact');
      }
      await receipt.waitFor();
    }
    assert.match(await receipt.innerText(), /同僚全員/);
    await page.screenshot({ path: join(evidenceDir, 'ui-receipt.png'), fullPage: true });
    await receipt.getByRole('button', { name: '最初のレコードを追加', exact: true }).click();
    // The CTA lands on the runtime create form (not an API call).
    await page.getByLabel('顧客名').waitFor();
    await page.getByLabel('顧客名').fill('試験顧客');
    await page.getByLabel('単価').fill('250');
    await page.getByLabel('数量').fill('4');
    await page.screenshot({ path: join(evidenceDir, 'ui-first-record-form.png'), fullPage: true });
    await button('保存する').click();
    await page.getByText('試験顧客').first().waitFor();

    // Second member: fresh context, finds the app in the portal with no
    // invitation, opens it and adds a record.
    const context2 = await browser.newContext({ viewport: { width: 1440, height: 1200 } });
    const page2 = await context2.newPage();
    page2.setDefaultTimeout(20000);
    await page2.goto(webOrigin);
    await page2.getByLabel('メールアドレス').fill(b.email);
    await page2.getByLabel('パスワード', { exact: true }).fill(b.password);
    await page2.getByRole('button', { name: 'ログイン', exact: true }).click();
    await page2.locator('.sb-approw').filter({ hasText: 'UI見積' }).click();
    await page2.getByText('試験顧客').first().waitFor();
    await page2.screenshot({ path: join(evidenceDir, 'ui-member-list.png'), fullPage: true });
    await page2.getByRole('button', { name: 'レコードを追加', exact: true }).click();
    await page2.getByLabel('顧客名').fill('第二会員');
    await page2.getByLabel('単価').fill('100');
    await page2.getByLabel('数量').fill('2');
    await page2.getByRole('button', { name: '保存する', exact: true }).click();
    await page2.getByText('第二会員').first().waitFor();
    await context2.close();

    // A reads both records back through the API.
    const bToken = await login(b);
    assert.ok(bToken);
    const rows = await listRecords(aToken, app.id);
    const texts = rows.map((row) => JSON.stringify(row.data ?? row));
    assert.ok(texts.some((text) => text.includes('試験顧客')), 'A reads back the first record');
    assert.ok(texts.some((text) => text.includes('第二会員')), 'A reads back the member record');
  } finally {
    await browser.close();
  }
});

test('B1-11 UI regression: restricted-space publish with the share toggle flipped still confirms (no stale digest)', async () => {
  const tenantId = (await provision({})).tenantId;
  const a = await provision({ tenantId });
  const outsider = await provision({ tenantId, canCreateApps: false });
  const aToken = await login(a);
  const outsiderToken = await login(outsider);
  const space = await expectRequest(201, '/spaces', {
    method: 'POST', token: aToken, body: { name: 'B1 Toggle Vault', visibility: 'members-only' },
  });
  const app = await expectRequest(201, '/apps', {
    method: 'POST', token: aToken,
    body: { code: 'b1-toggle', name: '制限公開', spaceId: space.id, acceptRestrictedSpacePlacement: true },
  });
  await addFieldFull(aToken, app.id, 'title', 'text', { required: true, name: '件名' });

  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1200 } });
    page.setDefaultTimeout(20000);
    const button = (name) => page.getByRole('button', { name, exact: true });
    await page.goto(webOrigin);
    await page.getByLabel('メールアドレス').fill(a.email);
    await page.getByLabel('パスワード', { exact: true }).fill(a.password);
    await button('ログイン').click();
    await page.locator('.sb-approw').filter({ hasText: '制限公開' }).click();
    await button('その他').click();
    await page.getByRole('menuitem', { name: '設定', exact: true }).click();
    await button('公開する').click();
    const panel = page.locator('.publish-impact');
    await panel.waitFor();
    // The audience section must state the restriction before any toggle.
    await panel.getByText('メンバー限定スペース').waitFor();
    // Flip the share checkbox ON: the impact is recomputed with the new
    // value; the projected audience stays restricted (space boundary),
    // and the confirm must still succeed -- the publish request has to
    // carry exactly the share value the on-screen impact was computed
    // with, otherwise the server answers staleImpact.
    const box = panel.locator('label.option input[type="checkbox"]');
    if (!(await box.isChecked())) await box.check();
    await page.waitForTimeout(800);
    await panel.getByRole('button', { name: 'この内容で公開する', exact: true }).click();
    const receipt = page.getByTestId('publish-receipt');
    await receipt.waitFor({ timeout: 15000 });
    assert.match(await receipt.innerText(), /メンバー限定スペース/);
    assert.equal(await page.getByText('他の変更が先に公開されたため').count(), 0,
      'publish must not fail as stale after toggling share in a restricted space');
    await page.screenshot({ path: join(evidenceDir, 'ui-receipt-restricted.png'), fullPage: true });
  } finally {
    await browser.close();
  }
  // The space boundary still wins after the publish: a tenant member who
  // is not a space member cannot reach the app at all.
  await expectRequest(404, '/apps/' + app.id, { token: outsiderToken });
});
