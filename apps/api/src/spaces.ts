import { createHash, randomUUID } from 'node:crypto';
import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Injectable,
  NotFoundException, Param, Patch, Post, StreamableFile, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  and, apiTokens, apps, appVersions, automationGrants, automationRules, eq, fields, groupMembers, isNull,
  memberGroups, notifications, organizations, recordReferences, spaceAuditEvents, spaceCovers, spaceMembers,
  guestMemberships, spaceTopicPosts, spaceTopicReactions, spaceTopics, spaces, sql, tenantMembers, users,
  withTenantTransaction, type TenantContext, type TenantTransaction, type TopicEmbed,
} from '@suzubase/db';
import { z } from 'zod';
import { AuthorizationService } from './authorization';
import { SpaceFilesService } from './space-files';
import { AuthenticatedTenant, GuestAccessible, SessionGuard } from './identity';
import { SamplePolicy } from './sample';
import { topicEmbedInput } from './portal-widgets';
import { sanitizeRichText } from './rich-text';
import { identifier, parseInput } from './validation';
import { enqueueSearchEvent } from './search-projection';
import { writeTenantAudit } from './tenant-audit';

const subjectKind = z.enum(['user', 'organization', 'group']);
const createSpaceInput = z.strictObject({
  name: z.string().trim().min(1).max(120),
  visibility: z.enum(['public', 'members-only']).default('public'),
  // BATCH3-C X-W1: portal display category (migration 0111).
  category: z.string().trim().max(60).nullable().optional(),
  // CORE-B9 item 1: space description (migration 0137).
  description: z.string().max(2000).default(''),
});
const patchSpaceInput = z.strictObject({
  name: z.string().trim().min(1).max(120).optional(),
  category: z.string().trim().max(60).nullable().optional(),
  description: z.string().max(2000).optional(),
  visibility: z.enum(['public', 'members-only']).optional(),
  coverRef: z.string().max(64).nullable().optional(),
  portalMultiTopic: z.boolean().optional(),
  lockMembership: z.boolean().optional(),
  onlyAdminsCreateApps: z.boolean().optional(),
  searchExcluded: z.boolean().optional(),
}).refine((value) => Object.keys(value).length > 0);

// CORE-B9 item 3: the ordered id list of the apps a space manager
// arranges in space settings app management. Ids are written back as
// apps.sort_order = position. A partial list is accepted (unlisted
// apps keep their current sort_order); unknown or foreign ids fail.
const appOrderInput = z.strictObject({
  appIds: z.array(identifier).min(1).max(500)
    .refine((ids) => new Set(ids).size === ids.length),
});
const memberInput = z.strictObject({
  subjectKind, subjectId: identifier,
  role: z.enum(['admin', 'member']).default('member'),
  includeDescendants: z.boolean().default(false),
});
const coverInput = z.strictObject({
  contentType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  dataBase64: z.string().min(1).max(7_200_000),
});
const topicInput = z.strictObject({ title: z.string().trim().min(1).max(200) });
const postInput = z.strictObject({
  body: z.string().min(1).max(20000), embeds: topicEmbedInput.optional(),
  attachmentIds: z.array(identifier).max(10).refine((ids) => new Set(ids).size === ids.length).optional(),
});
const postPatch = z.strictObject({
  body: z.string().min(1).max(20000), embeds: topicEmbedInput.optional(),
  attachmentIds: z.array(identifier).max(10).refine((ids) => new Set(ids).size === ids.length).optional(),
});
const reactionInput = z.strictObject({ emoji: z.string().min(1).max(8) });
const notifyInput = z.strictObject({
  userIds: z.array(identifier).min(1).max(100),
  message: z.string().trim().max(500).optional(),
});
const moveInput = z.strictObject({
  targetSpaceId: identifier.nullable(),
  expectedSpaceId: identifier.nullable(),
  moveId: identifier,
});
const movePrecheckInput = z.strictObject({ targetSpaceId: identifier.nullable() });

export const spacesHttp = {
  createSpaceInput, patchSpaceInput, appOrderInput, memberInput, coverInput, topicInput, postInput, postPatch, reactionInput,
  notifyInput, moveInput, movePrecheckInput,
};

const coverPresets = ['ocean', 'forest', 'sunset', 'slate', 'sakura'];
const restoreWindowMs = 14 * 24 * 60 * 60 * 1000;

type SpaceRow = typeof spaces.$inferSelect;
type MemberRow = typeof spaceMembers.$inferSelect;

/** R6-6A: controlled-elevation lifetime in hours (env-overridable). */
function elevationTtlHours(): number {
  const value = Number(process.env.ELEVATION_TTL_HOURS);
  return Number.isFinite(value) && value > 0 ? value : 24;
}

@Injectable()
export class SpacesService {
  constructor(private readonly authorization: AuthorizationService) {}

  private postFilesInstance?: SpaceFilesService;
  private postFiles() {
    return this.postFilesInstance ??= new SpaceFilesService(this.authorization);
  }

  private audit(tx: TenantTransaction, context: TenantContext, action: string,
    target: { spaceId?: string | null; appId?: string | null }, details: Record<string, unknown> = {}) {
    return tx.insert(spaceAuditEvents).values({
      tenantId: context.tenantId, spaceId: target.spaceId ?? null, appId: target.appId ?? null,
      actorId: context.userId, action, details,
    });
  }

  private async requireTenantAdmin(tx: TenantTransaction, context: TenantContext) {
    const [member] = await tx.select({ isAdmin: tenantMembers.isAdmin }).from(tenantMembers).where(and(
      eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
      isNull(tenantMembers.disabledAt),
    ));
    if (!member?.isAdmin) throw new ForbiddenException('无权限');
  }

  /** Expand a space's member subjects to the concrete tenant user ids they cover. */
  private async expandSpaceUsers(tx: TenantTransaction, tenantId: string, members: MemberRow[]) {
    const result = new Set<string>();
    const orgs = await tx.select({ id: organizations.id, parentId: organizations.parentId })
      .from(organizations).where(eq(organizations.tenantId, tenantId));
    const children = new Map<string, string[]>();
    for (const org of orgs) {
      if (!org.parentId) continue;
      children.set(org.parentId, [...(children.get(org.parentId) ?? []), org.id]);
    }
    const descendantsOf = (root: string) => {
      const found = new Set<string>();
      const queue = [root];
      while (queue.length) {
        const current = queue.pop()!;
        for (const child of children.get(current) ?? []) {
          if (!found.has(child)) { found.add(child); queue.push(child); }
        }
      }
      return found;
    };
    for (const member of members) {
      if (member.subjectKind === 'user') result.add(member.subjectId);
      if (member.subjectKind === 'group') {
        const rows = await tx.select({ userId: groupMembers.userId }).from(groupMembers).where(and(
          eq(groupMembers.tenantId, tenantId), eq(groupMembers.groupId, member.subjectId),
        ));
        rows.forEach(({ userId }) => result.add(userId));
      }
      if (member.subjectKind === 'organization') {
        const orgIds = member.includeDescendants
          ? [member.subjectId, ...descendantsOf(member.subjectId)] : [member.subjectId];
        const rows = await tx.select({ userId: tenantMembers.userId }).from(tenantMembers).where(and(
          eq(tenantMembers.tenantId, tenantId), isNull(tenantMembers.disabledAt),
          sql`${tenantMembers.organizationId} IN (${sql.join(orgIds.map((id) => sql`${id}`), sql`,`)})`,
        ));
        rows.forEach(({ userId }) => result.add(userId));
      }
    }
    return result;
  }

  private async allTenantUsers(tx: TenantTransaction, tenantId: string) {
    const rows = await tx.select({ userId: tenantMembers.userId }).from(tenantMembers)
      .where(and(eq(tenantMembers.tenantId, tenantId), isNull(tenantMembers.disabledAt)));
    return new Set(rows.map(({ userId }) => userId));
  }

