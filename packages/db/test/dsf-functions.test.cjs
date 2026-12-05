const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createApp, expectRequest, login, provision } = require('./support.cjs');

const num = (value) => [{ kind: 'number', value: String(value) }];
const text = (value) => [{ kind: 'text', value }];
const ref = (fieldId) => [{ kind: 'field', fieldId }];
const call = (name, ...args) => [{ kind: 'function', name, args }];
const op = (operator, left, right) => [...left, ...right, { kind: 'operator', operator }];
const yes = op('=', num('+01.0'), num(1));
const no = op('!=', num(1), num(1));

async function fixture() {
  const token = await login(await provision());
  const { id } = await createApp(token);
  const base = '/apps/' + id;
  const request = (status, method, path, body) => expectRequest(status, base + path, { method, token, body });
  const add = (type, code, formula, attributes) => request(201, 'POST', '/fields', {
    type, code, name: code, formula, attributes,
  });
  return { request, add };
}

test('DS-F functions and comparisons publish and persist exact scalar snapshots', async () => {
  const { request, add } = await fixture();
  const { fieldId: title } = await add('text', 'title');
  const { fieldId: amount } = await add('number', 'amount');
  const { fieldId: missing } = await add('number', 'missing');
  const { fieldId: dateText } = await add('text', 'date_text');
  const date = call('DATE', num(2026), num(1), num(1));
  const end = call('DATE', num(2026), num(1), num(11));
  const emptyCondition = op('=', ref(missing), num(1));
  const cases = [
    ['if_and', call('IF', call('AND', op('>', ref(amount), num('9007199254740993')), op('<=', ref(amount), num('9007199254740993.1'))), num(7), text('small')), '7'],
    ['if_false', call('IF', no, num(7), text('small')), 'small'],
    ['if_blank', call('IF', emptyCondition, num(7), text('small')), undefined],
    ['if_blank_kind', call('LEN', call('IF', emptyCondition, num(7), text('small'))), undefined],
    ['if_division', call('IF', yes, num(7), op('/', num(1), num(0))), '7'],
    ['ifs', call('IFS', no, num(9), emptyCondition, num(8), yes, num(7), yes, num(6)), '7'],
    ['ifs_blank', call('IFS', emptyCondition, num(8), no, num(9)), undefined],
    ['and', call('AND', yes, no), 'false'],
    ['or', call('OR', no, yes), 'true'],
    ['not', call('NOT', yes), 'false'],
    ['and_blank', call('AND', no, emptyCondition), undefined],
    ['or_blank', call('OR', yes, emptyCondition), undefined],
    ['concat', call('CONCAT', op('&', ref(title), text('・')), num('+001.2300'), yes, ref(missing)), '𠮷野さくら・1.23true'],
    ['concat_limit', call('CONCAT', ...Array.from({ length: 10 }, () => text('a'.repeat(1000)))), 'a'.repeat(10000)],
    ['concat_overflow', call('CONCAT', ...Array.from({ length: 6 }, () => text('𠮷'.repeat(500))), ...Array.from({ length: 5 }, () => text('a'.repeat(1000)))), undefined],
    ['left', call('LEFT', ref(title), num(2)), '𠮷野'],
    ['left_large', call('LEFT', ref(title), num('9'.repeat(199))), '𠮷野さくら'],
    ['right', call('RIGHT', ref(title), num(2)), 'くら'],
    ['right_zero', call('RIGHT', ref(title), num(0)), ''],
    ['mid', call('MID', ref(title), num(2), num(3)), '野さく'],
    ['mid_out', call('MID', ref(title), num(99), num(1)), ''],
    ['len', call('LEN', ref(title)), '5'],
    ['contains_yes', call('CONTAINS', ref(title), text('さく')), 'true', { decimalPlaces: 2 }],
    ['contains_no', call('CONTAINS', ref(title), text('梅')), 'false'],
    ['contains_empty', call('CONTAINS', ref(title), text('')), 'true'],
    ['date', date, '2026-01-01'],
    ['date_leap', call('DATE', num(4), num(2), num(29)), '0004-02-29'],
    ['datedif', call('DATEDIF', date, end), '10'],
    ['datedif_reverse', call('DATEDIF', end, date), '-10'],
    ['datedif_iso', call('DATEDIF', text('2026-01-01T23:59:59-10:00'), text('2026-01-02T00:00:00+10:00')), '1'],
    ['year', call('YEAR', text('2026-12-31T23:59:59-10:00')), '2026'],
    ['month', call('MONTH', text('2026-12-31T23:59:59-10:00')), '12'],
    ['day', call('DAY', text('2026-12-31T23:59:59-10:00')), '31'],
    ['bad_runtime_date', call('YEAR', ref(dateText)), undefined],
    ['today', call('DATEDIF', call('TODAY'), call('TODAY')), '0'],
    ['eq', op('=', yes, yes), 'true'],
    ['neq', op('!=', yes, no), 'true'],
    ['lt', op('<', text('A'), text('a')), 'true'],
    ['lte', op('<=', num(1), num(1)), 'true'],
    ['gt', op('>', ref(amount), num('9007199254740993')), 'true'],
    ['gte', op('>=', num(1), num(2)), 'false'],
    ['cmp_blank', emptyCondition, undefined],
  ];
  const data = { [title]: '𠮷野さくら', [amount]: '9007199254740993.1', [dateText]: 'not a date' };
  const expected = { ...data };
  for (const [code, formula, value, attributes] of cases) {
    const { fieldId } = await add('calculation', code, formula, attributes);
    if (value !== undefined) expected[fieldId] = value;
  }
  await request(201, 'POST', '/publish');
  const record = await request(201, 'POST', '/records', { data });
  const read = await request(200, 'GET', '/records/' + record.id);
  assert.deepEqual(read.data, expected);
});

