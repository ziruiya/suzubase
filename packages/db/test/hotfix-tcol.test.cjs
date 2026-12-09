'use strict';
/**
 * hotfix-tcol.test.cjs — T-COL 逐列覆盖 + migration_report 契约 + 0088 触发器负例（轨道③）
 *
 * 设计出处：
 *  - T-COL-1…8、T-COL-9 表：HOTFIX-DESIGN.md §3A
 *  - T-COL-9a/9b/9c/9d 全套：HOTFIX-DESIGN-R3A-FIX2.md §5（施工单指定必读）
 *  - L1/L2/L3 三层拒绝：HOTFIX-DESIGN.md §5A；0088 触发器：HOTFIX-WORK-ORDER.md W1/W10
 *
 * 【触达方式总说明 — 不许假装能测，逐条登记】
 * buildVersionRow / insertVersionRow 是 API 内部函数（设计 §4.1 明言「app-schema 层
 * 内部，不新增对外 API」），基线 1dab381 的 apps/api/dist 中尚不存在。测试层触达
 * 方式只有两条，与仓库既有先例一致（gate3-export 直接 require dist 的 sealPackage；
 * r6a 直接 require dist 的 AppSchemaService）：
 *   (a) dist 直引：loadBuilder() 在候选模块中查找 buildVersionRow/insertVersionRow
 *       导出或 AppSchemaService 上的同名方法。主轨落地后若符号名/模块不同，
 *       只改 loadBuilder 的候选表即完成对齐——断言本身不许放宽。
 *   (b) DB 层：凡 L3 触发器与 L2 读回状态能覆盖的断言，用原生 SQL + API 建应用
 *       直接验证（本文件 9a/9b/9c 后半/9d②③④ 与 0088 节）。
 * T-COL-1…8 与 9c 前半、9d① 只能走 (a)：在主轨导出对齐前，这些用例会以
 * 「builder not reachable」失败——这是预期的未对齐状态，不是放宽断言。
 * 0088 相关用例依赖迁移 0088（轨道②/主轨 W1），未落地前触发器不存在、用例失败，同为预期。
 *
 * 【对齐记录 2026-12-09】主轨已落地 apps/api/src/version-row.ts：buildVersionRow 的
 * 组件来源是 overrides/baseline（整行对象）/componentSources，不是入参顶层键；
 * L1 断言以导出函数 assertCompleteVersionRow 作用于行对象。本文件 T-COL 已按此
 * 真实形态对齐（overrides 缺键腿＋行对象缺键腿），断言口径未放宽。
 * 【冲突登记】FIX2 §5 9d① 要求「构建器入参携带非空 migrationReport → L1 拒绝」；
 * 主轨现实现对入参的 migrationReport 不拒绝、直接强制输出 null。T-COL-9d(1) 的
 * builder 腿按设计写（期望拒绝），与现实现冲突时以失败暴露，待主轨裁决——
 * 按施工单 §4 不许私自放宽断言。行对象腿（assertCompleteVersionRow 对非空报告
 * 行对象必抛）与设计、实现一致。
 */
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { Client } = require('pg');
const { createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');
const {
  COMPONENTS, componentHash, componentHashes, readVersionRow, readAuditEvents, withDb,
} = require('./hotfix-fixture.cjs');

/* ---------- (a) dist 直引：主轨构建入口定位（待与主轨代码对齐点 #1） ---------- */
function loadBuilder() {
  const candidates = [
    '../../../apps/api/dist/version-row.js',
    '../../../apps/api/dist/app-schema.js',
    '../../../apps/api/dist/version-builder.js',
    '../../../apps/api/dist/app-versions.js',
  ];
  const found = [];
  for (const path of candidates) {
    let mod;
    try { mod = require(path); } catch { continue; }
    if (typeof mod.buildVersionRow === 'function') {
      found.push({
        buildVersionRow: mod.buildVersionRow, insertVersionRow: mod.insertVersionRow,
        assertCompleteVersionRow: mod.assertCompleteVersionRow, from: path,
      });
    }
    if (mod.AppSchemaService && typeof mod.AppSchemaService.prototype.buildVersionRow === 'function') {
      const proto = mod.AppSchemaService.prototype;
      found.push({
        buildVersionRow: proto.buildVersionRow, insertVersionRow: proto.insertVersionRow,
        assertCompleteVersionRow: mod.assertCompleteVersionRow, from: `${path}:AppSchemaService`,
      });
    }
  }
  return found[0] ?? null;
}
function requireBuilder() {
  const builder = loadBuilder();
  assert.ok(builder,
    '待与主轨代码对齐: buildVersionRow not reachable from test layer — main track must export it ' +
    'from one of the candidate dist modules (see file header); assertions below are NOT waived');
  return builder;
}

/** 完整的合法构建入参（主轨真实形态：8 组件全量经 overrides 传入，kind=copy 无基线）。 */
function fullBuilderInput(overridesExtra = {}) {
  const fieldId = randomUUID(); const viewId = randomUUID(); const chartId = randomUUID();
  return {
    tenantId: randomUUID(), appId: randomUUID(), version: 2, kind: 'copy',
    overrides: {
      aclConfiguration: { app: [], record: [], field: [] },
      fieldEdits: {},
      formLayout: [],
      viewConfiguration: { views: [{ id: viewId, name: '全部', columns: [], conditions: [] }], defaultId: viewId },
      chartConfiguration: { charts: [{ id: chartId, name: '図', type: 'bar', groupBy: [{ fieldId }], measures: [{ kind: 'count' }] }] },
      categoryConfiguration: { enabled: true, nodes: [{ id: randomUUID(), parentId: null, name: '設備系', sortOrder: 0 }] },
      notificationRules: [{ id: randomUUID(), enabled: true, trigger: 'created', conditions: [], recipients: [{ kind: 'creator' }], title: 't', body: 'b' }],
      actions: [{ id: randomUUID(), name: 'a', targetAppId: randomUUID(), mappings: [] }],
      ...overridesExtra,
    },
  };
}
/**
 * 调用构建器。主轨 buildVersionRow(input) 为同步单参函数（version-row.ts 读回坐实）；
 * callBuilder 只做同步/异步兼容，不改变断言。
 */
async function callBuilder(builder, input) {
  return builder.buildVersionRow(input);
}

/* ================= T-COL-1…8：逐列缺键被拒（§3A） =================
 * 每列两条腿：
 *  (a) overrides 缺键腿：overrides 删去该组件且无基线 → buildVersionRow 无来源必抛，
 *      错误信息须点名该组件（复刻「构建器漏写该列」的动态入参形态）。
 *  (b) 行对象缺键腿：完整行删去该键 → assertCompleteVersionRow（L1 本体）必抛且点名。
 */
for (const { component } of COMPONENTS) {
  const idx = COMPONENTS.findIndex((c) => c.component === component) + 1;
  test(`T-COL-${idx} missing ${component} is rejected by L1 (builder source + row assertion) and no row lands`, async () => {
    const builder = requireBuilder();
    const input = fullBuilderInput();
    delete input.overrides[component]; // any/JSON 形态删键，复刻构建器漏写（设计 §3A 做法）
    await assert.rejects(() => callBuilder(builder, input),
      new RegExp(component), `buildVersionRow must throw naming ${component} when it has no source`);
    assert.equal(await readVersionRow(input.tenantId, input.appId, input.version), null);
    assert.equal(typeof builder.assertCompleteVersionRow, 'function',
      '待与主轨对齐: assertCompleteVersionRow must be exported alongside buildVersionRow');
    const row = await callBuilder(builder, fullBuilderInput());
    delete row[component];
    assert.throws(() => builder.assertCompleteVersionRow(row), new RegExp(component),
      `L1 assertion must throw naming ${component} when the row key is absent`);
  });
}

/* ================= T-COL-9a：显式 null 建行认证成立（FIX2 §5 正例 9a） ================= */
test('T-COL-9a explicit migrationReport:null initial row certifies (SQL NULL + built manifest state none)', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'tcol-9a');
  const row = await readVersionRow(owner.tenantId, app.id, 1);
  assert.ok(row, 'initial v1 row must exist');
  assert.equal(row.migration_is_null, true, 'migration_report must be SQL NULL');
  assert.equal(row.migration_type, null, 'jsonb_typeof must be NULL (never jsonb null)');
  // 出生证明：built 事件声明 migrationReport.state='none'（主轨 W2 落地后成立）
  const events = await readAuditEvents(owner.tenantId, app.id, 'app-version.built');
  const manifest = events.find((e) => Number(e.details.version) === 1);
  assert.ok(manifest, '待主轨: app-version.built event for v1 must exist');
  assert.equal(manifest.details.migrationReport.state, 'none');
  assert.ok(manifest.details.componentHashes, 'manifest must carry per-component hashes');
});

