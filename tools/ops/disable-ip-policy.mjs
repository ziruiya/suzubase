#!/usr/bin/env node
// Emergency recovery for the R7 sub-gate A tenant IP restriction:
// disables ONE tenant's IP policy (enabled=false, version+1) and records
// the operation in three aligned places:
//   1. an intent line in the ops log (before touching the database),
//   2. a tenant_audit_events row (actor = the tenant system principal,
//      action 'ip_policy.recovery_disable') inside the same transaction
//      as the policy change -- if the audit insert fails, everything
//      rolls back and the policy stays in force,
//   3. a result line in the ops log (after commit) with the same
//      operationId as the intent line, for runbook reconciliation.
//
// This tool can only DISABLE a policy. It cannot edit the allowlist.
//
// Usage:
//   node tools/ops/disable-ip-policy.mjs --tenant <uuid> --reason <text>
//
// Environment:
//   ADMIN_DATABASE_URL   admin connection (same convention as
//                        tools/backup; the runtime role is itself subject
//                        to the policy tables' RLS, so recovery uses the
//                        admin connection on the server itself).
//   SUZUBASE_OPS_LOG     ops audit log path
//                        (default /var/log/suzubase-ops.log). The intent
//                        line is written BEFORE the database is touched;
//                        if the log is not writable the tool exits
//                        non-zero without changing anything.
//
// Exit codes (SGA-CODE-05):
//   0 = policy disabled AND the result log line was written.
//   1 = policy NOT disabled (validation, unwritable intent log, database
//       unavailable, or the recovery transaction failed / rolled back).
//   3 = the database transaction COMMITTED (the policy IS disabled) but
//       the post-commit result log line could not be written. The output
//       says the database was committed and that the log is incomplete
//       and must be reconciled manually; it never claims the policy was
//       not disabled. When the COMMIT outcome itself is uncertain, the
//       tool queries the tenant audit trail by operationId over a NEW
//       connection (the original may be dead) to determine the actual
//       state before reporting: audit row found = committed (confirmed
//       by audit); lookup succeeds with no row = provably rolled back
//       (exit 1); lookup itself fails = state unknown (exit 4).
//   4 = COMMIT outcome UNKNOWN (SGA-CODE-05-R1): the commit may or may
//       not have happened and verification was impossible. The output
//       states the database state is unknown and that manual
//       reconciliation is required; it never claims the policy was
//       disabled or that it was NOT disabled.
// Run as root on the server only (enforced in-process below); see README.md.
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const dbRequire = createRequire(new URL('../../packages/db/package.json', import.meta.url));
const { Client } = dbRequire('pg');

const SYSTEM_PRINCIPAL_ID = '00000000-0000-0000-0000-0000000000a1';
const OPS_LOG = process.env.SUZUBASE_OPS_LOG ?? '/var/log/suzubase-ops.log';

