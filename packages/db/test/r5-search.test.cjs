const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { test } = require('node:test');
const { expectRequest, login, provision, publish, request, waitFor } = require('./support.cjs');

async function req(status, method, path, options = {}) {
  const result = await request(path, { ...options, method });
  assert.equal(result.status, status, JSON.stringify(result.body));
  return result.body;
}

async function setup() {
  const admin = await provision({ isAdmin: true });
  const member = await provision({ tenantId: admin.tenantId });
  const outsider = await provision({ tenantId: admin.tenantId });
  return {
    admin, member, outsider,
    adminToken: await login(admin), memberToken: await login(member),
    outsiderToken: await login(outsider),
  };
}

async function addSearchField(token, appId, code, searchMode) {
  return req(201, 'POST', '/apps/' + appId + '/fields', {
    token, body: { name: code, code, type: 'text', searchMode },
  });
}

async function addPlainField(token, appId, code, type) {
  return req(201, 'POST', '/apps/' + appId + '/fields', {
    token, body: { name: code, code, type },
  });
}

async function makeApp(token, code) {
  return req(201, 'POST', '/apps', { token, body: { code, name: 'App ' + code } });
}

async function createRecord(token, appId, data) {
  return req(201, 'POST', '/apps/' + appId + '/records', { token, body: { data } });
}

async function sync(token) {
  return req(200, 'POST', '/search/admin/sync', { token, body: {} });
}

async function gsearch(token, params) {
  const query = new URLSearchParams(params).toString();
  return req(200, 'GET', '/search/global?' + query, { token });
}

/** App + record ACL view grants for the given users (app creator keeps full rights). */
async function grantView(token, appId, userIds) {
  const app = userIds.map((id) => ({ action: 'view', subject: { kind: 'user', id } }));
  const record = userIds.map((id) => ({ action: 'view', subject: { kind: 'user', id }, conditions: [] }));
  await req(200, 'PUT', '/apps/' + appId + '/draft/acl', { token, body: { app, record, field: [] } });
  await publish(token, appId);
}

test('R5-01 field and comment hits, filters, app scoping and both sort orders', async () => {
  const ctx = await setup();
  const appA = await makeApp(ctx.adminToken, 'r5-basic-a');
  const nameA = await addSearchField(ctx.adminToken, appA.id, 'name', 'name');
  await publish(ctx.adminToken, appA.id);
  const first = await createRecord(ctx.adminToken, appA.id, { [nameA.fieldId]: '鈴木商事 テスト' });
  await req(201, 'POST', '/apps/' + appA.id + '/records/' + first.id + '/comments', {
    token: ctx.adminToken, body: { parts: [{ kind: 'text', text: 'これは秘密の会議メモです' }] },
  });
  const appB = await makeApp(ctx.adminToken, 'r5-basic-b');
  const nameB = await addSearchField(ctx.adminToken, appB.id, 'name', 'name');
  await publish(ctx.adminToken, appB.id);
  await createRecord(ctx.adminToken, appB.id, { [nameB.fieldId]: '鈴木商事 サンプル' });
  await sync(ctx.adminToken);

  const byField = await gsearch(ctx.adminToken, { q: '鈴木商事' });
  assert.equal(byField.count, '2');
  assert.equal(byField.indexReady, true);
  const hitA = byField.items.find(({ appId }) => appId === appA.id);
  assert.ok(hitA.sources.some(({ kind, fieldId }) => kind === 'field' && fieldId === nameA.fieldId));
  assert.ok(hitA.sources[0].segments.some(({ hit }) => hit));

  const scoped = await gsearch(ctx.adminToken, { q: '鈴木商事', appId: appA.id });
  assert.equal(scoped.count, '1');
  assert.equal(scoped.items[0].recordId, first.id);

  const byComment = await gsearch(ctx.adminToken, { q: '会議メモ' });
  assert.equal(byComment.count, '1');
  assert.equal(byComment.items[0].recordId, first.id);
  assert.ok(byComment.items[0].sources.some(({ kind }) => kind === 'comment'));
  assert.equal((await gsearch(ctx.adminToken, { q: '会議メモ', type: 'record' })).count, '0');
  assert.equal((await gsearch(ctx.adminToken, { q: '会議メモ', type: 'comment' })).count, '1');

  // Creator and period filters. The member needs create rights for this part.
  const memberSubject = { kind: 'user', id: ctx.member.userId };
  await req(200, 'PUT', '/apps/' + appA.id + '/draft/acl', {
    token: ctx.adminToken,
    body: {
      app: [{ action: 'view', subject: memberSubject }, { action: 'create', subject: memberSubject }],
      record: [
        { action: 'view', subject: memberSubject, conditions: [] },
        { action: 'view', subject: { kind: 'user', id: ctx.admin.userId }, conditions: [] },
      ],
      field: [],
    },
  });
  await publish(ctx.adminToken, appA.id);
  const memberRecord = await createRecord(ctx.memberToken, appA.id, { [nameA.fieldId]: '鈴木商事 メンバー' });
  await sync(ctx.adminToken);
  const byCreator = await gsearch(ctx.adminToken, { q: '鈴木商事', appId: appA.id, creator: ctx.member.userId });
  assert.deepEqual(byCreator.items.map(({ recordId }) => recordId), [memberRecord.id]);
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  assert.equal((await gsearch(ctx.adminToken, { q: '鈴木商事', from: today })).count, '3');
  assert.equal((await gsearch(ctx.adminToken, { q: '鈴木商事', from: tomorrow })).count, '0');

  // Relevance prefers hit density; created prefers recency.
  const dense = await createRecord(ctx.adminToken, appA.id, { [nameA.fieldId]: '反復反復反復テスト' });
  const sparse = await createRecord(ctx.adminToken, appA.id, { [nameA.fieldId]: '反復テスト' });
  await sync(ctx.adminToken);
  const relevance = await gsearch(ctx.adminToken, { q: '反復', appId: appA.id, sort: 'relevance' });
  assert.equal(relevance.items[0].recordId, dense.id);
  const created = await gsearch(ctx.adminToken, { q: '反復', appId: appA.id, sort: 'created' });
  assert.equal(created.items[0].recordId, sparse.id);
});

