import { BadRequestException } from '@nestjs/common';
import {
  and, eq, loginCredentials, sql, tenantMembers, tenants, type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import { z } from 'zod';

// Batch2-A seg1 X-S3: tenant password policy.
//
// Storage model: independent policy fields on the tenant row, one set for
// ordinary members (password_minimum / password_complexity /
// password_forbid_login_name / password_max_age_days / password_history)
// and one for administrators (admin_password_*). The UI offers presets
// that only fill these fields.
//
// Retroactivity: length / complexity / login-name / history are checked
// only when a password is next SET; existing passwords are never
// re-evaluated. Expiry is measured from login_credentials.password_changed_at.

export type RolePolicy = {
  minimum: number; complexity: boolean; forbidLoginName: boolean;
  maxAgeDays: number | null; history: number;
};
type Settings = typeof tenants.$inferSelect;

export const rolePolicyInput = z.strictObject({
  minimum: z.number().int().min(8).max(128),
  complexity: z.boolean(),
  forbidLoginName: z.boolean(),
  maxAgeDays: z.number().int().min(1).max(3650).nullable(),
  history: z.number().int().min(0).max(24),
});
export const passwordPolicyShape = z.strictObject({ member: rolePolicyInput, admin: rolePolicyInput });
export const passwordPolicyInput = passwordPolicyShape.extend({
  // Transition grace for a shortened expiry: during the grace window no
  // user enters the restricted state because of expiry.
  graceDays: z.number().int().min(0).max(365).optional(),
  // The immediately-expired count the administrator saw in the preview.
  // Required (and re-verified server-side) whenever a validity period is
  // shortened, so a shortening can never be saved without a preview.
  previewedExpiredCount: z.number().int().min(0).optional(),
});

export function rolePolicy(settings: Settings, isAdmin: boolean): RolePolicy {
  return isAdmin ? {
    minimum: settings.adminPasswordMinimum, complexity: settings.adminPasswordComplexity,
    forbidLoginName: settings.adminPasswordForbidLoginName, maxAgeDays: settings.adminPasswordMaxAgeDays,
    history: settings.adminPasswordHistory,
  } : {
    minimum: settings.passwordMinimum, complexity: settings.passwordComplexity,
    forbidLoginName: settings.passwordForbidLoginName, maxAgeDays: settings.passwordMaxAgeDays,
    history: settings.passwordHistory,
  };
}

export function policyView(settings: Settings) {
  return {
    member: rolePolicy(settings, false), admin: rolePolicy(settings, true),
    expiryGraceUntil: settings.passwordExpiryGraceUntil,
  };
}

export function policyColumns(member: RolePolicy, admin: RolePolicy) {
  return {
    passwordMinimum: member.minimum, passwordComplexity: member.complexity,
    passwordForbidLoginName: member.forbidLoginName, passwordMaxAgeDays: member.maxAgeDays,
    passwordHistory: member.history,
    adminPasswordMinimum: admin.minimum, adminPasswordComplexity: admin.complexity,
    adminPasswordForbidLoginName: admin.forbidLoginName, adminPasswordMaxAgeDays: admin.maxAgeDays,
    adminPasswordHistory: admin.history,
  };
}

/**
 * Field-by-field comparison: the administrator policy must not be weaker
 * than the member policy on any field. Returns the offending fields.
 */
export function weakerAdminFields(member: RolePolicy, admin: RolePolicy) {
  const weaker: string[] = [];
  if (admin.minimum < member.minimum) weaker.push('minimum');
  if (member.complexity && !admin.complexity) weaker.push('complexity');
  if (member.forbidLoginName && !admin.forbidLoginName) weaker.push('forbidLoginName');
  if (member.maxAgeDays !== null && (admin.maxAgeDays === null || admin.maxAgeDays > member.maxAgeDays)) {
    weaker.push('maxAgeDays');
  }
  if (admin.history < member.history) weaker.push('history');
  return weaker;
}

/** True when the new validity period is shorter than the old one. */
export function shortens(before: number | null, after: number | null) {
  return after !== null && (before === null || after < before);
}

const complexityClasses = [/\p{Lu}/u, /\p{Ll}/u, /\p{Nd}/u, /[\p{P}\p{S}]/u];

export type PasswordTarget = {
  tenantId: string; userId?: string; isAdmin: boolean;
  loginName: string | null; email: string;
};

/**
 * Validates a new password against the target's role policy (length,
 * complexity when enabled, login-name ban, last-N history) and returns
 * the bcrypt hash expression. Every violated rule is reported.
 */
export async function preparePassword(tx: TenantTransaction, settings: Settings, target: PasswordTarget, value: string) {
  const policy = rolePolicy(settings, target.isAdmin);
  const reasons: string[] = [];
  if ([...value].length < policy.minimum) reasons.push('too_short');
  if (policy.complexity && !complexityClasses.every((pattern) => pattern.test(value))) reasons.push('complexity');
  if (policy.forbidLoginName) {
    const lowered = value.toLowerCase();
    const names = [target.loginName, target.email].filter((name): name is string => Boolean(name))
      .map((name) => name.toLowerCase());
    if (names.includes(lowered)) reasons.push('login_name');
  }
  if (target.userId && policy.history > 0 && !reasons.length) {
    const [row] = await tx.execute<{ reused: boolean }>(sql`SELECT authentication.password_in_history(
      ${target.tenantId}::uuid, ${target.userId}::uuid, ${value}::text, ${policy.history}::integer) AS reused`).then((result) => result.rows);
    if (row?.reused) reasons.push('reused');
  }
  if (reasons.length) {
    throw new BadRequestException({
      field: 'password', code: 'password_policy', reasons,
      minimum: policy.minimum, history: policy.history,
      message: 'Password does not meet tenant policy',
    });
  }
  return sql<string>`authentication.crypt(
    encode(authentication.digest(${value}::text, 'sha256'), 'hex'), authentication.gen_salt('bf', 12)
  )`;
}

/**
 * Called after login_credentials.password_hash was written in the same
 * transaction: stamps password_changed_at, sets/clears the must-change
 * marker, appends the new hash to the history and prunes it to N.
 */
export async function commitPasswordChange(tx: TenantTransaction, settings: Settings,
  target: { tenantId: string; userId: string; isAdmin: boolean }, mustChange: boolean) {
  await tx.update(loginCredentials).set({
    passwordChangedAt: sql`clock_timestamp()`, mustChangePassword: mustChange,
  }).where(and(eq(loginCredentials.tenantId, target.tenantId), eq(loginCredentials.userId, target.userId)));
  const keep = rolePolicy(settings, target.isAdmin).history;
  await tx.execute(sql`SELECT authentication.record_password_history(
    ${target.tenantId}::uuid, ${target.userId}::uuid, ${keep}::integer)`);
}

export type PasswordState = { restricted: false } | { restricted: true; reason: 'must_change' | 'expired' };

export function expired(changedAt: string, maxAgeDays: number | null, graceUntil: string | null, now = Date.now()) {
  if (maxAgeDays === null) return false;
  if (graceUntil && now < Date.parse(graceUntil)) return false;
  return now >= Date.parse(changedAt) + maxAgeDays * 86_400_000;
}

/**
 * The restricted-authentication decision, read from current DB state
 * (credential marker + tenant policy for the member's role). Principals
 * without login credentials (sample guest) are never restricted here.
 */
export async function passwordState(tx: TenantTransaction, identity: TenantContext): Promise<PasswordState> {
  const [row] = await tx.select({
    changedAt: loginCredentials.passwordChangedAt, mustChange: loginCredentials.mustChangePassword,
    isAdmin: tenantMembers.isAdmin,
    memberMaxAge: tenants.passwordMaxAgeDays, adminMaxAge: tenants.adminPasswordMaxAgeDays,
    graceUntil: tenants.passwordExpiryGraceUntil,
  }).from(loginCredentials)
    .innerJoin(tenantMembers, and(eq(tenantMembers.tenantId, loginCredentials.tenantId), eq(tenantMembers.userId, loginCredentials.userId)))
    .innerJoin(tenants, eq(tenants.id, loginCredentials.tenantId))
    .where(and(eq(loginCredentials.tenantId, identity.tenantId), eq(loginCredentials.userId, identity.userId)));
  if (!row) return { restricted: false };
  if (row.mustChange) return { restricted: true, reason: 'must_change' };
  if (expired(row.changedAt, row.isAdmin ? row.adminMaxAge : row.memberMaxAge, row.graceUntil)) {
    return { restricted: true, reason: 'expired' };
  }
  return { restricted: false };
}

/**
 * Preview of a proposed policy: how many enabled credentials would be
 * expired immediately (measured from their current password_changed_at),
 * split by role. The grace window is deliberately ignored: the figure is
 * the population a grace window would have to cover.
 */
export async function expiryPreview(tx: TenantTransaction, tenantId: string,
  proposed: { member: Pick<RolePolicy, 'maxAgeDays'>; admin: Pick<RolePolicy, 'maxAgeDays'> }, current: Settings) {
  const window = (days: number | null) => days === null ? sql`NULL::integer` : sql`${days}::integer`;
  const expiredUnder = (memberDays: number | null, adminDays: number | null) => sql`(
    CASE WHEN ${tenantMembers.isAdmin} THEN ${window(adminDays)} ELSE ${window(memberDays)} END IS NOT NULL
    AND ${loginCredentials.passwordChangedAt} + make_interval(days => CASE WHEN ${tenantMembers.isAdmin} THEN ${window(adminDays)} ELSE ${window(memberDays)} END) <= clock_timestamp())`;
  const nowExpired = expiredUnder(proposed.member.maxAgeDays, proposed.admin.maxAgeDays);
  const beforeExpired = expiredUnder(current.passwordMaxAgeDays, current.adminPasswordMaxAgeDays);
  const [row] = await tx.select({
    members: sql<string>`count(*) FILTER (WHERE NOT ${tenantMembers.isAdmin} AND ${nowExpired})::text`,
    admins: sql<string>`count(*) FILTER (WHERE ${tenantMembers.isAdmin} AND ${nowExpired})::text`,
    newly: sql<string>`count(*) FILTER (WHERE ${nowExpired} AND NOT ${beforeExpired})::text`,
  }).from(loginCredentials)
    .innerJoin(tenantMembers, and(eq(tenantMembers.tenantId, loginCredentials.tenantId), eq(tenantMembers.userId, loginCredentials.userId)))
    .where(and(eq(loginCredentials.tenantId, tenantId), sql`${tenantMembers.disabledAt} IS NULL`));
  const members = Number(row?.members ?? 0); const admins = Number(row?.admins ?? 0);
  return { expiredMembers: members, expiredAdmins: admins, expiredTotal: members + admins, newlyExpired: Number(row?.newly ?? 0) };
}
