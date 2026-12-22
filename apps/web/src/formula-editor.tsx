import { useRef, useState } from 'react';
import { z } from 'zod';
import {
  formulaComparisonOperators, formulaFunctions, formulaOperators, formulaFunctionPresentation, formulaOperatorPresentation,
  type FieldDefinition, type Formula, type FormulaToken,
} from '@suzubase/shared-types';
import { useLanguage } from './i18n';

// CORE-B4: the formula editor assembles infix expressions as a tree.
// Storage stays the historical postfix (RPN) token sequence: the tree is
// parsed from the stored tokens on open and compiled back on save, so an
// unedited formula is re-emitted byte-identical and the evaluation engine
// is untouched. A stored sequence that cannot be represented as one tree
// (it does not reduce to a single value) is preserved verbatim and shown
// as not safely editable instead of being degraded to 0 or an empty
// formula.

type Reference = Pick<FieldDefinition, 'fieldId' | 'name' | 'type' | 'formula' | 'table'>;
type ColumnReference = Pick<Reference, 'fieldId' | 'name'>;
const scalars = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('field'), fieldId: z.string() }),
  z.strictObject({ kind: z.literal('number'), value: z.string().max(200).regex(/^[+-]?\d+(?:\.\d+)?$(?![\s\S])/u) }),
  z.strictObject({ kind: z.literal('text'), value: z.string().max(1000).refine((value) => !/[\x00\p{Surrogate}]/u.test(value)) }),
  z.strictObject({ kind: z.literal('operator'), operator: z.enum(formulaOperators) }),
]);
function expressionSchema(depth: number): z.ZodType<Formula> {
  return z.array(depth === 0 ? scalars : z.union([scalars, z.strictObject({
    kind: z.literal('function'), name: z.enum(formulaFunctions),
    args: z.array(expressionSchema(depth - 1)).min(0).max(64),
  })])).min(1).max(64);
}
const expressionInput = expressionSchema(8);

type FunctionName = (typeof formulaFunctions)[number];
type Operator = (typeof formulaOperators)[number];
type ResultKind = 'number' | 'text' | 'boolean';

const numericFunctions = ['SUM', 'AVERAGE', 'MAX', 'MIN', 'COUNT', 'ROUND', 'ROUNDUP', 'ROUNDDOWN', 'ABS'] as const;
const functionGroups = [
  { zh: '数值', ja: '数値', functions: numericFunctions },
  { zh: '逻辑', ja: '論理', functions: ['IF', 'IFS', 'AND', 'OR', 'NOT'] },
  { zh: '文字', ja: '文字列', functions: ['CONCAT', 'LEFT', 'RIGHT', 'MID', 'LEN', 'CONTAINS'] },
  { zh: '日期', ja: '日付', functions: ['TODAY', 'DATE', 'YEAR', 'MONTH', 'DAY', 'DATEDIF'] },
] as const satisfies readonly { zh: string; ja: string; functions: readonly FunctionName[] }[];

const fixedArities: Partial<Record<FunctionName, number>> = {
  ABS: 1, ROUND: 2, ROUNDUP: 2, ROUNDDOWN: 2,
  IF: 3, NOT: 1, LEFT: 2, RIGHT: 2, MID: 3, LEN: 1, CONTAINS: 2,
  TODAY: 0, DATE: 3, YEAR: 1, MONTH: 1, DAY: 1, DATEDIF: 2,
};

function isComparison(operator: Operator) {
  return (formulaComparisonOperators as readonly Operator[]).includes(operator);
}

function functionResult(name: FunctionName, args: ResultKind[][]): ResultKind[] | undefined {
  const arity = fixedArities[name];
  if (arity === undefined ? !args.length : args.length !== arity) return;
  const all = (kind: ResultKind) => args.every((kinds) => kinds.includes(kind));
  switch (name) {
    case 'IF': {
      if (!args[0].includes('boolean')) return;
      const branches = new Set([...args[1], ...args[2]]);
      if (branches.size > 1) branches.add('text'); // A blank condition can produce a text blank.
      return [...branches];
    }
    case 'IFS':
      if (args.length % 2 !== 0 || args.some((kinds, index) => index % 2 === 0 && !kinds.includes('boolean'))) return;
      return [...new Set(args.filter((_, index) => index % 2 === 1).flat())];
    case 'AND':
    case 'OR':
    case 'NOT':
      return all('boolean') ? ['boolean'] : undefined;
    case 'CONCAT':
    case 'TODAY':
      return ['text'];
    case 'LEFT':
    case 'RIGHT':
    case 'MID':
      return args[0].includes('text') && args.slice(1).every((kinds) => kinds.includes('number')) ? ['text'] : undefined;
    case 'CONTAINS':
      return all('text') ? ['boolean'] : undefined;
    case 'LEN':
    case 'YEAR':
    case 'MONTH':
    case 'DAY':
    case 'DATEDIF':
      return all('text') ? ['number'] : undefined;
    case 'DATE':
      return all('number') ? ['text'] : undefined;
    default:
      return all('number') ? ['number'] : undefined;
  }
}