test('R5-02 hard gates 1-2: invisible-field hits never surface; mixed hits show visible snippets only', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'r5-blind');
  const title = await addSearchField(ctx.adminToken, app.id, 'title', 'name');
  const secret = await addSearchField(ctx.adminToken, app.id, 'secret', 'customer-id');
  await publish(ctx.adminToken, app.id);
  const record = await createRecord(ctx.adminToken, app.id, {
    [title.fieldId]: '公開タイトル', [secret.fieldId]: 'ヒミツワード987',
  });
  // Extension assertion: a record whose only hits sit in the invisible field,
  // repeated densely, must not enter the member's count, ranking or results.
  await createRecord(ctx.adminToken, app.id, {
    [title.fieldId]: '無関係タイトル', [secret.fieldId]: '公開タイトル公開タイトル公開タイトル',
  });
  const me = { kind: 'user', id: ctx.admin.userId };
  const member = { kind: 'user', id: ctx.member.userId };
  await req(200, 'PUT', '/apps/' + app.id + '/draft/acl', {
    token: ctx.adminToken,
    body: {
      app: [{ action: 'view', subject: member }],
      record: [
        { action: 'view', subject: member, conditions: [] },
        { action: 'view', subject: me, conditions: [] },
      ],
      field: [
        { fieldId: secret.fieldId, action: 'view', subject: me },
        { fieldId: secret.fieldId, action: 'edit', subject: me },
      ],
    },
  });
  await publish(ctx.adminToken, app.id);
  await sync(ctx.adminToken);

  const blind = await gsearch(ctx.memberToken, { q: 'ヒミツワード987' });
  assert.equal(blind.count, '0');
  assert.deepEqual(blind.items, []);
  const mixed = await gsearch(ctx.memberToken, { q: '公開タイトル' });
  assert.equal(mixed.count, '1');
  assert.ok(mixed.items[0].sources.every(({ fieldId }) => fieldId !== secret.fieldId));
  const owner = await gsearch(ctx.adminToken, { q: 'ヒミツワード987' });
  assert.equal(owner.count, '1');
  assert.equal(owner.items[0].recordId, record.id);
});

test('R5-03 hard gates 3-4: private space boundary applies at query time across moves, without rebuild', async () => {
  const ctx = await setup();
  const space = await req(201, 'POST', '/spaces', {
    token: ctx.adminToken, body: { name: 'R5 private', visibility: 'members-only' },
  });
  await req(201, 'POST', '/spaces/' + space.id + '/members', {
    token: ctx.adminToken, body: { subjectKind: 'user', subjectId: ctx.admin.userId, role: 'member' },
  });
  const app = await req(201, 'POST', '/apps', {
    token: ctx.adminToken, body: { code: 'r5-space', name: 'App r5-space', spaceId: space.id, acceptRestrictedSpacePlacement: true },
  });
  const name = await addSearchField(ctx.adminToken, app.id, 'name', 'name');
  await publish(ctx.adminToken, app.id);
  await createRecord(ctx.adminToken, app.id, { [name.fieldId]: 'スペース秘データ' });
  await grantView(ctx.adminToken, app.id, [ctx.member.userId]);
  await sync(ctx.adminToken);

  assert.equal((await gsearch(ctx.memberToken, { q: 'スペース秘' })).count, '0');
  await req(201, 'POST', '/apps/' + app.id + '/move-space', {
    token: ctx.adminToken,
    body: { targetSpaceId: null, expectedSpaceId: space.id, moveId: randomUUID() },
  });
  assert.equal((await gsearch(ctx.memberToken, { q: 'スペース秘' })).count, '1');
  await req(201, 'POST', '/apps/' + app.id + '/move-space', {
    token: ctx.adminToken,
    body: { targetSpaceId: space.id, expectedSpaceId: null, moveId: randomUUID() },
  });
  assert.equal((await gsearch(ctx.memberToken, { q: 'スペース秘' })).count, '0');
});

