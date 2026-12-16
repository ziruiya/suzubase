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
  await page.getByLabel('メールアドレス').fill(identity.email);
  await page.getByLabel('パスワード').fill(identity.password);
  await page.getByRole('button', { name: 'ログイン' }).click();
  await page.getByRole('button', { name: 'アカウントメニュー' }).waitFor();
}

async function waitForDesktopCount(page, expected, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const count = await page.evaluate(() => window.__desktop.length);
    if (count >= expected) return;
    await page.waitForTimeout(200);
  }
  assert.equal(await page.evaluate(() => window.__desktop.length), expected, `desktop notifications reached ${expected}`);
}

test('M-01 regression: sourceType gates notice localization consistently across desktop, portal widget, and notification center',
  { timeout: 120000 }, async () => {
    const systemSecret = process.env.SUZUBASE_SYSTEM_NOTIFICATION_SECRET;
    assert.ok(systemSecret, 'integration system notification credential must be configured');

    const owner = await provision({ isAdmin: true });
    const token = await login(owner);
    const app = await expectRequest(201, '/apps', {
      method: 'POST', token, body: { code: 'm01-ui-' + randomUUID().slice(0, 8), name: 'M01 Notice App' },
    });
    const kindField = await addField(token, app.id, 'kind', 'text');
    await publish(token, app.id);

    const user = [{ kind: 'user', id: owner.userId }];
    const rules = [
      {
        id: randomUUID(), enabled: true, trigger: 'created', recipients: user,
        conditions: [{ fieldId: kindField.fieldId, operator: 'eq', value: 'business' }],
        title: 'Order approved', body: 'Please review order 42.',
      },
      {
        id: randomUUID(), enabled: true, trigger: 'created', recipients: user,
        conditions: [{ fieldId: kindField.fieldId, operator: 'eq', value: 'record-default' }],
        title: 'Record notification', body: 'Verbatim record default body.',
      },
      {
        id: randomUUID(), enabled: true, trigger: 'created', recipients: user,
        conditions: [{ fieldId: kindField.fieldId, operator: 'eq', value: 'same-title' }],
        title: 'Deployment backup failed', body: 'User custom body for same-title check.',
      },
      {
        id: randomUUID(), enabled: true, trigger: 'created', recipients: user,
        conditions: [{ fieldId: kindField.fieldId, operator: 'eq', value: 'same-body' }],
        title: 'User custom title for same-body check',
        body: 'A backup operation failed. Check deployment logs and local alerts for diagnostics.',
      },
    ];
    await expectRequest(200, `/apps/${app.id}/notification-rules`, { token, method: 'PUT', body: { rules } });
    await publish(token, app.id);

    const prefs = await expectRequest(200, '/notification-preferences', { token });
    await expectRequest(200, '/notification-preferences', {
      token, method: 'PUT',
      body: {
        emailEnabled: prefs.emailEnabled, emailScope: prefs.emailScope,
        emailFormat: prefs.emailFormat, desktopEnabled: true,
      },
    });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      page.setDefaultTimeout(10000);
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

      const initialUnread = page.waitForResponse((response) =>
        response.url().includes('/notifications/unread') && response.status() === 200);
      await signIn(page, owner);
      await initialUnread;
      // Allow the desktop watcher's initial loadPreferences().then(check) to establish baseline=0.
      await page.waitForTimeout(500);

      const triggerRecord = async (kind) => {
        await expectRequest(201, `/apps/${app.id}/records`, {
          token, method: 'POST', body: { data: { [kindField.fieldId]: kind } },
        });
        assert.equal((await deliverNotifications(owner, false)).inserted, 1);
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      };

      // 1) Ordinary business notification -> verbatim
      await triggerRecord('business');
      await waitForDesktopCount(page, 1);

      // 2) Revoked 'Record notification' default title -> verbatim
      await triggerRecord('record-default');
      await waitForDesktopCount(page, 2);

      // 3) User custom notification with system-identical title -> verbatim
      await triggerRecord('same-title');
      await waitForDesktopCount(page, 3);

      // 4) User custom notification with system-identical body -> verbatim
      await triggerRecord('same-body');
      await waitForDesktopCount(page, 4);

      // 5) Genuine system fixed notification (sourceType === 'SYSTEM') -> localized
      await expectRequest(201, '/notifications/system/deliver', {
        method: 'POST',
        headers: { 'x-suzubase-system-secret': systemSecret },
        body: {
          tenantId: owner.tenantId,
          sourceEventId: randomUUID(),
          dedupKey: `m01-browser:${randomUUID()}`,
          eventType: 'BACKUP_FAILED',
          occurredAt: new Date().toISOString(),
          targetRole: 'TENANT_ADMIN',
          payload: { operation: 'create', status: 'failed' },
        },
      });
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await waitForDesktopCount(page, 5);

      const expectedDesktop = [
        { title: 'Order approved', body: 'Please review order 42.' },
        { title: 'Record notification', body: 'Verbatim record default body.' },
        { title: 'Deployment backup failed', body: 'User custom body for same-title check.' },
        {
          title: 'User custom title for same-body check',
          body: 'A backup operation failed. Check deployment logs and local alerts for diagnostics.',
        },
        {
          title: 'デプロイのバックアップに失敗しました',
          body: 'バックアップ処理に失敗しました。診断のため、デプロイログとローカルアラートを確認してください。',
        },
      ];
      const desktop = await page.evaluate(() => window.__desktop);
      assert.deepEqual(desktop, expectedDesktop, 'desktop notifications must localize only sourceType=SYSTEM notices');

      // Open NotificationCenter and verify it renders the exact same 5 notices in ja,
      // and also respects zh switching only for sourceType === 'SYSTEM'.
      await page.getByRole('button', { name: /通知、未読5件/ }).click();
      const center = page.locator('section[aria-label="通知"]');
      await center.getByText('Order approved', { exact: true }).waitFor();
      const centerText = await center.innerText();
      for (const expected of expectedDesktop) {
        assert.ok(centerText.includes(expected.title), `notification center should contain title: ${expected.title}`);
        assert.ok(centerText.includes(expected.body), `notification center should contain body: ${expected.body}`);
      }
      assert.equal(await center.getByText('デプロイのバックアップに失敗しました').count(), 1);
      assert.equal(await center.getByText('Deployment backup failed', { exact: true }).count(), 1);

      await page.getByRole('button', { name: 'アカウントメニュー' }).click();
      await page.getByLabel('言語').selectOption('zh');
      await page.keyboard.press('Escape');
      await center.getByText('部署备份失败', { exact: true }).waitFor();
      const centerZhText = await center.innerText();
      assert.ok(centerZhText.includes('备份操作失败。请检查部署日志和本地告警以进行诊断。'));
      assert.ok(centerZhText.includes('Order approved'));
      assert.ok(centerZhText.includes('Record notification'));
      assert.ok(centerZhText.includes('Deployment backup failed'));
      assert.ok(centerZhText.includes('User custom title for same-body check'));
      await page.getByRole('button', { name: '账户菜单' }).click();
      await page.getByLabel('语言').selectOption('ja');
      await page.keyboard.press('Escape');

      // Toggle notification center closed to remount the Home Portal and verify the Portal notifications widget.
      await page.getByRole('button', { name: /通知、未読5件/ }).click();
      const portalWidget = page.locator('section.portal-widget').filter({
        has: page.getByRole('heading', { name: '通知' }),
      });
      await portalWidget.getByText('● Order approved', { exact: true }).waitFor();
      const portalText = await portalWidget.innerText();
      for (const expected of expectedDesktop) {
        assert.ok(portalText.includes(expected.title), `portal widget should contain title: ${expected.title}`);
        assert.ok(portalText.includes(expected.body), `portal widget should contain body: ${expected.body}`);
      }
      // Verify the user custom same-title did NOT turn into a second localized system title.
      assert.equal(await portalWidget.getByText('デプロイのバックアップに失敗しました').count(), 1);
      assert.equal(await portalWidget.getByText('● Deployment backup failed', { exact: true }).count(), 1);
    } finally {
      await browser.close();
    }
  });
