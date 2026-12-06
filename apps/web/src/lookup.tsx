import { useEffect, useRef, useState } from 'react';
import { fieldContract, isRecordInput, type LookupConfiguration, type RecordData, type RecordResponse, type ReferencePresentation } from '@suzubase/shared-types';
import { Conditions } from './conditions';
import { api, appPath, json, message, type App, type AppSummary, type Field } from './api';
import { useLanguage } from './i18n';

export function LookupSettings({ token, fields, initial, currentAppId }: {
  token: string; fields: Field[]; initial?: LookupConfiguration | null; currentAppId?: string;
}) {
  const { t } = useLanguage();
  const [apps, setApps] = useState<AppSummary[]>([]);
  const [source, setSource] = useState<Field[]>([]);
  const [appId, setAppId] = useState(initial?.appId ?? '');
  const [key, setKey] = useState(initial?.keyFieldId ?? '');
  const [localKey, setLocalKey] = useState(initial?.localKeyFieldId ?? '');
  const [copies, setCopies] = useState(initial?.copies ?? [{ sourceFieldId: '', targetFieldId: '' }]);
  const [presentation, setPresentation] = useState<ReferencePresentation>(initial ?? {});
  const [error, setError] = useState('');
  useEffect(() => {
    void api<AppSummary[]>('/apps', token).then((list) =>
      setApps(currentAppId ? list.filter((entry) => entry.id !== currentAppId) : list),
    ).catch((error) => setError(message(error)));
  }, [token, currentAppId]);
  useEffect(() => {
    let active = true;
    if (appId) void api<App>(appPath(appId), token).then(({ fields }) => {
      if (active) setSource(fields);
    }).catch((error) => { if (active) setError(message(error)); });
    return () => { active = false; };
  }, [appId, token]);
  const keyType = source.find(({ fieldId }) => fieldId === key)?.type;
  return <fieldset className="stack">
    <legend>{t('lookupTitle')}</legend>
    <input name="lookup" type="hidden" value={JSON.stringify({ ...presentation, appId, keyFieldId: key, localKeyFieldId: localKey, copies })} />
    {apps.length === 0 && !error && <p className="muted">{t('lookupNoOtherApps')}</p>}
    <label>{t('lookupTargetApp')} <select required value={appId} onChange={(event) => {
      setAppId(event.target.value); setPresentation({}); setSource([]); setKey(''); setLocalKey('');
      setCopies([{ sourceFieldId: '', targetFieldId: '' }]); setError('');
    }}><option value="">{t('lookupSelectApp')}</option>{apps.map((app) => <option key={app.id} value={app.id}>{app.name}</option>)}</select></label>
    <label>{t('lookupTargetKey')} <select required value={key} onChange={(event) => { setKey(event.target.value); setLocalKey(''); }}>
      <option value="">{t('lookupSelectKey')}</option>{source.map((field) =>
        <option key={field.fieldId} value={field.fieldId} disabled={!field.uniqueValue}>{field.name}{!field.uniqueValue && `（${t('lookupRequiresUnique')}）`}</option>)}
    </select></label>
    <label>{t('lookupLocalKey')} <select required value={localKey} onChange={(event) => setLocalKey(event.target.value)}>
      <option value="">{t('lookupSelectLocalKey')}</option>{fields.filter(({ type }) => type === keyType)
        .map((field) => <option key={field.fieldId} value={field.fieldId}>{field.name}</option>)}
    </select></label>
    <p className="muted">{t('lookupCopyNote')}</p>
    {copies.map((copy, index) => {
      const sourceType = source.find(({ fieldId }) => fieldId === copy.sourceFieldId)?.type;
      return <div className="inline" key={index}>
        <label>{t('lookupCopyFrom')} <select required value={copy.sourceFieldId} onChange={(event) =>
          setCopies(copies.map((entry, position) => position === index ? { sourceFieldId: event.target.value, targetFieldId: '' } : entry))}>
          <option value="">{t('lookupSelectSource')}</option>{source.filter(({ type }) => isRecordInput(type) && type !== 'attachment')
            .map((field) => <option key={field.fieldId} value={field.fieldId}>{field.name}</option>)}
        </select></label>
        <label>{t('lookupCopyTo')} <select required value={copy.targetFieldId} onChange={(event) =>
          setCopies(copies.map((entry, position) => position === index ? { ...entry, targetFieldId: event.target.value } : entry))}>
          <option value="">{t('lookupSelectTarget')}</option>{fields.filter((field) =>
            field.type === sourceType && field.fieldId !== localKey && !field.uniqueValue && !field.required)
            .map((field) => <option key={field.fieldId} value={field.fieldId}>{field.name}</option>)}
        </select></label>
        {copies.length > 1 && <button type="button" onClick={() => setCopies(copies.filter((_, position) => position !== index))}>{t('lookupRemoveCopy')}</button>}
      </div>;
    })}
    <button type="button" onClick={() => setCopies([...copies, { sourceFieldId: '', targetFieldId: '' }])}>{t('lookupAddCopy')}</button>
    {source.length > 0 && <ReferenceSettings fields={source} value={presentation} onChange={setPresentation} />}
    {error && <p role="alert">{error}</p>}
  </fieldset>;
}