test('R5-04 hard gate 5: ACL revocation after indexing removes results without any index change', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'r5-revoke');
  const name = await addSearchField(ctx.adminToken, app.id, 'name', 'name');
  await publish(ctx.adminToken, app.id);
  await createRecord(ctx.adminToken, app.id, { [name.fieldId]: '取消テスト資料' });
  await grantView(ctx.adminToken, app.id, [ctx.member.userId]);
  await sync(ctx.adminToken);
  assert.equal((await gsearch(ctx.memberToken, { q: '取消テスト' })).count, '1');

  const member = { kind: 'user', id: ctx.member.userId };
  const owner = { kind: 'user', id: ctx.admin.userId };
  await req(200, 'PUT', '/apps/' + app.id + '/draft/acl', {
    token: ctx.adminToken,
    body: {
      app: [{ action: 'view', subject: member }],
      record: [{ action: 'view', subject: owner, conditions: [] }],
      field: [],
    },
  });
  await publish(ctx.adminToken, app.id);
  // No sync: the revocation must be effective at query time.
  assert.equal((await gsearch(ctx.memberToken, { q: '取消テスト' })).count, '0');
});

test('R5-05 hard gate 6: deleted records and comments vanish immediately (authoritative state), before index sync', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'r5-delete');
  const name = await addSearchField(ctx.adminToken, app.id, 'name', 'name');
  await publish(ctx.adminToken, app.id);
  const record = await createRecord(ctx.adminToken, app.id, { [name.fieldId]: '削除テスト対象' });
  const host = await createRecord(ctx.adminToken, app.id, { [name.fieldId]: '削除コメント母体' });
  const comment = await req(201, 'POST', '/apps/' + app.id + '/records/' + host.id + '/comments', {
    token: ctx.adminToken, body: { parts: [{ kind: 'text', text: '消えるコメント本文' }] },
  });
  await sync(ctx.adminToken);
  assert.equal((await gsearch(ctx.adminToken, { q: '削除テスト' })).count, '1');
  assert.equal((await gsearch(ctx.adminToken, { q: '消えるコメント' })).count, '1');

  await req(200, 'DELETE', '/apps/' + app.id + '/records/' + record.id, {
    token: ctx.adminToken, body: { revision: record.revision },
  });
  await req(200, 'DELETE', '/apps/' + app.id + '/records/' + host.id + '/comments/' + comment.id, {
    token: ctx.adminToken,
  });
  // No sync yet: authoritative joins must already refuse both.
  assert.equal((await gsearch(ctx.adminToken, { q: '削除テスト' })).count, '0');
  assert.equal((await gsearch(ctx.adminToken, { q: '消えるコメント' })).count, '0');
  await sync(ctx.adminToken);
  assert.equal((await gsearch(ctx.adminToken, { q: '削除テスト' })).count, '0');
  assert.equal((await gsearch(ctx.adminToken, { q: '消えるコメント' })).count, '0');
});

test('R5-06 hard gate 7: fifty unauthorized candidates ahead do not starve visible results or the exact count', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'r5-exhaust');
  const assignee = await addPlainField(ctx.adminToken, app.id, 'person', 'user');
  const name = await addSearchField(ctx.adminToken, app.id, 'name', 'name');
  await publish(ctx.adminToken, app.id);
  for (let i = 0; i < 55; i++) {
    await createRecord(ctx.adminToken, app.id, {
      [assignee.fieldId]: ctx.admin.userId, [name.fieldId]: '候補テスト ' + i,
    });
  }
  const visibleIds = [];
  for (let i = 0; i < 5; i++) {
    const record = await createRecord(ctx.adminToken, app.id, {
      [assignee.fieldId]: ctx.member.userId, [name.fieldId]: '候補テスト visible' + i,
    });
    visibleIds.push(record.id);
  }
  const member = { kind: 'user', id: ctx.member.userId };
  const owns = { kind: 'user-field', id: assignee.fieldId };
  const creator = { kind: 'user', id: ctx.admin.userId };
  await req(200, 'PUT', '/apps/' + app.id + '/draft/acl', {
    token: ctx.adminToken,
    body: {
      app: [{ action: 'view', subject: member }],
      record: [
        { action: 'view', subject: owns, conditions: [{ fieldId: assignee.fieldId, operator: 'current-user' }] },
        { action: 'view', subject: creator, conditions: [] },
      ],
      field: [],
    },
  });
  await publish(ctx.adminToken, app.id);
  await sync(ctx.adminToken);
  const result = await gsearch(ctx.memberToken, { q: '候補テスト' });
  assert.equal(result.count, '5');
  assert.deepEqual(new Set(result.items.map(({ recordId }) => recordId)), new Set(visibleIds));
});

