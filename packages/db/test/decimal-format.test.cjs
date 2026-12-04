const assert = require('node:assert/strict');
const { test } = require('node:test');
// LOC-CODE-01: the shared display formatter behind formatAggregate (record
// list aggregate band) and fmt (chart values). It must format the backend
// Decimal string exactly, never via JS Number.
const { formatDecimal } = require('../../../apps/web/src/decimal-format.ts');

test('large integers keep every digit (no 2^53 precision loss)', () => {
  assert.equal(formatDecimal('9007199254740993'), '9,007,199,254,740,993');
  assert.equal(formatDecimal('12345678901234567890'), '12,345,678,901,234,567,890');
  assert.equal(formatDecimal('-9007199254740993'), '-9,007,199,254,740,993');
  assert.equal(formatDecimal('4000001'), '4,000,001');
  assert.equal(formatDecimal('82610000'), '82,610,000');
});

test('high-precision fractions round on the decimal string', () => {
  assert.equal(formatDecimal('12345678901234567890.125'), '12,345,678,901,234,567,890.13');
  assert.equal(formatDecimal('0.123456789012345678901234567890'), '0.12');
  assert.equal(formatDecimal('3010.2777777777777778'), '3,010.28');
  // Rounding carry propagates across the whole integer part.
  assert.equal(formatDecimal('9999999999999999999.995'), '10,000,000,000,000,000,000');
  assert.equal(formatDecimal('9.995'), '10');
});

test('rounding is half-up at the second fraction digit', () => {
  // Third fraction digit exactly 5 rounds up (Number-based formatting of
  // 1.005 famously yields 1.00 instead); below 5 rounds down, above 5 up.
  assert.equal(formatDecimal('1.005'), '1.01');
  assert.equal(formatDecimal('1.004'), '1');
  assert.equal(formatDecimal('1.006'), '1.01');
  assert.equal(formatDecimal('1.0050'), '1.01');
  assert.equal(formatDecimal('1.0049'), '1');
  assert.equal(formatDecimal('2.345'), '2.35');
  assert.equal(formatDecimal('2.335'), '2.34');
  assert.equal(formatDecimal('0.125'), '0.13');
  // Half-up is away from zero on the magnitude, matching Decimal
  // ROUND_HALF_UP used by the backend (field-values.ts roundDecimalString).
  assert.equal(formatDecimal('-1.005'), '-1.01');
  assert.equal(formatDecimal('-2.345'), '-2.35');
});

test('negative, zero, and plain values', () => {
  assert.equal(formatDecimal('-1234.5'), '-1,234.5');
  assert.equal(formatDecimal('0'), '0');
  assert.equal(formatDecimal('0.00'), '0');
  assert.equal(formatDecimal('-0'), '0');
  assert.equal(formatDecimal('-0.001'), '0');
  assert.equal(formatDecimal('-0.005'), '-0.01');
  assert.equal(formatDecimal('100'), '100');
  assert.equal(formatDecimal('1000'), '1,000');
});

test('fraction display trims trailing zeros, keeps significant digits', () => {
  assert.equal(formatDecimal('1234.50'), '1,234.5');
  assert.equal(formatDecimal('1234.05'), '1,234.05');
  assert.equal(formatDecimal('1234.00'), '1,234');
  assert.equal(formatDecimal('4130500.5'), '4,130,500.5');
  assert.equal(formatDecimal('1333333.67'), '1,333,333.67');
});

test('missing and non-decimal input', () => {
  assert.equal(formatDecimal(null), '—');
  assert.equal(formatDecimal(undefined), '—');
  assert.equal(formatDecimal(''), '—');
  // Not plain decimal strings: returned unchanged, as before.
  assert.equal(formatDecimal('abc'), 'abc');
  assert.equal(formatDecimal('Infinity'), 'Infinity');
  assert.equal(formatDecimal('1,234'), '1,234');
});

test('scientific notation expands exactly', () => {
  assert.equal(formatDecimal('1.5e3'), '1,500');
  assert.equal(formatDecimal('1.234e-2'), '0.01');
});
