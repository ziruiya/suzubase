import type { AggregateResult, ChartDefinition } from '@suzubase/shared-types';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api, appPath, json, message, type AppSummary, type Field, type Session } from './api';
import { ChartRenderer, type CrosstabBundle } from './charts';
import { displayValue } from './forms';
import { RichTextEditor, RichTextValue } from './rich-text';
import type { SpaceSummary } from './spaces';

export interface PortalWidgetInstance {
  instanceId: string;
  typeId: string;
  config: Record<string, unknown>;
  layout: { x: number; y: number; w: number; h: number };
}

export interface PortalPageDoc {
  id: string;
  title: string;
  widgets: PortalWidgetInstance[];
}

export interface TopicEmbed {
  kind: 'record-list' | 'chart';
  appId: string;
  viewId?: string;
  chartId?: string;
}

interface PortalViewModel {
  portal: {
    id: string; name: string; kind: string;
    currentPublishedVersion: number | null; currentDraftVersion: number | null;
  };
  hasPublished: boolean;
  version: number | null;
  pages: PortalPageDoc[];
}

type WidgetOutcome =
  | { state: 'ok'; data: unknown }
  | { state: 'timeout' }
  | { state: 'busy' }
  | { state: 'error' }
  | { state: 'no-access' }
  | { state: 'missing-target' }
  | { state: 'unknown-type' };

type Navigate = (appId: string, recordId?: string) => void;

const WIDGET_TITLES: Record<string, string> = {
  'announcements': 'Announcements',
  'process-inbox': 'Work inbox',
  'notifications': 'Notifications',
  'space-list': 'Spaces',
  'app-grid': 'Applications',
  'chart': 'Chart',
  'record-list': 'Records',
  'rich-text': '',
};

interface AnnouncementItem { id: string; title: string; body: string; pinned: boolean; createdAt: string }
interface InboxItem { appId: string; appName: string; recordId: string; recordNo: string; stateName: string | null; actedAt?: string }
interface NoticeItem { id: string; appId: string | null; appName: string; title: string; body: string; readAt: string | null; createdAt: string }
interface RecordColumn { fieldId: string; name: string; type: string; options?: { value: string; label: string }[] }
interface RecordRow { id: string; recordNo: string; data: Record<string, string> }

function pseudoField(column: RecordColumn): Field {
  return {
    fieldId: column.fieldId, name: column.name, code: '', type: column.type as Field['type'],
    required: false, uniqueValue: false, formula: null, layoutElement: null,
    options: (column.options ?? []) as Field['options'], autoNumber: null, searchMode: null, editable: false,
  };
}

export function ChartWidgetView({ session, data }: { session: Session; data: unknown }) {
  const payload = data as {
    kind: 'aggregate' | 'crosstab'; chart: ChartDefinition | null;
    result?: AggregateResult; fields: Field[];
  } & Partial<CrosstabBundle>;
  if (!payload.chart) return <p className="muted">Chart is not available.</p>;
  const chart = payload.chart;
  return <ChartRenderer fields={payload.fields} type={chart.type} style={chart.style}
    groupBy={chart.groupBy} measures={chart.measures}
    result={payload.kind === 'aggregate' ? payload.result : undefined}
    crosstab={payload.kind === 'crosstab' ? {
      cells: payload.cells!, rowTotals: payload.rowTotals!,
      colTotals: payload.colTotals!, grandTotal: payload.grandTotal ?? null,
    } : undefined}
    timeZone={session.profile.timeZone} />;
}

export function RecordListView({ session, data, openRecord }: {
  session: Session; data: unknown; openRecord: (recordId: string) => void;
}) {
  const payload = data as { columns: RecordColumn[]; items: RecordRow[]; nextCursor: string | null };
  if (!payload.items.length) return <p className="muted">No records.</p>;
  return <div className="portal-table-wrap"><table className="portal-table">
    <thead><tr><th>No.</th>{payload.columns.map((column) => <th key={column.fieldId}>{column.name}</th>)}</tr></thead>
    <tbody>{payload.items.map((row) => <tr key={row.id} onClick={() => openRecord(row.id)}>
      <td>{row.recordNo}</td>
      {payload.columns.map((column) => <td key={column.fieldId}>
        {row.data[column.fieldId] ? displayValue(pseudoField(column), row.data[column.fieldId], session.profile.timeZone) : '—'}
      </td>)}
    </tr>)}</tbody>
  </table></div>;
}

function AnnouncementsView({ session, data, reload }: {
  session: Session; data: unknown; reload: () => void;
}) {
  const { token, profile } = session;
  const [error, setError] = useState('');
  const items = data as AnnouncementItem[];
  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const formData = new FormData(form);
    try {
      await api('/announcements', token, json('POST', {
        title: formData.get('title'), body: formData.get('body'), pinned: formData.has('pinned'),
      }));
      form.reset();
      reload();
    } catch (error) { setError(message(error)); }
  }
  return <div className="stack">
    {error && <p className="error" role="alert">{error}</p>}
    {items.length ? <ul className="plain stack">{items.map((item) => <li className="panel stack" key={item.id}>
      <div className="inline spread"><strong>{item.pinned ? '📌 ' : ''}{item.title}</strong>
        {profile.isAdmin && <button type="button" onClick={() => {
          void api('/announcements/' + item.id, token, json('DELETE')).then(reload)
            .catch((error) => setError(message(error)));
        }}>Delete</button>}</div>
      <p className="comment-body">{item.body}</p>
      <small className="muted">{new Date(item.createdAt).toLocaleString(undefined, { timeZone: profile.timeZone })}</small>
    </li>)}</ul> : <p className="muted">No announcements.</p>}
    {profile.isAdmin && <form className="panel stack" onSubmit={(event) => void add(event)}>
      <label>Title <input name="title" required maxLength={200} /></label>
      <label>Body <textarea name="body" required rows={3} maxLength={10000} /></label>
      <label className="option"><input type="checkbox" name="pinned" /> Pin to top</label>
      <button className="primary">Post announcement</button>
    </form>}
  </div>;
}

