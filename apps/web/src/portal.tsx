import { DesignerEntry } from './designer-entry';
import { useLanguage, type MessageKey } from './i18n';
import type { AggregateResult, ChartDefinition } from '@suzubase/shared-types';
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { formatMemberTimestamp, api, appPath, json, memberHourCycle, message, type App, type AppSummary, type Field, type Session } from './api';
import { ChartRenderer, type CrosstabBundle } from './charts';
import { displayValue } from './forms';
import { localizeNoticeText } from './notification-center';
import { RichTextEditor, RichTextValue } from './rich-text';
import type { SpaceSummary } from './spaces';
import { AppGlyph, appIconGlyph } from './app-icon';
import { Button, EmptyState } from './design-system/components';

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

type Navigate = (appId: string, recordId?: string, settingsTab?: 'Form') => void;

const WIDGET_LABELS: Partial<Record<string, MessageKey>> = {
  'announcements': 'f1Announcements',
  'process-inbox': 'f1WorkInbox',
  'notifications': 'f1Notifications',
  'space-list': 'f1Spaces',
  'app-grid': 'f1Applications',
  'chart': 'f1TabCharts',
  'record-list': 'viewRecords',
  'rich-text': 'f1RichText',
};

interface AnnouncementItem { id: string; kind: 'announcement' | 'todo'; title: string; body: string; pinned: boolean; createdAt: string }
interface InboxItem { appId: string; appName: string; recordId: string; recordNo: string; stateName: string | null; actedAt?: string }
interface NoticeItem {
  id: string; appId: string | null; appName: string; title: string; body: string;
  sourceType: 'RECORD' | 'SYSTEM' | 'SPACE'; ruleKey: string; readAt: string | null; createdAt: string;
}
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
  const { t } = useLanguage();
  const payload = data as {
    kind: 'aggregate' | 'crosstab'; chart: ChartDefinition | null;
    result?: AggregateResult; fields: Field[];
  } & Partial<CrosstabBundle>;
  if (!payload.chart) return <p className="muted">{t('f1ChartUnavailable')}</p>;
  const chart = payload.chart;
  return <ChartRenderer fields={payload.fields} type={chart.type} style={chart.style}
    groupBy={chart.groupBy} measures={chart.measures}
    result={payload.kind === 'aggregate' ? payload.result : undefined}
    crosstab={payload.kind === 'crosstab' ? {
      cells: payload.cells!, rowTotals: payload.rowTotals!,
      colTotals: payload.colTotals!, grandTotal: payload.grandTotal ?? null,
    } : undefined}
    timeZone={session.profile.timeZone} timeFormat={session.profile.timeFormat} />;
}

export function RecordListView({ session, data, openRecord }: {
  session: Session; data: unknown; openRecord: (recordId: string) => void;
}) {
  const { t } = useLanguage();
  const payload = data as { columns: RecordColumn[]; items: RecordRow[]; nextCursor: string | null };
  if (!payload.items.length) return <p className="muted">{t('f1NoRecords')}</p>;
  return <div className="portal-table-wrap"><table className="portal-table">
    <thead><tr><th>{t('f1RecordNoHeading')}</th>{payload.columns.map((column) => <th key={column.fieldId}>{column.name}</th>)}</tr></thead>
    <tbody>{payload.items.map((row) => <tr key={row.id} onClick={() => openRecord(row.id)}>
      <td>{row.recordNo}</td>
      {payload.columns.map((column) => <td key={column.fieldId}>
        {row.data[column.fieldId] ? displayValue(pseudoField(column), row.data[column.fieldId], session.profile.timeZone, undefined, session.profile.timeFormat) : '—'}
      </td>)}
    </tr>)}</tbody>
  </table></div>;
}

function AnnouncementsView({ session, data, reload }: {
  session: Session; data: unknown; reload: () => void;
}) {
  const { t } = useLanguage();
  const { token, profile } = session;
  const [error, setError] = useState('');
  const items = data as AnnouncementItem[];
  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const formData = new FormData(form);
    try {
      await api('/announcements', token, json('POST', {
        kind: formData.get('kind'), title: formData.get('title'), body: formData.get('body'), pinned: formData.has('pinned'),
      }));
      form.reset();
      reload();
    } catch (error) { setError(message(error)); }
  }
  return <div className="stack">
    {error && <p className="error" role="alert">{error}</p>}
    {items.length ? <ul className="plain stack">{items.map((item) => <li className="panel stack" key={item.id}>
      <div className="inline spread"><strong>{item.pinned ? '📌 ' : ''}{item.kind === 'todo' && <span className="badge">{t('b3cTodo')} </span>}{item.title}</strong>
        {profile.isAdmin && <button type="button" onClick={() => {
          void api('/announcements/' + item.id, token, json('DELETE')).then(reload)
            .catch((error) => setError(message(error)));
        }}>{t('f1Delete')}</button>}</div>
      <p className="comment-body">{item.body}</p>
      <small className="muted">{new Date(item.createdAt).toLocaleString('ja-JP', { timeZone: profile.timeZone, hourCycle: memberHourCycle(profile.timeFormat) })}</small>
    </li>)}</ul> : <p className="muted">{t('f1NoAnnouncements')}</p>}
    {profile.isAdmin && <form className="panel stack" onSubmit={(event) => void add(event)}>
      <label>{t('b3cAnnouncementKind')}<select name="kind" defaultValue="announcement">
        <option value="announcement">{t('b3cKindAnnouncement')}</option>
        <option value="todo">{t('b3cTodo')}</option>
      </select></label>
      <label>{t('f1Title')}<input name="title" required maxLength={200} /></label>
      <label>{t('f1Body')}<textarea name="body" required rows={3} maxLength={10000} /></label>
      <label className="option"><input type="checkbox" name="pinned" /> {t('f1PinAnnouncement')}</label>
      <button className="primary">{t('f1PostAnnouncement')}</button>
    </form>}
  </div>;
}

function ProcessInboxView({ data, navigate }: { data: unknown; navigate: Navigate }) {
  const { t } = useLanguage();
  const [tab, setTab] = useState<'pending' | 'processed'>('pending');
  const inbox = data as { pending: InboxItem[]; processed: InboxItem[] };
  const items = tab === 'pending' ? inbox.pending : inbox.processed;
  return <div className="stack">
    <div className="inline" role="tablist" aria-label={t('f1InboxTabs')}>
      <button type="button" role="tab" aria-selected={tab === 'pending'} onClick={() => setTab('pending')}>
        {t('f1Pending')}{inbox.pending.length ? ` (${inbox.pending.length})` : ''}</button>
      <button type="button" role="tab" aria-selected={tab === 'processed'} onClick={() => setTab('processed')}>{t('f1ProcessedByMe')}</button>
    </div>
    {items.length ? <ul className="plain stack">{items.map((task) => <li key={task.appId + task.recordId}>
      <button type="button" onClick={() => navigate(task.appId, task.recordId)}>
        {task.appName} {t('f1InboxRecord', { number: task.recordNo })}{task.stateName ? ' · ' + task.stateName : ''}</button></li>)}</ul>
      : <p className="muted">{tab === 'pending' ? t('f1NoPending') : t('f1NoProcessed')}</p>}
  </div>;
}

function NotificationsView({ session, data, onOpen }: {
  session: Session; data: unknown; onOpen?: () => void;
}) {
  const { t } = useLanguage();
  const payload = data as { items: NoticeItem[]; unread: number };
  return <div className="stack">
    {payload.unread > 0 && <p><span className="badge">{t('f1UnreadTotal', { count: payload.unread })}</span></p>}
    {payload.items.length ? <ul className="plain stack">{payload.items.map((item) => {
      const display = localizeNoticeText(item, t);
      return <li key={item.id}>
        <strong>{item.readAt ? '' : '● '}{display.title}</strong>
        <small className="muted"> {item.appName} · {new Date(item.createdAt).toLocaleString('ja-JP', { timeZone: session.profile.timeZone, hourCycle: memberHourCycle(session.profile.timeFormat) })}</small>
        <p className="comment-body">{display.body}</p></li>;
    })}</ul>
      : <p className="muted">{t('f1NoNotifications')}</p>}
    {onOpen && <button type="button" onClick={onOpen}>{t('f1OpenNotificationCenter')}</button>}
  </div>;
}

