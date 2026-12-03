const assert = require('node:assert/strict');
const { test } = require('node:test');
const { customizationV1FieldSupport, normalizeCustomizationFieldValue } = require('@suzubase/shared-types');

const option = { value: 'ready', label: 'Ready', disabled: false };
const samples = {
  text: ['value', 12],
  multiline: ['line 1\nline 2', 12],
  number: [12.5, ''],
  radio: ['ready', 'missing'],
  checkbox: [['ready'], 'ready'],
  select: ['ready', 'missing'],
  multiselect: [['ready'], 'ready'],
  date: ['2026-02-28', '2026-02-30'],
  time: ['09:30', '25:00'],
  datetime: ['2026-02-28T09:30:00+09:00', '2026-02-28T09:30:00'],
  url: ['https://example.test', 12],
  phone: ['+81-3-1234-5678', 12],
  email: ['member@example.test', 12],
  autoNumber: ['A-001', 12],
  attachment: [['file-id'], 'file-id'],
  user: ['00000000-0000-4000-8000-000000000001', 12],
  organization: ['00000000-0000-4000-8000-000000000002', 12],
  group: ['00000000-0000-4000-8000-000000000003', 12],
  richText: ['<p>Text</p>', 12],
  calculation: ['12', 12],
  lookup: ['key', 12],
  table: ['[]', 12],
  related: ['', 12],
  layout: ['', 12],
};

test('customization v1 field matrix accepts only typed, normalized scalar assignments', () => {
  assert.deepEqual(Object.keys(samples).sort(), Object.keys(customizationV1FieldSupport).sort());
  for (const [type, [valid, invalid]] of Object.entries(samples)) {
    const field = {
      type,
      required: false,
      attributes: type === 'number' ? { decimalPlaces: 2 } : undefined,
      options: ['radio', 'checkbox', 'select', 'multiselect'].includes(type) ? [option] : [],
    };
    const accepted = normalizeCustomizationFieldValue(field, valid);
    if (customizationV1FieldSupport[type] === 'SUPPORTED') {
      assert.equal(accepted.ok, true, `${type} valid value`);
      assert.equal(typeof accepted.value, 'string', `${type} normalized to form storage`);
    } else {
      assert.equal(accepted.ok, false, `${type} must not be writable in v1`);
      assert.equal(accepted.reason, customizationV1FieldSupport[type] === 'READ_ONLY'
        ? 'FIELD_NOT_EDITABLE' : 'UNSUPPORTED_IN_CUSTOMIZATION_V1');
    }

    const rejected = normalizeCustomizationFieldValue(field, invalid);
    assert.equal(rejected.ok, false, `${type} wrong/unsupported value`);
  }
});

test('customization v1 clears only optional fields and validates decimal and temporal shapes', () => {
  const optional = { type: 'text', required: false };
  assert.deepEqual(normalizeCustomizationFieldValue(optional, null), { ok: true, value: '' });
  assert.equal(normalizeCustomizationFieldValue({ ...optional, required: true }, null).reason, 'REQUIRED_FIELD');
  assert.deepEqual(normalizeCustomizationFieldValue({ type: 'number', required: false, attributes: { decimalPlaces: 2 } }, '001.2300'),
    { ok: true, value: '1.23' });
  assert.equal(normalizeCustomizationFieldValue({ type: 'number', required: false, attributes: { decimalPlaces: 2 } }, '1.234').reason,
    'DECIMAL_PLACES_EXCEEDED');
  assert.deepEqual(normalizeCustomizationFieldValue({ type: 'time', required: false }, '09:30'),
    { ok: true, value: '09:30:00' });
  assert.deepEqual(normalizeCustomizationFieldValue({ type: 'datetime', required: false }, '2026-02-28T09:30:00+09:00'),
    { ok: true, value: '2026-02-28T00:30:00.000Z' });
});