  /** Users who pass the space boundary (boundary only; AppACL still applies per app). */
  private async boundaryUsers(tx: TenantTransaction, tenantId: string,
    space: (Pick<SpaceRow, 'visibility' | 'status' | 'guestAccess'> & { id: string }) | null, members: MemberRow[]) {
    if (space && space.status === 'deleted') return new Set<string>();
    const memberUsers = !space || space.visibility === 'public'
      ? await this.allTenantUsers(tx, tenantId)
      : await this.expandSpaceUsers(tx, tenantId, members);
    // R7 sub-gate B: guests never pass through the member-side set (a
    // public space is NOT open to guests). They are added only via an
    // active guest membership in a guest-enabled space.
    const guestRows = await tx.select({ userId: tenantMembers.userId }).from(tenantMembers)
      .where(and(eq(tenantMembers.tenantId, tenantId), eq(tenantMembers.memberKind, 'guest'),
        isNull(tenantMembers.disabledAt)));
    const guestIds = new Set(guestRows.map(({ userId }) => userId));
    for (const id of guestIds) memberUsers.delete(id);
    if (space && space.guestAccess) {
      const rows = await tx.select({ userId: guestMemberships.userId }).from(guestMemberships)
        .where(and(eq(guestMemberships.tenantId, tenantId), eq(guestMemberships.spaceId, space.id),
          eq(guestMemberships.status, 'active')));
      for (const { userId } of rows) if (guestIds.has(userId)) memberUsers.add(userId);
    }
    return memberUsers;
  }

  private async membersOf(tx: TenantTransaction, tenantId: string, spaceId: string) {
    return tx.select().from(spaceMembers)
      .where(and(eq(spaceMembers.tenantId, tenantId), eq(spaceMembers.spaceId, spaceId)));
  }