function SpaceListView({ session, data, openSpace, reload }: {
  session: Session; data: unknown; openSpace: (id: string) => void; reload: () => void;
}) {
  const { t } = useLanguage();
  const { token, profile } = session;
  /* B3 residual: space creation is server-denied for guests and the
     sample guest (2.2.1 rules); the entry must not be presented to
     them at all (R3 §6 regression matrix). */
  const canCreateSpace = !profile.guest && !profile.sampleGuest;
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
    {canCreateSpace && <div className="inline spread"><span />
      <button type="button" className="primary" onClick={() => setCreating(!creating)}>{creating ? t('f1Cancel') : t('f1NewSpace')}</button></div>}
    {error && <p className="error" role="alert">{error}</p>}
    {creating && canCreateSpace && <form className="panel stack" onSubmit={(event) => void create(event)}>
      <label>{t('f1Name')}<input name="name" required maxLength={120} /></label>
      <label>{t('f1Visibility')}<select name="visibility" defaultValue="public">
        <option value="public">{t('f1PublicSpace')}</option>
        <option value="members-only">{t('f1PrivateSpace')}</option>
      </select></label>
      <button className="primary">{t('f1CreateSpace')}</button>
    </form>}
    {(() => {
      // BATCH3-C X-W1: the portal space list groups by category
      // (uncategorized last); with no categories at all it stays flat.
      const categories = new Map<string, SpaceSummary[]>();
      for (const space of spaces) {
        const key = space.category?.trim() ? space.category.trim() : '';
        const list = categories.get(key) ?? [];
        list.push(space);
        categories.set(key, list);
      }
      const ordered = [...categories.entries()].sort(([a], [b]) =>
        (a === '' ? 1 : 0) - (b === '' ? 1 : 0) || a.localeCompare(b));
      const renderGrid = (list: SpaceSummary[]) => <div className="app-grid">{list.map((space) => (
        <button className="app-card" key={space.id} onClick={() => openSpace(space.id)}>
          <span><strong>{space.name}</strong>
            <small>{space.visibility === 'members-only' ? t('f1MembersOnly') : t('f1Public')} {t('f1SpaceCounts', { apps: space.appCount, members: space.memberSubjects })}</small></span>
        </button>))}</div>;
      if (ordered.length <= 1) return renderGrid(spaces);
      return ordered.map(([category, list]) => <div className="stack" key={category || '__none'}>
        <h3>{category || t('b3cUncategorized')}</h3>
        {renderGrid(list)}
      </div>);
    })()}
    {!spaces.length && <p className="muted">{t('f1NoJoinableSpaces')}</p>}
  </div>;
}


interface CreationPreviewColumn { header: string; name: string; type: string; mixed: boolean; note: string | null; samples: string[] }
interface CreationPreview { kind: string; encoding: string | null; rowCount: number; columns: CreationPreviewColumn[] }

function CreateFromFile({ token, navigate }: { token: string; navigate: Navigate }) {
  const { t } = useLanguage();
  const [payload, setPayload] = useState<{ kind: 'csv' | 'xlsx'; contentBase64: string } | null>(null);
  const [preview, setPreview] = useState<CreationPreview | null>(null);
  const [columns, setColumns] = useState<{ header: string; name: string; type: string }[]>([]);
  const [encoding, setEncoding] = useState('utf-8');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState('');
  // CORE-B3: the app name starts as the file's name (editable), and the
  // management code is no longer asked for up front -- the server assigns
  // one unless the user opens the advanced area and types their own.
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const fileBytesRef = useRef<ArrayBuffer | null>(null);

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
    fileBytesRef.current = await file.arrayBuffer().catch(() => null);
    setName((current) => current || file.name.replace(/\.[^.]+$/, ''));
    let dataUrl: string;
    try {
      dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
    } catch {
      setPayload(null);
      setPreview(null);
      setError(t('r4FileReadFailed'));
      return;
    }
    const next = { kind, contentBase64: dataUrl.split(',')[1] ?? '' } as { kind: 'csv' | 'xlsx'; contentBase64: string };
    setPayload(next);
    await runPreview(next);
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!payload || !preview) return;
    setBusy(true); setError('');
    try {
      // CORE-B3 idempotency: the digest binds the file bytes and the
      // confirmed mapping, so a repeated submit (double click, network
      // retry) resolves to the application the first submit created
      // instead of building a second one; changing the mapping makes it
      // a new task with a different digest.
      let requestDigest: string | undefined;
      if (fileBytesRef.current) {
        try {
          const fileBytes = new Uint8Array(fileBytesRef.current);
          const mappingBytes = new TextEncoder().encode(JSON.stringify(columns));
          const joined = new Uint8Array(fileBytes.length + 1 + mappingBytes.length);
          joined.set(fileBytes, 0);
          joined[fileBytes.length] = 10;
          joined.set(mappingBytes, fileBytes.length + 1);
          const hash = await crypto.subtle.digest('SHA-256', joined);
          requestDigest = [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
        } catch { requestDigest = undefined; }
      }
      const trimmedCode = code.trim();
      const body = {
        ...payload,
        ...(payload.kind === 'csv' ? { encoding } : {}),
        name: name.trim(),
        ...(trimmedCode ? { code: trimmedCode } : {}),
        ...(requestDigest ? { requestDigest } : {}),
        columns,
      };
      const created = await api<{ app: { id: string }; import: { imported: number; failed: number; errorReport: { line: number }[] } }>('/app-creation', token, json('POST', body));
      const { imported, failed, errorReport } = created.import;
      setResult(failed
        ? t('r4ImportRowsWithFailures', { imported, failed, line: errorReport[0]?.line ?? '?' })
        : t('r4ImportRows', { imported }));
      navigate(created.app.id);
    } catch (caught) { setError(message(caught)); }
    setBusy(false);
  }

  return <div className="panel stack">
    <strong>{t('f1CreateFromSheet')}</strong>
    <p className="muted">{t('f1CreateFromSheetHelp')}</p>
    <label>{t('f1File')} <input type="file" accept=".csv,.xlsx" onChange={(event) => {
      const file = event.target.files?.[0];
      if (file) void onFile(file);
    }} /></label>
    {error && <p className="error" role="alert">{error}</p>}
    {busy && <p className="muted">{t('f1Working')}</p>}
    {preview && payload && <form className="stack" onSubmit={(event) => void create(event)}>
      <p className="muted">{preview.rowCount} {t('f1DetectedRows')}</p>
      {payload.kind === 'csv' && <label>{t('f1TextEncoding')} <select value={encoding} onChange={(event) => {
        setEncoding(event.target.value);
        if (payload) void runPreview(payload, event.target.value);
      }}>
        <option value="utf-8">{t('f1Utf8')}</option>
        <option value="shift_jis">{t('f1ShiftJis')}</option>
      </select></label>}
      <table className="data-table"><thead><tr><th>{t('f1Column')}</th><th>{t('f1FieldName')}</th><th>{t('f1Type')}</th><th>{t('f1Samples')}</th></tr></thead>
        <tbody>{preview.columns.map((column, index) => <tr key={column.header}>
          <td>{column.header}{column.mixed && <> <span className="badge">{t('f1MixedText')}</span></>}{column.note && <><br /><small className="muted">{column.note}</small></>}</td>
          <td><input value={columns[index]?.name ?? column.name} onChange={(event) => setColumns((current) =>
            current.map((entry, at) => at === index ? { ...entry, name: event.target.value } : entry))} required /></td>
          <td><select value={columns[index]?.type ?? column.type} onChange={(event) => setColumns((current) =>
            current.map((entry, at) => at === index ? { ...entry, type: event.target.value } : entry))}>
            <option value="text">{t('f1Text')}</option>
            <option value="multiline">{t('f1Multiline')}</option>
            <option value="number">{t('f1Number')}</option>
            <option value="date">{t('f1Date')}</option>
            <option value="datetime">{t('f1Datetime')}</option>
          </select></td>
          <td><small className="muted">{column.samples.join(' / ')}</small></td>
        </tr>)}</tbody></table>
      <label>{t('f1ApplicationName')} <input name="name" required value={name}
        onChange={(event) => setName(event.target.value)} /></label>
      <details>
        <summary>{t('tierAdvanced')}</summary>
        <label>{t('f1AppCodeInput')} <input name="code" value={code}
          onChange={(event) => setCode(event.target.value)} pattern="[a-z][a-z0-9_\-]{0,63}"
          placeholder={t('f1AppCodeAutoHint')} /></label>
        <small className="muted">{t('f1AppCodeAutoHint')}</small>
      </details>
      <button className="primary" disabled={busy}>{t('f1CreateAndImport')}</button>
      {result && <p className="muted">{result}</p>}
    </form>}
  </div>;
}

