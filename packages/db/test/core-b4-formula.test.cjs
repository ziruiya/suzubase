const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createApp, expectRequest, login, provision, publish, request } = require('./support.cjs');

// CORE-B4: chained formula references (a formula field may read another
// formula field's computed snapshot), cycle / unconfigured publish guards,
// and the test run evaluating shadow-safe formulas with the formal engine
// while never computing formulas that depend on other records' values.

const F = (fieldId) => ({ kind: 'field', fieldId });
const N = (value) => ({ kind: 'number', value: String(value) });
const T = (value) => ({ kind: 'text', value });
const OP = (operator) => ({ kind: 'operator', operator });
const FN = (name, args) => ({ kind: 'function', name, args });

async function setup(label) {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const app = await createApp(token, label);
  const base = '/apps/' + app.id;
  const field = (body) => expectRequest(201, base + '/fields', { token, method: 'POST', body });
  return { token, app, base, field };
}

async function createRecord(token, base, data) {
  const created = await expectRequest(201, base + '/records', { token, method: 'POST', body: { data } });
  const read = await expectRequest(200, base + '/records/' + created.id, { token });
  return read.data ? read : created;
}

test('CORE-B4 chained formulas: subtotal feeds a text judgement; boundaries 999/1000/1001 and 79/80/81', async () => {
  const { token, app, base, field } = await setup('coreb4-chain');
  const price = await field({ code: 'price', name: '単価', type: 'number' });
  const qty = await field({ code: 'qty', name: '数量', type: 'number' });
  const subtotal = await field({ code: 'subtotal', name: '小計', type: 'calculation',
    formula: [F(price.fieldId), F(qty.fieldId), OP('*')] });
  const judge = await field({ code: 'judge', name: '判定', type: 'text',
    formula: [FN('IF', [[F(subtotal.fieldId), N(1000), OP('>=')], [T('要確認')], [T('OK')]])] });
  const score = await field({ code: 'score', name: '点数', type: 'number' });
  const verdict = await field({ code: 'verdict', name: '合否', type: 'text',
    formula: [FN('IF', [[F(score.fieldId), N(80), OP('>=')], [T('合格')], [T('不合格')]])] });
  await publish(token, app.id);

  const cases = [
    // price, qty, score -> subtotal, judge, verdict
    [250, 4, 80, '1000', '要確認', '合格'],
    [999, 1, 79, '999', 'OK', '不合格'],
    [1001, 1, 81, '1001', '要確認', '合格'],
    [500, 2, 80, '1000', '要確認', '合格'],
  ];
  for (const [p, q, s, wantSubtotal, wantJudge, wantVerdict] of cases) {
    const record = await createRecord(token, base, {
      [price.fieldId]: String(p), [qty.fieldId]: String(q), [score.fieldId]: String(s),
    });
    assert.equal(record.data[subtotal.fieldId], wantSubtotal, `subtotal for ${p}x${q}`);
    assert.equal(record.data[judge.fieldId], wantJudge, `judge for subtotal ${wantSubtotal}`);
    assert.equal(record.data[verdict.fieldId], wantVerdict, `verdict for score ${s}`);
  }
});

test('CORE-B4 publish guards: a reference cycle and an unconfigured calculation field are both refused', async () => {
  const { token, app, base, field } = await setup('coreb4-guards');
  const a = await field({ code: 'fa', name: 'A', type: 'calculation', formula: [N(1)] });
  const b = await field({ code: 'fb', name: 'B', type: 'calculation',
    formula: [F(a.fieldId), N(1), OP('+')] });
  await expectRequest(200, base + '/draft/fields/' + a.fieldId, {
    token, method: 'PATCH', body: { formula: [F(b.fieldId), N(1), OP('+')] },
  });
  const cycle = await request(base + '/publish', { token, method: 'POST', body: {} });
  assert.ok(cycle.status >= 400 && cycle.status < 500, 'cycle publish must be refused: ' + JSON.stringify(cycle));
  assert.ok(JSON.stringify(cycle.body).toLowerCase().includes('cycle'), JSON.stringify(cycle.body));

  const { token: token2, base: base2, field: field2 } = await setup('coreb4-unconfigured');
  await field2({ code: 'amount', name: 'Amount', type: 'number' });
  // A calculation field created with no formula at all: the designer's
  // palette add produces exactly this draft state (CORE-B4), and the
  // publish gate — not the create schema — is what refuses it.
  await field2({ code: 'calc', name: 'Calc', type: 'calculation' });
  const unconfigured = await request(base2 + '/publish', { token: token2, method: 'POST', body: {} });
  assert.ok(unconfigured.status >= 400 && unconfigured.status < 500,
    'unconfigured calculation publish must be refused: ' + JSON.stringify(unconfigured));
  assert.ok(JSON.stringify(unconfigured.body).includes('Calculation formula is not set'),
    JSON.stringify(unconfigured.body));
  void app;
});

