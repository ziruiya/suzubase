import {
  BadRequestException, Body, Controller, Get, HttpCode, Injectable, NotFoundException, Param, Post, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  and, apps, appVersions, chartSnapshots, eq, isNull, sql, tenants, TenantContext, withTenantTransaction,
} from '@suzubase/db';
import {
  AggregateQuerySpec, ChartDefinition,
} from '@suzubase/shared-types';
import { AggregationService } from './aggregation';
import { AppSchemaService } from './app-schema';
import { aggregateQueryInput } from './chart-input';
import type { z } from 'zod';
import { AllowApiToken, AuthenticatedTenant, SessionGuard } from './identity';
import { identifier, parseInput } from './validation';

/** Expand a saved chart definition into a planner spec (server-side only). */
export function chartToSpec(chart: ChartDefinition): AggregateQuerySpec {
  return {
    viewId: chart.viewId,
    conditions: chart.conditions,
    groupBy: chart.groupBy,
    measures: chart.measures,
    sort: chart.sort,
  };
}

/**
 * The most recent schedule slot (in the tenant timezone) that is due at
 * `now`, as a stable slot key. Weekly slots fall on Mondays, monthly slots
 * on the 1st — the cadence day itself is part of the chart's schedule
 * definition surface, not a per-chart choice (v1).
 */
export const SNAPSHOT_LEASE_MS = 15 * 60 * 1000;