interface AppGroup { id: string; name: string }
interface AppGridItem extends AppSummary {
  groupId: string | null;
  groupName: string | null;
  isFavorite: boolean;
  spaceId: string | null;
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
  const [importing, setImporting] = useState(false);
  const { t } = useLanguage();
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
  const canCreate = !profile.guest && !profile.sampleGuest && (profile.isAdmin || profile.canCreateApps || profile.allowAppCreation);
  if (creating && canCreate) return <DesignerEntry token={token} onCancel={() => setCreating(false)}
    onCreate={(appId) => navigate(appId, undefined, 'Form')} />;
  return <div className="stack">
    <div className="toolbar">
      {canFavorite && <label className="option"><input type="checkbox" checked={favoritesOnly}
        onChange={(event) => setFavoritesOnly(event.target.checked)} /> {t('f1FavoritesOnly')}</label>}
      {!widget.config.groupId && groups.size > 0 && <label>{t('f1ApplicationGroup')} <select value={groupId}
        onChange={(event) => setSelectedGroup(event.target.value)}>
        <option value="">{t('f1AllGroups')}</option>
        {[...groups].sort(([, a], [, b]) => a.localeCompare(b)).map(([id, name]) =>
          <option key={id} value={id}>{name}</option>)}
      </select></label>}
      {widget.config.showCreate !== false && canCreate && <>
        <button className="primary" onClick={() => setCreating(true)}>{t('entryCreate')}</button>
        <button type="button" aria-expanded={importing} onClick={() => setImporting(!importing)}>{t('entryImport')}</button>
      </>}
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    {importing && canCreate && <CreateFromFile token={token} navigate={navigate} />}
    <div className="app-grid">{visible.map((app) =>
      <div className="app-grid-item" key={app.id}>
        <button type="button" className="app-card" onClick={() => navigate(app.id)}>
          <span className="app-icon" aria-hidden="true">{appIconGlyph(app.icon) ?? app.name.slice(0, 1)}</span>
          <span><strong>{app.name}</strong><small>{app.description || app.code}</small>{app.firstPublishedAt === null && <small>{t('appUnpublishedBadge')}</small>}{app.recordUpdatedAt && <small>{t('b9RecordUpdated', { at: formatMemberTimestamp(app.recordUpdatedAt, profile) })}</small>}{app.archivedAt && <small>{t('f1Archived')}</small>}</span>
        </button>
        {canFavorite && <button type="button" className="app-favorite"
          aria-label={t('f1cFavoriteApp', { name: app.name })} aria-pressed={app.isFavorite} disabled={favorites.pending[app.id]}
          onClick={() => {
            setError('');
            void favorites.set(app.id, !app.isFavorite).catch((error) => setError(message(error)));
          }}>{app.isFavorite ? '★' : '☆'}</button>}
      </div>)}</div>
    {apps.length === 0 && (canCreate
      ? <EmptyState kind="not-created" title={t('phNoAppsTitle')} description={t('phNoAppsHelp')}
          action={{ label: t('phCreateApp'), onClick: () => setCreating(true) }} />
      : <EmptyState kind="no-permission" title={t('phNoAppsNoCreateTitle')} description={t('phNoAppsNoCreateHelp')} />)}
    {!visible.length && apps.length > 0 && <p className="muted">{favoritesOnly ? t('f1NoFavoriteApps') : t('f1NoAvailableApps')}</p>}
  </div>;
}

export function WidgetDataView({ session, typeId, data, navigate, openSpace, onOpenNotifications, reload }: {
  session: Session; typeId: string; data: unknown; navigate: Navigate;
  openSpace: (id: string) => void; onOpenNotifications?: () => void; reload: () => void;
}) {
  const { t } = useLanguage();
  switch (typeId) {
    case 'announcements': return <AnnouncementsView session={session} data={data} reload={reload} />;
    case 'process-inbox': return <ProcessInboxView data={data} navigate={navigate} />;
    case 'notifications': return <NotificationsView session={session} data={data} onOpen={onOpenNotifications} />;
    case 'space-list': return <SpaceListView session={session} data={data} openSpace={openSpace} reload={reload} />;
    case 'app-grid': return null; // rendered by WidgetBlock (needs the widget config)
    case 'chart': return <ChartWidgetView session={session} data={data} />;
    case 'record-list': return null; // rendered by WidgetBlock (needs the target app id)
    case 'rich-text': return <RichTextValue html={(data as { html: string }).html} />;
    default: return <p className="muted">{t('f1UnsupportedWidget')}</p>;
  }
}

function WidgetBlock({ session, portalId, widget, navigate, openSpace, onOpenNotifications, favorites }: {
  session: Session; portalId: string; widget: PortalWidgetInstance; navigate: Navigate;
  openSpace: (id: string) => void; onOpenNotifications?: () => void; favorites: AppFavorites;
}) {
  const { t } = useLanguage();
  const { token } = session;
  const { outcome, reload } = useWidgetData(portalId, widget.instanceId, token);
  const label = WIDGET_LABELS[widget.typeId];
  const title = typeof widget.config.title === 'string' && widget.config.title
    ? widget.config.title : label && widget.typeId !== 'rich-text' ? t(label) : '';
  return <section className="panel stack portal-widget" aria-label={title || (label ? t(label) : t('f1WidgetType'))}
    style={{ gridColumn: `${widget.layout.x + 1} / span ${widget.layout.w}`, gridRow: `${widget.layout.y + 1} / span ${widget.layout.h}` }}>
    {title && <h2>{title}</h2>}
    {!outcome ? <p className="muted">{t('f1Loading')}</p>
      : outcome.state === 'timeout' ? <p className="muted">{t('f1WidgetTimeout')} <button type="button" onClick={reload}>{t('f1Retry')}</button></p>
      : outcome.state === 'busy' ? <p className="muted">{t('f1WidgetBusy')} <button type="button" onClick={reload}>{t('f1Retry')}</button></p>
      : outcome.state === 'error' ? <p className="muted">{t('f1WidgetFailed')} <button type="button" onClick={reload}>{t('f1Retry')}</button></p>
      : outcome.state !== 'ok' ? <p className="muted">{t('f1WidgetUnavailable')}</p>
      : widget.typeId === 'app-grid' ? <AppGridView session={session} widget={widget} data={outcome.data} navigate={navigate} favorites={favorites} />
      : widget.typeId === 'record-list' ? <RecordListView session={session} data={outcome.data}
          openRecord={(recordId) => navigate(String(widget.config.appId), recordId)} />
      : <WidgetDataView session={session} typeId={widget.typeId} data={outcome.data} navigate={navigate}
          openSpace={openSpace} onOpenNotifications={onOpenNotifications}
          reload={reload} />}
  </section>;
}

function useWidgetData(portalId: string, instanceId: string, token: string) {
  const [outcome, setOutcome] = useState<WidgetOutcome>();
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    let live = true;
    setOutcome(undefined);
    void api<WidgetOutcome>('/portals/' + portalId + '/widgets/' + instanceId + '/data', token,
      json('POST', { source: 'published' }))
      .then((result) => { if (live) setOutcome(result); })
      .catch(() => { if (live) setOutcome({ state: 'error' }); });
    return () => { live = false; };
  }, [portalId, instanceId, generation]);
  return { outcome, reload: () => setGeneration((value) => value + 1) };
}

function WidgetStateLine({ outcome, reload }: { outcome: WidgetOutcome | undefined; reload: () => void }) {
  const { t } = useLanguage();
  if (!outcome) return <p className="muted">{t('f1Loading')}</p>;
  if (outcome.state === 'timeout') return <p className="muted">{t('f1WidgetTimeout')} <button type="button" onClick={reload}>{t('f1Retry')}</button></p>;
  if (outcome.state === 'busy') return <p className="muted">{t('f1WidgetBusy')} <button type="button" onClick={reload}>{t('f1Retry')}</button></p>;
  if (outcome.state === 'error') return <p className="muted">{t('f1WidgetFailed')} <button type="button" onClick={reload}>{t('f1Retry')}</button></p>;
  return <p className="muted">{t('f1WidgetUnavailable')}</p>;
}

/* ================= B6: default portal home (R3 §2.2, Contract C C-P03) ====
   The API seeds every tenant's home portal with one fixed document
   (HOME_PORTAL_PAGES in apps/api/src/portal-widgets.ts, mirroring
   migration 0059). A published home layout that still equals that seed is
   "not customized" (D-05) and renders as the new default composition:
   tour card, app rows (recent first), space cards, then one-line aux
   strips for announcements / tasks / notifications that expand only when
   they have content. Any deviation from the seed is a customized portal
   and keeps the widget-grid rendering, untouched. */

const DEFAULT_HOME_WIDGETS: {
  instanceId: string; typeId: string;
  config: Record<string, unknown>;
  layout: { x: number; y: number; w: number; h: number };
}[] = [
  { instanceId: 'home-announcements', typeId: 'announcements', config: { limit: 10 }, layout: { x: 0, y: 0, w: 12, h: 4 } },
  { instanceId: 'home-process-inbox', typeId: 'process-inbox', config: { limit: 20 }, layout: { x: 0, y: 4, w: 6, h: 5 } },
  { instanceId: 'home-notifications', typeId: 'notifications', config: { limit: 10 }, layout: { x: 6, y: 4, w: 6, h: 5 } },
  { instanceId: 'home-space-list', typeId: 'space-list', config: {}, layout: { x: 0, y: 9, w: 12, h: 4 } },
  { instanceId: 'home-app-grid', typeId: 'app-grid', config: { showCreate: true }, layout: { x: 0, y: 13, w: 12, h: 6 } },
];

