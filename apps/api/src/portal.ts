import {
  Body, Controller, Delete, ForbiddenException, Get, Injectable, NotFoundException, Param, Patch, Post, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  and, apps, eq, isNull, recordEvents, records, sql, tenantAnnouncements, tenantMembers,
  workflowStates, recordWorkflowState, withTenantTransaction, type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import { z } from 'zod';
import { AuthorizationService } from './authorization';
import { AppSchemaService } from './app-schema';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { WorkflowRuntimeService } from './workflow-runtime';
import { identifier, parseInput } from './validation';

const announcementInput = z.strictObject({
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(10000),
  pinned: z.boolean().default(false),
});
const announcementPatch = announcementInput.partial();

export const portalHttp = { announcementInput, announcementPatch };

@Injectable()
export class PortalService {
  constructor(
    private readonly authorization: AuthorizationService,
    private readonly schemas: AppSchemaService,
    private readonly workflows: WorkflowRuntimeService,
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
      return rows.map((row) => ({ ...row, createdAt: row.createdAt, updatedAt: row.updatedAt }));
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
        const { access } = await this.schemas.access(tx, context, app.id, 'view');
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

@ApiTags('portal')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller()
export class PortalController {
  constructor(private readonly portal: PortalService) {}

  @Get('announcements')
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
}
