import {
  fieldContract, listFilterKind, listFilterOperators, listSummaryMethods,
  type ListFilter, type ListFilterOperator, type ListSort, type ListSummaryMethod, type SavedView, type ViewConfiguration,
} from '@suzubase/shared-types';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, json, type App, type Field, type Session } from './api';
import { useLanguage, type MessageKey } from './i18n';
import { dateTimeInputValue, normalizeInForm } from './forms';
import { LegacyViewSettings } from './legacy-view-settings';
import { RecordList, type ListPage } from './record-list';
import { type SelectorOptions } from './selector-options';
import './view-settings.css';

type EditableView = Omit<SavedView, 'id'>;
type List = NonNullable<SavedView['list']>;
const emptyList: List = { sorts: [], filters: [], match: 'all', summaries: [] };
const blank: EditableView = { name: '', columns: [], conditions: [], list: emptyList };
const widths = [100, 160, 260];

function move<T>(items: T[], from: number, to: number) {
  const result = [...items];
  const [item] = result.splice(from, 1);
  result.splice(to, 0, item);
  return result;
}

function ready({ operator, values }: ListFilter) {
  return operator === 'empty' || operator === 'nonempty' ||
    (values.length >= (operator === 'range' ? 2 : 1) && Array.from(values).every(Boolean));
}

function defaultFilter(field: Field): ListFilter {
  return { fieldId: field.fieldId, operator: listFilterOperators[listFilterKind(field.type)!][0], values: [] };
}

function FieldOptions({ fields }: { fields: Field[] }) {
  return <>{fields.map(({ fieldId, name }) => <option key={fieldId} value={fieldId}>{name}</option>)}</>;
}

function FilterValue({ field, filter, directory, onChange }: {
  field: Field; filter: ListFilter; directory?: SelectorOptions; onChange: (values: string[]) => void;
}) {
  const { t } = useLanguage();
  const kind = listFilterKind(field.type);
  if (filter.operator === 'empty' || filter.operator === 'nonempty') return null;
  if (kind === 'option') return <div role="group" aria-label={t('viewValue')} className="inline">
    {field.options.filter(({ disabled, value }) => !disabled || filter.values.includes(value)).map(({ value, label }) =>
      <label key={value}><input type="checkbox" checked={filter.values.includes(value)} onChange={(event) =>
        onChange(event.target.checked ? [...filter.values, value] : filter.values.filter((entry) => entry !== value))} />{label}</label>)}
  </div>;
  if (kind === 'user') return <label>{t('viewValue')} <select aria-label={t('viewValue')} value={filter.values[0] ?? ''}
    onChange={(event) => onChange([event.target.value])}>
    <option value="">{t('chooseOption')}</option>
    {(directory?.user ?? []).filter(({ id }) => !field.attributes?.selectorCandidates ||
      field.attributes.selectorCandidates.includes(id) || id === filter.values[0]).map(({ id, name, disabled }) =>
      <option key={id} value={id} disabled={disabled}>{name}</option>)}
  </select></label>;
  const inputType = field.type === 'datetime' ? 'datetime-local' : kind === 'date' ? 'date' : 'text';
  function input(index: number, label: MessageKey) {
    const current = filter.values[index] ?? '';
    return <label>{t(label)} <input type={inputType} inputMode={kind === 'number' ? 'decimal' : undefined}
      step={inputType === 'datetime-local' ? 1 : undefined} value={current} onChange={(event) => {
        const values = [...filter.values];
        values[index] = event.target.value;
        onChange(values);
      }} /></label>;
  }
  return filter.operator === 'range' ? <>{input(0, 'viewFrom')}{input(1, 'viewTo')}</> : input(0, 'viewValue');
}