  /** Tenant directory labels for member pickers (ids + display names only). */
  async directory(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      await this.authorization.principal(tx, context);
      if (context.principalKind === 'guest') {
        // R7 sub-gate B: the tenant directory is not guest-visible; a
        // guest's picker universe is themselves only.
        const self = await tx.select({ id: users.id, email: users.email, name: users.displayName }).from(users)
          .where(and(eq(users.tenantId, context.tenantId), eq(users.id, context.userId)));
        return { users: self, organizations: [], groups: [] };
      }
      const userRows = await tx.select({ id: users.id, email: users.email, name: users.displayName }).from(users)
        .innerJoin(tenantMembers, and(eq(tenantMembers.tenantId, users.tenantId),
          eq(tenantMembers.userId, users.id), isNull(tenantMembers.disabledAt)))
        .where(eq(users.tenantId, context.tenantId)).orderBy(users.email);
      const orgRows = await tx.select({ id: organizations.id, name: organizations.name })
        .from(organizations).where(eq(organizations.tenantId, context.tenantId)).orderBy(organizations.name);
      const groupRows = await tx.select({ id: memberGroups.id, name: memberGroups.name })
        .from(memberGroups).where(eq(memberGroups.tenantId, context.tenantId)).orderBy(memberGroups.name);
      return { users: userRows, organizations: orgRows, groups: groupRows };
    });
  }

  async createSpace(context: TenantContext, input: z.infer<typeof createSpaceInput>) {
    return withTenantTransaction(context, async (tx) => {
      const principal = await this.authorization.principal(tx, context);
      // Guest-auth fix (2026-12-15): space creation is a member
      // capability. Deny it here in the service -- not only via the
      // session guard's default-deny -- so the rejection holds for
      // every caller: guests (member_kind='guest', via principal) and
      // the public sample guest (via the session principal kind).
      if (principal.principalKind === 'guest' || context.principalKind === 'guest'
        || context.principalKind === 'sample-guest') {
        throw new ForbiddenException('无权限');
      }
      const [space] = await tx.insert(spaces).values({
        tenantId: context.tenantId, name: input.name, visibility: input.visibility,
        category: input.category ?? null, description: input.description ?? '',
        createdBy: context.userId,
      }).returning();
      await tx.insert(spaceMembers).values({
        tenantId: context.tenantId, spaceId: space.id, subjectKind: 'user',
        subjectId: context.userId, role: 'admin',
      });
      const [topic] = await tx.insert(spaceTopics).values({
        tenantId: context.tenantId, spaceId: space.id, title: 'General', isDefault: true,
        createdBy: context.userId,
      }).returning();
      await this.audit(tx, context, 'space.create', { spaceId: space.id },
        { name: space.name, visibility: space.visibility });
      return { ...space, defaultTopicId: topic.id, myRole: 'admin' as const };
    });
  }

  async listSpaces(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      const principal = await this.authorization.principal(tx, context);
      const rows = await tx.select().from(spaces).where(and(
        eq(spaces.tenantId, context.tenantId), eq(spaces.status, 'active'),
      )).orderBy(spaces.name, spaces.id);
      const allMembers = await tx.select().from(spaceMembers)
        .where(eq(spaceMembers.tenantId, context.tenantId));
      const ancestors = await this.authorization.organizationAncestors(tx, context.tenantId, principal.organizationId);
      const visibleApps = await tx.select({ spaceId: apps.spaceId }).from(apps)
        .where(this.authorization.appScope(context, undefined));
      const appCounts = new Map<string, number>();
      for (const { spaceId } of visibleApps) {
        if (spaceId) appCounts.set(spaceId, (appCounts.get(spaceId) ?? 0) + 1);
      }
      const isGuest = context.principalKind === 'guest';
      const guestSpaceIds = isGuest ? new Set((await tx.select({ spaceId: guestMemberships.spaceId })
        .from(guestMemberships).where(and(eq(guestMemberships.tenantId, context.tenantId),
          eq(guestMemberships.userId, context.userId), eq(guestMemberships.status, 'active'))))
        .map(({ spaceId }) => spaceId)) : new Set<string>();
      const result = [];
      for (const space of rows) {
        const members = allMembers.filter(({ spaceId }) => spaceId === space.id);
        const matched = this.authorization.matchedSpaceSubjects(principal, members, ancestors);
        // R7 sub-gate B: for guests, visibility and space_members are
        // irrelevant -- only guest_access + an active guest membership.
        const canEnter = isGuest
          ? space.guestAccess && guestSpaceIds.has(space.id)
          : space.visibility === 'public' || matched.length > 0;
        if (!canEnter) continue;
        result.push({
          ...space,
          myRole: isGuest ? 'guest'
            : matched.some(({ role }) => role === 'admin') ? 'admin' : matched.length ? 'member' : null,
          memberSubjects: members.length,
          appCount: appCounts.get(space.id) ?? 0,
        });
      }
      return result;
    });
  }

  private async memberLabels(tx: TenantTransaction, tenantId: string, members: MemberRow[]) {
    const labels = new Map<string, string>();
    const userIds = members.filter(({ subjectKind }) => subjectKind === 'user').map(({ subjectId }) => subjectId);
    if (userIds.length) {
      const rows = await tx.select({ id: users.id, email: users.email, displayName: users.displayName }).from(users).where(and(
        eq(users.tenantId, tenantId), sql`${users.id} IN (${sql.join(userIds.map((id) => sql`${id}`), sql`,`)})`,
      ));
      rows.forEach(({ id, email, displayName }) => labels.set(`user:${id}`, displayName ?? email));
    }
    const orgIds = members.filter(({ subjectKind }) => subjectKind === 'organization').map(({ subjectId }) => subjectId);
    if (orgIds.length) {
      const rows = await tx.select({ id: organizations.id, name: organizations.name }).from(organizations).where(and(
        eq(organizations.tenantId, tenantId), sql`${organizations.id} IN (${sql.join(orgIds.map((id) => sql`${id}`), sql`,`)})`,
      ));
      rows.forEach(({ id, name }) => labels.set(`organization:${id}`, name));
    }
    const groupIds = members.filter(({ subjectKind }) => subjectKind === 'group').map(({ subjectId }) => subjectId);
    if (groupIds.length) {
      const rows = await tx.select({ id: memberGroups.id, name: memberGroups.name }).from(memberGroups).where(and(
        eq(memberGroups.tenantId, tenantId), sql`${memberGroups.id} IN (${sql.join(groupIds.map((id) => sql`${id}`), sql`,`)})`,
      ));
      rows.forEach(({ id, name }) => labels.set(`group:${id}`, name));
    }
    return members.map((member) => ({
      ...member, label: labels.get(`${member.subjectKind}:${member.subjectId}`) ?? member.subjectId,
    }));
  }

  async getSpace(context: TenantContext, spaceId: string) {
    return withTenantTransaction(context, async (tx) => {
      const access = await this.authorization.spaceAccess(tx, context, spaceId);
      if (!access.canEnter && !access.canManageMetadata) throw new NotFoundException('无权限');
      const { space } = access;
      const members = await this.memberLabels(tx, context.tenantId, access.members);
      let spaceApps: { id: string; code: string; name: string }[] = [];
      let topics: (typeof spaceTopics.$inferSelect)[] = [];
      if (access.canEnter) {
        spaceApps = await tx.select({ id: apps.id, code: apps.code, name: apps.name, icon: apps.icon, sortOrder: apps.sortOrder }).from(apps).where(and(
          this.authorization.appScope(context, undefined), eq(apps.spaceId, spaceId), isNull(apps.deletedAt),
        )).orderBy(apps.sortOrder, apps.name, apps.id);
        topics = await tx.select().from(spaceTopics).where(and(
          eq(spaceTopics.tenantId, context.tenantId), eq(spaceTopics.spaceId, spaceId),
          isNull(spaceTopics.archivedAt),
        )).orderBy(sql`${spaceTopics.isDefault} DESC, ${spaceTopics.createdAt}, ${spaceTopics.id}`);
      }
      return {
        space, members, apps: spaceApps, topics,
        access: {
          canEnter: access.canEnter, isSpaceAdmin: access.isSpaceAdmin,
          isTenantAdmin: access.isTenantAdmin, canManageMetadata: access.canManageMetadata,
          matchedSubjects: access.matched.map(({ subjectKind, subjectId, role }) => ({ subjectKind, subjectId, role })),
        },
      };
    });
  }

  async patchSpace(context: TenantContext, spaceId: string, input: z.infer<typeof patchSpaceInput>) {
    return withTenantTransaction(context, async (tx) => {
      const access = await this.authorization.spaceAccess(tx, context, spaceId);
      if (!access.canManageMetadata || access.space.status !== 'active') throw new NotFoundException('无权限');
      if (input.coverRef !== undefined && input.coverRef !== null) {
        if (input.coverRef === 'upload') throw new BadRequestException('Use the cover upload endpoint');
        if (!input.coverRef.startsWith('preset:') || !coverPresets.includes(input.coverRef.slice(7))) {
          throw new BadRequestException('Unknown cover preset');
        }
      }
      const { visibility, ...rest } = input;
      const [row] = await tx.update(spaces).set({
        ...rest, ...(visibility ? { visibility } : {}), updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(spaces.tenantId, context.tenantId), eq(spaces.id, spaceId))).returning();
      await this.audit(tx, context, 'space.update', { spaceId },
        { fields: Object.keys(input) });
      if (visibility && visibility !== access.space.visibility) {
        await this.audit(tx, context, 'space.visibility.change', { spaceId },
          { from: access.space.visibility, to: visibility });
      }
      // N4 N1-20: a space-level search-scope change reaches the index
      // layer by enqueueing an application event for every live
      // application in the space; the indexer drops or rebuilds each
      // application's documents per the new designation.
      if (input.searchExcluded !== undefined && input.searchExcluded !== access.space.searchExcluded) {
        await writeTenantAudit(tx, context, 'space.search-scope.update', 'space', spaceId,
          { from: access.space.searchExcluded, to: input.searchExcluded });
        const members = await tx.select({ id: apps.id }).from(apps).where(and(
          eq(apps.tenantId, context.tenantId), eq(apps.spaceId, spaceId), isNull(apps.deletedAt),
        ));
        for (const member of members) {
          await enqueueSearchEvent(tx, context.tenantId, 'app', member.id);
        }
      }
      return row;
    });
  }

  /** CORE-B9 item 3: persist the space manager's app order. Every id
   * must name a live app of this space in this tenant; the position in
   * the list becomes apps.sort_order. Apps of the space that are not
   * listed keep their current sort_order. */
  async reorderSpaceApps(context: TenantContext, spaceId: string, input: z.infer<typeof appOrderInput>) {
    return withTenantTransaction(context, async (tx) => {
      const access = await this.authorization.spaceAccess(tx, context, spaceId);
      if (!access.canManageMetadata || access.space.status !== 'active') throw new NotFoundException('无权限');
      const members = await tx.select({ id: apps.id }).from(apps).where(and(
        eq(apps.tenantId, context.tenantId), eq(apps.spaceId, spaceId), isNull(apps.deletedAt),
      ));
      const memberIds = new Set(members.map((member) => member.id));
      if (input.appIds.some((id) => !memberIds.has(id))) {
        throw new BadRequestException('Every ordered app must belong to this space');
      }
      for (const [index, appId] of input.appIds.entries()) {
        await tx.update(apps).set({ sortOrder: index }).where(and(
          eq(apps.tenantId, context.tenantId), eq(apps.id, appId), eq(apps.spaceId, spaceId),
        ));
      }
      await this.audit(tx, context, 'space.apps.reorder', { spaceId }, { count: input.appIds.length });
      return { spaceId, ordered: input.appIds.length };
    });
  }

  async uploadCover(context: TenantContext, spaceId: string, input: z.infer<typeof coverInput>) {
    const data = Buffer.from(input.dataBase64, 'base64');
    if (!data.length || data.length > 5 * 1024 * 1024) throw new BadRequestException('Cover image must be at most 5MB');
    return withTenantTransaction(context, async (tx) => {
      const access = await this.authorization.spaceAccess(tx, context, spaceId);
      if (!access.canManageMetadata || access.space.status !== 'active') throw new NotFoundException('无权限');
      const sha256 = createHash('sha256').update(data).digest('hex');
      await tx.insert(spaceCovers).values({
        tenantId: context.tenantId, spaceId, contentType: input.contentType, data, sha256,
      }).onConflictDoUpdate({
        target: [spaceCovers.tenantId, spaceCovers.spaceId],
        set: { contentType: input.contentType, data, sha256, updatedAt: sql`clock_timestamp()` },
      });
      await tx.update(spaces).set({ coverRef: 'upload', updatedAt: sql`clock_timestamp()` })
        .where(and(eq(spaces.tenantId, context.tenantId), eq(spaces.id, spaceId)));
      await this.audit(tx, context, 'space.update', { spaceId }, { fields: ['cover'] });
      return { coverRef: 'upload', bytes: data.length };
    });
  }

  async getCover(context: TenantContext, spaceId: string) {
    return withTenantTransaction(context, async (tx) => {
      const access = await this.authorization.spaceAccess(tx, context, spaceId);
      if ((!access.canEnter && !access.canManageMetadata) || access.space.coverRef !== 'upload') {
        throw new NotFoundException('无权限');
      }
      const [cover] = await tx.select().from(spaceCovers).where(and(
        eq(spaceCovers.tenantId, context.tenantId), eq(spaceCovers.spaceId, spaceId),
      ));
      if (!cover) throw new NotFoundException('无权限');
      return new StreamableFile(cover.data, { type: cover.contentType, length: cover.data.length });
    });
  }

  async addMember(context: TenantContext, spaceId: string, input: z.infer<typeof memberInput>) {
    return withTenantTransaction(context, async (tx) => {
      const access = await this.authorization.spaceAccess(tx, context, spaceId);
      if (!access.canManageMetadata || access.space.status !== 'active') throw new NotFoundException('无权限');
      await this.authorization.validateDirectorySubject(tx, context,
        { kind: input.subjectKind, id: input.subjectId });
      const [row] = await tx.insert(spaceMembers).values({
        tenantId: context.tenantId, spaceId, subjectKind: input.subjectKind, subjectId: input.subjectId,
        role: input.role, includeDescendants: input.subjectKind === 'organization' ? input.includeDescendants : false,
      }).onConflictDoUpdate({
        target: [spaceMembers.tenantId, spaceMembers.spaceId, spaceMembers.subjectKind, spaceMembers.subjectId],
        // GPT R6C P1-01: a formal membership grant converts any temporary
        // elevation row into a regular membership -- the provenance flag
        // and expiry must be cleared, or the member would still lose
        // access at the original expiry and be swept by the worker.
        set: {
          role: input.role, includeDescendants: input.subjectKind === 'organization' ? input.includeDescendants : false,
          viaElevation: false, elevationExpiresAt: null,
        },
      }).returning();
      await this.audit(tx, context, 'space.members.change', { spaceId },
        { added: { kind: input.subjectKind, id: input.subjectId, role: input.role } });
      return row;
    });
  }

  async removeMember(context: TenantContext, spaceId: string, kind: string, subjectId: string) {
    return withTenantTransaction(context, async (tx) => {
      const access = await this.authorization.spaceAccess(tx, context, spaceId);
      if (!access.canManageMetadata || access.space.status !== 'active') throw new NotFoundException('无权限');
      const target = access.members.find(({ subjectKind, subjectId: id }) => subjectKind === kind && id === subjectId);
      if (!target) throw new NotFoundException('Member not found');
      if (target.role === 'admin'
        && access.members.filter(({ role }) => role === 'admin').length <= 1) {
        throw new ConflictException('A space must keep at least one admin');
      }
      await tx.delete(spaceMembers).where(and(
        eq(spaceMembers.tenantId, context.tenantId), eq(spaceMembers.spaceId, spaceId),
        eq(spaceMembers.subjectKind, target.subjectKind), eq(spaceMembers.subjectId, subjectId),
      ));
      await this.audit(tx, context, 'space.members.change', { spaceId },
        { removed: { kind, id: subjectId } });
      return { removed: true };
    });
  }

  async joinSpace(context: TenantContext, spaceId: string) {
    return withTenantTransaction(context, async (tx) => {
      const access = await this.authorization.spaceAccess(tx, context, spaceId);
      const { space } = access;
      if (space.status !== 'active') throw new NotFoundException('无权限');
      if (access.matched.length) return { joined: false, alreadyMember: true };
      if (space.visibility !== 'public' || space.lockMembership) throw new ForbiddenException('无权限');
      await tx.insert(spaceMembers).values({
        tenantId: context.tenantId, spaceId, subjectKind: 'user', subjectId: context.userId, role: 'member',
      }).onConflictDoNothing();
      await this.audit(tx, context, 'space.members.change', { spaceId }, { selfJoin: true });
      return { joined: true };
    });
  }

  async leaveSpace(context: TenantContext, spaceId: string) {
    return withTenantTransaction(context, async (tx) => {
      const access = await this.authorization.spaceAccess(tx, context, spaceId);
      const { space } = access;
      if (space.status !== 'active') throw new NotFoundException('无权限');
      if (space.lockMembership) throw new ForbiddenException('无权限');
      const own = access.members.find(({ subjectKind, subjectId }) =>
        subjectKind === 'user' && subjectId === context.userId);
      if (!own) return { left: false, note: 'Membership comes from an organization or group subject, not a direct entry.' };
      if (own.role === 'admin' && access.members.filter(({ role }) => role === 'admin').length <= 1) {
        throw new ConflictException('A space must keep at least one admin');
      }
      await tx.delete(spaceMembers).where(and(
        eq(spaceMembers.tenantId, context.tenantId), eq(spaceMembers.spaceId, spaceId),
        eq(spaceMembers.subjectKind, 'user'), eq(spaceMembers.subjectId, context.userId),
      ));
      await this.audit(tx, context, 'space.members.change', { spaceId }, { selfLeave: true });
      return { left: true };
    });
  }

  async elevate(context: TenantContext, spaceId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireTenantAdmin(tx, context);
      const access = await this.authorization.spaceAccess(tx, context, spaceId);
      const { space } = access;
      if (space.status !== 'active') throw new NotFoundException('无权限');
      if (space.visibility === 'public') return { elevated: false, reason: 'public-space' };
      if (access.matched.length) return { elevated: false, reason: 'already-member' };
      const expiresAt = new Date(Date.now() + elevationTtlHours() * 3600_000).toISOString();
      // GPT R6C P1-01: an expired elevation row may still be present (the
      // worker sweep is periodic), and a plain INSERT would collide with
      // it on the primary key, making re-elevation after expiry fail. The
      // only conflict reachable here is the caller's own expired elevation
      // (live memberships returned above as already-member), so renew that
      // row atomically; the WHERE guard ensures a live or regular row can
      // never be overwritten by this path.
      await tx.insert(spaceMembers).values({
        tenantId: context.tenantId, spaceId, subjectKind: 'user', subjectId: context.userId, role: 'member',
        viaElevation: true, elevationExpiresAt: expiresAt,
      }).onConflictDoUpdate({
        target: [spaceMembers.tenantId, spaceMembers.spaceId, spaceMembers.subjectKind, spaceMembers.subjectId],
        where: sql`${spaceMembers.viaElevation} AND ${spaceMembers.elevationExpiresAt} <= clock_timestamp()`,
        set: { role: 'member', viaElevation: true, elevationExpiresAt: expiresAt },
      });
      await this.audit(tx, context, 'space.elevate', { spaceId }, { expiresAt });
      const adminUsers = await this.expandSpaceUsers(tx, context.tenantId,
        access.members.filter(({ role }) => role === 'admin'));
      const eventId = randomUUID();
      for (const userId of adminUsers) {
        if (userId === context.userId) continue;
        await tx.insert(notifications).values({
          tenantId: context.tenantId, sourceType: 'SPACE', appId: null, recordId: null, eventId: null,
          userId, ruleKey: `space-elevation:${spaceId}`, title: 'Tenant admin joined a members-only space',
          body: `A tenant administrator used controlled elevation to join the space "${space.name}".`,
          sourceEventId: eventId, dedupKey: `space-elevation:${eventId}:${userId}`,
          eventType: 'SPACE_ELEVATION', targetRole: null, payload: { spaceId },
          occurredAt: new Date().toISOString(), emailState: 'skipped',
        }).onConflictDoNothing();
      }
      return { elevated: true, expiresAt };
    });
  }

  async revokeElevation(context: TenantContext, spaceId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireTenantAdmin(tx, context);
      const rows = await tx.delete(spaceMembers).where(and(
        eq(spaceMembers.tenantId, context.tenantId), eq(spaceMembers.spaceId, spaceId),
        eq(spaceMembers.subjectKind, 'user'), eq(spaceMembers.subjectId, context.userId),
        eq(spaceMembers.role, 'member'), eq(spaceMembers.viaElevation, true),
      )).returning({ subjectId: spaceMembers.subjectId });
      if (rows.length) await this.audit(tx, context, 'space.elevate.revoke', { spaceId }, {});
      return { revoked: rows.length > 0 };
    });
  }

  /** R6-6A worker sweep: drop elevation memberships whose expiry has
   * passed, recording each expiry in the space audit trail. */
  async expireElevations(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      const rows = await tx.delete(spaceMembers).where(and(
        eq(spaceMembers.tenantId, context.tenantId), eq(spaceMembers.viaElevation, true),
        sql`${spaceMembers.elevationExpiresAt} <= clock_timestamp()`,
      )).returning({
        spaceId: spaceMembers.spaceId, subjectId: spaceMembers.subjectId,
        elevationExpiresAt: spaceMembers.elevationExpiresAt,
      });
      for (const row of rows) {
        await tx.insert(spaceAuditEvents).values({
          tenantId: context.tenantId, spaceId: row.spaceId, appId: null, actorId: row.subjectId,
          action: 'space.elevate.expire',
          details: { expiredAt: row.elevationExpiresAt, sweep: 'worker' },
        });
      }
      return { expired: rows.length };
    });
  }

  async deleteSpace(context: TenantContext, spaceId: string) {
    return withTenantTransaction(context, async (tx) => {
      const access = await this.authorization.spaceAccess(tx, context, spaceId);
      if (!access.canManageMetadata || access.space.status !== 'active') throw new NotFoundException('无权限');
      const [row] = await tx.update(spaces).set({
        status: 'deleted', deletedAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(spaces.tenantId, context.tenantId), eq(spaces.id, spaceId))).returning();
      await this.audit(tx, context, 'space.delete', { spaceId }, { name: access.space.name });
      return row;
    });
  }

  async listDeletedSpaces(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireTenantAdmin(tx, context);
      const rows = await tx.select().from(spaces).where(and(
        eq(spaces.tenantId, context.tenantId), eq(spaces.status, 'deleted'),
      )).orderBy(sql`${spaces.deletedAt} DESC`);
      const result = [];
      for (const space of rows) {
        const assigned = await tx.select({ id: apps.id }).from(apps)
          .where(and(eq(apps.tenantId, context.tenantId), eq(apps.spaceId, space.id)));
        const deletedAt = space.deletedAt ? Date.parse(space.deletedAt) : 0;
        result.push({
          ...space, appCount: assigned.length,
          restoreDeadline: new Date(deletedAt + restoreWindowMs).toISOString(),
          restorable: Date.now() - deletedAt <= restoreWindowMs,
        });
      }
      return result;
    });
  }

  async restoreSpace(context: TenantContext, spaceId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireTenantAdmin(tx, context);
      const access = await this.authorization.spaceAccess(tx, context, spaceId);
      const { space } = access;
      if (space.status !== 'deleted' || !space.deletedAt) throw new NotFoundException('无权限');
      if (Date.now() - Date.parse(space.deletedAt) > restoreWindowMs) {
        throw new BadRequestException('The 14-day restore window has passed; the space can only be purged.');
      }
      const [row] = await tx.update(spaces).set({
        status: 'active', deletedAt: null, updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(spaces.tenantId, context.tenantId), eq(spaces.id, spaceId))).returning();
      await this.audit(tx, context, 'space.restore', { spaceId }, {});
      return row;
    });
  }

  async purgeSpace(context: TenantContext, spaceId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireTenantAdmin(tx, context);
      const access = await this.authorization.spaceAccess(tx, context, spaceId);
      if (access.space.status !== 'deleted') throw new NotFoundException('无权限');
      const assigned = await tx.select({ id: apps.id, name: apps.name, archivedAt: apps.archivedAt, deletedAt: apps.deletedAt })
        .from(apps).where(and(eq(apps.tenantId, context.tenantId), eq(apps.spaceId, spaceId)));
      if (assigned.length) {
        throw new ConflictException({
          message: 'Every app must be moved out, moved to no space, or archived and detached before purge',
          apps: assigned,
        });
      }
      const fileCleanupTasks = await this.postFiles().snapshotPurgeTasks(tx, context, spaceId);
      await tx.delete(spaces).where(and(eq(spaces.tenantId, context.tenantId), eq(spaces.id, spaceId)));
      await this.audit(tx, context, 'space.purge', { spaceId }, { name: access.space.name });
      return { purged: true, fileCleanupTasks };
    });
  }

  private async requireEnterable(tx: TenantTransaction, context: TenantContext, spaceId: string) {
    const access = await this.authorization.spaceAccess(tx, context, spaceId);
    if (!access.canEnter || access.space.status !== 'active') throw new NotFoundException('无权限');
    return access;
  }

  private async topicRow(tx: TenantTransaction, tenantId: string, spaceId: string, topicId: string) {
    const [topic] = await tx.select().from(spaceTopics).where(and(
      eq(spaceTopics.tenantId, tenantId), eq(spaceTopics.spaceId, spaceId), eq(spaceTopics.id, topicId),
      isNull(spaceTopics.archivedAt),
    ));
    if (!topic) throw new NotFoundException('无权限');
    return topic;
  }

  async createTopic(context: TenantContext, spaceId: string, input: z.infer<typeof topicInput>) {
    return withTenantTransaction(context, async (tx) => {
      const access = await this.requireEnterable(tx, context, spaceId);
      if (!access.space.portalMultiTopic) {
        throw new BadRequestException('Multi-topic is disabled for this space');
      }
      const [topic] = await tx.insert(spaceTopics).values({
        tenantId: context.tenantId, spaceId, title: input.title, createdBy: context.userId,
      }).returning();
      return topic;
    });
  }

  async archiveTopic(context: TenantContext, spaceId: string, topicId: string) {
    return withTenantTransaction(context, async (tx) => {
      const access = await this.requireEnterable(tx, context, spaceId);
      const topic = await this.topicRow(tx, context.tenantId, spaceId, topicId);
      if (topic.isDefault) throw new BadRequestException('The default topic cannot be archived');
      if (topic.createdBy !== context.userId && !access.canManageMetadata) throw new ForbiddenException('无权限');
      await tx.update(spaceTopics).set({ archivedAt: sql`clock_timestamp()` }).where(and(
        eq(spaceTopics.tenantId, context.tenantId), eq(spaceTopics.spaceId, spaceId), eq(spaceTopics.id, topicId),
      ));
      return { archived: true };
    });
  }

  /**
   * R4-06 embed write-time gate: the target must exist in the published
   * configuration (and, for space-bound apps, the poster must be able to
   * enter that space — otherwise existence itself would leak). Read-time
   * authorization is re-evaluated per reader by the embed data endpoint.
   */
  private async validateEmbeds(tx: TenantTransaction, context: TenantContext, embeds: TopicEmbed[]) {
    for (const embed of embeds) {
      const [app] = await tx.select({
        id: apps.id, spaceId: apps.spaceId, publishedSchemaVersion: apps.publishedSchemaVersion,
      }).from(apps).where(and(
        eq(apps.tenantId, context.tenantId), eq(apps.id, embed.appId), isNull(apps.deletedAt),
      ));
      if (!app) throw new BadRequestException('Embed target app does not exist');
      if (app.spaceId) {
        const access = await this.authorization.spaceAccess(tx, context, app.spaceId);
        if (!access.canEnter) throw new BadRequestException('Embed target app does not exist');
      }
      const [version] = await tx.select({
        chartConfiguration: appVersions.chartConfiguration,
        viewConfiguration: appVersions.viewConfiguration,
      }).from(appVersions).where(and(
        eq(appVersions.tenantId, context.tenantId), eq(appVersions.appId, embed.appId),
        eq(appVersions.version, app.publishedSchemaVersion),
      ));
      if (!version) throw new BadRequestException('Embed target app has no published version');
      if (embed.kind === 'chart'
        && !version.chartConfiguration.charts.some(({ id }) => id === embed.chartId)) {
        throw new BadRequestException('Embed chart does not exist in the published configuration');
      }
      if (embed.viewId
        && !version.viewConfiguration.views.some(({ id }) => id === embed.viewId)) {
        throw new BadRequestException('Embed view does not exist in the published configuration');
      }
    }
  }

  async listPosts(context: TenantContext, spaceId: string, topicId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireEnterable(tx, context, spaceId);
      await this.topicRow(tx, context.tenantId, spaceId, topicId);
      const rows = await tx.select({
        id: spaceTopicPosts.id, authorId: spaceTopicPosts.authorId, authorEmail: users.email, authorName: users.displayName,
        body: spaceTopicPosts.body, embeds: spaceTopicPosts.embeds,
        createdAt: spaceTopicPosts.createdAt, updatedAt: spaceTopicPosts.updatedAt,
      }).from(spaceTopicPosts).innerJoin(users, and(
        eq(users.tenantId, spaceTopicPosts.tenantId), eq(users.id, spaceTopicPosts.authorId),
      )).where(and(
        eq(spaceTopicPosts.tenantId, context.tenantId), eq(spaceTopicPosts.spaceId, spaceId),
        eq(spaceTopicPosts.topicId, topicId), isNull(spaceTopicPosts.deletedAt),
      )).orderBy(sql`${spaceTopicPosts.createdAt} DESC, ${spaceTopicPosts.id} DESC`).limit(100);
      const reactions = rows.length ? await tx.select().from(spaceTopicReactions).where(and(
        eq(spaceTopicReactions.tenantId, context.tenantId), eq(spaceTopicReactions.spaceId, spaceId),
        eq(spaceTopicReactions.topicId, topicId),
        sql`${spaceTopicReactions.postId} IN (${sql.join(rows.map(({ id }) => sql`${id}`), sql`,`)})`,
      )) : [];
      const attachments = await this.postFiles().listForPosts(tx, context.tenantId, rows.map(({ id }) => id));
      return rows.map((row) => ({
        ...row,
        attachments: attachments.get(row.id) ?? [],
        reactions: reactions.filter(({ postId }) => postId === row.id)
          .map(({ userId, emoji }) => ({ userId, emoji, mine: userId === context.userId })),
      })).reverse();
    });
  }

  async createPost(context: TenantContext, spaceId: string, topicId: string, input: z.infer<typeof postInput>) {
    const body = sanitizeRichText(input.body);
    if (!body) throw new BadRequestException('Post body is empty');
    return withTenantTransaction(context, async (tx) => {
      await this.requireEnterable(tx, context, spaceId);
      await this.topicRow(tx, context.tenantId, spaceId, topicId);
      if (input.embeds?.length) await this.validateEmbeds(tx, context, input.embeds);
      const [post] = await tx.insert(spaceTopicPosts).values({
        tenantId: context.tenantId, spaceId, topicId, authorId: context.userId, body,
        embeds: input.embeds ?? [],
      }).returning();
      if (input.attachmentIds?.length) {
        await this.postFiles().activate(tx, context, spaceId, topicId, post.id, input.attachmentIds);
      }
      return post;
    });
  }

  async patchPost(context: TenantContext, spaceId: string, topicId: string, postId: string,
    input: z.infer<typeof postPatch>) {
    const body = sanitizeRichText(input.body);
    if (!body) throw new BadRequestException('Post body is empty');
    return withTenantTransaction(context, async (tx) => {
      const access = await this.requireEnterable(tx, context, spaceId);
      const [post] = await tx.select().from(spaceTopicPosts).where(and(
        eq(spaceTopicPosts.tenantId, context.tenantId), eq(spaceTopicPosts.spaceId, spaceId),
        eq(spaceTopicPosts.topicId, topicId), eq(spaceTopicPosts.id, postId), isNull(spaceTopicPosts.deletedAt),
      ));
      if (!post) throw new NotFoundException('无权限');
      if (post.authorId !== context.userId && !access.canManageMetadata) throw new ForbiddenException('无权限');
      if (input.embeds?.length) await this.validateEmbeds(tx, context, input.embeds);
      const [row] = await tx.update(spaceTopicPosts).set({
        body, updatedAt: sql`clock_timestamp()`,
        ...(input.embeds !== undefined ? { embeds: input.embeds } : {}),
      }).where(and(
        eq(spaceTopicPosts.tenantId, context.tenantId), eq(spaceTopicPosts.id, postId),
      )).returning();
      if (input.attachmentIds !== undefined) {
        await this.postFiles().syncPostAttachments(tx, context, spaceId, topicId, postId, input.attachmentIds);
      }
      return row;
    });
  }

  async deletePost(context: TenantContext, spaceId: string, topicId: string, postId: string) {
    return withTenantTransaction(context, async (tx) => {
      const access = await this.requireEnterable(tx, context, spaceId);
      const [post] = await tx.select().from(spaceTopicPosts).where(and(
        eq(spaceTopicPosts.tenantId, context.tenantId), eq(spaceTopicPosts.spaceId, spaceId),
        eq(spaceTopicPosts.topicId, topicId), eq(spaceTopicPosts.id, postId), isNull(spaceTopicPosts.deletedAt),
      ));
      if (!post) throw new NotFoundException('无权限');
      if (post.authorId !== context.userId && !access.canManageMetadata) throw new ForbiddenException('无权限');
      await this.postFiles().releasePostAttachments(tx, context, spaceId, topicId, postId);
      await tx.update(spaceTopicPosts).set({ deletedAt: sql`clock_timestamp()` }).where(and(
        eq(spaceTopicPosts.tenantId, context.tenantId), eq(spaceTopicPosts.id, postId),
      ));
      return { deleted: true };
    });
  }

  async toggleReaction(context: TenantContext, spaceId: string, topicId: string, postId: string,
    input: z.infer<typeof reactionInput>) {
    if (/[\u0000-\u0020\u007f]/.test(input.emoji)) throw new BadRequestException('Invalid reaction');
    return withTenantTransaction(context, async (tx) => {
      await this.requireEnterable(tx, context, spaceId);
      const [post] = await tx.select({ id: spaceTopicPosts.id }).from(spaceTopicPosts).where(and(
        eq(spaceTopicPosts.tenantId, context.tenantId), eq(spaceTopicPosts.spaceId, spaceId),
        eq(spaceTopicPosts.topicId, topicId), eq(spaceTopicPosts.id, postId), isNull(spaceTopicPosts.deletedAt),
      ));
      if (!post) throw new NotFoundException('无权限');
      const scope = and(
        eq(spaceTopicReactions.tenantId, context.tenantId), eq(spaceTopicReactions.postId, postId),
        eq(spaceTopicReactions.userId, context.userId), eq(spaceTopicReactions.emoji, input.emoji),
      );
      const [existing] = await tx.select().from(spaceTopicReactions).where(scope);
      if (existing) {
        await tx.delete(spaceTopicReactions).where(scope);
        return { reacted: false };
      }
      await tx.insert(spaceTopicReactions).values({
        tenantId: context.tenantId, spaceId, topicId, postId, userId: context.userId, emoji: input.emoji,
      });
      return { reacted: true };
    });
  }

  async notifyMembers(context: TenantContext, spaceId: string, topicId: string,
    input: z.infer<typeof notifyInput>) {
    return withTenantTransaction(context, async (tx) => {
      const access = await this.requireEnterable(tx, context, spaceId);
      await this.topicRow(tx, context.tenantId, spaceId, topicId);
      const memberUsers = await this.expandSpaceUsers(tx, context.tenantId, access.members);
      const recipients = [...new Set(input.userIds)].filter((id) => id !== context.userId);
      const outsiders = recipients.filter((id) => !memberUsers.has(id));
      if (outsiders.length) throw new BadRequestException('Recipients must be space members');
      const eventId = randomUUID();
      let inserted = 0;
      for (const userId of recipients) {
        const result = await tx.insert(notifications).values({
          tenantId: context.tenantId, sourceType: 'SPACE', appId: null, recordId: null, eventId: null,
          userId, ruleKey: `space-topic:${topicId}`, title: `Reminder in space "${access.space.name}"`,
          body: input.message ?? 'You were mentioned in a space topic.',
          sourceEventId: eventId, dedupKey: `space-notify:${eventId}:${userId}`,
          eventType: 'SPACE_TOPIC_NOTIFY', targetRole: null,
          payload: { spaceId, topicId }, occurredAt: new Date().toISOString(), emailState: 'skipped',
        }).onConflictDoNothing();
        inserted += result.rowCount ?? 0;
      }
      return { notified: inserted };
    });
  }

  /** Move precheck (contract II R-B4): every item computed live, nothing cached. */
  async movePrecheck(context: TenantContext, appId: string, targetSpaceId: string | null) {
    return withTenantTransaction(context, async (tx) => {
      const { app } = await this.moveGate(tx, context, appId, targetSpaceId);
      const sourceMembers = app.spaceId ? await this.membersOf(tx, context.tenantId, app.spaceId) : [];
      const [sourceSpace] = app.spaceId ? await tx.select().from(spaces).where(and(
        eq(spaces.tenantId, context.tenantId), eq(spaces.id, app.spaceId),
      )) : [];
      const targetMembers = targetSpaceId ? await this.membersOf(tx, context.tenantId, targetSpaceId) : [];
      const [targetSpace] = targetSpaceId ? await tx.select().from(spaces).where(and(
        eq(spaces.tenantId, context.tenantId), eq(spaces.id, targetSpaceId),
      )) : [];
      const sourceUsers = await this.boundaryUsers(tx, context.tenantId, sourceSpace ?? null, sourceMembers);
      const targetUsers = await this.boundaryUsers(tx, context.tenantId, targetSpace ?? null, targetMembers);
      const gaining = [...targetUsers].filter((id) => !sourceUsers.has(id)).length;
      const losing = [...sourceUsers].filter((id) => !targetUsers.has(id)).length;
      const tokenRows = await tx.select({
        issuedBy: apiTokens.issuedBy, email: users.email, count: sql<string>`count(*)::text`,
      }).from(apiTokens).innerJoin(users, and(
        eq(users.tenantId, apiTokens.tenantId), eq(users.id, apiTokens.issuedBy),
      )).where(and(
        eq(apiTokens.tenantId, context.tenantId), eq(apiTokens.appId, appId), isNull(apiTokens.revokedAt),
      )).groupBy(apiTokens.issuedBy, users.email);
      const [rulesAsSource] = await tx.select({ count: sql<string>`count(*)::text` }).from(automationRules)
        .where(and(eq(automationRules.tenantId, context.tenantId), eq(automationRules.appId, appId),
          isNull(automationRules.archivedAt)));
      const grants = await tx.select({
        id: automationGrants.id, sourceAppId: automationGrants.sourceAppId,
        targetAppIds: automationGrants.targetAppIds, revokedAt: automationGrants.revokedAt,
      }).from(automationGrants).where(eq(automationGrants.tenantId, context.tenantId));
      const grantsAsSource = grants.filter(({ sourceAppId, revokedAt }) => sourceAppId === appId && !revokedAt).length;
      const grantsAsTarget = grants.filter(({ targetAppIds, revokedAt }) => !revokedAt && targetAppIds.includes(appId)).length;
      const runtimeRefs = await tx.select({ appId: recordReferences.appId }).from(recordReferences).where(and(
        eq(recordReferences.tenantId, context.tenantId), eq(recordReferences.targetAppId, appId),
      ));
      const schemaRefs = await tx.select({ appId: fields.appId }).from(fields).where(and(
        eq(fields.tenantId, context.tenantId),
        sql`(${fields.lookup}->>'appId' = ${appId} OR ${fields.related}->>'appId' = ${appId})`,
      ));
      const inboundIds = [...new Set([...runtimeRefs, ...schemaRefs].map(({ appId: id }) => id))]
        .filter((id) => id !== appId);
      const inbound = inboundIds.length ? await tx.select({ id: apps.id, name: apps.name }).from(apps).where(and(
        eq(apps.tenantId, context.tenantId),
        sql`${apps.id} IN (${sql.join(inboundIds.map((id) => sql`${id}`), sql`,`)})`,
      )) : [];
      return {
        appId, fromSpaceId: app.spaceId, toSpaceId: targetSpaceId,
        aclImpact: {
          boundaryGaining: gaining, boundaryLosing: losing,
          basis: 'space-boundary membership only; per-user AppACL/record/field ACLs still apply unchanged',
        },
        apiTokenIssuers: tokenRows.map(({ issuedBy, email, count }) => ({ userId: issuedBy, email, activeTokens: Number(count) })),
        automation: {
          rulesAsSource: Number(rulesAsSource.count), grantsAsSource, grantsAsTarget,
          note: 'grants revalidate against the new boundary before every execution; failures pause the rule pending reauthorization',
        },
        inboundReferences: inbound.map(({ id, name }) => ({ appId: id, appName: name })),
        portalWidgets: 'none (configurable portal widgets arrive in R4)',
        search: 'space filtering happens at query time; the move takes effect immediately with no index rebuild',
        notificationsAndTempLinks: 'already-issued attachment temp links keep their own expiry; new reads follow the new boundary',
        inFlight: 'requests already running finish under the authorization snapshot taken at entry, or are rejected at the next revalidation point',
      };
    });
  }

  /**
   * Gate shared by precheck and move: the actor must manage the app under the
   * current boundary, or be a tenant admin doing a disposition move out of a
   * deleted space. Returns the raw app row (loaded without the boundary).
   */
  private async moveGate(tx: TenantTransaction, context: TenantContext, appId: string,
    targetSpaceId: string | null) {
    const [app] = await tx.select().from(apps).where(and(
      eq(apps.tenantId, context.tenantId), eq(apps.id, appId),
    )).for('update');
    if (!app || app.deletedAt) throw new NotFoundException('无权限');
    const [manageable] = await tx.select({ id: apps.id }).from(apps).where(and(
      this.authorization.appManagementScope(context), eq(apps.id, appId), isNull(apps.deletedAt),
    ));
    let disposition = false;
    if (!manageable) {
      const [member] = await tx.select({ isAdmin: tenantMembers.isAdmin }).from(tenantMembers).where(and(
        eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
        isNull(tenantMembers.disabledAt),
      ));
      const [source] = app.spaceId ? await tx.select().from(spaces).where(and(
        eq(spaces.tenantId, context.tenantId), eq(spaces.id, app.spaceId),
      )) : [];
      disposition = Boolean(member?.isAdmin && source && source.status === 'deleted');
      if (!disposition) throw new NotFoundException('无权限');
    }
    if (!disposition && app.spaceId) {
      // GPT R3 P0-01: holding app manage rights is not enough to move an app
      // across a space boundary -- widening or narrowing who can reach the
      // app is a space-administration act on BOTH sides of the move.
      const sourceAccess = await this.authorization.spaceAccess(tx, context, app.spaceId);
      if (!sourceAccess.isSpaceAdmin && !sourceAccess.isTenantAdmin) {
        throw new NotFoundException('无权限');
      }
    }
    if (targetSpaceId) {
      const [target] = await tx.select().from(spaces).where(and(
        eq(spaces.tenantId, context.tenantId), eq(spaces.id, targetSpaceId),
      )).for('update');
      if (!target) throw new NotFoundException('Target space not found');
      if (target.status !== 'active') throw new BadRequestException('Target space is not active');
      if (!disposition) {
        const access = await this.authorization.spaceAccess(tx, context, targetSpaceId);
        if (!access.isSpaceAdmin && !access.isTenantAdmin) {
          if (!access.canEnter) throw new NotFoundException('无权限');
          throw new ForbiddenException('Space admin rights are required to move an app into this space');
        }
      }
    }
    return { app, disposition };
  }

  async moveApp(context: TenantContext, appId: string, input: z.infer<typeof moveInput>) {
    return withTenantTransaction(context, async (tx) => {
      const { app } = await this.moveGate(tx, context, appId, input.targetSpaceId);
      const [prior] = await tx.select({ details: spaceAuditEvents.details }).from(spaceAuditEvents).where(and(
        eq(spaceAuditEvents.tenantId, context.tenantId), eq(spaceAuditEvents.appId, appId),
        eq(spaceAuditEvents.action, 'app.move'),
        sql`${spaceAuditEvents.details}->>'moveId' = ${input.moveId}`,
      ));
      if (prior) {
        return { ...(prior.details as Record<string, unknown>), replayed: true };
      }
      if ((app.spaceId ?? null) !== input.expectedSpaceId) {
        throw new ConflictException('The app has moved since the precheck; run the precheck again');
      }
      const precheck = await this.movePrecheckInTx(tx, context, app, input.targetSpaceId);
      const precheckHash = createHash('sha256').update(JSON.stringify(precheck)).digest('hex');
      await tx.update(apps).set({ spaceId: input.targetSpaceId }).where(and(
        eq(apps.tenantId, context.tenantId), eq(apps.id, appId),
      ));
      const spaceFacts = async (spaceId: string | null) => {
        if (!spaceId) return { name: null, status: null };
        const [row] = await tx.select({ name: spaces.name, status: spaces.status }).from(spaces)
          .where(and(eq(spaces.tenantId, context.tenantId), eq(spaces.id, spaceId)));
        return { name: row?.name ?? null, status: row?.status ?? null };
      };
      const fromFacts = await spaceFacts(app.spaceId ?? null);
      const toFacts = await spaceFacts(input.targetSpaceId);
      const result = {
        appId, fromSpaceId: app.spaceId, toSpaceId: input.targetSpaceId, moveId: input.moveId,
        fromSpaceName: fromFacts.name, fromSpaceStatus: fromFacts.status,
        toSpaceName: toFacts.name, toSpaceStatus: toFacts.status,
        appStatus: app.activationState,
        boundaryGaining: precheck.boundaryGaining, boundaryLosing: precheck.boundaryLosing,
      };
      await this.audit(tx, context, 'app.move', { spaceId: input.targetSpaceId, appId },
        { ...result, precheckHash });
      return { ...result, replayed: false };
    });
  }

  /** Precheck core reused by moveApp inside its transaction (app already locked). */
  private async movePrecheckInTx(tx: TenantTransaction, context: TenantContext,
    app: typeof apps.$inferSelect, targetSpaceId: string | null) {
    const sourceMembers = app.spaceId ? await this.membersOf(tx, context.tenantId, app.spaceId) : [];
    const [sourceSpace] = app.spaceId ? await tx.select().from(spaces).where(and(
      eq(spaces.tenantId, context.tenantId), eq(spaces.id, app.spaceId),
    )) : [];
    const targetMembers = targetSpaceId ? await this.membersOf(tx, context.tenantId, targetSpaceId) : [];
    const [targetSpace] = targetSpaceId ? await tx.select().from(spaces).where(and(
      eq(spaces.tenantId, context.tenantId), eq(spaces.id, targetSpaceId),
    )) : [];
    const sourceUsers = await this.boundaryUsers(tx, context.tenantId, sourceSpace ?? null, sourceMembers);
    const targetUsers = await this.boundaryUsers(tx, context.tenantId, targetSpace ?? null, targetMembers);
    return {
      boundaryGaining: [...targetUsers].filter((id) => !sourceUsers.has(id)).length,
      boundaryLosing: [...sourceUsers].filter((id) => !targetUsers.has(id)).length,
    };
  }
}

