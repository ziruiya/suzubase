'use strict';
/**
 * hotfix-fixture.cjs — SuzuBase「图表静默丢失」热修共用夹具 helper（轨道③）
 *
 * 设计出处：
 *  - HOTFIX-DESIGN.md §10（夹具规格：customers＋repairs 全组件）、§12（四路共用同一夹具）
 *  - HOTFIX-WORK-ORDER.md W10（夹具清单逐项与 §10 对应；另预置一条指向包外应用的
 *    记录动作，供模板路 4d 的 droppedActions 用）
 *
 * 风格：沿用 packages/db/test/support.cjs harness（provision/login/expectRequest/
 * publish）与 gate2/r6a 测试的直连 DB 读回方式（pg Client + ADMIN_DATABASE_URL）。
 * 本文件只新增于 packages/db/test/，不修改任何既有文件。
 *
 * 可重复性：每次调用 buildHotfixFixture() 都 provision 一个全新租户，并在该租户内
 * 用带随机后缀的应用 code 建全套应用；两次调用互不干扰（租户隔离）。
 *
 * 已知与设计的偏差（不许静默，逐条登记）：
 *  1. 视图「未完了」：viewInput 的 workflowState 只能绑单一状态码，无法表达
 *     「非完了的全部状态」。本夹具把 4 条记录中的未完了 3 条全部推进到同一
 *     非终态 in_progress（対応中），视图绑 workflowState='in_progress'，于是
 *     该视图恰好等于未完了集合；图表②绑此视图（设计 §10 图表②）。
 *  2. customers 的标题字段：createApp/addField 无 title 参数，标题字段经
 *     PATCH /apps/:id/settings { titleFieldId } 在首次发布后设置（现行 API 口径）。
 *  3. 图表②的 groupBy：设计 §10 原注 region 在 customers 侧不可用，已按设计
 *     自行更正为 groupBy=kind、measure=sum(fee)。
 */
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { createApp, expectRequest, login, provision, publish } = require('./support.cjs');

/* ------------------------------------------------------------------ *
 * 组件登记（设计 §3 / §3A 单一事实源的测试侧镜像）
 * component 名称与 HOTFIX-DESIGN §3A 表逐行对应；column 为 app_versions 列名。
 * ------------------------------------------------------------------ */
const COMPONENTS = [
  { component: 'aclConfiguration', column: 'acl_configuration', empty: { app: [], record: [], field: [] } },
  { component: 'fieldEdits', column: 'field_edits', empty: {} },
  { component: 'formLayout', column: 'form_layout', empty: [] },
  { component: 'viewConfiguration', column: 'view_configuration', empty: { views: [], defaultId: null } },
  { component: 'chartConfiguration', column: 'chart_configuration', empty: { charts: [] } },
  { component: 'categoryConfiguration', column: 'category_configuration', empty: { enabled: false, nodes: [] } },
  { component: 'notificationRules', column: 'notification_rules', empty: [] },
  { component: 'actions', column: 'actions', empty: [] },
];
const COMPONENT_NAMES = COMPONENTS.map(({ component }) => component);

/**
 * 规范化 JSON（递归排序对象键、丢弃 undefined 值）＋ sha256 hex。
 * 与主轨 apps/api/src/version-row.ts 的 canonicalJson/componentHash 逐行同形
 * （2026-12-09 读回对齐），使测试侧哈希可与 built/validated 事件 manifest 直接比对。
 */
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  // Key order = UTF-8 byte order, matching canonicalJson's
  // compareCanonicalKeys (M-01-R2-B): JS default sort is UTF-16 code-unit
  // order and disagrees on astral-plane vs U+E000..U+FFFF keys.
  const keys = Object.keys(value).filter((key) => value[key] !== undefined)
    .sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}
function componentHash(value) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}
function componentHashes(row) {
  const out = {};
  for (const { component, column } of COMPONENTS) out[component] = componentHash(row[column]);
  return out;
}