/* ================= T-COL-9b：发布生成报告（FIX2 §5 正例 9b；W10 最终读回口径） ================= */
async function appWithMigrationReport() {
  // gate1-schema GF-03 同法：text 字段存 'bad' → 改类型 number → 带计划发布生成报告
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'tcol-9b');
  const base = `/apps/${app.id}`;
  const call = (status, method, path, body) => expectRequest(status, base + path, { method, token, body });
  const field = await call(201, 'POST', '/fields', { name: 'Cost', code: 'cost', type: 'text' });
  await publish(token, app.id);
  const record = await call(201, 'POST', '/records', { data: { [field.fieldId]: 'bad' } });
  await call(200, 'PATCH', `/draft/fields/${field.fieldId}`, { type: 'number' });
  const published = await call(201, 'POST', '/publish', { migration: { incompatible: 'clear-optional' } });
  return { owner, token, app, base, call, field, record, published };
}
async function publishedVersionOf(tenantId, appId) {
  return withDb(async (db) => (await db.query(
    'SELECT published_schema_version AS v FROM apps WHERE tenant_id = $1 AND id = $2',
    [tenantId, appId])).rows[0].v);
}

test('T-COL-9b(i) publish with migration plan writes the report object; validated event hashes match the final row', async () => {
  const { owner, app, published } = await appWithMigrationReport();
  const version = published.publishedSchemaVersion;
  const row = await readVersionRow(owner.tenantId, app.id, version);
  assert.equal(row.migration_type, 'object', 'published row must carry a report object');
  for (const key of ['strategy', 'actorId', 'occurredAt', 'migrated', 'failed', 'incompatibleValues']) {
    assert.ok(Object.hasOwn(row.migration_report, key), `report must contain key ${key} (FIX2 §5 9b)`);
  }
  // 最终读回（Dot -09）：validated 事件的 componentHashes 与最终行逐组件一致，
  // 且事件覆盖的就是最终指针指向的行
  assert.equal(await publishedVersionOf(owner.tenantId, app.id), version);
  const validated = (await readAuditEvents(owner.tenantId, app.id, 'app-version.validated'))
    .find((e) => Number(e.details.draftVersion) === version);
  assert.ok(validated, '待主轨: app-version.validated event must exist for the published draft');
  assert.deepEqual(validated.details.componentHashes, componentHashes(row),
    'validated componentHashes must equal the final row hashes');
});

