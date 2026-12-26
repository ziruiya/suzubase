// N4 N1-17: update options, plan B (main-line ruling B) -- a
// platform-wide feature-gate mechanism, deliberately separate from
// the AI plane's ai_feature_settings (the AI plane is NOT migrated;
// its rows keep their AI-specific semantics). The registry below is
// the single source of feature definitions; tenant_feature_states
// stores only per-tenant state overrides.
//
// State model (tenant x feature, three states):
//   available -- the feature is usable by the tenant's members;
//   deferred  -- the feature is delivered but not enabled for the
//                tenant (invisible / unusable). This is also the
//                rollback-off state: switching a live feature to
//                deferred never deletes or locks the feature's data,
//                and switching back restores it exactly;
//   preview   -- the feature is usable by tenant administrators
//                only (the "under consideration" surface).
// A feature with no override row follows its registry factory state.
// Existing features are NOT retrofitted (main-line ruling C): the
// registry only lists features that genuinely ship in a staged state,
// and everything unregistered is simply always available.
import {
  Body, Controller, ForbiddenException, Get, Injectable, NotFoundException, Param, Put, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  and, eq, sql, tenantFeatureStates, tenantMembers, withTenantTransaction,
  type FeatureGateState, type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import { z } from 'zod';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { parseInput } from './validation';
import { writeTenantAudit } from './tenant-audit';

export interface FeatureGateDefinition {
  id: string;
  factoryState: FeatureGateState;
}

export const FEATURE_GATE_REGISTRY: readonly FeatureGateDefinition[] = [
  // X-W5 external applications: specification frozen, construction
  // pending -- registered now so its rollout is gated from day one.
  { id: 'xw5-external-apps', factoryState: 'deferred' },
  // X-W10 workflow diagram state names: frozen pending the upstream
  // release it depends on.
  { id: 'xw10-workflow-diagram-states', factoryState: 'deferred' },
  // Batch 4: X-C1 People + X-C2 direct messages share ONE gate entry
  // (the kintone trial showed a single combined switch, "enable users
  // and messages"). Factory state available mirrors the kintone
  // factory-on shape; a tenant administrator may switch it off, which
  // hides both surfaces and refuses their APIs while retaining all
  // data (main-line freeze ruling, 2026-12-12).
  { id: 'xc-people-messages', factoryState: 'available' },
  // J3: the MCP gateway surface. Factory state deferred (brief 2.3
  // ruling): the gateway route answers as nonexistent until a tenant
  // administrator explicitly enables it.
  { id: 'j3-mcp', factoryState: 'deferred' },
  // J2: external public forms (brief 3.1 layer 0). Factory state
  // deferred: every J2 surface answers as nonexistent until a tenant
  // administrator explicitly enables the gate.
  { id: 'j2-public-forms', factoryState: 'deferred' },
  // J5 wave 1 + J5-2: the integration-connector framework (Teams +
  // Outlook). Factory state preview (J5 scope verdict 2026-12-25):
  // tenant administrators see and can configure the surface and may
  // promote their tenant to available; members still see nothing
  // until then. Real Microsoft 365 live verification is still a later
  // gate -- preview here means "configurable by administrators", and
  // nothing may be described as connected to Microsoft 365 until the
  // live gate passes.
  { id: 'j5-connectors', factoryState: 'preview' },
  // J1: form variants (Web-side scene forms). Factory state
  // deferred: variant definitions stay inert and every variant
  // surface answers as nonexistent until a tenant administrator
  // explicitly enables the gate; disabling it later falls back to
  // the standard form without deleting any definition.
  { id: 'j1-form-variants', factoryState: 'deferred' },
  // J4: the mail sharing surface (brief J4-CONSTRUCTION-BRIEF-20261213).
  // Factory state deferred: every J4 surface answers as nonexistent
  // until a tenant administrator explicitly enables the gate.
  { id: 'j4-mail-sharing', factoryState: 'deferred' },

  // X-W10 governance chain (customization change governance):
  // factory state deferred -- every governance surface answers as
  // nonexistent until a tenant administrator explicitly enables the
  // gate, and even then the tenant governance switch must also be
  // on (brief 9-16, two-condition rule).
  { id: 'xw10-customization-governance', factoryState: 'deferred' },
];

export function featureGateDefinition(featureId: string): FeatureGateDefinition | undefined {
  return FEATURE_GATE_REGISTRY.find((definition) => definition.id === featureId);
}

const stateInput = z.strictObject({
  // null clears the override: the feature returns to its factory state.
  state: z.enum(['available', 'deferred', 'preview']).nullable(),
});
const gateState = z.enum(['available', 'deferred', 'preview']);
const gateView = z.object({
  id: z.string(),
  factoryState: gateState,
  overrideState: gateState.nullable(),
  effectiveState: gateState,
  updatedBy: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
const listReply = z.object({ features: z.array(gateView) });
const availabilityReply = z.object({
  features: z.array(z.object({ id: z.string(), state: gateState, usable: z.boolean() })),
});
export const featureGateHttp = { stateInput, gateView, listReply, availabilityReply };

export interface FeatureGateView {
  id: string;
  factoryState: FeatureGateState;
  overrideState: FeatureGateState | null;
  effectiveState: FeatureGateState;
  updatedBy: string | null;
  updatedAt: string | null;
}

@Injectable()
export class FeatureGateService {
  private async memberOf(tx: TenantTransaction, context: TenantContext) {
    const [member] = await tx.select().from(tenantMembers).where(and(
      eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
    ));
    return member;
  }

  private async requireAdmin(tx: TenantTransaction, context: TenantContext) {
    const member = await this.memberOf(tx, context);
    if (!member?.isAdmin || member.disabledAt) throw new ForbiddenException('无权限');
    return member;
  }

  private async overrideOf(tx: TenantTransaction, tenantId: string, featureId: string) {
    const [row] = await tx.select().from(tenantFeatureStates).where(and(
      eq(tenantFeatureStates.tenantId, tenantId), eq(tenantFeatureStates.featureId, featureId),
    ));
    return row;
  }

  /** The effective state of one feature for one tenant. */
  async effectiveState(tx: TenantTransaction, tenantId: string, featureId: string): Promise<FeatureGateState> {
    const definition = featureGateDefinition(featureId);
    if (!definition) throw new NotFoundException('Unknown feature');
    const row = await this.overrideOf(tx, tenantId, featureId);
    return row?.state ?? definition.factoryState;
  }

  /**
   * The shared gate every gated feature surface consults: available
   * is usable by all members, preview by tenant administrators only,
   * deferred by nobody. Guests never pass a preview gate.
   */
  async isUsable(tx: TenantTransaction, context: TenantContext, featureId: string): Promise<boolean> {
    const state = await this.effectiveState(tx, context.tenantId, featureId);
    if (state === 'available') return true;
    if (state === 'deferred') return false;
    const member = await this.memberOf(tx, context);
    return Boolean(member?.isAdmin && !member.disabledAt && member.memberKind !== 'guest');
  }

  /** Member-facing availability map (the consumption surface). */
  async availability(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      const features = [];
      for (const definition of FEATURE_GATE_REGISTRY) {
        features.push({
          id: definition.id,
          state: await this.effectiveState(tx, context.tenantId, definition.id),
          usable: await this.isUsable(tx, context, definition.id),
        });
      }
      return { features };
    });
  }

  /** Administrator view: factory state, override and effective state. */
  async listForAdmin(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireAdmin(tx, context);
      const rows = await tx.select().from(tenantFeatureStates)
        .where(eq(tenantFeatureStates.tenantId, context.tenantId));
      const byId = new Map(rows.map((row) => [row.featureId, row]));
      const features: FeatureGateView[] = FEATURE_GATE_REGISTRY.map((definition) => {
        const row = byId.get(definition.id);
        return {
          id: definition.id,
          factoryState: definition.factoryState,
          overrideState: row?.state ?? null,
          effectiveState: row?.state ?? definition.factoryState,
          updatedBy: row?.updatedBy ?? null,
          updatedAt: row?.updatedAt ? new Date(row.updatedAt).toISOString() : null,
        };
      });
      return { features };
    });
  }

  /**
   * Set (or clear, with state = null) a tenant's state override. All
   * transitions land in the tenant audit trail with from/to states.
   * Switching state NEVER touches the feature's own data: deferred is
   * a gate on the surface, not a deletion or a lock.
   */
  async setState(context: TenantContext, featureId: string, state: FeatureGateState | null) {
    const definition = featureGateDefinition(featureId);
    if (!definition) throw new NotFoundException('Unknown feature');
    return withTenantTransaction(context, async (tx) => {
      await this.requireAdmin(tx, context);
      const existing = await this.overrideOf(tx, context.tenantId, featureId);
      const from = existing?.state ?? definition.factoryState;
      if (state === null) {
        if (existing) {
          await tx.delete(tenantFeatureStates).where(and(
            eq(tenantFeatureStates.tenantId, context.tenantId),
            eq(tenantFeatureStates.featureId, featureId),
          ));
        }
      } else {
        await tx.insert(tenantFeatureStates).values({
          tenantId: context.tenantId, featureId, state, updatedBy: context.userId,
        }).onConflictDoUpdate({
          target: [tenantFeatureStates.tenantId, tenantFeatureStates.featureId],
          set: { state, updatedBy: context.userId, updatedAt: sql`clock_timestamp()` },
        });
      }
      const to = state ?? definition.factoryState;
      if (from !== to || (state === null) !== !existing) {
        await writeTenantAudit(tx, context, 'feature-gate.state.update', 'feature-gate', featureId, {
          featureId, from, to, override: state,
        });
      }
      const row = await this.overrideOf(tx, context.tenantId, featureId);
      return {
        id: definition.id,
        factoryState: definition.factoryState,
        overrideState: row?.state ?? null,
        effectiveState: row?.state ?? definition.factoryState,
        updatedBy: row?.updatedBy ?? null,
        updatedAt: row?.updatedAt ? new Date(row.updatedAt).toISOString() : null,
      } satisfies FeatureGateView;
    });
  }
}

@ApiTags('feature-gates')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('tenant/feature-gates')
export class FeatureGateController {
  constructor(private readonly gates: FeatureGateService) {}

  @Get()
  list(@AuthenticatedTenant() context: TenantContext) {
    return this.gates.listForAdmin(context);
  }

  @Get('availability')
  availability(@AuthenticatedTenant() context: TenantContext) {
    return this.gates.availability(context);
  }

  @Put(':featureId')
  setState(
    @AuthenticatedTenant() context: TenantContext,
    @Param('featureId') featureId: string,
    @Body() body: unknown,
  ) {
    const input = parseInput(stateInput, body);
    return this.gates.setState(context, featureId, input.state);
  }
}
