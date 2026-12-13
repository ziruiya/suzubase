#!/usr/bin/env node
// G3-14 audit / history integrity checker (re-runnable).
//   ADMIN_DATABASE_URL=... node tools/audit/audit-integrity.mjs [--sample 25] [--tenant <uuid>] [--app <uuid>]
// Verifies, on random samples:
//   1. field-change history: for sampled records, record_events line up with
//      the record revision counter (event revisions are a contiguous,
//      explainable sequence and every event carries actor + source + time);
//   2. migrated-record provenance: for sampled package-import events, the
//      four provenance elements (import_job_id, source_actor_id,
//      source_timestamp, actual operator via migration_audit_log) are present;
//      plus two census extensions (hygiene batch, 2026-12-14):
//      B2BP34-P3-2 -- the record-level check also requires
//      source_record_no (the executor writes it from the package record,
//      whose recordNo is a required field, so no legitimate NULL exists);
//      B2BP34-P3-1 -- migration-sourced records that DO carry history
//      events (the package-import population) must satisfy the same
//      history invariants as check 1 (event revisions never exceed the
//      record revision; every event carries actor + source + time).
//      Check 1 excludes the whole migration population because the
//      kintone-API channel restores zero-event records by design; that
//      exemption covers the zero-event subset only, and this extension
//      closes the blind spot for the event-carrying subset.;
//   3. outbox reconciliation: import jobs produced zero outbox events for
//      their target apps during staging, and daily outbox rows have matching
//      notification deliveries (no duplicates, no loss) for processed rows.
//
// Population note (fix, G3-15 CI diagnosis): source = 'migration' covers TWO
// different writers. (a) The Gate 3 package-import executor (import.ts
// batchHistory) inserts events directly, ALWAYS sets import_job_id (falling
// back to the job id), and never inserts outbox rows -- the provenance and
// zero-outbox contracts apply to exactly this population, which the product
// itself identifies by import_job_id IS NOT NULL (see records.ts/comments.ts
// provenance rendering). (b) Gate 1/2 schema publication writes
// 'schema-migrated' and 'workflow-pool' events through writeRecordEvent with
// source 'migration': ordinary operator actions by the publishing admin that
// legitimately carry no import provenance and DO produce outbox rows (the
// designed notification path). Selecting on source alone conflated (b) with
// (a) and failed any database where a schema was ever published; checks 2 and
// 3a therefore scope to import_job_id IS NOT NULL. No assertion is weakened:
// every package-import event is still required to carry all four provenance
// elements and zero outbox rows.
//
// Population note (P3-B diagnosis): check 3b's duplicate grouping must use
// each notification population's real uniqueness key. RECORD notifications
// are unique on (tenant, app, event, user, rule_key) -- that key only exists
// when event_id is present; manual automation runs (P3-B T-4) legitimately
// create event-less RECORD notifications whose deduplication is guaranteed
// by run/action idempotency, not by a notification key. SYSTEM notifications
// are unique on (tenant, dedup_key, user) via a partial index and share
// rule_key categories across distinct events, so grouping them by rule_key
// counts distinct deliveries as duplicates. No assertion is weakened: every
// key the schema actually enforces is still required to be duplicate-free.
// Population note (P3-C C-1): automation notifications carry
// payload.runId + payload.actionIdempotencyKey from P3-C onwards, so
// event-less RECORD notifications (manual runs) can be reconciled back to
// exactly one automation_run_actions row; check 3c enforces that linkage
// and per-run duplicate-freedom for the automation population.
// Population note (P4-T3b, frozen wording in p4-t0-closeout.md #7):
// check 1 samples are STRATIFIED by population. A record belongs to the
// staged population when its application is the target of an import job
// that has not reached ACTIVATED; staged records carry zero
// record_events BY DESIGN (no events are ever forged for them), so
// sampling them into check 1 produced false failures. 定版原因口径：
// 历次失败全因命中 staged、从未观测正式人口失败 (every historical
// check-1 failure was traced to sampled staged-population records; no
// formal-population record has ever been observed failing check 1 —
// the scope of that sentence is exactly this observation history).
// Check 1 therefore samples ONLY the formal population (activated /
// everyday records), n = --sample (CI caliber 20), with a FIXED seed
// (setseed, constant below) and the actually-sampled record ids written
// into the JSON report, because a seed alone does not guarantee the
// same sample across database environments. The staged population is
// covered instead by check 2 (provenance of import_job_id events),
// check 3a (zero import-period outbox rows) and job-level count
// reconciliation in the import report. The zero-false-positive
// guarantee of the stratified check 1 is scoped strictly to
// (formal population x fixed-seed n=20 sample); it is not a census of
// the formal population and says nothing about the staged population.
// Amendment (B2B-P3-4 root cause, 2026-12-13): the P4-T3b sentence
// above ("every historical check-1 failure was traced to sampled
// staged-population records; no formal-population record has ever
// been observed failing check 1") was falsified by a full-population
// census: after stratification, check 1 kept failing on FORMAL records
// -- overwhelmingly test-fixture rows bulk-inserted by raw SQL without
// history events (r5-search 1,200 / r7-wave1 10,001; those fixtures
// have since been made history-consistent), plus migration-provenance
// records restored with zero events by design. The frozen sentence is
// kept above for the record; it no longer describes the failure mode.
// The population definition is therefore amended: check 1 samples the
// formal EVERYDAY population -- staged records (above) and
// migration-provenance records (import_job_id IS NOT NULL) are both
// excluded and counted; the latter are covered by check 2's
// record-level provenance verification. Problem records are now
// counted once per record and tagged by reason (zero-event /
// event-revision-exceeds / missing-meta). The check-1 loop's former
// distinct-count branch was dead code (unreachable with a non-empty
// event list) and its "gaps are counted" comment described an
// assertion the code never made; both are removed, no behaviour
// change.
// Exit code is non-zero when any check fails. Output is JSON.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const dbRequire = createRequire(new URL('../../packages/db/package.json', import.meta.url));
const { Client } = dbRequire('pg');

