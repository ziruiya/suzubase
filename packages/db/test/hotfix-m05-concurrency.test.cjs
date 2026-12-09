'use strict';
/**
 * hotfix-m05-concurrency.test.cjs — M-05 双事务并发开稿分配实测（R2 轨 C）
 *
 * GPT R1 裁决 M-05 要求：用事务屏障确保两个事务真实重叠走 beginDraft 分配
 * 路径（不许用并发 publish 的旧证据替代），断言：
 *  - 只新增一条草稿版本行、无主键碰撞型 500
 *  - 两事务不覆盖彼此已提交编辑
 *  - 出生事件无重复/错属
 *  - revision 分配无重复无串链
 *  - 保留弃稿条件下仍可正确分配
 *  - 后续发布用正确钉住基线
 *
 * 屏障实现：外部 pg 会话先以 FOR UPDATE 持有 apps 行锁（正是 managedApp
 * 在每个 beginDraft 调用方事务内获取的同一把锁）。两个 API 保存请求
 * （ACL 保存 + 图表新增，走两个不同的 beginDraft 调用方）在锁释放前
 * 都不得完成；释放后它们被 App 行锁串行化：先行者建草稿，后行者在
 * READ COMMITTED 下锁后重读到 draftSchemaVersion，复用同一草稿行。
 */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Client } = require('pg');
const { expectRequest, request } = require('./support.cjs');
const {
  buildHotfixFixture, readVersionRow, readAppRow, readAuditEvents, countVersionRows, withDb,
} = require('./hotfix-fixture.cjs');

const apiUrl = process.env.TEST_API_URL ?? 'http://api:3000';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function connectSession() {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  return client;
}
function fire(token, method, path, body) {
  let settled = false;
  const promise = fetch(new URL(path, apiUrl), {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-forwarded-for': '127.0.0.1' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60000),
  }).then(async (res) => { settled = true; return { status: res.status, body: await res.json().catch(() => null) }; },
    (error) => { settled = true; throw error; });
  return { promise, isSettled: () => settled };
}
async function holdAppLock(tenantId, appId) {
  const session = await connectSession();
  await session.query('BEGIN');
  await session.query('SELECT id FROM apps WHERE tenant_id = $1 AND id = $2 FOR UPDATE', [tenantId, appId]);
  return session;
}
async function closeDraftRaw(tenantId, appId) {
  await withDb((db) => db.query(
    'UPDATE apps SET draft_schema_version = NULL, draft_status = NULL WHERE tenant_id = $1 AND id = $2',
    [tenantId, appId]));
}
function aclBody(fx) {
  const { admin } = fx.identities;
  return { app: [{ action: 'manage', subject: { kind: 'user', id: admin.userId } }], record: [], field: [] };
}
function chartBody(fx, name) {
  return { name, type: 'bar', groupBy: [{ fieldId: fx.repairs.fields.kind.fieldId }], measures: [{ kind: 'count' }] };
}

