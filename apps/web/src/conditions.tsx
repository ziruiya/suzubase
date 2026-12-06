import { fieldContract, type ViewCondition } from '@suzubase/shared-types';
import type { Field } from './api';
import { useLanguage } from './i18n';

const operators = [
  ['eq', 'condEq'],
  ['ne', 'condNe'],
  ['empty', 'condEmpty'],
  ['nonempty', 'condNonempty'],
  ['current-user', 'condCurrentUser'],
  ['current-user-group', 'condCurrentUserGroup'],
] as const;

export function Conditions({ conditions, fields, onChange }: {
  conditions: ViewCondition[]; fields: Field[]; onChange: (conditions: ViewCondition[]) => void;
}) {
  const { t } = useLanguage();
  const eligible = fields.filter(({ type }) => fieldContract[type].filter);
  function edit(index: number, fieldId: string, operator: ViewCondition['operator'], value = '') {
    const condition: ViewCondition = operator === 'eq' || operator === 'ne' ? { fieldId, operator, value } : { fieldId, operator };
    onChange(conditions.map((current, i) => i === index ? condition : current));
  }
  return <fieldset className="stack">
    <legend>{t('conditionsLegend')}</legend>
    {conditions.map((condition, index) => {
      const field = eligible.find(({ fieldId }) => fieldId === condition.fieldId);
      return <div className="inline" key={index}>
        <label>{t('conditionField')} <select aria-label={t('conditionField')} value={condition.fieldId} onChange={(event) => edit(index, event.target.value, 'eq')}>
          {!field && <option value={condition.fieldId}>{t('conditionMissingField')}</option>}
          {eligible.map(({ fieldId, name }) => <option key={fieldId} value={fieldId}>{name}</option>)}
        </select></label>
        <label>{t('conditionOperator')} <select value={condition.operator} onChange={(event) =>
          edit(index, condition.fieldId, event.target.value as ViewCondition['operator'], 'value' in condition ? condition.value : '')}>
          {operators.filter(([key]) => key === 'current-user' ? field?.type === 'user' :
            key === 'current-user-group' ? field?.type === 'group' : true)
            .map(([key, messageKey]) => <option key={key} value={key}>{t(messageKey)}</option>)}
        </select></label>
        {'value' in condition && <label>{t('conditionValue')} <input value={condition.value}
          onChange={(event) => edit(index, condition.fieldId, condition.operator, event.target.value)} /></label>}
        <button type="button" onClick={() => onChange(conditions.filter((_, i) => i !== index))}>{t('conditionRemove')}</button>
      </div>;
    })}
    <button type="button" disabled={!eligible.length || conditions.length >= 20}
      onClick={() => onChange([...conditions, { fieldId: eligible[0].fieldId, operator: 'eq', value: '' }])}>{t('conditionAdd')}</button>
  </fieldset>;
}