function ProcessInboxView({ data, navigate }: { data: unknown; navigate: Navigate }) {
  const [tab, setTab] = useState<'pending' | 'processed'>('pending');
  const inbox = data as { pending: InboxItem[]; processed: InboxItem[] };
  const items = tab === 'pending' ? inbox.pending : inbox.processed;
  return <div className="stack">
    <div className="inline" role="tablist" aria-label="Work inbox tabs">
      <button type="button" role="tab" aria-selected={tab === 'pending'} onClick={() => setTab('pending')}>
        Pending{inbox.pending.length ? ` (${inbox.pending.length})` : ''}</button>
      <button type="button" role="tab" aria-selected={tab === 'processed'} onClick={() => setTab('processed')}>Processed by me</button>
    </div>
    {items.length ? <ul className="plain stack">{items.map((task) => <li key={task.appId + task.recordId}>
      <button type="button" onClick={() => navigate(task.appId, task.recordId)}>
        {task.appName} · Record {task.recordNo}{task.stateName ? ' · ' + task.stateName : ''}</button></li>)}</ul>
      : <p className="muted">{tab === 'pending' ? 'Nothing waiting for you.' : 'No processed items yet.'}</p>}
  </div>;
}

function NotificationsView({ session, data, onOpen }: {
  session: Session; data: unknown; onOpen?: () => void;
}) {
  const payload = data as { items: NoticeItem[]; unread: number };
  return <div className="stack">
    {payload.unread > 0 && <p><span className="badge">{payload.unread} unread</span></p>}
    {payload.items.length ? <ul className="plain stack">{payload.items.map((item) => <li key={item.id}>
      <strong>{item.readAt ? '' : '● '}{item.title}</strong>
      <small className="muted"> {item.appName} · {new Date(item.createdAt).toLocaleString(undefined, { timeZone: session.profile.timeZone })}</small>
      <p className="comment-body">{item.body}</p></li>)}</ul>
      : <p className="muted">No notifications.</p>}
    {onOpen && <button type="button" onClick={onOpen}>Open notification center</button>}
  </div>;
}

function SpaceListView({ session, data, openSpace, reload }: {
  session: Session; data: unknown; openSpace: (id: string) => void; reload: () => void;
}) {
  const { token } = session;
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const spaces = data as SpaceSummary[];
  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    try {
      const created = await api<SpaceSummary>('/spaces', token, json('POST', {
        name: formData.get('name'), visibility: formData.get('visibility'),
      }));
      setCreating(false);
      reload();
      openSpace(created.id);
    } catch (error) { setError(message(error)); }
  }
  return <div className="stack">
    <div className="inline spread"><span />
      <button type="button" className="primary" onClick={() => setCreating(!creating)}>{creating ? 'Cancel' : 'New space'}</button></div>
    {error && <p className="error" role="alert">{error}</p>}
    {creating && <form className="panel stack" onSubmit={(event) => void create(event)}>
      <label>Name <input name="name" required maxLength={120} /></label>
      <label>Visibility <select name="visibility" defaultValue="public">
        <option value="public">Public — everyone in the tenant can enter</option>
        <option value="members-only">Members only — hidden from everyone else</option>
      </select></label>
      <button className="primary">Create space</button>
    </form>}
    <div className="app-grid">{spaces.map((space) => (
      <button className="app-card" key={space.id} onClick={() => openSpace(space.id)}>
        <span><strong>{space.name}</strong>
          <small>{space.visibility === 'members-only' ? 'Members only' : 'Public'} · {space.appCount} apps · {space.memberSubjects} members</small></span>
      </button>))}</div>
    {!spaces.length && <p className="muted">No spaces you can enter yet.</p>}
  </div>;
}

interface TemplateInfo { id: string; name: string; category: string; description: string; creates: string[] }

interface CreationPreviewColumn { header: string; name: string; type: string; mixed: boolean; note: string | null; samples: string[] }
interface CreationPreview { kind: string; encoding: string | null; rowCount: number; columns: CreationPreviewColumn[] }

