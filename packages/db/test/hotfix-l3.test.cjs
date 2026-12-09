'use strict';
/**
 * hotfix-l3.test.cjs — R2 返工轨 A 补测：M-01（L3 触发器真绑定＋八组件哈希＋
 * 跨层规范 v2）、M-02（import 统一通道）、M-03（回退谱系解析）、M-04（处置
 * 绑定与最终快照兼容性）。
 *
 * 触达方式沿用 hotfix-tcol.test.cjs 的两条腿：
 *  (a) DB 层原生 SQL（L3 触发器本体、跨层 canonical 函数）；
 *  (b) dist 直引（version-row.ts 的 componentHash/canonicalJson、
 *      buildImportedVersionRow/insertImportedVersionRow、
 *      classifyVersionCompleteness）＋ API（support.cjs harness）。
 * M-03/M-04 走真实 API 流程；弃稿以 DB 清指针构造（无 discard 端点，
 * 与 T-CLR-1 的构造法一致），历史坏图表以 DB 直改目标行构造（模拟
 * legacy 行内容），均在用例内注明。
 */
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { Client } = require('pg');
const { addField, configureRuntime, createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');
const {
  COMPONENTS, componentHashes: fxComponentHashes, readVersionRow, readAuditEvents, readAppRow, withDb,
} = require('./hotfix-fixture.cjs');

configureRuntime();
const { withTenantTransaction, appVersions } = require('../dist');
const { and, eq } = require('../dist');
const vr = require('../../../apps/api/dist/version-row.js');

/* ============================ 通用工具 ============================ */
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
  const app = await createApp(token, 'l3-raw');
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
async function insertBirth(client, { tenantId, appId, actorId, version, action = 'app-version.built', hashes, birthTxid = 'current', migrationReport = { state: 'none' } }) {
  const details = { version, kind: 'draft', migrationReport };
  if (hashes !== 'omit') details.componentHashes = hashes;
  let detailsSql = '$6::jsonb';
  if (birthTxid === 'current') {
    detailsSql = `($6::jsonb || jsonb_build_object('birthTxid', txid_current()::text))`;
  } else if (typeof birthTxid === 'string') {
    details.birthTxid = birthTxid;
  }
  await client.query(
    `INSERT INTO space_audit_events (tenant_id, id, space_id, app_id, actor_id, action, details)
     VALUES ($1, $2, NULL, $3, $4, $5, ${detailsSql})`,
    [tenantId, randomUUID(), appId, actorId, action, JSON.stringify(details)]);
}
async function insertRow(client, { tenantId, appId, version, values, omit = [] }) {
  const cols = COMPONENTS.filter(({ component }) => !omit.includes(component));
  const params = [tenantId, appId, version, ...cols.map(({ component }) => JSON.stringify(values[component]))];
  await client.query(
    `INSERT INTO app_versions (tenant_id, app_id, version, ${cols.map(({ column }) => column).join(', ')})
     VALUES ($1, $2, $3, ${cols.map((_, i) => `$${i + 4}::jsonb`).join(', ')})`,
    params);
}

/* ==================== M-01：L3 八例（GPT 清单） ==================== */
test('M01-1 no birth event -> trigger rejects', async () => {
  const { owner, app } = await freshAppRow();
  const values = sampleComponents();
  const { error } = await rawTx((client) => insertRow(client,
    { tenantId: owner.tenantId, appId: app.id, version: 991, values }));
  assert.ok(error, 'row without any birth event must RAISE');
  assert.equal(await readVersionRow(owner.tenantId, app.id, 991), null);
});

test('M01-2 birth event committed by a PREVIOUS transaction -> trigger rejects', async () => {
  const { owner, app } = await freshAppRow();
  const values = sampleComponents();
  // 事件在独立事务里先行提交（模拟「事务 A 只写了出生事件」）。
  const first = await rawTx((client) => insertBirth(client, {
    tenantId: owner.tenantId, appId: app.id, actorId: owner.userId, version: 992, hashes: hashesOf(values),
  }));
  assert.equal(first.error, null, 'the event itself commits fine on its own');
  const { error } = await rawTx((client) => insertRow(client,
    { tenantId: owner.tenantId, appId: app.id, version: 992, values }));
  assert.ok(error, 'a birth event from an earlier transaction must not certify this insert (birthTxid mismatch)');
  assert.match(String(error.message), /birthTxid|not bound to this transaction/);
  assert.equal(await readVersionRow(owner.tenantId, app.id, 992), null);
});

test('M01-3 current-transaction event without componentHashes -> rejects; declared birthTxid is ignored, the DB stamp binds (R3)', async () => {
  const { owner, app } = await freshAppRow();
  const values = sampleComponents();
  const noHashes = await rawTx(async (client) => {
    await insertBirth(client, {
      tenantId: owner.tenantId, appId: app.id, actorId: owner.userId, version: 993, hashes: 'omit',
    });
    await insertRow(client, { tenantId: owner.tenantId, appId: app.id, version: 993, values });
  });
  assert.ok(noHashes.error, 'missing componentHashes manifest must RAISE');
  // R3 合同变更（M-01 R2-A）：birthTxid 不再取信事件 JSON 的自报值。
  // 0088 的盖章触发器在出生事件写入时，用写入事务自己的 txid_current()
  // 覆盖 details.birthTxid——未声明与谎报都无法影响绑定：同事务写入的
  // 事件被 DB 盖章为本事务并据此绑定；跨事务伪造/重放的拒绝见 M01-2
  // （先行事务事件）与 hotfix-r3 的 M01-R3-A（伪造事件被受害事务使用）。
  const noTxid = await rawTx(async (client) => {
    await insertBirth(client, {
      tenantId: owner.tenantId, appId: app.id, actorId: owner.userId, version: 994,
      hashes: hashesOf(values), birthTxid: null,
    });
    await insertRow(client, { tenantId: owner.tenantId, appId: app.id, version: 994, values });
  });
  assert.equal(noTxid.error, null,
    'an event written in this transaction binds via the DB stamp even with no declared txid');
  const stamped994 = (await readAuditEvents(owner.tenantId, app.id, 'app-version.built'))
    .find((e) => e.details.version === 994);
  assert.match(String(stamped994.details.birthTxid), /^\d+$/,
    'the stored event carries the DB stamp');
  const bogusTxid = await rawTx(async (client) => {
    await insertBirth(client, {
      tenantId: owner.tenantId, appId: app.id, actorId: owner.userId, version: 995,
      hashes: hashesOf(values), birthTxid: '999999999',
    });
    await insertRow(client, { tenantId: owner.tenantId, appId: app.id, version: 995, values });
  });
  assert.equal(bogusTxid.error, null,
    'a declared txid is ignored: the DB stamp, not the declaration, binds the event');
  const stamped995 = (await readAuditEvents(owner.tenantId, app.id, 'app-version.built'))
    .find((e) => e.details.version === 995);
  assert.notEqual(stamped995.details.birthTxid, '999999999',
    'the declared bogus txid must be overwritten by the DB stamp');
});

test('M01-4 any one of the eight component hashes missing -> rejects (x8)', async () => {
  const { owner, app } = await freshAppRow();
  const values = sampleComponents();
  let version = 980;
  for (const { component } of COMPONENTS) {
    version += 1;
    const hashes = hashesOf(values);
    delete hashes[component];
    const v = version;
    const { error } = await rawTx(async (client) => {
      await insertBirth(client, {
        tenantId: owner.tenantId, appId: app.id, actorId: owner.userId, version: v, hashes,
      });
      await insertRow(client, { tenantId: owner.tenantId, appId: app.id, version: v, values });
    });
    assert.ok(error, `missing hash for ${component} must RAISE`);
    assert.equal(await readVersionRow(owner.tenantId, app.id, v), null);
  }
});

test('M01-5 omitted non-empty chart silently filled by the DB default -> rejects', async () => {
  const { owner, app } = await freshAppRow();
  const values = sampleComponents(); // chartConfiguration 非空
  const { error } = await rawTx(async (client) => {
    await insertBirth(client, {
      tenantId: owner.tenantId, appId: app.id, actorId: owner.userId, version: 996, hashes: hashesOf(values),
    });
    // 漏写 chart_configuration 列 -> DB 默认补 {charts: []}，与 manifest 不符。
    await insertRow(client, { tenantId: owner.tenantId, appId: app.id, version: 996, values, omit: ['chartConfiguration'] });
  });
  assert.ok(error, 'a default-filled chart component must not match the manifest');
  assert.match(String(error.message), /chartConfiguration/);
  assert.equal(await readVersionRow(owner.tenantId, app.id, 996), null);
});

test('M01-6 any component value mismatching the manifest -> rejects (x8)', async () => {
  const { owner, app } = await freshAppRow();
  const values = sampleComponents();
  let version = 960;
  for (const { component } of COMPONENTS) {
    version += 1;
    const tampered = { ...values, [component]: { tamperedMarker: component } };
    const v = version;
    const { error } = await rawTx(async (client) => {
      await insertBirth(client, {
        tenantId: owner.tenantId, appId: app.id, actorId: owner.userId, version: v, hashes: hashesOf(values),
      });
      await insertRow(client, { tenantId: owner.tenantId, appId: app.id, version: v, values: tampered });
    });
    assert.ok(error, `tampered ${component} must RAISE`);
    assert.equal(await readVersionRow(owner.tenantId, app.id, v), null);
  }
});

test('M01-7 complete legal proof in the current transaction -> accepted', async () => {
  const { owner, app } = await freshAppRow();
  const values = sampleComponents();
  const { error } = await rawTx(async (client) => {
    await insertBirth(client, {
      tenantId: owner.tenantId, appId: app.id, actorId: owner.userId, version: 997, hashes: hashesOf(values),
    });
    await insertRow(client, { tenantId: owner.tenantId, appId: app.id, version: 997, values });
  });
  assert.equal(error, null, `legal insert must land: ${error?.message}`);
  const row = await readVersionRow(owner.tenantId, app.id, 997);
  assert.ok(row);
  assert.equal(row.chart_configuration.charts.length, 1);
});

test('M01-8 deliberately empty components with a matching proof -> accepted', async () => {
  const { owner, app } = await freshAppRow();
  const values = Object.fromEntries(COMPONENTS.map(({ component, empty }) => [component, empty]));
  const { error } = await rawTx(async (client) => {
    await insertBirth(client, {
      tenantId: owner.tenantId, appId: app.id, actorId: owner.userId, version: 998, hashes: hashesOf(values),
    });
    await insertRow(client, { tenantId: owner.tenantId, appId: app.id, version: 998, values });
  });
  assert.equal(error, null, `explicit empties with a matching manifest must land: ${error?.message}`);
  assert.ok(await readVersionRow(owner.tenantId, app.id, 998));
});

/* ==================== M-01：跨层 canonical 规范 v2 夹具 ==================== */
test('M01-X cross-layer canonical spec v2: TS canonicalJson == SQL suzubase_canonical_json', async () => {
  const samples = [
    '{"b":1,"a":2}',
    '{"s":"he said \\"hi\\" \\\\ path\\nline2\\ttab"}',
    '{"u":"日本語テスト・絵文字"}',
    '[0.1,1.5,100,1e21,1e-7,-0,0.30000000000000004,123.45]',
    '{"nested":{"z":[3,2,1],"a":{"deep":true,"n":null}},"arr":[]}',
    '{"ctrl":"a\\bb\\fc\\u0001d"}',
    '{"n":1.50}',
    '42', '"plain"', 'true', 'null', '{"empty":{},"ea":[]}',
  ];
  await withDb(async (db) => {
    for (const text of samples) {
      const { rows } = await db.query('SELECT public.suzubase_canonical_json($1::jsonb) AS c', [text]);
      assert.equal(rows[0].c, vr.canonicalJson(JSON.parse(text)), `canonical mismatch for ${text}`);
    }
  });
});

/* ==================== M-02：import 专用通道 ==================== */
function importComponents() {
  return {
    aclConfiguration: { app: [], record: [], field: [] },
    fieldEdits: {},
    formLayout: [],
    viewConfiguration: { views: [], defaultId: null },
    chartConfiguration: { charts: [] },
    categoryConfiguration: { enabled: false, nodes: [] },
    notificationRules: [],
    actions: [],
  };
}
async function classifyOf(owner, appId, version) {
  return withTenantTransaction(owner, async (tx) => {
    const [row] = await tx.select().from(appVersions).where(and(
      eq(appVersions.tenantId, owner.tenantId), eq(appVersions.appId, appId), eq(appVersions.version, version)));
    assert.ok(row, 'row must exist for classification');
    return vr.classifyVersionCompleteness(tx, owner.tenantId, appId, row);
  });
}

test('M02-1 buildImportedVersionRow rejects a missing component (L1)', async () => {
  const components = importComponents();
  delete components.chartConfiguration;
  assert.throws(
    () => vr.buildImportedVersionRow({ tenantId: randomUUID(), appId: randomUUID(), version: 1, components }),
    /chartConfiguration/);
});

test('M02-2 plain import through the dedicated channel lands, certifies at L3, stays legacy-unverifiable', async () => {
  const { owner, app } = await freshAppRow();
  const row = vr.buildImportedVersionRow({
    tenantId: owner.tenantId, appId: app.id, version: 90, components: importComponents(),
  });
  await withTenantTransaction(owner, (tx) => vr.insertImportedVersionRow(tx, {
    tenantId: owner.tenantId, spaceId: null, appId: app.id, actorId: owner.userId,
  }, row, { sourceMigrationReport: null, source: { appId: randomUUID() } }));
  const stored = await readVersionRow(owner.tenantId, app.id, 90);
  assert.ok(stored, 'imported row must land');
  assert.equal(stored.migration_is_null, true);
  const events = await readAuditEvents(owner.tenantId, app.id, 'app-version.imported');
  const event = events.find((e) => Number(e.details.version) === 90);
  assert.ok(event, 'imported birth event must exist');
  assert.equal(typeof event.details.birthTxid, 'string', 'birth event must carry the transaction binding');
  assert.deepEqual(Object.keys(event.details.componentHashes).sort(),
    COMPONENTS.map(({ component }) => component).sort(), 'manifest must carry all eight hashes');
  assert.equal(event.details.migrationReport.state, 'none');
  // 红线：导入行不得被导入事件升级为 proven-complete。
  assert.equal(await classifyOf(owner, app.id, 90), 'legacy-unverifiable');
});

test('M02-3 import carrying a source migration report stores it as source evidence', async () => {
  const { owner, app } = await freshAppRow();
  const report = { strategy: 'clear-optional', migrated: 3, failed: 0, incompatibleValues: [] };
  const row = vr.buildImportedVersionRow({
    tenantId: owner.tenantId, appId: app.id, version: 91, components: importComponents(),
  });
  await withTenantTransaction(owner, (tx) => vr.insertImportedVersionRow(tx, {
    tenantId: owner.tenantId, spaceId: null, appId: app.id, actorId: owner.userId,
  }, row, { sourceMigrationReport: report, source: { appId: randomUUID() } }));
  const stored = await readVersionRow(owner.tenantId, app.id, 91);
  assert.deepEqual(stored.migration_report, report, 'source report is stored verbatim as evidence');
  const events = await readAuditEvents(owner.tenantId, app.id, 'app-version.imported');
  const event = events.find((e) => Number(e.details.version) === 91);
  assert.equal(event.details.migrationReport.state, 'source');
  const md5 = await withDb(async (db) => (await db.query(
    'SELECT md5(migration_report::text) AS h FROM app_versions WHERE tenant_id = $1 AND app_id = $2 AND version = 91',
    [owner.tenantId, app.id])).rows[0].h);
  assert.equal(event.details.migrationReport.hash, md5, 'declared hash must be the md5 of the stored report text');
  assert.equal(await classifyOf(owner, app.id, 91), 'legacy-unverifiable',
    'a source report never upgrades the imported row to proven-complete');
});

test('M02-4 insertImportedVersionRow rejects a row object missing a component key', async () => {
  const { owner, app } = await freshAppRow();
  const row = vr.buildImportedVersionRow({
    tenantId: owner.tenantId, appId: app.id, version: 92, components: importComponents(),
  });
  delete row.actions;
  await assert.rejects(
    withTenantTransaction(owner, (tx) => vr.insertImportedVersionRow(tx, {
      tenantId: owner.tenantId, spaceId: null, appId: app.id, actorId: owner.userId,
    }, row, { sourceMigrationReport: null, source: { appId: randomUUID() } })),
    /actions/);
  assert.equal(await readVersionRow(owner.tenantId, app.id, 92), null);
});

test('M02-5 a failed import transaction rolls back row and birth event together', async () => {
  const { owner, app } = await freshAppRow();
  const row = vr.buildImportedVersionRow({
    tenantId: owner.tenantId, appId: app.id, version: 93, components: importComponents(),
  });
  await assert.rejects(withTenantTransaction(owner, async (tx) => {
    await vr.insertImportedVersionRow(tx, {
      tenantId: owner.tenantId, spaceId: null, appId: app.id, actorId: owner.userId,
    }, row, { sourceMigrationReport: null, source: { appId: randomUUID() } });
    throw new Error('simulated downstream import failure');
  }), /simulated downstream import failure/);
  assert.equal(await readVersionRow(owner.tenantId, app.id, 93), null, 'row must roll back');
  const events = await readAuditEvents(owner.tenantId, app.id, 'app-version.imported');
  assert.equal(events.filter((e) => Number(e.details.version) === 93).length, 0, 'birth event must roll back');
});

/* ==================== M-03 / M-04 共用场景 ==================== */
async function addView(token, appId, name, fieldId) {
  const body = await expectRequest(201, `/apps/${appId}/draft/views`, {
    method: 'POST', token,
    body: { name, columns: fieldId ? [{ fieldId, width: 200 }] : [], conditions: [] },
  });
  return body.views.at(-1);
}
async function clearDraftPointer(tenantId, appId) {
  await withDb(async (db) => {
    await db.query(
      'UPDATE apps SET draft_schema_version = NULL, draft_status = NULL WHERE tenant_id = $1 AND id = $2',
      [tenantId, appId]);
  });
}
async function preflight(token, appId) {
  return request(`/apps/${appId}/rollback-display/preflight`, { token });
}
async function rollback(token, appId, body) {
  return request(`/apps/${appId}/rollback-display`, { method: 'POST', token, body });
}
/** v1 初始 -> v2 发布（view V2）-> v3 弃稿（view V3）-> v4 发布（view V4）。 */
async function lineageApp() {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'l3-lineage');
  const title = await addField(token, app.id, 'title', 'text');
  await addView(token, app.id, 'V2', title.fieldId);
  const p2 = await publish(token, app.id);
  assert.equal(p2.publishedSchemaVersion, 2);
  await addView(token, app.id, 'V3-abandoned', title.fieldId); // 草稿 v3
  await clearDraftPointer(owner.tenantId, app.id); // 弃稿：行保留、指针清除（DB 构造，同 T-CLR-1）
  await addView(token, app.id, 'V4', title.fieldId); // 草稿 v4（基线 = v2）
  const p4 = await publish(token, app.id);
  assert.equal(p4.publishedSchemaVersion, 4, JSON.stringify(p4));
  return { owner, token, app, title };
}

