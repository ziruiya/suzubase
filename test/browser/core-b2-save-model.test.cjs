const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { chromium } = require('playwright');
const {
  addField, configureRuntime, createApp, expectRequest, login, provision, publish, request,
} = require('../../packages/db/test/support.cjs');

configureRuntime();
const webOrigin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';
const evidenceDir = join(__dirname, '..', '..', 'exceed-evidence', 'core-b2');
mkdirSync(evidenceDir, { recursive: true });

// CORE-B2 (contract SB-CORE-20261219 SS2.3 + B1 verdict P2-1): one save /
// effect model everywhere. Field settings were already autosaved (B0
// verdict); the remaining split was permissions -- saved to draft only,
// effective at publish, with no surface saying so. This suite proves:
// (a) the server draft state separates form vs permission changes and
//     reports last edit / last publish as server facts;
// (b) the permissions page states "saved to draft, not in effect until
//     published" and routes back to the designer, the designer pill
//     shows the permission change, and only the publish flips the second
//     member's effective access (script S permission segment);
// (c) invalid input is a distinct unsent state, a failed save keeps the
//     input and retries, and field settings autosave with no save
//     button (contract SS2.3 acceptance, incl. the B0 untested invalid
//     input path);
// (d) P2: space-template builds (eighth creation source) are born with
//     the default audience preset, and the preset does not punch
//     through a members-only space boundary.

const stripAcl = (acl) => Object.fromEntries(Object.entries(acl).map(([layer, rules]) => [
  layer, rules.map(({ id: _id, ...rest }) => rest),
]));

async function getDraft(token, appId) {
  return expectRequest(200, '/apps/' + appId + '/draft', { token });
}

async function createRecord(token, appId, fieldId, value) {
  return request('/apps/' + appId + '/records', {
    method: 'POST', token, body: { data: { [fieldId]: value } },
  });
}

test('B2-API-1 draft state: permission/form separation, canonical ACL compare, server last-edit/last-publish', async () => {
  const tenantId = (await provision({})).tenantId;
  const a = await provision({ tenantId });
  const b = await provision({ tenantId, canCreateApps: false });
  const aToken = await login(a);
  const bToken = await login(b);
  const app = await createApp(aToken, 'b2-state');
  const customer = await addField(aToken, app.id, 'customer', 'text');
  await publish(aToken, app.id);

  // After publish: no open draft, nothing unreflected, last publish is a
  // recorded server fact (actor + time), not a client guess.
  let draft = await getDraft(aToken, app.id);
  assert.equal(draft.version, null);
  assert.equal(draft.state.permissionChanged, false);
  assert.equal(draft.state.formChanged, false);
  assert.equal(draft.state.publishedVersion, app.publishedSchemaVersion + 1);
  assert.ok(draft.state.lastPublish, 'lastPublish recorded');
  assert.equal(draft.state.lastPublish.by, a.id ?? draft.state.lastPublish.by);
  assert.ok(!Number.isNaN(Date.parse(draft.state.lastPublish.at)), 'lastPublish.at is a timestamp');
  // The provisioned actor has no display/login name: byName must be null,
  // never a raw email or id (designer surface shows no developer residue).
  assert.equal(draft.state.lastPublish.byName, null, 'nameless actor resolves to null, not email/id');

  // Save a changed ACL to the draft only: permission split shows, form
  // does not; B's effective access is unchanged until publish.
  const publishedAcl = await expectRequest(200, '/apps/' + app.id + '/draft/acl', { token: aToken });
  const narrowed = stripAcl(publishedAcl);
  narrowed.app = narrowed.app.filter((rule) => !(rule.action === 'create' && rule.subject.kind === 'everyone'));
  assert.ok(narrowed.app.length < publishedAcl.app.length, 'fixture actually removes the everyone create rule');
  await expectRequest(200, '/apps/' + app.id + '/draft/acl', { method: 'PUT', token: aToken, body: narrowed });
  draft = await getDraft(aToken, app.id);
  assert.equal(draft.state.permissionChanged, true, 'ACL draft differs from published');
  assert.equal(draft.state.formChanged, false, 'form untouched by an ACL-only save');
  assert.ok(draft.state.lastDraftEdit, 'lastDraftEdit recorded for the ACL save');
  assert.equal((await createRecord(bToken, app.id, customer.fieldId, '下書き中')).status, 201,
    'second member still creates under the published ACL before publish');

  // Re-saving the identical ACL (server re-mints rule ids) must not
  // clear or invent a difference: the compare is canonical.
  await expectRequest(200, '/apps/' + app.id + '/draft/acl', { method: 'PUT', token: aToken, body: narrowed });
  draft = await getDraft(aToken, app.id);
  assert.equal(draft.state.permissionChanged, true, 'id re-mint alone is not a change');

  // Restoring the published content clears the flag without a publish.
  await expectRequest(200, '/apps/' + app.id + '/draft/acl', { method: 'PUT', token: aToken, body: stripAcl(publishedAcl) });
  draft = await getDraft(aToken, app.id);
  assert.equal(draft.state.permissionChanged, false, 'content-equal ACL is not an unreflected change');

  // Narrow again and publish: only now does B lose create, keeping view.
  await expectRequest(200, '/apps/' + app.id + '/draft/acl', { method: 'PUT', token: aToken, body: narrowed });
  await publish(aToken, app.id);
  assert.notEqual((await createRecord(bToken, app.id, customer.fieldId, '公開後')).status, 201,
    'after publish the narrowed ACL is effective for B');
  assert.equal((await request('/apps/' + app.id, { token: bToken })).status, 200, 'B still views the app');
  draft = await getDraft(aToken, app.id);
  assert.equal(draft.state.permissionChanged, false);
});