function CreateFromFile({ token, navigate }: { token: string; navigate: Navigate }) {
  const [payload, setPayload] = useState<{ kind: 'csv' | 'xlsx'; contentBase64: string } | null>(null);
  const [preview, setPreview] = useState<CreationPreview | null>(null);
  const [columns, setColumns] = useState<{ header: string; name: string; type: string }[]>([]);
  const [encoding, setEncoding] = useState('utf-8');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState('');

  async function runPreview(next: { kind: 'csv' | 'xlsx'; contentBase64: string }, nextEncoding?: string) {
    setBusy(true); setError(''); setResult('');
    try {
      const body = { ...next, ...(next.kind === 'csv' && nextEncoding ? { encoding: nextEncoding } : {}) };
      const data = await api<CreationPreview>('/app-creation/preview', token, json('POST', body));
      setPreview(data);
      if (data.encoding) setEncoding(data.encoding);
      setColumns(data.columns.map((column) => ({ header: column.header, name: column.name, type: column.type })));
    } catch (caught) { setError(message(caught)); setPreview(null); }
    setBusy(false);
  }

  async function onFile(file: File) {
    const kind = file.name.toLowerCase().endsWith('.xlsx') ? 'xlsx' : 'csv';
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('Could not read the file'));
      reader.readAsDataURL(file);
    });
    const next = { kind, contentBase64: dataUrl.split(',')[1] ?? '' } as { kind: 'csv' | 'xlsx'; contentBase64: string };
    setPayload(next);
    await runPreview(next);
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!payload || !preview) return;
    const formData = new FormData(event.currentTarget);
    setBusy(true); setError('');
    try {
      const body = {
        ...payload,
        ...(payload.kind === 'csv' ? { encoding } : {}),
        name: formData.get('name'), code: formData.get('code'), columns,
      };
      const created = await api<{ app: { id: string }; import: { imported: number; failed: number; errorReport: { line: number }[] } }>('/app-creation', token, json('POST', body));
      setResult(`Imported ${created.import.imported} rows${created.import.failed ? `, ${created.import.failed} rows failed (first at line ${created.import.errorReport[0]?.line ?? '?'})` : ''}.`);
      navigate(created.app.id);
    } catch (caught) { setError(message(caught)); }
    setBusy(false);
  }

  return <div className="panel stack">
    <strong>Create from an Excel or CSV file</strong>
    <p className="muted">Upload a .xlsx (first worksheet) or .csv file. Column types are inferred from the
      values; check them before creating — after creation, field types can only be changed within the
      usual schema rules.</p>
    <label>File <input type="file" accept=".csv,.xlsx" onChange={(event) => {
      const file = event.target.files?.[0];
      if (file) void onFile(file);
    }} /></label>
    {error && <p className="error" role="alert">{error}</p>}
    {busy && <p className="muted">Working…</p>}
    {preview && payload && <form className="stack" onSubmit={(event) => void create(event)}>
      <p className="muted">{preview.rowCount} data rows detected.</p>
      {payload.kind === 'csv' && <label>Text encoding <select value={encoding} onChange={(event) => {
        setEncoding(event.target.value);
        if (payload) void runPreview(payload, event.target.value);
      }}>
        <option value="utf-8">UTF-8</option>
        <option value="shift_jis">Shift_JIS</option>
      </select></label>}
      <table className="data-table"><thead><tr><th>Column</th><th>Field name</th><th>Type</th><th>Samples</th></tr></thead>
        <tbody>{preview.columns.map((column, index) => <tr key={column.header}>
          <td>{column.header}{column.mixed && <> <span className="badge">mixed → text</span></>}{column.note && <><br /><small className="muted">{column.note}</small></>}</td>
          <td><input value={columns[index]?.name ?? column.name} onChange={(event) => setColumns((current) =>
            current.map((entry, at) => at === index ? { ...entry, name: event.target.value } : entry))} required /></td>
          <td><select value={columns[index]?.type ?? column.type} onChange={(event) => setColumns((current) =>
            current.map((entry, at) => at === index ? { ...entry, type: event.target.value } : entry))}>
            <option value="text">Text</option>
            <option value="multiline">Multi-line text</option>
            <option value="number">Number</option>
            <option value="date">Date</option>
            <option value="datetime">Date &amp; time</option>
          </select></td>
          <td><small className="muted">{column.samples.join(' / ')}</small></td>
        </tr>)}</tbody></table>
      <label>Application name <input name="name" required /></label>
      <label>App code <input name="code" required pattern="[a-z][a-z0-9_\-]{0,63}" /></label>
      <button className="primary" disabled={busy}>Create application and import</button>
      {result && <p className="muted">{result}</p>}
    </form>}
  </div>;
}

interface AppGroup { id: string; name: string }
interface AppGridItem extends AppSummary {
  groupId: string | null;
  groupName: string | null;
  isFavorite: boolean;
}
interface AppFavorites {
  values: Record<string, boolean>;
  pending: Record<string, boolean>;
  set: (appId: string, isFavorite: boolean) => Promise<void>;
}

function AppGridView({ session, widget, data, navigate, favorites }: {
  session: Session; widget: PortalWidgetInstance; data: unknown; navigate: Navigate;
  favorites: AppFavorites;
}) {
  const { token, profile } = session;
  const [creating, setCreating] = useState(false);
  const [templates, setTemplates] = useState<TemplateInfo[]>([]);
  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const [error, setError] = useState('');
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [selectedGroup, setSelectedGroup] = useState('');
  const apps = (data as AppGridItem[]).map((app) => ({
    ...app, isFavorite: favorites.values[app.id] ?? app.isFavorite,
  }));
  const groups = new Map<string, string>();
  for (const app of apps) {
    if (app.groupId && app.groupName) groups.set(app.groupId, app.groupName);
  }
  const groupId = groups.has(selectedGroup) ? selectedGroup : '';
  const visible = apps.filter((app) =>
    (!favoritesOnly || app.isFavorite) && (!groupId || app.groupId === groupId));
  const canFavorite = !profile.guest && !profile.sampleGuest;
  const canCreate = profile.isAdmin || profile.canCreateApps || profile.allowAppCreation;
  useEffect(() => {
    if (!creating) return;
    void api<TemplateInfo[]>('/templates', token).then(setTemplates).catch(() => undefined);
    void api<SpaceSummary[]>('/spaces', token).then(setSpaces).catch(() => undefined);
  }, [creating]);
  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    try {
      const app = await api<AppSummary>('/apps', token, json('POST', {
        code: formData.get('code'), name: formData.get('name'),
        ...(formData.get('template') && { template: formData.get('template') }),
        ...(formData.get('spaceId') && { spaceId: formData.get('spaceId') }),
      }));
      navigate(app.id);
    } catch (error) { setError(message(error)); }
  }
  return <div className="stack">
    <div className="toolbar">
      {canFavorite && <label className="option"><input type="checkbox" checked={favoritesOnly}
        onChange={(event) => setFavoritesOnly(event.target.checked)} /> Favorites only</label>}
      {!widget.config.groupId && groups.size > 0 && <label>Application group <select value={groupId}
        onChange={(event) => setSelectedGroup(event.target.value)}>
        <option value="">All groups</option>
        {[...groups].sort(([, a], [, b]) => a.localeCompare(b)).map(([id, name]) =>
          <option key={id} value={id}>{name}</option>)}
      </select></label>}
      {widget.config.showCreate !== false && canCreate &&
        <button className="primary" onClick={() => setCreating(!creating)}>{creating ? 'Cancel' : 'New application'}</button>}
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    {creating && <form className="panel stack" onSubmit={(event) => void create(event)}>
      <label>Name <input name="name" required /></label>
      <label>App code <input name="code" required pattern="[a-z][a-z0-9_\-]{0,63}" /></label>
      {spaces.length > 0 && <label>Space <select name="spaceId">
        <option value="">No space (tenant level)</option>
        {spaces.map((space) => <option key={space.id} value={space.id}>{space.name}</option>)}
      </select></label>}
      <fieldset className="stack"><legend>Template catalog</legend>
        <label className="option"><input type="radio" name="template" value="" defaultChecked /> Blank application</label>
        {templates.map((template) => <label className="option" key={template.id}>
          <input type="radio" name="template" value={template.id} />
          <span><strong>{template.name}</strong> <small className="muted">{template.category} · {template.creates.join(' + ')}</small>
          <br /><small>{template.description}</small></span>
        </label>)}
      </fieldset>
      <button className="primary">Create application</button>
    </form>}
    {creating && canCreate && <CreateFromFile token={token} navigate={navigate} />}
    <div className="app-grid">{visible.map((app) =>
      <div className="app-grid-item" key={app.id}>
        <button type="button" className="app-card" onClick={() => navigate(app.id)}>
          <span className="app-icon" aria-hidden="true">{app.name.slice(0, 1)}</span>
          <span><strong>{app.name}</strong><small>{app.description || app.code}</small>{app.archivedAt && <small>Archived</small>}</span>
        </button>
        {canFavorite && <button type="button" className="app-favorite"
          aria-label={'Favorite ' + app.name} aria-pressed={app.isFavorite} disabled={favorites.pending[app.id]}
          onClick={() => {
            setError('');
            void favorites.set(app.id, !app.isFavorite).catch((error) => setError(message(error)));
          }}>{app.isFavorite ? '★' : '☆'}</button>}
      </div>)}</div>
    {!visible.length && <p className="muted">{favoritesOnly ? 'No favorite applications.' : 'No applications are available.'}</p>}
  </div>;
}

