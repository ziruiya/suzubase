'use strict';
// Batch2-A seg3 X-S1: the Secure Access administration tab in the real UI.
// A tenant administrator opens Users & organizations > Secure Access,
// registers the tenant CA (public certificate), registers a member's
// device certificate (serial / fingerprint / expiry are shown as parsed by
// the server), then revokes it. Ground truth is read back over the API.
// Fictitious test PKI generated with the system openssl CLI.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomBytes, X509Certificate } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { expectRequest, login, provision } = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';

function testPki() {
  const dir = mkdtempSync(join(tmpdir(), 'sb2a-xs1-ui-'));
  const ossl = (args) => execFileSync('openssl', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'];
  ossl(['req', '-x509', ...ec, '-keyout', 'ca-key.pem', '-out', 'ca.pem', '-days', '3650', '-subj', '/CN=SB2A UI CA',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign']);
  ossl(['req', ...ec, '-keyout', 'dev-key.pem', '-out', 'dev.csr', '-subj', '/CN=ui-laptop']);
  writeFileSync(join(dir, 'dev.ext'), 'basicConstraints=CA:FALSE\nextendedKeyUsage=clientAuth\n');
  ossl(['x509', '-req', '-in', 'dev.csr', '-CA', 'ca.pem', '-CAkey', 'ca-key.pem', '-set_serial', '0x' + randomBytes(8).toString('hex'),
    '-out', 'dev.pem', '-days', '400', '-extfile', 'dev.ext']);
  const ca = readFileSync(join(dir, 'ca.pem'), 'utf8');
  const device = readFileSync(join(dir, 'dev.pem'), 'utf8');
  rmSync(dir, { recursive: true, force: true });
  return { ca, device, x509: new X509Certificate(device), caX509: new X509Certificate(ca) };
}

test('XS1-B1 Secure Access tab: register CA and device certificate, see parsed fields, revoke', async () => {
  const admin = await provision({ isAdmin: true });
  const member = await provision({ tenantId: admin.tenantId, email: `ui-${randomBytes(4).toString('hex')}@example.test` });
  const adminToken = await login(admin);
  const pki = testPki();
  const serial = pki.x509.serialNumber.toUpperCase().replace(/^0+(?=.)/, '');

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(8000);
    page.on('dialog', (dialog) => void dialog.accept());
    const button = (name) => page.getByRole('button', { name, exact: true });
    await page.goto(origin);
    await page.getByLabel('メールアドレス').fill(admin.email);
    await page.getByLabel('パスワード', { exact: true }).fill(admin.password);
    await button('ログイン').click();
    await button('アカウントメニュー').click();
    await button('ユーザー・組織').click();
    await button('セキュアアクセス（クライアント証明書）').click();
    await page.getByRole('heading', { name: 'アクセスポリシー' }).waitFor();
    await page.getByText('信頼アンカーは登録されていません。').waitFor();

    const anchors = page.getByRole('region', { name: '信頼アンカー（テナント CA の公開証明書）' });
    await anchors.getByLabel('名前').fill('Corporate device CA');
    await anchors.getByLabel('CA 証明書（PEM、公開証明書のみ）').fill(pki.ca);
    await button('信頼アンカーを登録').click();
    await anchors.getByText(pki.caX509.fingerprint256.replace(/:/g, '').toLowerCase()).waitFor();

    const devices = page.getByRole('region', { name: 'デバイス証明書' });
    await devices.locator('select[name=userId]').selectOption(member.userId);
    await devices.getByLabel('デバイス名').fill('Laptop');
    await devices.getByLabel('デバイス証明書（PEM、公開証明書のみ）').fill(pki.device);
    await button('デバイス証明書を登録').click();
    const row = devices.locator('tr', { hasText: 'Laptop' });
    await row.getByText(serial, { exact: true }).waitFor();
    await row.getByText('有効', { exact: true }).waitFor();

    const listed = await expectRequest(200, '/tenant/secure-access/certificates', { token: adminToken });
    assert.equal(listed.certificates.length, 1);
    assert.equal(listed.certificates[0].userId, member.userId);
    assert.equal(listed.certificates[0].fingerprintSha256, pki.x509.fingerprint256.replace(/:/g, '').toLowerCase());

    await row.getByRole('button', { name: '失効' }).click();
    await row.getByText('失効済み', { exact: true }).waitFor();
    const after = await expectRequest(200, '/tenant/secure-access/certificates', { token: adminToken });
    assert.equal(after.certificates[0].status, 'revoked');
    assert.equal(after.certificates[0].revokeReason, 'admin');
  } finally {
    await browser.close();
  }
});