function arg(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function opsLine(record) {
  appendFileSync(OPS_LOG, JSON.stringify(record) + '\n', { mode: 0o600 });
}

async function main() {
  // SGA-CODE-05: root guard in-process. The README's 0700 guidance does
  // not substitute for this check.
  if (typeof process.geteuid !== 'function' || process.geteuid() !== 0) {
    console.error('disable-ip-policy must run as root; policy NOT disabled');
    process.exitCode = 2;
    return;
  }
  const tenantId = arg('--tenant');
  const reason = arg('--reason');
  if (!tenantId || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(tenantId)) {
    console.error('usage: disable-ip-policy.mjs --tenant <uuid> --reason <non-empty text>');
    process.exitCode = 2;
    return;
  }
  if (!reason || !reason.trim()) {
    console.error('--reason must be a non-empty text');
    process.exitCode = 2;
    return;
  }
  const connectionString = process.env.ADMIN_DATABASE_URL;
  if (!connectionString) {
    console.error('ADMIN_DATABASE_URL is not set; policy NOT disabled');
    process.exitCode = 2;
    return;
  }
  const operationId = randomUUID();
  const osUser = process.env.USER ?? process.env.LOGNAME ?? 'unidentified';
  const sudoUser = process.env.SUDO_USER ?? 'unidentified';
  const host = hostname();
  const base = {
    operationId, tool: 'disable-ip-policy', tenantId,
    osUser, sudoUser, hostname: host, reason: reason.trim(),
  };
  // 1. Intent line first. Unwritable log = abort before any DB change.
  try {
    opsLine({ ...base, phase: 'intent', at: new Date().toISOString() });
  } catch (error) {
    console.error(`cannot write ops log ${OPS_LOG}: ${error.message}; policy NOT disabled`);
    process.exitCode = 1;
    return;
  }
  const fail = async (message) => {
    try {
      opsLine({ ...base, phase: 'result', ok: false, error: message, at: new Date().toISOString() });
    } catch { /* the DB state message below is the primary signal */ }
    console.error(`${message}; policy NOT disabled (operationId=${operationId})`);
    process.exitCode = 1;
  };
  const client = new Client({ connectionString });
  // A dead connection must surface through the query rejections (which
  // the COMMIT classification below handles), never as an unhandled
  // error event that crashes the process before it can report.
  client.on('error', () => undefined);
  try {
    await client.connect();
  } catch (error) {
    await fail(`database unavailable: ${error.message}`);
    return;
  }
  // Remember our own backend pid: if COMMIT's outcome is ever in doubt,
  // the disappearance of this backend from pg_stat_activity is what makes
  // a missing audit row PROOF of rollback (see the classification below).
  let backendPid = null;
  try {
    backendPid = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0]?.pid ?? null;
  } catch { backendPid = null; }
  try {
    await client.query('BEGIN');
    const existing = await client.query(
      'SELECT enabled, version FROM tenant_ip_policies WHERE tenant_id = $1 FOR UPDATE', [tenantId]);
    const before = existing.rows[0] ?? null;
    const versionBefore = before?.version ?? 0;
    const versionAfter = versionBefore + 1;
    if (before) {
      await client.query(
        'UPDATE tenant_ip_policies SET enabled = false, version = $2, updated_at = now() WHERE tenant_id = $1',
        [tenantId, versionAfter]);
    } else {
      await client.query(
        'INSERT INTO tenant_ip_policies (tenant_id, enabled, version) VALUES ($1, false, $2)',
        [tenantId, versionAfter]);
    }
    // Audit insert inside the same transaction: if it fails, the whole
    // transaction (including the policy change) rolls back.
    await client.query(
      `INSERT INTO tenant_audit_events (tenant_id, actor_id, action, target_type, target_id, detail)
       VALUES ($1, $2, 'ip_policy.recovery_disable', 'tenant', $3, $4::jsonb)`,
      [tenantId, SYSTEM_PRINCIPAL_ID, tenantId, JSON.stringify({
        operationId, osUser, sudoUser, hostname: host, reason: reason.trim(),
        versionBefore, versionAfter, wasEnabled: before?.enabled ?? false,
      })]);
    let committed = false;
    let confirmedByAudit = false;
    try {
      await client.query('COMMIT');
      committed = true;
    } catch (commitError) {
      // COMMIT outcome uncertain (e.g. the connection dropped while the
      // server was committing, so the success acknowledgement was lost):
      // do not guess, and do not reuse the possibly-dead original
      // connection to check. The audit row shares the transaction with
      // the policy change, so its presence by operationId -- read over a
      // NEW connection -- is the ground truth for "did it commit".
      // Three outcomes (SGA-CODE-05-R1 + R1-R1):
      //   found   -> COMMITTED_BY_AUDIT: the audit row is visible over a
      //              fresh connection; treat as committed.
      //   absent  -> PROVEN rollback only: the original backend is gone
      //              (pg_stat_activity no longer lists backendPid, so its
      //              transaction outcome is final) AND an audit check made
      //              after that observation still finds no row. Only then
      //              is "policy NOT disabled" (exit 1) truthful.
      //   unknown -> everything else: the server may STILL be committing
      //              (a momentary absent proves nothing), probes keep
      //              failing, or the deadline passes. Report
      //              COMMIT_UNKNOWN with exit 4 and claim neither state.
      let auditState = 'unknown';
      const auditSql = "SELECT 1 FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'ip_policy.recovery_disable' AND detail->>'operationId' = $2";
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline && auditState === 'unknown') {
        const probe = new Client({ connectionString, connectionTimeoutMillis: 5000 });
        probe.on('error', () => undefined);
        try {
          await probe.connect();
          const audit = await probe.query(auditSql, [tenantId, operationId]);
          if (audit.rows.length > 0) {
            auditState = 'found';
          } else if (backendPid !== null) {
            const activity = await probe.query('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [backendPid]);
            if (activity.rows.length === 0) {
              const recheck = await probe.query(auditSql, [tenantId, operationId]);
              auditState = recheck.rows.length > 0 ? 'found' : 'absent';
            }
          }
        } catch { /* probe failed; retry until the deadline */ } finally {
          await probe.end().catch(() => undefined);
        }
        if (auditState === 'unknown') await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (auditState === 'found') {
        committed = true;
        confirmedByAudit = true;
      } else if (auditState === 'absent') {
        await client.query('ROLLBACK').catch(() => undefined);
        await fail(`recovery transaction failed: ${commitError.message}`);
        return;
      } else {
        try {
          opsLine({ ...base, phase: 'result', ok: false, commitState: 'unknown', error: commitError.message, at: new Date().toISOString() });
        } catch { /* the stderr/stdout report below is the primary signal */ }
        console.error(
          `COMMIT outcome UNKNOWN (operationId=${operationId}): the commit acknowledgement was lost (${commitError.message}) ` +
          'and the tenant audit trail could not be read over a fresh connection, so the database state is UNKNOWN and must be ' +
          'reconciled manually against the tenant audit trail (action ip_policy.recovery_disable) before relying on the policy state.');
        console.log(JSON.stringify({
          ok: false, committed: 'unknown', operationId, tenantId,
          note: 'commit outcome unknown; manual reconciliation required',
        }));
        process.exitCode = 4;
        return;
      }
    }
    if (committed) {
      // 3. Result line after commit, same operationId as the intent line.
      // This write is deliberately OUTSIDE/after the committed work: its
      // failure must never be reported as "policy NOT disabled".
      try {
        opsLine({
          ...base, phase: 'result', ok: true, versionBefore, versionAfter,
          wasEnabled: before?.enabled ?? false, at: new Date().toISOString(),
        });
      } catch (logError) {
        console.error(
          `database COMMITTED (policy disabled, operationId=${operationId}) but the result log line could not be written (${logError.message}): ` +
          'the ops log is incomplete and must be reconciled manually against the tenant audit trail (action ip_policy.recovery_disable).');
        console.log(JSON.stringify({
          ok: true, committed: true, logComplete: false, operationId, tenantId,
          enabled: false, versionBefore, versionAfter,
          note: 'database committed; ops log incomplete; manual reconciliation required',
        }));
        process.exitCode = 3;
        return;
      }
      console.log(JSON.stringify({
        ok: true, operationId, tenantId, enabled: false, versionBefore, versionAfter, confirmedByAudit,
      }));
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    await fail(`recovery transaction failed: ${error.message}`);
  } finally {
    await client.end().catch(() => undefined);
  }
}

await main();
