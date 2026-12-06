import { useLanguage } from './i18n';
import { useEffect, useState } from 'react';
import type { ViewCondition } from '@suzubase/shared-types';
import { api, json, message, type AppSummary, type Field, type Session } from './api';
import { Conditions } from './conditions';

type RecordItem = {
  id: string; recordNo: string; updatedAt: string; data: Record<string, string>;
};
type SearchPage = { items: RecordItem[]; nextCursor: string | null };

// O3 (R7-F): standalone condition search. Condition groups are OR-ed,
// conditions inside a group are AND-ed — the server evaluates them with
// the same evaluator as saved views, so a single group is exactly a view.
// A single-group search can be saved as a view through the existing
// draft-view + publish flow.
export function ConditionSearchPage({ session, back, onOpen }: {
  session: Session; back: () => void; onOpen: (appId: string, recordId: string) => void;
}) {
  const { t } = useLanguage();
  const { token } = session;
  const [apps, setApps] = useState<AppSummary[]>([]);
  const [appId, setAppId] = useState('');
  const [fields, setFields] = useState<Field[]>([]);
  const [groups, setGroups] = useState<ViewCondition[][]>([[]]);
  const [page, setPage] = useState<SearchPage>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [viewName, setViewName] = useState('');

  useEffect(() => {
    const abort = new AbortController();
    void api<AppSummary[]>('/apps', token, { signal: abort.signal }).then(setApps)
      .catch((error) => { if (!abort.signal.aborted) setError(message(error)); });
    return () => abort.abort();
  }, [token]);

  useEffect(() => {
    if (!appId) { setFields([]); return; }
    const abort = new AbortController();
    void api<{ fields: Field[] }>('/apps/' + appId, token, { signal: abort.signal })
      .then((app) => { if (!abort.signal.aborted) { setFields(app.fields ?? []); setGroups([[]]); setPage(undefined); } })
      .catch((error) => { if (!abort.signal.aborted) setError(message(error)); });
    return () => abort.abort();
  }, [appId, token]);

  const activeGroups = groups.filter((group) => group.length);
  async function search(after?: string) {
    if (!appId) { setError(t('f1ChooseAnApp')); return; }
    if (!activeGroups.length) { setError(t('f1ConditionRequired')); return; }
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await api<SearchPage>('/apps/' + appId + '/records/condition-search', token,
        json('POST', { groups: activeGroups.map((conditions) => ({ conditions })), after, limit: 50 }));
      setPage((current) => after && current ? { items: [...current.items, ...result.items], nextCursor: result.nextCursor } : result);
    } catch (error) { setError(message(error)); } finally { setBusy(false); }
  }

  async function saveAsView() {
    if (activeGroups.length !== 1) return;
    const name = viewName.trim();
    if (!name) { setError(t('f1ViewNameRequired')); return; }
    setBusy(true); setError(''); setNotice('');
    try {
      const columns = fields.slice(0, 8).map(({ fieldId }) => ({ fieldId, width: 160 }));
      await api('/apps/' + appId + '/draft/views', token, json('POST', { name, columns, conditions: activeGroups[0] }));
      await api('/apps/' + appId + '/publish', token, json('POST', {}));
      setNotice(t('f1SearchViewSaved', { name }));
    } catch (error) { setError(message(error)); } finally { setBusy(false); }
  }

  const titleField = fields.find(({ type }) => type === 'text');
  return <section className="stack" aria-label={t('f1ConditionSearch')}>
    <div className="inline spread"><h2>{t('f1ConditionSearch')}</h2>
      <button type="button" onClick={back}>{t('f1Back')}</button></div>
    <p>{t('f1ConditionSearchHelp')}</p>
    <label>{t('f1Application')} <select value={appId} onChange={(event) => setAppId(event.target.value)}>
      <option value="">{t('f1ChooseAnApp')}</option>
      {apps.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
    </select></label>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {appId && <>
      {groups.map((group, index) => <div className="panel stack" key={index}>
        <div className="inline spread"><strong>{t('f1SearchGroup', { number: index + 1 })}</strong>
          {groups.length > 1 && <button type="button" onClick={() => setGroups(groups.filter((_, i) => i !== index))}>{t('f1RemoveSearchGroup')}</button>}</div>
        <Conditions conditions={group} fields={fields}
          onChange={(next) => setGroups(groups.map((current, i) => i === index ? next : current))} />
      </div>)}
      <div className="inline">
        <button type="button" disabled={groups.length >= 5} onClick={() => setGroups([...groups, []])}>{t('f1AddOrGroup')}</button>
        <button type="button" disabled={busy} onClick={() => void search()}>{t('f1Search')}</button>
      </div>
      {page && <>
        <p>{t('f1RecordsFound', { count: page.items.length })}</p>
        <ul className="plain stack">{page.items.map((item) => <li className="panel inline spread" key={item.id}>
          <span>#{item.recordNo} · {titleField ? item.data[titleField.fieldId] || t('f1NoTitle') : item.id}</span>
          <button type="button" onClick={() => onOpen(appId, item.id)}>{t('f1Open')}</button>
        </li>)}</ul>
        {page.nextCursor && <button type="button" disabled={busy} onClick={() => void search(page.nextCursor!)}>{t('f1More')}</button>}
        <div className="inline">
          <label>{t('viewName')} <input value={viewName} onChange={(event) => setViewName(event.target.value)} /></label>
          <button type="button" disabled={busy || activeGroups.length !== 1} onClick={() => void saveAsView()}>{t('f1SaveAsView')}</button>
          {activeGroups.length > 1 && <small>{t('f1SingleGroupOnly')}</small>}
        </div>
      </>}
    </>}
  </section>;
}
