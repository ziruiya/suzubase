const assert = require('node:assert/strict');
const { test } = require('node:test');
const { addField, createApp, expectRequest, login, provision, publish } = require('./support.cjs');

async function setup(code) {
  const identity = await provision();
  const token = await login(identity);
  const app = await createApp(token, code);
  const base = '/apps/' + app.id;
  const request = (status, method, path, body, bearer) =>
    expectRequest(status, base + path, { method, token: bearer ?? token, body });
  return { identity, token, app, base, request };
}

const agg = (request, spec, status = 200) => request(status, 'POST', '/aggregates/query', { spec });

test('R2 planner: grouped count/sum, null group, measure sort, conditions', async () => {
  const { token, app, request } = await setup('r2-basic');
  const status = await request(201, 'POST', '/fields', {
    name: 'Status', code: 'status', type: 'select',
    options: [{ value: 'open', label: 'Open' }, { value: 'won', label: 'Won' }],
  });
  const amount = await addField(token, app.id, 'amount', 'number');
  await publish(token, app.id);
  const create = (data) => request(201, 'POST', '/records', { data });
  await create({ [status.fieldId]: 'open', [amount.fieldId]: '10' });
  await create({ [status.fieldId]: 'open', [amount.fieldId]: '20' });
  await create({ [status.fieldId]: 'won', [amount.fieldId]: '7' });
  await create({ [amount.fieldId]: '3' }); // no status -> null group

  const result = await agg(request, {
    groupBy: [{ fieldId: status.fieldId }],
    measures: [{ kind: 'count' }, { kind: 'sum', fieldId: amount.fieldId }],
    sort: { by: 'measure', measureIndex: 0, direction: 'desc' },
  });
  assert.equal(result.kind, 'aggregate');
  assert.equal(result.result.countBasis, 'records');
  const rows = result.result.rows;
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0].keys, ['open']);
  assert.deepEqual(rows[0].measures, ['2', '30']);
  assert.deepEqual(rows[1].keys, ['won']);
  assert.deepEqual(rows[1].measures, ['1', '7']);
  assert.deepEqual(rows[2].keys, [null]);
  assert.deepEqual(rows[2].measures, ['1', '3']);

  // Conditions conjoin on the same authorized path.
  const filtered = await agg(request, {
    groupBy: [{ fieldId: status.fieldId }],
    measures: [{ kind: 'count' }],
    conditions: [{ fieldId: status.fieldId, operator: 'eq', value: 'open' }],
  });
  assert.deepEqual(filtered.result.rows.map(({ keys, measures }) => [keys[0], measures[0]]), [['open', '2']]);

  // Flat total: count is always record-based.
  const flat = await agg(request, { groupBy: [], measures: [{ kind: 'count' }, { kind: 'avg', fieldId: amount.fieldId }] });
  assert.equal(flat.result.rows[0].measures[0], '4');
  assert.equal(Number(flat.result.rows[0].measures[1]), 10);

  // Illegal specs are rejected in the parse/validation layer.
  await agg(request, { groupBy: [], measures: [] }, 400);
  await agg(request, { groupBy: [{ fieldId: status.fieldId }], measures: [{ kind: 'sum', fieldId: status.fieldId }] }, 400);
  await agg(request, { groupBy: [{ fieldId: amount.fieldId, bucket: 'month' }], measures: [{ kind: 'count' }] }, 400);
});

