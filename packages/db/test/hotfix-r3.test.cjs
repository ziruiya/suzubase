'use strict';
/**
 * hotfix-r3.test.cjs — R3 最小返工补测（GPT R2 补件终审残余，范围冻结）：
 *   M-01-R2-A 出生事件 txid 改为数据库盖章后的 A/B 交叉事务伪造负例；
 *   M-01-R2-B canonical JSON 键排序跨层等价（混合 Unicode 键夹具）；
 *   M-03-R2-A 合法入参下无可信谱系的 execute 服务层 409；
 *   M-04-R2-A 回退最终候选图表类型/聚合语义检查（SUM 字段改型反例）。
 * R3 预修（Claude 预审后）：M-04 子表列解析与运行时对齐（M04-R3-C/D）。
 * 构造手法沿 hotfix-l3.test.cjs（API 流程＋DB 直改历史状态＋原生 SQL）。
 */
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { Client } = require('pg');
const { addField, configureRuntime, createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');
const {
  COMPONENTS, canonical, componentHashes: fxComponentHashes,
  readVersionRow, readAuditEvents, readAppRow, countVersionRows, withDb,
} = require('./hotfix-fixture.cjs');

configureRuntime();
const vr = require('../../../apps/api/dist/version-row.js');

/* ============================ 通用工具（同 l3） ============================ */
async function rawTx(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return { error: null, out };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return { error };
  } finally { await client.end(); }
}
async function freshAppRow() {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'r3-raw');
  return { owner, token, app };
}
function sampleComponents() {
  return {
    aclConfiguration: { app: [], record: [], field: [] },
    fieldEdits: {},
    formLayout: [],
    viewConfiguration: { views: [], defaultId: null },
    chartConfiguration: { charts: [{ id: randomUUID(), name: '図', type: 'bar', groupBy: [], measures: [{ kind: 'count' }] }] },
    categoryConfiguration: { enabled: false, nodes: [] },
    notificationRules: [],
    actions: [],
  };
}
function hashesOf(values) {
  return Object.fromEntries(COMPONENTS.map(({ component }) => [component, vr.componentHash(values[component])]));
}
async function insertBirth(client, { tenantId, appId, actorId, version, hashes, birthTxid }) {
  const details = { version, kind: 'draft', componentHashes: hashes, migrationReport: { state: 'none' } };
  if (birthTxid !== undefined) details.birthTxid = birthTxid;
  await client.query(
    `INSERT INTO space_audit_events (tenant_id, id, space_id, app_id, actor_id, action, details)
     VALUES ($1, $2, NULL, $3, $4, 'app-version.built', $5::jsonb)`,
    [tenantId, randomUUID(), appId, actorId, JSON.stringify(details)]);
}
async function insertRow(client, { tenantId, appId, version, values }) {
  const params = [tenantId, appId, version, ...COMPONENTS.map(({ component }) => JSON.stringify(values[component]))];
  await client.query(
    `INSERT INTO app_versions (tenant_id, app_id, version, ${COMPONENTS.map(({ column }) => column).join(', ')})
     VALUES ($1, $2, $3, ${COMPONENTS.map((_, i) => `$${i + 4}::jsonb`).join(', ')})`,
    params);
}
async function preflight(token, appId) {
  return request(`/apps/${appId}/rollback-display/preflight`, { token });
}
async function rollback(token, appId, body) {
  return request(`/apps/${appId}/rollback-display`, { method: 'POST', token, body });
}
async function addView(token, appId, name, fieldId) {
  const body = await expectRequest(201, `/apps/${appId}/draft/views`, {
    method: 'POST', token,
    body: { name, columns: fieldId ? [{ fieldId, width: 200 }] : [], conditions: [] },
  });
  return body.views.at(-1);
}

