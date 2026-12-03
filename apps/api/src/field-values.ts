import { defaultNowSentinel, FieldAttributes, FieldDefinition, FieldOption, FieldType, isRecordInput, multiOptionFieldTypes, optionFieldTypes, RecordData } from '@suzubase/shared-types';
import Decimal from 'decimal.js';
import { z } from 'zod';
import { sanitizeRichText } from './rich-text';
import { identifier } from './validation';

const localDate = z.iso.date();
const localTime = z.iso.time({ precision: 0 });
const offsetDateTime = z.iso.datetime({ offset: true });

/** R7-D: the record-write validators, reused by the creation wizard's type
 * inference so an inferred type always passes the import pipeline. */
export function isDateValue(value: string): boolean {
  return localDate.safeParse(value).success;
}
export function isDateTimeValue(value: string): boolean {
  return offsetDateTime.safeParse(value).success;
}
const email = z.email();

/** The single length rule for field attributes (R1-00, GPT P1-03): Unicode code points, used by the publish gate, default validation and record writes alike. */
export function codePointLength(value: string): number {
  return [...value].length;
}

export function normalizeDecimal(value: string): string | undefined {
  if (value.length > 200) return undefined;
  const parts = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(value);
  if (!parts || parts[0] !== value) return undefined;
  const [, sign, integer, fraction = ''] = parts;
  const whole = integer.replace(/^0+(?=\d)/, '');
  const partial = fraction.replace(/0+$/, '');
  const prefix = sign === '-' && (whole !== '0' || partial) ? '-' : '';
  return partial ? `${prefix}${whole}.${partial}` : `${prefix}${whole}`;
}

const roundingArithmetic = Decimal.clone({ precision: 220, minE: -220, maxE: 220 });
const roundingModes = {
  'half-up': Decimal.ROUND_HALF_UP,
  floor: Decimal.ROUND_FLOOR,
  ceil: Decimal.ROUND_CEIL,
} as const;

/**
 * R7-B (Q8): rounds a canonical decimal string to `places` fractional digits
 * with the field's rounding mode (四捨五入 half-up / 切り捨て floor toward
 * -infinity / 切り上げ ceil toward +infinity). Applied at write time so the
 * stored value, the display and every aggregation share one rounding.
 */
export function roundDecimalString(value: string, places: number, mode: FieldAttributes['roundingMode'] = 'half-up'): string | undefined {
  const rounded = new roundingArithmetic(value).toDecimalPlaces(places, roundingModes[mode ?? 'half-up']);
  // B-CODE-01 (GPT R1): toString() switches to scientific notation at large
  // exponents, which the canonical form rejects -- formatting must go
  // through toFixed(places), and a value that still cannot be represented
  // canonically is an explicit failure (undefined), never a silent
  // fall-back to the unrounded input.
  return normalizeDecimal(rounded.toFixed(places));
}

/** Compares two canonical decimal strings (normalizeDecimal output). */
export function compareDecimals(a: string, b: string): number {
  const parse = (value: string) => {
    const negative = value.startsWith('-');
    const [integer, fraction = ''] = (negative ? value.slice(1) : value).split('.');
    return { negative, integer, fraction };
  };
  const left = parse(a); const right = parse(b);
  if (left.negative !== right.negative) return left.negative ? -1 : 1;
  const magnitude = (() => {
    if (left.integer.length !== right.integer.length) return left.integer.length < right.integer.length ? -1 : 1;
    if (left.integer !== right.integer) return left.integer < right.integer ? -1 : 1;
    const width = Math.max(left.fraction.length, right.fraction.length);
    const lf = left.fraction.padEnd(width, '0'); const rf = right.fraction.padEnd(width, '0');
    return lf === rf ? 0 : lf < rf ? -1 : 1;
  })();
  return left.negative ? -magnitude : magnitude;
}

function zonedParts(instant: Date, timeZone: string) {
  const formatted = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(instant);
  const byType = new Map(formatted.map((part) => [part.type, part.value]));
  const pad = (value: string | undefined) => (value ?? '00').padStart(2, '0');
  return {
    date: `${byType.get('year')}-${pad(byType.get('month'))}-${pad(byType.get('day'))}`,
    time: `${pad(byType.get('hour'))}:${pad(byType.get('minute'))}:${pad(byType.get('second'))}`,
  };
}

