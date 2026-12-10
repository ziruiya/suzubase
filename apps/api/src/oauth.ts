import {
  ArgumentsHost, BadRequestException, Body, Catch, Controller, ExceptionFilter, Get, Header, HttpCode, HttpException, Injectable, Param, Post, Query, Req, Res, UnauthorizedException, UseFilters, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  and, eq, isNull, oauthAuthorizationCodes, oauthClients, oauthConsentTransactions, oauthGrants, oauthHash, oauthTokens,
  tenantMembers, findOAuthClient, oauthCodeContext, verifyOAuthClient, verifyOAuthToken,
  type TenantContext, type TenantTransaction, withTenantTransaction,
} from '@suzubase/db';
import { z } from 'zod';
import { AppSchemaService } from './app-schema';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { IpPolicyService } from './ip-policy';
import { clientIp } from './sample';
import { writeTenantAudit } from './tenant-audit';
import { identifier, parseInput } from './validation';

// R7-J T7: OAuth 2.0 authorization server (frozen spec
// suzubase-r7-t7-spec-r1-final-freeze-20261201). Authorization code flow
// with PKCE S256 only; no implicit, password, or client-credentials
// grants; no OIDC. Effective permission is always the intersection of
// client registration, user consent, grant appIds, and the user's
// current EffectiveAccess (enforced downstream per request).

export const OAUTH_SCOPES = [
  'records:view', 'records:add', 'records:edit', 'records:delete',
  'comments:view', 'comments:add', 'files:view', 'schema:view', 'workflow:execute',
] as const;
export type OAuthScope = (typeof OAUTH_SCOPES)[number];

export const oauthScopeDescriptions: Record<OAuthScope, string> = {
  'records:view': 'View records in the authorized applications',
  'records:add': 'Create records in the authorized applications',
  'records:edit': 'Edit records in the authorized applications',
  'records:delete': 'Delete records in the authorized applications',
  'comments:view': 'View comments in the authorized applications',
  'comments:add': 'Post comments in the authorized applications',
  'files:view': 'Download files from the authorized applications',
  'schema:view': 'Read the published structure of the authorized applications',
  'workflow:execute': 'Run ordinary workflow actions in the authorized applications',
};

const authorizeQuery = z.strictObject({
  client_id: z.string().min(1).max(200),
  redirect_uri: z.string().min(1).max(2000),
  response_type: z.literal('code'),
  scope: z.string().max(500).optional(),
  state: z.string().max(2000).optional(),
  code_challenge: z.string().min(43).max(128),
  code_challenge_method: z.literal('S256'),
  app_ids: z.string().max(4000).optional(),
});
const decisionInput = z.strictObject({
  transactionId: identifier, csrfToken: z.string().min(20).max(200),
  approve: z.boolean(), appIds: z.array(identifier).max(50),
});
const tokenInput = z.strictObject({
  grant_type: z.enum(['authorization_code', 'refresh_token']),
  code: z.string().min(1).max(200).optional(),
  redirect_uri: z.string().min(1).max(2000).optional(),
  code_verifier: z.string().min(43).max(200).optional(),
  refresh_token: z.string().min(1).max(200).optional(),
  client_id: z.string().min(1).max(200).optional(),
});
const revokeInput = z.strictObject({
  token: z.string().min(1).max(200),
  client_id: z.string().min(1).max(200).optional(),
});
const consentReply = z.object({
  transactionId: identifier, csrfToken: z.string(),
  client: z.object({ name: z.string(), clientId: z.string() }),
  scopes: z.array(z.object({ scope: z.string(), description: z.string() })),
  apps: z.array(z.object({ id: identifier, name: z.string() })),
  redirectUri: z.string(), expiresAt: z.string(),
});
const tokenReply = z.object({
  access_token: z.string(), token_type: z.literal('Bearer'), expires_in: z.number(),
  refresh_token: z.string(), scope: z.string(),
});
const grantSummary = z.object({
  id: identifier, clientName: z.string(), clientId: z.string(),
  scopes: z.array(z.string()), appIds: z.array(identifier), createdAt: z.string(),
});
export const oauthHttp = {
  authorizeQuery, decisionInput, tokenInput, revokeInput, consentReply, tokenReply,
  grantsReply: z.object({ grants: z.array(grantSummary) }),
  revokedReply: z.object({ revoked: z.literal(true) }),
};