test('R5-07 hard gates 8-9: rebuild never resurrects deletes, catches up new writes; tenants are isolated', async () => {
  const ctx = await setup();
  const other = await provision();
  const otherToken = await login(other);
  const app = await makeApp(ctx.adminToken, 'r5-rebuild');
  const name = await addSearchField(ctx.adminToken, app.id, 'name', 'name');
  await publish(ctx.adminToken, app.id);
  await createRecord(ctx.adminToken, app.id, { [name.fieldId]: 'リビルド対象データ' });
  await sync(ctx.adminToken);
  const statusBefore = await req(200, 'GET', '/search/admin/status', { token: ctx.adminToken });
  assert.ok(statusBefore.activeGeneration >= 1);
  assert.ok(statusBefore.documentCount >= 1);

  const doomed = await createRecord(ctx.adminToken, app.id, { [name.fieldId]: 'リビルド前削除' });
  await req(200, 'DELETE', '/apps/' + app.id + '/records/' + doomed.id, {
    token: ctx.adminToken, body: { revision: doomed.revision },
  });
  const fresh = await createRecord(ctx.adminToken, app.id, { [name.fieldId]: 'リビルド後新規' });
  await req(200, 'POST', '/search/admin/rebuild', { token: ctx.adminToken, body: {} });
  await sync(ctx.adminToken);
  const statusAfter = await req(200, 'GET', '/search/admin/status', { token: ctx.adminToken });
  assert.ok(statusAfter.activeGeneration > statusBefore.activeGeneration);
  assert.equal(statusAfter.buildStatus, 'idle');
  assert.equal((await gsearch(ctx.adminToken, { q: 'リビルド前削除' })).count, '0');
  const caught = await gsearch(ctx.adminToken, { q: 'リビルド後新規' });
  assert.equal(caught.count, '1');
  assert.equal(caught.items[0].recordId, fresh.id);
  // Gate 9: another tenant cannot see this tenant's indexed text at all.
  assert.equal((await gsearch(otherToken, { q: 'リビルド対象' })).count, '0');
  // Admin surface is admin-only.
  const denied = await request('/search/admin/status', { token: ctx.memberToken });
  assert.equal(denied.status, 403);
});

test('R5-08 extension: field deletion defeats stale index entries at query time; status exposes M-05 metrics', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'r5-stale');
  const name = await addSearchField(ctx.adminToken, app.id, 'name', 'name');
  await publish(ctx.adminToken, app.id);
  await createRecord(ctx.adminToken, app.id, { [name.fieldId]: '陳腐化テスト' });
  await sync(ctx.adminToken);
  assert.equal((await gsearch(ctx.adminToken, { q: '陳腐化' })).count, '1');
  // Remove the field from the draft and republish. The index is NOT synced:
  // the query-time check against the current published schema must already
  // refuse the stale document (prefreeze M-01 extension assertion).
  await req(200, 'DELETE', '/apps/' + app.id + '/draft/fields/' + name.fieldId, { token: ctx.adminToken });
  await req(201, 'POST', '/apps/' + app.id + '/publish', {
    token: ctx.adminToken, body: { migration: { incompatible: 'reject' } },
  });
  assert.equal((await gsearch(ctx.adminToken, { q: '陳腐化' })).count, '0');
  const status = await req(200, 'GET', '/search/admin/status', { token: ctx.adminToken });
  for (const key of ['outboxAgeSeconds', 'applyLagMs', 'watermarkLag', 'rebuildLag']) {
    assert.ok(key in status.metrics, 'metrics.' + key);
  }
  assert.ok('queryP95Ms' in status);
});

/**
 * P0-01 (GPT foundation review): the outbox IDENTITY seq is allocated before
 * commit, so a consumer keyed on a seq watermark can permanently skip an
 * event whose writer commits late. This holds a writer transaction open
 * (record update + outbox event, exactly as the API write path enqueues)
 * while a later event commits and the indexer runs; the held event must
 * still land once its writer commits -- in the incremental path, during
 * the initial build, and during a rebuild catch-up.
 */
