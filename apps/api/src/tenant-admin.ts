import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException,
  Get, Header, HttpCode, Injectable, NotFoundException, Param, Patch, Post, Put, Query, Req, UseGuards,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  and, apiTokens, apps, appVersions, eq, files, groupMembers, guestInvitations, guestMemberships, isNull, loginCredentials, loginEvents, workerHealth, memberGroups, notifications, oauthClients, oauthGrants, oauthHash, oauthTokens, organizations, records,
  spaceFiles, spaceMembers, spaceTemplates, spaceTopics, spaces, sql, tenantAuditEvents, tenantIpPolicies, tenantIpRules, tenantMembers, tenants, users, workflowAssignments, type TenantContext, type TenantTransaction, withTenantTransaction,
} from '@suzubase/db';
import { z } from 'zod';
import { AppSchemaService } from './app-schema';
import { requestDirectoryReprojection, requestFieldTypeReprojection } from './search-reprojection';
import { AuthorizationService } from './authorization';
import { AuthenticatedTenant, SessionGuard } from './identity';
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

const name = z.string().trim().min(1).max(120).refine((value) => !/[\x00\p{Surrogate}]/u.test(value));
const password = z.string().min(1).max(1024).refine((value) => !/[\x00\p{Surrogate}]/u.test(value));
const newUser = z.strictObject({
  email: z.email().max(254).transform((value) => value.toLowerCase()),
  loginName: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/i).transform((value) => value.toLowerCase()),
  displayName: name,
  password,
});
const organization = z.strictObject({ name, parentId: identifier.nullable() });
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
const groupInput = z.strictObject({ name });
const membershipInput = z.strictObject({ included: z.boolean() });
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
export const tenantHttp = { policy, passwordPolicyInput, passwordPolicyPreviewInput: passwordPolicyShape, newUser, userPatch, resetInput, organization, groupInput, membershipInput, auditQuery, loginQuery, permissionQuery, ipPolicyInput,
  oauthClientCreateInput, oauthClientSummary, oauthClientCreated, oauthClientRotated,
  oauthClientsReply: z.object({ clients: z.array(oauthClientSummary) }) };

