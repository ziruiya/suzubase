// Batch 4 directed tests: X-C1 People + X-C2 direct messages, against
// the frozen basis in BATCH4-SEG0-EVIDENCE-20261212 and the ledger
// freeze rulings (measured kintone form wins):
//  - member pages reachable from the member index; profile fields are
//    the existing directory fields only;
//  - posts: publish + time-ordered stream, NO edit path, author-only
//    soft delete; comments nest and are author-deletable; likes toggle
//    with a visible liker list; mentions arrive via the center;
//  - follows are free (no approval), idempotent, self-follow refused;
//  - arrival rides the notification center as sourceType PEOPLE with
//    emailState 'skipped' (never email, never SMTP);
//  - direct messages: 1-to-1 only, entered per peer, attachments via
//    the staged people-file lifecycle, single-sided delete (hide),
//    a new message lifts the hide, third parties and administrators
//    have no read path to other pairs' bodies;
//  - deactivation freezes the member's X-C surface (page / follow /
//    send all refuse) while data is retained and the peer keeps
//    read-only history; reactivation restores everything;
//  - the shared FeatureGate entry xc-people-messages (factory
//    available): switching the tenant to deferred hides both surfaces
//    (404) with data retained, clearing the override restores them.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Client } = require('pg');
const { expectRequest, login, provision, request } = require('./support.cjs');

const req = (status, method, path, options = {}) => expectRequest(status, path, { method, ...options });
const apiUrl = process.env.TEST_API_URL ?? 'http://api:3000';

async function sql(text, params) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, params)).rows; } finally { await client.end(); }
}

async function setup() {
  const admin = await provision({ isAdmin: true });
  const adminToken = await login(admin);
  const a = await provision({ tenantId: admin.tenantId });
  const b = await provision({ tenantId: admin.tenantId });
  const c = await provision({ tenantId: admin.tenantId });
  for (const [member, name] of [[a, 'Alice B4'], [b, 'Bob B4'], [c, 'Carol B4']]) {
    await req(200, 'PATCH', '/tenant/users/' + member.userId, { token: adminToken, body: { displayName: name } });
  }
  return { admin, adminToken, a, b, c, tokenA: await login(a), tokenB: await login(b), tokenC: await login(c) };
}

async function peopleNotices(token, kind) {
  const page = await req(200, 'GET', '/notifications', { token });
  return page.items.filter((item) => item.sourceType === 'PEOPLE'
    && (!kind || item.ruleKey === 'people:' + kind));
}

const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000000020001e221bc330000000049454e44ae426082',
  'hex');

async function uploadPng(token, name) {
  const response = await fetch(new URL(`/people/files?name=${encodeURIComponent(name)}&type=image/png`, apiUrl), {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'x-forwarded-for': '127.0.0.1', 'Content-Type': 'application/octet-stream' },
    body: PNG,
    signal: AbortSignal.timeout(10000),
  });
  const body = await response.json();
  assert.equal(response.status, 201, JSON.stringify(body));
  return body;
}

async function download(token, fileId) {
  const response = await fetch(new URL('/people/files/' + fileId, apiUrl), {
    headers: { Authorization: `Bearer ${token}`, 'x-forwarded-for': '127.0.0.1' },
    signal: AbortSignal.timeout(10000),
  });
  return { status: response.status, data: Buffer.from(await response.arrayBuffer()) };
}

test('B4-01 member index and member pages are reachable; strangers and other tenants are not', async () => {
  const { a, b, tokenA } = await setup();
  const index = await req(200, 'GET', '/people/members', { token: tokenA });
  const names = index.members.map((member) => member.displayName);
  assert.ok(names.includes('Alice B4') && names.includes('Bob B4') && names.includes('Carol B4'));
  assert.ok(!index.members.some((member) => member.email === 'system@invalid'), 'system principal is not a people member');
  const page = await req(200, 'GET', '/people/users/' + b.userId, { token: tokenA });
  assert.equal(page.profile.displayName, 'Bob B4');
  assert.equal(page.isSelf, false);
  assert.deepEqual(page.posts, []);
  const self = await req(200, 'GET', '/people/users/' + a.userId, { token: tokenA });
  assert.equal(self.isSelf, true);
  await req(404, 'GET', '/people/users/00000000-0000-4000-8000-000000000000', { token: tokenA });
  const outsider = await provision({});
  const outsiderToken = await login(outsider);
  await req(404, 'GET', '/people/users/' + b.userId, { token: outsiderToken });
  // Tenant isolation is positive here: the outsider's own member
  // index is their own tenant's (one member), never this tenant's.
  const ownIndex = await req(200, 'GET', '/people/members', { token: outsiderToken });
  assert.deepEqual(ownIndex.members.map((member) => member.userId), [outsider.userId]);
});