test('T-COL-9b(ii) publish without a plan keeps SQL NULL and never inherits a previous report', async () => {
  const { owner, token, app, call } = await appWithMigrationReport();
  const withReport = await readVersionRow(owner.tenantId, app.id,
    await publishedVersionOf(owner.tenantId, app.id));
  assert.equal(withReport.migration_type, 'object', 'precondition: previous version carries a report');
  // 无计划发布：只改 ACL 开草稿 → 发布（不带 migration）
  const me = { kind: 'user', id: owner.userId };
  await call(200, 'PUT', '/draft/acl', {
    app: [{ action: 'view', subject: me }], record: [], field: [],
  });
  const published = await publish(token, app.id);
  const row = await readVersionRow(owner.tenantId, app.id, published.publishedSchemaVersion);
  assert.equal(row.migration_is_null, true, 'new row must be SQL NULL — the old report must not be inherited');
  assert.equal(row.migration_type, null);
});

test('T-COL-9b failure atomicity: failed publish commits neither report, validated event, nor pointer move', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'tcol-9b-fail');
  const base = `/apps/${app.id}`;
  const call = (status, method, path, body) => expectRequest(status, base + path, { method, token, body });
  await call(201, 'POST', '/records', { data: {} });
  await call(201, 'POST', '/fields', { name: 'Req', code: 'req', type: 'text', required: true });
  const before = await readVersionRow(owner.tenantId, app.id, 1);
  const blocked = await request(base + '/publish', { method: 'POST', token, body: {} });
  assert.equal(blocked.status, 409, 'precondition: publish must fail on the required-field problem');
  const after = await withDb(async (db) => (await db.query(
    'SELECT published_schema_version AS pub, draft_schema_version AS draft FROM apps WHERE tenant_id = $1 AND id = $2',
    [owner.tenantId, app.id])).rows[0]);
  assert.equal(after.pub, 1, 'pointer must not move');
  assert.ok(after.draft, 'draft must stay open');
  const rows = await withDb(async (db) => (await db.query(
    'SELECT count(*)::int AS n FROM app_versions WHERE tenant_id = $1 AND app_id = $2',
    [owner.tenantId, app.id])).rows[0]);
  // 行数口径修正（2026-12-09）：加字段已合法打开草稿行 v2（草稿即一行是本
  // 系统的版本模型），原子性指的是发布失败不得新增「发布产物」行——总数
  // 恰为 v1 已发布行 + v2 未动草稿行，且不得出现 v3。
  assert.equal(rows.n, 2, 'no partial version row may be committed (v1 published + the still-open v2 draft only)');
  assert.deepEqual(await readVersionRow(owner.tenantId, app.id, 1), before);
  const validated = await readAuditEvents(owner.tenantId, app.id, 'app-version.validated');
  assert.equal(validated.length, 0, 'no validated event may be committed for a failed publish');
});

