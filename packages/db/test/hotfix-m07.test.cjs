'use strict';
/**
 * hotfix-m07.test.cjs — M-07 既有空间模板快照的旧格式读取兼容性（GPT R1 必修）
 *
 * 背景：热修给 AppStructureSnapshot 新增必填 sourceVersion / charts /
 * notifications 后，已存模板仍以类型断言读取，2.1.1 及更早保存的模板 JSON
 * 没有这三个键，buildAppsFromStructure 直接遍历 structure.charts 时会抛
 * TypeError。本套件沿 hotfix-fixture.cjs / hotfix-evidence-routes.test.cjs
 * 的既有模式（API 建夹具 → 直连 DB 改写 space_templates.snapshot 为目标
 * 形态 → API 实例化 → DB 读回＋审计事件断言），逐例验证：
 *
 *   M07-1 热修前真实格式（基线 1dab381 的 createTemplate 产出形态：
 *         AppStructureSnapshot 无 sourceVersion/charts/notifications 三键）
 *   M07-2 缺 charts
 *   M07-3 缺 notifications
 *   M07-4 缺 sourceVersion
 *   M07-5 新格式明确空图表＋空通知（键存在）——不得标缺失
 *   M07-6 新格式完整携带——图表/通知/工作流引用重绑正常、零 legacy 披露
 *
 * 每例共同断言：实例化不抛错（HTTP 201）、建图完成；缺失例的缺失组件在
 * 响应 outcome.legacyTemplateApps 与出生审计 app-version.template-source
 * 中逐项披露、分类保持 legacy-unverifiable；sourceVersion 缺失时出生
 * manifest（app-version.built）不得出现编造的 baseline。
 */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { expectRequest } = require('./support.cjs');
const {
  buildHotfixFixture, readVersionRow, readAuditEvents, withDb,
} = require('./hotfix-fixture.cjs');

const tenantOf = (fx) => fx.identities.admin.tenantId;

async function createTemplate(fx) {
  const created = await expectRequest(201, '/space-templates', {
    method: 'POST', token: fx.tokens.admin,
    body: { spaceId: fx.space.id, name: `m07-template-${fx.suffix}` },
  });
  return created.template;
}

/** 直连 DB 把已存模板快照改写为目标形态（模拟历史版本落库的 JSON）。 */
async function mutateSnapshot(fx, templateId, mutate) {
  await withDb(async (db) => {
    const { rows } = await db.query(
      'SELECT snapshot FROM space_templates WHERE tenant_id = $1 AND id = $2',
      [tenantOf(fx), templateId]);
    assert.ok(rows[0], 'template row must exist');
    const snapshot = rows[0].snapshot;
    mutate(snapshot);
    await db.query(
      'UPDATE space_templates SET snapshot = $3::jsonb WHERE tenant_id = $1 AND id = $2',
      [tenantOf(fx), templateId, JSON.stringify(snapshot)]);
  });
}

async function instantiate(fx, templateId) {
  return expectRequest(201, `/space-templates/${templateId}/create-space`, {
    method: 'POST', token: fx.tokens.admin, body: { name: `m07-space-${fx.suffix}` },
  });
}

const builtRepairs = (built, fx) => built.apps.find((a) => a.sourceAppId === fx.repairs.app.id);

async function repairsRow(fx, built) {
  const app = builtRepairs(built, fx);
  assert.ok(app, 'repairs app must be built');
  return { app, row: await readVersionRow(tenantOf(fx), app.appId, 1) };
}

async function provenanceEvents(fx, appId) {
  return readAuditEvents(tenantOf(fx), appId, 'app-version.template-source');
}

async function builtEvent(fx, appId) {
  const events = await readAuditEvents(tenantOf(fx), appId, 'app-version.built');
  return events.find((e) => e.details.version === 1);
}

