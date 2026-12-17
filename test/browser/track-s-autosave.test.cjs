// TRACK-S mandatory matrix: draft autosave (field settings + layout share one
// save channel), server-confirmed status, offline recovery, two-tab conflict.
// Scripted run — NOT the novice (A-gate) acceptance.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { createApp, expectRequest, login, provision, publish, request } = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';

async function fixture() {
  const owner = await provision();
  const token = await login(owner);
  const app = await createApp(token, 'tracks');
  const root = '/apps/' + app.id;
  const write = (status, method, path, body) => expectRequest(status, root + path, { method, token, body });
  const first = await write(201, 'POST', '/fields', { name: 'First', code: 'first', type: 'text' });
  const second = await write(201, 'POST', '/fields', { name: 'Second', code: 'second', type: 'text' });
  await write(200, 'PUT', '/draft/layout', [
    { id: '11111111-1111-4111-8111-111111111111', cells: [{ fieldId: first.fieldId, width: 12 }] },
    { id: '22222222-2222-4222-8222-222222222222', cells: [{ fieldId: second.fieldId, width: 12 }] },
  ]);
  await publish(token, app.id);
  const draft = await write(200, 'GET', '/draft');
  return { owner, token, app, first, second, draftRevision: draft.revision };
}

async function openDesigner(page, owner) {
  await page.goto(origin);
  await page.getByLabel('メールアドレス').fill(owner.email);
  await page.getByLabel('パスワード', { exact: true }).fill(owner.password);
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();
  await page.locator('.sb-approw').filter({ hasText: /Orders/ }).click();
  await page.getByRole('button', { name: 'その他', exact: true }).click();
  await page.getByRole('menuitem', { name: '設定', exact: true }).click();
  await page.locator('.form-canvas').waitFor();
  await page.locator('[data-testid="draft-save-status"][data-status="saved"]').waitFor();
}

const status = (page) => page.locator('[data-testid="draft-save-status"]');
const fieldCard = (page, fieldId) => page.locator('.form-canvas [data-field="' + fieldId + '"]');
const nameInput = (page) => page.locator('.property-panel').getByLabel('項目名', { exact: true });

async function draftField(token, appId, fieldId) {
  const draft = await expectRequest(200, '/apps/' + appId + '/draft', { token });
  return { draft, field: draft.fields.find((f) => f.fieldId === fieldId) };
}

// Poll the server until the draft shows the expected field name (or time out
// and return the last seen value so the assertion reports it).
async function waitDraftName(token, appId, fieldId, name, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  let seen;
  while (Date.now() < deadline) {
    const { field } = await draftField(token, appId, fieldId);
    seen = field?.name;
    if (seen === name) return seen;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return seen;
}

// Wait for a fresh save cycle: status must leave 'saved' and come back.
async function waitSavedCycle(page) {
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="draft-save-status"]')?.dataset.status !== 'saved',
    undefined, { timeout: 8000 }).catch(() => undefined);
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="draft-save-status"]')?.dataset.status === 'saved',
    undefined, { timeout: 12000 });
}

test('TRACK-S API: baseRevision is enforced, revision increments, stale write gets 409 DRAFT_CONFLICT', async () => {
  const { token, app, first, draftRevision } = await fixture();
  const root = '/apps/' + app.id;
  assert.equal(typeof draftRevision, 'number');

  // Correct base revision: accepted, revision advances by exactly 1.
  const ok = await expectRequest(200, root + '/draft/fields/' + first.fieldId, {
    method: 'PATCH', token, body: { name: 'First renamed' },
    headers: { 'x-draft-base-revision': String(draftRevision) },
  });
  assert.equal(ok.revision, draftRevision + 1);

  // Stale base revision: rejected with the conflict contract, nothing written.
  const stale = await request(root + '/draft/fields/' + first.fieldId, {
    method: 'PATCH', token, body: { name: 'Stale overwrite' },
    headers: { 'x-draft-base-revision': String(draftRevision) },
  });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(stale.body.code, 'DRAFT_CONFLICT');
  assert.equal(stale.body.revision, draftRevision + 1);
  const { field } = await draftField(token, app.id, first.fieldId);
  assert.equal(field.name, 'First renamed');

  // Layout channel has its own revision: a stale layout header is rejected too,
  // and the bare-array body format is unchanged.
  const { draft } = await draftField(token, app.id, first.fieldId);
  const staleLayout = await request(root + '/draft/layout', {
    method: 'PUT', token, body: [], headers: { 'x-draft-base-revision': String(draft.layoutRevision + 99) },
  });
  assert.equal(staleLayout.status, 409);
  assert.equal(staleLayout.body.code, 'DRAFT_CONFLICT');
});