test('M03-T01 rollback target is the last PUBLISHED version (v2), not the abandoned draft (v3)', async () => {
  const { owner, token, app } = await lineageApp();
  const pf = await preflight(token, app.id);
  assert.equal(pf.status, 200, JSON.stringify(pf.body));
  assert.equal(pf.body.currentVersion, 4);
  assert.equal(pf.body.targetVersion, 2, 'abandoned v3 must never be the rollback target');
  const rolled = await rollback(token, app.id, { expectedCurrentVersion: 4, expectedTargetVersion: 2 });
  assert.equal(rolled.status, 201, JSON.stringify(rolled.body));
  const row = await readVersionRow(owner.tenantId, app.id, rolled.body.publishedSchemaVersion);
  const v2 = await readVersionRow(owner.tenantId, app.id, 2);
  assert.deepEqual(row.view_configuration, v2.view_configuration,
    'the rolled-back row carries v2 views (the abandoned v3 view must not appear)');
});

test('M03-T02 a second rollback walks the lineage back to v4', async () => {
  const { owner, token, app } = await lineageApp();
  const first = await rollback(token, app.id, { expectedCurrentVersion: 4, expectedTargetVersion: 2 });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const v5 = first.body.publishedSchemaVersion;
  const pf = await preflight(token, app.id);
  assert.equal(pf.status, 200, JSON.stringify(pf.body));
  assert.equal(pf.body.currentVersion, v5);
  assert.equal(pf.body.targetVersion, 4, 'the version live before the first rollback is the next target');
  const second = await rollback(token, app.id, { expectedCurrentVersion: v5, expectedTargetVersion: 4 });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  const row = await readVersionRow(owner.tenantId, app.id, second.body.publishedSchemaVersion);
  const v4 = await readVersionRow(owner.tenantId, app.id, 4);
  assert.deepEqual(row.view_configuration, v4.view_configuration, 'second rollback restores v4 display content');
});

