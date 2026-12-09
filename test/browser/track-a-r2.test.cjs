// R2-A counter-example browser tests (A-M01 / A-M02 / A-M03 / A-M04 / A-M05).
// Mirrors the deterministic counter-examples in the GPT R1 review of
// bb55269. Scripted run — NOT the novice (A-gate) acceptance.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { createApp, expectRequest, login, provision, publish, request } = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';

async function fixture() {
  const owner = await provision();
  const token = await login(owner);
  const app = await createApp(token, 'r2a');
  const root = '/apps/' + app.id;
  const write = (status, method, path, body) => expectRequest(status, root + path, { method, token, body });
  const first = await write(201, 'POST', '/fields', { name: 'First', code: 'first', type: 'text' });
  const second = await write(201, 'POST', '/fields', { name: 'Second', code: 'second', type: 'text' });
  await write(200, 'PUT', '/draft/layout', [
    { id: '11111111-1111-4111-8111-111111111111', cells: [{ fieldId: first.fieldId, width: 12 }] },
    { id: '22222222-2222-4222-8222-222222222222', cells: [{ fieldId: second.fieldId, width: 12 }] },
  ]);
  await publish(token, app.id);
  return { owner, token, app, first, second };
}

async function openDesigner(page, owner) {
  await page.goto(origin);
  await page.getByLabel('メールアドレス').fill(owner.email);
  await page.getByLabel('パスワード', { exact: true }).fill(owner.password);
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();
  await page.locator('.app-card').filter({ hasText: /Orders/ }).click();
  await page.getByRole('button', { name: '設定', exact: true }).click();
  await page.locator('.form-canvas').waitFor();
  await page.locator('[data-testid="draft-save-status"][data-status="saved"]').waitFor();
}

const statusEl = (page) => page.locator('[data-testid="draft-save-status"]');
const fieldCard = (page, fieldId) => page.locator('.form-canvas [data-field="' + fieldId + '"]');
const nameInput = (page) => page.locator('.property-panel').getByLabel('項目名', { exact: true });

async function draftField(token, appId, fieldId) {
  const draft = await expectRequest(200, '/apps/' + appId + '/draft', { token });
  return draft.fields.find((f) => f.fieldId === fieldId)
    ?? draft.publishedFields.find((f) => f.fieldId === fieldId);
}

async function waitDraft(token, appId, fieldId, predicate, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  let seen;
  while (Date.now() < deadline) {
    seen = await draftField(token, appId, fieldId);
    if (seen && predicate(seen)) return seen;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return seen;
}

async function launch() {
  return chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
}

test('A-M01: a failed save is NOT cleared by a later successful save; publish is blocked until retry lands it', async () => {
  const { owner, token, app, first, second } = await fixture();
  const browser = await launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1200 } });
    page.setDefaultTimeout(10000);
    await openDesigner(page, owner);

    // Field A's save channel is cut; field B's is not.
    await page.route('**/draft/fields/' + first.fieldId, (route) => route.abort());
    await fieldCard(page, first.fieldId).click();
    await nameInput(page).fill('A offline edit');
    await page.locator('[data-testid="draft-save-status"][data-status="error"]').waitFor({ timeout: 15000 });

    // B saves successfully afterwards.
    await fieldCard(page, second.fieldId).click();
    await nameInput(page).fill('B fine edit');
    await waitDraft(token, app.id, second.fieldId, (f) => f.name === 'B fine edit');

    // The unresolved A failure must STILL hold the status at error — the
    // old code cleared it on B's success and reported 'saved'.
    assert.equal(await statusEl(page).getAttribute('data-status'), 'error');

    // Publish must be blocked while A is unconfirmed.
    await page.getByRole('button', { name: '公開する' }).click().catch(() => undefined);
    await page.waitForTimeout(800);
    const draftNow = await expectRequest(200, '/apps/' + app.id + '/draft', { token });
    assert.equal(draftNow.publishedFields.find((f) => f.fieldId === first.fieldId)?.name, 'First',
      'publish must not go through with an unresolved failed save');

    // Recovery: unroute + retry lands A; status returns to saved.
    await page.unroute('**/draft/fields/' + first.fieldId);
    await page.locator('[data-testid="draft-save-retry"]').click();
    await page.locator('[data-testid="draft-save-status"][data-status="saved"]').waitFor({ timeout: 25000 });
    await waitDraft(token, app.id, first.fieldId, (f) => f.name === 'A offline edit');
  } finally {
    await browser.close();
  }
});

