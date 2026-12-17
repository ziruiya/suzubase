'use strict';
// R2 TRACK-B browser evidence:
// - TC-A2 (B-M03): permission-compare unknowns render as warnings with
//   object + reason + next step, never as a green/allowed state.
// - B-M06: full test-run E2E — submit, role switch, approve, shadow
//   automation, zero formal writes, exit and re-enter.
// - B-M07: colleagues preset is an incremental merge — diff panel +
//   explicit confirmation on an app with existing rules, direct
//   initialisation on a blank app, cancel leaves the ACL untouched.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { chromium } = require('playwright');
const { addField, createApp, expectRequest, login, provision, publish, request } = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';

async function signIn(page, identity) {
  await page.goto(origin);
  await page.getByLabel('メールアドレス').fill(identity.email);
  await page.getByLabel('パスワード', { exact: true }).fill(identity.password);
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();
  await page.getByRole('button', { name: 'アカウントメニュー' }).waitFor();
}

async function openSettings(page, identity) {
  await signIn(page, identity);
  await page.locator('.sb-approw').filter({ hasText: /Orders/ }).click();
  await page.getByRole('button', { name: 'その他', exact: true }).click();
  await page.getByRole('menuitem', { name: '設定', exact: true }).click();
  await page.locator('.form-canvas').waitFor();
}

async function openPermissions(page, identity) {
  await openSettings(page, identity);
  await page.locator('nav.tabs').getByRole('button', { name: '権限', exact: true }).click();
  await page.getByRole('button', { name: '同僚は見て入力できる', exact: true }).waitFor();
}

const setAcl = (token, appId, acl) => expectRequest(200, `/apps/${appId}/draft/acl`, { token, method: 'PUT', body: acl });
const getDraftAcl = (token, appId) => expectRequest(200, `/apps/${appId}/draft/acl`, { token });

test('TC-A2 (B-M03): compare unknowns are warnings with object, reason and next step — never a success state', { timeout: 180000 }, async () => {
  const owner = await provision({ isAdmin: true });
  const sato = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const app = await createApp(token, 'tc-a2-ui');
  const base = '/apps/' + app.id;
  const assignee = await addField(token, app.id, 'assignee', 'user');
  await setAcl(token, app.id, {
    app: [{ action: 'view', subject: { kind: 'everyone' } }, { action: 'create', subject: { kind: 'everyone' } }],
    record: [{ action: 'view', subject: { kind: 'everyone' }, conditions: [] }],
    field: [],
  });
  await publish(token, app.id);
  const record = await expectRequest(201, base + '/records', { method: 'POST', token, body: { data: {} } });
  // Draft tightens record view to the assignee field; the record has no
  // assignee, so the draft side honestly cannot decide.
  await setAcl(token, app.id, {
    app: [{ action: 'view', subject: { kind: 'everyone' } }, { action: 'create', subject: { kind: 'everyone' } }],
    record: [{ action: 'view', subject: { kind: 'user-field', id: assignee.fieldId }, conditions: [] }],
    field: [],
  });

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(15000);
    await openPermissions(page, owner);
    const form = page.locator('form').filter({ hasText: 'この人に見えるか試す' });
    await form.locator('select').first().selectOption(sato.userId);
    await form.getByLabel(/レコードの管理番号/).fill(record.id);
    await form.getByRole('button', { name: 'この人に見えるか試す' }).click();

    const warning = page.locator('[data-testid="compare-indeterminate"]').first();
    await warning.waitFor();
    const text = await warning.innerText();
    assert.ok(text.includes('判定できません'), 'unknown must be labelled as undecidable: ' + text);
    assert.ok(text.includes(assignee.fieldId), 'unknown must name the deciding object: ' + text);
    assert.ok(text.includes('次の手順'), 'unknown must carry a next step: ' + text);
    assert.equal(await warning.getAttribute('data-state'), 'indeterminate');
    assert.ok((await warning.getAttribute('class'))?.includes('warning'), 'unknown must use warning styling');
    assert.equal(await warning.getAttribute('role'), 'alert');
    // The record.view cell itself is indeterminate, not allowed.
    const cell = page.locator('.permission-compare td[data-state="indeterminate"]').first();
    await cell.waitFor();
    assert.ok((await cell.innerText()).includes('判定できません'));
    // No indeterminate item may be presented with a success/check style.
    const successStyled = await page.locator('[data-testid="compare-indeterminate"][data-state="allowed"], [data-testid="compare-indeterminate"].success').count();
    assert.equal(successStyled, 0);
  } finally {
    await browser.close();
  }
});

