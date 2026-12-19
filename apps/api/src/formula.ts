import { BadRequestException } from '@nestjs/common';
import Decimal from 'decimal.js';
import { formulaComparisonOperators, formulaFunctions, formulaOperators, type FieldAttributes, type FieldType, type Formula, type FormulaToken, type RecordData, type TableConfiguration, type TableRow } from '@suzubase/shared-types';
import { z } from 'zod';
import { codePointLength, isDateTimeValue, isDateValue, normalizeDecimal, normalizeValue, roundDecimalString } from './field-values';
import { identifier } from './validation';

const arithmetic = Decimal.clone({ precision: 220, minE: -220, maxE: 220 });
// Negative rounding digits can temporarily shift a value another 100 places.
const roundingArithmetic = arithmetic.clone({ minE: -320, maxE: 320 });
type Definition = { fieldId: string; type: FieldType; formula: Formula | null; attributes?: FieldAttributes | null; table?: TableConfiguration | null };
type Operand =
  | { kind: 'number' | 'text'; value: string | null }
  | { kind: 'boolean'; value: 'true' | 'false' | null };
type FunctionName = Extract<FormulaToken, { kind: 'function' }>['name'];
type Comparison = (typeof formulaComparisonOperators)[number];
type Operator = (typeof formulaOperators)[number];

const operations = { '+': 'plus', '-': 'minus', '*': 'times', '/': 'dividedBy' } as const;
const maxTextLength = 10_000;

function isComparison(operator: Operator): operator is Comparison {
  return (formulaComparisonOperators as readonly Operator[]).includes(operator);
}

const scalarToken = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('field'), fieldId: identifier }),
  z.strictObject({ kind: z.literal('number'), value: z.string().refine((value) => normalizeDecimal(value) !== undefined) }),
  z.strictObject({ kind: z.literal('text'), value: z.string().max(1000).refine((value) => !/[\x00\p{Surrogate}]/u.test(value)) }),
  z.strictObject({ kind: z.literal('operator'), operator: z.enum(formulaOperators) }),
]);
function expressionInput(depth: number): z.ZodType<Formula> {
  return z.array(depth === 0 ? scalarToken : z.union([scalarToken, z.strictObject({
    kind: z.literal('function'), name: z.enum(formulaFunctions),
    args: z.array(expressionInput(depth - 1)).min(0).max(64),
  }).superRefine((token, ctx) => {
    // Preserve early rejection of zero-argument calls such as SUM().
    if (token.args.length) return;
    try {
      callFunction(token, [], true);
    } catch (error) {
      ctx.addIssue({ code: 'custom', path: ['args'], message: (error as Error).message });
    }
  })])).min(1).max(64);
}

export const formulaInput = expressionInput(8);

export function mapFormulaReferences(formula: Formula, map: (id: string) => string): Formula {
  return formula.map((token) => {
    if (token.kind === 'field') return { ...token, fieldId: map(token.fieldId) };
    if (token.kind === 'function') return { ...token, args: token.args.map((arg) => mapFormulaReferences(arg, map)) };
    return token;
  });
}

const rounding = {
  ROUND: Decimal.ROUND_HALF_UP,
  ROUNDUP: Decimal.ROUND_UP,
  ROUNDDOWN: Decimal.ROUND_DOWN,
} as const;

