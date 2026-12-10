const assert = require('node:assert/strict');
const { test } = require('node:test');
const { addField, createApp, expectRequest, login, provision, publish } = require('./support.cjs');

// Batch 1 segment B: publish guard close-out (P2-01 + NB-G02).
// P2-01: low-risk unknowns need a complete per-item acknowledgement whether
// or not the stale guard (expectedBaseVersion / expectedImpactDigest) is
// supplied. NB-G02 ruling: the guard fields stay OPTIONAL with explicit
// degraded semantics (docs/publish-guard.md); these cases lock that ruling
// verbatim against the real API.

const EXPECTED_DESCRIPTION = [
  'Publish guard (P2-01 / NB-G02 ruling: guard fields stay OPTIONAL).',
  'Order of checks: (1) stale guard, (2) blocking unknowns, (3) low-risk acknowledgement.',
  '(1) expectedBaseVersion / expectedImpactDigest are optional. When supplied, a mismatch with the published version or the recomputed impact digest is a 409 with staleImpact=true and the recomputed impact.',
  'DEGRADED SEMANTICS WHEN OMITTED: an omitted guard field is not checked at all; the server publishes the live draft as it stands at publish time, so the caller forfeits stale-confirmation protection (a draft edited after the caller reviewed it is not detected).',
  'Omitting the guard never relaxes (2) or (3).',
  '(2) Any blocking unknown is a 409 with blockingUnknowns, whether or not the guard or acknowledgements are supplied.',
  '(3) When the recomputed impact contains low-risk unknowns, acknowledgeLowRiskUnknowns must name every one of them by id; a missing or partial acknowledgement is a 409 with unacknowledgedUnknowns listing exactly the items still unacknowledged, whether or not the guard is supplied.',
].join(' ');

// Two number fields, each referenced by a published view, then both renamed
// in the draft: the impact carries exactly two low-risk unknowns
// (view-reference:<fieldId>) and nothing blocking.
async function twoLowRiskUnknowns(label) {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, label);
  const base = '/apps/' + app.id;
  const amount = await addField(token, app.id, 'amount', 'number');
  const price = await addField(token, app.id, 'price', 'number');
  await publish(token, app.id);
  await expectRequest(201, base + '/draft/views', { method: 'POST', token, body: {
    name: 'By amount', conditions: [], sort: { fieldId: amount.fieldId, direction: 'asc' },
    columns: [{ fieldId: amount.fieldId, width: 140 }, { fieldId: price.fieldId, width: 140 }],
  } });
  const published = await publish(token, app.id);
  for (const [field, name] of [[amount, 'Amount renamed'], [price, 'Price renamed']]) {
    await expectRequest(200, base + '/draft/fields/' + field.fieldId, { method: 'PATCH', token, body: { name } });
  }
  const impact = await expectRequest(201, base + '/publish/impact', { method: 'POST', token });
  const low = impact.unknowns.filter(({ level }) => level === 'low').map(({ id }) => id).sort();
  assert.deepEqual(low, [`view-reference:${amount.fieldId}`, `view-reference:${price.fieldId}`].sort(), JSON.stringify(impact.unknowns));
  assert.equal(impact.hasBlockingUnknowns, false);
  return { token, app, base, impact, low, publishedVersion: published.publishedSchemaVersion };
}

async function publishedVersionOf(token, appId) {
  const draft = await expectRequest(201, `/apps/${appId}/publish/impact`, { method: 'POST', token });
  return draft.baseVersion;
}

const ids = (items) => items.map(({ id }) => id).sort();

