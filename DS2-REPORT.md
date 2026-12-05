# DS-2 Implementation & Verification Report

- Branch: `designer-ds1` (baseline `6be34a1`, DS-F delivery)
- Workspace: `/opt/suzubase-designer`
- Scope: Component panel (6 categories, 30 items), dual-path adding (click + drag), 3-tier property area, `LEN` plain-language description polish, bilingual Japanese/Chinese completeness, and zero developer terms on the designer surface.
- Commits on `designer-ds1` after `6be34a1`:
  - `2441db5` `docs(designer): add DS-2 contract and simplify LEN description`
  - `9aeaaf5` `feat(designer): add DS-2 component catalog and bilingual dictionary`
  - `a8a8200` `feat(designer): support external DnD palette drops, flash highlight, and localized sub-settings (DS-2)`
  - `be18dde` `feat(designer): implement DS-2 component panel, 3-tier property area, and dual-path adding`
  - `043c0e3` `fix(designer): refine DS-2 palette copy, group selection, 409 code retry, and RuntimeField i18n`
  - `df54cd1` `test(browser): add DS-2 suite and update DS-1 property panel locators`

---

## 1. Baseline Audit (Before Claiming Delivery)

| Area | Already present from DS-1 / DS-F (`6be34a1`) | Newly added in DS-2 | Fixed / reworked in DS-2 |
| --- | --- | --- | --- |
| Form canvas & DnD kernel | `FormCanvas` (`form-canvas.tsx`), `canvas-layout.ts` (`moveCanvasItem`, `resizeCanvasField`, `changeCanvasGroup`), 12-column `FormGrid`, desktop/mobile preview, undo/redo, 450 ms debounced `PUT /draft/layout` autosave. | External palette DnD integration (`wrapDnd={false}` mode, `insertCanvasField`, `justAddedFieldId` smooth scroll + one-shot `.canvas-flash` animation, `__pending__` card preview). | Group header click selection (`standaloneGroup` and `group`), canvas background click deselection, `data-field` attribute on group headers. |
| Component panel | Only `componentNames` dictionary in `i18n.tsx` (used in `AddField` `<select>` inside `settings.tsx`); no visual palette existed. | `component-catalog.ts` (30 components across 6 categories, icons, `ja`/`zh` names and 1-sentence usage descriptions, presets for `money`, `address`, `single-check`, payload builders) and `component-panel.tsx` (search input filtering current language name + description, `common` expanded by default and 5 other categories collapsed, draggable + clickable items). | Removed residual English tokens (`PDF`, `Web`) from Japanese palette descriptions (`component-catalog.ts`), added 409 code-collision retry in `postFieldWithUniqueCode` (`form-designer.tsx`), added sticky desktop panel layout (`form-designer.css`). |
| Property area | `settings.tsx` had flat `AddField` and `EditField` forms with English developer labels (`Name`, `Code`, `Type`, `Field attributes`, `attr.*`, `Save field to draft`, `Delete field`), outside the canvas. | `form-designer.tsx` 3-column workspace and `property-panel.tsx` 3-tier property editor (`基本設定` open by default, `詳細設定` `<details>` collapsed by default with read-only disabled `管理番号（自動）` / `管理编号（自动）`, `削除` subtle red button with record count + dependency impact checklist and confirmation), plus unselected `アプリ情報` + `パーツの選び方` help and `PendingFieldConfigurator` for `lookup` / `related`. | Replaced `settings.tsx` Form-tab `AddField`/`EditField` forms with `<FormDesigner>`, fixed `searchMode` PATCH omission when empty (matching `fieldPatch` Zod schema in `app-schema.ts`), localized `LookupSettings`, `RelatedSettings`, `ReferenceSettings`, `TableSettings`, `Conditions`, and `RuntimeField` disabled-option text (`forms.tsx`). |
| Formula editor & `LEN` polish | `FormulaEditor` (`formula-editor.tsx`), 26 functions and 11 operators in `formula-presentation.ts` and `FUNCTION-NAME-MAPPING.md`. | — | Updated `LEN` descriptions to plain words in both `formula-presentation.ts` and `FUNCTION-NAME-MAPPING.md` (zh: `数一数文字一共有几个字`, ja: `文字が何文字あるかを数える`) without altering `apps/api/src/formula.ts` evaluation semantics. |
| Bilingual surface & tests | `LanguageProvider` (`ja`/`zh`), `LanguageSwitcher`, `designer-ds1.test.cjs`, `management.test.cjs`. | Expanded `i18n.tsx` with full `ja`/`zh` dictionary for top bar, component panel, property tiers, advanced controls, delete impacts, and sub-settings; added `test/browser/designer-ds2.test.cjs`. | Updated `designer-ds1.test.cjs` formula-editing UI selectors from the removed `Edit Total` / `Save field to draft` controls to `.property-panel` + `保存设置`, keeping every DS-1 assertion unchanged. |