function flatConfigEquals(a: Record<string, unknown>, b: Record<string, unknown>) {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  return aKeys.length === bKeys.length && aKeys.every((key) => a[key] === b[key]);
}

function isDefaultHomeLayout(model: PortalViewModel) {
  if (model.portal.kind !== 'home' || model.pages.length !== 1) return false;
  const page = model.pages[0];
  if (!page || page.id !== 'home' || page.widgets.length !== DEFAULT_HOME_WIDGETS.length) return false;
  return DEFAULT_HOME_WIDGETS.every((seed) => {
    const widget = page.widgets.find((item) => item.instanceId === seed.instanceId);
    return Boolean(widget) && widget!.typeId === seed.typeId
      && flatConfigEquals(widget!.config, seed.config)
      && widget!.layout.x === seed.layout.x && widget!.layout.y === seed.layout.y
      && widget!.layout.w === seed.layout.w && widget!.layout.h === seed.layout.h;
  });
}

const portalTourKey = (tenantId: string, userId: string) => `suzubase.portalTour.${tenantId}.${userId}`;

/* CORE-B5 (errata CG-CORE-02): the first-run guide is generated from
   the member's role and visible-app state. Creators get
   the create -> publish -> record route; members who can only use
   apps get the open -> check/record route, and the record step drops
   when no visible app grants them record creation. The minimal state
   (unseen / showing / skipped / done) is stored per tenant+user; a
   skipped or finished guide can be re-opened in place from the
   low-weight recall control that stays in this same guide area. The
   recall is a plain button restoring this card's local display
   state -- no route, no link target, no help destination (CG-1
   remains in force). The demo portal keeps the B7 sample-guest
   variant and its permanent dismissal (C-P08). */
type PortalGuideState = 'unseen' | 'showing' | 'skipped' | 'done';

function readPortalGuideState(tenantId: string, userId: string): PortalGuideState {
  try {
    const value = localStorage.getItem(portalTourKey(tenantId, userId));
    if (value === 'showing' || value === 'skipped' || value === 'done') return value;
  } catch { /* Storage may be unavailable. */ }
  return 'unseen';
}

function PortalTourCard({ session, apps }: { session: Session; apps?: AppGridItem[] }) {
  const { t } = useLanguage();
  const { token, profile } = session;
  const [stored, setStored] = useState<PortalGuideState>(
    () => readPortalGuideState(profile.tenantId, profile.userId));
  const [recalled, setRecalled] = useState(false);
  const demo = Boolean(profile.sampleGuest);
  const canCreateApps = profile.isAdmin || profile.canCreateApps || profile.allowAppCreation;
  /* The user-only route may promise the record step only when at
     least one visible app actually grants this member record
     creation; the per-app `can` block on the app detail is the
     authoritative source (the same source the record list uses for
     its own add button). */
  const [anyCreatable, setAnyCreatable] = useState<boolean>();
  useEffect(() => {
    if (demo || canCreateApps || profile.guest || !apps || apps.length === 0) return;
    let live = true;
    void Promise.allSettled(apps.map(async (app) => {
      const detail = await api<App>(appPath(app.id), token);
      return detail.can.create;
    })).then((settled) => {
      if (!live) return;
      setAnyCreatable(settled.some((entry) => entry.status === 'fulfilled' && entry.value));
    });
    return () => { live = false; };
  }, [demo, canCreateApps, profile.guest, apps, token]);

  if (profile.guest) return null;
  if (demo) {
    if (stored !== 'unseen') return null;
    return <div className="sb-guide" role="region" aria-label={t('phTourDemoTitle')}>
      <span className="sb-guide-title">{t('phTourDemoTitle')}</span>
      <span className="sb-guide-steps">{t('phTourDemoChain')}</span>
      <span className="sb-guide-steps">{t('phTourDemoSteps')}</span>
      <Button variant="text" className="sb-guide-skip" onClick={() => {
        try { localStorage.setItem(portalTourKey(profile.tenantId, profile.userId), 'done'); } catch { /* Storage may be unavailable. */ }
        setStored('done');
      }}>{t('phTourSkip')}</Button>
    </div>;
  }

  const persist = (next: PortalGuideState) => {
    try { localStorage.setItem(portalTourKey(profile.tenantId, profile.userId), next); }
    catch { /* Storage may be unavailable. */ }
    setStored(next);
  };
  const route = canCreateApps ? 'creator' : 'user';
  /* Completion is read from the member's real situation, not from a
     click: a creator is done once an app exists to open, a user once
     they have actually opened one (the recent-apps trail). */
  const routeDone = apps !== undefined && (route === 'creator'
    ? apps.length > 0
    : readRecentAppIds(session).length > 0);
  const showing = recalled || stored === 'showing' || (stored === 'unseen' && !routeDone);
  if (!showing) {
    return <div className="sb-guide sb-guide-recall">
      <Button variant="text" className="sb-guide-recall-button" onClick={() => {
        persist('showing');
        setRecalled(true);
      }}>{t('phTourRecall')}</Button>
    </div>;
  }
  const steps = route === 'creator' ? t('phTourStepsCreate')
    : anyCreatable ? t('phTourStepsUse') : t('phTourStepsUseView');
  return <div className="sb-guide" role="region" aria-label={t('phTourTitle')}>
    <span className="sb-guide-title">{t('phTourTitle')}</span>
    <span className="sb-guide-steps">{steps}</span>
    <Button variant="text" className="sb-guide-skip" onClick={() => {
      persist(routeDone ? 'done' : 'skipped');
      setRecalled(false);
    }}>{t('phTourSkip')}</Button>
  </div>;
}

function readRecentAppIds(session: Session): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(
      `suzubase.recentApps.${session.profile.tenantId}.${session.profile.userId}`) ?? '[]');
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  } catch { return []; }
}

function PortalAppsSection({ session, widget, data, navigate, favorites, spaceNames }: {
  session: Session; widget: PortalWidgetInstance; data: unknown; navigate: Navigate;
  favorites: AppFavorites; spaceNames: Map<string, string>;
}) {
  const { token, profile } = session;
  const { t } = useLanguage();
  const [creating, setCreating] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState('');
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [selectedGroup, setSelectedGroup] = useState('');
  const [counts, setCounts] = useState<Map<string, string>>();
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
  const recentIds = useMemo(() => readRecentAppIds(session), [session]);
  const ordered = [...visible].sort((a, b) => {
    const ai = recentIds.indexOf(a.id);
    const bi = recentIds.indexOf(b.id);
    if (ai === -1 && bi === -1) return 0;
    if (ai === -1) return 1;
    if (bi === -1) return -1;
    return ai - bi;
  });
  /* Record counts come from the existing per-app aggregates endpoint
     (the same source the record list falls back to). A failed fetch just
     leaves the count off that row; nothing is estimated. */
  const appIds = apps.map((app) => app.id).join(',');
  useEffect(() => {
    let live = true;
    const ids = appIds ? appIds.split(',') : [];
    if (!ids.length) { setCounts(new Map()); return; }
    void Promise.allSettled(ids.map(async (appId) => {
      const result = await api<{ count: string }>(appPath(appId) + '/records/aggregates', token);
      return [appId, result.count] as const;
    })).then((settled) => {
      if (!live) return;
      const next = new Map<string, string>();
      for (const entry of settled) {
        if (entry.status === 'fulfilled') next.set(entry.value[0], entry.value[1]);
      }
      setCounts(next);
    });
    return () => { live = false; };
  }, [appIds, token]);
  const canFavorite = !profile.guest && !profile.sampleGuest;
  const canCreate = !profile.guest && !profile.sampleGuest && (profile.isAdmin || profile.canCreateApps || profile.allowAppCreation);
  if (creating && canCreate) return <section aria-label={t('f1Applications')}>
    <DesignerEntry token={token} onCancel={() => setCreating(false)}
      onCreate={(appId) => navigate(appId, undefined, 'Form')} /></section>;
  return <section aria-label={t('f1Applications')}>
    <div className="sb-portal-sec-head"><h2>{t('phApps')}</h2>
      <span className="sb-portal-sec-note">{t('shRecentApps')}</span></div>
    <div className="toolbar">
      {canFavorite && <label className="option"><input type="checkbox" checked={favoritesOnly}
        onChange={(event) => setFavoritesOnly(event.target.checked)} /> {t('f1FavoritesOnly')}</label>}
      {!widget.config.groupId && groups.size > 0 && <label>{t('f1ApplicationGroup')} <select value={groupId}
        onChange={(event) => setSelectedGroup(event.target.value)}>
        <option value="">{t('f1AllGroups')}</option>
        {[...groups].sort(([, a], [, b]) => a.localeCompare(b)).map(([id, name]) =>
          <option key={id} value={id}>{name}</option>)}
      </select></label>}
      {widget.config.showCreate !== false && canCreate && <>
        <button className="primary" onClick={() => setCreating(true)}>{t('entryCreate')}</button>
        <button type="button" aria-expanded={importing} onClick={() => setImporting(!importing)}>{t('entryImport')}</button>
      </>}
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    {importing && canCreate && <CreateFromFile token={token} navigate={navigate} />}
    {/* CORE-B5 (errata CG-CORE-01): with no usable apps, a member who
        may create gets the single primary action into the same unified
        creation entry; a member without creation rights gets the
        reason and the one legitimate next step, never a dead end or a
        link into a page they cannot use. */}
    {apps.length === 0
      ? canCreate
        ? <EmptyState kind="not-created" title={t('phNoAppsTitle')} description={t('phNoAppsHelp')}
            action={{ label: t('phCreateApp'), onClick: () => setCreating(true) }} />
        : <EmptyState kind="no-permission" title={t('phNoAppsNoCreateTitle')} description={t('phNoAppsNoCreateHelp')} />
      : ordered.length === 0
        ? <p className="muted">{favoritesOnly ? t('f1NoFavoriteApps') : t('f1NoAvailableApps')}</p>
        : <div className="sb-applist">{ordered.map((app) => {
          const spaceName = app.spaceId ? spaceNames.get(app.spaceId) : undefined;
          const count = counts?.get(app.id);
          return <div className="sb-approw-wrap" key={app.id}>
            <button type="button" className="sb-approw" onClick={() => navigate(app.id)}>
              <AppGlyph icon={app.icon} name={app.name} size={36} />
              <span className="sb-approw-main">
                <span className="sb-approw-name">{app.name}</span>
                {spaceName && <span className="sb-approw-space">{spaceName}</span>}
                {app.archivedAt && <span className="sb-approw-space">{t('f1Archived')}</span>}
              </span>
              <span className="sb-approw-meta">
                {app.recordUpdatedAt && <span className="sb-approw-updated">{t('b9RecordUpdated', { at: formatMemberTimestamp(app.recordUpdatedAt, profile) })}</span>}
                {count !== undefined && <span className="sb-approw-count">{t('phRecordCount', { count })}</span>}
              </span>
            </button>
            {canFavorite && <button type="button" className="app-favorite sb-approw-fav"
              aria-label={t('f1cFavoriteApp', { name: app.name })} aria-pressed={app.isFavorite} disabled={favorites.pending[app.id]}
              onClick={() => {
                setError('');
                void favorites.set(app.id, !app.isFavorite).catch((error) => setError(message(error)));
              }}>{app.isFavorite ? '★' : '☆'}</button>}
          </div>;
        })}</div>}
  </section>;
}