test('R2 planner: multi-value explosion basis and date/datetime buckets in tenant timezone', async () => {
  const { token, app, request } = await setup('r2-explode');
  const tags = await request(201, 'POST', '/fields', {
    name: 'Tags', code: 'tags', type: 'multiselect',
    options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }],
  });
  const day = await addField(token, app.id, 'day', 'date');
  const stamp = await addField(token, app.id, 'stamp', 'datetime');
  const amount = await addField(token, app.id, 'amount', 'number');
  await publish(token, app.id);
  const create = (data) => request(201, 'POST', '/records', { data });
  await create({ [tags.fieldId]: '["a","b"]', [day.fieldId]: '2025-03-05', [stamp.fieldId]: '2025-03-05T15:30:00.000Z', [amount.fieldId]: '10' });
  await create({ [tags.fieldId]: '["a"]', [day.fieldId]: '2025-03-20', [stamp.fieldId]: '2025-03-05T16:00:00.000Z', [amount.fieldId]: '20' });
  await create({ [tags.fieldId]: '[]', [day.fieldId]: '2025-04-01', [stamp.fieldId]: '2025-04-01T00:00:00.000Z', [amount.fieldId]: '30' });

  const exploded = await agg(request, {
    groupBy: [{ fieldId: tags.fieldId }],
    measures: [{ kind: 'count' }, { kind: 'sum', fieldId: amount.fieldId }],
    sort: { by: 'groupKey', direction: 'asc' },
  });
  assert.equal(exploded.result.countBasis, 'option-hits');
  assert.equal(exploded.result.measureBasis, 'exploded-contributions');
  const byKey = Object.fromEntries(exploded.result.rows.map(({ keys, measures }) => [String(keys[0]), measures]));
  assert.deepEqual(byKey.a, ['2', '30']); // 10 counted under both a and b, plus 20 under a
  assert.deepEqual(byKey.b, ['1', '10']);
  assert.deepEqual(byKey.null, ['1', '30']); // empty array lands in the null group

  const months = await agg(request, {
    groupBy: [{ fieldId: day.fieldId, bucket: 'month' }],
    measures: [{ kind: 'count' }],
    sort: { by: 'groupKey', direction: 'asc' },
  });
  assert.deepEqual(months.result.rows.map(({ keys, measures }) => [keys[0], measures[0]]),
    [['2025-03', '2'], ['2025-04', '1']]);

  // 15:30Z is 00:30 next day in Asia/Tokyo: the day bucket must be local.
  const days = await agg(request, {
    groupBy: [{ fieldId: stamp.fieldId, bucket: 'day' }],
    measures: [{ kind: 'count' }],
    sort: { by: 'groupKey', direction: 'asc' },
  });
  assert.deepEqual(days.result.rows.map(({ keys, measures }) => [keys[0], measures[0]]),
    [['2025-03-06', '2'], ['2025-04-01', '1']]);
});

test('R2 planner: cursor pagination over duplicate sort values does not repeat or skip', async () => {
  const { token, app, request } = await setup('r2-cursor');
  const code = await addField(token, app.id, 'code', 'text');
  await publish(token, app.id);
  // 7 groups with counts 3,3,2,2,2,1,1 — heavy duplication in the sort value.
  const plan = [['g1', 3], ['g2', 3], ['g3', 2], ['g4', 2], ['g5', 2], ['g6', 1], ['g7', 1]];
  for (const [value, n] of plan) {
    for (let i = 0; i < n; i++) await request(201, 'POST', '/records', { data: { [code.fieldId]: value } });
  }
  const seen = [];
  let cursor;
  for (let page = 0; page < 10; page++) {
    const result = await agg(request, {
      groupBy: [{ fieldId: code.fieldId }],
      measures: [{ kind: 'count' }],
      sort: { by: 'measure', measureIndex: 0, direction: 'desc' },
      page: { limit: 2, cursor },
    });
    seen.push(...result.result.rows.map(({ keys }) => keys[0]));
    cursor = result.result.next;
    if (!cursor) break;
  }
  assert.equal(cursor, null);
  assert.deepEqual([...seen].sort(), ['g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7']);
  // A cursor from a different spec is refused, not silently continued.
  const other = await agg(request, {
    groupBy: [{ fieldId: code.fieldId }], measures: [{ kind: 'count' }],
    sort: { by: 'measure', measureIndex: 0, direction: 'desc' }, page: { limit: 2 },
  });
  await request(400, 'POST', '/aggregates/query', {
    spec: {
      groupBy: [{ fieldId: code.fieldId }], measures: [{ kind: 'count' }],
      sort: { by: 'groupKey', direction: 'asc' }, page: { limit: 2, cursor: other.result.next },
    },
  });
});