/* ================= T-COL-9c：省略不能被认证（FIX2 §5 反例 9c） ================= */
test('T-COL-9c a row without the migrationReport key is rejected by L1', async () => {
  const builder = requireBuilder();
  assert.equal(typeof builder.assertCompleteVersionRow, 'function');
  const row = await callBuilder(builder, fullBuilderInput());
  assert.ok('migrationReport' in row && row.migrationReport === null,
    'builder output must carry the migrationReport key explicitly set to null');
  delete row.migrationReport; // FIX2 §5 9c「删去 migrationReport 键」在行对象层的形态
  assert.throws(() => builder.assertCompleteVersionRow(row), /migrationReport/,
    'L1 must reject a row whose migrationReport key was omitted — omission is only visible at this layer (FIX2 §4.3)');
});

/* ---------- 原生 SQL 工具（0088 / L3 用例共用） ---------- */
async function rawInsertAttempt(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try {
    await client.query('BEGIN');
    await fn(client);
    await client.query('COMMIT');
    return null; // 落库成功（无错误）
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return error;
  } finally { await client.end(); }
}
async function insertBirthEvent(client, { tenantId, appId, actorId, action, version, migrationReport, componentHashes: hashes }) {
  // M-01 alignment (track A rework): the 0088 trigger now requires the
  // birth event to be bound to the inserting transaction (birthTxid,
  // filled in SQL-side from txid_current()) and to declare the eight
  // component hashes of the row actually inserted. insertVersionRowRaw
  // only sets migration_report, so the row carries the DB-default (empty)
  // components and the manifest defaults to their hashes.
  const manifest = hashes ?? Object.fromEntries(
    COMPONENTS.map(({ component, empty }) => [component, componentHash(empty)]));
  await client.query(
    `INSERT INTO space_audit_events (tenant_id, id, space_id, app_id, actor_id, action, details)
     VALUES ($1, $2, NULL, $3, $4, $5, ($6::jsonb || jsonb_build_object('birthTxid', txid_current()::text)))`,
    [tenantId, randomUUID(), appId, actorId, action,
     JSON.stringify({ version, kind: 'draft', componentHashes: manifest, migrationReport })]);
}
async function insertVersionRowRaw(client, { tenantId, appId, version, migrationReportSql }) {
  await client.query(
    `INSERT INTO app_versions (tenant_id, app_id, version, migration_report)
     VALUES ($1, $2, $3, ${migrationReportSql})`,
    [tenantId, appId, version]);
}
async function freshAppRow() {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'tcol-raw');
  return { owner, app };
}

