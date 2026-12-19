import { useRef, useState } from 'react';
import { useDraggable } from '@dnd-kit/core';
import {
  categoryOrder, componentCatalog, parseOptionLines, quickAddTypes, suggestQuickAddType,
  type CategoryKey, type ComponentDefinition,
} from './component-catalog';
import { componentCategories, useLanguage } from './i18n';

export type QuickAddHandler = (name: string, item: ComponentDefinition, optionLabels: string[]) => Promise<boolean>;

const optionBearingTypes = new Set(['select', 'radio', 'checkbox', 'multiselect']);

function QuickAddBar({ busy, onQuickAdd }: { busy: boolean; onQuickAdd: QuickAddHandler }) {
  const { language, t } = useLanguage();
  const [name, setName] = useState('');
  const [itemId, setItemId] = useState<string>('common-text');
  const [optionsText, setOptionsText] = useState('');
  const [nameError, setNameError] = useState(false);
  const manualTypeRef = useRef(false);
  const composingRef = useRef(false);
  const submittingRef = useRef(false);
  const nameInputRef = useRef<HTMLInputElement>(null);

  const item = quickAddTypes.find((entry) => entry.id === itemId) ?? quickAddTypes[0];
  const showOptions = optionBearingTypes.has(item.type) && item.preset !== 'single-check';

  function changeName(value: string) {
    setName(value);
    setNameError(false);
    if (!manualTypeRef.current) {
      const suggested = suggestQuickAddType(value);
      if (suggested && suggested !== itemId) setItemId(suggested);
    }
  }

  async function submit() {
    const trimmed = name.trim();
    if (!trimmed) {
      setNameError(true);
      nameInputRef.current?.focus();
      return;
    }
    if (submittingRef.current || busy) return;
    submittingRef.current = true;
    try {
      const optionLabels = showOptions ? parseOptionLines(optionsText).labels : [];
      const added = await onQuickAdd(trimmed, item, optionLabels);
      if (added) {
        setName('');
        setOptionsText('');
        manualTypeRef.current = false;
        nameInputRef.current?.focus();
      }
    } finally {
      submittingRef.current = false;
    }
  }

  const composing = (event: { nativeEvent: { isComposing: boolean }; keyCode: number }) =>
    composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229;

  return <section className="quick-add" aria-label={t('quickAddTitle')}>
    <input ref={nameInputRef} value={name} maxLength={128} aria-label={t('quickAddNameLabel')} aria-invalid={nameError || undefined}
      placeholder={t('quickAddNamePlaceholder')}
      onChange={(event) => changeName(event.target.value)}
      onCompositionStart={() => { composingRef.current = true; }}
      onCompositionEnd={() => { composingRef.current = false; }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          if (composing(event)) return;
          event.preventDefault();
          void submit();
        }
      }} />
    <select value={itemId} aria-label={t('quickAddTypeLabel')} onChange={(event) => { manualTypeRef.current = true; setItemId(event.target.value); }}>
      {quickAddTypes.map((entry) => <option key={entry.id} value={entry.id}>{entry.name[language]}</option>)}
    </select>
    <button type="button" className="primary" disabled={busy} onClick={() => void submit()}>{t('quickAddBtn')}</button>
    {showOptions && <textarea value={optionsText} rows={4} aria-label={t('quickAddOptionsLabel')} placeholder={t('quickAddOptionsHint')}
      onChange={(event) => setOptionsText(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          void submit();
        }
      }} />}
    {showOptions && <div className="quick-add-options-actions">
      <button type="button" className="primary" disabled={busy} onClick={() => void submit()}>{t('quickAddOptionsConfirm')}</button>
      <small className="muted">{t('quickAddOptionsShortcutHint')}</small>
    </div>}
    {nameError && <p className="error" role="alert">{t('quickAddNameRequired')}</p>}
  </section>;
}

