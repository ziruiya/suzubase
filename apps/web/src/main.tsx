import { LanguageProvider, localizedField, useLanguage } from './i18n';
import { CsvExport } from './csv-export';
import { formatDecimal } from './decimal-format';
import { categoryPath, fieldContract, isRecordInput, type FormLayout, type RecordData, type RecordResponse } from '@suzubase/shared-types';
import { Component, lazy, Suspense, useCallback, useEffect, useMemo, useState, type ErrorInfo, type FormEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { api, ApiError, appPath, download, json, message, type App, type AppSummary, type Field, type Profile, type Session } from './api';
import { removeDrafts } from './drafts';
import { displayValue, lookupDisplay, normalizeInForm, RecordEditor, RecordValues, RuntimeField } from './forms';
import { useSelectorOptions } from './selector-options';
import { NotificationCenter, useDesktopNotifications, useUnread } from './notification-center';
import { AttachmentThumbs } from './thumbs';
import { Turnstile, sampleInfo, type SampleInfo } from './turnstile';
import { SampleWatermark } from './watermark';
import { CustomizationRuntime } from './customization-runtime';
import './style.css';

const BulkEdit = lazy(() => import('./bulk-edit.js').then(({ BulkEdit }) => ({ default: BulkEdit })));
const WorkflowBatch = lazy(() => import('./workflow-batch.js').then(({ WorkflowBatch }) => ({ default: WorkflowBatch })));
const RecycleBin = lazy(() => import('./recycle-bin.js').then(({ RecycleBin }) => ({ default: RecycleBin })));
const DeletedApps = lazy(() => import('./spaces.js').then(({ DeletedApps }) => ({ default: DeletedApps })));
const DeletedSpaces = lazy(() => import('./spaces.js').then(({ DeletedSpaces }) => ({ default: DeletedSpaces })));
const SpacePage = lazy(() => import('./spaces.js').then(({ SpacePage }) => ({ default: SpacePage })));
const PortalHome = lazy(() => import('./portal.js').then(({ PortalHome }) => ({ default: PortalHome })));
const PortalManager = lazy(() => import('./portal.js').then(({ PortalManager }) => ({ default: PortalManager })));
const ChartsPanel = lazy(() => import('./charts.js').then(({ ChartsPanel }) => ({ default: ChartsPanel })));
const Settings = lazy(() => import('./settings.js').then(({ Settings }) => ({ default: Settings })));
const ImportWizard = lazy(() => import('./import-export.js').then(({ ImportWizard }) => ({ default: ImportWizard })));
const Directory = lazy(() => import('./directory.js').then(({ Directory }) => ({ default: Directory })));
const NotificationAdmin = lazy(() => import('./notification-admin.js').then(({ NotificationAdmin }) => ({ default: NotificationAdmin })));
const Comments = lazy(() => import('./comments.js').then(({ Comments }) => ({ default: Comments })));
const Tasks = lazy(() => import('./workflow-runtime.js').then(({ Tasks }) => ({ default: Tasks })));
const WorkflowDetail = lazy(() => import('./workflow-runtime.js').then(({ WorkflowDetail }) => ({ default: WorkflowDetail })));
const AccountSecurity = lazy(() => import('./account-security.js').then(({ AccountSecurity }) => ({ default: AccountSecurity })));
const OAuthConsent = lazy(() => import('./oauth-consent.js').then(({ OAuthConsent }) => ({ default: OAuthConsent })));
const GlobalSearchPage = lazy(() => import('./search.js').then(({ GlobalSearchPage }) => ({ default: GlobalSearchPage })));
const ConditionSearchPage = lazy(() => import('./condition-search.js').then(({ ConditionSearchPage }) => ({ default: ConditionSearchPage })));
const ListPrint = lazy(() => import('./print.js').then(({ ListPrint }) => ({ default: ListPrint })));
const RecordPrint = lazy(() => import('./print.js').then(({ RecordPrint }) => ({ default: RecordPrint })));
class PageLoadBoundary extends Component<{ children: ReactNode }, { hasError: boolean }> {
  state = { hasError: false };

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Page rendering failed', error, info);
  }

  render() {
    if (this.state.hasError) {
      return <div role="alert" className="stack">
        <p>The page could not be loaded.</p>
        <button onClick={() => window.location.reload()}>Reload</button>
      </div>;
    }
    return this.props.children;
  }
}
type Item = Pick<RecordResponse, 'id' | 'recordNo' | 'data' | 'revision' | 'schemaVersion'> & { status?: string };
type RecordForm = { record: RecordResponse; fields: Field[]; formLayout: FormLayout; can: { edit: boolean; delete: boolean } };
type Search = { field: string; mode: string; query: string };
type Archive = { data: Record<string, string>; definitions: Record<string, Field> };
type History = {
  historyDisabled?: boolean;
  events: { eventId: string; recordRevision?: number; restoredFromRevision?: number | null; recorded?: boolean; actorLabel: string; kind: string; occurredAt: string; schemaVersion: number;
    workflow?: { action: string | null; from: string | null; to: string | null; reason: string | null; assigneeIds: string[] };
    source?: string; migration?: { importJobId: string; sourceActorId: string | null; sourceTimestamp: string | null };
    changes: { fieldId: string; rowId?: string; childFieldId?: string; rowChange?: string; oldValue: string | null; newValue: string | null }[] }[];
  schemas: Record<number, Field[]>;
};

