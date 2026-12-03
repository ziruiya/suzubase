import type { FieldAttributes, FieldOption, FieldType } from './fields';

export type CustomizationV1FieldSupport = 'SUPPORTED' | 'UNSUPPORTED_IN_CUSTOMIZATION_V1' | 'READ_ONLY';

export const customizationV1FieldSupport: Record<FieldType, CustomizationV1FieldSupport> = {
  text: 'SUPPORTED',
  multiline: 'SUPPORTED',
  number: 'SUPPORTED',
  radio: 'SUPPORTED',
  checkbox: 'SUPPORTED',
  select: 'SUPPORTED',
  multiselect: 'SUPPORTED',
  date: 'SUPPORTED',
  time: 'SUPPORTED',
  datetime: 'SUPPORTED',
  url: 'SUPPORTED',
  phone: 'SUPPORTED',
  email: 'SUPPORTED',
  autoNumber: 'READ_ONLY',
  attachment: 'UNSUPPORTED_IN_CUSTOMIZATION_V1',
  user: 'SUPPORTED',
  organization: 'SUPPORTED',
  group: 'SUPPORTED',
  richText: 'UNSUPPORTED_IN_CUSTOMIZATION_V1',
  calculation: 'READ_ONLY',
  lookup: 'UNSUPPORTED_IN_CUSTOMIZATION_V1',
  table: 'UNSUPPORTED_IN_CUSTOMIZATION_V1',
  related: 'UNSUPPORTED_IN_CUSTOMIZATION_V1',
  layout: 'UNSUPPORTED_IN_CUSTOMIZATION_V1',
};

export type CustomizationFieldDescriptor = {
  type: FieldType;
  required: boolean;
  attributes?: FieldAttributes | null;
  options?: FieldOption[];
};

export type CustomizationFieldValueResult =
  | { ok: true; value: string }
  | { ok: false; reason: string };

function validDate(value: string) {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!parts) return false;
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1]!;
}

function validTime(value: string) {
  const parts = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  return !!parts && Number(parts[1]) <= 23 && Number(parts[2]) <= 59
    && (parts[3] === undefined || Number(parts[3]) <= 59);
}

function invalid(reason = 'INVALID_FIELD_VALUE'): CustomizationFieldValueResult {
  return { ok: false, reason };
}

export function normalizeCustomizationFieldValue(
  field: CustomizationFieldDescriptor,
  input: unknown,
): CustomizationFieldValueResult {
  const support = customizationV1FieldSupport[field.type];
  if (support === 'UNSUPPORTED_IN_CUSTOMIZATION_V1') return invalid('UNSUPPORTED_IN_CUSTOMIZATION_V1');
  if (support === 'READ_ONLY') return invalid('FIELD_NOT_EDITABLE');
  if (input === null) return field.required ? invalid('REQUIRED_FIELD') : { ok: true, value: '' };

  if (field.type === 'number') {
    if (typeof input !== 'string' && typeof input !== 'number') return invalid();
    const raw = String(input);
    if (typeof input === 'number' && !Number.isFinite(input)) return invalid();
    const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(raw);
    if (!match || raw.length > 200) return invalid();
    const fraction = (match[3] ?? '').replace(/0+$/, '');
    const places = field.attributes?.decimalPlaces;
    if (places !== undefined && fraction.length > places) return invalid('DECIMAL_PLACES_EXCEEDED');
    const integer = match[2]!.replace(/^0+(?=\d)/, '');
    const sign = match[1] === '-' && (integer !== '0' || fraction) ? '-' : '';
    return { ok: true, value: sign + integer + (fraction ? `.${fraction}` : '') };
  }

  if (field.type === 'date') {
    return typeof input === 'string' && validDate(input) ? { ok: true, value: input } : invalid();
  }

  if (field.type === 'time') {
    if (typeof input !== 'string' || !validTime(input)) return invalid();
    return { ok: true, value: input.length === 5 ? `${input}:00` : input };
  }

  if (field.type === 'datetime') {
    if (typeof input !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(input)) return invalid();
    if (!validDate(input.slice(0, 10)) || !validTime(input.slice(11, 19))) return invalid();
    const timestamp = new Date(input);
    return Number.isFinite(timestamp.getTime()) ? { ok: true, value: timestamp.toISOString() } : invalid();
  }

  if (field.type === 'checkbox' || field.type === 'multiselect') {
    if (!Array.isArray(input) || !input.every((entry) => typeof entry === 'string')) return invalid();
    const selected = new Set(input);
    const options = field.options ?? [];
    if (selected.size !== input.length || input.some((value) => !options.some((option) => option.value === value && !option.disabled))) return invalid();
    if (field.required && selected.size === 0) return invalid('REQUIRED_FIELD');
    return { ok: true, value: JSON.stringify(options.filter(({ value }) => selected.has(value)).map(({ value }) => value)) };
  }

  if (typeof input !== 'string') return invalid();
  if ((field.type === 'radio' || field.type === 'select')
    && !(field.options ?? []).some((option) => option.value === input && !option.disabled)) return invalid();
  if (field.required && input === '') return invalid('REQUIRED_FIELD');
  return { ok: true, value: input };
}