/** Result kinds of one referenced field for the RPN checker. A formula
 * field (calculation, or text with a formula) contributes the kinds of
 * its own formula's result — NOT a blanket 'text': IF(計算 >= 1000, …)
 * is only well-typed when 計算 counts as a number. */
function gateKinds(field: Reference, fields: Reference[], columns: ColumnReference[], visiting: Set<string>): ResultKind[] {
  if (field.type === 'number') return ['number'];
  if (field.formula?.length && !visiting.has(field.fieldId)) {
    visiting.add(field.fieldId);
    const kinds = resultType(field.formula, fields, columns, visiting);
    visiting.delete(field.fieldId);
    if (kinds) return kinds;
    return ['number', 'text', 'boolean'];
  }
  if (field.type === 'calculation') return ['number'];
  return ['text'];
}

function resultType(tokens: Formula, fields: Reference[], columns: ColumnReference[], visiting: Set<string> = new Set()): ResultKind[] | undefined {
  const stack: ResultKind[][] = [];
  for (const token of tokens) {
    switch (token.kind) {
      case 'field': {
        const field = fields.find((entry) => entry.fieldId === token.fieldId);
        if (!field) return;
        stack.push(gateKinds(field, fields, columns, visiting));
        break;
      }
      case 'operator': {
        const right = stack.pop();
        const left = stack.pop();
        if (!left || !right) return;
        if (token.operator === '&') {
          stack.push(['text']);
        } else if (isComparison(token.operator)) {
          const equality = token.operator === '=' || token.operator === '!=';
          if (!left.some((kind) => right.includes(kind) && (equality || kind !== 'boolean'))) return;
          stack.push(['boolean']);
        } else {
          if (!left.includes('number') || !right.includes('number')) return;
          stack.push(['number']);
        }
        break;
      }
      case 'function': {
        const only = token.args.length === 1 && token.args[0].length === 1 ? token.args[0][0] : undefined;
        if (token.name === 'SUM' && only?.kind === 'field' && columns.some(({ fieldId }) => fieldId === only.fieldId)) {
          stack.push(['number']);
          break;
        }
        const args: ResultKind[][] = [];
        for (const argument of token.args) {
          const kinds = resultType(argument, fields, columns, visiting);
          if (!kinds) return;
          args.push(kinds);
        }
        const kinds = functionResult(token.name, args);
        if (!kinds) return;
        stack.push(kinds);
        break;
      }
      default: stack.push([token.kind]);
    }
  }
  if (stack.length === 1) return stack[0];
}

export function readFormula(values: FormData, name: string, invalid: string): Formula | null {
  const encoded = values.get(name);
  if (encoded === '!') throw new Error(invalid);
  return encoded ? JSON.parse(String(encoded)) as Formula : null;
}

export function FormulaHelp({ addFunction, disabled }: {
  addFunction: (token: Extract<FormulaToken, { kind: 'function' }>) => void; disabled: boolean;
}) {
  const { t, language } = useLanguage();
  return <fieldset className="stack"><legend>{t('functions')}</legend>
    {functionGroups.map((group) => <fieldset key={group.zh} className="stack">
      <legend>{group[language]}</legend>
      {group.functions.map((id) => {
        const display = formulaFunctionPresentation[id];
        return <div key={id} className="inline">
          <button type="button" disabled={disabled} onClick={() => addFunction({
            kind: 'function', name: id, args: Array.from({ length: fixedArities[id] ?? (id === 'IFS' ? 2 : 1) }, () => []),
          })}>
            {display[language]}
          </button>
          <small>{language === 'ja' ? display.descJa : display.descZh}</small>
        </div>;
      })}
    </fieldset>)}
  </fieldset>;
}

// ---------------------------------------------------------------------------
// Infix tree model
// ---------------------------------------------------------------------------

type Node =
  | { type: 'empty' }
  | { type: 'field'; fieldId: string }
  | { type: 'number'; value: string }
  | { type: 'text'; value: string }
  | { type: 'binary'; operator: Operator; left: Node; right: Node }
  | { type: 'function'; name: FunctionName; args: Node[] }
  | { type: 'group'; inner: Node };

type Path = readonly (string | number)[];
const EMPTY: Node = { type: 'empty' };

/** Parse one stored RPN sequence into a tree. Returns null when the
 * sequence does not reduce to exactly one value (not safely editable). */
