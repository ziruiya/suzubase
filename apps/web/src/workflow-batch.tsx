import { useLanguage, type MessageKey } from './i18n';
import { useEffect, useState, type FormEvent } from 'react';
import type { WorkflowDefinition } from '@suzubase/shared-types';
import { api, appPath, json, message, type App, type Session } from './api';

type Row = { id: string; revision: number; recordNo: string };
type BatchOutcome = {
  recordId: string; status: 'done' | 'already_done' | 'countersign_pending' | 'failed';
  revision?: number; error?: string;
  countersign?: { status: string; agreed: string[]; pending: string[] };
};
type Settings = { enabled: boolean; versions: { version: number; status: string }[] };

const statusLabel: Record<BatchOutcome['status'], MessageKey> = {
  done: 'f1BatchStatusAdvanced',
  already_done: 'f1BatchStatusAlreadyDone',
  countersign_pending: 'f1BatchStatusCountersignPending',
  failed: 'f1BatchStatusFailed',
};

/** K10: batch workflow execution over the records shown in the list. */
export function WorkflowBatch({ app, rows, session, close }: {
  app: App; rows: Row[]; session: Session; close: () => void;
}) {
  const { t } = useLanguage();
  const { token } = session;
  const base = appPath(app.id);
  const [definition, setDefinition] = useState<WorkflowDefinition>();
  const [actionId, setActionId] = useState('');
  const [comment, setComment] = useState('');
  const [selection, setSelection] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [results, setResults] = useState<(BatchOutcome & { recordNo: string })[]>([]);
  const [summary, setSummary] = useState('');

  useEffect(() => {
    const abort = new AbortController();
    void (async () => {
      const settings = await api<Settings>(base + '/workflow', token, { signal: abort.signal });
      const published = settings.versions.filter(({ status }) => status === 'published')
        .sort((a, b) => b.version - a.version)[0];
      if (published) {
        setDefinition(await api<WorkflowDefinition>(base + '/workflow/versions/' + published.version, token,
          { signal: abort.signal }));
      }
    })().catch((error) => { if (!abort.signal.aborted) setError(message(error)); });
    return () => abort.abort();
  }, [base, token]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!actionId || !selection.length) return;
    setBusy(true); setError(''); setResults([]); setSummary('');
    try {
      const items = selection.flatMap((id) => {
        const row = rows.find((row) => row.id === id);
        // B2-F X-W9: batch items carry the shared comment under the same
        // server contract as single execution; a required-mode action
        // fails per item when the comment is absent.
        return row ? [{ recordId: row.id, revision: row.revision, ...(comment.trim() && { comment: comment.trim() }) }] : [];
      });
      const outcome = await api<{ results: BatchOutcome[]; summary: { done: number; alreadyDone: number; countersignPending: number; failed: number } }>(
        base + '/workflow/batch-actions', token, json('POST', { actionId, items }));
      setResults(outcome.results.map((result) => ({
        ...result, recordNo: rows.find(({ id }) => id === result.recordId)?.recordNo ?? result.recordId,
      })));
      setSummary(t('f1BatchWorkflowSummary', {
        done: outcome.summary.done,
        alreadyDone: outcome.summary.alreadyDone,
        pending: outcome.summary.countersignPending,
        failed: outcome.summary.failed,
      }));
      setSelection([]);
    } catch (error) {
      setError(message(error));
    } finally {
      setBusy(false);
    }
  }

  return <section className="panel stack" aria-label={t('f1BatchWorkflow')}>
    <div className="inline spread"><h2>{t('f1BatchWorkflow')}</h2><button onClick={close}>{t('f1Close')}</button></div>
    {!definition ? <p role="status">{error || t('f1NoPublishedWorkflow')}</p> : <form className="stack" onSubmit={(event) => void submit(event)}>
      <fieldset className="stack" disabled={busy}><legend>{t('f1DisplayedRecords')}</legend>
        {rows.slice(0, 100).map(({ id, recordNo }) => <label key={id} className="option">
          <input type="checkbox" checked={selection.includes(id)} onChange={(event) =>
            setSelection((current) => event.target.checked ? [...current, id] : current.filter((value) => value !== id))} /> {t('viewRecord')} {recordNo}
        </label>)}
      </fieldset>
      <label>{t('f1WorkflowAction')} <select value={actionId} required onChange={(event) => setActionId(event.target.value)}>
        <option value="">{t('f1ChooseAction')}</option>
        {definition.actions.map((action) => <option key={action.id} value={action.id}>
          {action.name} ({definition.states.find(({ id }) => id === action.fromStateId)?.name} → {
            definition.states.find(({ id }) => id === action.toStateId)?.name}){action.executorMode === 'all' ? t('f1CountersignSuffix') : ''}
        </option>)}
      </select></label>
      {(() => {
        const selected = definition.actions.find(({ id }) => id === actionId);
        if (!selected || selected.commentMode === 'disabled') return null;
        return <label>{t('f1cApprovalComment')}{selected.commentMode === 'required' && <span aria-hidden="true"> *</span>}
          <textarea value={comment} maxLength={2000} required={selected.commentMode === 'required'}
            onChange={(event) => setComment(event.target.value)} /></label>;
      })()}
      <p className="muted">{t('f1BatchWorkflowHelp')}</p>
      <button type="submit" disabled={!actionId || !selection.length || busy ||
        (definition.actions.find(({ id }) => id === actionId)?.commentMode === 'required' && !comment.trim())}>{t('f1RunSelected')}</button>
    </form>}
    {error && <p role="alert">{error}</p>}
    {summary && <p role="status">{summary}</p>}
    {results.length > 0 && <ul aria-label={t('f1BatchWorkflowResults')}>{results.map((outcome) =>
      <li key={outcome.recordId}>{t('viewRecord')} {outcome.recordNo} · {t(statusLabel[outcome.status])}{outcome.error ? ' — ' + outcome.error : ''}</li>)}</ul>}
  </section>;
}