async function holdEvent(tenantId, appId, recordId, fieldId, value) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  await client.query('BEGIN');
  await client.query(
    'UPDATE records SET data = data || $1::jsonb WHERE tenant_id = $2 AND app_id = $3 AND id = $4',
    [JSON.stringify({ [fieldId]: value }), tenantId, appId, recordId]);
  await client.query(
    `INSERT INTO search_index_outbox (tenant_id, kind, app_id, record_id, txid)
     VALUES ($1, 'record', $2, $3, pg_current_xact_id())`,
    [tenantId, appId, recordId]);
  return client;
}

async function pendingEvents(tenantId) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query(
      'SELECT count(*)::int AS n FROM search_index_outbox WHERE tenant_id = $1', [tenantId]);
    return rows[0].n;
  } finally {
    await client.end();
  }
}

test('R5-09 P0-01: a late-committing outbox event is never skipped (incremental, initial build, rebuild)', async () => {
  const ctx = await setup();

  async function scenario(code, phase, sctx = ctx) {
    const app = await makeApp(sctx.adminToken, code);
    const name = await addSearchField(sctx.adminToken, app.id, 'name', 'name');
    await publish(sctx.adminToken, app.id);
    const held = await createRecord(sctx.adminToken, app.id, { [name.fieldId]: '初期値' + code });
    const prompt = await createRecord(sctx.adminToken, app.id, { [name.fieldId]: '初期値' + code });
    if (phase === 'initial') {
      // A genuinely fresh tenant: no generation has ever been built, so the
      // first sync below must take the build() path (GPT fix-review point).
      const st = await req(200, 'GET', '/search/admin/status', { token: sctx.adminToken });
      assert.equal(st.activeGeneration, 0, 'initial: fresh tenant starts at generation 0');
    }
    if (phase !== 'initial') await sync(sctx.adminToken);
    if (phase === 'rebuild') {
      await req(200, 'POST', '/search/admin/rebuild', { token: sctx.adminToken, body: {} });
    }
    const heldTx = await holdEvent(sctx.admin.tenantId, app.id, held.id, name.fieldId, '遅延コミット' + code);
    const promptTx = await holdEvent(sctx.admin.tenantId, app.id, prompt.id, name.fieldId, '即時コミット' + code);
    await promptTx.query('COMMIT');
    await promptTx.end();
    await sync(sctx.adminToken);
    if (phase === 'initial') {
      const st = await req(200, 'GET', '/search/admin/status', { token: sctx.adminToken });
      assert.equal(st.activeGeneration, 1, 'initial: first sync actually built generation 1');
    }
    // While the earlier transaction is still open, the snapshot-xmin horizon
    // cannot prove ANY later event safe either, so the held change must be
    // invisible and nothing may be consumed past it; once it commits, both
    // events must land (a seq watermark would have lost the held one).
    assert.equal((await gsearch(sctx.adminToken, { q: '遅延コミット' + code })).count, '0', phase + ': held event not yet visible');
    await heldTx.query('COMMIT');
    await heldTx.end();
    // R5-09 (hygiene batch 2026-12-14): the commit landing and the
    // sync consuming past it are asynchronous on a loaded stack, so
    // converge with sync attempts inside the wait (support.cjs
    // waitFor) instead of asserting on the first read after one sync.
    // The assertions below then re-read and keep their full strength.
    await waitFor(phase + ': late + prompt events applied and outbox drained', async () => {
      await sync(sctx.adminToken);
      const late = (await gsearch(sctx.adminToken, { q: '遅延コミット' + code })).count;
      const promptCount = (await gsearch(sctx.adminToken, { q: '即時コミット' + code })).count;
      const pending = await pendingEvents(sctx.admin.tenantId);
      return late === '1' && promptCount === '1' && pending === 0 ? true : null;
    });
    assert.equal((await gsearch(sctx.adminToken, { q: '遅延コミット' + code })).count, '1', phase + ': late event applied after commit');
    assert.equal((await gsearch(sctx.adminToken, { q: '即時コミット' + code })).count, '1', phase + ': prompt event applied after horizon passed');
    assert.equal(await pendingEvents(sctx.admin.tenantId), 0, phase + ': outbox drained');
  }

  await scenario('r5p0inc', 'incremental');
  await scenario('r5p0init', 'initial', await setup());
  await scenario('r5p0reb', 'rebuild');
});

