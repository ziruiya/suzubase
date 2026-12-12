import {
  Body, Controller, Delete, ForbiddenException, Get, Injectable, NotFoundException, Param, Post, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  and, apiTokenHash, asc, eq, searchTokens, sql, tenantMembers, withTenantTransaction,
  type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { writeTenantAudit } from './tenant-audit';
import { identifier, parseInput } from './validation';

// B2-G N2-F1 (plan C): tenant-scoped global-search tokens (sbg1_).
// A search token is a machine credential whose ONLY power is the
// tenant-wide global search read (GET /search/global, closed route
// mapping in SessionGuard). It is deliberately NOT an OAuth-only design
// and does NOT borrow the application-scoped sb1_ family: its own
// prefix, storage, management surface and per-request DB verification
// (authentication.verify_search_token, migration 0114). The token
// confers no standing privilege — GlobalSearchService re-derives the
// visible set from the ISSUING member's current ACL on every request,
// so apps excluded at the index layer (N1-20 searchExcluded) and apps
// the issuer may not view never appear, and revoking the token or
// disabling the issuer cuts access immediately. Issue and revocation
// are administrator-only and written to the tenant audit log
// (search_token.issued / search_token.revoked).

const createInput = z.strictObject({
  label: z.string().trim().min(1).max(120),
});
const tokenReply = z.object({
  id: identifier, label: z.string(), issuedBy: identifier,
  lastUsedAt: z.string().nullable(), createdAt: z.string(), revokedAt: z.string().nullable(),
});
export const searchTokenHttp = {
  createInput,
  issueReply: z.object({ token: z.string(), searchToken: tokenReply }),
  listReply: z.object({ searchTokens: z.array(tokenReply) }),
  revokeReply: z.object({ revoked: z.literal(true) }),
};

async function assertTenantAdmin(tx: TenantTransaction, context: TenantContext) {
  const [member] = await tx.select({
    isAdmin: tenantMembers.isAdmin, disabledAt: tenantMembers.disabledAt,
  }).from(tenantMembers).where(and(
    eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
  ));
  if (!member?.isAdmin || member.disabledAt) throw new ForbiddenException('无权限');
}

@Injectable()
export class SearchTokenService {
  async issue(context: TenantContext, input: z.infer<typeof createInput>) {
    const token = 'sbg1_' + randomBytes(32).toString('base64url');
    return withTenantTransaction(context, async (tx) => {
      await assertTenantAdmin(tx, context);
      const [row] = await tx.insert(searchTokens).values({
        tenantId: context.tenantId, issuedBy: context.userId, label: input.label,
        secretHash: apiTokenHash(token),
      }).returning({
        id: searchTokens.id, label: searchTokens.label, issuedBy: searchTokens.issuedBy,
        lastUsedAt: searchTokens.lastUsedAt, createdAt: searchTokens.createdAt,
        revokedAt: searchTokens.revokedAt,
      });
      await writeTenantAudit(tx, context, 'search_token.issued', 'search-token', row.id, { label: input.label });
      return { token, searchToken: row };
    });
  }

  async list(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      await assertTenantAdmin(tx, context);
      const rows = await tx.select({
        id: searchTokens.id, label: searchTokens.label, issuedBy: searchTokens.issuedBy,
        lastUsedAt: searchTokens.lastUsedAt, createdAt: searchTokens.createdAt,
        revokedAt: searchTokens.revokedAt,
      }).from(searchTokens).where(eq(searchTokens.tenantId, context.tenantId))
        .orderBy(asc(searchTokens.createdAt));
      return { searchTokens: rows };
    });
  }

  async revoke(context: TenantContext, id: string) {
    return withTenantTransaction(context, async (tx) => {
      await assertTenantAdmin(tx, context);
      const updated = await tx.update(searchTokens).set({ revokedAt: new Date().toISOString() })
        .where(and(eq(searchTokens.tenantId, context.tenantId), eq(searchTokens.id, id),
          sql`${searchTokens.revokedAt} IS NULL`)).returning({ id: searchTokens.id });
      if (!updated.length) throw new NotFoundException('Search token not found');
      await writeTenantAudit(tx, context, 'search_token.revoked', 'search-token', id, {});
      return { revoked: true as const };
    });
  }
}

@ApiTags('search')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('search/admin/tokens')
export class SearchTokenAdminController {
  constructor(private readonly tokens: SearchTokenService) {}

  @Post()
  issue(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.tokens.issue(context, parseInput(createInput, body));
  }

  @Get()
  list(@AuthenticatedTenant() context: TenantContext) {
    return this.tokens.list(context);
  }

  @Delete(':id')
  revoke(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.tokens.revoke(context, parseInput(identifier, id));
  }
}
