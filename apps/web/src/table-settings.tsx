import { useState } from 'react';
import {
  fieldContract, optionFieldTypes, tableFieldTypes, tableRowLimit, type FieldOption, type TableConfiguration, type TableField,
} from '@suzubase/shared-types';
import { generateOptionValue, generateUniqueCode } from './component-catalog';
import { FormulaEditor, readFormula } from './formula-editor';
import { componentNames, useLanguage } from './i18n';
export { FormulaHelp } from './formula-editor';

const rowControls = [
  ['addRows', 'subtableAddRows'],
  ['deleteRows', 'subtableDeleteRows'],
  ['reorderRows', 'subtableReorderRows'],
] as const;

export function tableSettings(values: FormData, invalidFormula: string) {
  const children = values.getAll('tableChildId').map(String);
  return {
    minRows: Number(values.get('tableMin')),
    maxRows: Number(values.get('tableMax')),
    ...Object.fromEntries(rowControls.map(([key]) => [key, values.has(key)])),
    fields: children.map((fieldId) => {
      const type = values.get(fieldId + '-type') as TableField['type'];
      const serializedOptions = values.get(fieldId + '-options-json');
      return {
        fieldId, type,
        code: values.get(fieldId + '-code'),
        name: values.get(fieldId + '-name'),
        required: values.has(fieldId + '-required'),
        uniqueValue: values.has(fieldId + '-unique'),
        formula: type === 'calculation' ? readFormula(values, fieldId + '-formula', invalidFormula) : null,
        options: optionFieldTypes.has(type)
          ? (serializedOptions ? JSON.parse(String(serializedOptions)) as FieldOption[] : [])
          : [],
      };
    }),
  };
}

export function TableSettings({ initial }: { initial?: TableConfiguration | null }) {
  const { t, language } = useLanguage();
  const [children, setChildren] = useState<TableField[]>(initial?.fields ?? []);
  const langIndex = language === 'ja' ? 0 : 1;

  function updateChild(id: string, patch: Partial<TableField>) {
    setChildren((prev) => prev.map((child) => (child.fieldId === id ? { ...child, ...patch } : child)));
  }

  return <fieldset className="stack">
    <legend>{t('subtableTitle')}</legend>
    <p className="muted">{t('subtableNote')}</p>
    <label>{t('subtableMinRows')} <input name="tableMin" required type="number" min={0} max={tableRowLimit} defaultValue={initial?.minRows ?? 0} /></label>
    <label>{t('subtableMaxRows')} <input name="tableMax" required type="number" min={1} max={tableRowLimit} defaultValue={initial?.maxRows ?? 20} /></label>
    {rowControls.map(([key, labelKey]) => <label className="option" key={key}>
      <input type="checkbox" name={key} defaultChecked={initial?.[key] ?? true} /> {t(labelKey)}
    </label>)}
    {children.map((field, index) => {
      const id = field.fieldId;
      const isOptionType = optionFieldTypes.has(field.type);
      return <fieldset className="stack" key={id}>
        <legend>{field.name || `${t('subtableChildFallback')} ${index + 1}`}</legend>
        <input type="hidden" name="tableChildId" value={id} />
        <input type="hidden" name={id + '-code'} value={field.code} />
        <label>{t('subtableChildName')} <input name={id + '-name'} required value={field.name} onChange={(event) =>
          updateChild(id, { name: event.target.value })} /></label>
        <label>{t('subtableChildType')} <select name={id + '-type'} value={field.type} onChange={(event) => {
          const nextType = event.target.value as TableField['type'];
          const nextOptions = optionFieldTypes.has(nextType) && field.options.length === 0
            ? [
                { value: 'opt_1', label: language === 'ja' ? '選択肢1' : '选项1', disabled: false },
                { value: 'opt_2', label: language === 'ja' ? '選択肢2' : '选项2', disabled: false },
              ]
            : field.options;
          updateChild(id, { type: nextType, options: nextOptions });
        }}>{tableFieldTypes.map((typeOption) =>
          <option key={typeOption} value={typeOption}>{componentNames[typeOption][langIndex]}</option>)}
        </select></label>
        {field.type !== 'calculation' && <label className="option">
          <input type="checkbox" name={id + '-required'} defaultChecked={field.required} /> {t('subtableChildRequired')}
        </label>}
        {fieldContract[field.type].unique && <label className="option">
          <input type="checkbox" name={id + '-unique'} defaultChecked={field.uniqueValue} /> {t('subtableChildUnique')}
        </label>}
        {isOptionType && <div className="stack">
          <span>{t('optionsHeading')}</span>
          <input type="hidden" name={id + '-options-json'} value={JSON.stringify(field.options)} />
          {field.options.map((option, optIndex) => <div key={option.value} className="inline">
            <input required aria-label={`${t('optionLabelPlaceholder')} ${optIndex + 1}`}
              value={option.label} placeholder={t('optionLabelPlaceholder')}
              onChange={(event) => updateChild(id, {
                options: field.options.map((entry, pos) => pos === optIndex ? { ...entry, label: event.target.value } : entry),
              })} />
            {field.options.length > 1 && <button type="button" onClick={() => updateChild(id, {
              options: field.options.filter((_, pos) => pos !== optIndex),
            })}>{t('removeNewOption')}</button>}
          </div>)}
          <button type="button" onClick={() => {
            const value = generateOptionValue(field.options.map((entry) => entry.value));
            updateChild(id, {
              options: [...field.options, { value, label: `${language === 'ja' ? '選択肢' : '选项'}${field.options.length + 1}`, disabled: false }],
            });
          }}>{t('addOptionBtn')}</button>
        </div>}
        {field.type === 'calculation' && <FormulaEditor name={id + '-formula'} initial={field.formula}
          fields={children.filter((child) => child.fieldId !== id)} required />}
        <button type="button" disabled={children.length <= 1} onClick={() => setChildren(children.filter(({ fieldId }) => fieldId !== id))}>
          {t('subtableRemoveChild')}
        </button>
      </fieldset>;
    })}
    <button type="button" disabled={children.length >= 25} onClick={() => {
      const code = generateUniqueCode('col', children.map((child) => child.code));
      setChildren([...children, {
        fieldId: crypto.randomUUID(),
        name: `${t('subtableChildFallback')}${children.length + 1}`,
        code,
        type: 'text',
        required: false,
        uniqueValue: false,
        formula: null,
        options: [],
      }]);
    }}>{t('subtableAddChild')}</button>
  </fieldset>;
}
