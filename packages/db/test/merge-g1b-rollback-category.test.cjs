// Permanent regression: rollback across a category change (G1 #6, merged
// semantics). Origin: the cross-batch merge G1b probe (merge-evidence/
// merge-g1b-probe.test.cjs), promoted to the standing db suite by the
// 2026-12-10 merge-candidate review verdict, section 5 / condition 1
// (MERGE-CANDIDATE-REVIEW-VERDICT-20261210.md).
//
// Locked semantics: a rollback row copies the TARGET version row, so its
// category_configuration is restored with the target version. It must NOT
// fall back to the column default ({"nodes":[],"enabled":false}) -- the
// pre-merge batch-1 direct-insert behaviour silently dropped both the old
// and the new category on rollback (A and B both lost).
//
// Scenario: v2 carries category A; v3 carries category B (+ a view, to make
// the display rollback permissible). Roll back to v2; the new row (v4) must
// carry category A again, byte-identical to the v2 row.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { Client } = require('pg');
const { addField, configureRuntime, createApp, expectRequest, login, provision, publish } = require('./support.cjs');

configureRuntime();

test('G1b regression: rollback restores target version category_configuration', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'g1b');
  const catA = randomUUID(); const catB = randomUUID();
  // draft v2: category A
  await addField(token, app.id, 'f1', 'text');
  await expectRequest(200, `/apps/${app.id}/draft/categories`, { token, method: 'PUT',
    body: { enabled: true, nodes: [{ id: catA, name: 'A', parentId: null, sortOrder: 0 }] } });
  await publish(token, app.id);
  // draft v3: category B + a view
  await addField(token, app.id, 'f2', 'text');
  await expectRequest(200, `/apps/${app.id}/draft/categories`, { token, method: 'PUT',
    body: { enabled: true, nodes: [{ id: catB, name: 'B', parentId: null, sortOrder: 0 }] } });
  await expectRequest(201, `/apps/${app.id}/draft/views`, { token, method: 'POST',
    body: { name: 'g1bview', columns: [], conditions: [] } });
  await publish(token, app.id);
  // roll back to v2
  const rolled = await expectRequest(201, `/apps/${app.id}/rollback-display`, { token, method: 'POST',
    body: { expectedCurrentVersion: 3, expectedTargetVersion: 2 } });
  assert.ok(rolled);
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query(
      `SELECT version, category_configuration FROM app_versions
        WHERE tenant_id = $1 AND app_id = $2 ORDER BY version`,
      [owner.tenantId, app.id]);
    assert.equal(rows.length, 4);
    const byVersion = new Map(rows.map((row) => [row.version, row.category_configuration]));
    // Sanity: the scenario really crossed a category change.
    assert.equal(byVersion.get(2).nodes[0].id, catA);
    assert.equal(byVersion.get(3).nodes[0].id, catB);
    // Locked merged semantics: v4 equals the target row (v2), category A restored.
    assert.deepEqual(byVersion.get(4), byVersion.get(2));
    assert.equal(byVersion.get(4).nodes[0].id, catA);
    // And it is not the silent-loss column default.
    assert.notDeepEqual(byVersion.get(4), { nodes: [], enabled: false });
  } finally {
    await client.end();
  }
});