test('DS-F rejects invalid arguments and comparison types', async () => {
  const { request, add } = await fixture();
  const rejectedSave = await request(400, 'POST', '/fields', {
    type: 'calculation', code: 'empty_sum', name: 'Empty sum', formula: call('SUM'),
  });
  assert.match(JSON.stringify(rejectedSave), /SUM requires at least one argument/);

  const { fieldId } = await add('calculation', 'result', yes);
  const cases = [
    [call('IF', num(1), num(2), num(3)), /IF requires a boolean condition/],
    [call('AND', text('true')), /AND requires boolean arguments/],
    [call('LEFT', text('abc'), num(-1)), /LEFT requires integer counts/],
    [call('DATE', num(2026), num(2), num(30)), /DATE requires a valid calendar date/],
    [call('YEAR', text('非日期文字')), /YEAR requires valid date text/],
    [op('=', num(1), text('1')), /Comparison requires operands of the same kind/],
    [op('<', yes, no), /Boolean comparison requires = or !=/],
    [call('IFS', yes, num(1), no), /IFS requires condition\/value pairs/],
    [call('TODAY', num(1)), /TODAY requires 0 arguments/],
  ];
  for (const [formula, reason] of cases) {
    await request(200, 'PATCH', '/draft/fields/' + fieldId, { formula });
    const blocked = await request(409, 'POST', '/publish');
    assert.match(blocked.problems.find((problem) => problem.dependency === 'formula')?.reason ?? '', reason);
  }
});

test('DS-F evaluates new functions and comparisons in each subtable row', async () => {
  const { randomUUID } = require('node:crypto');
  const { request } = await fixture();
  const title = randomUUID();
  const result = randomUUID();
  const field = await request(201, 'POST', '/fields', {
    type: 'table', name: 'Lines', code: 'lines',
    table: {
      fields: [
        { fieldId: title, type: 'text', name: 'Title', code: 'title' },
        { fieldId: result, type: 'calculation', name: 'Result', code: 'result',
          formula: call('IF', op('>=', call('LEN', ref(title)), num(2)), call('LEFT', ref(title), num(1)), text('short')) },
      ],
      minRows: 0, maxRows: 10, addRows: true, deleteRows: true, reorderRows: true,
    },
  });
  await request(201, 'POST', '/publish');
  const rows = ['𠮷野', '梅'].map((value) => ({ rowId: randomUUID(), data: { [title]: value } }));
  const record = await request(201, 'POST', '/records', {
    data: { [field.fieldId]: JSON.stringify(rows) },
  });
  assert.deepEqual(JSON.parse(record.data[field.fieldId]), [
    { ...rows[0], data: { ...rows[0].data, [result]: '𠮷' } },
    { ...rows[1], data: { ...rows[1].data, [result]: 'short' } },
  ]);
});
