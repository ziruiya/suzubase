'use strict';
/* TRACK-P step-count journey (shared by T1-T4).
 * Counting definition (same as the 52-step walkthrough baseline):
 * discrete ops click/fill/select/drag/key, login included.
 * Every wrapped action increments the counter of the current stage.
 * Output is labelled: script-measured, NOT a novice-gate result.
 */
require('/workspace/test/browser/secure-context.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { provision, login, request } = require('/workspace/packages/db/test/support.cjs');

const WEB = process.env.TEST_WEB_URL ?? 'http://web:5173';
const OUT = process.env.TRACKP_OUT ?? '/evidence/steps';

const stages = ['login', 'create', 'fields', 'layout', 'publish', 'share', 'submit'];
function newCounter() {
  const counts = Object.fromEntries(stages.map((s) => [s, 0]));
  const log = [];
  let stage = 'login';
  return {
    counts, log,
    setStage(next) { stage = next; },
    op(kind, what) { counts[stage] += 1; log.push({ stage, kind, what }); },
    total() { return stages.reduce((sum, s) => sum + counts[s], 0); },
  };
}

async function runJourney(spec) {
  fs.mkdirSync(OUT, { recursive: true });
  const counter = newCounter();
  const started = Date.now();
  const owner = await provision({ isAdmin: true });
  const colleague = await provision({ tenantId: owner.tenantId, isAdmin: false });
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  const page = await browser.newPage({ viewport: { width: 1280, height: 1400 } });
  page.setDefaultTimeout(15000);
  const dump = async (name) => {
    await page.screenshot({ path: path.join(OUT, spec.id + '-' + name + '.png'), fullPage: true }).catch(() => {});
    fs.writeFileSync(path.join(OUT, spec.id + '-' + name + '.txt'), await page.locator('body').innerText().catch(() => ''));
  };
  const click = async (locator, what) => { counter.op('click', what); await locator.click(); };
  const fill = async (locator, value, what) => { counter.op('fill', what); await locator.fill(value); };
  const select = async (locator, value, what) => { counter.op('select', what); await locator.selectOption(value); };
  const key = async (k, what) => { counter.op('key', what); await page.keyboard.press(k); };
  const btn = (name) => page.getByRole('button', { name, exact: true });

  async function loginAs(identity) {
    await page.goto(WEB);
    await fill(page.getByLabel('メールアドレス'), identity.email, 'login email');
    await fill(page.getByLabel('パスワード', { exact: true }), identity.password, 'login password');
    await click(btn('ログイン'), 'login submit');
    await page.locator('.app-card, .portal, main').first().waitFor();
  }

  try {
    // ---- login + create -------------------------------------------------
    counter.setStage('login');
    await loginAs(owner);
    counter.setStage('create');
    await click(btn('新しいアプリ'), 'new app');
    await click(btn('空白から作る'), 'blank app');
    await page.locator('.form-canvas').waitFor();
    await dump('designer-empty');
    // rename app: click name button -> fill -> save
    await click(page.getByRole('button', { name: 'アプリ名を変更' }), 'rename app open');
    await fill(page.getByLabel('アプリ名'), spec.appName, 'app name');
    await click(btn('名前を保存'), 'rename app save');
    await page.getByRole('button', { name: 'アプリ名を変更' }).filter({ hasText: spec.appName }).waitFor().catch(() => {});

    // ---- fields ----------------------------------------------------------
    counter.setStage('fields');
    const canvas = page.locator('.form-canvas');
    const settle = async () => {
      await page.locator('.canvas-inline-input').waitFor({ state: 'detached', timeout: 1500 }).catch(() => {});
      await page.waitForTimeout(350);
    };
    for (const field of spec.fields) {
      if (field.expand) {
        await click(page.locator('.category-toggle', { hasText: field.expand }).first(), 'expand category ' + field.expand);
      }
      await click(page.locator('[data-component="' + field.component + '"]'), 'palette ' + field.component);
      // New field is selected and its name is in inline-edit mode (prototype).
      const card = canvas.locator('[data-field]').last();
      await card.waitFor();
      const input = canvas.locator('.canvas-inline-input').last();
      await input.waitFor({ timeout: 5000 }).catch(() => {});
      if (await input.count()) {
        if (field.name) {
          await fill(input, field.name, 'inline rename ' + field.name);
          await key('Enter', 'inline rename commit');
        } else {
          await key('Escape', 'inline rename keep default');
        }
      } else if (field.name) {
        throw new Error('inline rename input did not appear after adding ' + field.component);
      }
      await settle();
      await page.locator('[data-layout-status="saved"]').waitFor().catch(() => {});
      if (field.options) {
        // Field stays selected: inline option editors live in the field body.
        const optionInputs = canvas.locator('.canvas-inline-options .canvas-inline-text');
        await optionInputs.first().waitFor();
        for (let i = 0; i < field.options.length; i += 1) {
          await click(canvas.locator('.canvas-inline-options .canvas-inline-text').nth(i), 'option edit ' + i);
          const optInput = canvas.locator('.canvas-inline-options .canvas-inline-input');
          await fill(optInput, field.options[i], 'option label ' + field.options[i]);
          await key('Enter', 'option commit');
          await settle();
        }
      }
    }
    await dump('five-fields');

    // ---- layout: one side-by-side via button move ------------------------
    counter.setStage('layout');
    const second = spec.fields[1];
    const secondCard = canvas.locator('[data-field]', { hasText: second.name ?? second.defaultName });
    await click(secondCard, 'select second field');
    await click(btn('前の行へ移動'), 'move second field into previous row');
    await page.locator('[data-layout-status="saved"]').waitFor().catch(() => {});
    await dump('side-by-side');

    // ---- mobile preview check (verification only; clicks NOT counted,
    // ---- the baseline journey has no preview stage) ----------------------
    await btn('スマートフォンでプレビュー').click();
    const phone = page.locator('.layout-preview.phone');
    await phone.waitFor();
    const overflow = await phone.evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
    assert.equal(overflow, true, 'mobile preview must not overflow horizontally');
    await page.screenshot({ path: path.join(OUT, spec.id + '-mobile-preview.png') }).catch(() => {});
    await btn('レイアウト編集に戻る').click();

    // ---- publish ----------------------------------------------------------
    counter.setStage('publish');
    await click(btn('公開する'), 'publish');
    await page.getByText('変更を公開しました。').waitFor();
    await dump('published');

    // ---- share ------------------------------------------------------------
    counter.setStage('share');
    await click(btn('レコード一覧に戻る'), 'back to records');
    await click(btn('設定'), 'open settings');
    await click(btn('権限'), 'permissions tab');
    const appFs = page.locator('fieldset', { has: page.locator('legend', { hasText: 'アプリの権限' }) });
    const recFs = page.locator('fieldset', { has: page.locator('legend', { hasText: 'レコードの権限' }) });
    async function addRule(fieldset, addLabel, action, what) {
      await click(fieldset.getByRole('button', { name: addLabel, exact: true }), what + ' add');
      // The new rule row is appended last; its first three selects are
      // action / subject-kind / subject (record rows add condition selects
      // after those, so index within the row, not the fieldset).
      const row = fieldset.locator('> div').last();
      const selects = row.locator('select');
      await selects.nth(2).waitFor();
      if (action !== 'view') await select(selects.nth(0), action, what + ' action');
      await select(selects.nth(2), colleague.userId, what + ' subject');
    }
    await addRule(appFs, 'アプリの権限ルールを追加', 'view', 'app view rule');
    await addRule(appFs, 'アプリの権限ルールを追加', 'create', 'app create rule');
    await click(btn('権限を下書きに保存'), 'save acl draft');
    await page.getByText('権限を下書きに保存しました。').waitFor();
    await click(btn('フォーム'), 'back to form tab');
    await click(btn('公開する'), 'publish acl');
    await page.getByText('変更を公開しました。').waitFor();
    // colleague can actually enter: logout + colleague login + card visible
    await click(btn('ログアウト'), 'owner logout');
    await loginAs(colleague);
    const card = page.locator('.app-card').filter({ hasText: spec.appName });
    await card.waitFor();
    const shareSteps = counter.counts.share;

    // ---- colleague submits, owner reads back ------------------------------
    counter.setStage('submit');
    await click(card, 'colleague opens app');
    await click(btn('レコードを追加'), 'add record');
    for (const field of spec.fields) {
      const value = spec.values[field.name ?? field.defaultName];
      if (value === undefined) continue;
      const label = field.name ?? field.defaultName;
      const control = page.getByLabel(label, { exact: true });
      const tag = await control.evaluate((el) => el.tagName + '/' + (el.getAttribute('type') ?? '')).catch(() => '');
      if (tag.startsWith('SELECT')) await select(control, value === 'COLLEAGUE' ? { value: colleague.userId } : { label: value }, 'submit ' + label);
      else { counter.op('fill', 'submit ' + label); await control.fill(value); }
    }
    await click(btn('保存する'), 'submit record');
    await page.waitForTimeout(800);
    await dump('after-submit');
    await click(btn('ログアウト'), 'colleague logout');
    await loginAs(owner);
    const ownerCard = page.locator('.app-card').filter({ hasText: spec.appName });
    await ownerCard.waitFor();
    await click(ownerCard, 'owner opens app');
    await page.getByText(spec.readback).waitFor();
    await dump('owner-readback');

    const result = {
      id: spec.id, appName: spec.appName,
      note: '脚本实测，非新手门 (script-measured, not a novice-gate result)',
      stages: counter.counts, shareSteps, total: counter.total(),
      seconds: Math.round((Date.now() - started) / 100) / 10,
      log: counter.log,
    };
    fs.writeFileSync(path.join(OUT, spec.id + '-steps.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ id: spec.id, stages: counter.counts, shareSteps, total: result.total, seconds: result.seconds }));
    return result;
  } catch (error) {
    await dump('failure');
    fs.writeFileSync(path.join(OUT, spec.id + '-failure.json'), JSON.stringify({
      id: spec.id, error: String(error && error.message || error),
      stages: counter.counts, total: counter.total(), log: counter.log,
    }, null, 2));
    console.error('FAILED', spec.id, error);
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

module.exports = { runJourney };