const ACCESS_TTL_MS = 3_600_000;
const CODE_TTL_MS = 600_000;
const FAMILY_ABSOLUTE_MS = 30 * 24 * 3_600_000;
const REFRESH_IDLE_MS = 7 * 24 * 3_600_000;

// Endpoint-specific sliding-window limits, in-process like the global
// rate limiter in main.ts (frozen spec T7-08: per-endpoint budgets on
// top of the global limiter and the sub-gate A IP policy).
export class WindowLimiter {
  private windows = new Map<string, number[]>();
  exceeded(key: string, limit: number): boolean {
    const now = Date.now();
    const fresh = (this.windows.get(key) ?? []).filter((at) => now - at < 60_000);
    if (fresh.length >= limit) {
      this.windows.set(key, fresh);
      return true;
    }
    if (!this.windows.has(key) && this.windows.size >= 20_000) {
      for (const [oldKey, entries] of this.windows) {
        if (!entries.length || now - entries[entries.length - 1] >= 60_000) this.windows.delete(oldKey);
        if (this.windows.size < 20_000) break;
      }
      if (this.windows.size >= 20_000) this.windows.delete(this.windows.keys().next().value!);
    }
    fresh.push(now);
    this.windows.set(key, fresh);
    return false;
  }
}
const limiter = new WindowLimiter();
function tooManyRequests(): HttpException {
  return new HttpException({ error: 'temporarily_unavailable', error_description: 'Rate limit exceeded' }, 429);
}
function rejectClientAuthentication(clientId: string): never {
  if (limiter.exceeded('oauth-auth-fail:' + clientId, 10)) throw tooManyRequests();
  throw oauthError('invalid_client', 'Client authentication failed', 401);
}
function oauthError(error: string, description: string, status = 400): HttpException {
  return new HttpException({ error, error_description: description }, status);
}

