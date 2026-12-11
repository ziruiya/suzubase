import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Injectable,
  NotFoundException, Param, Patch, Post, Req, Res, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { createHash, randomBytes } from 'node:crypto';
import {
  and, eq, findGuestInvitation, guestInvitations, guestMemberships, loginCredentials,
  spaceAuditEvents, spaces, sql, tenantMembers, tenants, users, verifyLogin, withTenantTransaction,
  TenantContext, TenantTransaction,
} from '@suzubase/db';
import { JwtService } from '@nestjs/jwt';
import { z } from 'zod';
import { AuthorizationService } from './authorization';
import { AuthenticatedTenant, GuestAccessible, SessionGuard } from './identity';
import { identifier, parseInput } from './validation';
import { commitPasswordChange, preparePassword } from './password-policy';
import { PerimeterService, type ReplyLike } from './basic-gate';
import type { RequestLike } from './secure-access-gate';

// R7 security sub-gate B: tenant guests. A guest is a tenant_members row
// with member_kind='guest', bound to individual spaces through
// guest_memberships. Identity resolution, the authorization boundary and
// the capability gate live in identity.ts / authorization.ts; this module
// owns the lifecycle: invite -> accept -> active -> revoke / leave.

const INVITATION_TTL_MS = 7 * 24 * 3600 * 1000;

const emailInput = z.string().trim().toLowerCase().pipe(z.email().max(254));
const inviteInput = z.strictObject({ email: emailInput });
const accessInput = z.strictObject({ enabled: z.boolean() });
const acceptInput = z.strictObject({
  token: z.string().min(20).max(200),
  displayName: z.string().trim().min(1).max(120).optional(),
  password: z.string().min(1).max(1024),
});

export const guestHttp = { inviteInput, accessInput, acceptInput };