test('B-M06 E2E: submit, switch role, approve, shadow automation, zero formal writes, exit and re-enter', { timeout: 180000 }, async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'bm06-e2e');
  const base = '/apps/' + app.id;
  const title = await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);
  // Published + enabled NOTIFY automation on record.created.
  const autoBase = base + '/automation';
  const post = (path, body, status = 201) => expectRequest(status, path, { token, method: 'POST', body });
  const emptyGroup = { operator: 'and', groups: [] };
  const saved = await post(`${autoBase}/rules`, {
    name: 'notify on create',
    config: { schemaVersion: 1, trigger: { eventType: 'record.created' },
      conditions: { eventSnapshot: emptyGroup, currentState: emptyGroup },
      actions: [{ actionId: randomUUID(), type: 'NOTIFY', notify: { recipientAssignee: true } }] },
  });
  const version = saved.version.version;
  await post(`${autoBase}/rules/${saved.rule.id}/grants`, {
    version, sourceAppId: app.id, readableFieldIds: [title.fieldId], targetAppIds: [],
    writableFieldIds: [], allowedOperations: ['NOTIFY'],
  });
  const preflight = await post(`${autoBase}/rules/${saved.rule.id}/preflight`, { version });
  assert.equal(preflight.publishable, true, JSON.stringify(preflight.findings));
  await post(`${autoBase}/rules/${saved.rule.id}/publish`, { version });
  await post(`${autoBase}/rules/${saved.rule.id}/enable`, { enabled: true });

  const formalBefore = await expectRequest(200, base + '/records', { token });
  assert.equal((formalBefore.items ?? formalBefore).length ?? 0, 0);

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(15000);
    await openSettings(page, owner);
    await page.getByRole('button', { name: '試してみる', exact: true }).click();
    await page.getByText('これは試し用です').waitFor();

    const form = page.locator('section[aria-label="試してみる"] form');
    await form.locator('input').first().fill('E2E shadow record');
    await page.getByRole('button', { name: '試し用の記録として保存する' }).click();
    await page.getByText('E2E shadow record').first().waitFor();

    // Shadow automation fired as a simulation and says so.
    const actionItem = page.locator('li:has([data-fidelity])').first();
    await actionItem.waitFor();
    assert.equal(await actionItem.locator('[data-fidelity]').getAttribute('data-fidelity'), 'simulated');
    assert.ok((await actionItem.innerText()).includes('実際には送っていません'), 'shadow action must state nothing was really sent');

    // Submit as submitter, approve as approver, complete.
    await page.getByRole('button', { name: '提出する' }).click();
    await page.getByRole('button', { name: 'テスト承認者として試す' }).click();
    await page.getByText(/承認待ちは 1 件です/).waitFor();
    await page.getByRole('button', { name: '承認する' }).click();
    await page.getByRole('button', { name: '完了する' }).click();
    await page.getByText(/完了/).first().waitFor();

    // Exit and re-enter: the shadow record is still there.
    await page.getByRole('button', { name: '設計に戻る' }).click();
    await page.locator('.form-canvas').waitFor();
    await page.getByRole('button', { name: '試してみる', exact: true }).click();
    await page.getByText('E2E shadow record').first().waitFor();
    await page.getByRole('button', { name: '設計に戻る' }).click();
  } finally {
    await browser.close();
  }

  // Formal data untouched; exactly one shadow record exists.
  const formalAfter = await expectRequest(200, base + '/records', { token });
  assert.equal((formalAfter.items ?? formalAfter).length ?? 0, 0, 'test run must not write formal records');
  const session = await expectRequest(200, base + '/testrun/session', { token });
  assert.equal(session.records.filter(({ appId }) => appId === app.id).length, 1);
});

