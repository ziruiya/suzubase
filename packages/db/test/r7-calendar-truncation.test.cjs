// R7-K (R2 P2-05): calendar month endpoint truncation contract.
// A month holding more than 1000 records must return exactly 1000 items
// with truncated=true (never a silent partial page); a month at or under
// the cap returns everything with truncated=false; records outside the
// month never leak in.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { addField, createApp, expectRequest, login, provision, publish } = require('./support.cjs');

test('R7-K calendar truncation: >1000 rows in a month cap at 1000 with truncated=true', async () => {
  const identity = await provision();
  const token = await login(identity);
  const app = await createApp(token, 'r7k-cal');
  const base = '/apps/' + app.id;
  const request = (status, method, path, body) =>
    expectRequest(status, base + path, { method, token, body });

  const day = await addField(token, app.id, 'day', 'date');
  const title = await addField(token, app.id, 'title', 'text');
  await publish(token, app.id);

  // 1005 records inside 2025-03 (days cycle 01..31), 3 in 2025-04, 2 in 2025-02.
  const batch = async (dates) => {
    for (let i = 0; i < dates.length; i += 100) {
      const items = dates.slice(i, i + 100).map((d) => ({ data: { [day.fieldId]: d, [title.fieldId]: 't' } }));
      const out = await request(201, 'POST', '/records/batch', { items });
      assert.equal(out.results.length, items.length);
      assert.ok(out.results.every((r) => r.record), 'every batch item created');
    }
  };
  const march = Array.from({ length: 1005 }, (_, i) => '2025-03-' + String((i % 31) + 1).padStart(2, '0'));
  await batch(march);
  await batch(['2025-04-01', '2025-04-15', '2025-04-30']);
  await batch(['2025-02-01', '2025-02-28']);

  const view = await request(201, 'POST', '/draft/views', {
    name: 'Cal', columns: [], conditions: [], type: 'calendar',
    calendar: { dateFieldId: day.fieldId, titleFieldId: title.fieldId },
  });
  const viewId = view.views[0].id;
  await publish(token, app.id);

  const marchResult = await request(200, 'GET', '/records/calendar?view=' + viewId + '&month=2025-03');
  assert.equal(marchResult.items.length, 1000);
  assert.equal(marchResult.truncated, true);
  assert.ok(marchResult.items.every((r) => String(r.data[day.fieldId]).startsWith('2025-03-')));

  const aprilResult = await request(200, 'GET', '/records/calendar?view=' + viewId + '&month=2025-04');
  assert.equal(aprilResult.items.length, 3);
  assert.equal(aprilResult.truncated, false);

  const febResult = await request(200, 'GET', '/records/calendar?view=' + viewId + '&month=2025-02');
  assert.equal(febResult.items.length, 2);
  assert.equal(febResult.truncated, false);
});
