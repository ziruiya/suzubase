// B2-F X-W9 browser smoke: the runtime flow diagram renders with the
// current state highlighted, a hidden action button is not rendered,
// the confirm dialog enforces the required approval comment, the
// comment lands on the record, the list status chips filter by workflow
// state, and the designer settings preview renders the same diagram
// component (shared layout foundation).
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { chromium } = require('playwright');
const {
  addField, configureRuntime, createApp, expectRequest, login, provision, publish,
} = require('../../packages/db/test/support.cjs');

configureRuntime();
const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';

function state(code, name, props = {}) {
  return { id: randomUUID(), code, name, initial: false, terminal: false, assignees: [], ...props };
}
function transition(name, from, to, props = {}) {
  return { id: randomUUID(), name, fromStateId: from.id, toStateId: to.id, assignees: [], conditions: [], ...props };
}

test('B2F browser: diagram, hidden button, required comment, status chips, designer preview', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const code = 'b2f-ui-' + randomUUID().slice(0, 8);
  const app = await createApp(token, code);
  const base = '/apps/' + app.id;
  const write = (path, body, method = 'POST', status = 201) =>
    expectRequest(status, base + path, { token, body, method });
  const title = await addField(token, app.id, 'title', 'text');
  const { views: [filteredView] } = await write('/draft/views', {
    name: 'Included records',
    columns: [],
    conditions: [{ fieldId: title.fieldId, operator: 'eq', value: 'Included' }],
  });
  await publish(token, app.id);
  const draft = state('draft', 'Draft', { initial: true, assignees: [{ kind: 'creator' }] });
  const review = state('review', 'Review');
  const done = state('done', 'Done', { terminal: true });
  const submit = transition('Submit', draft, review, { commentMode: 'required' });
  const sendBack = transition('Send back', review, draft);
  const finish = transition('Finish', review, done);
  const hidden = transition('Hidden move', draft, done, { buttonHidden: true });
  await write('/workflow/draft', { states: [draft, review, done], actions: [submit, sendBack, finish, hidden] }, 'PUT', 200);
  await write('/workflow/publish');
  await write('/workflow/enabled', { enabled: true }, 'PATCH', 200);
  await write('/records', { data: {} });
  await write('/records', { data: { [title.fieldId]: 'Included' } });

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1400 }, hasTouch: true });
    page.setDefaultTimeout(10000);
    const button = (name) => page.getByRole('button', { name, exact: true });
    await page.goto(origin);
    await page.getByLabel('メールアドレス').fill(owner.email);
    await page.getByLabel('パスワード', { exact: true }).fill(owner.password);
    await button('ログイン').click();
    await page.locator('.sb-approw').filter({ hasText: 'Orders' }).click();
    await page.locator('.sb-rtable tbody tr').first().waitFor();
    assert.equal(await page.locator('.workflow-overview').count(), 0);

    // --- Record detail: diagram + hidden button + required comment ---
    await page.locator('.sb-rtable tbody tr').first().locator('td').nth(1).click();
    await page.getByRole('heading', { name: 'レコード 1', exact: true }).waitFor();
    await page.getByRole('tab', { name: '活動履歴' }).click();
    const diagram = page.locator('svg[data-testid="workflow-diagram"]');
    await diagram.waitFor();
    assert.equal(await diagram.locator('[data-state-id]').count(), 3);
    await diagram.locator('[data-state-id="' + draft.id + '"][data-current="true"]').waitFor();
    assert.equal(await button('Hidden move').count(), 0);
    await button('Submit').click();
    const confirm = page.getByRole('dialog', { name: 'ワークフロー操作の確認' });
    await confirm.waitFor();
    const confirmButton = confirm.getByRole('button', { name: 'Submit を確定', exact: true });
    assert.equal(await confirmButton.isDisabled(), true);
    await confirm.getByLabel('承認コメント').fill('ブラウザ確認コメント');
    assert.equal(await confirmButton.isDisabled(), false);
    await confirmButton.click();
    await diagram.locator('[data-state-id="' + review.id + '"][data-current="true"]').waitFor();
    await page.getByText('ブラウザ確認コメント', { exact: true }).first().waitFor();

    // --- List status chips: filter by workflow state, toggle off ---
    await page.locator('.sb-breadcrumb').getByRole('button', { name: 'Orders', exact: true }).click();
    await page.locator('.sb-rtable tbody tr').first().waitFor();
    const chips = page.locator('.workflow-status-filter');
    await chips.getByRole('button', { name: 'Review', exact: true }).click();
    await page.locator('.sb-rtable tbody tr').filter({ hasText: 'Included' }).waitFor({ state: 'detached' });
    assert.equal(await page.locator('.sb-rtable tbody tr').filter({ hasText: 'Included' }).count(), 0);
    await chips.getByRole('button', { name: 'Review', exact: true }).click();
    await page.locator('.sb-rtable tbody tr').filter({ hasText: 'Included' }).waitFor();

    // X-W10: re-enter the list after enabling the overview, then intersect
    // the selected view with the clicked state.
    await expectRequest(200, '/tenant/feature-gates/xw10-workflow-diagram-states', {
      token, method: 'PUT', body: { state: 'available' },
    });
    await page.locator('.sb-rtable tbody tr').first().locator('td').nth(1).click();
    await page.getByRole('tab', { name: '活動履歴' }).click();
    await diagram.locator('[data-current="true"]').waitFor();
    await page.locator('.sb-breadcrumb').getByRole('button', { name: 'Orders', exact: true }).click();
    const overview = page.locator('.workflow-overview');
    await overview.waitFor();
    assert.equal(await overview.locator('.workflow-legend li').count(), 6);
    assert.equal(await overview.locator('[data-state-id="' + done.id + '"]').getAttribute('data-count'), '0');

    const viewTab = page.getByRole('tab', { name: filteredView.name, exact: true });
    const included = page.locator('.sb-rtable tbody tr').filter({ hasText: 'Included' });
    await viewTab.click();
    await included.waitFor();
    const reviewNode = overview.getByRole('button', { name: /^Review/ });
    const filtered = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname.endsWith(base + '/records') && url.searchParams.get('view') === filteredView.id
        && url.searchParams.get('workflowState') === 'review' && response.ok();
    });
    await reviewNode.click();
    await filtered;
    await included.waitFor({ state: 'detached' });
    assert.equal(await reviewNode.getAttribute('aria-pressed'), 'true');
    assert.equal(await viewTab.getAttribute('aria-selected'), 'true');
    await reviewNode.press('Space');
    await included.waitFor();
    await reviewNode.tap();
    await included.waitFor({ state: 'detached' });
    await reviewNode.tap();
    await included.waitFor();

    // --- Designer settings: the same diagram renders as draft preview ---
    await button('その他').click();
  await page.getByRole('menuitem', { name: '設定', exact: true }).click();
    await button('ワークフロー').click();
    await button('公開中のバージョンを表示 1').click();
    await button('新しい下書きとして使う').click();
    const preview = page.locator('svg[data-testid="workflow-diagram"]');
    await preview.waitFor();
    assert.equal(await preview.locator('[data-state-id]').count(), 3);
  } finally {
    await browser.close();
  }
});