test('TRACK-S UI: rename autosaves without a save button, survives field switch and reload', async () => {
  const { owner, token, app, first, second } = await fixture();
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1200 } });
    page.setDefaultTimeout(10000);
    await openDesigner(page, owner);

    // No manual save button anywhere in the property panel (Dot: no persistent save button).
    assert.equal(await page.getByRole('button', { name: '設定を保存' }).count(), 0);

    await fieldCard(page, first.fieldId).click();
    await nameInput(page).fill('Renamed by autosave');
    // Status must pass through unconfirmed states and land on server-confirmed saved.
    await waitSavedCycle(page);

    // Regression for the silent-discard bug: switch fields without any save action.
    await fieldCard(page, second.fieldId).click();
    assert.equal(await waitDraftName(token, app.id, first.fieldId, 'Renamed by autosave'), 'Renamed by autosave');

    // Refresh: reopen the designer from scratch (reload lands on the portal);
    // the confirmed rename must still be there.
    await openDesigner(page, owner);
    await fieldCard(page, first.fieldId).click();
    assert.equal(await nameInput(page).inputValue(), 'Renamed by autosave');
  } finally {
    await browser.close();
  }
});

test('TRACK-S UI: offline edit keeps input, retry after recovery persists it', async () => {
  const { owner, token, app, first } = await fixture();
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1200 } });
    page.setDefaultTimeout(10000);
    await openDesigner(page, owner);
    await fieldCard(page, first.fieldId).click();

    // Cut the save channel: abort every draft field PATCH.
    await page.route('**/draft/fields/**', (route) => route.abort());
    await nameInput(page).fill('Offline edit');
    await page.locator('[data-testid="draft-save-status"][data-status="error"]').waitFor({ timeout: 15000 });
    // Input is NOT lost while the save is failing.
    assert.equal(await nameInput(page).inputValue(), 'Offline edit');
    const before = await draftField(token, app.id, first.fieldId);
    const beforeField = before.field ?? before.draft.publishedFields.find((f) => f.fieldId === first.fieldId);
    assert.equal(beforeField.name, 'First');

    // Network recovers: explicit retry must land the retained input.
    await page.unroute('**/draft/fields/**');
    await page.locator('[data-testid="draft-save-retry"]').click();
    await page.locator('[data-testid="draft-save-status"][data-status="saved"]').waitFor({ timeout: 10000 });
    assert.equal(await waitDraftName(token, app.id, first.fieldId, 'Offline edit'), 'Offline edit');
  } finally {
    await browser.close();
  }
});

test('TRACK-S UI: two tabs — stale tab is refused, A change survives, load-latest shows A change', async () => {
  const { owner, token, app, first, second } = await fixture();
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 1200 } });
    const pageA = await context.newPage();
    const pageB = await context.newPage();
    pageA.setDefaultTimeout(10000);
    pageB.setDefaultTimeout(10000);
    await openDesigner(pageA, owner);
    await openDesigner(pageB, owner); // B holds the pre-A revision from here on

    // A renames First and gets a server confirmation.
    await fieldCard(pageA, first.fieldId).click();
    await nameInput(pageA).fill('A wins');
    await waitSavedCycle(pageA);
    assert.equal(await waitDraftName(token, app.id, first.fieldId, 'A wins'), 'A wins');

    // B (stale revision) edits Second: must be refused with the conflict UI.
    await fieldCard(pageB, second.fieldId).click();
    await nameInput(pageB).fill('B stale edit');
    await pageB.locator('[data-testid="draft-conflict"]').waitFor({ timeout: 15000 });
    await pageB.getByText('別のウィンドウで変更されました').first().waitFor();

    // A's change was not overwritten; B's stale edit was not applied.
    const afterA = await draftField(token, app.id, first.fieldId);
    assert.equal(afterA.field.name, 'A wins');
    const afterB = await draftField(token, app.id, second.fieldId);
    assert.equal(afterB.field.name, 'Second');

    // B chooses load-latest: conflict clears and A's rename becomes visible.
    await pageB.locator('[data-testid="draft-conflict-load-latest"]').click();
    await pageB.locator('[data-testid="draft-conflict"]').waitFor({ state: 'detached', timeout: 10000 });
    await fieldCard(pageB, first.fieldId).click();
    assert.equal(await nameInput(pageB).inputValue(), 'A wins');
    await context.close();
  } finally {
    await browser.close();
  }
});