/* ---------------- DB 读回（ADMIN 直连，与 gate2/r6a 同法） ---------------- */
async function withDb(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}
async function readVersionRow(tenantId, appId, version) {
  return withDb(async (db) => {
    const { rows } = await db.query(
      `SELECT tenant_id, app_id, version, acl_configuration, field_edits, form_layout,
              view_configuration, chart_configuration, category_configuration,
              notification_rules, actions, migration_report,
              (migration_report IS NULL) AS migration_is_null,
              jsonb_typeof(migration_report) AS migration_type
         FROM app_versions WHERE tenant_id = $1 AND app_id = $2 AND version = $3`,
      [tenantId, appId, version]);
    return rows[0] ?? null;
  });
}
async function readAppRow(tenantId, appId) {
  return withDb(async (db) => {
    const { rows } = await db.query(
      `SELECT id, code, name, space_id, published_schema_version, draft_schema_version,
              draft_status, title_field_id
         FROM apps WHERE tenant_id = $1 AND id = $2`,
      [tenantId, appId]);
    return rows[0] ?? null;
  });
}
async function readAuditEvents(tenantId, appId, action) {
  return withDb(async (db) => {
    const { rows } = await db.query(
      `SELECT id, space_id, app_id, actor_id, action, details, occurred_at
         FROM space_audit_events
        WHERE tenant_id = $1 AND app_id = $2 AND ($3::text IS NULL OR action = $3)
        ORDER BY occurred_at, id`,
      [tenantId, appId, action ?? null]);
    return rows;
  });
}
async function countVersionRows(tenantId, appId) {
  return withDb(async (db) => {
    const { rows } = await db.query(
      'SELECT count(*)::int AS n FROM app_versions WHERE tenant_id = $1 AND app_id = $2',
      [tenantId, appId]);
    return rows[0].n;
  });
}

/* ---------------- 夹具构建 ---------------- */
const REGION_OPTIONS = [
  { value: 'tokai', label: '東海' }, { value: 'kanto', label: '関東' }, { value: 'kansai', label: '関西' },
];
const KIND_OPTIONS = [
  { value: 'denki', label: '電気' }, { value: 'suido', label: '水道' }, { value: 'kucho', label: '空調' },
];