test('B4-02 post, mention, comment, like: full chain through the notification center', async () => {
  const { a, b, c, tokenA, tokenB, tokenC } = await setup();
  const { post } = await req(201, 'POST', '/people/posts', {
    token: tokenB, body: { body: 'Hello people', mentionUserIds: [a.userId] },
  });
  assert.equal(post.authorName, 'Bob B4');
  assert.deepEqual(post.mentions.map((mention) => mention.userId), [a.userId]);

  const mentionNotices = await peopleNotices(tokenA, 'mention');
  assert.equal(mentionNotices.length, 1);
  assert.equal(mentionNotices[0].appName, 'People');
  const rows = await sql(
    'SELECT source_type, email_state, app_id, record_id FROM notifications WHERE id = $1', [mentionNotices[0].id]);
  assert.equal(rows[0].source_type, 'PEOPLE');
  assert.equal(rows[0].email_state, 'skipped', 'people arrival never enters the email path');
  assert.equal(rows[0].app_id, null);
  assert.equal(rows[0].record_id, null);
  const opened = await req(201, 'POST', '/notifications/' + mentionNotices[0].id + '/open', { token: tokenA });
  assert.equal(opened.sourceType, 'PEOPLE');

  const page = await req(200, 'GET', '/people/users/' + b.userId, { token: tokenA });
  assert.equal(page.posts.length, 1);
  assert.equal(page.posts[0].body, 'Hello people');

  const { comment } = await req(201, 'POST', `/people/posts/${post.id}/comments`, {
    token: tokenA, body: { body: 'Nice one', mentionUserIds: [c.userId] },
  });
  assert.equal((await peopleNotices(tokenB, 'comment')).length, 1);
  assert.equal((await peopleNotices(tokenC, 'mention')).length, 1);

  const liked = await req(200, 'PUT', `/people/posts/${post.id}/like`, { token: tokenA });
  assert.deepEqual(liked, { liked: true, likeCount: 1 });
  const reliked = await req(200, 'PUT', `/people/posts/${post.id}/like`, { token: tokenA });
  assert.equal(reliked.likeCount, 1, 'repeat like is idempotent');
  assert.equal((await peopleNotices(tokenB, 'like')).length, 1, 'repeat like does not re-notify');
  const likers = await req(200, 'GET', `/people/posts/${post.id}/likes`, { token: tokenC });
  assert.deepEqual(likers.likes.map((like) => like.userId), [a.userId]);
  const unliked = await req(200, 'DELETE', `/people/posts/${post.id}/like`, { token: tokenA });
  assert.deepEqual(unliked, { liked: false, likeCount: 0 });

  // No edit path exists for posts at all (author included).
  const editAttempt = await request(`/people/posts/${post.id}`, { method: 'PUT', token: tokenB, body: { body: 'edited' } });
  assert.equal(editAttempt.status, 404);
  const patchAttempt = await request(`/people/posts/${post.id}`, { method: 'PATCH', token: tokenB, body: { body: 'edited' } });
  assert.equal(patchAttempt.status, 404);

  // Comment deletion belongs to the comment author only.
  await req(404, 'DELETE', `/people/posts/${post.id}/comments/${comment.id}`, { token: tokenC });
  await req(200, 'DELETE', `/people/posts/${post.id}/comments/${comment.id}`, { token: tokenA });
  const afterCommentDelete = await req(200, 'GET', '/people/users/' + b.userId, { token: tokenA });
  assert.equal(afterCommentDelete.posts[0].comments.length, 0);

  // Post deletion belongs to the post author only.
  await req(404, 'DELETE', '/people/posts/' + post.id, { token: tokenA });
  await req(200, 'DELETE', '/people/posts/' + post.id, { token: tokenB });
  const afterPostDelete = await req(200, 'GET', '/people/users/' + b.userId, { token: tokenA });
  assert.equal(afterPostDelete.posts.length, 0);
});