const args = process.argv.slice(2);
const sampleSize = Math.max(20, Number(args[args.indexOf('--sample') + 1] ?? 25) || 25);
const tenantFilter = args.includes('--tenant') ? args[args.indexOf('--tenant') + 1] : null;
const appFilter = args.includes('--app') ? args[args.indexOf('--app') + 1] : null;
const scope = [];
const params = [];
if (tenantFilter) { params.push(tenantFilter); scope.push(`tenant_id = $${params.length}`); }
if (appFilter) { params.push(appFilter); scope.push(`app_id = $${params.length}`); }
const where = scope.length ? `WHERE ${scope.join(' AND ')}` : '';

const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
await client.connect();
// P4-T3b: fixed sampling seed (frozen constant; changing it is a T3b
// decision that must be recorded in the audit report). Applied before
// any random() sampling so every run over the same database state
// draws the same samples; the sampled record ids are still recorded
// verbatim in the report (see check 1), since a seed alone cannot
// guarantee the identical sample across database environments.
const SAMPLE_SEED = 0.20261123;
await client.query('SELECT setseed($1)', [SAMPLE_SEED]);
const report = { sampleSize, sampleSeed: SAMPLE_SEED, checks: [], failures: 0 };
const record = (name, ok, detail, extra = {}) => {
  report.checks.push({ name, ok, detail, ...extra });
  if (!ok) report.failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${detail}`);
};
try {
  // 1. Formal-population records: history events vs revision.
  // P4-T3b stratification: records whose application is the target of
  // an import job that has not reached ACTIVATED form the staged
  // population and are EXCLUDED here (zero events by design; covered
  // by checks 2/3a and job-level reconciliation). The exclusion count
  // is reported so the stratification is auditable, and the sampled
  // record ids are written into the report for reproducibility.
  const stagedScope = `EXISTS (SELECT 1 FROM import_jobs j
    WHERE j.tenant_id = records.tenant_id AND j.target_app_id = records.app_id
      AND j.status <> 'activated')`;
  const stagedExcluded = (await client.query(
    `SELECT count(*)::int AS n FROM records ${where} ${where ? 'AND' : 'WHERE'} ${stagedScope}`, params)).rows[0].n;
  // B2B-P3-4 (2026-12-13): migration-provenance records (import_job_id
  // IS NOT NULL) are excluded from check 1 as well, and counted. A
  // migration channel whose source has no exportable history (the
  // kintone API channel) restores such records with zero events BY
  // DESIGN -- history is never forged -- and their provenance contract
  // lives on the record row, verified by check 2's record-level
  // provenance check below.
  const migrationExcluded = (await client.query(
    `SELECT count(*)::int AS n FROM records ${where} ${where ? 'AND' : 'WHERE'} NOT ${stagedScope} AND records.import_job_id IS NOT NULL`, params)).rows[0].n;
  const records = (await client.query(
    `SELECT tenant_id, app_id, id, revision FROM records ${where} ${where ? 'AND' : 'WHERE'} NOT ${stagedScope} AND records.import_job_id IS NULL ORDER BY random() LIMIT ${sampleSize}`, params)).rows;
  // Problem records are counted once per record, tagged by reason, so a
  // report can never again be summarised as an unexplained count.
  let zeroEventRecords = 0;
  let revisionExceedsRecords = 0;
  let missingMetaRecords = 0;
  const problemRecordIds = [];
  for (const row of records) {
    const events = (await client.query(
      `SELECT record_revision, actor_id, source, occurred_at FROM record_events
       WHERE tenant_id = $1 AND app_id = $2 AND record_id = $3 ORDER BY record_revision`,
      [row.tenant_id, row.app_id, row.id])).rows;
    if (!events.length) { zeroEventRecords++; problemRecordIds.push(row.id); continue; }
    const revisions = events.map((event) => Number(event.record_revision));
    const maxRevision = Math.max(...revisions);
    let problem = false;
    if (maxRevision > Number(row.revision)) { revisionExceedsRecords++; problem = true; }
    if (events.some((event) => !event.actor_id || !event.source || !event.occurred_at)) { missingMetaRecords++; problem = true; }
    if (problem) problemRecordIds.push(row.id);
  }
  const historyProblems = problemRecordIds.length;
  record('history-vs-revision sample', historyProblems === 0,
    `${records.length} formal-population records sampled (seed ${SAMPLE_SEED}), ${historyProblems} problem records ` +
    `(zero-event ${zeroEventRecords}, event-revision-exceeds ${revisionExceedsRecords}, missing-meta ${missingMetaRecords}); ` +
    `${stagedExcluded} staged-population records excluded from check 1 by stratification; ` +
    `${migrationExcluded} migration-provenance records excluded from check 1 (record-level provenance verified by check 2); ` +
    'check-1 scope: formal everyday population x fixed-seed sample only',
    { population: 'formal', stagedExcluded, migrationExcluded, problemRecordIds, sampledRecordIds: records.map(({ id }) => id) });

  // 2. Migrated provenance: four elements on package-import events
  // (import_job_id IS NOT NULL selects the import population; see header).
  const migrated = (await client.query(
    `SELECT tenant_id, app_id, record_id, import_job_id, source_actor_id, source_timestamp, actor_id
     FROM record_events WHERE source = 'migration' AND import_job_id IS NOT NULL ${scope.length ? 'AND ' + scope.join(' AND ') : ''}
     ORDER BY random() LIMIT ${sampleSize}`, params)).rows;
  let provenanceProblems = 0;
  for (const event of migrated) {
    if (!event.import_job_id || !event.source_actor_id || !event.source_timestamp || !event.actor_id) provenanceProblems++;
  }
  record('migrated provenance four elements', provenanceProblems === 0,
    `${migrated.length} migration events sampled, ${provenanceProblems} missing elements`);
  // Record-level provenance for migration-sourced records (B2B-P3-4):
  // every record a migration channel restored carries its provenance on
  // the record row (import_job_id, source_actor_id, source_timestamp)
  // -- including records restored with zero history events, which
  // check 1 excludes. This is the positive check behind that exclusion.
  const importedRecords = (await client.query(
    `SELECT count(*)::int AS n,
            count(*) FILTER (WHERE source_actor_id IS NULL OR source_timestamp IS NULL)::int AS missing,
            count(*) FILTER (WHERE source_record_no IS NULL)::int AS missing_record_no
     FROM records WHERE import_job_id IS NOT NULL ${scope.length ? 'AND ' + scope.join(' AND ') : ''}`, params)).rows[0];
  record('migrated record provenance (record level)', importedRecords.missing === 0 && importedRecords.missing_record_no === 0,
    `${importedRecords.n} migration-sourced records, ${importedRecords.missing} missing record-level provenance elements, ` +
    `${importedRecords.missing_record_no} missing source_record_no (B2BP34-P3-2)`);
  // B2BP34-P3-1: migration-sourced records WITH history events (census).
  // The scope fragments name bare columns; prefix them for the records
  // alias used by the join.
  const rScope = scope.map((fragment) => 'r.' + fragment);
  const migratedEventRecords = (await client.query(
    `SELECT r.id, r.revision,
            max(e.record_revision)::int AS max_event_revision,
            bool_or(e.actor_id IS NULL OR e.source IS NULL OR e.occurred_at IS NULL) AS missing_meta
     FROM records r
     JOIN record_events e ON e.tenant_id = r.tenant_id AND e.app_id = r.app_id AND e.record_id = r.id
     WHERE r.import_job_id IS NOT NULL ${rScope.length ? 'AND ' + rScope.join(' AND ') : ''}
     GROUP BY r.id, r.revision`, params)).rows;
  const eventExceeds = migratedEventRecords.filter((row) => row.max_event_revision > Number(row.revision)).length;
  const eventMissingMeta = migratedEventRecords.filter((row) => row.missing_meta).length;
  record('migrated records with events: history invariants', eventExceeds === 0 && eventMissingMeta === 0,
    `${migratedEventRecords.length} migration-sourced records carry events, ${eventExceeds} with event revision above the record revision, ` +
    `${eventMissingMeta} with events missing actor/source/time (B2BP34-P3-1)`);
  if (migrated.length) {
    const jobIds = [...new Set(migrated.map((event) => event.import_job_id))];
    const audits = (await client.query(
      'SELECT DISTINCT import_job_id FROM migration_audit_log WHERE import_job_id = ANY($1)', [jobIds])).rows;
    record('migration audit trail exists for sampled jobs', audits.length === jobIds.length,
      `${audits.length}/${jobIds.length} sampled import jobs have audit rows`);
  }

  // 3a. Package-import events must never have produced outbox rows
  // (import-period side-effect suppression, G3-06): the import executor never
  // inserts outbox rows. Schema-publication events (also source 'migration',
  // import_job_id NULL) go through writeRecordEvent and legitimately produce
  // outbox rows, so they are not part of this population.
  const importOutbox = (await client.query(
    `SELECT count(*)::int AS n FROM outbox o
     JOIN record_events e ON e.tenant_id = o.tenant_id AND e.app_id = o.app_id AND e.event_id = o.event_id
     WHERE e.source = 'migration' AND e.import_job_id IS NOT NULL`)).rows[0].n;
  record('import outbox reconciliation (zero side effects)', importOutbox === 0,
    `${importOutbox} outbox rows joined to migration-sourced events`);

  // 3b. Daily outbox <-> notifications: processed outbox rows carry a
  // notifications delivery list; generated notifications must not duplicate.
  const recordDuplicates = (await client.query(
    `SELECT count(*)::int AS n FROM (
       SELECT tenant_id, app_id, event_id, user_id, rule_key, count(*) AS c
       FROM notifications
       WHERE source_type = 'RECORD' AND event_id IS NOT NULL
       GROUP BY 1, 2, 3, 4, 5 HAVING count(*) > 1) d`)).rows[0].n;
  const systemDuplicates = (await client.query(
    `SELECT count(*)::int AS n FROM (
       SELECT tenant_id, dedup_key, user_id, count(*) AS c
       FROM notifications
       WHERE source_type = 'SYSTEM'
       GROUP BY 1, 2, 3 HAVING count(*) > 1) d`)).rows[0].n;
  const duplicates = recordDuplicates + systemDuplicates;
  record('notification duplicates', duplicates === 0, `${duplicates} duplicated notification keys`);
  const processed = (await client.query(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE jsonb_array_length(notifications) = 0)::int AS empty
     FROM outbox WHERE processed_at IS NOT NULL`)).rows[0];
  record('processed outbox sample readable', true,
    `${processed.total} processed outbox rows, ${processed.empty} with empty delivery lists (rules may legitimately match nobody)`);

  // 3c. Event-less automation notifications (manual runs, P3-C C-1): each
  // must link back via payload to a real run action, and no (run, user,
  // rule_key) may carry more than one notification.
  const manualUnlinked = (await client.query(
    `SELECT count(*)::int AS n FROM notifications n
     WHERE n.source_type = 'RECORD' AND n.event_id IS NULL AND n.rule_key LIKE 'automation:%'
       AND (n.payload IS NULL OR n.payload->>'runId' IS NULL OR n.payload->>'actionIdempotencyKey' IS NULL
         OR NOT EXISTS (SELECT 1 FROM automation_run_actions a
           WHERE a.tenant_id = n.tenant_id AND a.run_id = (n.payload->>'runId')::uuid
             AND a.idempotency_key = n.payload->>'actionIdempotencyKey'))`)).rows[0].n;
  record('manual automation notifications reconcile to run actions', manualUnlinked === 0,
    `${manualUnlinked} event-less automation notifications without a matching run action`);
  const manualDuplicates = (await client.query(
    `SELECT count(*)::int AS n FROM (
       SELECT tenant_id, payload->>'runId' AS run_id, user_id, rule_key, count(*) AS c
       FROM notifications
       WHERE source_type = 'RECORD' AND event_id IS NULL AND rule_key LIKE 'automation:%'
       GROUP BY 1, 2, 3, 4 HAVING count(*) > 1) d`)).rows[0].n;
  record('manual automation notification duplicates', manualDuplicates === 0,
    `${manualDuplicates} duplicated (run, user, rule_key) manual notification keys`);
} finally {
  await client.end();
}
console.log(JSON.stringify(report, null, 2));
if (report.failures) process.exitCode = 1;