function callFunction(token: Extract<FormulaToken, { kind: 'function' }>, args: Operand[], validating: boolean, now = new Date()): Operand {
  const { name } = token;
  if (!formulaFunctions.includes(name)) throw new Error('Unknown formula function ' + name);
  switch (name) {
    case 'IF':
    case 'IFS':
    case 'AND':
    case 'OR':
    case 'NOT':
      return callLogic(name, args);
    case 'CONCAT':
    case 'LEFT':
    case 'RIGHT':
    case 'MID':
    case 'LEN':
    case 'CONTAINS':
      return callText(name, args, validating);
    case 'TODAY':
    case 'DATE':
    case 'YEAR':
    case 'MONTH':
    case 'DAY':
    case 'DATEDIF':
      return callDate(name, args, validating, now);
  }
  const rounds = name === 'ROUND' || name === 'ROUNDUP' || name === 'ROUNDDOWN';
  const arity = rounds ? 2 : name === 'ABS' ? 1 : undefined;
  if (!args.length || arity !== undefined && args.length !== arity) {
    throw new Error(arity === undefined ? name + ' requires at least one argument' : name + ' requires ' + arity + ' arguments');
  }
  if (args.some(({ kind }) => kind !== 'number')) throw new Error(name + ' requires numeric arguments');

  const blank: Operand = { kind: 'number', value: null };
  const digits = !rounds || args[1].value === null ? undefined : new arithmetic(args[1].value);
  if (digits && (!digits.isInteger() || digits.abs().gt(100))) {
    if (validating) throw new Error(name + ' requires integer digits from -100 to 100');
    return blank;
  }
  if (args.some(({ value }) => value === null)) return blank;
  const values = args.map(({ value }) => new arithmetic(value!));
  const first = values[0];
  let result: Decimal;
  switch (name) {
    case 'SUM': result = arithmetic.sum(...values); break;
    case 'MIN': result = arithmetic.min(...values); break;
    case 'MAX': result = arithmetic.max(...values); break;
    case 'AVERAGE': result = arithmetic.sum(...values).dividedBy(values.length); break;
    case 'COUNT': result = new arithmetic(values.length); break;
    case 'ABS': result = first.abs(); break;
    case 'ROUND':
    case 'ROUNDUP':
    case 'ROUNDDOWN': {
      const places = digits!.toNumber();
      const scale = new roundingArithmetic(10).pow(Math.max(0, -places));
      result = new roundingArithmetic(first).dividedBy(scale).toDecimalPlaces(Math.max(0, places), rounding[name]).times(scale);
    }
  }
  const value = result.isFinite() ? result.toFixed() : null;
  return { kind: 'number', value };
}

function requireArity(name: FunctionName, args: Operand[], count?: number) {
  if (count === undefined ? args.length === 0 : args.length !== count) {
    throw new Error(count === undefined ? name + ' requires at least one argument' : name + ' requires ' + count + ' arguments');
  }
}

function boolean(value: boolean | null): Operand {
  return { kind: 'boolean', value: value === null ? null : value ? 'true' : 'false' };
}

function callLogic(name: 'IF' | 'IFS' | 'AND' | 'OR' | 'NOT', args: Operand[]): Operand {
  if (name === 'IF') {
    requireArity(name, args, 3);
    const [condition, yes, no] = args;
    if (condition.kind !== 'boolean') throw new Error('IF requires a boolean condition');
    if (condition.value === null) return { kind: yes.kind === no.kind ? yes.kind : 'text', value: null };
    return condition.value === 'true' ? yes : no;
  }
  if (name === 'IFS') {
    if (args.length < 2 || args.length % 2 !== 0) throw new Error('IFS requires condition/value pairs');
    const conditions = args.filter((_, index) => index % 2 === 0);
    if (conditions.some(({ kind }) => kind !== 'boolean')) throw new Error('IFS requires a boolean condition for each value');
    const selected = conditions.findIndex(({ value }) => value === 'true');
    return selected === -1 ? { kind: args[1].kind, value: null } : args[selected * 2 + 1];
  }
  requireArity(name, args, name === 'NOT' ? 1 : undefined);
  if (args.some(({ kind }) => kind !== 'boolean')) throw new Error(name + ' requires boolean arguments');
  if (args.some(({ value }) => value === null)) return boolean(null);
  if (name === 'NOT') return boolean(args[0].value === 'false');
  return boolean(name === 'AND' ? args.every(({ value }) => value === 'true') : args.some(({ value }) => value === 'true'));
}

function invalidValue(blank: Operand, validating: boolean, message: string): Operand {
  if (validating) throw new Error(message);
  return blank;
}