test('B4-03 follows are free, idempotent, and refuse self-follow', async () => {
  const { a, b, tokenA, tokenB } = await setup();
  await req(400, 'PUT', '/people/follows/' + a.userId, { token: tokenA });
  const followed = await req(200, 'PUT', '/people/follows/' + b.userId, { token: tokenA });
  assert.deepEqual(followed, { following: true });
  await req(200, 'PUT', '/people/follows/' + b.userId, { token: tokenA });
  assert.equal((await peopleNotices(tokenB, 'follow')).length, 1, 'repeat follow does not re-notify');
  const index = await req(200, 'GET', '/people/members', { token: tokenA });
  assert.equal(index.members.find((member) => member.userId === b.userId).following, true);
  const page = await req(200, 'GET', '/people/users/' + b.userId, { token: tokenA });
  assert.equal(page.following, true);
  const unfollowed = await req(200, 'DELETE', '/people/follows/' + b.userId, { token: tokenA });
  assert.deepEqual(unfollowed, { following: false });
});

test('B4-04 direct messages round-trip with a staged attachment; third parties cannot read', async () => {
  const { a, b, c, adminToken, tokenA, tokenB, tokenC } = await setup();
  const staged = await uploadPng(tokenA, 'b4-note.png');
  assert.equal(staged.state, 'READY');
  const stagedDownload = await download(tokenA, staged.id);
  assert.equal(stagedDownload.status, 200);
  assert.ok(stagedDownload.data.equals(PNG));
  await req(404, 'GET', '/people/files/' + staged.id, { token: tokenB });

  const { message } = await req(201, 'POST', '/people/messages/' + b.userId, {
    token: tokenA, body: { body: 'Hi Bob, see attached', attachmentFileIds: [staged.id] },
  });
  assert.equal(message.attachments.length, 1);
  assert.equal(message.attachments[0].fileId, staged.id);

  const threadB = await req(200, 'GET', '/people/messages/' + a.userId, { token: tokenB });
  assert.equal(threadB.messages.length, 1);
  assert.equal(threadB.messages[0].body, 'Hi Bob, see attached');
  assert.equal(threadB.canSend, true);
  const peerDownload = await download(tokenB, staged.id);
  assert.equal(peerDownload.status, 200);
  assert.ok(peerDownload.data.equals(PNG));
  assert.equal((await peopleNotices(tokenB, 'message')).length, 1);

  // A third member only ever sees their own (empty) thread with B, and
  // an administrator's "thread" with A is their own empty one: no
  // surface exposes the A-B conversation to anyone else.
  const threadC = await req(200, 'GET', '/people/messages/' + b.userId, { token: tokenC });
  assert.equal(threadC.conversationId, null);
  assert.deepEqual(threadC.messages, []);
  const threadAdmin = await req(200, 'GET', '/people/messages/' + a.userId, { token: adminToken });
  assert.deepEqual(threadAdmin.messages, []);
  const thirdDownload = await download(tokenC, staged.id);
  assert.equal(thirdDownload.status, 404);

  const reply = await req(201, 'POST', '/people/messages/' + a.userId, { token: tokenB, body: { body: 'Got it' } });
  assert.ok(reply.message.id);
  const threadA = await req(200, 'GET', '/people/messages/' + b.userId, { token: tokenA });
  assert.equal(threadA.messages.length, 2);
  assert.equal(threadA.messages[0].body, 'Got it', 'newest first');
});

