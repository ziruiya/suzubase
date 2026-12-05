import { useState } from 'react';
import { useDraggable } from '@dnd-kit/core';
import { categoryOrder, componentCatalog, type CategoryKey, type ComponentDefinition } from './component-catalog';
import { componentCategories, useLanguage } from './i18n';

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

export function ComponentPanel({ busy, onAdd }: {
  busy: boolean; onAdd: (item: ComponentDefinition) => void;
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
  </aside>;
}