test('R2 planner: invisible fields reject the whole query as not-found (R-A2)', async () => {
  const owner = await provision();
  const member = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const reader = await login(member);
  const app = await createApp(token, 'r2-acl');
  const base = '/apps/' + app.id;
  const as = (status, method, path, body, bearer) =>
    expectRequest(status, base + path, { method, token: bearer ?? token, body });
  const amount = await addField(token, app.id, 'amount', 'number');
  const secret = await addField(token, app.id, 'secret', 'number');
  await publish(token, app.id);
  await as(201, 'POST', '/records', { data: { [amount.fieldId]: '5', [secret.fieldId]: '9' } });
  const who = { kind: 'user', id: member.userId };
  const creator = { kind: 'user', id: owner.userId };
  await as(200, 'PUT', '/draft/acl', {
    app: [{ action: 'view', subject: who }],
    record: [{ action: 'view', subject: who, conditions: [] }, { action: 'view', subject: creator, conditions: [] }],
    field: [{ fieldId: secret.fieldId, action: 'view', subject: creator }],
  });
  await publish(token, app.id);
  // Visible field aggregates fine for the member.
  const ok = await as(200, 'POST', '/aggregates/query', {
    spec: { groupBy: [], measures: [{ kind: 'sum', fieldId: amount.fieldId }] },
  }, reader);
  assert.equal(ok.result.rows[0].measures[0], '5');
  // Grouping or measuring by the invisible field is a 404, never a silent drop.
  await as(404, 'POST', '/aggregates/query', {
    spec: { groupBy: [{ fieldId: secret.fieldId }], measures: [{ kind: 'count' }] },
  }, reader);
  await as(404, 'POST', '/aggregates/query', {
    spec: { groupBy: [], measures: [{ kind: 'sum', fieldId: secret.fieldId }] },
  }, reader);
});

test('R2 charts: draft CRUD, publish, saved-chart execution, crosstab totals are record-level', async () => {
  const { token, app, request } = await setup('r2-charts');
  const status = await request(201, 'POST', '/fields', {
    name: 'Status', code: 'status', type: 'select',
    options: [{ value: 'open', label: 'Open' }, { value: 'won', label: 'Won' }],
  });
  const region = await request(201, 'POST', '/fields', {
    name: 'Region', code: 'region', type: 'select',
    options: [{ value: 'east', label: 'East' }, { value: 'west', label: 'West' }],
  });
  const amount = await addField(token, app.id, 'amount', 'number');
  await publish(token, app.id);
  const create = (s, r, a) => request(201, 'POST', '/records', {
    data: { [status.fieldId]: s, [region.fieldId]: r, [amount.fieldId]: a },
  });
  await create('open', 'east', '10');
  await create('open', 'west', '20');
  await create('won', 'east', '30');

  // Crosstab without two dimensions is refused at save time (kintone behaviour).
  await request(400, 'POST', '/draft/charts', {
    name: 'bad', type: 'crosstab', groupBy: [{ fieldId: status.fieldId }], measures: [{ kind: 'count' }],
  });
  const saved = await request(201, 'POST', '/draft/charts', {
    name: 'Status x Region', type: 'crosstab',
    groupBy: [{ fieldId: status.fieldId }, { fieldId: region.fieldId }],
    measures: [{ kind: 'count' }, { kind: 'sum', fieldId: amount.fieldId }],
  });
  assert.equal(saved.charts.length, 1);
  const chartId = saved.charts[0].id;
  assert.equal(typeof saved.charts[0].createdBy, 'string'); // server-set; snapshots run as this user
  await publish(token, app.id);

  const listed = await request(200, 'GET', '/charts');
  assert.deepEqual(listed.map(({ id }) => id), [chartId]);

  const bundle = await request(200, 'POST', '/aggregates/query', { chartId });
  assert.equal(bundle.kind, 'crosstab');
  const cell = (r, c) => bundle.cells.rows.find(({ keys }) => keys[0] === r && keys[1] === c);
  assert.deepEqual(cell('open', 'east').measures, ['1', '10']);
  assert.deepEqual(cell('open', 'west').measures, ['1', '20']);
  assert.deepEqual(cell('won', 'east').measures, ['1', '30']);
  const rowTotal = Object.fromEntries(bundle.rowTotals.rows.map(({ keys, measures }) => [keys[0], measures]));
  assert.deepEqual(rowTotal.open, ['2', '30']);
  assert.deepEqual(rowTotal.won, ['1', '30']);
  assert.deepEqual(bundle.grandTotal.measures, ['3', '60']);
  assert.equal(bundle.cells.countBasis, 'records');

  // Deleting the chart in draft + publish removes it from the published list.
  await request(200, 'DELETE', '/draft/charts/' + chartId);
  await publish(token, app.id);
  assert.deepEqual(await request(200, 'GET', '/charts'), []);
  await request(404, 'POST', '/aggregates/query', { chartId });
});

