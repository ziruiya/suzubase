import { useEffect, useRef, useState } from 'react';
import { formatMemberTimestamp, api, appPath, download, json, message, type App, type Field, type Session } from './api';
import { useLanguage } from './i18n';
import { Turnstile } from './turnstile';

// J2 external public forms (migration 0117; brief
// J2-CONSTRUCTION-BRIEF-20261213). Three surfaces live here: the
// tenant settings panel (directory tab), the per-app settings tab
// (form definitions + quarantine inbox) and the standalone anonymous
// page served at /public/forms/:token.

const DIRECTORY_FIELD_TYPES = new Set(['user', 'organization', 'group']);
const NON_INPUT_TYPES = new Set(['autoNumber', 'calculation', 'layout', 'lookup', 'related']);

function isPublishable(field: { type: string; formula: unknown }): boolean {
  return !NON_INPUT_TYPES.has(field.type) && !field.formula && !DIRECTORY_FIELD_TYPES.has(field.type);
}

type TenantSettings = {
  enabled: boolean;
  allowedAppIds: string[];
  apps: { id: string; name: string }[];
};

export function PublicFormTenantSettings({ session }: { session: Session }) {
  const { t } = useLanguage();
  const { token } = session;
  const [settings, setSettings] = useState<TenantSettings>();
  const [unavailable, setUnavailable] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void api<TenantSettings>('/tenant/public-forms/settings', token)
      .then((result) => { if (!cancelled) setSettings(result); })
      .catch(() => { if (!cancelled) setUnavailable(true); });
    return () => { cancelled = true; };
  }, [token]);

  if (unavailable) return <section className="panel stack"><h2>{t('j2PublicForms')}</h2>
    <p className="muted">{t('j2NotAvailable')}</p></section>;
  if (!settings) return <section className="panel stack"><h2>{t('j2PublicForms')}</h2>
    <p className="muted">{t('j2Loading')}</p></section>;

  async function save() {
    if (!settings) return;
    setBusy(true); setNotice(''); setError('');
    try {
      const saved = await api<TenantSettings>('/tenant/public-forms/settings', token,
        json('PUT', { enabled: settings.enabled, allowedAppIds: settings.allowedAppIds }));
      setSettings(saved);
      setNotice(t('j2Saved'));
    } catch (error) { setError(message(error)); } finally { setBusy(false); }
  }

  return <section className="panel stack">
    <h2>{t('j2PublicForms')}</h2>
    <p className="muted">{t('j2TenantSettingsHelp')}</p>
    {notice && <p role="status">{notice}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    <label className="option"><input type="checkbox" checked={settings.enabled}
      onChange={(event) => setSettings({ ...settings, enabled: event.target.checked })} /> {t('j2Enabled')}</label>
    <fieldset className="stack">
      <legend>{t('j2AllowedApps')}</legend>
      {settings.apps.map((app) => <label key={app.id} className="option">
        <input type="checkbox" checked={settings.allowedAppIds.includes(app.id)}
          onChange={(event) => setSettings({
            ...settings,
            allowedAppIds: event.target.checked
              ? [...settings.allowedAppIds, app.id]
              : settings.allowedAppIds.filter((id) => id !== app.id),
          })} /> {app.name}</label>)}
      {!settings.apps.length && <p className="muted">{t('j2NoApps')}</p>}
    </fieldset>
    <button className="primary" disabled={busy} onClick={() => void save()}>{t('j2Save')}</button>
  </section>;
}

type PublicForm = {
  id: string; appId: string; name: string; title: string; description: string;
  completionMessage: string;
  layout: { id: string; cells: { fieldId: string; width: number }[] }[];
  publicToken: string; publicPath: string; enabled: boolean;
  startsAt: string | null; endsAt: string | null; maxSubmissions: number | null;
  pendingCount: number; createdAt: string; updatedAt: string;
};

type SubmissionSummary = {
  id: string; formId: string; formName: string; status: string; submittedAt: string;
  importedRecordId: string | null;
  preview: { fieldId: string; name: string; value: string }[];
};