function callText(name: 'CONCAT' | 'LEFT' | 'RIGHT' | 'MID' | 'LEN' | 'CONTAINS', args: Operand[], validating: boolean): Operand {
  if (name === 'CONCAT') {
    requireArity(name, args);
    let value = '';
    for (const operand of args) {
      if (operand.value === null) continue;
      value += operand.kind === 'number' ? new arithmetic(operand.value).toFixed() : operand.value;
      if (value.length > maxTextLength) return { kind: 'text', value: null };
    }
    return { kind: 'text', value };
  }

  requireArity(name, args, name === 'LEN' ? 1 : name === 'MID' ? 3 : 2);
  const [input, second] = args;
  if (input.kind !== 'text' || name === 'CONTAINS' && second.kind !== 'text') {
    throw new Error(name + ' requires text arguments');
  }
  if (name === 'LEN') return { kind: 'number', value: input.value === null ? null : String(codePointLength(input.value)) };
  if (name === 'CONTAINS') {
    return boolean(input.value === null || second.value === null ? null : input.value.includes(second.value));
  }

  const blank: Operand = { kind: 'text', value: null };
  const counts = args.slice(1).map(({ kind, value }) => {
    if (kind !== 'number') throw new Error(name + ' requires numeric counts');
    return value === null ? null : new arithmetic(value);
  });
  const { value } = input;
  const hasBlank = value === null || counts.some((count) => count === null);
  if (!validating && hasBlank) return blank;
  if (counts.some((count, index) => count !== null && (!count.isInteger() || count.lt(name === 'MID' && index === 0 ? 1 : 0)))) {
    throw new Error(name + ' requires integer counts of at least 0 and a start of at least 1');
  }
  if (hasBlank) return blank;
  const characters = [...value];
  // Clamp before converting to JS numbers so large Decimal counts stay safe.
  const index = (count: Decimal) => arithmetic.min(count, characters.length).toNumber();
  if (name === 'LEFT') return { kind: 'text', value: characters.slice(0, index(counts[0]!)).join('') };
  if (name === 'RIGHT') return { kind: 'text', value: characters.slice(characters.length - index(counts[0]!)).join('') };
  const start = index(counts[0]!.minus(1));
  return { kind: 'text', value: characters.slice(start, start + index(counts[1]!)).join('') };
}

function formatDate(year: number, month: number, day: number): string {
  return [String(year).padStart(4, '0'), String(month).padStart(2, '0'), String(day).padStart(2, '0')].join('-');
}

function callDate(name: 'TODAY' | 'DATE' | 'YEAR' | 'MONTH' | 'DAY' | 'DATEDIF', args: Operand[], validating: boolean, now: Date): Operand {
  requireArity(name, args, name === 'TODAY' ? 0 : name === 'DATE' ? 3 : name === 'DATEDIF' ? 2 : 1);
  if (name === 'TODAY') {
    return { kind: 'text', value: formatDate(now.getFullYear(), now.getMonth() + 1, now.getDate()) };
  }
  if (name === 'DATE') {
    const blank: Operand = { kind: 'text', value: null };
    if (args.some(({ kind }) => kind !== 'number')) throw new Error('DATE requires numeric year, month and day');
    const parts = args.map(({ value }) => value === null ? null : new arithmetic(value));
    const minimums = [0, 1, 1];
    const maximums = [9999, 12, 31];
    if (parts.some((part, index) => part !== null && (!part.isInteger() || part.lt(minimums[index]) || part.gt(maximums[index])))) {
      return invalidValue(blank, validating, 'DATE requires integer parts of a valid calendar date');
    }
    if (parts.some((part) => part === null)) return blank;
    const [year, month, day] = parts.map((part) => part!.toNumber());
    const value = formatDate(year, month, day);
    return isDateValue(value) ? { kind: 'text', value } :
      invalidValue(blank, validating, 'DATE requires a valid calendar date');
  }

  const blank: Operand = { kind: 'number', value: null };
  if (args.some(({ kind }) => kind !== 'text')) throw new Error(name + ' requires date text arguments');
  if (args.some(({ value }) => value !== null && !isDateValue(value) && !isDateTimeValue(value))) {
    return invalidValue(blank, validating, name + ' requires valid date text');
  }
  if (args.some(({ value }) => value === null)) return blank;
  const first = args[0].value!.slice(0, 10);
  if (name === 'DATEDIF') {
    const last = args[1].value!.slice(0, 10);
    return { kind: 'number', value: String((Date.parse(last) - Date.parse(first)) / 86_400_000) };
  }
  const [year, month, day] = first.split('-').map(Number);
  return { kind: 'number', value: String({ YEAR: year, MONTH: month, DAY: day }[name]) };
}