test('CORE-B4 test run: shadow records compute chained formulas and write nothing formal', async () => {
  const { token, app, base, field } = await setup('coreb4-testrun');
  const price = await field({ code: 'price', name: '単価', type: 'number' });
  const qty = await field({ code: 'qty', name: '数量', type: 'number' });
  const subtotal = await field({ code: 'subtotal', name: '小計', type: 'calculation',
    formula: [F(price.fieldId), F(qty.fieldId), OP('*')] });
  const judge = await field({ code: 'judge', name: '判定', type: 'text',
    formula: [FN('IF', [[F(subtotal.fieldId), N(1000), OP('>=')], [T('要確認')], [T('OK')]])] });
  await publish(token, app.id);

  const tr = base + '/testrun';
  const opened = await expectRequest(201, tr + '/session', { token, method: 'POST', body: {} });
  const coverage = new Map(opened.coverage.fields.map((entry) => [entry.fieldId, entry]));
  assert.equal(coverage.get(subtotal.fieldId).state, 'simulated', JSON.stringify(coverage.get(subtotal.fieldId)));
  assert.ok(coverage.get(subtotal.fieldId).rules.some(({ rule, state }) => rule === 'calculation' && state === 'simulated'));
  assert.equal(coverage.get(judge.fieldId).state, 'simulated', JSON.stringify(coverage.get(judge.fieldId)));

  const shadow = await expectRequest(201, tr + '/records', {
    token, method: 'POST', body: { data: { [price.fieldId]: '250', [qty.fieldId]: '4' } },
  });
  assert.equal(shadow.record.data[subtotal.fieldId], '1000', JSON.stringify(shadow.record));
  assert.equal(shadow.record.data[judge.fieldId], '要確認', JSON.stringify(shadow.record));
  assert.equal(shadow.record.verification.state, 'simulated', JSON.stringify(shadow.record.verification));
  const calcs = new Map((shadow.calculations ?? []).map((entry) => [entry.fieldId, entry.value]));
  assert.equal(calcs.get(subtotal.fieldId), '1000', JSON.stringify(shadow.calculations));
  assert.equal(calcs.get(judge.fieldId), '要確認', JSON.stringify(shadow.calculations));

  const formal = await expectRequest(200, base + '/records', { token });
  assert.equal((formal.items ?? formal).length, 0, 'the test run must not write formal records');
});