function parseSequence(tokens: Formula): Node | null {
  const stack: Node[] = [];
  for (const token of tokens) {
    switch (token.kind) {
      case 'field': stack.push({ type: 'field', fieldId: token.fieldId }); break;
      case 'number': stack.push({ type: 'number', value: token.value }); break;
      case 'text': stack.push({ type: 'text', value: token.value }); break;
      case 'operator': {
        const right = stack.pop();
        const left = stack.pop();
        if (!left || !right) return null;
        stack.push({ type: 'binary', operator: token.operator, left, right });
        break;
      }
      case 'function': {
        const args: Node[] = [];
        for (const arg of token.args) {
          if (!arg.length) { args.push(EMPTY); continue; }
          const parsed = parseSequence(arg);
          if (!parsed) return null;
          args.push(parsed);
        }
        stack.push({ type: 'function', name: token.name, args });
        break;
      }
    }
  }
  if (!stack.length) return EMPTY;
  return stack.length === 1 ? stack[0] : null;
}

/** Compile a tree back to the stored RPN sequence. Exact inverse of
 * parseSequence for every sequence parseSequence accepts. */
function compile(node: Node): Formula {
  switch (node.type) {
    case 'empty': return [];
    case 'field': return [{ kind: 'field', fieldId: node.fieldId }];
    case 'number': return [{ kind: 'number', value: node.value }];
    case 'text': return [{ kind: 'text', value: node.value }];
    case 'binary': return [...compile(node.left), ...compile(node.right), { kind: 'operator', operator: node.operator }];
    case 'function': return [{ kind: 'function', name: node.name, args: node.args.map((arg) => compile(arg)) }];
    case 'group': return compile(node.inner);
  }
}

function nodeAt(root: Node, path: Path): Node {
  let node = root;
  for (const step of path) {
    if (node.type === 'binary') node = step === 'left' ? node.left : node.right;
    else if (node.type === 'function') node = node.args[Number(step)] ?? EMPTY;
    else if (node.type === 'group') node = node.inner;
    else return EMPTY;
  }
  return node;
}

function replaceAt(root: Node, path: Path, next: Node): Node {
  if (!path.length) return next;
  const [step, ...rest] = path;
  if (root.type === 'binary') {
    return step === 'left'
      ? { ...root, left: replaceAt(root.left, rest, next) }
      : { ...root, right: replaceAt(root.right, rest, next) };
  }
  if (root.type === 'function') {
    const index = Number(step);
    return { ...root, args: root.args.map((arg, i) => i === index ? replaceAt(arg, rest, next) : arg) };
  }
  if (root.type === 'group') return { ...root, inner: replaceAt(root.inner, rest, next) };
  return root;
}

/** The expression scope a path belongs to: descending through binary
 * operands stays in the same scope; entering a function argument or a
 * group starts a new one. Operators apply to the whole scope expression,
 * which is what makes value -> operator -> value read left to right. */
function scopePath(path: Path): Path {
  let end = 0;
  for (let i = 0; i < path.length; i += 1) {
    if (path[i] !== 'left' && path[i] !== 'right') end = i + 1;
  }
  return path.slice(0, end);
}

function firstEmpty(node: Node, path: Path): Path | null {
  if (node.type === 'empty') return path;
  if (node.type === 'binary') return firstEmpty(node.left, [...path, 'left']) ?? firstEmpty(node.right, [...path, 'right']);
  if (node.type === 'function') {
    for (let i = 0; i < node.args.length; i += 1) {
      const found = firstEmpty(node.args[i], [...path, i]);
      if (found) return found;
    }
  }
  if (node.type === 'group') return firstEmpty(node.inner, [...path, 'inner']);
  return null;
}

function functionDepth(node: Node): number {
  if (node.type === 'function') return 1 + Math.max(0, ...node.args.map(functionDepth));
  if (node.type === 'binary') return Math.max(functionDepth(node.left), functionDepth(node.right));
  if (node.type === 'group') return functionDepth(node.inner);
  return 0;
}

function sequenceTooLong(node: Node): boolean {
  if (compile(node).length > 64) return true;
  if (node.type === 'function') return node.args.some(sequenceTooLong);
  if (node.type === 'binary') return sequenceTooLong(node.left) || sequenceTooLong(node.right);
  if (node.type === 'group') return sequenceTooLong(node.inner);
  return false;
}

// ---------------------------------------------------------------------------
// Tree type checking with slot-level error locations
// ---------------------------------------------------------------------------

type Reason = 'number-required' | 'text-required' | 'boolean-required' | 'arity'
  | 'unknown-field' | 'column-sum-only' | 'comparison-mismatch' | 'too-deep' | 'too-long';
type Check = { kinds: ResultKind[] } | { error: { path: Path; reason: Reason } };

interface CheckContext {
  references: Reference[];
  columns: ColumnReference[];
  visiting: Set<string>;
}