function PaletteItem({ item, busy, onAdd }: {
  item: ComponentDefinition; busy: boolean; onAdd: (item: ComponentDefinition) => void;
}) {
  const { language, t } = useLanguage();
  const { setNodeRef, attributes, listeners, isDragging } = useDraggable({
    id: 'palette:' + item.id,
    data: { source: { kind: 'palette', item } },
    disabled: busy,
  });

  return <button type="button" ref={setNodeRef} {...attributes} {...listeners}
    className={'palette-item' + (isDragging ? ' is-dragging' : '')}
    data-component={item.id}
    data-field-type={item.type}
    title={t('addComponentHint')}
    disabled={busy}
    onClick={() => onAdd(item)}>
    <span className="palette-icon" aria-hidden="true">{item.icon}</span>
    <span className="palette-text">
      <strong className="palette-name">{item.name[language]}</strong>
      <small className="palette-desc">{item.description[language]}</small>
    </span>
  </button>;
}

export function ComponentPanel({ busy, onAdd, onQuickAdd }: {
  busy: boolean; onAdd: (item: ComponentDefinition) => void; onQuickAdd: QuickAddHandler;
}) {
  const { language, t } = useLanguage();
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<Record<CategoryKey, boolean>>({
    common: true,
    input: false,
    selection: false,
    integration: false,
    layout: false,
    system: false,
  });

  const normalized = query.trim().toLowerCase();
  const langIndex = language === 'ja' ? 0 : 1;

  const filteredByCategory = categoryOrder.map((category) => {
    const items = componentCatalog.filter((item) => {
      if (item.category !== category) return false;
      if (!normalized) return true;
      return item.name[language].toLowerCase().includes(normalized) ||
        item.description[language].toLowerCase().includes(normalized);
    });
    return { category, items };
  }).filter(({ items }) => items.length > 0);

  return <aside className="component-panel stack" aria-label={t('componentPanelTitle')}>
    <div className="stack component-panel-header">
      <h3>{t('componentPanelTitle')}</h3>
      <QuickAddBar busy={busy} onQuickAdd={onQuickAdd} />
      <label className="component-search">
        <span className="sr-only">{t('componentSearchLabel')}</span>
        <input type="search" value={query} onChange={(event) => setQuery(event.target.value)}
          placeholder={t('componentSearchPlaceholder')} aria-label={t('componentSearchLabel')} />
      </label>
    </div>
    {filteredByCategory.length === 0
      ? <p className="muted">{t('noComponentsFound')}</p>
      : <div className="component-categories stack">
        {filteredByCategory.map(({ category, items }) => {
          const isExpanded = normalized ? true : open[category];
          return <section key={category} className="component-category" data-category={category}>
            <button type="button" className="category-toggle" aria-expanded={isExpanded}
              onClick={() => setOpen((prev) => ({ ...prev, [category]: !prev[category] }))}>
              <span>{componentCategories[category][langIndex]}</span>
              <span className="category-meta">{items.length} · {isExpanded ? '▾' : '▸'}</span>
            </button>
            {isExpanded && <div className="category-items stack">
              {items.map((item) => <PaletteItem key={item.id} item={item} busy={busy} onAdd={onAdd} />)}
            </div>}
          </section>;
        })}
      </div>}
    {/* CORE-B3 (S15): the five system values are displayed separately and
        are NOT palette items -- every record carries them automatically,
        so the author never rebuilds them and nothing here pretends to be
        a placeable part. Rendered as plain rows on purpose: no drag, no
        click, no fake capability. */}
    <section className="system-fields" aria-label={t('systemFieldsTitle')}>
      <h4>{t('systemFieldsTitle')}</h4>
      <p className="muted">{t('systemFieldsNote')}</p>
      <ul className="system-fields-list">
        {(['sysRecordNumber', 'sysCreatedBy', 'sysCreatedAt', 'sysUpdatedBy', 'sysUpdatedAt'] as const).map((key) => (
          <li key={key} className="system-field-item">
            <span>{t(key)}</span>
            <span className="badge">{t('autoBadge')}</span>
          </li>
        ))}
      </ul>
    </section>
  </aside>;
}