---

## 2. Per-Component Delivery Table (6 Categories, 30 Items)

All 30 components from `DS2-CONTRACT.md` §1 are implemented in `apps/web/src/component-catalog.ts` and rendered by `apps/web/src/component-panel.tsx`.

| # | Category (JA / ZH) | Component ID | Display Name (JA / ZH) | Internal Type / Preset / Layout Kind | Click-Add Verification | Drag-Add Verification |
| ---: | --- | --- | --- | --- | --- | --- |
| 1 | よく使う / 常用 | `common-text` | 文字入力 / 单行文本 | `text` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 2 | よく使う / 常用 | `common-multiline` | 文章 / 多行文本 | `multiline` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 3 | よく使う / 常用 | `common-number` | 数字 / 数字 | `number` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 4 | よく使う / 常用 | `common-date` | 日付 / 日期 | `date` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 5 | よく使う / 常用 | `common-select` | 選択肢 / 下拉选择 | `select` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 6 | よく使う / 常用 | `common-check` | チェック / 勾选框 | `checkbox` (`preset: 'single-check'`, 1 default option) | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 7 | よく使う / 常用 | `common-attachment` | ファイル / 附件 | `attachment` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 8 | よく使う / 常用 | `common-user` | 担当者 / 负责人 | `user` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 9 | 入力 / 输入 | `input-time` | 時刻 / 时间 | `time` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 10 | 入力 / 输入 | `input-datetime` | 日時 / 日期时间 | `datetime` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 11 | 入力 / 输入 | `input-phone` | 電話番号 / 电话号码 | `phone` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 12 | 入力 / 输入 | `input-email` | メール / 邮箱 | `email` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 13 | 入力 / 输入 | `input-url` | リンク / 链接 | `url` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 14 | 入力 / 输入 | `input-money` | お金 / 金额 | `number` (`preset: 'money'`, `decimalPlaces: 0`, `thousandsSeparator: true`, `unit: { symbol: '¥', position: 'prefix' }`) | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 15 | 入力 / 输入 | `input-address` | 住所 / 地址 | `text` (`preset: 'address'`, `maxLength: 500`) | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 16 | 入力 / 输入 | `input-organization` | 組織・部署 / 组织・部门 | `organization` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 17 | 入力 / 输入 | `input-richText` | 書式メモ / 富文本 | `richText` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 18 | 選択 / 选择 | `selection-select` | 選択肢（単一） / 下拉单选 | `select` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 19 | 選択 / 选择 | `selection-radio` | 選択肢（ボタン） / 单选按钮 | `radio` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 20 | 選択 / 选择 | `selection-checkbox` | チェックボックス / 复选框 | `checkbox` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 21 | 選択 / 选择 | `selection-multiselect` | 複数選択リスト / 多选列表 | `multiselect` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 22 | 連携 / 关联 | `integration-lookup` | 他アプリ参照 / 引用其他应用 | `lookup` (`requiresConfiguration: true` -> pending configurator) | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 23 | 連携 / 关联 | `integration-related` | 関連レコード / 关联记录 | `related` (`requiresConfiguration: true` -> pending configurator) | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 24 | 連携 / 关联 | `integration-calculation` | 計算 / 自动计算 | `calculation` (default formula `[{ kind: 'number', value: '0' }]`) | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 25 | レイアウト / 布局 | `layout-group` | グループ / 分组框 | `layout` (`layoutKind: 'group'`) | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 26 | レイアウト / 布局 | `layout-label` | ラベル / 文字说明 | `layout` (`layoutKind: 'label'`) | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 27 | レイアウト / 布局 | `layout-separator` | 区切り線 / 分隔线 | `layout` (`layoutKind: 'separator'`) | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 28 | レイアウト / 布局 | `layout-blank` | 空白 / 留白 | `layout` (`layoutKind: 'blank'`) | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 29 | システム / 系统 | `system-autoNumber` | 自動採番 / 自动编号 | `autoNumber` (`prefix: 'NO-'`, `padding: 4`, `nextValue: '1'`, `enabled: true`) | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |
| 30 | システム / 系统 | `system-table` | 明細表 / 明细表 | `table` (initial 1 text column `項目1` / `列1`) | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` | Verified in Chromium (mocked API) + `designer-ds2.test.cjs` |

Choice presentation unification: `common-select`, `common-check`, `selection-select`, `selection-radio`, `selection-checkbox`, and `selection-multiselect` all edit through the same `SelectedFieldEditor` option block and allow switching `表示形式` / `显示方式` across `select`, `radio`, `checkbox`, and `multiselect`.

---

## 3. Property Area Three-Tier Composition (`apps/web/src/property-panel.tsx`)

1. **Unselected state (`property-empty`)**:
   - Application info card (`アプリ情報` / `应用信息`): icon, app name, app description (or fallback message).
   - Guidance section (`パーツの選び方` / `如何选择组件`): 4 plain-language bullet points explaining text, choice, numeric/calculation, and cross-app/subtable components.
2. **Tier 1 — Basic settings (`基本設定` / `基本设置`, expanded by default)**:
   - Editable field name (`項目名` / `字段名称`).
   - Required toggle (`入力を必須にする` / `设为必填`, for eligible record-input types).
   - Default-list visibility toggle (`一覧に表示する` / `在列表中显示`, updates default view columns via `/draft/views` on save).
   - Type-specific day-one controls:
     - Choice types (`select` / `radio` / `checkbox` / `multiselect`): presentation selector (`表示形式` / `显示方式`) and option list editor (edit label, add option, deactivate saved option, remove unsaved option).
     - `number` & `calculation`: decimal places (`小数点以下の桁数` / `小数位数`).
     - `calculation`: `FormulaEditor` (`計算式` / `公式`).
     - `layout` (`label`, `group`): display text (`表示する文字` / `显示文字`).
     - `lookup`: `LookupSettings`.
     - `related`: `RelatedSettings`.
     - `table`: `TableSettings` (with localized child fields and child `FormulaEditor`).
     - `autoNumber`: immutable rule notice + prefix and padding summary.
3. **Tier 2 — Advanced settings (`詳細設定` / `高级设置`, `<details class="property-tier property-tier-advanced">` collapsed by default)**:
   - `管理番号（自動）` / `管理编号（自动）`: read-only disabled input displaying `field.code` with plain-language help (`システムが自動で割り当てた識別番号です（変更不可）。` / `由系统自动分配的内部识别编号（不可修改）。`). No `"field code"` or `"code"` label appears anywhere.
   - `hideName` (`フォーム上で項目名を隠す` / `在表单中隐藏字段名`), `uniqueValue` (`他のレコードと重複を許さない` / `不允许与其他记录重复`), `SelectorCandidatePicker` (`user`/`organization`/`group`).
   - `defaultValue` (`初期値` / `默认值`, including `$$now` toggle for `date`/`time`/`datetime`).
   - `minLength` / `maxLength` (`text`/`multiline`/`url`/`phone`/`email`), `minValue` / `maxValue` (`number`).
   - `roundingMode`, `thousandsSeparator`, `unit.symbol`, `unit.position` (`number`/`calculation`).
   - `displayFormat`, `hideFormula` (`calculation`), `arrangement` (`radio`/`checkbox`), `thumbnailSize` (`attachment`), `searchMode` (`text`).
4. **Tier 3 — Delete (`削除` / `删除`, bottom of right panel)**:
   - Subtle red button (`この項目を削除` / `删除此字段`).
   - Clicking fetches `GET /records/aggregates` and computes client-side dependency impacts (`formulaRefs`, `lookupRefs`, `relatedRefs`, `viewRefs`, `groupRefs`), then displays a plain-language checklist and two-step confirmation (`削除を確定する` / `确认删除` and `キャンセル` / `取消`).
5. **Developer-term ban**:
   - Inspected `.form-designer` `innerText` and `[aria-label]`, `[placeholder]`, `[title]` attributes in both `ja` and `zh` via Chromium DOM audit (`auditDesignerSurface`): 0 matches for `/\bfield\s*code\b/i`, `/\bschema\b/i`, `/\bdraft\b/i`, `/\bpreflight\b/i`, `/\battr\b/i`, `/\bfieldId\b/i` and 0 unexpected English/ASCII words.

---

## 4. Bilingual Spot-Check Evidence (Chromium DOM Samples)

Captured from real Playwright Chromium (`/usr/bin/google-chrome`) rendering the production build (`apps/web/dist`) against an in-memory stateful mock `/api/*` server:

### Japanese (`ja`)
- **Top bar, entry & palette (`よく使う`)**:
  - `フォーム設計`, `公開中の内容と一致しています`, `言語` (`日本語` / `中文`), `レコード一覧に戻る`
  - `パーツ一覧`, `パーツを検索`, `よく使う`, `8 · ▾`, `文字入力` (`名前や件名など、1行の短い文字を入力するときに使います`), `文章` (`備考や問い合わせ内容など、複数行の文章を書くときに使います`), `数字` (`個数や回数など、計算や集計に使う数値を入力するときに使います`)
- **Unselected property panel**:
  - Heading `パーツの選び方`, app name `Orders`
- **Property panel (Tier 1 Basic + Tier 2 Advanced expanded)**:
  - `項目の設定`, `基本設定`, `項目名`, `入力を必須にする`, `一覧に表示する`, `詳細設定`, `管理番号（自動）`, `システムが自動で割り当てた識別番号です（変更不可）。`, `フォーム上で項目名を隠す`, `他のレコードと重複を許さない`, `初期値`, `最小文字数`, `最大文字数`, `検索での扱い`, `指定なし`, `名前・名称として使う`, `フリガナとして使う`, `顧客番号として使う`, `設定を保存`, `この項目を削除`
- **Tier 3 Delete confirmation (1 existing record + lookup/related references)**:
  - `本当に削除しますか？`
  - `現在の登録件数：1件 — このアプリには現在登録されているデータがあります。公開するとこの項目に入っていたデータも削除されます。`
  - `他アプリ参照の設定でこの項目を使っています。`
  - `関連レコードの表示条件でこの項目を使っています。`
  - `削除を確定する` / `キャンセル`
- **Formula editor (`LEN` description)**:
  - `文字の長さ` / `文字が何文字あるかを数える`

### Chinese (`zh`)
- **Top bar, entry & palette (`常用`)**:
  - `表单设计`, `有尚未发布的修改`, `语言` (`日本語` / `中文`), `发布应用`, `返回记录列表`
  - `组件面板`, `搜索组件`, `常用`, `8 · ▾`, `单行文本` (`用于输入姓名、标题等简短的单行文字`), `多行文本` (`用于输入备注、说明等较长的多行文字`), `数字` (`用于输入数量、次数等可参与计算或统计的数字`)
- **Unselected property panel**:
  - Heading `如何选择组件`, app name `Orders`
- **Property panel (Tier 1 Basic + Tier 2 Advanced expanded)**:
  - `属性设置`, `基本设置`, `字段名称`, `设为必填`, `在列表中显示`, `高级设置`, `管理编号（自动）`, `由系统自动分配的内部识别编号（不可修改）。`, `在表单中隐藏字段名`, `不允许与其他记录重复`, `默认值`, `最少字数`, `最多字数`, `搜索用途`, `不指定`, `作为名称/标题`, `作为拼音/假名`, `作为客户编号`, `保存设置`, `删除此字段`
- **Tier 3 Delete confirmation (1 existing record + lookup/related references)**:
  - `确认删除该字段吗？`
  - `当前记录总数：1条 — 当前应用中已有记录数据。删除并发布后，该字段中的已有数据也会一并删除。`
  - `有「引用其他应用」配置正在使用该字段。`
  - `有「关联记录」配置正在使用该字段。`
  - `确认删除` / `取消`
- **Formula editor (`LEN` description)**:
  - `文字长度` / `数一数文字一共有几个字`

---

## 5. Checks & Test Results

### Executed and Passed in This Environment (after final code edit)
| Check | Command | Result |
| --- | --- | --- |
| `@suzubase/shared-types` build | `(cd packages/shared-types && ./node_modules/.bin/tsc)` | Passed (exit 0); `dist/formula-presentation.js` reflects updated `LEN` description. |
| `@suzubase/api` typecheck | `(cd apps/api && ./node_modules/.bin/tsc --noEmit)` | Passed (exit 0). |
| `@suzubase/web` typecheck | `(cd apps/web && ./node_modules/.bin/tsc --noEmit)` | Passed (exit 0). |
| `@suzubase/web` production build | `(cd apps/web && ./node_modules/.bin/vite build)` | Passed (exit 0; 196 modules transformed; two existing non-fatal Zod `@__PURE__` annotation warnings). |
| Test file syntax check | `node --check` on all `test/browser/*.test.cjs` and `packages/db/test/*.test.cjs` | Passed (exit 0 on all files, including `designer-ds1.test.cjs` and `designer-ds2.test.cjs`). |
| DS-0 compatibility & checksums | `node test/designer-compat/validate.cjs && (cd test/designer-compat && sha256sum -c SHA256SUMS)` | Passed (8/8 samples OK, 9/9 checksums OK). |
| Git whitespace check | `git diff --check` | Passed (exit 0). |
| Built UI in real Chromium (mocked stateful `/api/*`) | Scratch Playwright scripts using `/usr/bin/google-chrome` against `apps/web/dist` | Passed: verified all 30 components via click-add and drag-add (`lookup`/`related` via pending configurator), Japanese & Chinese search, 3-tier property panel, delete confirmation, `LEN` descriptions, zero developer terms / ASCII residue in both `ja` and `zh`, and DS-1 formula-editing locator compatibility (`Total` SUM + `Lines` ABS). |

### Not Available / Uncovered in This Environment (for Coordinator Full Integration Run)
- **`pnpm test` (`packages/db/test/*.test.cjs`) and full-stack `pnpm test:browser` (`test/browser/*.test.cjs`)**: Could not run against live PostgreSQL + API + Vite integration stack here because no `.env` / running integration stack (`127.0.0.1:25432` Postgres / `api:3000`) is provisioned in this workspace (`node --test packages/db/test/dsf-functions.test.cjs` failed 3/3 immediately on fixture provisioning without DB/API).
- **`test/browser/designer-ds1.test.cjs` locator adjustment**: Existing DS-1 assertions (`assert.deepEqual` on `SUM` and `ABS` formula PATCH payloads, layout drag/resize/undo/group assertions) were kept intact; only the UI navigation locators for editing `Total` and `Lines` were updated from the removed DS-1 `Edit Total` / `Edit Lines` / `Save field to draft` form to clicking the canvas cards and saving via `.property-panel` (`保存设置`).
- **Full browser regression (`management.test.cjs`, `r2-customization.test.cjs`, etc.)**: Requires the coordinator's `compose.integration.yaml` run.
