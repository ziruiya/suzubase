import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException,
  Get, Header, HttpCode, Injectable, NotFoundException, Param, Patch, Post, Put, Query, Req, UseGuards,
} from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  and, apiTokens, apps, appVersions, eq, files, groupMembers, guestInvitations, guestMemberships, isNull, loginCredentials, loginEvents, workerHealth, memberGroups, notifications, oauthClients, oauthGrants, oauthHash, oauthTokens, organizations, records,
  spaceFiles, spaceMembers, spaceTemplates, spaceTopics, spaces, sql, tenantAuditEvents, tenantIpPolicies, tenantIpRules, tenantMembers, tenants, users, workflowAssignments, type TenantContext, type TenantTransaction, withTenantTransaction,
  inArray, memberTransferExceptions, oauthAuthorizationCodes, directoryTokens, directoryScopes, apiTokenHash, type DirectoryScope,
  scimConnectors, scimTokens, scimUsers, memberLocalLoginInvitations, findLocalLoginInvitation,
  or, lt, lte, organizationReservations, mailSendFailures, tenantMailConfigs, type OrganizationReservationBaseline, type OrganizationReservationOperation,
} from '@suzubase/db';
import { z } from 'zod';
import { AppSchemaService } from './app-schema';
import { requestDirectoryReprojection, requestFieldTypeReprojection } from './search-reprojection';
import { isReservedFromDomain, platformMailConfig, SMTP_ENCRYPTION_PORTS, tenantSmtpTransport, type SmtpEncryption } from './notification-worker';
import { decryptWebhookSecret, encryptWebhookSecret } from './automation-webhook';
import { AuthorizationService } from './authorization';
import { AuthenticatedTenant, isDirectoryToken, isScimToken, SessionGuard } from './identity';
import { identifier, parseInput, postgresErrorCode } from './validation';
import { OAUTH_SCOPES } from './oauth';
import { writeTenantAudit } from './tenant-audit';
import { clientIp } from './client-ip';
import { cidrContains, normalizeCidr, parseIpLiteral, rulesDigest } from './ip-policy';
import { revokeMemberCertificates } from './secure-access-gate';
import {
  commitPasswordChange, expiryPreview, passwordPolicyInput, passwordPolicyShape, policyColumns, policyView, preparePassword,
  shortens, weakerAdminFields, type RolePolicy,
} from './password-policy';
import { WorkflowRuntimeService } from './workflow-runtime';
import { finalizeIfSettled, remainingAssignments } from './member-deactivation';

const name = z.string().trim().min(1).max(120).refine((value) => !/[\x00\p{Surrogate}]/u.test(value));
const password = z.string().min(1).max(1024).refine((value) => !/[\x00\p{Surrogate}]/u.test(value));
const loginCode = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/i).transform((value) => value.toLowerCase());
// B2-B seg2 (X-S5 closure ①): external code of organizations and groups.
// A locator only; changing it is a dedicated operation (changeCode below).
export const directoryCode = z.string().min(1).max(100)
  .refine((value) => value === value.trim() && !/[\x00-\x1f\x7f\p{Surrogate}]/u.test(value), 'Invalid code');
const newUser = z.strictObject({
  email: z.email().max(254).transform((value) => value.toLowerCase()),
  loginName: loginCode,
  displayName: name,
  password,
  organizationId: identifier.nullable().optional(),
});
const organization = z.strictObject({ name, parentId: identifier.nullable() });
const organizationCreate = organization.extend({ code: directoryCode.optional() });
// B2-B seg4 (X-S8): organization advance scheduling inputs. A ref names an
// organization created by an earlier createOrganization operation in the
// same set; it is the only way to address not-yet-existing organizations.
const reservationRef = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
const reservationOperation = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('createOrganization'), ref: reservationRef, name, parentId: identifier.nullable().optional(), parentRef: reservationRef.optional(), code: directoryCode.optional() }),
  z.strictObject({ op: z.literal('renameOrganization'), organizationId: identifier, name }),
  z.strictObject({ op: z.literal('moveOrganization'), organizationId: identifier, parentId: identifier.nullable().optional(), parentRef: reservationRef.optional() }),
  z.strictObject({ op: z.literal('deleteOrganization'), organizationId: identifier }),
  z.strictObject({ op: z.literal('moveMember'), userId: identifier, organizationId: identifier.nullable().optional(), organizationRef: reservationRef.optional() }),
  z.strictObject({ op: z.literal('setMemberGroups'), userId: identifier, groupIds: z.array(identifier).max(200) }),
]);
const organizationReservationOperations = z.strictObject({ operations: z.array(reservationOperation).max(500) });
const organizationReservationSchedule = z.strictObject({ executeAt: z.iso.datetime() });

type ReservationRow = typeof organizationReservations.$inferSelect;
type ReservationOperationError = { index: number; code: string; message: string };

class ReservationValidationError extends Error {
  constructor(readonly errors: ReservationOperationError[]) {
    super(errors.map((error) => error.message).join('; '));
  }
}
const policy = z.strictObject({
  localDrafts: z.boolean().optional(),
  timeZone: z.string().max(64).refine((value) => {
    try {
      return /^[A-Za-z0-9_+/-]+$/.test(value) && Boolean(new Intl.DateTimeFormat('en', { timeZone: value }));
    } catch {
      return false;
    }
  }).optional(),
  allowAppCreation: z.boolean(),
  // B2-C X-M1-L: the tenant system language (initial language for new
  // members only; existing members keep their snapshot).
  systemLanguage: z.enum(['ja', 'zh']).optional(),
  // Legacy single-policy fields (pre X-S3). Optional; when sent they set
  // the MEMBER policy and raise (never lower) the administrator policy so
  // it is never weaker. The full policy lives at /tenant/password-policy.
  passwordMinimum: z.number().int().min(8).max(128).optional(), passwordComplexity: z.boolean().optional(),
  notificationEmailDisabled: z.boolean().optional(),
});

