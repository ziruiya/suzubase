import { fieldContract, type SavedView, type ViewConfiguration } from '@suzubase/shared-types';
import { useState, type FormEvent } from 'react';
import { api, json, type Field, type Session } from './api';
import { Conditions } from './conditions';
import { useLanguage } from './i18n';

const blank: Omit<SavedView, 'id'> = { name: '', columns: [], conditions: [] };

export function LegacyViewSettings({ configuration, fields, workflowStates, path, session, refresh }: {
  configuration: ViewConfiguration; fields: Field[]; workflowStates: { code: string; name: string }[]; path: string; session: Session; refresh: () => Promise<void>;
}) {
  const { t } = useLanguage();
  const [selected, setSelected] = useState('');
  const [view, setView] = useState(blank);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [remove, setRemove] = useState(false);
  const route = path + '/draft/views';

  function select(id: string, views = configuration.views) {
    const saved = views.find((entry) => entry.id === id);
    setSelected(id);
    setRemove(false);
    setView(saved ? { name: saved.name, columns: saved.columns, sort: saved.sort, conditions: saved.conditions, aggregateFields: saved.aggregateFields, workflowState: saved.workflowState, assignedToMe: saved.assignedToMe,
      pastDateFieldId: saved.pastDateFieldId, type: saved.type, calendar: saved.calendar, freezeFirstColumn: saved.freezeFirstColumn } : blank);
  }

  async function run(action: () => Promise<void>) {
    setBusy(true); setError(''); setNotice('');
    try { await action(); await refresh(); } catch { setError(t('viewError')); } finally { setBusy(false); }
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void run(async () => {
      const result = await api<ViewConfiguration>(route + (selected ? '/' + selected : ''), session.token,
        json(selected ? 'PUT' : 'POST', view));
      const id = selected || result.views.at(-1)!.id;
      select(id, result.views);
      setNotice(t('viewSaved'));
    });
  }
  return <section className="stack">
    <h3>{t('viewsTab')}</h3>
    <label>{t('viewChoose')} <select value={selected} onChange={(event) => select(event.target.value)}>
      <option value="">{t('viewNew')}</option>
      {configuration.views.map(({ id, name }) => <option key={id} value={id}>{name}{id === configuration.defaultId ? ' · ' + t('viewDefaultLabel') : ''}</option>)}
    </select></label>
    <form className="stack" onSubmit={submit}>
      <label>{t('viewName')} <input value={view.name} onChange={(event) => setView({ ...view, name: event.target.value })} maxLength={120} required /></label>
      <div className="inline">
        <label>{t('legacyViewType')} <select value={view.type ?? 'list'} onChange={(event) =>
          setView({ ...view, type: event.target.value as 'list' | 'calendar' })}>
          <option value="list">{t('legacyViewList')}</option><option value="calendar">{t('legacyViewCalendar')}</option>
        </select></label>
        <label className="option"><input type="checkbox" checked={!!view.freezeFirstColumn} onChange={(event) =>
          setView({ ...view, freezeFirstColumn: event.target.checked || undefined })} />{t('legacyFreeze')} </label>
      </div>
      {view.type === 'calendar' && <div className="inline">
        <label>{t('legacyViewDate')} <select required value={view.calendar?.dateFieldId ?? ''} onChange={(event) =>
          setView({ ...view, calendar: { dateFieldId: event.target.value, titleFieldId: view.calendar?.titleFieldId ?? '' } })}>
          <option value="">{t('chooseOption')}</option>
          {fields.filter(({ type }) => type === 'date' || type === 'datetime').map(({ fieldId, name }) =>
            <option key={fieldId} value={fieldId}>{name}</option>)}
        </select></label>
        <label>{t('legacyViewTitle')} <select required value={view.calendar?.titleFieldId ?? ''} onChange={(event) =>
          setView({ ...view, calendar: { dateFieldId: view.calendar?.dateFieldId ?? '', titleFieldId: event.target.value } })}>
          <option value="">{t('chooseOption')}</option>
          {fields.filter(({ type }) => type !== 'layout' && type !== 'table').map(({ fieldId, name }) =>
            <option key={fieldId} value={fieldId}>{name}</option>)}
        </select></label>
      </div>}
      <Conditions localized fields={fields} conditions={view.conditions} onChange={(conditions) => setView({ ...view, conditions })} />
      {!!workflowStates.length && <div className="inline">
        <label>{t('viewWorkflow')} <select value={view.workflowState ?? ''} onChange={(event) =>
          setView({ ...view, workflowState: event.target.value || undefined })}>
          <option value="">{t('legacyAnyState')}</option>
          {workflowStates.map(({ code, name }) => <option key={code} value={code}>{name}</option>)}
        </select></label>
        <label className="option"><input type="checkbox" checked={!!view.assignedToMe} onChange={(event) =>
          setView({ ...view, assignedToMe: event.target.checked || undefined })} />{t('legacyViewAssigned')} </label>
      </div>}
      {fields.some(({ type }) => type === 'date') && <label>{t('legacyOverdue')} <select value={view.pastDateFieldId ?? ''} onChange={(event) =>
        setView({ ...view, pastDateFieldId: event.target.value || undefined })}>
        <option value="">{t('legacyAnyDate')}</option>
        {fields.filter(({ type }) => type === 'date').map(({ fieldId, name }) => <option key={fieldId} value={fieldId}>{name}</option>)}
      </select></label>}
      <div className="inline">
        <label>{t('viewSortField')} <select value={view.sort?.fieldId ?? ''} onChange={(event) => setView({ ...view,
          sort: event.target.value ? { fieldId: event.target.value, direction: view.sort?.direction ?? 'asc' } : undefined })}>
          <option value="">{t('referenceSortRecordNo')}</option>
          {fields.filter(({ type }) => fieldContract[type].sort).map(({ fieldId, name }) =>
            <option key={fieldId} value={fieldId}>{name}</option>)}
        </select></label>
        {view.sort && <label>{t('viewSortDirection')} <select value={view.sort.direction} onChange={(event) =>
          setView({ ...view, sort: { fieldId: view.sort!.fieldId, direction: event.target.value as 'asc' | 'desc' } })}>
          <option value="asc">{t('viewAsc')}</option><option value="desc">{t('viewDesc')}</option>
        </select></label>}
      </div>
      <fieldset className="stack">
        <legend>{t('viewSummaries')}</legend>
        <label className="option"><input type="checkbox" checked={view.aggregateFields !== undefined} onChange={(event) =>
          setView({ ...view, aggregateFields: event.target.checked ? [] : undefined })} />{t('legacyChooseTotals')} </label>
        {view.aggregateFields && fields.filter(({ type }) => fieldContract[type].aggregate).map(({ fieldId, name }) =>
          <label className="option" key={fieldId}><input type="checkbox" checked={view.aggregateFields!.includes(fieldId)}
            disabled={view.aggregateFields!.length >= 10 && !view.aggregateFields!.includes(fieldId)} onChange={(event) => {
              const current = view.aggregateFields!;
              setView({ ...view, aggregateFields: event.target.checked ? [...current, fieldId] : current.filter((id) => id !== fieldId) });
            }} /> {name}</label>)}
      </fieldset>
      <fieldset className="stack">
        <legend>{t('viewColumns')}</legend>
        {!view.columns.length && <p>{t('legacyAllColumns')}</p>}
        {view.columns.map((column, index) => <div key={column.fieldId} className="inline">
          <strong>{fields.find(({ fieldId }) => fieldId === column.fieldId)?.name ?? t('conditionMissingField')}</strong>
          <label>{t('viewWidth')} <input type="number" min={80} max={800} required value={column.width} onChange={(event) =>
            setView({ ...view, columns: view.columns.map((entry) =>
              entry.fieldId === column.fieldId ? { ...entry, width: event.target.valueAsNumber } : entry) })} /></label>
          <button type="button" disabled={index === 0} onClick={() => {
            const columns = [...view.columns];
            [columns[index - 1], columns[index]] = [columns[index], columns[index - 1]];
            setView({ ...view, columns });
          }}>{t('up')}</button>
          <button type="button" onClick={() => setView({ ...view, columns: view.columns.filter((entry) =>
            entry.fieldId !== column.fieldId) })}>{t('viewRemoveColumn')}</button>
        </div>)}
        <label>{t('viewAddColumn')} <select value="" onChange={(event) => {
          if (event.target.value) setView({ ...view, columns: [...view.columns, { fieldId: event.target.value, width: 160 }] });
        }}>
          <option value="">{t('chooseOption')}</option>
          {fields.filter(({ fieldId, type }) => type !== 'layout' && !view.columns.some((entry) => entry.fieldId === fieldId))
            .map(({ fieldId, name }) => <option key={fieldId} value={fieldId}>{name}</option>)}
        </select></label>
      </fieldset>
      <button type="submit" disabled={busy}>{t('viewSave')}</button>
    </form>
    {selected && <div className="inline">
      <button type="button" disabled={busy} onClick={() => void run(async () => {
        await api(route + '/default', session.token, json('PUT', { viewId: selected === configuration.defaultId ? null : selected }));
        setNotice(t('legacyDefaultSaved'));
      })}>{selected === configuration.defaultId ? t('viewClearDefault') : t('viewDefault')}</button>
      <button type="button" disabled={busy} onClick={() => {
        if (!remove) { setRemove(true); return; }
        void run(async () => { await api(route + '/' + selected, session.token, json('DELETE')); select(''); });
      }}>{remove ? t('viewDeleteConfirm') : t('viewDelete')}</button>
    </div>}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