test('B2-P2 space template: built apps are born with the default preset; members-only boundary intact', async () => {
  const tenantId = (await provision({})).tenantId;
  const a = await provision({ tenantId, isAdmin: true });
  const b = await provision({ tenantId, canCreateApps: false });
  const aToken = await login(a);
  const bToken = await login(b);

  async function buildFrom(spaceBody, appBody) {
    const space = await expectRequest(201, '/spaces', { method: 'POST', token: aToken, body: spaceBody });
    const source = await expectRequest(201, '/apps', { method: 'POST', token: aToken, body: { ...appBody, spaceId: space.id } });
    const title = await addField(aToken, source.id, 'title', 'text');
    await publish(aToken, source.id);
    const template = await expectRequest(201, '/space-templates', {
      method: 'POST', token: aToken, body: { spaceId: space.id, name: spaceBody.name + ' Template' },
    });
    const built = await expectRequest(201, '/space-templates/' + template.template.id + '/create-space', {
      method: 'POST', token: aToken, body: { name: spaceBody.name + ' Copy' },
    });
    return { built, title };
  }

  // Public source space: the built app carries the everyone preset and a
  // tenant member who is not a space member can view + record at once.
  const pub = await buildFrom(
    { name: 'B2 Plaza', visibility: 'public' },
    { code: 'b2tplpub', name: 'TplPub' },
  );
  const pubApp = pub.built.apps[0];
  assert.ok(pubApp?.appId, 'public template built an app');
  const aclEntry = pub.built.notCarried.find((entry) => entry.component === 'aclConfiguration');
  assert.match(aclEntry.reason, /default permissions \(everyone in the workspace can view and add records\)/);
  const builtAcl = await expectRequest(200, '/apps/' + pubApp.appId + '/draft/acl', { token: aToken });
  const everyone = (layer, action) => builtAcl[layer].some((rule) => rule.action === action && rule.subject.kind === 'everyone');
  assert.ok(everyone('app', 'view') && everyone('app', 'create') && everyone('record', 'view'),
    'built app ACL carries the three everyone preset rules');
  assert.equal((await request('/apps/' + pubApp.appId, { token: bToken })).status, 200);
  // The built app re-mints field ids; read its own 'title' field back.
  const builtDraft = await getDraft(aToken, pubApp.appId);
  const builtTitle = (builtDraft.publishedFields.length ? builtDraft.publishedFields : builtDraft.fields)
    .find((field) => field.code === 'title');
  assert.ok(builtTitle, 'built app carries the title field');
  assert.equal((await createRecord(bToken, pubApp.appId, builtTitle.fieldId, 'from B')).status, 201);

  // Members-only source space: the preset is on the built app too, but
  // the space boundary still keeps non-members out (no leak by preset).
  const vault = await buildFrom(
    { name: 'B2 Vault', visibility: 'members-only' },
    { code: 'b2tplvault', name: 'TplVault', acceptRestrictedSpacePlacement: true },
  );
  const vaultApp = vault.built.apps[0];
  assert.ok(vaultApp?.appId, 'vault template built an app');
  const vaultAcl = await expectRequest(200, '/apps/' + vaultApp.appId + '/draft/acl', { token: aToken });
  assert.ok(vaultAcl.app.some((rule) => rule.action === 'view' && rule.subject.kind === 'everyone'),
    'vault built app also carries the preset');
  assert.equal((await request('/apps/' + vaultApp.appId, { token: bToken })).status, 404,
    'non-space-member stays out despite the everyone preset');
  assert.equal((await request('/apps/' + vaultApp.appId, { token: aToken })).status, 200,
    'instantiator (space admin) reaches the built app');
});

