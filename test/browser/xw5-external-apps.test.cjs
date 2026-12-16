// X-W5 browser smoke: the Directory "External apps" tab is reachable
// through the real UI; an administrator enables the feature gate,
// creates a REST connection to a local stub, tests it, defines an
// external application, verifies it, and browses + writes records
// through the panel. The W1 caveat from the records response and the
// W3 caveat for undetectable conflicts are visible.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const http = require('node:http');
const { chromium } = require('playwright');
const { configureRuntime, login, provision } = require('../../packages/db/test/support.cjs');

configureRuntime();
const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';

function startStub() {
  const items = new Map([['A1', { code: 'A1', label: 'Alpha', qty: 3 }]]);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://stub');
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body === undefined ? '' : JSON.stringify(body));
    };
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      const itemMatch = url.pathname.match(/^\/items\/(.+)$/);
      if (req.method === 'GET' && url.pathname === '/items') {
        send(200, { items: [...items.values()] });
      } else if (req.method === 'GET' && itemMatch) {
        const row = items.get(decodeURIComponent(itemMatch[1]));
        if (row) send(200, row); else send(404, { error: 'not found' });
      } else if (req.method === 'POST' && url.pathname === '/items') {
        items.set(body.code, body); send(201, body);
      } else if (req.method === 'PUT' && itemMatch) {
        items.set(decodeURIComponent(itemMatch[1]), body); send(200, body);
      } else if (req.method === 'DELETE' && itemMatch) {
        items.delete(decodeURIComponent(itemMatch[1])); res.writeHead(204); res.end();
      } else send(404, { error: 'unknown' });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

test('X-W5 browser: external apps tab end-to-end', async () => {
  const stub = await startStub();
  const owner = await provision({ isAdmin: true });
  await login(owner);
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1600 } });
    page.setDefaultTimeout(15000);
    await page.goto(origin);
    await page.getByLabel('メールアドレス').fill(owner.email);
    await page.getByLabel('パスワード', { exact: true }).fill(owner.password);
    await page.getByRole('button', { name: 'ログイン', exact: true }).click();
    await page.getByRole('button', { name: 'アカウントメニュー' }).waitFor();

    // Enable the feature gate first (factory state is deferred).
    await page.getByRole('button', { name: 'アカウントメニュー' }).click();
    await page.getByRole('button', { name: 'ユーザー・組織', exact: true }).click();
    await page.getByRole('button', { name: '機能ゲート', exact: true }).click();
    await page.getByText('xw5-external-apps', { exact: true }).waitFor();
    await page.getByLabel('xw5-external-apps', { exact: true }).selectOption('available');
    await page.getByText('機能ゲートを保存しました。', { exact: true }).waitFor();

    // External apps tab.
    await page.getByRole('button', { name: '外部アプリ', exact: true }).click();
    await page.getByRole('heading', { name: '外部接続' }).waitFor();

    // Create + test the REST connection.
    const connectionForm = page.locator('form').filter({ hasText: '資格情報' }).first();
    await connectionForm.locator('label', { hasText: '名前' }).first().locator('input').fill('Stub REST');
    await connectionForm.locator('label', { hasText: 'ベースURL' }).locator('input')
      .fill(`http://127.0.0.1:${stub.port}`);
    await connectionForm.getByRole('button', { name: '接続を作成', exact: true }).click();
    await page.getByText('保存しました。', { exact: true }).waitFor();
    await page.getByRole('button', { name: '接続テスト', exact: true }).click();
    await page.getByText('接続テスト成功', { exact: false }).waitFor();
    // Connections start disabled; enable before the gateway serves it.
    await page.getByRole('button', { name: '有効化', exact: true }).click();
    await page.getByRole('button', { name: '無効化', exact: true }).waitFor();

    // Define + verify the external application.
    const appForm = page.locator('form').filter({ hasText: 'フィールド定義' }).first();
    await appForm.locator('label', { hasText: '名前' }).first().locator('input').fill('Stub Items');
    await appForm.locator('label', { hasText: 'アプリコード' }).locator('input').fill('xw5-browser-items');
    await appForm.locator('label', { hasText: 'リソースパス' }).locator('input').fill('items');
    await appForm.locator('label', { hasText: '一覧オペレーション' }).locator('input').fill('items');
    await appForm.locator('label', { hasText: '取得オペレーション' }).locator('input').fill('items/{key}');
    await appForm.locator('label', { hasText: '作成オペレーション' }).locator('input').fill('items');
    await appForm.locator('label', { hasText: '更新オペレーション' }).locator('input').fill('items/{key}');
    await appForm.locator('label', { hasText: '削除オペレーション' }).locator('input').fill('items/{key}');
    await appForm.locator('label', { hasText: '一覧の形式' }).locator('select').selectOption('items');
    await appForm.locator('label', { hasText: '主キー' }).locator('input').fill('code');
    await appForm.locator('label', { hasText: 'フィールド定義' }).locator('textarea')
      .fill('[{"externalName":"code","code":"code","name":"Code","type":"text","required":true},{"externalName":"label","code":"label","name":"Label","type":"text"},{"externalName":"qty","code":"qty","name":"Qty","type":"number"}]');
    await appForm.getByRole('button', { name: '外部アプリを作成', exact: true }).click();
    await page.getByText('保存しました。', { exact: true }).waitFor();
    // Scope the panel status assertions to this app's panel: after a
    // verify, the verified label exists both in the page-level status
    // line (p[role=status]) and in the app panel's own badge span, so
    // an unscoped getByText double-matches in strict mode (X-S7 P3).
    const appPanel = page.locator('div.panel').filter({ hasText: 'Stub Items' });
    // W3 caveat: no conflict detection was declared for this app.
    await appPanel.getByText('競合を検出できません', { exact: false }).waitFor();
    await appPanel.getByRole('button', { name: '検証', exact: true }).click();
    await appPanel.getByText('検証済み', { exact: false }).waitFor();

    // Browse the live records (W1 caveat from the response) and write
    // one record through the panel.
    await page.getByRole('button', { name: 'レコードを表示', exact: true }).click();
    await page.getByText('外部システムに保存されています', { exact: false }).waitFor();
    await page.getByText('Alpha', { exact: false }).waitFor();
    await page.locator('label', { hasText: 'データ（JSON）' }).locator('textarea')
      .fill(JSON.stringify({ code: 'B9', label: 'BrowserMade', qty: '1' }));
    await page.getByRole('button', { name: 'レコード作成', exact: true }).click();
    await page.getByText('BrowserMade', { exact: false }).waitFor();
    assert.ok(true);
  } finally {
    await browser.close();
    stub.server.closeAllConnections?.();
    stub.server.close();
  }
});
