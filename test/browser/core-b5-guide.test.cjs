'use strict';
// CORE-B5 (contract §2.6/5A + errata CG-CORE-01/CG-CORE-02): the portal
// guidance layer. An empty portal leads a creator straight into the
// unified creation entry instead of teaching them to open an app that
// does not exist; a member without creation rights gets the reason and
// the one legitimate next step. The first-run guide is generated from
// the member's role and visible-app state, can be skipped, stays
// skipped across reloads, and can be re-opened in place from the
// low-weight recall control in the same guide area -- a plain button
// that restores local display state, never a help destination (CG-1).
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { chromium } = require('playwright');
const {
  addField, configureRuntime, createApp, expectRequest, login, provision, publish, request,
} = require('../../packages/db/test/support.cjs');

configureRuntime();
const webOrigin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';
const shotsDir = join(__dirname, '..', '..', 'exceed-evidence', 'core-b5', 'shots');
mkdirSync(shotsDir, { recursive: true });

async function signIn(page, identity) {
  await page.goto(webOrigin);
  await page.getByLabel('メールアドレス').fill(identity.email);
  await page.getByLabel('パスワード', { exact: true }).fill(identity.password);
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();
}

async function launchPage(browser) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1200 } });
  page.setDefaultTimeout(20000);
  return page;
}

test('B5-G1: creator first run -- creator guide route, empty-state create CTA, skip and in-place recall', async () => {
  const tenantId = (await provision({})).tenantId;
  const author = await provision({ tenantId });
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  try {
    const page = await launchPage(browser);
    await signIn(page, author);

    // E02 creator route on the very first portal.
    const steps = page.locator('.sb-guide .sb-guide-steps');
    await steps.getByText('作る → 公開する → レコードを登録する').waitFor();

    // E01: the empty state itself carries the single primary action and
    // the mandated description (no "open an app" guidance into a void).
    const empty = page.locator('.sb-empty');
    await empty.getByText('まだアプリがありません').waitFor();
    await empty.getByText('業務に合わせてアプリを作成し、レコードの登録を始めます。').waitFor();
    await page.screenshot({ path: join(shotsDir, 'g1-creator-first-run.png'), fullPage: true });

    // The CTA opens the same unified creation entry as the toolbar's.
    await empty.getByRole('button', { name: 'アプリを作成', exact: true }).click();
    await page.getByRole('button', { name: '空白から作る', exact: true }).waitFor();
    // The web app keeps its session in memory only (established
    // behaviour, see batch4-people): a full navigation returns to the
    // login screen, so "coming back later" is exercised as a re-login.
    // The guide state lives in localStorage and must survive it.
    await signIn(page, author);
    await steps.getByText('作る → 公開する → レコードを登録する').waitFor();

    // Skip: the guide hides and the recall control remains in its place.
    await page.getByRole('button', { name: 'スキップ', exact: true }).click();
    const recall = page.getByRole('button', { name: '使い方ガイド', exact: true });
    await recall.waitFor();
    assert.equal(await page.locator('.sb-guide .sb-guide-steps').count(), 0,
      'skipped guide shows no steps');
    await page.screenshot({ path: join(shotsDir, 'g2-recall-strip.png'), fullPage: true });

    // The recall is a button (not a link) and restores the guide in
    // place: same URL, same portal, no navigation anywhere.
    assert.equal(await recall.evaluate((el) => el.tagName), 'BUTTON',
      'recall is a plain button, not a link (CG-1: no help destination)');
    const urlBefore = page.url();
    await recall.click();
    await steps.getByText('作る → 公開する → レコードを登録する').waitFor();
    assert.equal(page.url(), urlBefore, 'recall restores the guide in place');

    // A recalled guide persists as "showing" across a re-login; once
    // skipped again it is not forced back by one either.
    await signIn(page, author);
    await steps.getByText('作る → 公開する → レコードを登録する').waitFor();
    await page.getByRole('button', { name: 'スキップ', exact: true }).click();
    await recall.waitFor();
    await signIn(page, author);
    await recall.waitFor();
    assert.equal(await page.locator('.sb-guide .sb-guide-steps').count(), 0,
      'a skipped guide is not re-forced by a re-login');

    // CG-1: no help entry or substitute anywhere in the shell.
    assert.equal(await page.getByRole('link', { name: 'ヘルプ' }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'ヘルプ', exact: true }).count(), 0);
  } finally {
    await browser.close();
  }
});

