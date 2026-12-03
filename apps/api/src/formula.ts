import { BadRequestException } from '@nestjs/common';
import Decimal from 'decimal.js';
import { formulaFunctions, formulaOperators, type FieldAttributes, type FieldType, type Formula, type FormulaToken, type RecordData, type TableConfiguration } from '@suzubase/shared-types';
import { z } from 'zod';
import { normalizeDecimal, normalizeValue, roundDecimalString } from './field-values';
import { identifier } from './validation';

const arithmetic = Decimal.clone({ precision: 220, minE: -220, maxE: 220 });
// Negative rounding digits can temporarily shift a value another 100 places.
const roundingArithmetic = arithmetic.clone({ minE: -320, maxE: 320 });
type Definition = { fieldId: string; type: FieldType; formula: Formula | null; attributes?: FieldAttributes | null; table?: TableConfiguration | null };
type Operand = { kind: 'number' | 'text'; value: string | null };

const scalarToken = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('field'), fieldId: identifier }),
  z.strictObject({ kind: z.literal('number'), value: z.string().refine((value) => normalizeDecimal(value) !== undefined) }),
  z.strictObject({ kind: z.literal('text'), value: z.string().max(1000).refine((value) => !/[\x00\p{Surrogate}]/u.test(value)) }),
  z.strictObject({ kind: z.literal('operator'), operator: z.enum(formulaOperators) }),
]);
function expressionInput(depth: number): z.ZodType<Formula> {
  return z.array(depth === 0 ? scalarToken : z.union([scalarToken, z.strictObject({
    kind: z.literal('function'), name: z.enum(formulaFunctions),
    args: z.array(expressionInput(depth - 1)).min(1).max(64),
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

function callFunction(token: Extract<FormulaToken, { kind: 'function' }>, args: Operand[], validating: boolean): Operand {
  const { name } = token;
  if (!formulaFunctions.includes(name)) throw new Error('Unknown formula function ' + name);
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

function evaluate(formula: Formula, readField: (id: string) => Operand, validating = false): Operand {
  const stack: Operand[] = [];
  for (const token of formula) {
    if (token.kind === 'function') {
      stack.push(callFunction(token, token.args.map((arg) => evaluate(arg, readField, validating)), validating));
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
      stack.push({ kind: 'text', value: value.length <= 10_000 ? value : null });
      continue;
    }
    if (left.kind !== 'number' || right.kind !== 'number') throw new Error('Arithmetic requires numeric operands');
    const operation = { '+': 'plus', '-': 'minus', '*': 'times', '/': 'dividedBy' } as const;
    const value = left.value === null || right.value === null ? null :
      new arithmetic(left.value)[operation[token.operator]](right.value);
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

export function formulaProblems(draft: Definition[], published: Definition[]) {
  const current = new Map(draft.map((field) => [field.fieldId, field]));
  const previous = new Map(published.map((field) => [field.fieldId, field.type]));
  const problems: { fieldId: string; reason: string }[] = [];
  for (const field of draft) {
    if (field.table) {
      const previousTable = published.find(({ fieldId }) => fieldId === field.fieldId)?.table;
      for (const problem of formulaProblems(field.table.fields, previousTable?.fields ?? [])) {
        problems.push({ fieldId: field.fieldId, reason: problem.fieldId + ': ' + problem.reason });
      }
    }
    if (!field.formula) continue;
    try {
      evaluate(field.formula, (id) => {
        if (previous.has(id) && previous.get(id) !== current.get(id)?.type) {
          throw new Error('Formula references a deleted field or changed field type ' + id);
        }
        return readOperand(current, {}, id);
      }, true);
    } catch (error) {
      problems.push({ fieldId: field.fieldId, reason: (error as Error).message });
    }
  }
  return problems;
}

export function calculateFields(definitions: Definition[], data: RecordData) {
  const fields = new Map(definitions.map((field) => [field.fieldId, field]));
  for (const field of definitions) {
    if (!field.formula) continue;
    const result = evaluate(field.formula, (id) => readOperand(fields, data, id));
    // Text snapshots use the normal text storage format. Numbers arrive
    // as decimal strings, with no display formatting applied.
    const value = field.type === 'text' && result.value !== null
      ? normalizeValue('text', result.value, []) ?? null : result.value;
    if (value === null) {
      delete data[field.fieldId];
    } else {
      // R7-B (Q8): a calculation field with decimalPlaces set stores its
      // snapshot rounded with its rounding mode -- the same rounding a
      // number field applies at input, so displays and aggregations agree.
      const places = field.type === 'calculation' ? field.attributes?.decimalPlaces : undefined;
      if (places !== undefined && result.kind === 'number') {
        // B-CODE-01-R1: a numeric result that cannot be represented
        // canonically (e.g. a product beyond the 200-digit storage form)
        // fails loudly here; it never falls through to a raw store. Text
        // results and fields without decimalPlaces keep the raw store.
        const hasFunction = field.formula.some(({ kind }) => kind === 'function');
        if (!hasFunction && normalizeDecimal(value) === undefined) {
          throw new BadRequestException('Calculation result exceeds the supported precision');
        }
        const rounded = roundDecimalString(value, places, field.attributes?.roundingMode);
        if (rounded === undefined) throw new BadRequestException('Calculation result exceeds the supported precision');
        data[field.fieldId] = rounded;
      } else {
        data[field.fieldId] = value;
      }
    }
  }
}
