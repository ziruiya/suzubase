// Batch 4: X-C1 People + X-C2 direct messages (freeze basis:
// BATCH4-SEG0-EVIDENCE-20261212 + ledger freeze rulings, 2026-12-12).
//
// Frozen shape, as measured on the kintone trial (measured form wins
// over the brief draft wherever they differ):
//  - A member page shows the directory profile fields only (profile
//    item extension is X-S7, frozen, NOT absorbed here).
//  - Posts have NO visibility scoping: the kintone "addressee" is an
//    @mention, not access control. Posts have NO edit path; the
//    author may delete (soft). Comments nest under posts and are
//    deletable by their author. Likes toggle and the liker list is
//    visible. Follows are free: no approval state, no pending queue.
//  - Direct messages are 1-to-1 only, entered from the peer's page;
//    there is NO standalone inbox surface. Deletion is single-sided
//    (a per-member hide row; the peer keeps everything). Attachments
//    ride the people file domain below. Administrators have NO read
//    surface for message bodies anywhere in this module.
//  - Guests are NOT part of X-C (they are space-scoped invitees with
//    no tenant-level presence). A deactivated member's X-C surface is
//    frozen -- page unreachable, cannot be followed or messaged --
//    while their content is retained untouched; a message peer keeps
//    read access to the shared history. Deactivation handover never
//    covers these social assets.
//  - Both surfaces share ONE feature gate entry, xc-people-messages
//    (factory state available). Gate off = surfaces invisible (404,
//    the API form of the kintone redirect) and data retained.
//  - Arrival rides the existing notification center as sourceType
//    'PEOPLE' via the dedup direct-insert form (SYSTEM / SPACE
//    precedent; mergeNotification stays RECORD-only). X-C
//    notifications never send email (emailState 'skipped'; direct
//    messages never touch SMTP / the mail relay at all).
import { randomUUID } from 'node:crypto';
import {
  BadRequestException, Body, Controller, Delete, Get, Header, Injectable, NotFoundException,
  Param, Post, Put, Query, StreamableFile, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import {
  and, eq, groupMembers, inArray, isNull, notifications, organizations, peopleCommentMentions, peopleComments,
  peopleConversations, peopleFiles, peopleFollows, peopleLikes, peopleMessageAttachments,
  peopleMessageHides, peopleMessages, peoplePostMentions, peoplePosts, spaceMembers, spaces, sql, tenantMembers, users,
  withTenantTransaction, type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import { z } from 'zod';
import { AuthorizationService } from './authorization';
import { FeatureGateService } from './feature-gates';
import { attachmentTypes, hasSignature, maxAttachmentBytes } from './files';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { peopleAttachmentKey, localAttachmentStorage } from './storage';
import { identifier, parseInput } from './validation';

export const XC_FEATURE_ID = 'xc-people-messages';
export const peopleMessageAttachmentLimit = 10;

const bodyText = z.string().min(1).max(4000);
const mentionIds = z.array(identifier).max(30).optional();
const postInput = z.strictObject({ body: bodyText, mentionUserIds: mentionIds });
const commentInput = z.strictObject({ body: bodyText, mentionUserIds: mentionIds });
const messageInput = z.strictObject({
  body: bodyText, attachmentFileIds: z.array(identifier).max(peopleMessageAttachmentLimit).optional(),
});
const pageQuery = z.strictObject({ after: identifier.optional() });
const threadQuery = z.strictObject({ before: identifier.optional() });
const uploadInput = z.strictObject({
  name: z.string().min(1).max(240).refine((name) => !/[\x00-\x1f\x7f\\\p{Surrogate}]/u.test(name)),
  type: z.enum(attachmentTypes),
});

const memberView = z.object({
  userId: identifier, displayName: z.string().nullable(), email: z.string(),
  organizationName: z.string().nullable(), following: z.boolean(),
  // CORE-B9 item 5 (audit U-06 / B5 section 6-1): the spaces this
  // member belongs to, restricted to spaces the viewer may enter (a
  // members-only space the viewer cannot enter is never named here).
  spaces: z.array(z.object({ id: identifier, name: z.string() })),
});
const mentionView = z.object({ userId: identifier, displayName: z.string().nullable() });
const commentView = z.object({
  id: identifier, authorId: identifier, authorName: z.string().nullable(), body: z.string(),
  createdAt: z.string(), mentions: z.array(mentionView),
});
const postView = z.object({
  id: identifier, authorId: identifier, authorName: z.string().nullable(), body: z.string(),
  createdAt: z.string(), mentions: z.array(mentionView),
  likeCount: z.number(), likedByMe: z.boolean(), comments: z.array(commentView),
});
const membersReply = z.object({ members: z.array(memberView), next: identifier.nullable() });
const pageReply = z.object({
  profile: memberView, isSelf: z.boolean(), following: z.boolean(),
  posts: z.array(postView), next: identifier.nullable(),
});
const postReply = z.object({ post: postView });
const commentReply = z.object({ comment: commentView });
const deletedReply = z.object({ deleted: z.literal(true) });
const likeReply = z.object({ liked: z.boolean(), likeCount: z.number() });
const likesReply = z.object({
  likes: z.array(z.object({ userId: identifier, displayName: z.string().nullable(), createdAt: z.string() })),
  next: identifier.nullable(),
});
const followReply = z.object({ following: z.boolean() });
const attachmentView = z.object({
  fileId: identifier, name: z.string(), contentType: z.string(), bytes: z.number(),
});
const messageView = z.object({
  id: identifier, senderId: identifier, body: z.string(), createdAt: z.string(),
  attachments: z.array(attachmentView),
});
const threadReply = z.object({
  peer: memberView, canSend: z.boolean(), conversationId: identifier.nullable(),
  messages: z.array(messageView), next: identifier.nullable(),
});
const messageReply = z.object({ message: messageView });
const hiddenReply = z.object({ hidden: z.literal(true) });
const fileReply = z.object({
  id: identifier, name: z.string(), contentType: z.string(), bytes: z.number(), state: z.string(),
});
export const peopleHttp = {
  postInput, commentInput, messageInput, pageQuery, threadQuery, uploadInput,
  membersReply, pageReply, postReply, commentReply, deletedReply, likeReply, likesReply,
  followReply, threadReply, messageReply, hiddenReply, fileReply,
};

type MemberRow = {
  userId: string; displayName: string | null; email: string;
  organizationId: string | null;
  organizationName: string | null; disabledAt: string | null;
};

@Injectable()
export class PeopleService {
  constructor(private readonly gates: FeatureGateService, private readonly authorization: AuthorizationService) {}

  /** The one gate for both surfaces: off means invisible (404). */
  private async requireGate(tx: TenantTransaction, context: TenantContext) {
    if (!await this.gates.isUsable(tx, context, XC_FEATURE_ID)) throw new NotFoundException('无权限');
  }

  /**
   * The caller as an X-C participant: an active, human, tenant-level
   * member. Guests (space-scoped) and sample guests never qualify,
   * whatever their membership row says.
   */
  async requireGateMember(tx: TenantTransaction, context: TenantContext) {
    await this.requireGate(tx, context);
    await this.requireMember(tx, context);
  }

  private async requireMember(tx: TenantTransaction, context: TenantContext) {
    if (context.principalKind && context.principalKind !== 'member') throw new NotFoundException('无权限');
    const [member] = await tx.select({
      userId: tenantMembers.userId, memberKind: tenantMembers.memberKind, disabledAt: tenantMembers.disabledAt,
    }).from(tenantMembers).where(and(
      eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
    ));
    if (!member || member.memberKind !== 'member' || member.disabledAt) throw new NotFoundException('无权限');
    return member;
  }

  /** A member row joined with its directory identity, any state. */
  private async memberRow(tx: TenantTransaction, tenantId: string, userId: string): Promise<MemberRow | undefined> {
    const [row] = await tx.select({
      userId: users.id, displayName: users.displayName, email: users.email,
      organizationId: tenantMembers.organizationId,
      organizationName: organizations.name, disabledAt: tenantMembers.disabledAt,
      memberKind: tenantMembers.memberKind, principalType: users.principalType,
    }).from(tenantMembers)
      .innerJoin(users, and(eq(users.tenantId, tenantMembers.tenantId), eq(users.id, tenantMembers.userId)))
      .leftJoin(organizations, and(
        eq(organizations.tenantId, tenantMembers.tenantId), eq(organizations.id, tenantMembers.organizationId)))
      .where(and(eq(tenantMembers.tenantId, tenantId), eq(tenantMembers.userId, userId)));
    if (!row || row.memberKind !== 'member' || row.principalType !== 'human') return undefined;
    return {
      userId: row.userId, displayName: row.displayName, email: row.email,
      organizationId: row.organizationId,
      organizationName: row.organizationName, disabledAt: row.disabledAt,
    };
  }

  /** A member whose X-C surface is live: exists and not deactivated. */
  private async visibleMember(tx: TenantTransaction, tenantId: string, userId: string) {
    const row = await this.memberRow(tx, tenantId, userId);
    if (!row || row.disabledAt) throw new NotFoundException('无权限');
    return row;
  }

  private async following(tx: TenantTransaction, tenantId: string, followerId: string, followeeId: string) {
    const [row] = await tx.select({ followerId: peopleFollows.followerId }).from(peopleFollows).where(and(
      eq(peopleFollows.tenantId, tenantId), eq(peopleFollows.followerId, followerId),
      eq(peopleFollows.followeeId, followeeId),
    ));
    return Boolean(row);
  }

  private memberView(row: MemberRow, following: boolean, spaces: { id: string; name: string }[] = []) {
    return {
      userId: row.userId, displayName: row.displayName, email: row.email,
      organizationName: row.organizationName, following, spaces,
    };
  }

  /**
   * CORE-B9 item 5: each target member's spaces (所属スペース) for the
   * member directory and member pages. A target belongs to a space
   * when a space_members row matches their principal (user / group /
   * organization with descendants, the AuthorizationService semantics).
   * The result is intersected with the spaces the VIEWER may enter
   * (active, and public or viewer-matched): the directory never names
   * a members-only space to someone who cannot enter it.
   */
  private async memberSpaces(tx: TenantTransaction, context: TenantContext,
    targets: { userId: string; organizationId: string | null }[]) {
    const result = new Map<string, { id: string; name: string }[]>();
    for (const target of targets) result.set(target.userId, []);
    if (!targets.length) return result;
    const tenantId = context.tenantId;
    const activeSpaces = await tx.select({
      id: spaces.id, name: spaces.name, visibility: spaces.visibility,
    }).from(spaces).where(and(
      eq(spaces.tenantId, tenantId), eq(spaces.status, 'active'), isNull(spaces.deletedAt),
    ));
    if (!activeSpaces.length) return result;
    const memberships = await tx.select().from(spaceMembers)
      .where(eq(spaceMembers.tenantId, tenantId));
    const bySpace = new Map<string, typeof memberships>();
    for (const row of memberships) {
      const list = bySpace.get(row.spaceId) ?? [];
      list.push(row);
      bySpace.set(row.spaceId, list);
    }
    const viewer = await this.authorization.principal(tx, context);
    const viewerAncestors = await this.authorization
      .organizationAncestors(tx, tenantId, viewer.organizationId);
    const enterable = new Set(activeSpaces.filter((space) => space.visibility === 'public'
      || this.authorization.matchedSpaceSubjects(viewer, bySpace.get(space.id) ?? [], viewerAncestors).length > 0)
      .map((space) => space.id));
    const groupRows = await tx.select({
      userId: groupMembers.userId, groupId: groupMembers.groupId,
    }).from(groupMembers).where(and(
      eq(groupMembers.tenantId, tenantId),
      inArray(groupMembers.userId, targets.map((target) => target.userId)),
    ));
    const groupsByUser = new Map<string, string[]>();
    for (const row of groupRows) {
      const list = groupsByUser.get(row.userId) ?? [];
      list.push(row.groupId);
      groupsByUser.set(row.userId, list);
    }
    const ancestorCache = new Map<string, Set<string>>();
    for (const target of targets) {
      const cacheKey = target.organizationId ?? '';
      let ancestors = ancestorCache.get(cacheKey);
      if (!ancestors) {
        ancestors = await this.authorization
          .organizationAncestors(tx, tenantId, target.organizationId);
        ancestorCache.set(cacheKey, ancestors);
      }
      const principal = {
        userId: target.userId, organizationId: target.organizationId,
        groups: groupsByUser.get(target.userId) ?? [],
      };
      result.set(target.userId, activeSpaces
        .filter((space) => enterable.has(space.id)
          && this.authorization.matchedSpaceSubjects(principal, bySpace.get(space.id) ?? [], ancestors).length > 0)
        .map((space) => ({ id: space.id, name: space.name }))
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)));
    }
    return result;
  }

  /**
   * Arrival into the notification center, dedup direct-insert form
   * (the SYSTEM / SPACE precedent; the merge path stays RECORD-only).
   * One event inserts at most one row per recipient by construction,
   * so the dedup key is an identity marker, and email is always
   * skipped: X-C arrival is an in-app surface only.
   */
  private async notify(tx: TenantTransaction, context: TenantContext, input: {
    recipientId: string; kind: 'follow' | 'comment' | 'like' | 'mention' | 'message';
    entityKey: string; title: string; body: string; payload: Record<string, unknown>;
  }) {
    if (input.recipientId === context.userId) return;
    await tx.insert(notifications).values({
      tenantId: context.tenantId, sourceType: 'PEOPLE', appId: null, recordId: null, eventId: null,
      userId: input.recipientId, ruleKey: `people:${input.kind}`, title: input.title, body: input.body,
      sourceEventId: randomUUID(), dedupKey: `people:${input.kind}:${input.entityKey}:${input.recipientId}`,
      eventType: `PEOPLE_${input.kind.toUpperCase()}`, targetRole: null,
      payload: { kind: input.kind, actorUserId: context.userId, ...input.payload },
      occurredAt: new Date().toISOString(), emailState: 'skipped',
    }).onConflictDoNothing();
  }

  private async actorName(tx: TenantTransaction, context: TenantContext) {
    const me = await this.memberRow(tx, context.tenantId, context.userId);
    return me?.displayName ?? me?.email ?? 'A member';
  }

  /** Validate mention targets: live members only, no self, deduped. */
  private async resolveMentions(tx: TenantTransaction, context: TenantContext, ids: string[] | undefined) {
    const unique = [...new Set((ids ?? []).filter((id) => id !== context.userId))];
    for (const id of unique) await this.visibleMember(tx, context.tenantId, id);
    return unique;
  }

  private async postViews(tx: TenantTransaction, context: TenantContext, posts: (typeof peoplePosts.$inferSelect)[]) {
    if (!posts.length) return [];
    const tenantId = context.tenantId;
    const postIds = posts.map((post) => post.id);
    const authorIds = [...new Set(posts.map((post) => post.authorId))];
    const authors = new Map<string, MemberRow | undefined>();
    for (const id of authorIds) authors.set(id, await this.memberRow(tx, tenantId, id));
    const likeRows = await tx.select({ postId: peopleLikes.postId, userId: peopleLikes.userId })
      .from(peopleLikes).where(and(eq(peopleLikes.tenantId, tenantId), inArray(peopleLikes.postId, postIds)));
    const likeCount = new Map<string, number>();
    const likedByMe = new Set<string>();
    for (const row of likeRows) {
      likeCount.set(row.postId, (likeCount.get(row.postId) ?? 0) + 1);
      if (row.userId === context.userId) likedByMe.add(row.postId);
    }
    const mentionRows = await tx.select({ postId: peoplePostMentions.postId, userId: peoplePostMentions.userId })
      .from(peoplePostMentions).where(and(eq(peoplePostMentions.tenantId, tenantId), inArray(peoplePostMentions.postId, postIds)));
    const mentions = new Map<string, { userId: string; displayName: string | null }[]>();
    for (const row of mentionRows) {
      const member = await this.memberRow(tx, tenantId, row.userId);
      const list = mentions.get(row.postId) ?? [];
      list.push({ userId: row.userId, displayName: member?.displayName ?? null });
      mentions.set(row.postId, list);
    }
    const commentRows = await tx.select().from(peopleComments).where(and(
      eq(peopleComments.tenantId, tenantId), inArray(peopleComments.postId, postIds), isNull(peopleComments.deletedAt),
    )).orderBy(peopleComments.createdAt, peopleComments.id);
    const commentMentions = new Map<string, { userId: string; displayName: string | null }[]>();
    if (commentRows.length) {
      const rows = await tx.select({ commentId: peopleCommentMentions.commentId, userId: peopleCommentMentions.userId })
        .from(peopleCommentMentions).where(and(
          eq(peopleCommentMentions.tenantId, tenantId),
          inArray(peopleCommentMentions.commentId, commentRows.map((comment) => comment.id)),
        ));
      for (const row of rows) {
        const member = await this.memberRow(tx, tenantId, row.userId);
        const list = commentMentions.get(row.commentId) ?? [];
        list.push({ userId: row.userId, displayName: member?.displayName ?? null });
        commentMentions.set(row.commentId, list);
      }
    }
    const comments = new Map<string, z.infer<typeof commentView>[]>();
    for (const comment of commentRows) {
      const author = await this.memberRow(tx, tenantId, comment.authorId);
      const list = comments.get(comment.postId) ?? [];
      list.push({
        id: comment.id, authorId: comment.authorId, authorName: author?.displayName ?? null,
        body: comment.body, createdAt: new Date(comment.createdAt).toISOString(),
        mentions: commentMentions.get(comment.id) ?? [],
      });
      comments.set(comment.postId, list);
    }
    return posts.map((post) => ({
      id: post.id, authorId: post.authorId, authorName: authors.get(post.authorId)?.displayName ?? null,
      body: post.body, createdAt: new Date(post.createdAt).toISOString(),
      mentions: mentions.get(post.id) ?? [],
      likeCount: likeCount.get(post.id) ?? 0, likedByMe: likedByMe.has(post.id),
      comments: comments.get(post.id) ?? [],
    }));
  }

  /** Member index: the navigation surface onto every member page. */
  members(context: TenantContext, after?: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGate(tx, context);
      await this.requireMember(tx, context);
      const anchor = after ? await this.memberRow(tx, context.tenantId, after) : undefined;
      if (after && !anchor) throw new BadRequestException('Invalid member cursor');
      const rows = await tx.select({
        userId: users.id, displayName: users.displayName, email: users.email,
        organizationId: tenantMembers.organizationId,
        organizationName: organizations.name,
      }).from(tenantMembers)
        .innerJoin(users, and(eq(users.tenantId, tenantMembers.tenantId), eq(users.id, tenantMembers.userId)))
        .leftJoin(organizations, and(
          eq(organizations.tenantId, tenantMembers.tenantId), eq(organizations.id, tenantMembers.organizationId)))
        .where(and(
          eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.memberKind, 'member'),
          isNull(tenantMembers.disabledAt), eq(users.principalType, 'human'),
          anchor ? sql`(COALESCE(${users.displayName}, ${users.email}), ${users.id}) > (${anchor.displayName ?? anchor.email}::text, ${anchor.userId}::uuid)` : undefined,
        ))
        .orderBy(sql`COALESCE(${users.displayName}, ${users.email}) ASC`, users.id).limit(51);
      const page = rows.slice(0, 50);
      const follows = await tx.select({ followeeId: peopleFollows.followeeId }).from(peopleFollows).where(and(
        eq(peopleFollows.tenantId, context.tenantId), eq(peopleFollows.followerId, context.userId),
        inArray(peopleFollows.followeeId, page.map((row) => row.userId)),
      ));
      const followingSet = new Set(follows.map((row) => row.followeeId));
      const spacesByMember = await this.memberSpaces(tx, context, page);
      return {
        members: page.map((row) => ({
          userId: row.userId, displayName: row.displayName, email: row.email,
          organizationName: row.organizationName, following: followingSet.has(row.userId),
          spaces: spacesByMember.get(row.userId) ?? [],
        })),
        next: rows.length > 50 ? page[page.length - 1].userId : null,
      };
    });
  }

  /** One member page: profile, follow state and their post stream. */
  page(context: TenantContext, userId: string, after?: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGate(tx, context);
      await this.requireMember(tx, context);
      const target = await this.visibleMember(tx, context.tenantId, userId);
      const [anchor] = after ? await tx.select({ id: peoplePosts.id, createdAt: peoplePosts.createdAt })
        .from(peoplePosts).where(and(eq(peoplePosts.tenantId, context.tenantId), eq(peoplePosts.id, after))) : [];
      if (after && !anchor) throw new BadRequestException('Invalid post cursor');
      const rows = await tx.select().from(peoplePosts).where(and(
        eq(peoplePosts.tenantId, context.tenantId), eq(peoplePosts.authorId, userId), isNull(peoplePosts.deletedAt),
        anchor ? sql`(${peoplePosts.createdAt}, ${peoplePosts.id}) < (${anchor.createdAt}::timestamptz, ${anchor.id}::uuid)` : undefined,
      )).orderBy(sql`${peoplePosts.createdAt} DESC, ${peoplePosts.id} DESC`).limit(31);
      const page = rows.slice(0, 30);
      const following = userId === context.userId
        ? false : await this.following(tx, context.tenantId, context.userId, userId);
      const spacesByMember = await this.memberSpaces(tx, context, [target]);
      return {
        profile: this.memberView(target, following, spacesByMember.get(target.userId) ?? []),
        isSelf: userId === context.userId, following,
        posts: await this.postViews(tx, context, page),
        next: rows.length > 30 ? page[page.length - 1].id : null,
      };
    });
  }

  createPost(context: TenantContext, input: z.infer<typeof postInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGate(tx, context);
      await this.requireMember(tx, context);
      const body = input.body.trim();
      if (!body) throw new BadRequestException('Post body must not be empty');
      const mentions = await this.resolveMentions(tx, context, input.mentionUserIds);
      const [post] = await tx.insert(peoplePosts).values({
        tenantId: context.tenantId, authorId: context.userId, body,
      }).returning();
      for (const userId of mentions) {
        await tx.insert(peoplePostMentions).values({ tenantId: context.tenantId, postId: post.id, userId });
      }
      const name = await this.actorName(tx, context);
      for (const userId of mentions) {
        await this.notify(tx, context, {
          recipientId: userId, kind: 'mention', entityKey: post.id,
          title: 'You were mentioned', body: `${name} mentioned you in a post.`,
          payload: { postId: post.id, authorUserId: context.userId },
        });
      }
      const [view] = await this.postViews(tx, context, [post]);
      return { post: view };
    });
  }

  deletePost(context: TenantContext, postId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGate(tx, context);
      await this.requireMember(tx, context);
      const [post] = await tx.select().from(peoplePosts).where(and(
        eq(peoplePosts.tenantId, context.tenantId), eq(peoplePosts.id, postId), isNull(peoplePosts.deletedAt),
      ));
      // Only the author deletes; everyone else sees the surface 404.
      if (!post || post.authorId !== context.userId) throw new NotFoundException('无权限');
      await tx.update(peoplePosts).set({ deletedAt: sql`clock_timestamp()` }).where(and(
        eq(peoplePosts.tenantId, context.tenantId), eq(peoplePosts.id, postId),
      ));
      return { deleted: true as const };
    });
  }

  private async livePost(tx: TenantTransaction, context: TenantContext, postId: string) {
    const [post] = await tx.select().from(peoplePosts).where(and(
      eq(peoplePosts.tenantId, context.tenantId), eq(peoplePosts.id, postId), isNull(peoplePosts.deletedAt),
    ));
    if (!post) throw new NotFoundException('无权限');
    // A deactivated author's surface is frozen: their posts leave
    // every other member's view until reactivation (data retained).
    const author = await this.memberRow(tx, context.tenantId, post.authorId);
    if (!author || author.disabledAt) throw new NotFoundException('无权限');
    return post;
  }

  createComment(context: TenantContext, postId: string, input: z.infer<typeof commentInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGate(tx, context);
      await this.requireMember(tx, context);
      const post = await this.livePost(tx, context, postId);
      const body = input.body.trim();
      if (!body) throw new BadRequestException('Comment body must not be empty');
      const mentions = await this.resolveMentions(tx, context, input.mentionUserIds);
      const [comment] = await tx.insert(peopleComments).values({
        tenantId: context.tenantId, postId, authorId: context.userId, body,
      }).returning();
      for (const userId of mentions) {
        await tx.insert(peopleCommentMentions).values({ tenantId: context.tenantId, commentId: comment.id, userId });
      }
      const name = await this.actorName(tx, context);
      await this.notify(tx, context, {
        recipientId: post.authorId, kind: 'comment', entityKey: comment.id,
        title: 'New comment on your post', body: `${name} commented on your post.`,
        payload: { postId, authorUserId: post.authorId },
      });
      for (const userId of mentions) {
        await this.notify(tx, context, {
          recipientId: userId, kind: 'mention', entityKey: comment.id,
          title: 'You were mentioned', body: `${name} mentioned you in a comment.`,
          payload: { postId, authorUserId: post.authorId },
        });
      }
      const author = await this.memberRow(tx, context.tenantId, context.userId);
      return {
        comment: {
          id: comment.id, authorId: comment.authorId, authorName: author?.displayName ?? null,
          body: comment.body, createdAt: new Date(comment.createdAt).toISOString(),
          mentions: await Promise.all(mentions.map(async (userId) => ({
            userId, displayName: (await this.memberRow(tx, context.tenantId, userId))?.displayName ?? null,
          }))),
        },
      };
    });
  }

  deleteComment(context: TenantContext, postId: string, commentId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGate(tx, context);
      await this.requireMember(tx, context);
      const [comment] = await tx.select().from(peopleComments).where(and(
        eq(peopleComments.tenantId, context.tenantId), eq(peopleComments.id, commentId),
        eq(peopleComments.postId, postId), isNull(peopleComments.deletedAt),
      ));
      if (!comment || comment.authorId !== context.userId) throw new NotFoundException('无权限');
      await tx.update(peopleComments).set({ deletedAt: sql`clock_timestamp()` }).where(and(
        eq(peopleComments.tenantId, context.tenantId), eq(peopleComments.id, commentId),
      ));
      return { deleted: true as const };
    });
  }

  async setLike(context: TenantContext, postId: string, liked: boolean) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGate(tx, context);
      await this.requireMember(tx, context);
      const post = await this.livePost(tx, context, postId);
      if (liked) {
        const [existing] = await tx.select({ userId: peopleLikes.userId }).from(peopleLikes).where(and(
          eq(peopleLikes.tenantId, context.tenantId), eq(peopleLikes.postId, postId),
          eq(peopleLikes.userId, context.userId),
        ));
        if (!existing) {
          await tx.insert(peopleLikes).values({
            tenantId: context.tenantId, postId, userId: context.userId,
          });
          const name = await this.actorName(tx, context);
          await this.notify(tx, context, {
            recipientId: post.authorId, kind: 'like', entityKey: `${postId}:${context.userId}`,
            title: 'Your post was liked', body: `${name} liked your post.`,
            payload: { postId, authorUserId: post.authorId },
          });
        }
      } else {
        await tx.delete(peopleLikes).where(and(
          eq(peopleLikes.tenantId, context.tenantId), eq(peopleLikes.postId, postId),
          eq(peopleLikes.userId, context.userId),
        ));
      }
      const rows = await tx.select({ userId: peopleLikes.userId }).from(peopleLikes)
        .where(and(eq(peopleLikes.tenantId, context.tenantId), eq(peopleLikes.postId, postId)));
      return { liked, likeCount: rows.length };
    });
  }

  likes(context: TenantContext, postId: string, after?: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGate(tx, context);
      await this.requireMember(tx, context);
      await this.livePost(tx, context, postId);
      const [anchor] = after ? await tx.select({ userId: peopleLikes.userId, createdAt: peopleLikes.createdAt })
        .from(peopleLikes).where(and(
          eq(peopleLikes.tenantId, context.tenantId), eq(peopleLikes.postId, postId), eq(peopleLikes.userId, after),
        )) : [];
      if (after && !anchor) throw new BadRequestException('Invalid liker cursor');
      const rows = await tx.select({ userId: peopleLikes.userId, createdAt: peopleLikes.createdAt })
        .from(peopleLikes).where(and(
          eq(peopleLikes.tenantId, context.tenantId), eq(peopleLikes.postId, postId),
          anchor ? sql`(${peopleLikes.createdAt}, ${peopleLikes.userId}) > (${anchor.createdAt}::timestamptz, ${anchor.userId}::uuid)` : undefined,
        )).orderBy(peopleLikes.createdAt, peopleLikes.userId).limit(51);
      const page = rows.slice(0, 50);
      return {
        likes: await Promise.all(page.map(async (row) => ({
          userId: row.userId,
          displayName: (await this.memberRow(tx, context.tenantId, row.userId))?.displayName ?? null,
          createdAt: new Date(row.createdAt).toISOString(),
        }))),
        next: rows.length > 50 ? page[page.length - 1].userId : null,
      };
    });
  }

  async setFollow(context: TenantContext, userId: string, following: boolean) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGate(tx, context);
      await this.requireMember(tx, context);
      if (userId === context.userId) throw new BadRequestException('You cannot follow yourself');
      await this.visibleMember(tx, context.tenantId, userId);
      if (following) {
        const inserted = await tx.insert(peopleFollows).values({
          tenantId: context.tenantId, followerId: context.userId, followeeId: userId,
        }).onConflictDoNothing();
        if (inserted.rowCount) {
          const name = await this.actorName(tx, context);
          await this.notify(tx, context, {
            recipientId: userId, kind: 'follow', entityKey: context.userId,
            title: 'New follower', body: `${name} started following you.`,
            payload: { authorUserId: context.userId },
          });
        }
      } else {
        await tx.delete(peopleFollows).where(and(
          eq(peopleFollows.tenantId, context.tenantId), eq(peopleFollows.followerId, context.userId),
          eq(peopleFollows.followeeId, userId),
        ));
      }
      return { following };
    });
  }

  // ------------------------------------------------------------------
  // X-C2 direct messages. The conversation between two members is
  // unique (pair stored in sorted order). Reading your side of a
  // thread is always possible while you remain a member -- including
  // after the peer is deactivated (their side is frozen, your history
  // is retained read-only). Sending requires a live peer. Deletion is
  // single-sided: a hide row cuts your view at hidden_at, the peer is
  // unaffected, and a new message from either side lifts your hide.
  // There is deliberately NO administrator read path in this module.
  // ------------------------------------------------------------------

  private pairOf(a: string, b: string) {
    return a < b ? { userAId: a, userBId: b } : { userAId: b, userBId: a };
  }

  private async conversationOf(tx: TenantTransaction, tenantId: string, a: string, b: string) {
    const pair = this.pairOf(a, b);
    const [row] = await tx.select().from(peopleConversations).where(and(
      eq(peopleConversations.tenantId, tenantId), eq(peopleConversations.userAId, pair.userAId),
      eq(peopleConversations.userBId, pair.userBId),
    ));
    return row;
  }

  private async messageViews(tx: TenantTransaction, context: TenantContext,
    messages: (typeof peopleMessages.$inferSelect)[]) {
    if (!messages.length) return [];
    const rows = await tx.select({
      messageId: peopleMessageAttachments.messageId, fileId: peopleMessageAttachments.fileId,
      name: peopleFiles.name, contentType: peopleFiles.contentType, bytes: peopleFiles.bytes,
    }).from(peopleMessageAttachments)
      .innerJoin(peopleFiles, and(
        eq(peopleFiles.tenantId, peopleMessageAttachments.tenantId),
        eq(peopleFiles.id, peopleMessageAttachments.fileId)))
      .where(and(
        eq(peopleMessageAttachments.tenantId, context.tenantId),
        inArray(peopleMessageAttachments.messageId, messages.map((message) => message.id)),
        eq(peopleMessageAttachments.state, 'active'),
      ));
    const attachments = new Map<string, z.infer<typeof attachmentView>[]>();
    for (const row of rows) {
      if (!row.messageId) continue;
      const list = attachments.get(row.messageId) ?? [];
      list.push({ fileId: row.fileId, name: row.name, contentType: row.contentType, bytes: row.bytes });
      attachments.set(row.messageId, list);
    }
    return messages.map((message) => ({
      id: message.id, senderId: message.senderId, body: message.body,
      createdAt: new Date(message.createdAt).toISOString(),
      attachments: attachments.get(message.id) ?? [],
    }));
  }

  thread(context: TenantContext, peerId: string, before?: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGate(tx, context);
      await this.requireMember(tx, context);
      if (peerId === context.userId) throw new BadRequestException('You cannot message yourself');
      const peer = await this.memberRow(tx, context.tenantId, peerId);
      if (!peer) throw new NotFoundException('无权限');
      const following = await this.following(tx, context.tenantId, context.userId, peerId);
      const peerSpaces = (await this.memberSpaces(tx, context, [peer])).get(peer.userId) ?? [];
      const conversation = await this.conversationOf(tx, context.tenantId, context.userId, peerId);
      if (!conversation) {
        return {
          peer: this.memberView(peer, following, peerSpaces), canSend: !peer.disabledAt,
          conversationId: null, messages: [], next: null,
        };
      }
      const [hide] = await tx.select().from(peopleMessageHides).where(and(
        eq(peopleMessageHides.tenantId, context.tenantId),
        eq(peopleMessageHides.conversationId, conversation.id),
        eq(peopleMessageHides.userId, context.userId),
      ));
      const [anchor] = before ? await tx.select({
        id: peopleMessages.id, createdAt: peopleMessages.createdAt,
      }).from(peopleMessages).where(and(
        eq(peopleMessages.tenantId, context.tenantId), eq(peopleMessages.id, before),
        eq(peopleMessages.conversationId, conversation.id),
      )) : [];
      if (before && !anchor) throw new BadRequestException('Invalid message cursor');
      const rows = await tx.select().from(peopleMessages).where(and(
        eq(peopleMessages.tenantId, context.tenantId),
        eq(peopleMessages.conversationId, conversation.id),
        hide ? sql`${peopleMessages.createdAt} > ${hide.hiddenAt}` : undefined,
        anchor ? sql`(${peopleMessages.createdAt}, ${peopleMessages.id}) < (${anchor.createdAt}::timestamptz, ${anchor.id}::uuid)` : undefined,
      )).orderBy(sql`${peopleMessages.createdAt} DESC, ${peopleMessages.id} DESC`).limit(51);
      const page = rows.slice(0, 50);
      return {
        peer: this.memberView(peer, following, peerSpaces), canSend: !peer.disabledAt,
        conversationId: conversation.id,
        messages: await this.messageViews(tx, context, page),
        next: rows.length > 50 ? page[page.length - 1].id : null,
      };
    });
  }

  sendMessage(context: TenantContext, peerId: string, input: z.infer<typeof messageInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGate(tx, context);
      await this.requireMember(tx, context);
      if (peerId === context.userId) throw new BadRequestException('You cannot message yourself');
      const peer = await this.visibleMember(tx, context.tenantId, peerId);
      const body = input.body.trim();
      if (!body) throw new BadRequestException('Message body must not be empty');
      const pair = this.pairOf(context.userId, peerId);
      await tx.insert(peopleConversations).values({
        tenantId: context.tenantId, userAId: pair.userAId, userBId: pair.userBId,
      }).onConflictDoNothing();
      const conversation = await this.conversationOf(tx, context.tenantId, context.userId, peerId);
      if (!conversation) throw new Error('Conversation vanished during send');
      const [message] = await tx.insert(peopleMessages).values({
        tenantId: context.tenantId, conversationId: conversation.id, senderId: context.userId, body,
      }).returning();
      const fileIds = [...new Set(input.attachmentFileIds ?? [])];
      for (const fileId of fileIds) {
        const [ref] = await tx.select().from(peopleMessageAttachments).where(and(
          eq(peopleMessageAttachments.tenantId, context.tenantId),
          eq(peopleMessageAttachments.fileId, fileId),
        )).for('update');
        if (!ref || ref.state !== 'staged' || ref.uploadedBy !== context.userId) {
          throw new BadRequestException([{ file: fileId, message: 'Attachment is unavailable' }]);
        }
        const [file] = await tx.select({ state: peopleFiles.state }).from(peopleFiles).where(and(
          eq(peopleFiles.tenantId, context.tenantId), eq(peopleFiles.id, fileId),
        )).for('update');
        if (!file || file.state !== 'READY') {
          throw new BadRequestException([{ file: fileId, message: 'Attachment is unavailable' }]);
        }
        await tx.update(peopleMessageAttachments).set({
          conversationId: conversation.id, messageId: message.id, state: 'active',
          activatedAt: sql`clock_timestamp()`,
        }).where(and(
          eq(peopleMessageAttachments.tenantId, context.tenantId),
          eq(peopleMessageAttachments.fileId, fileId),
        ));
        await tx.update(peopleFiles).set({ state: 'ATTACHED' }).where(and(
          eq(peopleFiles.tenantId, context.tenantId), eq(peopleFiles.id, fileId),
        ));
      }
      await tx.update(peopleConversations).set({ lastMessageAt: sql`clock_timestamp()` }).where(and(
        eq(peopleConversations.tenantId, context.tenantId), eq(peopleConversations.id, conversation.id),
      ));
      // A hide is a time boundary, not a row deletion: each side's
      // thread shows only messages after its own hidden_at, so a new
      // arrival becomes visible to the recipient on its own and no
      // hide row is ever lifted or removed by sending.
      const name = await this.actorName(tx, context);
      await this.notify(tx, context, {
        recipientId: peerId, kind: 'message', entityKey: message.id,
        title: 'New message', body: `${name} sent you a message.`,
        payload: { conversationId: conversation.id, authorUserId: context.userId },
      });
      const [view] = await this.messageViews(tx, context, [message]);
      return { message: view };
    });
  }

  hideThread(context: TenantContext, peerId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.requireGate(tx, context);
      await this.requireMember(tx, context);
      const peer = await this.memberRow(tx, context.tenantId, peerId);
      if (!peer) throw new NotFoundException('无权限');
      const conversation = await this.conversationOf(tx, context.tenantId, context.userId, peerId);
      if (!conversation) throw new NotFoundException('无权限');
      await tx.insert(peopleMessageHides).values({
        tenantId: context.tenantId, conversationId: conversation.id, userId: context.userId,
      }).onConflictDoUpdate({
        target: [peopleMessageHides.tenantId, peopleMessageHides.conversationId, peopleMessageHides.userId],
        set: { hiddenAt: sql`clock_timestamp()` },
      });
      return { hidden: true as const };
    });
  }
}