const userPatch = z.strictObject({
  displayName: name.optional(), organizationId: identifier.nullable().optional(),
  canManageRecycleBin: z.boolean().optional(), canReadArchivedFields: z.boolean().optional(),
});
const resetInput = z.strictObject({ password });
// B2-B seg1 (U-01): preset transferee and administrator-chosen handover.
const transfereeInput = z.strictObject({ transfereeUserId: identifier.nullable() });
const transferInput = z.strictObject({
  toUserId: identifier,
  exceptionIds: z.array(identifier).min(1).max(500).optional(),
});
const exceptionQuery = z.strictObject({ status: z.enum(['open', 'resolved']).optional(), userId: identifier.optional() });
const groupInput = z.strictObject({ name });
const groupCreate = groupInput.extend({ code: directoryCode.optional() });
// Dedicated code change (closure ①): the caller states the code it saw, so a
// concurrent change is detected instead of silently overwritten.
const codeChange = z.strictObject({ expectedCode: z.string().min(1).max(100), newCode: directoryCode });
const servicesInput = z.strictObject({
  canCreateApps: z.boolean().optional(), canManageRecycleBin: z.boolean().optional(), canReadArchivedFields: z.boolean().optional(),
}).refine((value) => Object.keys(value).length > 0, 'Set at least one service flag');
const directoryTokenInput = z.strictObject({
  label: z.string().trim().min(1).max(120).refine((value) => !/[\x00\p{Surrogate}]/u.test(value)),
  scopes: z.array(z.enum(directoryScopes)).min(1).max(directoryScopes.length).refine((value) => new Set(value).size === value.length),
  expiresInDays: z.number().int().min(1).max(366).nullable().optional(),
});
const membershipInput = z.strictObject({ included: z.boolean() });
// B2-B seg3 (X-S6 closure ③): provisioning connector administration.
const connectorName = z.string().trim().min(1).max(120).refine((value) => !/[\x00-\x1f\x7f\p{Surrogate}]/u.test(value));
const scimTokenLifetime = z.number().int().min(1).max(730);
const scimConnectorInput = z.strictObject({ name: connectorName, expiresInDays: scimTokenLifetime.optional() });
// overlapHours: how long the previous token(s) stay valid after rotation
// (0 = revoke at once). Expiries are only ever shortened.
const scimRotateInput = z.strictObject({ expiresInDays: scimTokenLifetime.optional(), overlapHours: z.number().int().min(0).max(168).optional() });
const provisioningPermissionInput = z.strictObject({ granted: z.boolean() });
const localLoginAcceptInput = z.strictObject({ token: z.string().regex(/^sbi1_[A-Za-z0-9_-]{43}$/), password });
const LOCAL_LOGIN_INVITATION_TTL_MS = 7 * 24 * 3600 * 1000;
// Keyset cursor over (created_at, id): "<iso>|<uuid>" of the last row seen.
const pageCursor = z.string().regex(/^[^|]{10,}\|[0-9a-f-]{36}$/i).optional();
function cursorParts(after?: string) {
  if (!after) return undefined;
  const [at, id] = after.split('|');
  return { at: at!, id: id! };
}
const oauthRedirectUri = z.string().url().max(2000).refine((value) => {
  const url = new URL(value);
  return url.protocol === 'https:' || (url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1'));
}, 'Redirect URIs must be https, or http on localhost');
const oauthClientCreateInput = z.strictObject({
  name: z.string().trim().min(1).max(200),
  clientType: z.enum(['confidential', 'public']),
  redirectUris: z.array(oauthRedirectUri).min(1).max(10),
  allowedScopes: z.array(z.enum(OAUTH_SCOPES)).min(1),
});
const oauthClientSummary = z.object({
  id: identifier, clientId: z.string(), name: z.string(), clientType: z.enum(['confidential', 'public']),
  redirectUris: z.array(z.string()), allowedScopes: z.array(z.string()), enabled: z.boolean(), createdAt: z.string(),
});
const oauthClientCreated = oauthClientSummary.extend({ clientSecret: z.string().nullable() });
const oauthClientRotated = z.object({ clientSecret: z.string() });

const auditQuery = z.strictObject({
  action: z.string().max(120).optional(), actorId: identifier.optional(),
  from: z.iso.datetime().optional(), to: z.iso.datetime().optional(),
  after: pageCursor,
});
const loginQuery = z.strictObject({
  success: z.enum(['true', 'false']).optional(),
  from: z.iso.datetime().optional(), to: z.iso.datetime().optional(),
  after: pageCursor,
});
const permissionQuery = z.strictObject({ userId: identifier.optional(), organizationId: identifier.optional() })
  .refine((value) => Boolean(value.userId) !== Boolean(value.organizationId), 'Choose exactly one subject');
const ipPolicyInput = z.strictObject({
  enabled: z.boolean(),
  rules: z.array(z.strictObject({
    cidr: z.string().min(1).max(64),
    note: z.string().max(500).nullable().optional(),
  })).max(1000),
  expectedVersion: z.number().int().min(0),
  // SGA-CODE-02: digest of the normalized rule set the admin confirmed.
  // The server recomputes it from the normalized rules in the same
  // transaction and rejects with 409 when it does not match, so a rule
  // set changed after the confirmation dialog can never be saved under
  // the old confirmation.
  rulesDigest: z.string().regex(/^[a-f0-9]{64}$/),
  acknowledgeLockoutRisk: z.boolean().optional(),
});
// X-M1-S: tenant-custom SMTP settings. The shape mirrors the official
// system-mail matrix field for field (sender address, host, port +
// encryption, auth toggle, account name, password); the port is
// optional because picking an encryption mode applies the customary
// preset port (SuzuBase extension, see notification-worker.ts).
const mailSmtpShape = z.strictObject({
  fromAddress: z.email().max(254).transform((value) => value.toLowerCase()),
  host: z.string().trim().min(1).max(253),
  port: z.number().int().min(1).max(65535).optional(),
  encryption: z.enum(['plain', 'ssl', 'starttls']),
  authEnabled: z.boolean(),
  authUser: z.string().trim().min(1).max(254).optional(),
  // Omitted on update = keep the stored password; it is never echoed.
  password: z.string().min(1).max(1024).optional(),
});
const mailSmtpInput = z.strictObject({
  mode: z.enum(['platform-relay', 'tenant-smtp']),
  smtp: mailSmtpShape.optional(),
  clearPassword: z.boolean().optional(),
});
const mailTestInput = z.strictObject({
  recipient: z.email().max(254).transform((value) => value.toLowerCase()),
  smtp: mailSmtpShape,
});
const tenantSmtpView = z.object({
  fromAddress: z.string().nullable(), host: z.string().nullable(),
  port: z.number().int().nullable(),
  encryption: z.enum(['plain', 'ssl', 'starttls']).nullable(),
  authEnabled: z.boolean(), authUser: z.string().nullable(),
  passwordSet: z.boolean(), updatedAt: z.string().nullable(),
});

type MailConfigRow = typeof tenantMailConfigs.$inferSelect;

function mailConfigView(row: MailConfigRow | undefined) {
  return {
    sendingMode: (row?.mode ?? 'platform-relay') as 'platform-relay' | 'tenant-smtp',
    tenantSmtp: {
      fromAddress: row?.fromAddress ?? null,
      host: row?.host ?? null,
      port: row?.port ?? null,
      encryption: (row?.encryption ?? null) as SmtpEncryption | null,
      authEnabled: row?.authEnabled ?? false,
      authUser: row?.authUser ?? null,
      passwordSet: Boolean(row?.passwordCiphertext),
      updatedAt: row?.updatedAt ?? null,
    },
  };
}

export const tenantHttp = { scimConnectorInput, scimRotateInput, provisioningPermissionInput, localLoginAcceptInput, policy, passwordPolicyInput, passwordPolicyPreviewInput: passwordPolicyShape, newUser, organizationCreate, groupCreate, codeChange, servicesInput, directoryTokenInput, userPatch, resetInput, transfereeInput, transferInput, exceptionQuery, organization, organizationReservationOperations, organizationReservationSchedule, groupInput, membershipInput, auditQuery, loginQuery, permissionQuery, ipPolicyInput,
  oauthClientCreateInput, oauthClientSummary, oauthClientCreated, oauthClientRotated,
  oauthClientsReply: z.object({ clients: z.array(oauthClientSummary) }),
  // B2-C X-M1-P: platform mail status + send failure history replies.
  mailSettingsReply: z.object({
    mode: z.literal('platform-relay'), host: z.string().nullable(), port: z.number().int().nullable(),
    from: z.string().nullable(), fromDomain: z.string().nullable(), relayAuthorized: z.boolean().nullable(),
    // X-M1-S: the tenant's effective sending mode and its own SMTP
    // settings view (never the password; passwordSet only).
    sendingMode: z.enum(['platform-relay', 'tenant-smtp']),
    tenantSmtp: tenantSmtpView,
  }),
  mailSmtpInput, mailTestInput,
  mailSmtpReply: z.object({
    sendingMode: z.enum(['platform-relay', 'tenant-smtp']),
    tenantSmtp: tenantSmtpView,
  }),
  mailTestReply: z.object({ sent: z.literal(true), server: z.string() }),
  mailFailuresReply: z.object({ failures: z.array(z.object({
    id: identifier, notificationId: identifier.nullable(), recipient: z.string(),
    attemptedAt: z.string(), server: z.string(), error: z.string(),
  })) }) };

@Injectable()
export class TenantAdminService {
  constructor(private readonly schema: AppSchemaService, private readonly authorization: AuthorizationService,
    private readonly workflows: WorkflowRuntimeService) {}

  private run<T>(
    context: TenantContext,
    operation: (tx: TenantTransaction, settings: typeof tenants.$inferSelect) => Promise<T>,
  ) {
    return withTenantTransaction(context, async (tx) => {
      // Serialize tenant administration so organization moves and removals check one consistent tree.
      const [settings] = await tx.select().from(tenants).where(eq(tenants.id, context.tenantId)).for('update');
      const [member] = await tx.select().from(tenantMembers).where(and(
        eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
      ));
      if (!settings || !member?.isAdmin || member.disabledAt) throw new ForbiddenException('无权限');
      return operation(tx, settings);
    });
  }

  directory(context: TenantContext) {
    return this.run(context, async (tx, settings) => {
      const members = await tx.select({
        id: users.id, loginName: users.loginName, email: users.email, displayName: users.displayName,
        isAdmin: tenantMembers.isAdmin, canManageRecycleBin: tenantMembers.canManageRecycleBin, canReadArchivedFields: tenantMembers.canReadArchivedFields, disabledAt: tenantMembers.disabledAt, organizationId: tenantMembers.organizationId,
        status: tenantMembers.status, transfereeUserId: tenantMembers.transfereeUserId,
      }).from(users).innerJoin(tenantMembers, and(
        eq(users.tenantId, tenantMembers.tenantId), eq(users.id, tenantMembers.userId),
      )).where(eq(users.tenantId, context.tenantId));
      return {
        settings,
        members: members.map((member) => ({
          ...member,
          label: (member.displayName ?? member.email) + (member.status === 'inactive' ? '（已停用）'
            : member.status === 'deactivation_pending_transfer' ? '（已停权·待转交）' : ''),
        })),
        organizations: await tx.select().from(organizations).where(eq(organizations.tenantId, context.tenantId)),
        groups: await tx.select().from(memberGroups).where(eq(memberGroups.tenantId, context.tenantId)),
        groupMembers: await tx.select().from(groupMembers).where(eq(groupMembers.tenantId, context.tenantId)),
      };
    });
  }

  settings(context: TenantContext, input: z.infer<typeof policy>) {
    return this.run(context, async (tx, current) => {
      const [before] = await tx.select({ timeZone: tenants.timeZone }).from(tenants)
        .where(eq(tenants.id, context.tenantId));
      const { passwordMinimum, passwordComplexity, ...rest } = input;
      const legacy: Partial<typeof tenants.$inferInsert> = {};
      if (passwordMinimum !== undefined) {
        legacy.passwordMinimum = passwordMinimum;
        legacy.adminPasswordMinimum = Math.max(current.adminPasswordMinimum, passwordMinimum);
      }
      if (passwordComplexity !== undefined) {
        legacy.passwordComplexity = passwordComplexity;
        legacy.adminPasswordComplexity = current.adminPasswordComplexity || passwordComplexity;
      }
      const [settings] = await tx.update(tenants).set({ ...rest, ...legacy }).where(eq(tenants.id, context.tenantId)).returning();
      await writeTenantAudit(tx, context, 'tenant.settings.update', 'tenant', context.tenantId,
        { keys: Object.keys(input) });
      // O4-CODE-01: datetime search text is projected in the tenant
      // zone; a zone change invalidates every projected datetime, so
      // queue the reprojection in the same transaction.
      if (input.timeZone !== undefined && before && input.timeZone !== before.timeZone) {
        await requestFieldTypeReprojection(tx, context, 'datetime', 'tenant-timezone');
      }
      return settings;
    });
  }

  // B2-C X-M1-P: platform mail status + send failure history. The
  // history is the official one-month / last-10 window; the status view
  // shows the platform Relay configuration (never credentials).
  // X-M1-S: the view also carries the tenant's own sending
  // configuration, and B2C-P3-5 closes here -- the whole mail surface
  // is administrator-only, as docs/system-mail.md has always stated,
  // so the read goes through run() like every other admin read.
  mailSettings(context: TenantContext) {
    return this.run(context, async (tx) => {
      const [row] = await tx.select().from(tenantMailConfigs)
        .where(eq(tenantMailConfigs.tenantId, context.tenantId));
      return { ...platformMailConfig(), ...mailConfigView(row) };
    });
  }

  // X-M1-S: save the tenant's sending mode / own SMTP settings. The
  // password is stored only as credential-channel ciphertext; omitting
  // it keeps the stored one, clearPassword wipes it. Audit records the
  // mode and whether the password changed -- never the password.
  updateMailSmtp(context: TenantContext, input: z.infer<typeof mailSmtpInput>) {
    return this.run(context, async (tx) => {
      const [existing] = await tx.select().from(tenantMailConfigs)
        .where(eq(tenantMailConfigs.tenantId, context.tenantId));
      if (input.mode === 'platform-relay') {
        // Switching back keeps the stored SMTP settings dormant (the
        // official surface behaves the same way: external-server
        // values are not the sending path while the built-in server
        // is selected).
        await tx.insert(tenantMailConfigs).values({
          tenantId: context.tenantId, mode: 'platform-relay', updatedBy: context.userId,
        }).onConflictDoUpdate({
          target: tenantMailConfigs.tenantId,
          set: { mode: 'platform-relay', updatedBy: context.userId, updatedAt: sql`clock_timestamp()` },
        });
        await writeTenantAudit(tx, context, 'tenant.mail_settings.update', 'tenant', context.tenantId,
          { mode: 'platform-relay' });
        const [row] = await tx.select().from(tenantMailConfigs)
          .where(eq(tenantMailConfigs.tenantId, context.tenantId));
        return mailConfigView(row);
      }
      const smtp = input.smtp;
      if (!smtp) {
        throw new BadRequestException({
          code: 'mail_smtp_incomplete', fields: ['smtp'],
          message: '自前SMTPサーバーの設定が必要です',
        });
      }
      const domain = smtp.fromAddress.slice(smtp.fromAddress.lastIndexOf('@') + 1);
      if (isReservedFromDomain(domain)) {
        throw new BadRequestException({
          code: 'mail_from_domain_reserved', fields: ['fromAddress'],
          message: 'プラットフォームの予約ドメインは差出人に使用できません',
        });
      }
      let passwordCiphertext = existing?.passwordCiphertext ?? null;
      if (input.clearPassword) passwordCiphertext = null;
      if (smtp.password) passwordCiphertext = encryptWebhookSecret(smtp.password);
      const missing: string[] = [];
      if (smtp.authEnabled && !smtp.authUser) missing.push('authUser');
      if (smtp.authEnabled && !passwordCiphertext) missing.push('password');
      if (missing.length) {
        throw new BadRequestException({
          code: 'mail_smtp_incomplete', fields: missing,
          message: 'SMTP認証に必要な項目が不足しています',
        });
      }
      const values = {
        tenantId: context.tenantId, mode: 'tenant-smtp' as const,
        fromAddress: smtp.fromAddress, host: smtp.host,
        port: smtp.port ?? SMTP_ENCRYPTION_PORTS[smtp.encryption],
        encryption: smtp.encryption, authEnabled: smtp.authEnabled,
        authUser: smtp.authEnabled ? smtp.authUser! : null,
        passwordCiphertext: smtp.authEnabled ? passwordCiphertext : null,
        updatedBy: context.userId,
      };
      const { tenantId: _tenantId, ...set } = values;
      await tx.insert(tenantMailConfigs).values(values).onConflictDoUpdate({
        target: tenantMailConfigs.tenantId,
        set: { ...set, updatedAt: sql`clock_timestamp()` },
      });
      await writeTenantAudit(tx, context, 'tenant.mail_settings.update', 'tenant', context.tenantId,
        { mode: 'tenant-smtp', passwordChanged: Boolean(smtp.password) || Boolean(input.clearPassword) });
      const [row] = await tx.select().from(tenantMailConfigs)
        .where(eq(tenantMailConfigs.tenantId, context.tenantId));
      return mailConfigView(row);
    });
  }

  // X-M1-S: test mail against the SUBMITTED settings -- saving first
  // is not required (the official flow also enters the settings, sends
  // a test mail, then saves). A failed attempt lands in the tenant's
  // send failure history exactly like a failed notification send.
  async sendMailTest(context: TenantContext, input: z.infer<typeof mailTestInput>) {
    const existing = await this.run(context, async (tx) => {
      const [row] = await tx.select().from(tenantMailConfigs)
        .where(eq(tenantMailConfigs.tenantId, context.tenantId));
      return row ?? null;
    });
    const smtp = input.smtp;
    const domain = smtp.fromAddress.slice(smtp.fromAddress.lastIndexOf('@') + 1);
    if (isReservedFromDomain(domain)) {
      throw new BadRequestException({
        code: 'mail_from_domain_reserved', fields: ['fromAddress'],
        message: 'プラットフォームの予約ドメインは差出人に使用できません',
      });
    }
    let password = smtp.password;
    if (!password && smtp.authEnabled && existing?.passwordCiphertext) {
      password = decryptWebhookSecret(existing.passwordCiphertext);
    }
    const missing: string[] = [];
    if (smtp.authEnabled && !smtp.authUser) missing.push('authUser');
    if (smtp.authEnabled && !password) missing.push('password');
    if (missing.length) {
      throw new BadRequestException({
        code: 'mail_smtp_incomplete', fields: missing,
        message: 'SMTP認証に必要な項目が不足しています',
      });
    }
    const port = smtp.port ?? SMTP_ENCRYPTION_PORTS[smtp.encryption];
    const server = `${smtp.host}:${port}`;
    const transport = tenantSmtpTransport({
      fromAddress: smtp.fromAddress, host: smtp.host, port,
      encryption: smtp.encryption, authEnabled: smtp.authEnabled,
      authUser: smtp.authUser, password,
    });
    try {
      await transport.sendMail({
        from: smtp.fromAddress, to: input.recipient,
        subject: 'SuzuBase test mail',
        text: 'This is a test message sent from the SuzuBase tenant SMTP settings.\nSuzuBase の送信設定から送られたテストメールです。',
        messageId: '<mail-test-' + randomUUID() + '@suzubase.local>',
      });
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      await this.run(context, async (tx) => {
        await tx.insert(mailSendFailures).values({
          tenantId: context.tenantId, notificationId: null,
          recipient: input.recipient, server, error: message,
        });
      });
      throw new BadRequestException({ code: 'mail_test_send_failed', message });
    }
    await this.run(context, async (tx) => {
      await writeTenantAudit(tx, context, 'tenant.mail_settings.test', 'tenant', context.tenantId,
        { recipient: input.recipient, server });
    });
    return { sent: true as const, server };
  }

  mailFailures(context: TenantContext) {
    return this.run(context, async (tx) => {
      const rows = await tx.select({
        id: mailSendFailures.id, notificationId: mailSendFailures.notificationId,
        recipient: mailSendFailures.recipient, attemptedAt: mailSendFailures.attemptedAt,
        server: mailSendFailures.server, error: mailSendFailures.error,
      }).from(mailSendFailures).where(and(
        eq(mailSendFailures.tenantId, context.tenantId),
        sql`${mailSendFailures.attemptedAt} >= clock_timestamp() - interval '1 month'`,
      )).orderBy(sql`${mailSendFailures.attemptedAt} DESC`).limit(10);
      return { failures: rows };
    });
  }

  // Batch2-A X-S3: password policy administration.
  getPasswordPolicy(context: TenantContext) {
    return this.run(context, async (_tx, settings) => policyView(settings));
  }

  previewPasswordPolicy(context: TenantContext, input: { member: RolePolicy; admin: RolePolicy }) {
    return this.run(context, (tx, settings) => expiryPreview(tx, context.tenantId, input, settings));
  }

  updatePasswordPolicy(context: TenantContext, input: z.infer<typeof passwordPolicyInput>) {
    return this.run(context, async (tx, settings) => {
      const weaker = weakerAdminFields(input.member, input.admin);
      if (weaker.length) {
        throw new BadRequestException({
          code: 'admin_password_policy_weaker', fields: weaker,
          message: `管理者のパスワードポリシーは一般ユーザーより弱くできません（${weaker.join(', ')}）`,
        });
      }
      const before = policyView(settings);
      const shortened = shortens(before.member.maxAgeDays, input.member.maxAgeDays)
        || shortens(before.admin.maxAgeDays, input.admin.maxAgeDays);
      const changes: Partial<typeof tenants.$inferInsert> = policyColumns(input.member, input.admin);
      let preview: Awaited<ReturnType<typeof expiryPreview>> | undefined;
      if (shortened) {
        // A shortening must be previewed first: the confirmed count is
        // re-derived here and must match what the administrator saw.
        preview = await expiryPreview(tx, context.tenantId, input, settings);
        if (input.previewedExpiredCount !== preview.expiredTotal) {
          throw new ConflictException({
            code: 'password_policy_preview_required', ...preview,
            message: '有効期限を短縮する前に、影響人数をプレビューで確認してください。',
          });
        }
        changes.passwordExpiryGraceUntil = input.graceDays
          ? new Date(Date.now() + input.graceDays * 86_400_000).toISOString() : null;
      } else if (input.graceDays !== undefined) {
        throw new BadRequestException({
          code: 'password_policy_grace_without_shortening',
          message: '猶予期間は有効期限を短縮するときにのみ設定できます。',
        });
      }
      const [saved] = await tx.update(tenants).set(changes).where(eq(tenants.id, context.tenantId)).returning();
      await writeTenantAudit(tx, context, 'tenant.password_policy.update', 'tenant', context.tenantId, {
        before: { member: before.member, admin: before.admin },
        after: { member: input.member, admin: input.admin },
        shortened, graceDays: shortened ? input.graceDays ?? 0 : null,
        expiredAtSave: preview?.expiredTotal ?? null,
      });
      return policyView(saved);
    });
  }

  // R7 sub-gate A (T4): tenant IP restriction administration. Only member
  // sessions may write: TenantAdminService.run already requires an admin
  // member (the sample guest is not an admin), and token contexts are
  // rejected explicitly below.
  private assertMemberSession(context: TenantContext) {
    if ((context as TenantContext & { tokenId?: string }).tokenId) {
      throw new ForbiddenException('无权限');
    }
  }

  getIpPolicy(context: TenantContext, currentIpRaw: string) {
    this.assertMemberSession(context);
    return this.run(context, async (tx) => {
      const [policy] = await tx.select().from(tenantIpPolicies)
        .where(eq(tenantIpPolicies.tenantId, context.tenantId));
      const rules = await tx.select({ cidr: tenantIpRules.cidr, note: tenantIpRules.note })
        .from(tenantIpRules).where(eq(tenantIpRules.tenantId, context.tenantId))
        .orderBy(tenantIpRules.cidr);
      const parsed = parseIpLiteral(currentIpRaw);
      return {
        enabled: policy?.enabled ?? false, version: policy?.version ?? 0, rules,
        currentIp: parsed?.normalized ?? currentIpRaw,
      };
    });
  }

  updateIpPolicy(context: TenantContext, input: z.infer<typeof ipPolicyInput>, currentIpRaw: string) {
    this.assertMemberSession(context);
    return this.run(context, async (tx) => {
      // run() already locked the tenant row FOR UPDATE, which serializes
      // tenant administration; the policy row lock keeps the version
      // check and the replace atomic within this transaction.
      const [policy] = await tx.select().from(tenantIpPolicies)
        .where(eq(tenantIpPolicies.tenantId, context.tenantId)).for('update');
      const versionBefore = policy?.version ?? 0;
      if (input.expectedVersion !== versionBefore) {
        throw new ConflictException({
          code: 'ip_policy_version_conflict', version: versionBefore,
          message: 'IP制限ポリシーは他の管理者によって更新されました。最新の内容を確認してから保存してください。',
        });
      }
      const byCidr = new Map<string, string | null>();
      for (const rule of input.rules) {
        const parsed = normalizeCidr(rule.cidr);
        if (!parsed) {
          throw new BadRequestException({ field: 'rules', message: `CIDR の形式が正しくありません: ${rule.cidr}` });
        }
        // SGA-CODE-03: a duplicate CIDR (including duplicates that only
        // appear after normalization, e.g. 203.0.113.77/24 vs
        // 203.0.113.0/24) is a 400, never a silent dedupe. The DB unique
        // constraint stays as a backstop.
        if (byCidr.has(parsed.cidr)) {
          throw new BadRequestException({
            field: 'rules', code: 'ip_policy_duplicate_cidr', cidr: parsed.cidr,
            message: `CIDR が重複しています: ${parsed.cidr}`,
          });
        }
        byCidr.set(parsed.cidr, rule.note ?? null);
      }
      const rules = [...byCidr.entries()].map(([cidr, note]) => ({ cidr, note }));
      // SGA-CODE-02: bind the save to the digest the admin confirmed.
      // Recomputed here, inside the same (tenant-row-locked) transaction
      // as the expectedVersion and lockout checks below, from the
      // normalized rule set actually being saved.
      const serverDigest = rulesDigest(rules.map((rule) => rule.cidr));
      if (input.rulesDigest !== serverDigest) {
        throw new ConflictException({
          code: 'ip_policy_rules_digest_mismatch', digest: serverDigest,
          message: 'ルール内容が確認時点から変更されています。最新の内容を確認してから保存してください。',
        });
      }
      if (rules.length > 200) {
        throw new BadRequestException({ field: 'rules', message: 'IP制限ルールは最大 200 件までです' });
      }
      if (input.enabled && rules.length === 0) {
        throw new BadRequestException({ field: 'rules', message: 'IP制限を有効にするには、許可する CIDR を 1 件以上登録してください' });
      }
      const current = parseIpLiteral(currentIpRaw);
      const coversCurrentIp = !input.enabled
        || Boolean(current && rules.some((rule) => cidrContains(rule.cidr, current)));
      if (input.enabled && !coversCurrentIp && input.acknowledgeLockoutRisk !== true) {
        throw new ConflictException({
          code: 'ip_policy_lockout_risk', currentIp: current?.normalized ?? currentIpRaw,
          message: '現在の接続元 IP が許可リストに含まれていません。このまま保存すると、保存した管理者自身が締め出されます。',
        });
      }
      const versionAfter = versionBefore + 1;
      if (policy) {
        await tx.update(tenantIpPolicies).set({
          enabled: input.enabled, version: versionAfter, updatedBy: context.userId,
          updatedAt: new Date().toISOString(),
        }).where(eq(tenantIpPolicies.tenantId, context.tenantId));
      } else {
        await tx.insert(tenantIpPolicies).values({
          tenantId: context.tenantId, enabled: input.enabled, version: versionAfter,
          updatedBy: context.userId,
        });
      }
      await tx.delete(tenantIpRules).where(eq(tenantIpRules.tenantId, context.tenantId));
      if (rules.length) {
        await tx.insert(tenantIpRules).values(rules.map((rule) => ({
          tenantId: context.tenantId, cidr: rule.cidr, note: rule.note, createdBy: context.userId,
        })));
      }
      // The digest is always recomputed server-side from the normalized
      // rule set; nothing the client claims about it is trusted.
      await writeTenantAudit(tx, context, 'ip_policy.update', 'tenant', context.tenantId, {
        enabled: input.enabled, ruleCount: rules.length, coversCurrentIp,
        versionBefore, versionAfter, digest: rulesDigest(rules.map((rule) => rule.cidr)),
      });
      return { enabled: input.enabled, version: versionAfter, rules };
    });
  }

  // T6: tenant-wide API token overview + emergency revoke-all. Token rows
  // live in the authentication schema under the tenant RLS policy, so this
  // runs inside the ordinary admin transaction.
  tokenOverview(context: TenantContext) {
    return this.run(context, async (tx) => {
      const rows = await tx.select({
        id: apiTokens.id, appId: apiTokens.appId, appName: apps.name, issuedBy: apiTokens.issuedBy,
        issuerName: sql<string>`COALESCE(${users.displayName}, ${users.loginName}, ${users.email})`,
        label: apiTokens.label, actions: apiTokens.actions, createdAt: apiTokens.createdAt, revokedAt: apiTokens.revokedAt,
      }).from(apiTokens).innerJoin(apps, and(eq(apps.tenantId, apiTokens.tenantId), eq(apps.id, apiTokens.appId)))
        .innerJoin(users, and(eq(users.tenantId, apiTokens.tenantId), eq(users.id, apiTokens.issuedBy)))
        .where(eq(apiTokens.tenantId, context.tenantId)).orderBy(sql`${apiTokens.createdAt} DESC`);
      return { tokens: rows };
    });
  }

  async revokeAllTokens(context: TenantContext) {
    return this.run(context, async (tx) => {
      const revoked = await tx.update(apiTokens).set({ revokedAt: sql`clock_timestamp()` })
        .where(and(eq(apiTokens.tenantId, context.tenantId), isNull(apiTokens.revokedAt))).returning({ id: apiTokens.id });
      await writeTenantAudit(tx, context, 'tenant.tokens.revoke_all', 'tenant', context.tenantId, { count: revoked.length });
      return { revoked: revoked.length };
    });
  }

  /** R6-6C: worker failure classification, latest first. */
  workerHealth(context: TenantContext) {
    return this.run(context, async (tx) => {
      return tx.select({
        id: workerHealth.id, component: workerHealth.component, category: workerHealth.category,
        failures: workerHealth.failures, sample: workerHealth.sample,
        windowStart: workerHealth.windowStart, windowEnd: workerHealth.windowEnd,
      }).from(workerHealth).where(eq(workerHealth.tenantId, context.tenantId))
        .orderBy(sql`${workerHealth.windowEnd} DESC, ${workerHealth.id} DESC`).limit(100);
    });
  }

  // T9 (R7-J): tenant usage dashboard. Every figure is aggregated from
  // the live database at request time; generatedAt stamps the snapshot.
  // Storage counts retained objects only (purgedAt IS NULL), matching the
  // file lifecycle contract shared with the space attachment domain.
  usage(context: TenantContext) {
    return this.run(context, async (tx) => {
      const [recordTotal] = await tx.select({ n: sql<string>`count(*)::text` }).from(records)
        .where(and(eq(records.tenantId, context.tenantId), isNull(records.deletedAt)));
      const byAppRows = await tx.select({ appId: records.appId, name: apps.name, n: sql<string>`count(*)::text` })
        .from(records).innerJoin(apps, and(eq(apps.tenantId, records.tenantId), eq(apps.id, records.appId)))
        .where(and(eq(records.tenantId, context.tenantId), isNull(records.deletedAt)))
        .groupBy(records.appId, apps.name).orderBy(apps.name);
      const [appStorage] = await tx.select({ bytes: sql<string>`COALESCE(sum(${files.bytes}), 0)::text` }).from(files)
        .where(and(eq(files.tenantId, context.tenantId), isNull(files.purgedAt)));
      const [spaceStorage] = await tx.select({ bytes: sql<string>`COALESCE(sum(${spaceFiles.bytes}), 0)::text` }).from(spaceFiles)
        .where(and(eq(spaceFiles.tenantId, context.tenantId), isNull(spaceFiles.purgedAt)));
      const [memberRow] = await tx.select({
        total: sql<string>`count(*)::text`,
        disabled: sql<string>`count(*) FILTER (WHERE ${tenantMembers.disabledAt} IS NOT NULL)::text`,
      }).from(tenantMembers).where(eq(tenantMembers.tenantId, context.tenantId));
      const [guestRow] = await tx.select({ n: sql<string>`count(*)::text` }).from(guestMemberships)
        .where(and(eq(guestMemberships.tenantId, context.tenantId), eq(guestMemberships.status, 'active')));
      const [inviteRow] = await tx.select({ n: sql<string>`count(*)::text` }).from(guestInvitations)
        .where(and(eq(guestInvitations.tenantId, context.tenantId), eq(guestInvitations.status, 'pending')));
      const [spaceRow] = await tx.select({ n: sql<string>`count(*)::text` }).from(spaces)
        .where(and(eq(spaces.tenantId, context.tenantId), isNull(spaces.deletedAt)));
      const [appRow] = await tx.select({
        total: sql<string>`count(*)::text`,
        archived: sql<string>`count(*) FILTER (WHERE ${apps.archivedAt} IS NOT NULL)::text`,
      }).from(apps).where(and(eq(apps.tenantId, context.tenantId), isNull(apps.deletedAt)));
      const [noticeRow] = await tx.select({
        total: sql<string>`count(*)::text`,
        unread: sql<string>`count(*) FILTER (WHERE ${notifications.readAt} IS NULL)::text`,
      }).from(notifications).where(eq(notifications.tenantId, context.tenantId));
      const [auditRow] = await tx.select({ n: sql<string>`count(*)::text` }).from(tenantAuditEvents)
        .where(eq(tenantAuditEvents.tenantId, context.tenantId));
      return {
        generatedAt: new Date().toISOString(),
        records: {
          total: Number(recordTotal.n),
          byApp: byAppRows.map((row) => ({ appId: row.appId, name: row.name, count: Number(row.n) })),
        },
        storageBytes: {
          apps: Number(appStorage.bytes), spaces: Number(spaceStorage.bytes),
          total: Number(appStorage.bytes) + Number(spaceStorage.bytes),
        },
        members: { total: Number(memberRow.total), disabled: Number(memberRow.disabled) },
        guests: { activeMemberships: Number(guestRow.n), pendingInvitations: Number(inviteRow.n) },
        spaces: { total: Number(spaceRow.n) },
        apps: { total: Number(appRow.total), archived: Number(appRow.archived) },
        notifications: { total: Number(noticeRow.total), unread: Number(noticeRow.unread) },
        auditEvents: { total: Number(auditRow.n) },
      };
    });
  }

  // T10 (R7-J): read-only administrative inventory of spaces and space
  // templates, complementing the user-side management surfaces.
  inventory(context: TenantContext) {
    return this.run(context, async (tx) => {
      const spaceRows = await tx.select({
        id: spaces.id, name: spaces.name, visibility: spaces.visibility, deletedAt: spaces.deletedAt,
      }).from(spaces).where(eq(spaces.tenantId, context.tenantId)).orderBy(spaces.name);
      const memberCounts = await tx.select({ spaceId: spaceMembers.spaceId, n: sql<string>`count(*)::text` })
        .from(spaceMembers).where(eq(spaceMembers.tenantId, context.tenantId)).groupBy(spaceMembers.spaceId);
      const appCounts = await tx.select({ spaceId: apps.spaceId, n: sql<string>`count(*)::text` })
        .from(apps).where(and(eq(apps.tenantId, context.tenantId), isNull(apps.deletedAt))).groupBy(apps.spaceId);
      const topicCounts = await tx.select({ spaceId: spaceTopics.spaceId, n: sql<string>`count(*)::text` })
        .from(spaceTopics).where(eq(spaceTopics.tenantId, context.tenantId)).groupBy(spaceTopics.spaceId);
      const bySpace = (rows: { spaceId: string | null; n: string }[]) =>
        new Map(rows.filter((row) => row.spaceId).map((row) => [row.spaceId!, Number(row.n)]));
      const members = bySpace(memberCounts); const appBy = bySpace(appCounts); const topics = bySpace(topicCounts);
      const templateRows = await tx.select({
        id: spaceTemplates.id, name: spaceTemplates.name, createdAt: spaceTemplates.createdAt,
        createdByName: sql<string | null>`COALESCE(${users.displayName}, ${users.loginName}, ${users.email})`,
        appCount: sql<number>`jsonb_array_length(${spaceTemplates.snapshot} -> 'apps')`,
      }).from(spaceTemplates).leftJoin(users, and(eq(users.tenantId, spaceTemplates.tenantId), eq(users.id, spaceTemplates.createdBy)))
        .where(eq(spaceTemplates.tenantId, context.tenantId)).orderBy(spaceTemplates.name);
      return {
        spaces: spaceRows.map((row) => ({
          id: row.id, name: row.name, visibility: row.visibility,
          state: row.deletedAt ? 'deleted' as const : 'active' as const,
          memberCount: members.get(row.id) ?? 0, appCount: appBy.get(row.id) ?? 0, topicCount: topics.get(row.id) ?? 0,
        })),
        templates: templateRows.map((row) => ({
          id: row.id, name: row.name, createdByName: row.createdByName, appCount: row.appCount,
          createdAt: row.createdAt,
        })),
      };
    });
  }

  // T5: login history (success + attributed failures), newest first.
  loginHistory(context: TenantContext, input: z.infer<typeof loginQuery>) {
    return this.run(context, async (tx) => {
      const rows = await tx.select({
        id: loginEvents.id, userId: loginEvents.userId, loginName: loginEvents.loginName,
        userName: sql<string | null>`COALESCE(${users.displayName}, ${users.loginName}, ${users.email})`,
        success: loginEvents.success, ip: loginEvents.ip, userAgent: loginEvents.userAgent, createdAt: loginEvents.createdAt,
      }).from(loginEvents).leftJoin(users, and(eq(users.tenantId, loginEvents.tenantId), eq(users.id, loginEvents.userId)))
        .where(and(eq(loginEvents.tenantId, context.tenantId),
          input.success === undefined ? undefined : eq(loginEvents.success, input.success === 'true'),
          input.from ? sql`${loginEvents.createdAt} >= ${input.from}::timestamptz` : undefined,
          input.to ? sql`${loginEvents.createdAt} < ${input.to}::timestamptz` : undefined,
          cursorParts(input.after) ? sql`(${loginEvents.createdAt}, ${loginEvents.id}) < (${cursorParts(input.after)!.at}::timestamptz, ${cursorParts(input.after)!.id}::uuid)` : undefined,
        )).orderBy(sql`${loginEvents.createdAt} DESC, ${loginEvents.id} DESC`).limit(101);
      const last = rows[100];
      return { items: rows.slice(0, 100), next: rows.length > 100 && last ? `${last.createdAt}|${last.id}` : null };
    });
  }

  // T5: the unified management audit trail. Reading the audit tab is itself
  // audited (audit.list / audit.export) per the frozen T5 definition.
  auditTrail(context: TenantContext, input: z.infer<typeof auditQuery>, recordAccess = true) {
    return this.run(context, async (tx) => {
      const rows = await tx.select().from(tenantAuditEvents).where(and(
        eq(tenantAuditEvents.tenantId, context.tenantId),
        input.action ? eq(tenantAuditEvents.action, input.action) : undefined,
        input.actorId ? eq(tenantAuditEvents.actorId, input.actorId) : undefined,
        input.from ? sql`${tenantAuditEvents.createdAt} >= ${input.from}::timestamptz` : undefined,
        input.to ? sql`${tenantAuditEvents.createdAt} < ${input.to}::timestamptz` : undefined,
        cursorParts(input.after) ? sql`(${tenantAuditEvents.createdAt}, ${tenantAuditEvents.id}) < (${cursorParts(input.after)!.at}::timestamptz, ${cursorParts(input.after)!.id}::uuid)` : undefined,
      )).orderBy(sql`${tenantAuditEvents.createdAt} DESC, ${tenantAuditEvents.id} DESC`).limit(101);
      if (recordAccess) await writeTenantAudit(tx, context, 'audit.list', 'tenant', context.tenantId, {});
      const actors = new Map<string, string>();
      for (const row of rows) {
        if (!actors.has(row.actorId)) {
          const [user] = await tx.select({ name: sql<string>`COALESCE(${users.displayName}, ${users.loginName}, ${users.email})` })
            .from(users).where(and(eq(users.tenantId, context.tenantId), eq(users.id, row.actorId)));
          actors.set(row.actorId, user?.name ?? row.actorId);
        }
      }
      const last = rows[100];
      return {
        items: rows.slice(0, 100).map((row) => ({ ...row, actorName: actors.get(row.actorId) })),
        next: rows.length > 100 && last ? `${last.createdAt}|${last.id}` : null,
      };
    });
  }

  // R7-J T7: OAuth client administration. Registration, secret rotation
  // and disable are tenant-admin only and audited; rotation and disable
  // revoke every grant and token of the client in the same transaction
  // (frozen spec T7-06).
  private async revokeClientCredentials(tx: TenantTransaction, context: TenantContext, clientRowId: string) {
    const grants = await tx.select({ id: oauthGrants.id }).from(oauthGrants)
      .where(and(eq(oauthGrants.tenantId, context.tenantId), eq(oauthGrants.clientRowId, clientRowId), eq(oauthGrants.status, 'active')));
    if (grants.length) {
      await tx.update(oauthGrants).set({ status: 'revoked', revokedAt: new Date().toISOString() })
        .where(and(eq(oauthGrants.tenantId, context.tenantId), eq(oauthGrants.clientRowId, clientRowId), eq(oauthGrants.status, 'active')));
    }
    await tx.update(oauthTokens).set({ revokedAt: new Date().toISOString() })
      .where(and(eq(oauthTokens.tenantId, context.tenantId), eq(oauthTokens.grantId, sql`ANY(SELECT id FROM oauth_grants WHERE client_row_id = ${clientRowId})`), isNull(oauthTokens.revokedAt)));
    return grants.length;
  }

  async listOAuthClients(context: TenantContext) {
    return this.run(context, async (tx) => {
      const rows = await tx.select().from(oauthClients)
        .where(eq(oauthClients.tenantId, context.tenantId)).orderBy(oauthClients.createdAt);
      return {
        clients: rows.map((row) => ({
          id: row.id, clientId: row.clientId, name: row.name, clientType: row.clientType as 'confidential' | 'public',
          redirectUris: row.redirectUris, allowedScopes: row.allowedScopes, enabled: row.enabled, createdAt: row.createdAt,
        })),
      };
    });
  }

  async createOAuthClient(context: TenantContext, input: z.infer<typeof oauthClientCreateInput>) {
    return this.run(context, async (tx) => {
      const clientId = 'sboc_' + randomBytes(18).toString('base64url');
      const secret = input.clientType === 'confidential' ? 'sbcs_' + randomBytes(32).toString('base64url') : null;
      const [row] = await tx.insert(oauthClients).values({
        tenantId: context.tenantId, clientId, name: input.name, clientType: input.clientType,
        secretHash: secret ? oauthHash(secret) : null,
        redirectUris: input.redirectUris, allowedScopes: input.allowedScopes, createdBy: context.userId,
      }).returning();
      await writeTenantAudit(tx, context, 'oauth.client.created', 'oauth-client', row.id, { clientId, clientType: input.clientType });
      return {
        id: row.id, clientId: row.clientId, name: row.name, clientType: row.clientType as 'confidential' | 'public',
        redirectUris: row.redirectUris, allowedScopes: row.allowedScopes, enabled: row.enabled, createdAt: row.createdAt,
        clientSecret: secret,
      };
    });
  }

  async rotateOAuthClientSecret(context: TenantContext, clientRowId: string) {
    return this.run(context, async (tx) => {
      const [row] = await tx.select().from(oauthClients)
        .where(and(eq(oauthClients.tenantId, context.tenantId), eq(oauthClients.id, clientRowId)));
      if (!row) throw new NotFoundException('OAuth client not found');
      if (row.clientType !== 'confidential') throw new BadRequestException('Public clients have no secret');
      const secret = 'sbcs_' + randomBytes(32).toString('base64url');
      await tx.update(oauthClients).set({ secretHash: oauthHash(secret) })
        .where(and(eq(oauthClients.tenantId, context.tenantId), eq(oauthClients.id, row.id)));
      const revoked = await this.revokeClientCredentials(tx, context, row.id);
      await writeTenantAudit(tx, context, 'oauth.client.secret_rotated', 'oauth-client', row.id, { revokedGrants: revoked });
      return { clientSecret: secret };
    });
  }

  async disableOAuthClient(context: TenantContext, clientRowId: string) {
    return this.run(context, async (tx) => {
      const [row] = await tx.select().from(oauthClients)
        .where(and(eq(oauthClients.tenantId, context.tenantId), eq(oauthClients.id, clientRowId)));
      if (!row) throw new NotFoundException('OAuth client not found');
      await tx.update(oauthClients).set({ enabled: false })
        .where(and(eq(oauthClients.tenantId, context.tenantId), eq(oauthClients.id, row.id)));
      const revoked = await this.revokeClientCredentials(tx, context, row.id);
      await writeTenantAudit(tx, context, 'oauth.client.disabled', 'oauth-client', row.id, { revokedGrants: revoked });
      return {
        id: row.id, clientId: row.clientId, name: row.name, clientType: row.clientType as 'confidential' | 'public',
        redirectUris: row.redirectUris, allowedScopes: row.allowedScopes, enabled: false, createdAt: row.createdAt,
      };
    });
  }

  async auditCsv(context: TenantContext, input: z.infer<typeof auditQuery>) {
    const { items } = await this.auditTrail(context, input, false);
    await this.run(context, async (tx) => {
      await writeTenantAudit(tx, context, 'audit.export', 'tenant', context.tenantId, { rows: items.length });
    });
    const esc = (value: unknown) => `"${String(value ?? '').replaceAll('"', '""')}"`;
    const lines = [['created_at', 'actor', 'action', 'target_type', 'target_id', 'detail'].join(',')];
    for (const row of items) {
      lines.push([row.createdAt, row.actorName, row.action, row.targetType ?? '', row.targetId ?? '',
        JSON.stringify(row.detail)].map(esc).join(','));
    }
    return lines.join('\n');
  }

  // M7: permission overview. Effective access is the five-layer evaluation
  // for the concrete user; configured access lists the raw ACL rules that
  // mention the user's subjects. The two are reported side by side, never
  // merged, and no field values are exposed.
  permissionOverview(context: TenantContext, input: z.infer<typeof permissionQuery>) {
    return this.run(context, async (tx) => {
      const subjects = input.userId
        ? await tx.select({ userId: tenantMembers.userId, organizationId: tenantMembers.organizationId, disabledAt: tenantMembers.disabledAt })
          .from(tenantMembers).where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, input.userId)))
        : await tx.select({ userId: tenantMembers.userId, organizationId: tenantMembers.organizationId, disabledAt: tenantMembers.disabledAt })
          .from(tenantMembers).where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.organizationId, input.organizationId!))).limit(50);
      if (!subjects.length) throw new NotFoundException('Subject not found');
      const tenantApps = await tx.select().from(apps).where(and(eq(apps.tenantId, context.tenantId), isNull(apps.deletedAt)));
      const result = [];
      for (const subject of subjects) {
        const [user] = await tx.select({ name: sql<string>`COALESCE(${users.displayName}, ${users.loginName}, ${users.email})` })
          .from(users).where(and(eq(users.tenantId, context.tenantId), eq(users.id, subject.userId)));
        const memberships = await tx.select({ groupId: groupMembers.groupId }).from(groupMembers)
          .where(and(eq(groupMembers.tenantId, context.tenantId), eq(groupMembers.userId, subject.userId)));
        const subjectKeys = new Set([
          `user:${subject.userId}`,
          ...(subject.organizationId ? [`organization:${subject.organizationId}`] : []),
          ...memberships.map(({ groupId }) => `group:${groupId}`),
        ]);
        const appResults = [];
        for (const app of tenantApps) {
          const [snapshot] = await tx.select().from(appVersions).where(and(
            eq(appVersions.tenantId, context.tenantId), eq(appVersions.appId, app.id),
            eq(appVersions.version, app.publishedSchemaVersion)));
          const acl = snapshot?.aclConfiguration;
          const matches = (rules: { subject: { kind: string; id?: string } }[] | undefined) =>
            (rules ?? []).filter((rule) => rule.subject.id && subjectKeys.has(`${rule.subject.kind}:${rule.subject.id}`));
          const configured = acl ? {
            app: matches(acl.app), record: matches(acl.record), field: matches(acl.field),
          } : { app: [], record: [], field: [] };
          let effective: Record<string, unknown> | null = null;
          if (!subject.disabledAt && !app.archivedAt) {
            try {
              const userContext: TenantContext = { tenantId: context.tenantId, userId: subject.userId };
              const { access } = await this.schema.access(tx, userContext, app.id, 'view');
              const [flags] = await tx.select({
                create: sql<boolean>`COALESCE(${this.authorization.appScope(userContext, app.id, 'create')}, false)`,
                edit: sql<boolean>`COALESCE(${this.authorization.appScope(userContext, app.id, 'edit')}, false)`,
                del: sql<boolean>`COALESCE(${this.authorization.appScope(userContext, app.id, 'delete')}, false)`,
                manage: sql<boolean>`COALESCE(${this.authorization.appManagementScope(userContext)}, false)`,
              }).from(apps).where(eq(apps.id, app.id));
              const fields = await this.schema.getFields(tx, context, app.id, app.publishedSchemaVersion);
              const visible = fields.filter((field) => this.authorization.fieldDecision(access, field.fieldId, 'view').allowed).length;
              effective = {
                canView: true, canCreate: flags.create, canEdit: flags.edit, canDelete: flags.del, canManage: flags.manage,
                recordViewScope: this.authorization.recordScope(access, 'view') ? 'conditional' : 'all',
                fieldsVisible: visible, fieldsTotal: fields.length,
                spaceId: app.spaceId,
              };
            } catch (error) {
              if (!(error instanceof NotFoundException)) throw error;
            }
          }
          appResults.push({ appId: app.id, appName: app.name, groupId: app.groupId, effective, configured });
        }
        result.push({ userId: subject.userId, userName: user?.name ?? subject.userId, disabled: Boolean(subject.disabledAt), apps: appResults });
      }
      return { subjects: result };
    });
  }


  // R7 sub-gate B: guests are managed exclusively from space settings.
  // Tenant member management must not change a guest's organization,
  // privilege flags or group memberships (the DB CHECK/triggers are the
  // backstop; this is the clean application-level refusal).
  private async assertNotGuest(tx: TenantTransaction, context: TenantContext, id: string) {
    const [target] = await tx.select({ memberKind: tenantMembers.memberKind }).from(tenantMembers)
      .where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, id)));
    if (target?.memberKind === 'guest') {
      throw new ForbiddenException('Guests are managed from space settings');
    }
  }

  // SGA-CODE-04: the system principal must never gain login credentials
  // or a membership through ordinary member management.
  private async assertNotSystemPrincipal(tx: TenantTransaction, context: TenantContext, id: string) {
    const [target] = await tx.select({ principalType: users.principalType }).from(users)
      .where(and(eq(users.tenantId, context.tenantId), eq(users.id, id)));
    if (target?.principalType === 'system') {
      throw new ForbiddenException('System principal cannot be managed as a member');
    }
  }

  createUser(context: TenantContext, input: z.infer<typeof newUser>) {
    return this.run(context, (tx, settings) => this.createUserTx(tx, context, settings, input)).catch(this.referenceError);
  }

  /**
   * B2-B seg2 (contract ②): the single member-creation rule. UI, User API,
   * its kintone compatibility adapter and directory CSV all end here, inside
   * the caller's administration transaction.
   */
  async createUserTx(tx: TenantTransaction, context: TenantContext, settings: typeof tenants.$inferSelect,
    { password: value, organizationId, ...input }: Omit<z.infer<typeof newUser>, 'password'> & { password?: string },
    options: { externallyManaged?: boolean } = {}) {
    // B2-B seg3 (X-S6 closure ②): an externally managed account (SCIM) is
    // created WITHOUT a local password -- no credential row at all, so no
    // default password can exist, be used or be returned. Local sign-in is
    // enabled later only by an explicit administrator invitation.
    if (value === undefined && !options.externallyManaged) throw new BadRequestException({ field: 'password', message: 'Password is required' });
    if (value !== undefined && options.externallyManaged) throw new BadRequestException({ field: 'password', message: 'Externally managed accounts never receive a password' });
    // Batch2-A X-S3 (merged): a password set at creation goes through the
    // tenant password policy (preparePassword) -- the rule the tenant UI
    // path enforced on main -- and is committed below as an
    // administrator-set temporary credential (must-change at first login).
    const passwordHash = value === undefined ? undefined : await preparePassword(tx, settings,
      { tenantId: context.tenantId, isAdmin: false, loginName: input.loginName, email: input.email }, value);
    const [email] = await tx.select({ id: users.id }).from(users).where(and(
      eq(users.tenantId, context.tenantId), sql`lower(${users.email}) = ${input.email}`,
    ));
    const [loginName] = await tx.select({ id: users.id }).from(users).where(and(
      eq(users.tenantId, context.tenantId), eq(users.loginName, input.loginName),
    ));
    const duplicates = [email && 'email', loginName && 'loginName'].filter(Boolean);
    if (duplicates.length) throw new ConflictException({ code: 'directory_duplicate', duplicates });
    const [user] = await tx.insert(users).values({ ...input, tenantId: context.tenantId }).returning();
    const identity = { tenantId: context.tenantId, userId: user.id };
    // B2-C X-M1-L: snapshot the tenant system locale onto the new
    // member; from here on the member's locale is independent.
    await tx.insert(tenantMembers).values({
      ...identity, organizationId: organizationId ?? null,
      language: settings.systemLanguage, displayTimeZone: settings.timeZone,
    });
    if (passwordHash !== undefined) {
      await tx.insert(loginCredentials).values({ ...identity, email: user.email, passwordHash });
      await commitPasswordChange(tx, settings, { ...identity, isAdmin: false }, true);
    }
    await writeTenantAudit(tx, context, 'member.created', 'user', user.id,
      { loginName: user.loginName, organizationId: organizationId ?? null, ...(options.externallyManaged ? { externallyManaged: true, localPassword: false } : {}) });
    return user;
  }

  updateUser(context: TenantContext, id: string, input: { displayName?: string; organizationId?: string | null; canManageRecycleBin?: boolean; canReadArchivedFields?: boolean }) {
    return this.run(context, (tx) => this.updateUserTx(tx, context, id, input)).catch(this.referenceError);
  }

  async updateUserTx(tx: TenantTransaction, context: TenantContext, id: string,
    input: { displayName?: string; organizationId?: string | null; canManageRecycleBin?: boolean; canReadArchivedFields?: boolean }) {
    await this.assertNotSystemPrincipal(tx, context, id);
    await this.assertNotGuest(tx, context, id);
    await this.assertDirectoryTarget(tx, context, id);
    const [before] = await tx.select().from(users).where(and(
      eq(users.tenantId, context.tenantId), eq(users.id, id)));
    if (!before) throw new NotFoundException();
    const [user] = input.displayName === undefined
      ? [before]
      : await tx.update(users).set({ displayName: input.displayName })
        .where(and(eq(users.tenantId, context.tenantId), eq(users.id, id))).returning();
    if (!user) throw new NotFoundException();
    // O4: a display-name change alters projected search text for every
    // record that references this user -- queue the reprojection.
    if (input.displayName !== undefined && input.displayName !== before.displayName) {
      await requestDirectoryReprojection(tx, context, 'user', 'directory-user');
    }
    if (input.organizationId !== undefined || input.canManageRecycleBin !== undefined || input.canReadArchivedFields !== undefined) {
      await tx.update(tenantMembers).set({ organizationId: input.organizationId, canManageRecycleBin: input.canManageRecycleBin, canReadArchivedFields: input.canReadArchivedFields }).where(and(
        eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, id),
      ));
    }
    const keys = Object.keys(input).filter((key) => input[key as keyof typeof input] !== undefined);
    if (keys.length) await writeTenantAudit(tx, context, 'member.updated', 'user', id, { keys, organizationId: input.organizationId });
    return user;
  }

  /**
   * B2-B seg3: the dedicated e-mail change (SCIM is the authority for the
   * accounts it manages). Tenant-unique (case-insensitive), row-locked under
   * the administration lock, unique constraint as backstop, audited. A local
   * credential row, if one exists, follows the new address.
   */
  async changeEmailTx(tx: TenantTransaction, context: TenantContext, id: string, email: string) {
    await this.assertNotSystemPrincipal(tx, context, id);
    await this.assertNotGuest(tx, context, id);
    await this.assertDirectoryTarget(tx, context, id);
    const [row] = await tx.select({ email: users.email }).from(users)
      .where(and(eq(users.tenantId, context.tenantId), eq(users.id, id))).for('update');
    if (!row) throw new NotFoundException();
    if (row.email === email) return { changed: false };
    const [taken] = await tx.select({ id: users.id }).from(users).where(and(eq(users.tenantId, context.tenantId),
      sql`lower(${users.email}) = ${email.toLowerCase()}`, sql`${users.id} <> ${id}`));
    if (taken) throw new ConflictException({ code: 'directory_duplicate', duplicates: ['email'] });
    await tx.update(users).set({ email }).where(and(eq(users.tenantId, context.tenantId), eq(users.id, id)));
    await tx.update(loginCredentials).set({ email }).where(and(eq(loginCredentials.tenantId, context.tenantId), eq(loginCredentials.userId, id)));
    await requestDirectoryReprojection(tx, context, 'user', 'directory-user');
    await writeTenantAudit(tx, context, 'member.email_changed', 'user', id, { from: row.email, to: email });
    return { changed: true };
  }

  // X-S3: an administrator-set password (here and the initial password in
  // createUser) is a temporary credential. It is always marked must-change, so the next login of that user yields only
  // a restricted session until the user sets their own password. The
  // same marker (login_credentials.must_change_password) is the one any
  // future invitation-set password must use.
  resetPassword(context: TenantContext, id: string, value: string) {
    return this.run(context, async (tx, settings) => {
      await this.assertNotSystemPrincipal(tx, context, id);
      const [target] = await tx.select({ isAdmin: tenantMembers.isAdmin, loginName: users.loginName, email: users.email })
        .from(tenantMembers).innerJoin(users, and(eq(users.tenantId, tenantMembers.tenantId), eq(users.id, tenantMembers.userId)))
        .where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, id)));
      if (!target) throw new NotFoundException();
      const passwordHash = await preparePassword(tx, settings,
        { tenantId: context.tenantId, userId: id, isAdmin: target.isAdmin, loginName: target.loginName, email: target.email }, value);
      const [member] = await tx.update(tenantMembers).set({ sessionVersion: sql`${tenantMembers.sessionVersion} + 1` })
        .where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, id))).returning();
      if (!member) throw new NotFoundException();
      const result = await tx.update(loginCredentials).set({ passwordHash }).where(and(
        eq(loginCredentials.tenantId, context.tenantId), eq(loginCredentials.userId, id),
      ));
      if (!result.rowCount) throw new NotFoundException();
      await commitPasswordChange(tx, settings, { tenantId: context.tenantId, userId: id, isAdmin: target.isAdmin }, true);
      await writeTenantAudit(tx, context, 'tenant.member.password_reset', 'user', id, { mustChange: true });
      return { updated: true };
    });
  }

  private async disablePlan(tx: TenantTransaction, context: TenantContext, id: string) {
    await this.assertNotSystemPrincipal(tx, context, id);
    const memberScope = and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, id));
    const [member] = await tx.select({ id: tenantMembers.userId }).from(tenantMembers).where(memberScope).for('update');
    if (!member) throw new NotFoundException();
    const created = await tx.select({
      id: records.id, appId: records.appId, recordNo: sql<string>`${records.recordNo}::text`,
    }).from(records).where(and(
      eq(records.tenantId, context.tenantId), eq(records.createdBy, id), isNull(records.deletedAt),
    ));
    const assignment = and(eq(workflowAssignments.tenantId, context.tenantId), eq(workflowAssignments.userId, id),
      eq(workflowAssignments.active, true));
    const recordLink = and(eq(records.tenantId, workflowAssignments.tenantId), eq(records.appId, workflowAssignments.appId),
      eq(records.id, workflowAssignments.recordId), isNull(records.deletedAt));
    const affectedApps = await tx.selectDistinct({
      appId: workflowAssignments.appId,
    }).from(workflowAssignments).innerJoin(records, recordLink).where(assignment);
    const assignments = [];
    let restricted = false;
    for (const { appId } of affectedApps) {
      const grant = await this.schema.access(tx, context, appId, 'view').catch((error: unknown) => {
        if (error instanceof NotFoundException) return undefined;
        throw error;
      });
      if (!grant) { restricted = true; continue; }
      const [total] = await tx.select({ count: sql<string>`count(*)::text` }).from(workflowAssignments)
        .innerJoin(records, recordLink).where(and(assignment, eq(workflowAssignments.appId, appId)));
      const visible = await tx.select({
        id: records.id, appId: records.appId, recordNo: sql<string>`${records.recordNo}::text`, revision: records.revision,
        state: records.status,
      }).from(workflowAssignments).innerJoin(records, recordLink).where(and(assignment, eq(workflowAssignments.appId, appId),
        this.authorization.recordScope(grant.access, 'view'), this.authorization.recordScope(grant.access, 'edit')));
      if (BigInt(visible.length) !== BigInt(total.count)) restricted = true;
      assignments.push(...visible.map((row) => ({ ...row, appName: grant.app.name })));
    }
    // B2-B seg1: items the administrator cannot view are counted, never
    // listed; they no longer block the preview (access revocation must not
    // depend on the administrator's record visibility).
    return { records: created, assignments, restricted };
  }

  disablePreview(context: TenantContext, id: string) {
    return this.run(context, async (tx) => {
      const plan = await this.disablePlan(tx, context, id);
      const [member] = await tx.select({ status: tenantMembers.status, transfereeUserId: tenantMembers.transfereeUserId })
        .from(tenantMembers).where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, id)));
      const transferee = member?.transfereeUserId
        ? await this.transfereeVerdict(tx, context, id, member.transfereeUserId) : 'none';
      return { ...plan, status: member!.status, transfereeUserId: member!.transfereeUserId, transferee };
    });
  }

  // A transferee is valid only while it is an active ordinary human member
  // other than the departing user. Never derived from the admin role.
  private async transfereeVerdict(tx: TenantTransaction, context: TenantContext, userId: string, transfereeId: string) {
    if (transfereeId === userId) return 'unavailable' as const;
    const [row] = await tx.select({ status: tenantMembers.status, kind: tenantMembers.memberKind, principal: users.principalType })
      .from(tenantMembers).innerJoin(users, and(eq(users.tenantId, tenantMembers.tenantId), eq(users.id, tenantMembers.userId)))
      .where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, transfereeId)));
    return row && row.status === 'active' && row.kind === 'member' && row.principal === 'human' ? 'valid' as const : 'unavailable' as const;
  }

  /**
   * B2-B seg1 (U-01 ruling, contract ②): two-phase deactivation.
   * Phase 1 revokes access at once and is never blocked by pending work:
   * login is refused (disabled_at), every issued session dies
   * (session_version bump), the member's personal API tokens and OAuth
   * grants/tokens are revoked actively (U-15 gap). Phase 2 hands active
   * workflow assignments to the preset transferee; without a valid preset
   * transferee the items go to the management exception queue and the
   * tenant administrators are notified -- the assignment, its original
   * responsible subject and the history stay untouched, and no administrator
   * is ever picked as a default recipient.
   */
  disable(context: TenantContext, id: string) {
    return this.run(context, (tx) => this.disableTx(tx, context, id));
  }

  async disableTx(tx: TenantTransaction, context: TenantContext, id: string) {
    if (id === context.userId) throw new ConflictException('Cannot disable the current administrator');
    await this.assertNotSystemPrincipal(tx, context, id);
    await this.assertDirectoryTarget(tx, context, id);
    const memberScope = and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, id));
    const [member] = await tx.select().from(tenantMembers).where(memberScope).for('update');
    if (!member) throw new NotFoundException();
    if (member.status !== 'active') {
      const open = await this.openExceptionCount(tx, context, id);
      return { disabled: true, status: member.status, alreadyDeactivated: true, openExceptions: open };
    }
    const revoked = await this.revokeAccess(tx, context, id);
    const transfer = await this.transferResponsibilities(tx, context, id, member.transfereeUserId, 'disable');
    return { disabled: true, status: transfer.status, revoked, transfer: { transferred: transfer.transferred, queued: transfer.queued } };
  }

  // Phase 1. Identity-governance path only: everything in the caller's
  // transaction, reported successful only after the authoritative rows are
  // written (contract ②). Single revocation merge point (seg1b ruling 2,
  // contract ①): Batch2-A X-S1 client-certificate revocation is hooked in
  // here (B2-B merge), in this same transaction -- never a parallel path.
  // See the header of member-deactivation.ts and docs/member-deactivation.md.
  private async revokeAccess(tx: TenantTransaction, context: TenantContext, id: string) {
    const now = new Date().toISOString();
    const [member] = await tx.update(tenantMembers).set({
      disabledAt: now, status: 'deactivation_pending_transfer',
      sessionVersion: sql`${tenantMembers.sessionVersion} + 1`,
    }).where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, id))).returning();
    const tokens = await tx.update(apiTokens).set({ revokedAt: now }).where(and(
      eq(apiTokens.tenantId, context.tenantId), eq(apiTokens.issuedBy, id), isNull(apiTokens.revokedAt),
    )).returning({ id: apiTokens.id });
    const grants = await tx.update(oauthGrants).set({ status: 'revoked', revokedAt: now }).where(and(
      eq(oauthGrants.tenantId, context.tenantId), eq(oauthGrants.userId, id), eq(oauthGrants.status, 'active'),
    )).returning({ id: oauthGrants.id });
    const userGrants = sql`(SELECT ${oauthGrants.id} FROM ${oauthGrants} WHERE ${oauthGrants.tenantId} = ${context.tenantId} AND ${oauthGrants.userId} = ${id})`;
    const oauth = await tx.update(oauthTokens).set({ revokedAt: now }).where(and(
      eq(oauthTokens.tenantId, context.tenantId), isNull(oauthTokens.revokedAt), sql`${oauthTokens.grantId} IN ${userGrants}`,
    )).returning({ id: oauthTokens.id });
    const codes = await tx.update(oauthAuthorizationCodes).set({ consumedAt: now }).where(and(
      eq(oauthAuthorizationCodes.tenantId, context.tenantId), isNull(oauthAuthorizationCodes.consumedAt),
      sql`${oauthAuthorizationCodes.grantId} IN ${userGrants}`,
    )).returning({ id: oauthAuthorizationCodes.id });
    // B2-B seg2: directory management tokens issued by the member die here
    // too (same merge point; verification also re-checks the issuer).
    const directory = await tx.update(directoryTokens).set({ revokedAt: now }).where(and(
      eq(directoryTokens.tenantId, context.tenantId), eq(directoryTokens.issuedBy, id), isNull(directoryTokens.revokedAt),
    )).returning({ id: directoryTokens.id });
    // B2-B seg3: SCIM tokens issued by the member die here too (same merge
    // point; verification also re-checks the issuer), as does a pending
    // local sign-in invitation of the member.
    const scim = await tx.update(scimTokens).set({ revokedAt: now }).where(and(
      eq(scimTokens.tenantId, context.tenantId), eq(scimTokens.issuedBy, id), isNull(scimTokens.revokedAt),
    )).returning({ id: scimTokens.id });
    const invitations = await tx.update(memberLocalLoginInvitations).set({ status: 'revoked' }).where(and(
      eq(memberLocalLoginInvitations.tenantId, context.tenantId), eq(memberLocalLoginInvitations.userId, id),
      eq(memberLocalLoginInvitations.status, 'pending'),
    )).returning({ id: memberLocalLoginInvitations.id });
    // Batch2-A X-S1 (seg1b ruling 2, merged): the member's device
    // certificates die with the membership, in this transaction
    // (revoke_reason member_disabled); the receipt reports the real count.
    const certificates = await revokeMemberCertificates(tx, context, id);
    const revoked = {
      sessionVersion: member!.sessionVersion, apiTokens: tokens.length, oauthGrants: grants.length,
      oauthTokens: oauth.length, oauthCodes: codes.length, directoryTokens: directory.length, scimTokens: scim.length,
      localLoginInvitations: invitations.length, clientCertificates: certificates,
    };
    await writeTenantAudit(tx, context, 'member.access_revoked', 'user', id, revoked);
    // Batch2-A U-15 audit surface (merged): the tenant audit trail keeps
    // the member.disabled event with its established detail shape.
    await writeTenantAudit(tx, context, 'tenant.member.disabled', 'user', id, {
      sessionsRevoked: true, revokedApiTokens: revoked.apiTokens, revokedOAuthGrants: revoked.oauthGrants,
      revokedCertificates: revoked.clientCertificates,
    });
    return revoked;
  }

  // Phase 2. Returns the resulting state.
  private async transferResponsibilities(tx: TenantTransaction, context: TenantContext, id: string,
    transfereeId: string | null, trigger: string) {
    const items = await remainingAssignments(tx, context.tenantId, id);
    const verdict = transfereeId ? await this.transfereeVerdict(tx, context, id, transfereeId) : 'none';
    let transferred = 0;
    const queued: { appId: string; recordId: string; reason: 'no_preset_transferee' | 'preset_transferee_unavailable' | 'transfer_rejected' }[] = [];
    for (const item of items) {
      if (verdict !== 'valid') {
        queued.push({ ...item, reason: verdict === 'none' ? 'no_preset_transferee' : 'preset_transferee_unavailable' });
        continue;
      }
      const moved = await tx.transaction((inner) => this.workflows.transferForDeactivation(
        inner as unknown as TenantTransaction, context, item.appId, item.recordId, id, transfereeId!))
        .catch(() => false);
      if (moved) transferred += 1;
      else queued.push({ ...item, reason: 'transfer_rejected' });
    }
    if (queued.length) {
      await tx.insert(memberTransferExceptions).values(queued.map((item) => ({
        tenantId: context.tenantId, userId: id, itemKind: 'workflow_assignment' as const, ...item,
      }))).onConflictDoNothing();
      await this.notifyAdministrators(tx, context, id, queued.length);
    }
    await writeTenantAudit(tx, context, 'member.responsibility_transfer', 'user', id, {
      trigger, transfereeUserId: verdict === 'valid' ? transfereeId : null, transfereeVerdict: verdict,
      transferred, queued: queued.length, reasons: [...new Set(queued.map(({ reason }) => reason))],
    });
    const status = await finalizeIfSettled(tx, context, id, trigger);
    return { status, transferred, queued: queued.length };
  }

  private async notifyAdministrators(tx: TenantTransaction, context: TenantContext, userId: string, count: number) {
    const [subject] = await tx.select({ name: sql<string>`COALESCE(${users.displayName}, ${users.loginName}, ${users.email})` })
      .from(users).where(and(eq(users.tenantId, context.tenantId), eq(users.id, userId)));
    const admins = await tx.select({ userId: tenantMembers.userId }).from(tenantMembers).where(and(
      eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.isAdmin, true), eq(tenantMembers.status, 'active'),
    ));
    const eventId = randomUUID();
    for (const admin of admins) await tx.insert(notifications).values({
      tenantId: context.tenantId, userId: admin.userId, sourceType: 'SYSTEM',
      ruleKey: 'MEMBER_TRANSFER_EXCEPTION',
      title: 'Responsibility handover needs an administrator',
      body: `${subject?.name ?? userId}: ${count} workflow assignment(s) could not be handed over automatically and are waiting in the management exception queue.`,
      sourceEventId: eventId, dedupKey: `member-transfer-exception:${userId}:${eventId}`,
      eventType: 'MEMBER_TRANSFER_EXCEPTION', targetRole: 'TENANT_ADMIN',
      payload: { userId, count }, emailState: 'skipped',
    });
  }

  private async openExceptionCount(tx: TenantTransaction, context: TenantContext, userId: string) {
    const [row] = await tx.select({ count: sql<string>`count(*)::text` }).from(memberTransferExceptions).where(and(
      eq(memberTransferExceptions.tenantId, context.tenantId), eq(memberTransferExceptions.userId, userId),
      eq(memberTransferExceptions.status, 'open')));
    return Number(row.count);
  }

  /** Sets or clears the preset transferee (explicit administrator choice). */
  setTransferee(context: TenantContext, id: string, transfereeUserId: string | null) {
    return this.run(context, async (tx) => {
      await this.assertNotSystemPrincipal(tx, context, id);
      await this.assertNotGuest(tx, context, id);
      if (transfereeUserId !== null && await this.transfereeVerdict(tx, context, id, transfereeUserId) !== 'valid') {
        throw new BadRequestException('Choose another active member as the transferee');
      }
      const [member] = await tx.update(tenantMembers).set({ transfereeUserId })
        .where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, id))).returning();
      if (!member) throw new NotFoundException();
      await writeTenantAudit(tx, context, 'member.transferee_set', 'user', id, { transfereeUserId });
      return { userId: id, transfereeUserId };
    });
  }

  /**
   * Administrator-chosen handover of queued items (all open items of the
   * member, or the listed exception ids). The recipient is always the
   * explicit toUserId of this request.
   */
  resolveTransfer(context: TenantContext, id: string, input: z.infer<typeof transferInput>) {
    return this.run(context, async (tx) => {
      const [member] = await tx.select({ status: tenantMembers.status }).from(tenantMembers)
        .where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, id))).for('update');
      if (!member) throw new NotFoundException();
      if (member.status !== 'deactivation_pending_transfer') throw new ConflictException('Member is not waiting for a handover');
      if (await this.transfereeVerdict(tx, context, id, input.toUserId) !== 'valid') {
        throw new BadRequestException('Choose another active member as the recipient');
      }
      const open = await tx.select().from(memberTransferExceptions).where(and(
        eq(memberTransferExceptions.tenantId, context.tenantId), eq(memberTransferExceptions.userId, id),
        eq(memberTransferExceptions.status, 'open'),
        input.exceptionIds ? inArray(memberTransferExceptions.id, input.exceptionIds) : undefined));
      if (input.exceptionIds && open.length !== input.exceptionIds.length) throw new BadRequestException('Unknown or closed exception item');
      const failed: string[] = [];
      for (const item of open) {
        const moved = await tx.transaction((inner) => this.workflows.transferForDeactivation(
          inner as unknown as TenantTransaction, context, item.appId, item.recordId, id, input.toUserId))
          .catch(() => false);
        if (!moved) { failed.push(item.id); continue; }
        await tx.update(memberTransferExceptions).set({ resolvedToUserId: input.toUserId, resolvedBy: context.userId })
          .where(and(eq(memberTransferExceptions.tenantId, context.tenantId), eq(memberTransferExceptions.id, item.id)));
      }
      if (failed.length) {
        await tx.update(memberTransferExceptions).set({ reason: 'transfer_rejected' }).where(and(
          eq(memberTransferExceptions.tenantId, context.tenantId), inArray(memberTransferExceptions.id, failed),
          eq(memberTransferExceptions.status, 'open')));
      }
      await writeTenantAudit(tx, context, 'member.responsibility_transfer', 'user', id, {
        trigger: 'administrator', transfereeUserId: input.toUserId, transferred: open.length - failed.length, failed: failed.length,
      });
      const status = await finalizeIfSettled(tx, context, id, 'administrator');
      return { status, transferred: open.length - failed.length, failed };
    });
  }

  /** Restores access for a pending or inactive member. */
  reactivate(context: TenantContext, id: string) {
    return this.run(context, (tx) => this.reactivateTx(tx, context, id));
  }

  async reactivateTx(tx: TenantTransaction, context: TenantContext, id: string) {
    await this.assertNotSystemPrincipal(tx, context, id);
    await this.assertDirectoryTarget(tx, context, id);
    const [member] = await tx.select().from(tenantMembers)
      .where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, id))).for('update');
    if (!member) throw new NotFoundException();
    if (member.status === 'active') throw new ConflictException('Member is already active');
    // Access comes back for new sign-ins only: the session version bumped
    // at deactivation keeps every earlier session dead, and revoked API
    // tokens / OAuth grants stay revoked (they must be issued again).
    await tx.update(tenantMembers).set({ disabledAt: null, status: 'active' })
      .where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, id)));
    const closed = await tx.update(memberTransferExceptions).set({
      status: 'resolved', resolution: 'reactivated', resolvedBy: context.userId, resolvedAt: sql`clock_timestamp()`,
    }).where(and(eq(memberTransferExceptions.tenantId, context.tenantId), eq(memberTransferExceptions.userId, id),
      eq(memberTransferExceptions.status, 'open'))).returning({ id: memberTransferExceptions.id });
    await writeTenantAudit(tx, context, 'member.reactivated', 'user', id, { previousStatus: member.status, exceptionsClosed: closed.length });
    return { status: 'active' as const, previousStatus: member.status, exceptionsClosed: closed.length };
  }

  /** The management exception queue (admin status surface). */
  transferExceptions(context: TenantContext, query: z.infer<typeof exceptionQuery>) {
    return this.run(context, async (tx) => {
      const rows = await tx.select({
        id: memberTransferExceptions.id, userId: memberTransferExceptions.userId,
        userName: sql<string>`COALESCE(${users.displayName}, ${users.loginName}, ${users.email})`,
        itemKind: memberTransferExceptions.itemKind, appId: memberTransferExceptions.appId, appName: apps.name,
        recordId: memberTransferExceptions.recordId, recordNo: sql<string>`${records.recordNo}::text`,
        reason: memberTransferExceptions.reason, status: memberTransferExceptions.status,
        resolution: memberTransferExceptions.resolution, resolvedBy: memberTransferExceptions.resolvedBy,
        resolvedToUserId: memberTransferExceptions.resolvedToUserId,
        createdAt: memberTransferExceptions.createdAt, resolvedAt: memberTransferExceptions.resolvedAt,
      }).from(memberTransferExceptions)
        .innerJoin(users, and(eq(users.tenantId, memberTransferExceptions.tenantId), eq(users.id, memberTransferExceptions.userId)))
        .innerJoin(apps, and(eq(apps.tenantId, memberTransferExceptions.tenantId), eq(apps.id, memberTransferExceptions.appId)))
        .innerJoin(records, and(eq(records.tenantId, memberTransferExceptions.tenantId), eq(records.appId, memberTransferExceptions.appId),
          eq(records.id, memberTransferExceptions.recordId)))
        .where(and(eq(memberTransferExceptions.tenantId, context.tenantId),
          query.status ? eq(memberTransferExceptions.status, query.status) : undefined,
          query.userId ? eq(memberTransferExceptions.userId, query.userId) : undefined))
        .orderBy(sql`${memberTransferExceptions.createdAt} DESC`, memberTransferExceptions.id).limit(500);
      // Same visibility rule as the disable preview: an administrator sees the
      // app name and record of an item only with view access to it; other
      // items are listed as restricted (still actionable by id).
      const visible = new Set<string>();
      for (const appId of new Set(rows.map((row) => row.appId))) {
        const grant = await this.schema.access(tx, context, appId, 'view').catch((error: unknown) => {
          if (error instanceof NotFoundException || error instanceof ForbiddenException) return undefined;
          throw error;
        });
        if (!grant) continue;
        const ids = rows.filter((row) => row.appId === appId).map((row) => row.recordId);
        const seen = await tx.select({ id: records.id }).from(records).where(and(eq(records.tenantId, context.tenantId),
          eq(records.appId, appId), inArray(records.id, ids), this.authorization.recordScope(grant.access, 'view')));
        for (const { id } of seen) visible.add(appId + ':' + id);
      }
      // D3 (B2B-P3-2, ruling 2026-12-30): a restricted entry carries
      // ONLY the restricted marker -- no appId. The opaque UUID still
      // let a queue reader correlate entries to an application they
      // have no view access to; the queue stays actionable through
      // the exception row id and the member id, which are not the
      // application's identifier.
      return { items: rows.map((row) => visible.has(row.appId + ':' + row.recordId)
        ? { ...row, restricted: false }
        : { ...row, appId: null, appName: null, recordId: null, recordNo: null, restricted: true }) };
    });
  }

  saveOrganization(context: TenantContext, id: string | undefined, input: z.infer<typeof organizationCreate>) {
    return this.run(context, (tx) => this.saveOrganizationTx(tx, context, id, input));
  }

  // The code is only accepted at creation; an existing code changes through
  // changeCodeTx (closure ①), never as a side effect of an update.
  async saveOrganizationTx(tx: TenantTransaction, context: TenantContext, id: string | undefined,
    { code, ...input }: z.infer<typeof organizationCreate>) {
    const tree = await tx.select().from(organizations).where(eq(organizations.tenantId, context.tenantId));
    const parents = new Map(tree.map((item) => [item.id, item.parentId]));
    const visited = new Set([id]);
    for (let parent = input.parentId; parent !== null;) {
      if (visited.has(parent)) throw new ConflictException('Organization cycle');
      if (!parents.has(parent)) throw new BadRequestException('Unknown parent organization');
      visited.add(parent);
      parent = parents.get(parent)!;
    }
    if (!id && code !== undefined && tree.some((item) => item.code === code)) {
      throw new ConflictException({ code: 'directory_code_duplicate', message: 'Organization code is already used in this tenant' });
    }
    const beforeOrg = id ? tree.find((item) => item.id === id) : undefined;
    const [saved] = id
      ? await tx.update(organizations).set(input).where(and(
        eq(organizations.tenantId, context.tenantId), eq(organizations.id, id),
      )).returning()
      : await tx.insert(organizations).values({ tenantId: context.tenantId, ...input, ...(code === undefined ? {} : { code }) }).returning();
    if (!saved) throw new NotFoundException();
    if (beforeOrg && input.name !== undefined && input.name !== beforeOrg.name) {
      await requestDirectoryReprojection(tx, context, 'organization', 'directory-organization');
    }
    await writeTenantAudit(tx, context, id ? 'organization.updated' : 'organization.created', 'organization', saved.id,
      { code: saved.code, parentId: saved.parentId });
    return saved;
  }

  deleteOrganization(context: TenantContext, id: string) {
    return this.run(context, (tx) => this.deleteOrganizationTx(tx, context, id));
  }

  async deleteOrganizationTx(tx: TenantTransaction, context: TenantContext, id: string) {
    const scope = and(eq(organizations.tenantId, context.tenantId), eq(organizations.id, id));
    const [org] = await tx.select({ id: organizations.id }).from(organizations).where(scope).for('update');
    if (!org) throw new NotFoundException();
    const members = await tx.select({ id: tenantMembers.userId }).from(tenantMembers).where(and(
      eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.organizationId, id),
    ));
    const children = await tx.select({ id: organizations.id, name: organizations.name }).from(organizations)
      .where(and(eq(organizations.tenantId, context.tenantId), eq(organizations.parentId, id)));
    const references = await this.directoryReferences(tx, context, 'organization', id);
    if (members.length || children.length || references.length) {
      throw new ConflictException({ message: 'Organization is still referenced', members, children, references });
    }
    const [deleted] = await tx.delete(organizations).where(and(
      eq(organizations.tenantId, context.tenantId), eq(organizations.id, id),
    )).returning();
    if (!deleted) throw new NotFoundException();
    await writeTenantAudit(tx, context, 'organization.deleted', 'organization', id, { code: deleted.code });
    return { deleted: true };
  }

  // ---------------------------------------------------------------------
  // B2-B seg4 (X-S8 organization advance scheduling, contract ②).
  //
  // A reservation pins, at creation, a baseline snapshot of the
  // organization tree and member relations and the tenant time zone in
  // force at that moment, and carries a structured operation set edited
  // while DRAFT. Scheduling pins a UTC execution instant (at most one
  // calendar month out, 30-minute granularity); a later change of the
  // tenant default time zone never moves a pinned instant. Execution --
  // manual, or from the maintenance worker when due -- claims the
  // reservation (APPLYING), re-checks every operation against live data
  // (baseline conflict detection + full precheck) and applies the whole
  // set inside one administration transaction through the same Tx entry
  // points as interactive organization management. Any failure aborts
  // everything: live data keeps its prior state and the reservation lands
  // in FAILED with the reason recorded. Live data is never overwritten
  // from the baseline snapshot.
  // ---------------------------------------------------------------------

  private async reservationBaseline(tx: TenantTransaction, context: TenantContext): Promise<OrganizationReservationBaseline> {
    const orgs = await tx.select({ id: organizations.id, name: organizations.name, parentId: organizations.parentId, code: organizations.code })
      .from(organizations).where(eq(organizations.tenantId, context.tenantId));
    const members = await tx.select({ userId: tenantMembers.userId, organizationId: tenantMembers.organizationId, memberKind: tenantMembers.memberKind, status: tenantMembers.status })
      .from(tenantMembers).where(eq(tenantMembers.tenantId, context.tenantId));
    const groups = await tx.select({ id: memberGroups.id, name: memberGroups.name, code: memberGroups.code })
      .from(memberGroups).where(eq(memberGroups.tenantId, context.tenantId));
    const memberships = await tx.select({ groupId: groupMembers.groupId, userId: groupMembers.userId })
      .from(groupMembers).where(eq(groupMembers.tenantId, context.tenantId));
    const byUser = new Map<string, string[]>();
    for (const row of memberships) byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), row.groupId]);
    return {
      organizations: orgs.sort((a, b) => a.id.localeCompare(b.id)),
      members: members.map((member) => ({ ...member, groupIds: (byUser.get(member.userId) ?? []).sort() }))
        .sort((a, b) => a.userId.localeCompare(b.userId)),
      groups: groups.sort((a, b) => a.id.localeCompare(b.id)),
    };
  }

  private reservationHash(baseline: OrganizationReservationBaseline) {
    return createHash('sha256').update(JSON.stringify(baseline)).digest('hex');
  }

  // Simulates the operation set over a baseline (the creation baseline
  // while editing, the live baseline at execution) and reports every
  // structural problem: unknown targets, duplicate refs/codes, cycles,
  // and deletes that would still be referenced inside the set.
  private reservationOperationErrors(
    baseline: OrganizationReservationBaseline,
    operations: OrganizationReservationOperation[],
  ): ReservationOperationError[] {
    const errors: ReservationOperationError[] = [];
    const orgs = new Map(baseline.organizations.map((org) => [org.id, { ...org, deleted: false }]));
    const refs = new Map<string, string>();
    const codes = new Map(baseline.organizations.map((org) => [org.code, org.id]));
    const members = new Map(baseline.members.map((member) => [member.userId, { ...member, groupIds: [...member.groupIds] }]));
    const groups = new Set(baseline.groups.map((group) => group.id));
    const resolveParent = (index: number, op: { parentId?: string | null; parentRef?: string }): string | null | undefined => {
      if (op.parentId !== undefined && op.parentRef !== undefined) {
        errors.push({ index, code: 'reservation_parent_ambiguous', message: 'Give either parentId or parentRef, not both' });
        return undefined;
      }
      if (op.parentRef !== undefined) {
        const target = refs.get(op.parentRef);
        if (target === undefined) {
          errors.push({ index, code: 'reservation_unknown_ref', message: `Unknown organization ref ${op.parentRef}` });
          return undefined;
        }
        return target;
      }
      if (op.parentId === undefined || op.parentId === null) return null;
      const parent = orgs.get(op.parentId);
      if (!parent || parent.deleted) {
        errors.push({ index, code: 'reservation_unknown_parent', message: `Unknown parent organization ${op.parentId}` });
        return undefined;
      }
      return op.parentId;
    };
    operations.forEach((op, index) => {
      switch (op.op) {
        case 'createOrganization': {
          if (refs.has(op.ref)) {
            errors.push({ index, code: 'reservation_duplicate_ref', message: `Duplicate organization ref ${op.ref}` });
            return;
          }
          const parentId = resolveParent(index, op);
          if (parentId === undefined) return;
          if (op.code !== undefined && codes.has(op.code)) {
            errors.push({ index, code: 'directory_code_duplicate', message: 'Organization code is already used in this tenant' });
            return;
          }
          const id = `ref:${op.ref}`;
          refs.set(op.ref, id);
          orgs.set(id, { id, name: op.name, parentId, code: op.code ?? id, deleted: false });
          if (op.code !== undefined) codes.set(op.code, id);
          return;
        }
        case 'renameOrganization': {
          const org = orgs.get(op.organizationId);
          if (!org || org.deleted) {
            errors.push({ index, code: 'reservation_unknown_organization', message: `Unknown organization ${op.organizationId}` });
            return;
          }
          org.name = op.name;
          return;
        }
        case 'moveOrganization': {
          const org = orgs.get(op.organizationId);
          if (!org || org.deleted) {
            errors.push({ index, code: 'reservation_unknown_organization', message: `Unknown organization ${op.organizationId}` });
            return;
          }
          const parentId = resolveParent(index, op);
          if (parentId === undefined) return;
          for (let cursor: string | null = parentId; cursor !== null;) {
            if (cursor === op.organizationId) {
              errors.push({ index, code: 'reservation_cycle', message: 'Organization cycle' });
              return;
            }
            cursor = orgs.get(cursor)?.parentId ?? null;
          }
          org.parentId = parentId;
          return;
        }
        case 'deleteOrganization': {
          const org = orgs.get(op.organizationId);
          if (!org || org.deleted) {
            errors.push({ index, code: 'reservation_unknown_organization', message: `Unknown organization ${op.organizationId}` });
            return;
          }
          if ([...orgs.values()].some((item) => !item.deleted && item.parentId === op.organizationId)) {
            errors.push({ index, code: 'reservation_organization_referenced', message: 'Organization still has child organizations' });
            return;
          }
          if ([...members.values()].some((member) => member.organizationId === op.organizationId)) {
            errors.push({ index, code: 'reservation_organization_referenced', message: 'Organization still has members' });
            return;
          }
          org.deleted = true;
          return;
        }
        case 'moveMember': {
          const member = members.get(op.userId);
          if (!member) {
            errors.push({ index, code: 'reservation_unknown_user', message: `Unknown user ${op.userId}` });
            return;
          }
          if (member.memberKind !== 'member') {
            errors.push({ index, code: 'reservation_guest_member', message: 'Guest members cannot belong to an organization' });
            return;
          }
          let target: string | null;
          if (op.organizationRef !== undefined) {
            const resolved = refs.get(op.organizationRef);
            if (resolved === undefined) {
              errors.push({ index, code: 'reservation_unknown_ref', message: `Unknown organization ref ${op.organizationRef}` });
              return;
            }
            target = resolved;
          } else if (op.organizationId === undefined || op.organizationId === null) {
            target = null;
          } else {
            const org = orgs.get(op.organizationId);
            if (!org || org.deleted) {
              errors.push({ index, code: 'reservation_unknown_organization', message: `Unknown organization ${op.organizationId}` });
              return;
            }
            target = op.organizationId;
          }
          member.organizationId = target;
          return;
        }
        case 'setMemberGroups': {
          const member = members.get(op.userId);
          if (!member) {
            errors.push({ index, code: 'reservation_unknown_user', message: `Unknown user ${op.userId}` });
            return;
          }
          for (const groupId of op.groupIds) {
            if (!groups.has(groupId)) {
              errors.push({ index, code: 'reservation_unknown_group', message: `Unknown group ${groupId}` });
              return;
            }
          }
          member.groupIds = [...new Set(op.groupIds)].sort();
          return;
        }
      }
    });
    return errors;
  }

  // Baseline conflict detection at execution: every entity an operation
  // depends on must still match the creation baseline. Unrelated live
  // changes do not block execution; drift on a touched entity does.
  private reservationConflictErrors(
    baseline: OrganizationReservationBaseline,
    live: OrganizationReservationBaseline,
    operations: OrganizationReservationOperation[],
  ): ReservationOperationError[] {
    const errors: ReservationOperationError[] = [];
    const baseOrgs = new Map(baseline.organizations.map((org) => [org.id, org]));
    const liveOrgs = new Map(live.organizations.map((org) => [org.id, org]));
    const baseMembers = new Map(baseline.members.map((member) => [member.userId, member]));
    const liveMembers = new Map(live.members.map((member) => [member.userId, member]));
    const orgDrift = (index: number, id: string) => {
      const base = baseOrgs.get(id);
      if (!base) return;
      const current = liveOrgs.get(id);
      if (!current) {
        errors.push({ index, code: 'reservation_conflict', message: `Organization ${id} was deleted after the reservation baseline` });
      } else if (current.name !== base.name || current.parentId !== base.parentId || current.code !== base.code) {
        errors.push({ index, code: 'reservation_conflict', message: `Organization ${id} changed after the reservation baseline` });
      }
    };
    const memberDrift = (index: number, userId: string, checkGroups: boolean) => {
      const base = baseMembers.get(userId);
      if (!base) return;
      const current = liveMembers.get(userId);
      if (!current) {
        errors.push({ index, code: 'reservation_conflict', message: `User ${userId} left the tenant after the reservation baseline` });
        return;
      }
      if (current.organizationId !== base.organizationId || current.memberKind !== base.memberKind || current.status !== base.status) {
        errors.push({ index, code: 'reservation_conflict', message: `User ${userId} membership changed after the reservation baseline` });
      } else if (checkGroups && JSON.stringify(current.groupIds) !== JSON.stringify(base.groupIds)) {
        errors.push({ index, code: 'reservation_conflict', message: `User ${userId} group assignments changed after the reservation baseline` });
      }
    };
    operations.forEach((op, index) => {
      switch (op.op) {
        case 'createOrganization':
          if (op.parentId) orgDrift(index, op.parentId);
          return;
        case 'renameOrganization':
        case 'deleteOrganization':
          orgDrift(index, op.organizationId);
          return;
        case 'moveOrganization':
          orgDrift(index, op.organizationId);
          if (op.parentId) orgDrift(index, op.parentId);
          return;
        case 'moveMember':
          memberDrift(index, op.userId, false);
          if (op.organizationId) orgDrift(index, op.organizationId);
          return;
        case 'setMemberGroups':
          memberDrift(index, op.userId, true);
          return;
      }
    });
    return errors;
  }

  private async reservationRow(tx: TenantTransaction, context: TenantContext, id: string) {
    const [row] = await tx.select().from(organizationReservations).where(and(
      eq(organizationReservations.tenantId, context.tenantId), eq(organizationReservations.id, id),
    )).for('update');
    if (!row) throw new NotFoundException();
    return row;
  }

  createOrganizationReservation(context: TenantContext) {
    return this.run(context, async (tx, settings) => {
      const baseline = await this.reservationBaseline(tx, context);
      let created: ReservationRow;
      try {
        [created] = await tx.insert(organizationReservations).values({
          tenantId: context.tenantId, status: 'DRAFT', timeZone: settings.timeZone,
          baseline, baselineHash: this.reservationHash(baseline), operations: [], createdBy: context.userId,
        }).returning();
      } catch (error) {
        if (postgresErrorCode(error) === '23505') {
          throw new ConflictException({ code: 'reservation_active_exists', message: 'An active organization reservation already exists for this tenant' });
        }
        throw error;
      }
      await writeTenantAudit(tx, context, 'organization.reservation.created', 'organization_reservation', created!.id,
        { timeZone: settings.timeZone });
      return created!;
    });
  }

  listOrganizationReservations(context: TenantContext) {
    return this.run(context, async (tx) => {
      const rows = await tx.select().from(organizationReservations)
        .where(eq(organizationReservations.tenantId, context.tenantId));
      return rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    });
  }

  getOrganizationReservation(context: TenantContext, id: string) {
    return this.run(context, async (tx) => this.reservationRow(tx, context, id));
  }

  updateOrganizationReservationOperations(context: TenantContext, id: string,
    operations: OrganizationReservationOperation[]) {
    return this.run(context, async (tx) => {
      const row = await this.reservationRow(tx, context, id);
      if (row.status !== 'DRAFT') {
        throw new ConflictException({ code: 'reservation_not_draft', message: 'Reservation operations can only be edited while DRAFT' });
      }
      const errors = this.reservationOperationErrors(row.baseline, operations);
      if (errors.length) {
        throw new BadRequestException({ code: 'reservation_operations_invalid', message: 'Reservation operations are invalid', errors });
      }
      const [updated] = await tx.update(organizationReservations)
        .set({ operations, updatedAt: new Date().toISOString() })
        .where(and(eq(organizationReservations.tenantId, context.tenantId), eq(organizationReservations.id, id)))
        .returning();
      await writeTenantAudit(tx, context, 'organization.reservation.operations_updated', 'organization_reservation', id,
        { operations: operations.length });
      return updated!;
    });
  }

  scheduleOrganizationReservation(context: TenantContext, id: string, executeAtIso: string) {
    return this.run(context, async (tx) => {
      const row = await this.reservationRow(tx, context, id);
      if (row.status !== 'DRAFT') {
        throw new ConflictException({ code: 'reservation_not_draft', message: 'Only a DRAFT reservation can be scheduled' });
      }
      if (!row.operations.length) {
        throw new BadRequestException({ code: 'reservation_empty', message: 'Reservation has no operations' });
      }
      const errors = this.reservationOperationErrors(row.baseline, row.operations);
      if (errors.length) {
        throw new BadRequestException({ code: 'reservation_operations_invalid', message: 'Reservation operations are invalid', errors });
      }
      const executeAt = new Date(executeAtIso);
      const now = new Date();
      if (Number.isNaN(executeAt.getTime()) || executeAt.getTime() <= now.getTime()) {
        throw new BadRequestException({ code: 'reservation_execute_at_past', message: 'Execution time must be in the future' });
      }
      const limit = new Date(now);
      limit.setUTCMonth(limit.getUTCMonth() + 1);
      if (executeAt.getTime() > limit.getTime()) {
        throw new BadRequestException({ code: 'reservation_execute_at_too_far', message: 'Execution time must be within one month' });
      }
      if (executeAt.getUTCSeconds() !== 0 || executeAt.getUTCMilliseconds() !== 0 || executeAt.getUTCMinutes() % 30 !== 0) {
        throw new BadRequestException({ code: 'reservation_execute_at_granularity', message: 'Execution time must use 30-minute granularity' });
      }
      const [updated] = await tx.update(organizationReservations)
        .set({ status: 'SCHEDULED', executeAt: executeAt.toISOString(), updatedAt: now.toISOString() })
        .where(and(eq(organizationReservations.tenantId, context.tenantId), eq(organizationReservations.id, id)))
        .returning();
      await writeTenantAudit(tx, context, 'organization.reservation.scheduled', 'organization_reservation', id,
        { executeAt: executeAt.toISOString(), timeZone: row.timeZone });
      return updated!;
    });
  }

  cancelOrganizationReservation(context: TenantContext, id: string) {
    return this.run(context, async (tx) => {
      const row = await this.reservationRow(tx, context, id);
      if (row.status !== 'DRAFT' && row.status !== 'SCHEDULED') {
        throw new ConflictException({ code: 'reservation_not_cancelable', message: `Reservation in status ${row.status} cannot be canceled` });
      }
      const [updated] = await tx.update(organizationReservations)
        .set({ status: 'CANCELED', updatedAt: new Date().toISOString() })
        .where(and(eq(organizationReservations.tenantId, context.tenantId), eq(organizationReservations.id, id)))
        .returning();
      await writeTenantAudit(tx, context, 'organization.reservation.canceled', 'organization_reservation', id, {});
      return updated!;
    });
  }

  // Read-only full precheck against live data: baseline conflicts plus the
  // structural validation, without claiming or applying anything.
  precheckOrganizationReservation(context: TenantContext, id: string) {
    return this.run(context, async (tx) => {
      const row = await this.reservationRow(tx, context, id);
      const live = await this.reservationBaseline(tx, context);
      const errors = [
        ...this.reservationConflictErrors(row.baseline, live, row.operations),
        ...this.reservationOperationErrors(live, row.operations),
      ];
      return { ok: errors.length === 0, errors };
    });
  }

  private async claimOrganizationReservation(context: TenantContext, id: string) {
    return withTenantTransaction(context, async (tx) => {
      await tx.select().from(tenants).where(eq(tenants.id, context.tenantId)).for('update');
      const [row] = await tx.select().from(organizationReservations).where(and(
        eq(organizationReservations.tenantId, context.tenantId), eq(organizationReservations.id, id),
      )).for('update');
      if (!row) return { outcome: 'missing' as const, row: undefined };
      if (row.status === 'APPLIED') return { outcome: 'already-applied' as const, row };
      const staleClaim = row.status === 'APPLYING' && row.claimedAt !== null
        && Date.parse(row.claimedAt) < Date.now() - 10 * 60_000;
      if (row.status !== 'SCHEDULED' && !staleClaim) return { outcome: 'not-claimable' as const, row };
      const now = new Date().toISOString();
      const [claimed] = await tx.update(organizationReservations)
        .set({ status: 'APPLYING', claimedAt: now, updatedAt: now })
        .where(and(eq(organizationReservations.tenantId, context.tenantId), eq(organizationReservations.id, id)))
        .returning();
      return { outcome: 'claimed' as const, row: claimed! };
    });
  }

  private async reservationNotification(tx: TenantTransaction, row: ReservationRow, outcome: 'APPLIED' | 'FAILED', trigger: string) {
    await tx.insert(notifications).values({
      tenantId: row.tenantId, sourceType: 'SYSTEM', userId: row.createdBy,
      ruleKey: 'organization-reservation',
      title: outcome === 'APPLIED' ? 'Organization reservation applied' : 'Organization reservation failed',
      body: outcome === 'APPLIED'
        ? `The scheduled organization change set was applied (${trigger}).`
        : `The scheduled organization change set was not applied: ${row.failureReason ?? 'validation failed'}`,
      emailState: 'skipped', eventType: 'organization_reservation',
      sourceEventId: row.id,
      dedupKey: `organization-reservation:${row.id}:${outcome}`,
      payload: { reservationId: row.id, trigger },
    });
  }

  private async failOrganizationReservation(context: TenantContext, row: ReservationRow, reason: string, trigger: string) {
    try {
      await withTenantTransaction(context, async (tx) => {
        await tx.select().from(tenants).where(eq(tenants.id, context.tenantId)).for('update');
        const [current] = await tx.select().from(organizationReservations).where(and(
          eq(organizationReservations.tenantId, context.tenantId), eq(organizationReservations.id, row.id),
        )).for('update');
        if (!current || current.status !== 'APPLYING') return;
        const [failed] = await tx.update(organizationReservations)
          .set({ status: 'FAILED', failureReason: reason, updatedAt: new Date().toISOString() })
          .where(and(eq(organizationReservations.tenantId, context.tenantId), eq(organizationReservations.id, row.id)))
          .returning();
        await writeTenantAudit(tx, { ...context, userId: row.createdBy }, 'organization.reservation.failed',
          'organization_reservation', row.id, { trigger, reason });
        if (failed) await this.reservationNotification(tx, failed, 'FAILED', trigger);
      });
    } catch (error) {
      console.error('Organization reservation failure marking failed', { reservationId: row.id, error });
    }
  }

  private async executeOrganizationReservation(context: TenantContext, row: ReservationRow, trigger: 'manual' | 'schedule') {
    try {
      return await this.run(context, async (tx) => {
        const [current] = await tx.select().from(organizationReservations).where(and(
          eq(organizationReservations.tenantId, context.tenantId), eq(organizationReservations.id, row.id),
        )).for('update');
        if (!current || current.status !== 'APPLYING') {
          throw new ConflictException('Reservation is not claimed for execution');
        }
        const live = await this.reservationBaseline(tx, context);
        const conflicts = this.reservationConflictErrors(current.baseline, live, current.operations);
        if (conflicts.length) throw new ReservationValidationError(conflicts);
        const invalid = this.reservationOperationErrors(live, current.operations);
        if (invalid.length) throw new ReservationValidationError(invalid);
        for (const [index, op] of current.operations.entries()) {
          if (op.op !== 'deleteOrganization') continue;
          const references = await this.directoryReferences(tx, context, 'organization', op.organizationId);
          if (references.length) {
            throw new ReservationValidationError([{ index, code: 'reservation_organization_referenced', message: 'Organization is still referenced' }]);
          }
        }
        const refs = new Map<string, string>();
        const liveOrgs = new Map(live.organizations.map((org) => [org.id, org]));
        for (const op of current.operations) {
          switch (op.op) {
            case 'createOrganization': {
              const parentId = op.parentRef !== undefined ? refs.get(op.parentRef)! : (op.parentId ?? null);
              const saved = await this.saveOrganizationTx(tx, context, undefined,
                { name: op.name, parentId, ...(op.code !== undefined ? { code: op.code } : {}) });
              refs.set(op.ref, saved.id);
              liveOrgs.set(saved.id, { id: saved.id, name: saved.name, parentId: saved.parentId, code: saved.code });
              break;
            }
            case 'renameOrganization': {
              const target = liveOrgs.get(op.organizationId)!;
              const saved = await this.saveOrganizationTx(tx, context, op.organizationId,
                { name: op.name, parentId: target.parentId });
              liveOrgs.set(saved.id, { id: saved.id, name: saved.name, parentId: saved.parentId, code: saved.code });
              break;
            }
            case 'moveOrganization': {
              const target = liveOrgs.get(op.organizationId)!;
              const parentId = op.parentRef !== undefined ? refs.get(op.parentRef)! : (op.parentId ?? null);
              const saved = await this.saveOrganizationTx(tx, context, op.organizationId,
                { name: target.name, parentId });
              liveOrgs.set(saved.id, { id: saved.id, name: saved.name, parentId: saved.parentId, code: saved.code });
              break;
            }
            case 'deleteOrganization':
              await this.deleteOrganizationTx(tx, context, op.organizationId);
              liveOrgs.delete(op.organizationId);
              break;
            case 'moveMember': {
              const organizationId = op.organizationRef !== undefined ? refs.get(op.organizationRef)! : (op.organizationId ?? null);
              await this.updateUserTx(tx, context, op.userId, { organizationId });
              break;
            }
            case 'setMemberGroups': {
              const member = live.members.find((item) => item.userId === op.userId)!;
              const wanted = new Set(op.groupIds);
              for (const groupId of member.groupIds) {
                if (!wanted.has(groupId)) await this.setGroupMemberTx(tx, context, groupId, op.userId, false);
              }
              for (const groupId of wanted) {
                if (!member.groupIds.includes(groupId)) await this.setGroupMemberTx(tx, context, groupId, op.userId, true);
              }
              break;
            }
          }
        }
        const now = new Date().toISOString();
        const [applied] = await tx.update(organizationReservations)
          .set({ status: 'APPLIED', appliedAt: now, updatedAt: now, failureReason: null })
          .where(and(eq(organizationReservations.tenantId, context.tenantId), eq(organizationReservations.id, row.id)))
          .returning();
        await writeTenantAudit(tx, context, 'organization.reservation.applied', 'organization_reservation', row.id,
          { trigger, operations: current.operations.length });
        if (applied) await this.reservationNotification(tx, applied, 'APPLIED', trigger);
        return applied!;
      });
    } catch (error) {
      const reason = (error instanceof Error ? error.message : 'Organization reservation failed').slice(0, 500);
      await this.failOrganizationReservation(context, row, reason, trigger);
      return withTenantTransaction(context, async (tx) => this.reservationRow(tx, context, row.id));
    }
  }

  async applyOrganizationReservation(context: TenantContext, id: string) {
    await this.run(context, async (tx) => this.reservationRow(tx, context, id));
    const claim = await this.claimOrganizationReservation(context, id);
    if (claim.outcome === 'missing') throw new NotFoundException();
    if (claim.outcome === 'already-applied') {
      throw new ConflictException({ code: 'reservation_already_applied', message: 'Organization reservation was already applied' });
    }
    if (claim.outcome === 'not-claimable') {
      throw new ConflictException({ code: 'reservation_not_claimable', message: `Reservation in status ${claim.row.status} cannot be applied` });
    }
    return this.executeOrganizationReservation(context, claim.row, 'manual');
  }

  // Maintenance worker entry (no session): applies every due SCHEDULED
  // reservation of the tenant, plus stale APPLYING claims left behind by
  // an interrupted execution. The audit actor is the reservation creator;
  // execution still runs through run(), so a creator who lost the
  // administrator role fails the reservation closed instead of applying it.
  async processDueOrganizationReservations(context: TenantContext) {
    const now = new Date().toISOString();
    const staleBefore = new Date(Date.now() - 10 * 60_000).toISOString();
    const due = await withTenantTransaction(context, async (tx) => tx.select({
      id: organizationReservations.id, createdBy: organizationReservations.createdBy,
    }).from(organizationReservations).where(and(
      eq(organizationReservations.tenantId, context.tenantId),
      or(
        and(eq(organizationReservations.status, 'SCHEDULED'), lte(organizationReservations.executeAt, now)),
        and(eq(organizationReservations.status, 'APPLYING'), lt(organizationReservations.claimedAt, staleBefore)),
      ),
    )));
    let applied = 0;
    let failed = 0;
    for (const item of due) {
      const actor: TenantContext = { tenantId: context.tenantId, userId: item.createdBy };
      const claim = await this.claimOrganizationReservation(actor, item.id);
      if (claim.outcome !== 'claimed') continue;
      const result = await this.executeOrganizationReservation(actor, claim.row, 'schedule');
      if (result?.status === 'APPLIED') applied++;
      else failed++;
    }
    return { applied, failed };
  }

  createGroup(context: TenantContext, label: string, code?: string) {
    return this.run(context, (tx) => this.createGroupTx(tx, context, label, code));
  }

  async createGroupTx(tx: TenantTransaction, context: TenantContext, label: string, code?: string) {
    if (code !== undefined) {
      const [taken] = await tx.select({ id: memberGroups.id }).from(memberGroups)
        .where(and(eq(memberGroups.tenantId, context.tenantId), eq(memberGroups.code, code)));
      if (taken) throw new ConflictException({ code: 'directory_code_duplicate', message: 'Group code is already used in this tenant' });
    }
    const [group] = await tx.insert(memberGroups).values({ tenantId: context.tenantId, name: label, ...(code === undefined ? {} : { code }) }).returning();
    await writeTenantAudit(tx, context, 'group.created', 'group', group.id, { code: group.code });
    return group;
  }

  renameGroup(context: TenantContext, id: string, label: string) {
    return this.run(context, (tx) => this.renameGroupTx(tx, context, id, label));
  }

  async renameGroupTx(tx: TenantTransaction, context: TenantContext, id: string, label: string) {
    const [before] = await tx.select({ name: memberGroups.name }).from(memberGroups).where(and(
      eq(memberGroups.tenantId, context.tenantId), eq(memberGroups.id, id),
    ));
    const [group] = await tx.update(memberGroups).set({ name: label }).where(and(
      eq(memberGroups.tenantId, context.tenantId), eq(memberGroups.id, id),
    )).returning();
    if (!group) throw new NotFoundException();
    if (before && before.name !== label) {
      await requestDirectoryReprojection(tx, context, 'group', 'directory-group');
      await writeTenantAudit(tx, context, 'group.updated', 'group', id, { keys: ['name'] });
    }
    return group;
  }

  deleteGroup(context: TenantContext, id: string) {
    return this.run(context, (tx) => this.deleteGroupTx(tx, context, id));
  }

  async deleteGroupTx(tx: TenantTransaction, context: TenantContext, id: string) {
    const scope = and(eq(memberGroups.tenantId, context.tenantId), eq(memberGroups.id, id));
    const [group] = await tx.select({ id: memberGroups.id }).from(memberGroups).where(scope).for('update');
    if (!group) throw new NotFoundException();
    const members = await tx.select({ id: groupMembers.userId }).from(groupMembers).where(and(
      eq(groupMembers.tenantId, context.tenantId), eq(groupMembers.groupId, id),
    ));
    const references = await this.directoryReferences(tx, context, 'group', id);
    if (members.length || references.length) throw new ConflictException({ message: 'Group is still referenced', members, references });
    await tx.delete(memberGroups).where(scope);
    await writeTenantAudit(tx, context, 'group.deleted', 'group', id, {});
    return { deleted: true };
  }

  /** Official 所属ユーザー更新 of a group: replaces the group's member set. */
  async setGroupUsersTx(tx: TenantTransaction, context: TenantContext, groupId: string, userIds: readonly string[]) {
    const [group] = await tx.select({ id: memberGroups.id }).from(memberGroups)
      .where(and(eq(memberGroups.tenantId, context.tenantId), eq(memberGroups.id, groupId))).for('update');
    if (!group) throw new NotFoundException();
    const current = (await tx.select({ userId: groupMembers.userId }).from(groupMembers)
      .where(and(eq(groupMembers.tenantId, context.tenantId), eq(groupMembers.groupId, groupId)))).map(({ userId }) => userId);
    const wanted = new Set(userIds);
    for (const userId of current.filter((member) => !wanted.has(member))) await this.setGroupMemberTx(tx, context, groupId, userId, false);
    for (const userId of [...wanted].filter((member) => !current.includes(member))) await this.setGroupMemberTx(tx, context, groupId, userId, true);
    return { groupId, userIds: [...wanted].sort() };
  }

  private async directoryReferences(tx: TenantTransaction, context: TenantContext, type: 'organization' | 'group', id: string) {
    const tenantApps = await tx.select().from(apps).where(eq(apps.tenantId, context.tenantId));
    const references: { appId: string; config?: string; recordNo?: string; fieldId?: string; restricted?: boolean }[] = [];
    for (const app of tenantApps) {
      const byVersion = [app.publishedSchemaVersion, ...(app.draftSchemaVersion === null ? [] : [app.draftSchemaVersion])];
      for (const version of byVersion) {
        const [snapshot] = await tx.select().from(appVersions).where(and(
          eq(appVersions.tenantId, context.tenantId), eq(appVersions.appId, app.id), eq(appVersions.version, version),
        ));
        const fields = (await this.schema.getFields(tx, context, app.id, version)).filter((field) => field.type === type);
        const fieldIds = new Set(fields.map(({ fieldId }) => fieldId));
        const acl = snapshot.aclConfiguration;
        for (const rule of [...acl.app, ...acl.record, ...acl.field]) {
          if (rule.subject.kind === type && rule.subject.id === id ||
              'conditions' in rule && rule.conditions.some((condition) =>
                fieldIds.has(condition.fieldId) && 'value' in condition && condition.value === id)) {
            references.push({ appId: app.id, config: rule.id });
          }
        }
        for (const view of snapshot.viewConfiguration.views) {
          if (view.conditions.some((condition) => fieldIds.has(condition.fieldId) && 'value' in condition && condition.value === id)) {
            references.push({ appId: app.id, config: view.id });
          }
        }
        if (version !== app.publishedSchemaVersion || !fields.length) continue;
        const { access } = !app.deletedAt ? await this.schema.access(tx, context, app.id, 'view') : { access: undefined };
        for (const { fieldId } of fields) {
          const showField = access && this.authorization.fieldDecision(access, fieldId, 'view').allowed;
          const visibility = showField ? sql<boolean>`COALESCE(${this.authorization.recordScope(access, 'view') ?? sql`true`}, false)`
            : sql<boolean>`false`;
          const matches = await tx.select({ recordNo: records.recordNo, visible: visibility }).from(records).where(and(
            eq(records.tenantId, context.tenantId), eq(records.appId, app.id),
            sql`${records.data} ->> ${fieldId}::text = ${id}`,
          ));
          for (const row of matches.filter(({ visible }) => visible)) references.push({ appId: app.id, fieldId, recordNo: row.recordNo.toString() });
          if (matches.some(({ visible }) => !visible)) references.push({ appId: app.id, fieldId, restricted: true });
        }
      }
    }
    return references;
  }

  setGroupMember(context: TenantContext, groupId: string, userId: string, included: boolean) {
    return this.run(context, (tx) => this.setGroupMemberTx(tx, context, groupId, userId, included)).catch(this.referenceError);
  }

  async setGroupMemberTx(tx: TenantTransaction, context: TenantContext, groupId: string, userId: string, included: boolean) {
    if (included) await this.assertNotSystemPrincipal(tx, context, userId);
    if (included) await this.assertNotGuest(tx, context, userId);
    await this.assertDirectoryTarget(tx, context, userId);
    const changed = included
      ? await tx.insert(groupMembers).values({ tenantId: context.tenantId, groupId, userId }).onConflictDoNothing().returning({ userId: groupMembers.userId })
      : await tx.delete(groupMembers).where(and(
        eq(groupMembers.tenantId, context.tenantId), eq(groupMembers.groupId, groupId), eq(groupMembers.userId, userId),
      )).returning({ userId: groupMembers.userId });
    if (changed.length) {
      await writeTenantAudit(tx, context, included ? 'group.member_added' : 'group.member_removed', 'group', groupId, { userId });
    }
    return { included };
  }

  // ---------------------------------------------------------------------
  // B2-B seg2 (X-S5 User API, contract ②): directory operations. Every
  // entry (session UI, /directory User API, its kintone compatibility
  // adapter and directory CSV) uses these same rules inside one
  // administration transaction (run(): administrator check + tenant row
  // lock that serializes tenant administration).
  // ---------------------------------------------------------------------

  /** The administration transaction, for multi-operation entries (compat batch, CSV). */
  withAdministration<T>(context: TenantContext,
    operation: (tx: TenantTransaction, settings: typeof tenants.$inferSelect) => Promise<T>) {
    return this.run(context, operation).catch(this.referenceError);
  }

  /**
   * Closure ⑤ high-privilege isolation: a directory management token is an
   * ordinary user-management credential. It may not act on tenant
   * administrators (deactivation, code change, memberships, services) --
   * administrator elevation, administrator deactivation and emergency
   * account handling stay with an interactive administrator session.
   */
  private async assertDirectoryTarget(tx: TenantTransaction, context: TenantContext, id: string) {
    if (!isDirectoryToken(context) && !isScimToken(context)) return;
    const [target] = await tx.select({ isAdmin: tenantMembers.isAdmin }).from(tenantMembers)
      .where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, id)));
    if (target?.isAdmin) {
      // B2-B seg3: the same high-privilege isolation holds for SCIM tokens.
      if (isScimToken(context)) throw new ForbiddenException({ code: 'scim_admin_target_reserved',
        message: 'Tenant administrators cannot be changed through SCIM; use an administrator session' });
      throw new ForbiddenException({ code: 'directory_admin_target_reserved',
        message: 'Tenant administrators cannot be changed with a directory token; use an administrator session' });
    }
  }

  /**
   * Closure ①: the dedicated code-change operation. Internal references stay
   * on the immutable id, so memberships, ACL subjects and workflow
   * references are untouched. Concurrency: the tenant row lock held by
   * run() serializes administration, the target row is locked, the caller
   * must state the code it saw (stale -> 409), and the unique constraint is
   * the final backstop. Always audited.
   */
  async changeCodeTx(tx: TenantTransaction, context: TenantContext, kind: 'user' | 'organization' | 'group', id: string,
    expectedCode: string | null, newCode: string) {
    let current: string | null;
    if (kind === 'user') {
      await this.assertNotSystemPrincipal(tx, context, id);
      await this.assertNotGuest(tx, context, id);
      await this.assertDirectoryTarget(tx, context, id);
      const [row] = await tx.select({ code: users.loginName }).from(users)
        .where(and(eq(users.tenantId, context.tenantId), eq(users.id, id))).for('update');
      if (!row) throw new NotFoundException();
      current = row.code;
    } else {
      const table = kind === 'organization' ? organizations : memberGroups;
      const [row] = await tx.select({ code: table.code }).from(table)
        .where(and(eq(table.tenantId, context.tenantId), eq(table.id, id))).for('update');
      if (!row) throw new NotFoundException();
      current = row.code;
    }
    if (current !== expectedCode) {
      throw new ConflictException({ code: 'directory_code_conflict', currentCode: current,
        message: 'The code was changed by another operation; reload and retry' });
    }
    if (current === newCode) return { id, code: newCode, changed: false };
    const taken = kind === 'user'
      ? await tx.select({ id: users.id }).from(users).where(and(eq(users.tenantId, context.tenantId), eq(users.loginName, newCode)))
      : kind === 'organization'
        ? await tx.select({ id: organizations.id }).from(organizations).where(and(eq(organizations.tenantId, context.tenantId), eq(organizations.code, newCode)))
        : await tx.select({ id: memberGroups.id }).from(memberGroups).where(and(eq(memberGroups.tenantId, context.tenantId), eq(memberGroups.code, newCode)));
    if (taken.length) throw new ConflictException({ code: 'directory_code_duplicate', message: 'The code is already used in this tenant' });
    try {
      await tx.transaction(async (inner) => {
        if (kind === 'user') {
          await inner.update(users).set({ loginName: newCode }).where(and(eq(users.tenantId, context.tenantId), eq(users.id, id)));
        } else {
          const table = kind === 'organization' ? organizations : memberGroups;
          await inner.update(table).set({ code: newCode }).where(and(eq(table.tenantId, context.tenantId), eq(table.id, id)));
        }
      });
    } catch (error) {
      if (postgresErrorCode(error) === '23505') throw new ConflictException({ code: 'directory_code_duplicate', message: 'The code is already used in this tenant' });
      throw error;
    }
    // The login name is the display fallback of users without a display name.
    if (kind === 'user') await requestDirectoryReprojection(tx, context, 'user', 'directory-user');
    await writeTenantAudit(tx, context, kind === 'user' ? 'member.code_changed' : kind + '.code_changed', kind, id,
      { from: current, to: newCode });
    return { id, code: newCode, changed: true };
  }

  changeCode(context: TenantContext, kind: 'user' | 'organization' | 'group', id: string, expectedCode: string | null, newCode: string) {
    return this.run(context, (tx) => this.changeCodeTx(tx, context, kind, id, expectedCode, newCode));
  }

  /** Role assignment (official: 所属グループ（ロール）更新): replaces the member's group set. */
  async setUserGroupsTx(tx: TenantTransaction, context: TenantContext, id: string, groupIds: readonly string[]) {
    await this.assertNotSystemPrincipal(tx, context, id);
    await this.assertNotGuest(tx, context, id);
    await this.assertDirectoryTarget(tx, context, id);
    await this.memberOrThrow(tx, context, id);
    const wanted = new Set(groupIds);
    const known = wanted.size ? await tx.select({ id: memberGroups.id }).from(memberGroups)
      .where(and(eq(memberGroups.tenantId, context.tenantId), inArray(memberGroups.id, [...wanted]))) : [];
    if (known.length !== wanted.size) throw new BadRequestException({ code: 'directory_unknown_group', message: 'Unknown group' });
    const current = new Set((await tx.select({ groupId: groupMembers.groupId }).from(groupMembers)
      .where(and(eq(groupMembers.tenantId, context.tenantId), eq(groupMembers.userId, id)))).map(({ groupId }) => groupId));
    const added = [...wanted].filter((groupId) => !current.has(groupId));
    const removed = [...current].filter((groupId) => !wanted.has(groupId));
    if (added.length) await tx.insert(groupMembers).values(added.map((groupId) => ({ tenantId: context.tenantId, groupId, userId: id })));
    if (removed.length) await tx.delete(groupMembers).where(and(eq(groupMembers.tenantId, context.tenantId),
      eq(groupMembers.userId, id), inArray(groupMembers.groupId, removed)));
    if (added.length || removed.length) await writeTenantAudit(tx, context, 'member.groups_set', 'user', id, { added, removed });
    return { userId: id, groupIds: [...wanted].sort(), added: added.length, removed: removed.length };
  }

  /**
   * Service-use permissions (official: 利用サービス). SuzuBase's applicable
   * service permissions are its capability flags. The administrator flag is
   * deliberately not part of this set (closure ⑤).
   */
  async setUserServicesTx(tx: TenantTransaction, context: TenantContext, id: string, input: z.infer<typeof servicesInput>) {
    await this.assertNotSystemPrincipal(tx, context, id);
    await this.assertNotGuest(tx, context, id);
    await this.assertDirectoryTarget(tx, context, id);
    const [member] = await tx.update(tenantMembers).set(input)
      .where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, id)))
      .returning({ canCreateApps: tenantMembers.canCreateApps, canManageRecycleBin: tenantMembers.canManageRecycleBin, canReadArchivedFields: tenantMembers.canReadArchivedFields });
    if (!member) throw new NotFoundException();
    await writeTenantAudit(tx, context, 'member.services_updated', 'user', id, { ...input });
    return { userId: id, services: member };
  }

  private async memberOrThrow(tx: TenantTransaction, context: TenantContext, id: string) {
    const [member] = await tx.select({ userId: tenantMembers.userId }).from(tenantMembers)
      .where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, id)));
    if (!member) throw new NotFoundException();
  }

  /** Read model of the User API (member + external code + memberships). */
  async directoryUsersTx(tx: TenantTransaction, context: TenantContext,
    filter: { ids?: readonly string[]; codes?: readonly string[]; organizationId?: string; groupId?: string; offset?: number; size?: number }) {
    const rows = await tx.select({
      id: users.id, code: users.loginName, email: users.email, name: users.displayName,
      status: tenantMembers.status, isAdmin: tenantMembers.isAdmin, organizationId: tenantMembers.organizationId,
      organizationCode: organizations.code, transfereeUserId: tenantMembers.transfereeUserId,
      canCreateApps: tenantMembers.canCreateApps, canManageRecycleBin: tenantMembers.canManageRecycleBin,
      canReadArchivedFields: tenantMembers.canReadArchivedFields,
    }).from(users)
      .innerJoin(tenantMembers, and(eq(tenantMembers.tenantId, users.tenantId), eq(tenantMembers.userId, users.id)))
      .leftJoin(organizations, and(eq(organizations.tenantId, tenantMembers.tenantId), eq(organizations.id, tenantMembers.organizationId)))
      .where(and(eq(users.tenantId, context.tenantId), eq(tenantMembers.memberKind, 'member'), sql`${users.principalType} <> 'system'`,
        filter.ids ? inArray(users.id, [...filter.ids]) : undefined,
        filter.codes ? inArray(users.loginName, [...filter.codes]) : undefined,
        filter.organizationId ? eq(tenantMembers.organizationId, filter.organizationId) : undefined,
        filter.groupId ? sql`EXISTS (SELECT 1 FROM ${groupMembers} WHERE ${groupMembers.tenantId} = ${users.tenantId}
          AND ${groupMembers.userId} = ${users.id} AND ${groupMembers.groupId} = ${filter.groupId})` : undefined))
      .orderBy(users.loginName, users.id).offset(filter.offset ?? 0).limit(filter.size ?? 100);
    // Deterministic group order (code, then id): without it the order is the
    // heap order, i.e. the random-UUID insertion order of setUserGroupsTx,
    // and the user_groups CSV export / User API reply would flip between runs.
    const memberships = rows.length ? await tx.select({ userId: groupMembers.userId, id: memberGroups.id, code: memberGroups.code })
      .from(groupMembers).innerJoin(memberGroups, and(eq(memberGroups.tenantId, groupMembers.tenantId), eq(memberGroups.id, groupMembers.groupId)))
      .where(and(eq(groupMembers.tenantId, context.tenantId), inArray(groupMembers.userId, rows.map(({ id }) => id))))
      .orderBy(memberGroups.code, memberGroups.id) : [];
    return rows.map(({ organizationId, organizationCode, canCreateApps, canManageRecycleBin, canReadArchivedFields, ...row }) => ({
      ...row, valid: row.status === 'active',
      primaryOrganization: organizationId ? { id: organizationId, code: organizationCode! } : null,
      groups: memberships.filter(({ userId }) => userId === row.id).map(({ id, code }) => ({ id, code })),
      services: { canCreateApps, canManageRecycleBin, canReadArchivedFields },
    }));
  }

  async directoryUserTx(tx: TenantTransaction, context: TenantContext, id: string) {
    const [user] = await this.directoryUsersTx(tx, context, { ids: [id], size: 1 });
    if (!user) throw new NotFoundException();
    return user;
  }

  directoryOrganizationsTx(tx: TenantTransaction, context: TenantContext, filter: { ids?: readonly string[]; codes?: readonly string[] } = {}) {
    const parent = sql<string | null>`(SELECT p.code FROM ${organizations} p WHERE p.tenant_id = ${organizations.tenantId} AND p.id = ${organizations.parentId})`;
    return tx.select({ id: organizations.id, code: organizations.code, name: organizations.name, parentId: organizations.parentId, parentCode: parent })
      .from(organizations).where(and(eq(organizations.tenantId, context.tenantId),
        filter.ids ? inArray(organizations.id, [...filter.ids]) : undefined,
        filter.codes ? inArray(organizations.code, [...filter.codes]) : undefined))
      .orderBy(organizations.code);
  }

  directoryGroupsTx(tx: TenantTransaction, context: TenantContext, filter: { ids?: readonly string[]; codes?: readonly string[] } = {}) {
    return tx.select({ id: memberGroups.id, code: memberGroups.code, name: memberGroups.name }).from(memberGroups)
      .where(and(eq(memberGroups.tenantId, context.tenantId),
        filter.ids ? inArray(memberGroups.id, [...filter.ids]) : undefined,
        filter.codes ? inArray(memberGroups.code, [...filter.codes]) : undefined))
      .orderBy(memberGroups.code);
  }

  // Closure ④: directory management tokens. Issued, listed and revoked only
  // from an interactive administrator session (an API token, OAuth token or
  // directory token can never mint or widen a directory token). The secret
  // is shown once; only its sha256 lookup hash is stored. Scopes are fixed
  // at issuance (the runtime role has no UPDATE on them).
  private assertInteractiveAdministrator(context: TenantContext) {
    this.assertMemberSession(context);
    if ((context as { credentialKind?: string }).credentialKind) throw new ForbiddenException('无权限');
  }

  issueDirectoryToken(context: TenantContext, input: z.infer<typeof directoryTokenInput>) {
    this.assertInteractiveAdministrator(context);
    return this.run(context, async (tx) => {
      const secret = 'sbd1_' + randomBytes(32).toString('base64url');
      const expiresAt = input.expiresInDays ? new Date(Date.now() + input.expiresInDays * 86_400_000).toISOString() : null;
      const [token] = await tx.insert(directoryTokens).values({
        tenantId: context.tenantId, issuedBy: context.userId, label: input.label, secretHash: apiTokenHash(secret),
        scopes: [...input.scopes], expiresAt,
      }).returning({ id: directoryTokens.id, label: directoryTokens.label, scopes: directoryTokens.scopes,
        expiresAt: directoryTokens.expiresAt, createdAt: directoryTokens.createdAt });
      await writeTenantAudit(tx, context, 'directory_token.issued', 'directory_token', token.id,
        { label: token.label, scopes: token.scopes, expiresAt });
      return { ...token, issuedBy: context.userId, token: secret };
    });
  }

  listDirectoryTokens(context: TenantContext) {
    this.assertInteractiveAdministrator(context);
    return this.run(context, async (tx) => ({
      tokens: await tx.select({
        id: directoryTokens.id, label: directoryTokens.label, scopes: directoryTokens.scopes, issuedBy: directoryTokens.issuedBy,
        expiresAt: directoryTokens.expiresAt, lastUsedAt: directoryTokens.lastUsedAt, createdAt: directoryTokens.createdAt,
        revokedAt: directoryTokens.revokedAt,
      }).from(directoryTokens).where(eq(directoryTokens.tenantId, context.tenantId)).orderBy(sql`${directoryTokens.createdAt} DESC`),
    }));
  }

  revokeDirectoryToken(context: TenantContext, id: string) {
    this.assertInteractiveAdministrator(context);
    return this.run(context, async (tx) => {
      const [token] = await tx.update(directoryTokens).set({ revokedAt: sql`clock_timestamp()` })
        .where(and(eq(directoryTokens.tenantId, context.tenantId), eq(directoryTokens.id, id), isNull(directoryTokens.revokedAt)))
        .returning({ id: directoryTokens.id });
      if (!token) throw new NotFoundException();
      await writeTenantAudit(tx, context, 'directory_token.revoked', 'directory_token', id, {});
      return { revoked: true as const };
    });
  }

  // ---------------------------------------------------------------------
  // B2-B seg3 (X-S6 closure ③): identity-provisioning connectors and their
  // SCIM tokens. Interactive administrator session only (no API, OAuth,
  // directory or SCIM token can mint, list or revoke them), and the session
  // member must ALSO hold the explicit provisioning permission. The secret
  // (sbs1_) is shown once; only its sha256 lookup hash is stored.
  // ---------------------------------------------------------------------

  private async assertProvisioningManager(tx: TenantTransaction, context: TenantContext) {
    const [member] = await tx.select({ allowed: tenantMembers.canManageProvisioning }).from(tenantMembers)
      .where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId)));
    if (!member?.allowed) {
      throw new ForbiddenException({ code: 'provisioning_permission_required',
        message: 'Managing SCIM connectors requires the identity-provisioning connector permission' });
    }
  }

  private async insertScimToken(tx: TenantTransaction, context: TenantContext, connectorId: string,
    expiresInDays: number | undefined, rotatedFrom: string | null) {
    const secret = 'sbs1_' + randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + (expiresInDays ?? 365) * 86_400_000).toISOString();
    const [token] = await tx.insert(scimTokens).values({
      tenantId: context.tenantId, connectorId, issuedBy: context.userId, secretHash: apiTokenHash(secret), expiresAt, rotatedFrom,
    }).returning({ id: scimTokens.id, issuedBy: scimTokens.issuedBy, expiresAt: scimTokens.expiresAt, createdAt: scimTokens.createdAt });
    return { token, secret };
  }

  private async connectorOrThrow(tx: TenantTransaction, context: TenantContext, id: string, lock = false) {
    const query = tx.select().from(scimConnectors).where(and(eq(scimConnectors.tenantId, context.tenantId), eq(scimConnectors.id, id)));
    const [connector] = lock ? await query.for('update') : await query;
    if (!connector) throw new NotFoundException();
    return connector;
  }

  listScimConnectors(context: TenantContext) {
    this.assertInteractiveAdministrator(context);
    return this.run(context, async (tx) => {
      await this.assertProvisioningManager(tx, context);
      const connectors = await tx.select().from(scimConnectors).where(eq(scimConnectors.tenantId, context.tenantId))
        .orderBy(scimConnectors.createdAt, scimConnectors.id);
      const tokens = await tx.select({
        id: scimTokens.id, connectorId: scimTokens.connectorId, issuedBy: scimTokens.issuedBy, createdAt: scimTokens.createdAt,
        expiresAt: scimTokens.expiresAt, lastUsedAt: scimTokens.lastUsedAt, revokedAt: scimTokens.revokedAt, rotatedFrom: scimTokens.rotatedFrom,
      }).from(scimTokens).where(eq(scimTokens.tenantId, context.tenantId)).orderBy(sql`${scimTokens.createdAt} DESC`);
      const bound = await tx.select({ connectorId: scimUsers.connectorId, count: sql<string>`count(*)::text` }).from(scimUsers)
        .where(and(eq(scimUsers.tenantId, context.tenantId), isNull(scimUsers.deprovisionedAt))).groupBy(scimUsers.connectorId);
      return { connectors: connectors.map((connector) => ({
        ...connector, provisionedUsers: Number(bound.find((row) => row.connectorId === connector.id)?.count ?? 0), tokens: tokens.filter((token) => token.connectorId === connector.id).map(({ connectorId: _c, ...token }) => token),
      })) };
    });
  }

  createScimConnector(context: TenantContext, input: z.infer<typeof scimConnectorInput>) {
    this.assertInteractiveAdministrator(context);
    return this.run(context, async (tx) => {
      await this.assertProvisioningManager(tx, context);
      const [duplicate] = await tx.select({ id: scimConnectors.id }).from(scimConnectors)
        .where(and(eq(scimConnectors.tenantId, context.tenantId), sql`lower(${scimConnectors.name}) = ${input.name.toLowerCase()}`));
      if (duplicate) throw new ConflictException({ code: 'scim_connector_duplicate', message: 'A connector with this name exists' });
      const [connector] = await tx.insert(scimConnectors).values({ tenantId: context.tenantId, name: input.name, createdBy: context.userId }).returning();
      const { token, secret } = await this.insertScimToken(tx, context, connector.id, input.expiresInDays, null);
      await writeTenantAudit(tx, context, 'scim_connector.created', 'scim_connector', connector.id, { name: connector.name });
      await writeTenantAudit(tx, context, 'scim_token.issued', 'scim_connector', connector.id,
        { connector: { id: connector.id, name: connector.name }, tokenId: token.id, expiresAt: token.expiresAt });
      return { connector, token: { ...token, secret } };
    });
  }

  rotateScimToken(context: TenantContext, id: string, input: z.infer<typeof scimRotateInput>) {
    this.assertInteractiveAdministrator(context);
    return this.run(context, async (tx) => {
      await this.assertProvisioningManager(tx, context);
      const connector = await this.connectorOrThrow(tx, context, id, true);
      if (connector.disabledAt) throw new ConflictException({ code: 'scim_connector_disabled', message: 'The connector is disabled' });
      const live = await tx.select({ id: scimTokens.id, expiresAt: scimTokens.expiresAt }).from(scimTokens).where(and(
        eq(scimTokens.tenantId, context.tenantId), eq(scimTokens.connectorId, id), isNull(scimTokens.revokedAt),
        sql`${scimTokens.expiresAt} > clock_timestamp()`)).for('update');
      const overlapHours = input.overlapHours ?? 24;
      const previous = live.map(({ id: tokenId }) => tokenId);
      if (previous.length && overlapHours === 0) {
        await tx.update(scimTokens).set({ revokedAt: sql`clock_timestamp()` })
          .where(and(eq(scimTokens.tenantId, context.tenantId), inArray(scimTokens.id, previous)));
      } else if (previous.length) {
        // Overlap window: the old token keeps working until the IdP has the
        // new one, then dies on its own. Expiries are only ever shortened.
        await tx.update(scimTokens).set({ expiresAt: sql`least(${scimTokens.expiresAt}, clock_timestamp() + make_interval(hours => ${overlapHours}))` })
          .where(and(eq(scimTokens.tenantId, context.tenantId), inArray(scimTokens.id, previous)));
      }
      const { token, secret } = await this.insertScimToken(tx, context, id, input.expiresInDays, previous[0] ?? null);
      const [overlap] = previous.length ? await tx.select({ until: sql<string>`max(${scimTokens.expiresAt})` }).from(scimTokens)
        .where(and(eq(scimTokens.tenantId, context.tenantId), inArray(scimTokens.id, previous), isNull(scimTokens.revokedAt))) : [{ until: null }];
      await writeTenantAudit(tx, context, 'scim_token.rotated', 'scim_connector', id, {
        connector: { id, name: connector.name }, tokenId: token.id, previousTokenIds: previous, overlapHours,
        previousValidUntil: overlap?.until ?? null, expiresAt: token.expiresAt,
      });
      return { token: { ...token, secret }, previousTokenIds: previous, previousValidUntil: overlap?.until ?? null };
    });
  }

  revokeScimToken(context: TenantContext, id: string, tokenId: string) {
    this.assertInteractiveAdministrator(context);
    return this.run(context, async (tx) => {
      await this.assertProvisioningManager(tx, context);
      const connector = await this.connectorOrThrow(tx, context, id);
      const [token] = await tx.update(scimTokens).set({ revokedAt: sql`clock_timestamp()` }).where(and(
        eq(scimTokens.tenantId, context.tenantId), eq(scimTokens.connectorId, id), eq(scimTokens.id, tokenId), isNull(scimTokens.revokedAt),
      )).returning({ id: scimTokens.id });
      if (!token) throw new NotFoundException();
      await writeTenantAudit(tx, context, 'scim_token.revoked', 'scim_connector', id, { connector: { id, name: connector.name }, tokenId });
      return { revoked: true as const };
    });
  }

  disableScimConnector(context: TenantContext, id: string) {
    this.assertInteractiveAdministrator(context);
    return this.run(context, async (tx) => {
      await this.assertProvisioningManager(tx, context);
      const connector = await this.connectorOrThrow(tx, context, id, true);
      if (connector.disabledAt) return { disabled: true as const, revokedTokens: 0 };
      await tx.update(scimConnectors).set({ disabledAt: sql`clock_timestamp()` })
        .where(and(eq(scimConnectors.tenantId, context.tenantId), eq(scimConnectors.id, id)));
      const revoked = await tx.update(scimTokens).set({ revokedAt: sql`clock_timestamp()` }).where(and(
        eq(scimTokens.tenantId, context.tenantId), eq(scimTokens.connectorId, id), isNull(scimTokens.revokedAt),
      )).returning({ id: scimTokens.id });
      await writeTenantAudit(tx, context, 'scim_connector.disabled', 'scim_connector', id,
        { connector: { id, name: connector.name }, revokedTokenIds: revoked.map(({ id: tokenId }) => tokenId) });
      return { disabled: true as const, revokedTokens: revoked.length };
    });
  }

  /**
   * Grants or withdraws the identity-provisioning connector permission.
   * Interactive administrator session only; the holder must be an active
   * human tenant administrator. Withdrawal stops that member's SCIM tokens
   * on the next request (verification re-checks the permission).
   */
  setProvisioningPermission(context: TenantContext, id: string, granted: boolean) {
    this.assertInteractiveAdministrator(context);
    return this.run(context, async (tx) => {
      await this.assertNotSystemPrincipal(tx, context, id);
      const [target] = await tx.select({ isAdmin: tenantMembers.isAdmin, status: tenantMembers.status, kind: tenantMembers.memberKind })
        .from(tenantMembers).where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, id))).for('update');
      if (!target) throw new NotFoundException();
      if (granted && (!target.isAdmin || target.status !== 'active' || target.kind !== 'member')) {
        throw new BadRequestException({ code: 'provisioning_permission_target', message: 'Only an active tenant administrator can hold the provisioning permission' });
      }
      await tx.update(tenantMembers).set({ canManageProvisioning: granted })
        .where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, id)));
      await writeTenantAudit(tx, context, 'member.provisioning_permission_set', 'user', id, { granted });
      return { userId: id, canManageProvisioning: granted };
    });
  }

  /**
   * X-S6 closure ②: explicit administrator enablement of local sign-in for a
   * member without a local password (an externally managed SCIM account).
   * A one-time set-password invitation (sbi1_, shown once, sha256 stored,
   * 7 days, one pending per member) -- the administrator never chooses or
   * learns the password. Same pattern as the guest invitation mechanism.
   */
  issueLocalLoginInvitation(context: TenantContext, id: string) {
    this.assertInteractiveAdministrator(context);
    return this.run(context, async (tx) => {
      await this.assertNotSystemPrincipal(tx, context, id);
      await this.assertNotGuest(tx, context, id);
      const [member] = await tx.select({ status: tenantMembers.status }).from(tenantMembers)
        .where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, id))).for('update');
      if (!member) throw new NotFoundException();
      if (member.status !== 'active') throw new ConflictException({ code: 'member_not_active', message: 'The member is not active' });
      const [credential] = await tx.select({ userId: loginCredentials.userId }).from(loginCredentials)
        .where(and(eq(loginCredentials.tenantId, context.tenantId), eq(loginCredentials.userId, id)));
      if (credential) throw new ConflictException({ code: 'local_login_already_enabled', message: 'The member already has a local password' });
      await tx.update(memberLocalLoginInvitations).set({ status: 'revoked' }).where(and(
        eq(memberLocalLoginInvitations.tenantId, context.tenantId), eq(memberLocalLoginInvitations.userId, id),
        eq(memberLocalLoginInvitations.status, 'pending')));
      const token = 'sbi1_' + randomBytes(32).toString('base64url');
      const expiresAt = new Date(Date.now() + LOCAL_LOGIN_INVITATION_TTL_MS).toISOString();
      const [invitation] = await tx.insert(memberLocalLoginInvitations).values({
        tenantId: context.tenantId, userId: id, tokenHash: apiTokenHash(token), invitedBy: context.userId, expiresAt,
      }).returning({ id: memberLocalLoginInvitations.id });
      await writeTenantAudit(tx, context, 'member.local_login_invited', 'user', id, { invitationId: invitation.id, expiresAt });
      return { invitationId: invitation.id, userId: id, token, expiresAt };
    });
  }

  /** Public acceptance: the invited member sets their own password. */
  async acceptLocalLoginInvitation(input: z.infer<typeof localLoginAcceptInput>) {
    const lookup = await findLocalLoginInvitation(apiTokenHash(input.token));
    if (!lookup || lookup.status !== 'pending' || new Date(lookup.expiresAt).getTime() <= Date.now()) {
      throw new NotFoundException('Invitation not found');
    }
    const context: TenantContext = { tenantId: lookup.tenantId, userId: lookup.userId };
    return withTenantTransaction(context, async (tx) => {
      const [invitation] = await tx.select({ status: memberLocalLoginInvitations.status, expiresAt: memberLocalLoginInvitations.expiresAt })
        .from(memberLocalLoginInvitations).where(and(eq(memberLocalLoginInvitations.tenantId, lookup.tenantId),
          eq(memberLocalLoginInvitations.id, lookup.id))).for('update');
      if (!invitation || invitation.status !== 'pending' || new Date(invitation.expiresAt).getTime() <= Date.now()) {
        throw new NotFoundException('Invitation not found');
      }
      const [member] = await tx.select({ status: tenantMembers.status }).from(tenantMembers)
        .where(and(eq(tenantMembers.tenantId, lookup.tenantId), eq(tenantMembers.userId, lookup.userId))).for('update');
      if (member?.status !== 'active') throw new NotFoundException('Invitation not found');
      const [settings] = await tx.select().from(tenants).where(eq(tenants.id, lookup.tenantId));
      const [user] = await tx.select({ email: users.email, loginName: users.loginName }).from(users)
        .where(and(eq(users.tenantId, lookup.tenantId), eq(users.id, lookup.userId)));
      if (!settings || !user) throw new NotFoundException('Invitation not found');
      // Batch2-A X-S3 (merged): the member's own first password goes
      // through the tenant password policy and is committed as a
      // self-set credential (not a temporary one) -- the same rule as
      // the guest invitation acceptance path.
      const passwordHash = await preparePassword(tx, settings,
        { tenantId: lookup.tenantId, userId: lookup.userId, isAdmin: false, loginName: user.loginName, email: user.email }, input.password);
      try {
        await tx.transaction((inner) => inner.insert(loginCredentials).values({
          tenantId: lookup.tenantId, userId: lookup.userId, email: user.email, passwordHash }));
      } catch (error) {
        if (postgresErrorCode(error) === '23505') throw new ConflictException({ code: 'local_login_already_enabled', message: 'Local sign-in is already enabled' });
        throw error;
      }
      await commitPasswordChange(tx, settings, { tenantId: lookup.tenantId, userId: lookup.userId, isAdmin: false }, false);
      await tx.update(memberLocalLoginInvitations).set({ status: 'accepted', acceptedAt: sql`clock_timestamp()` })
        .where(and(eq(memberLocalLoginInvitations.tenantId, lookup.tenantId), eq(memberLocalLoginInvitations.id, lookup.id)));
      await writeTenantAudit(tx, context, 'member.local_login_enabled', 'user', lookup.userId, { invitationId: lookup.id, invitedBy: lookup.invitedBy });
      return { enabled: true as const, email: user.email };
    });
  }

  private referenceError(error: unknown): never {
    if (postgresErrorCode(error) === '23503') throw new BadRequestException('Unknown directory reference');
    if (postgresErrorCode(error) === '23505') throw new ConflictException({ code: 'directory_duplicate', message: 'A unique directory value is already used' });
    throw error;
  }
}

