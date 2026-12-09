'use strict';
/**
 * hotfix-evidence-routes.test.cjs — 四路证据的脚本化检查（轨道③）
 *
 * 设计出处：HOTFIX-DESIGN.md §12（路 1a–1i / 2a–2e / 3a–3c / 4a–4d）、§13 五条锁映射；
 * 施工单 W10 要求逐项脚本化执行（API 调用＋DB 读回＋结果清单）。
 *
 * 【证据三件套的测试层边界】§12 每路证据 = API/DB 读回＋界面实开＋结果清单。
 * 本文件覆盖 API/DB 读回与结果清单两件；「界面实开」是浏览器验收（子任务无浏览器），
 * 由主线在真实页面补齐，本文件不冒充。凡主轨尚未落地的形态（copy outcome 附加字段、
 * rollback 的 componentDispositions 入参、app-version.* 事件），断言保持设计口径不放宽，
 * 并在对应测试名/注释标明待对齐点——基线代码上这些用例失败属预期。
 *
 * 与另两文件的分工：T-COL 在 hotfix-tcol.test.cjs；T-CLR/T-CONC 在
 * hotfix-tclr-tconc.test.cjs；路 1g/1h/1i、2e 在此以「交叉引用＋本路独立构造」再验一次
 * （§12 本就把它们列为路 1/路 2 的证据项），断言口径与专文件一致。
 */
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { Client } = require('pg');
const { addField, createApp, expectRequest, publish, request } = require('./support.cjs');
const {
  buildHotfixFixture, componentHashes, readVersionRow, readAppRow, readAuditEvents, withDb,
} = require('./hotfix-fixture.cjs');

/* ---------- 共用小工具 ---------- */
const tenantOf = (fx) => fx.identities.admin.tenantId;
async function publishedRow(fx, appId = fx.repairs.app.id) {
  const app = await readAppRow(tenantOf(fx), appId);
  return { app, row: await readVersionRow(tenantOf(fx), appId, app.published_schema_version) };
}
async function tamper(tenantId, appId, version, column, value) {
  await withDb((db) => db.query(
    `UPDATE app_versions SET ${column} = $4::jsonb WHERE tenant_id = $1 AND app_id = $2 AND version = $3`,
    [tenantId, appId, version, JSON.stringify(value)]));
}
async function aclTouch(fx, appId = fx.repairs.app.id) {
  const me = { kind: 'user', id: fx.identities.admin.userId };
  await expectRequest(200, `/apps/${appId}/draft/acl`, {
    method: 'PUT', token: fx.tokens.admin,
    body: { app: [{ action: 'manage', subject: me }], record: [], field: [] },
  });
  return (await readAppRow(tenantOf(fx), appId)).draft_schema_version;
}
const publishRaw = (fx, appId = fx.repairs.app.id) =>
  request(`/apps/${appId}/publish`, { method: 'POST', token: fx.tokens.admin, body: {} });
async function assertFixtureShape(row, label) {
  assert.equal(row.chart_configuration.charts.length, 2, `${label}: charts=2`);
  assert.equal(row.category_configuration.enabled, true, `${label}: categories enabled`);
  assert.equal(row.category_configuration.nodes.length, 3, `${label}: category nodes=3`);
  assert.equal(row.notification_rules.length, 2, `${label}: notification rules=2`);
}
async function countRows(tenantId, appId) {
  return (await withDb(async (db) => (await db.query(
    'SELECT count(*)::int AS n FROM app_versions WHERE tenant_id = $1 AND app_id = $2',
    [tenantId, appId])).rows[0])).n;
}

/* ================= 路 1 — 开草稿→发布 ================= */
test('route 1a unrelated ACL edit + publish changes nothing but ACL (per-component hashes)', async () => {
  const fx = await buildHotfixFixture();
  const { row: before } = await publishedRow(fx);
  await aclTouch(fx);
  const published = await publishRaw(fx);
  assert.equal(published.status, 201);
  const { row: after } = await publishedRow(fx);
  const hb = componentHashes(before); const ha = componentHashes(after);
  for (const c of Object.keys(hb)) {
    if (c === 'aclConfiguration') assert.notEqual(ha[c], hb[c], 'ACL edit must be the one change');
    else assert.equal(ha[c], hb[c], `${c} must be hash-identical to baseline`);
  }
  await assertFixtureShape(after, '1a');
  assert.deepEqual(after.notification_rules.map((r) => r.enabled), before.notification_rules.map((r) => r.enabled),
    'notification enabled states must match baseline');
});

test('route 1b published reads expose charts, categories and notification rules (API leg of the evidence trio)', async () => {
  const fx = await buildHotfixFixture();
  const appId = fx.repairs.app.id;
  const charts = await expectRequest(200, `/apps/${appId}/charts`, { token: fx.tokens.admin });
  assert.equal(charts.length, 2, 'chart list must show both charts');
  const app = await expectRequest(200, `/apps/${appId}`, { token: fx.tokens.admin });
  assert.equal(app.categories.enabled, true);
  assert.equal(app.categories.nodes.length, 3);
  const rules = await expectRequest(200, `/apps/${appId}/notification-rules`, { token: fx.tokens.admin });
  const list = rules.published ?? rules.rules ?? rules; // GET 形态 {published, draft, actions, states, directory}
  assert.equal(list.length, 2);
});