/**
 * R1-00: resolves a field's configured default to a raw input value in storage
 * format (pre-normalization; callers run normalizeData afterwards). Returns
 * undefined when the field has no usable default.
 */
export function resolveDefaultValue(field: FieldDefinition, timeZone: string, now: Date): string | undefined {
  const value = field.attributes?.defaultValue;
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) return multiOptionFieldTypes.has(field.type) ? JSON.stringify(value) : undefined;
  if (value === defaultNowSentinel) {
    if (field.type === 'date') return zonedParts(now, timeZone).date;
    if (field.type === 'time') return zonedParts(now, timeZone).time;
    if (field.type === 'datetime') return now.toISOString();
    return undefined;
  }
  return value;
}

/**
 * R1-00 single defaults entry point: fills defaults for fields absent from
 * `data`. Used by the one record-creation funnel (persistCreate), so REST,
 * CSV import and automation creates all share identical semantics. An
 * explicitly supplied value (including an empty string) is never overridden.
 */
export function applyFieldDefaults(fields: FieldDefinition[], data: RecordData, timeZone: string, now = new Date()): void {
  for (const field of fields) {
    if (!isRecordInput(field.type) || field.formula || field.type === 'table') continue;
    if (Object.hasOwn(data, field.fieldId)) continue;
    const resolved = resolveDefaultValue(field, timeZone, now);
    if (resolved !== undefined) data[field.fieldId] = resolved;
  }
}

export function normalizeValue(type: FieldType, value: string, options: FieldOption[], attributes?: FieldAttributes) {
  if (/[\x00\p{Surrogate}]/u.test(value)) return undefined;
  if (type === 'richText') return sanitizeRichText(value);
  if (type !== 'multiline' && /[\r\n\u2028\u2029]/u.test(value)) return undefined;
  if (type === 'text' || type === 'multiline') return value;
  if (type === 'number') {
    const normalized = normalizeDecimal(value);
    if (normalized === undefined || attributes?.decimalPlaces === undefined) return normalized;
    return roundDecimalString(normalized, attributes.decimalPlaces, attributes.roundingMode);
  }
  const active = new Set(options.filter(({ disabled }) => !disabled).map(({ value }) => value));
  if (multiOptionFieldTypes.has(type)) {
    try {
      const values: unknown = JSON.parse(value);
      if (!Array.isArray(values) || !values.every((item) => typeof item === 'string' && active.has(item))) return undefined;
      return JSON.stringify(options.filter((option) => values.includes(option.value)).map((option) => option.value));
    } catch {
      return undefined;
    }
  }
  if (optionFieldTypes.has(type)) return active.has(value) ? value : undefined;
  switch (type) {
    case 'autoNumber': return /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : undefined;
    case 'date': return localDate.safeParse(value).success ? value : undefined;
    case 'time': {
      const seconds = value.length === 5 ? value + ':00' : value;
      return localTime.safeParse(seconds).success ? seconds : undefined;
    }
    case 'datetime': {
      if (!offsetDateTime.safeParse(value).success) return undefined;
      const timestamp = new Date(value);
      return Number.isFinite(+timestamp) ? timestamp.toISOString() : undefined;
    }
    case 'url':
      try {
        const url = new URL(value);
        return /^https?:\/\//i.test(value) && !url.username && !url.password ? url.href : undefined;
      } catch {
        return undefined;
      }
    case 'phone': return /^\+?[0-9０-９()（）\-－\s]+$/u.test(value) && /[0-9０-９]/u.test(value) ? value : undefined;
    case 'email': return email.safeParse(value).success ? value : undefined;
    case 'user':
    case 'organization':
    case 'group': {
      const id = value.toLowerCase();
      const candidates = attributes?.selectorCandidates;
      return identifier.safeParse(id).success && (!candidates || candidates.includes(id)) ? id : undefined;
    }
  }
}
