'use strict';
/**
 * hotfix-m06-template-silence.test.cjs — M-06 模板建图期零通知/零外部动作（R2 轨 C 重建）
 *
 * 规格正本：hotfix-evidence/r2/track-C-M06.md §3（夹具前提、断言清单逐字照办）。
 * 计数守卫裁决依据：fixture 空间仅 2 个可模板化应用，external 空间外，见 track-C-M06.md §3 记述更正。
 * 原测试随轨 C 临时 worktree 拆除丢失，本文件按证据文档规格如实重建：
 *
 *  - 夹具前提（buildHotfixFixture 源 repairs）：通知规则含启用项、图表含启用
 *    schedule、记录动作 ≥1（含包外目标）、工作流已启用——逐项断言成立后才建模板。
 *  - 走完整成功的 createSpace（事务提交，非回滚证明）：模板创建 → 实例化。
 *  - 断言新建全部应用（恰 2 个 appId——夹具空间仅 customers/repairs 2 个可模板化应用）在 notifications、outbox、
 *    automation_webhook_deliveries、automation_webhook_attempts、automation_runs、
 *    automation_run_actions、workflow_events、record_events 八张副作用表中每表
 *    零行——在 createSpace 全程（含阶段二 publish/enable）结束后读回。
 *  - 携带语义断言：新建 repairs 版本 1 行 notification_rules 全部 enabled=false；
 *    图表 schedule 全部停用。
 *  - 阶段二单独记录：新建 repairs 工作流经正规 publish/enable 后 enabled=true、
 *    workflowNotes 为空——按 Dot -11 认可口径单独登记，不算外发违规。
 */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { expectRequest } = require('./support.cjs');
const {
  buildHotfixFixture, readVersionRow, withDb,
} = require('./hotfix-fixture.cjs');

const tenantOf = (fx) => fx.identities.admin.tenantId;

const SIDE_EFFECT_TABLES = [
  'notifications',
  'outbox',
  'automation_webhook_deliveries',
  'automation_webhook_attempts',
  'automation_runs',
  'automation_run_actions',
  'workflow_events',
  'record_events',
];

test('M-06 template instantiation: zero notifications / outbox / webhook / action-execution rows for built apps, rules carried disabled', async () => {
  const fx = await buildHotfixFixture();
  const tenantId = tenantOf(fx);

  /* ---- 夹具前提（源 repairs，逐项断言成立后才建模板） ---- */
  const srcRow = await readVersionRow(tenantId, fx.repairs.app.id, fx.publishedVersion);
  assert.ok(srcRow, 'source repairs published version row must exist');
  assert.ok(
    Array.isArray(srcRow.notification_rules)
      && srcRow.notification_rules.some((rule) => rule.enabled === true),
    'fixture premise: source repairs notification rules must include an enabled rule');
  assert.ok(
    srcRow.chart_configuration.charts.some((chart) => chart.schedule?.enabled === true),
    'fixture premise: source repairs charts must include an enabled schedule');
  assert.ok(
    Array.isArray(srcRow.actions) && srcRow.actions.length >= 1,
    'fixture premise: source repairs must carry at least one record action');
  assert.ok(
    srcRow.actions.some((action) => action.targetAppId === fx.external.app.id),
    'fixture premise: source repairs record actions must include one targeting an app outside the space');
  const srcWorkflow = await expectRequest(200, `/apps/${fx.repairs.app.id}/workflow`, {
    token: fx.tokens.admin,
  });
  assert.equal(srcWorkflow.enabled, true, 'fixture premise: source repairs workflow must be enabled');

  /* ---- 模板创建 → createSpace 完整成功（事务提交，非回滚） ---- */
  const created = await expectRequest(201, '/space-templates', {
    method: 'POST', token: fx.tokens.admin,
    body: { spaceId: fx.space.id, name: `m06-template-${fx.suffix}` },
  });
  const built = await expectRequest(201, `/space-templates/${created.template.id}/create-space`, {
    method: 'POST', token: fx.tokens.admin, body: { name: `m06-space-${fx.suffix}` },
  });

  const builtAppIds = built.apps.map((app) => app.appId);
  // 精确计数守卫（统筹裁决）：新建应用恰为夹具空间内两应用；external 在空间外不建
  // （按设计 §10/W10 以 spaceId=null 建作包外动作目标，不可能被模板建出）。
  assert.equal(
    builtAppIds.length, 2,
    `createSpace must build exactly the 2 in-space apps, got ${builtAppIds.length}: ${JSON.stringify(built.apps)}`);
  assert.ok(
    built.apps.some((app) => app.code.includes('hf-customers')),
    `built apps must include the customers app (code hf-customers-*), got ${JSON.stringify(built.apps)}`);
  assert.ok(
    built.apps.some((app) => app.code.includes('hf-repairs')),
    `built apps must include the repairs app (code hf-repairs-*), got ${JSON.stringify(built.apps)}`);

  /* ---- 八张副作用表每表零行（createSpace 全程结束后读回） ---- */
  await withDb(async (db) => {
    for (const table of SIDE_EFFECT_TABLES) {
      const { rows } = await db.query(
        `SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1 AND app_id = ANY($2::uuid[])`,
        [tenantId, builtAppIds]);
      assert.equal(rows[0].n, 0, `${table} must have zero rows for the built apps`);
    }
  });

  /* ---- 携带语义：新建 repairs 版本 1 行 ---- */
  const newRepairs = built.apps.find((app) => app.sourceAppId === fx.repairs.app.id);
  assert.ok(newRepairs, 'repairs app must be built');
  const row = await readVersionRow(tenantId, newRepairs.appId, 1);
  assert.ok(row, 'built repairs version 1 row must exist');
  assert.ok(row.notification_rules.length >= 1, 'built repairs must carry notification rules');
  for (const rule of row.notification_rules) {
    assert.equal(rule.enabled, false, 'carried notification rules must all be disabled');
  }
  assert.ok(row.chart_configuration.charts.length >= 1, 'built repairs must carry charts');
  for (const chart of row.chart_configuration.charts) {
    assert.equal(chart.schedule?.enabled ?? false, false, 'carried chart schedules must all be disabled');
  }

  /* ---- 阶段二单独记录：正规 publish/enable 后 enabled=true、workflowNotes 为空 ---- */
  assert.deepEqual(built.workflowNotes, [], 'stage two must complete without workflow notes');
  const wf = await expectRequest(200, `/apps/${newRepairs.appId}/workflow`, {
    token: fx.tokens.admin,
  });
  assert.equal(wf.enabled, true, 'built repairs workflow must be enabled after the legitimate publish/enable stage');
});
