// BATCH3-A U3-02: the shared proposal item list. C7 (app structure)
// and X-AI4 (process settings) render their proposals through this
// one component: add / modify items are adoptable checkboxes,
// unchanged items are shown for context and can never be adopted,
// landed items show their draft reference.
import { useLanguage } from './i18n';

export interface ProposalItemView {
  id: string;
  change: 'add' | 'modify' | 'unchanged';
  title: string;
  rationale: {
    text: string;
    refs: { label: string; appId?: string; recordId?: string; fieldCode?: string; source?: string }[];
  };
  sourceRef?: string;
  landed?: boolean;
  landedRef?: string;
}

export function ProposalItems({ items, selected, onToggle }: {
  items: ProposalItemView[];
  selected?: Set<string>;
  onToggle?: (id: string, checked: boolean) => void;
}) {
  const { t } = useLanguage();
  return (
    <ul className="stack">
      {items.map((item) => (
        <li key={item.id}>
          <label>
            {onToggle && item.change !== 'unchanged' && !item.landed ? (
              <input
                type="checkbox"
                checked={selected?.has(item.id) ?? false}
                onChange={(event) => onToggle(item.id, event.target.checked)}
              />
            ) : null}
            <strong>
              {item.change === 'add' ? t('b3aChangeAdd') : item.change === 'modify' ? t('b3aChangeModify') : t('b3aChangeUnchanged')}
            </strong>
            {' '}{item.title}
            {item.landed ? <span> — {t('b3aLanded')}{item.landedRef ? ` (${item.landedRef})` : ''}</span> : null}
          </label>
          <p>{item.rationale.text}</p>
          {item.rationale.refs.length ? (
            <ul>
              {item.rationale.refs.map((ref, index) => (
                <li key={index}>
                  {ref.label}
                  {ref.fieldCode ? ` · ${ref.fieldCode}` : ''}
                  {ref.source ? ` · ${ref.source}` : ''}
                </li>
              ))}
            </ul>
          ) : null}
          {item.sourceRef ? <p>{item.sourceRef}</p> : null}
        </li>
      ))}
    </ul>
  );
}
