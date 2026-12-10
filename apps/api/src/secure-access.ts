import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, HttpCode, Injectable, NotFoundException,
  Param, Post, Put, Query, Req, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { X509Certificate } from 'node:crypto';
import {
  and, eq, gt, isNull, sql, tenantClientCaAnchors, tenantMembers, tenantSecureAccessConfigs, tenants, userDeviceCertificates,
  withTenantTransaction, type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import { z } from 'zod';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { normalizeCidr } from './ip-policy';
import {
  CLIENT_CERT_FINGERPRINT_HEADER, configFor, DEFAULT_CERTIFICATE_LIMIT, DEFAULT_VALIDITY_DAYS, evaluate, HARD_CERTIFICATE_LIMIT,
  MAX_ACTIVE_ANCHORS, type RequestLike,
} from './secure-access-gate';
import { writeTenantAudit } from './tenant-audit';
import { identifier, parseInput } from './validation';

// Batch2-A seg3 X-S1: Secure Access tenant administration -- trust anchors
// (tenant CA public certificates, two may be active at once), device
// certificate registration / revocation and the admission policy. The
// admission check itself lives in secure-access-gate.ts (no dependency on
// identity.ts, which consumes it). See docs/secure-access.md.

const CLIENT_AUTH_EKU = '1.3.6.1.5.5.7.3.2';

// ---------------------------------------------------------------------------
// Certificate parsing (public material only; every stored value is derived)
// ---------------------------------------------------------------------------

export interface ParsedCertificate {
  certificate: X509Certificate;
  pem: string;
  fingerprintSha256: string;
  serialNumber: string;
  subject: string;
  notBefore: string;
  notAfter: string;
}

function badRequest(field: string, message: string): never {
  throw new BadRequestException({ field, message });
}

export function parseCertificatePem(pem: string, field = 'certificatePem'): ParsedCertificate {
  if (/PRIVATE KEY/.test(pem)) badRequest(field, 'Only the public certificate may be registered');
  if ((pem.match(/-----BEGIN CERTIFICATE-----/g) ?? []).length !== 1) {
    badRequest(field, 'Exactly one PEM certificate is required');
  }
  let certificate: X509Certificate;
  try { certificate = new X509Certificate(pem); } catch { badRequest(field, 'Not a valid X.509 certificate (PEM)'); }
  const notBefore = new Date(certificate.validFrom).toISOString();
  const notAfter = new Date(certificate.validTo).toISOString();
  return {
    certificate, pem: certificate.toString(),
    fingerprintSha256: certificate.fingerprint256.replace(/:/g, '').toLowerCase(),
    serialNumber: certificate.serialNumber.toUpperCase().replace(/^0+(?=.)/, ''),
    subject: certificate.subject.replace(/\n/g, ', ').slice(0, 1000), notBefore, notAfter,
  };
}

// ---------------------------------------------------------------------------
// Tenant administration
// ---------------------------------------------------------------------------

const configInput = z.strictObject({
  mode: z.enum(['off', 'ip_or_certificate']),
  trustedCidrs: z.array(z.string().max(64)).max(100),
  maxCertificatesPerUser: z.number().int().min(1).max(HARD_CERTIFICATE_LIMIT),
  expectedVersion: z.number().int().min(0),
});
const anchorInput = z.strictObject({ label: z.string().trim().min(1).max(200), certificatePem: z.string().min(1).max(20_000) });
const certificateInput = z.strictObject({
  userId: identifier,
  deviceLabel: z.string().trim().min(1).max(200),
  certificatePem: z.string().min(1).max(20_000),
  validityDays: z.number().int().min(1).max(DEFAULT_VALIDITY_DAYS).optional(),
});
const listQuery = z.strictObject({ userId: identifier.optional() });

const anchorView = z.object({
  id: z.string(), label: z.string(), fingerprintSha256: z.string(), subject: z.string(), notBefore: z.string(), notAfter: z.string(),
  certificatePem: z.string(), status: z.enum(['active', 'revoked']), revokedAt: z.string().nullable(), createdAt: z.string(), usable: z.boolean(),
});
const certificateView = z.object({
  id: z.string(), userId: z.string(), anchorId: z.string(), deviceLabel: z.string(), serialNumber: z.string(),
  fingerprintSha256: z.string(), subject: z.string(), notBefore: z.string(), notAfter: z.string(), issuedAt: z.string(),
  expiresAt: z.string(), lastUsedAt: z.string().nullable(), revokedAt: z.string().nullable(),
  revokeReason: z.enum(['admin', 'member_disabled']).nullable(),
  status: z.enum(['active', 'revoked', 'expired', 'anchor_inactive']),
});
const configView = z.object({
  mode: z.enum(['off', 'ip_or_certificate']), trustedCidrs: z.array(z.string()), maxCertificatesPerUser: z.number(),
  hardCertificateLimit: z.literal(HARD_CERTIFICATE_LIMIT), defaultValidityDays: z.literal(DEFAULT_VALIDITY_DAYS),
  version: z.number(), fingerprintHeader: z.string(), anchors: z.array(anchorView),
});
export const secureAccessHttp = {
  configInput, anchorInput, certificateInput, listQuery, configView, anchorView, certificateView,
  certificatesReply: z.object({ certificates: z.array(certificateView) }),
};

type AnchorRow = typeof tenantClientCaAnchors.$inferSelect;
type DeviceRow = typeof userDeviceCertificates.$inferSelect;

const anchorUsable = (row: Pick<AnchorRow, 'status' | 'notAfter'>, now = Date.now()) =>
  row.status === 'active' && Date.parse(row.notAfter) > now;

function deviceStatus(row: DeviceRow, anchor: AnchorRow | undefined, now = Date.now()) {
  if (row.revokedAt) return 'revoked' as const;
  if (Date.parse(row.expiresAt) <= now) return 'expired' as const;
  if (!anchor || !anchorUsable(anchor, now)) return 'anchor_inactive' as const;
  return 'active' as const;
}

@Injectable()
export class SecureAccessAdminService {
  private run<T>(context: TenantContext, operation: (tx: TenantTransaction) => Promise<T>) {
    if ((context as TenantContext & { tokenId?: string }).tokenId) throw new ForbiddenException('无权限');
    return withTenantTransaction(context, async (tx) => {
      // Serialize with the rest of tenant administration (tenant row lock).
      const [settings] = await tx.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, context.tenantId)).for('update');
      const [member] = await tx.select().from(tenantMembers).where(and(
        eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
      ));
      if (!settings || !member?.isAdmin || member.disabledAt || member.memberKind !== 'member') throw new ForbiddenException('无权限');
      return operation(tx);
    });
  }

  private async view(tx: TenantTransaction, tenantId: string) {
    const config = await configFor(tx, tenantId);
    const anchors = await tx.select().from(tenantClientCaAnchors).where(eq(tenantClientCaAnchors.tenantId, tenantId));
    return {
      mode: config?.mode ?? 'off', trustedCidrs: config?.trustedCidrs ?? [],
      maxCertificatesPerUser: config?.maxCertificatesPerUser ?? DEFAULT_CERTIFICATE_LIMIT,
      hardCertificateLimit: HARD_CERTIFICATE_LIMIT, defaultValidityDays: DEFAULT_VALIDITY_DAYS,
      version: config?.version ?? 0, fingerprintHeader: CLIENT_CERT_FINGERPRINT_HEADER,
      anchors: anchors.sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((row) => ({
        id: row.id, label: row.label, fingerprintSha256: row.fingerprintSha256, subject: row.subject,
        notBefore: row.notBefore, notAfter: row.notAfter, certificatePem: row.certificatePem, status: row.status, revokedAt: row.revokedAt,
        createdAt: row.createdAt, usable: anchorUsable(row),
      })),
    };
  }

  get(context: TenantContext) {
    return this.run(context, (tx) => this.view(tx, context.tenantId));
  }

  update(context: TenantContext, input: z.infer<typeof configInput>, request: RequestLike) {
    return this.run(context, async (tx) => {
      const current = await configFor(tx, context.tenantId);
      if ((current?.version ?? 0) !== input.expectedVersion) {
        throw new ConflictException({ code: 'secure_access_version_conflict', version: current?.version ?? 0,
          message: 'Secure Access settings were changed by another administrator' });
      }
      const cidrs: string[] = [];
      for (const raw of input.trustedCidrs) {
        const parsed = normalizeCidr(raw.trim());
        if (!parsed) badRequest('trustedCidrs', `Invalid CIDR: ${raw}`);
        if (!cidrs.includes(parsed.cidr)) cidrs.push(parsed.cidr);
      }
      // Lockout guard: the administrator saving the policy must be
      // admitted by the NEW policy from this very request (trusted IP or
      // their own valid device certificate), or the save is refused.
      if (input.mode === 'ip_or_certificate') {
        const admission = await evaluate(tx, context.tenantId, { mode: input.mode, trustedCidrs: cidrs }, request, context.userId);
        if (!admission.allowed) {
          throw new ConflictException({ code: 'secure_access_lockout',
            message: 'This request would not be admitted by the new policy (add your network to the trusted CIDRs or sign in with your device certificate first)' });
        }
      }
      const values = {
        mode: input.mode, trustedCidrs: cidrs, maxCertificatesPerUser: input.maxCertificatesPerUser,
        version: (current?.version ?? 0) + 1, updatedBy: context.userId, updatedAt: new Date().toISOString(),
      };
      if (current) {
        await tx.update(tenantSecureAccessConfigs).set(values).where(eq(tenantSecureAccessConfigs.tenantId, context.tenantId));
      } else {
        await tx.insert(tenantSecureAccessConfigs).values({ tenantId: context.tenantId, ...values });
      }
      await writeTenantAudit(tx, context, 'tenant.secure_access.config_updated', 'tenant', context.tenantId, {
        before: current ? { mode: current.mode, trustedCidrs: current.trustedCidrs, maxCertificatesPerUser: current.maxCertificatesPerUser } : null,
        after: { mode: values.mode, trustedCidrs: cidrs, maxCertificatesPerUser: values.maxCertificatesPerUser },
      });
      return this.view(tx, context.tenantId);
    });
  }

  addAnchor(context: TenantContext, input: z.infer<typeof anchorInput>) {
    return this.run(context, async (tx) => {
      const parsed = parseCertificatePem(input.certificatePem);
      if (!parsed.certificate.ca) badRequest('certificatePem', 'A trust anchor must be a CA certificate (basicConstraints CA:TRUE)');
      if (Date.parse(parsed.notAfter) <= Date.now()) badRequest('certificatePem', 'The certificate has expired');
      const rows = await tx.select().from(tenantClientCaAnchors).where(eq(tenantClientCaAnchors.tenantId, context.tenantId));
      if (rows.some((row) => row.fingerprintSha256 === parsed.fingerprintSha256)) {
        throw new ConflictException({ code: 'anchor_already_registered', message: 'This CA certificate is already registered' });
      }
      if (rows.filter((row) => row.status === 'active').length >= MAX_ACTIVE_ANCHORS) {
        throw new ConflictException({ code: 'anchor_limit', limit: MAX_ACTIVE_ANCHORS,
          message: 'At most two active trust anchors may coexist; revoke one first' });
      }
      const [row] = await tx.insert(tenantClientCaAnchors).values({
        tenantId: context.tenantId, label: input.label, certificatePem: parsed.pem, fingerprintSha256: parsed.fingerprintSha256,
        subject: parsed.subject, notBefore: parsed.notBefore, notAfter: parsed.notAfter, createdBy: context.userId,
      }).returning({ id: tenantClientCaAnchors.id });
      await writeTenantAudit(tx, context, 'tenant.secure_access.anchor_registered', 'client_ca_anchor', row.id, {
        fingerprintSha256: parsed.fingerprintSha256, notBefore: parsed.notBefore, notAfter: parsed.notAfter,
      });
      return this.view(tx, context.tenantId);
    });
  }

  revokeAnchor(context: TenantContext, id: string) {
    return this.run(context, async (tx) => {
      const scope = and(eq(tenantClientCaAnchors.tenantId, context.tenantId), eq(tenantClientCaAnchors.id, id));
      const [row] = await tx.select().from(tenantClientCaAnchors).where(scope);
      if (!row) throw new NotFoundException('Trust anchor not found');
      if (row.status !== 'revoked') {
        const updated = await tx.update(tenantClientCaAnchors)
          .set({ status: 'revoked', revokedAt: new Date().toISOString(), revokedBy: context.userId })
          .where(and(scope, eq(tenantClientCaAnchors.status, 'active'))).returning({ id: tenantClientCaAnchors.id });
        if (updated.length !== 1) throw new ConflictException('The trust anchor changed concurrently; retry');
        await writeTenantAudit(tx, context, 'tenant.secure_access.anchor_revoked', 'client_ca_anchor', id,
          { fingerprintSha256: row.fingerprintSha256 });
      }
      return this.view(tx, context.tenantId);
    });
  }

  list(context: TenantContext, userId?: string) {
    return this.run(context, async (tx) => {
      const rows = await tx.select().from(userDeviceCertificates).where(and(
        eq(userDeviceCertificates.tenantId, context.tenantId), userId ? eq(userDeviceCertificates.userId, userId) : undefined,
      ));
      const anchors = new Map((await tx.select().from(tenantClientCaAnchors)
        .where(eq(tenantClientCaAnchors.tenantId, context.tenantId))).map((row) => [row.id, row]));
      return {
        certificates: rows.sort((a, b) => a.issuedAt.localeCompare(b.issuedAt)).map((row) => this.certificateOut(row, anchors.get(row.anchorId))),
      };
    });
  }

  private certificateOut(row: DeviceRow, anchor: AnchorRow | undefined) {
    return {
      id: row.id, userId: row.userId, anchorId: row.anchorId, deviceLabel: row.deviceLabel, serialNumber: row.serialNumber,
      fingerprintSha256: row.fingerprintSha256, subject: row.subject, notBefore: row.notBefore, notAfter: row.notAfter,
      issuedAt: row.issuedAt, expiresAt: row.expiresAt, lastUsedAt: row.lastUsedAt, revokedAt: row.revokedAt,
      revokeReason: row.revokeReason ?? null, status: deviceStatus(row, anchor),
    };
  }

  register(context: TenantContext, input: z.infer<typeof certificateInput>) {
    return this.run(context, async (tx) => {
      // Member row lock serializes concurrent registrations for one user,
      // so the limit below cannot be overshot by racing requests.
      const [member] = await tx.select().from(tenantMembers).where(and(
        eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, input.userId),
      )).for('update');
      if (!member) badRequest('userId', 'Not a tenant member');
      if (member.disabledAt) badRequest('userId', 'The member is disabled');
      const parsed = parseCertificatePem(input.certificatePem);
      const now = Date.now();
      if (parsed.certificate.ca) badRequest('certificatePem', 'A device certificate must not be a CA certificate');
      if (Date.parse(parsed.notAfter) <= now) badRequest('certificatePem', 'The certificate has expired');
      if (Date.parse(parsed.notBefore) > now) badRequest('certificatePem', 'The certificate is not yet valid');
      const eku = parsed.certificate.keyUsage;
      if (Array.isArray(eku) && eku.length && !eku.includes(CLIENT_AUTH_EKU)) {
        badRequest('certificatePem', 'The certificate is not valid for TLS client authentication (extendedKeyUsage)');
      }
      const anchors = await tx.select().from(tenantClientCaAnchors).where(eq(tenantClientCaAnchors.tenantId, context.tenantId));
      const issuer = anchors.filter((row) => anchorUsable(row, now)).find((row) => {
        const anchor = new X509Certificate(row.certificatePem);
        return parsed.certificate.checkIssued(anchor) && parsed.certificate.verify(anchor.publicKey);
      });
      if (!issuer) badRequest('certificatePem', 'The certificate is not signed by an active trust anchor of this tenant');
      const [taken] = await tx.select({ id: userDeviceCertificates.id }).from(userDeviceCertificates).where(and(
        eq(userDeviceCertificates.tenantId, context.tenantId), eq(userDeviceCertificates.fingerprintSha256, parsed.fingerprintSha256),
      ));
      if (taken) throw new ConflictException({ code: 'certificate_already_registered', message: 'This certificate is already registered' });
      const config = await configFor(tx, context.tenantId);
      const limit = Math.min(config?.maxCertificatesPerUser ?? DEFAULT_CERTIFICATE_LIMIT, HARD_CERTIFICATE_LIMIT);
      const [{ count }] = await tx.select({ count: sql<number>`count(*)::int` }).from(userDeviceCertificates).where(and(
        eq(userDeviceCertificates.tenantId, context.tenantId), eq(userDeviceCertificates.userId, input.userId),
        isNull(userDeviceCertificates.revokedAt), gt(userDeviceCertificates.expiresAt, new Date(now).toISOString()),
      ));
      if (count >= limit) {
        throw new ConflictException({ code: 'certificate_limit_exceeded', limit, hardLimit: HARD_CERTIFICATE_LIMIT,
          message: `A user may hold at most ${limit} valid certificates` });
      }
      const validityDays = input.validityDays ?? DEFAULT_VALIDITY_DAYS;
      const issuedAt = new Date(now).toISOString();
      const expiresAt = new Date(Math.min(Date.parse(parsed.notAfter), now + validityDays * 86_400_000)).toISOString();
      const [row] = await tx.insert(userDeviceCertificates).values({
        tenantId: context.tenantId, userId: input.userId, anchorId: issuer.id, deviceLabel: input.deviceLabel,
        certificatePem: parsed.pem, serialNumber: parsed.serialNumber, fingerprintSha256: parsed.fingerprintSha256,
        subject: parsed.subject, notBefore: parsed.notBefore, notAfter: parsed.notAfter, issuedAt, expiresAt,
        createdBy: context.userId,
      }).returning();
      await writeTenantAudit(tx, context, 'tenant.secure_access.certificate_registered', 'user', input.userId, {
        certificateId: row.id, deviceLabel: input.deviceLabel, serialNumber: parsed.serialNumber,
        fingerprintSha256: parsed.fingerprintSha256, expiresAt,
      });
      return this.certificateOut(row, issuer);
    });
  }

  /** Authoritative revocation: success is reported only after the row is updated. */
  revoke(context: TenantContext, id: string) {
    return this.run(context, async (tx) => {
      const scope = and(eq(userDeviceCertificates.tenantId, context.tenantId), eq(userDeviceCertificates.id, id));
      const [row] = await tx.select().from(userDeviceCertificates).where(scope).for('update');
      if (!row) throw new NotFoundException('Certificate not found');
      let current = row;
      if (!row.revokedAt) {
        const [updated] = await tx.update(userDeviceCertificates)
          .set({ revokedAt: new Date().toISOString(), revokedBy: context.userId, revokeReason: 'admin' })
          .where(and(scope, isNull(userDeviceCertificates.revokedAt))).returning();
        if (!updated) throw new ConflictException('The certificate changed concurrently; retry');
        current = updated;
        await writeTenantAudit(tx, context, 'tenant.secure_access.certificate_revoked', 'user', row.userId, {
          certificateId: id, serialNumber: row.serialNumber, fingerprintSha256: row.fingerprintSha256,
        });
      }
      const [anchor] = await tx.select().from(tenantClientCaAnchors).where(and(
        eq(tenantClientCaAnchors.tenantId, context.tenantId), eq(tenantClientCaAnchors.id, row.anchorId)));
      return this.certificateOut(current, anchor);
    });
  }
}

@ApiTags('tenant administration')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('tenant/secure-access')
export class SecureAccessAdminController {
  constructor(private readonly secureAccess: SecureAccessAdminService) {}

  @Get()
  get(@AuthenticatedTenant() context: TenantContext) { return this.secureAccess.get(context); }

  @Put()
  update(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown, @Req() request: RequestLike) {
    return this.secureAccess.update(context, parseInput(configInput, body), request);
  }

  @Post('anchors')
  addAnchor(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.secureAccess.addAnchor(context, parseInput(anchorInput, body));
  }

  @Post('anchors/:id/revoke')
  @HttpCode(200)
  revokeAnchor(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.secureAccess.revokeAnchor(context, parseInput(identifier, id));
  }

  @Get('certificates')
  list(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    return this.secureAccess.list(context, parseInput(listQuery, query).userId);
  }

  @Post('certificates')
  register(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.secureAccess.register(context, parseInput(certificateInput, body));
  }

  @Post('certificates/:id/revoke')
  @HttpCode(200)
  revoke(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.secureAccess.revoke(context, parseInput(identifier, id));
  }
}
