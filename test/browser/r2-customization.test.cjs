const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { expectRequest, login, provision, publish } = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';
const apiOrigin = process.env.TEST_API_URL ?? 'http://api:3000';

async function signIn(page, identity) {
  await page.goto(origin);
  await page.getByLabel('Email or login name').fill(identity.email);
  await page.getByLabel('Password').fill(identity.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: 'Sign out' }).waitFor();
}

test('R2 customization: isolated iframe, resource controls and cross-tenant denial', async () => {
  const admin = await provision({ isAdmin: true });
  const member = await provision({ isAdmin: false });
  const sameTenantMember = await provision({ tenantId: admin.tenantId, isAdmin: false });
  const adminToken = await login(admin);
  const memberToken = await login(member);
  const app = await expectRequest(201, '/apps', {
    method: 'POST', token: adminToken, body: { code: 'r2-custom-browser', name: 'R2 Custom Browser' },
  });
  const title = await expectRequest(201, `/apps/${app.id}/fields`, {
    method: 'POST', token: adminToken, body: { code: 'title', name: 'Title', type: 'text' },
  });
  const description = await expectRequest(201, `/apps/${app.id}/fields`, {
    method: 'POST', token: adminToken, body: { code: 'description', name: 'Description', type: 'multiline' },
  });
  const amount = await expectRequest(201, `/apps/${app.id}/fields`, {
    method: 'POST', token: adminToken, body: { code: 'amount', name: 'Amount', type: 'number', attributes: { decimalPlaces: 2 } },
  });
  const date = await expectRequest(201, `/apps/${app.id}/fields`, {
    method: 'POST', token: adminToken, body: { code: 'date', name: 'Date', type: 'date' },
  });
  const time = await expectRequest(201, `/apps/${app.id}/fields`, {
    method: 'POST', token: adminToken, body: { code: 'time', name: 'Time', type: 'time' },
  });
  const datetime = await expectRequest(201, `/apps/${app.id}/fields`, {
    method: 'POST', token: adminToken, body: { code: 'datetime', name: 'Datetime', type: 'datetime' },
  });
  const attachment = await expectRequest(201, `/apps/${app.id}/fields`, {
    method: 'POST', token: adminToken, body: { code: 'attachment', name: 'Attachment', type: 'attachment' },
  });
  const restricted = await expectRequest(201, `/apps/${app.id}/fields`, {
    method: 'POST', token: adminToken, body: { code: 'restricted', name: 'Restricted', type: 'text' },
  });
  await expectRequest(200, `/apps/${app.id}/draft/acl`, {
    method: 'PUT', token: adminToken,
    body: {
      app: [],
      record: [],
      field: [{ action: 'edit', subject: { kind: 'user', id: admin.userId }, fieldId: restricted.fieldId }],
    },
  });
  await publish(adminToken, app.id);
  const record = await expectRequest(201, `/apps/${app.id}/records`, {
    method: 'POST', token: adminToken, body: { data: { [title.fieldId]: 'Original' } },
  });

  const denied = await fetch(`${apiOrigin}/apps/${app.id}/customization/resources`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'denied', kind: 'css', content: 'body { display: none }' }),
  });
  assert.equal(denied.status, 403);

  await expectRequest(201, `/apps/${app.id}/customization/resources`, {
    method: 'POST',
    token: adminToken,
    body: {
      name: 'isolated-js',
      kind: 'javascript',
      content: `
        document.body.dataset.customization = 'active';
        document.body.dataset.sequence = 'first';
        window.addEventListener('suzubase', ({ detail }) => {
          document.body.dataset.session = detail.sessionId;
          if (detail.type === 'record.edit.show' && detail.payload?.mode === 'edit') {
            window.suzubase.setField(${JSON.stringify(title.fieldId)}, 'from customization');
            window.suzubase.setField(${JSON.stringify(amount.fieldId)}, 12.5);
            window.suzubase.setField(${JSON.stringify(amount.fieldId)}, 12.534);
            window.suzubase.setField(${JSON.stringify(date.fieldId)}, '2026-02-28');
            window.suzubase.setField(${JSON.stringify(date.fieldId)}, '2026-02-30');
            window.suzubase.setField(${JSON.stringify(time.fieldId)}, '09:30');
            window.suzubase.setField(${JSON.stringify(time.fieldId)}, '25:00');
            window.suzubase.setField(${JSON.stringify(datetime.fieldId)}, '2026-02-28T09:30:00+09:00');
            window.suzubase.setField(${JSON.stringify(datetime.fieldId)}, '2026-02-28T09:30:00');
            window.suzubase.setField(${JSON.stringify(attachment.fieldId)}, ['file-id']);
            window.suzubase.setField(${JSON.stringify(restricted.fieldId)}, 'not allowed');
          }
          if (detail.type === 'customization.field.set.rejected') {
            const reasons = JSON.parse(document.body.dataset.rejections || '[]');
            reasons.push(detail.reason);
            document.body.dataset.rejections = JSON.stringify(reasons);
          }
        });
      `,
      sortOrder: 0,
      enabled: true,
    },
  });
  await expectRequest(201, `/apps/${app.id}/customization/resources`, {
    method: 'POST',
    token: adminToken,
    body: {
      name: 'isolated-css',
      kind: 'css',
      content: `.heading h1, .heading h2 { color: rgb(1, 2, 3) !important; }
        .top .brand { color: rgb(200, 1, 1) !important; }
        body { background-color: rgb(200, 1, 1) !important; }`,
      sortOrder: 2,
      enabled: true,
    },
  });
  await expectRequest(201, `/apps/${app.id}/customization/resources`, {
    method: 'POST', token: adminToken,
    body: { name: 'ordered-js', kind: 'javascript', content: `if (document.body.dataset.sequence === 'first') document.body.dataset.sequence += ',second';`, sortOrder: 1 },
  });
  const invalidCss = await fetch(`${apiOrigin}/apps/${app.id}/customization/resources`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'external-css', kind: 'css', content: 'body { background-image: url(https://example.test/x) }' }),
  });
  assert.equal(invalidCss.status, 400);

  const otherApp = await expectRequest(201, '/apps', {
    method: 'POST', token: adminToken, body: { code: 'r2-custom-other', name: 'R2 Custom Other' },
  });
  await expectRequest(201, `/apps/${otherApp.id}/customization/resources`, {
    method: 'POST', token: adminToken,
    body: { name: 'other-app-js', kind: 'javascript', content: `document.body.dataset.otherApp = 'isolated';`, enabled: true },
  });
  const errorApp = await expectRequest(201, '/apps', {
    method: 'POST', token: adminToken, body: { code: 'r2-custom-error', name: 'R2 Custom Error' },
  });
  await expectRequest(201, `/apps/${errorApp.id}/customization/resources`, {
    method: 'POST', token: adminToken,
    body: { name: 'throwing-js', kind: 'javascript', content: `throw new Error('expected test failure');` },
  });

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(10000);
    await signIn(page, admin);
    await page.getByRole('button', { name: 'R2 Custom Browser' }).click();
    await page.getByTitle('SuzuBase isolated customization').waitFor({ state: 'attached' });
    const frame = page.frameLocator('iframe[title="SuzuBase isolated customization"]');
    await frame.locator('body').waitFor({ state: 'attached' });
    let customization = null;
    for (let attempt = 0; attempt < 100 && customization !== 'active'; attempt += 1) {
      customization = await frame.locator('body').evaluate((body) => body.dataset.customization ?? null);
      if (customization !== 'active') await page.waitForTimeout(100);
    }
    assert.equal(customization, 'active');
    const data = await frame.locator('body').evaluate((body) => {
      let credentialRead = 'allowed';
      let localStorageRead = 'allowed';
      try { void window.parent.localStorage.getItem('session'); credentialRead = 'denied'; } catch { credentialRead = 'failed'; }
      try { void window.localStorage.getItem('x'); localStorageRead = 'denied'; } catch { localStorageRead = 'failed'; }
      return {
        customization: body.dataset.customization ?? null,
        credentialRead,
        localStorageRead,
      };
    });
    assert.equal(data.customization, 'active');
    assert.equal(data.credentialRead, 'failed');
    assert.equal(data.localStorageRead, 'failed');
    const cssEvidence = await page.evaluate(() => {
      const heading = document.querySelector('.heading h1');
      const topBrand = document.querySelector('.top .brand');
      const appContainer = document.querySelector('[data-customization-app]');
      return {
        headingColor: heading ? getComputedStyle(heading).color : null,
        topBrandColor: topBrand ? getComputedStyle(topBrand).color : null,
        appContainerScope: appContainer?.getAttribute('data-customization-app') ?? null,
      };
    });
    assert.equal(cssEvidence.headingColor, 'rgb(1, 2, 3)');
    assert.notEqual(cssEvidence.topBrandColor, 'rgb(200, 1, 1)');
    assert.equal(cssEvidence.appContainerScope, app.id);
    let frameSequence = null;
    for (let attempt = 0; attempt < 100 && frameSequence !== 'first,second'; attempt += 1) {
      frameSequence = await frame.locator('body').evaluate((body) => body.dataset.sequence ?? null);
      if (frameSequence !== 'first,second') await page.waitForTimeout(100);
    }
    assert.equal(frameSequence, 'first,second');
    await page.getByRole('button', { name: 'New record' }).click();
    const formFrame = page.frameLocator('form.editor iframe[title="SuzuBase isolated customization"]');
    await formFrame.locator('body').waitFor({ state: 'attached' });
    await page.waitForTimeout(300);
    const stableSrcdoc = await page.locator('form.editor iframe[title="SuzuBase isolated customization"]').getAttribute('srcdoc');
    await page.getByLabel('Title').fill('ordinary form operation');
    await page.getByLabel('Title').blur();
    await page.getByLabel('Description').fill('input keeps runtime alive');
    await page.getByLabel('Description').blur();
    await page.waitForTimeout(300);
    assert.equal(await formFrame.locator('body').evaluate((body) => body.dataset.customization), 'active');
    assert.equal(await formFrame.locator('body').evaluate((body) => body.dataset.sequence), 'first,second');
    assert.equal(await page.locator('form.editor iframe[title="SuzuBase isolated customization"]').getAttribute('srcdoc'), stableSrcdoc);

    await page.getByRole('button', { name: 'Applications' }).click();
    await page.getByRole('button', { name: 'R2 Custom Other' }).click();
    await page.getByTitle('SuzuBase isolated customization').waitFor({ state: 'attached' });
    await page.waitForTimeout(300);
    const otherFrame = page.frameLocator('iframe[title="SuzuBase isolated customization"]');
    await otherFrame.locator('body').waitFor({ state: 'attached' });
    let otherApp = null;
    for (let attempt = 0; attempt < 100 && otherApp !== 'isolated'; attempt += 1) {
      otherApp = await otherFrame.locator('body').evaluate((body) => body.dataset.otherApp ?? null);
      if (otherApp !== 'isolated') await page.waitForTimeout(100);
    }
    assert.equal(otherApp, 'isolated');

    await page.getByRole('button', { name: 'Applications' }).click();
    await page.getByRole('button', { name: 'R2 Custom Error' }).click();
    await page.getByRole('alert').waitFor({ timeout: 10000 });

    const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await signIn(mobile, admin);
    await mobile.getByRole('button', { name: 'R2 Custom Browser' }).click();
    await mobile.getByText('Customization is disabled on mobile screens.').waitFor();
    await mobile.close();

    await page.getByRole('button', { name: 'Applications' }).click();
    await page.getByRole('button', { name: 'R2 Custom Browser' }).click();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Customization' }).click();
    await page.getByText('isolated-js').waitFor();
    const jsRow = page.getByText('isolated-js').locator('xpath=ancestor::li');
    await jsRow.getByRole('button', { name: 'Disable' }).click();
    await page.getByRole('button', { name: 'Enable' }).first().waitFor();
    page.once('dialog', (dialog) => dialog.accept());
    await page.getByRole('button', { name: 'Emergency disable all customization' }).click();
    await page.getByRole('button', { name: 'Enable' }).first().waitFor();
  } finally {
    await browser.close();
  }
});