test('route 1c actively clearing all charts publishes successfully and lands empty', async () => {
  const fx = await buildHotfixFixture();
  const appId = fx.repairs.app.id;
  await aclTouch(fx); // 开草稿
  const draft = await expectRequest(200, `/apps/${appId}/draft/charts`, { token: fx.tokens.admin });
  for (const chart of draft.charts ?? draft) {
    await expectRequest(200, `/apps/${appId}/draft/charts/${chart.id}`, { method: 'DELETE', token: fx.tokens.admin });
  }
  const published = await publishRaw(fx);
  assert.equal(published.status, 201, 'a recorded clear must not be blocked (§6 lock 1)');
  const { row } = await publishedRow(fx);
  assert.deepEqual(row.chart_configuration, { charts: [] });
});

test('route 1d a draft row written outside the builder (charts dropped) is rejected at publish; pointer and draft survive', async () => {
  const fx = await buildHotfixFixture();
  const tenantId = tenantOf(fx);
  const appId = fx.repairs.app.id;
  const { app: before } = await publishedRow(fx);
  const draft = await aclTouch(fx);
  await tamper(tenantId, appId, draft, 'chart_configuration', { charts: [] });
  const result = await publishRaw(fx);
  assert.equal(result.status, 409, 'completeness validation must reject (§5)');
  assert.match(JSON.stringify(result.body), /chartConfiguration/);
  const after = await readAppRow(tenantId, appId);
  assert.equal(after.published_schema_version, before.published_schema_version, 'live pointer unchanged');
  assert.equal(after.draft_schema_version, draft, 'draft stays open');
  assert.equal(after.draft_status, 'validation-failed');
});

test('route 1e concurrent publishes: exactly one 201 and one 409, exactly one new version', async () => {
  const fx = await buildHotfixFixture();
  const appId = fx.repairs.app.id;
  await aclTouch(fx);
  const { app: before } = await publishedRow(fx);
  const [a, b] = await Promise.all([publishRaw(fx), publishRaw(fx)]);
  assert.deepEqual([a.status, b.status].sort(), [201, 409]);
  const after = await readAppRow(tenantOf(fx), appId);
  assert.equal(after.published_schema_version, before.published_schema_version + 1);
});