test('M03-T03 an abandoned draft with a complete birth proof is still not a target (publish evidence is separate)', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'l3-proof');
  const title = await addField(token, app.id, 'title', 'text');
  await addView(token, app.id, 'V2', title.fieldId);
  await publish(token, app.id); // v2 发布
  // DB 构造一个「从未发布、但出生证明完整」的 v3：同事务内写带正确哈希与
  // birthTxid 的 built 事件并克隆 v2 行（构造法同 route 1f，证明口径按 M-01）。
  const v2 = await readVersionRow(owner.tenantId, app.id, 2);
  const clone = await rawTx(async (client) => {
    await client.query(
      `INSERT INTO space_audit_events (tenant_id, id, space_id, app_id, actor_id, action, details)
       VALUES ($1, $2, NULL, $3, $4, 'app-version.built',
               ($5::jsonb || jsonb_build_object('birthTxid', txid_current()::text)))`,
      [owner.tenantId, randomUUID(), app.id, owner.userId,
       JSON.stringify({ version: 3, kind: 'draft', componentHashes: fxComponentHashes(v2), migrationReport: { state: 'none' } })]);
    await client.query(
      `INSERT INTO app_versions (tenant_id, app_id, version, acl_configuration, field_edits, form_layout,
              view_configuration, chart_configuration, category_configuration, notification_rules, actions, migration_report)
       SELECT tenant_id, app_id, 3, acl_configuration, field_edits, form_layout,
              view_configuration, chart_configuration, category_configuration, notification_rules, actions, migration_report
         FROM app_versions WHERE tenant_id = $1 AND app_id = $2 AND version = 2`,
      [owner.tenantId, app.id]);
  });
  assert.equal(clone.error, null, `clone construction must land: ${clone.error?.message}`);
  assert.equal(await classifyOf(owner, app.id, 3), 'proven-complete',
    'the abandoned clone DOES carry a complete, matching birth proof');
  await addView(token, app.id, 'V4', title.fieldId);
  await publish(token, app.id); // v4 发布（草稿号取 max+1，跳过已存在的 v3）
  const pf = await preflight(token, app.id);
  assert.equal(pf.status, 200, JSON.stringify(pf.body));
  assert.equal(pf.body.currentVersion, 4);
  assert.equal(pf.body.targetVersion, 2, 'completeness proof must not substitute for publish evidence');
});

