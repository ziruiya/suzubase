import { useEffect, useState, type FormEvent } from 'react';
import { api, appPath, json, message, type App, type Session } from './api';

// Q6: the app's "Customization & integrations" surface. It groups the
// existing token / automation / notification surfaces and hosts the two
// R6B additions: the app webhook configuration (T8) and bulk delete (F4).
// Plugin packages and JavaScript customization are explicit non-goals of
// the product and are stated as such here (frozen scope decisions).

type Endpoint = { id: string; name: string; url: string };
type WebhookConfig = { endpointId: string | null; events: string[]; enabled: boolean; ruleIds: Record<string, string> };
const webhookEvents = ['record.created', 'record.updated', 'record.deleted', 'workflow.transitioned', 'workflow.rejected'] as const;

function WebhookPanel({ app, session }: { app: App; session: Session }) {
  const { token } = session;
  const base = appPath(app.id);
  const [endpoints, setEndpoints] = useState<Endpoint[]>([]);
  const [config, setConfig] = useState<WebhookConfig>();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    const abort = new AbortController();
    void api<Endpoint[]>(base + '/automation/webhook-endpoints', token, { signal: abort.signal }).then(setEndpoints)
      .catch((error) => { if (!abort.signal.aborted) setError(message(error)); });
    void api<WebhookConfig>(base + '/webhook-config', token, { signal: abort.signal }).then(setConfig)
      .catch((error) => { if (!abort.signal.aborted) setError(message(error)); });
    return () => abort.abort();
  }, [base, token]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setError(''); setNotice('');
    try {
      const saved = await api<WebhookConfig>(base + '/webhook-config', token, json('PUT', {
        endpointId: data.get('endpointId'),
        events: webhookEvents.filter((eventName) => data.has('event:' + eventName)),
        enabled: data.has('enabled'),
      }));
      setConfig(saved);
      setNotice('Webhook configuration saved. Deliveries run through the automation engine and are signed with the endpoint secret (kintone webhooks have no secret; this product signs — receivers should verify the signature).');
    } catch (error) {
      setError(message(error));
    }
  }

  return <form className="stack" onSubmit={(event) => void save(event)}>
    <h3>App webhook</h3>
    <p className="muted">Send record and workflow events to one endpoint of this application.
      Endpoints (URL, secret, validation) are managed under Automation → Webhook endpoints.</p>
    {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    <label>Endpoint <select name="endpointId" required value={config?.endpointId ?? ''} onChange={(event) =>
      setConfig((current) => current ? { ...current, endpointId: event.target.value } : current)}>
      <option value="">Choose an endpoint</option>
      {endpoints.map((endpoint) => <option key={endpoint.id} value={endpoint.id}>{endpoint.name} · {endpoint.url}</option>)}
    </select></label>
    <fieldset><legend>Events</legend>
      {webhookEvents.map((eventName) => <label key={eventName} className="option">
        <input type="checkbox" name={'event:' + eventName} defaultChecked={config?.events.includes(eventName)} /> {eventName}
      </label>)}
    </fieldset>
    <label className="option"><input type="checkbox" name="enabled" defaultChecked={config?.enabled} /> Enabled</label>
    <button className="primary">Save webhook configuration</button>
  </form>;
}

type BulkTask = {
  id: string; total: number; done: number; status: string; conditionSummary: string;
  failed: { recordId: string; error: string }[]; createdAt: string; completedAt: string | null;
};