test('R5-10 P1-01: exact count on every cursor page including past-the-end; keyset walk visits each record once', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'r5-cursor');
  const name = await addSearchField(ctx.adminToken, app.id, 'name', 'name');
  await publish(ctx.adminToken, app.id);
  for (let i = 0; i < 60; i++) {
    await createRecord(ctx.adminToken, app.id, { [name.fieldId]: '数多キーワード ' + i });
  }
  await sync(ctx.adminToken);
  for (const sort of ['created', 'relevance']) {
    const seen = [];
    let cursor;
    do {
      const page = await gsearch(ctx.adminToken, {
        q: '数多キーワード', sort, ...(cursor ? { cursor } : {}),
      });
      assert.equal(page.count, '60', sort + ': exact count on every page');
      seen.push(...page.items.map(({ recordId }) => recordId));
      cursor = page.nextCursor;
    } while (cursor);
    assert.equal(seen.length, 60, sort + ': walk length');
    assert.equal(new Set(seen).size, 60, sort + ': no duplicates or misses');
  }
  // Past-the-end page (the old OFFSET bug returned count 0 here): take the
  // first page's cursor envelope and reposition it at the very last record.
  const first = await gsearch(ctx.adminToken, { q: '数多キーワード', sort: 'created' });
  const second = await gsearch(ctx.adminToken, {
    q: '数多キーワード', sort: 'created', cursor: first.nextCursor,
  });
  const lastItem = second.items[second.items.length - 1];
  const crafted = JSON.parse(Buffer.from(first.nextCursor, 'base64url').toString('utf8'));
  crafted.createdAt = lastItem.createdAt;
  crafted.recordId = lastItem.recordId;
  const pastEnd = await gsearch(ctx.adminToken, {
    q: '数多キーワード', sort: 'created',
    cursor: Buffer.from(JSON.stringify(crafted), 'utf8').toString('base64url'),
  });
  assert.equal(pastEnd.items.length, 0);
  assert.equal(pastEnd.count, '60', 'empty page must still report the exact authorized total');
  assert.equal(pastEnd.nextCursor, null);

  // P2-01 regression (GPT fix review): relevance scores crossing a digit
  // boundary (10010 vs 9009) must sort NUMERICALLY -- a text sort puts
  // '9009' ahead of '10010' -- and the boundary records straddle the
  // 50/51 page edge, so any order/keyset mismatch shows up as a wrong
  // first page, a duplicate, or a miss in the walk.
  const app2 = await makeApp(ctx.adminToken, 'r5-score');
  const fields = [];
  for (let i = 0; i < 10; i++) {
    fields.push(await addSearchField(ctx.adminToken, app2.id, 'f' + i, 'name'));
  }
  await publish(ctx.adminToken, app2.id);
  const fill = (count) => Object.fromEntries(fields.map((field, index) => [
    field.fieldId, index < count ? '境界キーワード' : '無関係',
  ]));
  const highIds = [];
  for (let i = 0; i < 11; i++) {
    highIds.push((await createRecord(ctx.adminToken, app2.id, fill(10))).id);
  }
  for (let i = 0; i < 49; i++) {
    await createRecord(ctx.adminToken, app2.id, fill(9));
  }
  await sync(ctx.adminToken);
  const walked = [];
  let cursor;
  do {
    const page = await gsearch(ctx.adminToken, {
      q: '境界キーワード', sort: 'relevance', appId: app2.id, ...(cursor ? { cursor } : {}),
    });
    assert.equal(page.count, '60');
    walked.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(walked.length, 60);
  assert.equal(new Set(walked.map(({ recordId }) => recordId)).size, 60,
    'relevance walk: no duplicates or misses across the digit boundary');
  const scores = walked.map(({ score }) => Number(score));
  for (let i = 1; i < scores.length; i++) {
    assert.ok(scores[i - 1] >= scores[i], 'relevance order is numeric descending at ' + i);
  }
  assert.equal(walked[0].score, '10010');
  assert.ok(highIds.every((id) => walked.slice(0, 50).some(({ recordId }) => recordId === id)),
    'all 10010-score records land on the first page');
});

test('R5-11 P1-02: one search reads one snapshot -- a mid-search revocation cannot mix authorization views', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'r5-snapshot');
  // The API search now runs withTenantTransaction(..., 'repeatable read'):
  // enumeration, matching, count, paging and snippets share one snapshot.
  // This replicates that read pattern at SQL level (as R5-09 replicates the
  // write path): enumerate inside RR, commit a change outside, and the
  // in-flight reader must still see the enumerated state, while a fresh
  // reader sees the new state immediately.
  const reader = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await reader.connect();
  try {
    await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const enumerated = await reader.query(
      'SELECT name FROM apps WHERE tenant_id = $1 AND id = $2', [ctx.admin.tenantId, app.id]);
    assert.equal(enumerated.rows[0].name, 'App r5-snapshot');
    const writer = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
    await writer.connect();
    try {
      await writer.query('UPDATE apps SET name = $1 WHERE tenant_id = $2 AND id = $3',
        ['App r5-snapshot-renamed', ctx.admin.tenantId, app.id]);
    } finally {
      await writer.end();
    }
    const reread = await reader.query(
      'SELECT name FROM apps WHERE tenant_id = $1 AND id = $2', [ctx.admin.tenantId, app.id]);
    assert.equal(reread.rows[0].name, 'App r5-snapshot',
      'in-flight search snapshot must not drift mid-query');
    await reader.query('COMMIT');
    const fresh = await reader.query(
      'SELECT name FROM apps WHERE tenant_id = $1 AND id = $2', [ctx.admin.tenantId, app.id]);
    assert.equal(fresh.rows[0].name, 'App r5-snapshot-renamed',
      'the next search sees the committed change');
  } finally {
    await reader.end();
  }
});

