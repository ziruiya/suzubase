#!/usr/bin/env node
// Perfection E1 (U-13b): new pages must build controls from the
// design system (apps/web/src/design-system) -- one-off control
// styling is banned. This lint flags raw form controls carrying
// inline visual styling (border/background/color/padding/font) in
// feature code, which is the fingerprint of a hand-rolled control.
//
// Enforcement model: files that already contain such patterns are
// grandfathered at their CURRENT count (baseline below, generated
// 2026-12-30); a grandfathered file may only shrink its count, and
// any NEW file must be at zero. Convergence (buttons -> inputs ->
// dropdowns -> dialogs -> menus) burns the baseline down batch by
// batch; regenerate counts with --report when a batch lands.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const srcRoot = fileURLToPath(new URL('../src', import.meta.url));
const BASELINE_FILE = fileURLToPath(new URL('./controls-baseline.json', import.meta.url));

const CONTROL_TAG = /<(button|input|select|textarea)\b[^>]*>/gs;
const INLINE_VISUAL = /style=\{\{[^}]*\b(border|background|color|padding|fontSize|fontWeight|borderRadius)\b/s;

function collect(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'design-system') continue; // the system itself
      collect(path, out);
    } else if (/\.tsx$/.test(entry.name)) out.push(path);
  }
  return out;
}

const counts = {};
for (const file of collect(srcRoot)) {
  const text = readFileSync(file, 'utf8');
  let n = 0;
  for (const match of text.matchAll(CONTROL_TAG)) if (INLINE_VISUAL.test(match[0])) n++;
  if (n) counts[relative(srcRoot, file)] = n;
}

if (process.argv.includes('--report')) {
  console.log(JSON.stringify(counts, null, 2));
  process.exit(0);
}

let baseline = {};
try { baseline = JSON.parse(readFileSync(BASELINE_FILE, 'utf8')); } catch { /* first run */ }
const failures = [];
for (const [file, n] of Object.entries(counts)) {
  const allowed = baseline[file] ?? 0;
  if (n > allowed) failures.push(`${file}: ${n} one-off styled control(s), baseline allows ${allowed}`);
}
if (failures.length) {
  console.error('E1 design-system lint failed -- new one-off control styles are banned; use design-system components:');
  for (const line of failures) console.error('  ' + line);
  process.exit(1);
}
console.log(`E1 design-system lint ok (${Object.keys(counts).length} grandfathered files, counts at or below baseline).`);
