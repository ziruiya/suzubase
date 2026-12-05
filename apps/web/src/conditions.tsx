import { fieldContract, type ViewCondition } from '@suzubase/shared-types';
import type { Field } from './api';
import { useLanguage } from './i18n';

const operators = [
  ['eq', 'Equals', 'condEq'],
  ['ne', 'Does not equal', 'condNe'],
  ['empty', 'Is empty', 'condEmpty'],
  ['nonempty', 'Is not empty', 'condNonempty'],
  ['current-user', 'Current user', 'condCurrentUser'],
  ['current-user-group', 'Current user’s groups', 'condCurrentUserGroup'],
] as const;

export function Conditions({ conditions, fields, onChange, localized = false }: {
  conditions: ViewCondition[]; fields: Field[]; onChange: (conditions: ViewCondition[]) => void; localized?: boolean;
}) {
  const { t } = useLanguage();
  const eligible = fields.filter(({ type }) => fieldContract[type].filter);
  function edit(index: number, fieldId: string, operator: ViewCondition['operator'], value = '') {
    const condition: ViewCondition = operator === 'eq' || operator === 'ne' ? { fieldId, operator, value } : { fieldId, operator };
    onChange(conditions.map((current, i) => i === index ? condition : current));
  }
  return <fieldset className="stack">
    <legend>{localized ? t('conditionsLegend') : 'Conditions (all must match)'}</legend>
    {conditions.map((condition, index) => {
      const field = eligible.find(({ fieldId }) => fieldId === condition.fieldId);
      return <div className="inline" key={index}>
        <label>{localized ? t('conditionField') : 'Field'} <select aria-label={localized ? t('conditionField') : 'Condition field'} value={condition.fieldId} onChange={(event) => edit(index, event.target.value, 'eq')}>
          {!field && <option value={condition.fieldId}>{localized ? t('conditionMissingField') : 'Missing field'}</option>}
          {eligible.map(({ fieldId, name }) => <option key={fieldId} value={fieldId}>{name}</option>)}
        </select></label>
        <label>{localized ? t('conditionOperator') : 'Operator'} <select value={condition.operator} onChange={(event) =>
          edit(index, condition.fieldId, event.target.value as ViewCondition['operator'], 'value' in condition ? condition.value : '')}>
          {operators.filter(([key]) => key === 'current-user' ? field?.type === 'user' :
            key === 'current-user-group' ? field?.type === 'group' : true)
            .map(([key, label, messageKey]) => <option key={key} value={key}>{localized ? t(messageKey) : label}</option>)}
        </select></label>
        {'value' in condition && <label>{localized ? t('conditionValue') : 'Value'} <input value={condition.value}
          onChange={(event) => edit(index, condition.fieldId, condition.operator, event.target.value)} /></label>}
        <button type="button" onClick={() => onChange(conditions.filter((_, i) => i !== index))}>{localized ? t('conditionRemove') : 'Remove condition'}</button>
      </div>;
    })}
    <button type="button" disabled={!eligible.length || conditions.length >= 20}
      onClick={() => onChange([...conditions, { fieldId: eligible[0].fieldId, operator: 'eq', value: '' }])}>{localized ? t('conditionAdd') : 'Add condition'}</button>
  </fieldset>;
}