/* ==================== M-01-R2-A：A/B 交叉事务伪造 ==================== */
test('M01-R3-A a birth event forged with another transaction\'s txid is re-stamped by the DB and cannot certify the victim insert', async () => {
  const { owner, app } = await freshAppRow();
  const values = sampleComponents();
  const hashes = hashesOf(values);
  const version = 981;

  // 事务 B（受害者）：开启并取得自身 txid，保持未提交。
  const clientB = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await clientB.connect();
  await clientB.query('BEGIN');
  const txidB = (await clientB.query('SELECT txid_current()::text AS t')).rows[0].t;

  // 事务 A：写入一条出生事件，JSON 里伪造填入 B 的 txid，并提交。
  const forged = await rawTx((client) => insertBirth(client, {
    tenantId: owner.tenantId, appId: app.id, actorId: owner.userId, version, hashes, birthTxid: txidB,
  }));
  assert.equal(forged.error, null, 'the forged event itself commits (the stamp is what neutralises it)');

  // 落库的事件绝不能携带 B 的 txid：DB 在事件写入时已把 birthTxid 盖章为
  // A 自己的 txid，调用方自报值不被信任。
  const events = await readAuditEvents(owner.tenantId, app.id, 'app-version.built');
  const stored = events.find((e) => e.details.version === version);
  assert.ok(stored, 'forged event is stored');
  assert.notEqual(stored.details.birthTxid, txidB,
    'the database must overwrite the caller-declared birthTxid with the writing transaction\'s own txid');
  assert.match(String(stored.details.birthTxid), /^\d+$/, 'stamped birthTxid is a transaction id');

  // 事务 B 依赖该事件插入版本行：必须被拒，行不落库。
  let bError = null;
  try {
    await insertRow(clientB, { tenantId: owner.tenantId, appId: app.id, version, values });
  } catch (error) { bError = error; }
  assert.ok(bError, 'victim insert relying on a cross-transaction forged event must RAISE');
  assert.match(String(bError.message), /not bound to this transaction/);
  await clientB.query('ROLLBACK').catch(() => {});
  await clientB.end();
  assert.equal(await readVersionRow(owner.tenantId, app.id, version), null, 'no version row may land');

  // 正对照：同事务内写事件＋插行（事件里故意填一个假的自报 txid）必须成功
  // ——盖章把自报值覆盖为真实 txid，守卫比较的是 DB 盖章值。
  const control = await rawTx(async (client) => {
    await insertBirth(client, {
      tenantId: owner.tenantId, appId: app.id, actorId: owner.userId, version: version + 1, hashes, birthTxid: '424242',
    });
    await insertRow(client, { tenantId: owner.tenantId, appId: app.id, version: version + 1, values });
  });
  assert.equal(control.error, null, `same-transaction birth must pass: ${control.error?.message}`);
  const controlEvents = await readAuditEvents(owner.tenantId, app.id, 'app-version.built');
  const controlStored = controlEvents.find((e) => e.details.version === version + 1);
  assert.notEqual(controlStored.details.birthTxid, '424242', 'the stamp overwrites any declared txid');
  assert.ok(await readVersionRow(owner.tenantId, app.id, version + 1), 'control row landed');
});