function legacyEntryFor(built, fx) {
  assert.ok(Array.isArray(built.legacyTemplateApps), 'outcome must carry legacyTemplateApps');
  return built.legacyTemplateApps.find((e) => e.sourceAppId === fx.repairs.app.id);
}

const sameSet = (actual, expected) => assert.deepEqual([...actual].sort(), [...expected].sort());

/* ---------------- M07-1：热修前真实格式（三键全缺） ---------------- */
test('M07-1 pre-hotfix snapshot format (no sourceVersion/charts/notifications) builds without TypeError and discloses all three as missing', async () => {
  const fx = await buildHotfixFixture();
  const template = await createTemplate(fx);
  // 基线 1dab381 的 AppStructureSnapshot 形态：无 sourceVersion/charts/notifications。
  await mutateSnapshot(fx, template.id, (snapshot) => {
    for (const app of snapshot.apps) {
      delete app.sourceVersion; delete app.charts; delete app.notifications;
    }
  });
  const built = await instantiate(fx, template.id);
  const { app, row } = await repairsRow(fx, built);
  // 缺失组件按空形态安全建图，不抛 TypeError、不要求删旧模板重建。
  assert.deepEqual(row.chart_configuration, { charts: [] });
  assert.deepEqual(row.notification_rules, []);
  // 缺失披露：三项逐项登记，分类 legacy-unverifiable，不得冒充明确空值。
  const entry = legacyEntryFor(built, fx);
  assert.ok(entry, 'legacy disclosure entry for repairs must exist');
  sameSet(entry.missingComponents, ['chartConfiguration', 'notificationRules', 'sourceVersion']);
  assert.equal(entry.sourceVersionUnknown, true);
  const events = await provenanceEvents(fx, app.appId);
  assert.equal(events.length, 1, 'exactly one template-source birth disclosure');
  assert.equal(events[0].details.classification, 'legacy-unverifiable');
  assert.equal(events[0].details.source, 'legacy-template-snapshot');
  sameSet(events[0].details.missingComponents, ['chartConfiguration', 'notificationRules', 'sourceVersion']);
  assert.equal(events[0].details.baselineVersion, null, 'unknown source version recorded as null, never fabricated');
  // 出生 manifest 不得携带编造的 baseline。
  const born = await builtEvent(fx, app.appId);
  assert.ok(born, 'built event exists');
  assert.equal(born.details.baseline, undefined, 'no baseline may be fabricated for an unknown source version');
  // 实例化审计同样披露 legacy 来源。
  const instantiateEvents = await withDb(async (db) => (await db.query(
    `SELECT detail FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'space-template.instantiate' ORDER BY created_at DESC`,
    [tenantOf(fx)])).rows);
  assert.ok(instantiateEvents[0], 'instantiate audit event exists');
  assert.equal(instantiateEvents[0].detail.templateSource, 'legacy-template-snapshot');
  assert.equal(instantiateEvents[0].detail.classification, 'legacy-unverifiable');
});

/* ---------------- M07-2：仅缺 charts ---------------- */
test('M07-2 snapshot missing only charts: charts built empty and disclosed, notifications still carried', async () => {
  const fx = await buildHotfixFixture();
  const template = await createTemplate(fx);
  await mutateSnapshot(fx, template.id, (snapshot) => {
    for (const app of snapshot.apps) delete app.charts;
  });
  const built = await instantiate(fx, template.id);
  const { app, row } = await repairsRow(fx, built);
  assert.deepEqual(row.chart_configuration, { charts: [] });
  assert.equal(row.notification_rules.length, 2, 'notifications present in source must still be carried');
  for (const rule of row.notification_rules) assert.equal(rule.enabled, false);
  const entry = legacyEntryFor(built, fx);
  assert.ok(entry);
  assert.deepEqual(entry.missingComponents, ['chartConfiguration']);
  assert.equal(entry.sourceVersionUnknown, false);
  const events = await provenanceEvents(fx, app.appId);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].details.missingComponents, ['chartConfiguration']);
  assert.equal(events[0].details.baselineVersion, fx.publishedVersion, 'known source version is recorded as-is');
  const born = await builtEvent(fx, app.appId);
  assert.equal(born.details.baseline.version, fx.publishedVersion, 'baseline keeps the real source version');
});