test('B4-05 single-sided delete hides only my side; a new message lifts the hide', async () => {
  const { a, b, tokenA, tokenB } = await setup();
  await req(201, 'POST', '/people/messages/' + b.userId, { token: tokenA, body: { body: 'first' } });
  await req(200, 'DELETE', '/people/messages/' + b.userId, { token: tokenA });
  const hiddenSide = await req(200, 'GET', '/people/messages/' + b.userId, { token: tokenA });
  assert.deepEqual(hiddenSide.messages, []);
  assert.ok(hiddenSide.conversationId, 'the conversation itself is retained');
  const peerSide = await req(200, 'GET', '/people/messages/' + a.userId, { token: tokenB });
  assert.equal(peerSide.messages.length, 1, 'the peer keeps everything');
  await req(201, 'POST', '/people/messages/' + a.userId, { token: tokenB, body: { body: 'second' } });
  const lifted = await req(200, 'GET', '/people/messages/' + b.userId, { token: tokenA });
  assert.equal(lifted.messages.length, 1, 'only the new message is visible after my hide');
  assert.equal(lifted.messages[0].body, 'second');
});

test('B4-06 deactivation freezes the X-C surface, retains data, reactivation restores', async () => {
  const { admin, adminToken, a, b, c, tokenA, tokenB } = await setup();
  const tokenC = await login(c);
  const { post } = await req(201, 'POST', '/people/posts', { token: tokenC, body: { body: 'Carol post' } });
  assert.ok(post.id);
  await req(201, 'POST', '/people/messages/' + c.userId, { token: tokenA, body: { body: 'Hi Carol' } });

  await req(201, 'POST', '/tenant/users/' + c.userId + '/disable', { token: adminToken });
  const [member] = await sql('SELECT disabled_at FROM tenant_members WHERE tenant_id = $1 AND user_id = $2',
    [admin.tenantId, c.userId]);
  assert.ok(member.disabled_at, 'deactivation marker is set');

  await req(404, 'GET', '/people/users/' + c.userId, { token: tokenB });
  const index = await req(200, 'GET', '/people/members', { token: tokenB });
  assert.ok(!index.members.some((entry) => entry.userId === c.userId));
  await req(404, 'PUT', '/people/follows/' + c.userId, { token: tokenB });
  await req(404, 'POST', '/people/messages/' + c.userId, { token: tokenB, body: { body: 'still there?' } });
  const frozenThread = await req(200, 'GET', '/people/messages/' + c.userId, { token: tokenA });
  assert.equal(frozenThread.canSend, false);
  assert.equal(frozenThread.messages.length, 1, 'the peer keeps read-only history');

  await req(201, 'POST', '/tenant/users/' + c.userId + '/reactivate', { token: adminToken });
  const restored = await req(200, 'GET', '/people/users/' + c.userId, { token: tokenB });
  assert.equal(restored.posts.length, 1, 'posts return untouched after reactivation');
  assert.equal(restored.posts[0].body, 'Carol post');
  const liveThread = await req(200, 'GET', '/people/messages/' + c.userId, { token: tokenA });
  assert.equal(liveThread.canSend, true);
});

test('B4-07 the shared gate hides both surfaces with data retained, and restores them', async () => {
  const { adminToken, b, tokenA, tokenB } = await setup();
  const { post } = await req(201, 'POST', '/people/posts', { token: tokenB, body: { body: 'Gate post' } });
  assert.ok(post.id);
  const availability = await req(200, 'GET', '/tenant/feature-gates/availability', { token: tokenA });
  const entry = availability.features.find((feature) => feature.id === 'xc-people-messages');
  assert.deepEqual(
    { state: entry.state, usable: entry.usable }, { state: 'available', usable: true },
    'factory state is available');

  await req(200, 'PUT', '/tenant/feature-gates/xc-people-messages', { token: adminToken, body: { state: 'deferred' } });
  await req(404, 'GET', '/people/members', { token: tokenA });
  await req(404, 'GET', '/people/users/' + b.userId, { token: tokenA });
  await req(404, 'POST', '/people/posts', { token: tokenB, body: { body: 'while gated' } });
  await req(404, 'GET', '/people/messages/' + b.userId, { token: tokenA });

  await req(200, 'PUT', '/tenant/feature-gates/xc-people-messages', { token: adminToken, body: { state: null } });
  const restored = await req(200, 'GET', '/people/users/' + b.userId, { token: tokenA });
  assert.equal(restored.posts.length, 1, 'data survived the off/on cycle untouched');
  assert.equal(restored.posts[0].body, 'Gate post');
});