function compare(operator: Comparison, left: Operand, right: Operand): Operand {
  if (left.kind !== right.kind) throw new Error('Comparison requires operands of the same kind');
  if (left.kind === 'boolean' && operator !== '=' && operator !== '!=') {
    throw new Error('Boolean comparison requires = or !=');
  }
  if (left.value === null || right.value === null) return boolean(null);
  const order = left.kind === 'number' ? new arithmetic(left.value).cmp(right.value) :
    left.value < right.value ? -1 : left.value > right.value ? 1 : 0;
  switch (operator) {
    case '=': return boolean(order === 0);
    case '!=': return boolean(order !== 0);
    case '<': return boolean(order < 0);
    case '<=': return boolean(order <= 0);
    case '>': return boolean(order > 0);
    case '>=': return boolean(order >= 0);
  }
}

function evaluate(formula: Formula, readField: (id: string) => Operand, validating = false, now = new Date(), readColumnSum?: (id: string) => Operand | undefined): Operand {
  const stack: Operand[] = [];
  for (const token of formula) {
    if (token.kind === 'function') {
      const onlyArgument = token.args.length === 1 && token.args[0].length === 1 ? token.args[0][0] : undefined;
      const columnSum = token.name === 'SUM' && onlyArgument?.kind === 'field' ? readColumnSum?.(onlyArgument.fieldId) : undefined;
      stack.push(columnSum ?? callFunction(token,
        token.args.map((arg) => evaluate(arg, readField, validating, now, readColumnSum)), validating, now));
      continue;
    }
    if (token.kind !== 'operator') {
      stack.push(token.kind === 'field' ? readField(token.fieldId) : token);
      continue;
    }
    const right = stack.pop();
    const left = stack.pop();
    if (!left || !right) throw new Error('An operator needs two operands');
    if (token.operator === '&') {
      const value = (left.value ?? '') + (right.value ?? '');
      stack.push({ kind: 'text', value: value.length <= maxTextLength ? value : null });
      continue;
    }
    if (isComparison(token.operator)) {
      stack.push(compare(token.operator, left, right));
      continue;
    }
    if (left.kind !== 'number' || right.kind !== 'number') throw new Error('Arithmetic requires numeric operands');
    const value = left.value === null || right.value === null ? null :
      new arithmetic(left.value)[operations[token.operator]](right.value);
    stack.push({ kind: 'number', value: value?.isFinite() ? value.toFixed() : null });
  }
  if (stack.length !== 1) throw new Error('A formula must produce one result');
  return stack[0];
}

function readOperand(fields: ReadonlyMap<string, Definition>, data: RecordData, id: string): Operand {
  const field = fields.get(id);
  if (!field || field.formula || ['layout', 'calculation', 'attachment', 'richText', 'related', 'table'].includes(field.type)) {
    throw new Error('Unsupported or missing formula reference ' + id);
  }
  const value = data[id] ?? null;
  const numeric = field.type === 'number';
  return { kind: numeric ? 'number' : 'text', value: numeric && value !== null ? normalizeDecimal(value) ?? null : value };
}

function tableColumns(definitions: Definition[]) {
  return new Map(definitions.flatMap((table) => (table.table?.fields ?? []).map((column) =>
    [column.fieldId, { tableId: table.fieldId, type: column.type }] as const)));
}

export function formulaTableIds(definitions: Definition[]) {
  const columns = tableColumns(definitions);
  const tableIds = new Set<string>();
  for (const field of definitions) {
    if (!field.formula) continue;
    mapFormulaReferences(field.formula, (id) => {
      const column = columns.get(id);
      if (column) tableIds.add(column.tableId);
      return id;
    });
  }
  return [...tableIds];
}

