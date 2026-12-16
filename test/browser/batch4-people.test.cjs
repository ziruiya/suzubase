'use strict';
// Batch 4 browser smoke: the People surface end to end in the real
// Web app -- top-bar entry (visible only while the gate leaves the
// feature usable), member index -> member page -> follow, a direct
// message round trip, arrival in the notification center opening back
// onto the People surface, a post with comment and like from a second
// member, and the admin gate switch hiding and restoring the entry.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { login, provision, request } = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:15173';

// The Web app keeps its session in memory only: any reload returns to
// the login form (verified by probe, gate-independent). Gate checks
// therefore re-login after each reload; this variant waits for the
// notification entry, which renders regardless of the People gate.
async function loginUiShell(page, member) {
  await page.goto(origin);
  await page.getByLabel('メールアドレス').fill(member.email);
  await page.getByLabel('パスワード').fill(member.password);
  await page.getByRole('button', { name: 'ログイン' }).click();
  await page.getByRole('button', { name: /通知/ }).first().waitFor({ timeout: 30000 });
}

async function loginUi(page, member) {
  await page.goto(origin);
  await page.getByLabel('メールアドレス').fill(member.email);
  await page.getByLabel('パスワード').fill(member.password);
  await page.getByRole('button', { name: 'ログイン' }).click();
  await page.getByRole('button', { name: 'メンバー' }).waitFor({ timeout: 30000 });
}

test('B4-UI people surface: follow, message, notice round trip, post/comment/like, gate switch', { timeout: 240000 }, async () => {
  const admin = await provision({ isAdmin: true });
  const adminToken = await login(admin);
  const member = await provision({ tenantId: admin.tenantId });
  await request('/tenant/users/' + admin.userId, { method: 'PATCH', token: adminToken, body: { displayName: 'Ui Admin' } });
  await request('/tenant/users/' + member.userId, { method: 'PATCH', token: adminToken, body: { displayName: 'Ui Member' } });

  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  try {
    // --- Admin side: follow the member and send a message. ---
    const contextA = await browser.newContext();
    const pageA = await contextA.newPage();
    await loginUi(pageA, admin);
    await pageA.getByRole('button', { name: 'メンバー' }).click();
    await pageA.getByRole('button', { name: /Ui Member/ }).click();
    await pageA.getByRole('button', { name: 'フォローする' }).click();
    await pageA.getByRole('button', { name: 'フォローを外す' }).waitFor({ timeout: 15000 });
    await pageA.getByRole('button', { name: 'メッセージ' }).click();
    await pageA.getByPlaceholder('メッセージを入力').fill('Hello from admin');
    await pageA.getByRole('button', { name: '送信' }).click();
    await pageA.getByText('Hello from admin').waitFor({ timeout: 15000 });

    // Admin posts on their own page.
    await pageA.locator('span.inline', { has: pageA.getByRole('button', { name: 'この会話を自分の側から削除' }) }).getByRole('button', { name: '戻る' }).click();
    await pageA.getByRole('button', { name: /Ui Admin/ }).click();
    await pageA.locator('form textarea').fill('First people post');
    await pageA.getByRole('button', { name: '投稿する' }).click();
    await pageA.getByText('First people post').waitFor({ timeout: 15000 });

    // --- Member side: the notification center carries the arrival and
    // opens back onto the People thread. ---
    const contextB = await browser.newContext();
    const pageB = await contextB.newPage();
    await loginUi(pageB, member);
    await pageB.getByRole('button', { name: /通知/ }).first().click();
    const notice = pageB.locator('li', { hasText: 'New message' }).first();
    await notice.waitFor({ timeout: 30000 });
    await notice.getByRole('button', { name: 'レコードを開く' }).click();
    await pageB.getByText('Hello from admin').waitFor({ timeout: 15000 });
    await pageB.getByPlaceholder('メッセージを入力').fill('Reply from member');
    await pageB.getByRole('button', { name: '送信' }).click();
    await pageB.getByText('Reply from member').waitFor({ timeout: 15000 });

    // Member comments on and likes the admin post.
    await pageB.locator('span.inline', { has: pageB.getByRole('button', { name: 'この会話を自分の側から削除' }) }).getByRole('button', { name: '戻る' }).click();
    await pageB.getByRole('button', { name: /Ui Admin/ }).click();
    await pageB.getByText('First people post').waitFor({ timeout: 15000 });
    await pageB.getByPlaceholder('コメントを書く').fill('Nice post');
    await pageB.getByRole('button', { name: 'コメント' }).click();
    await pageB.getByText('Nice post').waitFor({ timeout: 15000 });
    await pageB.getByRole('button', { name: /^いいね \(0\)/ }).click();
    await pageB.getByRole('button', { name: /いいね \(1\)/ }).waitFor({ timeout: 15000 });

    // Member unlikes from the UI: likedByMe drives the toggle, so the
    // second click must send the DELETE and return the count to 0
    // (B4-P2-2 regression coverage: the button used to read a field the
    // API never sends, so the unlike path was unreachable).
    await pageB.getByRole('button', { name: /いいね \(1\)/ }).click();
    await pageB.getByRole('button', { name: /^いいね \(0\)/ }).waitFor({ timeout: 15000 });

    // Member deletes their own comment from the UI: the delete button
    // renders only for the comment author (derived from authorId).
    const postCard = pageB.locator('li.panel', { hasText: 'First people post' }).first();
    await postCard.locator('li', { hasText: 'Nice post' })
      .getByRole('button', { name: '削除' }).click();
    await pageB.getByText('Nice post').waitFor({ state: 'detached', timeout: 15000 });

    // --- Admin side: the author deletes their own post from the UI
    // (the delete button renders only when authorId is the caller). ---
    await pageA.getByRole('button', { name: /Ui Admin/ }).click();
    await pageA.getByText('First people post').waitFor({ timeout: 15000 });
    await pageA.locator('li.panel', { hasText: 'First people post' }).first()
      .getByRole('button', { name: '削除' }).click();
    await pageA.getByText('First people post').waitFor({ state: 'detached', timeout: 15000 });

    // --- Gate switch: off hides the entry point, restore brings it back. ---
    await request('/tenant/feature-gates/xc-people-messages', {
      method: 'PUT', token: adminToken, body: { state: 'deferred' },
    });
    await pageB.reload();
    await loginUiShell(pageB, member);
    assert.equal(await pageB.getByRole('button', { name: 'メンバー' }).count(), 0,
      'the People entry disappears when the tenant gate is off');
    await request('/tenant/feature-gates/xc-people-messages', {
      method: 'PUT', token: adminToken, body: { state: null },
    });
    await pageB.reload();
    await loginUi(pageB, member);
  } finally {
    await browser.close();
  }
});