/* ==================== M-01-R2-B：canonical 键排序跨层夹具 ==================== */
test('M01-R3-B canonical JSON key order is UTF-8 byte order and agrees across TS, SQL and the test fixture on mixed Unicode keys', async () => {
  // 判别性前提：JS 默认（UTF-16 码元）序把星平面键排在 U+E000 之前，
  // UTF-8 字节序相反——本夹具正是为区分两者而设。
  assert.ok('\u{10000}' < '\uE000', 'UTF-16 code-unit order puts the astral key first');
  assert.ok(Buffer.compare(Buffer.from('\uE000', 'utf8'), Buffer.from('\u{10000}', 'utf8')) < 0,
    'UTF-8 byte order puts U+E000 first');

  const value = {
    a: 1,
    nested: { '\u{1F600}': 'x', '\uFFFD': 'y' },
    '\uD7FF': 2,
    '\uE000': 3,
    '\u{10000}': 4,
  };
  // 手工推导的期望规范形（UTF-8 字节序）：
  // 'a'=61 < 'nested'=6E.. < U+D7FF=ED 9F BF < U+E000=EE 80 80 < U+10000=F0 90 80 80；
  // nested 内：U+FFFD=EF BF BD < U+1F600=F0 9F 98 80。
  const expected = '{"a":1,"nested":{"\uFFFD":"y","\u{1F600}":"x"},"\uD7FF":2,"\uE000":3,"\u{10000}":4}';
  assert.equal(vr.canonicalJson(value), expected, 'TS canonicalJson must render UTF-8 byte key order');
  assert.equal(canonical(value), expected, 'test-fixture canonical must agree with the TS implementation');

  const rows = await withDb(async (db) => (await db.query(
    `SELECT public.suzubase_canonical_json($1::jsonb) AS c,
            encode(sha256(convert_to(public.suzubase_canonical_json($1::jsonb), 'UTF8')), 'hex') AS h`,
    [JSON.stringify(value)])).rows);
  assert.equal(rows[0].c, expected, 'SQL suzubase_canonical_json must render the identical bytes');
  assert.equal(rows[0].h, vr.componentHash(value), 'cross-layer component hash must agree');
});

/* ==================== M-03-R2-A：合法入参的谱系 409 ==================== */
test('M03-R3-A lineage unconfirmable at current v2: preflight and execute with legal input both refuse 409 in the service layer', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'r3-nolineage');
  const title = await addField(token, app.id, 'title', 'text');
  await addView(token, app.id, 'V2', title.fieldId);
  const p2 = await publish(token, app.id);
  assert.equal(p2.publishedSchemaVersion, 2);
  // DB 构造：版本行 v1/v2 都在，但全部审计事件被抹除（模拟历史数据缺证），
  // 发布谱系无从确认。currentVersion = 2 >= 2，满足裁决的构造要求。
  await withDb(async (db) => {
    await db.query('DELETE FROM space_audit_events WHERE tenant_id = $1 AND app_id = $2',
      [owner.tenantId, app.id]);
  });
  assert.equal(await countVersionRows(owner.tenantId, app.id), 2, 'both version rows exist');

  const pf = await preflight(token, app.id);
  assert.equal(pf.status, 409, JSON.stringify(pf.body));
  assert.match(JSON.stringify(pf.body), /publish lineage/);

  // 入参完全合法（正整数、绑定当前版本）——拒绝必须发生在服务层谱系解析，
  // 而不是被 Zod 入参校验提前截断（R2 的 T04 正是死在这里）。
  const rolled = await rollback(token, app.id, { expectedCurrentVersion: 2, expectedTargetVersion: 1 });
  assert.equal(rolled.status, 409, `execute must refuse with 409, got ${rolled.status}: ${JSON.stringify(rolled.body)}`);
  assert.match(JSON.stringify(rolled.body), /publish lineage/);

  assert.equal(await countVersionRows(owner.tenantId, app.id), 2, 'no new version row may land');
  const after = await readAppRow(owner.tenantId, app.id);
  assert.equal(after.published_schema_version, 2, 'pointer must not move');
  const validated = await readAuditEvents(owner.tenantId, app.id, 'app-version.validated');
  assert.equal(validated.length, 0, 'no successful-rollback lineage proof may be written');
});

/* ==================== M-04-R2-A：SUM 字段改型后回退阻断 ==================== */
/** v2: SUM 图表（amount 为 number 时合法）发布；v3: 删图表＋view V3 发布。 */
async function retypeApp() {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'r3-retype');
  const title = await addField(token, app.id, 'title', 'text');
  const amount = await addField(token, app.id, 'amount', 'number');
  const chartBody = await expectRequest(201, `/apps/${app.id}/draft/charts`, {
    method: 'POST', token,
    body: { name: 'SUMC', type: 'bar', groupBy: [{ fieldId: amount.fieldId }], measures: [{ kind: 'sum', fieldId: amount.fieldId }] },
  });
  const chart = chartBody.charts.at(-1);
  await addView(token, app.id, 'V2', title.fieldId);
  const p2 = await publish(token, app.id);
  assert.equal(p2.publishedSchemaVersion, 2);
  await expectRequest(200, `/apps/${app.id}/draft/charts/${chart.id}`, { method: 'DELETE', token });
  await addView(token, app.id, 'V3', title.fieldId);
  const p3 = await publish(token, app.id);
  assert.equal(p3.publishedSchemaVersion, 3);
  return { owner, token, app, title, amount };
}

