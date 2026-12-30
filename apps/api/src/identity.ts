import {
  BadRequestException, Body, ConflictException, ForbiddenException, Header, CanActivate, Controller, createParamDecorator, ExecutionContext, HttpCode,
  Get, Injectable, Post, Put, Req, SetMetadata, UnauthorizedException, UseGuards,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { and, eq, apiTokenHash, findLoginAccount, findPasswordReset, getMemberKind, isSystemPrincipal, loginCredentials, loginEvents, mailSendFailures, oauthClients, oauthGrants, oauthTokens, passwordResetTokens, tenantAuditEvents, tenantMembers, tenants, users, sql, TenantContext, verifyApiToken, verifyDirectoryToken, verifyLogin, verifyOAuthToken, verifyScimToken, verifySearchToken, verifySiemToken, withTenantTransaction, type DirectoryScope } from '@suzubase/db';
import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ApiTokenAction } from '@suzubase/shared-types';
import { identifier, parseInput } from './validation';

import { createSecret, lockTotp, memberScope } from './totp';
import { clientIp, isSampleGuest } from './sample';
import { IpPolicyService } from './ip-policy';
import { commitPasswordChange, passwordState, preparePassword } from './password-policy';
import { writeTenantAudit } from './tenant-audit';
import { breakGlassSourceAllowed, passwordGate, publicBase, recordBreakGlassUse, samlConfigFor } from './saml-policy';
import { WindowLimiter } from './window-limiter';
import { resolveTenantSender, smtpSender } from './mail-sender';
import { refuseSessionOnMachineHost, SecureAccessService } from './secure-access-gate';
import { PerimeterService } from './basic-gate';

const passwordInput = z.string().min(1).max(1024).refine((value) => !/[\x00\p{Surrogate}]/u.test(value));
const factorInput = z.string().trim().regex(/^(?:[0-9]{6}|[a-f0-9]{32})$/i);
const loginInput = z.strictObject({
  email: z.email().max(254).optional(),
  loginName: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/i).optional(),
  password: passwordInput,
  factor: factorInput.optional(),
}).refine(({ email, loginName }) => Boolean(email) !== Boolean(loginName));

const enrollTotpInput = z.strictObject({ password: passwordInput });
const changeTotpInput = enrollTotpInput.extend({ factor: factorInput });
const changePasswordInput = z.strictObject({ currentPassword: passwordInput, newPassword: passwordInput });
// CORE-B8 (U-02 / P-04): self-service password reset. The token is an
// sbr1_ secret (256 bits, base64url) whose sha256 hash is the only
// stored form (migration 0135), mirroring the sbi1_ local-login
// invitation family.
const passwordResetRequestInput = z.strictObject({ email: z.email().max(254) });
const passwordResetConfirmInput = z.strictObject({
  token: z.string().regex(/^sbr1_[A-Za-z0-9_-]{43}$/),
  newPassword: passwordInput,
});
export const PASSWORD_RESET_TTL_MS = 30 * 60_000;
const passwordResetLimiter = new WindowLimiter();
const PASSWORD_RESET_IP_LIMIT = 10;
const PASSWORD_RESET_EMAIL_LIMIT = 5;
const PASSWORD_RESET_CONFIRM_IP_LIMIT = 20;
const localeInput = z.strictObject({
  language: z.enum(['ja', 'zh']).nullable().optional(),
  // N4 N1-16: per-member time-format override; null clears back to
  // the platform default ('24h').
  timeFormat: z.enum(['12h', '24h']).nullable().optional(),
  displayTimeZone: z.string().max(64).nullable().optional().refine((value) => {
    if (value === undefined || value === null) return true;
    try {
      return /^[A-Za-z0-9_+/-]+$/.test(value) && Boolean(new Intl.DateTimeFormat('en', { timeZone: value }));
    } catch {
      return false;
    }
  }),
});

const localeReply = z.object({
  language: z.enum(['ja', 'zh']), systemLanguage: z.enum(['ja', 'zh']),
  timeZone: z.string(), displayTimeZone: z.string().nullable(), systemTimeZone: z.string(),
  timeFormat: z.enum(['12h', '24h']), memberTimeFormat: z.enum(['12h', '24h']).nullable(),
});
export const authHttp = { loginInput, enrollTotpInput, changeTotpInput, changePasswordInput, localeInput, localeReply, passwordResetRequestInput, passwordResetConfirmInput };

// Batch2-A X-S3: `restricted` marks a password-change-only session. The
// claim can only narrow a session; the guard additionally re-derives the
// restricted state from the database on every request.
const sessionClaims = z.object({
  tenantId: identifier, sub: identifier, sessionVersion: z.number().int(),
  restricted: z.literal('password').optional(),
  // Batch2-A W3: how the session was established. Informational only
  // (drives the controlled post-logout redirect); authorization never
  // depends on it.
  amr: z.literal('saml').optional(),
});

type SessionContext = TenantContext & { readonly sessionVersion?: number };

interface AuthenticatedRequest {
  headers: { authorization?: string } & Record<string, string | string[] | undefined>;
  ip?: string;
  params?: { appId?: string; id?: string };
  tenantContext: SessionContext;
}

const tokenAction = Symbol('API token action');
export const AllowApiToken = (action: ApiTokenAction) => SetMetadata(tokenAction, action);

// R7-J T7: OAuth credentials (sbo1_) may only enter routes explicitly
// mapped to an OAuth scope; every other route refuses them by default.
const oauthScope = Symbol('OAuth scope');
export const AllowOAuth = (scope: string) => SetMetadata(oauthScope, scope);
export type OAuthContext = TenantContext & {
  readonly credentialKind?: string; readonly oauthClientId?: string;
  readonly oauthGrantId?: string; readonly oauthTokenId?: string;
};

// B2-B seg2 (X-S5 closure ④/⑤): directory management tokens (sbd1_) may
// only enter handlers that declare the directory scope they serve; every
// other route (application routes, /tenant administration, token issuance)
// refuses them. Conversely the application token branch (sb1_) requires an
// AllowApiToken action plus an appId, which directory routes never carry,
// so an application token can never act as a directory token.
const directoryScope = Symbol('directory scope');
export const AllowDirectoryScope = (scope: DirectoryScope) => SetMetadata(directoryScope, scope);
export type DirectoryTokenContext = TenantContext & {
  readonly credentialKind?: string; readonly directoryTokenId?: string; readonly directoryScopes?: readonly string[];
};
export function isDirectoryToken(context: TenantContext): context is DirectoryTokenContext {
  return (context as DirectoryTokenContext).credentialKind === 'directory-token';
}
// B2-B seg3 (X-S6 closure ③, contract ①): SCIM is a machine entrance with
// its own credential family (sbs1_). Closed mapping in both directions:
// routes carrying ScimEndpoint accept ONLY a SCIM token (no browser
// session, no application / OAuth / directory token), and a SCIM token is
// refused on every route that does not carry the marker. Verification reads
// current DB state on every request, then the IP policy decides before any
// business logic, exactly like the other credential branches.
const scimEndpoint = Symbol('SCIM endpoint');
export const ScimEndpoint = () => SetMetadata(scimEndpoint, true);
export type ScimTokenContext = TenantContext & {
  readonly credentialKind?: string; readonly scimTokenId?: string; readonly scimConnectorId?: string;
  readonly scimConnectorName?: string; readonly requestId?: string; readonly clientRequestId?: string | null;
};
export function isScimToken(context: TenantContext): context is ScimTokenContext {
  return (context as ScimTokenContext).credentialKind === 'scim-token';
}
// B2-E X-W7: the SIEM Pull API is a machine entrance with its own
// credential family (sba1_). Closed mapping in both directions: routes
// carrying SiemPullEndpoint accept ONLY a SIEM pull token (the service
// additionally refuses session contexts), and an sba1_ token is refused
// on every route without the marker. The token's only power is the
// read-only audit Pull stream; verification reads current DB state on
// every request, then the IP policy decides before business logic.
const siemPullEndpoint = Symbol('SIEM pull endpoint');
export const SiemPullEndpoint = () => SetMetadata(siemPullEndpoint, true);
export type SiemTokenContext = TenantContext & {
  readonly credentialKind?: string; readonly siemTokenId?: string;
};
export function isSiemToken(context: TenantContext): context is SiemTokenContext {
  return (context as SiemTokenContext).credentialKind === 'siem-token';
}