@ApiTags('spaces')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller()
export class SpacesController {
  constructor(private readonly spacesService: SpacesService, private readonly sample: SamplePolicy) {}

  @Get('spaces/directory')
  @GuestAccessible()
  directory(@AuthenticatedTenant() context: TenantContext) {
    return this.spacesService.directory(context);
  }

  @Post('spaces')
  create(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.spacesService.createSpace(context, parseInput(createSpaceInput, body));
  }

  @Get('spaces')
  @GuestAccessible()
  list(@AuthenticatedTenant() context: TenantContext) {
    return this.spacesService.listSpaces(context);
  }

  @Get('admin/deleted-spaces')
  deleted(@AuthenticatedTenant() context: TenantContext) {
    return this.spacesService.listDeletedSpaces(context);
  }

  @Get('spaces/:id')
  @GuestAccessible()
  get(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.spacesService.getSpace(context, parseInput(identifier, id));
  }

  @Patch('spaces/:id')
  patch(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    return this.spacesService.patchSpace(context, parseInput(identifier, id), parseInput(patchSpaceInput, body));
  }

  @Patch('spaces/:id/apps/order')
  reorderApps(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    return this.spacesService.reorderSpaceApps(context, parseInput(identifier, id), parseInput(appOrderInput, body));
  }