/** DB 构造历史状态：目标 v2 的图表带两个语义违规（对 text 字段 title 用日期
 * bucket 分组；对 amount 用 SUM），且 amount 在当前版本已被改型为 text。 */
async function tamperRetype(owner, app, title, amount) {
  await withDb(async (db) => {
    const { rows } = await db.query(
      'SELECT chart_configuration FROM app_versions WHERE tenant_id = $1 AND app_id = $2 AND version = 2',
      [owner.tenantId, app.id]);
    const cc = rows[0].chart_configuration;
    cc.charts[0].groupBy = [{ fieldId: title.fieldId, bucket: 'month' }];
    await db.query(
      'UPDATE app_versions SET chart_configuration = $3::jsonb WHERE tenant_id = $1 AND app_id = $2 AND version = 2',
      [owner.tenantId, app.id, JSON.stringify(cc)]);
    await db.query(
      "UPDATE fields SET type = 'text' WHERE tenant_id = $1 AND app_id = $2 AND field_id = $3",
      [owner.tenantId, app.id, amount.fieldId]);
  });
  const v3 = await readVersionRow(owner.tenantId, app.id, 3);
  if (v3.field_edits?.[amount.fieldId]) {
    const edits = { ...v3.field_edits, [amount.fieldId]: { ...v3.field_edits[amount.fieldId], type: 'text' } };
    await withDb(async (db) => {
      await db.query(
        'UPDATE app_versions SET field_edits = $3::jsonb WHERE tenant_id = $1 AND app_id = $2 AND version = 3',
        [owner.tenantId, app.id, JSON.stringify(edits)]);
    });
  }
}

test('M04-R3-A a target chart whose SUM field was re-typed (and a date bucket on a text field) blocks the rollback on the FINAL candidate', async () => {
  const { owner, token, app, title, amount } = await retypeApp();
  await tamperRetype(owner, app, title, amount);
  const res = await rollback(token, app.id, { expectedCurrentVersion: 3, expectedTargetVersion: 2 });
  assert.equal(res.status, 409, `type-incompatible target chart must block: ${JSON.stringify(res.body)}`);
  const bodyText = JSON.stringify(res.body);
  assert.match(bodyText, /chart-measure/, 'the SUM-over-text problem must be reported');
  assert.match(bodyText, /chart-group/, 'the date-bucket-on-text problem must be reported');
  const after = await readAppRow(owner.tenantId, app.id);
  assert.equal(after.published_schema_version, 3, 'pointer must not move');
  assert.equal(await readVersionRow(owner.tenantId, app.id, 4), null, 'no new version row may land');
});

test('M04-R3-B the same incompatible target chart kept current is judged on the FINAL snapshot and passes', async () => {
  const { owner, token, app, title, amount } = await retypeApp();
  await tamperRetype(owner, app, title, amount);
  const res = await rollback(token, app.id, {
    expectedCurrentVersion: 3, expectedTargetVersion: 2,
    componentDispositions: [{ component: 'chartConfiguration', disposition: 'keep-current', sourceVersion: 3 }],
  });
  assert.equal(res.status, 201, `final candidate carries the compatible current chart config: ${JSON.stringify(res.body)}`);
  const row = await readVersionRow(owner.tenantId, app.id, res.body.publishedSchemaVersion);
  const current = await readVersionRow(owner.tenantId, app.id, 3);
  assert.deepEqual(row.chart_configuration, current.chart_configuration);
});

/* ==================== M-04 预修：子表列解析与运行时对齐 ==================== */
/** v2: 子表列图表（item 列分组＋qty 列 SUM，保存校验与运行时都合法）发布；
 * v3: 删图表＋view V3 发布。amount 为顶层 number 字段（供混用反例篡改）。 */