// B2-G N2-F1 (plan C): the tenant global-search read has its own
// credential family (sbg1_). Closed mapping in both directions: routes
// carrying SearchTokenEndpoint accept ONLY a search token, and an sbg1_
// token is refused on every route without the marker. The token's only
// power is GET /search/global; verification reads current DB state on
// every request, then the IP policy decides before business logic, and
// GlobalSearchService re-derives visibility from the issuing member's
// current ACL (the token confers no standing privilege of its own).
const searchTokenEndpoint = Symbol('Search token endpoint');
export const SearchTokenEndpoint = () => SetMetadata(searchTokenEndpoint, true);
export type SearchTokenContext = TenantContext & {
  readonly credentialKind?: string; readonly searchTokenId?: string;
};
export function isSearchToken(context: TenantContext): context is SearchTokenContext {
  return (context as SearchTokenContext).credentialKind === 'search-token';
}
const SCIM_TOKEN = /^sbs1_[A-Za-z0-9_-]{43}$/;

// Official User API authentication methods (U-06): API token > password
// (X-Cybozu-Authorization) > session. SuzuBase serves the token and session
// forms; the historical password header is deliberately not replicated
// (frozen X-S5 closure ⑤) and is refused explicitly when it is the only
// credential, instead of being silently ignored.
export const PASSWORD_AUTH_HEADER = 'x-cybozu-authorization';

// R7 sub-gate B: guest sessions are default-deny at the capability layer.
// Only handlers (or controllers) carrying this marker are reachable by a
// guest principal; everything else is refused before business logic runs.
const guestAccess = Symbol('guest access');
export const GuestAccessible = () => SetMetadata(guestAccess, true);

// G1-08/M1 fix (2026-12-16): a second marker family for surfaces that
// exist ONLY for the public sample guest (today: the sample app-list
// browse). The sample guest may use both marker families; a real space
// guest is refused on a sample-only surface before business logic runs
// (R7 SG-B: real guests never enumerate tenant surfaces -- they reach
// granted apps through the space guest surface). Members are
// unaffected by either marker.
const sampleGuestAccess = Symbol('sample guest access');
export const SampleGuestAccessible = () => SetMetadata(sampleGuestAccess, true);

// Batch2-A X-S3 (contract ①: one authentication stack). A session in the
// restricted password state (expired password or must-change marker) is
// refused by SessionGuard on every handler EXCEPT those carrying this
// marker: password change and the TOTP endpoints. Logout is client-side
// (token discard) and needs no server route. Handler-level only.
const restrictedAccess = Symbol('restricted password session');
export const AllowRestrictedSession = () => SetMetadata(restrictedAccess, true);
export const PASSWORD_CHANGE_REQUIRED = 'password_change_required';

@ApiTags('session')
@Controller('auth')
export class SessionController {
  constructor(
    private readonly sessions: JwtService,
    private readonly ipPolicy: IpPolicyService,
    private readonly secureAccess: SecureAccessService,
    private readonly perimeter: PerimeterService,
  ) {}