test('R2 S-02: calendar month endpoint returns the whole month, scoped like the list', async () => {
  const { token, app, request } = await setup('r2-cal');
  const day = await addField(token, app.id, 'day', 'date');
  const title = await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);
  const create = (d) => request(201, 'POST', '/records', { data: { [day.fieldId]: d, [title.fieldId]: 't' } });
  await create('2025-03-01');
  await create('2025-03-31');
  await create('2025-04-01');
  const view = await request(201, 'POST', '/draft/views', {
    name: 'Cal', columns: [], conditions: [], type: 'calendar',
    calendar: { dateFieldId: day.fieldId, titleFieldId: title.fieldId },
  });
  const viewId = view.views[0].id;
  await publish(token, app.id);
  const march = await request(200, 'GET', '/records/calendar?view=' + viewId + '&month=2025-03');
  assert.equal(march.items.length, 2);
  assert.equal(march.truncated, false);
  const april = await request(200, 'GET', '/records/calendar?view=' + viewId + '&month=2025-04');
  assert.equal(april.items.length, 1);
  await request(400, 'GET', '/records/calendar?view=' + viewId + '&month=2025-13');
});

test('R2 snapshots: worker executes a due chart as its creator and is idempotent per slot', async () => {
  const { identity, token, app, request } = await setup('r2-snap');
  const status = await request(201, 'POST', '/fields', {
    name: 'Status', code: 'status', type: 'select',
    options: [{ value: 'open', label: 'Open' }],
  });
  await publish(token, app.id);
  await request(201, 'POST', '/records', { data: { [status.fieldId]: 'open' } });
  await request(201, 'POST', '/records', { data: { [status.fieldId]: 'open' } });
  const saved = await request(201, 'POST', '/draft/charts', {
    name: 'Daily opens', type: 'bar',
    groupBy: [{ fieldId: status.fieldId }], measures: [{ kind: 'count' }],
    schedule: { cadence: 'daily', time: '00:00', enabled: true },
  });
  const chartId = saved.charts[0].id;
  await publish(token, app.id);

  const { ChartsService } = require('../../../apps/api/dist/charts.js');
  const { AggregationService } = require('../../../apps/api/dist/aggregation.js');
  const { AppSchemaService } = require('../../../apps/api/dist/app-schema.js');
  const { AuthorizationService } = require('../../../apps/api/dist/authorization.js');
  const { FeatureGateService } = require('../../../apps/api/dist/feature-gates.js');
  const { RecordQueryService } = require('../../../apps/api/dist/record-query.js');
  const authorization = new AuthorizationService();
  const schema = new AppSchemaService(authorization, new FeatureGateService());
  const service = new ChartsService(schema,
    new AggregationService(schema, authorization, new RecordQueryService(schema, authorization)));
  const maintenance = Object.freeze({
    tenantId: identity.tenantId, userId: '00000000-0000-0000-0000-000000000000',
  });
  const first = await service.processScheduledSnapshots(maintenance);
  assert.equal(first.created, 1);
  const second = await service.processScheduledSnapshots(maintenance);
  assert.equal(second.created, 0); // same slot: idempotent
  const snapshots = await request(200, 'GET', '/charts/' + chartId + '/snapshots');
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].status, 'ok');
  assert.deepEqual(snapshots[0].payload.rows[0].measures, ['2']);
});