  @Post('spaces/:id/cover')
  uploadCover(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    return this.spacesService.uploadCover(context, parseInput(identifier, id), parseInput(coverInput, body));
  }

  @Get('spaces/:id/cover')
  @GuestAccessible()
  cover(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.spacesService.getCover(context, parseInput(identifier, id));
  }

  @Post('spaces/:id/members')
  addMember(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    return this.spacesService.addMember(context, parseInput(identifier, id), parseInput(memberInput, body));
  }

  @Delete('spaces/:id/members/:kind/:subjectId')
  removeMember(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string,
    @Param('kind') kind: string, @Param('subjectId') subjectId: string) {
    return this.spacesService.removeMember(context, parseInput(identifier, id),
      parseInput(subjectKind, kind), parseInput(identifier, subjectId));
  }

  @Post('spaces/:id/join')
  join(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.spacesService.joinSpace(context, parseInput(identifier, id));
  }

  @Post('spaces/:id/leave')
  leave(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.spacesService.leaveSpace(context, parseInput(identifier, id));
  }

  @Post('spaces/:id/elevate')
  elevate(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.spacesService.elevate(context, parseInput(identifier, id));
  }

  @Delete('spaces/:id/elevate')
  revokeElevation(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.spacesService.revokeElevation(context, parseInput(identifier, id));
  }