  @Post('login')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  async login(@Body() body: unknown, @Req() request: { ip?: string; headers: Record<string, string | string[] | undefined> }) {
    // Batch2-A X-S1: no browser session is ever issued on the machine
    // ingress hostname (refused before any credential is looked at).
    refuseSessionOnMachineHost(request);
    const { email, loginName, password, factor } = parseInput(loginInput, body);
    const loginId = (email ?? loginName!).toLowerCase();
    const identity = await verifyLogin(loginId, password);
    // SGA-CODE-04: a principal_type='system' identity is rejected
    // explicitly here, not merely by the absence of credentials.
    if (identity && await isSystemPrincipal(identity.tenantId, identity.userId)) {
      await this.recordLogin(request, loginId, false).catch(() => undefined);
      throw new UnauthorizedException('Invalid credentials');
    }
    const loginIp = clientIp(request);
    if (!identity) {
      await this.recordLogin(request, loginId, false).catch(() => undefined);
      await this.breakGlassCredentialFailure(loginId, loginIp).catch(() => undefined);
      throw new UnauthorizedException('Invalid credentials');
    }
    // Batch2-A X-S2 BASIC perimeter gate: outside the trusted CIDRs the
    // tenant's shared access password must accompany the login (the
    // browser resends the Basic credential it was challenged for on page
    // load). Checked before the membership / SAML / TOTP steps, so no later
    // answer ("second factor required") is reachable without it. The
    // refusal is indistinguishable from a credential failure (R7 / X-S1
    // precedent: no password or account oracle) and audited with the real
    // reason. When X-S1 admission itself fails, no Basic verdict is taken
    // here: the X-S1 step below refuses with its own audit (the two gates
    // never stand in for each other).
    const perimeter = await this.perimeter.check(identity.tenantId, request, identity.userId);
    if (!perimeter.ok && perimeter.kind === 'basic') {
      await this.recordLogin(request, loginId, false, identity).catch(() => undefined);
      await withTenantTransaction(identity, (tx) => writeTenantAudit(tx, identity, 'auth.basic_gate_denied', 'user',
        identity.userId, { ip: loginIp, method: 'password', reason: perimeter.reason })).catch(() => undefined);
      throw new UnauthorizedException('Invalid credentials');
    }
    // CORE-B8 (B2A-P3-1): the X-S1 admission verdict that perimeter.check
    // already computed is APPLIED here, before the membership / SAML /
    // TOTP transaction below. Previously the refusal was deferred to the
    // SecureAccess step after that transaction, so a caller who had not
    // passed admission could still probe the second factor: a correct
    // password for a TOTP-enrolled administrator answered
    // { secondFactorRequired: true } and a presented factor was verified
    // (401 only when wrong), leaking password and TOTP validity from
    // outside the gate. The refusal here is the same indistinguishable
    // 401, the same login-history failure and the same
    // auth.secure_access_denied audit the late step produced; a
    // break-glass account keeps its failed-use record (with the admission
    // reason) so an unadmitted emergency-account attempt is still
    // notified. The late admission re-check below stays as defense in
    // depth (admission state could change mid-login); it can no longer
    // be reached by an unadmitted caller who has not passed this point.
    if (!perimeter.ok && perimeter.kind === 'secure_access') {
      await this.recordLogin(request, loginId, false, identity).catch(() => undefined);
      await withTenantTransaction(identity, async (tx) => {
        const [member] = await tx.select({ breakGlass: tenantMembers.breakGlass }).from(tenantMembers)
          .where(memberScope(identity));
        if (member?.breakGlass) {
          await recordBreakGlassUse(tx, identity, 'failed', { ip: loginIp, reason: 'secure_access_denied' });
        }
        await writeTenantAudit(tx, identity, 'auth.secure_access_denied', 'user',
          identity.userId, { ip: loginIp, method: 'password', code: perimeter.admission.code, reason: perimeter.admission.reason });
      }).catch(() => undefined);
      throw new UnauthorizedException('Invalid credentials');
    }
    const result = await withTenantTransaction(identity, async (tx) => {
      const [member] = await tx.select().from(tenantMembers).where(memberScope(identity)).for('update');
      if (!member || member.disabledAt || member.sessionVersion !== identity.sessionVersion) return 'invalid';
      // Batch2-A W3: enforce_saml_only refuses ordinary users and ordinary
      // administrators; the break-glass emergency administrator instead
      // must come from an allowed source network AND pass local TOTP. Every
      // break-glass failure is audited (high priority) and notified here,
      // in this committed transaction.
      const config = await samlConfigFor(tx, identity.tenantId);
      const gate = passwordGate(config, member);
      if (gate === 'saml_enforced') {
        await writeTenantAudit(tx, identity, 'auth.password_login_refused', 'user', identity.userId,
          { reason: 'saml_enforced', ip: loginIp });
        return 'invalid';
      }
      if (gate === 'break_glass') {
        const refuse = async (reason: string) => {
          await recordBreakGlassUse(tx, identity, 'failed', { ip: loginIp, reason });
          return 'invalid' as const;
        };
        if (!breakGlassSourceAllowed(config, loginIp)) return refuse('source_ip');
        const totp = await lockTotp(tx, identity);
        if (!totp?.enabled) return refuse('totp_not_enrolled');
        if (!factor) return 'challenge';
        return await totp.verify(factor) ? 'break_glass' : refuse('factor');
      }
      if (!member.isAdmin) return 'ok';
      const totp = await lockTotp(tx, identity);
      if (!totp?.enabled) return 'ok';
      if (!factor) return 'challenge';
      return await totp.verify(factor) ? 'ok' : 'invalid';
    });
    if (result === 'invalid') {
      await this.recordLogin(request, loginId, false, identity).catch(() => undefined);
      throw new UnauthorizedException('Invalid credentials or verification code');
    }
    if (result === 'challenge') return { secondFactorRequired: true };
    // R7 sub-gate A: IP restriction is evaluated only after credentials,
    // membership and TOTP have all passed, before any session is signed.
    // The refusal is indistinguishable from a credential failure, and is
    // recorded both in the login history (failure) and the tenant audit
    // trail (auth.ip_restricted, with the client IP).
    if (!await this.ipPolicy.decide(identity.tenantId, loginIp)) {
      if (result === 'break_glass') {
        await withTenantTransaction(identity, (tx) => recordBreakGlassUse(tx, identity, 'failed',
          { ip: loginIp, reason: 'ip_restricted' })).catch(() => undefined);
      }
      await this.recordLogin(request, loginId, false, identity).catch(() => undefined);
      await withTenantTransaction(identity, async (tx) => {
        await tx.insert(tenantAuditEvents).values({
          tenantId: identity.tenantId, actorId: identity.userId, action: 'auth.ip_restricted',
          targetType: 'tenant', targetId: identity.tenantId, detail: { ip: loginIp, reason: 'ip_restricted' },
        });
      }).catch(() => undefined);
      throw new UnauthorizedException('Invalid credentials');
    }
    // Batch2-A X-S1 Secure Access: password login is a human path. After
    // credentials / TOTP / IP policy, the tenant's admission gate must pass
    // (trusted IP, or a valid device certificate OF THIS USER). Like the
    // IP restriction above, the refusal is indistinguishable from a
    // credential failure (no password oracle outside the gate) and is
    // audited with the real reason. CORE-B8 (B2A-P3-1): the verdict is
    // primarily applied BEFORE the TOTP transaction (see the perimeter
    // step above); this late call remains as a re-check in case admission
    // state changed while the login was in flight.
    const admission = await this.secureAccess.admit(identity.tenantId, request, identity.userId);
    if (!admission.allowed) {
      await this.recordLogin(request, loginId, false, identity).catch(() => undefined);
      await withTenantTransaction(identity, (tx) => writeTenantAudit(tx, identity, 'auth.secure_access_denied', 'user',
        identity.userId, { ip: loginIp, method: 'password', code: admission.code, reason: admission.reason })).catch(() => undefined);
      throw new UnauthorizedException('Invalid credentials');
    }
    await this.recordLogin(request, loginId, true, identity).catch(() => undefined);
    // Batch2-A W3: a successful break-glass use is audited and notified
    // before the session is handed out; if that record cannot be written
    // the login fails (no unrecorded emergency access).
    if (result === 'break_glass') {
      await withTenantTransaction(identity, (tx) => recordBreakGlassUse(tx, identity, 'succeeded', { ip: loginIp }));
    }
    // Batch2-A X-S3: an expired password or a must-change marker yields a
    // restricted session only (password change / TOTP); no session that
    // can reach business APIs is signed before the password is changed.
    const state = await withTenantTransaction(identity, async (tx) => {
      const current = await passwordState(tx, identity);
      if (current.restricted) {
        await writeTenantAudit(tx, identity, 'auth.password_change_required', 'user', identity.userId,
          { reason: current.reason });
      }
      return current;
    });
    if (state.restricted) {
      return {
        accessToken: await this.sessions.signAsync(
          { tenantId: identity.tenantId, sessionVersion: identity.sessionVersion, restricted: 'password' },
          { subject: identity.userId }),
        expiresIn: 3600, passwordChangeRequired: true as const, reason: state.reason,
      };
    }
    return {
      accessToken: await this.sessions.signAsync({ tenantId: identity.tenantId, sessionVersion: identity.sessionVersion }, { subject: identity.userId }),
      expiresIn: 3600,
    };
  }