function BulkDeletePanel({ app, session }: { app: App; session: Session }) {
  const { token } = session;
  const base = appPath(app.id) + '/bulk-delete';
  const [enabled, setEnabled] = useState<boolean>();
  const [tasks, setTasks] = useState<BulkTask[]>([]);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  async function loadTasks() {
    try { setTasks(await api<BulkTask[]>(base + '/tasks', token)); } catch { setTasks([]); }
  }
  useEffect(() => {
    void api<App>(appPath(app.id), token).then((fresh) => setEnabled(Boolean(fresh.bulkDeleteEnabled)));
    void loadTasks();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app.id, token]);

  async function toggle(next: boolean) {
    setError('');
    try {
      await api(base + '/settings', token, json('PUT', { enabled: next }));
      setEnabled(next);
      setNotice(next ? 'Bulk delete enabled for this application.' : 'Bulk delete disabled. Its API now answers 404, like a feature that does not exist.');
      if (next) await loadTasks();
    } catch (error) { setError(message(error)); }
  }
  async function createTask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setError(''); setNotice('');
    try {
      const ids = String(data.get('recordIds') ?? '').split(/[\s,]+/).filter(Boolean);
      const task = await api<BulkTask>(base + '/tasks', token, json('POST', {
        recordIds: ids, conditionSummary: data.get('conditionSummary'),
      }));
      setNotice(`Task created with ${task.total} records frozen. Review the count before executing — deletion cannot be undone beyond the recycle bin.`);
      await loadTasks();
    } catch (error) { setError(message(error)); }
  }
  async function runTask(taskId: string, retry: boolean) {
    setError(''); setNotice('');
    try {
      const task = await api<BulkTask>(base + '/tasks/' + taskId + (retry ? '/retry' : '/execute'), token, json('POST'));
      setNotice(`Task ${task.status}: ${task.done}/${task.total} deleted, ${task.failed.length} failed.`);
      await loadTasks();
    } catch (error) { setError(message(error)); }
  }

  return <div className="stack">
    <h3>Bulk delete</h3>
    <p className="muted">Off by default. While off, the bulk-delete API answers 404 exactly like a missing feature.
      A task freezes its record set at creation; execution re-checks every record through the normal delete path and reports per-record results.</p>
    {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    <label className="option"><input type="checkbox" checked={enabled ?? false} disabled={enabled === undefined}
      onChange={(event) => void toggle(event.target.checked)} /> Enable bulk delete for this application</label>
    {enabled && <>
      <form className="stack" onSubmit={(event) => void createTask(event)}>
        <label>Record IDs (one per line, at most 5000) <textarea name="recordIds" required rows={5} /></label>
        <label>How was this set chosen? <input name="conditionSummary" required maxLength={500}
          placeholder="e.g. List view ‘Old inquiries’ exported 2026-12-01" /></label>
        <button>Create task (freezes the record set)</button>
      </form>
      <ul className="plain stack">{tasks.map((task) => <li key={task.id} className="stack">
        <span>{new Date(task.createdAt).toLocaleString()} · {task.conditionSummary} · {task.done}/{task.total} · <strong>{task.status}</strong></span>
        {task.failed.length > 0 && <details><summary>{task.failed.length} failures</summary>
          <ul>{task.failed.map((failure) => <li key={failure.recordId}>{failure.recordId} — {failure.error}</li>)}</ul></details>}
        <span className="inline">
          {task.status !== 'completed' && <button onClick={() => void runTask(task.id, false)}>Execute task</button>}
          {task.failed.length > 0 && task.status !== 'completed' && <button onClick={() => void runTask(task.id, true)}>Retry failed only</button>}
        </span>
      </li>)}</ul>
    </>}
  </div>;
}

export function IntegrationsPanel({ app, session, openTab }: {
  app: App; session: Session; openTab: (tab: string) => void;
}) {
  return <div className="stack">
    <p className="muted">Everything that connects this application to other systems, in one place.</p>
    <ul className="plain stack">
      <li><button type="button" onClick={() => openTab('Import / export')}>API tokens</button>
        <span className="muted"> — issue and revoke this app's API tokens (in Import / export). Token actions: view, create, edit, delete, manage, and workflow:execute for workflow transitions. Notification, automation and migration APIs stay session-only.</span></li>
      <li><button type="button" onClick={() => openTab('Automation')}>Automation & webhook endpoints</button>
        <span className="muted"> — rules, schedules and the webhook endpoints used below.</span></li>
      <li><button type="button" onClick={() => openTab('Notifications')}>Notification rules</button>
        <span className="muted"> — who gets notified about this app's records.</span></li>
    </ul>
    <WebhookPanel app={app} session={session} />
    <BulkDeletePanel app={app} session={session} />
    <details><summary>Plugins and JavaScript customization</summary>
      <p>SuzuBase does not run kintone plugin packages (.zip) or kintone JavaScript API customizations,
        and there is no plugin marketplace. This is a deliberate product decision: extensions are built
        as first-party features so they stay inside the permission, audit and backup model.</p>
    </details>
  </div>;
}
