// BATCH3-B browser smoke: the AI tools panel renders on the app screen
// with all six app-scoped sections, the finder runs end-to-end against
// a scripted BYOK endpoint, and the thread summary box renders on the
// space topic view.
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { chromium } = require('playwright');
const {
  addField, configureRuntime, createApp, expectRequest, login, provision, publish, request,
} = require('../../packages/db/test/support.cjs');

configureRuntime();
const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';

function finderProvider() {
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let content = '{}';
      try {
        const payload = JSON.parse(raw);
        const system = payload.messages?.find((m) => m.role === 'system')?.content ?? '';
        const user = payload.messages?.map((m) => m.content).join('\n') ?? '';
        if (system.includes('rank candidate business apps')) {
          const markers = [...user.matchAll(/\[(A\d+)\]/g)].map((m) => m[1]);
          content = JSON.stringify({
            results: [...new Set(markers)].map((marker) => ({ marker, reason: '候補です' })),
            suggestions: [],
          });
        }
      } catch { /* keep {} */ }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content } }],
        usage: { prompt_tokens: 3, completion_tokens: 2 },
      }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

test('B3B browser: AI tools panel renders all sections and the finder answers', async (t) => {
  const fake = await finderProvider();
  t.after(() => fake.server.close());
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  await expectRequest(200, '/tenant/ai/settings', {
    method: 'PUT', token, body: { masterEnabled: true },
  });
  const key = await expectRequest(201, '/tenant/ai/keys', {
    method: 'POST', token,
    body: { label: 'fake', providerKind: 'openai-compatible', baseUrl: `http://127.0.0.1:${fake.port}/v1`, apiKey: 'sk-byok-3b-web' },
  });
  for (const feature of ['app-creation', 'record-search', 'record-analysis',
    'thread-summary', 'process-settings', 'app-review', 'app-finder']) {
    await expectRequest(200, `/tenant/ai/features/${feature}`, {
      method: 'PUT', token, body: { enabled: true, keyId: key.key.id, modelOverride: 'fake-model-3b' },
    });
  }
  const code = 'b3b-ui-' + randomUUID().slice(0, 8);
  const app = await createApp(token, code);
  await addField(token, app.id, 'customer_name', 'text');
  await publish(token, app.id);
  const space = await expectRequest(201, '/spaces', {
    method: 'POST', token, body: { name: 'B3B UI space', visibility: 'members-only' },
  });

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1600 } });
    page.setDefaultTimeout(12000);
    const button = (name) => page.getByRole('button', { name, exact: true });
    await page.goto(origin);
    await page.getByLabel('メールアドレス').fill(owner.email);
    await page.getByLabel('パスワード', { exact: true }).fill(owner.password);
    await button('ログイン').click();

    // Thread summary box on the space topic view (visited first: the
    // portal home shows the space cards directly).
    await page.locator('main').getByRole('button', { name: /B3B UI space/ }).click();
    await page.getByRole('heading', { name: 'スレッド要約' }).waitFor();
    await page.getByText('要約はまだありません', { exact: false }).waitFor();
    // B3: the workspace no longer carries a back-to-portal button;
    // return through the shell brand (home) button.
    await page.locator('.sb-topbar .sb-brandbtn').click();

    await page.locator('.sb-approw').filter({ hasText: 'Orders' }).click();
    await button('その他').click();
    await page.getByRole('menuitem', { name: 'AI ツール', exact: true }).click();
    await page.getByRole('heading', { name: 'AI ツール' }).waitFor();
    for (const heading of ['アプリを探す', 'レコードに質問', 'アプリ構成の増分提案',
      '設定レビュー', '次アクション分析', 'プロセス設定の増分提案']) {
      await page.getByRole('heading', { name: heading }).waitFor();
    }

    // Finder end-to-end: the app itself is the only candidate for its
    // field name, and the scripted provider ranks it first.
    const finderSection = page.locator('section').filter({ hasText: 'アプリを探す' }).first();
    await finderSection.locator('input').first().fill('customer_name');
    await finderSection.getByRole('button', { name: '実行' }).click();
    await finderSection.getByText('候補です', { exact: false }).waitFor();
    assert.ok(space.id);
  } finally {
    await browser.close();
  }
});
