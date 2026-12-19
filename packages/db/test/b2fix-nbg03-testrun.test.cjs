const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');

// Batch 2 fix, segment 4 (NB-G03): the test run states, per field and per
// shadow record, which formal rules it simulated and which it did not.
// Counter-example: a formal rule the production create REFUSES must come out
// of the test run as indeterminate / unverified — never as a pass — while the
// rules the test run can decide keep their determinate behaviour (simulated
// pass, or a 400 failure).
const semanticsDoc = readFileSync(path.join(__dirname, '../../../docs/testrun-semantics.md'), 'utf8');

test('B2-NBG03 counter-example: formal unique / max-length refusals are indeterminate in the test run, never a pass', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'b2nbg03-counter');
  const base = '/apps/' + app.id;
  const field = (body) => expectRequest(201, base + '/fields', { token, method: 'POST', body });
  const status = await field({ code: 'status', name: 'Status', type: 'select', required: true,
    options: [{ value: 'a', label: 'A', disabled: false }, { value: 'b', label: 'B', disabled: false }] });
  const key = await field({ code: 'key', name: 'Key', type: 'text', uniqueValue: true });
  const memo = await field({ code: 'memo', name: 'Memo', type: 'text', attributes: { maxLength: 3 } });
  await publish(token, app.id);

  // Ground truth: the formal create refuses both values.
  await expectRequest(201, base + '/records', { token, method: 'POST', body: { data: { [status.fieldId]: 'a', [key.fieldId]: 'DUP' } } });
  const formalDup = await request(base + '/records', { token, method: 'POST', body: { data: { [status.fieldId]: 'a', [key.fieldId]: 'DUP' } } });
  assert.ok(formalDup.status >= 400 && formalDup.status < 500, 'formal create must refuse the duplicate: ' + JSON.stringify(formalDup));
  const formalLong = await request(base + '/records', { token, method: 'POST', body: { data: { [status.fieldId]: 'a', [memo.fieldId]: 'abcdef' } } });
  assert.equal(formalLong.status, 400, JSON.stringify(formalLong.body));
  assert.ok(JSON.stringify(formalLong.body).includes('longer than the field maximum length'));

  const tr = base + '/testrun';
  const opened = await expectRequest(201, tr + '/session', { token, method: 'POST', body: {} });

  // Static coverage: the rule-bearing fields are marked unverified, the
  // decidable field is marked simulated.
  const coverage = new Map(opened.coverage.fields.map((entry) => [entry.fieldId, entry]));
  assert.equal(coverage.get(key.fieldId).state, 'unverified');
  assert.ok(coverage.get(key.fieldId).rules.some(({ rule, state }) => rule === 'unique-value' && state === 'unverified'));
  assert.equal(coverage.get(memo.fieldId).state, 'unverified');
  assert.ok(coverage.get(memo.fieldId).rules.some(({ rule, state }) => rule === 'length-range' && state === 'unverified'));
  assert.equal(coverage.get(status.fieldId).state, 'simulated');
  assert.deepEqual(coverage.get(status.fieldId).rules.map(({ rule, state }) => [rule, state]),
    [['required', 'simulated'], ['option-membership', 'simulated']]);
  assert.ok(opened.coverage.app.some(({ rule }) => rule === 'access-control'), JSON.stringify(opened.coverage.app));

  // Counter-example 1: duplicate of a formal value (cross-record rule).
  const dup = await expectRequest(201, tr + '/records', { token, method: 'POST', body: { data: { [status.fieldId]: 'a', [key.fieldId]: 'DUP' } } });
  assert.equal(dup.record.verification.state, 'indeterminate', JSON.stringify(dup.record));
  assert.notEqual(dup.record.verification.state, 'simulated');
  assert.deepEqual(dup.record.verification.unverified.map(({ fieldId, rule }) => [fieldId, rule]), [[key.fieldId, 'unique-value']]);

  // Counter-example 2: too long for the formal maxLength.
  const long = await expectRequest(201, tr + '/records', { token, method: 'POST', body: { data: { [status.fieldId]: 'b', [memo.fieldId]: 'abcdef' } } });
  assert.equal(long.record.verification.state, 'indeterminate', JSON.stringify(long.record));
  assert.deepEqual(long.record.verification.unverified.map(({ fieldId, rule }) => [fieldId, rule]), [[memo.fieldId, 'length-range']]);

  // No regression of the determinate states: a record touching only
  // simulated rules is 'simulated', and simulated violations stay 400.
  const clean = await expectRequest(201, tr + '/records', { token, method: 'POST', body: { data: { [status.fieldId]: 'a' } } });
  assert.equal(clean.record.verification.state, 'simulated', JSON.stringify(clean.record));
  assert.deepEqual(clean.record.verification.unverified, []);
  const badOption = await request(tr + '/records', { token, method: 'POST', body: { data: { [status.fieldId]: 'zzz' } } });
  assert.equal(badOption.status, 400);
  assert.ok(JSON.stringify(badOption.body).includes('option-not-allowed'));
  const missing = await request(tr + '/records', { token, method: 'POST', body: { data: { [key.fieldId]: 'x' } } });
  assert.equal(missing.status, 400);
  assert.ok(JSON.stringify(missing.body).includes('required'));

  // The session read-back carries the same verdicts (UI source after reload).
  const session = await expectRequest(200, tr + '/session', { token });
  const verdicts = new Map(session.records.map(({ id, verification }) => [id, verification.state]));
  assert.equal(verdicts.get(dup.record.id), 'indeterminate');
  assert.equal(verdicts.get(long.record.id), 'indeterminate');
  assert.equal(verdicts.get(clean.record.id), 'simulated');

  // Zero formal side effect: still exactly the one formal record.
  const formal = await expectRequest(200, base + '/records', { token });
  assert.equal((formal.items ?? formal).length, 1);

  // Doc/code sync: every rule id the API reports is defined in the doc.
  const reported = new Set([
    ...opened.coverage.fields.flatMap(({ rules }) => rules.map(({ rule }) => rule)),
    ...opened.coverage.app.map(({ rule }) => rule),
  ]);
  for (const rule of reported) assert.ok(semanticsDoc.includes('`' + rule + '`'), 'docs/testrun-semantics.md must define ' + rule);
});

