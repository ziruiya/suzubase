const assert = require('node:assert/strict');
const { test } = require('node:test');
// M-05 T01/T02: the designer canvas tells its own autosave echoes apart from
// external changes by comparing layout signatures. Layouts round-tripped
// through the API come back from Postgres jsonb with object keys in storage
// order, so the signature must be key-order independent (T01) while staying
// sensitive to array order, which carries business meaning (T02).
const { stableSignature } = require('../../../apps/web/src/layout-signature.ts');

const layoutA = [
  { id: 'row-1', cells: [{ fieldId: 'f-amount', width: 6 }, { fieldId: 'f-title', width: 6 }] },
  { id: 'row-2', cells: [{ fieldId: 'f-notes', width: 12 }] },
];
// The same layout as jsonb would return it: every object's keys reordered.
const layoutAReordered = [
  { cells: [{ width: 6, fieldId: 'f-amount' }, { width: 6, fieldId: 'f-title' }], id: 'row-1' },
  { cells: [{ width: 12, fieldId: 'f-notes' }], id: 'row-2' },
];

test('T01: key order differences do not change the signature', () => {
  assert.equal(stableSignature(layoutA), stableSignature(layoutAReordered));
  // A full JSON round-trip through a key-sorting store keeps the signature.
  const roundTripped = JSON.parse(JSON.stringify(layoutAReordered));
  assert.equal(stableSignature(layoutA), stableSignature(roundTripped));
  assert.equal(stableSignature({ a: 1, b: { c: 2, d: 3 } }), stableSignature({ b: { d: 3, c: 2 }, a: 1 }));
});

test('T02: array order and values still change the signature', () => {
  const rowsSwapped = [layoutA[1], layoutA[0]];
  assert.notEqual(stableSignature(layoutA), stableSignature(rowsSwapped));
  const cellsSwapped = [
    { id: 'row-1', cells: [{ fieldId: 'f-title', width: 6 }, { fieldId: 'f-amount', width: 6 }] },
    layoutA[1],
  ];
  assert.notEqual(stableSignature(layoutA), stableSignature(cellsSwapped));
  const widthChanged = [
    { id: 'row-1', cells: [{ fieldId: 'f-amount', width: 4 }, { fieldId: 'f-title', width: 6 }] },
    layoutA[1],
  ];
  assert.notEqual(stableSignature(layoutA), stableSignature(widthChanged));
  assert.notEqual(stableSignature(layoutA), stableSignature(null));
  assert.equal(stableSignature('x'), stableSignature('x'));
});