@ApiTags('tenant administration')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('tenant')
export class TenantAdminController {
  constructor(private readonly admin: TenantAdminService) {}

  @Get('directory')
  directory(@AuthenticatedTenant() context: TenantContext) {
    return this.admin.directory(context);
  }

  @Get('tokens')
  tokens(@AuthenticatedTenant() context: TenantContext) {
    return this.admin.tokenOverview(context);
  }

  @Post('tokens/revoke-all')
  revokeAllTokens(@AuthenticatedTenant() context: TenantContext) {
    return this.admin.revokeAllTokens(context);
  }

  @Get('login-events')
  loginEvents(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    return this.admin.loginHistory(context, parseInput(loginQuery, query ?? {}));
  }

  @Get('worker-health')
  workerHealth(@AuthenticatedTenant() context: TenantContext) {
    return this.admin.workerHealth(context);
  }

  @Get('usage')
  usage(@AuthenticatedTenant() context: TenantContext) {
    return this.admin.usage(context);
  }

  @Get('inventory')
  inventory(@AuthenticatedTenant() context: TenantContext) {
    return this.admin.inventory(context);
  }

  @Get('oauth-clients')
  oauthClients(@AuthenticatedTenant() context: TenantContext) {
    return this.admin.listOAuthClients(context);
  }