test('B5-G2: member without creation rights -- user guide route with the record step, no create controls', async () => {
  const tenantId = (await provision({})).tenantId;
  const author = await provision({ tenantId });
  const member = await provision({ tenantId, canCreateApps: false });
  const aToken = await login(author);
  const app = await createApp(aToken, 'b5-g2-app');
  await addField(aToken, app.id, 'title', 'text');
  await publish(aToken, app.id);

  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  try {
    const page = await launchPage(browser);
    await signIn(page, member);
    await page.locator('.sb-approw').filter({ hasText: app.name }).waitFor();
    // The published app grants everyone record creation (batch-1
    // default), so the user route keeps the record step.
    await page.locator('.sb-guide .sb-guide-steps')
      .getByText('アプリを開く → レコードを確認／登録する').waitFor();
    assert.equal(await page.getByRole('button', { name: 'アプリを作成', exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: '新しいアプリ', exact: true }).count(), 0);
    await page.screenshot({ path: join(shotsDir, 'g3-member-user-route.png'), fullPage: true });
  } finally {
    await browser.close();
  }
});

test('B5-G3: member with no apps and no creation rights -- reasoned empty state, view-only guide route', async () => {
  const tenantId = (await provision({})).tenantId;
  const member = await provision({ tenantId, canCreateApps: false });
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  try {
    const page = await launchPage(browser);
    await signIn(page, member);
    // E01 second branch: reason + the one legitimate next step, and no
    // create control and no link into a page the member cannot use.
    await page.getByText('利用できるアプリがまだありません').waitFor();
    await page.getByText('アプリの所有者または管理者から共有されると、ここに表示されます。').waitFor();
    assert.equal(await page.getByRole('button', { name: 'アプリを作成', exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: '新しいアプリ', exact: true }).count(), 0);
    await page.locator('.sb-guide .sb-guide-steps')
      .getByText('アプリを開く → レコードを確認する').waitFor();
    await page.screenshot({ path: join(shotsDir, 'g4-no-apps-no-create.png'), fullPage: true });
  } finally {
    await browser.close();
  }
});

test('B5-G4: visible app without record creation -- the guide drops the record step', async () => {
  const tenantId = (await provision({})).tenantId;
  const author = await provision({ tenantId });
  const member = await provision({ tenantId, canCreateApps: false });
  const aToken = await login(author);
  const bToken = await login(member);
  const app = await createApp(aToken, 'b5-g4-app');
  await addField(aToken, app.id, 'title', 'text');
  // Tighten before the first publish: everyone may view, nobody but
  // the owner side may create records.
  await expectRequest(200, '/apps/' + app.id + '/draft/acl', {
    method: 'PUT', token: aToken,
    body: {
      app: [{ action: 'view', subject: { kind: 'everyone' } }],
      record: [{ action: 'view', subject: { kind: 'everyone' }, conditions: [] }],
      field: [],
    },
  });
  await publish(aToken, app.id);
  const detail = await request('/apps/' + app.id, { token: bToken });
  assert.equal(detail.status, 200, 'member can view the app');
  assert.equal(detail.body.can.create, false, 'member cannot create records in it');

  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  try {
    const page = await launchPage(browser);
    await signIn(page, member);
    await page.locator('.sb-approw').filter({ hasText: app.name }).waitFor();
    await page.locator('.sb-guide .sb-guide-steps')
      .getByText('アプリを開く → レコードを確認する').waitFor();
    assert.equal(await page.locator('.sb-guide .sb-guide-steps')
      .getByText('アプリを開く → レコードを確認／登録する').count(), 0,
      'the record step is not promised without the right');
    await page.screenshot({ path: join(shotsDir, 'g5-view-only-route.png'), fullPage: true });
  } finally {
    await browser.close();
  }
});