test('A-M02: typing registers dirty immediately — instant field switch still saves; invalid name never shows saved and blocks publish', async () => {
  const { owner, token, app, first, second } = await fixture();
  const browser = await launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1200 } });
    page.setDefaultTimeout(10000);
    await openDesigner(page, owner);
    await fieldCard(page, first.fieldId).click();

    // Type and IMMEDIATELY switch fields (well inside the 700ms window).
    await nameInput(page).fill('Instant edit');
    assert.notEqual(await statusEl(page).getAttribute('data-status'), 'saved',
      'status must leave saved at keystroke time, not after 700ms');
    await fieldCard(page, second.fieldId).click();
    await waitDraft(token, app.id, first.fieldId, (f) => f.name === 'Instant edit');

    // Invalid input: empty name must surface as unsaved/invalid, not saved.
    await nameInput(page).fill('');
    await page.locator('[data-testid="draft-invalid-input"]').waitFor({ timeout: 5000 });
    assert.notEqual(await statusEl(page).getAttribute('data-status'), 'saved');
    await page.getByRole('button', { name: '公開する' }).click().catch(() => undefined);
    await page.waitForTimeout(800);
    const draftNow = await expectRequest(200, '/apps/' + app.id + '/draft', { token });
    assert.equal(draftNow.publishedFields.find((f) => f.fieldId === second.fieldId)?.name, 'Second',
      'publish must not go through while invalid input is unconfirmed');
  } finally {
    await browser.close();
  }
});

test('A-M03: conflict overwrite is conditional — a third window write survives; load-latest resyncs and old tasks are not resent', async () => {
  const { owner, token, app, first, second } = await fixture();
  const browser = await launch();
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 1200 } });
    const pageA = await context.newPage();
    const pageB = await context.newPage();
    pageA.setDefaultTimeout(10000);
    pageB.setDefaultTimeout(10000);
    pageB.on('dialog', (dialog) => void dialog.accept());
    await openDesigner(pageA, owner);
    await openDesigner(pageB, owner);

    await fieldCard(pageA, first.fieldId).click();
    await nameInput(pageA).fill('A wins');
    await waitDraft(token, app.id, first.fieldId, (f) => f.name === 'A wins');

    // B is stale now; its edit conflicts.
    await fieldCard(pageB, second.fieldId).click();
    await nameInput(pageB).fill('B stale edit');
    await pageB.locator('[data-testid="draft-conflict"]').waitFor({ timeout: 15000 });

    // Third window (API) writes again AFTER B saw its conflict revision.
    const draftNow = await expectRequest(200, '/apps/' + app.id + '/draft', { token });
    const third = await request('/apps/' + app.id + '/draft/fields/' + first.fieldId, {
      method: 'PATCH', token, body: { name: 'C wins' },
      headers: { 'x-draft-base-revision': String(draftNow.revision) },
    });
    assert.equal(third.status, 200, JSON.stringify(third.body));

    // B clicks overwrite: bound to the revision B confirmed, so C's newer
    // write must NOT be blindly overwritten — conflict remains, C survives.
    await pageB.locator('[data-testid="draft-conflict-overwrite"]').click();
    await pageB.waitForTimeout(1500);
    await pageB.locator('[data-testid="draft-conflict"]').waitFor({ timeout: 5000 });
    assert.equal((await draftField(token, app.id, first.fieldId)).name, 'C wins');
    assert.equal((await draftField(token, app.id, second.fieldId)).name, 'Second');

    // B loads latest: banner clears, editor shows C's content, and B's old
    // retained task is never resent afterwards.
    await pageB.locator('[data-testid="draft-conflict-load-latest"]').click();
    await pageB.locator('[data-testid="draft-conflict"]').waitFor({ state: 'detached', timeout: 10000 });
    await fieldCard(pageB, first.fieldId).click();
    assert.equal(await nameInput(pageB).inputValue(), 'C wins');
    await pageB.waitForTimeout(1600);
    assert.equal((await draftField(token, app.id, first.fieldId)).name, 'C wins');
    assert.equal((await draftField(token, app.id, second.fieldId)).name, 'Second');
    await context.close();
  } finally {
    await browser.close();
  }
});

