import { useState } from 'react';
import { z } from 'zod';
import {
  formulaFunctions, formulaOperators, formulaFunctionPresentation, formulaOperatorPresentation,
  type FieldDefinition, type Formula, type FormulaToken,
} from '@suzubase/shared-types';
import { useLanguage } from './i18n';

type Reference = Pick<FieldDefinition, 'fieldId' | 'name' | 'type' | 'formula'>;
const scalars = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('field'), fieldId: z.string() }),
  z.strictObject({ kind: z.literal('number'), value: z.string().max(200).regex(/^[+-]?\d+(?:\.\d+)?$(?![\s\S])/u) }),
  z.strictObject({ kind: z.literal('text'), value: z.string().max(1000).refine((value) => !/[\x00\p{Surrogate}]/u.test(value)) }),
  z.strictObject({ kind: z.literal('operator'), operator: z.enum(formulaOperators) }),
]);
function expressionSchema(depth: number): z.ZodType<Formula> {
  return z.array(depth === 0 ? scalars : z.union([scalars, z.strictObject({
    kind: z.literal('function'), name: z.enum(formulaFunctions),
    args: z.array(expressionSchema(depth - 1)).min(1).max(64),
  })])).min(1).max(64);
}
const expressionInput = expressionSchema(8);

function fixedArity(name: (typeof formulaFunctions)[number]) {
  if (name === 'ABS') return 1;
  if (name === 'ROUND' || name === 'ROUNDUP' || name === 'ROUNDDOWN') return 2;
}

function resultType(tokens: Formula, fields: Reference[]): 'number' | 'text' | undefined {
  const stack: ('number' | 'text')[] = [];
  for (const token of tokens) {
    switch (token.kind) {
      case 'field': {
        const field = fields.find((entry) => entry.fieldId === token.fieldId);
        if (!field) return;
        stack.push(field.type === 'number' ? 'number' : 'text');
        break;
      }
      case 'operator': {
        const right = stack.pop();
        const left = stack.pop();
        if (!left || !right || token.operator !== '&' && (left !== 'number' || right !== 'number')) return;
        stack.push(token.operator === '&' ? 'text' : 'number');
        break;
      }
      case 'function': {
        const arity = fixedArity(token.name);
        if (arity && token.args.length !== arity || token.args.some((arg) => resultType(arg, fields) !== 'number')) return;
        stack.push('number');
        break;
      }
      default: stack.push(token.kind);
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
    <p className="muted">{t('numericArguments')}</p>
    {formulaFunctions.map((id) => {
      const display = formulaFunctionPresentation[id];
      return <div key={id} className="inline">
        <button type="button" disabled={disabled} onClick={() =>
          addFunction({ kind: 'function', name: id, args: Array.from({ length: fixedArity(id) ?? 1 }, () => []) })}>
          {display[language]}
        </button>
        <small>{language === 'ja' ? display.descJa : display.descZh}</small>
      </div>;
    })}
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
  const valid = !unreadable && (!tokens.length ? !required :
    expressionInput.safeParse(tokens).success && !!resultType(tokens, references));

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
          ? references.find((field) => token.fieldId === field.fieldId)?.name || t('unnamedField')
          : token.kind === 'function' ? formulaFunctionPresentation[token.name][language]
          : token.kind === 'operator' ? operatorLabel(token.operator)
          : token.kind === 'text' ? '「' + token.value + '」' : token.value;
        return <div key={index} className="formula-token">
          <button type="button" aria-pressed={active && selected === index} onClick={() => focus(address, index)}>{label}</button>
          {token.kind === 'function' && <>
            {token.args.map((argument, position) => <div key={position} className="formula-argument">
              <span>{t('argument')} {position + 1}</span>
              {render(argument, [...address, index, position])}
            </div>)}
            {active && selected === index && !fixedArity(token.name) && <>
              <button type="button" disabled={token.args.length >= 64} onClick={() =>
                update((items) => items.map((item, position) =>
                  position === index ? { ...token, args: [...token.args, []] } : item))}>{t('addArgument')}</button>
              <button type="button" disabled={token.args.length <= 1} onClick={() =>
                update((items) => items.map((item, position) =>
                  position === index ? { ...token, args: token.args.slice(0, -1) } : item))}>{t('removeArgument')}</button>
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
    return operator === '&' ? display[language] : display.symbol;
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