// ---------------------------------------------------------------------
// People message files: the staged-upload lifecycle of the space
// domain, re-homed to the people domain (own tables, storage version
// segment 3). An upload is staged for its uploader only; sending a
// message activates its files onto that message; a download requires
// the uploader (staged) or a conversation participant (active).
// ---------------------------------------------------------------------

@Injectable()
export class PeopleFilesService {
  private readonly storage = localAttachmentStorage();

  constructor(private readonly gates: FeatureGateService, private readonly people: PeopleService) {}

  async upload(context: TenantContext, input: z.infer<typeof uploadInput>, body: Buffer) {
    if (!Buffer.isBuffer(body)) throw new BadRequestException('Expected a binary upload');
    if (body.length > maxAttachmentBytes) {
      throw new BadRequestException({ file: input.name, message: 'File exceeds the size limit' });
    }
    if (!hasSignature(input.type, body)) {
      throw new BadRequestException({ file: input.name, message: 'File type is not allowed or failed its signature check' });
    }
    const pending = await withTenantTransaction(context, async (tx) => {
      await this.people.requireGateMember(tx, context);
      const [file] = await tx.insert(peopleFiles).values({
        tenantId: context.tenantId, uploadedBy: context.userId, name: input.name,
        contentType: input.type, bytes: body.length,
      }).returning();
      await tx.insert(peopleMessageAttachments).values({
        tenantId: context.tenantId, fileId: file.id, uploadedBy: context.userId, state: 'staged',
      });
      return file;
    });
    const key = peopleAttachmentKey(context.tenantId, context.userId, pending.id);
    try {
      return await withTenantTransaction(context, async (tx) => {
        const [temporary] = await tx.select({ id: peopleFiles.id }).from(peopleFiles).where(and(
          eq(peopleFiles.tenantId, context.tenantId), eq(peopleFiles.id, pending.id),
          eq(peopleFiles.state, 'TEMPORARY'),
        )).for('update');
        if (!temporary) throw new Error('Pending file expired during upload');
        const result = await this.storage.put(key, body);
        const [ready] = await tx.update(peopleFiles).set({ state: 'READY', sha256: result.sha256 }).where(and(
          eq(peopleFiles.tenantId, context.tenantId), eq(peopleFiles.id, pending.id),
          eq(peopleFiles.state, 'TEMPORARY'),
        )).returning({
          id: peopleFiles.id, state: peopleFiles.state, name: peopleFiles.name,
          bytes: peopleFiles.bytes, contentType: peopleFiles.contentType,
        });
        if (!ready) throw new Error('Pending file changed during upload');
        return ready;
      });
    } catch (error) {
      await withTenantTransaction(context, async (tx) => {
        const [failed] = await tx.update(peopleFiles).set({
          state: 'DELETED', deletedAt: sql`clock_timestamp()`,
        }).where(and(
          eq(peopleFiles.tenantId, context.tenantId), eq(peopleFiles.id, pending.id),
          eq(peopleFiles.state, 'TEMPORARY'),
        )).returning();
        if (failed) {
          await tx.update(peopleMessageAttachments).set({
            state: 'released', releasedAt: sql`clock_timestamp()`,
          }).where(and(
            eq(peopleMessageAttachments.tenantId, context.tenantId),
            eq(peopleMessageAttachments.fileId, pending.id),
            eq(peopleMessageAttachments.state, 'staged'),
          ));
          await this.storage.removeIncomplete(key);
        }
      });
      throw error;
    }
  }