test('T-COL-9c raw SQL insert without a birth event is rejected by the 0088 trigger', async () => {
  const { owner, app } = await freshAppRow();
  const error = await rawInsertAttempt((client) => insertVersionRowRaw(client,
    { tenantId: owner.tenantId, appId: app.id, version: 999, migrationReportSql: 'NULL' }));
  assert.ok(error, '0088 trigger must RAISE on a version row with no birth event (W1)');
  assert.equal(await readVersionRow(owner.tenantId, app.id, 999), null, 'row must not land');
});

/* ================= T-COL-9d：旧报告不得克隆（FIX2 §5 反例 9d） ================= */
test('T-COL-9d(1) a non-null migrationReport is rejected at L1 (row leg + builder-input leg)', async () => {
  const builder = requireBuilder();
  const report = {
    strategy: 'clear-optional', actorId: randomUUID(), occurredAt: new Date().toISOString(),
    migrated: 1, failed: 0, incompatibleValues: [],
  };
  // 行对象腿：携带非空报告的行对象必被 L1 拒绝（设计与主轨实现一致）
  const row = await callBuilder(builder, fullBuilderInput());
  assert.throws(() => builder.assertCompleteVersionRow({ ...row, migrationReport: report }),
    /migrationReport/, 'L1 must reject a row carrying a non-null migrationReport');
  // 构建器入参腿：FIX2 §5 9d① 要求入参携带非空报告即拒绝。
  // 【冲突登记】主轨现实现忽略入参 migrationReport 并强制输出 null——本腿按设计断言
  // 拒绝，与现实现不一致时以失败暴露待主轨裁决，不放宽（施工单 §4）。
  const input = { ...fullBuilderInput(), migrationReport: report };
  await assert.rejects(() => callBuilder(builder, input), /migrationReport/,
    'design FIX2 9d(1): builder input carrying a non-null migrationReport must be rejected');
  assert.equal(await readVersionRow(input.tenantId, input.appId, input.version), null);
});

test('T-COL-9d(2) draft from a reported version publishes (no plan) to a NULL report row', async () => {
  // 与 9b(ii) 同断言、独立构造（FIX2 §5 9d② 的回归锁定口径）
  const { owner, token, app, call } = await appWithMigrationReport();
  const me = { kind: 'user', id: owner.userId };
  await call(200, 'PUT', '/draft/acl', { app: [{ action: 'view', subject: me }], record: [], field: [] });
  const published = await publish(token, app.id);
  const row = await readVersionRow(owner.tenantId, app.id, published.publishedSchemaVersion);
  assert.equal(row.migration_is_null, true);
});

test("T-COL-9d(3) raw insert with an object report but a built event declaring 'none' is rejected", async () => {
  const { owner, app } = await freshAppRow();
  const error = await rawInsertAttempt(async (client) => {
    await insertBirthEvent(client, {
      tenantId: owner.tenantId, appId: app.id, actorId: owner.userId,
      action: 'app-version.built', version: 999, migrationReport: { state: 'none' },
    });
    await insertVersionRowRaw(client, {
      tenantId: owner.tenantId, appId: app.id, version: 999,
      migrationReportSql: `'{"strategy":"x"}'::jsonb`,
    });
  });
  assert.ok(error, "trigger must RAISE when state='none' but the row carries a report (W1 rule 2)");
  assert.equal(await readVersionRow(owner.tenantId, app.id, 999), null, 'whole transaction must roll back');
});

