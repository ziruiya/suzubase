"use strict";
// CORE-B5 regression (defect recorded in DEPLOY-RECORD-COREB3-20261220.md):
// purge_application_data (migration 0076) deleted app_versions before
// csv_jobs, but csv_jobs references app_versions through
// csv_jobs_tenant_id_app_id_schema_version_..._fk (migration 0014), so
// purging any application that had been through a CSV import always
// failed with an FK violation and the task fell to FAILED_RETRYABLE.
// Migration 0129 re-issues the function with csv_jobs deleted first.
// These tests pin the behaviour end to end: a CSV-created application
// (which really carries a csv_jobs row) must purge to COMPLETED.
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { Client } = require("pg");
const { test } = require("node:test");
const { expectRequest, login, provision } = require("./support.cjs");

const b64 = (text) => Buffer.from(text, "utf8").toString("base64");
const digestOf = (bytes, columns) => createHash("sha256")
  .update(Buffer.concat([bytes, Buffer.from([10]), Buffer.from(JSON.stringify(columns), "utf8")]))
  .digest("hex");
const confirmed = (preview) => preview.columns.map(({ header, name, type }) => ({ header, name, type }));

async function withSql(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}
const countFor = (tenantId, appId, table) => withSql(async (db) => {
  const { rows } = await db.query(
    "SELECT count(*)::int AS n FROM " + table + " WHERE tenant_id = $1 AND app_id = $2",
    [tenantId, appId]);
  return rows[0].n;
});

const CSV = ["顧客名,単価,数量", "試験顧客A,250,4", "試験顧客B,100,2"].join("\n");

async function createCsvApp(token) {
  const preview = await expectRequest(201, "/app-creation/preview", {
    method: "POST", token, body: { kind: "csv", contentBase64: b64(CSV) },
  });
  const columns = confirmed(preview);
  const created = await expectRequest(201, "/app-creation", {
    method: "POST", token,
    body: {
      kind: "csv", contentBase64: b64(CSV), name: "見積取込B5",
      requestDigest: digestOf(Buffer.from(CSV, "utf8"), columns), columns,
    },
  });
  assert.equal(created.import.imported, 2);
  assert.equal(created.import.failed, 0);
  return created.app;
}

test("B5-PURGE-01: an application created by CSV import purges to COMPLETED", async () => {
  const identity = await provision({ canManageRecycleBin: true, isAdmin: true });
  const token = await login(identity);
  const app = await createCsvApp(token);

  // The precondition that used to break purge: a csv_jobs row points at
  // one of the application schema versions.
  assert.ok(await countFor(identity.tenantId, app.id, "csv_jobs") >= 1,
    "CSV-created app carries at least one csv_jobs row");
  assert.ok(await countFor(identity.tenantId, app.id, "app_versions") >= 1);

  await expectRequest(200, "/apps/" + app.id, { method: "DELETE", token });
  const task = await expectRequest(201, "/apps/" + app.id + "/purge-tasks", {
    method: "POST", token, body: {},
  });
  const done = await expectRequest(201, "/apps/" + app.id + "/purge-tasks/" + task.id + "/execute", {
    method: "POST", token, body: {},
  });
  assert.equal(done.status, "COMPLETED", "purge of a CSV-imported app completes");

  assert.equal(await countFor(identity.tenantId, app.id, "csv_jobs"), 0);
  assert.equal(await countFor(identity.tenantId, app.id, "app_versions"), 0);
  const remaining = await withSql(async (db) => {
    const { rows } = await db.query(
      "SELECT count(*)::int AS n FROM apps WHERE tenant_id = $1 AND id = $2",
      [identity.tenantId, app.id]);
    return rows[0].n;
  });
  assert.equal(remaining, 0, "application row is gone after purge");
});

test("B5-PURGE-02: the deployed function deletes csv_jobs before app_versions", async () => {
  const definition = await withSql(async (db) => {
    const { rows } = await db.query(
      "SELECT pg_get_functiondef('public.purge_application_data(uuid, uuid, uuid, uuid)'::regprocedure) AS def");
    return rows[0].def;
  });
  const csvAt = definition.indexOf("DELETE FROM csv_jobs");
  const versionsAt = definition.indexOf("DELETE FROM app_versions");
  assert.ok(csvAt >= 0 && versionsAt >= 0, "both deletes are present");
  assert.ok(csvAt < versionsAt,
    "csv_jobs delete (offset " + csvAt + ") precedes app_versions delete (offset " + versionsAt + ")");
});