test('R2 snapshots: due-slot computation in tenant timezone', async () => {
  // The worker path (processScheduledSnapshots) runs the same slot logic;
  // here the slot-key contract is asserted directly against the built API.
  const { dueSlotKey } = require('../../../apps/api/dist/charts.js');
  const tz = 'Asia/Tokyo';
  // 2025-03-06T01:00:00Z = 10:00 JST on 2025-03-06 (Thursday).
  const now = new Date('2025-03-06T01:00:00.000Z');
  assert.equal(dueSlotKey({ cadence: 'daily', time: '09:00' }, tz, now), 'daily:2025-03-06');
  assert.equal(dueSlotKey({ cadence: 'daily', time: '10:30' }, tz, now), 'daily:2025-03-05');
  assert.equal(dueSlotKey({ cadence: 'weekly', time: '09:00' }, tz, now), 'weekly:2025-03-03'); // Monday
  assert.equal(dueSlotKey({ cadence: 'monthly', time: '09:00' }, tz, now), 'monthly:2025-03-01');
  const first = new Date('2025-03-01T00:30:00.000Z'); // 09:30 JST on the 1st, before 10:00 slot
  assert.equal(dueSlotKey({ cadence: 'monthly', time: '10:00' }, tz, first), 'monthly:2025-02-01');
});

test('R2 P1-03: legacy /records/aggregates is computed by the Planner (same totals)', async () => {
  const { token, app, request } = await setup('r2-legacy');
  const status = await request(201, 'POST', '/fields', {
    name: 'Status', code: 'status', type: 'select',
    options: [{ value: 'open', label: 'Open' }, { value: 'won', label: 'Won' }],
  });
  const amount = await addField(token, app.id, 'amount', 'number');
  await publish(token, app.id);
  const create = (data) => request(201, 'POST', '/records', { data });
  await create({ [status.fieldId]: 'open', [amount.fieldId]: '10' });
  await create({ [status.fieldId]: 'open', [amount.fieldId]: '20' });
  await create({ [status.fieldId]: 'won', [amount.fieldId]: '7' });
  const legacy = await request(200, 'GET', '/records/aggregates?fields=' + amount.fieldId);
  const planner = await agg(request, {
    groupBy: [],
    measures: [{ kind: 'count' }, { kind: 'sum', fieldId: amount.fieldId }, { kind: 'avg', fieldId: amount.fieldId }],
  });
  assert.equal(legacy.count, planner.result.rows[0].measures[0]);
  assert.equal(legacy.fields[0].sum, planner.result.rows[0].measures[1]);
  assert.equal(legacy.fields[0].average, planner.result.rows[0].measures[2]);
  assert.equal(planner.result.cursorSemantics, 'live');
  // The historical pre-check is preserved: a non-numeric field is a 400.
  await request(400, 'GET', '/records/aggregates?fields=' + status.fieldId);
});