test('M03-T04 unconfirmable lineage -> preflight and execute both refuse safely', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'l3-nolineage');
  // DB 构造：抹掉唯一的出生事件后，v1 的发布谱系无从确认（模拟历史数据缺证）。
  await withDb(async (db) => {
    await db.query('DELETE FROM space_audit_events WHERE tenant_id = $1 AND app_id = $2',
      [owner.tenantId, app.id]);
  });
  const pf = await preflight(token, app.id);
  assert.equal(pf.status, 409, JSON.stringify(pf.body));
  const rolled = await rollback(token, app.id, { expectedCurrentVersion: 1, expectedTargetVersion: 0 });
  assert.ok([400, 409].includes(rolled.status), `execute must refuse, got ${rolled.status}`);
  const after = await readAppRow(owner.tenantId, app.id);
  assert.equal(after.published_schema_version, 1, 'pointer must not move');
});

test('M03-T05 records created after the last publish survive the rollback untouched', async () => {
  const { owner, token, app, title } = await lineageApp();
  const r1 = await expectRequest(201, `/apps/${app.id}/records`, {
    method: 'POST', token, body: { data: { [title.fieldId]: 'keep-me-1' } },
  });
  const r2 = await expectRequest(201, `/apps/${app.id}/records`, {
    method: 'POST', token, body: { data: { [title.fieldId]: 'keep-me-2' } },
  });
  const before = await expectRequest(200, `/apps/${app.id}/records?limit=100`, { token });
  const rolled = await rollback(token, app.id, { expectedCurrentVersion: 4, expectedTargetVersion: 2 });
  assert.equal(rolled.status, 201, JSON.stringify(rolled.body));
  const after = await expectRequest(200, `/apps/${app.id}/records?limit=100`, { token });
  assert.deepEqual(after.items.map((i) => i.id).sort(), before.items.map((i) => i.id).sort());
  assert.deepEqual(after.items.map((i) => i.data).sort(), before.items.map((i) => i.data).sort());
  void r1; void r2; void owner;
});