  @Post('oauth-clients')
  createOAuthClient(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.admin.createOAuthClient(context, parseInput(oauthClientCreateInput, body));
  }

  @Post('oauth-clients/:id/rotate-secret')
  rotateOAuthClientSecret(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.admin.rotateOAuthClientSecret(context, parseInput(identifier, id));
  }

  @Post('oauth-clients/:id/disable')
  disableOAuthClient(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.admin.disableOAuthClient(context, parseInput(identifier, id));
  }

  @Get('audit-events')
  auditEvents(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    return this.admin.auditTrail(context, parseInput(auditQuery, query ?? {}));
  }

  @Get('audit-events/export')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  async auditExport(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    return this.admin.auditCsv(context, parseInput(auditQuery, query ?? {}));
  }

  @Get('permission-overview')
  permissionOverview(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    return this.admin.permissionOverview(context, parseInput(permissionQuery, query ?? {}));
  }

  @Get('ip-policy')
  ipPolicy(@AuthenticatedTenant() context: TenantContext,
    @Req() request: { ip?: string; headers: Record<string, string | string[] | undefined> }) {
    return this.admin.getIpPolicy(context, clientIp(request));
  }

  @Put('ip-policy')
  updateIpPolicy(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown,
    @Req() request: { ip?: string; headers: Record<string, string | string[] | undefined> }) {
    return this.admin.updateIpPolicy(context, parseInput(ipPolicyInput, body), clientIp(request));
  }