function ViewPreview({ app, session, directory, path, body }: {
  app: App; session: Session; directory?: SelectorOptions; path: string; body: string;
}) {
  const { t } = useLanguage();
  const [page, setPage] = useState<ListPage>();
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const view = JSON.parse(body) as EditableView;
  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    setFailed(false);
    const timer = window.setTimeout(() => {
      void api<ListPage>(path, session.token, { ...json('POST', { view: JSON.parse(body) }), signal: abort.signal })
        .then((result) => { if (!abort.signal.aborted) setPage(result); })
        .catch(() => { if (!abort.signal.aborted) setFailed(true); })
        .finally(() => { if (!abort.signal.aborted) setLoading(false); });
    }, 200);
    return () => { window.clearTimeout(timer); abort.abort(); };
  }, [body, path, session.token, app.schemaVersion]);

  return <section className="view-preview stack" aria-label={t('viewPreview')}>
    <h3>{t('viewPreview')}</h3>
    {loading && <p role="status">{t('entryLoading')}</p>}
    {failed && <p role="alert">{t('viewPreviewError')}</p>}
    {!failed && page && <>
      {!page.items.length && !loading && <p>{t('viewEmpty')}</p>}
      <RecordList app={app} session={session} view={view} items={page.items} totals={page.totals} directory={directory} />
    </>}
  </section>;
}