function PortalSpacesSection({ session, data, openSpace, reload }: {
  session: Session; data: unknown; openSpace: (id: string) => void; reload: () => void;
}) {
  const { t } = useLanguage();
  const { token, profile } = session;
  /* Same rule as SpaceListView (B3): space creation is server-denied for
     guests and the sample guest (2.2.1 rules); the entry is not presented
     to them at all. */
  const canCreateSpace = !profile.guest && !profile.sampleGuest;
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
  const categories = new Map<string, SpaceSummary[]>();
  for (const space of spaces) {
    const key = space.category?.trim() ? space.category.trim() : '';
    const list = categories.get(key) ?? [];
    list.push(space);
    categories.set(key, list);
  }
  const ordered = [...categories.entries()].sort(([a], [b]) =>
    (a === '' ? 1 : 0) - (b === '' ? 1 : 0) || a.localeCompare(b));
  const renderCards = (list: SpaceSummary[]) => <div className="sb-spacecards">{list.map((space) => (
    <button type="button" className="sb-spacecard" key={space.id} onClick={() => openSpace(space.id)}>
      <span className="sb-spacecard-name">{space.name}</span>
      {space.description && <span className="sb-spacecard-desc">{space.description}</span>}
      <span className="sb-spacecard-meta">
        {space.visibility === 'members-only' && <>{t('f1MembersOnly')} · </>}
        {t('phSpaceCounts', { apps: space.appCount, members: space.memberSubjects })}
      </span>
    </button>))}</div>;
  return <section aria-label={t('f1Spaces')}>
    <div className="sb-portal-sec-head"><h2>{t('f1Spaces')}</h2>
      {canCreateSpace && <span className="sb-portal-sec-action">
        <button type="button" className="primary" onClick={() => setCreating(!creating)}>
          {creating ? t('f1Cancel') : t('f1NewSpace')}</button></span>}
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    {creating && canCreateSpace && <form className="panel stack" onSubmit={(event) => void create(event)}>
      <label>{t('f1Name')}<input name="name" required maxLength={120} /></label>
      <label>{t('f1Visibility')}<select name="visibility" defaultValue="public">
        <option value="public">{t('f1PublicSpace')}</option>
        <option value="members-only">{t('f1PrivateSpace')}</option>
      </select></label>
      <button className="primary">{t('f1CreateSpace')}</button>
    </form>}
    {!spaces.length
      ? <EmptyState kind="not-created" title={t('phNoSpacesTitle')} description={t('phNoSpacesHelp')} />
      : ordered.length <= 1 ? renderCards(spaces)
        : ordered.map(([category, list]) => <div className="stack" key={category || '__none'}>
          <h3>{category || t('b3cUncategorized')}</h3>
          {renderCards(list)}
        </div>)}
  </section>;
}

function PortalAuxSection({ session, portalId, navigate, onOpenNotifications }: {
  session: Session; portalId: string; navigate: Navigate;
  onOpenNotifications?: () => void;
}) {
  const { t } = useLanguage();
  const { token, profile } = session;
  const announcements = useWidgetData(portalId, 'home-announcements', token);
  const inbox = useWidgetData(portalId, 'home-process-inbox', token);
  const notifications = useWidgetData(portalId, 'home-notifications', token);
  const stateSummary = (outcome: WidgetOutcome | undefined, reload: () => void): ReactNode => {
    if (!outcome) return t('f1Loading');
    if (outcome.state === 'timeout') return <>{t('f1WidgetTimeout')} <button type="button" onClick={reload}>{t('f1Retry')}</button></>;
    if (outcome.state === 'busy') return <>{t('f1WidgetBusy')} <button type="button" onClick={reload}>{t('f1Retry')}</button></>;
    if (outcome.state === 'error') return <>{t('f1WidgetFailed')} <button type="button" onClick={reload}>{t('f1Retry')}</button></>;
    return t('f1WidgetUnavailable');
  };
  const announcementItems = announcements.outcome?.state === 'ok'
    ? announcements.outcome.data as AnnouncementItem[] : undefined;
  const inboxData = inbox.outcome?.state === 'ok'
    ? inbox.outcome.data as { pending: InboxItem[]; processed: InboxItem[] } : undefined;
  const noticeData = notifications.outcome?.state === 'ok'
    ? notifications.outcome.data as { items: NoticeItem[]; unread: number } : undefined;
  return <section aria-label={t('phAuxHeading')}>
    <div className="sb-portal-sec-head"><h2>{t('phAuxHeading')}</h2></div>
    <div className="sb-auxblock">
      <div className="sb-auxline"><span className="sb-auxlabel">{t('f1Announcements')}</span>
        <span>{announcementItems
          ? announcementItems.length ? announcementItems[0]!.title : t('phAnnouncementsEmpty')
          : stateSummary(announcements.outcome, announcements.reload)}</span></div>
      {announcementItems && (announcementItems.length > 0 || profile.isAdmin)
        && <div className="sb-auxbody"><AnnouncementsView session={session} data={announcementItems} reload={announcements.reload} /></div>}
    </div>
    <div className="sb-auxblock">
      <div className="sb-auxline"><span className="sb-auxlabel">{t('f1WorkInbox')}</span>
        <span>{inboxData
          ? inboxData.pending.length ? t('phTasksPending', { count: inboxData.pending.length }) : t('phTasksEmpty')
          : stateSummary(inbox.outcome, inbox.reload)}</span></div>
      {inboxData && (inboxData.pending.length > 0 || inboxData.processed.length > 0)
        && <div className="sb-auxbody"><ProcessInboxView data={inboxData} navigate={navigate} /></div>}
    </div>
    <div className="sb-auxblock">
      <div className="sb-auxline"><span className="sb-auxlabel">{t('f1Notifications')}</span>
        <span>{noticeData
          ? noticeData.unread > 0 ? t('phNotificationsUnread', { count: noticeData.unread })
            : noticeData.items.length ? localizeNoticeText(noticeData.items[0]!, t).title : t('phNotificationsEmpty')
          : stateSummary(notifications.outcome, notifications.reload)}</span></div>
      {noticeData && (noticeData.items.length > 0 || noticeData.unread > 0)
        && <div className="sb-auxbody"><NotificationsView session={session} data={noticeData} onOpen={onOpenNotifications} /></div>}
    </div>
  </section>;
}