test('B2-NBG03 always-applying formal rules: the default value makes the record indeterminate; an explicit value skips the default; a calculation is evaluated (CORE-B4)', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, 'b2nbg03-always');
  const base = '/apps/' + app.id;
  const field = (body) => expectRequest(201, base + '/fields', { token, method: 'POST', body });
  const note = await field({ code: 'note', name: 'Note', type: 'text', attributes: { defaultValue: 'hello' } });
  const amount = await field({ code: 'amount', name: 'Amount', type: 'number' });
  await publish(token, app.id);
  const tr = base + '/testrun';
  await expectRequest(201, tr + '/session', { token, method: 'POST', body: {} });
  // Default value is filled by the formal create only for absent keys.
  const absent = await expectRequest(201, tr + '/records', { token, method: 'POST', body: { data: { [amount.fieldId]: '1' } } });
  assert.equal(absent.record.verification.state, 'indeterminate');
  assert.deepEqual(absent.record.verification.unverified.map(({ rule }) => rule), ['default-value']);
  const explicit = await expectRequest(201, tr + '/records', { token, method: 'POST', body: { data: { [note.fieldId]: 'x', [amount.fieldId]: '1' } } });
  assert.equal(explicit.record.verification.state, 'simulated', JSON.stringify(explicit.record));

  // Adding a calculation field to the draft: CORE-B4 evaluates the formula
  // in the test run with the formal engine (its references stay inside the
  // app), so the record carries the computed snapshot and stays simulated.
  const calc = await field({ code: 'calc', name: 'Calc', type: 'calculation',
    formula: [{ kind: 'field', fieldId: amount.fieldId }, { kind: 'operator', operator: '*' }, { kind: 'number', value: '2' }] });
  await expectRequest(201, tr + '/session', { token, method: 'POST', body: {} });
  const withCalc = await expectRequest(201, tr + '/records', { token, method: 'POST', body: { data: { [note.fieldId]: 'x', [amount.fieldId]: '1' } } });
  assert.equal(withCalc.record.verification.state, 'simulated', JSON.stringify(withCalc.record));
  assert.deepEqual(withCalc.record.verification.unverified, []);
  assert.equal(withCalc.record.data[calc.fieldId], '2', 'the test run computes the formula value like the formal create');
});