  @Get('password-policy')
  passwordPolicy(@AuthenticatedTenant() context: TenantContext) {
    return this.admin.getPasswordPolicy(context);
  }

  @Post('password-policy/preview')
  @HttpCode(200)
  previewPasswordPolicy(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.admin.previewPasswordPolicy(context, parseInput(passwordPolicyShape, body));
  }

  @Put('password-policy')
  updatePasswordPolicy(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.admin.updatePasswordPolicy(context, parseInput(passwordPolicyInput, body));
  }

  @Put('settings')
  settings(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.admin.settings(context, parseInput(policy, body));
  }

  @Get('mail-settings')
  mailSettings(@AuthenticatedTenant() context: TenantContext) {
    return this.admin.mailSettings(context);
  }

  @Put('mail-settings/smtp')
  updateMailSmtp(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.admin.updateMailSmtp(context, parseInput(tenantHttp.mailSmtpInput, body));
  }

  @Post('mail-settings/test')
  @HttpCode(200)
  sendMailTest(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.admin.sendMailTest(context, parseInput(tenantHttp.mailTestInput, body));
  }

  @Get('mail-failures')
  mailFailures(@AuthenticatedTenant() context: TenantContext) {
    return this.admin.mailFailures(context);
  }

  @Post('users')
  createUser(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.admin.createUser(context, parseInput(newUser, body));
  }