test("T-COL-9d(4) imported event declaring 'none' while the row carries a source report is rejected", async () => {
  const { owner, app } = await freshAppRow();
  const error = await rawInsertAttempt(async (client) => {
    await insertBirthEvent(client, {
      tenantId: owner.tenantId, appId: app.id, actorId: owner.userId,
      action: 'app-version.imported', version: 999, migrationReport: { state: 'none' },
    });
    await insertVersionRowRaw(client, {
      tenantId: owner.tenantId, appId: app.id, version: 999,
      migrationReportSql: `'{"strategy":"source"}'::jsonb`,
    });
  });
  assert.ok(error, 'trigger must RAISE on imported state mismatch (W1 rule 2)');
  assert.equal(await readVersionRow(owner.tenantId, app.id, 999), null);
});

/* ================= 0088 单列（DB 层负例；迁移本身归轨道②/主轨 W1） ================= */
test('0088 birth-certificate trigger exists on app_versions', async () => {
  const rows = await withDb(async (db) => (await db.query(
    `SELECT tgname FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
      WHERE c.relname = 'app_versions' AND NOT t.tgisinternal`)).rows);
  assert.ok(rows.length >= 1, '待 0088: app_versions must carry the birth-certificate trigger');
});

test("0088 jsonb 'null' migration_report is rejected under any declared state", async () => {
  const { owner, app } = await freshAppRow();
  const error = await rawInsertAttempt(async (client) => {
    await insertBirthEvent(client, {
      tenantId: owner.tenantId, appId: app.id, actorId: owner.userId,
      action: 'app-version.built', version: 999, migrationReport: { state: 'none' },
    });
    await insertVersionRowRaw(client, {
      tenantId: owner.tenantId, appId: app.id, version: 999, migrationReportSql: `'null'::jsonb`,
    });
  });
  assert.ok(error, "jsonb 'null' is an illegal state and must RAISE (FIX2 §2/§4)");
  assert.equal(await readVersionRow(owner.tenantId, app.id, 999), null);
});

test("0088 imported 'source' state requires the declared md5 hash of the report text", async () => {
  const { owner, app } = await freshAppRow();
  // 正向对照：声明 hash 与 DB 现取 md5 一致 → 放行
  const okError = await rawInsertAttempt(async (client) => {
    const { rows } = await client.query(`SELECT md5('{"strategy":"source"}'::jsonb::text) AS h`);
    await insertBirthEvent(client, {
      tenantId: owner.tenantId, appId: app.id, actorId: owner.userId,
      action: 'app-version.imported', version: 998,
      migrationReport: { state: 'source', hash: rows[0].h, source: { tenantId: owner.tenantId, appId: app.id, version: 1 } },
    });
    await insertVersionRowRaw(client, {
      tenantId: owner.tenantId, appId: app.id, version: 998,
      migrationReportSql: `'{"strategy":"source"}'::jsonb`,
    });
  });
  assert.equal(okError, null, "state='source' with a matching md5 must be accepted");
  // 负例：hash 不符 → RAISE
  const badError = await rawInsertAttempt(async (client) => {
    await insertBirthEvent(client, {
      tenantId: owner.tenantId, appId: app.id, actorId: owner.userId,
      action: 'app-version.imported', version: 999,
      migrationReport: { state: 'source', hash: 'deadbeef', source: { tenantId: owner.tenantId, appId: app.id, version: 1 } },
    });
    await insertVersionRowRaw(client, {
      tenantId: owner.tenantId, appId: app.id, version: 999,
      migrationReportSql: `'{"strategy":"source"}'::jsonb`,
    });
  });
  assert.ok(badError, "state='source' with a mismatched hash must RAISE (W1 rule 2)");
  assert.equal(await readVersionRow(owner.tenantId, app.id, 999), null);
});