async function buildHotfixFixture() {
  const suffix = randomUUID().slice(0, 8);
  const admin = await provision({ isAdmin: true });
  const approver = await provision({ tenantId: admin.tenantId });
  const applicant = await provision({ tenantId: admin.tenantId });
  const token = await login(admin);
  const approverToken = await login(approver);
  const user = (identity) => ({ kind: 'user', id: identity.userId });
  const req = (appId) => (status, method, path, body, bearer) =>
    expectRequest(status, `/apps/${appId}${path}`, { method, token: bearer ?? token, body });
  const addFieldTo = (appId) => (body) =>
    expectRequest(201, `/apps/${appId}/fields`, { method: 'POST', token, body });

  const space = await expectRequest(201, '/spaces', {
    method: 'POST', token, body: { name: `hotfix-fixture-${suffix}`, visibility: 'members-only' },
  });
  // 空间是 members-only：审批人/申请人不是空间成员时连应用都不可见（基线实跑坐实，
  // 记录对审批人 404）。夹具三人必须先入空间。
  // CORE-B1 起：在 members-only 空间内建应用必须显式声明受限意图
  // （acceptRestrictedSpacePlacement），否则 API 以 409 SPACE_AUDIENCE_CONFLICT 拒绝——
  // 本夹具的应用本就按空间受限设计，故两处创建均带此旗标。
  for (const identity of [approver, applicant]) {
    await expectRequest(201, `/spaces/${space.id}/members`, {
      method: 'POST', token, body: { subjectKind: 'user', subjectId: identity.userId, role: 'member' },
    });
  }

  /* ---- 包外应用（不在空间内）：模板路 4d 的包外动作目标（设计 W10 末句） ---- */
  const external = await createApp(token, `hf-ext-${suffix}`);
  const extAdd = addFieldTo(external.id);
  const extKey = await extAdd({ code: 'ext_key', name: '外部ID', type: 'text', uniqueValue: true });
  const extName = await extAdd({ code: 'ext_name', name: '外部名', type: 'text' });
  await publish(token, external.id);
  await req(external.id)(201, 'POST', '/records', { data: { [extKey.fieldId]: 'EXT-1', [extName.fieldId]: '外部レコード' } });

  /* ---- customers（§10） ---- */
  const customers = await expectRequest(201, '/apps', {
    method: 'POST', token, body: { code: `hf-customers-${suffix}`, name: '顧客管理', spaceId: space.id, acceptRestrictedSpacePlacement: true },
  });
  const cAdd = addFieldTo(customers.id);
  const custCode = await cAdd({ code: 'cust_code', name: '顧客コード', type: 'text', uniqueValue: true });
  const custName = await cAdd({ code: 'cust_name', name: '顧客名', type: 'text' });
  const region = await cAdd({ code: 'region', name: '地域', type: 'select', options: REGION_OPTIONS });
  await publish(token, customers.id);
  // 标题字段 = cust_code（设计 §10「cust_code 唯一标题」；设置须在发布后，见文件头偏差 2）
  await expectRequest(200, `/apps/${customers.id}/settings`, {
    method: 'PATCH', token, body: { titleFieldId: custCode.fieldId },
  });
  const customerRows = [];
  for (const [code, name, reg] of [
    ['C-001', '山田商事', 'tokai'], ['C-002', '鈴木工業', 'kanto'],
    ['C-003', '佐藤設備', 'kansai'], ['C-004', '田中住宅', 'tokai'],
  ]) {
    customerRows.push(await req(customers.id)(201, 'POST', '/records', {
      data: { [custCode.fieldId]: code, [custName.fieldId]: name, [region.fieldId]: reg },
    }));
  }

  /* ---- repairs 字段（§10） ---- */
  const repairs = await expectRequest(201, '/apps', {
    method: 'POST', token, body: { code: `hf-repairs-${suffix}`, name: '設備報修', spaceId: space.id, acceptRestrictedSpacePlacement: true },
  });
  const rAdd = addFieldTo(repairs.id);
  const r = req(repairs.id);
  const title = await rAdd({ code: 'title', name: '件名', type: 'text' });
  const custKey = await rAdd({ code: 'cust_key', name: '顧客コード', type: 'text' });
  const custNameSnapshot = await rAdd({ code: 'cust_name_snapshot', name: '顧客名', type: 'text' });
  const fee = await rAdd({ code: 'fee', name: '費用', type: 'number' });
  const feeTax = await rAdd({
    code: 'fee_tax', name: '費用（税込）', type: 'calculation',
    formula: [
      { kind: 'field', fieldId: fee.fieldId }, { kind: 'number', value: '1.1' }, { kind: 'operator', operator: '*' },
    ],
  });
  const kind = await rAdd({ code: 'kind', name: '種別', type: 'select', options: KIND_OPTIONS });
  const assignee = await rAdd({ code: 'assignee', name: '担当', type: 'user' });
  const custLookup = await rAdd({
    code: 'cust_lookup', name: '顧客Lookup', type: 'lookup',
    lookup: {
      appId: customers.id, keyFieldId: custCode.fieldId, localKeyFieldId: custKey.fieldId,
      copies: [{ sourceFieldId: custName.fieldId, targetFieldId: custNameSnapshot.fieldId }],
    },
  });
  const relatedCustomers = await rAdd({
    code: 'related_customers', name: '関連顧客', type: 'related',
    related: {
      appId: customers.id, localFieldId: custKey.fieldId, matchFieldId: custCode.fieldId,
      displayFieldIds: [custName.fieldId], pageSize: 10,
    },
  });
  const fields = {
    title, custKey, custNameSnapshot, fee, feeTax, kind, assignee, custLookup, relatedCustomers,
    custCode, custName, region,
  };

  /* ---- ACL 三层（§10：应用级 manage / 记录级按担当 / 字段级 fee 对申请人不可见） ----
   * 草稿期写入，首次发布后生效；记录级「按担当」以 user-field(assignee) 条件近似
   * 现行 ACL 条件模型（条件只能是字段等值类，见 gate2-related 的 conditions 用法）。 */
  await r(200, 'PUT', '/draft/acl', {
    app: [
      // 应用级：应用经理（admin）持 manage（并给齐其余动作——基线实跑证明只有
      // manage 时记录创建被 403，r6a ownerAppAcl 同为全动作清单口径）
      ...['view', 'create', 'edit', 'delete', 'import', 'export', 'manage']
        .map((action) => ({ action, subject: user(admin) })),
      ...['view', 'create', 'edit'].map((action) => ({ action, subject: user(approver) })),
      ...['view', 'create', 'edit'].map((action) => ({ action, subject: user(applicant) })),
    ],
    record: [
      ...['view', 'edit', 'delete'].map((action) => ({ action, subject: user(admin), conditions: [] })),
      { action: 'view', subject: user(approver), conditions: [] },
      { action: 'edit', subject: user(approver), conditions: [] },
      { action: 'view', subject: { kind: 'user-field', id: assignee.fieldId }, conditions: [] },
    ],
    field: [
      // 字段 ACL 是限制式：有条目后未列出的字段对该主体即不可见（基线实跑坐实——
      // admin 未列 title 时连建单都被 403）。故 admin/approver 必须逐字段列全，
      // fee 与 fee_tax（fee 的公式派生）只列 admin/approver = 对申请人不可见（§10）。
      ...[title, custKey, custNameSnapshot, fee, feeTax, kind, assignee, custLookup, relatedCustomers]
        .flatMap((f) => [
          { action: 'view', subject: user(admin), fieldId: f.fieldId },
          { action: 'view', subject: user(approver), fieldId: f.fieldId },
        ]),
      ...[title, custKey, custNameSnapshot, kind, assignee, custLookup, relatedCustomers].map((f) => (
        { action: 'view', subject: user(applicant), fieldId: f.fieldId })),
    ],
  });

  /* ---- 工作流（§10：3 状态 2 动作，启用）先于视图发布（视图绑 workflowState 须已发布状态） ---- */
  const stReceived = { id: randomUUID(), code: 'received', name: '受付', initial: true, terminal: false, assignees: [{ kind: 'creator' }] };
  const stProgress = { id: randomUUID(), code: 'in_progress', name: '対応中', initial: false, terminal: false, assignees: [{ kind: 'user', id: approver.userId }] };
  const stDone = { id: randomUUID(), code: 'done', name: '完了', initial: false, terminal: true, assignees: [] };
  const actStart = {
    id: randomUUID(), name: '対応開始', fromStateId: stReceived.id, toStateId: stProgress.id,
    assignees: [{ kind: 'user', id: approver.userId }], conditions: [],
  };
  const actComplete = {
    id: randomUUID(), name: '完了する', fromStateId: stProgress.id, toStateId: stDone.id,
    assignees: [{ kind: 'user', id: approver.userId }], conditions: [],
  };
  const workflow = { states: [stReceived, stProgress, stDone], actions: [actStart, actComplete] };
  await r(200, 'PUT', '/workflow/draft', workflow);
  await r(201, 'POST', '/workflow/publish');
  await r(200, 'PATCH', '/workflow/enabled', { enabled: true });

  /* ---- 视图 ×2（§10） ---- */
  const viewAll = await r(201, 'POST', '/draft/views', {
    name: '全部', columns: [
      { fieldId: title.fieldId, width: 200 }, { fieldId: kind.fieldId, width: 120 }, { fieldId: fee.fieldId, width: 120 },
    ], conditions: [],
  });
  const viewOpen = await r(201, 'POST', '/draft/views', {
    name: '未完了', columns: [
      { fieldId: title.fieldId, width: 200 }, { fieldId: kind.fieldId, width: 120 }, { fieldId: fee.fieldId, width: 120 },
    ], conditions: [], workflowState: 'in_progress',
  });
  const views = { all: viewAll.views[0], open: viewOpen.views.at(-1) };

  /* ---- 分类（§10：enabled＋3 节点含一层父子） ---- */
  const catRoot = randomUUID(); const catChild = randomUUID(); const catOther = randomUUID();
  const categories = {
    enabled: true,
    nodes: [
      { id: catRoot, parentId: null, name: '設備系', sortOrder: 0 },
      { id: catChild, parentId: catRoot, name: '水回り系', sortOrder: 0 },
      { id: catOther, parentId: null, name: 'その他', sortOrder: 1 },
    ],
  };
  await r(200, 'PUT', '/draft/categories', categories);

  /* ---- 通知 ×2（§10） ---- */
  const notificationRules = [
    {
      id: randomUUID(), enabled: true, trigger: 'created', conditions: [],
      recipients: [user(approver), { kind: 'user-field', id: assignee.fieldId }],
      title: `新規報修 {{${title.fieldId}}}`, body: `報修が作成されました: {{${title.fieldId}}}`,
    },
    {
      id: randomUUID(), enabled: true, trigger: 'workflow-action', actionId: actComplete.id, conditions: [],
      recipients: [{ kind: 'creator' }],
      title: '報修完了', body: '担当作業が完了しました',
    },
  ];
  await r(200, 'PUT', '/notification-rules', { rules: notificationRules });

  /* ---- 先发布一次：自目标动作要求目标应用（=repairs 自身）已有已发布版，
   * 否则动作映射校验以「target field is not writable」拒绝（基线实跑坐实） ---- */
  await publish(token, repairs.id);

  /* ---- 记录动作 ×2（§10）＋包外动作 ×1（W10 模板路 droppedActions 预置） ---- */
  const recordActions = [
    {
      name: '顧客フォロー登録', targetAppId: repairs.id,
      mappings: [{ targetFieldId: title.fieldId, source: { kind: 'constant', value: 'フォローアップ' } }],
    },
    {
      name: '顧客へ連絡記録', targetAppId: customers.id,
      mappings: [{ targetFieldId: custName.fieldId, source: { kind: 'field', fieldId: title.fieldId } }],
    },
  ];
  const savedActions = await r(200, 'PUT', '/draft/actions', { actions: recordActions });
  // 包外动作：目标是空间外应用 external。copy 路径按现行口径保留（§7.2），
  // 模板路径必须丢弃并进 droppedActions（路 4d）。它加在 repairs 上，
  // repairs 与 customers 同属夹具空间、external 在空间外。
  const externalAction = {
    name: '外部へ転記', targetAppId: external.id,
    mappings: [{ targetFieldId: extName.fieldId, source: { kind: 'field', fieldId: title.fieldId } }],
  };
  const savedActionsAll = await r(200, 'PUT', '/draft/actions', { actions: [...recordActions, externalAction] });
  assert.equal(savedActionsAll.length, 3);

  /* ---- 第二次发布（动作落入已发布行） ---- */
  await publish(token, repairs.id);

  /* ---- 图表 ×2（§10）必须最后建：基线 beginDraft 恰好漏携带 chartConfiguration
   * （D1 本体），任何在图表之后再开的草稿都会在发布时清掉图表。把图表放在
   * 全部其他组件之后、只剩最后一次发布，夹具在基线与热修代码上都成立；
   * 热修后 beginDraft 正确携带，此顺序仅是防御，不掩盖缺陷（路 1a 专测携带）。 ---- */
  const chart1 = await r(201, 'POST', '/draft/charts', {
    name: '種別件数', type: 'bar',
    groupBy: [{ fieldId: kind.fieldId }], measures: [{ kind: 'count' }],
  });
  const chart2 = await r(201, 'POST', '/draft/charts', {
    name: '未完了費用合計', type: 'bar', viewId: views.open.id,
    groupBy: [{ fieldId: kind.fieldId }], measures: [{ kind: 'sum', fieldId: fee.fieldId }],
    schedule: { cadence: 'daily', time: '09:00', enabled: true },
  });
  const charts = { byKind: chart1.charts[0], openFee: chart2.charts.at(-1) };
  assert.equal(charts.openFee.createdBy, admin.userId, 'chart2 createdBy must be the fixture admin (§10)');
  assert.equal(charts.openFee.schedule.enabled, true, 'chart2 schedule must start enabled (§10)');

  /* ---- 最终发布（全组件落入已发布行） ---- */
  const published1 = await publish(token, repairs.id);

  /* ---- 记录 4 条（§10：含 1 条审批走完到完了，其余未完了=in_progress） ---- */
  const mkRecord = (cust, kindValue, feeValue) => r(201, 'POST', '/records', {
    data: {
      [title.fieldId]: `報修-${cust}-${kindValue}`, [custKey.fieldId]: cust,
      [fee.fieldId]: feeValue, [kind.fieldId]: kindValue, [assignee.fieldId]: approver.userId,
    },
  });
  const recDone = await mkRecord('C-001', 'denki', '10000');
  const recOpen1 = await mkRecord('C-002', 'suido', '20000');
  const recOpen2 = await mkRecord('C-003', 'kucho', '30000');
  const recOpen3 = await mkRecord('C-004', 'denki', '40000');
  // 用最新 revision 逐步推进（gate2-workflow-runtime 同法：首动作用记录 revision，
  // 其后用每次动作响应的 revision）。执行人必须是当前担当或应用管理员：
  // 受付态担当=作成者（admin）执行开始、対応中态担当=审批人执行完了（基线实跑坐实）。
  const advance = async (record, steps) => {
    let revision = record.revision;
    let last = record;
    for (const [actionId, bearer] of steps) {
      last = await r(201, 'POST', `/records/${record.id}/workflow/actions`,
        { action_id: actionId, revision }, bearer);
      revision = last.revision;
    }
    return last;
  };
  const doneFinal = await advance(recDone, [[actStart.id, token], [actComplete.id, approverToken]]);
  const openFinal1 = await advance(recOpen1, [[actStart.id, token]]);
  const openFinal2 = await advance(recOpen2, [[actStart.id, token]]);
  const openFinal3 = await advance(recOpen3, [[actStart.id, token]]);

  const fixture = {
    suffix, space, external: { app: external, extKey, extName },
    customers: { app: customers, custCode, custName, region, records: customerRows },
    repairs: { app: repairs, fields, views, charts, categories, notificationRules, workflow: { states: workflow.states, actions: workflow.actions, actStart, actComplete }, actions: savedActionsAll },
    identities: { admin, approver, applicant },
    tokens: { admin: token, approver: approverToken },
    records: { done: recDone, open: [recOpen1, recOpen2, recOpen3], finals: { done: doneFinal, open: [openFinal1, openFinal2, openFinal3] } },
    publishedVersion: published1.publishedSchemaVersion,
  };
  return fixture;
}

module.exports = {
  COMPONENTS, COMPONENT_NAMES, canonical, componentHash, componentHashes,
  buildHotfixFixture, readVersionRow, readAppRow, readAuditEvents, countVersionRows, withDb,
};
