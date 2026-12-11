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
import { Controller, Get, Injectable, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import {
  and, apiTokens, appCustomizationResources, appGroups, appRequestCountersDaily,
  appRequestCountersHourly, appRequestCountersMinute, appWebhookConfigs, apps, eq, files,
  groupMembers, guestMemberships, inArray, isNull, organizations, records, spaceMembers,
  spaces, sql, statisticsMeteringState, tenantMembers, tenants, users, withTenantTransaction,
  type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import { AppSchemaService } from './app-schema';
import { AuthorizationService } from './authorization';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { parseInput } from './validation';
import { dayWindowUtc } from './statistics-time';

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