test('B1-P2-01 guard omitted + low-risk unknowns + no ack -> 409 listing every unacknowledged item; nothing published', async () => {
  const { token, app, base, low, publishedVersion } = await twoLowRiskUnknowns('b1-noack');
  for (const body of [undefined, {}, { acknowledgeLowRiskUnknowns: [] }]) {
    const refused = await expectRequest(409, base + '/publish', { method: 'POST', token, ...(body ? { body } : {}) });
    assert.equal(refused.message, 'Unverified low-risk items require confirmation before publishing');
    assert.deepEqual(ids(refused.unacknowledgedUnknowns), low);
    for (const item of refused.unacknowledgedUnknowns) {
      assert.equal(item.level, 'low');
      assert.ok(item.message && item.object && item.category, JSON.stringify(item));
    }
    assert.equal(refused.staleImpact, undefined);
    assert.ok(refused.impact && refused.impact.impactDigest);
  }
  assert.equal(await publishedVersionOf(token, app.id), publishedVersion);
});

test('B2-P2-01 partial ack -> 409 naming exactly the remaining items, with and without guard', async () => {
  const { token, app, base, impact, low, publishedVersion } = await twoLowRiskUnknowns('b2-partial');
  const guard = { expectedBaseVersion: impact.baseVersion, expectedImpactDigest: impact.impactDigest };
  for (const extra of [{}, guard]) {
    const refused = await expectRequest(409, base + '/publish', {
      method: 'POST', token, body: { ...extra, acknowledgeLowRiskUnknowns: [low[0], 'view-reference:not-a-current-item'] },
    });
    assert.deepEqual(ids(refused.unacknowledgedUnknowns), [low[1]]);
    assert.equal(refused.staleImpact, undefined);
  }
  assert.equal(await publishedVersionOf(token, app.id), publishedVersion);
});

test('B3-P2-01 full ack with the guard omitted -> published (extra ids ignored)', async () => {
  const { base, token, low, publishedVersion } = await twoLowRiskUnknowns('b3-fullack');
  const published = await expectRequest(201, base + '/publish', {
    method: 'POST', token, body: { acknowledgeLowRiskUnknowns: [...low, 'view-reference:not-a-current-item'] },
  });
  assert.equal(published.publishedSchemaVersion, publishedVersion + 1);
});

test('B4-P2-01 full ack with the full guard -> published', async () => {
  const { base, token, impact, low, publishedVersion } = await twoLowRiskUnknowns('b4-guarded');
  const published = await expectRequest(201, base + '/publish', { method: 'POST', token, body: {
    expectedBaseVersion: impact.baseVersion, expectedImpactDigest: impact.impactDigest, acknowledgeLowRiskUnknowns: low,
  } });
  assert.equal(published.publishedSchemaVersion, publishedVersion + 1);
});

test('B5-NB-G02 stale: a supplied stale digest is refused even with a full ack, and stale wins over the ack gate', async () => {
  const { token, app, base, impact, low, publishedVersion } = await twoLowRiskUnknowns('b5-stale');
  // The draft changes after the caller reviewed it (new field, no new unknowns).
  await addField(token, app.id, 'memo', 'text');
  const fullAck = await expectRequest(409, base + '/publish', { method: 'POST', token, body: {
    expectedBaseVersion: impact.baseVersion, expectedImpactDigest: impact.impactDigest, acknowledgeLowRiskUnknowns: low,
  } });
  assert.equal(fullAck.staleImpact, true);
  assert.equal(fullAck.message, 'Publish impact is stale and was recomputed against the current draft');
  assert.notEqual(fullAck.impact.impactDigest, impact.impactDigest);
  assert.equal(fullAck.unacknowledgedUnknowns, undefined);
  const noAck = await expectRequest(409, base + '/publish', { method: 'POST', token, body: {
    expectedBaseVersion: impact.baseVersion, expectedImpactDigest: impact.impactDigest,
  } });
  assert.equal(noAck.staleImpact, true, 'check (1) runs before check (3)');
  assert.equal(noAck.unacknowledgedUnknowns, undefined);
  assert.equal(await publishedVersionOf(token, app.id), publishedVersion);
});