  @Patch('users/:id')
  updateUser(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    return this.admin.updateUser(context, parseInput(identifier, id), parseInput(userPatch, body));
  }

  @Put('users/:id/password')
  reset(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    const input = parseInput(resetInput, body);
    return this.admin.resetPassword(context, parseInput(identifier, id), input.password);
  }

  @Get('users/:id/disable')
  disablePreview(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.admin.disablePreview(context, parseInput(identifier, id));
  }

  @Post('users/:id/disable')
  disable(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.admin.disable(context, parseInput(identifier, id));
  }

  @Post('users/:id/reactivate')
  reactivate(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.admin.reactivate(context, parseInput(identifier, id));
  }

  @Put('users/:id/transferee')
  setTransferee(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    return this.admin.setTransferee(context, parseInput(identifier, id), parseInput(transfereeInput, body).transfereeUserId);
  }

  @Post('users/:id/transfer')
  resolveTransfer(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    return this.admin.resolveTransfer(context, parseInput(identifier, id), parseInput(transferInput, body));
  }

  @Get('member-transfer-exceptions')
  transferExceptions(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    return this.admin.transferExceptions(context, parseInput(exceptionQuery, query ?? {}));
  }

  @Post('organizations')
  createOrganization(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.admin.saveOrganization(context, undefined, parseInput(organization, body));
  }