test('R2 P1-04: crosstab totals stay record-level when a multi-value dimension overlaps', async () => {
  const { token, app, request } = await setup('r2-xtab');
  const tags = await request(201, 'POST', '/fields', {
    name: 'Tags', code: 'tags', type: 'multiselect',
    options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }],
  });
  const region = await request(201, 'POST', '/fields', {
    name: 'Region', code: 'region', type: 'select',
    options: [{ value: 'x', label: 'X' }, { value: 'y', label: 'Y' }],
  });
  const amount = await addField(token, app.id, 'amount', 'number');
  await publish(token, app.id);
  const create = (data) => request(201, 'POST', '/records', { data });
  await create({ [tags.fieldId]: '["a","b"]', [region.fieldId]: 'x', [amount.fieldId]: '100' });
  await create({ [tags.fieldId]: '["a"]', [region.fieldId]: 'x', [amount.fieldId]: '10' });
  await create({ [tags.fieldId]: '["b"]', [region.fieldId]: 'y', [amount.fieldId]: '1' });
  await create({ [region.fieldId]: 'x', [amount.fieldId]: '1000' }); // no tags
  const bundle = await request(200, 'POST', '/aggregates/query', {
    crosstab: true,
    spec: {
      groupBy: [{ fieldId: tags.fieldId }, { fieldId: region.fieldId }],
      measures: [{ kind: 'count' }, { kind: 'sum', fieldId: amount.fieldId }, { kind: 'avg', fieldId: amount.fieldId }],
    },
  });
  assert.equal(bundle.kind, 'crosstab');
  // avg text carries PostgreSQL's division scale; compare it numerically.
  const norm = (measures) => [measures[0], measures[1], Number(measures[2])];
  const cell = (r, c) => bundle.cells.rows.find(({ keys }) => keys[0] === r && keys[1] === c);
  // Cells explode the multi-value dimension: the 100 record lands in both.
  assert.deepEqual(norm(cell('a', 'x').measures), ['2', '110', 55]);
  assert.deepEqual(norm(cell('b', 'x').measures), ['1', '100', 100]);
  assert.deepEqual(norm(cell('b', 'y').measures), ['1', '1', 1]);
  assert.equal(bundle.cells.countBasis, 'option-hits');
  // Row totals are per-option record-level: each record once per option.
  const rowTotal = Object.fromEntries(bundle.rowTotals.rows.map(({ keys, measures }) => [keys[0], measures]));
  assert.deepEqual(norm(rowTotal.a), ['2', '110', 55]);
  assert.deepEqual(norm(rowTotal.b), ['2', '101', 50.5]);
  const colTotal = Object.fromEntries(bundle.colTotals.rows.map(({ keys, measures }) => [keys[0], measures]));
  assert.deepEqual(colTotal.x.slice(0, 2), ['3', '1110']);
  // Grand total is over distinct records — not the sum of the cells.
  assert.deepEqual(norm(bundle.grandTotal.measures), ['4', '1111', 277.75]);
});

test('R2 P0-01: snapshots are readable only by the chart creator', async () => {
  const owner = await provision();
  const member = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const reader = await login(member);
  const app = await createApp(token, 'r2-snapacl');
  const base = '/apps/' + app.id;
  const as = (status, method, path, body, bearer) =>
    expectRequest(status, base + path, { method, token: bearer ?? token, body });
  const status = await as(201, 'POST', '/fields', {
    name: 'Status', code: 'status', type: 'select',
    options: [{ value: 'open', label: 'Open' }],
  });
  await publish(token, app.id);
  await as(201, 'POST', '/records', { data: { [status.fieldId]: 'open' } });
  const saved = await as(201, 'POST', '/draft/charts', {
    name: 'Daily opens', type: 'bar',
    groupBy: [{ fieldId: status.fieldId }], measures: [{ kind: 'count' }],
    schedule: { cadence: 'daily', time: '00:00', enabled: true },
  });
  const chartId = saved.charts[0].id;
  // The member receives full app + record view (every field visible). Even
  // so, a snapshot computed with the creator's scope is not theirs to read:
  // record-scope equivalence between two users cannot be proven cheaply,
  // so R2 reads are creator-only (GPT R2 review P0-01).
  const who = { kind: 'user', id: member.userId };
  const creator = { kind: 'user', id: owner.userId };
  await as(200, 'PUT', '/draft/acl', {
    app: [{ action: 'view', subject: who }],
    record: [{ action: 'view', subject: who, conditions: [] }, { action: 'view', subject: creator, conditions: [] }],
    field: [],
  });
  await publish(token, app.id);

  const { ChartsService } = require('../../../apps/api/dist/charts.js');
  const { AggregationService } = require('../../../apps/api/dist/aggregation.js');
  const { AppSchemaService } = require('../../../apps/api/dist/app-schema.js');
  const { AuthorizationService } = require('../../../apps/api/dist/authorization.js');
  const { FeatureGateService } = require('../../../apps/api/dist/feature-gates.js');
  const { RecordQueryService } = require('../../../apps/api/dist/record-query.js');
  const authorization = new AuthorizationService();
  const schema = new AppSchemaService(authorization, new FeatureGateService());
  const service = new ChartsService(schema,
    new AggregationService(schema, authorization, new RecordQueryService(schema, authorization)));
  const maintenance = Object.freeze({ tenantId: owner.tenantId, userId: '00000000-0000-0000-0000-000000000000' });
  const run = await service.processScheduledSnapshots(maintenance);
  assert.equal(run.created, 1);

  const own = await as(200, 'GET', '/charts/' + chartId + '/snapshots', undefined, token);
  assert.equal(own.length, 1);
  const other = await as(200, 'GET', '/charts/' + chartId + '/snapshots', undefined, reader);
  assert.deepEqual(other, []);
});

