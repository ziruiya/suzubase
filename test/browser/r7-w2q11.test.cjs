const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { expectRequest, login, provision, request } = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';

async function signIn(page, identity) {
  await page.goto(origin);
  await page.getByLabel('Email or login name').fill(identity.email);
  await page.getByLabel('Password').fill(identity.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: 'Sign out' }).waitFor();
}

test('R7-W2Q11 browser: bin surfaces space-orphaned apps to tenant admins only (CODE-06)',
  { timeout: 240000 }, async () => {
    const admin = await provision({ isAdmin: true, canManageRecycleBin: true });
    const token = await login(admin);
    const member = await provision({ tenantId: admin.tenantId, isAdmin: false, canManageRecycleBin: true });
    const space = await expectRequest(201, '/spaces', {
      method: 'POST', token, body: { name: 'q11-browser-space', visibility: 'members-only' },
    });
    const app = await expectRequest(201, '/apps', {
      method: 'POST', token,
      body: { code: 'q11-browser-orphan', name: 'Q11 Browser Orphan', spaceId: space.id },
    });
    await expectRequest(200, '/apps/' + app.id, { method: 'DELETE', token });
    await expectRequest(200, '/spaces/' + space.id, { method: 'DELETE', token });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    });
    try {
      const adminPage = await browser.newPage();
      await signIn(adminPage, admin);
      // The orphaned application is discoverable in the bin.
      await adminPage.getByText('Q11 Browser Orphan').waitFor();

      const memberPage = await browser.newPage();
      await signIn(memberPage, member);
      await memberPage.waitForTimeout(3000);
      const memberText = await memberPage.locator('main').innerText();
      assert.ok(!memberText.includes('Q11 Browser Orphan'),
        'a non-admin member must not discover the space-orphaned application');

      // The admin can act on it from the same surface: a plain restore
      // surfaces the deleted-space disposition, then detach-restore works.
      const bin = adminPage.getByRole('region', { name: 'Deleted applications' });
      await bin.getByRole('button', { name: 'Restore', exact: true }).click();
      await bin.getByRole('button', { name: 'Restore without a space' }).waitFor();
      await bin.getByRole('button', { name: 'Restore without a space' }).click();
      await adminPage.waitForFunction(
        () => !document.querySelector('main').innerText.includes('Q11 Browser Orphan'),
        undefined, { timeout: 15000 });
      const binAfter = await request('/apps?bin=true', { token });
      assert.equal(binAfter.status, 200);
      assert.ok(!binAfter.body.some((entry) => entry.id === app.id),
        'the application left the bin after the UI restore');
      const live = await request('/apps', { token });
      const restored = live.body.find((entry) => entry.id === app.id);
      assert.ok(restored, 'the application is live again');
      assert.equal(restored.spaceId, null, 'the application was detached from the deleted space');
    } finally {
      await browser.close();
    }
  });