  // CORE-B8 (U-02 / P-04): self-service password reset, request arm.
  // The response is IDENTICAL whether the address is unknown, belongs
  // to a disabled member, belongs to a SAML-only or break-glass
  // account, or actually produced a token (anti-enumeration, the same
  // discipline as the login refusals above). Only a local-password
  // member in good standing (passwordGate === 'allow') gets a token;
  // SAML-enforced members have no local password to reset and the
  // break-glass account's recovery stays an administrator action.
  // Issuance supersedes every still-pending token of the member, so at
  // most one live link exists. The audit event is written only when a
  // token is actually issued (it names the account; the response never
  // does). Rate limits are per client IP and per submitted address;
  // hitting one silently degrades to the same generic response.
  @Post('password-reset/request')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  async requestPasswordReset(@Body() body: unknown, @Req() request: { ip?: string; headers: Record<string, string | string[] | undefined> }) {
    refuseSessionOnMachineHost(request);
    const { email } = parseInput(passwordResetRequestInput, body);
    const address = email.toLowerCase();
    const ip = clientIp(request);
    const ipKey = `pwreset-req-ip:${ip}`;
    const emailKey = `pwreset-req-email:${address}`;
    if (passwordResetLimiter.blocked(ipKey, PASSWORD_RESET_IP_LIMIT)
      || passwordResetLimiter.blocked(emailKey, PASSWORD_RESET_EMAIL_LIMIT)) {
      return { accepted: true as const };
    }
    passwordResetLimiter.exceeded(ipKey, PASSWORD_RESET_IP_LIMIT);
    passwordResetLimiter.exceeded(emailKey, PASSWORD_RESET_EMAIL_LIMIT);
    const account = await findLoginAccount(address);
    if (account) {
      const issued = await withTenantTransaction(account, async (tx) => {
        const [member] = await tx.select().from(tenantMembers).where(memberScope(account)).for('update');
        if (!member || member.disabledAt || member.status !== 'active') return undefined;
        const config = await samlConfigFor(tx, account.tenantId);
        if (passwordGate(config, member) !== 'allow') return undefined;
        const [user] = await tx.select({ email: users.email }).from(users)
          .where(and(eq(users.tenantId, account.tenantId), eq(users.id, account.userId)));
        if (!user) return undefined;
        await tx.update(passwordResetTokens).set({ status: 'superseded' }).where(and(
          eq(passwordResetTokens.tenantId, account.tenantId), eq(passwordResetTokens.userId, account.userId),
          eq(passwordResetTokens.status, 'pending')));
        const token = 'sbr1_' + randomBytes(32).toString('base64url');
        const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MS).toISOString();
        const [row] = await tx.insert(passwordResetTokens).values({
          tenantId: account.tenantId, userId: account.userId,
          tokenHash: apiTokenHash(token), expiresAt,
        }).returning({ id: passwordResetTokens.id });
        await writeTenantAudit(tx, account, 'auth.password.reset_requested', 'user', account.userId,
          { ip, tokenId: row.id, expiresAt });
        return { token, tokenId: row.id, recipient: user.email, base: publicBase(config) };
      }).catch(() => undefined);
      // CORE-B8 B8-F1: the mail is sent OFF the response path. Awaiting
      // it here would put the SMTP round trip (100-700ms in practice)
      // on this response only when a token was actually issued,
      // making known and unknown addresses distinguishable by timing
      // even though the response bodies are identical. The send still
      // records failures in mail_send_failures (inside
      // sendPasswordResetMail); an in-flight send lost to a process
      // restart simply lets the token expire unused, and the member
      // can request a fresh link.
      if (issued) void this.sendPasswordResetMail(account, issued, ip).catch(() => undefined);
    }
    return { accepted: true as const };
  }

  // The reset mail goes through the tenant's own sender resolution
  // (tenant SMTP when configured, platform relay otherwise) exactly
  // like notification mail. No configured sender or no public base URL
  // means no mail can be formed; the token then simply expires unused
  // (the requester cannot tell, by design). A send FAILURE is recorded
  // in the tenant's mail failure history with a null notification id,
  // the same shape as the mail-settings test send. The caller never
  // awaits this (B8-F1, timing anti-enumeration); every failure mode
  // inside is caught and recorded or swallowed, so the returned
  // promise does not reject in practice.
  private async sendPasswordResetMail(account: TenantContext,
    issued: { token: string; tokenId: string; recipient: string; base: string | undefined }, ip: string) {
    if (!issued.base) return;
    const sender = await resolveTenantSender(account, smtpSender()).catch(() => undefined);
    if (!sender) return;
    const link = `${issued.base}/#reset-password=${issued.token}`;
    try {
      await sender(issued.recipient, issued.tokenId, {
        subject: 'SuzuBase パスワード再設定 / Password reset',
        text: [
          'SuzuBase のパスワード再設定を受け付けました。',
          '下記のリンクから30分以内に新しいパスワードを設定してください。',
          link,
          'このメールに心当たりがない場合は、リンクを開かずに破棄してください。パスワードは変更されません。',
          '',
          'A password reset was requested for your SuzuBase account.',
          'Set a new password within 30 minutes using the link above.',
          'If you did not request this, ignore this email; your password will not change.',
        ].join('\n'),
      });
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      await withTenantTransaction(account, async (tx) => {
        await tx.insert(mailSendFailures).values({
          tenantId: account.tenantId, notificationId: null,
          recipient: issued.recipient, server: sender.server, error: message,
        });
      }).catch(() => undefined);
    }
  }

  // CORE-B8 (U-02 / P-04): self-service password reset, confirm arm.
  // Every failure -- unknown, superseded, used or expired token,
  // disabled member, vanished credential -- is the same 401 (no token
  // oracle). The token row is re-read under a row lock inside the
  // tenant transaction, so a token can be consumed exactly once even
  // under concurrent submits. The new password goes through the
  // tenant's role policy (preparePassword) and is committed as a
  // self-set credential (mustChange = false, the member chose it --
  // the same rule as invitation acceptance); a policy rejection rolls
  // the transaction back and leaves the token pending so the member
  // can retry with a compliant password. Consuming the token bumps
  // sessionVersion, invalidating every existing session exactly like
  // an administrator reset or a signed-in password change, and
  // supersedes any other pending token of the member.
  @Post('password-reset/confirm')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  async confirmPasswordReset(@Body() body: unknown, @Req() request: { ip?: string; headers: Record<string, string | string[] | undefined> }) {
    refuseSessionOnMachineHost(request);
    const { token, newPassword } = parseInput(passwordResetConfirmInput, body);
    const ip = clientIp(request);
    const ipKey = `pwreset-confirm-ip:${ip}`;
    const refuse = () => new UnauthorizedException('Invalid or expired token');
    if (passwordResetLimiter.blocked(ipKey, PASSWORD_RESET_CONFIRM_IP_LIMIT)) throw refuse();
    const found = await findPasswordReset(apiTokenHash(token));
    if (!found || found.status !== 'pending' || Date.parse(found.expiresAt) <= Date.now()) {
      // A live-but-expired token is marked expired on encounter, so the
      // status column tells the truth instead of leaving it pending
      // forever; the refusal is identical either way.
      if (found && found.status === 'pending' && Date.parse(found.expiresAt) <= Date.now()) {
        const stale: TenantContext = { tenantId: found.tenantId, userId: found.userId };
        await withTenantTransaction(stale, async (tx) => {
          await tx.update(passwordResetTokens).set({ status: 'expired' }).where(and(
            eq(passwordResetTokens.tenantId, found.tenantId), eq(passwordResetTokens.id, found.id),
            eq(passwordResetTokens.status, 'pending')));
        }).catch(() => undefined);
      }
      passwordResetLimiter.exceeded(ipKey, PASSWORD_RESET_CONFIRM_IP_LIMIT);
      throw refuse();
    }
    const account: TenantContext = { tenantId: found.tenantId, userId: found.userId };
    const consumed = await withTenantTransaction(account, async (tx) => {
      const [row] = await tx.select().from(passwordResetTokens).where(and(
        eq(passwordResetTokens.tenantId, found.tenantId), eq(passwordResetTokens.id, found.id))).for('update');
      if (!row || row.status !== 'pending' || Date.parse(row.expiresAt) <= Date.now()) return undefined;
      const scope = memberScope(account);
      const [member] = await tx.select().from(tenantMembers).where(scope).for('update');
      if (!member || member.disabledAt || member.status !== 'active') return undefined;
      const [settings] = await tx.select().from(tenants).where(eq(tenants.id, account.tenantId));
      const [user] = await tx.select({ loginName: users.loginName, email: users.email }).from(users)
        .where(and(eq(users.tenantId, account.tenantId), eq(users.id, account.userId)));
      if (!settings || !user) return undefined;
      const target = { tenantId: account.tenantId, userId: account.userId, isAdmin: member.isAdmin };
      const passwordHash = await preparePassword(tx, settings,
        { ...target, loginName: user.loginName, email: user.email }, newPassword);
      const updated = await tx.update(loginCredentials).set({ passwordHash }).where(and(
        eq(loginCredentials.tenantId, account.tenantId), eq(loginCredentials.userId, account.userId)));
      if (!updated.rowCount) return undefined;
      await commitPasswordChange(tx, settings, target, false);
      await tx.update(tenantMembers).set({ sessionVersion: sql`${tenantMembers.sessionVersion} + 1` }).where(scope);
      await tx.update(passwordResetTokens).set({ status: 'used', usedAt: new Date().toISOString() })
        .where(and(eq(passwordResetTokens.tenantId, found.tenantId), eq(passwordResetTokens.id, found.id)));
      await tx.update(passwordResetTokens).set({ status: 'superseded' }).where(and(
        eq(passwordResetTokens.tenantId, account.tenantId), eq(passwordResetTokens.userId, account.userId),
        eq(passwordResetTokens.status, 'pending')));
      await writeTenantAudit(tx, account, 'auth.password.reset_completed', 'user', account.userId, { ip });
      return true;
    });
    if (!consumed) {
      passwordResetLimiter.exceeded(ipKey, PASSWORD_RESET_CONFIRM_IP_LIMIT);
      throw refuse();
    }
    return { reset: true as const };
  }

  // Batch2-A W3: a wrong password for a break-glass account is a use of
  // that account too (high-priority audit + security-contact notice).
  private async breakGlassCredentialFailure(loginId: string, ip: string) {
    const account = await findLoginAccount(loginId);
    if (!account) return;
    await withTenantTransaction(account, async (tx) => {
      const [member] = await tx.select({ breakGlass: tenantMembers.breakGlass }).from(tenantMembers)
        .where(memberScope(account));
      if (member?.breakGlass) await recordBreakGlassUse(tx, account, 'failed', { ip, reason: 'credentials' });
    });
  }

  // T5 login history. Best-effort by design: a logging failure must never
  // break authentication itself. Unknown accounts record nothing (no
  // tenant to attribute the event to, and no enumeration oracle).
  private async recordLogin(request: { ip?: string; headers: Record<string, string | string[] | undefined> },
    loginId: string, success: boolean, known?: TenantContext) {
    const account = known ?? await findLoginAccount(loginId);
    if (!account) return;
    const userAgent = request.headers['user-agent'];
    await withTenantTransaction(account, async (tx) => {
      await tx.insert(loginEvents).values({
        tenantId: account.tenantId, userId: account.userId, loginName: loginId, success,
        ip: clientIp(request), userAgent: typeof userAgent === 'string' ? userAgent.slice(0, 500) : null,
      });
    });
  }
}

