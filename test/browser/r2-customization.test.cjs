const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { expectRequest, login, provision, publish } = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';
const apiOrigin = process.env.TEST_API_URL ?? 'http://api:3000';

async function signIn(page, identity) {
  await page.goto(origin);
  await page.getByLabel('メールアドレス').fill(identity.email);
  await page.getByLabel('パスワード').fill(identity.password);
  await page.getByRole('button', { name: 'ログイン' }).click();
  await page.locator('.sb-app').waitFor();
}

async function mutateBeforeNextPoll(page, appId, mutate) {
  const matchesPoll = (url) => url.pathname === `/api/apps/${appId}/customization/bootstrap`;
  const mutation = Promise.withResolvers();
  // Apply the change before the real poll reaches the server so the existing
  // five-second assertions measure invalidation after a check has started.
  await page.route(matchesPoll, async (route) => {
    try {
      await mutate();
      mutation.resolve();
    } catch (error) {
      mutation.reject(error);
    } finally {
      await route.continue();
    }
  }, { times: 1 });
  await Promise.all([
    page.waitForRequest((request) => matchesPoll(new URL(request.url()))),
    mutation.promise,
  ]);
}

test('R2 customization: bridge, cache, session isolation, scope and emergency behavior', { timeout: 240000 }, async () => {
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
      app: [{ action: 'view', subject: { kind: 'user', id: sameTenantMember.userId } }],
      record: [],
      field: [{ action: 'edit', subject: { kind: 'user', id: sameTenantMember.userId }, fieldId: restricted.fieldId }],
    },
  });
  await publish(adminToken, app.id);
  const record = await expectRequest(201, `/apps/${app.id}/records`, {
    method: 'POST', token: adminToken, body: { data: {
      [title.fieldId]: 'Original',
      [description.fieldId]: 'Initial description',
      [amount.fieldId]: '1.25',
      [date.fieldId]: '2026-02-27',
      [time.fieldId]: '08:15:00',
      [datetime.fieldId]: '2026-02-27T00:15:00.000Z',
    } },
  });

  const denied = await fetch(`${apiOrigin}/apps/${app.id}/customization/resources`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'denied', kind: 'css', content: 'body { display: none }' }),
  });
  assert.equal(denied.status, 403);

  const scriptContent = `
    document.body.dataset.customization = 'active';
    document.body.dataset.resourceVersion = 'v1';
    document.body.dataset.sequence = 'first';
    window.addEventListener('suzubase', ({ detail }) => {
      document.body.dataset.session = detail.sessionId;
      const events = JSON.parse(document.body.dataset.events || '[]');
      events.push({ type: detail.type, recordId: detail.payload?.recordId ?? null });
      document.body.dataset.events = JSON.stringify(events);
      if (detail.type === 'record.edit.show' && detail.payload?.recordId) {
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
      if (detail.type === 'customization.field.set.accepted' || detail.type === 'customization.field.set.rejected') {
        const responses = JSON.parse(document.body.dataset.responses || '[]');
        responses.push({ type: detail.type, fieldId: detail.fieldId, value: detail.value, reason: detail.reason, requestId: detail.requestId });
        document.body.dataset.responses = JSON.stringify(responses);
      }
    });
  `;
  const script = await expectRequest(201, `/apps/${app.id}/customization/resources`, {
    method: 'POST',
    token: adminToken,
    body: {
      name: 'isolated-js',
      kind: 'javascript',
      content: scriptContent,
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
        .editor h2 { color: rgb(4, 5, 6) !important; }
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
  const hangApp = await expectRequest(201, '/apps', {
    method: 'POST', token: adminToken, body: { code: 'r2-custom-hang', name: 'R2 Custom Hang' },
  });
  await expectRequest(201, `/apps/${hangApp.id}/customization/resources`, {
    method: 'POST', token: adminToken,
    body: { name: 'hanging-js', kind: 'javascript', content: `document.body.dataset.started = 'yes'; while (true) {}` },
  });

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(20000);
    await signIn(page, admin);
    await page.getByRole('button', { name: 'R2 Custom Browser' }).and(page.locator('.sb-approw')).click();
    await page.getByTitle('SuzuBase カスタマイズの実行環境').waitFor({ state: 'attached' });
    const frame = page.frameLocator('iframe[title="SuzuBase カスタマイズの実行環境"]');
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
    const adminListSession = await frame.locator('body').evaluate((body) => body.dataset.session);
    await page.locator('.sb-rtable tbody tr').first().click();
    await page.getByRole('button', { name: '編集', exact: true }).click();
    const formFrame = page.frameLocator('form.editor iframe[title="SuzuBase カスタマイズの実行環境"]');
    await formFrame.locator('body').waitFor({ state: 'attached' });
    let responseDetails = [];
    for (let attempt = 0; attempt < 200 && responseDetails.length !== 11; attempt += 1) {
      responseDetails = await formFrame.locator('body').evaluate((body) => JSON.parse(body.dataset.responses || '[]'));
      if (responseDetails.length !== 11) await page.waitForTimeout(50);
    }
    assert.equal(responseDetails.length, 11, JSON.stringify(await formFrame.locator('body').evaluate((body) => ({
      customization: body.dataset.customization,
      events: body.dataset.events,
      session: body.dataset.session,
      sequence: body.dataset.sequence,
    }))));
    const stableSrcdoc = await page.locator('form.editor iframe[title="SuzuBase カスタマイズの実行環境"]').getAttribute('srcdoc');
    assert.equal(await page.locator('form.editor').locator('xpath=ancestor::div[@data-customization-app]').first()
      .getAttribute('data-customization-app'), app.id);
    const editorCssEvidence = await page.evaluate(() => ({
      color: getComputedStyle(document.querySelector('form.editor h2')).color,
      styles: [...document.querySelectorAll('style[data-suzubase-customization]')].map(({ textContent }) => textContent),
      matches: document.querySelector('form.editor h2').matches(`[data-customization-app="${document.querySelector('form.editor').dataset.customizationApp}"] .editor h2`),
    }));
    assert.equal(editorCssEvidence.color, 'rgb(4, 5, 6)', JSON.stringify(editorCssEvidence));
    assert.equal(await page.getByLabel('Title').inputValue(), 'from customization');
    assert.equal(await page.getByLabel('Amount').inputValue(), '12.5');
    assert.equal(await page.getByLabel('Date', { exact: true }).inputValue(), '2026-02-28');
    assert.equal(await page.getByLabel('Time', { exact: true }).inputValue(), '09:30:00');
    const profile = await expectRequest(200, '/auth/profile', { token: adminToken });
    const expectedDateTime = new Intl.DateTimeFormat('sv-SE', {
      timeZone: profile.timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(new Date('2026-02-28T00:30:00.000Z')).replace(' ', 'T');
    assert.equal(await page.getByLabel('Datetime', { exact: true }).inputValue(), expectedDateTime);
    assert.equal(await page.locator(`#field-${attachment.fieldId}`).inputValue(), '');
    assert.equal(await page.locator(`#field-${restricted.fieldId}`).innerText(), '—');
    assert.deepEqual(responseDetails.map(({ type, fieldId, value, reason }) =>
      ({ type, fieldId, value, reason })), [
      { type: 'customization.field.set.accepted', fieldId: title.fieldId, value: 'from customization', reason: undefined },
      { type: 'customization.field.set.accepted', fieldId: amount.fieldId, value: '12.5', reason: undefined },
      { type: 'customization.field.set.rejected', fieldId: amount.fieldId, value: undefined, reason: 'DECIMAL_PLACES_EXCEEDED' },
      { type: 'customization.field.set.accepted', fieldId: date.fieldId, value: '2026-02-28', reason: undefined },
      { type: 'customization.field.set.rejected', fieldId: date.fieldId, value: undefined, reason: 'INVALID_FIELD_VALUE' },
      { type: 'customization.field.set.accepted', fieldId: time.fieldId, value: '09:30:00', reason: undefined },
      { type: 'customization.field.set.rejected', fieldId: time.fieldId, value: undefined, reason: 'INVALID_FIELD_VALUE' },
      { type: 'customization.field.set.accepted', fieldId: datetime.fieldId, value: '2026-02-28T00:30:00.000Z', reason: undefined },
      { type: 'customization.field.set.rejected', fieldId: datetime.fieldId, value: undefined, reason: 'INVALID_FIELD_VALUE' },
      { type: 'customization.field.set.rejected', fieldId: attachment.fieldId, value: undefined, reason: 'UNSUPPORTED_IN_CUSTOMIZATION_V1' },
      { type: 'customization.field.set.rejected', fieldId: restricted.fieldId, value: undefined, reason: 'field-not-editable' },
    ]);

    const responseCount = responseDetails.length;
    await formFrame.locator('body').evaluate((body, input) => {
      parent.postMessage({
        protocol: 'suzubase.customization.v1', appId: input.appId,
        sessionId: 'stale-session-from-previous-runtime', requestId: 'stale-session-test',
        type: 'customization.field.set.request', fieldId: input.fieldId, value: 'stale overwrite',
      }, '*');
    }, { appId: app.id, fieldId: title.fieldId });
    await page.waitForTimeout(250);
    assert.equal((await formFrame.locator('body').evaluate((body) => JSON.parse(body.dataset.responses || '[]').length)), responseCount);
    assert.equal(await page.getByLabel('Title').inputValue(), 'from customization');

    await page.getByLabel('Title').fill('ordinary form operation');
    await page.getByLabel('Title').blur();
    await page.getByLabel('Description').fill('input keeps runtime alive');
    await page.getByLabel('Description').blur();
    await page.waitForTimeout(300);
    assert.equal(await formFrame.locator('body').evaluate((body) => body.dataset.customization), 'active');
    assert.equal(await formFrame.locator('body').evaluate((body) => body.dataset.sequence), 'first,second');
    assert.equal(await page.locator('form.editor iframe[title="SuzuBase カスタマイズの実行環境"]').getAttribute('srcdoc'), stableSrcdoc);
    assert.equal(await page.getByLabel('Amount').inputValue(), '12.5');
    assert.equal(await page.getByLabel('Date', { exact: true }).inputValue(), '2026-02-28');
    assert.equal(await page.getByLabel('Time', { exact: true }).inputValue(), '09:30:00');
    await page.getByRole('button', { name: 'キャンセル' }).click();
    await page.getByRole('button', { name: '破棄して離れる' }).click();
    await page.locator('.sb-breadcrumb').getByRole('button', { name: 'R2 Custom Browser', exact: true }).click();
    await page.getByRole('button', { name: 'レコードを追加' }).waitFor();
    await page.waitForTimeout(250);
    assert.equal(await page.locator('.heading h1').evaluate((heading) => getComputedStyle(heading).color), 'rgb(1, 2, 3)');
    assert.equal(await page.locator('form.editor').count(), 0);

    await page.locator('.sb-breadcrumb').getByRole('button', { name: 'ホーム', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('style[data-suzubase-customization]').length === 0);
    await page.getByRole('button', { name: 'R2 Custom Other' }).and(page.locator('.sb-approw')).click();
    await page.getByTitle('SuzuBase カスタマイズの実行環境').waitFor({ state: 'attached' });
    await page.waitForTimeout(300);
    const otherFrame = page.frameLocator('iframe[title="SuzuBase カスタマイズの実行環境"]');
    await otherFrame.locator('body').waitFor({ state: 'attached' });
    let otherApp = null;
    for (let attempt = 0; attempt < 100 && otherApp !== 'isolated'; attempt += 1) {
      otherApp = await otherFrame.locator('body').evaluate((body) => body.dataset.otherApp ?? null);
      if (otherApp !== 'isolated') await page.waitForTimeout(100);
    }
    assert.equal(otherApp, 'isolated');
    const otherHeadingColor = await page.locator('.heading h1').evaluate((heading) => getComputedStyle(heading).color);
    assert.notEqual(otherHeadingColor, 'rgb(1, 2, 3)');
    assert.equal(await page.locator('style[data-suzubase-customization]').count(), 0);

    const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await signIn(mobile, admin);
    await mobile.getByRole('button', { name: 'R2 Custom Browser' }).and(mobile.locator('.sb-approw')).click();
    await mobile.getByText('モバイル画面ではカスタマイズは無効です。').waitFor();
    await mobile.close();

    await page.getByRole('button', { name: 'アカウントメニュー' }).click();
    await page.getByRole('button', { name: 'ログアウト' }).click();
    await signIn(page, sameTenantMember);
    await page.getByRole('button', { name: 'R2 Custom Browser' }).and(page.locator('.sb-approw')).click();
    const memberFrame = page.frameLocator('iframe[title="SuzuBase カスタマイズの実行環境"]');
    await memberFrame.locator('body').waitFor({ state: 'attached' });
    let memberSession = null;
    for (let attempt = 0; attempt < 100 && memberSession === null; attempt += 1) {
      memberSession = await memberFrame.locator('body').evaluate((body) => body.dataset.session ?? null);
      if (memberSession === null) await page.waitForTimeout(100);
    }
    assert.ok(memberSession);
    assert.notEqual(memberSession, adminListSession);
    await memberFrame.locator('body').evaluate((body, input) => {
      parent.postMessage({
        protocol: 'suzubase.customization.v1', appId: input.appId,
        sessionId: input.staleSessionId, requestId: 'previous-user-session-test',
        type: 'customization.field.set.request', fieldId: input.fieldId, value: 'previous-user overwrite',
      }, '*');
    }, { appId: app.id, fieldId: title.fieldId, staleSessionId: adminListSession });
    await page.waitForTimeout(250);
    assert.equal(await memberFrame.locator('body').evaluate((body) =>
      JSON.parse(body.dataset.responses || '[]').some(({ requestId }) => requestId === 'previous-user-session-test')), false);

    const metadataBeforeUpdate = await expectRequest(200, `/apps/${app.id}/customization/resources`, { token: adminToken });
    const oldScript = metadataBeforeUpdate.find(({ id }) => id === script.id);
    const newScriptContent = scriptContent.replace("resourceVersion = 'v1'", "resourceVersion = 'v2'");
    const updatedScript = await expectRequest(200, `/apps/${app.id}/customization/resources/${script.id}`, {
      method: 'PATCH', token: adminToken, body: { content: newScriptContent },
    });
    assert.equal(updatedScript.version, oldScript.version + 1);
    assert.notEqual(updatedScript.sha256, oldScript.sha256);
    await page.getByRole('button', { name: 'アカウントメニュー' }).click();
    await page.getByRole('button', { name: 'ログアウト' }).click();
    await page.reload();
    await signIn(page, admin);
    await page.getByRole('button', { name: 'R2 Custom Browser' }).and(page.locator('.sb-approw')).click();
    const refreshedFrame = page.frameLocator('iframe[title="SuzuBase カスタマイズの実行環境"]');
    await refreshedFrame.locator('body').waitFor({ state: 'attached' });
    let refreshedVersion = null;
    for (let attempt = 0; attempt < 100 && refreshedVersion !== 'v2'; attempt += 1) {
      refreshedVersion = await refreshedFrame.locator('body').evaluate((body) => body.dataset.resourceVersion ?? null);
      if (refreshedVersion !== 'v2') await page.waitForTimeout(100);
    }
    assert.equal(refreshedVersion, 'v2');
    const currentMetadata = await expectRequest(200, `/apps/${app.id}/customization/resources`, { token: adminToken });
    assert.equal(currentMetadata.find(({ id }) => id === script.id).sha256, updatedScript.sha256);
    const cssId = currentMetadata.find(({ name }) => name === 'isolated-css').id;
    await mutateBeforeNextPoll(page, app.id, () =>
      expectRequest(200, `/apps/${app.id}/customization/resources/${cssId}`, { method: 'DELETE', token: adminToken }));
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.heading h1')).color !== 'rgb(1, 2, 3)',
      null, { timeout: 5000 });
    assert.notEqual(await page.locator('.heading h1').evaluate((heading) => getComputedStyle(heading).color), 'rgb(1, 2, 3)');
    assert.equal(await page.locator('style[data-suzubase-customization]').count(), 0);

    const cssRecreated = await expectRequest(201, `/apps/${app.id}/customization/resources`, {
      method: 'POST', token: adminToken, body: {
        name: 'isolated-css-restored', kind: 'css',
        content: `.heading h1, .heading h2 { color: rgb(1, 2, 3) !important; }
          .editor h2 { color: rgb(4, 5, 6) !important; }
          .top .brand { color: rgb(200, 1, 1) !important; }
          body { background-color: rgb(200, 1, 1) !important; }`,
        sortOrder: 2, enabled: true,
      },
    });
    assert.ok(cssRecreated.id);
    await page.reload();
    await signIn(page, admin);
    await page.getByRole('button', { name: 'R2 Custom Browser' }).and(page.locator('.sb-approw')).click();
    await page.waitForFunction(() => {
      const heading = document.querySelector('.heading h1');
      return heading && getComputedStyle(heading).color === 'rgb(1, 2, 3)';
    });
    const runningFrame = page.frameLocator('iframe[title="SuzuBase カスタマイズの実行環境"]');
    await runningFrame.locator('body').waitFor({ state: 'attached' });
    let runningScript = null;
    for (let attempt = 0; attempt < 100 && runningScript !== 'active'; attempt += 1) {
      runningScript = await runningFrame.locator('body').evaluate((body) => body.dataset.customization ?? null);
      if (runningScript !== 'active') await page.waitForTimeout(100);
    }
    assert.equal(runningScript, 'active');
    await runningFrame.locator('body').evaluate((body) => {
      body.dataset.preEmergency = 'loaded';
    });
    await mutateBeforeNextPoll(page, app.id, () =>
      expectRequest(201, `/apps/${app.id}/customization/emergency-disable`, { method: 'POST', token: adminToken }));
    await page.getByRole('alert').waitFor({ timeout: 5000 });
    await page.waitForFunction(() => document.querySelectorAll('style[data-suzubase-customization]').length === 0);
    assert.equal(await runningFrame.locator('body').evaluate((body) => body.dataset.customization ?? null), null);
    await page.getByRole('button', { name: 'レコードを追加' }).waitFor();

    await page.locator('.sb-breadcrumb').getByRole('button', { name: 'ホーム', exact: true }).click();
    await page.getByRole('button', { name: 'R2 Custom Hang' }).and(page.locator('.sb-approw')).click();
    const hangStarted = Date.now();
    await page.getByRole('alert').waitFor({ timeout: 20000 });
    const hangDuration = Date.now() - hangStarted;
    assert.ok(hangDuration >= 7500, `timeout fired too early: ${hangDuration}ms`);
    assert.ok(hangDuration <= 12000, `8-second timeout took too long: ${hangDuration}ms`);
    await page.getByRole('button', { name: 'その他', exact: true }).click();
    await page.getByRole('menuitem', { name: '設定', exact: true }).click();
    await page.locator('.sb-breadcrumb').getByRole('button', { name: 'ホーム', exact: true }).waitFor();
  } finally {
    await browser.close();
  }
});
