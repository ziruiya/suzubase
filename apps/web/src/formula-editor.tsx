import { useState } from 'react';
import { z } from 'zod';
import {
  formulaComparisonOperators, formulaFunctions, formulaOperators, formulaFunctionPresentation, formulaOperatorPresentation,
  type FieldDefinition, type Formula, type FormulaToken,
} from '@suzubase/shared-types';
import { useLanguage } from './i18n';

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

function resultType(tokens: Formula, fields: Reference[], columns: ColumnReference[]): ResultKind[] | undefined {
  const stack: ResultKind[][] = [];
  for (const token of tokens) {
    switch (token.kind) {
      case 'field': {
        const field = fields.find((entry) => entry.fieldId === token.fieldId);
        if (!field) return;
        stack.push([field.type === 'number' ? 'number' : 'text']);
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
          const kinds = resultType(argument, fields, columns);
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

export function FormulaEditor({ name = 'formula', initial, fields, required = false }: {
  name?: string; initial?: unknown; fields: Reference[]; required?: boolean;
}) {
  const { t, language } = useLanguage();
  const parsed = initial == null ? undefined : expressionInput.safeParse(initial);
  const [tokens, setTokens] = useState<Formula>(parsed?.data ?? []);
  const [unreadable, setUnreadable] = useState(parsed?.success === false);
  const [path, setPath] = useState<number[]>([]);
  const [selected, setSelected] = useState<number>();
  const [constant, setConstant] = useState('');
  const [kind, setKind] = useState<'number' | 'text'>('number');
  const references = fields.filter((field) =>
    !field.formula && !['layout', 'calculation', 'attachment', 'richText', 'related', 'table'].includes(field.type));
  const columns = fields.flatMap((table) => (table.table?.fields ?? [])
    .filter(({ type }) => type === 'number' || type === 'calculation')
    .map(({ fieldId, name }) => ({ fieldId, name: table.name + ' / ' + name })));
  const valid = !unreadable && (!tokens.length ? !required :
    expressionInput.safeParse(tokens).success && !!resultType(tokens, references, columns));

  function update(change: (sequence: Formula) => Formula) {
    function visit(sequence: Formula, depth: number): Formula {
      if (depth === path.length) return change(sequence);
      const [tokenIndex, argIndex] = path.slice(depth, depth + 2);
      return sequence.map((token, index) => token.kind === 'function' && index === tokenIndex
        ? { ...token, args: token.args.map((arg, position) => position === argIndex ? visit(arg, depth + 2) : arg) }
        : token);
    }
    setUnreadable(false);
    setTokens((previous) => visit(previous, 0));
  }

  function insert(token: FormulaToken) {
    update((sequence) => {
      const index = selected === undefined ? sequence.length : selected + 1;
      return [...sequence.slice(0, index), token, ...sequence.slice(index)];
    });
    if (selected !== undefined) setSelected(selected + 1);
  }

  function focus(nextPath: number[], index?: number) {
    setPath(nextPath);
    setSelected(index);
  }

  function render(sequence: Formula, address: number[]) {
    const active = address.length === path.length && address.every((part, index) => part === path[index]);
    return <div className="formula-sequence">
      {sequence.map((token, index) => {
        const label = token.kind === 'field'
          ? [...references, ...columns].find((field) => token.fieldId === field.fieldId)?.name || t('unnamedField')
          : token.kind === 'function' ? formulaFunctionPresentation[token.name][language]
          : token.kind === 'operator' ? operatorLabel(token.operator)
          : token.kind === 'text' ? '「' + token.value + '」' : token.value;
        const argumentStep = token.kind === 'function' && token.name === 'IFS' ? 2 : 1;
        return <div key={index} className="formula-token">
          <button type="button" aria-pressed={active && selected === index} onClick={() => focus(address, index)}>{label}</button>
          {token.kind === 'function' && <>
            {token.args.map((argument, position) => <div key={position} className="formula-argument">
              <span>{t('argument')} {position + 1}</span>
              {render(argument, [...address, index, position])}
            </div>)}
            {active && selected === index && fixedArities[token.name] === undefined && <>
              <button type="button" disabled={token.args.length + argumentStep > 64} onClick={() =>
                update((items) => items.map((item, position) =>
                  position === index ? { ...token, args: [...token.args, ...Array.from({ length: argumentStep }, () => [])] } : item))}>{t('addArgument')}</button>
              <button type="button" disabled={token.args.length <= argumentStep} onClick={() =>
                update((items) => items.map((item, position) =>
                  position === index ? { ...token, args: token.args.slice(0, -argumentStep) } : item))}>{t('removeArgument')}</button>
            </>}
          </>}
        </div>;
      })}
      <button type="button" aria-pressed={active && selected === undefined} onClick={() => focus(address)}>
        {address.length ? t('add') + ' · ' + t('argument') + ' ' + (address.at(-1)! + 1) : t('expression')}
      </button>
    </div>;
  }

  function operatorLabel(operator: (typeof formulaOperators)[number]) {
    const display = formulaOperatorPresentation[operator];
    return operator === '&' || isComparison(operator) ? display[language] : display.symbol;
  }

  return <fieldset className="formula-editor stack" lang={language}>
    <legend>{t(required ? 'formula' : 'optionalFormula')}</legend>
    <input type="hidden" name={name} value={valid ? tokens.length ? JSON.stringify(tokens) : '' : '!'} />
    <p className="muted">{t('formulaHelp')}</p>
    {render(tokens, [])}
    {!valid && (unreadable || tokens.length > 0) && <p className="error" role="alert">{t('invalidFormula')}</p>}
    <div className="inline">
      <button type="button" disabled={selected === undefined} onClick={() => {
        update((sequence) => sequence.filter((_, index) => index !== selected));
        setSelected(undefined);
      }}>{t('remove')}</button>
      <button type="button" disabled={!tokens.length && !unreadable} onClick={() => {
        setTokens([]); setUnreadable(false); focus([]);
      }}>{t('reset')}</button>
    </div>
    <FormulaHelp addFunction={insert} disabled={path.length >= 16} />
    <fieldset><legend>{t('fields')}</legend><div className="inline">
      {references.map((field) => <button type="button" key={field.fieldId}
        onClick={() => insert({ kind: 'field', fieldId: field.fieldId })}>{field.name || t('unnamedField')}</button>)}
    </div></fieldset>
    {columns.length > 0 && <fieldset><legend>{t('columnTotals')}</legend><div className="inline">
      {columns.map(({ fieldId, name }) => <button type="button" key={fieldId} disabled={path.length >= 16}
        onClick={() => insert({ kind: 'function', name: 'SUM', args: [[{ kind: 'field', fieldId }]] })}>{name}</button>)}
    </div></fieldset>}
    <fieldset><legend>{t('operators')}</legend><div className="inline">
      {formulaOperators.map((operator) => <button type="button" key={operator}
        title={formulaOperatorPresentation[operator][language]} onClick={() => insert({ kind: 'operator', operator })}>{operatorLabel(operator)}</button>)}
    </div></fieldset>
    <div className="inline">
      <select aria-label={t('number') + ' / ' + t('text')} value={kind}
        onChange={(event) => setKind(event.target.value === 'text' ? 'text' : 'number')}>
        <option value="number">{t('number')}</option><option value="text">{t('text')}</option>
      </select>
      <label>{t(kind)} <input value={constant} maxLength={1000} inputMode={kind === 'number' ? 'decimal' : 'text'}
        onChange={(event) => setConstant(event.target.value)} onKeyDown={(event) => {
          if (event.key === 'Enter') { event.preventDefault(); addConstant(); }
        }} /></label>
      <button type="button" onClick={addConstant}>{t('add')}</button>
    </div>
  </fieldset>;

  function addConstant() {
    if (!scalars.safeParse({ kind, value: constant }).success) return;
    insert({ kind, value: constant });
    setConstant('');
  }
}