test('B2-NBG03 counter-example: lookup local key (cross-record) and a malformed value are indeterminate, never a pass', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const source = await createApp(token, 'b2nbg03-source');
  const key = await expectRequest(201, '/apps/' + source.id + '/fields', {
    token, method: 'POST', body: { code: 'key', name: 'Key', type: 'text', uniqueValue: true } });
  await publish(token, source.id);

  const app = await createApp(token, 'b2nbg03-lookup');
  const base = '/apps/' + app.id;
  const field = (body) => expectRequest(201, base + '/fields', { token, method: 'POST', body });
  const local = await field({ code: 'local', name: 'Local', type: 'text' });
  const copy = await field({ code: 'copy', name: 'Copy', type: 'text' });
  const lookup = await field({ code: 'lookup', name: 'Lookup', type: 'lookup', lookup: {
    appId: source.id, keyFieldId: key.fieldId, localKeyFieldId: local.fieldId,
    copies: [{ sourceFieldId: key.fieldId, targetFieldId: copy.fieldId }] } });
  const title = await field({ code: 'title', name: 'Title', type: 'text' });
  await publish(token, app.id);

  // Ground truth: the formal create refuses a key with no source record and
  // a line break in a single-line text field.
  const formalKey = await request(base + '/records', { token, method: 'POST', body: { data: { [local.fieldId]: 'NOPE' } } });
  assert.equal(formalKey.status, 400, JSON.stringify(formalKey.body));
  assert.ok(JSON.stringify(formalKey.body).includes('No visible record matches this lookup key'));
  const formalLine = await request(base + '/records', { token, method: 'POST', body: { data: { [title.fieldId]: 'a\nb' } } });
  assert.equal(formalLine.status, 400, JSON.stringify(formalLine.body));

  const tr = base + '/testrun';
  const opened = await expectRequest(201, tr + '/session', { token, method: 'POST', body: {} });
  const coverage = new Map(opened.coverage.fields.map((entry) => [entry.fieldId, entry]));
  assert.ok(coverage.get(local.fieldId).rules.some(({ rule }) => rule === 'lookup'), 'the local key field carries the lookup rule');
  assert.ok(coverage.get(lookup.fieldId).rules.some(({ rule }) => rule === 'lookup'));
  assert.ok(coverage.get(copy.fieldId).rules.some(({ rule }) => rule === 'lookup-copy-target'));
  assert.equal(coverage.get(title.fieldId).state, 'simulated');

  const viaKey = await expectRequest(201, tr + '/records', { token, method: 'POST', body: { data: { [local.fieldId]: 'NOPE' } } });
  assert.equal(viaKey.record.verification.state, 'indeterminate', JSON.stringify(viaKey.record));
  assert.deepEqual(viaKey.record.verification.unverified.map(({ fieldId, rule }) => [fieldId, rule]), [[local.fieldId, 'lookup']]);

  const line = await expectRequest(201, tr + '/records', { token, method: 'POST', body: { data: { [title.fieldId]: 'a\nb' } } });
  assert.equal(line.record.verification.state, 'indeterminate', JSON.stringify(line.record));
  assert.deepEqual(line.record.verification.unverified.map(({ fieldId, rule }) => [fieldId, rule]), [[title.fieldId, 'input-shape']]);

  // A well-formed value on the same simulated field stays 'simulated'.
  const fine = await expectRequest(201, tr + '/records', { token, method: 'POST', body: { data: { [title.fieldId]: 'ab' } } });
  assert.equal(fine.record.verification.state, 'simulated', JSON.stringify(fine.record));
  assert.ok(semanticsDoc.includes('`input-shape`'));
});