test('R2 P1-01-R1: an expired worker cannot overwrite or delete the new claim owner', async () => {
  const { identity, token, app, request } = await setup('r2-fence');
  const status = await request(201, 'POST', '/fields', {
    name: 'Status', code: 'status', type: 'select',
    options: [{ value: 'open', label: 'Open' }],
  });
  await publish(token, app.id);
  await request(201, 'POST', '/records', { data: { [status.fieldId]: 'open' } });
  const saved = await request(201, 'POST', '/draft/charts', {
    name: 'Fenced', type: 'bar',
    groupBy: [{ fieldId: status.fieldId }], measures: [{ kind: 'count' }],
    schedule: { cadence: 'daily', time: '00:00', enabled: true },
  });
  const chartId = saved.charts[0].id;
  await publish(token, app.id);

  const { claimSnapshotRow, settleSnapshotRow, releaseSnapshotRow } =
    require('../../../apps/api/dist/charts.js');
  const maintenance = Object.freeze({
    tenantId: identity.tenantId, userId: '00000000-0000-0000-0000-000000000000',
  });
  const slot = '2099-01-01';
  // Worker A claims the slot.
  const claimA = await claimSnapshotRow(maintenance, app.id, chartId, slot, new Date());
  assert.ok(claimA);
  // A's lease expires; worker B reclaims (claim evaluated 16 minutes later).
  const claimB = await claimSnapshotRow(maintenance, app.id, chartId, slot,
    new Date(Date.now() + 16 * 60_000));
  assert.ok(claimB);
  assert.notEqual(claimA, claimB);
  // A finally finishes: its settle must match zero rows (fenced out).
  assert.equal(await settleSnapshotRow(maintenance, claimA, 'ok', { marker: 'A' }), false);
  // A's failure cleanup must not delete B's claim either.
  await releaseSnapshotRow(maintenance, claimA);
  // B settles normally and its payload is the one stored.
  assert.equal(await settleSnapshotRow(maintenance, claimB, 'ok', { marker: 'B' }), true);
  const snapshots = await request(200, 'GET', '/charts/' + chartId + '/snapshots');
  const row = snapshots.find(({ slotKey }) => slotKey === slot);
  assert.equal(row.status, 'ok');
  assert.equal(row.payload.marker, 'B');
});

test('R2 P1-05: numeric cursors keep exact decimal text beyond 2^53', async () => {
  const { token, app, request } = await setup('r2-precision');
  const score = await addField(token, app.id, 'score', 'number');
  await publish(token, app.id);
  const create = (value) => request(201, 'POST', '/records', { data: { [score.fieldId]: value } });
  await create('0.123456789012345678901234567890');
  await create('0.123456789012345678901234567891');
  await create('9007199254740992'); // 2^53
  await create('9007199254740993'); // 2^53 + 1: indistinguishable as JS Number

  const spec = {
    groupBy: [{ fieldId: score.fieldId }],
    measures: [{ kind: 'count' }],
    sort: { by: 'groupKey', direction: 'asc' },
    page: { limit: 1 },
  };
  const seen = [];
  let cursor;
  for (let page = 0; page < 4; page++) {
    const result = await agg(request, cursor ? { ...spec, page: { limit: 1, cursor } } : spec);
    assert.equal(result.result.rows.length, 1);
    seen.push(result.result.rows[0].keys[0]);
    cursor = result.result.next;
    if (page < 3) {
      assert.ok(cursor);
      // The cursor tuple itself must carry decimal STRINGS, not numbers.
      const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
      assert.equal(typeof decoded.v[0], 'string');
    }
  }
  assert.equal(cursor, null);
  // The write path canonicalizes decimal text (trailing zeros stripped),
  // so the first key is stored and paged in its canonical form.
  assert.deepEqual(seen, [
    '0.12345678901234567890123456789',
    '0.123456789012345678901234567891',
    '9007199254740992',
    '9007199254740993',
  ]);
});