function tokenHash(token: string) {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

@Injectable()
export class GuestsService {
  constructor(
    private readonly authorization: AuthorizationService,
    private readonly sessions: JwtService,
  ) {}

  private audit(tx: TenantTransaction, tenantId: string, spaceId: string, actorId: string,
    action: string, details: Record<string, unknown> = {}) {
    return tx.insert(spaceAuditEvents).values({
      tenantId, spaceId, appId: null, actorId, action, details,
    });
  }

  private async requireSpaceManager(tx: TenantTransaction, context: TenantContext, spaceId: string) {
    const access = await this.authorization.spaceAccess(tx, context, spaceId);
    if (!access.canManageMetadata) throw new ForbiddenException('无权限');
    return access;
  }

  /** Enable/disable guest access for one space (space admin or tenant admin). */
  async setGuestAccess(context: TenantContext, spaceId: string, enabled: boolean) {
    return withTenantTransaction(context, async (tx) => {
      const access = await this.requireSpaceManager(tx, context, spaceId);
      if (access.space.guestAccess !== enabled) {
        await tx.update(spaces).set({ guestAccess: enabled, updatedAt: sql`clock_timestamp()` })
          .where(and(eq(spaces.tenantId, context.tenantId), eq(spaces.id, spaceId)));
        await this.audit(tx, context.tenantId, spaceId, context.userId,
          'space.guest_access.change', { enabled });
      }
      return { spaceId, guestAccess: enabled };
    });
  }

  /**
   * Issue an invitation. One valid pending invitation per (space, email):
   * any previous pending row is revoked first, and every issuance is a new
   * row (history is never rewritten). The plaintext token is returned to
   * the inviter exactly once; only its SHA-256 hash is stored.
   */
  async invite(context: TenantContext, spaceId: string, email: string) {
    return withTenantTransaction(context, async (tx) => {
      const access = await this.requireSpaceManager(tx, context, spaceId);
      if (access.space.status !== 'active') throw new NotFoundException('无权限');
      const [existing] = await tx.select({
        userId: users.id, principalType: users.principalType, memberKind: tenantMembers.memberKind,
      }).from(users).innerJoin(tenantMembers, and(
        eq(tenantMembers.tenantId, users.tenantId), eq(tenantMembers.userId, users.id),
      )).where(and(eq(users.tenantId, context.tenantId), sql`lower(${users.email}) = ${email}`));
      if (existing?.principalType === 'system') {
        throw new ConflictException('This email belongs to a system identity');
      }
      if (existing && existing.memberKind !== 'guest') {
        throw new ConflictException('This email already belongs to a tenant member');
      }
      await tx.update(guestInvitations).set({ status: 'revoked' }).where(and(
        eq(guestInvitations.tenantId, context.tenantId), eq(guestInvitations.spaceId, spaceId),
        sql`lower(${guestInvitations.email}) = ${email}`, eq(guestInvitations.status, 'pending'),
      ));
      const token = randomBytes(32).toString('base64url');
      const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);
      const [invitation] = await tx.insert(guestInvitations).values({
        tenantId: context.tenantId, spaceId, email, tokenHash: tokenHash(token),
        invitedBy: context.userId, expiresAt: expiresAt.toISOString(),
      }).returning();
      await this.audit(tx, context.tenantId, spaceId, context.userId,
        'space.guest.invite', { email, invitationId: invitation.id, existingGuest: Boolean(existing) });
      return { invitationId: invitation.id, token, expiresAt: expiresAt.toISOString() };
    });
  }

  /** Space admin view: active/revoked/left memberships + pending invitations. */
  async list(context: TenantContext, spaceId: string) {
    return withTenantTransaction(context, async (tx) => {
      const access = await this.requireSpaceManager(tx, context, spaceId);
      const memberships = await tx.select({
        userId: guestMemberships.userId, email: users.email, displayName: users.displayName,
        status: guestMemberships.status, invitedBy: guestMemberships.invitedBy,
        createdAt: guestMemberships.createdAt, updatedAt: guestMemberships.updatedAt,
      }).from(guestMemberships).innerJoin(users, and(
        eq(users.tenantId, guestMemberships.tenantId), eq(users.id, guestMemberships.userId),
      )).where(and(eq(guestMemberships.tenantId, context.tenantId), eq(guestMemberships.spaceId, spaceId)))
        .orderBy(users.email);
      const invitations = await tx.select({
        id: guestInvitations.id, email: guestInvitations.email, expiresAt: guestInvitations.expiresAt,
        createdAt: guestInvitations.createdAt, invitedBy: guestInvitations.invitedBy,
      }).from(guestInvitations).where(and(
        eq(guestInvitations.tenantId, context.tenantId), eq(guestInvitations.spaceId, spaceId),
        eq(guestInvitations.status, 'pending'),
      )).orderBy(guestInvitations.createdAt);
      return { guestAccess: access.space.guestAccess, memberships, invitations };
    });
  }

  /** Revoke a guest's access to one space; all of the guest's sessions in
   *  this tenant are invalidated immediately (sessionVersion bump). */
  async revoke(context: TenantContext, spaceId: string, userId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireSpaceManager(tx, context, spaceId);
      const [membership] = await tx.update(guestMemberships)
        .set({ status: 'revoked', updatedAt: sql`clock_timestamp()` })
        .where(and(eq(guestMemberships.tenantId, context.tenantId),
          eq(guestMemberships.spaceId, spaceId), eq(guestMemberships.userId, userId),
          eq(guestMemberships.status, 'active')))
        .returning();
      if (!membership) throw new NotFoundException('无权限');
      await tx.update(tenantMembers).set({ sessionVersion: sql`${tenantMembers.sessionVersion} + 1` })
        .where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, userId)));
      await this.audit(tx, context.tenantId, spaceId, context.userId, 'space.guest.revoke', { userId });
      return { revoked: true };
    });
  }

  /** The guest leaves one space; their tenant sessions end immediately. */
  async leave(context: TenantContext, spaceId: string) {
    if (context.principalKind !== 'guest') throw new ForbiddenException('无权限');
    return withTenantTransaction(context, async (tx) => {
      const [membership] = await tx.update(guestMemberships)
        .set({ status: 'left', updatedAt: sql`clock_timestamp()` })
        .where(and(eq(guestMemberships.tenantId, context.tenantId),
          eq(guestMemberships.spaceId, spaceId), eq(guestMemberships.userId, context.userId),
          eq(guestMemberships.status, 'active')))
        .returning();
      if (!membership) throw new NotFoundException('无权限');
      await tx.update(tenantMembers).set({ sessionVersion: sql`${tenantMembers.sessionVersion} + 1` })
        .where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId)));
      await this.audit(tx, context.tenantId, spaceId, context.userId, 'space.guest.leave', {});
      return { left: true };
    });
  }

  /**
   * Public acceptance. The token alone identifies the tenant; everything
   * is re-validated inside the tenant transaction (invitation state and
   * expiry, space active + guest access still on, inviter still entitled,
   * email conflicts). An email that already belongs to a guest account is
   * reused only with dual proof: the invitation token AND that account's
   * own password (verified before the transaction opens).
   */
  async accept(token: string, input: { displayName?: string; password: string },
    perimeter?: (tenantId: string) => Promise<void>) {
    const lookup = await findGuestInvitation(tokenHash(token));
    if (!lookup) throw new NotFoundException('Invitation not found');
    // Batch2-A X-S1 / X-S2: acceptance signs a session, so the tenant's
    // human entry policy (Secure Access admission, then the BASIC
    // perimeter gate) runs before anything is examined or written.
    if (perimeter) await perimeter(lookup.tenantId);
    const tenantContext: TenantContext = { tenantId: lookup.tenantId, userId: lookup.invitedBy };
    if (lookup.status === 'pending'
      && new Date(lookup.expiresAt).getTime() <= Date.now()) {
      // Flip in its own committed step: inside the acceptance transaction
      // this update would be rolled back by the rejection that follows.
      await withTenantTransaction(tenantContext, async (tx) => {
        await tx.update(guestInvitations).set({ status: 'expired' }).where(and(
          eq(guestInvitations.tenantId, lookup.tenantId), eq(guestInvitations.id, lookup.id),
          eq(guestInvitations.status, 'pending')));
      });
      throw new NotFoundException('Invitation not found');
    }
    // Pre-flight for the reuse path: if a guest account already owns this
    // email, the supplied password must authenticate as that account.
    const reusedIdentity = await verifyLogin(lookup.email.toLowerCase(), input.password).catch(() => undefined);
    const result = await withTenantTransaction(tenantContext, async (tx) => {
      const [invitation] = await tx.select().from(guestInvitations).where(and(
        eq(guestInvitations.tenantId, lookup.tenantId), eq(guestInvitations.id, lookup.id),
      )).for('update');
      if (!invitation || invitation.status !== 'pending') {
        throw new NotFoundException('Invitation not found');
      }
      if (new Date(invitation.expiresAt).getTime() <= Date.now()) {
        throw new NotFoundException('Invitation not found');
      }
      const [space] = await tx.select().from(spaces).where(and(
        eq(spaces.tenantId, lookup.tenantId), eq(spaces.id, invitation.spaceId)));
      if (!space || space.status !== 'active' || !space.guestAccess) {
        throw new NotFoundException('Invitation not found');
      }
      const inviterAccess = await this.authorization.spaceAccess(tx,
        { tenantId: lookup.tenantId, userId: invitation.invitedBy }, invitation.spaceId);
      if (!inviterAccess.canManageMetadata) throw new NotFoundException('Invitation not found');

      const email = invitation.email.toLowerCase();
      const [existing] = await tx.select({
        userId: users.id, principalType: users.principalType, memberKind: tenantMembers.memberKind,
      }).from(users).innerJoin(tenantMembers, and(
        eq(tenantMembers.tenantId, users.tenantId), eq(tenantMembers.userId, users.id),
      )).where(and(eq(users.tenantId, lookup.tenantId), sql`lower(${users.email}) = ${email}`));

      let guestUserId: string;
      if (existing) {
        if (existing.principalType === 'system' || existing.memberKind !== 'guest') {
          throw new ConflictException('This email cannot accept a guest invitation');
        }
        // Reuse requires the dual proof gathered before the transaction.
        if (!reusedIdentity || reusedIdentity.userId !== existing.userId
          || reusedIdentity.tenantId !== lookup.tenantId) {
          throw new ForbiddenException('Existing guest account authentication required');
        }
        guestUserId = existing.userId;
      } else {
        if (!input.displayName) throw new BadRequestException('displayName is required');
        const [settings] = await tx.select().from(tenants).where(eq(tenants.id, lookup.tenantId));
        if (!settings) throw new NotFoundException('Invitation not found');
        // X-S3: guests follow the member policy; the password is chosen
        // by the guest (not a temporary credential), so no must-change.
        const passwordHash = await preparePassword(tx, settings,
          { tenantId: lookup.tenantId, isAdmin: false, loginName: null, email: invitation.email }, input.password);
        const [user] = await tx.insert(users).values({
          tenantId: lookup.tenantId, email: invitation.email, displayName: input.displayName,
        }).returning();
        guestUserId = user.id;
        await tx.insert(tenantMembers).values({
          tenantId: lookup.tenantId, userId: user.id, memberKind: 'guest',
          // B2-C X-M1-L: guests snapshot the tenant system locale too.
          language: settings.systemLanguage, displayTimeZone: settings.timeZone,
        });
        await tx.insert(loginCredentials).values({
          tenantId: lookup.tenantId, userId: user.id, email: invitation.email, passwordHash,
        });
        await commitPasswordChange(tx, settings, { tenantId: lookup.tenantId, userId: user.id, isAdmin: false }, false);
      }

      await tx.insert(guestMemberships).values({
        tenantId: lookup.tenantId, spaceId: invitation.spaceId, userId: guestUserId,
        status: 'active', invitedBy: invitation.invitedBy,
      }).onConflictDoUpdate({
        target: [guestMemberships.tenantId, guestMemberships.spaceId, guestMemberships.userId],
        set: { status: 'active', invitedBy: invitation.invitedBy, updatedAt: sql`clock_timestamp()` },
      });
      await tx.update(guestInvitations).set({
        status: 'accepted', acceptedByUserId: guestUserId, acceptedAt: sql`clock_timestamp()`,
      }).where(and(eq(guestInvitations.tenantId, lookup.tenantId), eq(guestInvitations.id, lookup.id)));
      await this.audit(tx, lookup.tenantId, invitation.spaceId, guestUserId,
        'space.guest.accept', { invitationId: invitation.id, reused: Boolean(existing) });
      return { tenantId: lookup.tenantId, spaceId: invitation.spaceId, userId: guestUserId, email: invitation.email };
    });
    // SGB-CODE-03: acceptance signs a session, but only AFTER the
    // acceptance transaction has committed, and with the member row's
    // fresh sessionVersion so a later revoke/leave (which bumps it)
    // invalidates this token like any other.
    const sessionVersion = await withTenantTransaction(tenantContext, async (tx) => {
      const [member] = await tx.select({ sessionVersion: tenantMembers.sessionVersion })
        .from(tenantMembers).where(and(
          eq(tenantMembers.tenantId, result.tenantId), eq(tenantMembers.userId, result.userId)));
      return member?.sessionVersion;
    });
    if (sessionVersion === undefined) throw new NotFoundException('Invitation not found');
    const accessToken = await this.sessions.signAsync(
      { tenantId: result.tenantId, sessionVersion }, { subject: result.userId });
    return { ...result, accessToken };
  }
}

