const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { managementFixture } = require('../../packages/db/test/management-fixture.cjs');
const { expectRequest } = require('../../packages/db/test/support.cjs');

// M-05 T03-T08: deterministic canvas state-machine regression.
// The layout autosave's response ordering is controlled with Playwright
// route interception: PUT /draft/layout responses are fetched from the real
// API but only delivered to the page when the test releases them, so the
// interleavings below are exact, not sleep-based.

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';
const LAYOUT_RE = /\/api\/apps\/[^/]+\/draft\/layout/;
const DRAFT_RE = /\/api\/apps\/[^/]+\/draft$/;

async function openDesigner(t) {
  const fixture = await managementFixture();
  const { owner, token, app, fields } = fixture;
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 1800 } });
  page.setDefaultTimeout(10000);
  const button = (name) => page.getByRole('button', { name, exact: true });
  await page.goto(origin);
  await page.getByLabel('メールアドレス').fill(owner.email);
  await page.getByLabel('パスワード', { exact: true }).fill(owner.password);
  await button('ログイン').click();
  await page.locator('.sb-approw').filter({ hasText: /Orders/ }).click();
  await button('その他').click();
  await page.getByRole('menuitem', { name: '設定', exact: true }).click();
  await page.locator('.form-canvas').waitFor();

  const rowsState = () => page.evaluate(() =>
    [...document.querySelectorAll('.form-canvas .canvas-row')].map((row) =>
      [...row.querySelectorAll('.canvas-card')].map((c) => c.getAttribute('aria-label')).join(',')).join(' | '));
  const waitRows = async (expected) => {
    await page.waitForFunction((exp) => {
      const rows = [...document.querySelectorAll('.form-canvas .canvas-row')].map((row) =>
        [...row.querySelectorAll('.canvas-card')].map((c) => c.getAttribute('aria-label')).join(',')).join(' | ');
      return rows === exp;
    }, expected);
  };
  const layoutStatus = () => page.evaluate(() =>
    document.querySelector('[data-layout-status]')?.getAttribute('data-layout-status'));
  const waitStatus = async (status) => {
    await page.waitForFunction((s) =>
      document.querySelector('[data-layout-status]')?.getAttribute('data-layout-status') === s, status);
  };
  const dragCardTo = async (name, targetSelector) => {
    const canvas = page.locator('.form-canvas');
    const source = canvas.getByRole('button', { name, exact: true });
    const target = page.locator(targetSelector);
    await source.scrollIntoViewIfNeeded();
    await target.scrollIntoViewIfNeeded();
    const from = await source.boundingBox();
    const to = await target.boundingBox();
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 16 });
    await page.mouse.up();
  };
  const serverLayout = async () => {
    const draft = await expectRequest(200, '/apps/' + app.id + '/draft', { token });
    return draft.formLayout;
  };
  const serverRows = async () => {
    const layout = await serverLayout();
    const nameOf = new Map(Object.values(fields).map((f) => [f.fieldId, f.name]));
    return layout.map((row) => row.cells.map((c) => nameOf.get(c.fieldId)).join(',')).join(' | ');
  };
  const waitServerRows = async (expected) => {
    const t0 = Date.now();
    for (;;) {
      const actual = await serverRows();
      if (actual === expected) return;
      if (Date.now() - t0 > 10000) throw new Error('server layout did not become ' + expected + ' (was ' + actual + ')');
      await new Promise((r) => setTimeout(r, 200));
    }
  };

  // Response gate for layout PUTs.
  const gate = { hold: false, failNext: false, held: [], seen: 0 };
  await page.route(LAYOUT_RE, async (route) => {
    const req = route.request();
    if (req.method() !== 'PUT') { await route.continue(); return; }
    gate.seen += 1;
    if (gate.failNext) {
      gate.failNext = false;
      await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"injected"}' });
      return;
    }
    if (!gate.hold) { await route.continue(); return; }
    const resp = await route.fetch();
    const body = await resp.body();
    gate.held.push({ route, resp, body });
  });
  const waitHeld = async (n) => {
    await page.waitForFunction(() => true).catch(() => {});
    const t0 = Date.now();
    while (gate.held.length < n) {
      if (Date.now() - t0 > 10000) throw new Error('PUT response was not held in time');
      await page.waitForTimeout(50);
    }
  };
  const releaseNext = async () => {
    const h = gate.held.shift();
    assert.ok(h, 'no held PUT response to release');
    await h.route.fulfill({ response: h.resp, body: h.body });
  };

  return { page, button, fields, app, token, ownerEmail: owner.email, ownerPassword: owner.password, rowsState, waitRows, layoutStatus, waitStatus, dragCardTo, serverRows, waitServerRows, gate, waitHeld, releaseNext };
}

const A = 'Amount | Title | Notes | Region | Team';
const B = 'Amount,Title | Notes | Region | Team';
const C = 'Amount,Title,Notes | Region | Team';

test('M-05 T03: undo during an in-flight autosave is not overridden by its echo', async (t) => {
  const h = await openDesigner(t);
  await h.waitStatus('saved');
  h.gate.hold = true;
  await h.dragCardTo('Title', `[data-drop="after:${h.fields.amount.fieldId}"]`);
  await h.waitRows(B);
  await h.waitHeld(1); // PUT B is in flight, response held
  await h.button('元に戻す').click();
  await h.waitRows(A); // undo applied locally
  await h.releaseNext(); // B's save completes; its refresh echo must not stomp A
  await h.waitHeld(1); // the canvas now saves A
  await h.releaseNext();
  await h.waitStatus('saved');
  assert.equal(await h.rowsState(), A);
  await h.waitServerRows(A);
  assert.equal(await h.button('やり直す').isEnabled(), true, 'redo history must survive the echo');
});

