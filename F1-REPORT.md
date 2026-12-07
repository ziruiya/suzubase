# F-1 双语化收尾报告（SuzuBase）

- **工作目录**：`/opt/suzubase-verify-final`
- **分支**：`designer-ds1`（基于 `b9fc6d3` 收尾）
- **词典规模**：起点 `381` 键 → 本轮收尾后 `1,538` 键（`messages` 对象），另有 `componentNames` `28` 项、`componentCategories` `6` 项、`oauthScopeLabels` `9` 项。

---

## 一、本轮收尾处理清单（10 项定位残留及同族整族处理）

| 编号 | 文件 | 处理内容 | 保留/例外及理由 |
| --- | --- | --- | --- |
| 1 | [integrations.tsx](file:///opt/suzubase-verify-final/apps/web/src/integrations.tsx#L154-L160) | 三个导航按钮后的英文说明句（`f1ApiTokensDesc`、`f1AutomationWebhooksDesc`、`f1NoticeRulesDesc`）全部双语化，不使用“404 / session-only”等开发者词汇 | `openTab('Import / export')`、`openTab('Automation')`、`openTab('Notifications')` 为内部页签键，保留不改 |
| 2 | [integrations.tsx](file:///opt/suzubase-verify-final/apps/web/src/integrations.tsx#L43-L143) | Bulk delete 启用/禁用提示（`f1BulkDeleteEnabled`、`f1BulkDeleteDisabled`），及同文件消息族：Webhook 保存提示（`f1WebhookSaved`）、批量任务创建提示（`f1BulkTaskCreated`）、执行结果（`f1BulkTaskOutcome`）、失败明细计数（`f1FailuresCount`）、任务状态标签（`f1BulkTaskPending`～`f1BulkTaskFailed`） | — |
| 3 | [tenant-admin-panels.tsx](file:///opt/suzubase-verify-final/apps/web/src/tenant-admin-panels.tsx#L32-L558) | 权限概览 `"Effective · no access"`（`f1EffectiveNoAccess`）、`Effective · view ✓ ...`（`f1EffectiveAccessSummary`）、`Configured rules ...`（`f1ConfiguredRulesSummary`）、`"Choose a user or an organization"`（`f1ChooseUserOrOrg`），以及同文件消息族（应用分组确认/提示、API 令牌统计与撤销确认、登录结果、审计占位提示、空间与模板库存、OAuth 客户端状态）和 `IpPolicyPanel` 原硬编码日文（保证中文模式完整切换） | `MiB` 为国际通用容量单位保留 |
| 4 | [automation-rule-builder.tsx](file:///opt/suzubase-verify-final/apps/web/src/automation-rule-builder.tsx#L197-L378) | 预检通过/阻塞提示（`f1RulePreflightPassed`、`f1RulePreflightBlocked`）及同文件全族：草稿保存（`f1RuleDraftSaved`）、权限摘要（`f1GrantSummary`、`f1GrantSummaryCreatePart`，并将操作名映射为中文/日文自然语）、权限批准（`f1GrantApproved`）、发布提示（`f1RuleVersionPublished`）、星期下拉项（`f1Weekday0`～`f1Weekday6`）、自动化禁用提示（`f1AutomationNotAllowed`）、规则启停状态标签 | `'Asia/Tokyo'` 为 IANA 时区初始标识值，不译 |
| 5 | [customization-runtime.tsx](file:///opt/suzubase-verify-final/apps/web/src/customization-runtime.tsx#L41-L295) | 校验及资源加载异常消息全族（64/77/87/277/295 行）：`f1InvalidCustomizationSelector`、`f1CustomizationCssPositionDenied`、`f1UnsupportedCustomizationCssRule`、`f1CustomizationResourceUnavailable`，通过向 `scopedCssText` / `scopeSelectorList` 传入 `t` 统一双语化 | `postMessage` 协议标识（`suzubase.customization.v1`、`customization.*`、`submit-success-is-read-only` 等）为内部协议字段，不译 |
| 6 | [import-export.tsx](file:///opt/suzubase-verify-final/apps/web/src/import-export.tsx#L105-L410) | `"Issue or paste a migration token first."`（`f1MigrationTokenRequired`）及同文件消息族：刷新/打开按钮、预检引用/缺失后缀、令牌过期时间、原用户编号、重新签发状态、依赖字段类型（引用/关联记录）、字节数、权限范围及待处理状态 | 第 222 行 `placeholder="sbm1_…"` 为系统迁移令牌前缀格式示例，**不译** |
| 7 | [spaces.tsx](file:///opt/suzubase-verify-final/apps/web/src/spaces.tsx#L153-L978) | 访客/设置/模板状态提示全族（`f1GuestAccessEnabled`、`f1GuestAccessDisabled`、`f1GuestInvitationCreated`、`f1GuestAccessRevoked`、`f1SpaceSettingsSaved`、`f1TemplateSavedWithSkips`、`f1SpaceTemplateSaved`、`f1CoverUpdated`）、当前空间状态（`f1CurrentSpaceLabel`、`f1TenantNoSpace`、`f1SpaceNotVisible`）、模板创建/重命名/删除确认、`runMove` 边界影响确认对话框，以及同文件内原硬编码日文（新建空间、成员/应用统计、删除期限、嵌入标签、附件上限、成员角色标签） | — |
| 8 | [workflow-batch.tsx](file:///opt/suzubase-verify-final/apps/web/src/workflow-batch.tsx#L14-L87) | 批量处理结果状态全族（`f1BatchStatusAdvanced`、`f1BatchStatusAlreadyDone`、`f1BatchStatusCountersignPending`、`f1BatchStatusFailed`）、汇总句（`f1BatchWorkflowSummary`）、无已发布工作流提示（`f1NoPublishedWorkflow`）、会签后缀（`f1CountersignSuffix`） | — |
| 9 | [main.tsx](file:///opt/suzubase-verify-final/apps/web/src/main.tsx#L49-L673) | 核实错误边界可视兜底组件 `PageLoadError`（59–65 行）已使用 `t('f1PageLoadError')` 与 `t('f1Reload')`；同时将 `main.tsx` 中残留的硬编码日文（复制记录反馈、行内编辑冲突提示、保存反馈、变更历史细节、日历表头、空列表与加载更多）全部迁入 `i18n.tsx` 以确保中文模式完整 | 第 49 行 `console.error('Page rendering failed', error, info)` 为开发者控制台内部日志，非用户可见界面文案，保留不译 |
| 10 | [settings.tsx](file:///opt/suzubase-verify-final/apps/web/src/settings.tsx#L41-L583) | `'Hide versions'` / `'Version history'`（`f1HideVersions`、`f1VersionHistory`）、`'Disable'` / `'Enable'`（`f1Disable`、`f1Enable`）、版本列表 `aria-label`（`f1ItemVersions`）、候选项加载提示（`f1LoadingSelectorCandidates`）、停用标记（`f1DisabledBadge`）、被引用类型（`f1FieldLookup`、`f1FieldRelated`） | 第 149–165、422 行的 `'Form'`～`'Import / export'`、`'Indexes'` 为与页签定义数组及 `openTab(...)` 对应的**内部页签键（内部标识）**，严禁修改，保留原样 |

---

## 二、847 条初始盘点销账总表

以 `/tmp/i18n-inventory.txt`（共 **847** 条候选命中，覆盖 39 个 `.tsx` 文件）为起点核销：

- **已双语化**：**764** 条
- **登记非可见 / 例外保留**：**83** 条（其中 TS/JSX 语法误报 **79** 条、格式示例 **2** 条、品牌名 **2** 条）
- **对平校验**：`764 + 83 = 847`（完全对平）

> 注：除 `/tmp/i18n-inventory.txt` 扫描到的 JSX 文本及常见属性外，本轮及前序 F-1 提交还将通知弹窗、脚本字符串字面量、错误抛出文案、状态映射对象等非 JSX 语句一并双语化；`settings.tsx` 页签内部键（149–165 行）、`directory.tsx` 页签内部键（113–125 行）与 `main.tsx:49` 的 `console.error('Page rendering failed', ...)` 均属内部标识/开发者日志，未计入可见 UI 变更且保持稳定。

### 按文件销账明细表

| 文件 | 盘点总数 | 已双语化 | TS 语法误报 | 格式示例 | 品牌名 | 非可见小计 | 说明 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `account-security.tsx` | 7 | 7 | 0 | 0 | 0 | 0 | — |
| `actions-settings.tsx` | 18 | 18 | 0 | 0 | 0 | 0 | — |
| `automation-rule-builder.tsx` | 87 | 86 | 1 | 0 | 0 | 1 | L102 `Promise`（TS 泛型误报） |
| `automation-settings.tsx` | 90 | 88 | 1 | 1 | 0 | 2 | L123 `Promise`（TS 误报）；L321 `https://example.com/webhook`（URL 格式示例） |
| `bulk-edit.tsx` | 8 | 7 | 1 | 0 | 0 | 1 | L21 `Promise`（TS 误报） |
| `category-settings.tsx` | 8 | 8 | 0 | 0 | 0 | 0 | — |
| `charts.tsx` | 6 | 5 | 1 | 0 | 0 | 1 | L531 `Promise`（TS 误报） |
| `comments.tsx` | 2 | 1 | 1 | 0 | 0 | 1 | L127 `void api`（TS 泛型尖括号误报） |
| `condition-search.tsx` | 14 | 14 | 0 | 0 | 0 | 0 | — |
| `csv-export.tsx` | 8 | 8 | 0 | 0 | 0 | 0 | — |
| `customization-runtime.tsx` | 5 | 5 | 0 | 0 | 0 | 0 | — |
| `directory.tsx` | 44 | 40 | 4 | 0 | 0 | 4 | L26×2、L29、L120 `Promise`（TS 误报） |
| `form-canvas.tsx` | 3 | 0 | 3 | 0 | 0 | 3 | L121 `Math.abs(option - wanted)`、L148/L163 `Promise`（TS 误报） |
| `form-designer.tsx` | 4 | 0 | 4 | 0 | 0 | 4 | L37/L38/L68 `Promise`、L81 `, baseCode: string): Promise`（TS 误报） |
| `forms.tsx` | 6 | 2 | 4 | 0 | 0 | 4 | L199 `id === value) &&`、L328/L574 `: field.lookup ?`、L574 `: field.related ? record &&`（JSX 表达式误报） |
| `import-export.tsx` | 50 | 39 | 9 | 1 | 0 | 10 | L18 `; groupMapping: Record`、8 处 `Promise`（TS 误报）；L222 `sbm1_…`（迁移令牌格式示例） |
| `index-settings.tsx` | 12 | 11 | 1 | 0 | 0 | 1 | L30 `Promise`（TS 误报） |
| `integrations.tsx` | 23 | 22 | 1 | 0 | 0 | 1 | L139 `0 && task.status !== 'completed' &&`（JSX 表达式误报） |
| `legacy-view-settings.tsx` | 2 | 0 | 2 | 0 | 0 | 2 | L10/L29 `Promise`（TS 误报） |
| `lookup.tsx` | 1 | 0 | 1 | 0 | 0 | 1 | L130 `: !page ?`（JSX 表达式误报） |
| `main.tsx` | 21 | 11 | 8 | 0 | 2 | 10 | 8 处 TS/JSX 表达式误报（L65/L495/L638/L651/L784×3/L787）；L117/L156 `SuzuBase`（品牌名） |
| `notification-admin.tsx` | 8 | 8 | 0 | 0 | 0 | 0 | — |
| `notification-center.tsx` | 2 | 1 | 1 | 0 | 0 | 1 | L149 `Promise`（TS 误报） |
| `notification-settings.tsx` | 18 | 17 | 1 | 0 | 0 | 1 | L22 `Promise`（TS 误报） |
| `oauth-consent.tsx` | 12 | 12 | 0 | 0 | 0 | 0 | — |
| `permissions-settings.tsx` | 37 | 31 | 6 | 0 | 0 | 6 | L9 `= Omit`、L13 `; record: Record`、L41 `id === subject.id) &&`、L54/L85 `Promise`、L77 `(layer: L, ...`（TS 误报） |
| `portal.tsx` | 59 | 57 | 2 | 0 | 0 | 2 | L328/L856 `Promise`（TS 误报） |
| `print.tsx` | 13 | 13 | 0 | 0 | 0 | 0 | — |
| `property-panel.tsx` | 7 | 1 | 6 | 0 | 0 | 6 | 5 处 `Promise`、L430 `setRoundingMode(... as NonNullable`（TS 误报） |
| `recycle-bin.tsx` | 3 | 2 | 1 | 0 | 0 | 1 | L25 `Promise`（TS 误报） |
| `related.tsx` | 1 | 0 | 1 | 0 | 0 | 1 | L78 `: !page ?`（JSX 表达式误报） |
| `settings.tsx` | 85 | 81 | 4 | 0 | 0 | 4 | L288/L316/L460 `Promise`、L533 `void api`（TS 误报） |
| `spaces.tsx` | 59 | 53 | 6 | 0 | 0 | 6 | L543/L755×2/L808/L862×2 `Promise`（TS 误报） |
| `tenant-admin-panels.tsx` | 62 | 61 | 1 | 0 | 0 | 1 | L247 `(acc`（箭头函数误报） |
| `view-settings.tsx` | 3 | 0 | 3 | 0 | 0 | 3 | L105/L173 `Promise`、L289 `= 3 \|\| sortFields.length`（TS 误报） |
| `watermark.tsx` | 1 | 1 | 0 | 0 | 0 | 0 | `SAMPLE` 已双语化为 `t('f1Watermark')` |
| `workflow-batch.tsx` | 8 | 8 | 0 | 0 | 0 | 0 | — |
| `workflow-runtime.tsx` | 5 | 3 | 2 | 0 | 0 | 2 | L116 `0 && !repairing &&`、L215 `: !page ?`（JSX 表达式误报） |
| `workflow-settings.tsx` | 45 | 43 | 2 | 0 | 0 | 2 | L32 `id === rule.id) &&`、L116 `Promise`（TS/JSX 误报） |
| **合计** | **847** | **764** | **79** | **2** | **2** | **83** | `764 + 83 = 847` |

---

## 三、组件目录与字段注册表一对一对账表

核对基准：`packages/shared-types/src/fields.ts` 中 `fieldContract` 定义 **24** 个 `FieldType`，其中 `layout` 拆分为 `group`、`label`、`separator`、`blank` 共 **4** 种版式组件；`apps/web/src/i18n.tsx` 中 `componentNames` 共 **28** 项（24 字段类型 + 4 版式子项）；`apps/web/src/component-catalog.ts` 中 `componentCatalog` 共 **31** 个组件（提交 `a59b17f` 补齐了 `selection-group`），**31/31 均具备完整的 `ja`/`zh` 名称（`name`）与用途说明（`description`）**。

| 字段注册表类型（`FieldType`） | 组件目录条目 ID | 分类 | 日文名（`ja`） | 中文名（`zh`） | 日/中用途齐全 |
| --- | --- | --- | --- | --- | --- |
| `text` | `common-text` | `common` | 文字入力 | 单行文本 | 齐全 |
| `text` (`preset: 'address'`) | `input-address` | `input` | 住所 | 地址 | 齐全 |
| `multiline` | `common-multiline` | `common` | 文章 | 多行文本 | 齐全 |
| `number` | `common-number` | `common` | 数字 | 数字 | 齐全 |
| `number` (`preset: 'money'`) | `input-money` | `input` | お金 | 金额 | 齐全 |
| `radio` | `selection-radio` | `selection` | 選択肢（ボタン） | 单选按钮 | 齐全 |
| `checkbox` | `selection-checkbox` | `selection` | チェックボックス | 复选框 | 齐全 |
| `checkbox` (`preset: 'single-check'`) | `common-check` | `common` | チェック | 勾选框 | 齐全 |
| `select` | `common-select` | `common` | 選択肢 | 下拉选择 | 齐全 |
| `select` | `selection-select` | `selection` | 選択肢（単一） | 下拉单选 | 齐全 |
| `multiselect` | `selection-multiselect` | `selection` | 複数選択リスト | 多选列表 | 齐全 |
| `date` | `common-date` | `common` | 日付 | 日期 | 齐全 |
| `time` | `input-time` | `input` | 時刻 | 时间 | 齐全 |
| `datetime` | `input-datetime` | `input` | 日時 | 日期时间 | 齐全 |
| `url` | `input-url` | `input` | リンク | 链接 | 齐全 |
| `phone` | `input-phone` | `input` | 電話番号 | 电话号码 | 齐全 |
| `email` | `input-email` | `input` | メール | 邮箱 | 齐全 |
| `autoNumber` | `system-autoNumber` | `system` | 自動採番 | 自动编号 | 齐全 |
| `attachment` | `common-attachment` | `common` | ファイル | 附件 | 齐全 |
| `user` | `common-user` | `common` | 担当者 | 负责人 | 齐全 |
| `organization` | `input-organization` | `input` | 組織・部署 | 组织・部门 | 齐全 |
| `group` | `selection-group` | `selection` | グループ選択 | 用户组选择 | 齐全 |
| `richText` | `input-richText` | `input` | 書式メモ | 富文本 | 齐全 |
| `calculation` | `integration-calculation` | `integration` | 計算 | 自动计算 | 齐全 |
| `lookup` | `integration-lookup` | `integration` | 他アプリ参照 | 引用其他应用 | 齐全 |
| `table` | `system-table` | `system` | 明細表 | 明细表 | 齐全 |
| `related` | `integration-related` | `integration` | 関連レコード | 关联记录 | 齐全 |
| `layout` (`layoutKind: 'group'`) | `layout-group` | `layout` | グループ | 分组框 | 齐全 |
| `layout` (`layoutKind: 'label'`) | `layout-label` | `layout` | ラベル | 文字说明 | 齐全 |
| `layout` (`layoutKind: 'separator'`) | `layout-separator` | `layout` | 区切り線 | 分隔线 | 齐全 |
| `layout` (`layoutKind: 'blank'`) | `layout-blank` | `layout` | 空白 | 留白 | 齐全 |

- **组件总数**：`31`（覆盖全部 24 个 `FieldType` + 4 个版式子项 + 4 个常用/预设快捷组件）
- **ja/zh 名称与用途齐全数**：`31 / 31`（`componentNames` 注册表 `28 / 28` 齐全）

---

## 四、浏览器测试定位器变更表

本轮收尾提交（`b9fc6d3` 之后）**未修改**任何 `test/browser/` 文件；F-1 全阶段（提交 `1bbe6e8` 至 `b9fc6d3`）对 `test/browser/` 的全部改动如下（仅同步已双语化的界面按钮/标签/提示定位器，**所有测试逻辑、数据与断言条件均未放宽或删除**）：

| 文件 | 旧定位器 | 新定位器 | 变更类型 |
| --- | --- | --- | --- |
| `test/browser/designer-ds4.test.cjs` | `button('Back to records')`（3 处：L174/L180/L215） | `button('レコード一覧に戻る')` | 仅定位器同步，断言不变 |
| `test/browser/gate1.test.cjs` | `page.getByRole('region', { name: 'Record version conflict' })`（2 处：L103/L104） | `page.getByRole('region', { name: 'レコードのバージョンの競合' })` | 仅定位器同步，断言不变 |
| `test/browser/gate2.test.cjs` | `page.getByRole('dialog', { name: 'Confirm workflow action' })` | `page.getByRole('dialog', { name: 'ワークフロー操作の確認' })` | 仅定位器同步，断言不变 |
| `test/browser/gate2.test.cjs` | `page.getByRole('button', { name: /Notifications, \d+ unread/ })` | `page.getByRole('button', { name: /通知、未読\d+件/ })` | 仅定位器同步，断言不变 |
| `test/browser/management.test.cjs` | `button('Organizations')` / `getByLabel('New organization')` / `button('Create organization')` | `button('組織')` / `getByLabel('新しい組織')` / `button('組織を作成')` | 仅定位器同步，断言不变 |
| `test/browser/management.test.cjs` | `button('Groups')` / `getByLabel('New group')` / `button('Create group')` | `button('グループ')` / `getByLabel('新しいグループ')` / `button('グループを作成')` | 仅定位器同步，断言不变 |
| `test/browser/management.test.cjs` | `getByLabel('Group name')` / `button('Save group')` / `button('Back to applications')` | `getByLabel('グループ名')` / `button('グループを保存')` / `button('アプリ一覧に戻る')` | 仅定位器同步，断言不变 |
| `test/browser/management.test.cjs` | `button('Preflight and publish')` / `getByText('Draft preflight passed and the schema was published.')` / `button('Back to records')`（2 处） | `button('確認して公開')` / `getByText('事前チェックが完了し、アプリの設定を公開しました。')` / `button('レコード一覧に戻る')` | 仅定位器同步，断言不变 |
| `test/browser/management.test.cjs` | `button('Restore record 2')` / `button('Confirm restore of record 2')` | `button('レコード 2 を復元')` / `button('レコード 2 の復元を確認')` | 仅定位器同步，断言不变 |
| `test/browser/management.test.cjs` | `button('Permissions')` / `Add application rule` / `Application permissions` / `Add record rule` / `Record permissions` / `Add field rule` / `Field permissions` | `button('権限')` / `アプリの権限ルールを追加` / `アプリの権限` / `レコードの権限ルールを追加` / `レコードの権限` / `項目の権限ルールを追加` / `項目の権限` | 仅定位器同步，断言不变 |
| `test/browser/management.test.cjs` | `Subject` / `Add condition` / `Condition field` / `Value` / `Field`（权限规则与预览表单） | `対象` / `条件を追加` / `項目` / `値` / `フィールド` | 仅定位器同步，断言不变 |
| `test/browser/management.test.cjs` | `Save permissions to draft` / `Permissions saved to the draft.` / `Target user` / `Preview scope` / `Evaluate permissions` / `1 records matched the conditions.` | `権限を下書きに保存` / `権限を下書きに保存しました。` / `確認するユーザー` / `確認範囲` / `権限を確認する` / `1 件のレコードが条件に一致しました。` | 仅定位器同步，断言不变 |
| `test/browser/r2-charts.test.cjs` | `svg[aria-label="Column chart"]`（2 处）/ `svg[aria-label="Bar chart"]` / `button` `'Charts'` | `svg[aria-label="縦棒グラフ"]` / `svg[aria-label="横棒グラフ"]` / `button` `'グラフ'` | 仅定位器同步，断言不变 |
| `test/browser/r2-customization.test.cjs` | `mobile.getByText('Customization is disabled on mobile screens.')` | `mobile.getByText('モバイル画面ではカスタマイズは無効です。')` | 仅定位器同步，断言不变 |
| `test/browser/r3-spaces.test.cjs` | `getByRole('heading', { name: 'Space settings' })` | `getByRole('heading', { name: 'スペース設定' })` | 仅定位器同步，断言不变 |
| `test/browser/r4-portals.test.cjs` | `'Portals'` / `'Edit: Browser Portal'` / `'Widget type'` / `/Published version 1/` / `'v1 · PUBLISHED'` | `'ポータル一覧'` / `'Browser Portalを編集'` / `'ブロックの種類'` / `/バージョン 1 を公開しました。/` / `'v1 · 公開済み'` | 仅定位器同步，断言不变 |
| `test/browser/r7-w2fgj.test.cjs` | `/Notifications,/`（2 处）/ `/Notifications, 2 unread/` | `/通知、未読/` / `/通知、未読2件/` | 仅定位器同步，断言不变 |
| `test/browser/r7-w2q11.test.cjs` | `region` `'Deleted applications'` / `button` `'Restore'` / `button` `'Restore without a space'`（2 处） | `region` `'削除済みアプリ'` / `button` `'復元'` / `button` `'スペースに属さないアプリとして復元'` | 仅定位器同步，断言不变 |
| `test/browser/r7-wave1.test.cjs` | `getByRole('button', { name: 'Back to record' })` | `getByRole('button', { name: 'レコードに戻る' })` | 仅定位器同步，断言不变 |

**断言不变声明**：上述 11 个浏览器测试文件中的所有变更均严格限于界面按钮、区域、表单控件或状态文本的可访问名称同步，原有 HTTP 状态校验、数据结构断言、边界条件判断及回归预期全部保持原样。

---

## 五、API 附带项排查（`apps/api` 用户可见硬编码字符串）

检索 `apps/api/src/` 后，会被前端直接呈现给用户的硬编码字符串分为两类：

### 1. 可由前端映射处理（固定枚举 / 固定兜底文本）

| API 位置 | 原始字符串 | 处理方式 / 现状 |
| --- | --- | --- |
| `apps/api/src/notifications.ts:174,183,189` | `title: 'Notification'`（无权限或对象已不可见时的脱敏标题） | 前端 [notification-center.tsx](file:///opt/suzubase-verify-final/apps/web/src/notification-center.tsx#L174) **已映射**为 `t('f1NoticeFallback')`；`useDesktopNotifications`（251 行）当前未做同等映射，可按同条件补齐 |
| `apps/api/src/notifications.ts:415-416` | `title: 'Deployment backup failed'` / `body: 'A backup operation failed. Check deployment logs and local alerts for diagnostics.'` | 固定系统通知文案，前端可通过精确匹配 `title`/`body` 映射到 `i18n.tsx`（前提是不依赖动态参数） |
| `apps/api/src/notification-planner.ts:134`、`apps/api/src/automation.ts:2553` | `'Record notification'` / `'Automation notification'`（通知标题模板为空时的默认兜底） | 前端可对固定默认标题做字典映射（注：若用户手工配置了同名英文字面量标题也会被命中） |
| `apps/api/src/automation.ts:1292,1335` | `'Automation problem chain paused'` / `'Automation chain stopped'` / `'An automation chain exceeded the five-run depth limit.'` | 固定告警标题/正文，前端可直接按固定字符串映射；其中 `1293` 行的条件分支正文若含固定值也可映射 |
| `apps/api/src/spaces.ts:218` | `title: 'General'`（新建空间默认话题名） | 前端可在渲染话题时对 `topic.isDefault && topic.title === 'General'` 做本地化显示 |
| `apps/api/src/api.ts`（前端对应 `apps/api` 状态码） | HTTP `403`/`404` 在 [api.ts](file:///opt/suzubase-verify-final/apps/web/src/api.ts#L69) 硬编码为 `'権限がありません'`、`输入错误兜底` 为 `'入力内容をご確認ください。'`、`网络错误兜底` 为 `'リクエストに失敗しました。'` | 建议在后续迭代将 `ApiError` / `message()` 接入语言偏好（当前 `api.ts` 为纯模块函数且含 `403/404` 固定文案） |

### 2. 无法仅靠前端映射的待办清单（需 API 侧结构化 `code + params` 改造）

| API 位置 | 硬编码内容 | 无法前端直接映射的原因 / 改造建议 |
| --- | --- | --- |
| `apps/api/src/spaces.ts:497-498, 821-822` | `'Tenant admin joined a members-only space'`、`A tenant administrator used controlled elevation to join the space "${space.name}".`、`Reminder in space "${access.space.name}"`、`'You were mentioned in a space topic.'` | 含动态插值 `${space.name}` 并持久化入 `notifications` 表；需在通知记录增加结构化 `templateKey` / `templateParams` 或后端按用户语言生成 |
| `apps/api/src/automation.ts:1498-1499, 2041-2042` | `'Automation schedule backlog is growing'`（正文含 `${totals.backlog}` 与 `${alertThreshold}`）、`'Date-relative reminders were missed'`（正文含 `${totals.missed}`） | 正文带动态计数插值，前端无法无歧义逆向解析；需返回结构化消息键与参数 |
| `apps/api/src/import.ts:2022-2083, 2137`、`apps/api/src/export.ts` | 迁移差异报告 `notInherited[].reason`、校验摘要 `hashNote`、`SENSITIVE_DATA_NOTICE` | 包含规则 ID、版本号、字段 ID 等动态拼装句；需拆分 `reasonCode + params` 后由前端 `i18n.tsx` 渲染 |
| `apps/api/src/app-schema.ts:822,838,920,1355-1423` | 空间模板创建后的 `convertedFields[].reason`、`droppedActions[].reason` 及预检问题 `reason` | 空间模板创建提示与预检结果直接透传服务端 `reason` 字符串；需补充稳定错误码后再在前端映射 |
| `apps/api/src/app-schema.ts`、`admin-collab.ts`、`records.ts`、`tenant-admin.ts` 等 | 各类 `BadRequestException` / `ConflictException` / `ServiceUnavailableException` 的 `body.message`（如 `'Action target application does not exist'` 等） | 目前前端 `ApiError` 对非 403/404 直接透传 `body.message`；需在 API 错误体中统一携带稳定 `code`（与参数）后由前端查表本地化 |

---

## 六、F-1b 补记（API 附带项第一类「可前端映射」闭合）

本补批在 `f4841be` 基础上将第五节第 1 类「可由前端映射处理」全部闭合（新增 `13` 个词典键，词典规模由 `1,538` 键增至 `1,551` 键），测试逻辑、定位器与断言均未改动。

### 1. 本批闭合清单

1. **通知固定文案映射（[notification-center.tsx](file:///opt/suzubase-verify-final/apps/web/src/notification-center.tsx)、[portal.tsx](file:///opt/suzubase-verify-final/apps/web/src/portal.tsx)）**：
   - 在 `notification-center.tsx` 新增 `FIXED_NOTICE_TITLES`、`FIXED_NOTICE_BODIES` 精确匹配映射表及共用函数 `localizeNoticeText(notice, t)`，同时接入通知中心列表渲染、`useDesktopNotifications` 桌面通知（251 行族 `new Notification(...)`，通过 `tRef` 保持 `useEffect` 仅依赖 `[token]` 的防基线重置语义），以及门户通知小部件 `NotificationsView`（`portal.tsx`）。
   - 覆盖范围（仅对精确匹配的固定字符串生效）：
     - 脱敏兜底：`appName === '' && title === 'Notification'` → `f1NoticeFallback`（扩展至桌面通知与门户小部件）。
     - 部署备份失败：`title === 'Deployment backup failed'` → `f1NoticeBackupFailedTitle`；`body === 'A backup operation failed. Check deployment logs and local alerts for diagnostics.'` → `f1NoticeBackupFailedBody`（`apps/api/src/notifications.ts:415-416`）。
     - 默认通知标题：`'Record notification'` → `f1NoticeRecordDefaultTitle`（`apps/api/src/notification-planner.ts:134`）、`'Automation notification'` → `f1NoticeAutomationDefaultTitle`（`apps/api/src/automation.ts:2553`）。
     - 自动化链告警：`title === 'Automation problem chain paused'` → `f1NoticeAutomationChainPausedTitle`、`title === 'Automation chain stopped'` → `f1NoticeAutomationChainStoppedTitle`；两处 `body` 均为固定值（无动态插值），一并映射：`'An automation chain exceeded the five-run depth limit and was paused.'` → `f1NoticeAutomationChainDepthPausedBody`、`'An automation problem chain repeated failures and was paused.'` → `f1NoticeAutomationChainFailurePausedBody`、`'An automation chain exceeded the five-run depth limit.'` → `f1NoticeAutomationChainStoppedBody`（`apps/api/src/automation.ts:1292-1295,1335`）。
   - **已知行为说明**：映射按固定英文标题/正文精确匹配生效；若用户手工配置了与系统默认标题完全同名的英文标题（如 `'Record notification'`、`'Automation notification'` 等），渲染与桌面通知也会按词典键进行双语映射显示，属已知可接受行为。

2. **默认话题名 `'General'` 处置结论（[spaces.tsx](file:///opt/suzubase-verify-final/apps/web/src/spaces.tsx)）**：
   - 经核查 `GET /spaces/:id`（`apps/api/src/spaces.ts:309-315`）已直接返回数据库 `spaceTopics` 行的 `isDefault: boolean` 字段，且前端 `SpaceTopic` 类型（`spaces.tsx:38`）已包含 `isDefault: boolean`。
   - **已闭合**：在唯一话题标签渲染点 [spaces.tsx](file:///opt/suzubase-verify-final/apps/web/src/spaces.tsx#L639-L640) 对 `item.isDefault && item.title === 'General'` 显示 `t('f1GeneralTopic')`（`ja`: `'全般'` / `zh`: `'综合'`），非默认话题或已改名话题保持原文。

3. **`api.ts` 兜底文案双语化（[api.ts](file:///opt/suzubase-verify-final/apps/web/src/api.ts)、[i18n.tsx](file:///opt/suzubase-verify-final/apps/web/src/i18n.tsx)）**：
   - 在 `i18n.tsx` 抽出并导出 `getLanguage()`（统一读取 `localStorage.getItem('suzubase.language')`，与 `LanguageProvider` 初始状态共用同一函数，无两处口径漂移）与非 React 翻译函数 `translate(key, values?, language?)`。
   - `api.ts` 引入 `translate`：将 `ApiError`（HTTP `403`/`404` → `f1ApiNoAccess`，无字符串 `body.message` 输入校验兜底 → `f1ApiInvalidInput`）与 `message()`（非 `Error` 兜底 → `f1ApiRequestFailed`）全部按当前语言偏好输出。
   - **定位器说明**：未修改任何测试文件及断言（`test/browser/gate1.test.cjs:141` 检查的 `'権限がありません'` 在默认 `ja` 语言下继续匹配）。

### 2. 第二类待办维持登记声明

第五节第 2 类「无法仅靠前端映射的待办清单（需 API 侧结构化 `code + params` 改造）」全部 **5 类**项目（空间提升/提及动态通知、自动化积压/漏触发计数通知、导入导出差异报告原因、空间模板转换/预检 `reason`、各控制器异常 `body.message`）均维持登记待办，**不在 F-1b 改动范围内**。

### 3. F-1b 自测结果

在 `PATH` 前置 `/opt/node24/bin`（Node `v24.11.1`，pnpm `12.21.0`）下完成以下全量复检：

1. **全仓构建（`pnpm -r build`）**：**PASSED**
   - `packages/shared-types build` (`tsc`): Done in 2.7s
   - `packages/db build` (`tsc`): Done in 11.1s
   - `apps/web build` (`tsc --noEmit && vite build`): 201 modules transformed，built in 9.34s（Done in 36.4s）
   - `apps/api build` (`tsc`): Done in 43.1s
2. **全仓类型检查（`pnpm -r typecheck`）**：**PASSED**
   - `packages/shared-types typecheck`: Done in 2.8s
   - `packages/db typecheck`: Done in 10.6s
   - `apps/web typecheck`: Done
   - `apps/api typecheck`: Done in 26.8s（总计 33.6s）
3. **DS-0 存量兼容校验（`node test/designer-compat/validate.cjs`）**：**PASSED**
   - 8 个样本全部 `OK`，`DS-0 validation PASSED`。
4. **词典完整性 AST + VM 复检（`typescript` AST + `node:vm`）**：**PASSED**
   - `messages` 总键数：`1,551` 键（新增 `13` 键）
   - 空值 / 格式异常 / `{placeholder}` 占位符不一致：`0`
   - `ja === zh` 项数：`31` 项（与 F-1 一致，均为共用技术缩写或中日同形词）
   - 跨语言污染：`zhHasKana = 0`，`jaHasEnOrZh = 0`
   - `componentNames` `28 / 28`、`componentCategories` `6 / 6`、`oauthScopeLabels` `9 / 9` 均有效

---

## 七、F-1 阶段自测结果（历史归档）

在 `PATH` 前置 `/opt/node24/bin`（Node `v24.11.1`，pnpm `12.21.0`）下执行全部自测，结果如下：

1. **全仓构建（`pnpm -r build`）**：**PASSED**
   - `packages/shared-types build` (`tsc`): Done in 3s
   - `packages/db build` (`tsc`): Done in 11.8s
   - `apps/web build` (`tsc --noEmit && vite build`): 201 modules transformed，built in 8.10s
   - `apps/api build` (`tsc`): Done in 34.6s
2. **全仓类型检查（`pnpm -r typecheck`）**：**PASSED**
   - `packages/shared-types typecheck`: Done in 1.9s
   - `apps/web typecheck`: Done
   - `packages/db typecheck`: Done in 10.8s
   - `apps/api typecheck`: Done in 26.9s
3. **DS-0 存量兼容校验（`node test/designer-compat/validate.cjs`）**：**PASSED**
   - 8 个样本全部 `OK`（`showcase-customers.json`、`showcase-deals.json`、`showcase-invoices.json`、`showcase-tasks.json`、`showcase-test-nippo.json`、`synthetic-group-layout.json`、`synthetic-lookup-formula.json`、`synthetic-subtable-formula.json`），`DS-0 validation PASSED`。
4. **词典完整性 AST + VM 校验（使用 `typescript` AST 解析 `apps/web/src/i18n.tsx` 并在 `node:vm` 中求值校验）**：**PASSED**
   - `messages` 总键数：`1,538` 键
   - 空值 / 格式异常 / `{placeholder}` 占位符不一致：`0`
   - `ja === zh` 项数：`31` 项，全部为真实共用技术缩写（`JavaScript`、`CSS`、`Shift JIS`、`ISO`、`UTF-8`、`HTML`、`URL`、`HTTP`、`CIDR`）或日语/中文同形汉字词（`行`、`成功`、`用途`、`通知`、`操作`、`列`、`数字`、`保存`、`{month}月`、`内容`、`条件`、`平均`、`保存中…`、`段落`、`日`、`{count} 行`、` · 行 {row}`），无同语误填
   - 跨语言污染检查：`zh` 字段含日语假名 `0` 条；`ja` 字段含纯简体中文句或英文整句 `0` 条
   - `componentNames`：`28 / 28` 齐全；`componentCategories`：`6 / 6` 齐全；`oauthScopeLabels`：`9 / 9` 均有效指向 `messages` 键
5. **9 个收尾目标文件 AST 复核**：**PASSED**
   - 确认 9 个目标文件内已无面向用户的硬编码英文/日文残留句（仅保留 `settings.tsx` 内部页签键、`integrations.tsx` `openTab(...)` 参数、`import-export.tsx` `sbm1_…` 占位示例、`automation-rule-builder.tsx` `'Asia/Tokyo'` 默认时区及 `main.tsx:49` `console.error` 开发日志）。

---

## 八、F-1 测试同步批

基于全套浏览器测试失败日志（`/tmp/finacc-browser.log`，20 项中 11 通过、9 失败），将 `test/browser/` 中停留在旧英文或跨语种硬编码的定位器与期望文案同步到 `apps/web/src` 现行渲染字符串；同时将 `designer-ds2` 组件数量 `30→31` 单列为规格可见变更供审查裁定。本批**未改动任何产品代码**，所有测试流程、数据与断言严谨度保持不变。

### 1. 定位器与期望文案同步对照表（普通定位器同步）

| 文件 | 位置 | 旧定位器 / 期望 | 新定位器 / 期望 | 对应词典键 / 源码依据 |
| --- | --- | --- | --- | --- |
| [designer-ds1.test.cjs](file:///opt/suzubase-verify-final/test/browser/designer-ds1.test.cjs#L54-L72) | L54–60, L62, L72 | `openSettings()` 固定 `'メールアドレス'` / `'パスワード'` / `'ログイン'` / `'設定'`（L70 切 `zh` 并 L71 `reload()` 后失败） | `openSettings(language = 'ja')`，L62 传 `'ja'`、L72 传 `'zh'`（`'邮箱地址'` / `'密码'` / `'登录'` / `'设置'`） | `f1Email`（[i18n.tsx:864](file:///opt/suzubase-verify-final/apps/web/src/i18n.tsx#L864)）、`f1Password`（[i18n.tsx:865](file:///opt/suzubase-verify-final/apps/web/src/i18n.tsx#L865)）、`f1Login`（[i18n.tsx:863](file:///opt/suzubase-verify-final/apps/web/src/i18n.tsx#L863)）、`f1Settings`（[i18n.tsx:904](file:///opt/suzubase-verify-final/apps/web/src/i18n.tsx#L904)）；[main.tsx:133-138,580](file:///opt/suzubase-verify-final/apps/web/src/main.tsx#L133-L138) |
| [designer-ds3.test.cjs](file:///opt/suzubase-verify-final/test/browser/designer-ds3.test.cjs#L299) | L299 | `` `Row ${index + 1}` `` | `` `行 ${index + 1}` `` | `f1Row`（[i18n.tsx:89](file:///opt/suzubase-verify-final/apps/web/src/i18n.tsx#L89)）；[forms.tsx:290](file:///opt/suzubase-verify-final/apps/web/src/forms.tsx#L290) |
| [designer-ds4.test.cjs](file:///opt/suzubase-verify-final/test/browser/designer-ds4.test.cjs#L18-L32) | L174, L180, L215（`zh` 轮次） | `'レコード一覧に戻る'` | `text.back`（`ja`: `'レコード一覧に戻る'` / `zh`: `'返回记录列表'`） | `f1BackToRecords`（[i18n.tsx:964](file:///opt/suzubase-verify-final/apps/web/src/i18n.tsx#L964)）、`backToRecords`（[i18n.tsx:1222](file:///opt/suzubase-verify-final/apps/web/src/i18n.tsx#L1222)） |
| [designer-ds4.test.cjs](file:///opt/suzubase-verify-final/test/browser/designer-ds4.test.cjs#L174-L216) | L176, L208（`zh` 轮次） | `'設定'` | `text.settings`（`ja`: `'設定'` / `zh`: `'设置'`） | `f1Settings`（[i18n.tsx:904](file:///opt/suzubase-verify-final/apps/web/src/i18n.tsx#L904)）；[main.tsx:580](file:///opt/suzubase-verify-final/apps/web/src/main.tsx#L580) |
| [gate2.test.cjs](file:///opt/suzubase-verify-final/test/browser/gate2.test.cjs#L46) | L46 | `'Row 1'` | `'行 1'` | `f1Row`（[i18n.tsx:89](file:///opt/suzubase-verify-final/apps/web/src/i18n.tsx#L89)）；[forms.tsx:290](file:///opt/suzubase-verify-final/apps/web/src/forms.tsx#L290) |
| [management.test.cjs](file:///opt/suzubase-verify-final/test/browser/management.test.cjs#L88) | L88 | `'Record 2 was restored.'` | `'レコード 2 を復元しました。'` | `f1DeletedRestored`（[i18n.tsx:631](file:///opt/suzubase-verify-final/apps/web/src/i18n.tsx#L631)）；[recycle-bin.tsx:43](file:///opt/suzubase-verify-final/apps/web/src/recycle-bin.tsx#L43) |
| [management.test.cjs](file:///opt/suzubase-verify-final/test/browser/management.test.cjs#L93) | L93 | `'Record 2'` | `'レコード 2'` | `viewRecord`（[i18n.tsx:1050](file:///opt/suzubase-verify-final/apps/web/src/i18n.tsx#L1050)）；[bulk-edit.tsx:73](file:///opt/suzubase-verify-final/apps/web/src/bulk-edit.tsx#L73) |
| [management.test.cjs](file:///opt/suzubase-verify-final/test/browser/management.test.cjs#L94) | L94 | `'Field to edit'` | `'編集する項目'` | `f1FieldToEdit`（[i18n.tsx:494](file:///opt/suzubase-verify-final/apps/web/src/i18n.tsx#L494)）；[bulk-edit.tsx:76](file:///opt/suzubase-verify-final/apps/web/src/bulk-edit.tsx#L76) |
| [management.test.cjs](file:///opt/suzubase-verify-final/test/browser/management.test.cjs#L95) | L95 | `'New value for Title'` | `'Titleの新しい値'` | `f1NewFieldValue`（[i18n.tsx:6](file:///opt/suzubase-verify-final/apps/web/src/i18n.tsx#L6)）；[bulk-edit.tsx:85](file:///opt/suzubase-verify-final/apps/web/src/bulk-edit.tsx#L85) |
| [management.test.cjs](file:///opt/suzubase-verify-final/test/browser/management.test.cjs#L96) | L96 | `'Update selected records'` | `'選択したレコードを更新'` | `f1UpdateSelected`（[i18n.tsx:496](file:///opt/suzubase-verify-final/apps/web/src/i18n.tsx#L496)）；[bulk-edit.tsx:92](file:///opt/suzubase-verify-final/apps/web/src/bulk-edit.tsx#L92) |
| [management.test.cjs](file:///opt/suzubase-verify-final/test/browser/management.test.cjs#L97) | L97 | `'Record 2 · Saved'` | `'レコード 2 · Saved'` | `viewRecord`（[i18n.tsx:1050](file:///opt/suzubase-verify-final/apps/web/src/i18n.tsx#L1050)）+ [bulk-edit.tsx:12,96](file:///opt/suzubase-verify-final/apps/web/src/bulk-edit.tsx#L12)（`resultMessage` 现行返回 `'Saved'`） |
| [management.test.cjs](file:///opt/suzubase-verify-final/test/browser/management.test.cjs#L98) | L98 | `'Close batch edit'` | `'一括編集を閉じる'` | `f1CloseBatchEdit`（[i18n.tsx:493](file:///opt/suzubase-verify-final/apps/web/src/i18n.tsx#L493)）；[bulk-edit.tsx:68](file:///opt/suzubase-verify-final/apps/web/src/bulk-edit.tsx#L68) |
| [r2-customization.test.cjs](file:///opt/suzubase-verify-final/test/browser/r2-customization.test.cjs#L184-L402) | L184, L185, L229, L242, L297, L311, L313, L334, L366, L402（共 10 处） | `'SuzuBase isolated customization'` | `'SuzuBase カスタマイズの実行環境'` | `f1CustomizationFrame`（[i18n.tsx:71](file:///opt/suzubase-verify-final/apps/web/src/i18n.tsx#L71)）；[customization-runtime.tsx:526](file:///opt/suzubase-verify-final/apps/web/src/customization-runtime.tsx#L526) |
| [r3-spaces.test.cjs](file:///opt/suzubase-verify-final/test/browser/r3-spaces.test.cjs#L15-L54) | L15, L54（共 2 处） | `'Spaces'` | `'スペース'` | `f1Space`（[i18n.tsx:656](file:///opt/suzubase-verify-final/apps/web/src/i18n.tsx#L656)）；[spaces.tsx:218](file:///opt/suzubase-verify-final/apps/web/src/spaces.tsx#L218) |
| [r7-wave1.test.cjs](file:///opt/suzubase-verify-final/test/browser/r7-wave1.test.cjs#L76) | L76 | `'Comments are not included in this printout.'` | `'印刷にはコメントは含まれません。'` | `f1PrintOmitsComments`（[i18n.tsx:707](file:///opt/suzubase-verify-final/apps/web/src/i18n.tsx#L707)）；[print.tsx:75](file:///opt/suzubase-verify-final/apps/web/src/print.tsx#L75) |

> **登录标签专项核实（`designer-ds1`）**：经核查 [main.tsx:133](file:///opt/suzubase-verify-final/apps/web/src/main.tsx#L133) 与 [i18n.tsx:864](file:///opt/suzubase-verify-final/apps/web/src/i18n.tsx#L864)，登录画面正常渲染本地化标签（`ja`: `'メールアドレス'`、`zh`: `'邮箱地址'`），不存在空白或键名外露的产品缺陷。原失败是因为测试第 70 行切换为 `'zh'`、第 71 行 `page.reload()` 重载回登录页后，第 72 行再次调用 `openSettings()` 时仍沿用硬编码日文标签所致。

### 2. 规格可见变更（供 GPT 收官审查裁定）

- **涉及测试文件**：[designer-ds2.test.cjs](file:///opt/suzubase-verify-final/test/browser/designer-ds2.test.cjs)
- **变更内容**：组件目录总计数断言由 `30` 调整为 `31`，并同步相关分类枚举与用例描述：
  - `expectedCategoriesJa`（L11）：`selection` 分类新增 `'グループ選択'`（[i18n.tsx:1764](file:///opt/suzubase-verify-final/apps/web/src/i18n.tsx#L1764) `componentNames.group[0]`）
  - `expectedCategoriesZh`（L20）：`selection` 分类新增 `'用户组选择'`（[i18n.tsx:1764](file:///opt/suzubase-verify-final/apps/web/src/i18n.tsx#L1764) `componentNames.group[1]`）
  - 组件总数断言（L123）：`assert.equal(await panel.locator('.palette-item').count(), 30)` → `31`
  - 全量组件规格 `allComponentsSpec`（L300）：新增 `['selection', 'selection-group', 'group']`（直接添加组件 `28 → 29`，叠加配置型 `integration-lookup` / `integration-related` 共 `31` 项）
  - 用例标题与注释（L71, L107, L239, L309, L370）：同步 `30-item` / `30 items` / `all 30` → `31-item` / `31 items` / `all 31` 及 `28` → `29`
- **来龙去脉与正当性依据**：在 F-1 第三节字段注册表对账中（提交 `a59b17f`，`F-1: complete component catalog field coverage`），发现 `packages/shared-types/src/fields.ts` `fieldContract` 定义的 `group` 字段类型在 [component-catalog.ts](file:///opt/suzubase-verify-final/apps/web/src/component-catalog.ts#L199-L206) 缺失对应组件，遂补齐 `selection-group`。由此组件目录从 `30` 项增至 `31` 项是字段注册表完整性的正确产品结果，并非无故放宽断言。

### 3. 自测说明

1. **产品代码零改动核查**：`git diff -- apps/ packages/` 为空，仅修改 `test/browser/` 下 9 个测试文件与 [F1-REPORT.md](file:///opt/suzubase-verify-final/F1-REPORT.md)。
2. **现行源码/词典 grep 核对**：对本批同步的每一个期望字符串在 `apps/web/src/` 执行 `grep` 核对，确认全部在 `i18n.tsx` 或对应组件源码中存在原文（`Saved` 确认来自 `apps/web/src/bulk-edit.tsx:12`）。
3. **测试运行说明**：按本批构建纪律，未在本工作区重跑 compose 全套浏览器测试（待协调员重建镜像后复跑验收）。

---

## 九、F-1c 日文硬编码清零

基于 `HEAD`（`b2cbfef`）使用 `/tmp/scan-jp.py`（`python3 /tmp/scan-jp.py`）对 `apps/web/src`（`i18n.tsx` 除外）进行全量扫描，同时补充排查了未被引号正则覆盖的 JSX 文本节点、同行多字面量及共享常量（`relatedCountHelp`），并在 `i18n.tsx` 新增 **102** 个 `f1c*` 词典键（词典 `messages` 总键数由 `1,554` 增至 `1,656`）。

### 1. 扫描总条数与 A/B 分类计数

- **`scan-jp.py` 初始扫描总条数**：**139** 条（覆盖 16 个源文件）
  - **A 类（合规，保留不动）**：**77** 条（覆盖 4 个源文件）
  - **B 类（真残留，全部清零）**：**62** 条（覆盖 12 个源文件；另有上述文件内同行第二字面量、JSX 文本节点以及 [related.tsx](file:///opt/suzubase-verify-final/apps/web/src/related.tsx#L77-L85) 一并清零）
- **对平校验**：`77 + 62 = 139`；整改后重新运行 `python3 /tmp/scan-jp.py` 输出 **77** 条，**100% 属于 A 类**。

### 2. B 类逐条销账表（文件:行 → 词典键）

| 文件与行号（整改前） | 原残留内容 / 作用域 | 处理方式 / 映射词典键 |
| --- | --- | --- |
| [automation-settings.tsx:45](file:///opt/suzubase-verify-final/apps/web/src/automation-settings.tsx#L44-L45) | `AUTO_POLICY_RISK`（中英混排投递重试风险提示） | `t('f1cAutoPolicyRisk')` |
| [automation-settings.tsx:47](file:///opt/suzubase-verify-final/apps/web/src/automation-settings.tsx#L46-L47) | `MANUAL_POLICY_RISK`（单语中文风险提示） | `t('f1cManualPolicyRisk')` |
| [automation-settings.tsx:233](file:///opt/suzubase-verify-final/apps/web/src/automation-settings.tsx#L232) | `window.confirm` 中英混排重发确认 | `t('f1cConfirmResendDelivery', { id })` |
| [bulk-edit.tsx:43](file:///opt/suzubase-verify-final/apps/web/src/bulk-edit.tsx#L43) | `'先に本人確認（Turnstile）を完了してください'` | `t('f1cTurnstileRequired')`（并在 L86 向 `RuntimeField` 传入 `translate={t}`） |
| [charts.tsx:50-51](file:///opt/suzubase-verify-final/apps/web/src/charts.tsx#L49-L52) | `CHART_TYPE_LABELS` 图表类型名称（9 项） | `CHART_TYPE_KEYS` → `f1cChartBar`～`f1cChartCrosstab` |
| [charts.tsx:55](file:///opt/suzubase-verify-final/apps/web/src/charts.tsx#L55) | `keyLabel` 空值 `'（空）'` | `translate('f1cEmpty')` |
| [charts.tsx:93](file:///opt/suzubase-verify-final/apps/web/src/charts.tsx#L93) | `seriesModel` 计数系列 `'レコード数'` | `translate('f1cRecordCount')` |
| [charts.tsx:115,118,289,293-294](file:///opt/suzubase-verify-final/apps/web/src/charts.tsx#L115-L294) | `ChartRenderer` 空数据、`CrosstabTable` `'合計'` 与基准说明（JSX 文本补齐） | `f1cChartNoData`、`f1Total`、`f1cCrosstabCountNote` |
| [charts.tsx:323-407](file:///opt/suzubase-verify-final/apps/web/src/charts.tsx#L323-L407) | `ChartEditor` 整套图表设置表单（12 处扫描命中 + 选项/按钮 JSX 文本） | `f1cChartName`、`f1cChartType`、`f1cDisplayStyle`、`f1cStyleClustered`/`Stacked`/`PercentStacked`、`f1cSortOrder`、`f1cSortGroupAsc`/`Desc`、`f1cSortMeasureDesc`/`Asc`、`f1cInheritView`、`f1cNoneAllRecords`、`f1cGroupMajor`/`Middle`/`Minor`、`f1cNone`、`f1cUnit`、`f1cBucketExact`/`Day`/`Month`/`Quarter`/`Year`/`FiscalYear`、`f1cAggregate`、`f1cRecordCount`、`f1cMeasureSum`/`Avg`/`Max`/`Min`、`f1cField`、`f1Delete`、`f1cAddAggregate`、`f1cScheduledReport`、`f1cCadence`、`f1cCadenceDaily`/`Weekly`/`Monthly`、`f1cTime`、`f1cCrosstabRequirement` |
| [charts.tsx:467-529](file:///opt/suzubase-verify-final/apps/web/src/charts.tsx#L467-L529) | `ChartsPanel` 标题、下拉、保存提示、快照区域（6 处扫描命中 + JSX 文本） | `f1cChart`、`f1BackToRecords`、`f1cAdhocAggregate`、`f1cDisplayFormat`、`f1cDisplayStyle`、`f1cViewFilterInheritedNamed`、`f1cViewFilterInherited`、`f1cAggregate`、`f1cSaveAsChart`、`f1cChartSavedNotice`、`f1Save`、`f1cAggregating`、`f1cSnapshotReadOnly`、`f1cScheduledSnapshots`、`f1ViewLabel`、`f1cSnapshotSavedNote` |
| [charts.tsx:558-585](file:///opt/suzubase-verify-final/apps/web/src/charts.tsx#L558-L585) | `ChartSettings` 草稿保存提示、按钮与标题（2 处扫描命中 + JSX 文本） | `f1cChartDraftSaved`、`f1cChart`、`f1Edit`、`f1Delete`、`f1cSaveChartDraft`、`f1cAddChartDraft` |
| [comments.tsx:114](file:///opt/suzubase-verify-final/apps/web/src/comments.tsx#L114-L115) | `replyTo ? '返信' : 'コメント'`（及 L115 未传 `translate` 给 `RichTextEditor`） | `t('f1Reply')` / `t('f1Comment')`（并传入 `translate={t}`） |
| [comments.tsx:131](file:///opt/suzubase-verify-final/apps/web/src/comments.tsx#L131) | `replyTo ? '返信を投稿' : 'コメントを投稿'` | `t('f1cPostReply')` / `t('f1cPostComment')` |
| [comments.tsx:139](file:///opt/suzubase-verify-final/apps/web/src/comments.tsx#L139) | `'このコメントは削除されました'` | `t('f1cCommentDeleted')` |
| [directory.tsx:132,165,236](file:///opt/suzubase-verify-final/apps/web/src/directory.tsx#L121-L236) | 内部页签键 `'IP制限'`（展示文本已使用 `t('f1IpRestriction')`） | 统一为英文内部页签键 `'IP restrictions'`（与其余 13 个页签键一致，DOM 文案不变） |
| [forms.tsx:136,144,149](file:///opt/suzubase-verify-final/apps/web/src/forms.tsx#L133-L150) | `displayValue` 中 `'（利用停止）'`、`'（無効な選択肢）'`、`' 件の添付ファイル'` | `translateMessage('f1cInactive')`、`translateMessage('inactiveOption')`、`translateMessage('f1cAttachmentCount', { count })` |
| [forms.tsx:199,202,214,221,226,228,236](file:///opt/suzubase-verify-final/apps/web/src/forms.tsx#L198-L239) | `RuntimeField` 对 `translate?.(...) ?? '...'` 的日文回退（调用方未传 `translate` 时中文模式实际退回日文） | `RuntimeField` 改为 `(translate ?? t)(...)` 移除日文回退，并在 `forms.tsx:296,586`、`main.tsx:656`、`bulk-edit.tsx:86` 显式传入 `translate={t}` |
| [forms.tsx:288](file:///opt/suzubase-verify-final/apps/web/src/forms.tsx#L288) | `Subtable` `emptyLabel ?? '行がありません'`（未传 `emptyLabel` 时退回日文） | `emptyLabel ?? t('emptyTable')` |
| [forms.tsx:321](file:///opt/suzubase-verify-final/apps/web/src/forms.tsx#L321) | `lookupDisplay` 拼接符 `'・'` | `translateMessage('f1cLookupDisplay', { key, copies: copies.join(translateMessage('f1cLookupSep')) })` |
| [forms.tsx:525,560-561](file:///opt/suzubase-verify-final/apps/web/src/forms.tsx#L525-L561) | `'レコードの編集'` / `'レコードの新規作成'`（同行第二字面量）及冲突对比 `'サーバー側'` / `'編集中の値'` | `f1cEditRecord`、`f1cEditRecordNamed`、`f1cNewRecord`、`f1cServerValue`、`f1cEditingValue` |
| [lookup.tsx:122-138](file:///opt/suzubase-verify-final/apps/web/src/lookup.tsx#L122-L138) | `ReferenceSelector` 对话框标题、搜索框、按钮、状态（L122 命中 + JSX 文本） | `f1ChooseReference`、`f1Cancel`、`f1cSearchByRefKey`、`f1cSearch`、`f1Loading`、`f1NoRecordsFound`、`f1cSelect`、`f1NextPage` |
| [lookup.tsx:179-180](file:///opt/suzubase-verify-final/apps/web/src/lookup.tsx#L179-L180) | `LookupRefresh` 确认/更新/取消按钮 | `f1cApplyRefresh`、`f1cCheckRefresh`、`f1Cancel` |
| [lookup.tsx:199](file:///opt/suzubase-verify-final/apps/web/src/lookup.tsx#L199) | `LookupPreview` `actionLabel ?? '最新の情報を取得'` | `actionLabel ?? t('fetchLookup')` |
| [portal.tsx:389](file:///opt/suzubase-verify-final/apps/web/src/portal.tsx#L389) | `'お気に入り ' + app.name`（及 L949 未传 `translate` 给 `RichTextEditor`） | `t('f1cFavoriteApp', { name: app.name })`（并向 `RichTextEditor` 传入 `translate={t}`） |
| [record-list.tsx:53,61,64](file:///opt/suzubase-verify-final/apps/web/src/record-list.tsx#L53-L64) | 非列表视图卡片标题回退 `'レコード'`、状态回退 `'ステータス'`、子表 `'行'` | 统一改为 `t('viewRows')`、`t('viewRecord')`（中文显示「记录」）、`t('viewWorkflow')` |
| [related.tsx:77-85](file:///opt/suzubase-verify-final/apps/web/src/related.tsx#L77-L85) | `RelatedRecords` 共享提示 `relatedCountHelp` 及加载/计数/翻页 JSX 文本（补充扫描发现） | `f1cRelatedCountHelp`、`f1Loading`、`f1cRelatedRecordsCount`、`f1FirstPage`、`f1NextPage` |
| [rich-text.tsx:56-63](file:///opt/suzubase-verify-final/apps/web/src/rich-text.tsx#L56-L63) | 工具栏 `translate?.(...) ?? '書式設定'` 等（`comments`/`portal`/`spaces` 未传 `translate` 导致中文模式显示日文） | `RichTextEditor` 内部接入 `useLanguage()`，使用 `(translate ?? t)(...)` 移除全部日文回退，并在 [comments.tsx:115](file:///opt/suzubase-verify-final/apps/web/src/comments.tsx#L115)、[portal.tsx:950](file:///opt/suzubase-verify-final/apps/web/src/portal.tsx#L950)、[spaces.tsx:678](file:///opt/suzubase-verify-final/apps/web/src/spaces.tsx#L678) 显式传入 `translate={t}` |
| [turnstile.tsx:27](file:///opt/suzubase-verify-final/apps/web/src/turnstile.tsx#L27) | `new Error('本人確認コンポーネントの読み込みに失敗しました')` | `translate('f1cTurnstileLoadFailed')` |
| [workflow-runtime.tsx:60,82,86,108,132,151,153-154,166,171,201-202,222](file:///opt/suzubase-verify-final/apps/web/src/workflow-runtime.tsx#L60-L222) | 会签通知、停用/空值/暂无、负责人变更与修复标题、历史切换与事件类型、确认弹窗、我的待办/未分配记录及任务列表记录前缀 | `f1cCountersignVoteRecorded`、`f1cInactive`、`f1cNone`、`f1cNoneYet`、`f1cReassignRecordTitle`、`f1cRepairRecordTitle`、`f1cHideWorkflowHistory`、`f1cShowWorkflowHistory`、`f1cHistoryRepair`、`f1cHistoryReassign`、`f1cHistoryPool`、`f1cHistoryStart`、`f1cConfirmRecordTransition`、`f1cConfirmAction`、`f1UnassignedRecords`、`f1MyTasks`、`viewRecord` |

### 3. A 类清单摘要（共 77 条，均合规保留）

| 文件 | 保留条数 | 合规原因说明 |
| --- | ---: | --- |
| [component-catalog.ts](file:///opt/suzubase-verify-final/apps/web/src/component-catalog.ts) | 65 | L28–288 为组件目录自带 `{ ja, zh }` 双语数据结构（61 条）；L311、314、315、374 为 `language === 'ja' ? ... : ...` 条件分支生成新建字段的初始默认选项/列名（`'はい'`/`'是'`、`'選択肢1'`/`'选项1'`、`'選択肢2'`/`'选项2'`、`'項目1'`/`'列1'`），中文模式下已自动生成中文默认名。 |
| [formula-editor.tsx](file:///opt/suzubase-verify-final/apps/web/src/formula-editor.tsx#L31-L34) | 4 | `functionGroups` 自带 `{ zh, ja }` 双语映射结构，渲染时按 `group[language]` 读取。 |
| [property-panel.tsx](file:///opt/suzubase-verify-final/apps/web/src/property-panel.tsx#L297-L332) | 5 | L297–300 为 `language === 'ja' ? ... : ...` 选项呈现方式双语分支；L332 为 `language === 'ja' ? '選択肢' : '选项'` 动态新增选项默认名。 |
| [table-settings.tsx](file:///opt/suzubase-verify-final/apps/web/src/table-settings.tsx#L70-L100) | 3 | L70–71、L100 均为 `language === 'ja' ? ... : ...` 子表选项类型切换/新增选项的双语默认名分支。 |

### 4. 测试同步登记

经对 `test/browser/` 全量检索核对：
- 全部涉及上述界面文案的现有日文测试（如 [r2-charts.test.cjs](file:///opt/suzubase-verify-final/test/browser/r2-charts.test.cjs)、[gate2.test.cjs](file:///opt/suzubase-verify-final/test/browser/gate2.test.cjs)、[management.test.cjs](file:///opt/suzubase-verify-final/test/browser/management.test.cjs)、[designer-ds1.test.cjs](file:///opt/suzubase-verify-final/test/browser/designer-ds1.test.cjs)、[designer-ds3.test.cjs](file:///opt/suzubase-verify-final/test/browser/designer-ds3.test.cjs)）所用定位器（`'グラフ'`、`'グループ（大）'`、`'参照レコードを選択'`、`'参照キーで検索'`、`'コメントを投稿'`、`'このコメントは削除されました'`、`'Approve step を確定'` 等）均与 `i18n.tsx` 的 `ja` 词条原文完全一致。
- [designer-ds4.test.cjs](file:///opt/suzubase-verify-final/test/browser/designer-ds4.test.cjs#L30) 中文轮次已预期 `record: '记录'`。
- 本批 **无需改动** 任何 `test/browser/` 文件，原有测试逻辑、定位器与断言均保持不变。

### 5. F-1c 自测结果

在 `PATH` 前置 `/opt/node24/bin`（Node `v24.11.1`）下完成以下复检：

1. **双包类型检查**：
   - `pnpm --filter @suzubase/web typecheck`（`tsc --noEmit`）：**PASSED**（exit code 0）
   - `pnpm --filter @suzubase/api typecheck`（`tsc --noEmit`）：**PASSED**（exit code 0）
2. **前端生产构建（`pnpm --filter @suzubase/web build`）**：**PASSED**（`tsc --noEmit && vite build`，201 modules transformed，built in 5.76s）
3. **词典完整性 AST + VM 校验（`typescript` AST + `node:vm`）**：**PASSED**
   - `messages` 总键数：`1,656` 键（新增 `102` 个 `f1c*` 键）
   - 空值：`0`；`{placeholder}` 占位符不一致：`0`；`zh` 含日语假名：`0`
   - 新增键中 `ja === zh`：`5` 项（`f1cEmpty`、`f1cBucketDay`、`f1cBucketMonth`、`f1cBucketYear`、`f1cLookupDisplay`，均为真实中日同形词或格式化模板）
4. **复跑扫描（`python3 /tmp/scan-jp.py` + 补充 JSX 文本扫描）**：**PASSED**
   - `python3 /tmp/scan-jp.py` 仅剩 **77** 条（`component-catalog.ts` 65、`formula-editor.tsx` 4、`property-panel.tsx` 5、`table-settings.tsx` 3），**全部属于 A 类合规双语结构，B 类残留清零**。
   - 补充扫描 `apps/web/src` 非注释行中未加引号的 CJK JSX 文本节点：输出 **0** 条。

## 十、M-01 返工（GPT 收官审查 R1 MUSTFIX：通知映射来源识别）

审查裁定（MARKER suzubase-designer-final-r1-verdict-20261206）驳回了本报告此前对「按内容匹配固定通知文案」的自行豁免：用户在自动化/通知规则中自设的标题、正文若与系统固定文案同名，会被擅自改译，侵犯用户业务内容。该豁免自始无效，本节为纠正记录。

### 1. 来源核查结论

notifications 表（packages/db/src/schema.ts）具备可靠来源标识：`sourceType: 'RECORD' | 'SYSTEM' | 'SPACE'` 与 `ruleKey`（notNull）。真系统通知均以 sourceType='SYSTEM' 落库：部署备份失败（apps/api/src/notifications.ts，ruleKey 'system:'+eventType）、自动化链暂停/停止（apps/api/src/automation.ts，ruleKey 'AUTOMATION_PROBLEM_CHAIN_PAUSED' 等）。

### 2. 整改

- 读取 API（apps/api/src/notifications.ts）：通知列表返回项新增 `sourceType`、`ruleKey`（noticeItem 架构同步）；门户通知部件与桌面通知共用同一列表读取路径与同一 localizeNoticeText，形状一致。
- localizeNoticeText（apps/web/src/notification-center.tsx）改为来源门控：**仅当 sourceType==='SYSTEM'** 且标题/正文命中已知系统固定文案时才映射；其余（含来源缺失）一律原文返回。
- 保留的映射（均有 SYSTEM 来源证据）：标题 'Deployment backup failed'、'Automation problem chain paused'、'Automation chain stopped'；正文四条系统告警（备份失败、链深度暂停、链失败暂停、链深度停止）。

### 3. 撤销的映射（不可区分来源，登记第二类待办）

- 'Record notification'：notification-planner.ts 在用户模板渲染为空时的回退标题，用户可自输入同名，存量不可区分 → 撤销映射、保留原文。
- 'Automation notification'：automation.ts 在用户未填标题时的默认值，同上 → 撤销。
- appName==='' 且 title==='Notification' 的 f1NoticeFallback 回退映射：来源不可证明为系统生成 → 撤销。
- 上述三项的「按语言显示系统默认标题」需求并入 API 第二类结构化待办（code+params 改造时以来源字段正式解决）；词典键保留未用。

### 4. 新增回归测试与实跑

- packages/db/test/m01-notifications.test.cjs：以通知规则构造四类对抗样本（与系统同标题的自定义通知、与系统同正文的自定义通知、题为 'Record notification' 的自定义通知、普通业务通知）＋经系统通道发出的真 SYSTEM 通知，断言 /notifications 与门户部件返回均带 sourceType/ruleKey 且分类正确。
- test/browser/m01-notifications.test.cjs：浏览器实跑断言来源门控在桌面通知、门户部件、通知中心三入口一致——SYSTEM 固定通知本地化显示、自定义同名/同正文通知在 ja/zh 下均保持原文。
- 实跑（最终树，仓库 compose 形态）：db 全套 523/523 通过（含本节 db 测试）；浏览器全套 21 项中本节测试通过（其余结果见收官证据包；r2-customization 为已登记的负载 flake，失败点在多轮间轮换、与本批改动无涉，隔离复跑记录一并附证据包）。
- typecheck：web、api 双过。

## 十一、R4 销账（M-03 全量 36 条及 drafts 兜底）

### 原位置与词典键

| 序号 | 冻结候选原位置 | 文案 | 键名 |
| ---: | --- | --- | --- |
| 1 | `automation-settings.tsx:188` | 幂等命中失败的运行 | `r4AutoDedupFailed` |
| 2 | `automation-settings.tsx:190` | 幂等命中已有运行 | `r4AutoDedupExisting` |
| 3 | `automation-settings.tsx:191` | 手动运行结束状态 | `r4AutoManualFinished` |
| 4 | `automation-settings.tsx:213` | 端点重新验证 | `r4AutoEndpointRevalidated` |
| 5 | `automation-settings.tsx:224` | 签名密钥轮换 | `r4AutoSigningSecretRotated` |
| 6 | `automation-settings.tsx:262` | 授权暂停提示 | `r4AutoAuthorizationPausedSince` |
| 7 | `automation-settings.tsx:300` | 运行详情版本 | `r4AutoRunVersion` |
| 8 | `automation-settings.tsx:330` | 运行去重提示 | `r4AutoRunDeduplicated` |
| 9 | `automation-settings.tsx:330` | 新运行提示 | `r4AutoRunNew` |
| 10 | `automation-settings.tsx:397` | 问题链根因 | `r4AutoChainRoot` |
| 11 | `automation-settings.tsx:398` | 问题链最近运行 | `r4AutoChainLastRun` |
| 12 | `automation-settings.tsx:399` | 问题链暂停时间 | `r4AutoChainPausedAt` |
| 13 | `category-settings.tsx:26` | 分类加载兜底 | `r4LoadingCategories` |
| 14 | `category-settings.tsx:81` | 分类名称 aria-label | `r4CategoryName` |
| 15 | `category-settings.tsx:86` | 新增子分类弹窗 | `r4NewSubcategoryName` |
| 16 | `charts.tsx:152` | 饼图其他类别 | `r4ChartOther` |
| 17 | `charts.tsx:256` | 聚合表记录数列 | `r4ChartRecords` |
| 18 | `charts.tsx:264` | 计数依据及枚举 | `r4ChartCountBasis`, `r4ChartBasisRecords`, `r4ChartBasisOptionHits` |
| 19 | `charts.tsx:264` | 指标汇总依据及枚举 | `r4ChartMeasureBasis`, `r4ChartBasisTableRows`, `r4ChartBasisExplodedContributions` |
| 20 | `comments.tsx:105` | 回复对象 | `r4ReplyingTo` |
| 21 | `csv-export.tsx:5` | CSV 导出默认按钮 | `r4ExportCsv` |
| 22 | `csv-export.tsx:5` | 含附件导出默认按钮 | `r4ExportWithAttachments` |
| 23 | `directory.tsx:58` | 管理员标记 | `r4DirectoryAdministrator` |
| 24 | `directory.tsx:83` | 交接记录应用 | `r4DirectoryHandoffApplication` |
| 25 | `directory.tsx:91` | 交接分配记录 | `r4DirectoryAssignmentRecord` |
| 26 | `forms.tsx:35` | 必填字段错误 | `r4Required` |
| 27 | `notification-settings.tsx:68` | 空标题通知规则 | `r4NotificationRule` |
| 28 | `portal.tsx:264` | 文件读取失败 | `r4FileReadFailed` |
| 29 | `portal.tsx:284` | 导入结果及首条失败行号 | `r4ImportRows`, `r4ImportRowsWithFailures` |
| 30 | `portal.tsx:647` | 门户已发布版本 | `r4PortalPublishedVersion` |
| 31 | `portal.tsx:647` | 门户未发布 | `r4PortalUnpublished` |
| 32 | `portal.tsx:648` | 门户草稿版本 | `r4PortalDraftVersion` |
| 33 | `portal.tsx:649` | 门户已归档 | `r4PortalArchived` |
| 34 | `portal.tsx:653` | 门户重命名弹窗 | `r4RenamePortal` |
| 35 | `print.tsx:170–172` | 打印页眉搜索、数量和截断上限 | `r4PrintSearch`, `r4PrintRecordCount`, `r4PrintTruncated` |
| 36 | `record-list.tsx:58` | 默认记录列表 aria-label | `r4Records` |

### 显示路径与兜底

- 自动化通知用原按钮键 `f1RetryFailedActions` 填入重试操作名。手动运行通知、运行详情和手动运行状态行均通过既有 `statusLabel()` 显示运行状态。聚合表先转译计数及指标依据，再插入说明。
- `csv-export.tsx` 使用 `csvLabel ?? t('r4ExportCsv')` 和 `zipLabel ?? t('r4ExportWithAttachments')`，调用方传入空字符串时也保持优先。
- 文件读取失败由 `onFile` 捕获，经 `setError(t('r4FileReadFailed'))` 显示在现有 `role=alert`，同时清除待提交内容和预览并提前返回。下次正常预览开始时清除错误。
- `normalizeInForm` 以 `RequiredFieldError` 标识原有必填错误，`RecordEditor.submit` 捕获后按当前组件语言映射为 `r4Required`。错误自带同一词典键的译文，供使用现有 `message(error)` 的其他调用方显示。字段必填判断与递归校验沿用原路径。
- `drafts.ts:37` 在事务触发 `onabort` 且 `transaction.error` 为空时产生已知错误。仅 `forms.tsx` 的 `saveDraft` 捕获处将此错误映射为既有 `f1ApiRequestFailed`（ja「リクエストに失敗しました。」、zh「请求失败。」），随后由现有 `role=alert` 显示。其他错误仍交给 `message(error)`。扫描器将 `drafts.ts:37` 与 `drafts.ts:46` 继续列为 `ALLOW-conditional`，两处存储与事务代码均保留。

### 验证

- 使用协调员原版 AST 扫描器和分类器。冻结候选为 390 条，含 36 条 `DEFECT`。复扫共 355 条，`DEFECT` 0、`REVIEW` 0、`ALLOW` 353、`ALLOW-conditional` 2。额外按文件、AST 上下文和文本核对原 36 条，排除单纯移动行号导致的漏报。完整分类输出位于 `/tmp/r4-rescan-census.txt`。
- `pnpm --filter @suzubase/web typecheck` 和 `pnpm --filter @suzubase/api typecheck` 均通过。首次执行发现干净克隆缺少工作区依赖的 `dist` 声明，按仓库构建顺序补建 `shared-types` 和 `db` 后重跑通过。
- 隔离烟测使用模拟 FileReader 和预览 API，在 ja、zh 下分别验证正常预览、读取失败时显示双语告警并撤下表单、失败文件无预览请求、重选正常文件恢复。另核对 CSV 默认与显式标签、重试按钮用词、必填文案及打印数量。

### 测试文案同步

- `test/browser/r7-wave1.test.cjs:96` 的打印数量期望从 `2 records` 同步为 `レコード 2 件`。
- `test/browser/r7-wave1.test.cjs:133` 的打印数量期望从 `60 records` 同步为 `レコード 60 件`。
- 两处都取自 `r4PrintRecordCount` 的日语词条，保留原有匹配及数量断言。整套浏览器集成测试未执行。