test('R5-12 cursor binding (M-02): foreign or garbage cursors are rejected; a scope change invalidates paging', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'r5-bind');
  const name = await addSearchField(ctx.adminToken, app.id, 'name', 'name');
  await publish(ctx.adminToken, app.id);
  for (let i = 0; i < 55; i++) {
    await createRecord(ctx.adminToken, app.id, { [name.fieldId]: '結合キーワード ' + i });
  }
  await grantView(ctx.adminToken, app.id, [ctx.member.userId]);
  await sync(ctx.adminToken);
  const first = await gsearch(ctx.memberToken, { q: '結合キーワード', appId: app.id });
  assert.equal(first.count, '55');
  assert.ok(first.nextCursor, 'first page issues a cursor');
  await req(400, 'GET', '/search/global?' + new URLSearchParams({
    q: '別キーワード', appId: app.id, cursor: first.nextCursor,
  }).toString(), { token: ctx.memberToken });
  await req(400, 'GET', '/search/global?' + new URLSearchParams({
    q: '結合キーワード', appId: app.id, cursor: 'not-a-cursor',
  }).toString(), { token: ctx.memberToken });
  // Revoke the member's record view between pages: the authorization scope
  // fingerprint changes, so the previously issued cursor must be rejected
  // rather than paging the old scope.
  const member = { kind: 'user', id: ctx.member.userId };
  const owner = { kind: 'user', id: ctx.admin.userId };
  await req(200, 'PUT', '/apps/' + app.id + '/draft/acl', {
    token: ctx.adminToken,
    body: {
      app: [{ action: 'view', subject: member }],
      record: [{ action: 'view', subject: owner, conditions: [] }],
      field: [],
    },
  });
  await publish(ctx.adminToken, app.id);
  await req(400, 'GET', '/search/global?' + new URLSearchParams({
    q: '結合キーワード', appId: app.id, cursor: first.nextCursor,
  }).toString(), { token: ctx.memberToken });
});

test('R5-13 P1-01 (final gate): concurrent rebuild requests -- exactly one 200, one 409, audit belongs to the winner', async () => {
  const ctx = await setup();
  const admin2 = await provision({ tenantId: ctx.admin.tenantId, isAdmin: true });
  const admin2Token = await login(admin2);
  const app = await makeApp(ctx.adminToken, 'r5-conc');
  const name = await addSearchField(ctx.adminToken, app.id, 'name', 'name');
  await publish(ctx.adminToken, app.id);
  await createRecord(ctx.adminToken, app.id, { [name.fieldId]: '並行テスト' });
  await sync(ctx.adminToken);
  const [r1, r2] = await Promise.all([
    request('/search/admin/rebuild', { token: ctx.adminToken, method: 'POST', body: {} }),
    request('/search/admin/rebuild', { token: admin2Token, method: 'POST', body: {} }),
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), [200, 409],
    'exactly one concurrent rebuild request may be accepted');
  const winnerId = r1.status === 200 ? ctx.admin.userId : admin2.userId;
  const status = await req(200, 'GET', '/search/admin/status', { token: ctx.adminToken });
  assert.equal(status.buildStatus, 'requested');
  assert.equal(status.lastRebuildBy, winnerId,
    'the audit fields belong to the accepted request only');
});

