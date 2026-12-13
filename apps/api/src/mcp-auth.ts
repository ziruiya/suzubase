import { Injectable, UnauthorizedException } from '@nestjs/common';
import {
  and, eq, getMemberKind, oauthClients, oauthGrants, oauthTokens, tenantMembers,
  verifyApiToken, verifyOAuthToken, verifySearchToken, withTenantTransaction,
  type TenantContext,
} from '@suzubase/db';
import type { ApiTokenAction } from '@suzubase/shared-types';
import { clientIp } from './client-ip';
import { FeatureGateService } from './feature-gates';
import { IpPolicyService } from './ip-policy';

// J3 (official-MCP-style interface): credential resolution for the MCP
// gateway process (mcp.ts). The gateway is a machine entrance with a
// CLOSED credential mapping, mirroring SessionGuard's per-family
// branches but resolved once per HTTP request; the per-tool scope /
// action grading is enforced again at tools/call time (mcp-tools.ts),
// because one MCP session multiplexes many routes' worth of operations.
//
// Accepted families (everything else is refused, session JWTs included):
//   sbo1_ OAuth access token  -- primary axis. The current-state checks
//     below replicate SessionGuard's OAuth branch verbatim (token row,
//     grant, client, member, sessionVersion with grant revocation).
//   sb1_  application token   -- secondary axis, bound to one app and
//     its action set by the token row itself (verifyApiToken).
//   sbg1_ search token        -- search tool only.
// System principals never pass (the verify_* functions already return
// nothing for them); guest issuers never pass the sb1_ branch (guard
// parity) and OAuth requires a full 'member' membership (guard parity).

export const MCP_FEATURE_ID = 'j3-mcp';

export interface McpPrincipal {
  readonly kind: 'oauth' | 'api-token' | 'search-token';
  readonly context: TenantContext;
  readonly tenantId: string;
  readonly userId: string;
  /** Rate-limit / audit attribution key component (never the secret). */
  readonly credentialId: string;
  // oauth axis
  readonly scopes?: readonly string[];
  readonly appIds?: readonly string[];
  readonly oauthClientId?: string;
  // sb1_ axis
  readonly tokenAppId?: string;
  readonly tokenActions?: readonly ApiTokenAction[];
}

export type McpAuthResult =
  | { ok: true; principal: McpPrincipal }
  | { ok: false; status: 401 | 403 | 404 };

interface McpRequestLike {
  headers: Record<string, string | string[] | undefined>;
  ip?: string;
}

const OAUTH_TOKEN = /^sbo1_[A-Za-z0-9_-]{43}$/;
const API_TOKEN = /^sb1_[A-Za-z0-9_-]{43}$/;
const SEARCH_TOKEN = /^sbg1_[A-Za-z0-9_-]{43}$/;

@Injectable()
export class McpAuthService {
  constructor(
    private readonly ipPolicy: IpPolicyService,
    private readonly gates: FeatureGateService,
  ) {}

  async authenticate(request: McpRequestLike): Promise<McpAuthResult> {
    const header = request.headers.authorization;
    const match = typeof header === 'string' ? /^Bearer (\S+)$/i.exec(header) : null;
    if (!match) return { ok: false, status: 401 };
    const credential = match[1];
    let principal: McpPrincipal | undefined;
    if (OAUTH_TOKEN.test(credential)) principal = await this.oauthPrincipal(credential);
    else if (API_TOKEN.test(credential)) principal = await this.apiTokenPrincipal(credential);
    else if (SEARCH_TOKEN.test(credential)) principal = await this.searchTokenPrincipal(credential);
    if (!principal) return { ok: false, status: 401 };
    // Sub-gate A parity: IP policy decides before any business logic.
    if (!await this.ipPolicy.decide(principal.tenantId, clientIp(request))) {
      return { ok: false, status: 403 };
    }
    // FeatureGate (N1-17 semantics via FeatureGateService.isUsable):
    // a tenant that has not enabled the MCP surface gets the response
    // of a route that does not exist (brief closing standard 7).
    const usable = await withTenantTransaction(principal.context, async (tx) =>
      this.gates.isUsable(tx, principal.context, MCP_FEATURE_ID));
    if (!usable) return { ok: false, status: 404 };
    return { ok: true, principal };
  }

  private async oauthPrincipal(credential: string): Promise<McpPrincipal | undefined> {
    const verified = await verifyOAuthToken(credential);
    if (!verified || verified.kind !== 'access') return undefined;
    const base: TenantContext = { tenantId: verified.tenantId, userId: verified.userId };
    const verdict = await withTenantTransaction(base, async (tx) => {
      const [token] = await tx.select().from(oauthTokens)
        .where(and(eq(oauthTokens.tenantId, base.tenantId), eq(oauthTokens.id, verified.tokenId)));
      if (!token || token.revokedAt || token.consumedAt
        || new Date(token.expiresAt).getTime() <= Date.now()) return null;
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
        // Guard parity (frozen spec T7-06): the whole grant dies here.
        await tx.update(oauthGrants).set({ status: 'revoked', revokedAt: new Date().toISOString() })
          .where(and(eq(oauthGrants.tenantId, base.tenantId), eq(oauthGrants.id, grant.id)));
        return null;
      }
      return {
        scopes: token.scopes as readonly string[],
        appIds: token.appIds as readonly string[],
        clientId: client.clientId,
      };
    });
    if (!verdict) return undefined;
    const context: TenantContext = { tenantId: verified.tenantId, userId: verified.userId };
    Object.defineProperty(context, 'credentialKind', { value: 'oauth' });
    Object.defineProperty(context, 'oauthClientId', { value: verdict.clientId });
    Object.defineProperty(context, 'oauthGrantId', { value: verified.grantId });
    Object.defineProperty(context, 'oauthTokenId', { value: verified.tokenId });
    return {
      kind: 'oauth', context: Object.freeze(context),
      tenantId: verified.tenantId, userId: verified.userId,
      credentialId: verified.tokenId,
      scopes: verdict.scopes, appIds: verdict.appIds, oauthClientId: verdict.clientId,
    };
  }

  private async apiTokenPrincipal(credential: string): Promise<McpPrincipal | undefined> {
    const token = await verifyApiToken(credential);
    if (!token) return undefined;
    // Guard parity: a guest identity never executes through an API token.
    if (await getMemberKind(token.tenantId, token.userId) === 'guest') return undefined;
    const context: TenantContext = { tenantId: token.tenantId, userId: token.userId };
    Object.defineProperty(context, 'tokenId', { value: token.tokenId });
    return {
      kind: 'api-token', context: Object.freeze(context),
      tenantId: token.tenantId, userId: token.userId,
      credentialId: token.tokenId,
      tokenAppId: token.appId, tokenActions: token.actions as readonly ApiTokenAction[],
    };
  }

  private async searchTokenPrincipal(credential: string): Promise<McpPrincipal | undefined> {
    const token = await verifySearchToken(credential);
    if (!token) return undefined;
    const context: TenantContext = { tenantId: token.tenantId, userId: token.userId };
    Object.defineProperty(context, 'credentialKind', { value: 'search-token' });
    Object.defineProperty(context, 'searchTokenId', { value: token.tokenId });
    return {
      kind: 'search-token', context: Object.freeze(context),
      tenantId: token.tenantId, userId: token.userId,
      credentialId: token.tokenId,
    };
  }
}

export function assertMcpAuthorized(condition: unknown): asserts condition {
  if (!condition) throw new UnauthorizedException('无权限');
}