test('M-05 T04: redo during an in-flight autosave stays consistent', async (t) => {
  const h = await openDesigner(t);
  await h.waitStatus('saved');
  await h.dragCardTo('Title', `[data-drop="after:${h.fields.amount.fieldId}"]`);
  await h.waitRows(B);
  await h.waitStatus('saved'); // B persisted
  h.gate.hold = true;
  await h.button('元に戻す').click();
  await h.waitRows(A);
  await h.waitHeld(1); // PUT A in flight
  await h.button('やり直す').click();
  await h.waitRows(B); // redo applied locally
  await h.releaseNext(); // A's echo must not stomp B
  await h.waitHeld(1); // canvas saves B
  await h.releaseNext();
  await h.waitStatus('saved');
  assert.equal(await h.rowsState(), B);
  await h.waitServerRows(B);
  assert.equal(await h.button('元に戻す').isEnabled(), true);
});

test('M-05 T05: consecutive edits A->B->C, the B echo must not override C', async (t) => {
  const h = await openDesigner(t);
  await h.waitStatus('saved');
  h.gate.hold = true;
  await h.dragCardTo('Title', `[data-drop="after:${h.fields.amount.fieldId}"]`);
  await h.waitRows(B);
  await h.waitHeld(1); // PUT B in flight
  await h.dragCardTo('Notes', `[data-drop="after:${h.fields.title.fieldId}"]`);
  await h.waitRows(C); // C committed locally while B is still in flight
  await h.releaseNext(); // B's echo arrives; canvas must stay on C
  await h.waitHeld(1); // canvas saves C
  await h.releaseNext();
  await h.waitStatus('saved');
  assert.equal(await h.rowsState(), C);
  await h.waitServerRows(C);
});

test('M-05 T06: a genuine external layout update is adopted, not mistaken for an echo', async (t) => {
  const h = await openDesigner(t);
  await h.waitStatus('saved');
  // External actor rewrites the draft layout directly through the API.
  // (The stored draft layout starts empty; the canvas synthesizes one row
  // per field. The external layout below is complete: Region moved first.)
  const row = (f) => ({ id: crypto.randomUUID(), cells: [{ fieldId: f.fieldId, width: 12 }] });
  const external = [row(h.fields.region), row(h.fields.amount), row(h.fields.title), row(h.fields.notes), row(h.fields.team)];
  await expectRequest(200, '/apps/' + h.app.id + '/draft/layout', { method: 'PUT', body: external, token: h.token });
  const X = 'Region | Amount | Title | NotesX | Team';
  await h.waitServerRows('Region | Amount | Title | Notes | Team');
  assert.equal(await h.rowsState(), A, 'canvas keeps local layout until a refetch');
  // Trigger an in-page draft refetch on the Form tab by renaming a field in
  // the property panel (PATCH field -> refreshDraft -> sync effect).
  const canvas = h.page.locator('.form-canvas');
  await canvas.getByRole('button', { name: 'Notes', exact: true }).click();
  await h.page.getByLabel('項目名', { exact: true }).fill('NotesX');
  const patched = h.page.waitForResponse((res) => res.request().method() === 'PATCH' && res.url().includes('/draft/fields/') && res.ok());
  // TRACK-S: field settings autosave — no manual save button; the PATCH above is the autosave.
  await patched;
  await h.waitRows(X);
});

test('M-05 T07: a failed save keeps undo history and can be retried', async (t) => {
  const h = await openDesigner(t);
  await h.waitStatus('saved');
  h.gate.failNext = true;
  await h.dragCardTo('Title', `[data-drop="after:${h.fields.amount.fieldId}"]`);
  await h.waitRows(B);
  await h.waitStatus('failed');
  // Retry persists the dragged layout; the failure must not corrupt state.
  await h.button('再試行').click();
  await h.waitServerRows(B);
  // History survives the failure: undo still applies and re-saves cleanly.
  await h.button('元に戻す').click();
  await h.waitRows(A);
  await h.waitServerRows(A);
  assert.equal(await h.button('やり直す').isEnabled(), true);
});

test('M-05 T08: after the final save, a page reload restores the last layout', async (t) => {
  const h = await openDesigner(t);
  await h.waitStatus('saved');
  await h.dragCardTo('Title', `[data-drop="after:${h.fields.amount.fieldId}"]`);
  await h.waitRows(B);
  await h.waitStatus('saved');
  await h.dragCardTo('Notes', `[data-drop="after:${h.fields.title.fieldId}"]`);
  await h.waitRows(C);
  await h.waitStatus('saved');
  await h.page.reload();
  // After a reload the SPA may restore the portal, the app view, or (if the
  // session did not survive) the login form; navigate back deterministically.
  await h.page.waitForFunction(() =>
    document.querySelector('input[type="password"]') || document.querySelector('.sb-approw') ||
    [...document.querySelectorAll('button')].some((b) => b.textContent === 'その他'));
  if (await h.page.getByLabel('パスワード', { exact: true }).isVisible().catch(() => false)) {
    await h.page.getByLabel('メールアドレス').fill(h.ownerEmail);
    await h.page.getByLabel('パスワード', { exact: true }).fill(h.ownerPassword);
    await h.button('ログイン').click();
  }
  const inDesigner = await h.page.locator('.form-canvas').isVisible().catch(() => false);
  if (!inDesigner) {
    const card = h.page.locator('.sb-approw').filter({ hasText: /Orders/ });
    await card.waitFor();
    await card.click();
    await h.button('その他').click();
    await h.page.getByRole('menuitem', { name: '設定', exact: true }).click();
    await h.page.locator('.form-canvas').waitFor();
  }
  await h.waitRows(C);
});