/* ==================== M-04 ==================== */
/** v2: chart C1 + view V2 发布；v3: 删图表 + view V3 发布（current=3, target=2）。 */
async function rollbackApp() {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'l3-rollback');
  const title = await addField(token, app.id, 'title', 'text');
  const chartBody = await expectRequest(201, `/apps/${app.id}/draft/charts`, {
    method: 'POST', token,
    body: { name: 'C1', type: 'bar', groupBy: [{ fieldId: title.fieldId }], measures: [{ kind: 'count' }] },
  });
  const chart = chartBody.charts.at(-1);
  await addView(token, app.id, 'V2', title.fieldId);
  const p2 = await publish(token, app.id);
  assert.equal(p2.publishedSchemaVersion, 2);
  await expectRequest(200, `/apps/${app.id}/draft/charts/${chart.id}`, { method: 'DELETE', token });
  await addView(token, app.id, 'V3', title.fieldId);
  const p3 = await publish(token, app.id);
  assert.equal(p3.publishedSchemaVersion, 3);
  return { owner, token, app, title, chart };
}

test('M04-T01 a disposition without sourceVersion is rejected', async () => {
  const { token, app } = await rollbackApp();
  const res = await rollback(token, app.id, {
    expectedCurrentVersion: 3, expectedTargetVersion: 2,
    componentDispositions: [{ component: 'chartConfiguration', disposition: 'keep-current' }],
  });
  assert.equal(res.status, 400, `omitting sourceVersion must be a schema rejection, got ${res.status}: ${JSON.stringify(res.body)}`);
});

