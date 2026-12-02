'use strict';
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { addField, expectRequest, login, provision, publish } = require('../../packages/db/test/support.cjs');
const { deliverNotifications } = require('../../apps/api/dist/notification-worker.js');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:15173';

async function signIn(page, identity) {
  await page.goto(origin);
  await page.getByLabel('Email or login name').fill(identity.email);
  await page.getByLabel('Password').fill(identity.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: 'Sign out' }).waitFor();
}

test('FGJ browser (L7 / FGJ-CODE-01-R1-R1): a stale preference response cannot resurrect a disabled state',
  { timeout: 240000 }, async () => {
    const owner = await provision({ isAdmin: true });
    const token = await login(owner);
    const app = await expectRequest(201, '/apps', {
      method: 'POST', token, body: { code: 'fgj-race-' + randomUUID().slice(0, 8), name: 'FGJ Race' },
    });
    const title = await addField(token, app.id, 'title', 'text');
    await publish(token, app.id);
    const rules = [{ id: randomUUID(), enabled: true, trigger: 'created',
      recipients: [{ kind: 'user', id: owner.userId }], conditions: [], title: 'CREATED', body: 'a record was created' }];
    await expectRequest(200, '/apps/' + app.id + '/notification-rules', { token, method: 'PUT', body: { rules } });
    await publish(token, app.id);
    const createRecord = async (value) => {
      await expectRequest(201, '/apps/' + app.id + '/records', {
        token, method: 'POST', body: { data: { [title.fieldId]: value } },
      });
      await deliverNotifications(owner, false);
    };
    const prefs = await expectRequest(200, '/notification-preferences', { token });
    const enabledPrefs = { ...prefs, desktopEnabled: true };
    await expectRequest(200, '/notification-preferences', { token, method: 'PUT', body: enabledPrefs });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    });
    try {
      const page = await browser.newPage();
      await page.addInitScript(() => {
        window.__desktop = [];
        class StubNotification {
          static permission = 'granted';
          static async requestPermission() { return 'granted'; }
          constructor(title, options) { window.__desktop.push({ title, body: (options && options.body) || '' }); }
          close() {}
        }
        window.Notification = StubNotification;
      });
      // Hold the FIRST preference GET (the watcher's initial load, request
      // A); every later request goes to the real server. A is eventually
      // fulfilled with a STALE body claiming desktopEnabled=true.
      let releaseA;
      const aHeld = new Promise((resolve) => { releaseA = resolve; });
      let getCount = 0;
      await page.route('**/notification-preferences', async (route) => {
        if (route.request().method() === 'GET') {
          getCount += 1;
          if (getCount === 1) {
            await aHeld;
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(enabledPrefs) });
            return;
          }
        }
        await route.continue();
      });
      await signIn(page, owner);
      // While A is still in flight, the user disables desktop
      // notifications in the UI: the PUT lands and the preference-changed
      // event starts request B, which returns the real (disabled) state.
      await page.getByRole('button', { name: /Notifications,/ }).click();
      const toggle = page.getByLabel(/Desktop notifications/);
      await toggle.waitFor();
      await toggle.uncheck();
      await page.waitForTimeout(1500);
      // Now the stale A response lands. A correct watcher discards it.
      releaseA();
      await page.waitForTimeout(1500);
      await createRecord('one');
      await page.waitForTimeout(35000);
      await createRecord('two');
      await page.waitForTimeout(40000);
      assert.equal(await page.evaluate(() => window.__desktop.length), 0,
        'stale preference response must not re-enable the watcher');
    } finally {
      await browser.close();
    }
  });

const desktopCount = (page) => page.evaluate(() => window.__desktop.length);
async function waitForDesktop(page, expected, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await desktopCount(page) >= expected) return;
    await page.waitForTimeout(2000);
  }
  assert.equal(await desktopCount(page), expected, 'desktop notification count reached ' + expected);
}

test('FGJ browser (L7 / FGJ-CODE-01): unread rise fires exactly one desktop notification across re-renders; preference toggles apply immediately',
  { timeout: 300000 }, async () => {
    const owner = await provision({ isAdmin: true });
    const token = await login(owner);
    const app = await expectRequest(201, '/apps', {
      method: 'POST', token, body: { code: 'fgj-browser-' + randomUUID().slice(0, 8), name: 'FGJ Browser' },
    });
    const title = await addField(token, app.id, 'title', 'text');
    await publish(token, app.id);
    const rules = [{ id: randomUUID(), enabled: true, trigger: 'created',
      recipients: [{ kind: 'user', id: owner.userId }], conditions: [], title: 'CREATED', body: 'a record was created' }];
    await expectRequest(200, '/apps/' + app.id + '/notification-rules', { token, method: 'PUT', body: { rules } });
    await publish(token, app.id);
    const createRecord = async (value) => {
      await expectRequest(201, '/apps/' + app.id + '/records', {
        token, method: 'POST', body: { data: { [title.fieldId]: value } },
      });
      await deliverNotifications(owner, false);
    };
    const prefs = await expectRequest(200, '/notification-preferences', { token });
    await expectRequest(200, '/notification-preferences', {
      token, method: 'PUT',
      body: { emailEnabled: prefs.emailEnabled, emailScope: prefs.emailScope, emailFormat: prefs.emailFormat, desktopEnabled: true },
    });
    await createRecord('one');
    await createRecord('two');

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    });
    try {
      const page = await browser.newPage();
      await page.addInitScript(() => {
        window.__desktop = [];
        class StubNotification {
          static permission = 'granted';
          static async requestPermission() { return 'granted'; }
          constructor(title, options) { window.__desktop.push({ title, body: (options && options.body) || '' }); }
          close() {}
        }
        window.Notification = StubNotification;
      });
      await signIn(page, owner);
      // Baseline: two unread exist before sign-in; the watcher must NOT
      // fire for the pre-existing backlog.
      await page.getByRole('button', { name: /Notifications, 2 unread/ }).waitFor({ timeout: 20000 });
      await page.waitForTimeout(3000);
      assert.equal(await desktopCount(page), 0);
      // A third notification arrives; the app re-renders (unread bell
      // updates) — the watcher baseline must survive (FGJ-CODE-01).
      await createRecord('three');
      await waitForDesktop(page, 1, 60000);
      const fired = await page.evaluate(() => window.__desktop[0]);
      assert.equal(fired.title, 'CREATED');
      // Preference immediacy: toggling in the UI must reach the running
      // watcher without a reload or page switch.
      await page.getByRole('button', { name: /Notifications,/ }).click();
      const toggle = page.getByLabel(/Desktop notifications/);
      await toggle.waitFor();
      assert.equal(await toggle.isChecked(), true);
      await toggle.uncheck();
      await page.waitForTimeout(1000);
      await createRecord('four');
      await page.waitForTimeout(35000);
      assert.equal(await desktopCount(page), 1, 'disabled preference stops desktop notifications immediately');
      await toggle.check();
      // FGJ-CODE-01-R1: across a full polling cycle after re-enabling, the
      // notification that arrived while disabled ('four') must NOT be
      // catch-up fired — the watcher re-baselines silently.
      await page.waitForTimeout(35000);
      assert.equal(await desktopCount(page), 1, 're-enabling does not catch-up fire notifications from the disabled window');
      await createRecord('five');
      await waitForDesktop(page, 2, 60000);
      // And no third, spurious notification across another full cycle.
      await page.waitForTimeout(35000);
      assert.equal(await desktopCount(page), 2, 'no spurious third notification');
    } finally {
      await browser.close();
    }
  });