  async download(context: TenantContext, fileId: string) {
    const { file, data } = await withTenantTransaction(context, async (tx) => {
      await this.people.requireGateMember(tx, context);
      const [found] = await tx.select({ file: peopleFiles, ref: peopleMessageAttachments })
        .from(peopleFiles)
        .innerJoin(peopleMessageAttachments, and(
          eq(peopleMessageAttachments.tenantId, peopleFiles.tenantId),
          eq(peopleMessageAttachments.fileId, peopleFiles.id)))
        .where(and(eq(peopleFiles.tenantId, context.tenantId), eq(peopleFiles.id, fileId))).limit(1);
      if (!found) throw new NotFoundException('无权限');
      const { file, ref } = found;
      const sha256 = file.sha256;
      if (!sha256 || file.state === 'DELETED') throw new NotFoundException('无权限');
      let allowed = ref.uploadedBy === context.userId && ref.state === 'staged' && file.state === 'READY';
      if (!allowed && ref.state === 'active' && ref.conversationId && file.state === 'ATTACHED') {
        const [conversation] = await tx.select().from(peopleConversations).where(and(
          eq(peopleConversations.tenantId, context.tenantId), eq(peopleConversations.id, ref.conversationId),
        ));
        allowed = Boolean(conversation
          && (conversation.userAId === context.userId || conversation.userBId === context.userId));
      }
      if (!allowed) throw new NotFoundException('无权限');
      const data = await this.storage.read(
        peopleAttachmentKey(context.tenantId, file.uploadedBy, fileId), sha256);
      return { file, data };
    });
    return new StreamableFile(data, {
      type: 'application/octet-stream',
      disposition: "attachment; filename*=UTF-8''" + encodeURIComponent(file.name).replace(/[!'()*]/g,
        (character) => '%' + character.charCodeAt(0).toString(16)),
    });
  }
}

@ApiTags('people')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('people')
export class PeopleController {
  constructor(private readonly people: PeopleService) {}

