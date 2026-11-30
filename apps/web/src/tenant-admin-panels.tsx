import { useEffect, useState, type FormEvent } from 'react';
import { api, download, json, message, type Session } from './api';

// R6B tenant-level panels for the Directory screen: app groups (M6), API
// token overview (T6), login history + audit log (T5), permission
// overview (M7). All endpoints are tenant-admin only on the server.

type PanelProps = { session: Session };

function useLoad<T>(path: string, token: string, deps: unknown[] = []) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    void api<T>(path, token, { signal: abort.signal }).then(setData)
      .catch((error) => { if (!abort.signal.aborted) setError(message(error)); });
    return () => abort.abort();
  }, [path, token, tick, ...deps]);
  return { data, error, reload: () => setTick((value) => value + 1) };
}

export function AppGroupsPanel({ session }: PanelProps) {
  const { token } = session;
  const { data, error, reload } = useLoad<{ groups: { id: string; name: string }[]; apps: { id: string; name: string; groupId: string | null }[] }>(
    '/tenant/app-groups', token);
  const [notice, setNotice] = useState('');
  async function act(operation: () => Promise<unknown>) {
    setNotice('');
    try { await operation(); reload(); setNotice('Saved.'); } catch (error) { setNotice(message(error)); }
  }
  return <div className="stack">
    <p className="muted">App groups only organize the application list. A group never grants or removes access.</p>
    {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    <form className="inline" onSubmit={(event) => {
      event.preventDefault();
      const form = event.currentTarget;
      void act(async () => {
        await api('/tenant/app-groups', token, json('POST', { name: new FormData(form).get('name') }));
        form.reset();
      });
    }}>
      <label>New app group <input name="name" required maxLength={120} /></label><button>Create group</button>
    </form>
    {data?.groups.map((group) => <details className="panel" key={group.id}><summary>{group.name}</summary>
      <div className="stack">
        <form className="inline" onSubmit={(event) => {
          event.preventDefault();
          void act(() => api('/tenant/app-groups/' + group.id, token, json('PATCH', { name: new FormData(event.currentTarget).get('name') })));
        }}>
          <label>Name <input name="name" required defaultValue={group.name} /></label><button>Rename</button>
        </form>
        <ul className="plain">{data.apps.filter(({ groupId }) => groupId === group.id)
          .map((app) => <li key={app.id}>{app.name}</li>)}</ul>
        <button onClick={() => {
          if (window.confirm('Delete app group ' + group.name + '? Its apps become ungrouped.')) {
            void act(() => api('/tenant/app-groups/' + group.id, token, { method: 'DELETE' }));
          }
        }}>Delete group</button>
      </div>
    </details>)}
    <fieldset className="stack"><legend>Assign applications</legend>
      {data?.apps.map((app) => <label key={app.id} className="inline">{app.name} <select value={app.groupId ?? ''}
        onChange={(event) => void act(() => api('/tenant/app-groups/apps/' + app.id, token,
          json('PUT', { groupId: event.target.value || null })))}>
        <option value="">Ungrouped</option>
        {data.groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
      </select></label>)}
    </fieldset>
  </div>;
}

type TokenRow = {
  id: string; appId: string; appName: string; issuerName: string; label: string;
  actions: string[]; createdAt: string; revokedAt: string | null;
};

export function TokensPanel({ session }: PanelProps) {
  const { token } = session;
  const { data, error, reload } = useLoad<{ tokens: TokenRow[] }>('/tenant/tokens', token);
  const [notice, setNotice] = useState('');
  const active = data?.tokens.filter(({ revokedAt }) => !revokedAt).length ?? 0;
  return <div className="stack">
    <p className="muted">Every API token issued in this tenant. Revoking all tokens is the emergency stop for API access; it is written to the audit log.</p>
    {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    <div className="inline"><span>{active} active tokens</span>
      <button className="danger" disabled={!active} onClick={() => {
        if (window.confirm('Revoke ALL active API tokens in this tenant?')) {
          void api<{ revoked: number }>('/tenant/tokens/revoke-all', token, json('POST'))
            .then(({ revoked }) => { setNotice(revoked + ' tokens revoked.'); reload(); })
            .catch((error) => setNotice(message(error)));
        }
      }}>Revoke all tokens</button></div>
    <ul className="plain stack">{data?.tokens.map((row) => <li key={row.id}>
      <strong>{row.label || '(no label)'}</strong> · {row.appName} · issued by {row.issuerName} · {row.actions.join(', ')}
      <span className="muted"> · {new Date(row.createdAt).toLocaleString()}{row.revokedAt ? ' · revoked ' + new Date(row.revokedAt).toLocaleString() : ' · active'}</span>
    </li>)}</ul>
  </div>;
}

type LoginRow = {
  id: string; loginName: string; userName: string | null; success: boolean;
  ip: string | null; userAgent: string | null; createdAt: string;
};

export function LoginHistoryPanel({ session }: PanelProps) {
  const { token } = session;
  const [filter, setFilter] = useState('');
  const [after, setAfter] = useState<string>();
  const path = '/tenant/login-events?' + new URLSearchParams({
    ...(filter ? { success: filter } : {}), ...(after ? { after } : {}),
  });
  const { data, error } = useLoad<{ items: LoginRow[]; next: string | null }>(path, token, [filter, after]);
  return <div className="stack">
    <p className="muted">Successful and failed sign-ins for accounts in this tenant, kept for 180 days.</p>
    <label>Result <select value={filter} onChange={(event) => { setFilter(event.target.value); setAfter(undefined); }}>
      <option value="">All</option><option value="true">Success</option><option value="false">Failure</option>
    </select></label>
    {error && <p role="alert">{error}</p>}
    <ul className="plain stack">{data?.items.map((row) => <li key={row.id}>
      {new Date(row.createdAt).toLocaleString()} · {row.userName ?? row.loginName} · {row.success ? 'Success' : 'Failure'}
      <span className="muted"> · {row.ip ?? ''}</span>
    </li>)}</ul>
    {after && <button onClick={() => setAfter(undefined)}>First page</button>}
    {data?.next && <button onClick={() => setAfter(data.next!)}>Next page</button>}
  </div>;
}

type AuditRow = {
  id: string; actorName?: string; actorId: string; action: string;
  targetType: string | null; targetId: string | null; detail: Record<string, unknown>; createdAt: string;
};

export function AuditLogPanel({ session }: PanelProps) {
  const { token } = session;
  const [action, setAction] = useState('');
  const [after, setAfter] = useState<string>();
  const query = new URLSearchParams({ ...(action ? { action } : {}), ...(after ? { after } : {}) });
  const { data, error } = useLoad<{ items: AuditRow[]; next: string | null }>('/tenant/audit-events?' + query, token, [action, after]);
  return <div className="stack">
    <p className="muted">Tenant management audit trail, kept for 365 days. Viewing this log and exporting it are themselves audited. Details never contain field values, passwords or token secrets.</p>
    <div className="inline">
      <form className="inline" onSubmit={(event) => {
        event.preventDefault();
        setAfter(undefined);
        setAction(String(new FormData(event.currentTarget).get('action') ?? ''));
      }}>
        <label>Action <input name="action" placeholder="e.g. tenant.tokens.revoke_all" /></label><button>Filter</button>
      </form>
      <button onClick={() => void download('/tenant/audit-events/export' + (action ? '?action=' + encodeURIComponent(action) : ''),
        token, 'audit-log.csv').catch((error) => setAction(message(error)))}>Export CSV</button>
    </div>
    {error && <p role="alert">{error}</p>}
    <ul className="plain stack">{data?.items.map((row) => <li key={row.id}>
      {new Date(row.createdAt).toLocaleString()} · {row.actorName ?? row.actorId} · <code>{row.action}</code>
      {row.targetType && <span className="muted"> · {row.targetType} {row.targetId}</span>}
    </li>)}</ul>
    {after && <button onClick={() => setAfter(undefined)}>First page</button>}
    {data?.next && <button onClick={() => setAfter(data.next!)}>Next page</button>}
  </div>;
}

type Overview = {
  subjects: {
    userId: string; userName: string; disabled: boolean;
    apps: {
      appId: string; appName: string; groupId: string | null;
      effective: Record<string, unknown> | null;
      configured: { app: unknown[]; record: unknown[]; field: unknown[] };
    }[];
  }[];
};

export function PermissionOverviewPanel({ session, members, organizations }: PanelProps & {
  members: { id: string; label: string }[]; organizations: { id: string; name: string }[];
}) {
  const { token } = session;
  const [subject, setSubject] = useState('');
  const [overview, setOverview] = useState<Overview>();
  const [error, setError] = useState('');
  async function lookup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    const [kind, id] = subject.split(':');
    if (!id) { setError('Choose a user or an organization'); return; }
    try {
      setOverview(await api<Overview>('/tenant/permission-overview?' + new URLSearchParams({ [kind!]: id }), token));
    } catch (error) {
      setError(message(error));
    }
  }
  return <div className="stack">
    <p className="muted">Effective access is what the five-layer evaluation actually grants the person;
      configured access lists the raw ACL rules that mention their subjects. The two are shown side by side on purpose.</p>
    <form className="inline" onSubmit={(event) => void lookup(event)}>
      <label>Subject <select value={subject} onChange={(event) => setSubject(event.target.value)} required>
        <option value="">Choose…</option>
        <optgroup label="Users">{members.map((member) => <option key={member.id} value={'userId:' + member.id}>{member.label}</option>)}</optgroup>
        <optgroup label="Organizations">{organizations.map((org) => <option key={org.id} value={'organizationId:' + org.id}>{org.name}</option>)}</optgroup>
      </select></label>
      <button>Look up</button>
    </form>
    {error && <p role="alert">{error}</p>}
    {overview?.subjects.map((subjectResult) => <div className="stack" key={subjectResult.userId}>
      <h3>{subjectResult.userName}{subjectResult.disabled ? ' (disabled)' : ''}</h3>
      {subjectResult.apps.map((app) => <details className="panel" key={app.appId}><summary>{app.appName}</summary>
        {app.effective ? <p>Effective · view ✓ · create {app.effective.canCreate ? '✓' : '—'} · edit {app.effective.canEdit ? '✓' : '—'} ·
          delete {app.effective.canDelete ? '✓' : '—'} · manage {app.effective.canManage ? '✓' : '—'} ·
          records: {String(app.effective.recordViewScope)} · fields visible {String(app.effective.fieldsVisible)}/{String(app.effective.fieldsTotal)}</p>
          : <p>Effective · no access</p>}
        <p className="muted">Configured rules · app {app.configured.app.length} · record {app.configured.record.length} · field {app.configured.field.length}</p>
      </details>)}
    </div>)}
  </div>;
}