  @Delete('spaces/:id')
  remove(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.spacesService.deleteSpace(context, parseInput(identifier, id));
  }

  @Post('spaces/:id/restore')
  restore(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.spacesService.restoreSpace(context, parseInput(identifier, id));
  }

  @Post('spaces/:id/purge')
  purge(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.spacesService.purgeSpace(context, parseInput(identifier, id));
  }

  @Post('spaces/:id/topics')
  async createTopic(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    // Guest-auth fix (2026-12-15): aligned with record comments -- the
    // sample guest is read-only in space discussions.
    await this.sample.assertNotGuest(context, 'トピックの作成');
    return this.spacesService.createTopic(context, parseInput(identifier, id), parseInput(topicInput, body));
  }

  @Delete('spaces/:id/topics/:topicId')
  archiveTopic(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string,
    @Param('topicId') topicId: string) {
    return this.spacesService.archiveTopic(context, parseInput(identifier, id), parseInput(identifier, topicId));
  }

  @Get('spaces/:id/topics/:topicId/posts')
  @GuestAccessible()
  posts(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string,
    @Param('topicId') topicId: string) {
    return this.spacesService.listPosts(context, parseInput(identifier, id), parseInput(identifier, topicId));
  }

  @Post('spaces/:id/topics/:topicId/posts')
  @GuestAccessible()
  async createPost(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string,
    @Param('topicId') topicId: string, @Body() body: unknown) {
    await this.sample.assertNotGuest(context, '投稿');
    return this.spacesService.createPost(context, parseInput(identifier, id),
      parseInput(identifier, topicId), parseInput(postInput, body));
  }