/* ---------------- M07-3：仅缺 notifications ---------------- */
test('M07-3 snapshot missing only notifications: notifications built empty and disclosed, charts still carried', async () => {
  const fx = await buildHotfixFixture();
  const template = await createTemplate(fx);
  await mutateSnapshot(fx, template.id, (snapshot) => {
    for (const app of snapshot.apps) delete app.notifications;
  });
  const built = await instantiate(fx, template.id);
  const { app, row } = await repairsRow(fx, built);
  assert.deepEqual(row.notification_rules, []);
  assert.equal(row.chart_configuration.charts.length, 2, 'charts present in source must still be carried');
  const entry = legacyEntryFor(built, fx);
  assert.ok(entry);
  assert.deepEqual(entry.missingComponents, ['notificationRules']);
  assert.equal(entry.sourceVersionUnknown, false);
  const events = await provenanceEvents(fx, app.appId);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].details.missingComponents, ['notificationRules']);
  assert.equal(events[0].details.classification, 'legacy-unverifiable');
});

/* ---------------- M07-4：仅缺 sourceVersion ---------------- */
test('M07-4 snapshot missing only sourceVersion: build completes, baseline unknown and undisguised', async () => {
  const fx = await buildHotfixFixture();
  const template = await createTemplate(fx);
  await mutateSnapshot(fx, template.id, (snapshot) => {
    for (const app of snapshot.apps) delete app.sourceVersion;
  });
  const built = await instantiate(fx, template.id);
  const { app, row } = await repairsRow(fx, built);
  assert.equal(row.chart_configuration.charts.length, 2);
  assert.equal(row.notification_rules.length, 2);
  const entry = legacyEntryFor(built, fx);
  assert.ok(entry);
  assert.deepEqual(entry.missingComponents, ['sourceVersion']);
  assert.equal(entry.sourceVersionUnknown, true);
  const events = await provenanceEvents(fx, app.appId);
  assert.equal(events.length, 1);
  assert.equal(events[0].details.baselineVersion, null);
  assert.equal(events[0].details.sourceVersionUnknown, true);
  const born = await builtEvent(fx, app.appId);
  assert.equal(born.details.baseline, undefined, 'no fabricated baseline version');
});

/* ---------------- M07-5：新格式明确空值（键存在） ---------------- */
test('M07-5 explicit empty charts and notifications are read as explicit empty, never marked missing', async () => {
  const fx = await buildHotfixFixture();
  const template = await createTemplate(fx);
  await mutateSnapshot(fx, template.id, (snapshot) => {
    for (const app of snapshot.apps) {
      app.charts = { charts: [] };
      app.notifications = [];
    }
  });
  const built = await instantiate(fx, template.id);
  const { app, row } = await repairsRow(fx, built);
  assert.deepEqual(row.chart_configuration, { charts: [] });
  assert.deepEqual(row.notification_rules, []);
  assert.deepEqual(built.legacyTemplateApps, [], 'explicit empty values must not be disclosed as missing');
  const events = await provenanceEvents(fx, app.appId);
  assert.equal(events.length, 0, 'no legacy provenance event for a fully recorded snapshot');
  const born = await builtEvent(fx, app.appId);
  assert.equal(born.details.baseline.version, fx.publishedVersion);
});