const newCredential = (prefix: string) => prefix + randomBytes(32).toString('base64url');
const pkceS256 = (verifier: string) => createHash('sha256').update(verifier, 'ascii').digest('base64url');
function hashEquals(a: string, b: string): boolean {
  const left = Buffer.from(a); const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

type Sessionish = TenantContext & { sessionVersion?: number; principalKind?: string };
function requireMember(context: TenantContext): Sessionish {
  const session = context as Sessionish;
  if (session.principalKind !== 'member' || typeof session.sessionVersion !== 'number') {
    throw new UnauthorizedException('An interactive member session is required');
  }
  return session;
}

interface ClientAuth {
  tenantId: string; clientRowId: string; clientType: string; enabled: boolean;
}

function rejectAuthorizationCode(client: ClientAuth, description: string): never {
  if (limiter.exceeded('oauth-code-fail:' + client.clientRowId, 20)) throw tooManyRequests();
  throw oauthError('invalid_grant', description);
}

@Injectable()
export class OAuthService {
  constructor(
    private readonly schemas: AppSchemaService,
    private readonly ipPolicy: IpPolicyService,
  ) {}

  // ---- Consent ----------------------------------------------------------

  async beginAuthorize(context: TenantContext, query: z.infer<typeof authorizeQuery>) {
    const session = requireMember(context);
    if (limiter.exceeded('authorize:' + context.tenantId + ':' + context.userId, 120)) throw tooManyRequests();
    const client = await findOAuthClient(query.client_id);
    if (!client || !client.enabled) throw new BadRequestException('Unknown client');
    const tenant: TenantContext = { tenantId: client.tenantId, userId: context.userId };
    return withTenantTransaction(tenant, async (tx) => {
      const [row] = await tx.select().from(oauthClients)
        .where(and(eq(oauthClients.tenantId, tenant.tenantId), eq(oauthClients.id, client.clientRowId)));
      if (!row || !row.enabled) throw new BadRequestException('Unknown client');
      if (context.tenantId !== tenant.tenantId) throw new BadRequestException('Unknown client');
      // Grant subjects are real members only (spec T7-02): guests,
      // sample guests and system principals are refused at consent time,
      // not later at the token endpoint.
      const [member] = await tx.select().from(tenantMembers)
        .where(and(eq(tenantMembers.tenantId, tenant.tenantId), eq(tenantMembers.userId, context.userId)));
      if (!member || member.disabledAt !== null || member.memberKind !== 'member') {
        throw new BadRequestException('Only tenant members can authorize applications');
      }
      // Exact-string redirect match; failures never redirect anywhere.
      if (!row.redirectUris.includes(query.redirect_uri)) {
        throw new BadRequestException('redirect_uri is not registered for this client');
      }
      const requested = query.scope ? query.scope.split(' ').filter(Boolean) : [...row.allowedScopes];
      const scopes = [...new Set(requested)];
      if (!scopes.length || scopes.some((scope) => !(OAUTH_SCOPES as readonly string[]).includes(scope)
        || !row.allowedScopes.includes(scope))) {
        throw new BadRequestException('Requested scope exceeds the client registration');
      }
      const visible = await this.schemas.list(context, false);
      const visibleById = new Map(visible.filter((app) => !app.deletedAt).map((app) => [app.id, app]));
      const requestedApps = query.app_ids ? query.app_ids.split(',').filter(Boolean) : [...visibleById.keys()];
      if (requestedApps.some((id) => !visibleById.has(id))) {
        throw new BadRequestException('Requested application is not available to you');
      }
      const csrfToken = newCredential('csrf_');
      const expiresAt = new Date(Date.now() + CODE_TTL_MS).toISOString();
      const [transaction] = await tx.insert(oauthConsentTransactions).values({
        tenantId: tenant.tenantId, userId: context.userId, sessionVersion: session.sessionVersion!,
        clientRowId: row.id, redirectUri: query.redirect_uri, scopes, appIds: requestedApps,
        codeChallenge: query.code_challenge, state: query.state ?? null,
        csrfHash: oauthHash(csrfToken), expiresAt,
      }).returning();
      return {
        transactionId: transaction.id, csrfToken,
        client: { name: row.name, clientId: row.clientId },
        scopes: scopes.map((scope) => ({ scope, description: oauthScopeDescriptions[scope as OAuthScope] })),
        apps: requestedApps.map((id) => ({ id, name: visibleById.get(id)!.name })),
        redirectUri: query.redirect_uri, expiresAt,
      };
    });
  }

  async decide(context: TenantContext, input: z.infer<typeof decisionInput>): Promise<string> {
    const session = requireMember(context);
    if (limiter.exceeded('authorize:' + context.tenantId + ':' + context.userId, 120)) throw tooManyRequests();
    return withTenantTransaction(context, async (tx) => {
      const [transaction] = await tx.select().from(oauthConsentTransactions)
        .where(and(eq(oauthConsentTransactions.tenantId, context.tenantId), eq(oauthConsentTransactions.id, input.transactionId)))
        .for('update');
      if (!transaction || transaction.userId !== context.userId || transaction.decidedAt
        || new Date(transaction.expiresAt).getTime() <= Date.now()
        || transaction.sessionVersion !== session.sessionVersion) {
        throw new BadRequestException('Authorization transaction is no longer valid');
      }
      if (!hashEquals(oauthHash(input.csrfToken), transaction.csrfHash)) {
        throw new BadRequestException('Authorization transaction is no longer valid');
      }
      await tx.update(oauthConsentTransactions).set({ decidedAt: new Date().toISOString() })
        .where(and(eq(oauthConsentTransactions.tenantId, context.tenantId), eq(oauthConsentTransactions.id, transaction.id)));
      const target = new URL(transaction.redirectUri);
      if (transaction.state) target.searchParams.set('state', transaction.state);
      if (!input.approve) {
        await writeTenantAudit(tx, context, 'oauth.consent.denied', 'oauth-client', transaction.clientRowId, {});
        target.searchParams.set('error', 'access_denied');
        return target.toString();
      }
      if (input.appIds.some((id) => !transaction.appIds.includes(id))) {
        throw new BadRequestException('Selected applications exceed the authorization request');
      }
      const [grant] = await tx.insert(oauthGrants).values({
        tenantId: context.tenantId, userId: context.userId, clientRowId: transaction.clientRowId,
        scopes: transaction.scopes, appIds: input.appIds, sessionVersionAtIssue: session.sessionVersion!,
      }).returning();
      const code = newCredential('sbac_');
      await tx.insert(oauthAuthorizationCodes).values({
        tenantId: context.tenantId, codeHash: oauthHash(code), grantId: grant.id,
        redirectUri: transaction.redirectUri, pkceChallenge: transaction.codeChallenge,
        expiresAt: new Date(Date.now() + CODE_TTL_MS).toISOString(),
      });
      await writeTenantAudit(tx, context, 'oauth.consent.approved', 'oauth-client', transaction.clientRowId, { grantId: grant.id });
      await writeTenantAudit(tx, context, 'oauth.code.issued', 'oauth-grant', grant.id, {});
      target.searchParams.set('code', code);
      return target.toString();
    });
  }

  // ---- Client authentication ---------------------------------------------

  private async authenticateClient(
    request: { headers: Record<string, string | string[] | undefined>; ip?: string },
    bodyClientId: string | undefined,
  ): Promise<ClientAuth> {
    const header = request.headers.authorization;
    let basicId: string | undefined; let basicSecret: string | undefined;
    if (typeof header === 'string' && header.startsWith('Basic ')) {
      const decoded = Buffer.from(header.slice('Basic '.length), 'base64').toString('utf8');
      const colon = decoded.indexOf(':');
      if (colon > 0) { basicId = decoded.slice(0, colon); basicSecret = decoded.slice(colon + 1); }
    }
    const clientId = basicId ?? bodyClientId;
    if (!clientId) rejectClientAuthentication('missing:' + clientIp(request as never));
    const known = await findOAuthClient(clientId);
    if (!known) rejectClientAuthentication(clientId);
    if (known.clientType === 'confidential') {
      const verified = basicSecret !== undefined ? await verifyOAuthClient(clientId, basicSecret) : undefined;
      if (!verified) rejectClientAuthentication(clientId);
      return verified;
    }
    return known;
  }

  private async requireClientEnabled(client: ClientAuth) {
    if (!client.enabled) throw oauthError('invalid_client', 'Client is disabled', 401);
  }

  private async checkIp(tenantId: string, request: { headers: Record<string, string | string[] | undefined>; ip?: string }) {
    if (!await this.ipPolicy.decide(tenantId, clientIp(request as never))) {
      throw oauthError('access_denied', 'Access denied', 403);
    }
  }

  // ---- Token endpoint ------------------------------------------------------

  async token(request: { headers: Record<string, string | string[] | undefined>; ip?: string }, input: z.infer<typeof tokenInput>) {
    const client = await this.authenticateClient(request, input.client_id);
    await this.requireClientEnabled(client);
    if (limiter.exceeded('oauth-token:' + client.clientRowId, 120)) throw tooManyRequests();
    await this.checkIp(client.tenantId, request);
    return input.grant_type === 'authorization_code'
      ? this.exchangeCode(client, input)
      : this.rotateRefresh(client, input);
  }

  private async memberGate(tx: TenantTransaction, tenant: TenantContext, grantId: string) {
    const [grant] = await tx.select().from(oauthGrants)
      .where(and(eq(oauthGrants.tenantId, tenant.tenantId), eq(oauthGrants.id, grantId)));
    if (!grant || grant.status !== 'active') return null;
    const [member] = await tx.select().from(tenantMembers)
      .where(and(eq(tenantMembers.tenantId, tenant.tenantId), eq(tenantMembers.userId, grant.userId)));
    if (!member || member.disabledAt !== null || member.memberKind !== 'member') return null;
    if (member.sessionVersion !== grant.sessionVersionAtIssue) {
      await tx.update(oauthGrants).set({ status: 'revoked', revokedAt: new Date().toISOString() })
        .where(and(eq(oauthGrants.tenantId, tenant.tenantId), eq(oauthGrants.id, grant.id)));
      return null;
    }
    return grant;
  }

  private async issuePair(
    tx: TenantTransaction, tenant: TenantContext,
    grant: typeof oauthGrants.$inferSelect, familyId: string, familyExpiresAt: string, codeId?: string,
  ) {
    const accessToken = newCredential('sbo1_');
    const refreshToken = newCredential('sbo1_');
    await tx.insert(oauthTokens).values({
      tenantId: tenant.tenantId, familyId, grantId: grant.id, codeId: codeId ?? null, kind: 'access',
      tokenHash: oauthHash(accessToken), scopes: grant.scopes, appIds: grant.appIds,
      expiresAt: new Date(Date.now() + ACCESS_TTL_MS).toISOString(),
    });
    await tx.insert(oauthTokens).values({
      tenantId: tenant.tenantId, familyId, grantId: grant.id, codeId: codeId ?? null, kind: 'refresh',
      tokenHash: oauthHash(refreshToken), scopes: grant.scopes, appIds: grant.appIds,
      expiresAt: familyExpiresAt,
    });
    return {
      access_token: accessToken, token_type: 'Bearer' as const, expires_in: ACCESS_TTL_MS / 1000,
      refresh_token: refreshToken, scope: grant.scopes.join(' '),
    };
  }

  private async exchangeCode(client: ClientAuth, input: z.infer<typeof tokenInput>) {
    if (!input.code || !input.redirect_uri || !input.code_verifier) {
      throw oauthError('invalid_request', 'code, redirect_uri and code_verifier are required');
    }
    const codeContext = await oauthCodeContext(input.code);
    if (!codeContext || codeContext.tenantId !== client.tenantId) {
      rejectAuthorizationCode(client, 'Authorization code is invalid');
    }
    if (codeContext.clientRowId !== client.clientRowId) {
      rejectAuthorizationCode(client, 'Authorization code is invalid');
    }
    const tenant: TenantContext = { tenantId: codeContext.tenantId, userId: codeContext.userId };
    if (codeContext.redirectUri !== input.redirect_uri) {
      rejectAuthorizationCode(client, 'redirect_uri does not match the authorization request');
    }
    if (!hashEquals(pkceS256(input.code_verifier), codeContext.pkceChallenge)) {
      // A wrong verifier never consumes the code, but the attempt is
      // rate-limited and audited in its own committed transaction
      // (spec T7-04/T7-08).
      const limited = limiter.exceeded('oauth-code-fail:' + client.clientRowId, 20);
      await withTenantTransaction(tenant, async (tx) => {
        await writeTenantAudit(tx, tenant, 'oauth.code.pkce_failed', 'oauth-grant', codeContext.grantId, { clientRowId: client.clientRowId });
      });
      if (limited) throw tooManyRequests();
      throw oauthError('invalid_grant', 'PKCE verification failed');
    }
    if (codeContext.consumedAt) {
      // Replay of a consumed code: revoke everything it issued, with an
      // audit trail, in its own committed transaction (spec T7-04).
      await withTenantTransaction(tenant, async (tx) => {
        const [grant] = await tx.select({ clientRowId: oauthGrants.clientRowId }).from(oauthGrants)
          .where(and(eq(oauthGrants.tenantId, tenant.tenantId), eq(oauthGrants.id, codeContext.grantId)));
        if (!grant || grant.clientRowId !== client.clientRowId) return;
        await tx.update(oauthTokens).set({ revokedAt: new Date().toISOString() })
          .where(and(eq(oauthTokens.tenantId, tenant.tenantId), eq(oauthTokens.codeId, codeContext.codeId), isNull(oauthTokens.revokedAt)));
        await writeTenantAudit(tx, tenant, 'oauth.code.replay', 'oauth-grant', codeContext.grantId, { clientRowId: client.clientRowId });
      });
      rejectAuthorizationCode(client, 'Authorization code has already been used');
    }
    const outcome = await withTenantTransaction(tenant, async (tx) => {
      const [code] = await tx.select().from(oauthAuthorizationCodes)
        .where(and(eq(oauthAuthorizationCodes.tenantId, tenant.tenantId), eq(oauthAuthorizationCodes.id, codeContext.codeId)))
        .for('update');
      if (!code) return { status: 'invalid', message: 'Authorization code is invalid' } as const;
      const [grantRow] = await tx.select({ clientRowId: oauthGrants.clientRowId }).from(oauthGrants)
        .where(and(eq(oauthGrants.tenantId, tenant.tenantId), eq(oauthGrants.id, code.grantId)));
      if (!grantRow || grantRow.clientRowId !== client.clientRowId) {
        return { status: 'invalid', message: 'Authorization code is invalid' } as const;
      }
      if (code.consumedAt) {
        await tx.update(oauthTokens).set({ revokedAt: new Date().toISOString() })
          .where(and(eq(oauthTokens.tenantId, tenant.tenantId), eq(oauthTokens.codeId, code.id), isNull(oauthTokens.revokedAt)));
        await writeTenantAudit(tx, tenant, 'oauth.code.replay', 'oauth-grant', code.grantId, { clientRowId: client.clientRowId });
        return { status: 'invalid', message: 'Authorization code has already been used' } as const;
      }
      if (new Date(code.expiresAt).getTime() <= Date.now()) {
        return { status: 'invalid', message: 'Authorization code has expired' } as const;
      }
      // redirect_uri and the PKCE verifier were already verified against
      // the pre-tenant code context before this transaction opened.
      const grant = await this.memberGate(tx, tenant, code.grantId);
      if (!grant) return { status: 'invalid', message: 'Authorization is no longer valid' } as const;
      // Atomic consumption: exactly one concurrent exchange can win.
      const consumed = await tx.update(oauthAuthorizationCodes).set({ consumedAt: new Date().toISOString() })
        .where(and(eq(oauthAuthorizationCodes.tenantId, tenant.tenantId), eq(oauthAuthorizationCodes.id, code.id), isNull(oauthAuthorizationCodes.consumedAt)))
        .returning();
      if (!consumed.length) {
        return { status: 'invalid', message: 'Authorization code has already been used' } as const;
      }
      const familyId = randomUUID();
      const pair = await this.issuePair(tx, tenant, grant, familyId,
        new Date(Date.now() + FAMILY_ABSOLUTE_MS).toISOString(), code.id);
      await writeTenantAudit(tx, tenant, 'oauth.code.consumed', 'oauth-grant', grant.id, { clientRowId: client.clientRowId });
      return { status: 'issued', pair } as const;
    });
    if (outcome.status === 'invalid') rejectAuthorizationCode(client, outcome.message);
    return outcome.pair;
  }

  private async rotateRefresh(client: ClientAuth, input: z.infer<typeof tokenInput>) {
    if (!input.refresh_token) throw oauthError('invalid_request', 'refresh_token is required');
    const lookup = await verifyOAuthToken(input.refresh_token);
    if (!lookup || lookup.kind !== 'refresh' || lookup.tenantId !== client.tenantId) {
      throw oauthError('invalid_grant', 'Refresh token is invalid');
    }
    if (lookup.clientRowId !== client.clientRowId) {
      throw oauthError('invalid_grant', 'Refresh token is invalid');
    }
    const tenant: TenantContext = { tenantId: lookup.tenantId, userId: lookup.userId };
    if (lookup.consumedAt || lookup.revokedAt) {
      // Reuse of a rotated or revoked refresh token revokes the whole
      // family (spec T7-05), committed before the error is returned.
      await withTenantTransaction(tenant, async (tx) => {
        const [grant] = await tx.select({ clientRowId: oauthGrants.clientRowId }).from(oauthGrants)
          .where(and(eq(oauthGrants.tenantId, tenant.tenantId), eq(oauthGrants.id, lookup.grantId)));
        if (!grant || grant.clientRowId !== client.clientRowId) return;
        const [row] = await tx.select({ familyId: oauthTokens.familyId }).from(oauthTokens)
          .where(and(eq(oauthTokens.tenantId, tenant.tenantId), eq(oauthTokens.id, lookup.tokenId)));
        if (row) {
          await tx.update(oauthTokens).set({ revokedAt: new Date().toISOString() })
            .where(and(eq(oauthTokens.tenantId, tenant.tenantId), eq(oauthTokens.familyId, row.familyId), isNull(oauthTokens.revokedAt)));
        }
        await writeTenantAudit(tx, tenant, 'oauth.refresh.replay', 'oauth-grant', lookup.grantId, { clientRowId: client.clientRowId });
      });
      throw oauthError('invalid_grant', 'Refresh token has already been used');
    }
    const outcome = await withTenantTransaction(tenant, async (tx) => {
      const [token] = await tx.select().from(oauthTokens)
        .where(and(eq(oauthTokens.tenantId, tenant.tenantId), eq(oauthTokens.id, lookup.tokenId)))
        .for('update');
      if (!token) return { replay: false, pair: null } as const;
      const [grantRow] = await tx.select({ clientRowId: oauthGrants.clientRowId }).from(oauthGrants)
        .where(and(eq(oauthGrants.tenantId, tenant.tenantId), eq(oauthGrants.id, token.grantId)));
      if (!grantRow || grantRow.clientRowId !== client.clientRowId) {
        return { replay: false, pair: null } as const;
      }
      if (token.consumedAt || token.revokedAt) {
        await tx.update(oauthTokens).set({ revokedAt: new Date().toISOString() })
          .where(and(eq(oauthTokens.tenantId, tenant.tenantId), eq(oauthTokens.familyId, token.familyId), isNull(oauthTokens.revokedAt)));
        await writeTenantAudit(tx, tenant, 'oauth.refresh.replay', 'oauth-grant', token.grantId, { clientRowId: client.clientRowId });
        return { replay: true, pair: null } as const;
      }
      if (new Date(token.expiresAt).getTime() <= Date.now()) throw oauthError('invalid_grant', 'Refresh token has expired');
      if (new Date(token.createdAt).getTime() <= Date.now() - REFRESH_IDLE_MS) {
        throw oauthError('invalid_grant', 'Refresh token has been idle too long');
      }
      const grant = await this.memberGate(tx, tenant, token.grantId);
      if (!grant) throw oauthError('invalid_grant', 'Authorization is no longer valid');
      await tx.update(oauthTokens).set({ consumedAt: new Date().toISOString() })
        .where(and(eq(oauthTokens.tenantId, tenant.tenantId), eq(oauthTokens.id, token.id)));
      // The family's absolute expiry never slides: the new refresh token
      // inherits the presented token's expiry instant.
      const pair = await this.issuePair(tx, tenant, grant, token.familyId, token.expiresAt, token.codeId ?? undefined);
      await writeTenantAudit(tx, tenant, 'oauth.token.refreshed', 'oauth-grant', grant.id, { clientRowId: client.clientRowId });
      return { replay: false, pair } as const;
    });
    if (outcome.replay) throw oauthError('invalid_grant', 'Refresh token has already been used');
    if (!outcome.pair) throw oauthError('invalid_grant', 'Refresh token is invalid');
    return outcome.pair;
  }

  // ---- Revocation -----------------------------------------------------------

  async revoke(request: { headers: Record<string, string | string[] | undefined>; ip?: string }, input: z.infer<typeof revokeInput>) {
    const client = await this.authenticateClient(request, input.client_id);
    await this.requireClientEnabled(client);
    await this.checkIp(client.tenantId, request);
    const lookup = await verifyOAuthToken(input.token);
    // RFC 7009: unknown or foreign tokens still return success, and
    // nothing about them is revealed or changed.
    if (!lookup || lookup.tenantId !== client.tenantId) return { revoked: true as const };
    const tenant: TenantContext = { tenantId: lookup.tenantId, userId: lookup.userId };
    await withTenantTransaction(tenant, async (tx) => {
      const [grant] = await tx.select({ clientRowId: oauthGrants.clientRowId }).from(oauthGrants)
        .where(and(eq(oauthGrants.tenantId, tenant.tenantId), eq(oauthGrants.id, lookup.grantId)));
      if (!grant || grant.clientRowId !== client.clientRowId) return;
      if (lookup.kind === 'refresh') {
        const [row] = await tx.select({ familyId: oauthTokens.familyId }).from(oauthTokens)
          .where(and(eq(oauthTokens.tenantId, tenant.tenantId), eq(oauthTokens.id, lookup.tokenId)));
        if (row) {
          await tx.update(oauthTokens).set({ revokedAt: new Date().toISOString() })
            .where(and(eq(oauthTokens.tenantId, tenant.tenantId), eq(oauthTokens.familyId, row.familyId), isNull(oauthTokens.revokedAt)));
        }
      } else {
        await tx.update(oauthTokens).set({ revokedAt: new Date().toISOString() })
          .where(and(eq(oauthTokens.tenantId, tenant.tenantId), eq(oauthTokens.id, lookup.tokenId), isNull(oauthTokens.revokedAt)));
      }
      await writeTenantAudit(tx, tenant, 'oauth.token.revoked', 'oauth-grant', lookup.grantId, { clientRowId: client.clientRowId, kind: lookup.kind });
    });
    return { revoked: true as const };
  }

  // ---- The user's own grants --------------------------------------------------

  async listGrants(context: TenantContext) {
    requireMember(context);
    return withTenantTransaction(context, async (tx) => {
      const rows = await tx.select({
        id: oauthGrants.id, scopes: oauthGrants.scopes, appIds: oauthGrants.appIds, createdAt: oauthGrants.createdAt,
        clientName: oauthClients.name, clientId: oauthClients.clientId,
      }).from(oauthGrants)
        .innerJoin(oauthClients, and(eq(oauthClients.tenantId, oauthGrants.tenantId), eq(oauthClients.id, oauthGrants.clientRowId)))
        .where(and(eq(oauthGrants.tenantId, context.tenantId), eq(oauthGrants.userId, context.userId), eq(oauthGrants.status, 'active')));
      return {
        grants: rows.map((row) => ({
          id: row.id, clientName: row.clientName, clientId: row.clientId,
          scopes: row.scopes, appIds: row.appIds, createdAt: row.createdAt,
        })),
      };
    });
  }

  async revokeGrant(context: TenantContext, grantId: string) {
    requireMember(context);
    return withTenantTransaction(context, async (tx) => {
      const [grant] = await tx.select().from(oauthGrants)
        .where(and(eq(oauthGrants.tenantId, context.tenantId), eq(oauthGrants.id, grantId), eq(oauthGrants.userId, context.userId)));
      if (!grant) throw new BadRequestException('Unknown authorization');
      await tx.update(oauthGrants).set({ status: 'revoked', revokedAt: new Date().toISOString() })
        .where(and(eq(oauthGrants.tenantId, context.tenantId), eq(oauthGrants.id, grant.id)));
      await tx.update(oauthTokens).set({ revokedAt: new Date().toISOString() })
        .where(and(eq(oauthTokens.tenantId, context.tenantId), eq(oauthTokens.grantId, grant.id), isNull(oauthTokens.revokedAt)));
      await writeTenantAudit(tx, context, 'oauth.grant.revoked', 'oauth-grant', grant.id, { clientRowId: grant.clientRowId });
      return { revoked: true as const };
    });
  }
}

// Spec T7-08: rate-limit responses carry Retry-After.
@Catch(HttpException)
export class OAuthRetryAfterFilter implements ExceptionFilter {
  catch(exception: HttpException, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<{
      status: (code: number) => { header: (name: string, value: string) => { send: (body: unknown) => void } };
    }>();
    const status = exception.getStatus();
    const body = exception.getResponse();
    if (status === 429) {
      response.status(status).header('Retry-After', '60').send(body);
      return;
    }
    response.status(status).header('Cache-Control', 'no-store').send(body);
  }
}

@ApiTags('oauth')
@Controller('oauth')
@UseFilters(OAuthRetryAfterFilter)
export class OAuthController {
  constructor(private readonly oauth: OAuthService) {}

  @Get('authorize')
  @UseGuards(SessionGuard)
  @ApiBearerAuth()
  @Header('Cache-Control', 'no-store')
  @Header('Content-Security-Policy', "frame-ancestors 'none'")
  authorize(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    return this.oauth.beginAuthorize(context, parseInput(authorizeQuery, query));
  }

  @Post('authorize/decision')
  @UseGuards(SessionGuard)
  @ApiBearerAuth()
  @Header('Cache-Control', 'no-store')
  @Header('Content-Security-Policy', "frame-ancestors 'none'")
  async decision(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown,
    @Req() request: { headers: Record<string, string | string[] | undefined> },
    @Res() reply: {
      status: (code: number) => {
        header: (name: string, value: string) => { send: (body?: unknown) => void };
        send: (body?: unknown) => void;
      };
    }) {
    const location = await this.oauth.decide(context, parseInput(decisionInput, body));
    // The first-party consent page (same-origin SPA) cannot read the
    // Location of an opaque redirect from fetch, so it asks for the
    // target as JSON and navigates itself; every other caller receives
    // the plain 302. The browser ends at the verified redirect_uri with
    // the code or access_denied either way.
    if (request.headers['x-consent-mode'] === 'json') {
      reply.status(200).send({ location });
      return;
    }
    reply.status(302).header('Location', location).send();
  }

  @Post('token')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  token(@Req() request: { headers: Record<string, string | string[] | undefined>; ip?: string }, @Body() body: unknown) {
    return this.oauth.token(request, parseInput(tokenInput, body));
  }

  @Post('revoke')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  revoke(@Req() request: { headers: Record<string, string | string[] | undefined>; ip?: string }, @Body() body: unknown) {
    return this.oauth.revoke(request, parseInput(revokeInput, body));
  }

  @Get('grants')
  @UseGuards(SessionGuard)
  @ApiBearerAuth()
  grants(@AuthenticatedTenant() context: TenantContext) {
    return this.oauth.listGrants(context);
  }

  @Post('grants/:id/revoke')
  @UseGuards(SessionGuard)
  @ApiBearerAuth()
  revokeGrant(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.oauth.revokeGrant(context, parseInput(identifier, id));
  }
}