  @Get('members')
  members(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    return this.people.members(context, parseInput(pageQuery, query).after);
  }

  @Get('users/:userId')
  page(@AuthenticatedTenant() context: TenantContext, @Param('userId') userId: string, @Query() query: unknown) {
    return this.people.page(context, parseInput(identifier, userId), parseInput(pageQuery, query).after);
  }

  @Post('posts')
  createPost(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.people.createPost(context, parseInput(postInput, body));
  }

  @Delete('posts/:postId')
  deletePost(@AuthenticatedTenant() context: TenantContext, @Param('postId') postId: string) {
    return this.people.deletePost(context, parseInput(identifier, postId));
  }

  @Post('posts/:postId/comments')
  createComment(@AuthenticatedTenant() context: TenantContext, @Param('postId') postId: string, @Body() body: unknown) {
    return this.people.createComment(context, parseInput(identifier, postId), parseInput(commentInput, body));
  }

  @Delete('posts/:postId/comments/:commentId')
  deleteComment(@AuthenticatedTenant() context: TenantContext, @Param('postId') postId: string,
    @Param('commentId') commentId: string) {
    return this.people.deleteComment(context, parseInput(identifier, postId), parseInput(identifier, commentId));
  }

  @Put('posts/:postId/like')
  like(@AuthenticatedTenant() context: TenantContext, @Param('postId') postId: string) {
    return this.people.setLike(context, parseInput(identifier, postId), true);
  }