export function ReferenceSettings({ fields, value, onChange }: {
  fields: Field[]; value: ReferencePresentation; onChange: (value: ReferencePresentation) => void;
}) {
  const { t } = useLanguage();
  return <fieldset className="stack">
    <legend>{t('referenceDisplayTitle')}</legend>
    <label>{t('referenceDisplayFields')} <select multiple value={value.displayFieldIds ?? []} onChange={(event) =>
      onChange({ ...value, displayFieldIds: Array.from(event.target.selectedOptions, (option) => option.value) })}>
      {fields.filter(({ type }) => !['layout', 'attachment', 'lookup', 'related', 'table'].includes(type)).map((field) =>
        <option key={field.fieldId} value={field.fieldId}>{field.name}</option>)}
    </select></label>
    <div className="inline">
      <label>{t('referenceSortField')} <select value={value.sort?.fieldId ?? ''} onChange={(event) => onChange({
        ...value, sort: event.target.value ? { fieldId: event.target.value, direction: 'asc' } : undefined,
      })}>
        <option value="">{t('referenceSortRecordNo')}</option>{fields.filter(({ type }) => fieldContract[type].sort).map((field) =>
          <option key={field.fieldId} value={field.fieldId}>{field.name}</option>)}
      </select></label>
      {value.sort && <label>{t('referenceSortDirection')} <select value={value.sort.direction} onChange={(event) => onChange({
        ...value, sort: { fieldId: value.sort!.fieldId, direction: event.target.value === 'desc' ? 'desc' : 'asc' },
      })}><option value="asc">{t('referenceSortAsc')}</option><option value="desc">{t('referenceSortDesc')}</option></select></label>}
    </div>
    <Conditions conditions={value.conditions ?? []} fields={fields} onChange={(conditions) => onChange({ ...value, conditions })} />
  </fieldset>;
}

type ReferencePage = { columns: { fieldId: string; name: string }[]; items: RecordData[]; next: string | null };