test('CORE-B4 test run: a formula depending on a lookup is never computed in the test run', async () => {
  const { token, app, base, field } = await setup('coreb4-lookup-source');
  const key = await field({ code: 'key', name: 'Key', type: 'text', uniqueValue: true });
  const amount = await field({ code: 'amount', name: 'Amount', type: 'number' });
  const sourceAppId = app.id;
  await publish(token, sourceAppId);
  await expectRequest(201, base + '/records', {
    token, method: 'POST', body: { data: { [key.fieldId]: 'K1', [amount.fieldId]: '42' } },
  });

  const app2 = await createApp(token, 'coreb4-lookup-main');
  const base2 = '/apps/' + app2.id;
  const field2 = (body) => expectRequest(201, base2 + '/fields', { token, method: 'POST', body });
  const local = await field2({ code: 'local', name: 'Local', type: 'text' });
  const copy = await field2({ code: 'copy', name: 'Copy', type: 'number' });
  const lookup = await field2({ code: 'lookup', name: 'Lookup', type: 'lookup', lookup: {
    appId: sourceAppId, keyFieldId: key.fieldId, localKeyFieldId: local.fieldId,
    copies: [{ sourceFieldId: amount.fieldId, targetFieldId: copy.fieldId }] } });
  const echo = await field2({ code: 'echo', name: 'Echo', type: 'text', formula: [F(lookup.fieldId)] });
  await publish(token, app2.id);

  const tr = base2 + '/testrun';
  const opened = await expectRequest(201, tr + '/session', { token, method: 'POST', body: {} });
  const coverage = new Map(opened.coverage.fields.map((entry) => [entry.fieldId, entry]));
  assert.equal(coverage.get(echo.fieldId).state, 'unverified', JSON.stringify(coverage.get(echo.fieldId)));
  assert.ok(coverage.get(echo.fieldId).rules.some(({ rule, state }) => rule === 'calculation-external' && state === 'unverified'),
    JSON.stringify(coverage.get(echo.fieldId)));

  const shadow = await expectRequest(201, tr + '/records', {
    token, method: 'POST', body: { data: { [local.fieldId]: 'K1' } },
  });
  assert.equal(shadow.record.verification.state, 'indeterminate', JSON.stringify(shadow.record.verification));
  assert.ok(shadow.record.verification.unverified.some(({ fieldId, rule }) => fieldId === echo.fieldId && rule === 'calculation-external'),
    JSON.stringify(shadow.record.verification));
  assert.equal(shadow.record.data[echo.fieldId], undefined, 'a lookup-dependent formula must not be computed in the test run');
});

test('CORE-B4 per-record evaluation failure: a value-dependent engine error is a record error formally and an unverified calculation in the test run', async () => {
  // LEFT(name, count) only fails for records whose count is negative: the
  // formula is valid, the failure depends on the record's own values.
  // (Division by zero is NOT such a case in this engine: x/0 stores no
  // value and raises nothing, verified against the formal create.)
  const { token, app, base, field } = await setup('coreb4-perrecord');
  const name = await field({ code: 'name', name: '名前', type: 'text' });
  const count = await field({ code: 'count', name: '文字数', type: 'number' });
  const head = await field({ code: 'head', name: '先頭', type: 'text',
    formula: [FN('LEFT', [[F(name.fieldId)], [F(count.fieldId)]])] });
  await publish(token, app.id);

  const ok = await createRecord(token, base, { [name.fieldId]: 'abcdef', [count.fieldId]: '2' });
  assert.equal(ok.data[head.fieldId], 'ab');

  const formal = await request(base + '/records', {
    token, method: 'POST', body: { data: { [name.fieldId]: 'abcdef', [count.fieldId]: '-1' } },
  });
  // The formal create does not store the record. (Pre-existing surface:
  // record-time formula evaluation errors surface as a 500 from the API,
  // unchanged by this batch; the test run is the surface that reports
  // them properly, as the assertions below pin.)
  assert.ok(formal.status >= 400, 'formal create must refuse: ' + JSON.stringify(formal));
  const formalList = await expectRequest(200, base + '/records', { token });
  assert.equal((formalList.items ?? formalList).length, 1, 'only the valid record was stored');

  const tr = base + '/testrun';
  await expectRequest(201, tr + '/session', { token, method: 'POST', body: {} });
  const shadow = await expectRequest(201, tr + '/records', {
    token, method: 'POST', body: { data: { [name.fieldId]: 'abcdef', [count.fieldId]: '-1' } },
  });
  assert.equal(shadow.record.verification.state, 'indeterminate', JSON.stringify(shadow.record.verification));
  assert.ok(shadow.record.verification.unverified.some(({ fieldId, rule }) => fieldId === head.fieldId && rule === 'calculation'),
    JSON.stringify(shadow.record.verification));
  const entry = (shadow.calculations ?? []).find(({ fieldId }) => fieldId === head.fieldId);
  assert.ok(entry && entry.error, 'the calculations list must carry the per-field error: ' + JSON.stringify(shadow.calculations));

  const shadowOk = await expectRequest(201, tr + '/records', {
    token, method: 'POST', body: { data: { [name.fieldId]: 'abcdef', [count.fieldId]: '3' } },
  });
  assert.equal(shadowOk.record.data[head.fieldId], 'abc', JSON.stringify(shadowOk.record));
  assert.equal(shadowOk.record.verification.state, 'simulated', JSON.stringify(shadowOk.record.verification));
});