test('B-M07: preset on an app with existing rules needs a diff + confirmation and preserves them; cancel changes nothing', { timeout: 180000 }, async () => {
  const owner = await provision({ isAdmin: true });
  const member = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const app = await createApp(token, 'bm07-existing');
  await addField(token, app.id, 'title', 'text');
  const existing = {
    app: [{ action: 'view', subject: { kind: 'user', id: member.userId } }],
    record: [{ action: 'edit', subject: { kind: 'user', id: member.userId }, conditions: [] }],
    field: [],
  };
  await setAcl(token, app.id, existing);

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(15000);
    await openPermissions(page, owner);
    await page.getByRole('button', { name: '同僚は見て入力できる', exact: true }).click();
    const diff = page.locator('[data-testid="preset-diff"]');
    await diff.waitFor();
    const diffText = await diff.innerText();
    assert.ok(diffText.includes('app: view / everyone'), diffText);
    assert.ok(diffText.includes('app: create / everyone'), diffText);
    assert.ok(diffText.includes('record: view / everyone'), diffText);
    // Cancel: nothing changes, panel closes.
    await diff.getByRole('button', { name: 'キャンセル', exact: true }).click();
    await diff.waitFor({ state: 'detached' });
    const afterCancel = await getDraftAcl(token, app.id);
    assert.deepEqual(afterCancel.app.length, 1);
    assert.deepEqual(afterCancel.record.length, 1);
    // Confirm this time, then save the draft.
    await page.getByRole('button', { name: '同僚は見て入力できる', exact: true }).click();
    await diff.waitFor();
    await diff.getByRole('button', { name: 'この追加だけを反映する' }).click();
    await page.getByText('「同僚は見て入力できる」を設定しました').waitFor();
    await page.getByRole('button', { name: '権限を下書きに保存' }).click();
    await page.waitForTimeout(1000);
  } finally {
    await browser.close();
  }
  const merged = await getDraftAcl(token, app.id);
  assert.equal(merged.app.length, 3, JSON.stringify(merged.app));
  assert.equal(merged.record.length, 2, JSON.stringify(merged.record));
  assert.ok(merged.app.some(({ action, subject }) => action === 'view' && subject.kind === 'user' && subject.id === member.userId),
    'the pre-existing member rule must survive the merge');
  assert.ok(merged.record.some(({ action, subject }) => action === 'edit' && subject.kind === 'user' && subject.id === member.userId),
    'the pre-existing record restriction must survive the merge');
  assert.ok(merged.app.some(({ action, subject }) => action === 'create' && subject.kind === 'everyone'));
});

test('B-M07: preset on a blank app initialises directly without a diff panel', { timeout: 180000 }, async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'bm07-blank');
  await addField(token, app.id, 'title', 'text');

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(15000);
    await openPermissions(page, owner);
    await page.getByRole('button', { name: '同僚は見て入力できる', exact: true }).click();
    await page.getByText('「同僚は見て入力できる」を設定しました').waitFor();
    assert.equal(await page.locator('[data-testid="preset-diff"]').count(), 0, 'blank app must not be asked to confirm a diff');
    await page.getByRole('button', { name: '権限を下書きに保存' }).click();
    await page.waitForTimeout(1000);
  } finally {
    await browser.close();
  }
  const acl = await getDraftAcl(token, app.id);
  assert.equal(acl.app.length, 2, JSON.stringify(acl.app));
  assert.equal(acl.record.length, 1, JSON.stringify(acl.record));
});