function DefaultPortalHome({ session, model, page, navigate, openSpace, onOpenNotifications, favorites }: {
  session: Session; model: PortalViewModel; page: PortalPageDoc; navigate: Navigate;
  openSpace: (id: string) => void; onOpenNotifications?: () => void; favorites: AppFavorites;
}) {
  const { t } = useLanguage();
  const { token } = session;
  const appsWidget = page.widgets.find((item) => item.instanceId === 'home-app-grid')!;
  const appsData = useWidgetData(model.portal.id, appsWidget.instanceId, token);
  const spacesData = useWidgetData(model.portal.id, 'home-space-list', token);
  const spaceNames = useMemo(() => {
    const names = new Map<string, string>();
    if (spacesData.outcome?.state === 'ok') {
      for (const space of spacesData.outcome.data as SpaceSummary[]) names.set(space.id, space.name);
    }
    return names;
  }, [spacesData.outcome]);
  return <div className="sb-portal-home">
    <PortalTourCard session={session}
      apps={appsData.outcome?.state === 'ok' ? appsData.outcome.data as AppGridItem[] : undefined} />
    {appsData.outcome?.state === 'ok'
      ? <PortalAppsSection session={session} widget={appsWidget} data={appsData.outcome.data}
          navigate={navigate} favorites={favorites} spaceNames={spaceNames} />
      : <section aria-label={t('f1Applications')}>
          <div className="sb-portal-sec-head"><h2>{t('phApps')}</h2></div>
          <WidgetStateLine outcome={appsData.outcome} reload={appsData.reload} />
        </section>}
    {spacesData.outcome?.state === 'ok'
      ? <PortalSpacesSection session={session} data={spacesData.outcome.data}
          openSpace={openSpace} reload={spacesData.reload} />
      : <section aria-label={t('f1Spaces')}>
          <div className="sb-portal-sec-head"><h2>{t('f1Spaces')}</h2></div>
          <WidgetStateLine outcome={spacesData.outcome} reload={spacesData.reload} />
        </section>}
    <PortalAuxSection session={session} portalId={model.portal.id} navigate={navigate}
      onOpenNotifications={onOpenNotifications} />
  </div>;
}


export function PortalHome({ session, navigate, openSpace, onOpenNotifications }: {
  session: Session; navigate: Navigate; openSpace: (id: string) => void;
  onOpenNotifications?: () => void;
}) {
  const { t } = useLanguage();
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
  if (!model) return <p className="muted">{t('f1Loading')}</p>;
  const page = model.pages.find((item) => item.id === pageId) ?? model.pages[0];
  const widgets = [...(page?.widgets ?? [])].sort((a, b) => a.layout.y - b.layout.y || a.layout.x - b.layout.x);
  if (model.hasPublished && page && isDefaultHomeLayout(model)) {
    return <DefaultPortalHome session={session} model={model} page={page} navigate={navigate}
      openSpace={openSpace} onOpenNotifications={onOpenNotifications} favorites={favorites} />;
  }
  return <div className="stack">
    {model.pages.length > 1 && <div className="inline" role="tablist" aria-label={t('f1PortalPages')}>
      {model.pages.map((item) => <button type="button" role="tab" key={item.id}
        aria-selected={page?.id === item.id} onClick={() => setPageId(item.id)}>{item.title || item.id}</button>)}
    </div>}
    {!model.hasPublished || !page
      ? <p className="muted">{t('f1NoPortalLayout')}{session.profile.isAdmin
        ? t('f1PortalEmptyAdmin') : ''}</p>
      : <div className="portal-grid">{widgets.map((widget) => <WidgetBlock key={widget.instanceId}
          session={session} portalId={model.portal.id} widget={widget} navigate={navigate}
          openSpace={openSpace} onOpenNotifications={onOpenNotifications} favorites={favorites} />)}</div>}
  </div>;
}