  @Patch('spaces/:id/topics/:topicId/posts/:postId')
  @GuestAccessible()
  async patchPost(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string,
    @Param('topicId') topicId: string, @Param('postId') postId: string, @Body() body: unknown) {
    await this.sample.assertNotGuest(context, '投稿の編集');
    return this.spacesService.patchPost(context, parseInput(identifier, id),
      parseInput(identifier, topicId), parseInput(identifier, postId), parseInput(postPatch, body));
  }

  @Delete('spaces/:id/topics/:topicId/posts/:postId')
  deletePost(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string,
    @Param('topicId') topicId: string, @Param('postId') postId: string) {
    return this.spacesService.deletePost(context, parseInput(identifier, id),
      parseInput(identifier, topicId), parseInput(identifier, postId));
  }

  @Post('spaces/:id/topics/:topicId/posts/:postId/reactions')
  react(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string,
    @Param('topicId') topicId: string, @Param('postId') postId: string, @Body() body: unknown) {
    return this.spacesService.toggleReaction(context, parseInput(identifier, id),
      parseInput(identifier, topicId), parseInput(identifier, postId), parseInput(reactionInput, body));
  }

  @Post('spaces/:id/topics/:topicId/notify')
  notify(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string,
    @Param('topicId') topicId: string, @Body() body: unknown) {
    return this.spacesService.notifyMembers(context, parseInput(identifier, id),
      parseInput(identifier, topicId), parseInput(notifyInput, body));
  }

  @Post('apps/:appId/move-space/precheck')
  movePrecheck(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Body() body: unknown) {
    const input = parseInput(movePrecheckInput, body);
    return this.spacesService.movePrecheck(context, parseInput(identifier, appId), input.targetSpaceId);
  }

  @Post('apps/:appId/move-space')
  move(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown) {
    return this.spacesService.moveApp(context, parseInput(identifier, appId), parseInput(moveInput, body));
  }
}