test('A-M04: canvas inline rename then property-panel required toggle must not resurrect the old name', async () => {
  const { owner, token, app, first } = await fixture();
  const browser = await launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1200 } });
    page.setDefaultTimeout(10000);
    await openDesigner(page, owner);
    await fieldCard(page, first.fieldId).click();

    // Inline rename on the canvas.
    await fieldCard(page, first.fieldId).locator('.canvas-inline-text').click();
    const inline = fieldCard(page, first.fieldId).locator('.canvas-inline-input');
    await inline.fill('Canvas name');
    await inline.press('Enter');
    await waitDraft(token, app.id, first.fieldId, (f) => f.name === 'Canvas name');

    // The property panel (mounted all along) must show the new name...
    await page.waitForFunction(() =>
      document.querySelector('.property-panel input[maxlength="120"]')?.value === 'Canvas name',
      undefined, { timeout: 8000 });
    assert.equal(await nameInput(page).inputValue(), 'Canvas name');
    // ...and toggling required there must not send the old name back.
    await page.locator('.property-panel').getByLabel('入力を必須にする', { exact: false }).first().check();
    const saved = await waitDraft(token, app.id, first.fieldId, (f) => f.required === true);
    assert.equal(saved.name, 'Canvas name');
    assert.equal(saved.required, true);
  } finally {
    await browser.close();
  }
});

test('A-M05: sharing publish shows everyone as the audience, resets the share toggle, and a real member can open the app', async () => {
  const { owner, token, app, first } = await fixture();
  const member = await provision({ tenantId: owner.tenantId });
  const browser = await launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1200 } });
    page.setDefaultTimeout(10000);
    await openDesigner(page, owner);
    await fieldCard(page, first.fieldId).click();
    await page.locator('.property-panel').getByLabel('入力を必須にする', { exact: false }).first().check();
    await waitDraft(token, app.id, first.fieldId, (f) => f.required === true);

    await page.getByRole('button', { name: '公開する' }).click();
    const shareBox = page.locator('.publish-impact input[type="checkbox"]').last();
    await shareBox.waitFor({ timeout: 10000 });
    await shareBox.check();
    await page.locator('.publish-impact').getByRole('button', { name: 'この内容で公開する' }).click();
    // The completion answer names the real scope: every colleague (tenant member).
    await page.getByText('同僚全員').waitFor({ timeout: 10000 });

    // A plain member of the same tenant can really open the published app.
    const memberPage = await browser.newPage({ viewport: { width: 1280, height: 1200 } });
    memberPage.setDefaultTimeout(10000);
    await memberPage.goto(origin);
    await memberPage.getByLabel('メールアドレス').fill(member.email);
    await memberPage.getByLabel('パスワード', { exact: true }).fill(member.password);
    await memberPage.getByRole('button', { name: 'ログイン', exact: true }).click();
    await memberPage.locator('.app-card').filter({ hasText: /Orders/ }).click();
    await memberPage.locator('.form-canvas, [data-testid="record-list"], main').first().waitFor({ timeout: 10000 });

    // Next publish round: the share toggle must start UNCHECKED again.
    await fieldCard(page, first.fieldId).click();
    await page.locator('.property-panel').getByLabel('入力を必須にする', { exact: false }).first().uncheck();
    await waitDraft(token, app.id, first.fieldId, (f) => f.required === false);
    await page.getByRole('button', { name: '公開する' }).click();
    const shareBox2 = page.locator('.publish-impact input[type="checkbox"]').last();
    await shareBox2.waitFor({ timeout: 10000 });
    assert.equal(await shareBox2.isChecked(), false, 'shareColleagues must reset after a successful publish');
  } finally {
    await browser.close();
  }
});
