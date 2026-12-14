import { Controller, Get, Injectable, NotFoundException, Param, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  and, eq, isNull, recordWorkflowState, records, sql, tenantMembers,
  withTenantTransaction, type TenantContext,
} from '@suzubase/db';
import { z } from 'zod';
import { FeatureGateService } from './feature-gates';
import { AuthenticatedTenant, GuestAccessible, SessionGuard } from './identity';
import { RecordQueryService } from './record-query';
import { identifier, parseInput } from './validation';
import { currentWorkflow, readWorkflowGraph } from './workflow-graph';

export const XW10_FEATURE_ID = 'xw10-workflow-diagram-states';
const missingOverview = 'Unknown workflow overview';

const overviewState = z.object({
  id: z.string(), code: z.string(), name: z.string(),
  initial: z.boolean(), terminal: z.boolean(), count: z.number(),
});
const overviewAction = z.object({
  id: z.string(), name: z.string(), fromStateId: z.string(), toStateId: z.string(),
  eventType: z.enum(['transitioned', 'rejected']),
});
const overviewReply = z.object({
  version: z.number(), states: z.array(overviewState), actions: z.array(overviewAction),
});
export const workflowOverviewHttp = { overviewReply };

@Injectable()
export class WorkflowOverviewService {
  constructor(
    private readonly gates: FeatureGateService,
    private readonly query: RecordQueryService,
  ) {}

  overview(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      // Gate first (brief section 7): before any feature data is read.
      // Deferred answers exactly like a nonexistent surface, and a
      // caller without app read access gets the same 404 below, so the
      // two refusals are indistinguishable.
      if (!await this.gates.isUsable(tx, context, XW10_FEATURE_ID)) {
        throw new NotFoundException(missingOverview);
      }
      // Guests never pass, even when the gate is available (8-3).
      const [member] = await tx.select().from(tenantMembers).where(and(
        eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
        isNull(tenantMembers.disabledAt),
      ));
      if (!member || member.memberKind === 'guest') {
        throw new NotFoundException(missingOverview);
      }
      const { app, visible } = await this.query.visibleRecords(tx, context, appId, missingOverview);
      if (!app.workflowEnabled) throw new NotFoundException(missingOverview);
      const published = await currentWorkflow(tx, { tenantId: context.tenantId, appId });
      if (!published) throw new NotFoundException(missingOverview);
      const graph = await readWorkflowGraph(tx, published);
      // Count caller-visible records pinned to this published workflow version.
      const rows = graph.states.length ? await tx.select({
        stateId: recordWorkflowState.stateId, count: sql<string>`count(*)::text`,
      }).from(recordWorkflowState).innerJoin(records, and(
        eq(recordWorkflowState.tenantId, records.tenantId),
        eq(recordWorkflowState.appId, records.appId),
        eq(recordWorkflowState.recordId, records.id),
      )).where(and(visible,
        eq(recordWorkflowState.workflowId, published.id),
        eq(recordWorkflowState.workflowVersion, published.version),
      )).groupBy(recordWorkflowState.stateId) : [];
      const counts = new Map(rows.map(({ stateId, count }) => [stateId, Number(count)]));
      return {
        version: graph.version,
        states: graph.states.map(({ id, code, name, initial, terminal }) => ({
          id, code, name, initial, terminal, count: counts.get(id) ?? 0,
        })),
        actions: graph.actions.map(({ id, name, fromStateId, toStateId, eventType }) => ({
          id, name, fromStateId, toStateId, eventType,
        })),
      };
    });
  }
}

@ApiTags('workflows')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('apps/:appId/workflow')
export class WorkflowOverviewController {
  constructor(private readonly overviews: WorkflowOverviewService) {}

  // Let authenticated guests reach the same 404 path as other feature denials.
  @GuestAccessible()
  @Get('overview')
  overview(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string) {
    return this.overviews.overview(context, parseInput(identifier, appId));
  }
}
