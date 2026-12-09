'use strict';
/**
 * hotfix-tclr-tconc.test.cjs — T-CLR 清空授权反例 + T-CONC 并发交错（轨道③）
 *
 * 设计出处：
 *  - T-CLR-1/2：HOTFIX-DESIGN.md §6.5（Dot 指定两条，必测）；判定原理 §6.1/§6.3、校验 §5 规则 2
 *  - T-CONC-1/2：HOTFIX-DESIGN.md §8.1（行锁罩住被校验行；保存端点撞已发布行）
 *  - T-CONC-3：HOTFIX-DESIGN.md §8.2（回退期间基线被替换）；锁顺序 §8.1/W5/W6（租户锁→行锁）
 *
 * 【触达方式登记】
 *  - 「模拟构建器漏写」按设计 §12 路 1d 的测试手段实现：直写 DB 把草稿行某组件改成
 *    空值（tamperDraftComponent）。这是构建外路径改写，正是 §5 规则 2 要拦的形态。
 *  - T-CLR-1 的「弃稿」：基线 1dab381 无 discard 端点，测试层以 DB 直接关闭草稿指针
 *    模拟弃稿（closeDraftRaw），并在用例内注明；主轨若提供 discard 端点，此处改走 API。
 *  - T-CONC 的交错用两个独立 pg 会话（双连接）＋未 await 的 API fetch 构造，
 *    不依赖 API 内部测试钩子；publish 内部「校验后挂起」点测试层不可达，
 *    改以「外部会话持草稿行锁时 publish 不得完成」等价验证锁纪律——
 *    基线 publish 不取草稿行锁，本用例在基线代码上即应失败、热修后通过。
 */
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { Client } = require('pg');
const { expectRequest, request } = require('./support.cjs');
const {
  buildHotfixFixture, componentHashes, readVersionRow, readAppRow, readAuditEvents, withDb,
} = require('./hotfix-fixture.cjs');

const apiUrl = process.env.TEST_API_URL ?? 'http://api:3000';

/* ---------------- 测试层 DB 手段（文件头已登记） ---------------- */
async function tamperDraftComponent(tenantId, appId, version, column, value) {
  await withDb((db) => db.query(
    `UPDATE app_versions SET ${column} = $4::jsonb WHERE tenant_id = $1 AND app_id = $2 AND version = $3`,
    [tenantId, appId, version, JSON.stringify(value)]));
}
async function closeDraftRaw(tenantId, appId) {
  await withDb((db) => db.query(
    'UPDATE apps SET draft_schema_version = NULL, draft_status = NULL WHERE tenant_id = $1 AND id = $2',
    [tenantId, appId]));
}
async function draftVersionOf(tenantId, appId) {
  const app = await readAppRow(tenantId, appId);
  return app.draft_schema_version;
}
async function openDraftByAclEdit(fx) {
  // 任一组件保存都会 beginDraft；用 ACL 保存开草稿（与路 1a 同法）
  const { admin } = fx.identities;
  const me = { kind: 'user', id: admin.userId };
  await expectRequest(200, `/apps/${fx.repairs.app.id}/draft/acl`, {
    method: 'PUT', token: fx.tokens.admin,
    body: { app: [{ action: 'manage', subject: me }], record: [], field: [] },
  });
  return draftVersionOf(fx.identities.admin.tenantId, fx.repairs.app.id);
}
async function deleteAllCharts(fx) {
  const draft = await expectRequest(200, `/apps/${fx.repairs.app.id}/draft/charts`, { token: fx.tokens.admin });
  for (const chart of draft.charts ?? draft) {
    await expectRequest(200, `/apps/${fx.repairs.app.id}/draft/charts/${chart.id}`,
      { method: 'DELETE', token: fx.tokens.admin });
  }
}
async function publishRaw(fx) {
  return request(`/apps/${fx.repairs.app.id}/publish`, { method: 'POST', token: fx.tokens.admin, body: {} });
}

