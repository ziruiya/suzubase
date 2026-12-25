// CORE-B8 U-03 (D-07): ad-hoc partial matching, per-field partial
// search, and numbered pagination next to the keyset cursor.
// Semantics under test (decided in the batch brief):
//  - contains / notContains exist ONLY on the ad-hoc condition-search
//    surface; they are literal, case-sensitive substring tests with
//    exactly the saved-view list filter's semantics (strpos on the
//    raw stored text; % and _ are NOT wildcards).
//  - per-field search gains mode=partial (substring over the
//    normalized projection) for the single-kind modes; phone refuses.
//  - GET records gains ?page=N (1-based) alongside the keyset cursor;
//    the two are mutually exclusive and the numbered window is capped.
//  - none of the new surfaces bypass field ACLs or record scope.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { addField, createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');

const user = (identity) => ({ kind: 'user', id: identity.userId });

async function fixture({ withMember = false } = {}) {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const member = withMember ? await provision({ tenantId: owner.tenantId }) : undefined;
  const memberToken = member ? await login(member) : undefined;
  const app = await createApp(token, 'b8search');
  const base = '/apps/' + app.id;
  const call = (status, method, path, body, bearer = token) =>
    expectRequest(status, base + path, { method, token: bearer, body });
  const raw = (method, path, body, bearer = token) =>
    request(base + path, { method, token: bearer, body });
  const title = await addField(token, app.id, 'title', 'text');
  const code = await addField(token, app.id, 'code', 'text');
  const qty = await addField(token, app.id, 'qty', 'number');
  const gate = await addField(token, app.id, 'gate', 'text');
  await call(200, 'PUT', '/draft/acl', { app: [], record: [], field: [] });
  await publish(token, app.id);
  const add = async (values) => {
    const record = await call(201, 'POST', '/records', { data: values });
    return record.id;
  };
  return { owner, token, member, memberToken, app, base, call, raw, title, code, qty, gate, add };
}

const contains = (field, value) => ({ fieldId: field.fieldId, operator: 'contains', value });
const notContains = (field, value) => ({ fieldId: field.fieldId, operator: 'notContains', value });
const searchGroups = (fx, groups, bearer) => fx.raw('POST', '/records/condition-search', { groups }, bearer);
const idsOf = (result) => result.body.items.map((item) => item.id).sort();

test('B8 search: contains is a literal case-sensitive substring (no wildcards)', async () => {
  const fx = await fixture();
  const pct = await fx.add({ [fx.title.fieldId]: 'Alpha 100%_x', [fx.gate.fieldId]: 'public' });
  const lower = await fx.add({ [fx.title.fieldId]: 'alpha lower', [fx.gate.fieldId]: 'public' });
  const beta = await fx.add({ [fx.title.fieldId]: 'Beta', [fx.gate.fieldId]: 'public' });

  // % and _ are literal characters here, not LIKE wildcards: only the
  // record whose title literally contains "100%_" matches.
  const literal = await searchGroups(fx, [{ conditions: [contains(fx.title, '100%_')] }]);
  assert.equal(literal.status, 201);
  assert.deepEqual(idsOf(literal), [pct]);

  // Case-sensitive, exactly like the saved-view list filter (strpos).
  const upper = await searchGroups(fx, [{ conditions: [contains(fx.title, 'Alpha')] }]);
  assert.deepEqual(idsOf(upper), [pct]);
  const lowerHit = await searchGroups(fx, [{ conditions: [contains(fx.title, 'alpha')] }]);
  assert.deepEqual(idsOf(lowerHit), [lower]);

  const negated = await searchGroups(fx, [{ conditions: [notContains(fx.title, 'Alpha')] }]);
  assert.deepEqual(idsOf(negated), [beta, lower].sort());

  // DNF composition: contains in one group OR-combines with another.
  const union = await searchGroups(fx, [
    { conditions: [contains(fx.title, 'Beta')] },
    { conditions: [contains(fx.title, '100%')] },
  ]);
  assert.deepEqual(idsOf(union), [beta, pct].sort());

  // Parity with the saved-view LIST FILTER carrying the same
  // operator (the list filter's contains predates this batch; saved
  // view conditions stay on the frozen operator set by design).
  await fx.call(201, 'POST', '/draft/views', {
    name: 'Has Alpha', columns: [{ fieldId: fx.title.fieldId, width: 160 }],
    conditions: [],
    list: { sorts: [], filters: [{ fieldId: fx.title.fieldId, operator: 'contains', values: ['Alpha'] }], match: 'all', summaries: [] },
  });
  await publish(fx.token, fx.app.id);
  const detail = await fx.call(200, 'GET', '', undefined);
  const view = (detail.views ?? []).find((entry) => entry.name === 'Has Alpha');
  assert.ok(view);
  const viaView = await fx.call(200, 'GET', '/records?view=' + view.id, undefined);
  assert.deepEqual(viaView.items.map((item) => item.id).sort(), idsOf(upper));
});