async function openSettings(page, owner, appName) {
  await page.goto(webOrigin);
  await page.getByLabel('メールアドレス').fill(owner.email);
  await page.getByLabel('パスワード', { exact: true }).fill(owner.password);
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();
  await page.locator('.sb-approw').filter({ hasText: appName }).click();
  await page.getByRole('button', { name: 'その他', exact: true }).click();
  await page.getByRole('menuitem', { name: '設定', exact: true }).click();
  await page.locator('.form-canvas').waitFor();
  await page.locator('[data-testid="draft-save-status"][data-status="saved"]').waitFor();
}

async function publishFromDesigner(page) {
  await page.getByRole('button', { name: '公開する', exact: true }).click();
  // OBS-COREB1-01 (pre-existing): an autosave landing after the impact
  // was computed can demand one re-confirmation; tolerate the panel
  // reappearing, never more than a few rounds.
  for (let round = 0; round < 4; round++) {
    if (await page.locator('[data-testid="publish-receipt"]').isVisible().catch(() => false)) return;
    const confirm = page.locator('.publish-impact').getByRole('button', { name: 'この内容で公開する' });
    if (await confirm.isVisible().catch(() => false)) await confirm.click();
    await page.waitForTimeout(1200);
  }
  await page.locator('[data-testid="publish-receipt"]').waitFor({ timeout: 20000 });
}

test('B2-UI-1 permissions segment of script S: draft-only save, banner, designer pill, publish flips B', async () => {
  const tenantId = (await provision({})).tenantId;
  const a = await provision({ tenantId });
  const b = await provision({ tenantId, canCreateApps: false });
  const aToken = await login(a);
  const bToken = await login(b);
  const app = await createApp(aToken, 'b2-ui-acl');
  const customer = await addField(aToken, app.id, 'customer', 'text');
  await publish(aToken, app.id);
  assert.equal((await createRecord(bToken, app.id, customer.fieldId, '初期')).status, 201);

  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  try {
    const page = await browser.newPage();
    await openSettings(page, a, 'Orders');
    const pill = page.locator('[data-testid="designer-state-pill"]');
    await pill.filter({ hasText: '公開中の内容と一致しています' }).waitFor();

    // Permissions tab: remove the everyone create rule and save.
    await page.locator('nav.tabs').getByRole('button', { name: '権限', exact: true }).click();
    await page.locator('fieldset').first().waitFor();
    const removed = await page.evaluate(() => {
      const fieldset = [...document.querySelectorAll('fieldset')]
        .find((entry) => entry.querySelector('legend')?.textContent?.includes('アプリの権限'));
      const rows = [...fieldset.querySelectorAll(':scope > div')];
      const row = rows.find((entry) => {
        const selects = entry.querySelectorAll('select');
        return selects.length >= 2 && selects[0].value === 'create' && selects[1].value === 'everyone';
      });
      if (!row) return false;
      row.querySelector('button').click();
      return true;
    });
    assert.equal(removed, true, 'everyone create rule row found and removed');
    await page.getByRole('button', { name: '権限を下書きに保存', exact: true }).click();
    const banner = page.locator('[data-testid="acl-unreflected"]');
    await banner.waitFor({ timeout: 15000 });
    assert.match(await banner.innerText(), /公開するまで反映されません/);
    await page.screenshot({ path: join(evidenceDir, 'acl-unreflected.png') });

    // Not yet effective: B still creates; the server state agrees.
    assert.equal((await createRecord(bToken, app.id, customer.fieldId, '下書き保存後')).status, 201);
    assert.equal((await getDraft(aToken, app.id)).state.permissionChanged, true);

    // The banner routes back to the designer; the pill names the
    // permission change on its own (no form change in this draft).
    await banner.getByRole('button', { name: 'フォームデザインで公開する' }).click();
    await page.locator('.form-canvas').waitFor();
    await pill.filter({ hasText: '権限に未反映の変更があります' }).waitFor({ timeout: 15000 });
    assert.equal(await pill.getAttribute('data-permission-changed'), 'true');
    assert.equal(await pill.getAttribute('data-form-changed'), null);
    await page.screenshot({ path: join(evidenceDir, 'designer-permission-pill.png') });

    // Publish from the designer: only now does B lose create.
    await publishFromDesigner(page);
    assert.notEqual((await createRecord(bToken, app.id, customer.fieldId, '公開後')).status, 201);
    assert.equal((await request('/apps/' + app.id, { token: bToken })).status, 200);
    assert.equal((await getDraft(aToken, app.id)).state.permissionChanged, false);

    // The publish is on the designer meta line as a server fact, and the
    // permissions page no longer warns.
    await page.locator('[data-testid="draft-state-meta"]').filter({ hasText: '最終公開' }).waitFor({ timeout: 15000 });
    await page.locator('nav.tabs').getByRole('button', { name: '権限', exact: true }).click();
    await page.locator('fieldset').first().waitFor();
    assert.equal(await page.locator('[data-testid="acl-unreflected"]').count(), 0);
  } finally {
    await browser.close();
  }
});