  @Delete('posts/:postId/like')
  unlike(@AuthenticatedTenant() context: TenantContext, @Param('postId') postId: string) {
    return this.people.setLike(context, parseInput(identifier, postId), false);
  }

  @Get('posts/:postId/likes')
  likes(@AuthenticatedTenant() context: TenantContext, @Param('postId') postId: string, @Query() query: unknown) {
    return this.people.likes(context, parseInput(identifier, postId), parseInput(pageQuery, query).after);
  }

  @Put('follows/:userId')
  follow(@AuthenticatedTenant() context: TenantContext, @Param('userId') userId: string) {
    return this.people.setFollow(context, parseInput(identifier, userId), true);
  }

  @Delete('follows/:userId')
  unfollow(@AuthenticatedTenant() context: TenantContext, @Param('userId') userId: string) {
    return this.people.setFollow(context, parseInput(identifier, userId), false);
  }

  @Get('messages/:userId')
  thread(@AuthenticatedTenant() context: TenantContext, @Param('userId') userId: string, @Query() query: unknown) {
    return this.people.thread(context, parseInput(identifier, userId), parseInput(threadQuery, query).before);
  }

  @Post('messages/:userId')
  sendMessage(@AuthenticatedTenant() context: TenantContext, @Param('userId') userId: string, @Body() body: unknown) {
    return this.people.sendMessage(context, parseInput(identifier, userId), parseInput(messageInput, body));
  }

  @Delete('messages/:userId')
  hideThread(@AuthenticatedTenant() context: TenantContext, @Param('userId') userId: string) {
    return this.people.hideThread(context, parseInput(identifier, userId));
  }
}

@ApiTags('people')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('people')
export class PeopleFilesController {
  constructor(private readonly files: PeopleFilesService) {}

  @Post('files')
  @ApiConsumes('application/octet-stream')
  upload(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown, @Body() body: Buffer) {
    return this.files.upload(context, parseInput(uploadInput, query), body);
  }

  @Get('files/:fileId')
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Cache-Control', 'private, no-store')
  download(@AuthenticatedTenant() context: TenantContext, @Param('fileId') fileId: string) {
    return this.files.download(context, parseInput(identifier, fileId));
  }
}