export function formulaProblems(draft: Definition[], published: Definition[],
  options?: { flagUnconfiguredCalculations?: boolean }) {
  const current = new Map(draft.map((field) => [field.fieldId, field]));
  const previous = new Map(published.map((field) => [field.fieldId, field.type]));
  const columns = tableColumns(draft);
  const oldColumns = tableColumns(published);
  const problems: { fieldId: string; reason: string }[] = [];
  const columnValidator = (id: string) => {
    if (current.has(id)) return undefined;
    const column = columns.get(id);
    if (!column) return undefined;
    const old = oldColumns.get(id);
    if (old && (old.tableId !== column.tableId || old.type !== column.type) ||
        !['number', 'calculation'].includes(column.type)) {
      throw new Error('SUM requires an unchanged numeric subtable column');
    }
    return { kind: 'number', value: null } as Operand;
  };
  // CORE-B4: a formula may reference another formula field (e.g. a text
  // auto-calculation reading a calculation field). Validation resolves such
  // references recursively -- the referenced formula is validated with the
  // same reader and contributes a blank operand of its own result kind --
  // and a reference cycle is a problem, never a silent pass.
  const validated = new Map<string, Operand>();
  const validating = new Set<string>();
  const validateReference = (id: string): Operand => {
    if (previous.has(id) && previous.get(id) !== current.get(id)?.type) {
      throw new Error('Formula references a deleted field or changed field type ' + id);
    }
    const target = current.get(id);
    if (target?.formula) {
      const ready = validated.get(id);
      if (ready) return ready;
      if (validating.has(id)) throw new Error('Formula dependency cycle detected at field ' + id);
      validating.add(id);
      try {
        const result = evaluate(target.formula, validateReference, true, undefined, columnValidator);
        const operand: Operand = { kind: result.kind, value: null };
        validated.set(id, operand);
        return operand;
      } finally {
        validating.delete(id);
      }
    }
    return readOperand(current, {}, id);
  };
  for (const field of draft) {
    if (field.table) {
      const previousTable = published.find(({ fieldId }) => fieldId === field.fieldId)?.table;
      for (const problem of formulaProblems(field.table.fields, previousTable?.fields ?? [], options)) {
        problems.push({ fieldId: field.fieldId, reason: problem.fieldId + ': ' + problem.reason });
      }
    }
    if (!field.formula) {
      // CORE-B4: a calculation field with no formula is unconfigured, not a
      // formula that quietly yields the constant 0. Only the publish path
      // flags it (save-time table validation must still accept a column
      // whose formula has not been composed yet).
      if (options?.flagUnconfiguredCalculations && field.type === 'calculation') {
        problems.push({ fieldId: field.fieldId, reason: 'Calculation formula is not set' });
      }
      continue;
    }
    try {
      evaluate(field.formula, validateReference, true, undefined, columnValidator);
    } catch (error) {
      problems.push({ fieldId: field.fieldId, reason: (error as Error).message });
    }
  }
  return problems;
}

/**
 * Shared evaluation core behind calculateFields (formal writes) and
 * trialCalculateFields (the designer's shadow test run). CORE-B4: a formula
 * may reference another formula field; references resolve on demand in
 * dependency order and see the referenced field's stored snapshot (so a
 * decimalPlaces rounding on the referenced calculation field is exactly
 * what downstream formulas read, as in the stored record). A reference
 * cycle is an error, never a silent blank. With collectErrors=false the
 * first error aborts the run exactly like the historical single pass;
 * with collectErrors=true every field is attempted and errors are
 * reported per field so a trial run can show which formula failed and why.
 */