function useNarrow() {
  const query = '(max-width: 640px)';
  const [narrow, setNarrow] = useState(matchMedia(query).matches);
  useEffect(() => {
    const media = matchMedia(query);
    const update = () => setNarrow(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  return narrow;
}

function Login({ onLogin, notice }: { onLogin: (session: Session) => void; notice: string }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [challenge, setChallenge] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError('');
    const values = new FormData(event.currentTarget);
    const account = String(values.get('account')).trim();
    try {
      const result = await api<{ accessToken: string } | { secondFactorRequired: true }>('/auth/login', undefined, json('POST', {
        [account.includes('@') ? 'email' : 'loginName']: account,
        password: values.get('password'),
        ...(challenge && { factor: values.get('factor') }),
      }));
      if ('secondFactorRequired' in result) {
        setChallenge(true);
        return;
      }
      const { accessToken } = result;
      const profile = await api<Profile>('/auth/profile', accessToken);
      onLogin({ token: accessToken, profile, draftAllowed: { current: true } });
    } catch (error) {
      setError(message(error));
    } finally {
      setBusy(false);
    }
  }
  return <main className="login">
    <section className="panel stack">
      <div className="brand"><span aria-hidden="true">S</span> SuzuBase</div>
      <h1>ログイン</h1>
      {notice && <p role="status">{notice}</p>}
      <form className="stack" onSubmit={(event) => void submit(event)}>
        <label>メールアドレス <input name="account" required autoComplete="username" /></label>
        <label>パスワード <input type="password" name="password" required autoComplete="current-password" /></label>
        {challenge && <label>認証コード（2要素認証）
          <input name="factor" required autoComplete="one-time-code" autoFocus />
        </label>}
        <button className="primary" disabled={busy}>{busy ? 'ログイン中…' : 'ログイン'}</button>
      </form>
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  </main>;
}

function SampleLanding({ info, onLogin, onAdmin }: {
  info: SampleInfo; onLogin: (session: Session) => void; onAdmin: () => void;
}) {
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function enter() {
    if (!turnstileToken) return;
    setBusy(true); setError('');
    try {
      const { accessToken } = await api<{ accessToken: string }>('/auth/sample-session', undefined,
        json('POST', { turnstileToken }));
      const profile = await api<Profile>('/auth/profile', accessToken);
      onLogin({ token: accessToken, profile, draftAllowed: { current: true } });
    } catch (error) {
      setError(message(error));
    } finally {
      setBusy(false);
    }
  }
  return <main className="login">
    <SampleWatermark />
    <section className="panel stack">
      <div className="brand"><span aria-hidden="true">S</span> SuzuBase</div>
      <h1>公開サンプル</h1>
      <p>SuzuBase の公開サンプルです。架空の不動産会社「ひだまり不動産株式会社」の業務システム（顧客管理、物件管理、商談・案内管理、契約管理、売上・入金管理）を公開しています。データはすべて架空のデモ用で、実在の企業・個人の情報は含まれていません。</p>
      <p>ログインなしで入って閲覧できます。レコードの追加・変更もできますが、使えるのはプルダウン・数値・日付などの構造化項目のみで、テキスト項目は読み取り専用です。サンプルのデータは毎朝 4 時に自動でリセットされ、初期状態に戻ります。</p>
      {info.siteKey && <Turnstile siteKey={info.siteKey} onToken={setTurnstileToken} />}
      <button className="primary" disabled={busy || !turnstileToken} onClick={() => void enter()}>
        {busy ? '入っています…' : 'サンプルに入る'}</button>
      {error && <p className="error" role="alert">{error}</p>}
      <button type="button" onClick={onAdmin}>管理者ログイン</button>
    </section>
  </main>;
}


/**
 * Display title of a record: the value of the app's name field
 * (searchMode 'name'), if the record has one.
 */
export function recordTitle(fields: Field[], data: RecordData): string | undefined {
  const field = fields.find(({ searchMode }) => searchMode === 'name');
  const value = field ? data[field.fieldId] : undefined;
  return value ? value : undefined;
}

/** Aggregate values arrive as raw decimal strings; show them grouped and rounded. */
export function formatAggregate(value: string | null): string {
  return formatDecimal(value);
}

function Records({ appId, initialRecord, initialSettingsTab, session, narrow, leave, refreshUnread, prefill, navigate, onFullTextSearch }: { appId: string; initialRecord?: string; initialSettingsTab?: 'Notifications' | 'Automation' | 'Form'; refreshUnread: () => void; session: Session; narrow: boolean; leave: () => void; prefill?: RecordData; navigate?: (appId: string, prefill?: RecordData) => void; onFullTextSearch?: () => void }) {
  const { language } = useLanguage();
  const [rawApp, setApp] = useState<App>();
  const app = useMemo(() => rawApp && { ...rawApp, fields: rawApp.fields.map((field) => localizedField(field, language)) }, [rawApp, language]);
  const selectors = useSelectorOptions(rawApp, session);
  const [view, setView] = useState<string>();
  const [category, setCategory] = useState<string>();
  const [items, setItems] = useState<Item[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [total, setTotal] = useState<string>();
  const [summary, setSummary] = useState<{ fieldId: string; sum: string | null; average: string | null }[]>([]);
  const [rawForm, setForm] = useState<RecordForm>();
  const form = useMemo(() => rawForm && { ...rawForm, fields: rawForm.fields.map((field) => localizedField(field, language)) }, [rawForm, language]);
  const [history, setHistory] = useState<History>();
  const [historyFilter, setHistoryFilter] = useState({ kind: '', fieldId: '' });
  const loadHistory = (filter = historyFilter) => {
    if (!form) return;
    const query = new URLSearchParams();
    if (filter.kind) query.set('kind', filter.kind);
    if (filter.fieldId) query.set('fieldId', filter.fieldId);
    const suffix = query.toString() ? '?' + query.toString() : '';
    void api<History>(root + '/' + form.record.id + '/history' + suffix, token)
      .then(setHistory).catch((error) => setError(message(error)));
  };
  const applyHistoryFilter = (filter: { kind: string; fieldId: string }) => {
    setHistoryFilter(filter);
    loadHistory(filter);
  };
  const [archive, setArchive] = useState<Archive>();
  const [inlineEdit, setInlineEdit] = useState<{ recordId: string; fieldId: string; value: string }>();
  const [localPrefill, setLocalPrefill] = useState<RecordData>();
  const [restoreTarget, setRestoreTarget] = useState<number>();
  const [calendarMonth, setCalendarMonth] = useState(() => {
    const now = new Date();
    return now.getFullYear() * 12 + now.getMonth();
  });
  const [screen, setScreen] = useState<'list' | 'detail' | 'edit' | 'new' | 'settings' | 'recycle' | 'tasks' | 'unassigned' | 'notifications' | 'print-record' | 'print-list'>(initialSettingsTab ? 'settings' : 'list');
  const [search, setSearch] = useState<Search>();
  const [searchField, setSearchField] = useState('');
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  // S-02 (R2): calendar views fetch their whole visible month via the
  // dedicated range endpoint instead of bucketing the loaded list page.
  // (State and effect live with the other hooks, above the early return.)
  const [calendarItems, setCalendarItems] = useState<Item[] | undefined>();
  const [calendarTruncated, setCalendarTruncated] = useState(false);
  useEffect(() => {
    const currentView = app?.views.find(({ id }) => id === (view ?? app?.defaultId));
    if (!app || !currentView || currentView.type !== 'calendar' || screen !== 'list') {
      setCalendarItems(undefined);
      return;
    }
    const month = Math.floor(calendarMonth / 12) + '-' + String((calendarMonth % 12) + 1).padStart(2, '0');
    let cancelled = false;
    void api<{ items: Item[]; truncated: boolean }>(root + '/calendar?view=' + currentView.id + '&month=' + month, token)
      .then((output) => { if (!cancelled) { setCalendarItems(output.items); setCalendarTruncated(output.truncated); } })
      .catch((error) => { if (!cancelled) setError(message(error)); });
    return () => { cancelled = true; };
  }, [app, view, calendarMonth, screen]);
  const [confirm, setConfirm] = useState(false);
  const [bulkEdit, setBulkEdit] = useState(false);
  const [workflowBatch, setWorkflowBatch] = useState(false);
  const [chartsOpen, setChartsOpen] = useState(false);
  const [maintenance, setMaintenance] = useState(false);
  const token = session.token;
  const base = appPath(appId);
  const root = base + '/records';

  const reload = async () => { setApp(await api<App>(base, token)); };
  useEffect(() => { void reload().catch((error) => {
    if (error instanceof ApiError && error.body.code === 'APP_UNDER_MAINTENANCE') setMaintenance(true);
    setError(message(error)); setBusy(false);
  }); }, [appId]);

  async function load(after?: string) {
    if (!app) return;
    setBusy(true); setError('');
    const params = new URLSearchParams(view ? { view } : {});
    if (category) params.set('category', category);
    try {
      if (search) {
        const output = await api<{ items: Item[]; count: string }>(root + '/search?' + new URLSearchParams({
          ...search, ...(view && { view }),
        }), token);
        setItems(output.items); setTotal(output.count); setSummary([]); setCursor(null);
        return;
      }
      const all = new URLSearchParams(params);
      const target = app.views.find(({ id }) => id === (view ?? app.defaultId));
      const codeLike = ({ code }: Field) => code === 'code' || code.endsWith('_code') || code.endsWith('_key');
      const numbers = target?.aggregateFields ?? app.fields.filter((field) => fieldContract[field.type].aggregate && !codeLike(field)).slice(0, 3).map(({ fieldId }) => fieldId);
      if (numbers.length) all.set('fields', numbers.join(','));
      if (after) params.set('after', after);
      const result = await api<{ items: Item[]; nextCursor: string | null }>(root + '?' + params, token);
      setItems((previous) => after ? [...previous, ...result.items] : result.items);
      setCursor(result.nextCursor);
      if (!after) {
        setTotal(undefined);
        setSummary([]);
        const aggregate = await api<{ count: string; fields: typeof summary }>(root + '/aggregates?' + all, token);
        setTotal(aggregate.count); setSummary(aggregate.fields);
      }
    } catch (error) {
      setError(message(error));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => { if (screen === 'list' && app) void load(); }, [app, screen, view, search, category]);

  async function open(id: string, where: 'detail' | 'edit' = 'detail') {
    setError(''); setHistory(undefined); setArchive(undefined);
    try {
      setForm(await api<RecordForm>(root + '/' + id + '/form', token));
      setScreen(where);
    } catch (error) {
      setError(message(error));
    }
  }
  useEffect(() => { if (initialRecord) void open(initialRecord); }, [initialRecord]);
  useEffect(() => { if (prefill && !initialRecord) setScreen('new'); }, []);

  function back() {
    setScreen('list'); setError(''); setForm(undefined); setConfirm(false);
  }

  // R7 wave 1 (F5): reuse this record as the starting point of a new
  // one. Only fields the current user can see reach the prefill (the
  // /form payload is already ACL-filtered) and the create path
  // re-validates editability. Attachments are NOT carried over: files
  // are bound to their uploader in the file subsystem, so attachment
  // values (including subtable attachment cells) are dropped and the
  // user is told. System/computed kinds follow isRecordInput.
  function reuseAsNew() {
    if (!form) return;
    const data: RecordData = {};
    let skippedAttachments = false;
    for (const field of form.fields) {
      const value = form.record.data[field.fieldId];
      if (value === undefined || field.formula || !isRecordInput(field.type)) continue;
      if (field.type === 'attachment') {
        if (value && value !== '[]') skippedAttachments = true;
        continue;
      }
      if (field.type === 'table') {
        try {
          const rows: unknown = JSON.parse(value);
          if (!Array.isArray(rows)) continue;
          data[field.fieldId] = JSON.stringify(rows.map((row) => {
            const cells = (row as { data?: Record<string, string> }).data ?? {};
            return {
              rowId: crypto.randomUUID(),
              data: Object.fromEntries(Object.entries(cells).filter(([childId]) => {
                const child = field.table?.fields.find(({ fieldId }) => fieldId === childId);
                if (child?.type === 'attachment' && cells[childId] && cells[childId] !== '[]') skippedAttachments = true;
                return !!child && child.type !== 'attachment' && child.type !== 'calculation';
              })),
            };
          }));
        } catch { /* malformed table value: skip the field */ }
        continue;
      }
      data[field.fieldId] = value;
    }
    setLocalPrefill(data);
    setForm(undefined);
    setScreen('new');
    setFeedback('レコード ' + form.record.recordNo + ' をコピーしました。確認して保存すると新しいレコードが作成されます。'
      + (skippedAttachments ? ' 添付ファイルは引き継がれません。' : ''));
  }

  if (!app) return <div className="stack"><button onClick={leave}>アプリ</button>
    {maintenance ? <section aria-label="メンテナンス中"><h2>メンテナンス中</h2>
      <p>このアプリは管理者によるメンテナンスのため一時的に利用できません。しばらくしてから再度お試しください。</p></section>
    : error ? <p role="alert" className="error">{error}</p> : <p role="status">読み込み中…</p>}</div>;

  const canCreate = app.can.create && !app.archivedAt;
  const selectedView = app.views.find(({ id }) => id === (view ?? app.defaultId));
  const columns = selectedView?.columns.length
    ? selectedView.columns.map(({ fieldId }) => app.fields.find((field) => field.fieldId === fieldId)!).filter(Boolean)
    : (() => {
        // Default cards follow the form layout order (not the raw field list,
        // which arrives code-sorted) and skip related fields: they have no
        // value of their own and would render as a misleading empty dash.
        const order = new Map<string, number>();
        (app.formLayout ?? []).flatMap((row) => row.cells ?? []).forEach((cell, index) => {
          if (!order.has(cell.fieldId)) order.set(cell.fieldId, index);
        });
        return app.fields.filter(({ type }) => type !== 'layout' && type !== 'related')
          .sort((a, b) => (order.get(a.fieldId) ?? 9999) - (order.get(b.fieldId) ?? 9999));
      })();
  // R1-01 inline editing (F2/F10): double-click a card value to edit it in place.
  const inlineAllowed = !!app.inlineEditEnabled && !session.profile.sampleGuest && app.can.edit && !app.archivedAt;
  const inlineExcluded = ['table', 'lookup', 'related', 'calculation', 'autoNumber', 'attachment', 'richText', 'layout'];
  async function saveInlineEdit(record: Item, field: Field) {
    if (!inlineEdit) return;
    try {
      const value = inlineEdit.value === '' ? null : normalizeInForm(field, inlineEdit.value, session.profile.timeZone);
      const { results } = await api<{ results: { id: string; status: number }[] }>(root + '/batch', token, json('PATCH', {
        fieldId: field.fieldId, value, items: [{ id: record.id, revision: record.revision }],
      }));
      if (results[0] && results[0].status !== 200) throw new Error('レコードが変更されたか、値が拒否されました。再読み込みしてからお試しください。');
      setInlineEdit(undefined);
      await load();
    } catch (error) { setError(message(error)); }
  }
  // R1-03 calendar view (G5): bucket the loaded records by the view's date field, in the tenant timezone.
  const calendar = selectedView?.type === 'calendar' ? selectedView.calendar : undefined;
  const calendarDateField = calendar ? app.fields.find(({ fieldId }) => fieldId === calendar.dateFieldId) : undefined;
  const calendarTitleField = calendar ? app.fields.find(({ fieldId }) => fieldId === calendar.titleFieldId) : undefined;
  const calendarYear = Math.floor(calendarMonth / 12);
  const calendarMonthIndex = calendarMonth % 12;
  const calendarDays = new Date(Date.UTC(calendarYear, calendarMonthIndex + 1, 0)).getUTCDate();
  const calendarOffset = (new Date(Date.UTC(calendarYear, calendarMonthIndex, 1)).getUTCDay() + 6) % 7;
  const calendarByDay = new Map<number, Item[]>();
  if (calendar) {
    for (const item of calendarItems ?? []) {
      const raw = item.data[calendar.dateFieldId];
      if (!raw) continue;
      const datePart = calendarDateField?.type === 'datetime'
        ? displayValue(calendarDateField, raw, session.profile.timeZone).slice(0, 10) : raw.slice(0, 10);
      const [y, m, d] = datePart.split('-').map(Number);
      if (y === calendarYear && m === calendarMonthIndex + 1) {
        calendarByDay.set(d, [...(calendarByDay.get(d) ?? []), item]);
      }
    }
  }
  function createOnDay(day: number) {
    if (!calendar) return;
    const date = calendarYear + '-' + String(calendarMonthIndex + 1).padStart(2, '0') + '-' + String(day).padStart(2, '0');
    setLocalPrefill({ [calendar.dateFieldId]: calendarDateField?.type === 'datetime' ? date + 'T09:00:00' : date });
    setForm(undefined);
    setScreen('new');
  }
  const searchable = app.fields.filter(({ searchMode, type }) => searchMode || ['phone', 'email'].includes(type));
  const currentSearchField = searchable.find(({ fieldId }) => fieldId === searchField) ?? searchable[0];
  const customizationActive = ['list', 'detail'].includes(screen);

  return <div className="stack">
    <nav aria-label="Page location" className="inline breadcrumb"><button onClick={leave}>アプリ</button>
      {screen !== 'list' && <button onClick={back}>{app.name}</button>}</nav>
    <CustomizationRuntime
      appId={app.id}
      session={session}
      event={screen === 'list' ? 'record.list.show'
        : screen === 'detail' ? 'record.detail.show'
        : screen === 'edit' ? 'record.edit.show'
        : screen === 'new' ? 'record.edit.show'
        : 'record.detail.show'}
      payload={screen === 'detail' && form
        ? { recordId: form.record.id, recordNo: form.record.recordNo, revision: form.record.revision }
        : screen === 'new' ? { mode: 'create' } : screen === 'edit' && form
          ? { recordId: form.record.id, recordNo: form.record.recordNo, revision: form.record.revision }
          : { mode: 'view' }}
      active={customizationActive}
      stylesEnabled={customizationActive}
      desktopSupported={!narrow}
    />
    {feedback && <p className="banner" role="status">{feedback}</p>}
    {error && <p role="alert" className="error">{error}</p>}
    {(screen === 'new' || screen === 'edit') && selectors.error && <p role="alert">Could not load directory options. {selectors.error}</p>}
    <div className="stack" data-customization-app={app.id}>
    {screen === 'notifications' && <NotificationCenter session={session} appId={appId}
      onOpen={(_, recordId) => void open(recordId)} onRead={refreshUnread} />}
    {(screen === 'tasks' || screen === 'unassigned') && <Tasks token={token} appId={app.id} unassigned={screen === 'unassigned'}
      open={(_, recordId) => void open(recordId)} />}
    {screen === 'recycle' && <RecycleBin path={root} session={session} back={back} />}
    {screen === 'settings' && app.can.manage && (!narrow || session.profile.isAdmin) &&
      <Settings app={app} session={session} narrow={narrow} onClose={back} reload={reload} initialTab={initialSettingsTab} />}
    {(screen === 'new' || screen === 'edit') && selectors.error && <p role="alert">選択肢の読み込みに失敗しました。{selectors.error}</p>}
    {(screen === 'new' || screen === 'edit') && <RecordEditor key={form?.record.id ?? 'new'}
      session={session} app={app} directory={selectors.options} fields={screen === 'edit' ? form!.fields : app.fields} layout={screen === 'edit' ? form!.formLayout : app.formLayout}
      desktopSupported={!narrow}
      record={screen === 'edit' ? form!.record : undefined}
      initialData={screen === 'new' ? (localPrefill ?? prefill) : undefined}
      onCancel={() => screen === 'edit' ? setScreen('detail') : back()}
      onSaved={(saved) => { setFeedback('保存しました'); void open(saved.id); }} />}
    {screen === 'detail' && form && <section className="panel stack">
      <div className="inline spread">
        <h1>{recordTitle(form.fields, form.record.data) ?? 'レコード ' + form.record.recordNo}</h1>
        <div className="inline">
          <button onClick={() => setScreen('print-record')}>印刷</button>
          {canCreate && <button onClick={reuseAsNew}>新規レコードとして再利用</button>}
          {!app.archivedAt && app.can.edit && form.can.edit && <button className="primary" onClick={() => { setFeedback(''); setScreen('edit'); }}>編集</button>}
          {!app.archivedAt && app.can.delete && form.can.delete && <button onClick={() => setConfirm(true)}>ごみ箱へ移動</button>}
        </div>
      </div>
      {form.record.migration && <p className="notice">移行されたレコード · 移行元レコード番号 {form.record.migration.sourceRecordNo ?? '—'} · 元の作成者 {form.record.migration.sourceActorName ?? form.record.migration.sourceActorId ?? '不明'}</p>}
      {!app.archivedAt && navigate && (app.actions?.length ?? 0) > 0 && <div className="inline" aria-label="Record actions">
        {app.actions!.map((action) => <button key={action.id} type="button" onClick={() => {
          void api<{ targetAppId: string; data: RecordData }>(root + '/' + form.record.id + '/actions/' + action.id + '/prepare', token, json('POST'))
            .then((prepared) => navigate(prepared.targetAppId, prepared.data))
            .catch((error) => setError(message(error)));
        }}>{action.name}</button>)}
      </div>}
      {confirm && <section className="notice" aria-label="Confirm record deletion">
        <p>レコード {form.record.recordNo} をごみ箱へ移動しますか？</p>
        <div className="inline"><button onClick={() => setConfirm(false)}>キャンセル</button>
          <button className="danger" onClick={() => { void api(root + '/' + form.record.id, token,
            json('DELETE', { revision: form.record.revision })).then(() => { back(); setFeedback('レコードをごみ箱へ移動しました'); })
            .catch((error) => setError(message(error))); }}>移動の確認</button></div>
      </section>}
      {app.workflowStates.length > 0 && <WorkflowDetail key={form.record.id + ':' + form.record.revision}
        record={form.record} session={session} refresh={() => void open(form.record.id)} />}
      <RecordValues fields={form.fields} layout={form.formLayout} record={form.record} session={session} app={app} directory={selectors.options}
        onRefresh={!app.archivedAt && app.can.edit && form.can.edit ? (record) => void open(record.id) : undefined} />
      {app.commentsEnabled && <Comments key={form.record.id} appId={app.id} recordId={form.record.id} session={session}
        archived={!!app.archivedAt} refresh={() => void open(form.record.id)} />}
      <div className="inline">
        <button onClick={() => loadHistory()}>履歴を表示</button>
        {app.can.export && <button onClick={() => void download(root + '/' + form.record.id + '/history/export', token, 'history.json')
          .catch((error) => setError(message(error)))}>エクスポート履歴</button>}
        {session.profile.canReadArchivedFields && <>
          <button onClick={() => void api<Archive>(root + '/' + form.record.id + '/archived-fields', token)
            .then(setArchive).catch((error) => setError(message(error)))}>アーカイブ済みフィールドを表示</button>
          {app.can.export && <button onClick={() => void download(root + '/' + form.record.id + '/history/export?includeArchived=true',
            token, 'history-with-archived-fields.json').catch((error) => setError(message(error)))}>アーカイブ済みフィールドを含むエクスポート履歴</button>}
        </>}
      </div>
      {history && <section aria-label="Record history"><h2>変更履歴</h2>
        <div className="inline">
          <label>イベント種別<select aria-label="History event type" value={historyFilter.kind}
            onChange={(event) => applyHistoryFilter({ ...historyFilter, kind: event.target.value })}>
            <option value="">すべて</option>
            {[...new Set(history.events.map(({ kind }) => kind))].map((kind) =>
              <option key={kind} value={kind}>{kind}</option>)}
          </select></label>
          <label>フィールド<select aria-label="History field" value={historyFilter.fieldId}
            onChange={(event) => applyHistoryFilter({ ...historyFilter, fieldId: event.target.value })}>
            <option value="">すべて</option>
            {[...new Map(Object.values(history.schemas).flat().map((field) => [field.fieldId, field])).values()]
              .map((field) => <option key={field.fieldId} value={field.fieldId}>{field.name}</option>)}
          </select></label>
        </div>
        {history.historyDisabled && <p role="note" className="notice">History recording is off for this application — new changes are not recorded as restorable versions.</p>}
        <ol className="history">{history.events.map((event) =>
        <li key={event.eventId}><strong>{event.kind === 'WORKFLOW_REPAIR' ? 'ワークフロー修復' : event.kind}</strong>
          {event.kind === 'restored' && event.restoredFromRevision != null && <span> · リビジョン {event.restoredFromRevision} に復元</span>} · {event.actorLabel}
          {event.migration && <span > · 移行済み · 元の作成者 {event.migration.sourceActorId ?? '不明'}</span>}
          {event.recorded === false && <span> · 記録されませんでした（履歴記録がオフ）</span>}
          <time>{new Date(event.occurredAt).toLocaleString(undefined, { timeZone: session.profile.timeZone })}</time>
          {event.workflow && <div>{event.workflow.action ?? event.kind} · {event.workflow.from ?? '—'} → {event.workflow.to ?? '—'}
            {event.workflow.reason && ' · ' + event.workflow.reason}
            {event.workflow.assigneeIds.length > 0 && ' · 担当者 ' + event.workflow.assigneeIds.length + ' 名'}</div>}
          {event.changes.map((change) => {
            const field = history.schemas[event.schemaVersion]?.find(({ fieldId }) => fieldId === change.fieldId);
            const format = (value: string | null) => value === null ? '—' : field ? displayValue(field, value, session.profile.timeZone) : value;
            const child = field?.table?.fields.find(({ fieldId }) => fieldId === change.childFieldId);
            return <div key={[change.fieldId, change.rowId, change.childFieldId, change.rowChange].join('/')}>
              {field?.name ?? change.fieldId}{child && ' · ' + child.name}{change.rowId && ' · 行 ' + change.rowId}
              {change.rowChange && ' · ' + change.rowChange} · {format(change.oldValue)} → {format(change.newValue)}
            </div>;
          })}
          {!app.archivedAt && app.can.edit && form.can.edit && event.recordRevision !== undefined &&
            event.recorded !== false && event.recordRevision < form.record.revision && (restoreTarget === event.recordRevision
              ? <span className="inline"><span>項目値とサブテーブルの行がリビジョン {event.recordRevision} の状態に戻ります。添付ファイルは、ファイルが残っている場合のみ復元されます — どれか1つでも失われていると復元は失敗し、何も変更されません。ワークフローのステータスは変わりません。</span><button type="button" onClick={() => {
                  void api(root + '/' + form.record.id + '/restore-revision', token, json('POST', {
                    revision: form.record.revision, targetRevision: event.recordRevision,
                  })).then(() => { setRestoreTarget(undefined); setFeedback('レコードをリビジョン ' + event.recordRevision + ' に復元しました'); void open(form.record.id); })
                    .catch((error) => setError(message(error)));
                }}>このバージョンに戻す確認</button>
                <button type="button" onClick={() => setRestoreTarget(undefined)}>キャンセル</button></span>
              : <button type="button" onClick={() => setRestoreTarget(event.recordRevision)}>このバージョンに戻す</button>)}
        </li>)}</ol></section>}
      {archive && <section aria-label="アーカイブ済みフィールド"><h2>アーカイブ済みフィールド</h2>
        {Object.keys(archive.data).length ? <dl>{Object.entries(archive.data).map(([id, value]) => <div key={id}>
          <dt>{archive.definitions[id]?.name ?? id}</dt>
          <dd>{archive.definitions[id] ? displayValue(archive.definitions[id], value, session.profile.timeZone) : value}</dd>
        </div>)}</dl> : <p>このレコードにはアーカイブ済みの項目値がありません。</p>}
      </section>}
    </section>}
    {screen === 'print-record' && form && <RecordPrint app={app} session={session} record={form.record} fields={form.fields}
      layout={form.formLayout} directory={selectors.options} back={() => setScreen('detail')} />}
    {screen === 'print-list' && <ListPrint app={app} session={session} viewId={view ?? app.defaultId ?? undefined} category={category}
      search={search} directory={selectors.options} back={() => setScreen('list')} />}
    {screen === 'list' && <>
      <button type="button" onClick={() => setScreen('notifications')}>アプリ通知</button>
      {app.workflowStates.length > 0 && <div className="inline">
        <button type="button" onClick={() => setScreen('tasks')}>自分のタスク</button>
        {app.can.manage && <button type="button" onClick={() => setScreen('unassigned')}>担当者がいないレコード</button>}
      </div>}
      <div className="heading inline spread">
        <div><h1>{app.name}</h1>{app.description && <p className="muted">{app.description}</p>}</div>
        <div className="inline">
          {app.can.manage && (!narrow || session.profile.isAdmin) && <button onClick={() => setScreen('settings')}>設定</button>}
          {app.can.edit && !app.archivedAt && items.length > 0 && <button onClick={() => setBulkEdit(!bulkEdit)}>一括編集</button>}
          {app.can.edit && !app.archivedAt && items.length > 0 && app.workflowStates.length > 0 &&
            <button onClick={() => setWorkflowBatch(!workflowBatch)}>一括処理</button>}
          <button onClick={() => setChartsOpen(!chartsOpen)}>グラフ</button>
          {onFullTextSearch && <button type="button" onClick={onFullTextSearch}>このアプリ内を全文検索</button>}
          {session.profile.canManageRecycleBin && app.can.delete && <button onClick={() => setScreen('recycle')}>ごみ箱</button>}
          {canCreate && <button className="primary" onClick={() => { setForm(undefined); setLocalPrefill(undefined); setScreen('new'); setFeedback(''); }}>レコードを追加</button>}
        </div>
      </div>
      {bulkEdit && app.can.edit && <BulkEdit app={app} directory={selectors.options} path={root} rows={items} session={session} done={() => load()}
        close={() => setBulkEdit(false)} />}
      {workflowBatch && app.can.edit && <WorkflowBatch app={app} rows={items} session={session} close={() => setWorkflowBatch(false)} />}
      {chartsOpen && <ChartsPanel app={app} token={token} viewId={view ?? app.defaultId ?? undefined}
        timeZone={session.profile.timeZone} directory={selectors.options} close={() => setChartsOpen(false)} />}
      {app.archivedAt && <p className="notice">このアプリはアーカイブされています。</p>}
      <div className="toolbar">
        {app.views.length > 0 && <label>ビュー<select value={view ?? app.defaultId ?? ''}
          onChange={(event) => setView(event.target.value || undefined)}>
          {!app.defaultId && <option value="">すべてのレコード</option>}
          {app.views.map((view) => <option key={view.id} value={view.id}>{view.name}</option>)}
        </select></label>}
        {app.categories?.enabled && app.categories.nodes.length > 0 && <label>カテゴリ<select value={category ?? ''}
          onChange={(event) => setCategory(event.target.value || undefined)}>
          <option value="">すべてのカテゴリ</option>
          {app.categories.nodes.map((node) => <option key={node.id} value={node.id}>
            {categoryPath(app.categories, node.id).join(' / ') || node.name}</option>)}
        </select></label>}
        {currentSearchField && <form className="search-form" onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          setSearch({ field: currentSearchField.fieldId, query: String(form.get('query')), mode: String(form.get('mode')) });
        }}>
          <label>検索フィールド<select value={currentSearchField.fieldId} onChange={(event) => setSearchField(event.target.value)}>
            {searchable.map((field) => <option key={field.fieldId} value={field.fieldId}>{field.name}</option>)}</select></label>
          <label>一致<select name="mode" key={currentSearchField.fieldId}>
            <option value="exact">完全一致</option>{currentSearchField.type === 'phone' && <option value="tail">電話番号の下桁</option>}
            {currentSearchField.searchMode === 'customer-id' && <option value="prefix">前方一致</option>}</select></label>
          <label>検索値<input name="query" type="search" required /></label>
          <button type="submit">検索</button>
        </form>}
      </div>
      <div className="inline spread">
        <p role="status">{busy ? '読み込み中…' : total === undefined ? '' : total + ' 件'}</p>
        {items.length > 0 && <button onClick={() => setScreen('print-list')}>一覧を印刷</button>}
        {app.can.export && <CsvExport path={base + '/csv/export'} token={token} onError={setError}
          filters={{ ...(view && { view }), ...(search && { field: search.field, query: search.query, mode: search.mode }) }}
          csvLabel={search ? '検索結果をエクスポート' : 'CSVエクスポート'} zipLabel="CSVと添付ファイルをエクスポート" />}
      </div>
      {summary.length > 0 && <div className="inline summaries">{summary.map((entry) =>
        <span key={entry.fieldId}><strong>{app.fields.find(({ fieldId }) => fieldId === entry.fieldId)?.name}</strong> ·
          {' 合計 '}{formatAggregate(entry.sum)} · 平均 {formatAggregate(entry.average)}</span>)}</div>}
      {calendar ? <section aria-label="Calendar" className="stack">
        <div className="inline spread">
          <button type="button" onClick={() => setCalendarMonth(calendarMonth - 1)}>← 前月</button>
          <strong>{calendarYear} / {calendarMonthIndex + 1}</strong>
          <button type="button" onClick={() => setCalendarMonth(calendarMonth + 1)}>次月 →</button>
        </div>
        <div className="calendar-grid">
          {['月', '火', '水', '木', '金', '土', '日'].map((day) => <div key={day} className="calendar-head">{day}</div>)}
          {Array.from({ length: calendarOffset }, (_, index) => <div key={'blank-' + index} className="calendar-cell muted" />)}
          {Array.from({ length: calendarDays }, (_, index) => index + 1).map((day) => <div key={day} className="calendar-cell">
            <button type="button" className="calendar-day" disabled={!canCreate} onClick={() => createOnDay(day)}>{day}</button>
            {(calendarByDay.get(day) ?? []).map((record) => <button type="button" key={record.id} className="calendar-entry"
              onClick={() => { setFeedback(''); void open(record.id); }}>
              {calendarTitleField && record.data[calendarTitleField.fieldId]
                ? displayValue(calendarTitleField, record.data[calendarTitleField.fieldId], session.profile.timeZone, selectors.options)
                : 'レコード ' + record.recordNo}
            </button>)}
          </div>)}
        </div>
        {calendarTruncated && <p className="muted">今月は最初の1,000件のみ表示しています。</p>}
      </section> : items.length > 0 ? <section aria-label="Records" className="record-grid">{items.map((record) =>
        <article className="record-card" key={record.id}>
          <button className="record-link" onClick={() => { setFeedback(''); void open(record.id); }}>{recordTitle(app.fields, record.data) ?? 'レコード ' + record.recordNo}</button>
          {record.status && app.workflowStates.some(({ code }) => code === record.status) &&
            <p>ステータス：{app.workflowStates.find(({ code }) => code === record.status)?.name}</p>}
          <dl className={selectedView?.columns.length ? 'view-columns' : undefined}>{columns.map((field, columnIndex) => <div key={field.fieldId}
            className={selectedView?.freezeFirstColumn && columnIndex === 0 ? 'frozen-column' : undefined}
            style={selectedView?.columns.length ? { flexBasis: selectedView.columns.find(({ fieldId }) => fieldId === field.fieldId)?.width } : undefined}>
            <dt>{field.attributes?.hideName ? '' : field.name}</dt>
            <dd>{inlineEdit?.recordId === record.id && inlineEdit.fieldId === field.fieldId
              ? <span className="inline"><RuntimeField field={field} value={inlineEdit.value} session={session} app={app}
                  directory={selectors.options} disabled={false} onPending={() => undefined}
                  onChange={(value) => setInlineEdit({ recordId: record.id, fieldId: field.fieldId, value })} />
                <button type="button" onClick={() => void saveInlineEdit(record, field)}>保存</button>
                <button type="button" onClick={() => setInlineEdit(undefined)}>キャンセル</button></span>
              : <span onDoubleClick={inlineAllowed && field.editable && !inlineExcluded.includes(field.type) ? () =>
                  setInlineEdit({ recordId: record.id, fieldId: field.fieldId, value: record.data[field.fieldId] ?? '' }) : undefined}
                title={inlineAllowed && field.editable && !inlineExcluded.includes(field.type) ? 'ダブルクリックで編集' : undefined}>
                {field.table ? record.data[field.fieldId] ? record.data[field.fieldId] + ' 行' : '—' : field.lookup
                  ? (record.data[field.lookup.localKeyFieldId] ? lookupDisplay(field, record.data) : '—')
                  : record.data[field.fieldId]
                    ? displayValue(field, record.data[field.fieldId], session.profile.timeZone, selectors.options)
                    : '—'}</span>}
              {field.type === 'attachment' && app.thumbnailsEnabled !== false &&
                <AttachmentThumbs appId={app.id} field={field} value={record.data[field.fieldId]} session={session} />}</dd>
          </div>)}</dl>
        </article>)}</section> : !busy && <section className="panel stack">
          <h2>レコードが見つかりません</h2>
          <div className="inline">
            {search && <button onClick={() => setSearch(undefined)}>絞り込みをクリア</button>}
            {canCreate && <button className="primary" onClick={() => { setForm(undefined); setLocalPrefill(undefined); setScreen('new'); }}>レコードを追加</button>}
          </div>
        </section>}
      {search && items.length > 0 && <div><button onClick={() => setSearch(undefined)}>絞り込みをクリア</button></div>}
      {cursor && <div><button onClick={() => void load(cursor!)} disabled={busy}>さらに読み込む</button></div>}
    </>}
    </div>
  </div>;
}

function GuestAccept({ tokenValue, onDone, onSession }: {
  tokenValue: string; onDone: () => void; onSession: (accessToken: string) => void;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  return <main className="login">
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      setBusy(true); setError('');
      void api<{ accessToken?: string }>('/guest-invitations/accept', undefined, json('POST', {
        token: tokenValue,
        displayName: String(data.get('displayName') ?? '').trim() || undefined,
        password: String(data.get('password') ?? ''),
      })).then((result) => {
        // SGB-CODE-03: acceptance now returns a signed session; enter the
        // app directly instead of bouncing through the login form.
        if (result?.accessToken) onSession(result.accessToken);
        else onDone();
      }).catch((reason) => {
        setError(message(reason)); setBusy(false);
      });
    }}>
      <h1>ゲスト招待</h1>
      <p>招待を受けると、このスペース専用のゲストアカウントでログインできます。既にゲストアカウントをお持ちの方は、そのパスワードを入力してください（表示名は不要です）。</p>
      <label>表示名 <input name="displayName" maxLength={120} autoComplete="name" /></label>
      <label>パスワード <input name="password" type="password" required autoComplete="new-password" /></label>
      {error && <p className="error" role="alert">{error}</p>}
      <button type="submit" className="primary" disabled={busy}>招待を受ける</button>
    </form>
  </main>;
}

function Root() {
  const [inviteToken] = useState(() => new URLSearchParams(location.hash.replace(/^#/, '')).get('guest-accept'));
  const [inviteDone, setInviteDone] = useState(false);
  const [session, setSession] = useState<Session>();
  const [sample, setSample] = useState<SampleInfo>();
  const [adminLogin, setAdminLogin] = useState(false);
  const [notificationOpen, setNotificationOpen] = useState(false);
  const [current, setCurrent] = useState<{ appId: string; recordId?: string; prefill?: RecordData; settingsTab?: 'Notifications' | 'Automation' | 'Form' }>();
  const [spaceId, setSpaceId] = useState<string>();
  const [security, setSecurity] = useState(false);
  const [directory, setDirectory] = useState(false);
  const [oauthSearch] = useState(() => location.pathname === '/oauth/authorize' ? location.search : '');
  const [portalAdmin, setPortalAdmin] = useState(false);
  const [notifyAdmin, setNotifyAdmin] = useState(false);
  const [globalSearch, setGlobalSearch] = useState<{ q: string; appId?: string }>();
  const [conditionSearch, setConditionSearch] = useState(false);
  const [importsOpen, setImportsOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const narrow = useNarrow();
  const openNotificationCenter = useCallback(() => setNotificationOpen(true), []);
  const unread = useUnread(session?.token);
  useDesktopNotifications(session?.token, openNotificationCenter);
  useEffect(() => {
    if (!session) void sampleInfo().then(setSample).catch(() => undefined);
  }, [session]);
  async function logout() {
    if (!session) return;
    session.draftAllowed.current = false;
    const { tenantId, userId } = session.profile;
    setSession(undefined); setNotificationOpen(false); setCurrent(undefined); setSpaceId(undefined); setSecurity(false); setDirectory(false); setPortalAdmin(false); setNotifyAdmin(false); setGlobalSearch(undefined);
    await removeDrafts((draft) => draft.scope[0] === tenantId && draft.scope[1] === userId).catch(() => undefined);
  }
  if (inviteToken && !inviteDone) {
    return <GuestAccept tokenValue={inviteToken} onDone={() => {
      history.replaceState(null, '', location.pathname);
      setInviteDone(true);
      setNotice('招待を受け付けました。ゲストアカウントでログインしてください。');
    }} onSession={(accessToken) => {
      history.replaceState(null, '', location.pathname);
      setInviteDone(true);
      void api<Profile>('/auth/profile', accessToken).then((profile) => {
        setSession({ token: accessToken, profile, draftAllowed: { current: true } });
      }).catch(() => setNotice('招待を受け付けました。ゲストアカウントでログインしてください。'));
    }} />;
  }
  return session ? <>
    {session.profile.sampleGuest && <SampleWatermark />}
    <header className="top"><div className="top-inner inline spread">
      <button className="brand" onClick={() => { setCurrent(undefined); setSpaceId(undefined); setNotificationOpen(false); setSecurity(false); setDirectory(false); setPortalAdmin(false); setNotifyAdmin(false); setGlobalSearch(undefined); }}><span aria-hidden="true">S</span> SuzuBase</button>
      <form className="global-search-form" onSubmit={(event) => {
        event.preventDefault();
        const value = String(new FormData(event.currentTarget).get('q') ?? '').trim();
        if (!value) return;
        setGlobalSearch({ q: value }); setNotificationOpen(false); setSecurity(false); setDirectory(false); setPortalAdmin(false); setConditionSearch(false);
      }}><input name="q" type="search" placeholder="すべてのアプリとコメントを検索" aria-label="全体検索" />
        <button type="submit" aria-label="検索を実行">検索</button></form>
      <button type="button" onClick={() => { setConditionSearch(true); setGlobalSearch(undefined); setNotificationOpen(false); setSecurity(false); setDirectory(false); setPortalAdmin(false); setNotifyAdmin(false); }}>条件検索</button>
      <div className="inline account"><span>{session.profile.displayName ?? session.profile.email}</span>
        <button type="button" aria-label={'Notifications, ' + unread.count + ' unread'} aria-expanded={notificationOpen}
          onClick={() => { setNotificationOpen(!notificationOpen); setSecurity(false); setDirectory(false); setPortalAdmin(false); setNotifyAdmin(false); }}>
          <span aria-hidden="true">🔔</span> {unread.count}
        </button>
        {session.profile.isAdmin && <>
          <button onClick={() => { setDirectory(true); setSecurity(false); setNotificationOpen(false); setPortalAdmin(false); setNotifyAdmin(false); }}>ユーザー・組織</button>
          <button onClick={() => { setSecurity(true); setDirectory(false); setNotificationOpen(false); setPortalAdmin(false); setNotifyAdmin(false); }}>アカウントセキュリティ</button>
          <button onClick={() => { setPortalAdmin(true); setDirectory(false); setSecurity(false); setNotificationOpen(false); setNotifyAdmin(false); }}>ポータル</button>
          <button onClick={() => { setNotifyAdmin(true); setPortalAdmin(false); setDirectory(false); setSecurity(false); setNotificationOpen(false); }}>通知設定</button>
        </>}
        <button onClick={() => { setNotice(''); void logout(); }}>ログアウト</button></div>
    </div></header>
    {session.profile.sampleGuest && <div className="sample-banner" role="note">
      公開サンプル環境です · ひだまり不動産株式会社（架空）の業務システム デモ · テキスト項目は読み取り専用 · データは毎日 04:00 に自動リセット</div>}
    <main className="workspace">
      {conditionSearch ? <ConditionSearchPage session={session}
        back={() => setConditionSearch(false)}
        onOpen={(appId, recordId) => { setConditionSearch(false); setSpaceId(undefined); setCurrent({ appId, recordId }); }} />
      : globalSearch ? <GlobalSearchPage session={session} initial={globalSearch}
        back={() => setGlobalSearch(undefined)}
        onOpen={(appId, recordId) => { setGlobalSearch(undefined); setSpaceId(undefined); setCurrent({ appId, recordId }); }} />
      : notifyAdmin ? <NotificationAdmin session={session} back={() => setNotifyAdmin(false)}
        onJump={(appId, tab) => { setNotifyAdmin(false); setCurrent({ appId, settingsTab: tab }); }} />
      : portalAdmin ? <PortalManager session={session} back={() => setPortalAdmin(false)} />
        : notificationOpen ? <NotificationCenter session={session} onRead={unread.reload} onOpen={(appId, recordId) => {
        setCurrent({ appId, recordId });
        setSpaceId(undefined);
        setNotificationOpen(false);
      }} /> : oauthSearch ? <OAuthConsent token={session.token} search={oauthSearch} /> : directory ? <Directory session={session} back={() => setDirectory(false)} /> : security ? <AccountSecurity token={session.token} close={() => setSecurity(false)} signInAgain={() => {
        setNotice('二要素認証の設定が変更されました。再度ログインしてください。');
        void logout();
      }} /> : spaceId ? <SpacePage session={session} spaceId={spaceId} back={() => setSpaceId(undefined)}
          openApp={(appId) => { setSpaceId(undefined); setCurrent({ appId }); }} />
        : current ? <Records key={current.appId + (current.recordId ?? '') + (current.settingsTab ?? '')} appId={current.appId} initialRecord={current.recordId} initialSettingsTab={current.settingsTab} refreshUnread={unread.reload} session={session} narrow={narrow} leave={() => setCurrent(undefined)}
          prefill={current.prefill} navigate={(appId, prefill) => setCurrent({ appId, prefill })}
          onFullTextSearch={() => setGlobalSearch({ q: '', appId: current.appId })} />
        : <div className="stack">
            <PortalHome session={session} navigate={(appId, recordId, settingsTab) => setCurrent({ appId, recordId, settingsTab })}
              openSpace={setSpaceId} onOpenNotifications={() => setNotificationOpen(true)} />
            {session.profile.isAdmin && <DeletedSpaces session={session} />}
            {session.profile.canManageRecycleBin && <DeletedApps session={session} />}
            {session.profile.isAdmin && <section className="stack">
              <button type="button" aria-expanded={importsOpen} onClick={() => setImportsOpen(!importsOpen)}>移行パッケージのインポート</button>
              {importsOpen && <ImportWizard session={session} />}
            </section>}
          </div>}
    </main>
  </> : sample?.enabled && !adminLogin
    ? <SampleLanding info={sample} onAdmin={() => setAdminLogin(true)}
      onLogin={(value) => { setSession(value); setNotice(''); }} />
    : <>
      {sample?.enabled && <SampleWatermark />}
      {sample?.enabled && <p className="login-back">
        <button type="button" onClick={() => setAdminLogin(false)}>← サンプルの入口に戻る</button></p>}
      <Login notice={notice} onLogin={(value) => { setSession(value); setNotice(''); }} />
    </>;
}

createRoot(document.getElementById('root')!).render(
  <PageLoadBoundary>
    <Suspense fallback={<div role="status">Loading…</div>}>
      <LanguageProvider><Root /></LanguageProvider>
    </Suspense>
  </PageLoadBoundary>,
);