test('M04-T02 stale confirmations are rejected (binding + per-entry sourceVersion)', async () => {
  const { token, app } = await rollbackApp();
  const staleBinding = await rollback(token, app.id, { expectedCurrentVersion: 2, expectedTargetVersion: 2 });
  assert.equal(staleBinding.status, 409, JSON.stringify(staleBinding.body));
  const staleTarget = await rollback(token, app.id, { expectedCurrentVersion: 3, expectedTargetVersion: 1 });
  assert.equal(staleTarget.status, 409, JSON.stringify(staleTarget.body));
  const staleEntry = await rollback(token, app.id, {
    expectedCurrentVersion: 3, expectedTargetVersion: 2,
    componentDispositions: [{ component: 'chartConfiguration', disposition: 'keep-current', sourceVersion: 2 }],
  });
  assert.equal(staleEntry.status, 409, JSON.stringify(staleEntry.body));
});

test('M04-T03 duplicate / conflicting dispositions for one component are rejected', async () => {
  const { token, app } = await rollbackApp();
  const conflicting = await rollback(token, app.id, {
    expectedCurrentVersion: 3, expectedTargetVersion: 2,
    componentDispositions: [
      { component: 'viewConfiguration', disposition: 'keep-current', sourceVersion: 3 },
      { component: 'viewConfiguration', disposition: 'from-target', sourceVersion: 3 },
    ],
  });
  assert.equal(conflicting.status, 409, JSON.stringify(conflicting.body));
  const duplicate = await rollback(token, app.id, {
    expectedCurrentVersion: 3, expectedTargetVersion: 2,
    componentDispositions: [
      { component: 'viewConfiguration', disposition: 'keep-current', sourceVersion: 3 },
      { component: 'viewConfiguration', disposition: 'keep-current', sourceVersion: 3 },
    ],
  });
  assert.equal(duplicate.status, 409, JSON.stringify(duplicate.body));
});