  @Put('organizations/:id')
  updateOrganization(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    return this.admin.saveOrganization(context, parseInput(identifier, id), parseInput(organization, body));
  }

  @Delete('organizations/:id')
  deleteOrganization(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.admin.deleteOrganization(context, parseInput(identifier, id));
  }

  @Get('organization-reservations')
  organizationReservations(@AuthenticatedTenant() context: TenantContext) {
    return this.admin.listOrganizationReservations(context);
  }

  @Post('organization-reservations')
  createOrganizationReservation(@AuthenticatedTenant() context: TenantContext) {
    return this.admin.createOrganizationReservation(context);
  }

  @Get('organization-reservations/:id')
  organizationReservation(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.admin.getOrganizationReservation(context, parseInput(identifier, id));
  }

  @Put('organization-reservations/:id/operations')
  updateOrganizationReservationOperations(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    return this.admin.updateOrganizationReservationOperations(context, parseInput(identifier, id),
      parseInput(organizationReservationOperations, body).operations);
  }

  @Post('organization-reservations/:id/schedule')
  scheduleOrganizationReservation(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    return this.admin.scheduleOrganizationReservation(context, parseInput(identifier, id),
      parseInput(organizationReservationSchedule, body).executeAt);
  }

  @Post('organization-reservations/:id/cancel')
  cancelOrganizationReservation(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.admin.cancelOrganizationReservation(context, parseInput(identifier, id));
  }