test('M-05 dual-transaction concurrent beginDraft: one draft row, no collision, no lost edit, unique birth + revision chain, pinned-baseline publish', async () => {
  const fx = await buildHotfixFixture();
  const tenantId = fx.identities.admin.tenantId;
  const appId = fx.repairs.app.id;
  const token = fx.tokens.admin;
  const appBefore = await readAppRow(tenantId, appId);
  const rowsBefore = await countVersionRows(tenantId, appId);
  const baselineRow = await readVersionRow(tenantId, appId, appBefore.published_schema_version);
  const baselineCharts = baselineRow.chart_configuration.charts.length;

  // 屏障：外部会话持 App 行锁，两个不同调用方的保存事务真实重叠等待
  const barrier = await holdAppLock(tenantId, appId);
  try {
    const aclSave = fire(token, 'PUT', `/apps/${appId}/draft/acl`, aclBody(fx));
    const chartSave = fire(token, 'POST', `/apps/${appId}/draft/charts`, chartBody(fx, 'M05並行図'));
    await sleep(2500);
    assert.equal(aclSave.isSettled(), false, 'ACL save must block on the app row lock (managedApp FOR UPDATE)');
    assert.equal(chartSave.isSettled(), false, 'chart save must block on the app row lock (managedApp FOR UPDATE)');
    await barrier.query('COMMIT');
    const [aclResult, chartResult] = await Promise.all([aclSave.promise, chartSave.promise]);
    assert.equal(aclResult.status, 200, `ACL save must succeed, got ${aclResult.status}`);
    assert.equal(chartResult.status, 201, `chart save must succeed (no PK-collision 500), got ${chartResult.status}`);

    // 只新增一条草稿行，两事务落在同一草稿版本
    const rowsAfter = await countVersionRows(tenantId, appId);
    assert.equal(rowsAfter - rowsBefore, 1, 'exactly one new draft version row must be allocated');
    const appAfter = await readAppRow(tenantId, appId);
    const draftVersion = appAfter.draft_schema_version;
    assert.ok(draftVersion !== null && draftVersion > appBefore.published_schema_version);
    assert.equal(chartResult.body.version, draftVersion, 'chart save must report the shared draft version');

    // 两事务的编辑都在同一草稿行里（互不覆盖）
    const draftRow = await readVersionRow(tenantId, appId, draftVersion);
    assert.equal(draftRow.chart_configuration.charts.length, baselineCharts + 1,
      'chart edit from the second transaction must land in the shared draft');
    assert.ok(draftRow.chart_configuration.charts.some((c) => c.name === 'M05並行図'));
    assert.notDeepEqual(draftRow.acl_configuration, baselineRow.acl_configuration,
      'ACL edit from the first transaction must land in the shared draft');

    // 出生事件：built 与 app-draft.begin 各恰一条、归属本草稿、基线钉住正确
    const built = (await readAuditEvents(tenantId, appId, 'app-version.built'))
      .filter((e) => Number(e.details.version) === draftVersion);
    assert.equal(built.length, 1, 'exactly one birth (built) event for the allocated draft');
    assert.equal(Number(built[0].details.baseline.version), appBefore.published_schema_version,
      'birth manifest must pin the published baseline the draft was allocated from');
    const begins = (await readAuditEvents(tenantId, appId, 'app-draft.begin'))
      .filter((e) => Number(e.details.draftVersion) === draftVersion);
    assert.equal(begins.length, 1, 'exactly one app-draft.begin for the allocated draft');

    // revision 链：无重复、无串链（1..n 连续）
    const sets = (await readAuditEvents(tenantId, appId, 'app-config.set'))
      .filter((e) => Number(e.details.draftVersion) === draftVersion);
    const revisions = sets.map((e) => Number(e.details.revision)).sort((a, b) => a - b);
    assert.ok(revisions.length >= 2, 'both component edits must be recorded in the revision chain');
    assert.deepEqual(revisions, revisions.map((_, i) => i + 1),
      'revisions must be a contiguous 1..n chain with no duplicates');

    // 后续发布使用该草稿与钉住基线
    const published = await request(`/apps/${appId}/publish`, { method: 'POST', token, body: {} });
    assert.equal(published.status, 201, `publish of the concurrently opened draft must succeed, got ${published.status}`);
    assert.equal(published.body.publishedSchemaVersion, draftVersion,
      'publish must promote exactly the concurrently allocated draft');
  } finally { await barrier.end(); }
});

test('M-05 abandoned draft retained: concurrent reopening allocates exactly one new row above max, both edits land, publish succeeds', async () => {
  const fx = await buildHotfixFixture();
  const tenantId = fx.identities.admin.tenantId;
  const appId = fx.repairs.app.id;
  const token = fx.tokens.admin;
  // 开一个草稿后弃稿（DB 关闭指针，行保留——与 T-CLR 同法登记）
  await expectRequest(200, `/apps/${appId}/draft/acl`, { method: 'PUT', token, body: aclBody(fx) });
  const abandoned = (await readAppRow(tenantId, appId)).draft_schema_version;
  assert.ok(abandoned !== null);
  await closeDraftRaw(tenantId, appId);
  const rowsBefore = await countVersionRows(tenantId, appId);

  const barrier = await holdAppLock(tenantId, appId);
  try {
    const saveA = fire(token, 'POST', `/apps/${appId}/draft/charts`, chartBody(fx, 'M05再開図A'));
    const saveB = fire(token, 'POST', `/apps/${appId}/draft/charts`, chartBody(fx, 'M05再開図B'));
    await sleep(2500);
    assert.equal(saveA.isSettled(), false);
    assert.equal(saveB.isSettled(), false);
    await barrier.query('COMMIT');
    const [resultA, resultB] = await Promise.all([saveA.promise, saveB.promise]);
    assert.equal(resultA.status, 201, `first reopening save must succeed, got ${resultA.status}`);
    assert.equal(resultB.status, 201, `second reopening save must succeed (no PK-collision 500), got ${resultB.status}`);
    assert.equal(resultA.body.version, resultB.body.version, 'both saves must share the single reallocated draft');
  } finally { await barrier.end(); }

  const rowsAfter = await countVersionRows(tenantId, appId);
  assert.equal(rowsAfter - rowsBefore, 1, 'exactly one new row above the retained abandoned draft');
  const appAfter = await readAppRow(tenantId, appId);
  assert.equal(appAfter.draft_schema_version, abandoned + 1,
    'allocation must be max(existing rows)+1, never reusing the abandoned number');
  const draftRow = await readVersionRow(tenantId, appId, appAfter.draft_schema_version);
  const names = draftRow.chart_configuration.charts.map((c) => c.name);
  assert.ok(names.includes('M05再開図A') && names.includes('M05再開図B'),
    'both concurrent edits must land in the reallocated draft');
  const built = (await readAuditEvents(tenantId, appId, 'app-version.built'))
    .filter((e) => Number(e.details.version) === appAfter.draft_schema_version);
  assert.equal(built.length, 1, 'exactly one birth event for the reallocated draft');
  const published = await request(`/apps/${appId}/publish`, { method: 'POST', token, body: {} });
  assert.equal(published.status, 201);
  assert.equal(published.body.publishedSchemaVersion, appAfter.draft_schema_version);
});