function computeFormulaFields(definitions: Definition[], data: RecordData,
  tables: ReadonlyMap<string, TableRow[]>, collectErrors: boolean,
): { errors: Map<string, Error>; firstError?: Error } {
  const columns = tableColumns(definitions);
  const fields = new Map(definitions.map((field) => [field.fieldId, field]));
  const errors = new Map<string, Error>();
  const computed = new Map<string, Operand>();
  const state = new Map<string, 'computing' | 'done'>();
  let firstError: Error | undefined;
  let depth = 0;

  const columnSum = (id: string): Operand | undefined => {
    if (fields.has(id)) return undefined;
    const column = columns.get(id);
    if (!column) return undefined;
    const rows = tables.get(column.tableId) ?? [];
    const total = rows.reduce((sum, row) => sum.plus(row.data[id] ?? '0'), new arithmetic(0));
    return { kind: 'number', value: total.toFixed() };
  };

  const storeResult = (field: Definition, result: Operand): Operand => {
    // Text snapshots use the normal text storage format. Numbers arrive
    // as decimal strings and booleans as 'true' or 'false'.
    const value = field.type === 'text' && result.value !== null
      ? normalizeValue('text', result.value, []) ?? null : result.value;
    if (value === null) {
      delete data[field.fieldId];
      return { kind: result.kind, value: null };
    }
    // R7-B (Q8): a calculation field with decimalPlaces set stores its
    // snapshot rounded with its rounding mode -- the same rounding a
    // number field applies at input, so displays and aggregations agree.
    const places = field.type === 'calculation' ? field.attributes?.decimalPlaces : undefined;
    if (places !== undefined && result.kind === 'number') {
      // B-CODE-01-R1: a numeric result that cannot be represented
      // canonically (e.g. a product beyond the 200-digit storage form)
      // fails loudly here; it never falls through to a raw store. Text
      // results and fields without decimalPlaces keep the raw store.
      const hasFunction = field.formula!.some(({ kind }) => kind === 'function');
      if (!hasFunction && normalizeDecimal(value) === undefined) {
        throw new BadRequestException('Calculation result exceeds the supported precision');
      }
      const rounded = roundDecimalString(value, places, field.attributes?.roundingMode);
      if (rounded === undefined) throw new BadRequestException('Calculation result exceeds the supported precision');
      data[field.fieldId] = rounded;
      return { kind: 'number', value: rounded };
    }
    data[field.fieldId] = value;
    // A referencing formula reads the stored snapshot: a text field's
    // snapshot is text whatever the formula produced; any other field
    // keeps the result kind (booleans are stored as 'true' / 'false').
    if (field.type === 'text') return { kind: 'text', value };
    if (result.kind === 'boolean') return { kind: 'boolean', value: value as 'true' | 'false' };
    return { kind: result.kind, value };
  };

  const computeField = (field: Definition): void => {
    if (state.has(field.fieldId)) return;
    state.set(field.fieldId, 'computing');
    depth += 1;
    try {
      if (depth > 512) throw new Error('Formula dependency chain is too deep at field ' + field.fieldId);
      const result = evaluate(field.formula!, readField, false, undefined, columnSum);
      computed.set(field.fieldId, storeResult(field, result));
    } catch (error) {
      const failure = error as Error;
      errors.set(field.fieldId, failure);
      if (!firstError) firstError = failure;
      if (!collectErrors) throw failure;
    } finally {
      depth -= 1;
      state.set(field.fieldId, 'done');
    }
  };

  const readField = (id: string): Operand => {
    const target = fields.get(id);
    if (!target?.formula) return readOperand(fields, data, id);
    const failed = errors.get(id);
    if (failed) throw new Error('Referenced formula field ' + id + ' could not be evaluated: ' + failed.message);
    const ready = computed.get(id);
    if (ready) return ready;
    if (state.get(id) === 'computing') throw new Error('Formula dependency cycle detected at field ' + id);
    computeField(target);
    const failure = errors.get(id);
    if (failure) throw new Error('Referenced formula field ' + id + ' could not be evaluated: ' + failure.message);
    return computed.get(id)!;
  };

  for (const field of definitions) {
    if (!field.formula) continue;
    try {
      computeField(field);
    } catch {
      // Non-collect mode: computeField already recorded the failure; the
      // caller rethrows firstError below, preserving the historical
      // abort-on-first-error contract.
    }
    if (!collectErrors && firstError) break;
  }
  return { errors, firstError };
}

export function calculateFields(definitions: Definition[], data: RecordData,
  tables: ReadonlyMap<string, TableRow[]> = new Map(),
) {
  const { firstError } = computeFormulaFields(definitions, data, tables, false);
  if (firstError) throw firstError;
}

/**
 * CORE-B4: shadow evaluation for the designer's test run (試してみる).
 * Runs the same engine as calculateFields over the supplied shadow data
 * (formula results are written into `data` exactly like formal snapshots)
 * but never throws for a broken formula: per-field errors come back in
 * the errors map so the trial surface can name the failing formula.
 */
export function trialCalculateFields(definitions: Definition[], data: RecordData,
  tables: ReadonlyMap<string, TableRow[]> = new Map(),
): { values: Map<string, string | null>; errors: Map<string, string> } {
  const { errors } = computeFormulaFields(definitions, data, tables, true);
  const values = new Map<string, string | null>();
  for (const field of definitions) {
    if (!field.formula || errors.has(field.fieldId)) continue;
    values.set(field.fieldId, data[field.fieldId] ?? null);
  }
  return {
    values,
    errors: new Map([...errors].map(([fieldId, error]) => [fieldId, error.message])),
  };
}