type SubmissionDetail = {
  id: string; formId: string; status: string; data: Record<string, string>;
  submitterIp: string | null; submittedAt: string; discardReason: string | null;
  importedRecordId: string | null;
  attachments: { fieldId: string | null; fileId: string; name: string; contentType: string; bytes: number; state: string }[];
};

function toLocalInput(value: string | null): string {
  if (!value) return '';
  const date = new Date(value);
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function PublicFormsSettings({ app, session }: { app: App; session: Session }) {
  const { t } = useLanguage();
  const { token } = session;
  const base = appPath(app.id) + '/public-forms';
  const inboxBase = appPath(app.id) + '/public-form-submissions';
  const [forms, setForms] = useState<PublicForm[]>();
  const [unavailable, setUnavailable] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<PublicForm | null>(null);
  const [creating, setCreating] = useState(false);
  const [statusFilter, setStatusFilter] = useState('pending');
  const [submissions, setSubmissions] = useState<SubmissionSummary[]>([]);
  const [detail, setDetail] = useState<SubmissionDetail>();

  async function loadForms() {
    try {
      const result = await api<{ forms: PublicForm[] }>(base, token);
      setForms(result.forms);
    } catch { setUnavailable(true); }
  }
  async function loadInbox() {
    try {
      const query = statusFilter ? `?status=${statusFilter}` : '';
      const result = await api<{ submissions: SubmissionSummary[] }>(inboxBase + query, token);
      setSubmissions(result.submissions);
    } catch { setSubmissions([]); }
  }
  useEffect(() => { void loadForms(); }, [app.id]);
  useEffect(() => { void loadInbox(); }, [app.id, statusFilter]);

  async function run(action: () => Promise<void>) {
    setBusy(true); setNotice(''); setError('');
    try { await action(); } catch (error) { setError(message(error)); } finally { setBusy(false); }
  }

  if (unavailable) return <section className="panel stack"><h3>{t('j2PublicForms')}</h3>
    <p className="muted">{t('j2NotAvailable')}</p></section>;

  const publishable = app.fields.filter(isPublishable);

  async function submitForm(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const selected = data.getAll('fieldIds').map(String);
    const layout = selected.map((fieldId) => ({
      id: crypto.randomUUID(), cells: [{ fieldId, width: 12 }],
    }));
    const payload = {
      name: String(data.get('name') ?? ''),
      title: String(data.get('title') ?? ''),
      description: String(data.get('description') ?? ''),
      completionMessage: String(data.get('completionMessage') ?? ''),
      layout,
      enabled: data.get('enabled') === 'on',
      startsAt: data.get('startsAt') ? new Date(String(data.get('startsAt'))).toISOString() : null,
      endsAt: data.get('endsAt') ? new Date(String(data.get('endsAt'))).toISOString() : null,
      maxSubmissions: data.get('maxSubmissions') ? Number(data.get('maxSubmissions')) : null,
    };
    await run(async () => {
      if (editing) await api(base + '/' + editing.id, token, json('PUT', payload));
      else await api(base, token, json('POST', payload));
      setEditing(null); setCreating(false);
      await loadForms();
      setNotice(t('j2Saved'));
    });
  }

  const formEditor = (form: PublicForm | null) => <form className="stack panel" onSubmit={(event) => void submitForm(event)}>
    <label>{t('j2FormName')} <input name="name" required maxLength={200} defaultValue={form?.name ?? ''} /></label>
    <label>{t('j2Title')} <input name="title" maxLength={500} defaultValue={form?.title ?? ''} /></label>
    <label>{t('j2Description')} <textarea name="description" rows={3} maxLength={5000} defaultValue={form?.description ?? ''} /></label>
    <label>{t('j2CompletionMessage')} <textarea name="completionMessage" rows={2} maxLength={5000} defaultValue={form?.completionMessage ?? ''} /></label>
    <fieldset className="stack"><legend>{t('j2Fields')}</legend>
      {publishable.map((field) => <label key={field.fieldId} className="option">
        <input type="checkbox" name="fieldIds" value={field.fieldId}
          defaultChecked={form ? form.layout.some((row) => row.cells.some((cell) => cell.fieldId === field.fieldId)) : false} />
        {field.name} <span className="muted">({field.type})</span></label>)}
      {!publishable.length && <p className="muted">{t('j2NoFields')}</p>}
    </fieldset>
    <label className="option"><input name="enabled" type="checkbox" defaultChecked={form?.enabled ?? false} /> {t('j2Enabled')}</label>
    <label>{t('j2StartsAt')} <input name="startsAt" type="datetime-local" defaultValue={toLocalInput(form?.startsAt ?? null)} /></label>
    <label>{t('j2EndsAt')} <input name="endsAt" type="datetime-local" defaultValue={toLocalInput(form?.endsAt ?? null)} /></label>
    <label>{t('j2MaxSubmissions')} <input name="maxSubmissions" type="number" min={0} max={1000000}
      defaultValue={form?.maxSubmissions ?? ''} /></label>
    <div className="inline">
      <button className="primary" disabled={busy}>{form ? t('j2UpdateForm') : t('j2CreateForm')}</button>
      <button type="button" onClick={() => { setEditing(null); setCreating(false); }}>{t('j2Cancel')}</button>
    </div>
  </form>;

  return <section className="stack">
    <h3>{t('j2PublicForms')}</h3>
    {notice && <p role="status">{notice}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {!forms && <p className="muted">{t('j2Loading')}</p>}
    {forms && <div className="stack">
      {forms.map((form) => <article key={form.id} className="panel stack">
        <div className="inline spread"><strong>{form.name}</strong>
          <span className="muted">{t('j2PendingCount', { count: form.pendingCount })}</span></div>
        <label>{t('j2PublicUrl')} <input readOnly value={location.origin + form.publicPath} /></label>
        <div className="inline">
          <button disabled={busy} onClick={() => { setEditing(form); setCreating(false); }}>{t('j2Edit')}</button>
          <button disabled={busy} onClick={() => void run(async () => {
            if (!window.confirm(t('j2ConfirmRegenerate'))) return;
            await api(base + '/' + form.id + '/regenerate-token', token, json('POST'));
            await loadForms(); setNotice(t('j2Saved'));
          })}>{t('j2RegenerateToken')}</button>
          <button disabled={busy} onClick={() => void run(async () => {
            if (!window.confirm(t('j2ConfirmDelete', { name: form.name }))) return;
            await api(base + '/' + form.id, token, json('DELETE'));
            await loadForms(); setNotice(t('j2Saved'));
          })}>{t('j2DeleteForm')}</button>
        </div>
      </article>)}
      {!forms.length && <p className="muted">{t('j2NoForms')}</p>}
      {!creating && !editing && <button onClick={() => setCreating(true)}>{t('j2NewForm')}</button>}
      {creating && formEditor(null)}
      {editing && formEditor(editing)}
    </div>}
    <h3>{t('j2Inbox')}</h3>
    <label>{t('j2Status')} <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
      <option value="">{t('j2AllStatuses')}</option>
      <option value="pending">{t('j2StatusPending')}</option>
      <option value="imported">{t('j2StatusImported')}</option>
      <option value="discarded">{t('j2StatusDiscarded')}</option>
      <option value="expired">{t('j2StatusExpired')}</option>
    </select></label>
    <div className="stack">
      {submissions.map((submission) => <article key={submission.id} className="panel stack">
        <div className="inline spread">
          <button onClick={() => void run(async () => {
            setDetail(await api<SubmissionDetail>(inboxBase + '/' + submission.id, token));
          })}>{submission.formName || submission.id}</button>
          <span className="muted">{formatMemberTimestamp(submission.submittedAt, session.profile)} · {submission.status}</span>
        </div>
        {submission.preview.map((item) => <p key={item.fieldId} className="muted">{item.name}: {item.value}</p>)}
      </article>)}
      {!submissions.length && <p className="muted">{t('j2NoSubmissions')}</p>}
    </div>
    {detail && <article className="panel stack">
      <div className="inline spread"><strong>{detail.id}</strong><span className="muted">{detail.status}</span></div>
      {Object.entries(detail.data).map(([fieldId, value]) => {
        const field = app.fields.find((candidate) => candidate.fieldId === fieldId);
        return <p key={fieldId}>{field?.name ?? fieldId}: {value}</p>;
      })}
      {detail.attachments.map((file) => <p key={file.fileId}>
        <button onClick={() => void download(inboxBase + '/' + detail.id + '/files/' + file.fileId, token, file.name)}>
          {file.name}</button> <span className="muted">({file.contentType}, {file.bytes})</span></p>)}
      {detail.status === 'pending' && <div className="inline">
        <button className="primary" disabled={busy} onClick={() => void run(async () => {
          const result = await api<{ recordId: string }>(inboxBase + '/' + detail.id + '/approve', token, json('POST'));
          setNotice(t('j2RecordCreated', { id: result.recordId }));
          setDetail(undefined); await loadInbox(); await loadForms();
        })}>{t('j2Approve')}</button>
        <button disabled={busy} onClick={() => void run(async () => {
          const reason = window.prompt(t('j2DiscardReason')) ?? undefined;
          await api(inboxBase + '/' + detail.id + '/discard', token, json('POST', { reason }));
          setDetail(undefined); await loadInbox(); await loadForms();
        })}>{t('j2Discard')}</button>
      </div>}
      <button onClick={() => setDetail(undefined)}>{t('j2Close')}</button>
    </article>}
  </section>;
}

type PublicFieldView = {
  fieldId: string; name: string; type: string; required: boolean;
  options: { value: string; label: string }[];
  table?: { minRows: number; maxRows: number; fields: PublicFieldView[] };
};

type PublicDefinition = {
  title: string; description: string; completionMessage: string;
  turnstileSiteKey: string | null; fields: PublicFieldView[];
};

type TableRowState = {
  rowId: string;
  values: Record<string, string>;
  multi: Record<string, string[]>;
};

export function PublicFormPage({ token }: { token: string }) {
  const { t } = useLanguage();
  const [state, setState] = useState<'loading' | 'ready' | 'missing' | 'closed' | 'done' | 'error'>('loading');
  const [definition, setDefinition] = useState<PublicDefinition>();
  const [values, setValues] = useState<Record<string, string>>({});
  const [multi, setMulti] = useState<Record<string, string[]>>({});
  const [files, setFiles] = useState<Record<string, File[]>>({});
  const [rows, setRows] = useState<Record<string, TableRowState[]>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [resetSignal, setResetSignal] = useState(0);
  const tokenPool = useRef<{ token: string | null; waiters: ((token: string) => void)[] }>({
    token: null, waiters: [],
  });

  useEffect(() => {
    let cancelled = false;
    void fetch('/api/public/forms/' + encodeURIComponent(token)).then(async (response) => {
      if (cancelled) return;
      if (response.status === 404) { setState('missing'); return; }
      if (response.status === 403) { setState('closed'); return; }
      if (!response.ok) { setState('error'); return; }
      const body = await response.json() as PublicDefinition;
      setDefinition(body);
      const initialRows: Record<string, TableRowState[]> = {};
      for (const field of body.fields) {
        if (field.type === 'table' && field.table) {
          initialRows[field.fieldId] = Array.from({ length: Math.max(field.table.minRows, 1) },
            () => ({ rowId: crypto.randomUUID(), values: {}, multi: {} }));
        }
      }
      setRows(initialRows);
      setState('ready');
    }).catch(() => { if (!cancelled) setState('error'); });
    return () => { cancelled = true; };
  }, [token]);

  function onToken(next: string | null) {
    if (!next) return;
    const waiter = tokenPool.current.waiters.shift();
    if (waiter) waiter(next);
    else tokenPool.current.token = next;
  }

  function nextToken(): Promise<string> {
    if (tokenPool.current.token) {
      const current = tokenPool.current.token;
      tokenPool.current.token = null;
      setResetSignal((signal) => signal + 1);
      return Promise.resolve(current);
    }
    return new Promise((resolve) => {
      tokenPool.current.waiters.push(resolve);
      setResetSignal((signal) => signal + 1);
    });
  }

  async function uploadOne(fieldId: string, file: File): Promise<string> {
    const turnstile = await nextToken();
    const query = new URLSearchParams({ name: file.name, type: file.type || 'application/octet-stream', fieldId });
    const response = await fetch(`/api/public/forms/${encodeURIComponent(token)}/files?${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'x-turnstile-token': turnstile },
      body: file,
    });
    if (!response.ok) throw new Error(t('j2UploadFailed'));
    const body = await response.json() as { id: string };
    return body.id;
  }

  async function assembleField(field: PublicFieldView): Promise<string | undefined> {
    if (field.type === 'attachment') {
      const selected = files[field.fieldId] ?? [];
      if (!selected.length) return undefined;
      const ids: string[] = [];
      for (const file of selected) ids.push(await uploadOne(field.fieldId, file));
      return JSON.stringify(ids);
    }
    if (field.type === 'checkbox' || field.type === 'multiselect') {
      const selected = multi[field.fieldId] ?? [];
      return selected.length ? JSON.stringify(selected) : undefined;
    }
    if (field.type === 'table' && field.table) {
      const tableRows = rows[field.fieldId] ?? [];
      const assembled = [];
      for (const row of tableRows) {
        const data: Record<string, string> = { ...row.values };
        for (const sub of field.table.fields) {
          if (sub.type === 'checkbox' || sub.type === 'multiselect') {
            const selected = row.multi[sub.fieldId] ?? [];
            if (selected.length) data[sub.fieldId] = JSON.stringify(selected);
          } else if (sub.type === 'attachment') {
            const selected = files[`${field.fieldId}/${row.rowId}/${sub.fieldId}`] ?? [];
            if (selected.length) {
              const ids: string[] = [];
              for (const file of selected) ids.push(await uploadOne(sub.fieldId, file));
              data[sub.fieldId] = JSON.stringify(ids);
            }
          }
        }
        assembled.push({ rowId: row.rowId, data });
      }
      return JSON.stringify(assembled);
    }
    const value = values[field.fieldId];
    return value === undefined || value === '' ? undefined : value;
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!definition) return;
    setBusy(true); setError('');
    try {
      const data: Record<string, string> = {};
      for (const field of definition.fields) {
        const value = await assembleField(field);
        if (value !== undefined) data[field.fieldId] = value;
      }
      const turnstile = await nextToken();
      const response = await fetch('/api/public/forms/' + encodeURIComponent(token) + '/submissions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-turnstile-token': turnstile },
        body: JSON.stringify({ data }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { message?: string };
        throw new Error(body.message ?? t('j2SubmitFailed'));
      }
      setState('done');
    } catch (error) {
      setError(message(error));
    } finally { setBusy(false); }
  }

  function renderInput(field: PublicFieldView, scope: {
    value: string; multiValue: string[];
    onValue: (value: string) => void; onMulti: (value: string[]) => void;
    onFiles: (selected: File[]) => void;
  }) {
    const { value, multiValue, onValue, onMulti, onFiles } = scope;
    switch (field.type) {
      case 'multiline':
      case 'richText':
        return <textarea rows={4} value={value} required={field.required}
          onChange={(event) => onValue(event.target.value)} />;
      case 'number':
        return <input type="number" step="any" value={value} required={field.required}
          onChange={(event) => onValue(event.target.value)} />;
      case 'date':
        return <input type="date" value={value} required={field.required}
          onChange={(event) => onValue(event.target.value)} />;
      case 'time':
        return <input type="time" step={1} value={value} required={field.required}
          onChange={(event) => onValue(event.target.value)} />;
      case 'datetime':
        return <input type="datetime-local" step={1} value={value} required={field.required}
          onChange={(event) => onValue(event.target.value ? new Date(event.target.value).toISOString() : '')} />;
      case 'select':
        return <select value={value} required={field.required} onChange={(event) => onValue(event.target.value)}>
          <option value="" />
          {field.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>;
      case 'radio':
        return <span className="stack">{field.options.map((option) => <label key={option.value} className="option">
          <input type="radio" name={field.fieldId + value} value={option.value} checked={value === option.value}
            required={field.required} onChange={() => onValue(option.value)} /> {option.label}</label>)}</span>;
      case 'checkbox':
      case 'multiselect':
        return <span className="stack">{field.options.map((option) => <label key={option.value} className="option">
          <input type="checkbox" checked={multiValue.includes(option.value)}
            onChange={(event) => onMulti(event.target.checked
              ? [...multiValue, option.value]
              : multiValue.filter((item) => item !== option.value))} /> {option.label}</label>)}</span>;
      case 'attachment':
        return <input type="file" multiple required={field.required}
          onChange={(event) => onFiles(Array.from(event.target.files ?? []))} />;
      default:
        return <input type={field.type === 'email' ? 'email' : field.type === 'url' ? 'url' : 'text'}
          value={value} required={field.required} onChange={(event) => onValue(event.target.value)} />;
    }
  }

  if (state === 'loading') return <main className="panel stack"><p className="muted">{t('j2Loading')}</p></main>;
  if (state === 'missing') return <main className="panel stack"><h1>{t('j2FormNotFound')}</h1></main>;
  if (state === 'closed') return <main className="panel stack"><h1>{t('j2NotAccepting')}</h1></main>;
  if (state === 'error') return <main className="panel stack"><h1>{t('j2LoadFailed')}</h1></main>;
  if (state === 'done') return <main className="panel stack">
    <h1>{definition?.title}</h1>
    <p>{definition?.completionMessage || t('j2Submitted')}</p></main>;
  if (!definition) return <main className="panel stack"><h1>{t('j2LoadFailed')}</h1></main>;

  return <main className="panel stack">
    <h1>{definition.title}</h1>
    {definition.description && <p>{definition.description}</p>}
    <form className="stack" onSubmit={(event) => void submit(event)}>
      {definition.fields.map((field) => <div key={field.fieldId} className="stack">
        <label>{field.name}{field.required ? ' *' : ''}</label>
        {field.type === 'table' && field.table ? <div className="stack">
          {(rows[field.fieldId] ?? []).map((row, index) => <fieldset key={row.rowId} className="stack">
            {field.table!.fields.map((sub) => <div key={sub.fieldId} className="stack">
              <label>{sub.name}{sub.required ? ' *' : ''}</label>
              {renderInput(sub, {
                value: row.values[sub.fieldId] ?? '',
                multiValue: row.multi[sub.fieldId] ?? [],
                onValue: (next) => setRows((current) => ({
                  ...current,
                  [field.fieldId]: (current[field.fieldId] ?? []).map((item) => item.rowId === row.rowId
                    ? { ...item, values: { ...item.values, [sub.fieldId]: next } } : item),
                })),
                onMulti: (next) => setRows((current) => ({
                  ...current,
                  [field.fieldId]: (current[field.fieldId] ?? []).map((item) => item.rowId === row.rowId
                    ? { ...item, multi: { ...item.multi, [sub.fieldId]: next } } : item),
                })),
                onFiles: (selected) => setFiles((current) => ({
                  ...current, [`${field.fieldId}/${row.rowId}/${sub.fieldId}`]: selected,
                })),
              })}
            </div>)}
            <button type="button" onClick={() => setRows((current) => ({
              ...current,
              [field.fieldId]: (current[field.fieldId] ?? []).filter((item) => item.rowId !== row.rowId),
            }))}>{t('j2RemoveRow')}</button>
            <span className="muted">{index + 1}</span>
          </fieldset>)}
          <button type="button" onClick={() => setRows((current) => ({
            ...current,
            [field.fieldId]: [...(current[field.fieldId] ?? []),
              { rowId: crypto.randomUUID(), values: {}, multi: {} }],
          }))}>{t('j2AddRow')}</button>
        </div> : renderInput(field, {
          value: values[field.fieldId] ?? '',
          multiValue: multi[field.fieldId] ?? [],
          onValue: (next) => setValues((current) => ({ ...current, [field.fieldId]: next })),
          onMulti: (next) => setMulti((current) => ({ ...current, [field.fieldId]: next })),
          onFiles: (selected) => setFiles((current) => ({ ...current, [field.fieldId]: selected })),
        })}
      </div>)}
      {definition.turnstileSiteKey && <Turnstile siteKey={definition.turnstileSiteKey}
        onToken={onToken} resetSignal={resetSignal} />}
      {error && <p className="error" role="alert">{error}</p>}
      <button className="primary" disabled={busy}>{busy ? t('j2Submitting') : t('j2Submit')}</button>
    </form>
  </main>;
}