async function subtableApp() {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'r3-subtable');
  const amount = await addField(token, app.id, 'amount', 'number');
  const itemId = randomUUID();
  const qtyId = randomUUID();
  await expectRequest(201, `/apps/${app.id}/fields`, { token, method: 'POST', body: {
    code: 'lines', name: 'Lines', type: 'table',
    table: { fields: [
      { fieldId: itemId, code: 'item', name: 'Item', type: 'text' },
      { fieldId: qtyId, code: 'qty', name: 'Qty', type: 'number' },
    ], minRows: 0, maxRows: 10, addRows: true, deleteRows: true, reorderRows: true },
  } });
  const chartBody = await expectRequest(201, `/apps/${app.id}/draft/charts`, {
    method: 'POST', token,
    body: { name: 'SUBC', type: 'bar', groupBy: [{ fieldId: itemId }], measures: [{ kind: 'sum', fieldId: qtyId }] },
  });
  const chart = chartBody.charts.at(-1);
  await addView(token, app.id, 'V2', amount.fieldId);
  const p2 = await publish(token, app.id);
  assert.equal(p2.publishedSchemaVersion, 2);
  await expectRequest(200, `/apps/${app.id}/draft/charts/${chart.id}`, { method: 'DELETE', token });
  await addView(token, app.id, 'V3', amount.fieldId);
  const p3 = await publish(token, app.id);
  assert.equal(p3.publishedSchemaVersion, 3);
  return { owner, token, app, amount, itemId, qtyId };
}

test('M04-R3-C a target chart over subtable columns (group + SUM) is runtime-legal and must not block the rollback', async () => {
  const { owner, token, app } = await subtableApp();
  const res = await rollback(token, app.id, { expectedCurrentVersion: 3, expectedTargetVersion: 2 });
  assert.equal(res.status, 201, `legal subtable-column chart must pass: ${JSON.stringify(res.body)}`);
  const row = await readVersionRow(owner.tenantId, app.id, res.body.publishedSchemaVersion);
  const target = await readVersionRow(owner.tenantId, app.id, 2);
  assert.deepEqual(row.chart_configuration, target.chart_configuration);
});

test('M04-R3-D a target chart mixing a subtable column with a top-level value measure blocks the rollback as chart-measure', async () => {
  const { owner, token, app, amount } = await subtableApp();
  // DB 篡改目标 v2 图表：分组仍用子表列 item，measure 换成顶层字段 amount
  // 的 SUM——保存校验与运行时都拒绝的混用结构，只可能以历史快照形态出现。
  await withDb(async (db) => {
    const { rows } = await db.query(
      'SELECT chart_configuration FROM app_versions WHERE tenant_id = $1 AND app_id = $2 AND version = 2',
      [owner.tenantId, app.id]);
    const cc = rows[0].chart_configuration;
    cc.charts[0].measures = [{ kind: 'sum', fieldId: amount.fieldId }];
    await db.query(
      'UPDATE app_versions SET chart_configuration = $3::jsonb WHERE tenant_id = $1 AND app_id = $2 AND version = 2',
      [owner.tenantId, app.id, JSON.stringify(cc)]);
  });
  const res = await rollback(token, app.id, { expectedCurrentVersion: 3, expectedTargetVersion: 2 });
  assert.equal(res.status, 409, `mixed subtable/top-level chart must block: ${JSON.stringify(res.body)}`);
  const bodyText = JSON.stringify(res.body);
  assert.match(bodyText, /chart-measure/, 'the mixing problem must be reported as a measure problem');
  assert.doesNotMatch(bodyText, /no longer exists/, 'the subtable column must resolve, not be reported missing');
  const after = await readAppRow(owner.tenantId, app.id);
  assert.equal(after.published_schema_version, 3, 'pointer must not move');
  assert.equal(await readVersionRow(owner.tenantId, app.id, 4), null, 'no new version row may land');
});