export function ViewSettings({ app, configuration, fields, path, session, refresh, onPending, onLegacy }: {
  app: App; configuration: ViewConfiguration; fields: Field[]; path: string; session: Session;
  refresh: () => Promise<void>; onPending: (pending: boolean) => void; onLegacy: (legacy: boolean) => void;
}) {
  const { t } = useLanguage();
  const [selected, setSelected] = useState('');
  const [view, setView] = useState(blank);
  const [legacy, setLegacy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [remove, setRemove] = useState(false);
  const [notice, setNotice] = useState('');
  const [failed, setFailed] = useState(false);
  const dragging = useRef<number | undefined>(undefined);
  const [directory, setDirectory] = useState<SelectorOptions>();
  const needsDirectory = fields.some(({ type }) => type === 'user' || type === 'organization' || type === 'group');
  useEffect(() => {
    if (!needsDirectory) return;
    const abort = new AbortController();
    void api<SelectorOptions>(path + '/workflow/directory', session.token, { signal: abort.signal })
      .then((options) => { if (!abort.signal.aborted) setDirectory(options); })
      .catch(() => { if (!abort.signal.aborted) setDirectory(undefined); });
    return () => abort.abort();
  }, [needsDirectory, path, session.token]);
  const route = path + '/draft/views';
  const list = view.list ?? emptyList;
  const byId = new Map(fields.map((field) => [field.fieldId, field]));
  const sortFields = fields.filter(({ type }) => fieldContract[type].sort || type === 'calculation');
  const filterFields = fields.filter(({ type }) => listFilterKind(type));
  const columns = view.columns.filter(({ fieldId }) => byId.has(fieldId));
  const addableColumns = fields.filter(({ type, fieldId }) =>
    type !== 'layout' && type !== 'related' && !columns.some((column) => column.fieldId === fieldId));

  function select(id: string, views = configuration.views) {
    const saved = views.find((entry) => entry.id === id);
    setSelected(id);
    setRemove(false);
    setNotice('');
    onPending(false);
    if (!saved) { setView(blank); return; }
    const { id: _id, ...rest } = saved;
    const editable = rest.list ?? { ...emptyList, sorts: rest.sort ? [rest.sort] : [] };
    setView({ ...rest, list: { ...editable, filters: editable.filters.map((filter) =>
      byId.get(filter.fieldId)?.type === 'datetime'
        ? { ...filter, values: filter.values.map((value) => dateTimeInputValue(value, session.profile.timeZone)) } : filter) } });
  }

  function change(next: EditableView) {
    setView(next);
    setNotice('');
    onPending(true);
  }

  function serializeDateTime(fieldId: string, value: string) {
    try { return normalizeInForm({ ...byId.get(fieldId)!, required: false }, value, session.profile.timeZone); }
    catch { return value; }
  }

  function request(next: EditableView, preview = false) {
    const current = next.list ?? emptyList;
    return {
      ...next,
      name: preview ? next.name.trim() || t('viewNew') : next.name,
      type: 'list',
      sort: undefined,
      list: { ...current, filters: current.filters.filter((filter) => !preview || ready(filter)).map((filter) =>
        byId.get(filter.fieldId)?.type === 'datetime'
          ? { ...filter, values: filter.values.map((value) => serializeDateTime(filter.fieldId, value)) } : filter) },
    };
  }

  async function run(action: () => Promise<void>) {
    setBusy(true); setFailed(false); setNotice('');
    try { await action(); await refresh(); setNotice(t('viewSaved')); }
    catch { setFailed(true); }
    finally { setBusy(false); }
  }

  function save(event?: FormEvent, copy = false) {
    event?.preventDefault();
    const id = copy ? '' : selected;
    const name = copy ? view.name.trim().slice(0, 120 - t('viewCopyName').length) + t('viewCopyName') : view.name;
    void run(async () => {
      const result = await api<ViewConfiguration>(route + (id ? '/' + id : ''), session.token,
        json(id ? 'PUT' : 'POST', request({ ...view, name })));
      select(id || result.views.at(-1)!.id, result.views);
    });
  }

  const setList = (update: Partial<List>) => change({ ...view, list: { ...list, ...update } });
  const moveColumn = (from: number, to: number) => change({ ...view, columns: move(columns, from, to) });
  const updateSort = (index: number, sort: ListSort) => setList({ sorts: list.sorts.map((entry, i) => i === index ? sort : entry) });
  const updateFilter = (index: number, filter: ListFilter) => setList({ filters: list.filters.map((entry, i) => i === index ? filter : entry) });
  const saveable = !!view.name.trim() && list.filters.every(ready);
  const previewApp = { ...app, fields };
  return <section className="stack view-designer">
    <div className="inline spread">
      <button type="button" aria-pressed={legacy} onClick={() => { select(''); setLegacy(!legacy); onLegacy(!legacy); }}>{t('viewLegacy')}</button>
    </div>
    {legacy ? <LegacyViewSettings configuration={{ ...configuration, views: configuration.views.filter((entry) => !entry.list) }} fields={fields} workflowStates={app.workflowStates}
      path={path} session={session} refresh={refresh} /> : <>
      <div className="inline">
        <label>{t('viewChoose')} <select aria-label={t('viewChoose')} value={selected} onChange={(event) => select(event.target.value)} disabled={busy}>
          <option value="">{t('viewNew')}</option>
          {configuration.views.filter(({ type }) => type !== 'calendar').map(({ id, name }) =>
            <option key={id} value={id}>{name}{id === configuration.defaultId ? ' · ' + t('viewDefaultLabel') : ''}</option>)}
        </select></label>
        <button type="button" onClick={() => select('')} disabled={!selected || busy}>{t('viewNew')}</button>
        {selected && <>
          <button type="button" disabled={!saveable || busy} onClick={() => save(undefined, true)}>{t('viewCopy')}</button>
          <button type="button" disabled={busy} onClick={() => void run(async () => {
            await api(route + '/default', session.token, json('PUT', { viewId: selected === configuration.defaultId ? null : selected }));
          })}>{selected === configuration.defaultId ? t('viewClearDefault') : t('viewDefault')}</button>
          <button type="button" disabled={busy} onClick={() => {
            if (!remove) { setRemove(true); return; }
            void run(async () => { await api(route + '/' + selected, session.token, json('DELETE')); select(''); });
          }}>{remove ? t('viewDeleteConfirm') : t('viewDelete')}</button>
        </>}
      </div>
      <form className="stack" onSubmit={save}>
        <label>{t('viewName')} <input value={view.name} maxLength={120} required disabled={busy}
          onChange={(event) => change({ ...view, name: event.target.value })} /></label>
        <div className="view-designer-grid">
          <fieldset className="stack" disabled={busy}>
            <legend>{t('viewColumns')}</legend>
            {columns.map((column, index) => {
              const field = byId.get(column.fieldId)!;
              return <div key={column.fieldId} className="view-builder-row inline" data-view-column={column.fieldId}
                onDragOver={(event) => { if (dragging.current !== undefined) event.preventDefault(); }}
                onDrop={(event) => {
                  event.preventDefault();
                  if (dragging.current !== undefined) moveColumn(dragging.current, index);
                  dragging.current = undefined;
                }}>
                <span className="view-drag" draggable aria-label={t('viewDragColumn') + ' ' + field.name}
                  onDragStart={(event) => {
                    dragging.current = index;
                    event.dataTransfer.effectAllowed = 'move';
                    event.dataTransfer.setData('text/plain', column.fieldId);
                  }} onDragEnd={() => { dragging.current = undefined; }}>⠿</span>
                <strong>{field.name}</strong>
                <label>{t('viewWidth')} <select aria-label={t('viewWidth')} value={column.width} onChange={(event) => change({
                  ...view, columns: columns.map((entry, i) => i === index ? { ...entry, width: Number(event.target.value) } : entry),
                })}>
                  {!widths.includes(column.width) && <option value={column.width}>{column.width}</option>}
                  <option value={widths[0]}>{t('viewNarrow')}</option>
                  <option value={widths[1]}>{t('viewNormal')}</option>
                  <option value={widths[2]}>{t('viewWide')}</option>
                </select></label>
                <button type="button" disabled={index === 0} aria-label={t('up') + ' ' + field.name}
                  onClick={() => moveColumn(index, index - 1)}>↑</button>
                <button type="button" disabled={index === columns.length - 1} aria-label={t('down') + ' ' + field.name}
                  onClick={() => moveColumn(index, index + 1)}>↓</button>
                <button type="button" aria-label={t('viewRemoveColumn') + ' ' + field.name} onClick={() => change({
                  ...view, columns: columns.filter((entry) => entry.fieldId !== column.fieldId),
                  list: { ...list, summaries: list.summaries.filter(({ fieldId }) => fieldId !== column.fieldId) },
                })}>×</button>
              </div>;
            })}
            <label>{t('viewAddColumn')} <select aria-label={t('viewAddColumn')} value="" disabled={columns.length >= 100 || !addableColumns.length} onChange={(event) => {
              if (event.target.value) change({ ...view, columns: [...columns, { fieldId: event.target.value, width: widths[1] }] });
            }}><option value="">{t('chooseOption')}</option><FieldOptions fields={addableColumns} /></select></label>
          </fieldset>
          <ViewPreview app={previewApp} session={session} directory={directory} path={path + '/records/view-preview'}
            body={JSON.stringify(request(view, true))} />
        </div>
        <fieldset className="stack" disabled={busy}>
          <legend>{t('viewSort')}</legend>
          {list.sorts.map((sort, index) => {
            const field = byId.get(sort.fieldId);
            const kind = field && listFilterKind(field.type);
            const ascending = sort.direction === 'asc';
            return <div className="inline view-builder-row" key={index}>
              <label>{t('viewSortField')} <select aria-label={t('viewSortField')} value={sort.fieldId} onChange={(event) => updateSort(index, { ...sort, fieldId: event.target.value })}>
                <FieldOptions fields={sortFields.filter(({ fieldId }) => fieldId === sort.fieldId || !list.sorts.some((item) => item.fieldId === fieldId))} />
              </select></label>
              <label>{t('viewSortDirection')} <select aria-label={t('viewSortDirection')} value={sort.direction} onChange={(event) =>
                updateSort(index, { ...sort, direction: event.target.value === 'desc' ? 'desc' : 'asc' })}>
                <option value="asc">{t('viewAsc')}</option><option value="desc">{t('viewDesc')}</option>
              </select></label>
              <span>{field?.name} · {t(kind === 'date' ? ascending ? 'viewEarlier' : 'viewLater'
                : kind === 'number' ? ascending ? 'viewSmaller' : 'viewLarger' : ascending ? 'viewAsc' : 'viewDesc')}</span>
              <button type="button" aria-label={t('up')} disabled={index === 0} onClick={() => setList({ sorts: move(list.sorts, index, index - 1) })}>↑</button>
              <button type="button" aria-label={t('down')} disabled={index === list.sorts.length - 1} onClick={() => setList({ sorts: move(list.sorts, index, index + 1) })}>↓</button>
              <button type="button" aria-label={t('viewRemoveSort')} onClick={() => setList({ sorts: list.sorts.filter((_, i) => index !== i) })}>×</button>
            </div>;
          })}
          <button type="button" disabled={list.sorts.length >= 3 || sortFields.length <= list.sorts.length} onClick={() => {
            const field = sortFields.find(({ fieldId }) => !list.sorts.some((sort) => sort.fieldId === fieldId));
            if (field) setList({ sorts: [...list.sorts, { fieldId: field.fieldId, direction: 'asc' }] });
          }}>{t('viewAddSort')}</button>
        </fieldset>
        <fieldset className="stack" disabled={busy}>
          <legend>{t('viewFilters')}</legend>
          <label>{t('viewMatch')} <select aria-label={t('viewMatch')} value={list.match} onChange={(event) => setList({ match: event.target.value === 'any' ? 'any' : 'all' })}>
            <option value="all">{t('viewAll')}</option><option value="any">{t('viewAny')}</option>
          </select></label>
          {list.filters.map((filter, index) => {
            const field = byId.get(filter.fieldId);
            const kind = field && listFilterKind(field.type);
            return <div className="inline view-builder-row" key={index}>
              <label>{t('viewFilterField')} <select aria-label={t('viewFilterField')} value={filter.fieldId} onChange={(event) =>
                updateFilter(index, defaultFilter(byId.get(event.target.value)!))}><FieldOptions fields={filterFields} /></select></label>
              {field && kind && <>
                <label>{t('viewCondition')} <select aria-label={t('viewCondition')} value={filter.operator} onChange={(event) =>
                  updateFilter(index, { ...filter, operator: event.target.value as ListFilterOperator, values: [] })}>
                  {listFilterOperators[kind].map((operator) => <option key={operator} value={operator}>
                    {t(kind === 'date' && operator === 'gte' ? 'viewAfter' : kind === 'date' && operator === 'lte' ? 'viewBefore'
                      : kind === 'option' && operator === 'empty' ? 'viewUnselected' : operator)}
                  </option>)}
                </select></label>
                <FilterValue field={field} filter={filter} directory={directory} onChange={(values) => updateFilter(index, { ...filter, values })} />
              </>}
              <button type="button" aria-label={t('viewRemoveFilter')} onClick={() =>
                setList({ filters: list.filters.filter((_, i) => index !== i) })}>×</button>
            </div>;
          })}
          <button type="button" disabled={!filterFields.length || list.filters.length >= 20}
            onClick={() => setList({ filters: [...list.filters, defaultFilter(filterFields[0])] })}>{t('viewAddFilter')}</button>
        </fieldset>
        <fieldset className="stack" disabled={busy}>
          <legend>{t('viewSummaries')}</legend>
          {columns.map(({ fieldId }) => byId.get(fieldId)!).filter(({ type }) => listFilterKind(type) === 'number').map(({ fieldId, name }) =>
            <label key={fieldId}>{name} <select aria-label={name} value={list.summaries.find((entry) => entry.fieldId === fieldId)?.method ?? ''} onChange={(event) => {
              const summaries = list.summaries.filter((entry) => entry.fieldId !== fieldId);
              if (event.target.value) summaries.push({ fieldId, method: event.target.value as ListSummaryMethod });
              setList({ summaries });
            }}>
              <option value="">{t('viewSummaryNone')}</option>
              {listSummaryMethods.map((method) => <option key={method} value={method}>{t(method)}</option>)}
            </select></label>)}
        </fieldset>
        <button className="primary" disabled={busy || !saveable}>{t('viewSave')}</button>
      </form>
      {notice && <p role="status">{notice}</p>}
      {failed && <p role="alert">{t('viewError')}</p>}
    </>}
  </section>;
}