test('B8 search: contains refuses non-text fields and hidden fields', async () => {
  const fx = await fixture({ withMember: true });
  await fx.add({ [fx.title.fieldId]: 'Alpha', [fx.qty.fieldId]: '5', [fx.gate.fieldId]: 'public' });

  const onNumber = await searchGroups(fx, [{ conditions: [contains(fx.qty, '5')] }]);
  assert.equal(onNumber.status, 400, 'contains on a number field is rejected');

  // Hide `title` from the member: a field rule exists but grants the
  // member nothing, so the field is invisible to them (app and record
  // access are granted explicitly so only the field gate is tested).
  await fx.call(200, 'PUT', '/draft/acl', {
    app: [{ action: 'view', subject: user(fx.member) }],
    record: [
      { action: 'view', subject: user(fx.owner), conditions: [] },
      { action: 'view', subject: user(fx.member), conditions: [] },
    ],
    field: [{ fieldId: fx.title.fieldId, action: 'view', subject: user(fx.owner) }],
  });
  await publish(fx.token, fx.app.id);
  const hidden = await searchGroups(fx, [{ conditions: [contains(fx.title, 'Alpha')] }], fx.memberToken);
  assert.equal(hidden.status, 400, 'contains on an invisible field is refused as not searchable');
  const visible = await searchGroups(fx, [{ conditions: [contains(fx.gate, 'pub')] }], fx.memberToken);
  assert.equal(visible.status, 201, 'visible fields still search for the member');
  assert.equal(visible.body.items.length, 1);
});

test('B8 search: record scope binds contains results and page totals', async () => {
  const fx = await fixture({ withMember: true });
  const pub = await fx.add({ [fx.title.fieldId]: 'shared alpha', [fx.gate.fieldId]: 'public' });
  await fx.add({ [fx.title.fieldId]: 'shared alpha secret', [fx.gate.fieldId]: 'private' });
  await fx.call(200, 'PUT', '/draft/acl', {
    app: [{ action: 'view', subject: user(fx.member) }],
    record: [
      { action: 'view', subject: user(fx.owner), conditions: [] },
      { action: 'view', subject: user(fx.member), conditions: [{ fieldId: fx.gate.fieldId, operator: 'eq', value: 'public' }] },
    ],
    field: [],
  });
  await publish(fx.token, fx.app.id);

  const scoped = await searchGroups(fx, [{ conditions: [contains(fx.title, 'alpha')] }], fx.memberToken);
  assert.equal(scoped.status, 201);
  assert.deepEqual(idsOf(scoped), [pub], 'contains never leaks out-of-scope records');

  const page = await fx.raw('GET', '/records?limit=10&page=1', undefined, fx.memberToken);
  assert.equal(page.status, 200);
  assert.equal(page.body.totalCount, 1, 'the numbered total counts only visible records');
  assert.deepEqual(page.body.items.map((item) => item.id), [pub]);
});

test('B8 search: per-field partial mode matches substrings of the projection', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'b8partial');
  const base = '/apps/' + app.id;
  const call = (status, method, path, body, bearer = token) =>
    expectRequest(status, base + path, { method, token: bearer, body });
  const name = await call(201, 'POST', '/fields', { name: 'name', code: 'name', type: 'text', searchMode: 'name' });
  const phone = await call(201, 'POST', '/fields', { name: 'phone', code: 'phone', type: 'phone' });
  await call(200, 'PUT', '/draft/acl', { app: [], record: [], field: [] });
  await publish(token, app.id);
  await call(201, 'POST', '/records', { data: { [name.fieldId]: 'Tanaka Taro', [phone.fieldId]: '090-1234-5678' } });
  await call(201, 'POST', '/records', { data: { [name.fieldId]: 'Tanakamura Ken', [phone.fieldId]: '080-9999-0000' } });

  const search = (field, query, mode) => request(base + '/records/search?' +
    new URLSearchParams({ field: field.fieldId, query, mode }), { token });
  const partial = await search(name, 'nakam', 'partial');
  assert.equal(partial.status, 200);
  assert.equal(Number(partial.body.count), 1, 'partial finds the substring inside Tanakamura only');
  const partialBoth = await search(name, 'tanaka', 'partial');
  assert.equal(Number(partialBoth.body.count), 2);
  const exact = await search(name, 'tanaka', 'exact');
  assert.equal(Number(exact.body.count), 0, 'exact mode is unchanged: no substring matching');
  const phonePartial = await search(phone, '1234', 'partial');
  assert.equal(phonePartial.status, 400, 'phone partial is refused (digit-sequence semantics)');
});

test('B8 search: numbered pages coexist with the keyset cursor', async () => {
  const fx = await fixture();
  const ids = [];
  for (let index = 0; index < 7; index += 1) {
    ids.push(await fx.add({ [fx.title.fieldId]: 'row ' + index, [fx.gate.fieldId]: 'public' }));
  }
  const page1 = await fx.raw('GET', '/records?limit=3&page=1');
  assert.equal(page1.status, 200);
  assert.equal(page1.body.items.length, 3);
  assert.equal(page1.body.page, 1);
  assert.equal(page1.body.pageSize, 3);
  assert.equal(page1.body.totalCount, 7);
  assert.equal(page1.body.totalPages, 3);
  assert.equal(page1.body.nextCursor, null);
  const page3 = await fx.raw('GET', '/records?limit=3&page=3');
  assert.equal(page3.body.items.length, 1);
  const paged = [...page1.body.items, ...(await fx.raw('GET', '/records?limit=3&page=2')).body.items, ...page3.body.items]
    .map((item) => item.id).sort();
  assert.deepEqual(paged, [...ids].sort(), 'numbered pages tile the whole set without overlap');

  const mixed = await fx.raw('GET', '/records?limit=3&page=1&after=zzz');
  assert.equal(mixed.status, 400, 'page and cursor are mutually exclusive');
  const tooFar = await fx.raw('GET', '/records?limit=100&page=101');
  assert.equal(tooFar.status, 400, 'the numbered window is capped (page*limit <= 10000)');

  const keyset = await fx.raw('GET', '/records?limit=3');
  assert.equal(keyset.status, 200);
  assert.ok(!('page' in keyset.body), 'keyset responses keep their original shape');
  assert.ok(keyset.body.nextCursor, 'keyset cursor still issued');
});