/** One embedded app view inside a space topic post (R4-06). */
export function EmbedBlock({ session, spaceId, embed, openApp }: {
  session: Session; spaceId: string; embed: TopicEmbed; openApp: (id: string) => void;
}) {
  const { t } = useLanguage();
  const { token } = session;
  const [outcome, setOutcome] = useState<WidgetOutcome>();
  useEffect(() => {
    let live = true;
    void api<WidgetOutcome>('/spaces/' + spaceId + '/topic-embeds/data', token, json('POST', { embed }))
      .then((result) => { if (live) setOutcome(result); })
      .catch(() => { if (live) setOutcome({ state: 'error' }); });
    return () => { live = false; };
  }, [spaceId, embed.appId, embed.chartId, embed.viewId]);
  if (!outcome) return <p className="muted">{t('f1LoadingEmbed')}</p>;
  if (outcome.state === 'no-access') {
    return <p className="muted panel">{t('f1EmbedDenied')}</p>;
  }
  if (outcome.state === 'missing-target') {
    return <p className="muted panel">{t('f1EmbedMissing')}</p>;
  }
  if (outcome.state === 'timeout') return <p className="muted panel">{t('f1EmbedTimeout')}</p>;
  if (outcome.state !== 'ok') return <p className="muted panel">{t('f1EmbedFailed')}</p>;
  return <div className="panel stack">{embed.kind === 'chart'
    ? <ChartWidgetView session={session} data={outcome.data} />
    : <RecordListView session={session} data={outcome.data} openRecord={() => openApp(embed.appId)} />}
    <button type="button" onClick={() => openApp(embed.appId)}>{t('f1OpenApp')}</button></div>;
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

const portalVersionStatus: Partial<Record<string, MessageKey>> = {
  DRAFT: 'f1PortalDraftStatus',
  PUBLISHED: 'f1PortalPublishedStatus',
  SUPERSEDED: 'f1PortalSupersededStatus',
};

const WIDGET_TYPE_META: { typeId: string; defaultLayout: { w: number; h: number } }[] = [
  { typeId: 'announcements', defaultLayout: { w: 12, h: 4 } },
  { typeId: 'process-inbox', defaultLayout: { w: 6, h: 5 } },
  { typeId: 'notifications', defaultLayout: { w: 6, h: 5 } },
  { typeId: 'space-list', defaultLayout: { w: 12, h: 4 } },
  { typeId: 'app-grid', defaultLayout: { w: 12, h: 6 } },
  { typeId: 'chart', defaultLayout: { w: 6, h: 5 } },
  { typeId: 'record-list', defaultLayout: { w: 12, h: 6 } },
  { typeId: 'rich-text', defaultLayout: { w: 12, h: 3 } },
];

function newInstanceId() {
  return 'w-' + Math.random().toString(36).slice(2, 10);
}

export function PortalManager({ session, back }: { session: Session; back: () => void }) {
  const { t } = useLanguage();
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
    <button type="button" onClick={back}>{t('f1BackToPortal')}</button>
    <h1>{t('f1Portals')}</h1>
    {error && <p className="error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <form className="panel stack" onSubmit={(event) => void create(event)}>
      <label>{t('f1NewPortalName')}<input name="name" required maxLength={120} /></label>
      <button className="primary">{t('f1CreatePortal')}</button>
    </form>
    <ul className="plain stack">{portals.map((portal) => <li className="panel stack" key={portal.id}>
      <div className="inline spread">
        <button type="button" onClick={() => setSelected(portal.id)}>
          <strong>{portal.name}</strong> <small className="muted">{portal.kind}
            {portal.currentPublishedVersion ? t('r4PortalPublishedVersion', { version: portal.currentPublishedVersion }) : t('r4PortalUnpublished')}
            {portal.currentDraftVersion ? t('r4PortalDraftVersion', { version: portal.currentDraftVersion }) : ''}
            {portal.archivedAt ? t('r4PortalArchived') : ''}</small>
        </button>
        {!portal.archivedAt && <span className="inline">
          <button type="button" onClick={() => {
            const name = window.prompt(t('r4RenamePortal'), portal.name);
            if (!name) return;
            void api('/portals/' + portal.id, token, json('PATCH', { name }))
              .then(load).catch((error) => setError(message(error)));
          }}>{t('f1Rename')}</button>
          {portal.kind !== 'home' && <button type="button" onClick={() => {
            if (!window.confirm(t('f1ArchivePortalConfirm'))) return;
            void api('/portals/' + portal.id, token, json('DELETE'))
              .then(async () => { setNotice(t('f1PortalArchived')); await load(); })
              .catch((error) => setError(message(error)));
          }}>{t('f1Archive')}</button>}
        </span>}
      </div>
    </li>)}</ul>
    {current && !current.archivedAt && <PortalEditor key={current.id} session={session} portal={current}
      onPublished={() => { setNotice(t('f1PortalPublished')); void load(); }} />}
    <DisplayTargetsPanel session={session} />
  </div>;
}

interface DisplayTarget { principalKind: 'user' | 'group' | 'organization'; principalId: string; includeDescendants: boolean }
interface DisplayTargetItem { id: string; name?: string; title?: string; kind?: string; targets: DisplayTarget[] }
interface DisplayTargetsOverview {
  apps: DisplayTargetItem[]; spaces: DisplayTargetItem[]; announcements: DisplayTargetItem[];
}
interface DirectoryLite {
  members: { id: string; label: string }[];
  organizations: { id: string; name: string; parentId: string | null }[];
  groups: { id: string; name: string }[];
}

// BATCH3-C X-W1: display-target administration. One panel for all
// three portal item classes; per item, checkboxes pick the audience
// (users / groups / organizations). Saving replaces the item's
// audience atomically; an empty selection means everyone.
function DisplayTargetsPanel({ session }: { session: Session }) {
  const { t } = useLanguage();
  const { token } = session;
  const [overview, setOverview] = useState<DisplayTargetsOverview>();
  const [directory, setDirectory] = useState<DirectoryLite>();
  const [drafts, setDrafts] = useState<Record<string, DisplayTarget[]>>({});
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  async function load() {
    const [targets, dir] = await Promise.all([
      api<DisplayTargetsOverview>('/portal-display-targets', token),
      api<DirectoryLite>('/tenant/directory', token),
    ]);
    setOverview(targets);
    setDirectory(dir);
    const initial: Record<string, DisplayTarget[]> = {};
    for (const [kind, items] of [['app', targets.apps], ['space', targets.spaces], ['announcement', targets.announcements]] as const) {
      for (const item of items) initial[kind + ':' + item.id] = item.targets;
    }
    setDrafts(initial);
  }
  useEffect(() => { void load().catch((error) => setError(message(error))); }, []);
  if (!overview || !directory) return <section className="panel stack"><h2>{t('b3cDisplayTargets')}</h2>
    {error && <p className="error" role="alert">{error}</p>}</section>;
  const toggle = (key: string, target: DisplayTarget, checked: boolean) => {
    setDrafts((current) => {
      const list = (current[key] ?? []).filter((entry) =>
        !(entry.principalKind === target.principalKind && entry.principalId === target.principalId));
      return { ...current, [key]: checked ? [...list, target] : list };
    });
  };
  const has = (key: string, kind: DisplayTarget['principalKind'], id: string) =>
    (drafts[key] ?? []).some((entry) => entry.principalKind === kind && entry.principalId === id);
  const descendantsOf = (key: string, id: string) =>
    (drafts[key] ?? []).find((entry) => entry.principalKind === 'organization' && entry.principalId === id)?.includeDescendants ?? true;
  async function save(itemKind: string, itemId: string) {
    const key = itemKind + ':' + itemId;
    try {
      await api('/portal-display-targets', token, json('PUT', {
        itemKind, itemId, targets: drafts[key] ?? [],
      }));
      setNotice(t('b3cTargetsSaved'));
      await load();
    } catch (error) { setError(message(error)); }
  }
  const renderItem = (itemKind: 'app' | 'space' | 'announcement', item: DisplayTargetItem) => {
    const key = itemKind + ':' + item.id;
    const label = item.name ?? item.title ?? item.id;
    return <details key={key} className="panel stack">
      <summary><strong>{label}</strong> <small className="muted">
        {(drafts[key] ?? []).length ? t('b3cRestricted') : t('b3cEveryone')}</small></summary>
      <fieldset className="stack">
        <legend>{t('f1Members')}</legend>
        {directory.members.map((member) => <label className="option" key={member.id}>
          <input type="checkbox" checked={has(key, 'user', member.id)} onChange={(event) =>
            toggle(key, { principalKind: 'user', principalId: member.id, includeDescendants: true }, event.target.checked)} />
          {member.label}</label>)}
      </fieldset>
      <fieldset className="stack">
        <legend>{t('f1Group')}</legend>
        {directory.groups.map((group) => <label className="option" key={group.id}>
          <input type="checkbox" checked={has(key, 'group', group.id)} onChange={(event) =>
            toggle(key, { principalKind: 'group', principalId: group.id, includeDescendants: true }, event.target.checked)} />
          {group.name}</label>)}
      </fieldset>
      <fieldset className="stack">
        <legend>{t('f1Organization')}</legend>
        {directory.organizations.map((organization) => <span className="inline" key={organization.id}>
          <label className="option">
            <input type="checkbox" checked={has(key, 'organization', organization.id)} onChange={(event) =>
              toggle(key, { principalKind: 'organization', principalId: organization.id, includeDescendants: descendantsOf(key, organization.id) }, event.target.checked)} />
            {organization.name}</label>
          {has(key, 'organization', organization.id) && <label className="option">
            <input type="checkbox" checked={descendantsOf(key, organization.id)} onChange={(event) =>
              toggle(key, { principalKind: 'organization', principalId: organization.id, includeDescendants: event.target.checked }, true)} />
            {t('b3cIncludeDescendants')}</label>}
        </span>)}
      </fieldset>
      <button type="button" className="primary" onClick={() => void save(itemKind, item.id)}>{t('b3cSaveTargets')}</button>
    </details>;
  };
  return <section className="panel stack">
    <h2>{t('b3cDisplayTargets')}</h2>
    <p className="muted">{t('b3cDisplayTargetsIntro')}</p>
    {notice && <p role="status">{notice}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    <h3>{t('f1Applications')}</h3>
    {overview.apps.map((item) => renderItem('app', item))}
    <h3>{t('f1Spaces')}</h3>
    {overview.spaces.map((item) => renderItem('space', item))}
    <h3>{t('f1Announcements')}</h3>
    {overview.announcements.map((item) => renderItem('announcement', item))}
  </section>;
}

function PortalEditor({ session, portal, onPublished }: {
  session: Session; portal: PortalSummary; onPublished: () => void;
}) {
  const { t } = useLanguage();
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
      setNotice(t('f1PortalDraftSaved', { version: result.version, revision: result.revision }));
      await loadDraft();
      await loadVersions();
      return true;
    } catch (error) {
      setError(message(error) + (error instanceof Error && 'status' in error && (error as { status?: number }).status === 409
        ? t('f1PortalSaveConflict') : ''));
      return false;
    }
  }

  async function publish() {
    setError(''); setNotice(''); setProblems([]);
    try {
      if (!await save()) return;
      const result = await api<{ published: number }>('/portals/' + portal.id + '/publish', token, json('POST', {}));
      setNotice(t('f1PublishedVersion', { version: result.published }));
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
    if (!window.confirm(t('f1ConfirmDiscardDraft'))) return;
    setError(''); setNotice('');
    try {
      await api('/portals/' + portal.id + '/draft', token, json('DELETE'));
      setNotice(t('f1DraftDiscarded'));
      await loadDraft();
      await loadVersions();
    } catch (error) { setError(message(error)); }
  }

  async function rollback(version: number) {
    if (!window.confirm(t('f1ConfirmRollback', { version }))) return;
    setError(''); setNotice('');
    try {
      const result = await api<{ published: number; rolledBackFrom: number }>(
        '/portals/' + portal.id + '/rollback', token, json('POST', { sourceVersion: version }));
      setNotice(t('f1VersionRolledBack', { source: result.rolledBackFrom, version: result.published }));
      await loadDraft();
      await loadVersions();
      onPublished();
    } catch (error) { setError(message(error)); }
  }

  if (!draft) return <p className="muted">{t('f1LoadingEditor')}</p>;
  const evaluations = new Map(draft.evaluations.map((item) => [item.instanceId, item]));
  return <section className="stack" aria-label={t('f1PortalEditor')}>
    <h2>{t('f1EditPortal', { name: portal.name })}</h2>
    {draft.stale && <div className="panel stack" role="alert">
      <strong>{t('f1StaleDraft')}</strong>
      <p className="muted">{t('f1StaleDraftHelp')}</p>
      <div><button type="button" onClick={() => void discardDraft()}>{t('f1DiscardDraft')}</button></div>
    </div>}
    {error && <p className="error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {problems.length > 0 && <div className="panel stack"><strong>{t('f1PublishPrecheckFailed')}</strong>
      <ul>{problems.map((problem) => <li key={problem.instanceId}>
        {problem.instanceId}: {problem.status}{problem.reason ? ' (' + problem.reason + ')' : ''}</li>)}</ul></div>}
    {pages.map((page, pageIndex) => <fieldset className="stack panel" key={page.id}>
      <legend>{t('f1PageNumber', { number: pageIndex + 1 })}</legend>
      <div className="inline">
        <label>{t('f1Title')}<input value={page.title} onChange={(event) => updatePages(pages.map((item, i) =>
          i === pageIndex ? { ...item, title: event.target.value } : item))} /></label>
        {pages.length > 1 && <button type="button" onClick={() =>
          updatePages(pages.filter((_, i) => i !== pageIndex))}>{t('f1RemovePage')}</button>}
      </div>
      {[...page.widgets].sort((a, b) => a.layout.y - b.layout.y || a.layout.x - b.layout.x)
        .map((widget) => {
          const widgetIndex = page.widgets.indexOf(widget);
          const evaluation = evaluations.get(widget.instanceId);
          return <fieldset className="stack" key={widget.instanceId}>
            <legend>{t(WIDGET_LABELS[widget.typeId] ?? 'f1WidgetType')}{evaluation && evaluation.status !== 'ok'
              ? ' — ' + evaluation.status + (evaluation.reason ? ' (' + evaluation.reason + ')' : '') : ''}</legend>
            <WidgetConfigForm session={session} widget={widget} apps={apps} spaces={spaces} groups={groups}
              appDetails={appDetails} ensureAppDetail={ensureAppDetail}
              onConfig={(config) => updateConfig(pageIndex, widgetIndex, config)}
              onLayout={(layout) => updateWidget(pageIndex, widgetIndex, { layout })} />
            <div className="inline">
              <button type="button" onClick={() => updatePages(pages.map((item, i) => i !== pageIndex ? item : {
                ...item, widgets: item.widgets.filter((_, j) => j !== widgetIndex),
              }))}>{t('f1RemoveWidget')}</button>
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
            config: typeId === 'rich-text' ? { bodyHtml: '<p>' + t('f1Text') + '</p>' }
              : typeId === 'app-grid' ? { showCreate: true } : {},
            layout: { x: 0, y: maxY, ...meta.defaultLayout },
          }],
        }));
      }} />
    </fieldset>)}
    <div className="inline">
      <button type="button" onClick={() => updatePages([...pages, {
        id: 'page-' + newInstanceId(), title: t('f1PageNumber', { number: pages.length + 1 }), widgets: [],
      }])}>{t('f1AddPage')}</button>
      <button type="button" onClick={() => void save()}>{t('f1SaveDraft')}</button>
      <button type="button" className="primary" onClick={() => void publish()}>{t('f1Publish')}</button>
    </div>
    <fieldset className="stack panel"><legend>{t('f1VersionHistory')}</legend>
      {versions.length ? <ul className="plain stack">{versions.map((row) => <li key={row.version} className="inline spread">
        <span>v{row.version} · {t(portalVersionStatus[row.status] ?? 'f1Unknown')}{row.sourceVersion ? t('f1CopiedFromVersion', { version: row.sourceVersion }) : ''}
          <small className="muted"> · {formatMemberTimestamp(row.createdAt, session.profile)}</small></span>
        {row.status === 'SUPERSEDED' && <button type="button" onClick={() => void rollback(row.version)}>
          {t('f1RollbackVersion')}</button>}
      </li>)}</ul> : <p className="muted">{t('f1NoVersions')}</p>}
    </fieldset>
  </section>;
}