@Injectable()
export class SessionGuard implements CanActivate {
  constructor(
    private readonly sessions: JwtService,
    private readonly ipPolicy: IpPolicyService,
    private readonly secureAccess: SecureAccessService,
  ) {}

  async canActivate(executionContext: ExecutionContext) {
    const request = executionContext.switchToHttp().getRequest<AuthenticatedRequest>();
    const match = /^Bearer (\S+)$/i.exec(request.headers.authorization ?? '');
    const scimRoute: boolean = Reflect.getMetadata(scimEndpoint, executionContext.getHandler())
      ?? Reflect.getMetadata(scimEndpoint, executionContext.getClass()) ?? false;
    if (scimRoute) {
      if (!match || !SCIM_TOKEN.test(match[1])) throw new UnauthorizedException('A SCIM token is required');
      const token = await verifyScimToken(match[1]);
      if (!token) throw new UnauthorizedException('Invalid SCIM token');
      const scimContext: TenantContext = { tenantId: token.tenantId, userId: token.userId };
      const clientRequest = request.headers['client-request-id'] ?? request.headers['x-request-id'];
      Object.defineProperty(scimContext, 'credentialKind', { value: 'scim-token' });
      Object.defineProperty(scimContext, 'scimTokenId', { value: token.tokenId });
      Object.defineProperty(scimContext, 'scimConnectorId', { value: token.connectorId });
      Object.defineProperty(scimContext, 'scimConnectorName', { value: token.connectorName });
      Object.defineProperty(scimContext, 'requestId', { value: randomUUID() });
      Object.defineProperty(scimContext, 'clientRequestId', {
        value: typeof clientRequest === 'string' && /^[\x21-\x7e]{1,128}$/.test(clientRequest) ? clientRequest : null,
      });
      request.tenantContext = Object.freeze(scimContext);
      if (!await this.ipPolicy.decide(token.tenantId, clientIp(request))) {
        throw new ForbiddenException('Access denied');
      }
      return true;
    }
    if (match && SCIM_TOKEN.test(match[1])) throw new UnauthorizedException('无权限');
    if (match && /^sba1_[A-Za-z0-9_-]{43}$/.test(match[1])) {
      const siemRoute: boolean = Reflect.getMetadata(siemPullEndpoint, executionContext.getHandler())
        ?? Reflect.getMetadata(siemPullEndpoint, executionContext.getClass()) ?? false;
      if (!siemRoute) throw new UnauthorizedException('无权限');
      const token = await verifySiemToken(match[1]);
      if (!token) throw new UnauthorizedException('Invalid SIEM pull token');
      const siemContext: TenantContext = { tenantId: token.tenantId, userId: token.userId };
      Object.defineProperty(siemContext, 'credentialKind', { value: 'siem-token' });
      Object.defineProperty(siemContext, 'siemTokenId', { value: token.tokenId });
      request.tenantContext = Object.freeze(siemContext);
      if (!await this.ipPolicy.decide(token.tenantId, clientIp(request))) {
        throw new ForbiddenException('Access denied');
      }
      return true;
    }
    if (match && /^sbg1_[A-Za-z0-9_-]{43}$/.test(match[1])) {
      const searchRoute: boolean = Reflect.getMetadata(searchTokenEndpoint, executionContext.getHandler())
        ?? Reflect.getMetadata(searchTokenEndpoint, executionContext.getClass()) ?? false;
      if (!searchRoute) throw new UnauthorizedException('无权限');
      const token = await verifySearchToken(match[1]);
      if (!token) throw new UnauthorizedException('Invalid search token');
      const searchContext: TenantContext = { tenantId: token.tenantId, userId: token.userId };
      Object.defineProperty(searchContext, 'credentialKind', { value: 'search-token' });
      Object.defineProperty(searchContext, 'searchTokenId', { value: token.tokenId });
      request.tenantContext = Object.freeze(searchContext);
      if (!await this.ipPolicy.decide(token.tenantId, clientIp(request))) {
        throw new ForbiddenException('Access denied');
      }
      return true;
    }
    if (!match) {
      if (request.headers[PASSWORD_AUTH_HEADER] !== undefined) {
        throw new UnauthorizedException({ code: 'password_auth_not_supported',
          message: 'Password authentication (X-Cybozu-Authorization) is not supported; use a directory API token (Authorization: Bearer sbd1_...)' });
      }
      throw new UnauthorizedException();
    }
    if (/^sbd1_[A-Za-z0-9_-]{43}$/.test(match[1])) {
      // B2-B seg2: closed route mapping, current DB state on every request
      // (the definer function requires a live token of an active human
      // tenant administrator), IP policy deny-before-business.
      const requiredScope: DirectoryScope | undefined = Reflect.getMetadata(directoryScope, executionContext.getHandler());
      if (!requiredScope) throw new UnauthorizedException('无权限');
      const token = await verifyDirectoryToken(match[1]);
      if (!token) throw new UnauthorizedException('无权限');
      if (!token.scopes.includes(requiredScope)) {
        throw new ForbiddenException({ code: 'directory_scope_required', scope: requiredScope, message: 'The directory token lacks the required scope' });
      }
      const directoryContext: TenantContext = { tenantId: token.tenantId, userId: token.userId };
      Object.defineProperty(directoryContext, 'credentialKind', { value: 'directory-token' });
      Object.defineProperty(directoryContext, 'directoryTokenId', { value: token.tokenId });
      Object.defineProperty(directoryContext, 'directoryScopes', { value: Object.freeze([...token.scopes]) });
      request.tenantContext = Object.freeze(directoryContext);
      if (!await this.ipPolicy.decide(token.tenantId, clientIp(request))) {
        throw new ForbiddenException('Access denied');
      }
      return true;
    }
    if (/^sbo1_[A-Za-z0-9_-]{43}$/.test(match[1])) {
      // R7-J T7: OAuth access tokens. Closed route mapping: the handler
      // must declare the exact OAuth scope it serves, and the route must
      // be application-scoped. Every check below reads current database
      // state (no cached authorization conclusions).
      const requiredScope: string | undefined = Reflect.getMetadata(oauthScope, executionContext.getHandler());
      const appId = request.params?.appId;
      if (!requiredScope || !appId) throw new UnauthorizedException('无权限');
      const verified = await verifyOAuthToken(match[1]);
      if (!verified || verified.kind !== 'access') throw new UnauthorizedException('无权限');
      const base: TenantContext = { tenantId: verified.tenantId, userId: verified.userId };
      const verdict = await withTenantTransaction(base, async (tx) => {
        const [token] = await tx.select().from(oauthTokens)
          .where(and(eq(oauthTokens.tenantId, base.tenantId), eq(oauthTokens.id, verified.tokenId)));
        if (!token || token.revokedAt || token.consumedAt || new Date(token.expiresAt).getTime() <= Date.now()) return null;
        const [grant] = await tx.select().from(oauthGrants)
          .where(and(eq(oauthGrants.tenantId, base.tenantId), eq(oauthGrants.id, verified.grantId)));
        if (!grant || grant.status !== 'active') return null;
        const [client] = await tx.select().from(oauthClients)
          .where(and(eq(oauthClients.tenantId, base.tenantId), eq(oauthClients.id, verified.clientRowId)));
        if (!client || !client.enabled) return null;
        const [member] = await tx.select().from(tenantMembers)
          .where(and(eq(tenantMembers.tenantId, base.tenantId), eq(tenantMembers.userId, base.userId)));
        if (!member || member.disabledAt !== null || member.memberKind !== 'member') return null;
        if (member.sessionVersion !== grant.sessionVersionAtIssue) {
          // The session version moved since consent: the whole grant
          // dies here, not just this request (frozen spec T7-06).
          await tx.update(oauthGrants).set({ status: 'revoked', revokedAt: new Date().toISOString() })
            .where(and(eq(oauthGrants.tenantId, base.tenantId), eq(oauthGrants.id, grant.id)));
          return null;
        }
        if (!token.scopes.includes(requiredScope) || !client.allowedScopes.includes(requiredScope)) return null;
        if (!token.appIds.includes(appId.toLowerCase())) return null;
        return { grantId: grant.id, clientId: client.clientId };
      });
      if (!verdict) throw new UnauthorizedException('无权限');
      const oauthContext: TenantContext = { tenantId: verified.tenantId, userId: verified.userId };
      Object.defineProperty(oauthContext, 'credentialKind', { value: 'oauth' });
      Object.defineProperty(oauthContext, 'oauthClientId', { value: verdict.clientId });
      Object.defineProperty(oauthContext, 'oauthGrantId', { value: verdict.grantId });
      Object.defineProperty(oauthContext, 'oauthTokenId', { value: verified.tokenId });
      request.tenantContext = Object.freeze(oauthContext);
      // Sub-gate A IP policy covers OAuth resource requests identically.
      if (!await this.ipPolicy.decide(base.tenantId, clientIp(request))) {
        throw new ForbiddenException('Access denied');
      }
      return true;
    }
    if (/^sb1_[A-Za-z0-9_-]{43}$/.test(match[1])) {
      const action: ApiTokenAction | undefined = Reflect.getMetadata(tokenAction, executionContext.getHandler());
      const appId = request.params?.appId ?? request.params?.id;
      if (!action || !appId) throw new UnauthorizedException('无权限');
      const token = await verifyApiToken(match[1]);
      if (!token || token.appId !== appId.toLowerCase() || !token.actions.includes(action)) {
        throw new UnauthorizedException('无权限');
      }
      // SGA-CODE-04: explicit system-principal rejection on the sb1_ path.
      if (await isSystemPrincipal(token.tenantId, token.userId)) {
        throw new UnauthorizedException('无权限');
      }
      // R7 sub-gate B: a guest identity never executes through an API token
      // (guests cannot mint tokens, and a pre-existing token must not become
      // a guest capability channel).
      if (await getMemberKind(token.tenantId, token.userId) === 'guest') {
        throw new UnauthorizedException('无权限');
      }
      // T6: token executions stay attributable to the concrete token (its
      // issuer remains the acting user for the full authorization chain).
      const tokenContext: TenantContext = { tenantId: token.tenantId, userId: token.userId };
      Object.defineProperty(tokenContext, 'tokenId', { value: token.tokenId });
      request.tenantContext = Object.freeze(tokenContext);
      // R7 sub-gate A: deny-before-business for API-token requests too.
      if (!await this.ipPolicy.decide(token.tenantId, clientIp(request))) {
        throw new ForbiddenException('Access denied');
      }
      return true;
    }
    // Batch2-A X-S1: a browser session (session JWT) is never accepted on
    // the machine ingress hostname, whatever route it targets. API tokens
    // and OAuth access tokens above are machine credentials and are not
    // affected.
    refuseSessionOnMachineHost(request);
    let passwordRestricted = false;
    try {
      const claims = sessionClaims.parse(await this.sessions.verifyAsync(match[1]));
      const identity = { tenantId: claims.tenantId, userId: claims.sub };
      const active = await withTenantTransaction(identity, async (tx) => {
        const [member] = await tx.select().from(tenantMembers).where(and(
          eq(tenantMembers.tenantId, identity.tenantId), eq(tenantMembers.userId, identity.userId),
        ));
        if (!member || member.disabledAt !== null || member.sessionVersion !== claims.sessionVersion) return null;
        // SGA-CODE-04: even an erroneously created membership must not
        // let a system principal use a session token.
        const [principal] = await tx.select({ principalType: users.principalType }).from(users).where(and(
          eq(users.tenantId, identity.tenantId), eq(users.id, identity.userId),
        ));
        if (principal?.principalType === 'system') return null;
        return { kind: member.memberKind, password: await passwordState(tx, identity) };
      });
      if (active === null) throw new UnauthorizedException();
      passwordRestricted = claims.restricted === 'password' || active.password.restricted;
      // R7 sub-gate B: identity kind is resolved from the DB on every
      // request (priority: system rejected above -> sample guest -> guest
      // -> member). JWT claims never carry or override it.
      const kind = await isSampleGuest(identity) ? 'sample-guest'
        : active.kind === 'guest' ? 'guest' : 'member';
      const tagged = Object.defineProperty(identity, 'sessionVersion', { value: claims.sessionVersion });
      Object.defineProperty(tagged, 'principalKind', { value: kind });
      Object.defineProperty(tagged, 'passwordRestricted', { value: passwordRestricted });
      Object.defineProperty(tagged, 'authMethod', { value: claims.amr === 'saml' ? 'saml' : 'password' });
      request.tenantContext = Object.freeze(tagged);
    } catch {
      throw new UnauthorizedException('Invalid session');
    }
    // R7 sub-gate A: deny-before-business, after the tenant context is
    // fixed and before the handler runs. Generic 403: the allowlist is
    // never echoed to the caller.
    if (!await this.ipPolicy.decide(request.tenantContext.tenantId, clientIp(request))) {
      throw new ForbiddenException('Access denied');
    }
    // Batch2-A X-S1 Secure Access: every session-authenticated request is a
    // human path (browser API, OAuth authorize, admin UI) and must pass the
    // tenant's admission gate -- trusted IP, or a device certificate that
    // belongs to THIS principal (another user's certificate: 403
    // certificate_principal_mismatch). Fail-closed on any check error.
    await this.secureAccess.enforce(request.tenantContext.tenantId, request, request.tenantContext.userId);
    // Batch2-A X-S3: restricted password sessions reach only handlers
    // explicitly marked AllowRestrictedSession (password change, TOTP).
    if (passwordRestricted && !Reflect.getMetadata(restrictedAccess, executionContext.getHandler())) {
      throw new ForbiddenException({ code: PASSWORD_CHANGE_REQUIRED, message: 'Password change required' });
    }
    // R7 sub-gate B: guest capability default-deny. Only handlers or
    // controllers explicitly marked GuestAccessible may serve a guest;
    // any new route therefore starts out denied for guests.
    // Guest-auth fix (2026-12-15): the public sample guest is covered by
    // the same default-deny. Its member row stays member_kind='member'
    // by design (the authorization layer's guest boundary keys on that
    // column, and the sample model fences the guest with user-subject
    // ACL grants plus SamplePolicy instead), so without this line the
    // sample identity silently bypassed the deny and could reach
    // member write routes (space creation, topic posts). SamplePolicy
    // keeps applying its finer restrictions inside the marked handlers.
    if (request.tenantContext.principalKind === 'guest'
      || request.tenantContext.principalKind === 'sample-guest') {
      const marked = Reflect.getMetadata(guestAccess, executionContext.getHandler())
        ?? Reflect.getMetadata(guestAccess, executionContext.getClass());
      const sampleMarked = Reflect.getMetadata(sampleGuestAccess, executionContext.getHandler())
        ?? Reflect.getMetadata(sampleGuestAccess, executionContext.getClass());
      if (!marked && !sampleMarked) throw new ForbiddenException('无权限');
      // G1-08/M1: a surface marked only SampleGuestAccessible stays
      // closed to real guests; the sample guest may use both families.
      if (request.tenantContext.principalKind === 'guest' && !marked) {
        throw new ForbiddenException('无权限');
      }
    }
    return true;
  }
}