export function WidgetDataView({ session, typeId, data, navigate, openSpace, onOpenNotifications, reload }: {
  session: Session; typeId: string; data: unknown; navigate: Navigate;
  openSpace: (id: string) => void; onOpenNotifications?: () => void; reload: () => void;
}) {
  switch (typeId) {
    case 'announcements': return <AnnouncementsView session={session} data={data} reload={reload} />;
    case 'process-inbox': return <ProcessInboxView data={data} navigate={navigate} />;
    case 'notifications': return <NotificationsView session={session} data={data} onOpen={onOpenNotifications} />;
    case 'space-list': return <SpaceListView session={session} data={data} openSpace={openSpace} reload={reload} />;
    case 'app-grid': return null; // rendered by WidgetBlock (needs the widget config)
    case 'chart': return <ChartWidgetView session={session} data={data} />;
    case 'record-list': return null; // rendered by WidgetBlock (needs the target app id)
    case 'rich-text': return <RichTextValue html={(data as { html: string }).html} />;
    default: return <p className="muted">Unsupported widget.</p>;
  }
}

function WidgetBlock({ session, portalId, widget, navigate, openSpace, onOpenNotifications, favorites }: {
  session: Session; portalId: string; widget: PortalWidgetInstance; navigate: Navigate;
  openSpace: (id: string) => void; onOpenNotifications?: () => void; favorites: AppFavorites;
}) {
  const { token } = session;
  const [outcome, setOutcome] = useState<WidgetOutcome>();
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    let live = true;
    setOutcome(undefined);
    void api<WidgetOutcome>('/portals/' + portalId + '/widgets/' + widget.instanceId + '/data', token,
      json('POST', { source: 'published' }))
      .then((result) => { if (live) setOutcome(result); })
      .catch(() => { if (live) setOutcome({ state: 'error' }); });
    return () => { live = false; };
  }, [portalId, widget.instanceId, generation]);
  const title = typeof widget.config.title === 'string' && widget.config.title
    ? widget.config.title : WIDGET_TITLES[widget.typeId] ?? '';
  return <section className="panel stack portal-widget" aria-label={title || widget.typeId}
    style={{ gridColumn: `${widget.layout.x + 1} / span ${widget.layout.w}`, gridRow: `${widget.layout.y + 1} / span ${widget.layout.h}` }}>
    {title && <h2>{title}</h2>}
    {!outcome ? <p className="muted">Loading…</p>
      : outcome.state === 'timeout' ? <p className="muted">Loading timed out. <button type="button" onClick={() => setGeneration((value) => value + 1)}>Retry</button></p>
      : outcome.state === 'busy' ? <p className="muted">This block is busy. <button type="button" onClick={() => setGeneration((value) => value + 1)}>Retry</button></p>
      : outcome.state === 'error' ? <p className="muted">This block failed to load. <button type="button" onClick={() => setGeneration((value) => value + 1)}>Retry</button></p>
      : outcome.state !== 'ok' ? <p className="muted">This block is not available.</p>
      : widget.typeId === 'app-grid' ? <AppGridView session={session} widget={widget} data={outcome.data} navigate={navigate} favorites={favorites} />
      : widget.typeId === 'record-list' ? <RecordListView session={session} data={outcome.data}
          openRecord={(recordId) => navigate(String(widget.config.appId), recordId)} />
      : <WidgetDataView session={session} typeId={widget.typeId} data={outcome.data} navigate={navigate}
          openSpace={openSpace} onOpenNotifications={onOpenNotifications}
          reload={() => setGeneration((value) => value + 1)} />}
  </section>;
}