export function ReferenceSelector({ path, token, fieldId, keyFieldId, recordId, select, close }: {
  path: string; token: string; fieldId: string; keyFieldId: string; recordId?: string;
  select: (value: string) => void; close: () => void;
}) {
  const { t } = useLanguage();
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState({ query: '', after: undefined as string | undefined });
  const [page, setPage] = useState<ReferencePage>();
  const [error, setError] = useState('');
  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    const abort = new AbortController();
    const params = new URLSearchParams({ fieldId, query: search.query });
    if (recordId) params.set('recordId', recordId);
    if (search.after) params.set('after', search.after);
    void api<ReferencePage>(path + '?' + params, token, { signal: abort.signal })
      .then(setPage).catch((error) => { if (!abort.signal.aborted) setError(message(error)); });
    return () => abort.abort();
  }, [path, token, fieldId, recordId, search]);
  function submit(after?: string) {
    setPage(undefined); setError(''); setSearch({ query: after ? search.query : query, after });
  }
  return <dialog ref={dialog} className="reference-selector" aria-label={t('f1ChooseReference')} onCancel={close}>
    <div className="stack">
      <div className="inline spread"><h2>{t('f1ChooseReference')}</h2><button type="button" onClick={close}>{t('f1Cancel')}</button></div>
      <div className="inline">
        <label>{t('f1cSearchByRefKey')} <input value={query} onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); submit(); } }} /></label>
        <button type="button" onClick={() => submit()}>{t('f1cSearch')}</button>
      </div>
      {error ? <p role="alert">{error}</p> : !page ? <p role="status">{t('f1Loading')}</p> : <>
        {page.items.length === 0 && <p>{t('f1NoRecordsFound')}</p>}
        <ul className="plain stack">{page.items.map((item) => <li key={item[keyFieldId]} className="panel stack">
          <dl>{page.columns.map(({ fieldId, name }) => <div key={fieldId} className="value-row">
            <dt>{name}</dt><dd>{item[fieldId] ?? '—'}</dd>
          </div>)}</dl>
          <button type="button" onClick={() => select(item[keyFieldId])}>{t('f1cSelect')}</button>
        </li>)}</ul>
        {page.next && <button type="button" onClick={() => submit(page.next!)}>{t('f1NextPage')}</button>}
      </>}
    </div>
  </dialog>;
}

type Changes = { fieldId: string; name: string; current: string | null; incoming: string | null }[];
type Refresh = { changes: Changes; confirmation: string; revision: number };

export function LookupChanges({ changes, compare }: { changes: Changes; compare?: boolean }) {
  return <dl>{changes.map((change) => <div key={change.fieldId} className="value-row">
    <dt>{change.name}</dt>
    <dd>{compare && <>{change.current ?? '—'} → </>}{change.incoming ?? '—'}</dd>
  </div>)}</dl>;
}

export function LookupRefresh({ path, token, onSaved }: { path: string; token: string; onSaved: (record: RecordResponse) => void }) {
  const { t } = useLanguage();
  const [preview, setPreview] = useState<Refresh>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function run() {
    setBusy(true);
    setError('');
    try {
      if (preview) {
        const record = await api<RecordResponse>(path, token, json('POST', {
          confirmation: preview.confirmation, revision: preview.revision,
        }));
        onSaved(record);
        setPreview(undefined);
      } else setPreview(await api<Refresh>(path, token));
    } catch (error) {
      setError(message(error));
      setPreview(undefined);
    } finally {
      setBusy(false);
    }
  }
  return <div className="stack">
    {preview && <LookupChanges changes={preview.changes} compare />}
    <div className="inline">
      <button type="button" disabled={busy} onClick={() => void run()}>{preview ? t('f1cApplyRefresh') : t('f1cCheckRefresh')}</button>
      {preview && <button type="button" disabled={busy} onClick={() => setPreview(undefined)}>{t('f1Cancel')}</button>}
    </div>
    {error && <p role="alert">{error}</p>}
  </div>;
}

export function LookupPreview({ path, token, fieldId, value, recordId, disabled, actionLabel }: {
  path: string; token: string; fieldId: string; value: string; recordId?: string; disabled: boolean; actionLabel?: string;
}) {
  const { t } = useLanguage();
  const [preview, setPreview] = useState<{ value: string; changes: Changes }>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  return <div className="stack">
    <button type="button" disabled={disabled || busy || !value} onClick={() => {
      setBusy(true);
      setError('');
      void api<{ changes: Changes }>(path, token, json('POST', { fieldId, key: value, recordId }))
        .then(({ changes }) => setPreview({ value, changes })).catch((error) => { setPreview(undefined); setError(message(error)); })
        .finally(() => setBusy(false));
    }}>{actionLabel ?? t('fetchLookup')}</button>
    {preview?.value === value && <LookupChanges changes={preview.changes} />}
    {error && <p role="alert">{error}</p>}
  </div>;
}