export const AuthenticatedTenant = createParamDecorator(
  (_data: unknown, context: ExecutionContext): TenantContext =>
    context.switchToHttp().getRequest<AuthenticatedRequest>().tenantContext,
);


@ApiTags('session')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('auth')
@GuestAccessible()
export class SessionProfileController {
  constructor(private readonly sessions: JwtService) {}

  @Get('totp')
  @Header('Cache-Control', 'no-store')
  @AllowRestrictedSession()
  async totpStatus(@AuthenticatedTenant() context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      const [member] = await tx.select().from(tenantMembers).where(memberScope(context));
      if (!member?.isAdmin || member.disabledAt) throw new ForbiddenException('无权限');
      const totp = await lockTotp(tx, context);
      return { enabled: totp?.enabled ?? false };
    });
  }

  @Post('totp/enrollment')
  @Header('Cache-Control', 'no-store')
  @AllowRestrictedSession()
  enroll(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const { password } = parseInput(enrollTotpInput, body);
    return this.changeTotp(context, 'begin', password);
  }

  @Post('totp/enable')
  @Header('Cache-Control', 'no-store')
  @AllowRestrictedSession()
  enable(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const { password, factor } = parseInput(changeTotpInput, body);
    return this.changeTotp(context, 'enable', password, factor);
  }

  @Post('totp/disable')
  @Header('Cache-Control', 'no-store')
  @AllowRestrictedSession()
  disable(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const { password, factor } = parseInput(changeTotpInput, body);
    return this.changeTotp(context, 'disable', password, factor);
  }

  private async changeTotp(context: SessionContext, action: 'begin' | 'enable' | 'disable', password: string, factor = '') {
    const { email } = await this.profile(context);
    const identity = await verifyLogin(email, password);
    if (identity?.userId !== context.userId || identity.tenantId !== context.tenantId) {
      throw new UnauthorizedException('Invalid credentials');
    }
    const result = await withTenantTransaction(context, async (tx) => {
      const scope = memberScope(context);
      const [member] = await tx.select().from(tenantMembers).where(scope).for('update');
      if (!member?.isAdmin || member.disabledAt) throw new ForbiddenException('无权限');
      if (member.sessionVersion !== identity.sessionVersion || member.sessionVersion !== context.sessionVersion) return undefined;
      const totp = await lockTotp(tx, context);
      if (!totp) return undefined;
      if (action === 'begin') {
        if (totp.enabled) throw new ConflictException('Two-factor authentication is already enabled');
        const secret = createSecret();
        await totp.begin(secret);
        return { secret, expiresIn: 600 };
      }
      if (!await totp.verify(factor, action === 'enable')) return undefined;
      const recoveryCodes = action === 'enable' ? await totp.enable() : undefined;
      if (action === 'disable') await totp.disable();
      await tx.update(tenantMembers).set({ sessionVersion: sql`${tenantMembers.sessionVersion} + 1` }).where(scope);
      return { enabled: action === 'enable', recoveryCodes };
    });
    if (!result) throw new UnauthorizedException('Invalid or expired verification code');
    return result;
  }

  /**
   * Batch2-A X-S3: self-service password change. The only way out of the
   * restricted password state. Verifies the current password, applies the
   * caller's role policy (length / complexity / login name / history),
   * clears the must-change marker, bumps sessionVersion (every older
   * session, including the restricted one, dies) and returns a fresh
   * full session.
   */
  @Post('password')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  @AllowRestrictedSession()
  async changePassword(@AuthenticatedTenant() context: SessionContext, @Body() body: unknown) {
    const { currentPassword, newPassword } = parseInput(changePasswordInput, body);
    const [account] = await withTenantTransaction(context, (tx) => tx.select({ email: users.email }).from(users)
      .where(and(eq(users.tenantId, context.tenantId), eq(users.id, context.userId))));
    const identity = account ? await verifyLogin(account.email.toLowerCase(), currentPassword) : undefined;
    if (identity?.userId !== context.userId || identity.tenantId !== context.tenantId
      || identity.sessionVersion !== context.sessionVersion) {
      throw new UnauthorizedException('Invalid credentials');
    }
    if (currentPassword === newPassword) {
      throw new BadRequestException({ field: 'newPassword', code: 'password_policy', reasons: ['same_as_current'],
        message: 'Password does not meet tenant policy' });
    }
    const sessionVersion = await withTenantTransaction(context, async (tx) => {
      const scope = memberScope(context);
      const [member] = await tx.select().from(tenantMembers).where(scope).for('update');
      if (!member || member.disabledAt || member.sessionVersion !== context.sessionVersion) return undefined;
      const [settings] = await tx.select().from(tenants).where(eq(tenants.id, context.tenantId));
      const [user] = await tx.select({ loginName: users.loginName, email: users.email }).from(users)
        .where(and(eq(users.tenantId, context.tenantId), eq(users.id, context.userId)));
      if (!settings || !user) return undefined;
      const target = { tenantId: context.tenantId, userId: context.userId, isAdmin: member.isAdmin };
      const passwordHash = await preparePassword(tx, settings, { ...target, loginName: user.loginName, email: user.email }, newPassword);
      await tx.update(loginCredentials).set({ passwordHash })
        .where(and(eq(loginCredentials.tenantId, context.tenantId), eq(loginCredentials.userId, context.userId)));
      await commitPasswordChange(tx, settings, target, false);
      const [bumped] = await tx.update(tenantMembers).set({ sessionVersion: sql`${tenantMembers.sessionVersion} + 1` })
        .where(scope).returning({ sessionVersion: tenantMembers.sessionVersion });
      await writeTenantAudit(tx, context, 'auth.password.changed', 'user', context.userId, {});
      return bumped.sessionVersion;
    });
    if (sessionVersion === undefined) throw new UnauthorizedException('Invalid credentials');
    return {
      accessToken: await this.sessions.signAsync({ tenantId: context.tenantId, sessionVersion }, { subject: context.userId }),
      expiresIn: 3600,
    };
  }

  @Get('profile')
  async profile(@AuthenticatedTenant() context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      const [profile] = await tx.select({
        displayName: users.displayName, email: users.email, isAdmin: tenantMembers.isAdmin,
        canManageRecycleBin: tenantMembers.canManageRecycleBin, canReadArchivedFields: tenantMembers.canReadArchivedFields, canCreateApps: tenantMembers.canCreateApps,
        allowAppCreation: tenants.allowAppCreation, timeZone: tenants.timeZone, localDrafts: tenants.localDrafts,
        memberLanguage: tenantMembers.language, displayTimeZone: tenantMembers.displayTimeZone,
        memberTimeFormat: tenantMembers.timeFormat,
        systemLanguage: tenants.systemLanguage,
      }).from(tenantMembers).innerJoin(users, and(
        eq(users.tenantId, tenantMembers.tenantId), eq(users.id, tenantMembers.userId),
      )).innerJoin(tenants, eq(tenants.id, tenantMembers.tenantId)).where(and(
        eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
      ));
      if (!profile) throw new UnauthorizedException('无权限');
      const { memberLanguage, displayTimeZone, memberTimeFormat, systemLanguage, timeZone: systemTimeZone, ...rest } = profile;
      // Perfection A4: ONE fact source for "may this member create
      // apps". canCreateApps in the profile is the EFFECTIVE verdict --
      // the exact rule AuthorizationService.canCreateApp enforces
      // (admin OR per-member grant OR tenant-wide allowAppCreation).
      // allowAppCreation stays in the payload as what it is -- the
      // tenant-wide policy switch -- never as a second, seemingly
      // contradictory permission flag.
      rest.canCreateApps = Boolean(rest.isAdmin || rest.canCreateApps || rest.allowAppCreation);
      return {
        ...rest, ...context, localDraftLogout: 'clear', draftExpiryHours: 168,
        guest: context.principalKind === 'guest',
        authMethod: (context as TenantContext & { authMethod?: string }).authMethod ?? 'password',
        sampleGuest: await isSampleGuest(context),
        // B2-C X-M1-L: the three locale concepts, kept distinct.
        // language / timeZone are the member's EFFECTIVE values (the
        // member snapshot, falling back to the tenant system values for
        // rows created before snapshots existed); systemLanguage /
        // systemTimeZone are the tenant system values themselves.
        language: memberLanguage ?? systemLanguage,
        systemLanguage,
        timeZone: displayTimeZone ?? systemTimeZone,
        displayTimeZone,
        systemTimeZone,
        // N4 N1-16: the member's EFFECTIVE time format (override, else
        // the platform default '24h') plus the raw override itself.
        timeFormat: memberTimeFormat ?? '24h',
        memberTimeFormat,
      };
    });
  }

  // B2-C X-M1-L: a member maintains their OWN locale (language and
  // display time zone). Null clears back to inheriting the tenant
  // system values. This never touches the tenant system settings and
  // never rewrites execution-relevant state (already-scheduled work
  // keeps the values it captured at creation).
  @Put('profile/locale')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  async updateLocale(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const input = parseInput(localeInput, body);
    return withTenantTransaction(context, async (tx) => {
      const [updated] = await tx.update(tenantMembers).set({
        ...(input.language !== undefined && { language: input.language }),
        ...(input.displayTimeZone !== undefined && { displayTimeZone: input.displayTimeZone }),
        ...(input.timeFormat !== undefined && { timeFormat: input.timeFormat }),
      }).where(and(
        eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
      )).returning({
        language: tenantMembers.language, displayTimeZone: tenantMembers.displayTimeZone,
        timeFormat: tenantMembers.timeFormat,
      });
      if (!updated) throw new UnauthorizedException('无权限');
      const [tenant] = await tx.select({ systemLanguage: tenants.systemLanguage, timeZone: tenants.timeZone })
        .from(tenants).where(eq(tenants.id, context.tenantId));
      return {
        language: updated.language ?? tenant.systemLanguage,
        systemLanguage: tenant.systemLanguage,
        timeZone: updated.displayTimeZone ?? tenant.timeZone,
        displayTimeZone: updated.displayTimeZone,
        systemTimeZone: tenant.timeZone,
        timeFormat: updated.timeFormat ?? '24h',
        memberTimeFormat: updated.timeFormat,
      };
    });
  }
}