test('M04-T04 a legal keep-current is actually executed (final row keeps the current component)', async () => {
  const { owner, token, app } = await rollbackApp();
  const res = await rollback(token, app.id, {
    expectedCurrentVersion: 3, expectedTargetVersion: 2,
    componentDispositions: [{ component: 'chartConfiguration', disposition: 'keep-current', sourceVersion: 3 }],
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const row = await readVersionRow(owner.tenantId, app.id, res.body.publishedSchemaVersion);
  const current = await readVersionRow(owner.tenantId, app.id, 3);
  const target = await readVersionRow(owner.tenantId, app.id, 2);
  assert.deepEqual(row.chart_configuration, current.chart_configuration,
    'keep-current must keep the current (empty) chart configuration');
  assert.notDeepEqual(row.chart_configuration, target.chart_configuration);
  assert.deepEqual(row.view_configuration, target.view_configuration,
    'components without a disposition still come from the target');
  const events = await readAuditEvents(owner.tenantId, app.id, 'app-rollback.build');
  const build = events.at(-1);
  const entry = build.details.componentDispositions.find((d) => d.component === 'chartConfiguration');
  assert.equal(entry.disposition, 'keep-current');
  assert.equal(entry.sourceVersion, 3);
});

/** DB 构造：把目标 v2 的图表改成引用一个不存在的字段（模拟历史坏图表）。 */
async function tamperTargetChart(tenantId, appId) {
  await withDb(async (db) => {
    await db.query(
      `UPDATE app_versions SET chart_configuration = $3::jsonb
        WHERE tenant_id = $1 AND app_id = $2 AND version = 2`,
      [tenantId, appId, JSON.stringify({
        charts: [{ id: randomUUID(), name: 'BAD', type: 'bar', groupBy: [{ fieldId: randomUUID() }], measures: [{ kind: 'count' }] }],
      })]);
  });
}

test('M04-T05 a target chart referencing a deleted field blocks the rollback; nothing is committed', async () => {
  const { owner, token, app } = await rollbackApp();
  await tamperTargetChart(owner.tenantId, app.id);
  const rowsBefore = (await readAppRow(owner.tenantId, app.id)).published_schema_version;
  const res = await rollback(token, app.id, { expectedCurrentVersion: 3, expectedTargetVersion: 2 });
  assert.equal(res.status, 409, JSON.stringify(res.body));
  const after = await readAppRow(owner.tenantId, app.id);
  assert.equal(after.published_schema_version, rowsBefore, 'pointer must not move (M04-T08 zero partial commit)');
  assert.equal(await readVersionRow(owner.tenantId, app.id, 4), null, 'no new version row may land');
});

test('M04-T06 a category rollback that would orphan record assignments blocks; nothing is committed', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'l3-cats');
  const title = await addField(token, app.id, 'title', 'text');
  const nodeA = randomUUID(); const nodeB = randomUUID();
  await expectRequest(200, `/apps/${app.id}/draft/categories`, {
    method: 'PUT', token,
    body: { enabled: true, nodes: [{ id: nodeA, parentId: null, name: 'A', sortOrder: 0 }] },
  });
  await publish(token, app.id); // v2: 分类只有 A
  await expectRequest(200, `/apps/${app.id}/draft/categories`, {
    method: 'PUT', token,
    body: { enabled: true, nodes: [
      { id: nodeA, parentId: null, name: 'A', sortOrder: 0 },
      { id: nodeB, parentId: null, name: 'B', sortOrder: 1 },
    ] },
  });
  await publish(token, app.id); // v3: A+B
  await expectRequest(201, `/apps/${app.id}/records`, {
    method: 'POST', token, body: { data: { [title.fieldId]: 'in-B' }, categoryIds: [nodeB] },
  });
  const res = await rollback(token, app.id, { expectedCurrentVersion: 3, expectedTargetVersion: 2 });
  assert.equal(res.status, 409, `rollback dropping an occupied category must block: ${JSON.stringify(res.body)}`);
  const after = await readAppRow(owner.tenantId, app.id);
  assert.equal(after.published_schema_version, 3, 'pointer must not move (M04-T08)');
  assert.equal(await readVersionRow(owner.tenantId, app.id, 4), null, 'no new version row may land');
  const records = await expectRequest(200, `/apps/${app.id}/records?limit=100`, { token });
  assert.equal(records.items.length, 1, 'the record and its category assignment survive');
  assert.deepEqual(records.items[0].categoryIds, [nodeB]);
});

test('M04-T07 an incompatible target component kept current is judged on the FINAL snapshot and passes', async () => {
  const { owner, token, app } = await rollbackApp();
  await tamperTargetChart(owner.tenantId, app.id);
  const res = await rollback(token, app.id, {
    expectedCurrentVersion: 3, expectedTargetVersion: 2,
    componentDispositions: [{ component: 'chartConfiguration', disposition: 'keep-current', sourceVersion: 3 }],
  });
  assert.equal(res.status, 201, `final candidate carries the valid current chart, so it must pass: ${JSON.stringify(res.body)}`);
  const row = await readVersionRow(owner.tenantId, app.id, res.body.publishedSchemaVersion);
  const current = await readVersionRow(owner.tenantId, app.id, 3);
  assert.deepEqual(row.chart_configuration, current.chart_configuration);
});
