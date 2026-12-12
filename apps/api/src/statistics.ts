// B2-D X-W8: the unified statistics read service (contract III) and
// the two public statistics endpoints modelled on the official
// application / space statistics APIs (U-12):
//   GET /api/v1/apps/statistics    -- applications the caller manages
//   GET /api/v1/spaces/statistics  -- spaces visible to the caller
// Contract decisions (docs/app-statistics.md):
//   - limit 1..100 (default 100), offset default 0, exactly like U-12;
//   - every count is a JSON string (the official statistics type);
//   - a concept this product does not track is reported as null and
//     documented as unsupported -- never as a fabricated 0 / false;
//   - dailyRequestCount comes only from the persistent metering store
//     (request-metering.ts + statistics-rollup.ts), never from audit
//     rows; when the requested day is not (fully) covered by metering,
//     the statistics block says so (unknown / partial) instead of
//     presenting an undercount as a complete day.
// The X-W2 governance analyzer consumes THIS service in-process; it
// never calls the public endpoints and never builds its own counters.
import { BadRequestException, Controller, ForbiddenException, Get, Injectable, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import {
  and, apiTokens, appCustomizationResources, appGroups, appRequestCountersDaily,
  appRequestCountersHourly, appRequestCountersMinute, appRequestDurationHourly,
  appRequestDurationMinute, appRequestDurationState, appWebhookConfigs, apps, eq, files,
  groupMembers, guestMemberships, inArray, isNull, organizations, records, spaceMembers,
  spaces, sql, statisticsMeteringState, tenantMembers, tenants, users, withTenantTransaction,
  type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import { AppSchemaService } from './app-schema';
import { AuthorizationService } from './authorization';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { parseInput } from './validation';
import { dayWindowUtc } from './statistics-time';
import { DURATION_BUCKET_BOUNDS_MS } from './request-metering';

const person = z.object({ code: z.string().nullable(), name: z.string() }).nullable();
const statisticsMeta = z.object({
  asOf: z.string(),
  timeZone: z.string(),
  localDate: z.string(),
  meteringCoverageStart: z.string().nullable(),
  meteringStatus: z.enum(['ok', 'partial', 'unknown']),
});

export const statisticsHttp = {
  query: z.object({
    limit: z.coerce.number().int().min(1).max(100).default(100),
    offset: z.coerce.number().int().min(0).default(0),
  }),
  appStatisticsReply: z.object({
    statistics: statisticsMeta,
    total: z.number().int(),
    limit: z.number().int(),
    offset: z.number().int(),
    apps: z.array(z.object({
      id: z.string(),
      name: z.string(),
      space: z.object({ id: z.string(), name: z.string() }).nullable(),
      appGroup: z.string().nullable(),
      status: z.enum(['ACTIVATED', 'CHANGED', 'NOT_ACTIVATED']),
      recordUpdatedAt: z.string().nullable(),
      recordCount: z.string(),
      fieldCount: z.string(),
      dailyRequestCount: z.string().nullable(),
      apiTokenCount: z.string(),
      webhookCount: z.string(),
      storageUsage: z.string(),
      customized: z.boolean(),
      creator: person,
      createdAt: z.string().nullable(),
      modifier: z.null(),
      modifiedAt: z.string().nullable(),
    })),
  }),
  spaceStatisticsReply: z.object({
    statistics: statisticsMeta,
    total: z.number().int(),
    limit: z.number().int(),
    offset: z.number().int(),
    spaces: z.array(z.object({
      id: z.string(),
      name: z.string(),
      administratorCount: z.string(),
      memberCount: z.string(),
      isPrivate: z.boolean(),
      isGuest: z.boolean(),
      creator: person,
      createdAt: z.string(),
      modifier: z.null(),
      modifiedAt: z.string(),
    })),
  }),
};

const performanceHint = z.object({
  code: z.enum(['slow-app', 'failing-app', 'high-p95', 'dominant-app']),
  appId: z.string().nullable(),
  appName: z.string().nullable(),
  values: z.record(z.string(), z.union([z.string(), z.number()])),
});

export const performanceHttp = {
  query: z.object({
    from: z.string().datetime().optional(),
    to: z.string().datetime().optional(),
    granularity: z.enum(['minute', 'hour']).optional(),
  }),
  reply: z.object({
    meta: z.object({
      asOf: z.string(),
      timeZone: z.string(),
      meteringCoverageStart: z.string().nullable(),
      meteringStatus: z.enum(['ok', 'partial', 'unknown']),
      durationWatermark: z.string().nullable(),
      granularity: z.enum(['minute', 'hour']),
      from: z.string(),
      to: z.string(),
    }),
    series: z.array(z.object({
      bucketStart: z.string(),
      total: z.string(), succeeded: z.string(), failed: z.string(), throttled: z.string(),
      avgMs: z.number(), maxMs: z.number(), loadIndex: z.number(),
    })),
    apps: z.array(z.object({
      appId: z.string(), name: z.string(),
      total: z.string(), succeeded: z.string(), failed: z.string(), throttled: z.string(),
      failureRatePercent: z.number(), avgMs: z.number(), maxMs: z.number(),
      p95Ms: z.number().nullable(), sharePercent: z.number(),
    })),
    distribution: z.object({
      buckets: z.array(z.object({ upperBoundMs: z.number().nullable(), count: z.string() })),
      total: z.string(), avgMs: z.number(), maxMs: z.number(),
      p50Ms: z.number().nullable(), p90Ms: z.number().nullable(),
      p95Ms: z.number().nullable(), p99Ms: z.number().nullable(),
    }),
    hints: z.array(performanceHint),
  }),
};

export type PerformanceQuery = z.infer<typeof performanceHttp.query>;

export type StatisticsQuery = z.infer<typeof statisticsHttp.query>;
type MeteringStatus = 'ok' | 'partial' | 'unknown';

interface StatisticsMeta {
  asOf: string;
  timeZone: string;
  localDate: string;
  meteringCoverageStart: string | null;
  meteringStatus: MeteringStatus;
}

@Injectable()
export class StatisticsService {
  constructor(
    private readonly authorization: AuthorizationService,
    private readonly schemas: AppSchemaService,
  ) {}

  // The metering context every statistics answer carries: which local
  // day "daily" means for this tenant, and whether metering covers it.
  // Public for the X-W2 governance analyzer (contract III: it reads
  // statistics through this service, never through its own tables).
  async meteringMeta(tx: TenantTransaction, context: TenantContext, now: Date) {
    const [tenant] = await tx.select({ timeZone: tenants.timeZone }).from(tenants)
      .where(eq(tenants.id, context.tenantId));
    const timeZone = tenant?.timeZone ?? 'Asia/Tokyo';
    const window = dayWindowUtc(timeZone, now);
    const [state] = await tx.select({ coverageStart: statisticsMeteringState.coverageStart })
      .from(statisticsMeteringState).where(eq(statisticsMeteringState.tenantId, context.tenantId));
    const coverageStart = state?.coverageStart ? new Date(state.coverageStart) : null;
    const meteringStatus: MeteringStatus = !coverageStart ? 'unknown'
      : coverageStart.getTime() > window.startUtc.getTime() ? 'partial' : 'ok';
    const meta: StatisticsMeta = {
      asOf: now.toISOString(),
      timeZone,
      localDate: window.localDate,
      meteringCoverageStart: coverageStart?.toISOString() ?? null,
      meteringStatus,
    };
    return { meta, window };
  }

  // Today's per-application request totals from the metering store:
  // minute + hourly buckets inside the local day window, plus a daily
  // row if the rollup already closed the day (it cannot for today, but
  // the read stays correct if the clock or zone ever makes it so).
  async dailyRequestCounts(tx: TenantTransaction, context: TenantContext, window: { localDate: string; startUtc: Date; endUtc: Date }) {
    const counts = new Map<string, bigint>();
    const add = (appId: string, total: bigint | string | number) => {
      counts.set(appId, (counts.get(appId) ?? 0n) + BigInt(total));
    };
    for (const table of [appRequestCountersMinute, appRequestCountersHourly]) {
      const rows = await tx.select({ appId: table.appId, total: table.total }).from(table).where(and(
        eq(table.tenantId, context.tenantId), eq(table.attribution, 'app'),
        sql`${table.bucketStart} >= ${window.startUtc.toISOString()}::timestamptz`,
        sql`${table.bucketStart} < ${window.endUtc.toISOString()}::timestamptz`,
      ));
      for (const row of rows) add(row.appId, row.total);
    }
    const dailyRows = await tx.select({ appId: appRequestCountersDaily.appId, total: appRequestCountersDaily.total })
      .from(appRequestCountersDaily).where(and(
        eq(appRequestCountersDaily.tenantId, context.tenantId), eq(appRequestCountersDaily.attribution, 'app'),
        eq(appRequestCountersDaily.localDate, window.localDate),
      ));
    for (const row of dailyRows) add(row.appId, row.total);
    return counts;
  }

  async appStatistics(context: TenantContext, query: StatisticsQuery) {
    const now = new Date();
    return withTenantTransaction(context, async (tx) => {
      const { meta, window } = await this.meteringMeta(tx, context, now);
      const scope = this.authorization.appStatisticsScope(context);
      const [countRow] = await tx.select({ total: sql<number>`count(*)::int` }).from(apps).where(scope);
      const total = countRow?.total ?? 0;
      const rows = await tx.select({
        id: apps.id, name: apps.name, spaceId: apps.spaceId, groupId: apps.groupId,
        activationState: apps.activationState, publishedSchemaVersion: apps.publishedSchemaVersion,
        draftSchemaVersion: apps.draftSchemaVersion, createdBy: apps.createdBy,
        createdAt: apps.createdAt, updatedAt: apps.updatedAt,
        spaceName: spaces.name, groupName: appGroups.name,
        creatorLoginName: users.loginName, creatorDisplayName: users.displayName, creatorEmail: users.email,
      }).from(apps)
        .leftJoin(spaces, and(eq(spaces.tenantId, apps.tenantId), eq(spaces.id, apps.spaceId)))
        .leftJoin(appGroups, and(eq(appGroups.tenantId, apps.tenantId), eq(appGroups.id, apps.groupId)))
        .leftJoin(users, and(eq(users.tenantId, apps.tenantId), eq(users.id, apps.createdBy)))
        .where(scope)
        .orderBy(apps.name, apps.id)
        .limit(query.limit).offset(query.offset);
      const ids = rows.map((row) => row.id);
      const recordStats = new Map<string, { count: bigint; updatedAt: Date | null }>();
      const tokenCounts = new Map<string, bigint>();
      const webhookCounts = new Map<string, bigint>();
      const storage = new Map<string, bigint>();
      const customized = new Set<string>();
      if (ids.length) {
        const recordRows = await tx.select({
          appId: records.appId,
          count: sql<bigint>`count(*)::bigint`,
          updatedAt: sql<Date | null>`max(${records.updatedAt})`,
        }).from(records).where(and(
          eq(records.tenantId, context.tenantId), inArray(records.appId, ids), isNull(records.deletedAt),
        )).groupBy(records.appId);
        for (const row of recordRows) recordStats.set(row.appId, { count: row.count, updatedAt: row.updatedAt });
        const tokenRows = await tx.select({ appId: apiTokens.appId, count: sql<bigint>`count(*)::bigint` }).from(apiTokens)
          .where(and(eq(apiTokens.tenantId, context.tenantId), inArray(apiTokens.appId, ids), isNull(apiTokens.revokedAt)))
          .groupBy(apiTokens.appId);
        for (const row of tokenRows) tokenCounts.set(row.appId, row.count);
        const webhookRows = await tx.select({ appId: appWebhookConfigs.appId, count: sql<bigint>`count(*)::bigint` }).from(appWebhookConfigs)
          .where(and(eq(appWebhookConfigs.tenantId, context.tenantId), inArray(appWebhookConfigs.appId, ids), eq(appWebhookConfigs.enabled, true)))
          .groupBy(appWebhookConfigs.appId);
        for (const row of webhookRows) webhookCounts.set(row.appId, row.count);
        const fileRows = await tx.select({
          appId: files.appId, bytes: sql<bigint>`coalesce(sum(${files.bytes}), 0)::bigint`,
        }).from(files)
          .where(and(eq(files.tenantId, context.tenantId), inArray(files.appId, ids), isNull(files.purgedAt)))
          .groupBy(files.appId);
        for (const row of fileRows) storage.set(row.appId, row.bytes);
        const customRows = await tx.select({ appId: appCustomizationResources.appId }).from(appCustomizationResources)
          .where(and(
            eq(appCustomizationResources.tenantId, context.tenantId),
            inArray(appCustomizationResources.appId, ids), isNull(appCustomizationResources.deletedAt),
          ));
        for (const row of customRows) customized.add(row.appId);
      }
      const dailyCounts = await this.dailyRequestCounts(tx, context, window);
      const items = [];
      for (const row of rows) {
        const fieldVersion = row.publishedSchemaVersion ?? row.draftSchemaVersion ?? 0;
        const definitions = await this.schemas.getFields(tx, context, row.id, fieldVersion);
        const stats = recordStats.get(row.id);
        items.push({
          id: row.id,
          name: row.name,
          space: row.spaceId ? { id: row.spaceId, name: row.spaceName ?? '' } : null,
          appGroup: row.groupName ?? null,
          status: row.activationState === 'import-pending' ? 'NOT_ACTIVATED' as const
            : row.draftSchemaVersion !== null && row.draftSchemaVersion !== row.publishedSchemaVersion ? 'CHANGED' as const
            : 'ACTIVATED' as const,
          recordUpdatedAt: stats?.updatedAt ? new Date(stats.updatedAt).toISOString() : null,
          recordCount: String(stats?.count ?? 0n),
          fieldCount: String(definitions.length),
          dailyRequestCount: meta.meteringStatus === 'unknown' ? null : String(dailyCounts.get(row.id) ?? 0n),
          apiTokenCount: String(tokenCounts.get(row.id) ?? 0n),
          webhookCount: String(webhookCounts.get(row.id) ?? 0n),
          storageUsage: String(storage.get(row.id) ?? 0n),
          customized: customized.has(row.id),
          creator: row.creatorEmail ? {
            code: row.creatorLoginName, name: row.creatorDisplayName ?? row.creatorLoginName ?? row.creatorEmail,
          } : null,
          createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
          modifier: null,
          modifiedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
        });
      }
      return { statistics: meta, total, limit: query.limit, offset: query.offset, apps: items };
    });
  }

  async spaceStatistics(context: TenantContext, query: StatisticsQuery) {
    const now = new Date();
    return withTenantTransaction(context, async (tx) => {
      const { meta } = await this.meteringMeta(tx, context, now);
      const [caller] = await tx.select({
        isAdmin: tenantMembers.isAdmin, memberKind: tenantMembers.memberKind,
        organizationId: tenantMembers.organizationId,
      }).from(tenantMembers).where(and(
        eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
      ));
      const allSpaces = await tx.select().from(spaces).where(and(
        eq(spaces.tenantId, context.tenantId), eq(spaces.status, 'active'), isNull(spaces.deletedAt),
      )).orderBy(spaces.name, spaces.id);
      let visible = allSpaces;
      if (!caller?.isAdmin) {
        const guestSpaceIds = new Set((await tx.select({ spaceId: guestMemberships.spaceId }).from(guestMemberships)
          .where(and(
            eq(guestMemberships.tenantId, context.tenantId), eq(guestMemberships.userId, context.userId),
            eq(guestMemberships.status, 'active'),
          ))).map((row) => row.spaceId));
        if (caller?.memberKind === 'guest') {
          // Guest callers see only the spaces they are guests of (the
          // guest boundary of contract II); public spaces of the tenant
          // are not guest-visible.
          visible = allSpaces.filter((space) => guestSpaceIds.has(space.id));
        } else {
          const callerGroups = (await tx.select({ id: groupMembers.groupId }).from(groupMembers).where(and(
            eq(groupMembers.tenantId, context.tenantId), eq(groupMembers.userId, context.userId),
          ))).map((row) => row.id);
          const ancestors = await this.authorization.organizationAncestors(tx, context.tenantId, caller?.organizationId ?? null);
          const memberRows = allSpaces.length ? await tx.select().from(spaceMembers).where(and(
            eq(spaceMembers.tenantId, context.tenantId), inArray(spaceMembers.spaceId, allSpaces.map((space) => space.id)),
          )) : [];
          const matched = new Set(this.authorization.matchedSpaceSubjects(
            { userId: context.userId, organizationId: caller?.organizationId ?? null, groups: callerGroups },
            memberRows, ancestors,
          ).map((row) => row.spaceId));
          visible = allSpaces.filter((space) => space.visibility === 'public' || matched.has(space.id) || guestSpaceIds.has(space.id));
        }
      }
      const total = visible.length;
      const page = visible.slice(query.offset, query.offset + query.limit);
      const pageIds = page.map((space) => space.id);
      const memberRows = pageIds.length ? await tx.select().from(spaceMembers).where(and(
        eq(spaceMembers.tenantId, context.tenantId), inArray(spaceMembers.spaceId, pageIds),
      )) : [];
      // Member expansion inputs (tenant-wide, loaded once): the
      // organization tree for descendant expansion and group rosters.
      const orgRows = await tx.select({ id: organizations.id, parentId: organizations.parentId })
        .from(organizations).where(eq(organizations.tenantId, context.tenantId));
      const children = new Map<string, string[]>();
      for (const org of orgRows) {
        if (!org.parentId) continue;
        const list = children.get(org.parentId) ?? [];
        list.push(org.id);
        children.set(org.parentId, list);
      }
      const descendantsOf = (root: string): Set<string> => {
        const found = new Set<string>();
        const queue = [root];
        while (queue.length) {
          const current = queue.pop()!;
          for (const child of children.get(current) ?? []) {
            if (!found.has(child)) { found.add(child); queue.push(child); }
          }
        }
        return found;
      };
      const orgMembers = await tx.select({ userId: tenantMembers.userId, organizationId: tenantMembers.organizationId })
        .from(tenantMembers).where(eq(tenantMembers.tenantId, context.tenantId));
      const groupMemberRows = await tx.select({ groupId: groupMembers.groupId, userId: groupMembers.userId })
        .from(groupMembers).where(eq(groupMembers.tenantId, context.tenantId));
      const membersBySpace = new Map<string, Set<string>>();
      const adminsBySpace = new Map<string, number>();
      for (const row of memberRows) {
        // An elevation membership at or past its expiry never matches
        // (same rule as AuthorizationService.matchedSpaceSubjects).
        if (row.viaElevation && (!row.elevationExpiresAt || new Date(row.elevationExpiresAt).getTime() <= now.getTime())) continue;
        if (row.role === 'admin' && row.subjectKind === 'user') {
          adminsBySpace.set(row.spaceId, (adminsBySpace.get(row.spaceId) ?? 0) + 1);
        }
        const set = membersBySpace.get(row.spaceId) ?? new Set<string>();
        if (row.subjectKind === 'user') set.add(row.subjectId);
        else if (row.subjectKind === 'group') {
          for (const member of groupMemberRows) if (member.groupId === row.subjectId) set.add(member.userId);
        } else {
          const orgIds = row.includeDescendants ? new Set([row.subjectId, ...descendantsOf(row.subjectId)]) : new Set([row.subjectId]);
          for (const member of orgMembers) if (member.organizationId && orgIds.has(member.organizationId)) set.add(member.userId);
        }
        membersBySpace.set(row.spaceId, set);
      }
      const creatorIds = [...new Set(page.map((space) => space.createdBy))];
      const creatorRows = creatorIds.length ? await tx.select({
        id: users.id, loginName: users.loginName, displayName: users.displayName, email: users.email,
      }).from(users).where(and(eq(users.tenantId, context.tenantId), inArray(users.id, creatorIds))) : [];
      const creators = new Map(creatorRows.map((user) => [user.id, user]));
      const items = page.map((space) => {
        const creator = creators.get(space.createdBy);
        return {
          id: space.id,
          name: space.name,
          administratorCount: String(adminsBySpace.get(space.id) ?? 0),
          memberCount: String(membersBySpace.get(space.id)?.size ?? 0),
          isPrivate: space.visibility === 'members-only',
          isGuest: space.guestAccess,
          creator: creator ? { code: creator.loginName, name: creator.displayName ?? creator.loginName ?? creator.email } : null,
          createdAt: new Date(space.createdAt).toISOString(),
          modifier: null,
          modifiedAt: new Date(space.updatedAt).toISOString(),
        };
      });
      return { statistics: meta, total, limit: query.limit, offset: query.offset, spaces: items };
    });
  }

  /**
   * BATCH3-C X-W3: the tenant performance surface. Reads ONLY the
   * X-W8 metering store extended with durations (U3-08: no second
   * statistics system): minute duration rows are retained 7 days,
   * hourly aggregates 90 days, and the rollup watermark decides
   * which store serves which part of the window so nothing is
   * double-counted. Tenant administrators only -- CPU / memory of
   * the host are platform operations data and never appear here.
   */
  async performance(context: TenantContext, query: PerformanceQuery) {
    const now = new Date();
    return withTenantTransaction(context, async (tx) => {
      const [member] = await tx.select({
        isAdmin: tenantMembers.isAdmin, disabledAt: tenantMembers.disabledAt,
      }).from(tenantMembers).where(and(
        eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
      ));
      if (!member?.isAdmin || member.disabledAt) throw new ForbiddenException('Tenant administrator required');
      const { meta } = await this.meteringMeta(tx, context, now);
      const to = query.to ? new Date(query.to) : now;
      const from = query.from ? new Date(query.from) : new Date(to.getTime() - 24 * 3_600_000);
      if (!(from < to) || to.getTime() - from.getTime() > 31 * 24 * 3_600_000) {
        throw new BadRequestException('Invalid performance window');
      }
      const granularity = query.granularity ?? (to.getTime() - from.getTime() <= 6 * 3_600_000 ? 'minute' : 'hour');
      const [durationState] = await tx.select({ hourWatermark: appRequestDurationState.hourWatermark })
        .from(appRequestDurationState).where(eq(appRequestDurationState.tenantId, context.tenantId));
      const watermark = durationState?.hourWatermark ? new Date(durationState.hourWatermark) : null;

      interface DurationRow {
        attribution: string; appId: string; bucketStart: Date | string;
        total: bigint; succeeded: bigint; failed: bigint; throttled: bigint;
        totalMs: bigint; maxMs: number; buckets: bigint[];
      }
      const rows: DurationRow[] = [];
      const minuteRows = await tx.select().from(appRequestDurationMinute).where(and(
        eq(appRequestDurationMinute.tenantId, context.tenantId),
        sql`${appRequestDurationMinute.bucketStart} >= ${from.toISOString()}::timestamptz`,
        sql`${appRequestDurationMinute.bucketStart} < ${to.toISOString()}::timestamptz`,
        ...(watermark ? [sql`${appRequestDurationMinute.bucketStart} >= ${watermark.toISOString()}::timestamptz`] : []),
      ));
      rows.push(...minuteRows);
      if (watermark) {
        const hourlyRows = await tx.select().from(appRequestDurationHourly).where(and(
          eq(appRequestDurationHourly.tenantId, context.tenantId),
          sql`${appRequestDurationHourly.bucketStart} >= ${from.toISOString()}::timestamptz`,
          sql`${appRequestDurationHourly.bucketStart} < ${to.toISOString()}::timestamptz`,
          sql`${appRequestDurationHourly.bucketStart} < ${watermark.toISOString()}::timestamptz`,
        ));
        rows.push(...hourlyRows);
      }

      interface Aggregate {
        total: bigint; succeeded: bigint; failed: bigint; throttled: bigint;
        totalMs: bigint; maxMs: number; buckets: bigint[];
      }
      const empty = (): Aggregate => ({
        total: 0n, succeeded: 0n, failed: 0n, throttled: 0n,
        totalMs: 0n, maxMs: 0, buckets: new Array<bigint>(12).fill(0n),
      });
      const add = (target: Aggregate, row: DurationRow) => {
        target.total += BigInt(row.total);
        target.succeeded += BigInt(row.succeeded);
        target.failed += BigInt(row.failed);
        target.throttled += BigInt(row.throttled);
        target.totalMs += BigInt(row.totalMs);
        target.maxMs = Math.max(target.maxMs, Number(row.maxMs));
        row.buckets.forEach((value, index) => { target.buckets[index] += BigInt(value); });
      };
      const bucketSeconds = granularity === 'minute' ? 60 : 3600;
      const bucketOf = (date: Date) => {
        const bucket = new Date(date);
        if (granularity === 'hour') bucket.setUTCMinutes(0, 0, 0);
        else bucket.setUTCSeconds(0, 0);
        return bucket.toISOString();
      };
      const seriesMap = new Map<string, Aggregate>();
      const appMap = new Map<string, Aggregate>();
      const overall = empty();
      for (const row of rows) {
        const key = bucketOf(new Date(row.bucketStart));
        const seriesAggregate = seriesMap.get(key) ?? empty();
        add(seriesAggregate, row);
        seriesMap.set(key, seriesAggregate);
        add(overall, row);
        if (row.attribution === 'app') {
          const appAggregate = appMap.get(row.appId) ?? empty();
          add(appAggregate, row);
          appMap.set(row.appId, appAggregate);
        }
      }
      const round2 = (value: number) => Math.round(value * 100) / 100;
      const avgOf = (aggregate: Aggregate) => aggregate.total > 0n
        ? round2(Number(aggregate.totalMs) / Number(aggregate.total)) : 0;
      // Percentile estimate by linear interpolation inside the
      // histogram bucket; the overflow bucket (>= 15000ms) has no
      // upper bound, so a percentile landing there reports null.
      const percentileOf = (aggregate: Aggregate, q: number): number | null => {
        const total = Number(aggregate.total);
        if (!total) return null;
        const target = total * q;
        let cumulative = 0;
        for (let index = 0; index < aggregate.buckets.length; index += 1) {
          const count = Number(aggregate.buckets[index]);
          if (cumulative + count >= target) {
            if (index >= DURATION_BUCKET_BOUNDS_MS.length) return null;
            const lower = index === 0 ? 0 : DURATION_BUCKET_BOUNDS_MS[index - 1];
            const upper = DURATION_BUCKET_BOUNDS_MS[index];
            if (!count) return lower;
            return round2(lower + ((target - cumulative) / count) * (upper - lower));
          }
          cumulative += count;
        }
        return null;
      };
      const series = [...seriesMap.entries()].sort(([a], [b]) => a.localeCompare(b))
        .map(([bucketStart, aggregate]) => ({
          bucketStart,
          total: aggregate.total.toString(),
          succeeded: aggregate.succeeded.toString(),
          failed: aggregate.failed.toString(),
          throttled: aggregate.throttled.toString(),
          avgMs: avgOf(aggregate),
          maxMs: aggregate.maxMs,
          loadIndex: round2(Number(aggregate.totalMs) / 1000 / bucketSeconds),
        }));
      const appIds = [...appMap.keys()];
      const nameRows = appIds.length ? await tx.select({ id: apps.id, name: apps.name }).from(apps)
        .where(and(eq(apps.tenantId, context.tenantId), inArray(apps.id, appIds))) : [];
      const names = new Map(nameRows.map((row) => [row.id, row.name]));
      const overallTotal = Number(overall.total);
      const appEntries = [...appMap.entries()].map(([appId, aggregate]) => ({
        appId, aggregate,
        name: names.get(appId) ?? appId,
        totalNumber: Number(aggregate.total),
      })).sort((a, b) => b.totalNumber - a.totalNumber);
      const appViews = appEntries.map(({ appId, aggregate, name, totalNumber }) => ({
        appId,
        name,
        total: aggregate.total.toString(),
        succeeded: aggregate.succeeded.toString(),
        failed: aggregate.failed.toString(),
        throttled: aggregate.throttled.toString(),
        failureRatePercent: totalNumber
          ? round2((Number(aggregate.failed) + Number(aggregate.throttled)) / totalNumber * 100) : 0,
        avgMs: avgOf(aggregate),
        maxMs: aggregate.maxMs,
        p95Ms: percentileOf(aggregate, 0.95),
        sharePercent: overallTotal ? round2(totalNumber / overallTotal * 100) : 0,
      }));
      const distribution = {
        buckets: overall.buckets.map((count, index) => ({
          upperBoundMs: index < DURATION_BUCKET_BOUNDS_MS.length
            ? DURATION_BUCKET_BOUNDS_MS[index] : null,
          count: count.toString(),
        })),
        total: overall.total.toString(),
        avgMs: avgOf(overall),
        maxMs: overall.maxMs,
        p50Ms: percentileOf(overall, 0.5),
        p90Ms: percentileOf(overall, 0.9),
        p95Ms: percentileOf(overall, 0.95),
        p99Ms: percentileOf(overall, 0.99),
      };
      // Performance hints: a small deterministic rule set over the
      // measured aggregates (thresholds documented in
      // docs/performance.md). Every hint carries the measured values
      // it fired on; nothing here is generated or speculative.
      const hints: z.infer<typeof performanceHint>[] = [];
      for (const view of appViews) {
        const totalNumber = Number(view.total);
        if (totalNumber >= 30 && view.avgMs >= 1000) {
          hints.push({
            code: 'slow-app', appId: view.appId, appName: view.name,
            values: { avgMs: view.avgMs, requests: view.total },
          });
        }
        if (totalNumber >= 30 && view.failureRatePercent >= 5) {
          hints.push({
            code: 'failing-app', appId: view.appId, appName: view.name,
            values: { failureRatePercent: view.failureRatePercent, requests: view.total },
          });
        }
        if (totalNumber >= 30 && view.p95Ms !== null && view.p95Ms >= 2500) {
          hints.push({
            code: 'high-p95', appId: view.appId, appName: view.name,
            values: { p95Ms: view.p95Ms, requests: view.total },
          });
        }
        if (view.sharePercent >= 50 && view.avgMs >= 500) {
          hints.push({
            code: 'dominant-app', appId: view.appId, appName: view.name,
            values: { sharePercent: view.sharePercent, avgMs: view.avgMs },
          });
        }
      }
      return {
        meta: {
          asOf: now.toISOString(),
          timeZone: meta.timeZone,
          meteringCoverageStart: meta.meteringCoverageStart,
          meteringStatus: meta.meteringStatus,
          durationWatermark: watermark?.toISOString() ?? null,
          granularity, from: from.toISOString(), to: to.toISOString(),
        },
        series, apps: appViews, distribution, hints,
      };
    });
  }
}

@Controller('api/v1/apps')
@UseGuards(SessionGuard)
export class AppStatisticsController {
  constructor(private readonly statistics: StatisticsService) {}

  @Get('statistics')
  list(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    return this.statistics.appStatistics(context, parseInput(statisticsHttp.query, query ?? {}));
  }
}

@Controller('api/v1/spaces')
@UseGuards(SessionGuard)
export class SpaceStatisticsController {
  constructor(private readonly statistics: StatisticsService) {}

  @Get('statistics')
  list(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    return this.statistics.spaceStatistics(context, parseInput(statisticsHttp.query, query ?? {}));
  }
}