export function PortalHome({ session, navigate, openSpace, onOpenNotifications }: {
  session: Session; navigate: Navigate; openSpace: (id: string) => void;
  onOpenNotifications?: () => void;
}) {
  const { token } = session;
  const [model, setModel] = useState<PortalViewModel>();
  const [error, setError] = useState('');
  const [pageId, setPageId] = useState<string>();
  const [favoriteValues, setFavoriteValues] = useState<Record<string, boolean>>({});
  const [favoritePending, setFavoritePending] = useState<Record<string, boolean>>({});
  const favorites: AppFavorites = {
    values: favoriteValues,
    pending: favoritePending,
    async set(appId, isFavorite) {
      setFavoritePending((pending) => ({ ...pending, [appId]: true }));
      try {
        const saved = await api<{ isFavorite: boolean }>(
          appPath(appId) + '/favorite', token, json(isFavorite ? 'PUT' : 'DELETE'),
        );
        setFavoriteValues((values) => ({ ...values, [appId]: saved.isFavorite }));
      } finally {
        setFavoritePending((pending) => ({ ...pending, [appId]: false }));
      }
    },
  };
  useEffect(() => {
    void api<PortalViewModel>('/portals/home', token)
      .then((next) => { setModel(next); setPageId(next.pages[0]?.id); })
      .catch((error) => setError(message(error)));
  }, []);
  if (error) return <p className="error" role="alert">{error}</p>;
  if (!model) return <p className="muted">Loading…</p>;
  const page = model.pages.find((item) => item.id === pageId) ?? model.pages[0];
  const widgets = [...(page?.widgets ?? [])].sort((a, b) => a.layout.y - b.layout.y || a.layout.x - b.layout.x);
  return <div className="stack">
    {model.pages.length > 1 && <div className="inline" role="tablist" aria-label="Portal pages">
      {model.pages.map((item) => <button type="button" role="tab" key={item.id}
        aria-selected={page?.id === item.id} onClick={() => setPageId(item.id)}>{item.title || item.id}</button>)}
    </div>}
    {!model.hasPublished || !page
      ? <p className="muted">This portal has no published layout yet.{session.profile.isAdmin
        ? ' Open Portals in the header to build one.' : ''}</p>
      : <div className="portal-grid">{widgets.map((widget) => <WidgetBlock key={widget.instanceId}
          session={session} portalId={model.portal.id} widget={widget} navigate={navigate}
          openSpace={openSpace} onOpenNotifications={onOpenNotifications} favorites={favorites} />)}</div>}
  </div>;
}

/** One embedded app view inside a space topic post (R4-06). */
export function EmbedBlock({ session, spaceId, embed, openApp }: {
  session: Session; spaceId: string; embed: TopicEmbed; openApp: (id: string) => void;
}) {
  const { token } = session;
  const [outcome, setOutcome] = useState<WidgetOutcome>();
  useEffect(() => {
    let live = true;
    void api<WidgetOutcome>('/spaces/' + spaceId + '/topic-embeds/data', token, json('POST', { embed }))
      .then((result) => { if (live) setOutcome(result); })
      .catch(() => { if (live) setOutcome({ state: 'error' }); });
    return () => { live = false; };
  }, [spaceId, embed.appId, embed.chartId, embed.viewId]);
  if (!outcome) return <p className="muted">Loading embedded view…</p>;
  if (outcome.state === 'no-access') {
    return <p className="muted panel">You don't have access to this embedded view.</p>;
  }
  if (outcome.state === 'missing-target') {
    return <p className="muted panel">The embedded target no longer exists.</p>;
  }
  if (outcome.state === 'timeout') return <p className="muted panel">Embedded view timed out.</p>;
  if (outcome.state !== 'ok') return <p className="muted panel">Embedded view failed to load.</p>;
  return <div className="panel stack">{embed.kind === 'chart'
    ? <ChartWidgetView session={session} data={outcome.data} />
    : <RecordListView session={session} data={outcome.data} openRecord={() => openApp(embed.appId)} />}
    <button type="button" onClick={() => openApp(embed.appId)}>Open application</button></div>;
}

const EMBED_MARKER = /\[\[suzubase-embed:(\d+)\]\]/g;

/** Post body with embed markers interleaved; unmarked embeds append at the end. */
export function PostBody({ session, spaceId, post, openApp }: {
  session: Session; spaceId: string;
  post: { body: string; embeds: TopicEmbed[] }; openApp: (id: string) => void;
}) {
  const embeds = post.embeds ?? [];
  if (!embeds.length) return <RichTextValue html={post.body} />;
  const used = new Set<number>();
  const nodes: ReactNode[] = [];
  let last = 0;
  let match: RegExpExecArray | null;
  EMBED_MARKER.lastIndex = 0;
  let key = 0;
  while ((match = EMBED_MARKER.exec(post.body)) !== null) {
    const index = Number(match[1]);
    if (index >= embeds.length) continue;
    if (match.index > last) {
      nodes.push(<RichTextValue key={key++} html={post.body.slice(last, match.index)} />);
    }
    used.add(index);
    nodes.push(<EmbedBlock key={key++} session={session} spaceId={spaceId}
      embed={embeds[index]} openApp={openApp} />);
    last = match.index + match[0].length;
  }
  if (last < post.body.length) {
    nodes.push(<RichTextValue key={key++} html={post.body.slice(last)} />);
  }
  embeds.forEach((embed, index) => {
    if (!used.has(index)) {
      nodes.push(<EmbedBlock key={key++} session={session} spaceId={spaceId} embed={embed} openApp={openApp} />);
    }
  });
  return <div className="stack">{nodes}</div>;
}

interface PortalSummary {
  id: string; name: string; kind: string;
  currentPublishedVersion: number | null; currentDraftVersion: number | null;
  archivedAt: string | null;
}

interface DraftResponse {
  portalId: string; version: number | null; revision: number;
  baseVersion: number | null; basePublishedVersion: number | null; stale: boolean;
  pages: PortalPageDoc[];
  evaluations: { instanceId: string; status: string; reason?: string }[];
}

interface VersionRow {
  version: number; status: string; sourceVersion: number | null;
  createdAt: string; publishedAt: string | null;
}

const WIDGET_TYPE_META: { typeId: string; label: string; defaultLayout: { w: number; h: number } }[] = [
  { typeId: 'announcements', label: 'Announcements', defaultLayout: { w: 12, h: 4 } },
  { typeId: 'process-inbox', label: 'Work inbox', defaultLayout: { w: 6, h: 5 } },
  { typeId: 'notifications', label: 'Notifications', defaultLayout: { w: 6, h: 5 } },
  { typeId: 'space-list', label: 'Space list', defaultLayout: { w: 12, h: 4 } },
  { typeId: 'app-grid', label: 'Application grid', defaultLayout: { w: 12, h: 6 } },
  { typeId: 'chart', label: 'Chart', defaultLayout: { w: 6, h: 5 } },
  { typeId: 'record-list', label: 'Record list', defaultLayout: { w: 12, h: 6 } },
  { typeId: 'rich-text', label: 'Rich text', defaultLayout: { w: 12, h: 3 } },
];

