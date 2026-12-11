// B2-D X-W2: governance scheduling inside the worker maintenance loop.
// Per tenant and cycle:
//   1. pick up the oldest queued manual run (if any) and execute it;
//   2. otherwise, when the tenant's local time has passed 02:00 and no
//      scheduled run exists for the local day, execute the daily run;
//   3. refresh the current week's trend snapshots from the latest
//      daily snapshots (idempotent upsert);
//   4. retention: daily snapshots 90 days, weekly snapshots 52 weeks,
//      resolved violations and all violation events 365 days.
// Execution itself lives in governance.ts (executeGovernanceRun); the
// per-tenant run lock is the governance_runs partial unique index, so
// a second worker or a racing manual trigger simply skips.
import {
  and, eq, governanceAppSnapshots, governanceRuns, governanceViolationEvents,
  governanceViolations, governanceWeeklySnapshots, lt, maintenanceTenants, sql, tenants,
  withTenantTransaction, type TenantContext,
} from '@suzubase/db';
import {
  claimGovernanceRun, executeGovernanceRun, governanceAnalyzerServices,
} from './governance';
import { localDateOf, zonedParts } from './statistics-time';

const SYSTEM_USER_ID = '00000000-0000-0000-0000-0000000000a1';
const DAY_MS = 86_400_000;

function weekStartOf(localDate: string): string {
  const [year, month, day] = localDate.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  const dow = (date.getUTCDay() + 6) % 7; // Monday = 0
  date.setUTCDate(date.getUTCDate() - dow);
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  return `${date.getUTCFullYear()}-${mm}-${dd}`;
}

async function refreshWeeklySnapshots(context: TenantContext, timeZone: string, now: Date): Promise<void> {
  const weekStart = weekStartOf(localDateOf(now, timeZone));
  await withTenantTransaction(context, async (tx) => {
    await tx.execute(sql`
      INSERT INTO governance_weekly_snapshots (tenant_id, week_start, app_id, metrics, scores)
      SELECT DISTINCT ON (s.app_id) s.tenant_id, ${weekStart}::date, s.app_id, s.metrics, s.scores
      FROM governance_app_snapshots s
      WHERE s.tenant_id = ${context.tenantId}::uuid
      ORDER BY s.app_id, s.created_at DESC
      ON CONFLICT (tenant_id, week_start, app_id) DO UPDATE SET
        metrics = EXCLUDED.metrics, scores = EXCLUDED.scores, created_at = now()
    `);
  });
}

async function retention(context: TenantContext, now: Date): Promise<void> {
  const dailyCutoff = new Date(now.getTime() - 90 * DAY_MS);
  const weeklyCutoff = new Date(now.getTime() - 52 * 7 * DAY_MS);
  const violationCutoff = new Date(now.getTime() - 365 * DAY_MS);
  await withTenantTransaction(context, async (tx) => {
    await tx.delete(governanceAppSnapshots).where(and(
      eq(governanceAppSnapshots.tenantId, context.tenantId),
      lt(governanceAppSnapshots.createdAt, dailyCutoff.toISOString()),
    ));
    await tx.delete(governanceWeeklySnapshots).where(and(
      eq(governanceWeeklySnapshots.tenantId, context.tenantId),
      lt(governanceWeeklySnapshots.createdAt, weeklyCutoff.toISOString()),
    ));
    await tx.delete(governanceViolationEvents).where(and(
      eq(governanceViolationEvents.tenantId, context.tenantId),
      lt(governanceViolationEvents.createdAt, violationCutoff.toISOString()),
    ));
    await tx.delete(governanceViolations).where(and(
      eq(governanceViolations.tenantId, context.tenantId),
      eq(governanceViolations.status, 'resolved'),
      lt(governanceViolations.lastSeenAt, violationCutoff.toISOString()),
    ));
  });
}

export async function processGovernance(now = new Date()): Promise<void> {
  const services = governanceAnalyzerServices();
  for (const enumerated of await maintenanceTenants()) {
    const context: TenantContext = { tenantId: enumerated.tenantId, userId: SYSTEM_USER_ID };
    try {
      const [tenant] = await withTenantTransaction(context, (tx) => tx.select({ timeZone: tenants.timeZone })
        .from(tenants).where(eq(tenants.id, context.tenantId)));
      const timeZone = tenant?.timeZone ?? 'Asia/Tokyo';
      // 1) queued manual runs first.
      const [queued] = await withTenantTransaction(context, (tx) => tx.select({ id: governanceRuns.id })
        .from(governanceRuns).where(and(
          eq(governanceRuns.tenantId, context.tenantId), eq(governanceRuns.status, 'queued'),
        )).orderBy(governanceRuns.createdAt).limit(1));
      let ran = false;
      if (queued) {
        const claimed = await claimGovernanceRun(context.tenantId, 'manual', null, queued.id);
        if (claimed) {
          await executeGovernanceRun(context.tenantId, claimed, services);
          ran = true;
        }
      }
      // 2) the daily scheduled run, due from 02:00 tenant-local.
      if (!ran) {
        const parts = zonedParts(now, timeZone);
        if (parts.hour >= 2) {
          const localToday = localDateOf(now, timeZone);
          const [existing] = await withTenantTransaction(context, (tx) => tx.select({ id: governanceRuns.id })
            .from(governanceRuns).where(and(
              eq(governanceRuns.tenantId, context.tenantId), eq(governanceRuns.trigger, 'scheduled'),
              sql`(governance_runs.created_at AT TIME ZONE ${timeZone})::date = ${localToday}::date`,
            )).limit(1));
          if (!existing) {
            const claimed = await claimGovernanceRun(context.tenantId, 'scheduled', null);
            if (claimed) await executeGovernanceRun(context.tenantId, claimed, services);
          }
        }
      }
      await refreshWeeklySnapshots(context, timeZone, now);
      await retention(context, now);
    } catch (error) {
      console.warn('governance cycle failed', {
        tenantId: context.tenantId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