test('B6-NB-G02 degraded semantics: omitted guard does not detect the stale draft; only the supplied field is checked', async () => {
  // Guard omitted entirely: the edited draft is published as it stands, the
  // ack gate still applies.
  {
    const { token, app, base, low, publishedVersion } = await twoLowRiskUnknowns('b6-omitted');
    await addField(token, app.id, 'memo', 'text');
    const refused = await expectRequest(409, base + '/publish', { method: 'POST', token, body: {} });
    assert.deepEqual(ids(refused.unacknowledgedUnknowns), low, 'omitting the guard never relaxes check (3)');
    const published = await expectRequest(201, base + '/publish', { method: 'POST', token, body: { acknowledgeLowRiskUnknowns: low } });
    assert.equal(published.publishedSchemaVersion, publishedVersion + 1);
    const live = await expectRequest(200, base, { token });
    assert.ok(live.fields.some(({ name }) => name === 'memo'), 'the live draft (including the late edit) was published');
  }
  // Only expectedBaseVersion supplied (still matching): the digest is not
  // checked, so the late draft edit is not detected.
  {
    const { token, app, base, impact, low, publishedVersion } = await twoLowRiskUnknowns('b6-base-only');
    await addField(token, app.id, 'memo', 'text');
    const published = await expectRequest(201, base + '/publish', { method: 'POST', token, body: {
      expectedBaseVersion: impact.baseVersion, acknowledgeLowRiskUnknowns: low,
    } });
    assert.equal(published.publishedSchemaVersion, publishedVersion + 1);
  }
});

test('B7-NB-G02 blocking unknowns stay unconditional: guard omitted + every id acknowledged -> 409 blockingUnknowns', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'b7-blocking');
  const base = '/apps/' + app.id;
  const assignee = await addField(token, app.id, 'assignee', 'user');
  const everyone = [{ action: 'view', subject: { kind: 'everyone' } }, { action: 'create', subject: { kind: 'everyone' } }];
  await expectRequest(200, base + '/draft/acl', { method: 'PUT', token, body: {
    app: everyone, record: [{ action: 'view', subject: { kind: 'everyone' }, conditions: [] }], field: [] } });
  const published = await publish(token, app.id);
  await expectRequest(201, base + '/records', { method: 'POST', token, body: { data: {} } });
  await expectRequest(200, base + '/draft/acl', { method: 'PUT', token, body: {
    app: everyone, record: [{ action: 'view', subject: { kind: 'user-field', id: assignee.fieldId }, conditions: [] }], field: [] } });
  const impact = await expectRequest(201, base + '/publish/impact', { method: 'POST', token });
  assert.equal(impact.hasBlockingUnknowns, true);
  const refused = await expectRequest(409, base + '/publish', { method: 'POST', token, body: {
    acknowledgeLowRiskUnknowns: impact.unknowns.map(({ id }) => id) } });
  assert.equal(refused.message, 'Publish is blocked by unverified items');
  assert.ok(refused.blockingUnknowns.length >= 1);
  assert.equal(await publishedVersionOf(token, app.id), published.publishedSchemaVersion);
});

test('B8-NB-G02 the API document states the ruling verbatim and keeps the guard optional', async () => {
  const response = await fetch(new URL('/docs-json', process.env.TEST_API_URL ?? 'http://api:3000'));
  assert.equal(response.status, 200);
  const { paths } = await response.json();
  const operation = paths['/apps/{appId}/publish'].post;
  assert.equal(operation.description, EXPECTED_DESCRIPTION);
  assert.equal(operation.requestBody.required, false);
  const body = operation.requestBody.content['application/json'].schema;
  for (const name of ['expectedBaseVersion', 'expectedImpactDigest', 'acknowledgeLowRiskUnknowns']) {
    assert.ok(body.properties[name], name);
    assert.ok(!(body.required ?? []).includes(name), name + ' must stay optional');
  }
  const conflict = operation.responses['409'].content['application/json'].schema;
  for (const name of ['staleImpact', 'blockingUnknowns', 'unacknowledgedUnknowns', 'impact']) assert.ok(conflict.properties[name], name);
});