/* ================= T-CLR-1：旧草稿清空事件不得放行新草稿（§6.5） ================= */
test('T-CLR-1 a clear recorded in an old draft must not authorise a leaked empty chart in a new draft', async () => {
  const fx = await buildHotfixFixture();
  const tenantId = fx.identities.admin.tenantId;
  const appId = fx.repairs.app.id;
  // 草稿 A：经图表端点删光 2 图（合法 set 事件，键 draftVersion=A）
  const draftA = await openDraftByAclEdit(fx);
  await deleteAllCharts(fx);
  const setsA = (await readAuditEvents(tenantId, appId, 'app-config.set'))
    .filter((e) => Number(e.details.draftVersion) === draftA && e.details.component === 'chartConfiguration');
  assert.ok(setsA.length >= 1, 'precondition (post-hotfix): clearing charts in draft A records app-config.set');
  // 弃稿 A（无 discard 端点 → DB 模拟，见文件头），已发布行仍含 2 图
  await closeDraftRaw(tenantId, appId);
  const published = await readAppRow(tenantId, appId);
  const baseRow = await readVersionRow(tenantId, appId, published.published_schema_version);
  assert.equal(baseRow.chart_configuration.charts.length, 2, 'baseline still carries 2 charts');
  // 新草稿 B：无任何图表编辑；模拟构建器漏写 → 草稿行图表被改为空
  const draftB = await openDraftByAclEdit(fx);
  assert.notEqual(draftB, draftA);
  await tamperDraftComponent(tenantId, appId, draftB, 'chart_configuration', { charts: [] });
  const result = await publishRaw(fx);
  assert.equal(result.status, 409,
    'publish must be rejected: the only clear event belongs to draft A, not draft B (§6.5 T-CLR-1)');
  assert.match(JSON.stringify(result.body), /chartConfiguration|Snapshot completeness check failed/);
  const after = await readAppRow(tenantId, appId);
  assert.equal(after.published_schema_version, published.published_schema_version, 'pointer must not move');
  assert.equal(after.draft_schema_version, draftB, 'draft must stay open');
});

/* ================= T-CLR-2：先清空再填回，构建器后漏列（§6.5） ================= */
test('T-CLR-2 clear-then-refill: a later leak to empty is rejected; keeping the refilled chart publishes', async () => {
  const fx = await buildHotfixFixture();
  const tenantId = fx.identities.admin.tenantId;
  const appId = fx.repairs.app.id;
  const { kind } = fx.repairs.fields;
  const draft = await openDraftByAclEdit(fx);
  // rev1：清空全部图表；rev2：加回 1 张图
  await deleteAllCharts(fx);
  const refilled = await expectRequest(201, `/apps/${appId}/draft/charts`, {
    method: 'POST', token: fx.tokens.admin,
    body: { name: '戻し図', type: 'bar', groupBy: [{ fieldId: kind.fieldId }], measures: [{ kind: 'count' }] },
  });
  assert.equal(refilled.charts.length, 1);
  const sets = (await readAuditEvents(tenantId, appId, 'app-config.set'))
    .filter((e) => Number(e.details.draftVersion) === draft && e.details.component === 'chartConfiguration');
  assert.ok(sets.length >= 2, 'precondition (post-hotfix): clear and refill each record a revision');
  const revisions = sets.map((e) => Number(e.details.revision));
  assert.deepEqual(revisions, [...revisions].sort((a, b) => a - b), 'revisions must be monotonic');
  // 模拟构建器在 rev2 之后漏列：待验行图表被改为空 → 必须拒绝
  await tamperDraftComponent(tenantId, appId, draft, 'chart_configuration', { charts: [] });
  const rejected = await publishRaw(fx);
  assert.equal(rejected.status, 409,
    'final value (empty) != last recorded edit (1 chart) — publish must be rejected (§6.5 T-CLR-2)');
  // 正向对照：把待验行恢复为记录链的最终值（1 张图）→ 发布成功
  await tamperDraftComponent(tenantId, appId, draft, 'chart_configuration',
    { charts: refilled.charts });
  const accepted = await publishRaw(fx);
  assert.equal(accepted.status, 201, 'positive control: keeping the refilled chart must publish');
  const row = await readVersionRow(tenantId, appId, accepted.body.publishedSchemaVersion);
  assert.equal(row.chart_configuration.charts.length, 1);
});

