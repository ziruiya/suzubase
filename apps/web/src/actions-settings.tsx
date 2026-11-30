import type { AppRecordAction } from '@suzubase/shared-types';
import { useEffect, useState } from 'react';
import { api, appPath, json, message, type App, type AppSummary, type Field, type Session } from './api';

type DraftAction = {
  id?: string; name: string; targetAppId: string;
  mappings: { targetFieldId: string; kind: 'field' | 'constant'; fieldId: string; value: string }[];
};

const writable = (field: Field) => field.editable && !['table', 'calculation', 'layout'].includes(field.type);

/** R1-06 record action buttons: draft-scoped editor; buttons go live on publish. */
export function ActionsSettings({ app, session, fields }: { app: App; session: Session; fields: Field[] }) {
  const { token } = session;
  const path = appPath(app.id);
  const [apps, setApps] = useState<AppSummary[]>([]);
  const [actions, setActions] = useState<DraftAction[]>([]);
  const [targetFields, setTargetFields] = useState<Record<string, Field[]>>({});
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void api<AppSummary[]>('/apps', token).then(setApps).catch((cause) => setError(message(cause)));
    void api<AppRecordAction[]>(path + '/draft/actions', token).then((saved) => setActions(saved.map((action) => ({
      id: action.id, name: action.name, targetAppId: action.targetAppId,
      mappings: action.mappings.map((mapping) => ({
        targetFieldId: mapping.targetFieldId,
        kind: mapping.source.kind,
        fieldId: mapping.source.kind === 'field' ? mapping.source.fieldId : '',
        value: mapping.source.kind === 'constant' ? mapping.source.value : '',
      })),
    })))).catch((cause) => setError(message(cause)));
  }, []);

  async function loadTargetFields(appId: string) {
    if (!appId || targetFields[appId]) return;
    try {
      const target = await api<App>(appPath(appId), token);
      setTargetFields((current) => ({ ...current, [appId]: target.fields.filter(writable) }));
    } catch (cause) {
      setError(message(cause));
    }
  }

  function update(index: number, change: Partial<DraftAction>) {
    setActions((current) => current.map((action, at) => at === index ? { ...action, ...change } : action));
  }

  async function save() {
    setBusy(true); setError(''); setNotice('');
    try {
      const saved = await api<AppRecordAction[]>(path + '/draft/actions', token, json('PUT', {
        actions: actions.map((action) => ({
          ...(action.id && { id: action.id }),
          name: action.name, targetAppId: action.targetAppId,
          mappings: action.mappings.filter(({ targetFieldId }) => targetFieldId).map((mapping) => ({
            targetFieldId: mapping.targetFieldId,
            source: mapping.kind === 'field' ? { kind: 'field', fieldId: mapping.fieldId } : { kind: 'constant', value: mapping.value },
          })),
        })),
      }));
      setNotice('Saved to the schema draft (' + saved.length + ' actions). Publish the app to make the buttons live.');
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }

  return <section className="stack">
    <h3>Record action buttons</h3>
    <p className="muted">A button on this app's record page opens the target app's create form prefilled from the record. Nothing is saved until the user confirms there.</p>
    {actions.map((action, index) => <fieldset className="stack" key={index}>
      <legend>Action {index + 1}</legend>
      <label>Button label <input value={action.name} maxLength={120} required
        onChange={(event) => update(index, { name: event.target.value })} /></label>
      <label>Target application <select value={action.targetAppId} onChange={(event) => {
        update(index, { targetAppId: event.target.value, mappings: [] });
        void loadTargetFields(event.target.value);
      }}>
        <option value="">Choose an application</option>
        {apps.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select></label>
      {action.targetAppId && <>
        {action.mappings.map((mapping, mappingIndex) => <div className="inline" key={mappingIndex}>
          <label>Target field <select value={mapping.targetFieldId} onChange={(event) => {
            const mappings = action.mappings.map((entry, at) => at === mappingIndex ? { ...entry, targetFieldId: event.target.value } : entry);
            update(index, { mappings });
          }}>
            <option value="">Choose a field</option>
            {(targetFields[action.targetAppId] ?? []).map(({ fieldId, name }) => <option key={fieldId} value={fieldId}>{name}</option>)}
          </select></label>
          <label>Source <select value={mapping.kind} onChange={(event) => {
            const mappings = action.mappings.map((entry, at) => at === mappingIndex
              ? { ...entry, kind: event.target.value as 'field' | 'constant' } : entry);
            update(index, { mappings });
          }}>
            <option value="field">Record field</option><option value="constant">Constant</option>
          </select></label>
          {mapping.kind === 'field'
            ? <label>Source field <select value={mapping.fieldId} onChange={(event) => {
                const mappings = action.mappings.map((entry, at) => at === mappingIndex ? { ...entry, fieldId: event.target.value } : entry);
                update(index, { mappings });
              }}>
                <option value="">Choose a field</option>
                {fields.filter(({ type }) => type !== 'layout' && type !== 'table').map(({ fieldId, name }) =>
                  <option key={fieldId} value={fieldId}>{name}</option>)}
              </select></label>
            : <label>Value <input value={mapping.value} onChange={(event) => {
                const mappings = action.mappings.map((entry, at) => at === mappingIndex ? { ...entry, value: event.target.value } : entry);
                update(index, { mappings });
              }} /></label>}
          <button type="button" onClick={() => update(index, { mappings: action.mappings.filter((_, at) => at !== mappingIndex) })}>Remove mapping</button>
        </div>)}
        <button type="button" onClick={() => {
          void loadTargetFields(action.targetAppId);
          update(index, { mappings: [...action.mappings, { targetFieldId: '', kind: 'field', fieldId: '', value: '' }] });
        }}>Add mapping</button>
      </>}
      <button type="button" onClick={() => setActions((current) => current.filter((_, at) => at !== index))}>Delete action</button>
    </fieldset>)}
    <div className="inline">
      <button type="button" disabled={busy} onClick={() => setActions((current) => [...current, { name: '', targetAppId: '', mappings: [] }])}>Add action</button>
      <button type="button" className="primary" disabled={busy} onClick={() => void save()}>Save actions to draft</button>
    </div>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
