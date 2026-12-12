# People and direct messages (Batch 4: X-C1 + X-C2)

This document fixes the product semantics of the tenant People
surface (`apps/api/src/people.ts`, `apps/web/src/people.tsx`). The
shape was frozen against measured kintone behaviour (see
`BATCH4-SEG0-EVIDENCE-20261212.md` in the batch evidence): where the
construction brief's draft and the measurement disagreed, the
measurement won.

## Domain boundary

- People content lives in its own tables (`people_posts`,
  `people_comments`, `people_likes`, `people_follows`,
  `people_conversations`, `people_messages`, `people_files`,
  `people_message_attachments`, `people_message_hides`). It never
  shares tables, feeds or redaction rules with spaces, threads or
  `workflow_comments`, and it is not indexed by tenant-wide search.
- Participation requires an active, human, tenant-level membership.
  Space guests, sample guests and directory/API principals are not
  people members and every endpoint answers them 404 (the same
  "no permission" shape the feature gates use, so the surface does
  not leak its existence).
- The whole feature is one FeatureGate entry, `xc-people-messages`,
  factory state `available`. Switching a tenant off hides both
  surfaces (API 404, Web entry point removed) while retaining all
  data; restoring the factory state brings everything back untouched.

## Member pages and posts (X-C1)

- The member index lists active members in directory order
  (`COALESCE(displayName, email)`, then id). A member page shows the
  existing directory fields only (display name, email, organization);
  no people-specific profile fields exist in this batch.
- There is no tenant-wide feed. A post is read on its author's page.
- A post has **no visibility scoping** (no audience setting exists,
  matching the measured product) and **no edit path at all** — the
  API exposes no update route for posts or comments, for the author
  included. The author may soft-delete their own post; a comment's
  author may soft-delete the comment. Deleted rows stay in the
  database with `deleted_at` set and are never rendered.
- Mentions are an explicit `mentionUserIds` list on post/comment
  creation (validated live members, self excluded), stored in their
  own tables and rendered as a separate mention list — post bodies
  are never parsed for mentions.
- Comments nest flat under their post, newest post first, comments in
  creation order.
- Likes toggle idempotently; the liker list is visible to every
  member. A repeat like is a no-op and never re-notifies.
- Follows are free: no approval state, no pending queue. Following
  yourself is refused with 400. kintone's measured product has no
  follower/following counts or lists on the member page, and neither
  does this surface; the index and the page show only the caller's
  own follow state for each member.

## Arrival (notifications)

Every arrival rides the existing notification center as
`sourceType = 'PEOPLE'` rows inserted directly (never through the
merge path), with `app_id`/`record_id`/`event_id` null and the
target carried in `payload` (`postId` / `conversationId` /
`actorUserId` / `authorUserId`). The center renders them as-is
(app name "People") and opening one lands on the People surface.

| Event | Recipient | dedup key |
| --- | --- | --- |
| mention in a post | the mentioned member | `people:mention:{postId}:{userId}` |
| mention in a comment | the mentioned member | `people:mention:{commentId}:{userId}` |
| comment on a post | the post author | `people:comment:{commentId}:{userId}` |
| like on a post | the post author (first like only) | `people:like:{postId}:{userId}` |
| follow | the followed member (first follow only) | `people:follow:{actorId}:{userId}` |
| direct message | the recipient | `people:message:{messageId}:{userId}` |

Rows are written with `emailState = 'skipped'`: people arrival never
enters the email pipeline and never touches SMTP. Unread state is
the center's own; no second unread system exists.

## Direct messages (X-C2)

- A conversation is a unique pair per tenant
  (`user_a < user_b`). There is no inbox or conversation-list
  surface: a thread is opened from the peer's member page (or from a
  message notification), exactly like the measured product.
- Sending activates staged attachments onto the message. Files use
  the people-domain copy of the staged lifecycle (staged → active,
  storage version segment 3): while staged only the uploader can
  download; once attached, only the two conversation participants
  can. The 8 MiB cap and the shared attachment type allowlist apply.
- Deleting a conversation is **single-sided**: it writes the
  caller's hide row (`hidden_at = now`). A thread renders only
  messages after the caller's own `hidden_at`, so the peer keeps
  everything, and a later message from either side simply appears
  for the recipient — no hide row is ever lifted or deleted.
- Administrators have no read surface for message bodies: every
  people endpoint is scoped to the caller as a participant, and no
  admin variant exists. An administrator opening a thread with a
  member sees their own (empty) conversation, never a third party's.

## Deactivation

Deactivating a member freezes their people surface without deleting
anything: their page answers 404, they leave the member index,
follows and sends targeting them are refused, and existing threads
turn read-only for the peer (`canSend = false`, history intact).
Responsibility transfer on deactivation never covers social assets.
Reactivation restores the page, posts and threads exactly as they
were.

## Audit posture

People actions (posts, comments, likes, follows, messages) are
social activity, not business-data operations: this batch writes no
tenant audit entries for them. The notification rows above are the
durable arrival record. (Platform-level abuse handling is out of
scope for this batch.)