test('R5-14 P1-02 (final gate): building is observable mid-build; a failed build keeps the old generation and reports failed', async () => {
  const ctx = await setup();
  const app = await makeApp(ctx.adminToken, 'r5-observe');
  const name = await addSearchField(ctx.adminToken, app.id, 'name', 'name');
  await publish(ctx.adminToken, app.id);
  // Bulk-load 1200 authoritative rows directly so the build takes a few
  // seconds (a rebuild projects from the records table) while staying
  // inside the test client's 10s request timeout. The rows still get
  // their 'created' history events (record_events, not outbox) so the
  // seeded population stays history-consistent for the audit tool --
  // the P3-C backfill fixture convention (B2B-P3-4 root cause).
  const bulk = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await bulk.connect();
  try {
    await bulk.query(
      `WITH inserted AS (
         INSERT INTO records (tenant_id, app_id, record_no, data, schema_version, created_by, updated_by)
         SELECT $1, $2, g, jsonb_build_object($3::text, '観測キーワード ' || g), 1, $4, $4
         FROM generate_series(1, 1200) AS g
         RETURNING id, data
       )
       INSERT INTO record_events (tenant_id, app_id, event_id, record_id, record_revision, schema_version, actor_id, source, kind, changes, snapshot_data)
       SELECT $1, $2, gen_random_uuid(), id, 1, 1, $4, 'api', 'created', '[]'::jsonb, data FROM inserted`,
      [ctx.admin.tenantId, app.id, name.fieldId, ctx.admin.userId]);
  } finally {
    await bulk.end();
  }
  await sync(ctx.adminToken);
  const before = await req(200, 'GET', '/search/admin/status', { token: ctx.adminToken });
  assert.equal(before.activeGeneration, 1);
  assert.equal(before.documentCount, 1200);

  await req(200, 'POST', '/search/admin/rebuild', { token: ctx.adminToken, body: {} });
  const syncPromise = request('/search/admin/sync', { token: ctx.adminToken, method: 'POST', body: {} });
  // Poll the state row directly (the admin status endpoint reads this same
  // row): HTTP polling is too slow to reliably catch the building window.
  const seen = new Set();
  let sawStartedAt = false;
  let generationDuring = null;
  const watcher = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await watcher.connect();
  try {
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      const { rows } = await watcher.query(
        'SELECT build_status, build_started_at, active_generation FROM search_index_state WHERE tenant_id = $1',
        [ctx.admin.tenantId]);
      const row = rows[0];
      seen.add(row.build_status);
      if (row.build_status === 'building') {
        sawStartedAt = sawStartedAt || !!row.build_started_at;
        generationDuring = row.active_generation;
      }
      if (row.build_status === 'idle' && seen.has('building')) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } finally {
    await watcher.end();
  }
  const syncResult = await syncPromise;
  assert.equal(syncResult.status, 200, JSON.stringify(syncResult.body));
  assert.ok(seen.has('building'), 'building must be observable while the build runs: ' + [...seen].join(','));
  assert.ok(sawStartedAt, 'buildStartedAt is persisted during the build');
  assert.equal(generationDuring, 1, 'the old generation stays active during the build');
  const during = await req(200, 'GET', '/search/admin/status', { token: ctx.adminToken });
  assert.equal(during.buildStatus, 'idle');
  const after = await req(200, 'GET', '/search/admin/status', { token: ctx.adminToken });
  assert.equal(after.activeGeneration, 2);
  assert.equal(after.buildStatus, 'idle');
  assert.equal(after.metrics.rebuildLag, 0);

  // Failure path: an injected trigger breaks the projection. The old
  // active generation must survive, status must report 'failed' with the
  // error, and a retry after removing the fault must succeed.
  const failer = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await failer.connect();
  try {
    await failer.query(
      `CREATE OR REPLACE FUNCTION r5_fail_search_docs() RETURNS trigger AS $f$
       BEGIN RAISE EXCEPTION 'injected build failure'; END; $f$ LANGUAGE plpgsql`);
    await failer.query(
      `CREATE TRIGGER r5_fail_search_docs BEFORE INSERT ON search_documents
       FOR EACH ROW WHEN (NEW.tenant_id = '${ctx.admin.tenantId}')
       EXECUTE FUNCTION r5_fail_search_docs()`);
    await req(200, 'POST', '/search/admin/rebuild', { token: ctx.adminToken, body: {} });
    const failed = await request('/search/admin/sync', { token: ctx.adminToken, method: 'POST', body: {} });
    assert.equal(failed.status, 500, JSON.stringify(failed.body));
    const st = await req(200, 'GET', '/search/admin/status', { token: ctx.adminToken });
    assert.equal(st.buildStatus, 'failed');
    assert.match(st.buildError ?? '', /injected build failure/);
    assert.equal(st.activeGeneration, 2, 'a failed build keeps the previous active generation');
    await failer.query('DROP TRIGGER r5_fail_search_docs ON search_documents');
    await req(200, 'POST', '/search/admin/rebuild', { token: ctx.adminToken, body: {} });
    await sync(ctx.adminToken);
    const recovered = await req(200, 'GET', '/search/admin/status', { token: ctx.adminToken });
    assert.equal(recovered.buildStatus, 'idle');
    assert.equal(recovered.activeGeneration, 3);
  } finally {
    await failer.query('DROP TRIGGER IF EXISTS r5_fail_search_docs ON search_documents').catch(() => undefined);
    await failer.end();
  }
});
