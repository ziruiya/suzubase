import { useLanguage, type Translate } from './i18n';
import { useRef, useState, type FormEvent } from 'react';
import { api, json, message, type App, type Session } from './api';
import type { SelectorOptions } from './selector-options';
import { normalizeInForm, RuntimeField } from './forms';
import { Turnstile, useSampleSiteKey } from './turnstile';

type Row = { id: string; revision: number; recordNo: string };
type Outcome = { id: string; status: number; error?: unknown };

function resultMessage(outcome: Outcome, t: Translate) {
  if (outcome.status === 200) return t('f1BatchSaved');
  if (outcome.status === 409) return t('f1BatchConflict');
  if (outcome.status === 403 || outcome.status === 404) return t('f1ApiNoAccess');
  const error = outcome.error;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') return error.message;
  return t('f1BatchValidationFailed');
}

export function BulkEdit({ app, path, rows, session, done, close, directory }: {
  app: App; directory?: SelectorOptions; path: string; rows: Row[]; session: Session; done: () => Promise<void>; close: () => void;
}) {
  const { t } = useLanguage();
  const [selection, setSelection] = useState<string[]>([]);
  const [fieldId, setFieldId] = useState('');
  const [value, setValue] = useState('');
  const [clear, setClear] = useState(false);
  const [pending, setPending] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [results, setResults] = useState<(Outcome & { recordNo: string })[]>([]);
  const fields = app.fields.filter(({ editable }) => editable);
  const field = fields.find((field) => field.fieldId === fieldId);
  const guest = session.profile.sampleGuest === true;
  const siteKey = useSampleSiteKey(guest);
  const turnstileToken = useRef<string | null>(null);
  const [turnstileReset, setTurnstileReset] = useState(0);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!field || !selection.length) return;
    if (guest && !turnstileToken.current) { setError(t('f1cTurnstileRequired')); return; }
    setBusy(true); setError(''); setResults([]);
    try {
      const selected = selection.flatMap((id) => {
        const row = rows.find((row) => row.id === id);
        return row ? [row] : [];
      });
      const { results } = await api<{ results: Outcome[] }>(path + '/batch', session.token, {
        ...json('PATCH', {
          fieldId, value: clear ? null : normalizeInForm(field, value, session.profile.timeZone), items: selected.map(({ id, revision }) => ({ id, revision })),
        }),
        ...(guest ? { headers: { 'x-turnstile-token': turnstileToken.current! } } : {}),
      });
      if (guest) { turnstileToken.current = null; setTurnstileReset((n) => n + 1); }
      setResults(results.map((outcome) => ({ ...outcome, recordNo: selected.find(({ id }) => id === outcome.id)!.recordNo })));
      setSelection([]);
      await done();
    } catch (error) {
      setError(message(error));
    } finally {
      setBusy(false);
    }
  }

  return <section className="panel stack" aria-label={t('f1BulkEdit')}>
    <div className="inline spread"><h2>{t('f1BulkEdit')}</h2><button onClick={close}>{t('f1CloseBatchEdit')}</button></div>
    <form className="stack" onSubmit={(event) => void submit(event)}>
      <fieldset className="stack" disabled={busy}><legend>{t('f1DisplayedRecords')}</legend>
        {rows.slice(0, 100).map(({ id, recordNo }) => <label key={id} className="option">
          <input type="checkbox" checked={selection.includes(id)} onChange={(event) =>
            setSelection((current) => event.target.checked ? [...current, id] : current.filter((value) => value !== id))} /> {t('viewRecord')} {recordNo}
        </label>)}
      </fieldset>
      <label>{t('f1FieldToEdit')} <select value={fieldId} required onChange={(event) => {
        setFieldId(event.target.value); setValue(''); setPending(false);
      }}>
        <option value="">{t('f1ChooseField')}</option>
        {fields.map(({ fieldId, name }) => <option key={fieldId} value={fieldId}>{name}</option>)}
      </select></label>
      {field && <div className="stack">
        <label className="option"><input type="checkbox" checked={clear} onChange={(event) => setClear(event.target.checked)} /> {t('f1ClearField')}</label>
        {!clear && <>
          <label htmlFor={'field-' + field.fieldId} id={'field-' + field.fieldId + '-label'}>{t('f1NewFieldValue', { name: field.name })}</label>
          <RuntimeField key={field.fieldId} field={field} value={value} onChange={setValue} onPending={(names) => setPending(names.length > 0)}
            session={session} app={app} disabled={busy} directory={directory} translate={t} />
        </>}
      </div>}
      {guest && siteKey && <Turnstile siteKey={siteKey} resetSignal={turnstileReset}
        onToken={(token) => { turnstileToken.current = token; }} />}
      <button type="submit" disabled={!field || !selection.length || busy || pending && !clear}>{t('f1UpdateSelected')}</button>
    </form>
    {error && <p role="alert">{error}</p>}
    {results.length > 0 && <ul aria-label={t('f1BatchResults')}>{results.map((outcome) =>
      <li key={outcome.id}>{t('viewRecord')} {outcome.recordNo} · {resultMessage(outcome, t)}</li>)}</ul>}
  </section>;
}
