/**
 * Exact decimal display formatting for backend Decimal strings.
 *
 * Aggregate and chart values arrive from the API as decimal strings.
 * Converting them through JS Number silently loses precision (integers
 * above 2^53, high-precision fractions), so this formatter works on the
 * decimal string itself and never touches binary floating point.
 *
 * Display rule, shared by the record-list aggregate band and chart values:
 * thousands separators, at most two fraction digits, trailing fraction
 * zeros trimmed. Rounding at the second fraction digit is half-up
 * (round half away from zero on the magnitude) — the same rounding the
 * backend applies in roundDecimalString (apps/api/src/field-values.ts,
 * default mode 'half-up'), so a displayed aggregate uses the same
 * rounding convention as the values it summarises.
 *
 * null/undefined/empty input renders as the em dash used for missing
 * values; input that is not a plain decimal string is returned unchanged.
 */
export function formatDecimal(value: string | null | undefined): string {
  if (value === null || value === undefined) return '—';
  const text = value.trim();
  if (text === '') return '—';
  const match = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match) return value;
  const negative = match[1] === '-';
  let intDigits = match[2] ?? '';
  let fracDigits = match[3] ?? match[4] ?? '';
  if (match[5] !== undefined) {
    const exponent = Number.parseInt(match[5], 10);
    if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1000) return value;
    if (exponent !== 0) {
      // Expand scientific notation into plain digits, still string-only.
      const digits = intDigits + fracDigits;
      const point = intDigits.length + exponent;
      if (point <= 0) {
        intDigits = '0';
        fracDigits = '0'.repeat(-point) + digits;
      } else if (point >= digits.length) {
        intDigits = digits + '0'.repeat(point - digits.length);
        fracDigits = '';
      } else {
        intDigits = digits.slice(0, point);
        fracDigits = digits.slice(point);
      }
    }
  }
  intDigits = intDigits.replace(/^0+(?=\d)/, '');
  if (intDigits === '') intDigits = '0';
  // Round to two fraction digits, half-up: the dropped remainder is at
  // least half of the last kept unit exactly when its first dropped digit
  // is 5-9 (a leading 5 means "half or more", and half rounds up).
  let kept = (fracDigits + '00').slice(0, 2);
  if (fracDigits.length > 2 && fracDigits[2] >= '5') {
    // Increment intDigits+kept as one integer string, with carry.
    const combined = (intDigits + kept).split('');
    let i = combined.length - 1;
    while (i >= 0 && combined[i] === '9') { combined[i] = '0'; i -= 1; }
    if (i < 0) combined.unshift('1');
    else combined[i] = String.fromCharCode(combined[i].charCodeAt(0) + 1);
    const joined = combined.join('');
    intDigits = joined.slice(0, -2) || '0';
    kept = joined.slice(-2);
  }
  const fraction = kept.replace(/0+$/, '');
  const isZero = intDigits === '0' && fraction === '';
  const grouped = intDigits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (negative && !isZero ? '-' : '') + grouped + (fraction ? '.' + fraction : '');
}