  @Post('organization-reservations/:id/precheck')
  precheckOrganizationReservation(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.admin.precheckOrganizationReservation(context, parseInput(identifier, id));
  }

  @Post('organization-reservations/:id/apply')
  applyOrganizationReservation(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.admin.applyOrganizationReservation(context, parseInput(identifier, id));
  }

  @Post('groups')
  createGroup(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.admin.createGroup(context, parseInput(groupInput, body).name);
  }

  @Patch('groups/:id')
  renameGroup(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    return this.admin.renameGroup(context, parseInput(identifier, id), parseInput(groupInput, body).name);
  }

  @Delete('groups/:id')
  deleteGroup(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.admin.deleteGroup(context, parseInput(identifier, id));
  }

  // B2-B seg2 (closure ④): directory management tokens -- interactive
  // administrator session only (no directory scope is declared here, so a
  // directory token is refused by SessionGuard before this handler runs).
  @Get('directory-tokens')
  directoryTokens(@AuthenticatedTenant() context: TenantContext) {
    return this.admin.listDirectoryTokens(context);
  }

  @Post('directory-tokens')
  @Header('Cache-Control', 'no-store')
  issueDirectoryToken(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.admin.issueDirectoryToken(context, parseInput(directoryTokenInput, body));
  }

  @Post('directory-tokens/:id/revoke')
  revokeDirectoryToken(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.admin.revokeDirectoryToken(context, parseInput(identifier, id));
  }

  // B2-B seg3 (X-S6 closure ③): SCIM connectors and tokens -- interactive
  // administrator session holding the provisioning permission. No SCIM or
  // directory scope is declared here, so those tokens are refused by
  // SessionGuard before these handlers run.
  @Get('scim-connectors')
  scimConnectors(@AuthenticatedTenant() context: TenantContext) {
    return this.admin.listScimConnectors(context);
  }

  @Post('scim-connectors')
  @Header('Cache-Control', 'no-store')
  createScimConnector(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.admin.createScimConnector(context, parseInput(scimConnectorInput, body));
  }

  @Post('scim-connectors/:id/rotate')
  @Header('Cache-Control', 'no-store')
  rotateScimToken(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    return this.admin.rotateScimToken(context, parseInput(identifier, id), parseInput(scimRotateInput, body ?? {}));
  }

  @Post('scim-connectors/:id/tokens/:tokenId/revoke')
  revokeScimToken(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Param('tokenId') tokenId: string) {
    return this.admin.revokeScimToken(context, parseInput(identifier, id), parseInput(identifier, tokenId));
  }

  @Post('scim-connectors/:id/disable')
  disableScimConnector(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.admin.disableScimConnector(context, parseInput(identifier, id));
  }

  @Put('users/:id/provisioning-permission')
  setProvisioningPermission(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    return this.admin.setProvisioningPermission(context, parseInput(identifier, id), parseInput(provisioningPermissionInput, body).granted);
  }

  @Post('users/:id/local-login-invitation')
  @Header('Cache-Control', 'no-store')
  issueLocalLoginInvitation(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.admin.issueLocalLoginInvitation(context, parseInput(identifier, id));
  }

  @Put('groups/:id/members/:userId')
  setGroupMember(
    @AuthenticatedTenant() context: TenantContext, @Param('id') id: string,
    @Param('userId') userId: string, @Body() body: unknown,
  ) {
    return this.admin.setGroupMember(context, parseInput(identifier, id), parseInput(identifier, userId),
      parseInput(membershipInput, body).included);
  }
}