function newInstanceId() {
  return 'w-' + Math.random().toString(36).slice(2, 10);
}

export function PortalManager({ session, back }: { session: Session; back: () => void }) {
  const { token } = session;
  const [portals, setPortals] = useState<PortalSummary[]>([]);
  const [selected, setSelected] = useState<string>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  async function load() {
    setPortals(await api<PortalSummary[]>('/portals?includeArchived=1', token));
  }
  useEffect(() => { void load().catch((error) => setError(message(error))); }, []);
  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const formData = new FormData(form);
    try {
      const portal = await api<PortalSummary>('/portals', token, json('POST', { name: formData.get('name') }));
      form.reset();
      await load();
      setSelected(portal.id);
    } catch (error) { setError(message(error)); }
  }
  const current = portals.find((portal) => portal.id === selected);
  return <div className="stack">
    <button type="button" onClick={back}>← Portal</button>
    <h1>Portals</h1>
    {error && <p className="error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <form className="panel stack" onSubmit={(event) => void create(event)}>
      <label>New portal name <input name="name" required maxLength={120} /></label>
      <button className="primary">Create portal</button>
    </form>
    <ul className="plain stack">{portals.map((portal) => <li className="panel stack" key={portal.id}>
      <div className="inline spread">
        <button type="button" onClick={() => setSelected(portal.id)}>
          <strong>{portal.name}</strong> <small className="muted">{portal.kind}
            {portal.currentPublishedVersion ? ' · published v' + portal.currentPublishedVersion : ' · unpublished'}
            {portal.currentDraftVersion ? ' · draft v' + portal.currentDraftVersion : ''}
            {portal.archivedAt ? ' · archived' : ''}</small>
        </button>
        {!portal.archivedAt && <span className="inline">
          <button type="button" onClick={() => {
            const name = window.prompt('Rename portal', portal.name);
            if (!name) return;
            void api('/portals/' + portal.id, token, json('PATCH', { name }))
              .then(load).catch((error) => setError(message(error)));
          }}>Rename</button>
          {portal.kind !== 'home' && <button type="button" onClick={() => {
            if (!window.confirm('Archive this portal?')) return;
            void api('/portals/' + portal.id, token, json('DELETE'))
              .then(async () => { setNotice('Portal archived.'); await load(); })
              .catch((error) => setError(message(error)));
          }}>Archive</button>}
        </span>}
      </div>
    </li>)}</ul>
    {current && !current.archivedAt && <PortalEditor key={current.id} session={session} portal={current}
      onPublished={() => { setNotice('Portal published.'); void load(); }} />}
  </div>;
}