function fieldKinds(field: Reference, ctx: CheckContext): ResultKind[] {
  if (field.type === 'number') return ['number'];
  if (field.formula?.length && !ctx.visiting.has(field.fieldId)) {
    // A referenced formula field contributes the result kinds of its own
    // formula (computed with the long-standing RPN checker); when that
    // cannot be determined, stay permissive here -- the referenced field's
    // own editor and the publish guard judge its formula, not this one.
    ctx.visiting.add(field.fieldId);
    const kinds = resultType(field.formula, ctx.references, ctx.columns);
    ctx.visiting.delete(field.fieldId);
    if (kinds) return kinds;
    return ['number', 'text', 'boolean'];
  }
  if (field.type === 'calculation') return ['number'];
  return ['text'];
}

function checkFunction(name: FunctionName, args: Node[], path: Path, ctx: CheckContext): Check {
  // SUM over one subtable column is the single column-aware form.
  if (name === 'SUM' && args.length === 1 && args[0].type === 'field'
    && ctx.columns.some(({ fieldId }) => fieldId === (args[0] as { fieldId: string }).fieldId)) {
    return { kinds: ['number'] };
  }
  const arity = fixedArities[name];
  if (arity !== undefined && args.length !== arity) return { error: { path, reason: 'arity' } };
  if (arity === undefined && !args.length) return { error: { path, reason: 'arity' } };
  if (name === 'IFS' && args.length % 2 !== 0) return { error: { path, reason: 'arity' } };
  const checked: ResultKind[][] = [];
  for (let i = 0; i < args.length; i += 1) {
    const result = checkNode(args[i], [...path, i], ctx);
    if ('error' in result) return result;
    checked.push(result.kinds);
  }
  const kinds = functionResult(name, checked);
  if (kinds) return { kinds };
  // Localize the failure to the first argument that cannot satisfy the
  // function's signature, mirroring functionResult's own conditions.
  const needs = (index: number, kind: ResultKind): Check | null =>
    checked[index] && !checked[index].includes(kind)
      ? { error: { path: [...path, index], reason: kind === 'number' ? 'number-required' : kind === 'text' ? 'text-required' : 'boolean-required' } }
      : null;
  if (name === 'IF') {
    const bad = needs(0, 'boolean');
    if (bad) return bad;
  }
  if (name === 'IFS') {
    for (let i = 0; i < checked.length; i += 2) {
      const bad = needs(i, 'boolean');
      if (bad) return bad;
    }
  }
  if (name === 'AND' || name === 'OR' || name === 'NOT') {
    for (let i = 0; i < checked.length; i += 1) { const bad = needs(i, 'boolean'); if (bad) return bad; }
  } else if (name === 'LEFT' || name === 'RIGHT' || name === 'MID') {
    const bad = needs(0, 'text');
    if (bad) return bad;
    for (let i = 1; i < checked.length; i += 1) { const badCount = needs(i, 'number'); if (badCount) return badCount; }
  } else if (name === 'CONTAINS') {
    for (let i = 0; i < checked.length; i += 1) { const bad = needs(i, 'text'); if (bad) return bad; }
  } else if (name === 'LEN' || name === 'YEAR' || name === 'MONTH' || name === 'DAY' || name === 'DATEDIF') {
    for (let i = 0; i < checked.length; i += 1) { const bad = needs(i, 'text'); if (bad) return bad; }
  } else if (name !== 'CONCAT' && name !== 'TODAY' && name !== 'IF' && name !== 'IFS') {
    for (let i = 0; i < checked.length; i += 1) { const bad = needs(i, 'number'); if (bad) return bad; }
  }
  return { error: { path, reason: 'arity' } };
}

function checkNode(node: Node, path: Path, ctx: CheckContext): Check {
  switch (node.type) {
    case 'empty': return { kinds: [] }; // incompleteness is reported before type checking
    case 'number': return { kinds: ['number'] };
    case 'text': return { kinds: ['text'] };
    case 'field': {
      const field = ctx.references.find((entry) => entry.fieldId === node.fieldId);
      if (field) return { kinds: fieldKinds(field, ctx) };
      if (ctx.columns.some(({ fieldId }) => fieldId === node.fieldId)) {
        return { error: { path, reason: 'column-sum-only' } };
      }
      return { error: { path, reason: 'unknown-field' } };
    }
    case 'group': return checkNode(node.inner, [...path, 'inner'], ctx);
    case 'binary': {
      const left = checkNode(node.left, [...path, 'left'], ctx);
      if ('error' in left) return left;
      const right = checkNode(node.right, [...path, 'right'], ctx);
      if ('error' in right) return right;
      if (node.operator === '&') return { kinds: ['text'] };
      if (isComparison(node.operator)) {
        const equality = node.operator === '=' || node.operator === '!=';
        if (!left.kinds.some((kind) => right.kinds.includes(kind) && (equality || kind !== 'boolean'))) {
          return { error: { path, reason: 'comparison-mismatch' } };
        }
        return { kinds: ['boolean'] };
      }
      if (!left.kinds.includes('number')) return { error: { path: [...path, 'left'], reason: 'number-required' } };
      if (!right.kinds.includes('number')) return { error: { path: [...path, 'right'], reason: 'number-required' } };
      return { kinds: ['number'] };
    }
    case 'function': return checkFunction(node.name, node.args, path, ctx);
  }
}

