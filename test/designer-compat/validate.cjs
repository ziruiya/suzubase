'use strict';
// DS-0 存量兼容样本校验：冻结样本必须能被新设计器无损装载。
// 检查：布局单元格引用完整、宽度合法、行宽不超 12、分组引用合法、公式令牌合法。
const fs = require('node:fs');
const path = require('node:path');
const dir = path.join(__dirname, 'samples');
const WIDTHS = new Set([3, 4, 6, 8, 9, 12]);
const FUNCTIONS = new Set(['SUM', 'MIN', 'MAX', 'AVERAGE', 'COUNT', 'ROUND', 'ROUNDUP', 'ROUNDDOWN', 'ABS']);
let failures = 0;
function checkFormula(tokens, fieldIds, where) {
  for (const t of tokens || []) {
    if (t.kind === 'field' && !fieldIds.has(t.fieldId)) { console.error(`FAIL ${where}: formula references unknown field ${t.fieldId}`); failures++; }
    if (t.kind === 'function') {
      if (!FUNCTIONS.has(t.name)) { console.error(`FAIL ${where}: unknown function ${t.name}`); failures++; }
      for (const arg of t.args || []) checkFormula(arg, fieldIds, where);
    }
  }
}
for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
  const sample = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  const fields = sample.fields || [];
  const fieldIds = new Set(fields.map((f) => f.fieldId));
  const byId = new Map(fields.map((f) => [f.fieldId, f]));
  const where = `${file} (${sample.appName})`;
  if (!fields.length) { console.error(`FAIL ${where}: no fields`); failures++; continue; }
  const inLayout = new Set();
  for (const row of sample.formLayout || []) {
    let sum = 0;
    if (row.groupFieldId) {
      const g = byId.get(row.groupFieldId);
      if (!g || g.layoutElement?.kind !== 'group') { console.error(`FAIL ${where}: groupFieldId ${row.groupFieldId} is not a group field`); failures++; }
    }
    for (const cell of row.cells || []) {
      if (!fieldIds.has(cell.fieldId)) { console.error(`FAIL ${where}: layout cell references unknown field ${cell.fieldId}`); failures++; }
      if (!WIDTHS.has(cell.width)) { console.error(`FAIL ${where}: illegal width ${cell.width}`); failures++; }
      sum += cell.width; inLayout.add(cell.fieldId);
    }
    if (sum > 12) { console.error(`FAIL ${where}: row ${row.id} width sum ${sum} > 12`); failures++; }
  }
  for (const f of fields) {
    checkFormula(f.formula, fieldIds, where);
    for (const tf of f.table?.fields || []) checkFormula(tf.formula, new Set((f.table.fields || []).map((x) => x.fieldId)), where + ' table');
  }
  const groupIds = new Set((sample.formLayout || []).map((r) => r.groupFieldId).filter(Boolean));
  const uncovered = fields.filter((f) => !inLayout.has(f.fieldId) && !groupIds.has(f.fieldId));
  console.log(`OK ${where}: fields=${fields.length} rows=${(sample.formLayout || []).length} inLayout=${inLayout.size} appendedByCompleteLayout=${uncovered.length}`);
}
if (failures) { console.error(`DS-0 validation FAILED: ${failures} problem(s)`); process.exit(1); }
console.log('DS-0 validation PASSED');