/* ---------------- M07-6：新格式完整携带 ---------------- */
test('M07-6 complete new-format snapshot carries charts, notifications and workflow references remapped, with no legacy disclosure', async () => {
  const fx = await buildHotfixFixture();
  const template = await createTemplate(fx);
  const built = await instantiate(fx, template.id);
  const { app, row } = await repairsRow(fx, built);
  assert.equal(row.chart_configuration.charts.length, 2, 'both charts carried');
  for (const chart of row.chart_configuration.charts) {
    assert.equal(chart.schedule?.enabled ?? false, false, 'chart schedules carried disabled');
    assert.equal(chart.createdBy, fx.identities.admin.userId, 'chart creator rebased to the operator');
    assert.notEqual(chart.id, fx.repairs.charts.byKind.id, 'chart ids regenerated');
  }
  assert.equal(row.notification_rules.length, 2, 'both notification rules carried');
  for (const rule of row.notification_rules) assert.equal(rule.enabled, false, 'rules carried disabled');
  // 工作流引用重绑：workflow-action 规则的 actionId 必须指向新建工作流的动作，
  // 而不是源应用的动作 id。
  const wfRule = row.notification_rules.find((r) => r.trigger === 'workflow-action');
  assert.ok(wfRule, 'workflow-action rule carried');
  assert.notEqual(wfRule.actionId, fx.repairs.workflow.actComplete.id, 'action id must be remapped');
  const actionIds = await withDb(async (db) => (await db.query(
    'SELECT id FROM workflow_actions WHERE tenant_id = $1 AND app_id = $2',
    [tenantOf(fx), app.appId])).rows.map((r) => r.id));
  assert.ok(actionIds.includes(wfRule.actionId), 'remapped actionId must exist in the built workflow graph');
  assert.deepEqual(built.legacyTemplateApps, [], 'complete snapshot produces no legacy disclosure');
  const events = await provenanceEvents(fx, app.appId);
  assert.equal(events.length, 0);
  const born = await builtEvent(fx, app.appId);
  assert.equal(born.details.baseline.version, fx.publishedVersion);
  assert.equal(born.details.baseline.appId, fx.repairs.app.id);
});

/* ---------------- M07-7（R2-A）：charts 记录为 null —— 存在但无效 ---------------- */
test('M07-7 (R2-A) charts recorded as null: disclosed as INVALID, never as missing or explicit empty', async () => {
  const fx = await buildHotfixFixture();
  const template = await createTemplate(fx);
  await mutateSnapshot(fx, template.id, (snapshot) => {
    for (const app of snapshot.apps) app.charts = null;
  });
  const built = await instantiate(fx, template.id);
  const { app, row } = await repairsRow(fx, built);
  assert.deepEqual(row.chart_configuration, { charts: [] }, 'invalid charts still build with the safe empty shape');
  assert.equal(row.notification_rules.length, 2, 'valid notifications are still carried');
  const entry = legacyEntryFor(built, fx);
  assert.ok(entry, 'disclosure entry must exist for an invalid component');
  sameSet(entry.invalidComponents, ['chartConfiguration']);
  assert.deepEqual(entry.missingComponents, [], 'a recorded-but-invalid component is NOT missing');
  const events = await provenanceEvents(fx, app.appId);
  assert.equal(events.length, 1);
  sameSet(events[0].details.invalidComponents, ['chartConfiguration']);
  assert.deepEqual(events[0].details.missingComponents, []);
  assert.equal(events[0].details.classification, 'legacy-unverifiable');
});

/* ---------------- M07-8（R2-A）：notifications 记录为非数组 —— 存在但无效 ---------------- */
test('M07-8 (R2-A) notifications recorded as a non-array: disclosed as INVALID, never as missing', async () => {
  const fx = await buildHotfixFixture();
  const template = await createTemplate(fx);
  await mutateSnapshot(fx, template.id, (snapshot) => {
    for (const app of snapshot.apps) app.notifications = { rules: [] };
  });
  const built = await instantiate(fx, template.id);
  const { app, row } = await repairsRow(fx, built);
  assert.deepEqual(row.notification_rules, [], 'invalid notifications still build with the safe empty shape');
  assert.equal(row.chart_configuration.charts.length, 2, 'valid charts are still carried');
  const entry = legacyEntryFor(built, fx);
  assert.ok(entry);
  sameSet(entry.invalidComponents, ['notificationRules']);
  assert.deepEqual(entry.missingComponents, []);
  const events = await provenanceEvents(fx, app.appId);
  assert.equal(events.length, 1);
  sameSet(events[0].details.invalidComponents, ['notificationRules']);
  assert.deepEqual(events[0].details.missingComponents, []);
});