const precedence: Record<string, number> = {
  '=': 1, '!=': 1, '<': 1, '<=': 1, '>': 1, '>=': 1, '&': 2, '+': 3, '-': 3, '*': 4, '/': 4,
};

function needsParens(child: Node, parentOperator: Operator, side: 'left' | 'right'): boolean {
  if (child.type !== 'binary') return false;
  const childPrec = precedence[child.operator];
  const parentPrec = precedence[parentOperator];
  if (childPrec < parentPrec) return true;
  if (childPrec === parentPrec && side === 'right' && (parentOperator === '-' || parentOperator === '/')) return true;
  if (isComparison(parentOperator) && isComparison(child.operator)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

type Status =
  | { kind: 'unreadable' }
  | { kind: 'unconfigured' }
  | { kind: 'incomplete'; path: Path }
  | { kind: 'invalid'; path: Path; reason: Reason }
  | { kind: 'valid'; kinds: ResultKind[] };

/** CORE-B6 (F5): one-line human rendering of a stored formula for
 * read-only surfaces (the designer canvas card, which otherwise shows a
 * bare placeholder dash for calculation fields). Returns null when the
 * stored sequence is not representable as one expression tree. */
export function formulaPlainText(formula: Formula, fields: Reference[], language: 'ja' | 'zh'): string | null {
  if (!expressionInput.safeParse(formula).success) return null;
  const root = parseSequence(formula);
  if (!root) return null;
  const label = (fieldId: string) => fields.find((entry) => entry.fieldId === fieldId)?.name ?? fieldId;
  const render = (node: Node): string => {
    switch (node.type) {
      case 'empty': return '';
      case 'field': return label(node.fieldId);
      case 'number': return node.value;
      case 'text': return `"${node.value}"`;
      case 'group': return `(${render(node.inner)})`;
      case 'binary': {
        const left = needsParens(node.left, node.operator, 'left') ? `(${render(node.left)})` : render(node.left);
        const right = needsParens(node.right, node.operator, 'right') ? `(${render(node.right)})` : render(node.right);
        return `${left} ${formulaOperatorPresentation[node.operator].symbol} ${right}`;
      }
      case 'function': {
        const display = formulaFunctionPresentation[node.name];
        return `${display[language]}(${node.args.map((arg) => render(arg)).join(', ')})`;
      }
    }
  };
  return render(root);
}

export function FormulaEditor({ name = 'formula', initial, fields, required }: {
  name?: string; initial: Formula | null; fields: Reference[]; required: boolean;
}) {
  const { t, language } = useLanguage();
  // Calculation fields and formula-bearing fields are referenceable: the
  // engine resolves them from the record's stored snapshot. Only types
  // with no scalar stored value stay out of the palette.
  const references = fields.filter((field) => !['layout', 'attachment', 'richText', 'related', 'table'].includes(field.type));
  const columns = fields.flatMap((field) => field.type === 'table' ? (field.table?.fields ?? []) : []);
  const initialParsed = (() => {
    if (!initial) return { root: EMPTY, original: null as Formula | null, unreadable: false };
    if (!expressionInput.safeParse(initial).success) return { root: EMPTY, original: initial, unreadable: true };
    const root = parseSequence(initial);
    if (!root) return { root: EMPTY, original: initial, unreadable: true };
    return { root, original: initial, unreadable: false };
  })();
  const [root, setRoot] = useState<Node>(initialParsed.root);
  const [dirty, setDirty] = useState(false);
  const [unreadable, setUnreadable] = useState(initialParsed.unreadable);
  const [cursor, setCursor] = useState<Path>([]);
  const [picked, setPicked] = useState<Path | null>(null);
  const [history, setHistory] = useState<Node[]>([]);
  const [constantKind, setConstantKind] = useState<'number' | 'text'>('number');
  const [constantValue, setConstantValue] = useState('');
  const [showCodes, setShowCodes] = useState(false);
  const [copied, setCopied] = useState(false);
  const rootRef = useRef(root);
  rootRef.current = root;

  const checkCtx: CheckContext = { references, columns, visiting: new Set() };
  const status: Status = (() => {
    if (unreadable) return { kind: 'unreadable' };
    if (root.type === 'empty') return { kind: 'unconfigured' };
    const empty = firstEmpty(root, []);
    if (empty) return { kind: 'incomplete', path: empty };
    if (functionDepth(root) > 8) return { kind: 'invalid', path: [], reason: 'too-deep' };
    if (sequenceTooLong(root)) return { kind: 'invalid', path: [], reason: 'too-long' };
    const result = checkNode(root, [], checkCtx);
    if ('error' in result) return { kind: 'invalid', path: result.error.path, reason: result.error.reason };
    // Final gate: the compiled sequence must satisfy the long-standing
    // checker as well, so editor and engine can never disagree.
    const compiledKinds = resultType(compile(root), references, columns);
    if (!compiledKinds) return { kind: 'invalid', path: [], reason: 'arity' };
    return { kind: 'valid', kinds: compiledKinds };
  })();

  const hiddenValue = unreadable ? '!'
    : !dirty ? (initialParsed.original ? JSON.stringify(initialParsed.original) : '')
    : status.kind === 'valid' ? JSON.stringify(compile(root))
    : status.kind === 'unconfigured' ? ''
    : '!';

  const errorPath = status.kind === 'invalid' ? status.path : status.kind === 'incomplete' ? status.path : null;
  const samePath = (a: Path | null, b: Path | null) => a !== null && b !== null && a.join('/') === b.join('/');
  const activePath = picked ?? cursor;

  function mutate(next: Node, nextCursor: Path) {
    setHistory((entries) => [...entries.slice(-99), rootRef.current]);
    setRoot(next);
    setDirty(true);
    setCursor(nextCursor);
    setPicked(null);
    setCopied(false);
  }

  /** Where the next picked value goes: an explicitly clicked node wins;
   * otherwise the first still-empty slot inside the cursor's scope (so
   * value -> operator -> value keeps filling the same expression), else
   * the scope expression itself (re-picking replaces it). */
  function fillTargetPath(): Path {
    if (picked) return picked;
    const scope = scopePath(cursor);
    const emptyInScope = firstEmpty(nodeAt(root, scope), scope);
    if (emptyInScope) return emptyInScope;
    return nodeAt(root, cursor).type === 'empty' ? cursor : scope;
  }

  function fillValue(value: Node, enterFirstSlot = false) {
    const base = fillTargetPath();
    const next = replaceAt(root, base, value);
    setHistory((entries) => [...entries.slice(-99), rootRef.current]);
    setRoot(next);
    setDirty(true);
    setPicked(null);
    setCopied(false);
    // The cursor stays on the filled node, so an operator click next
    // extends exactly the expression the user just built; inserting a
    // function instead moves the cursor into its first argument.
    setCursor(enterFirstSlot && value.type === 'function' && value.args.length ? [...base, 0] : base);
  }

  function insertFunction(nameToInsert: FunctionName) {
    const args = Array.from({ length: fixedArities[nameToInsert] ?? (nameToInsert === 'IFS' ? 2 : 1) }, () => EMPTY);
    fillValue({ type: 'function', name: nameToInsert, args }, true);
  }

  function applyOperator(operator: Operator) {
    if (root.type === 'empty') return;
    const target = picked ?? scopePath(cursor);
    const scope = nodeAt(root, target);
    if (scope.type === 'empty') return;
    mutate(replaceAt(root, target, { type: 'binary', operator, left: scope, right: EMPTY }), [...target, 'right']);
  }

  function removeTarget() {
    const target = picked ?? cursor;
    if (!target.length && root.type === 'empty') return;
    mutate(replaceAt(root, target, EMPTY), target);
  }

  function parenthesize() {
    const target = picked ?? scopePath(cursor);
    const scope = nodeAt(root, target);
    if (scope.type === 'empty' || scope.type === 'group') return;
    mutate(replaceAt(root, target, { type: 'group', inner: scope }), [...target, 'inner']);
  }

  function unparenthesize() {
    const target = picked ?? cursor;
    const scope = nodeAt(root, target);
    if (scope.type !== 'group') return;
    mutate(replaceAt(root, target, scope.inner), target);
  }

  function undo() {
    const previous = history[history.length - 1];
    if (!previous) return;
    setHistory((entries) => entries.slice(0, -1));
    setRoot(previous);
    setDirty(true);
    setPicked(null);
    setCursor(firstEmpty(previous, []) ?? []);
  }

  function clearAll() {
    mutate(EMPTY, []);
  }

  function resetUnreadable() {
    setUnreadable(false);
    setRoot(EMPTY);
    setDirty(true);
    setHistory([]);
    setCursor([]);
    setPicked(null);
  }

  function addConstant() {
    const value = constantValue.trim();
    if (constantKind === 'number' && !/^[+-]?\d+(?:\.\d+)?$/.test(value)) return;
    if (!value) return;
    fillValue(constantKind === 'number' ? { type: 'number', value } : { type: 'text', value });
    setConstantValue('');
  }

  const duplicateNames = new Set(references.filter((field, index) =>
    references.some((other, otherIndex) => otherIndex !== index && other.name === field.name)).map((field) => field.fieldId));
  const fieldLabel = (fieldId: string) => {
    const field = references.find((entry) => entry.fieldId === fieldId);
    const column = columns.find((entry) => entry.fieldId === fieldId);
    const base = field?.name || column?.name || t('unnamedField');
    return showCodes || duplicateNames.has(fieldId) ? `${base}（${fieldId}）` : base;
  };

  function plainText(node: Node): string {
    switch (node.type) {
      case 'empty': return t('formulaSlotEmpty');
      case 'field': return fieldLabel(node.fieldId);
      case 'number': return node.value;
      case 'text': return `"${node.value}"`;
      case 'group': return `（${plainText(node.inner)}）`;
      case 'binary': {
        const left = needsParens(node.left, node.operator, 'left') ? `（${plainText(node.left)}）` : plainText(node.left);
        const right = needsParens(node.right, node.operator, 'right') ? `（${plainText(node.right)}）` : plainText(node.right);
        return `${left} ${formulaOperatorPresentation[node.operator].symbol} ${right}`;
      }
      case 'function': {
        const display = formulaFunctionPresentation[node.name];
        return `${display[language]}（${node.args.map((arg) => plainText(arg)).join('、')}）`;
      }
    }
  }

  function renderNode(node: Node, path: Path): React.ReactNode {
    const isActive = samePath(path, activePath);
    const isError = samePath(path, errorPath);
    const chipClass = `formula-chip${isActive ? ' selected' : ''}${isError ? ' invalid' : ''}`;
    const select = (event: React.MouseEvent) => {
      event.stopPropagation();
      setPicked(path);
      if (node.type === 'empty') setCursor(path);
    };
    switch (node.type) {
      case 'empty':
        return <button key="empty" type="button" className={`${chipClass} formula-slot`}
          aria-invalid={isError || undefined} onClick={select}>{t('formulaSlotEmpty')}</button>;
      case 'field':
        return <button key="field" type="button" className={chipClass}
          aria-invalid={isError || undefined} onClick={select}>{fieldLabel(node.fieldId)}</button>;
      case 'number':
        return <button key="number" type="button" className={chipClass}
          aria-invalid={isError || undefined} onClick={select}>{node.value}</button>;
      case 'text':
        return <button key="text" type="button" className={chipClass}
          aria-invalid={isError || undefined} onClick={select}>{`"${node.value}"`}</button>;
      case 'group':
        return <span key="group" className="formula-infix">
          <button type="button" className={chipClass} aria-invalid={isError || undefined} onClick={select}>（</button>
          {renderNode(node.inner, [...path, 'inner'])}
          <span className="formula-op">）</span>
        </span>;
      case 'binary': {
        const renderSide = (child: Node, side: 'left' | 'right') => {
          const childPath = [...path, side];
          return needsParens(child, node.operator, side)
            ? <span key={side} className="formula-infix"><span className="formula-op">（</span>{renderNode(child, childPath)}<span className="formula-op">）</span></span>
            : renderNode(child, childPath);
        };
        return <span key="binary" className="formula-infix">
          {renderSide(node.left, 'left')}
          <span className="formula-op">{formulaOperatorPresentation[node.operator].symbol}</span>
          {renderSide(node.right, 'right')}
        </span>;
      }
      case 'function': {
        const display = formulaFunctionPresentation[node.name];
        return <span key="function" className="formula-infix">
          <button type="button" className={chipClass} aria-invalid={isError || undefined}
            onClick={select}>{display[language]}</button>
          <span className="formula-op">（</span>
          {node.args.map((arg, index) => <span key={index} className="formula-infix">
            {index > 0 && <span className="formula-op">、</span>}
            {renderNode(arg, [...path, index])}
          </span>)}
          <span className="formula-op">）</span>
        </span>;
      }
    }
  }

  const reasonText: Record<Reason, string> = {
    'number-required': t('formulaErrorNumber'),
    'text-required': t('formulaErrorText'),
    'boolean-required': t('formulaErrorBoolean'),
    'arity': t('formulaErrorArity'),
    'unknown-field': t('formulaErrorUnknownField'),
    'column-sum-only': t('formulaErrorColumnSum'),
    'comparison-mismatch': t('formulaErrorComparison'),
    'too-deep': t('formulaErrorTooDeep'),
    'too-long': t('formulaErrorTooLong'),
  };
  const slotDescription = (path: Path): string => {
    if (!path.length) return t('expression');
    const parts: string[] = [];
    let node = root;
    for (const step of path) {
      if (node.type === 'function') {
        parts.push(`${formulaFunctionPresentation[node.name][language]}${t('formulaArgument')} ${Number(step) + 1}`);
        node = node.args[Number(step)] ?? EMPTY;
      } else if (node.type === 'binary') {
        parts.push(step === 'left' ? t('formulaLeftSide') : t('formulaRightSide'));
        node = step === 'left' ? node.left : node.right;
      } else if (node.type === 'group') {
        node = node.inner;
      } else break;
    }
    return parts.join(' / ') || t('expression');
  };

  const targetNode = nodeAt(root, picked ?? cursor);
  const depthAtCursor = functionDepth(root);
  const paletteDisabled = unreadable || depthAtCursor >= 8;

  async function copyText() {
    try {
      await navigator.clipboard.writeText(plainText(root));
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return <fieldset className="stack formula-editor">
    <legend>{required ? t('formula') : t('optionalFormula')}</legend>
    <input type="hidden" name={name} value={hiddenValue} />
    <small>{t('formulaHelp')}</small>
    {unreadable ? <>
      <p role="alert">{t('formulaUnreadable')}</p>
      <div className="inline">
        <button type="button" onClick={resetUnreadable}>{t('formulaClearAndRebuild')}</button>
      </div>
    </> : <>
      <div className="formula-expression" role="group" aria-label={t('formula')}
        onKeyDown={(event) => {
          if (event.key === 'Delete' || event.key === 'Backspace') {
            if ((event.target as HTMLElement).tagName === 'BUTTON') { event.preventDefault(); removeTarget(); }
          }
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') { event.preventDefault(); undo(); }
        }}>
        {root.type === 'empty'
          ? <button type="button" className="formula-chip formula-slot selected" onClick={() => { setPicked([]); setCursor([]); }}>{t('formulaSlotEmpty')}</button>
          : renderNode(root, [])}
      </div>
      <p className={`formula-status formula-status-${status.kind}`} role={status.kind === 'invalid' || status.kind === 'incomplete' ? 'alert' : 'status'}>
        {status.kind === 'unconfigured' && t('formulaUnconfigured')}
        {status.kind === 'incomplete' && `${t('formulaIncomplete')}（${slotDescription(status.path)}）`}
        {status.kind === 'invalid' && `${slotDescription(status.path)}：${reasonText[status.reason]}`}
        {status.kind === 'valid' && `${t('formulaValid')}（${t('formulaResult')}：${status.kinds.map((kind) => t(kind === 'number' ? 'formulaKindNumber' : kind === 'text' ? 'formulaKindText' : 'formulaKindBoolean')).join(' / ')}）`}
      </p>
      {root.type !== 'empty' && <div className="inline formula-readable">
        <code>{plainText(root)}</code>
        <button type="button" onClick={() => void copyText()}>{copied ? t('formulaCopied') : t('formulaCopy')}</button>
      </div>}
      <div className="inline formula-tools">
        <button type="button" disabled={!history.length} onClick={undo}>{t('formulaUndo')}</button>
        <button type="button" disabled={root.type === 'empty'} onClick={removeTarget}>{t('remove')}</button>
        <button type="button" disabled={targetNode.type === 'group' || targetNode.type === 'empty'} onClick={parenthesize}>{t('formulaParenthesize')}</button>
        <button type="button" disabled={targetNode.type !== 'group'} onClick={unparenthesize}>{t('formulaUnparenthesize')}</button>
        <button type="button" disabled={root.type === 'empty'} onClick={clearAll}>{t('reset')}</button>
        <label className="inline"><input type="checkbox" checked={showCodes}
          onChange={(event) => setShowCodes(event.target.checked)} />{t('formulaShowCodes')}</label>
      </div>
      <div className="inline">
        <select aria-label={t('number') + ' / ' + t('text')} value={constantKind}
          onChange={(event) => setConstantKind(event.target.value as 'number' | 'text')}>
          <option value="number">{t('number')}</option>
          <option value="text">{t('text')}</option>
        </select>
        <input aria-label={t('expression')} value={constantValue}
          onChange={(event) => setConstantValue(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); addConstant(); } }} />
        <button type="button" disabled={paletteDisabled || !constantValue.trim()} onClick={addConstant}>{t('add')}</button>
      </div>
      <fieldset className="stack"><legend>{t('fields')}</legend>
        {references.map((field) => <button key={field.fieldId} type="button" disabled={paletteDisabled}
          onClick={() => fillValue({ type: 'field', fieldId: field.fieldId })}>{fieldLabel(field.fieldId)}</button>)}
      </fieldset>
      <fieldset className="stack"><legend>{t('operators')}</legend>
        {formulaOperators.map((operator) => <button key={operator} type="button"
          disabled={paletteDisabled || root.type === 'empty'}
          onClick={() => applyOperator(operator)}>{formulaOperatorPresentation[operator][language]}</button>)}
      </fieldset>
      <FormulaHelp disabled={paletteDisabled} addFunction={(token) => insertFunction(token.name)} />
      {!!columns.length && <fieldset className="stack"><legend>{t('columnTotals')}</legend>
        {columns.map((column) => <button key={column.fieldId} type="button" disabled={paletteDisabled}
          onClick={() => fillValue({ type: 'function', name: 'SUM', args: [{ type: 'field', fieldId: column.fieldId }] })}>
          {column.name || t('unnamedField')}
        </button>)}
      </fieldset>}
    </>}
  </fieldset>;
}