@Injectable()
export class TenantAdminService {
  constructor(private readonly schema: AppSchemaService, private readonly authorization: AuthorizationService) {}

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
      }).from(users).innerJoin(tenantMembers, and(
        eq(users.tenantId, tenantMembers.tenantId), eq(users.id, tenantMembers.userId),
      )).where(eq(users.tenantId, context.tenantId));
      return {
        settings,
        members: members.map((member) => ({
          ...member,
          label: (member.displayName ?? member.email) + (member.disabledAt ? '（已停用）' : ''),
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

  createUser(context: TenantContext, { password: value, ...input }: z.infer<typeof newUser>) {
    return this.run(context, async (tx, settings) => {
      // New members are created as ordinary (non-admin) members; the
      // member policy applies. No history exists yet for a new credential.
      const passwordHash = await preparePassword(tx, settings,
        { tenantId: context.tenantId, isAdmin: false, loginName: input.loginName, email: input.email }, value);
      const [email] = await tx.select({ id: users.id }).from(users).where(and(
        eq(users.tenantId, context.tenantId), sql`lower(${users.email}) = ${input.email}`,
      ));
      const [loginName] = await tx.select({ id: users.id }).from(users).where(and(
        eq(users.tenantId, context.tenantId), eq(users.loginName, input.loginName),
      ));
      const duplicates = [email && 'email', loginName && 'loginName'].filter(Boolean);
      if (duplicates.length) throw new ConflictException({ duplicates });
      const [user] = await tx.insert(users).values({ ...input, tenantId: context.tenantId }).returning();
      const identity = { tenantId: context.tenantId, userId: user.id };
      await tx.insert(tenantMembers).values(identity);
      await tx.insert(loginCredentials).values({ ...identity, email: user.email, passwordHash });
      // X-S3 (seg1b ruling): the initial password an administrator sets
      // here is an administrator-set temporary password, exactly like
      // resetPassword -- marked must-change so the first login yields only
      // a restricted session until the user sets their own password.
      await commitPasswordChange(tx, settings, { ...identity, isAdmin: false }, true);
      return user;
    });
  }

  updateUser(context: TenantContext, id: string, input: { displayName?: string; organizationId?: string | null; canManageRecycleBin?: boolean; canReadArchivedFields?: boolean }) {
    return this.run(context, async (tx) => {
      await this.assertNotSystemPrincipal(tx, context, id);
      await this.assertNotGuest(tx, context, id);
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
      return user;
    }).catch(this.referenceError);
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
    if (restricted) throw new ForbiddenException('无权限');
    return { records: created, assignments };
  }

  disablePreview(context: TenantContext, id: string) {
    return this.run(context, (tx) => this.disablePlan(tx, context, id));
  }

  disable(context: TenantContext, id: string) {
    return this.run(context, async (tx) => {
      if (id === context.userId) throw new ConflictException('Cannot disable the current administrator');
      const plan = await this.disablePlan(tx, context, id);
      if (plan.records.length || plan.assignments.length) {
        throw new ConflictException({ message: plan.assignments.length ? 'Transfer workflow assignments before disabling' : 'Transfer records before disabling', ...plan });
      }
      // U-15: disabling is a revocation point. In the same transaction:
      // stamp disabledAt, bump sessionVersion (every session dies), revoke
      // the member's personal API tokens and OAuth grants (plus their
      // tokens, as disableOAuthClient does), and audit. Re-enabling the
      // member later therefore never revives an old credential.
      await tx.update(tenantMembers).set({
        disabledAt: new Date().toISOString(), sessionVersion: sql`${tenantMembers.sessionVersion} + 1`,
      }).where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, id)));
      const revokedTokens = await tx.update(apiTokens).set({ revokedAt: sql`clock_timestamp()` })
        .where(and(eq(apiTokens.tenantId, context.tenantId), eq(apiTokens.issuedBy, id), isNull(apiTokens.revokedAt)))
        .returning({ id: apiTokens.id });
      const revokedGrants = await tx.update(oauthGrants).set({ status: 'revoked', revokedAt: new Date().toISOString() })
        .where(and(eq(oauthGrants.tenantId, context.tenantId), eq(oauthGrants.userId, id), eq(oauthGrants.status, 'active')))
        .returning({ id: oauthGrants.id });
      await tx.update(oauthTokens).set({ revokedAt: new Date().toISOString() })
        .where(and(eq(oauthTokens.tenantId, context.tenantId), isNull(oauthTokens.revokedAt),
          sql`${oauthTokens.grantId} IN (SELECT g.id FROM oauth_grants g WHERE g.tenant_id = ${context.tenantId}::uuid AND g.user_id = ${id}::uuid)`));
      // Batch2-A X-S1: the member's device certificates die with the
      // membership (revoke_reason member_disabled), in this transaction.
      const revokedCertificates = await revokeMemberCertificates(tx, context, id);
      await writeTenantAudit(tx, context, 'tenant.member.disabled', 'user', id, {
        sessionsRevoked: true, revokedApiTokens: revokedTokens.length, revokedOAuthGrants: revokedGrants.length,
        revokedCertificates,
      });
      return { disabled: true };
    });
  }

  saveOrganization(context: TenantContext, id: string | undefined, input: z.infer<typeof organization>) {
    return this.run(context, async (tx) => {
      const tree = await tx.select().from(organizations).where(eq(organizations.tenantId, context.tenantId));
      const parents = new Map(tree.map((item) => [item.id, item.parentId]));
      const visited = new Set([id]);
      for (let parent = input.parentId; parent !== null;) {
        if (visited.has(parent)) throw new ConflictException('Organization cycle');
        if (!parents.has(parent)) throw new BadRequestException('Unknown parent organization');
        visited.add(parent);
        parent = parents.get(parent)!;
      }
      const [beforeOrg] = id && input.name !== undefined
        ? await tx.select({ name: organizations.name }).from(organizations).where(and(
          eq(organizations.tenantId, context.tenantId), eq(organizations.id, id),
        ))
        : [undefined];
      const [saved] = id
        ? await tx.update(organizations).set(input).where(and(
          eq(organizations.tenantId, context.tenantId), eq(organizations.id, id),
        )).returning()
        : await tx.insert(organizations).values({ tenantId: context.tenantId, ...input }).returning();
      if (!saved) throw new NotFoundException();
      if (beforeOrg && input.name !== undefined && input.name !== beforeOrg.name) {
        await requestDirectoryReprojection(tx, context, 'organization', 'directory-organization');
      }
      return saved;
    });
  }

  deleteOrganization(context: TenantContext, id: string) {
    return this.run(context, async (tx) => {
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
      return { deleted: true };
    });
  }

  createGroup(context: TenantContext, label: string) {
    return this.run(context, async (tx) => {
      const [group] = await tx.insert(memberGroups).values({ tenantId: context.tenantId, name: label }).returning();
      return group;
    });
  }

  renameGroup(context: TenantContext, id: string, label: string) {
    return this.run(context, async (tx) => {
      const [before] = await tx.select({ name: memberGroups.name }).from(memberGroups).where(and(
        eq(memberGroups.tenantId, context.tenantId), eq(memberGroups.id, id),
      ));
      const [group] = await tx.update(memberGroups).set({ name: label }).where(and(
        eq(memberGroups.tenantId, context.tenantId), eq(memberGroups.id, id),
      )).returning();
      if (!group) throw new NotFoundException();
      if (before && before.name !== label) {
        await requestDirectoryReprojection(tx, context, 'group', 'directory-group');
      }
      return group;
    });
  }

  deleteGroup(context: TenantContext, id: string) {
    return this.run(context, async (tx) => {
      const scope = and(eq(memberGroups.tenantId, context.tenantId), eq(memberGroups.id, id));
      const [group] = await tx.select({ id: memberGroups.id }).from(memberGroups).where(scope).for('update');
      if (!group) throw new NotFoundException();
      const members = await tx.select({ id: groupMembers.userId }).from(groupMembers).where(and(
        eq(groupMembers.tenantId, context.tenantId), eq(groupMembers.groupId, id),
      ));
      const references = await this.directoryReferences(tx, context, 'group', id);
      if (members.length || references.length) throw new ConflictException({ message: 'Group is still referenced', members, references });
      await tx.delete(memberGroups).where(scope);
      return { deleted: true };
    });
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
    return this.run(context, async (tx) => {
      if (included) await this.assertNotSystemPrincipal(tx, context, userId);
      if (included) await this.assertNotGuest(tx, context, userId);
      if (included) {
        await tx.insert(groupMembers).values({ tenantId: context.tenantId, groupId, userId }).onConflictDoNothing();
      } else {
        await tx.delete(groupMembers).where(and(
          eq(groupMembers.tenantId, context.tenantId), eq(groupMembers.groupId, groupId), eq(groupMembers.userId, userId),
        ));
      }
      return { included };
    }).catch(this.referenceError);
  }

  private referenceError(error: unknown): never {
    if (postgresErrorCode(error) === '23503') throw new BadRequestException('Unknown directory reference');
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

  @Put('groups/:id/members/:userId')
  setGroupMember(
    @AuthenticatedTenant() context: TenantContext, @Param('id') id: string,
    @Param('userId') userId: string, @Body() body: unknown,
  ) {
    return this.admin.setGroupMember(context, parseInput(identifier, id), parseInput(identifier, userId),
      parseInput(membershipInput, body).included);
  }
}