export function dueSlotKey(
  schedule: { cadence: 'daily' | 'weekly' | 'monthly'; time: string },
  timeZone: string,
  now: Date,
): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  }).formatToParts(now);
  const get = (type: string) => parts.find(({ type: t }) => t === type)!.value;
  const year = Number(get('year')); const month = Number(get('month')); const day = Number(get('day'));
  const minutes = Number(get('hour')) * 60 + Number(get('minute'));
  const [hh, mm] = schedule.time.split(':').map(Number);
  const slotMinutes = hh * 60 + mm;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (schedule.cadence === 'daily') {
    if (minutes < slotMinutes) date.setUTCDate(date.getUTCDate() - 1);
  } else if (schedule.cadence === 'weekly') {
    const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
    const sinceMonday = (weekday + 6) % 7;
    date.setUTCDate(date.getUTCDate() - sinceMonday);
    if (sinceMonday === 0 && minutes < slotMinutes) date.setUTCDate(date.getUTCDate() - 7);
  } else {
    date.setUTCDate(1);
    if (day === 1 && minutes < slotMinutes) date.setUTCMonth(date.getUTCMonth() - 1);
  }
  const y = date.getUTCFullYear(); const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${schedule.cadence}:${y}-${m}-${d}`;
}

@Injectable()
export class ChartsService {
  constructor(
    private readonly schema: AppSchemaService,
    private readonly aggregation: AggregationService,
  ) {}

  async publishedCharts(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      const { app } = await this.schema.access(tx, context, appId, 'view');
      const configuration = await this.schema.getCharts(tx, context, appId, app.publishedSchemaVersion);
      return configuration.charts;
    });
  }

  async execute(context: TenantContext, appId: string, input: z.infer<typeof aggregateQueryInput>) {
    let spec: AggregateQuerySpec | undefined = input.spec as AggregateQuerySpec | undefined;
    let chart: ChartDefinition | undefined;
    if (input.chartId) {
      const charts = await this.publishedCharts(context, appId);
      chart = charts.find(({ id }) => id === input.chartId);
      if (!chart) throw new NotFoundException('Chart not found');
      spec = chartToSpec(chart);
    }
    if (!spec) throw new BadRequestException('Either chartId or spec is required');
    const crosstab = input.crosstab || chart?.type === 'crosstab';
    if (crosstab) {
      const bundle = await this.aggregation.crosstab(context, appId, spec);
      return { kind: 'crosstab' as const, chart: chart ?? null, ...bundle };
    }
    const result = await this.aggregation.query(context, appId, spec);
    return { kind: 'aggregate' as const, chart: chart ?? null, result };
  }

  async snapshots(context: TenantContext, appId: string, chartId: string) {
    const charts = await this.publishedCharts(context, appId);
    const chart = charts.find(({ id }) => id === chartId);
    if (!chart) throw new NotFoundException('Chart not found');
    if (chart.createdBy !== context.userId) return [];
    return withTenantTransaction(context, async (tx) => {
      return tx.select({
        id: chartSnapshots.id, slotKey: chartSnapshots.slotKey, status: chartSnapshots.status,
        payload: chartSnapshots.payload, takenAt: chartSnapshots.takenAt,
      }).from(chartSnapshots)
        .where(and(eq(chartSnapshots.tenantId, context.tenantId), eq(chartSnapshots.appId, appId),
          eq(chartSnapshots.chartId, chartId)))
        .orderBy(sql`${chartSnapshots.takenAt} DESC`).limit(50);
    });
  }

  /**
   * Scheduled chart snapshots (H11 periodic reports). Each due chart is
   * executed AS ITS CREATOR with a fresh authorization check: a creator who
   * lost access produces a 'skipped-no-access' snapshot row for the slot
   * instead of a system-identity aggregation (Contract II B-02 philosophy).
   * One row per (app, chart, slot) — re-runs are idempotent.
   * State machine (GPT R2 review P1-01): a slot is claimed by inserting
   * its row in status 'running' (the unique constraint is the lease;
   * SNAPSHOT_LEASE_MS bounds a crashed claim), then resolved to 'ok' with
   * a payload bound to the executed chart definition, or to
   * 'skipped-no-access' when the creator's fresh authorization check
   * fails. Transient failures delete the claim so the slot retries on a
   * later tick; they never leave a permanent failure row behind.
   */
  async processScheduledSnapshots(tenantContext: TenantContext) {
    const now = new Date();
    let created = 0; let skipped = 0; let failed = 0;
    const due: { appId: string; chart: ChartDefinition; slotKey: string }[] = [];
    await withTenantTransaction(tenantContext, async (tx) => {
      const [{ timeZone }] = await tx.select({ timeZone: tenants.timeZone }).from(tenants)
        .where(eq(tenants.id, tenantContext.tenantId));
      const appRows = await tx.select({
        id: apps.id, publishedSchemaVersion: apps.publishedSchemaVersion,
      }).from(apps).where(and(eq(apps.tenantId, tenantContext.tenantId), isNull(apps.deletedAt),
        eq(apps.activationState, 'active')));
      for (const app of appRows) {
        const [version] = await tx.select({ configuration: appVersions.chartConfiguration })
          .from(appVersions).where(and(eq(appVersions.tenantId, tenantContext.tenantId),
            eq(appVersions.appId, app.id), eq(appVersions.version, app.publishedSchemaVersion)));
        for (const chart of version?.configuration.charts ?? []) {
          if (!chart.schedule?.enabled || !chart.createdBy) continue;
          const slotKey = dueSlotKey(chart.schedule, timeZone, now);
          const [existing] = await tx.select({
            status: chartSnapshots.status, takenAt: chartSnapshots.takenAt,
          }).from(chartSnapshots)
            .where(and(eq(chartSnapshots.tenantId, tenantContext.tenantId),
              eq(chartSnapshots.appId, app.id), eq(chartSnapshots.chartId, chart.id),
              eq(chartSnapshots.slotKey, slotKey)));
          // Due = no row yet, or only a stale 'running' claim (crashed
          // worker; the claim is a lease of SNAPSHOT_LEASE_MS).
          if (!existing || (existing.status === 'running'
            && now.getTime() - new Date(existing.takenAt).getTime() > SNAPSHOT_LEASE_MS)) {
            due.push({ appId: app.id, chart, slotKey });
          }
        }
      }
    });
    for (const { appId, chart, slotKey } of due) {
      // Claim first: the unique (app, chart, slot) row in status 'running'
      // is the execution lease — exactly one worker computes a slot. A
      // transient failure deletes the claim, so a later tick retries the
      // slot instead of being blocked forever by a failure row; a
      // permission failure is terminal for the slot ('skipped-no-access').
      const claimed = await withTenantTransaction(tenantContext, async (tx) => {
        await tx.delete(chartSnapshots).where(and(
          eq(chartSnapshots.tenantId, tenantContext.tenantId), eq(chartSnapshots.appId, appId),
          eq(chartSnapshots.chartId, chart.id), eq(chartSnapshots.slotKey, slotKey),
          eq(chartSnapshots.status, 'running'),
          sql`${chartSnapshots.takenAt} < ${new Date(now.getTime() - SNAPSHOT_LEASE_MS)}`));
        const inserted = await tx.insert(chartSnapshots).values({
          tenantId: tenantContext.tenantId, appId, chartId: chart.id, slotKey,
          status: 'running', payload: null,
        }).onConflictDoNothing().returning({ id: chartSnapshots.id });
        return inserted.length > 0;
      });
      if (!claimed) continue;
      const slotScope = and(eq(chartSnapshots.tenantId, tenantContext.tenantId),
        eq(chartSnapshots.appId, appId), eq(chartSnapshots.chartId, chart.id),
        eq(chartSnapshots.slotKey, slotKey), eq(chartSnapshots.status, 'running'));
      const creator: TenantContext = Object.freeze({ tenantId: tenantContext.tenantId, userId: chart.createdBy! });
      try {
        const result = chart.type === 'crosstab'
          ? await this.aggregation.crosstab(creator, appId, chartToSpec(chart))
          : await this.aggregation.queryAll(creator, appId, chartToSpec(chart));
        // The payload binds the exact chart definition that produced it.
        const payload = { ...result, definition: chart };
        await withTenantTransaction(tenantContext, async (tx) => {
          await tx.update(chartSnapshots).set({ status: 'ok', payload, takenAt: new Date().toISOString() })
            .where(slotScope);
        });
        created++;
      } catch (error) {
        if (error instanceof NotFoundException) {
          // Fail-closed: the creator lost (or never had) the access this
          // chart needs — no payload is produced for the slot.
          await withTenantTransaction(tenantContext, async (tx) => {
            await tx.update(chartSnapshots).set({ status: 'skipped-no-access', takenAt: new Date().toISOString() })
              .where(slotScope);
          });
          skipped++;
        } else {
          await withTenantTransaction(tenantContext, async (tx) => {
            await tx.delete(chartSnapshots).where(slotScope);
          });
          failed++;
        }
      }
    }
    return { created, skipped, failed, due: due.length };
  }
}

@ApiTags('charts')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('apps')
export class ChartsController {
  constructor(private readonly charts: ChartsService) {}

  @Get(':appId/charts')
  @AllowApiToken('view')
  list(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string) {
    return this.charts.publishedCharts(context, parseInput(identifier, appId));
  }

  @Post(':appId/aggregates/query')
  @HttpCode(200)
  @AllowApiToken('view')
  execute(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown) {
    return this.charts.execute(context, parseInput(identifier, appId), parseInput(aggregateQueryInput, body));
  }

  @Get(':appId/charts/:chartId/snapshots')
  @AllowApiToken('view')
  snapshots(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('chartId') chartId: string) {
    return this.charts.snapshots(context, parseInput(identifier, appId), parseInput(identifier, chartId));
  }
}
