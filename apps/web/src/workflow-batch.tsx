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

const statusLabel: Record<BatchOutcome['status'], string> = {
  done: 'Advanced',
  already_done: 'Already in the target state (not applied twice)',
  countersign_pending: 'Countersign vote recorded — waiting for the remaining approvers',
  failed: 'Failed',
};

/** K10: batch workflow execution over the records shown in the list. */
export function WorkflowBatch({ app, rows, session, close }: {
  app: App; rows: Row[]; session: Session; close: () => void;
}) {
  const { token } = session;
  const base = appPath(app.id);
  const [definition, setDefinition] = useState<WorkflowDefinition>();
  const [actionId, setActionId] = useState('');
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
        return row ? [{ recordId: row.id, revision: row.revision }] : [];
      });
      const outcome = await api<{ results: BatchOutcome[]; summary: { done: number; alreadyDone: number; countersignPending: number; failed: number } }>(
        base + '/workflow/batch-actions', token, json('POST', { actionId, items }));
      setResults(outcome.results.map((result) => ({
        ...result, recordNo: rows.find(({ id }) => id === result.recordId)?.recordNo ?? result.recordId,
      })));
      setSummary(`${outcome.summary.done} advanced · ${outcome.summary.alreadyDone} already done · ` +
        `${outcome.summary.countersignPending} countersign pending · ${outcome.summary.failed} failed`);
      setSelection([]);
    } catch (error) {
      setError(message(error));
    } finally {
      setBusy(false);
    }
  }

  return <section className="panel stack" aria-label="Batch workflow actions">
    <div className="inline spread"><h2>Batch workflow actions</h2><button onClick={close}>Close</button></div>
    {!definition ? <p role="status">{error || 'No published workflow for this application.'}</p> : <form className="stack" onSubmit={(event) => void submit(event)}>
      <fieldset className="stack" disabled={busy}><legend>Displayed records</legend>
        {rows.slice(0, 100).map(({ id, recordNo }) => <label key={id} className="option">
          <input type="checkbox" checked={selection.includes(id)} onChange={(event) =>
            setSelection((current) => event.target.checked ? [...current, id] : current.filter((value) => value !== id))} /> Record {recordNo}
        </label>)}
      </fieldset>
      <label>Action <select value={actionId} required onChange={(event) => setActionId(event.target.value)}>
        <option value="">Choose an action</option>
        {definition.actions.map((action) => <option key={action.id} value={action.id}>
          {action.name} ({definition.states.find(({ id }) => id === action.fromStateId)?.name} → {
            definition.states.find(({ id }) => id === action.toStateId)?.name}){action.executorMode === 'all' ? ' · countersign' : ''}
        </option>)}
      </select></label>
      <p className="muted">Every record is re-checked on its own: permissions, conditions and countersign
        rules apply exactly as for a single execution. Records already in the target state are reported, never advanced twice.</p>
      <button type="submit" disabled={!actionId || !selection.length || busy}>Run for selected records</button>
    </form>}
    {error && <p role="alert">{error}</p>}
    {summary && <p role="status">{summary}</p>}
    {results.length > 0 && <ul aria-label="Batch workflow results">{results.map((outcome) =>
      <li key={outcome.recordId}>Record {outcome.recordNo} · {statusLabel[outcome.status]}{outcome.error ? ' — ' + outcome.error : ''}</li>)}</ul>}
  </section>;
}
