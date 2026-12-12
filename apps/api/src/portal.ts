import {
  Body, ConflictException, Controller, Delete, ForbiddenException, Get, Injectable, Logger,
  NotFoundException, Param, Patch, Post, Put, Query, UnprocessableEntityException, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  and, apps, eq, inArray, isNull, memberGroups, organizations, portals, portalAuditEvents,
  portalDisplayTargets, portalVersions, recordEvents, records, spaces, sql,
  tenantAnnouncements, tenantAuditEvents, tenantMembers, workflowStates, recordWorkflowState,
  withTenantTransaction,
  type PortalDisplayItemKind, type PortalPage, type PortalWidgetInstance, type TenantContext,
  type TenantTransaction,
} from '@suzubase/db';
import { z } from 'zod';
import { AuthorizationService } from './authorization';
import { PortalAudienceService, type DisplayTarget } from './portal-audience';
import { AppMaintenanceException, AppSchemaService } from './app-schema';
import { ChartsService } from './charts';
import { AuthenticatedTenant, GuestAccessible, SessionGuard } from './identity';
import { NotificationService } from './notifications';
import { RecordService } from './records';
import { sanitizeRichText } from './rich-text';
import { SpacesService } from './spaces';
import { WorkflowRuntimeService } from './workflow-runtime';
import { identifier, parseInput } from './validation';
import {
  HOME_PORTAL_PAGES, embedToWidget, isWidgetType, topicEmbedSchema, validatePortalPages, widgetAppId,
} from './portal-widgets';

const announcementInput = z.strictObject({
  // BATCH3-C X-W1: 'todo' is the Todo class of the portal extension,
  // a type under the announcement class (BATCH3-DECISIONS §8.2).
  kind: z.enum(['announcement', 'todo']).default('announcement'),
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(10000),
  pinned: z.boolean().default(false),
});
const announcementPatch = announcementInput.partial();

const createPortalInput = z.strictObject({ name: z.string().trim().min(1).max(120) });
const renamePortalInput = z.strictObject({ name: z.string().trim().min(1).max(120) });
const draftSaveInput = z.strictObject({
  baseVersion: z.int().min(1).nullable(),
  baseRevision: z.int().min(0),
  pages: z.unknown(),
});
const rollbackInput = z.strictObject({ sourceVersion: z.int().min(1) });
const widgetDataInput = z.strictObject({ source: z.enum(['published', 'draft']).default('published') });
const topicEmbedDataInput = z.strictObject({ embed: topicEmbedSchema });
const portalListQuery = z.strictObject({ includeArchived: z.enum(['0', '1']).optional() });
const displayTargetInput = z.strictObject({
  itemKind: z.enum(['app', 'space', 'announcement']),
  itemId: identifier,
  targets: z.array(z.strictObject({
    principalKind: z.enum(['user', 'group', 'organization']),
    principalId: identifier,
    includeDescendants: z.boolean().default(true),
  })).max(200),
});
const displayTargetQuery = z.strictObject({
  itemKind: z.enum(['app', 'space', 'announcement']),
  itemId: identifier,
});

export const portalHttp = {
  announcementInput, announcementPatch, createPortalInput, renamePortalInput, draftSaveInput,
  rollbackInput, widgetDataInput, topicEmbedDataInput, portalListQuery,
  displayTargetInput, displayTargetQuery,
};

@Injectable()
export class PortalService {
  constructor(
    private readonly authorization: AuthorizationService,
    private readonly schemas: AppSchemaService,
    private readonly workflows: WorkflowRuntimeService,
    private readonly audience: PortalAudienceService,
  ) {}