function PortalEditor({ session, portal, onPublished }: {
  session: Session; portal: PortalSummary; onPublished: () => void;
}) {
  const { token } = session;
  const [draft, setDraft] = useState<DraftResponse>();
  const [pages, setPages] = useState<PortalPageDoc[]>([]);
  const [versions, setVersions] = useState<VersionRow[]>([]);
  const [problems, setProblems] = useState<{ instanceId: string; status: string; reason?: string }[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [apps, setApps] = useState<(AppSummary & { spaceId?: string | null })[]>([]);
  const [groups, setGroups] = useState<AppGroup[]>([]);
  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const [appDetails, setAppDetails] = useState<Record<string, {
    views: { id: string; name?: string }[]; fields: Field[]; charts: ChartDefinition[];
  }>>({});

  async function loadDraft() {
    const next = await api<DraftResponse>('/portals/' + portal.id + '/draft', token);
    setDraft(next);
    setPages(JSON.parse(JSON.stringify(next.pages)) as PortalPageDoc[]);
    setProblems([]);
  }
  async function loadVersions() {
    setVersions(await api<VersionRow[]>('/portals/' + portal.id + '/versions', token));
  }
  useEffect(() => {
    void loadDraft().catch((error) => setError(message(error)));
    void loadVersions().catch(() => undefined);
    void api<(AppSummary & { spaceId?: string | null })[]>('/apps', token).then(setApps).catch(() => undefined);
    void api<{ groups: AppGroup[] }>('/tenant/app-groups', token)
      .then(({ groups }) => setGroups(groups)).catch((error) => setError(message(error)));
    void api<SpaceSummary[]>('/spaces', token).then(setSpaces).catch(() => undefined);
  }, [portal.id]);

  async function ensureAppDetail(appId: string) {
    if (!appId || appDetails[appId]) return;
    try {
      const [app, charts] = await Promise.all([
        api<{ views: { id: string; name?: string }[]; fields: Field[] }>('/apps/' + appId, token),
        api<ChartDefinition[]>('/apps/' + appId + '/charts', token).catch(() => [] as ChartDefinition[]),
      ]);
      setAppDetails((current) => ({ ...current, [appId]: { views: app.views ?? [], fields: app.fields ?? [], charts } }));
    } catch { /* pickers stay empty; publish precheck will report */ }
  }

  function updatePages(next: PortalPageDoc[]) { setPages(next); }
  function updateWidget(pageIndex: number, widgetIndex: number, patch: Partial<PortalWidgetInstance>) {
    updatePages(pages.map((page, i) => i !== pageIndex ? page : {
      ...page,
      widgets: page.widgets.map((widget, j) => j !== widgetIndex ? widget : { ...widget, ...patch }),
    }));
  }
  function updateConfig(pageIndex: number, widgetIndex: number, config: Record<string, unknown>) {
    updatePages(pages.map((page, i) => i !== pageIndex ? page : {
      ...page,
      widgets: page.widgets.map((widget, j) => j !== widgetIndex ? widget : { ...widget, config }),
    }));
  }

  async function save(): Promise<boolean> {
    if (!draft) return false;
    setError(''); setNotice('');
    try {
      const result = await api<{ version: number; revision: number }>('/portals/' + portal.id + '/draft', token,
        json('PUT', {
          baseVersion: draft.version ?? draft.baseVersion,
          baseRevision: draft.revision, pages,
        }));
      setNotice('Draft saved (v' + result.version + ', revision ' + result.revision + ').');
      await loadDraft();
      await loadVersions();
      return true;
    } catch (error) {
      setError(message(error) + (error instanceof Error && 'status' in error && (error as { status?: number }).status === 409
        ? ' Reload the draft before saving again.' : ''));
      return false;
    }
  }

  async function publish() {
    setError(''); setNotice(''); setProblems([]);
    try {
      if (!await save()) return;
      const result = await api<{ published: number }>('/portals/' + portal.id + '/publish', token, json('POST', {}));
      setNotice('Published version ' + result.published + '.');
      await loadDraft();
      await loadVersions();
      onPublished();
    } catch (error) {
      const body = (error as { body?: { problems?: typeof problems } }).body;
      if (body?.problems) setProblems(body.problems);
      setError(message(error));
    }
  }

  async function discardDraft() {
    if (!window.confirm('Discard the current draft? The editor restarts from the published version.')) return;
    setError(''); setNotice('');
    try {
      await api('/portals/' + portal.id + '/draft', token, json('DELETE'));
      setNotice('Draft discarded. The editor now starts from the published version.');
      await loadDraft();
      await loadVersions();
    } catch (error) { setError(message(error)); }
  }

  async function rollback(version: number) {
    if (!window.confirm('Roll back to version ' + version + '? It is copied into a new published version.')) return;
    setError(''); setNotice('');
    try {
      const result = await api<{ published: number; rolledBackFrom: number }>(
        '/portals/' + portal.id + '/rollback', token, json('POST', { sourceVersion: version }));
      setNotice('Rolled back: v' + result.rolledBackFrom + ' copied to v' + result.published + '.');
      await loadDraft();
      await loadVersions();
      onPublished();
    } catch (error) { setError(message(error)); }
  }

  if (!draft) return <p className="muted">Loading editor…</p>;
  const evaluations = new Map(draft.evaluations.map((item) => [item.instanceId, item]));
  return <section className="stack" aria-label="Portal editor">
    <h2>Edit: {portal.name}</h2>
    {draft.stale && <div className="panel stack" role="alert">
      <strong>This draft is stale.</strong>
      <p className="muted">The published version moved (a publish or rollback landed after this
        draft was created), so it cannot be published. Discard it and restart from the
        published version.</p>
      <div><button type="button" onClick={() => void discardDraft()}>Discard draft</button></div>
    </div>}
    {error && <p className="error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {problems.length > 0 && <div className="panel stack"><strong>Publish precheck failed:</strong>
      <ul>{problems.map((problem) => <li key={problem.instanceId}>
        {problem.instanceId}: {problem.status}{problem.reason ? ' (' + problem.reason + ')' : ''}</li>)}</ul></div>}
    {pages.map((page, pageIndex) => <fieldset className="stack panel" key={page.id}>
      <legend>Page {pageIndex + 1}</legend>
      <div className="inline">
        <label>Title <input value={page.title} onChange={(event) => updatePages(pages.map((item, i) =>
          i === pageIndex ? { ...item, title: event.target.value } : item))} /></label>
        {pages.length > 1 && <button type="button" onClick={() =>
          updatePages(pages.filter((_, i) => i !== pageIndex))}>Remove page</button>}
      </div>
      {[...page.widgets].sort((a, b) => a.layout.y - b.layout.y || a.layout.x - b.layout.x)
        .map((widget) => {
          const widgetIndex = page.widgets.indexOf(widget);
          const evaluation = evaluations.get(widget.instanceId);
          return <fieldset className="stack" key={widget.instanceId}>
            <legend>{widget.typeId}{evaluation && evaluation.status !== 'ok'
              ? ' — ' + evaluation.status + (evaluation.reason ? ' (' + evaluation.reason + ')' : '') : ''}</legend>
            <WidgetConfigForm session={session} widget={widget} apps={apps} spaces={spaces} groups={groups}
              appDetails={appDetails} ensureAppDetail={ensureAppDetail}
              onConfig={(config) => updateConfig(pageIndex, widgetIndex, config)}
              onLayout={(layout) => updateWidget(pageIndex, widgetIndex, { layout })} />
            <div className="inline">
              <button type="button" onClick={() => updatePages(pages.map((item, i) => i !== pageIndex ? item : {
                ...item, widgets: item.widgets.filter((_, j) => j !== widgetIndex),
              }))}>Remove widget</button>
            </div>
          </fieldset>;
        })}
      <AddWidget onAdd={(typeId) => {
        const meta = WIDGET_TYPE_META.find((item) => item.typeId === typeId)!;
        const maxY = page.widgets.reduce((max, widget) => Math.max(max, widget.layout.y + widget.layout.h), 0);
        updatePages(pages.map((item, i) => i !== pageIndex ? item : {
          ...item,
          widgets: [...item.widgets, {
            instanceId: newInstanceId(), typeId,
            config: typeId === 'rich-text' ? { bodyHtml: '<p>Text</p>' }
              : typeId === 'app-grid' ? { showCreate: true } : {},
            layout: { x: 0, y: maxY, ...meta.defaultLayout },
          }],
        }));
      }} />
    </fieldset>)}
    <div className="inline">
      <button type="button" onClick={() => updatePages([...pages, {
        id: 'page-' + newInstanceId(), title: 'Page ' + (pages.length + 1), widgets: [],
      }])}>Add page</button>
      <button type="button" onClick={() => void save()}>Save draft</button>
      <button type="button" className="primary" onClick={() => void publish()}>Publish</button>
    </div>
    <fieldset className="stack panel"><legend>Version history</legend>
      {versions.length ? <ul className="plain stack">{versions.map((row) => <li key={row.version} className="inline spread">
        <span>v{row.version} · {row.status}{row.sourceVersion ? ' · copied from v' + row.sourceVersion : ''}
          <small className="muted"> · {new Date(row.createdAt).toLocaleString()}</small></span>
        {row.status === 'SUPERSEDED' && <button type="button" onClick={() => void rollback(row.version)}>
          Roll back to this version</button>}
      </li>)}</ul> : <p className="muted">No versions yet.</p>}
    </fieldset>
  </section>;
}

function AddWidget({ onAdd }: { onAdd: (typeId: string) => void }) {
  const [typeId, setTypeId] = useState('rich-text');
  return <div className="inline">
    <select value={typeId} onChange={(event) => setTypeId(event.target.value)} aria-label="Widget type">
      {WIDGET_TYPE_META.map((meta) => <option key={meta.typeId} value={meta.typeId}>{meta.label}</option>)}
    </select>
    <button type="button" onClick={() => onAdd(typeId)}>Add widget</button>
  </div>;
}

function WidgetConfigForm({ session, widget, apps, spaces, groups, appDetails, ensureAppDetail, onConfig, onLayout }: {
  session: Session; widget: PortalWidgetInstance;
  apps: (AppSummary & { spaceId?: string | null })[]; spaces: SpaceSummary[]; groups: AppGroup[];
  appDetails: Record<string, { views: { id: string; name?: string }[]; fields: Field[]; charts: ChartDefinition[] }>;
  ensureAppDetail: (appId: string) => Promise<void>;
  onConfig: (config: Record<string, unknown>) => void;
  onLayout: (layout: PortalWidgetInstance['layout']) => void;
}) {
  const config = widget.config;
  const set = (patch: Record<string, unknown>) => onConfig({ ...config, ...patch });
  const appId = typeof config.appId === 'string' ? config.appId : '';
  const groupId = typeof config.groupId === 'string' ? config.groupId : '';
  useEffect(() => { if (appId) void ensureAppDetail(appId); }, [appId]);
  const detail = appId ? appDetails[appId] : undefined;
  const number = (value: unknown, fallback: number) => typeof value === 'number' ? value : fallback;
  return <div className="stack">
    <label>Block title <input value={typeof config.title === 'string' ? config.title : ''}
      onChange={(event) => set({ title: event.target.value })} maxLength={200} /></label>
    {(widget.typeId === 'announcements' || widget.typeId === 'process-inbox' || widget.typeId === 'notifications'
      || widget.typeId === 'record-list') && <label>Items to show <input type="number" min={1} max={100}
        value={number(config.limit, widget.typeId === 'process-inbox' ? 20 : 10)}
        onChange={(event) => set({ limit: Number(event.target.value) })} /></label>}
    {widget.typeId === 'app-grid' && <>
      <label>Space filter <select value={typeof config.spaceId === 'string' ? config.spaceId : ''}
        onChange={(event) => set({ spaceId: event.target.value || null })}>
        <option value="">All applications</option>
        {spaces.map((space) => <option key={space.id} value={space.id}>{space.name}</option>)}
      </select></label>
      <label>Application group filter <select value={groupId}
        onChange={(event) => set({ groupId: event.target.value || undefined })}>
        <option value="">All groups</option>
        {groupId && !groups.some((group) => group.id === groupId) &&
          <option value={groupId}>Unavailable group</option>}
        {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
      </select></label>
      <label className="option"><input type="checkbox" checked={config.showCreate !== false}
        onChange={(event) => set({ showCreate: event.target.checked })} /> Show “New application”</label>
    </>}
    {(widget.typeId === 'chart' || widget.typeId === 'record-list') && <>
      <label>Application <select value={appId} onChange={(event) => set({
        appId: event.target.value, chartId: undefined, viewId: undefined, fieldIds: undefined,
      })}>
        <option value="">Select an application…</option>
        {apps.map((app) => <option key={app.id} value={app.id}>{app.name}</option>)}
      </select></label>
      {widget.typeId === 'chart' && <label>Chart <select value={typeof config.chartId === 'string' ? config.chartId : ''}
        onChange={(event) => set({ chartId: event.target.value })}>
        <option value="">Select a chart…</option>
        {(detail?.charts ?? []).map((chart) => <option key={chart.id} value={chart.id}>{chart.name}</option>)}
      </select></label>}
      {widget.typeId === 'record-list' && <>
        <label>View <select value={typeof config.viewId === 'string' ? config.viewId : ''}
          onChange={(event) => set({ viewId: event.target.value || undefined })}>
          <option value="">Default view</option>
          {(detail?.views ?? []).map((view) => <option key={view.id} value={view.id}>{view.name ?? view.id}</option>)}
        </select></label>
        <fieldset><legend>Columns (empty = all visible)</legend>
          {(detail?.fields ?? []).map((field) => <label className="option" key={field.fieldId}>
            <input type="checkbox"
              checked={Array.isArray(config.fieldIds) && (config.fieldIds as string[]).includes(field.fieldId)}
              onChange={(event) => {
                const current = Array.isArray(config.fieldIds) ? [...config.fieldIds as string[]] : [];
                set({ fieldIds: event.target.checked
                  ? [...current, field.fieldId] : current.filter((id) => id !== field.fieldId) });
              }} /> {field.name}</label>)}
        </fieldset>
      </>}
    </>}
    {widget.typeId === 'rich-text' && <RichTextEditor id={'portal-rich-' + widget.instanceId}
      html={typeof config.bodyHtml === 'string' ? config.bodyHtml : ''} disabled={false}
      onChange={(value) => set({ bodyHtml: value })} />}
    <div className="inline">
      {(['x', 'y', 'w', 'h'] as const).map((axis) => <label key={axis}>{axis} <input type="number"
        value={widget.layout[axis]} min={axis === 'x' ? 0 : axis === 'w' || axis === 'h' ? 1 : 0}
        max={axis === 'x' ? 11 : axis === 'w' ? 12 : axis === 'h' ? 40 : 999}
        onChange={(event) => onLayout({ ...widget.layout, [axis]: Number(event.target.value) })} /></label>)}
    </div>
    {session.profile.isAdmin && widget.typeId !== 'rich-text' && widget.typeId !== 'space-list' && !appId
      && (widget.typeId === 'chart' || widget.typeId === 'record-list')
      && <p className="muted">Pick an application to finish configuring this block.</p>}
  </div>;
}
