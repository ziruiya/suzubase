/* WCAG contrast ratios for Contract C token pairs (D-18-R2 measurement). */
function lum(hex) {
  const c = hex.replace('#', '');
  const rgb = [0, 2, 4].map((i) => parseInt(c.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}
function ratio(fg, bg) {
  const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
}
const pairs = [
  // [label, fg, bg, requirement, contract §2.3 published value or null]
  ['text-primary / surface', '#222522', '#FFFDF9', 4.5, 15.25],
  ['text-secondary / surface', '#60645D', '#FFFDF9', 4.5, 5.94],
  ['text-secondary / background', '#60645D', '#F4F3EE', 4.5, 5.43],
  ['control-border / surface (boundary)', '#777B72', '#FFFDF9', 3.0, 4.25],
  ['control-border / background (boundary)', '#777B72', '#F4F3EE', 3.0, 3.89],
  ['white / brand-primary (primary btn)', '#FFFFFF', '#222522', 4.5, 15.49],
  ['brand-primary / brand-yellow', '#222522', '#EFCA42', 4.5, 9.73],
  ['success text / bg', '#286744', '#E0EBDD', 4.5, 5.49],
  ['info text / bg', '#315C85', '#DCE7F7', 4.5, 5.61],
  ['warning text / bg', '#805400', '#FFF2D6', 4.5, 5.94],
  ['danger text / bg', '#B42318', '#FCE8E5', 4.5, 5.58],
  ['focus-ring / surface (boundary)', '#315C85', '#FFFDF9', 3.0, null],
  ['focus-ring / background (boundary)', '#315C85', '#F4F3EE', 3.0, null],
  ['white / danger (danger btn)', '#FFFFFF', '#B42318', 4.5, null],
  ['text-primary / selection-subtle', '#222522', '#FCF1C2', 4.5, null],
  ['text-primary / surface-muted (hover)', '#222522', '#F0EFE9', 4.5, null],
  ['text-primary / table-header', '#222522', '#E6E6DD', 4.5, null],
  ['text-secondary / table-header', '#60645D', '#E6E6DD', 4.5, null],
  ['text-primary / module-blue', '#222522', '#DCE7F7', 4.5, null],
  ['text-primary / module-green', '#222522', '#E0EBDD', 4.5, null],
  ['text-primary / module-purple', '#222522', '#E7E0F1', 4.5, null],
  ['text-primary / module-clay', '#222522', '#F0DCD2', 4.5, null],
  ['disabled-text / disabled-bg (info only)', '#777B72', '#EAEAE4', 0, null],
  ['brand-yellow / surface (marker only, not text)', '#EFCA42', '#FFFDF9', 0, null],
];
let fails = 0;
for (const [label, fg, bg, req, published] of pairs) {
  const r = ratio(fg, bg);
  const ok = req === 0 || r >= req;
  if (!ok) fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}: ${r.toFixed(2)}:1 (req ${req || 'n/a'}${published ? `, contract published ${published}` : ''})`);
}
console.log(fails ? `${fails} FAILURES` : 'ALL PASS');
process.exit(fails ? 1 : 0);
