const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { join } = require('node:path');
const { Client } = require('pg');
const { test } = require('node:test');
const { configureRuntime, expectRequest, login, provision, request } = require('./support.cjs');

// R7 wave 2 (SPA): space topic post attachments -- dual-ownership file
// lifecycle, frozen contract marker suzubase-r7-w2-contracts-final-20261201.

const apiUrl = process.env.TEST_API_URL ?? 'http://api:3000';
const PDF = Buffer.from('%PDF-1.4\n%%EOF\n');

async function withSql(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

function storageRoot() {
  return process.env.ATTACHMENT_DIRECTORY ?? join(process.cwd(), 'attachments');
}

async function world() {
  const admin = await provision({ isAdmin: true });
  const owner = await provision({ tenantId: admin.tenantId });
  const member = await provision({ tenantId: admin.tenantId });
  const outsider = await provision({ tenantId: admin.tenantId });
  const tokens = {
    admin: await login(admin), owner: await login(owner),
    member: await login(member), outsider: await login(outsider),
  };
  const space = await expectRequest(201, '/spaces', {
    method: 'POST', token: tokens.owner, body: { name: 'SPA space', visibility: 'members-only' },
  });
  await expectRequest(201, '/spaces/' + space.id + '/members', {
    method: 'POST', token: tokens.owner,
    body: { subjectKind: 'user', subjectId: member.userId, role: 'member' },
  });
  const detail = await expectRequest(200, '/spaces/' + space.id, { token: tokens.owner });
  const topic = detail.topics.find((item) => item.isDefault) ?? detail.topics[0];
  return { admin, owner, member, outsider, tokens, space, topicId: topic.id };
}

async function upload(token, spaceId, topicId, name, body = PDF, type = 'application/pdf') {
  const response = await fetch(new URL(
    '/spaces/' + spaceId + '/topics/' + topicId + '/files?'
      + new URLSearchParams({ name, type }), apiUrl), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream' },
    body,
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

async function download(token, spaceId, topicId, postId, fileId) {
  const response = await fetch(new URL(
    '/spaces/' + spaceId + '/topics/' + topicId + '/posts/' + postId + '/files/' + fileId, apiUrl), {
    headers: { Authorization: 'Bearer ' + token },
  });
  return { status: response.status, data: Buffer.from(await response.arrayBuffer()) };
}

async function stage(token, spaceId, topicId, count, prefix = 'f') {
  const ids = [];
  for (let i = 0; i < count; i++) {
    const result = await upload(token, spaceId, topicId, prefix + i + '.pdf');
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.equal(result.body.state, 'READY');
    ids.push(result.body.id);
  }
  return ids;
}

async function createPost(token, spaceId, topicId, attachmentIds, status = 201) {
  return expectRequest(status, '/spaces/' + spaceId + '/topics/' + topicId + '/posts', {
    method: 'POST', token,
    body: { body: 'post body', ...(attachmentIds?.length ? { attachmentIds } : {}) },
  });
}

async function listPosts(token, spaceId, topicId) {
  return expectRequest(200, '/spaces/' + spaceId + '/topics/' + topicId + '/posts', { token });
}

async function refState(tenantId, fileId) {
  return withSql(async (db) => {
    const { rows } = await db.query(
      `SELECT r.state AS ref_state, f.state AS file_state, f.purged_at IS NOT NULL AS purged
       FROM space_post_attachments r JOIN space_files f
         ON f.tenant_id = r.tenant_id AND f.space_id = r.space_id AND f.id = r.file_id
       WHERE r.tenant_id = $1 AND r.file_id = $2`, [tenantId, fileId]);
    return rows[0];
  });
}

test('SPA-01 staged upload activates on post create; list + download + audit agree', async () => {
  const w = await world();
  const [fileId] = await stage(w.tokens.owner, w.space.id, w.topicId, 1, 'one');
  const staged = await refState(w.owner.tenantId, fileId);
  assert.deepEqual([staged.ref_state, staged.file_state], ['staged', 'READY']);
  // A staged file is not downloadable before activation.
  const post = await createPost(w.tokens.owner, w.space.id, w.topicId, [fileId]);
  const active = await refState(w.owner.tenantId, fileId);
  assert.deepEqual([active.ref_state, active.file_state], ['active', 'ATTACHED']);
  const posts = await listPosts(w.tokens.owner, w.space.id, w.topicId);
  const shown = posts.find((item) => item.id === post.id);
  assert.equal(shown.attachments.length, 1);
  assert.equal(shown.attachments[0].fileId, fileId);
  assert.equal(shown.attachments[0].name, 'one0.pdf');
  const got = await download(w.tokens.member, w.space.id, w.topicId, post.id, fileId);
  assert.equal(got.status, 200);
  assert.deepEqual(got.data, PDF);
  // Non-members never see the post or the file.
  assert.equal((await download(w.tokens.outsider, w.space.id, w.topicId, post.id, fileId)).status, 404);
  const actions = await withSql(async (db) => {
    const { rows } = await db.query(
      `SELECT action FROM space_audit_events WHERE tenant_id = $1 AND space_id = $2 ORDER BY occurred_at, action`,
      [w.owner.tenantId, w.space.id]);
    return rows.map(({ action }) => action);
  });
  assert.ok(actions.includes('space.file.upload'));
  assert.ok(actions.includes('space.file.attach'));
});

test('SPA-02 per-post limit of 10 is enforced atomically under concurrent replacement', async () => {
  const w = await world();
  const ten = await stage(w.tokens.owner, w.space.id, w.topicId, 10, 'ten');
  const post = await createPost(w.tokens.owner, w.space.id, w.topicId, ten);
  const extra = await stage(w.tokens.owner, w.space.id, w.topicId, 1, 'extra');
  // An 11th attachment is rejected on create (fresh staged files) ...
  const eleven = await stage(w.tokens.owner, w.space.id, w.topicId, 11, 'elv');
  await createPost(w.tokens.owner, w.space.id, w.topicId, eleven, 400);
  // ... and on replacement (10 active + 1 staged).
  const overflow = await request('/spaces/' + w.space.id + '/topics/' + w.topicId + '/posts/' + post.id, {
    method: 'PATCH', token: w.tokens.owner, body: { body: 'x', attachmentIds: [...ten, ...extra] },
  });
  assert.equal(overflow.status, 400);
  // Race: two concurrent replacements, each keeping the same 6 base files
  // and adding a disjoint set of 4. The committed result must be exactly
  // one of the two sets (never a mix, never more than 10).
  const base = ten.slice(0, 6);
  const setA = await stage(w.tokens.owner, w.space.id, w.topicId, 4, 'racea');
  const setB = await stage(w.tokens.owner, w.space.id, w.topicId, 4, 'raceb');
  const patch = (ids) => fetch(new URL(
    '/spaces/' + w.space.id + '/topics/' + w.topicId + '/posts/' + post.id, apiUrl), {
    method: 'PATCH',
    headers: { Authorization: 'Bearer ' + w.tokens.owner, 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: 'race', attachmentIds: ids }),
  }).then(async (response) => ({ status: response.status, body: await response.json().catch(() => ({})) }));
  const [ra, rb] = await Promise.all([patch([...base, ...setA]), patch([...base, ...setB])]);
  // At least one racer commits; the other either replaces it wholesale
  // (200) or is rejected by the limit check (400). What must never happen
  // is a mixed or over-limit committed set (asserted below).
  assert.ok(ra.status === 200 || rb.status === 200, JSON.stringify([ra, rb]));
  assert.ok([200, 400].includes(ra.status) && [200, 400].includes(rb.status),
    JSON.stringify([ra, rb]));
  const posts = await listPosts(w.tokens.owner, w.space.id, w.topicId);
  const finalIds = posts.find((item) => item.id === post.id).attachments
    .map(({ fileId }) => fileId).sort();
  const expectA = [...base, ...setA].sort();
  const expectB = [...base, ...setB].sort();
  assert.ok(
    JSON.stringify(finalIds) === JSON.stringify(expectA)
      || JSON.stringify(finalIds) === JSON.stringify(expectB),
    'final set must be exactly one racing set, got ' + JSON.stringify(finalIds));
  assert.equal(finalIds.length, 10);
});

test('SPA-03 activation re-checks membership, topic, space and uploader', async () => {
  const w = await world();
  // (a) membership revoked between upload and activation.
  const [memberFile] = await stage(w.tokens.member, w.space.id, w.topicId, 1, 'mem');
  await expectRequest(200, '/spaces/' + w.space.id + '/members/user/' + w.member.userId, {
    method: 'DELETE', token: w.tokens.owner,
  });
  await createPost(w.tokens.member, w.space.id, w.topicId, [memberFile], 404);
  assert.equal((await refState(w.owner.tenantId, memberFile)).ref_state, 'staged');
  // (b) another user cannot activate someone else's staged file.
  const [ownerFile] = await stage(w.tokens.owner, w.space.id, w.topicId, 1, 'own');
  await expectRequest(201, '/spaces/' + w.space.id + '/members', {
    method: 'POST', token: w.tokens.owner,
    body: { subjectKind: 'user', subjectId: w.member.userId, role: 'member' },
  });
  const stolen = await request('/spaces/' + w.space.id + '/topics/' + w.topicId + '/posts', {
    method: 'POST', token: w.tokens.member, body: { body: 'steal', attachmentIds: [ownerFile] },
  });
  assert.equal(stolen.status, 400);
  assert.equal((await refState(w.owner.tenantId, ownerFile)).ref_state, 'staged');
  // (c) topic archived between upload and activation (a non-default topic:
  // the default topic cannot be archived by design).
  const space2 = await expectRequest(201, '/spaces', {
    method: 'POST', token: w.tokens.owner, body: { name: 'SPA topic', visibility: 'members-only' },
  });
  await expectRequest(200, '/spaces/' + space2.id, {
    method: 'PATCH', token: w.tokens.owner, body: { portalMultiTopic: true },
  });
  const topic2 = await expectRequest(201, '/spaces/' + space2.id + '/topics', {
    method: 'POST', token: w.tokens.owner, body: { title: 'Second topic' },
  });
  const [topicFile] = await stage(w.tokens.owner, space2.id, topic2.id, 1, 'top');
  await expectRequest(200, '/spaces/' + space2.id + '/topics/' + topic2.id, {
    method: 'DELETE', token: w.tokens.owner,
  });
  await createPost(w.tokens.owner, space2.id, topic2.id, [topicFile], 404);
  assert.equal((await refState(w.owner.tenantId, topicFile)).ref_state, 'staged');
  // (d) space deleted between upload and activation.
  const space3 = await expectRequest(201, '/spaces', {
    method: 'POST', token: w.tokens.owner, body: { name: 'SPA gone', visibility: 'members-only' },
  });
  const detail3 = await expectRequest(200, '/spaces/' + space3.id, { token: w.tokens.owner });
  const [spaceFile] = await stage(w.tokens.owner, space3.id, detail3.topics[0].id, 1, 'spc');
  await expectRequest(200, '/spaces/' + space3.id, { method: 'DELETE', token: w.tokens.owner });
  await createPost(w.tokens.owner, space3.id, detail3.topics[0].id, [spaceFile], 404);
  assert.equal((await refState(w.owner.tenantId, spaceFile)).ref_state, 'staged');
});

test('SPA-04 post soft-delete releases references in the same transaction', async () => {
  const w = await world();
  const [fileId] = await stage(w.tokens.owner, w.space.id, w.topicId, 1, 'del');
  const post = await createPost(w.tokens.owner, w.space.id, w.topicId, [fileId]);
  await expectRequest(200, '/spaces/' + w.space.id + '/topics/' + w.topicId + '/posts/' + post.id, {
    method: 'DELETE', token: w.tokens.owner,
  });
  const after = await refState(w.owner.tenantId, fileId);
  assert.deepEqual([after.ref_state, after.file_state], ['released', 'DELETED']);
  assert.equal((await download(w.tokens.owner, w.space.id, w.topicId, post.id, fileId)).status, 404);
});

test('SPA-05 download re-evaluates membership and space status on every request', async () => {
  const w = await world();
  const [fileId] = await stage(w.tokens.owner, w.space.id, w.topicId, 1, 'dl');
  const post = await createPost(w.tokens.owner, w.space.id, w.topicId, [fileId]);
  assert.equal((await download(w.tokens.member, w.space.id, w.topicId, post.id, fileId)).status, 200);
  await expectRequest(200, '/spaces/' + w.space.id + '/members/user/' + w.member.userId, {
    method: 'DELETE', token: w.tokens.owner,
  });
  assert.equal((await download(w.tokens.member, w.space.id, w.topicId, post.id, fileId)).status, 404);
  // Space soft-delete hides attachments immediately; restore brings them
  // back (visibility and physical cleanup are separate models).
  await expectRequest(200, '/spaces/' + w.space.id, { method: 'DELETE', token: w.tokens.owner });
  assert.equal((await download(w.tokens.owner, w.space.id, w.topicId, post.id, fileId)).status, 404);
  await expectRequest(201, '/spaces/' + w.space.id + '/restore', {
    method: 'POST', token: w.tokens.admin,
  });
  assert.equal((await download(w.tokens.owner, w.space.id, w.topicId, post.id, fileId)).status, 200);
});

test('SPA-06 space purge snapshots cleanup tasks; worker proves zero residue', async () => {
  configureRuntime();
  const { LocalStorageAdapter } = require('../../../apps/api/dist/storage.js');
  const { spaceAttachmentKey } = require('../../../apps/api/dist/storage.js');
  const { processSpaceFileCleanup } = require('../../../apps/api/dist/file-maintenance.js');
  const storage = new LocalStorageAdapter(storageRoot());
  const w = await world();
  const [fileId] = await stage(w.tokens.owner, w.space.id, w.topicId, 1, 'purge');
  await createPost(w.tokens.owner, w.space.id, w.topicId, [fileId]);
  const key = spaceAttachmentKey(w.owner.tenantId, w.space.id, fileId);
  assert.equal(await storage.exists(key), true);
  await expectRequest(200, '/spaces/' + w.space.id, { method: 'DELETE', token: w.tokens.owner });
  const purged = await expectRequest(201, '/spaces/' + w.space.id + '/purge', {
    method: 'POST', token: w.tokens.admin,
  });
  assert.equal(purged.fileCleanupTasks, 1);
  const before = await withSql(async (db) => {
    const files = await db.query('SELECT count(*)::int AS n FROM space_files WHERE tenant_id = $1 AND space_id = $2',
      [w.owner.tenantId, w.space.id]);
    const refs = await db.query('SELECT count(*)::int AS n FROM space_post_attachments WHERE tenant_id = $1 AND space_id = $2',
      [w.owner.tenantId, w.space.id]);
    const tasks = await db.query(
      `SELECT state, storage_key FROM space_file_cleanup_tasks WHERE tenant_id = $1 AND space_id = $2`,
      [w.owner.tenantId, w.space.id]);
    return { files: files.rows[0].n, refs: refs.rows[0].n, tasks: tasks.rows };
  });
  assert.deepEqual([before.files, before.refs], [0, 0]);
  assert.deepEqual(before.tasks, [{ state: 'PENDING', storage_key: key }]);
  const result = await processSpaceFileCleanup(
    { tenantId: w.owner.tenantId, userId: w.owner.userId }, storage);
  assert.deepEqual(result, { done: 1, failed: 0, pending: 0 });
  assert.equal(await storage.exists(key), false);
  const taskState = await withSql(async (db) => {
    const { rows } = await db.query(
      'SELECT state FROM space_file_cleanup_tasks WHERE tenant_id = $1 AND space_id = $2',
      [w.owner.tenantId, w.space.id]);
    return rows[0].state;
  });
  assert.equal(taskState, 'DONE');
});

test('SPA-07 staged expiry and deleted retention are cleaned by maintenance', async () => {
  configureRuntime();
  const { LocalStorageAdapter, spaceAttachmentKey } = require('../../../apps/api/dist/storage.js');
  const { cleanupSpaceFiles } = require('../../../apps/api/dist/file-maintenance.js');
  const storage = new LocalStorageAdapter(storageRoot());
  const w = await world();
  const context = { tenantId: w.owner.tenantId, userId: w.owner.userId };
  const retention = { deletedHours: 720, temporaryHours: 24 };
  // Staged, never activated, backdated past the temporary window.
  const [stagedId] = await stage(w.tokens.owner, w.space.id, w.topicId, 1, 'old');
  await withSql((db) => db.query(
    `UPDATE space_post_attachments SET created_at = now() - interval '25 hours'
     WHERE tenant_id = $1 AND file_id = $2`, [w.owner.tenantId, stagedId]));
  const first = await cleanupSpaceFiles(context, retention, storage);
  assert.deepEqual(first, { expiredStaged: 1, purgedDeleted: 0, failed: 0 });
  const stagedAfter = await refState(w.owner.tenantId, stagedId);
  assert.deepEqual([stagedAfter.ref_state, stagedAfter.purged], ['released', true]);
  assert.equal(await storage.exists(spaceAttachmentKey(w.owner.tenantId, w.space.id, stagedId)), false);
  // Released by post delete, backdated past the deleted retention window.
  const [deletedId] = await stage(w.tokens.owner, w.space.id, w.topicId, 1, 'gone');
  const post = await createPost(w.tokens.owner, w.space.id, w.topicId, [deletedId]);
  await expectRequest(200, '/spaces/' + w.space.id + '/topics/' + w.topicId + '/posts/' + post.id, {
    method: 'DELETE', token: w.tokens.owner,
  });
  await withSql((db) => db.query(
    `UPDATE space_files SET deleted_at = now() - interval '721 hours'
     WHERE tenant_id = $1 AND id = $2`, [w.owner.tenantId, deletedId]));
  const second = await cleanupSpaceFiles(context, retention, storage);
  assert.deepEqual(second, { expiredStaged: 0, purgedDeleted: 1, failed: 0 });
  assert.equal((await refState(w.owner.tenantId, deletedId)).purged, true);
  assert.equal(await storage.exists(spaceAttachmentKey(w.owner.tenantId, w.space.id, deletedId)), false);
});

test('SPA-08 tenant usage counts each retained object once across reference states', async () => {
  const w = await world();
  const sum = () => withSql(async (db) => {
    const { rows } = await db.query(
      `SELECT COALESCE(SUM(bytes), 0)::int AS total FROM space_files
       WHERE tenant_id = $1 AND purged_at IS NULL`, [w.owner.tenantId]);
    return rows[0].total;
  });
  const [fileId] = await stage(w.tokens.owner, w.space.id, w.topicId, 1, 'use');
  assert.equal(await sum(), PDF.length);
  const post = await createPost(w.tokens.owner, w.space.id, w.topicId, [fileId]);
  assert.equal(await sum(), PDF.length);
  await expectRequest(200, '/spaces/' + w.space.id + '/topics/' + w.topicId + '/posts/' + post.id, {
    method: 'DELETE', token: w.tokens.owner,
  });
  // Released but retained (deleted retention window): still one object.
  assert.equal(await sum(), PDF.length);
});

test('SPA-09 guest access intersects with post attachments', async () => {
  const owner = await provision({ isAdmin: true });
  const ownerToken = await login(owner);
  const space = await expectRequest(201, '/spaces', {
    method: 'POST', token: ownerToken, body: { name: 'SPA guest', visibility: 'members-only' },
  });
  await expectRequest(200, '/spaces/' + space.id + '/guests/access', {
    method: 'PATCH', token: ownerToken, body: { enabled: true },
  });
  const detail = await expectRequest(200, '/spaces/' + space.id, { token: ownerToken });
  const topicId = detail.topics[0].id;
  const guestEmail = 'guest-' + randomUUID() + '@example.test';
  const invitation = await expectRequest(201, '/spaces/' + space.id + '/guests/invitations', {
    method: 'POST', token: ownerToken, body: { email: guestEmail },
  });
  const guestPassword = ['Gue', 'st-Pa', 'ss-12', '3!'].join('');
  const accepted = await expectRequest(201, '/guest-invitations/accept', {
    method: 'POST',
    body: { token: invitation.token, displayName: 'Guest', password: guestPassword },
  });
  const guestToken = accepted.accessToken;
  const uploaded = await upload(guestToken, space.id, topicId, 'guest.pdf');
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
  const post = await createPost(guestToken, space.id, topicId, [uploaded.body.id]);
  assert.equal((await download(guestToken, space.id, topicId, post.id, uploaded.body.id)).status, 200);
  // Turning guest access off cuts attachment reads immediately.
  await expectRequest(200, '/spaces/' + space.id + '/guests/access', {
    method: 'PATCH', token: ownerToken, body: { enabled: false },
  });
  assert.equal((await download(guestToken, space.id, topicId, post.id, uploaded.body.id)).status, 404);
});

test('SPA-10 FAILED cleanup task parks; an admin requeue completes it', async () => {
  configureRuntime();
  const { LocalStorageAdapter, spaceAttachmentKey } = require('../../../apps/api/dist/storage.js');
  const { processSpaceFileCleanup } = require('../../../apps/api/dist/file-maintenance.js');
  const { mkdir, rm, writeFile } = require('node:fs/promises');
  const storage = new LocalStorageAdapter(storageRoot());
  const w = await world();
  const context = { tenantId: w.owner.tenantId, userId: w.owner.userId };
  const [fileId] = await stage(w.tokens.owner, w.space.id, w.topicId, 1, 'fail');
  await createPost(w.tokens.owner, w.space.id, w.topicId, [fileId]);
  const key = spaceAttachmentKey(w.owner.tenantId, w.space.id, fileId);
  await expectRequest(200, '/spaces/' + w.space.id, { method: 'DELETE', token: w.tokens.owner });
  const purged = await expectRequest(201, '/spaces/' + w.space.id + '/purge', {
    method: 'POST', token: w.tokens.admin,
  });
  assert.equal(purged.fileCleanupTasks, 1);
  const taskRow = () => withSql(async (db) => {
    const { rows } = await db.query(
      'SELECT id, state, attempts FROM space_file_cleanup_tasks WHERE tenant_id = $1 AND space_id = $2',
      [w.owner.tenantId, w.space.id]);
    return rows[0];
  });
  const task = await taskRow();
  // Sabotage: replace the stored object with a non-empty directory, so
  // removal keeps failing while exists() still reports it as present.
  const objectPath = join(storageRoot(), key);
  await rm(objectPath);
  await mkdir(objectPath, { recursive: true });
  await writeFile(join(objectPath, 'blocker'), 'x');
  for (let i = 0; i < 10; i++) {
    assert.deepEqual(await processSpaceFileCleanup(context, storage), { done: 0, failed: 1, pending: 0 });
  }
  const parked = await taskRow();
  assert.deepEqual([parked.state, parked.attempts], ['FAILED', 10]);
  // A FAILED task is parked: later passes no longer scan it.
  assert.deepEqual(await processSpaceFileCleanup(context, storage), { done: 0, failed: 0, pending: 0 });
  // The ops path is tenant-admin only, and only for tasks that exist.
  const memberRetry = await request('/spaces/' + w.space.id + '/file-cleanup-tasks/' + task.id + '/retry', {
    method: 'POST', token: w.tokens.member,
  });
  assert.equal(memberRetry.status, 403);
  const ghostRetry = await request('/spaces/' + w.space.id + '/file-cleanup-tasks/' + randomUUID() + '/retry', {
    method: 'POST', token: w.tokens.admin,
  });
  assert.equal(ghostRetry.status, 404);
  // Repair storage (a real object again), requeue via the ops endpoint,
  // and let the worker finish: DONE only once the object is verifiably gone.
  await rm(objectPath, { recursive: true });
  await writeFile(objectPath, PDF);
  const requeued = await expectRequest(201, '/spaces/' + w.space.id + '/file-cleanup-tasks/' + task.id + '/retry', {
    method: 'POST', token: w.tokens.admin,
  });
  assert.equal(requeued.state, 'PENDING');
  assert.deepEqual(await processSpaceFileCleanup(context, storage), { done: 1, failed: 0, pending: 0 });
  assert.equal(await storage.exists(key), false);
  assert.equal((await taskRow()).state, 'DONE');
  // A completed task cannot be requeued.
  const doneRetry = await request('/spaces/' + w.space.id + '/file-cleanup-tasks/' + task.id + '/retry', {
    method: 'POST', token: w.tokens.admin,
  });
  assert.equal(doneRetry.status, 409);
  const listed = await expectRequest(200, '/spaces/' + w.space.id + '/file-cleanup-tasks', {
    token: w.tokens.admin,
  });
  assert.equal(listed.tasks.length, 1);
  assert.equal(listed.tasks[0].state, 'DONE');
});

test('SPA-11 cleanup outcomes are audited exactly once per success', async () => {
  configureRuntime();
  const { LocalStorageAdapter } = require('../../../apps/api/dist/storage.js');
  const { cleanupSpaceFiles, processSpaceFileCleanup } = require('../../../apps/api/dist/file-maintenance.js');
  const storage = new LocalStorageAdapter(storageRoot());
  const w = await world();
  const context = { tenantId: w.owner.tenantId, userId: w.owner.userId };
  const retention = { deletedHours: 720, temporaryHours: 24 };
  const auditCount = (action, fileId) => withSql(async (db) => {
    const { rows } = await db.query(
      `SELECT count(*)::int AS n FROM space_audit_events
       WHERE tenant_id = $1 AND space_id = $2 AND action = $3 AND details->>'fileId' = $4`,
      [w.owner.tenantId, w.space.id, action, fileId]);
    return rows[0].n;
  });
  // Staged-expiry success writes exactly one space.file.expired event.
  const [stagedId] = await stage(w.tokens.owner, w.space.id, w.topicId, 1, 'aud');
  await withSql((db) => db.query(
    `UPDATE space_post_attachments SET created_at = now() - interval '25 hours'
     WHERE tenant_id = $1 AND file_id = $2`, [w.owner.tenantId, stagedId]));
  await cleanupSpaceFiles(context, retention, storage);
  assert.equal(await auditCount('space.file.expired', stagedId), 1);
  await cleanupSpaceFiles(context, retention, storage);
  assert.equal(await auditCount('space.file.expired', stagedId), 1);
  // Deleted-retention success writes exactly one space.file.purged event.
  const [deletedId] = await stage(w.tokens.owner, w.space.id, w.topicId, 1, 'aud2');
  const post = await createPost(w.tokens.owner, w.space.id, w.topicId, [deletedId]);
  await expectRequest(200, '/spaces/' + w.space.id + '/topics/' + w.topicId + '/posts/' + post.id, {
    method: 'DELETE', token: w.tokens.owner,
  });
  await withSql((db) => db.query(
    `UPDATE space_files SET deleted_at = now() - interval '721 hours'
     WHERE tenant_id = $1 AND id = $2`, [w.owner.tenantId, deletedId]));
  await cleanupSpaceFiles(context, retention, storage);
  assert.equal(await auditCount('space.file.purged', deletedId), 1);
  // Purge-task completion writes exactly one space.file.cleanup-done
  // event carrying the task id.
  const [purgedId] = await stage(w.tokens.owner, w.space.id, w.topicId, 1, 'aud3');
  await createPost(w.tokens.owner, w.space.id, w.topicId, [purgedId]);
  await expectRequest(200, '/spaces/' + w.space.id, { method: 'DELETE', token: w.tokens.owner });
  await expectRequest(201, '/spaces/' + w.space.id + '/purge', {
    method: 'POST', token: w.tokens.admin,
  });
  const task = await withSql(async (db) => {
    const { rows } = await db.query(
      'SELECT id FROM space_file_cleanup_tasks WHERE tenant_id = $1 AND space_id = $2 AND file_id = $3',
      [w.owner.tenantId, w.space.id, purgedId]);
    return rows[0];
  });
  await processSpaceFileCleanup(context, storage);
  const doneAudits = await withSql(async (db) => {
    const { rows } = await db.query(
      `SELECT details FROM space_audit_events WHERE tenant_id = $1 AND space_id = $2
       AND action = 'space.file.cleanup-done' AND details->>'fileId' = $3`,
      [w.owner.tenantId, w.space.id, purgedId]);
    return rows;
  });
  assert.equal(doneAudits.length, 1);
  assert.equal(doneAudits[0].details.taskId, task.id);
  await processSpaceFileCleanup(context, storage);
  assert.equal(await auditCount('space.file.cleanup-done', purgedId), 1);
});