@ApiTags('guests')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('spaces/:spaceId/guests')
export class SpaceGuestsController {
  constructor(private readonly guests: GuestsService) {}

  @Patch('access')
  setAccess(@AuthenticatedTenant() context: TenantContext, @Param('spaceId') spaceId: string, @Body() body: unknown) {
    const { enabled } = parseInput(accessInput, body);
    return this.guests.setGuestAccess(context, parseInput(identifier, spaceId), enabled);
  }

  @Post('invitations')
  invite(@AuthenticatedTenant() context: TenantContext, @Param('spaceId') spaceId: string, @Body() body: unknown) {
    const { email } = parseInput(inviteInput, body);
    return this.guests.invite(context, parseInput(identifier, spaceId), email);
  }

  @Get()
  list(@AuthenticatedTenant() context: TenantContext, @Param('spaceId') spaceId: string) {
    return this.guests.list(context, parseInput(identifier, spaceId));
  }

  @Delete(':userId')
  revoke(@AuthenticatedTenant() context: TenantContext, @Param('spaceId') spaceId: string, @Param('userId') userId: string) {
    return this.guests.revoke(context, parseInput(identifier, spaceId), parseInput(identifier, userId));
  }

  @Post('leave')
  @GuestAccessible()
  leave(@AuthenticatedTenant() context: TenantContext, @Param('spaceId') spaceId: string) {
    return this.guests.leave(context, parseInput(identifier, spaceId));
  }
}

@ApiTags('guests')
@Controller('guest-invitations')
export class GuestInvitationController {
  constructor(private readonly guests: GuestsService, private readonly perimeter: PerimeterService) {}

  @Post('accept')
  accept(@Body() body: unknown, @Req() request: RequestLike, @Res({ passthrough: true }) reply: ReplyLike) {
    const { token, ...input } = parseInput(acceptInput, body);
    return this.guests.accept(token, input, (tenantId) => this.perimeter.enforce(tenantId, request, null, reply));
  }
}