/* ---------------- 并发工具：独立 pg 会话 + 未 await 的 fetch ---------------- */
async function connectSession() {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  return client;
}
function fireApi(token, path, body) {
  let settled = false;
  const promise = fetch(new URL(path, apiUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-forwarded-for': '127.0.0.1' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60000),
  }).then(async (res) => { settled = true; return { status: res.status, body: await res.json().catch(() => null) }; },
    (error) => { settled = true; throw error; });
  return { promise, isSettled: () => settled };
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ================= T-CONC-1：校验后并发改同草稿（§8.1） ================= */
test('T-CONC-1 publish cannot complete while the draft row is locked; published hashes equal the locked draft hashes', async () => {
  const fx = await buildHotfixFixture();
  const tenantId = fx.identities.admin.tenantId;
  const appId = fx.repairs.app.id;
  const draft = await openDraftByAclEdit(fx);
  const draftRow = await readVersionRow(tenantId, appId, draft);
  const lockedHashes = componentHashes(draftRow);
  // 会话 A：独立事务持草稿行锁（模拟 publish 已取行锁、校验进行中）
  const a = await connectSession();
  try {
    await a.query('BEGIN');
    await a.query('SELECT version FROM app_versions WHERE tenant_id = $1 AND app_id = $2 AND version = $3 FOR UPDATE',
      [tenantId, appId, draft]);
    // 会话 B（API publish）必须被行锁挡住，不得在此期间完成
    const pub = fireApi(fx.tokens.admin, `/apps/${appId}/publish`, {});
    await sleep(2000);
    assert.equal(pub.isSettled(), false,
      'publish must block on the draft row lock — completing here means unvalidated content can go live (§8.1)');
    await a.query('COMMIT');
    const result = await pub.promise;
    assert.equal(result.status, 201);
    const publishedRow = await readVersionRow(tenantId, appId, result.body.publishedSchemaVersion);
    assert.deepEqual(componentHashes(publishedRow), lockedHashes,
      'published content hashes must equal the hashes of the row that was locked for validation');
  } finally { await a.end(); }
});

test('T-CONC-1 variant: a component save blocked by the row lock lands only after release, never inside the locked draft', async () => {
  const fx = await buildHotfixFixture();
  const tenantId = fx.identities.admin.tenantId;
  const appId = fx.repairs.app.id;
  const draft = await openDraftByAclEdit(fx);
  const a = await connectSession();
  try {
    await a.query('BEGIN');
    await a.query('SELECT version FROM app_versions WHERE tenant_id = $1 AND app_id = $2 AND version = $3 FOR UPDATE',
      [tenantId, appId, draft]);
    const save = fireApi(fx.tokens.admin, `/apps/${appId}/draft/charts`, {
      name: '並行図', type: 'bar',
      groupBy: [{ fieldId: fx.repairs.fields.kind.fieldId }], measures: [{ kind: 'count' }],
    });
    await sleep(2000);
    assert.equal(save.isSettled(), false, 'component save must block on the draft row lock (W5)');
    await a.query('COMMIT');
    const result = await save.promise;
    assert.equal(result.status, 201);
  } finally { await a.end(); }
});

/* ================= T-CONC-2：保存端点撞已发布行（§8.1） ================= */
test('T-CONC-2 a save that resolved the draft before publish reopens on the new baseline; the published row is untouched', async () => {
  const fx = await buildHotfixFixture();
  const tenantId = fx.identities.admin.tenantId;
  const appId = fx.repairs.app.id;
  const draft = await openDraftByAclEdit(fx);
  // B 先解析到草稿 draft（GET /draft），A 随后完成 publish
  const resolved = await expectRequest(200, `/apps/${appId}/draft`, { token: fx.tokens.admin });
  assert.equal(resolved.version, draft);
  const published = await publishRaw(fx);
  assert.equal(published.status, 201);
  const publishedRowBefore = await readVersionRow(tenantId, appId, published.body.publishedSchemaVersion);
  // B 的保存到达时该行已发布：必须中止对已发布行的写入、改在新基线重开草稿
  await expectRequest(201, `/apps/${appId}/draft/charts`, {
    method: 'POST', token: fx.tokens.admin,
    body: { name: '競合後図', type: 'bar', groupBy: [{ fieldId: fx.repairs.fields.kind.fieldId }], measures: [{ kind: 'count' }] },
  });
  const appAfter = await readAppRow(tenantId, appId);
  assert.equal(appAfter.draft_schema_version, published.body.publishedSchemaVersion + 1,
    'the save must land in a fresh draft on the new baseline');
  const publishedRowAfter = await readVersionRow(tenantId, appId, published.body.publishedSchemaVersion);
  assert.deepEqual(publishedRowAfter, publishedRowBefore, 'the published row must not change by one byte');
});

/* ================= T-CONC-3：回退期间基线被替换（§8.2） ================= */
test('T-CONC-3 rollback blocks on the tenant lock and then builds from the re-read current row, never a stale read', async () => {
  const fx = await buildHotfixFixture();
  const tenantId = fx.identities.admin.tenantId;
  const appId = fx.repairs.app.id;
  const token = fx.tokens.admin;
  // 布局 A（v2）→ 布局 B（v3）：回退目标 = v2，当前 = v3
  const layoutA = [{ id: randomUUID(), cells: [{ fieldId: fx.repairs.fields.title.fieldId, width: 12 }] }];
  await expectRequest(200, `/apps/${appId}/draft/layout`, { method: 'PUT', token, body: layoutA });
  await publishRaw(fx);
  const layoutB = [{ id: randomUUID(), cells: [{ fieldId: fx.repairs.fields.kind.fieldId, width: 12 }] }];
  await expectRequest(200, `/apps/${appId}/draft/layout`, { method: 'PUT', token, body: layoutB });
  const v3 = await publishRaw(fx);
  assert.equal(v3.status, 201);
  const currentBefore = await readVersionRow(tenantId, appId, v3.body.publishedSchemaVersion);
  const targetBefore = await readVersionRow(tenantId, appId, v3.body.publishedSchemaVersion - 1);
  // 会话 A 持租户行锁（lockSchemaChanges 的同一把锁）：回退必须阻塞（基线代码不取此锁 → 不阻塞 → 失败，属预期）
  const a = await connectSession();
  try {
    await a.query('BEGIN');
    await a.query('SELECT id FROM tenants WHERE id = $1 FOR UPDATE', [tenantId]);
    // M-04 对齐：回退调用补齐绑定（当前 = v3、谱系目标 = v3 的上一发布版）
    const rb = fireApi(token, `/apps/${appId}/rollback-display`, {
      expectedCurrentVersion: v3.body.publishedSchemaVersion,
      expectedTargetVersion: v3.body.publishedSchemaVersion - 1,
    });
    await sleep(2000);
    assert.equal(rb.isSettled(), false,
      'rollback must take lockSchemaChanges and block on the tenant lock (§8.2 step 1)');
    await a.query('COMMIT');
    const result = await rb.promise;
    assert.equal(result.status, 201);
    // 锁内重读口径：新行显示组件 = 目标 v2、其余组件 = 执行时当前 v3
    const newRow = await readVersionRow(tenantId, appId, result.body.publishedSchemaVersion);
    const newHashes = componentHashes(newRow);
    const curHashes = componentHashes(currentBefore);
    const tgtHashes = componentHashes(targetBefore);
    for (const c of ['formLayout', 'viewConfiguration', 'chartConfiguration', 'categoryConfiguration', 'notificationRules']) {
      assert.equal(newHashes[c], tgtHashes[c], `${c} must come from the target version`);
    }
    for (const c of ['fieldEdits', 'aclConfiguration', 'actions']) {
      assert.equal(newHashes[c], curHashes[c], `${c} must come from the re-read current version`);
    }
  } finally { await a.end(); }
});