test('route 1f stale draft is rejected with the stale message (DB-constructed pointer advance)', async () => {
  const fx = await buildHotfixFixture();
  const tenantId = tenantOf(fx);
  const appId = fx.repairs.app.id;
  await aclTouch(fx);
  const { app } = await publishedRow(fx);
  const baseline = app.published_schema_version;
  // 克隆版本号必须避开已有行（开着的草稿行占着 baseline+1）——取 max+1 构造指针前进。
  const maxRow = await withDb(async (db) => (await db.query(
    'SELECT max(version)::int AS m FROM app_versions WHERE tenant_id = $1 AND app_id = $2',
    [tenantId, appId])).rows[0]);
  const advanced = maxRow.m + 1;
  // M-01 对齐（R2 集成）：0088 触发器现要求出生事件带同事务 birthTxid 且
  // componentHashes 为克隆行八组件的真实哈希（canonicalJson v2 口径，
  // 与 hotfix-l3.test.cjs M03-T03 同构造法）；克隆行逐列复制基线行，
  // 故 manifest 哈希即基线行的 componentHashes。
  const baselineRow = await readVersionRow(tenantId, appId, baseline);
  // 直接构造（§8.3/§12 1f 允许的构造法）：同一事务内先写出生事件再克隆行冒充一次
  // 指针前进，草稿仍开。同事务是硬要求——0088 触发器只认同事务内的出生事件。
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO space_audit_events (tenant_id, id, space_id, app_id, actor_id, action, details)
       VALUES ($1, $2, NULL, $3, $4, 'app-version.built',
               ($5::jsonb || jsonb_build_object('birthTxid', txid_current()::text)))`,
      [tenantId, randomUUID(), appId, fx.identities.admin.userId,
       JSON.stringify({ version: advanced, kind: 'draft', componentHashes: componentHashes(baselineRow), migrationReport: { state: 'none' } })]);
    await client.query(
      `INSERT INTO app_versions (tenant_id, app_id, version, acl_configuration, field_edits, form_layout,
              notification_rules, actions, migration_report, view_configuration, chart_configuration, category_configuration)
       SELECT tenant_id, app_id, $3, acl_configuration, field_edits, form_layout,
              notification_rules, actions, migration_report, view_configuration, chart_configuration, category_configuration
         FROM app_versions WHERE tenant_id = $1 AND app_id = $2 AND version = $4`,
      [tenantId, appId, advanced, baseline]);
    await client.query(
      'UPDATE apps SET published_schema_version = $3 WHERE tenant_id = $1 AND id = $2',
      [tenantId, appId, advanced]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { await client.end(); }
  const result = await publishRaw(fx);
  assert.equal(result.status, 409);
  assert.match(JSON.stringify(result.body),
    new RegExp(`Draft is stale: based on v${baseline}, current published is v${advanced}`),
    'stale rejection must carry the §8.3 message verbatim');
});

test('route 1g interleave cross-check: T-CONC-1/2 hold on this fixture (see hotfix-tclr-tconc.test.cjs)', async (t) => {
  // §12 路 1g 的证据正本在 T-CONC 专文件；此处只复核夹具级前提：草稿行可被外部会话
  // FOR UPDATE 锁定（锁纪律的 DB 前提），完整交错断言不在此重复。
  const fx = await buildHotfixFixture();
  const draft = await aclTouch(fx);
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT version FROM app_versions WHERE tenant_id = $1 AND app_id = $2 AND version = $3 FOR UPDATE',
      [tenantOf(fx), fx.repairs.app.id, draft]);
    assert.equal(rows.length, 1);
    await client.query('ROLLBACK');
  } finally { await client.end(); }
  t.diagnostic('route 1g full interleave assertions live in hotfix-tclr-tconc.test.cjs (T-CONC-1/2)');
});

test('route 1h clear-authorisation counterexamples hold on this fixture (cross-check of T-CLR-1/2)', async () => {
  // 与 T-CLR-2 同构造的独立复核：清空→填回→漏列 → 拒绝
  const fx = await buildHotfixFixture();
  const tenantId = tenantOf(fx);
  const appId = fx.repairs.app.id;
  const draft = await aclTouch(fx);
  const draftCharts = await expectRequest(200, `/apps/${appId}/draft/charts`, { token: fx.tokens.admin });
  for (const chart of draftCharts.charts ?? draftCharts) {
    await expectRequest(200, `/apps/${appId}/draft/charts/${chart.id}`, { method: 'DELETE', token: fx.tokens.admin });
  }
  await expectRequest(201, `/apps/${appId}/draft/charts`, {
    method: 'POST', token: fx.tokens.admin,
    body: { name: '戻し図', type: 'bar', groupBy: [{ fieldId: fx.repairs.fields.kind.fieldId }], measures: [{ kind: 'count' }] },
  });
  await tamper(tenantId, appId, draft, 'chart_configuration', { charts: [] });
  const result = await publishRaw(fx);
  assert.equal(result.status, 409, 'T-CLR-2 counterexample must also fail here (§12 1h)');
});

test('route 1i per-component tamper is rejected at publish for every carried component (T-COL publish-side leg)', async () => {
  const fx = await buildHotfixFixture();
  const tenantId = tenantOf(fx);
  const appId = fx.repairs.app.id;
  const draft = await aclTouch(fx);
  const original = await readVersionRow(tenantId, appId, draft);
  const columns = {
    aclConfiguration: 'acl_configuration', fieldEdits: 'field_edits', formLayout: 'form_layout',
    viewConfiguration: 'view_configuration', chartConfiguration: 'chart_configuration',
    categoryConfiguration: 'category_configuration', notificationRules: 'notification_rules', actions: 'actions',
  };
  const bogus = {
    aclConfiguration: { app: [], record: [], field: [] },
    fieldEdits: { [randomUUID()]: null },
    formLayout: [{ id: randomUUID(), cells: [{ fieldId: randomUUID(), width: 6 }] }],
    viewConfiguration: { views: [], defaultId: null },
    chartConfiguration: { charts: [] },
    categoryConfiguration: { enabled: false, nodes: [] },
    notificationRules: [],
    actions: [],
  };
  for (const [component, column] of Object.entries(columns)) {
    await tamper(tenantId, appId, draft, column, bogus[component]);
    const result = await publishRaw(fx);
    assert.equal(result.status, 409, `${component}: a value not produced by the recorded chain must be rejected`);
    assert.match(JSON.stringify(result.body), new RegExp(component),
      `${component}: the rejection must name the component (§5 error wording)`);
    // 还原该列，草稿保持打开以便下一列继续
    await tamper(tenantId, appId, draft, column, original[column]);
  }
  const accepted = await publishRaw(fx);
  assert.equal(accepted.status, 201, 'after restoring every column the same draft must publish');
});

/* ================= 路 2 — 布局回退 ================= */
async function twoLayoutVersions(fx) {
  const appId = fx.repairs.app.id;
  const token = fx.tokens.admin;
  const layoutA = [{ id: randomUUID(), cells: [{ fieldId: fx.repairs.fields.title.fieldId, width: 12 }] }];
  await expectRequest(200, `/apps/${appId}/draft/layout`, { method: 'PUT', token, body: layoutA });
  const vA = await publishRaw(fx);
  assert.equal(vA.status, 201);
  const layoutB = [{ id: randomUUID(), cells: [{ fieldId: fx.repairs.fields.kind.fieldId, width: 12 }] }];
  await expectRequest(200, `/apps/${appId}/draft/layout`, { method: 'PUT', token, body: layoutB });
  const vB = await publishRaw(fx);
  assert.equal(vB.status, 201);
  return { layoutA, layoutB, vA: vA.body.publishedSchemaVersion, vB: vB.body.publishedSchemaVersion };
}

test('route 2a rollback restores target display components, keeps current others, and preserves post-publish records', async () => {
  const fx = await buildHotfixFixture();
  const tenantId = tenantOf(fx);
  const appId = fx.repairs.app.id;
  const token = fx.tokens.admin;
  const { vA, vB } = await twoLayoutVersions(fx);
  // 发布后三单：新建 1、修改 1、审批 1（走完到完了）
  const created = await expectRequest(201, `/apps/${appId}/records`, {
    method: 'POST', token, body: { data: {
      [fx.repairs.fields.title.fieldId]: '回退後新規', [fx.repairs.fields.custKey.fieldId]: 'C-001',
      [fx.repairs.fields.fee.fieldId]: '5000', [fx.repairs.fields.kind.fieldId]: 'suido',
      [fx.repairs.fields.assignee.fieldId]: fx.identities.approver.userId,
    } },
  });
  const existingFresh = await expectRequest(200, `/apps/${appId}/records/${fx.records.open[0].id}`, { token });
  await expectRequest(200, `/apps/${appId}/records/${existingFresh.id}`, {
    method: 'PUT', token, body: { revision: existingFresh.revision, data: {
      [fx.repairs.fields.title.fieldId]: '変更済み', [fx.repairs.fields.custKey.fieldId]: 'C-002',
      [fx.repairs.fields.fee.fieldId]: '21000', [fx.repairs.fields.kind.fieldId]: 'suido',
      [fx.repairs.fields.assignee.fieldId]: fx.identities.approver.userId,
    } },
  });
  const doneFresh = await expectRequest(200, `/apps/${appId}/records/${fx.records.open[1].id}`, { token });
  const completed = await expectRequest(201, `/apps/${appId}/records/${doneFresh.id}/workflow/actions`, {
    method: 'POST', token: fx.tokens.approver,
    body: { action_id: fx.repairs.workflow.actComplete.id, revision: doneFresh.revision },
  });
  assert.equal(completed.state.code, 'done');
  const listBefore = await expectRequest(200, `/apps/${appId}/records?limit=100`, { token });
  // 回退（M-04 对齐：顶层绑定必填——当前版 vB、谱系目标 vA；无处置条目）
  const rolled = await request(`/apps/${appId}/rollback-display`, {
    method: 'POST', token, body: { expectedCurrentVersion: vB, expectedTargetVersion: vA },
  });
  assert.equal(rolled.status, 201, JSON.stringify(rolled.body));
  const newRow = await readVersionRow(tenantId, appId, rolled.body.publishedSchemaVersion);
  const targetRow = await readVersionRow(tenantId, appId, vA);
  const currentRow = await readVersionRow(tenantId, appId, vB);
  const hn = componentHashes(newRow); const ht = componentHashes(targetRow); const hc = componentHashes(currentRow);
  for (const c of ['formLayout', 'viewConfiguration', 'chartConfiguration', 'categoryConfiguration', 'notificationRules']) {
    assert.equal(hn[c], ht[c], `2a: ${c} must equal the target v${vA}`);
  }
  for (const c of ['fieldEdits', 'aclConfiguration', 'actions']) {
    assert.equal(hn[c], hc[c], `2a: ${c} must equal the current v${vB}`);
  }
  await assertFixtureShape(newRow, '2a');
  // 三单对账：总数与逐条内容不变
  const listAfter = await expectRequest(200, `/apps/${appId}/records?limit=100`, { token });
  assert.equal(listAfter.items.length, listBefore.items.length);
  const byId = (items) => Object.fromEntries(items.map((i) => [i.id, i]));
  assert.deepEqual(byId(listAfter.items), byId(listBefore.items), 'records must be identical after rollback');
  assert.ok(listAfter.items.some((i) => i.id === created.id));
});

test('route 2b rolled-back app reads: charts execute against live records (API leg)', async () => {
  const fx = await buildHotfixFixture();
  const appId = fx.repairs.app.id;
  const { vA, vB } = await twoLayoutVersions(fx);
  const rolled = await request(`/apps/${appId}/rollback-display`, {
    method: 'POST', token: fx.tokens.admin, body: { expectedCurrentVersion: vB, expectedTargetVersion: vA },
  });
  assert.equal(rolled.status, 201);
  const charts = await expectRequest(200, `/apps/${appId}/charts`, { token: fx.tokens.admin });
  assert.equal(charts.length, 2);
  const result = await expectRequest(200, `/apps/${appId}/aggregates/query`, {
    method: 'POST', token: fx.tokens.admin, body: { chartId: charts[0].id },
  });
  assert.ok(result.result.rows.length >= 1, 'chart must return data after rollback');
});

test('route 2c legacy target with empty charts blocks by default; keep-current disposition executes and is recorded', async () => {
  const fx = await buildHotfixFixture();
  const tenantId = tenantOf(fx);
  const appId = fx.repairs.app.id;
  const { vA, vB } = await twoLayoutVersions(fx);
  // 把目标 vA 造成 legacy：删其 built 事件 + 图表清为空（DB 构造，§9.2 的存量形态）
  await withDb(async (db) => {
    await db.query(
      `DELETE FROM space_audit_events WHERE tenant_id = $1 AND app_id = $2 AND action = 'app-version.built'
         AND details->>'version' = $3`, [tenantId, appId, String(vA)]);
    await db.query(
      `UPDATE app_versions SET chart_configuration = '{"charts":[]}'::jsonb
        WHERE tenant_id = $1 AND app_id = $2 AND version = $3`, [tenantId, appId, vA]);
  });
  const currentRow = await readVersionRow(tenantId, appId, vB);
  assert.equal(currentRow.chart_configuration.charts.length, 2, 'current charts are non-empty');
  // 未确认处置直接执行 → 阻断、指针不动、无新行
  const rowsBefore = await countRows(tenantId, appId);
  const blocked = await request(`/apps/${appId}/rollback-display`, {
    method: 'POST', token: fx.tokens.admin, body: { expectedCurrentVersion: vB, expectedTargetVersion: vA },
  });
  assert.equal(blocked.status, 409, 'legacy empty-vs-current-nonempty must block by default (§9.2)');
  // M-04 对齐：处置条目带必填 sourceVersion（= 确认时所见当前版 vB），
  // 顶层另带 expectedCurrentVersion/expectedTargetVersion 绑定。
  const dispositions = [{ component: 'chartConfiguration', disposition: 'keep-current', sourceVersion: vB }];
  const executed = await request(`/apps/${appId}/rollback-display`, {
    method: 'POST', token: fx.tokens.admin,
    body: { expectedCurrentVersion: vB, expectedTargetVersion: vA, componentDispositions: dispositions },
  });
  assert.equal(executed.status, 201, JSON.stringify(executed.body));
  const newRow = await readVersionRow(tenantId, appId, executed.body.publishedSchemaVersion);
  assert.equal(componentHashes(newRow).chartConfiguration, componentHashes(currentRow).chartConfiguration,
    'kept-current chart must equal the current version hash');
  const targetRow = await readVersionRow(tenantId, appId, vA);
  assert.equal(componentHashes(newRow).formLayout, componentHashes(targetRow).formLayout,
    'other display components still come from the target');
  assert.equal(await countRows(tenantId, appId), rowsBefore + 1, 'exactly one new row (the executed rollback)');
  // 处置表落账可查，且全程无 willLose 式字段
  const events = await readAuditEvents(tenantId, appId, 'app-rollback.build');
  const ev = events.find((e) => Number(e.details.targetVersion) === vA);
  assert.ok(ev, 'app-rollback.build event must record the rollback');
  // Main-track finalized shape (2026-12-09): the recorded table covers
  // every carried component; the confirmed entry must appear verbatim.
  const recorded = ev.details.componentDispositions;
  assert.ok(Array.isArray(recorded), 'the disposition table must be recorded');
  assert.deepEqual(
    recorded.find((e) => e.component === 'chartConfiguration'), dispositions[0],
    'the confirmed disposition must be recorded verbatim');
  assert.equal(recorded.length, 8, 'the table covers every carried component');
  for (const entry of recorded) {
    assert.ok(entry.component && entry.disposition && Number.isInteger(entry.sourceVersion),
      'every entry carries component/disposition/sourceVersion');
  }
  assert.ok(!JSON.stringify(ev.details).includes('willLose'));
  assert.ok(!JSON.stringify(executed.body).includes('willLose'));
});

test('route 2d incompatible rollback (target layout references a deleted field) conflicts; no row, no pointer move', async () => {
  const fx = await buildHotfixFixture();
  const tenantId = tenantOf(fx);
  const token = fx.tokens.admin;
  // 独立小应用：字段 X 进布局发布 → 删 X 并以空布局发布 → 回退目标（上一版）不兼容
  const app = await createApp(token, 'route-2d');
  const x = await addField(token, app.id, 'x_field', 'text');
  await publish(token, app.id);
  await expectRequest(200, `/apps/${app.id}/draft/layout`, {
    method: 'PUT', token, body: [{ id: randomUUID(), cells: [{ fieldId: x.fieldId, width: 12 }] }],
  });
  const vTarget = await publish(token, app.id); // 含 X 的布局版 = 回退目标
  await expectRequest(200, `/apps/${app.id}/draft/fields/${x.fieldId}`, { method: 'DELETE', token });
  await expectRequest(200, `/apps/${app.id}/draft/layout`, { method: 'PUT', token, body: [] });
  const vNow = await publish(token, app.id); // 字段已删版 = 当前版
  const rowsBefore = await countRows(tenantId, app.id);
  const rolled = await request(`/apps/${app.id}/rollback-display`, {
    method: 'POST', token,
    body: { expectedCurrentVersion: vNow.publishedSchemaVersion, expectedTargetVersion: vTarget.publishedSchemaVersion },
  });
  assert.equal(rolled.status, 409, 'incompatible target must conflict (§8.2 step 4)');
  const appAfter = await readAppRow(tenantId, app.id);
  assert.equal(appAfter.published_schema_version, vNow.publishedSchemaVersion, 'pointer must not move');
  assert.equal(await countRows(tenantId, app.id), rowsBefore, 'no new row may be written');
});

test('route 2e rollback interleave cross-check: T-CONC-3 holds (see hotfix-tclr-tconc.test.cjs)', async (t) => {
  t.diagnostic('route 2e full interleave assertions live in hotfix-tclr-tconc.test.cjs (T-CONC-3)');
  const fx = await buildHotfixFixture();
  const { vA, vB } = await twoLayoutVersions(fx);
  const rolled = await request(`/apps/${fx.repairs.app.id}/rollback-display`, {
    method: 'POST', token: fx.tokens.admin, body: { expectedCurrentVersion: vB, expectedTargetVersion: vA },
  });
  assert.equal(rolled.status, 201);
  assert.equal(rolled.body.publishedSchemaVersion, vB + 1);
});

/* ================= 路 3 — 复制应用 ================= */
async function copyRepairs(fx) {
  const copied = await request(`/apps/${fx.repairs.app.id}/copy`, {
    method: 'POST', token: fx.tokens.admin,
    body: { code: `hf-repairs-copy-${fx.suffix}`, name: '設備報修コピー' },
  });
  assert.equal(copied.status, 201, JSON.stringify(copied.body));
  return copied.body;
}
function fieldByCode(app, code) {
  return app.fields.find((f) => f.code === code);
}

test('route 3a copy carries charts/categories remapped to fresh ids and a disabled workflow draft', async () => {
  const fx = await buildHotfixFixture();
  const tenantId = tenantOf(fx);
  const copied = await copyRepairs(fx);
  const copyApp = await expectRequest(200, `/apps/${copied.id}`, { token: fx.tokens.admin });
  const row = await readVersionRow(tenantId, copied.id, 1);
  await assertFixtureShape(row, '3a');
  const srcChartIds = new Set([fx.repairs.charts.byKind.id, fx.repairs.charts.openFee.id]);
  const copyKind = fieldByCode(copyApp, 'kind');
  const copyFee = fieldByCode(copyApp, 'fee');
  for (const chart of row.chart_configuration.charts) {
    assert.ok(!srcChartIds.has(chart.id), 'chart ids must be freshly minted');
    for (const g of chart.groupBy ?? []) {
      assert.ok([copyKind.fieldId, copyFee.fieldId].includes(g.fieldId),
        'chart groupBy must reference copy fields');
    }
    assert.equal(chart.createdBy, fx.identities.admin.userId, 'createdBy must become the operator (§7.2)');
    assert.equal(chart.schedule?.enabled ?? false, false, 'schedule must be disabled in the copy (§7.2)');
  }
  const chartBound = row.chart_configuration.charts.find((c) => c.viewId);
  assert.ok(chartBound, 'the view-bound chart must keep a viewId after copy (remapped, not dropped)');
  const copyViews = copyApp.views ?? copyApp.viewConfiguration?.views ?? [];
  const copyOpen = copyViews.find((v) => v.name === '未完了');
  assert.ok(copyOpen, 'the copy must carry the 未完了 view');
  assert.equal(chartBound.viewId, copyOpen.id, 'chart viewId must remap to the copy view');
  const srcNodeIds = new Set(fx.repairs.categories.nodes.map((n) => n.id));
  for (const node of row.category_configuration.nodes) assert.ok(!srcNodeIds.has(node.id), 'category node ids must be fresh');
  const wf = await expectRequest(200, `/apps/${copied.id}/workflow`, { token: fx.tokens.admin });
  assert.equal(wf.enabled, false, 'copied workflow must be disabled draft');
});

test('route 3b a record created in the copy is what the copy charts aggregate', async () => {
  const fx = await buildHotfixFixture();
  const copied = await copyRepairs(fx);
  const copyApp = await expectRequest(200, `/apps/${copied.id}`, { token: fx.tokens.admin });
  const title = fieldByCode(copyApp, 'title'); const kind = fieldByCode(copyApp, 'kind');
  const fee = fieldByCode(copyApp, 'fee'); const custKey = fieldByCode(copyApp, 'cust_key');
  await expectRequest(201, `/apps/${copied.id}/records`, {
    method: 'POST', token: fx.tokens.admin,
    body: { data: { [title.fieldId]: 'コピー側報修', [kind.fieldId]: 'denki', [fee.fieldId]: '777', [custKey.fieldId]: 'C-001' } },
  });
  const charts = await expectRequest(200, `/apps/${copied.id}/charts`, { token: fx.tokens.admin });
  const countChart = charts.find((c) => c.name === '種別件数') ?? charts[0];
  const result = await expectRequest(200, `/apps/${copied.id}/aggregates/query`, {
    method: 'POST', token: fx.tokens.admin, body: { chartId: countChart.id },
  });
  const total = result.result.rows.reduce((sum, r) => sum + Number(r.measures[0]), 0);
  assert.equal(total, 1, 'copy chart must count exactly the copy record');
});

test('route 3c copy outcome lists notification transforms, kept cross-app actions and the ACL non-carry', async () => {
  const fx = await buildHotfixFixture();
  const tenantId = tenantOf(fx);
  const copied = await copyRepairs(fx);
  const row = await readVersionRow(tenantId, copied.id, 1);
  // DB 读回（不依赖 outcome 形态的部分先钉死）
  assert.equal(row.notification_rules.length, 2, 'both rules carried');
  for (const rule of row.notification_rules) assert.equal(rule.enabled, false, 'carried rules must be disabled (§7.3.1)');
  const rule1 = row.notification_rules.find((r) => r.trigger === 'created');
  assert.ok(!rule1.recipients.some((r) => r.kind === 'user'), 'concrete user recipient must be stripped (§7.3.2)');
  const copyApp = await expectRequest(200, `/apps/${copied.id}`, { token: fx.tokens.admin });
  const copyAssignee = fieldByCode(copyApp, 'assignee');
  const userField = rule1.recipients.find((r) => r.kind === 'user-field');
  assert.ok(userField && userField.id === copyAssignee.fieldId, 'user-field recipient must be remapped');
  assert.ok(!JSON.stringify(row.notification_rules).includes(fx.repairs.fields.title.fieldId),
    'body placeholders must be remapped off source field ids (§7.3.3)');
  assert.ok(JSON.stringify(row.notification_rules).includes(fieldByCode(copyApp, 'title').fieldId));
  const rule2 = row.notification_rules.find((r) => r.trigger === 'workflow-action');
  assert.ok(rule2.recipients.some((r) => r.kind === 'creator'), 'relative recipients survive');
  // 结果清单（待主轨 W7：copy 响应附加 outcome 字段）
  const outcome = copied.outcome;
  assert.ok(outcome, '待主轨: copy response must carry outcome {notCarried, carriedDisabled, crossAppActionsKept} (§7.4)');
  assert.ok(outcome.carriedDisabled.some((e) => e.component === 'notificationRules'), 'disabled notifications listed');
  assert.ok(outcome.notCarried.some((e) => e.component === 'notificationRules'), 'stripped recipients listed in notCarried');
  assert.ok(outcome.notCarried.some((e) => e.component === 'aclConfiguration'), 'ACL non-carry listed as information');
  assert.ok(outcome.crossAppActionsKept.length >= 1, 'cross-app actions kept and listed');
  assert.ok(!JSON.stringify(outcome).includes('willLose'));
});

/* ================= 路 4 — 空间模板实例化 ================= */
async function buildFromTemplate(fx) {
  const created = await expectRequest(201, '/space-templates', {
    method: 'POST', token: fx.tokens.admin,
    body: { spaceId: fx.space.id, name: `hotfix-template-${fx.suffix}` },
  });
  const built = await expectRequest(201, `/space-templates/${created.template.id}/create-space`, {
    method: 'POST', token: fx.tokens.admin, body: { name: `hotfix-branch-${fx.suffix}` },
  });
  return { created, built };
}

test('route 4a template build carries the full component set, remapped, with notifications disabled', async () => {
  const fx = await buildHotfixFixture();
  const tenantId = tenantOf(fx);
  const { built } = await buildFromTemplate(fx);
  const newRepairs = built.apps.find((a) => a.sourceAppId === fx.repairs.app.id);
  assert.ok(newRepairs, 'repairs must be built');
  const row = await readVersionRow(tenantId, newRepairs.appId, 1);
  await assertFixtureShape(row, '4a');
  for (const rule of row.notification_rules) assert.equal(rule.enabled, false, 'template notifications carried disabled');
  for (const chart of row.chart_configuration.charts) {
    assert.equal(chart.schedule?.enabled ?? false, false, 'template chart schedules disabled');
    assert.equal(chart.createdBy, fx.identities.admin.userId);
  }
  const wf = await expectRequest(200, `/apps/${newRepairs.appId}/workflow`, { token: fx.tokens.admin });
  // 裁决对齐（2026-12-09，证据 SUMMARY 登记）：设计 §7/施工单 W7 对工作流只写
  // 「沿用（草稿未启用）」，且设计 §1 明言工作流自有生命周期「不在本热修范围」。
  // buildAppsFromStructure 交付时确为草稿未启用；其后 space-templates 的既有
  // 特性（E-CODE-01-R1）会把工作流经正规 publish 流程发布、并在源应用曾启用时
  // 恢复启用——该特性不在冻结范围内，本热修不改。断言因此对齐为：图已建成
  // （状态经重映射齐备），且启用态遵循既有规则（源启用 → 恢复启用）。
  assert.ok(Array.isArray(wf.versions) && wf.versions.length >= 1, 'template workflow graph must be built');
  assert.equal(wf.enabled, true, 'pre-existing template rule: a source-enabled workflow is restored via the legitimate publish+enable flow (out of hotfix scope)');
});

test('route 4b a Lookup record in the built repairs reads the NEW customers values', async () => {
  const fx = await buildHotfixFixture();
  const { built } = await buildFromTemplate(fx);
  const newCustomers = built.apps.find((a) => a.sourceAppId === fx.customers.app.id);
  const newRepairs = built.apps.find((a) => a.sourceAppId === fx.repairs.app.id);
  const custApp = await expectRequest(200, `/apps/${newCustomers.appId}`, { token: fx.tokens.admin });
  const repApp = await expectRequest(200, `/apps/${newRepairs.appId}`, { token: fx.tokens.admin });
  const code = fieldByCode(custApp, 'cust_code'); const name = fieldByCode(custApp, 'cust_name');
  await expectRequest(201, `/apps/${newCustomers.appId}/records`, {
    method: 'POST', token: fx.tokens.admin,
    body: { data: { [code.fieldId]: 'C-100', [name.fieldId]: '新規顧客X' } },
  });
  const custKey = fieldByCode(repApp, 'cust_key'); const title = fieldByCode(repApp, 'title');
  const snapshot = fieldByCode(repApp, 'cust_name_snapshot');
  const record = await expectRequest(201, `/apps/${newRepairs.appId}/records`, {
    method: 'POST', token: fx.tokens.admin,
    body: { data: { [title.fieldId]: 'テンプレ側報修', [custKey.fieldId]: 'C-100' } },
  });
  assert.equal(record.data[snapshot.fieldId], '新規顧客X',
    'snapshot must come from the new customers app, not the source (§12 4b)');
});

test('route 4c the built repairs charts execute', async () => {
  const fx = await buildHotfixFixture();
  const { built } = await buildFromTemplate(fx);
  const newRepairs = built.apps.find((a) => a.sourceAppId === fx.repairs.app.id);
  const repApp = await expectRequest(200, `/apps/${newRepairs.appId}`, { token: fx.tokens.admin });
  const title = fieldByCode(repApp, 'title'); const kind = fieldByCode(repApp, 'kind'); const fee = fieldByCode(repApp, 'fee');
  await expectRequest(201, `/apps/${newRepairs.appId}/records`, {
    method: 'POST', token: fx.tokens.admin,
    body: { data: { [title.fieldId]: '集計確認', [kind.fieldId]: 'denki', [fee.fieldId]: '100' } },
  });
  const charts = await expectRequest(200, `/apps/${newRepairs.appId}/charts`, { token: fx.tokens.admin });
  assert.equal(charts.length, 2);
  const result = await expectRequest(200, `/apps/${newRepairs.appId}/aggregates/query`, {
    method: 'POST', token: fx.tokens.admin, body: { chartId: charts[0].id },
  });
  assert.ok(result.result.rows.length >= 1);
});

test('route 4d template outcome carries all five lists and the outside action lands in droppedActions', async () => {
  const fx = await buildHotfixFixture();
  const { built } = await buildFromTemplate(fx);
  for (const key of ['convertedFields', 'droppedActions', 'strippedAssignees', 'notCarried', 'carriedDisabled']) {
    assert.ok(Array.isArray(built[key]), `outcome list ${key} must be present (§7.4)`);
  }
  // 夹具预置的包外动作（repairs → external，external 不在空间内）必须被丢弃并上报
  assert.ok(built.droppedActions.length >= 1, 'the outside-target action must appear in droppedActions');
  const newRepairs = built.apps.find((a) => a.sourceAppId === fx.repairs.app.id);
  const row = await readVersionRow(tenantOf(fx), newRepairs.appId, 1);
  assert.ok(!row.actions.some((a) => a.targetAppId === fx.external.app.id),
    'the built app must not keep an action targeting the outside app');
  // 五类清单与实际逐项对账：carriedDisabled 的通知条数 = 实际携带的停用通知数
  const disabledNotices = built.carriedDisabled.filter((e) => e.component === 'notificationRules');
  assert.equal(disabledNotices.length, row.notification_rules.filter((r) => !r.enabled).length,
    'carriedDisabled notification entries must reconcile with the built row');
  const disabledSchedules = built.carriedDisabled.filter((e) => e.component === 'chartConfiguration');
  assert.ok(disabledSchedules.length >= 1, 'the source chart schedule was enabled, so its disabling must be listed');
  assert.ok(row.chart_configuration.charts.every((c) => !c.schedule || c.schedule.enabled === false),
    'every built chart schedule must be disabled, reconciling with carriedDisabled');
});
