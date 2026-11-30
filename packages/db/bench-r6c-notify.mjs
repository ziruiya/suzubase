// R6-6C benchmark: large-space notification expansion.
// Measures (a) full member expansion of an organization subject inside a
// space (the expandSpaceUsers shape: descendants + active member select)
// and (b) the chunked notification insert fan-out used for deliveries, at
// 1000 and 5000 members. Runs against the CI test database with its own
// tenant and cleans up afterwards.
// Usage: node packages/db/bench-r6c-notify.mjs
// Env: ADMIN_DATABASE_URL (test db), SAMPLES (default 3)
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';

const SAMPLES = Number(process.env.SAMPLES ?? 3);
const TENANT = randomUUID();
const ORG = randomUUID();
const SPACE = randomUUID();
const ADMIN = randomUUID();

const db = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
await db.connect();

async function seed(members) {
  await db.query(
    `DELETE FROM tenant_members WHERE tenant_id=$1
     AND user_id IN (SELECT id FROM users WHERE tenant_id=$1 AND email LIKE 'bulkb%@example.test')`, [TENANT]);
  await db.query("DELETE FROM users WHERE tenant_id=$1 AND email LIKE 'bulkb%@example.test'", [TENANT]);
  await db.query(
    `INSERT INTO users (tenant_id, id, email)
     SELECT $1, gen_random_uuid(), 'bulkb' || g || '@example.test' FROM generate_series(1,$2) g`,
    [TENANT, members]);
  await db.query(
    `INSERT INTO tenant_members (tenant_id, user_id, organization_id)
     SELECT $1, id, $2 FROM users WHERE tenant_id=$1 AND email LIKE 'bulkb%@example.test'`,
    [TENANT, ORG]);
}

async function expansionMs() {
  const started = performance.now();
  const rows = await db.query(
    `WITH RECURSIVE descendants AS (
       SELECT id FROM organizations WHERE tenant_id=$1 AND id=$2
       UNION ALL
       SELECT o.id FROM organizations o JOIN descendants d
         ON o.tenant_id=$1 AND o.parent_id=d.id
     )
     SELECT user_id FROM tenant_members
     WHERE tenant_id=$1 AND disabled_at IS NULL AND organization_id IN (SELECT id FROM descendants)`,
    [TENANT, ORG]);
  return { ms: performance.now() - started, expanded: rows.length };
}

async function fanoutMs(recipients) {
  const eventId = randomUUID();
  const started = performance.now();
  let inserted = 0;
  for (let offset = 0; offset < recipients.length; offset += 500) {
    const chunk = recipients.slice(offset, offset + 500);
    const values = [];
    const params = [];
    chunk.forEach((userId, i) => {
      const base = i * 7;
      values.push(`($1,'SPACE',NULL,NULL,NULL,$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},'SPACE_TOPIC_NOTIFY',NULL,$${base + 8},now(),'skipped')`);
      params.push(userId, eventId, 'space-topic:bench', 'Bench', 'Bench body',
        'space-notify:' + eventId + ':' + userId, JSON.stringify({ bench: true }));
    });
    const result = await db.query(
      `INSERT INTO notifications (tenant_id, source_type, app_id, record_id, event_id, user_id,
        source_event_id, rule_key, title, body, dedup_key, event_type, target_role, payload, occurred_at, email_state)
       VALUES ${values.join(',')} ON CONFLICT DO NOTHING`, [TENANT, ...params]);
    inserted += result.rowCount ?? 0;
  }
  const ms = performance.now() - started;
  await db.query('DELETE FROM notifications WHERE tenant_id=$1 AND source_event_id=$2', [TENANT, eventId]);
  return { ms, inserted };
}

try {
  await db.query('INSERT INTO tenants (id, name) VALUES ($1,$2)', [TENANT, 'Bench R6C']);
  await db.query('INSERT INTO users (tenant_id, id, email) VALUES ($1,$2,$3)', [TENANT, ADMIN, 'owner@example.test']);
  await db.query('INSERT INTO tenant_members (tenant_id, user_id, is_admin) VALUES ($1,$2,true)', [TENANT, ADMIN]);
  await db.query('INSERT INTO organizations (tenant_id, id, name) VALUES ($1,$2,$3)', [TENANT, ORG, 'bench-org']);
  await db.query('INSERT INTO spaces (tenant_id, id, name, visibility, created_by) VALUES ($1,$2,$3,$4,$5)',
    [TENANT, SPACE, 'bench-space', 'members-only', ADMIN]);
  await db.query(
    `INSERT INTO space_members (tenant_id, space_id, subject_kind, subject_id, role, include_descendants)
     VALUES ($1,$2,'organization',$3,'member',true)`, [TENANT, SPACE, ORG]);
  const report = { tenant: TENANT, samples: SAMPLES, sizes: {} };
  for (const size of [1000, 5000]) {
    await seed(size);
    const memberIds = (await db.query(
      'SELECT user_id FROM tenant_members WHERE tenant_id=$1 AND organization_id=$2 LIMIT $3',
      [TENANT, ORG, size])).rows.map((row) => row.user_id);
    const expansion = [];
    const fanout = [];
    for (let i = 0; i < SAMPLES; i++) {
      expansion.push(await expansionMs());
      fanout.push(await fanoutMs(memberIds));
    }
    report.sizes[size] = { expansion, fanout };
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  await db.query('DELETE FROM notifications WHERE tenant_id=$1', [TENANT]);
  await db.query('DELETE FROM space_members WHERE tenant_id=$1', [TENANT]);
  await db.query('DELETE FROM spaces WHERE tenant_id=$1', [TENANT]);
  await db.query('DELETE FROM tenant_members WHERE tenant_id=$1', [TENANT]);
  await db.query('DELETE FROM organizations WHERE tenant_id=$1', [TENANT]);
  await db.query('DELETE FROM users WHERE tenant_id=$1', [TENANT]);
  await db.query('DELETE FROM tenants WHERE id=$1', [TENANT]);
  await db.end();
}