test('B2-UI-2 field settings: autosave without a save button, invalid is unsent, failure keeps input and retries', async () => {
  const tenantId = (await provision({})).tenantId;
  const a = await provision({ tenantId });
  const aToken = await login(a);
  const app = await createApp(aToken, 'b2-ui-save');
  const first = await addField(aToken, app.id, 'first', 'text');
  await publish(aToken, app.id);

  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  try {
    const page = await browser.newPage();
    await openSettings(page, a, 'Orders');
    await page.locator('.form-canvas [data-field="' + first.fieldId + '"]').click();
    const panel = page.locator('.property-panel');
    await panel.waitFor();
    const nameInput = panel.getByLabel('項目名', { exact: true });
    const statusPill = page.locator('[data-testid="draft-save-status"]');

    // The property panel has no save button at all (TRACK-S model kept):
    // toggling required autosaves through the shared channel.
    assert.equal(await panel.getByRole('button', { name: /保存/ }).count(), 0, 'no manual save button in the property panel');
    await panel.getByLabel('入力を必須にする').check();
    await page.waitForFunction(() =>
      document.querySelector('[data-testid="draft-save-status"]')?.dataset.status === 'saved',
      undefined, { timeout: 15000 });
    let draft = await getDraft(aToken, app.id);
    assert.equal(draft.fields.find((field) => field.fieldId === first.fieldId)?.required, true,
      'required reached the server draft with no save click');

    // Invalid input (empty name): a distinct unsent state; the panel
    // flags it, the pill names it, and nothing reaches the server.
    await nameInput.fill('');
    await statusPill.filter({ hasText: '無効な入力があります' }).waitFor({ timeout: 8000 });
    assert.equal(await statusPill.getAttribute('data-invalid'), 'true');
    await panel.locator('[data-testid="draft-invalid-input"]').waitFor();
    await page.waitForTimeout(1600);
    draft = await getDraft(aToken, app.id);
    assert.equal(draft.fields.find((field) => field.fieldId === first.fieldId)?.name, 'first',
      'invalid input never left the browser');
    await page.screenshot({ path: join(evidenceDir, 'invalid-state.png') });

    // Correcting the input autosaves it like any other edit.
    await nameInput.fill('First corrected');
    await page.waitForFunction(() =>
      document.querySelector('[data-testid="draft-save-status"]')?.dataset.status === 'saved',
      undefined, { timeout: 15000 });
    draft = await getDraft(aToken, app.id);
    assert.equal(draft.fields.find((field) => field.fieldId === first.fieldId)?.name, 'First corrected');

    // A failed save keeps the input on screen and offers a retry that
    // lands the very same edit once the network is back.
    await page.route('**/draft/fields/**', (route) => route.abort());
    await nameInput.fill('Offline edit');
    await page.locator('[data-testid="draft-save-status"][data-status="error"]').waitFor({ timeout: 20000 });
    assert.equal(await nameInput.inputValue(), 'Offline edit', 'failed save does not swallow the input');
    await page.unroute('**/draft/fields/**');
    await page.locator('[data-testid="draft-save-retry"]').click();
    await page.waitForFunction(() =>
      document.querySelector('[data-testid="draft-save-status"]')?.dataset.status === 'saved',
      undefined, { timeout: 15000 });
    draft = await getDraft(aToken, app.id);
    assert.equal(draft.fields.find((field) => field.fieldId === first.fieldId)?.name, 'Offline edit',
      'retry delivered the retained edit');
  } finally {
    await browser.close();
  }
});