/* ---------------- M07-9（R2-A）：charts.charts 非数组 —— 存在但无效 ---------------- */
test('M07-9 (R2-A) charts recorded with a non-array charts member: disclosed as INVALID', async () => {
  const fx = await buildHotfixFixture();
  const template = await createTemplate(fx);
  await mutateSnapshot(fx, template.id, (snapshot) => {
    for (const app of snapshot.apps) app.charts = { charts: 'corrupted' };
  });
  const built = await instantiate(fx, template.id);
  const { app, row } = await repairsRow(fx, built);
  assert.deepEqual(row.chart_configuration, { charts: [] });
  const entry = legacyEntryFor(built, fx);
  assert.ok(entry);
  sameSet(entry.invalidComponents, ['chartConfiguration']);
  assert.deepEqual(entry.missingComponents, []);
  const events = await provenanceEvents(fx, app.appId);
  assert.equal(events.length, 1);
  sameSet(events[0].details.invalidComponents, ['chartConfiguration']);
});

/* ---------------- M07-10（R2-A）：sourceVersion = 0 —— 非法版本号 ---------------- */
test('M07-10 (R2-A) sourceVersion recorded as 0: unknown + INVALID, no fabricated baseline', async () => {
  const fx = await buildHotfixFixture();
  const template = await createTemplate(fx);
  await mutateSnapshot(fx, template.id, (snapshot) => {
    for (const app of snapshot.apps) app.sourceVersion = 0;
  });
  const built = await instantiate(fx, template.id);
  const { app, row } = await repairsRow(fx, built);
  assert.equal(row.chart_configuration.charts.length, 2, 'valid components are still carried');
  const entry = legacyEntryFor(built, fx);
  assert.ok(entry);
  assert.equal(entry.sourceVersionUnknown, true, 'an illegal version number is unknown, never a baseline');
  sameSet(entry.invalidComponents, ['sourceVersion']);
  assert.deepEqual(entry.missingComponents, [], 'a recorded-but-invalid version is NOT missing');
  const events = await provenanceEvents(fx, app.appId);
  assert.equal(events.length, 1);
  assert.equal(events[0].details.baselineVersion, null);
  assert.equal(events[0].details.sourceVersionUnknown, true);
  const born = await builtEvent(fx, app.appId);
  assert.equal(born.details.baseline, undefined, 'no baseline may be fabricated from an illegal source version');
});

/* ---------------- M07-11（R2-A）：sourceVersion = 2.5 —— 非法版本号（小数） ---------------- */
test('M07-11 (R2-A) sourceVersion recorded as a fraction: unknown + INVALID, no fabricated baseline', async () => {
  const fx = await buildHotfixFixture();
  const template = await createTemplate(fx);
  await mutateSnapshot(fx, template.id, (snapshot) => {
    for (const app of snapshot.apps) app.sourceVersion = 2.5;
  });
  const built = await instantiate(fx, template.id);
  const { app } = await repairsRow(fx, built);
  const entry = legacyEntryFor(built, fx);
  assert.ok(entry);
  assert.equal(entry.sourceVersionUnknown, true);
  sameSet(entry.invalidComponents, ['sourceVersion']);
  assert.deepEqual(entry.missingComponents, []);
  const born = await builtEvent(fx, app.appId);
  assert.equal(born.details.baseline, undefined, 'a fractional source version must not become a baseline');
});