  private async requireAdmin(tx: TenantTransaction, context: TenantContext) {
    const [member] = await tx.select({ isAdmin: tenantMembers.isAdmin, disabledAt: tenantMembers.disabledAt })
      .from(tenantMembers)
      .where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId)));
    if (!member?.isAdmin || member.disabledAt) throw new ForbiddenException('无权限');
  }

  listAnnouncements(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      const rows = await tx.select().from(tenantAnnouncements)
        .where(eq(tenantAnnouncements.tenantId, context.tenantId))
        .orderBy(sql`${tenantAnnouncements.pinned} DESC, ${tenantAnnouncements.createdAt} DESC, ${tenantAnnouncements.id} DESC`)
        .limit(50);
      // BATCH3-C X-W1: display targets apply to the announcement
      // feed; tenant administrators keep the full management view.
      const visible = await this.audience.filterVisible(tx, context, 'announcement', rows, (row) => row.id);
      return visible.map((row) => ({ ...row, createdAt: row.createdAt, updatedAt: row.updatedAt }));
    });
  }

  /**
   * BATCH3-C X-W1: display-target administration (tenant admins).
   * The overview lists every portal item with its current audience;
   * an empty target list means "visible to everyone".
   */
  async displayTargetsOverview(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireAdmin(tx, context);
      const [appRows, spaceRows, announcementRows, targetRows] = await Promise.all([
        tx.select({ id: apps.id, name: apps.name }).from(apps).where(and(
          eq(apps.tenantId, context.tenantId), isNull(apps.deletedAt),
        )).orderBy(apps.name, apps.id),
        tx.select({ id: spaces.id, name: spaces.name }).from(spaces).where(and(
          eq(spaces.tenantId, context.tenantId), eq(spaces.status, 'active'), isNull(spaces.deletedAt),
        )).orderBy(spaces.name, spaces.id),
        tx.select({ id: tenantAnnouncements.id, title: tenantAnnouncements.title, kind: tenantAnnouncements.kind })
          .from(tenantAnnouncements).where(eq(tenantAnnouncements.tenantId, context.tenantId))
          .orderBy(sql`${tenantAnnouncements.createdAt} DESC, ${tenantAnnouncements.id} DESC`).limit(50),
        tx.select().from(portalDisplayTargets).where(eq(portalDisplayTargets.tenantId, context.tenantId)),
      ]);
      const byItem = new Map<string, DisplayTarget[]>();
      for (const row of targetRows) {
        const key = `${row.itemKind}:${row.itemId}`;
        const list = byItem.get(key) ?? [];
        list.push({
          principalKind: row.principalKind, principalId: row.principalId,
          includeDescendants: row.includeDescendants,
        });
        byItem.set(key, list);
      }
      const attach = <T extends { id: string }>(kind: PortalDisplayItemKind, rows: T[]) =>
        rows.map((row) => ({ ...row, targets: byItem.get(`${kind}:${row.id}`) ?? [] }));
      return {
        apps: attach('app', appRows),
        spaces: attach('space', spaceRows),
        announcements: attach('announcement', announcementRows),
      };
    });
  }

  async displayTargetsFor(context: TenantContext, itemKind: PortalDisplayItemKind, itemId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireAdmin(tx, context);
      const targets = await this.audience.targetsFor(tx, context, itemKind, [itemId]);
      return { itemKind, itemId, targets: targets.get(itemId) ?? [] };
    });
  }

  /** Replace one item's audience atomically (empty list = everyone). */
  async setDisplayTargets(context: TenantContext,
    input: z.infer<typeof displayTargetInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireAdmin(tx, context);
      const { itemKind, itemId } = input;
      // The item must exist in this tenant.
      const exists = itemKind === 'app'
        ? (await tx.select({ id: apps.id }).from(apps).where(and(
          eq(apps.tenantId, context.tenantId), eq(apps.id, itemId), isNull(apps.deletedAt)))).length > 0
        : itemKind === 'space'
          ? (await tx.select({ id: spaces.id }).from(spaces).where(and(
            eq(spaces.tenantId, context.tenantId), eq(spaces.id, itemId),
            eq(spaces.status, 'active'), isNull(spaces.deletedAt)))).length > 0
          : (await tx.select({ id: tenantAnnouncements.id }).from(tenantAnnouncements).where(and(
            eq(tenantAnnouncements.tenantId, context.tenantId),
            eq(tenantAnnouncements.id, itemId)))).length > 0;
      if (!exists) throw new NotFoundException('Portal item not found');
      // Every principal must exist in this tenant.
      const wanted = { user: new Set<string>(), group: new Set<string>(), organization: new Set<string>() };
      for (const target of input.targets) wanted[target.principalKind].add(target.principalId);
      if (wanted.user.size) {
        const found = await tx.select({ userId: tenantMembers.userId }).from(tenantMembers).where(and(
          eq(tenantMembers.tenantId, context.tenantId), inArray(tenantMembers.userId, [...wanted.user]),
        ));
        if (found.length !== wanted.user.size) throw new UnprocessableEntityException('Unknown user principal');
      }
      if (wanted.group.size) {
        const found = await tx.select({ id: memberGroups.id }).from(memberGroups).where(and(
          eq(memberGroups.tenantId, context.tenantId), inArray(memberGroups.id, [...wanted.group]),
        ));
        if (found.length !== wanted.group.size) throw new UnprocessableEntityException('Unknown group principal');
      }
      if (wanted.organization.size) {
        const found = await tx.select({ id: organizations.id }).from(organizations).where(and(
          eq(organizations.tenantId, context.tenantId), inArray(organizations.id, [...wanted.organization]),
        ));
        if (found.length !== wanted.organization.size) {
          throw new UnprocessableEntityException('Unknown organization principal');
        }
      }
      await tx.delete(portalDisplayTargets).where(and(
        eq(portalDisplayTargets.tenantId, context.tenantId),
        eq(portalDisplayTargets.itemKind, itemKind),
        eq(portalDisplayTargets.itemId, itemId),
      ));
      const seen = new Set<string>();
      for (const target of input.targets) {
        const key = `${target.principalKind}:${target.principalId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        await tx.insert(portalDisplayTargets).values({
          tenantId: context.tenantId, itemKind, itemId,
          principalKind: target.principalKind, principalId: target.principalId,
          includeDescendants: target.includeDescendants, createdBy: context.userId,
        });
      }
      await tx.insert(tenantAuditEvents).values({
        tenantId: context.tenantId, actorId: context.userId,
        action: 'portal.display_target.update', targetType: 'portal-display-item', targetId: itemId,
        detail: { itemKind, targetCount: seen.size },
      });
      const saved = await this.audience.targetsFor(tx, context, itemKind, [itemId]);
      return { itemKind, itemId, targets: saved.get(itemId) ?? [] };
    });
  }

  createAnnouncement(context: TenantContext, input: z.infer<typeof announcementInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireAdmin(tx, context);
      const [row] = await tx.insert(tenantAnnouncements).values({
        tenantId: context.tenantId, createdBy: context.userId, ...input,
      }).returning();
      return row;
    });
  }

  updateAnnouncement(context: TenantContext, id: string, input: z.infer<typeof announcementPatch>) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireAdmin(tx, context);
      const [row] = await tx.update(tenantAnnouncements)
        .set({ ...input, updatedAt: sql`clock_timestamp()` })
        .where(and(eq(tenantAnnouncements.tenantId, context.tenantId), eq(tenantAnnouncements.id, id)))
        .returning();
      if (!row) throw new NotFoundException('Announcement not found');
      return row;
    });
  }

  deleteAnnouncement(context: TenantContext, id: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireAdmin(tx, context);
      const rows = await tx.delete(tenantAnnouncements)
        .where(and(eq(tenantAnnouncements.tenantId, context.tenantId), eq(tenantAnnouncements.id, id)))
        .returning({ id: tenantAnnouncements.id });
      if (!rows.length) throw new NotFoundException('Announcement not found');
      return { deleted: true };
    });
  }

  /**
   * R1-04 work inbox: pending = my open workflow tasks (the existing tasks
   * aggregation); processed = records whose latest workflow action was
   * performed by me, newest first. Both sides are authorization-scoped.
   */
  async workInbox(context: TenantContext) {
    const pending = await this.workflows.tasks(context, {});
    const processed = await withTenantTransaction(context, async (tx) => {
      const list = await tx.select({ id: apps.id, name: apps.name }).from(apps).where(and(
        this.authorization.appScope(context, undefined), isNull(apps.archivedAt), isNull(apps.deletedAt),
      )).orderBy(apps.id);
      const items: {
        appId: string; appName: string; recordId: string; recordNo: string;
        state: string | null; stateName: string | null; actedAt: string;
      }[] = [];
      for (const app of list) {
        // R7-B (Q10): maintenance-mode applications contribute nothing to a
        // non-manager's work inbox (managers pass access() untouched).
        let access: Awaited<ReturnType<AppSchemaService['access']>>['access'];
        try {
          ({ access } = await this.schemas.access(tx, context, app.id, 'view'));
        } catch (error) {
          if (error instanceof AppMaintenanceException) continue;
          throw error;
        }
        const rows = await tx.select({
          recordId: recordEvents.recordId, recordNo: records.recordNo, actedAt: recordEvents.occurredAt,
          state: workflowStates.code, stateName: workflowStates.name,
        }).from(recordEvents)
          .innerJoin(records, and(eq(records.tenantId, recordEvents.tenantId), eq(records.appId, recordEvents.appId),
            eq(records.id, recordEvents.recordId), isNull(records.deletedAt)))
          .leftJoin(recordWorkflowState, and(eq(recordWorkflowState.tenantId, records.tenantId),
            eq(recordWorkflowState.appId, records.appId), eq(recordWorkflowState.recordId, records.id)))
          .leftJoin(workflowStates, and(eq(workflowStates.tenantId, recordWorkflowState.tenantId),
            eq(workflowStates.appId, recordWorkflowState.appId), eq(workflowStates.workflowId, recordWorkflowState.workflowId),
            eq(workflowStates.id, recordWorkflowState.stateId)))
          .where(and(eq(recordEvents.tenantId, context.tenantId), eq(recordEvents.appId, app.id),
            eq(recordEvents.actorId, context.userId), eq(recordEvents.kind, 'workflow-action'),
            this.authorization.recordScope(access, 'view')))
          .orderBy(sql`${recordEvents.occurredAt} DESC`).limit(200);
        const seen = new Set<string>();
        for (const row of rows) {
          if (seen.has(row.recordId)) continue;
          seen.add(row.recordId);
          items.push({
            appId: app.id, appName: app.name, recordId: row.recordId, recordNo: row.recordNo.toString(),
            state: row.state, stateName: row.stateName, actedAt: row.actedAt,
          });
        }
      }
      return items.sort((a, b) => b.actedAt.localeCompare(a.actedAt)).slice(0, 50);
    });
    return { pending: pending.items, processed };
  }
}

/** Contract III per-widget end-to-end budget (Portal default). */
export const WIDGET_BUDGET_MS = 1500;
/** Contract III tenant-level provider concurrency cap (set by R4 brief). */
export const WIDGET_TENANT_CONCURRENCY = 4;
/** Bounded wait queue per tenant; excess callers get a busy state, not a hang. */
export const WIDGET_MAX_WAITERS = 16;
export const WIDGET_QUEUE_WAIT_MS = 5000;

type WidgetDataOutcome =
  | { state: 'ok'; data: unknown }
  | { state: 'timeout' }
  | { state: 'busy' }
  | { state: 'error' };

/**
 * Widget data providers. Every provider points at an existing business
 * service, so a widget read re-evaluates the caller's EffectiveAccess
 * against its target exactly like the native screen does; the layout
 * document itself never grants anything. Authorization failures surface as
 * NotFoundException (the native services' scoped-not-found idiom).
 */
@Injectable()
export class WidgetDataService {
  private readonly logger = new Logger(WidgetDataService.name);
  private readonly tenantLoad = new Map<string, {
    active: number;
    waiters: { grant: () => void; timer: ReturnType<typeof setTimeout> }[];
  }>();

  constructor(
    private readonly portal: PortalService,
    private readonly notifications: NotificationService,
    private readonly spacesService: SpacesService,
    private readonly schemas: AppSchemaService,
    private readonly charts: ChartsService,
    private readonly records: RecordService,
    private readonly authorization: AuthorizationService,
    private readonly audience: PortalAudienceService,
  ) {}


  private async acquire(tenantId: string): Promise<() => void> {
    let slot = this.tenantLoad.get(tenantId);
    if (!slot) {
      slot = { active: 0, waiters: [] };
      this.tenantLoad.set(tenantId, slot);
    }
    if (slot.active >= WIDGET_TENANT_CONCURRENCY) {
      if (slot.waiters.length >= WIDGET_MAX_WAITERS) {
        throw new Error('widget queue full');
      }
      await new Promise<void>((grant, reject) => {
        const waiter = {
          grant,
          timer: setTimeout(() => {
            const index = slot!.waiters.indexOf(waiter);
            if (index >= 0) slot!.waiters.splice(index, 1);
            reject(new Error('widget queue wait timeout'));
          }, WIDGET_QUEUE_WAIT_MS),
        };
        slot!.waiters.push(waiter);
      });
    }
    slot.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      slot!.active -= 1;
      const next = slot!.waiters.shift();
      if (next) {
        clearTimeout(next.timer);
        next.grant();
      }
      if (slot!.active === 0 && !slot!.waiters.length) this.tenantLoad.delete(tenantId);
    };
  }

  async resolve(context: TenantContext, instance: PortalWidgetInstance,
    options: { audience?: boolean } = {}): Promise<WidgetDataOutcome> {
    let release: () => void;
    try {
      release = await this.acquire(context.tenantId);
    } catch {
      return { state: 'busy' };
    }
    // GPT R4 P1-01: the 1500ms budget is a CLIENT wait budget, not the end of
    // the underlying work. The concurrency slot is released exactly once,
    // when the provider actually settles — never at client timeout.
    const provider = this.provide(context, instance, options.audience !== false);
    let released = false;
    const releaseOnce = () => {
      if (released) return;
      released = true;
      release();
    };
    provider.then(releaseOnce, releaseOnce);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        provider.then((data): WidgetDataOutcome => ({ state: 'ok', data })),
        new Promise<WidgetDataOutcome>((resolve) => {
          timer = setTimeout(() => resolve({ state: 'timeout' }), WIDGET_BUDGET_MS);
        }),
      ]);
    } catch (error) {
      if (error instanceof NotFoundException || error instanceof ForbiddenException) throw error;
      this.logger.error(`widget ${instance.typeId} (${instance.instanceId}) failed: ${String(error)}`);
      return { state: 'error' };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async visibleFields(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      let resolved: Awaited<ReturnType<AppSchemaService['access']>>;
      try {
        resolved = await this.schemas.access(tx, context, appId, 'view');
      } catch (error) {
        // R7-B (Q10): widget data for a maintenance app degrades to empty
        // for non-managers instead of failing the surrounding page.
        if (error instanceof AppMaintenanceException) return [];
        throw error;
      }
      const { fields, access } = resolved;
      return fields.filter(({ fieldId }) => this.authorization.fieldDecision(access, fieldId, 'view').allowed);
    });
  }

  private async provide(context: TenantContext, instance: PortalWidgetInstance,
    audienceFilter: boolean): Promise<unknown> {
    const config = instance.config;
    switch (instance.typeId) {
      case 'announcements': {
        const limit = typeof config.limit === 'number' ? config.limit : 10;
        return (await this.portal.listAnnouncements(context)).slice(0, limit);
      }
      case 'process-inbox': {
        const limit = typeof config.limit === 'number' ? config.limit : 20;
        const inbox = await this.portal.workInbox(context);
        return { pending: inbox.pending.slice(0, limit), processed: inbox.processed.slice(0, limit) };
      }
      case 'notifications': {
        const limit = typeof config.limit === 'number' ? config.limit : 10;
        const page = await this.notifications.list(context, {});
        const unread = await this.notifications.unread(context);
        return { items: page.items.slice(0, limit), unread: Number(unread.count) };
      }
      case 'space-list': {
        const listed = await this.spacesService.listSpaces(context);
        if (!audienceFilter) return listed;
        // BATCH3-C X-W1: portal display targets filter the space
        // list widget only (the spaces surface itself is untouched).
        return withTenantTransaction(context, (tx) =>
          this.audience.filterVisible(tx, context, 'space', listed, (space) => space.id));
      }
      case 'app-grid': {
        const listed = await this.schemas.list(context, false, {
          spaceId: typeof config.spaceId === 'string' ? config.spaceId : undefined,
          groupId: typeof config.groupId === 'string' ? config.groupId : undefined,
        });
        if (!audienceFilter) return listed;
        return withTenantTransaction(context, (tx) =>
          this.audience.filterVisible(tx, context, 'app', listed, (app) => app.id));
      }
      case 'chart': {
        const appId = String(config.appId);
        const fields = await this.visibleFields(context, appId);
        const result = await this.charts.execute(context, appId, { chartId: String(config.chartId) });
        return { ...result, fields };
      }
      case 'record-list': {
        const appId = String(config.appId);
        const limit = typeof config.limit === 'number' ? config.limit : 20;
        const page = await this.records.list(context, appId, {
          limit, view: typeof config.viewId === 'string' ? config.viewId : undefined,
        });
        const visible = await this.visibleFields(context, appId);
        const wanted = Array.isArray(config.fieldIds) ? new Set(config.fieldIds as string[]) : null;
        const columns = visible
          .filter(({ fieldId }) => !wanted || wanted.has(fieldId))
          .map(({ fieldId, name, type, options }) => ({ fieldId, name, type, options }));
        return { columns, items: page.items, nextCursor: page.nextCursor };
      }
      case 'rich-text':
        return { html: sanitizeRichText(String(config.bodyHtml ?? '')) };
      default:
        throw new NotFoundException('Unknown widget type');
    }
  }
}

export type WidgetEvaluation =
  | { status: 'ok' }
  | { status: 'no-access' }
  | { status: 'missing-target'; reason: string }
  | { status: 'unknown' };

@Injectable()
export class PortalsService {
  constructor(
    private readonly authorization: AuthorizationService,
    private readonly schemas: AppSchemaService,
    private readonly widgets: WidgetDataService,
  ) {}

  private async requireAdmin(tx: TenantTransaction, context: TenantContext) {
    const [member] = await tx.select({ isAdmin: tenantMembers.isAdmin, disabledAt: tenantMembers.disabledAt })
      .from(tenantMembers)
      .where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId)));
    if (!member?.isAdmin || member.disabledAt) throw new ForbiddenException('无权限');
  }

  private audit(tx: TenantTransaction, context: TenantContext, action: string, portalId: string,
    details: Record<string, unknown> = {}) {
    return tx.insert(portalAuditEvents).values({
      tenantId: context.tenantId, portalId, actorId: context.userId, action, details,
    });
  }

  private async portalRow(tx: TenantTransaction, context: TenantContext, portalId: string, lock = false) {
    const query = tx.select().from(portals).where(and(
      eq(portals.tenantId, context.tenantId), eq(portals.id, portalId), isNull(portals.archivedAt),
    ));
    const [portal] = lock ? await query.for('update') : await query;
    if (!portal) throw new NotFoundException('Portal not found');
    return portal;
  }

  private async versionRow(tx: TenantTransaction, context: TenantContext, portalId: string, version: number) {
    const [row] = await tx.select().from(portalVersions).where(and(
      eq(portalVersions.tenantId, context.tenantId), eq(portalVersions.portalId, portalId),
      eq(portalVersions.version, version),
    ));
    return row ?? null;
  }

  /** R1 shell seed: one home portal per tenant, created at most once. */
  async ensureHomePortal(tx: TenantTransaction, context: TenantContext) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${context.tenantId}::text))`);
    const [existing] = await tx.select().from(portals).where(and(
      eq(portals.tenantId, context.tenantId), eq(portals.kind, 'home'), isNull(portals.archivedAt),
    ));
    if (existing) return existing;
    const [portal] = await tx.insert(portals).values({
      tenantId: context.tenantId, name: 'Home', kind: 'home', currentPublishedVersion: 1,
      createdBy: context.userId,
    }).returning();
    await tx.insert(portalVersions).values({
      tenantId: context.tenantId, portalId: portal.id, version: 1, status: 'PUBLISHED',
      pages: HOME_PORTAL_PAGES, createdBy: context.userId, publishedAt: sql`clock_timestamp()`,
    });
    await this.audit(tx, context, 'portal.create', portal.id, { kind: 'home', seeded: true });
    return portal;
  }

  /**
   * Per-widget visibility for the current user. The layout document is not
   * an authorization source: referencing widgets are re-checked against
   * their target (app view access incl. the space boundary, chart/view
   * existence in the published configuration, space enterability).
   */
  async evaluateWidget(tx: TenantTransaction, context: TenantContext,
    instance: PortalWidgetInstance): Promise<WidgetEvaluation> {
    if (!isWidgetType(instance.typeId)) return { status: 'unknown' };
    switch (instance.typeId) {
      case 'announcements':
      case 'process-inbox':
      case 'notifications':
      case 'space-list':
      case 'rich-text':
        return { status: 'ok' };
      case 'app-grid': {
        const spaceId = typeof instance.config.spaceId === 'string' ? instance.config.spaceId : null;
        if (!spaceId) return { status: 'ok' };
        const [space] = await tx.select({ id: spaces.id }).from(spaces).where(and(
          eq(spaces.tenantId, context.tenantId), eq(spaces.id, spaceId),
        ));
        if (!space) return { status: 'missing-target', reason: 'space-not-found' };
        const access = await this.authorization.spaceAccess(tx, context, spaceId);
        return access.canEnter ? { status: 'ok' } : { status: 'no-access' };
      }
      case 'chart':
      case 'record-list': {
        const appId = widgetAppId(instance);
        if (!appId) return { status: 'missing-target', reason: 'app-not-specified' };
        const [app] = await tx.select({
          id: apps.id, publishedSchemaVersion: apps.publishedSchemaVersion,
        }).from(apps).where(and(
          eq(apps.tenantId, context.tenantId), eq(apps.id, appId), isNull(apps.deletedAt),
        ));
        if (!app) return { status: 'missing-target', reason: 'app-not-found' };
        let access;
        try {
          ({ access } = await this.schemas.access(tx, context, appId, 'view'));
        } catch {
          return { status: 'no-access' };
        }
        if (instance.typeId === 'chart') {
          const configuration = await this.schemas.getCharts(tx, context, appId, app.publishedSchemaVersion);
          if (!configuration.charts.some(({ id }) => id === instance.config.chartId)) {
            return { status: 'missing-target', reason: 'chart-not-found' };
          }
        } else if (typeof instance.config.viewId === 'string') {
          const views = this.schemas.visibleViews(
            await this.schemas.getViews(tx, context, appId, app.publishedSchemaVersion), access);
          if (!views.views.some(({ id }) => id === instance.config.viewId)) {
            return { status: 'missing-target', reason: 'view-not-found' };
          }
        }
        return { status: 'ok' };
      }
      default:
        return { status: 'unknown' };
    }
  }

  listPortals(context: TenantContext, includeArchived: boolean) {
    return withTenantTransaction(context, async (tx) => {
      const rows = await tx.select({
        id: portals.id, name: portals.name, kind: portals.kind,
        currentPublishedVersion: portals.currentPublishedVersion,
        currentDraftVersion: portals.currentDraftVersion,
        archivedAt: portals.archivedAt, createdAt: portals.createdAt, updatedAt: portals.updatedAt,
      }).from(portals).where(and(
        eq(portals.tenantId, context.tenantId),
        includeArchived ? undefined : isNull(portals.archivedAt),
      )).orderBy(sql`(${portals.kind} = 'home') DESC, ${portals.createdAt}, ${portals.id}`);
      // R7 sub-gate B: guests only ever see the home portal's existence.
      return context.principalKind === 'guest' ? rows.filter(({ kind }) => kind === 'home') : rows;
    });
  }

  createPortal(context: TenantContext, input: z.infer<typeof createPortalInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireAdmin(tx, context);
      const [portal] = await tx.insert(portals).values({
        tenantId: context.tenantId, name: input.name, kind: 'custom', createdBy: context.userId,
      }).returning();
      await this.audit(tx, context, 'portal.create', portal.id, { kind: 'custom' });
      return portal;
    });
  }

  renamePortal(context: TenantContext, portalId: string, input: z.infer<typeof renamePortalInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireAdmin(tx, context);
      await this.portalRow(tx, context, portalId, true);
      const [portal] = await tx.update(portals)
        .set({ name: input.name, updatedAt: sql`clock_timestamp()` })
        .where(and(eq(portals.tenantId, context.tenantId), eq(portals.id, portalId)))
        .returning();
      await this.audit(tx, context, 'portal.rename', portalId, { name: input.name });
      return portal;
    });
  }

  archivePortal(context: TenantContext, portalId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireAdmin(tx, context);
      const portal = await this.portalRow(tx, context, portalId, true);
      if (portal.kind === 'home') {
        throw new UnprocessableEntityException('The home portal cannot be archived');
      }
      await tx.update(portals).set({ archivedAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()` })
        .where(and(eq(portals.tenantId, context.tenantId), eq(portals.id, portalId)));
      await this.audit(tx, context, 'portal.archive', portalId, {});
      return { archived: true };
    });
  }

  /** Published view model: unauthorized widgets are omitted entirely. */
  viewModel(context: TenantContext, portalId: string | null) {
    return withTenantTransaction(context, async (tx) => {
      const isGuest = context.principalKind === 'guest';
      const portal = portalId === null
        ? isGuest
          ? (await tx.select().from(portals).where(and(
            eq(portals.tenantId, context.tenantId), eq(portals.kind, 'home'), isNull(portals.archivedAt),
          )))[0] ?? null
          : await this.ensureHomePortal(tx, context)
        : await this.portalRow(tx, context, portalId);
      // R7 sub-gate B: guests get the home portal only (never seeded by a
      // guest, never a custom portal), and only its first published page.
      if (isGuest && (!portal || portal.kind !== 'home')) throw new NotFoundException('Portal not found');
      if (!portal) throw new NotFoundException('Portal not found');
      const summary = {
        id: portal.id, name: portal.name, kind: portal.kind,
        currentPublishedVersion: portal.currentPublishedVersion,
        currentDraftVersion: portal.currentDraftVersion,
      };
      if (!portal.currentPublishedVersion) {
        return { portal: summary, hasPublished: false, version: null, pages: [] as PortalPage[] };
      }
      const version = await this.versionRow(tx, context, portal.id, portal.currentPublishedVersion);
      if (!version) return { portal: summary, hasPublished: false, version: null, pages: [] as PortalPage[] };
      const pages: PortalPage[] = [];
      for (const page of isGuest ? version.pages.slice(0, 1) : version.pages) {
        const widgets: PortalWidgetInstance[] = [];
        for (const widget of page.widgets) {
          const evaluation = await this.evaluateWidget(tx, context, widget);
          if (evaluation.status === 'ok') widgets.push(widget);
        }
        pages.push({ id: page.id, title: page.title, widgets });
      }
      return { portal: summary, hasPublished: true, version: version.version, pages };
    });
  }

  /** Editor draft view: broken or unauthorized references become placeholders. */
  draft(context: TenantContext, portalId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireAdmin(tx, context);
      const portal = await this.portalRow(tx, context, portalId);
      let pages: PortalPage[] = [];
      let version: number | null = null;
      let revision = 0;
      let basePublishedVersion: number | null = null;
      if (portal.currentDraftVersion) {
        const draft = await this.versionRow(tx, context, portalId, portal.currentDraftVersion);
        if (draft) {
          pages = draft.pages;
          version = draft.version;
          revision = draft.revision;
          basePublishedVersion = draft.basePublishedVersion;
        }
      } else if (portal.currentPublishedVersion) {
        const published = await this.versionRow(tx, context, portalId, portal.currentPublishedVersion);
        if (published) pages = published.pages;
      }
      const evaluations: { instanceId: string; status: string; reason?: string }[] = [];
      for (const page of pages) {
        for (const widget of page.widgets) {
          const evaluation = await this.evaluateWidget(tx, context, widget);
          evaluations.push({
            instanceId: widget.instanceId,
            status: evaluation.status,
            ...(evaluation.status === 'missing-target' ? { reason: evaluation.reason } : {}),
          });
        }
      }
      return {
        portalId, version, revision, baseVersion: portal.currentPublishedVersion, pages, evaluations,
        basePublishedVersion,
        // GPT R4 P1-02: a draft whose published baseline moved (e.g. a
        // rollback landed meanwhile) is stale and cannot publish.
        stale: version !== null && basePublishedVersion !== portal.currentPublishedVersion,
      };
    });
  }

  saveDraft(context: TenantContext, portalId: string, input: z.infer<typeof draftSaveInput>) {
    const pages = validatePortalPages(input.pages);
    return withTenantTransaction(context, async (tx) => {
      await this.requireAdmin(tx, context);
      const portal = await this.portalRow(tx, context, portalId, true);
      if (portal.currentDraftVersion) {
        const [draft] = await tx.select().from(portalVersions).where(and(
          eq(portalVersions.tenantId, context.tenantId), eq(portalVersions.portalId, portalId),
          eq(portalVersions.version, portal.currentDraftVersion),
        )).for('update');
        if (!draft) throw new NotFoundException('Draft not found');
        if (input.baseVersion !== draft.version || input.baseRevision !== draft.revision) {
          throw new ConflictException('草稿已被更新，请重新加载草稿（rebase）后再保存');
        }
        await tx.update(portalVersions).set({ pages, revision: draft.revision + 1 }).where(and(
          eq(portalVersions.tenantId, context.tenantId), eq(portalVersions.portalId, portalId),
          eq(portalVersions.version, draft.version),
        ));
        await this.audit(tx, context, 'portal.draft.save', portalId,
          { version: draft.version, revision: draft.revision + 1 });
        return { version: draft.version, revision: draft.revision + 1 };
      }
      if (input.baseVersion !== portal.currentPublishedVersion) {
        throw new ConflictException('草稿基线已变化，请重新加载草稿（rebase）后再保存');
      }
      const [{ max }] = await tx.select({ max: sql<number>`COALESCE(MAX(${portalVersions.version}), 0)` })
        .from(portalVersions)
        .where(and(eq(portalVersions.tenantId, context.tenantId), eq(portalVersions.portalId, portalId)));
      const version = Number(max) + 1;
      await tx.insert(portalVersions).values({
        tenantId: context.tenantId, portalId, version, status: 'DRAFT', pages,
        basePublishedVersion: portal.currentPublishedVersion,
        createdBy: context.userId,
      });
      await tx.update(portals).set({
        currentDraftVersion: version, updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(portals.tenantId, context.tenantId), eq(portals.id, portalId)));
      await this.audit(tx, context, 'portal.draft.save', portalId, { version, revision: 1 });
      return { version, revision: 1 };
    });
  }

  /** Discard the current draft (the controlled rebase path after P1-02). */
  discardDraft(context: TenantContext, portalId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireAdmin(tx, context);
      const portal = await this.portalRow(tx, context, portalId, true);
      if (!portal.currentDraftVersion) {
        throw new UnprocessableEntityException('There is no draft to discard');
      }
      await tx.delete(portalVersions).where(and(
        eq(portalVersions.tenantId, context.tenantId), eq(portalVersions.portalId, portalId),
        eq(portalVersions.version, portal.currentDraftVersion),
        eq(portalVersions.status, 'DRAFT'),
      ));
      await tx.update(portals).set({
        currentDraftVersion: null, updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(portals.tenantId, context.tenantId), eq(portals.id, portalId)));
      await this.audit(tx, context, 'portal.draft.discard', portalId,
        { version: portal.currentDraftVersion });
      return { discarded: true };
    });
  }

  publish(context: TenantContext, portalId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireAdmin(tx, context);
      const portal = await this.portalRow(tx, context, portalId, true);
      if (!portal.currentDraftVersion) {
        throw new UnprocessableEntityException('There is no draft to publish');
      }
      const draft = await this.versionRow(tx, context, portalId, portal.currentDraftVersion);
      if (!draft) throw new NotFoundException('Draft not found');
      // GPT R4 P1-02: never publish a draft whose published baseline moved
      // (rollback or another publish landed after the draft was created) —
      // that would silently revert the newer published version.
      if (draft.basePublishedVersion !== portal.currentPublishedVersion) {
        throw new ConflictException(
          '草稿基线已变化（期间发生过发布或回滚），请废弃草稿并基于当前发布版重新编辑（rebase）');
      }
      const problems: { instanceId: string; typeId: string; status: string; reason?: string }[] = [];
      for (const page of draft.pages) {
        for (const widget of page.widgets) {
          const evaluation = await this.evaluateWidget(tx, context, widget);
          if (evaluation.status === 'no-access' || evaluation.status === 'missing-target') {
            problems.push({
              instanceId: widget.instanceId, typeId: widget.typeId, status: evaluation.status,
              ...(evaluation.status === 'missing-target' ? { reason: evaluation.reason } : {}),
            });
          }
        }
      }
      if (problems.length) {
        throw new UnprocessableEntityException({
          message: 'Portal publish precheck failed', problems,
        });
      }
      if (portal.currentPublishedVersion) {
        await tx.update(portalVersions).set({ status: 'SUPERSEDED' }).where(and(
          eq(portalVersions.tenantId, context.tenantId), eq(portalVersions.portalId, portalId),
          eq(portalVersions.version, portal.currentPublishedVersion),
        ));
      }
      await tx.update(portalVersions).set({
        status: 'PUBLISHED', publishedAt: sql`clock_timestamp()`,
      }).where(and(
        eq(portalVersions.tenantId, context.tenantId), eq(portalVersions.portalId, portalId),
        eq(portalVersions.version, draft.version),
      ));
      await tx.update(portals).set({
        currentPublishedVersion: draft.version, currentDraftVersion: null,
        updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(portals.tenantId, context.tenantId), eq(portals.id, portalId)));
      await this.audit(tx, context, 'portal.publish', portalId, { version: draft.version });
      return { published: draft.version };
    });
  }

  versions(context: TenantContext, portalId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireAdmin(tx, context);
      await this.portalRow(tx, context, portalId);
      return tx.select({
        version: portalVersions.version, status: portalVersions.status,
        sourceVersion: portalVersions.sourceVersion, revision: portalVersions.revision,
        createdBy: portalVersions.createdBy, createdAt: portalVersions.createdAt,
        publishedAt: portalVersions.publishedAt,
      }).from(portalVersions).where(and(
        eq(portalVersions.tenantId, context.tenantId), eq(portalVersions.portalId, portalId),
      )).orderBy(sql`${portalVersions.version} DESC`);
    });
  }

  /** v3 M-03: copy a SUPERSEDED version into a new PUBLISHED version row. */
  rollback(context: TenantContext, portalId: string, input: z.infer<typeof rollbackInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireAdmin(tx, context);
      const portal = await this.portalRow(tx, context, portalId, true);
      const source = await this.versionRow(tx, context, portalId, input.sourceVersion);
      if (!source || source.status !== 'SUPERSEDED') {
        throw new UnprocessableEntityException(
          'Rollback source must be a superseded version of this portal');
      }
      const [{ max }] = await tx.select({ max: sql<number>`COALESCE(MAX(${portalVersions.version}), 0)` })
        .from(portalVersions)
        .where(and(eq(portalVersions.tenantId, context.tenantId), eq(portalVersions.portalId, portalId)));
      const version = Number(max) + 1;
      if (portal.currentPublishedVersion) {
        await tx.update(portalVersions).set({ status: 'SUPERSEDED' }).where(and(
          eq(portalVersions.tenantId, context.tenantId), eq(portalVersions.portalId, portalId),
          eq(portalVersions.version, portal.currentPublishedVersion),
        ));
      }
      await tx.insert(portalVersions).values({
        tenantId: context.tenantId, portalId, version, status: 'PUBLISHED',
        layoutSchemaVersion: source.layoutSchemaVersion,
        pages: JSON.parse(JSON.stringify(source.pages)) as PortalPage[],
        sourceVersion: source.version, createdBy: context.userId,
        publishedAt: sql`clock_timestamp()`,
      });
      await tx.update(portals).set({
        currentPublishedVersion: version, updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(portals.tenantId, context.tenantId), eq(portals.id, portalId)));
      await this.audit(tx, context, 'portal.rollback', portalId,
        { from: source.version, to: version });
      return { published: version, rolledBackFrom: source.version };
    });
  }

  async widgetData(context: TenantContext, portalId: string, instanceId: string,
    source: 'published' | 'draft') {
    const located = await withTenantTransaction(context, async (tx) => {
      if (source === 'draft') await this.requireAdmin(tx, context);
      const portal = await this.portalRow(tx, context, portalId);
      // R7 sub-gate B: guest widget data is provably home-portal +
      // published-source + first-page only; anything else is the same
      // uniform 404 as an unknown instance.
      const isGuest = context.principalKind === 'guest';
      if (isGuest && (source !== 'published' || portal.kind !== 'home')) {
        throw new NotFoundException('Widget not found');
      }
      const versionNumber = source === 'draft'
        ? portal.currentDraftVersion : portal.currentPublishedVersion;
      if (!versionNumber) throw new NotFoundException('Widget not found');
      const version = await this.versionRow(tx, context, portalId, versionNumber);
      if (!version) throw new NotFoundException('Widget not found');
      for (const page of isGuest ? version.pages.slice(0, 1) : version.pages) {
        const instance = page.widgets.find(({ instanceId: id }) => id === instanceId);
        if (instance) {
          const evaluation = await this.evaluateWidget(tx, context, instance);
          return { instance, evaluation };
        }
      }
      throw new NotFoundException('Widget not found');
    });
    const { instance, evaluation } = located;
    // GPT R4 P1-03: the published data API fails closed uniformly — every
    // non-ok evaluation (unknown, missing-target, no-access) is a 404, so
    // the endpoint cannot be used to probe target existence or type state.
    // Placeholder states exist only on the admin-only draft source.
    if (source === 'published') {
      if (evaluation.status !== 'ok') throw new NotFoundException('Widget not found');
      try {
        return await this.widgets.resolve(context, instance);
      } catch (error) {
        // Access may have been revoked between evaluation and resolution.
        if (error instanceof ForbiddenException) throw new NotFoundException('Widget not found');
        throw error;
      }
    }
    if (evaluation.status === 'unknown') return { state: 'unknown-type' as const };
    if (evaluation.status === 'missing-target') return { state: 'missing-target' as const };
    if (evaluation.status === 'no-access') return { state: 'no-access' as const };
    // Draft source = the admin editor surface: display targets do
    // not filter it (BATCH3-C X-W1 design note).
    return this.widgets.resolve(context, instance, { audience: false });
  }

  /** Topic embed data (R4-06): space gate first, then the shared providers. */
  async topicEmbedData(context: TenantContext, spaceId: string,
    embed: z.infer<typeof topicEmbedSchema>) {
    const instance = embedToWidget(embed, 0);
    const evaluation = await withTenantTransaction(context, async (tx) => {
      const access = await this.authorization.spaceAccess(tx, context, spaceId);
      if (!access.canEnter || access.space.status !== 'active') {
        throw new NotFoundException('无权限');
      }
      return this.evaluateWidget(tx, context, instance);
    });
    if (evaluation.status === 'missing-target') return { state: 'missing-target' as const };
    if (evaluation.status === 'no-access' || evaluation.status === 'unknown') {
      return { state: 'no-access' as const };
    }
    return this.widgets.resolve(context, instance);
  }
}

@ApiTags('portal')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller()
export class PortalController {
  constructor(
    private readonly portal: PortalService,
    private readonly portalsService: PortalsService,
    private readonly widgets: WidgetDataService,
  ) {}

  @Get('announcements')
  @GuestAccessible()
  announcements(@AuthenticatedTenant() context: TenantContext) {
    return this.portal.listAnnouncements(context);
  }

  @Post('announcements')
  createAnnouncement(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.portal.createAnnouncement(context, parseInput(announcementInput, body));
  }

  @Patch('announcements/:id')
  updateAnnouncement(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    return this.portal.updateAnnouncement(context, parseInput(identifier, id), parseInput(announcementPatch, body));
  }

  @Delete('announcements/:id')
  deleteAnnouncement(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.portal.deleteAnnouncement(context, parseInput(identifier, id));
  }

  @Get('work-inbox')
  workInbox(@AuthenticatedTenant() context: TenantContext) {
    return this.portal.workInbox(context);
  }

  @Get('portal-display-targets')
  displayTargetsOverview(@AuthenticatedTenant() context: TenantContext) {
    return this.portal.displayTargetsOverview(context);
  }

  @Get('portal-display-targets/item')
  displayTargetsFor(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    const { itemKind, itemId } = parseInput(displayTargetQuery, query ?? {});
    return this.portal.displayTargetsFor(context, itemKind, itemId);
  }

  @Put('portal-display-targets')
  setDisplayTargets(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.portal.setDisplayTargets(context, parseInput(displayTargetInput, body));
  }

  @Get('portals')
  @GuestAccessible()
  listPortals(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    const { includeArchived } = parseInput(portalListQuery, query ?? {});
    return this.portalsService.listPortals(context, includeArchived === '1');
  }

  @Post('portals')
  createPortal(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.portalsService.createPortal(context, parseInput(createPortalInput, body));
  }

  @Get('portals/home')
  @GuestAccessible()
  homePortal(@AuthenticatedTenant() context: TenantContext) {
    return this.portalsService.viewModel(context, null);
  }

  @Get('portals/:id/view')
  @GuestAccessible()
  portalView(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.portalsService.viewModel(context, parseInput(identifier, id));
  }

  @Get('portals/:id/draft')
  portalDraft(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.portalsService.draft(context, parseInput(identifier, id));
  }

  @Put('portals/:id/draft')
  savePortalDraft(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string,
    @Body() body: unknown) {
    return this.portalsService.saveDraft(context, parseInput(identifier, id),
      parseInput(draftSaveInput, body));
  }

  @Delete('portals/:id/draft')
  discardPortalDraft(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.portalsService.discardDraft(context, parseInput(identifier, id));
  }

  @Post('portals/:id/publish')
  publishPortal(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.portalsService.publish(context, parseInput(identifier, id));
  }

  @Get('portals/:id/versions')
  portalVersions(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.portalsService.versions(context, parseInput(identifier, id));
  }

  @Post('portals/:id/rollback')
  rollbackPortal(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string,
    @Body() body: unknown) {
    return this.portalsService.rollback(context, parseInput(identifier, id),
      parseInput(rollbackInput, body));
  }

  @Patch('portals/:id')
  renamePortal(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string,
    @Body() body: unknown) {
    return this.portalsService.renamePortal(context, parseInput(identifier, id),
      parseInput(renamePortalInput, body));
  }

  @Delete('portals/:id')
  archivePortal(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.portalsService.archivePortal(context, parseInput(identifier, id));
  }

  @Post('portals/:id/widgets/:instanceId/data')
  @GuestAccessible()
  widgetData(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string,
    @Param('instanceId') instanceId: string, @Body() body: unknown) {
    const { source } = parseInput(widgetDataInput, body ?? {});
    return this.portalsService.widgetData(context, parseInput(identifier, id), instanceId, source);
  }

  @Post('spaces/:spaceId/topic-embeds/data')
  @GuestAccessible()
  topicEmbedData(@AuthenticatedTenant() context: TenantContext, @Param('spaceId') spaceId: string,
    @Body() body: unknown) {
    const { embed } = parseInput(topicEmbedDataInput, body);
    return this.portalsService.topicEmbedData(context, parseInput(identifier, spaceId), embed);
  }
}