function AddWidget({ onAdd }: { onAdd: (typeId: string) => void }) {
  const { t } = useLanguage();
  const [typeId, setTypeId] = useState('rich-text');
  return <div className="inline">
    <select value={typeId} onChange={(event) => setTypeId(event.target.value)} aria-label={t('f1WidgetType')}>
      {WIDGET_TYPE_META.map((meta) => <option key={meta.typeId} value={meta.typeId}>{t(WIDGET_LABELS[meta.typeId] ?? 'f1WidgetType')}</option>)}
    </select>
    <button type="button" onClick={() => onAdd(typeId)}>{t('f1AddWidget')}</button>
  </div>;
}

const portalLayoutLabels = {
  x: 'f1LayoutHorizontalStart',
  y: 'f1LayoutVerticalStart',
  w: 'f1LayoutWidth',
  h: 'f1LayoutHeight',
} as const;

function WidgetConfigForm({ session, widget, apps, spaces, groups, appDetails, ensureAppDetail, onConfig, onLayout }: {
  session: Session; widget: PortalWidgetInstance;
  apps: (AppSummary & { spaceId?: string | null })[]; spaces: SpaceSummary[]; groups: AppGroup[];
  appDetails: Record<string, { views: { id: string; name?: string }[]; fields: Field[]; charts: ChartDefinition[] }>;
  ensureAppDetail: (appId: string) => Promise<void>;
  onConfig: (config: Record<string, unknown>) => void;
  onLayout: (layout: PortalWidgetInstance['layout']) => void;
}) {
  const { t } = useLanguage();
  const config = widget.config;
  const set = (patch: Record<string, unknown>) => onConfig({ ...config, ...patch });
  const appId = typeof config.appId === 'string' ? config.appId : '';
  const groupId = typeof config.groupId === 'string' ? config.groupId : '';
  useEffect(() => { if (appId) void ensureAppDetail(appId); }, [appId]);
  const detail = appId ? appDetails[appId] : undefined;
  const number = (value: unknown, fallback: number) => typeof value === 'number' ? value : fallback;
  return <div className="stack">
    <label>{t('f1WidgetName')}<input value={typeof config.title === 'string' ? config.title : ''}
      onChange={(event) => set({ title: event.target.value })} maxLength={200} /></label>
    {(widget.typeId === 'announcements' || widget.typeId === 'process-inbox' || widget.typeId === 'notifications'
      || widget.typeId === 'record-list') && <label>{t('f1DisplayLimit')}<input type="number" min={1} max={100}
        value={number(config.limit, widget.typeId === 'process-inbox' ? 20 : 10)}
        onChange={(event) => set({ limit: Number(event.target.value) })} /></label>}
    {widget.typeId === 'app-grid' && <>
      <label>{t('f1SpaceFilter')} <select value={typeof config.spaceId === 'string' ? config.spaceId : ''}
        onChange={(event) => set({ spaceId: event.target.value || null })}>
        <option value="">{t('f1AllApps')}</option>
        {spaces.map((space) => <option key={space.id} value={space.id}>{space.name}</option>)}
      </select></label>
      <label>{t('f1GroupFilter')} <select value={groupId}
        onChange={(event) => set({ groupId: event.target.value || undefined })}>
        <option value="">{t('f1AllGroups')}</option>
        {groupId && !groups.some((group) => group.id === groupId) &&
          <option value={groupId}>{t('f1UnavailableGroup')}</option>}
        {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
      </select></label>
      <label className="option"><input type="checkbox" checked={config.showCreate !== false}
        onChange={(event) => set({ showCreate: event.target.checked })} /> {t('f1ShowNewApp')}</label>
    </>}
    {(widget.typeId === 'chart' || widget.typeId === 'record-list') && <>
      <label>{t('f1Application')}<select value={appId} onChange={(event) => set({
        appId: event.target.value, chartId: undefined, viewId: undefined, fieldIds: undefined,
      })}>
        <option value="">{t('f1ChooseApp')}</option>
        {apps.map((app) => <option key={app.id} value={app.id}>{app.name}</option>)}
      </select></label>
      {widget.typeId === 'chart' && <label>{t('f1TabCharts')}<select value={typeof config.chartId === 'string' ? config.chartId : ''}
        onChange={(event) => set({ chartId: event.target.value })}>
        <option value="">{t('f1ChooseChart')}</option>
        {(detail?.charts ?? []).map((chart) => <option key={chart.id} value={chart.id}>{chart.name}</option>)}
      </select></label>}
      {widget.typeId === 'record-list' && <>
        <label>{t('viewsTab')}<select value={typeof config.viewId === 'string' ? config.viewId : ''}
          onChange={(event) => set({ viewId: event.target.value || undefined })}>
          <option value="">{t('f1DefaultView')}</option>
          {(detail?.views ?? []).map((view) => <option key={view.id} value={view.id}>{view.name ?? view.id}</option>)}
        </select></label>
        <fieldset><legend>{t('f1ChooseColumns')}</legend>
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
      html={typeof config.bodyHtml === 'string' ? config.bodyHtml : ''} disabled={false} translate={t}
      onChange={(value) => set({ bodyHtml: value })} />}
    <div className="inline">
      {(['x', 'y', 'w', 'h'] as const).map((axis) => <label key={axis}>{t(portalLayoutLabels[axis])} <input type="number"
        value={widget.layout[axis]} min={axis === 'x' ? 0 : axis === 'w' || axis === 'h' ? 1 : 0}
        max={axis === 'x' ? 11 : axis === 'w' ? 12 : axis === 'h' ? 40 : 999}
        onChange={(event) => onLayout({ ...widget.layout, [axis]: Number(event.target.value) })} /></label>)}
    </div>
    {session.profile.isAdmin && widget.typeId !== 'rich-text' && widget.typeId !== 'space-list' && !appId
      && (widget.typeId === 'chart' || widget.typeId === 'record-list')
      && <p className="muted">{t('f1ChooseAppToConfigure')}</p>}
  </div>;
}
