import {
  Body, ConflictException, Controller, ForbiddenException, Get, Header, HttpCode, Injectable, Post, Put, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { randomUUID } from 'node:crypto';
import {
  and, eq, tenantBasicGates, tenantMembers, tenants, withTenantTransaction, type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import { z } from 'zod';
import { BASIC_FAILURE_LIMIT, BASIC_REALM, generateSecret, hashSecret } from './basic-gate';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { configFor } from './secure-access-gate';
import { writeTenantAudit } from './tenant-audit';
import { parseInput } from './validation';

// Batch2-A seg4 X-S2: BASIC perimeter gate -- tenant administration.
// Generate / rotate (routine or forced after a leak) / revoke the shared
// secret and switch the gate on or off; every change is written to the
// tenant audit trail WITHOUT the secret. No fixed rotation period is
// imposed. The check itself lives in basic-gate.ts. See
// docs/secure-access.md, BASIC section.

const versionInput = z.strictObject({ expectedVersion: z.number().int().min(0) });
const toggleInput = versionInput.extend({ enabled: z.boolean() });
const secretInput = versionInput.extend({
  // 'compromised' = forced replacement after a leak; 'rotation' = routine
  // (no fixed rotation period is imposed). Ignored for the first secret.
  reason: z.enum(['rotation', 'compromised']).optional(),
});
const gateView = z.object({
  enabled: z.boolean(), configured: z.boolean(), secretCreatedAt: z.string().nullable(), secretCreatedBy: z.string().nullable(),
  version: z.number(), realm: z.string(), trustedCidrs: z.array(z.string()), failureLimitPerMinute: z.number(),
});
export const basicGateHttp = {
  toggleInput, secretInput, revokeInput: versionInput, gateView,
  secretReply: gateView.extend({ secret: z.string(), username: z.string() }),
};

type GateRow = typeof tenantBasicGates.$inferSelect;

@Injectable()
export class BasicGateAdminService {
  private run<T>(context: TenantContext, operation: (tx: TenantTransaction) => Promise<T>) {
    if ((context as TenantContext & { tokenId?: string }).tokenId) throw new ForbiddenException('无权限');
    return withTenantTransaction(context, async (tx) => {
      const [settings] = await tx.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, context.tenantId)).for('update');
      const [member] = await tx.select().from(tenantMembers).where(and(
        eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
      ));
      if (!settings || !member?.isAdmin || member.disabledAt || member.memberKind !== 'member') throw new ForbiddenException('无权限');
      return operation(tx);
    });
  }

  private async current(tx: TenantTransaction, tenantId: string, expectedVersion?: number): Promise<GateRow | undefined> {
    const [row] = await tx.select().from(tenantBasicGates).where(eq(tenantBasicGates.tenantId, tenantId)).for('update');
    if (expectedVersion !== undefined && (row?.version ?? 0) !== expectedVersion) {
      throw new ConflictException({ code: 'basic_gate_version_conflict', version: row?.version ?? 0,
        message: 'The BASIC gate was changed by another administrator' });
    }
    return row;
  }

  private async save(tx: TenantTransaction, context: TenantContext, row: GateRow | undefined, values: Partial<GateRow>) {
    const next = { ...values, version: (row?.version ?? 0) + 1, updatedBy: context.userId, updatedAt: new Date().toISOString() };
    if (row) await tx.update(tenantBasicGates).set(next).where(eq(tenantBasicGates.tenantId, context.tenantId));
    else await tx.insert(tenantBasicGates).values({ tenantId: context.tenantId, ...next });
  }

  private async view(tx: TenantTransaction, tenantId: string) {
    const [row] = await tx.select().from(tenantBasicGates).where(eq(tenantBasicGates.tenantId, tenantId));
    return {
      enabled: row?.enabled ?? false, configured: Boolean(row?.secretHash), secretCreatedAt: row?.secretCreatedAt ?? null,
      secretCreatedBy: row?.secretCreatedBy ?? null, version: row?.version ?? 0, realm: BASIC_REALM,
      trustedCidrs: (await configFor(tx, tenantId))?.trustedCidrs ?? [], failureLimitPerMinute: BASIC_FAILURE_LIMIT,
    };
  }

  get(context: TenantContext) {
    return this.run(context, (tx) => this.view(tx, context.tenantId));
  }

  setEnabled(context: TenantContext, input: z.infer<typeof toggleInput>) {
    return this.run(context, async (tx) => {
      const row = await this.current(tx, context.tenantId, input.expectedVersion);
      if (input.enabled && !row?.secretHash) {
        throw new ConflictException({ code: 'basic_gate_secret_missing', message: 'Generate the access password before enabling the gate' });
      }
      if ((row?.enabled ?? false) !== input.enabled) {
        await this.save(tx, context, row, { enabled: input.enabled });
        await writeTenantAudit(tx, context, input.enabled ? 'tenant.basic_gate.enabled' : 'tenant.basic_gate.disabled',
          'tenant', context.tenantId, {});
      }
      return this.view(tx, context.tenantId);
    });
  }

  /**
   * Generates the first secret or replaces the current one (rotation, or
   * forced replacement after a leak). The old secret stops working when
   * this transaction commits. The plaintext is returned in THIS response
   * only; the database, the audit trail and every later response hold
   * none of it.
   */
  async rotate(context: TenantContext, input: z.infer<typeof secretInput>) {
    const secret = generateSecret();
    const secretHash = await hashSecret(secret);
    const view = await this.run(context, async (tx) => {
      const row = await this.current(tx, context.tenantId, input.expectedVersion);
      const secretId = randomUUID();
      await this.save(tx, context, row, {
        secretHash, secretId, secretCreatedAt: new Date().toISOString(), secretCreatedBy: context.userId,
      });
      if (row?.secretHash) {
        await writeTenantAudit(tx, context, 'tenant.basic_gate.secret_rotated', 'tenant', context.tenantId, {
          reason: input.reason ?? 'rotation', secretId, previousSecretId: row.secretId, gateEnabled: row.enabled,
        });
      } else {
        await writeTenantAudit(tx, context, 'tenant.basic_gate.secret_generated', 'tenant', context.tenantId, {
          secretId, gateEnabled: row?.enabled ?? false,
        });
      }
      return this.view(tx, context.tenantId);
    });
    return { ...view, secret, username: BASIC_REALM.toLowerCase() };
  }

  /** Revokes the secret: the hash is erased and the gate is switched off. */
  revoke(context: TenantContext, input: z.infer<typeof versionInput>) {
    return this.run(context, async (tx) => {
      const row = await this.current(tx, context.tenantId, input.expectedVersion);
      if (!row?.secretHash) throw new ConflictException({ code: 'basic_gate_secret_missing', message: 'No access password to revoke' });
      await this.save(tx, context, row, {
        enabled: false, secretHash: null, secretId: null, secretCreatedAt: null, secretCreatedBy: null,
      });
      await writeTenantAudit(tx, context, 'tenant.basic_gate.secret_revoked', 'tenant', context.tenantId, {
        previousSecretId: row.secretId, gateDisabled: true,
      });
      return this.view(tx, context.tenantId);
    });
  }
}

@ApiTags('tenant administration')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('tenant/basic-gate')
export class BasicGateAdminController {
  constructor(private readonly gate: BasicGateAdminService) {}

  @Get()
  get(@AuthenticatedTenant() context: TenantContext) { return this.gate.get(context); }

  @Put()
  setEnabled(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.gate.setEnabled(context, parseInput(toggleInput, body));
  }

  @Post('secret')
  @Header('Cache-Control', 'no-store')
  rotate(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.gate.rotate(context, parseInput(secretInput, body));
  }

  @Post('revoke')
  @HttpCode(200)
  revoke(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.gate.revoke(context, parseInput(versionInput, body));
  }
}
