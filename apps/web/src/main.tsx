import { formatAggregateValue, RecordList, RecordSummaryCards, RecordTable, recordTitle, type ListPage, type ListTotals } from './record-list';
import { AiToolsPanel } from './ai-tools';
import { LanguageProvider, LanguageSwitcher, localizedField, useLanguage } from './i18n';
import { TenantBrand, usePublicBranding } from './branding';
import { CsvExport } from './csv-export';
import { formatDecimal } from './decimal-format';
import { categoryPath, fieldContract, isRecordInput, type FormLayout, type FormVariantLayout, type RecordData, type RecordResponse } from '@suzubase/shared-types';
import { Component, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ErrorInfo, type FormEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { api, ApiError, appPath, download, json, memberHourCycle, message, type App, type AppSummary, type Field, type Profile, type Session } from './api';
import { removeDrafts } from './drafts';
import { displayValue, normalizeInForm, RecordEditor, RecordValues, RuntimeField } from './forms';
import { useSelectorOptions } from './selector-options';
import { NotificationCenter, useDesktopNotifications, useUnread } from './notification-center';
import { PeoplePage, type PeopleTarget } from './people';
import { MailPage, RecordMailPanel, type MailTarget } from './mail';
import { AttachmentThumbs } from './thumbs';
import { sampleInfo, type SampleInfo } from './turnstile';
import { PublicFormPage } from './public-forms';
import { SampleBanner } from './demo-banner';
import { AppShell, recordRecentApp, type ShellSurface } from './app-shell';
import { Landing, LoginHelp } from './landing';
import { AppIcon, Button, EmptyState, FilterChip, IconButton, MenuList, Select, Skeleton, StatusChip, Tabs, TextInput } from './design-system/components';
import { IconArrowLeft, IconBell, IconChart, IconChevronDown, IconChevronLeft, IconChevronRight, IconClose, IconDownload, IconEllipsisVertical, IconGrid, IconList, IconPencil, IconPlus, IconPrinter, IconSearch, IconSettings, IconTrash, SuzuWordmark } from './design-system/icons';
import { CustomizationRuntime } from './customization-runtime';
import { WorkflowOverviewPanel } from './workflow-overview';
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
const SamlHandoff = lazy(() => import('./saml.js').then(({ SamlHandoff }) => ({ default: SamlHandoff })));
const ChangePasswordRequired = lazy(() => import('./password-policy.js').then(({ ChangePasswordRequired }) => ({ default: ChangePasswordRequired })));
const PasswordResetRequest = lazy(() => import('./password-reset.js').then(({ PasswordResetRequest }) => ({ default: PasswordResetRequest })));
const PasswordResetConfirm = lazy(() => import('./password-reset.js').then(({ PasswordResetConfirm }) => ({ default: PasswordResetConfirm })));
const AccountSecurity = lazy(() => import('./account-security.js').then(({ AccountSecurity }) => ({ default: AccountSecurity })));
const OAuthConsent = lazy(() => import('./oauth-consent.js').then(({ OAuthConsent }) => ({ default: OAuthConsent })));
const GlobalSearchPage = lazy(() => import('./search.js').then(({ GlobalSearchPage }) => ({ default: GlobalSearchPage })));
const DesignSystemShowcase = lazy(() => import('./design-system-showcase.js').then(({ DesignSystemShowcase }) => ({ default: DesignSystemShowcase })));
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
      return <PageLoadError />;
    }
    return this.props.children;
  }
}
function PageLoadError() {
  const { t } = useLanguage();
  return <div role="alert" className="stack">
    <p>{t('f1PageLoadError')}</p>
    <button onClick={() => window.location.reload()}>{t('f1Reload')}</button>
  </div>;
}

function AppLoading() {
  const { t } = useLanguage();
  return <div role="status">{t('f1Loading')}</div>;
}

type Item = Pick<RecordResponse, 'id' | 'recordNo' | 'data' | 'revision' | 'schemaVersion'> & { status?: string };
type RecordForm = {
  record: RecordResponse; fields: Field[]; formLayout: FormLayout; can: { edit: boolean; delete: boolean };
  /** J1: present only when a form variant resolves for the caller. */
  editForm?: { variantId: string; name: string; color: string | null; fields: Field[]; formLayout: FormVariantLayout };
};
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

function Login({ onLogin, notice, variant, onBack, onHelp, onForgot }: {
  onLogin: (session: Session) => void; notice: string;
  variant: 'formal' | 'demo'; onBack?: () => void; onHelp: () => void; onForgot: () => void;
}) {
  const { t, choose } = useLanguage();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [challenge, setChallenge] = useState(false);
  // Batch2-A X-S3: a restricted (password-change-only) session.
  const [restricted, setRestricted] = useState<{ token: string; reason: 'must_change' | 'expired' }>();
  // B2-C X-S4: an optional ?tenant= hint lets the login page render the
  // tenant's own branding before any session exists.
  const loginTenantHint = new URLSearchParams(location.search).get('tenant') ?? undefined;
  const loginBranding = usePublicBranding(loginTenantHint);
  async function complete(accessToken: string) {
    const profile = await api<Profile>('/auth/profile', accessToken);
    // B2-C X-M1-L: the member's profile language is the initial UI
    // language until the user picks one explicitly (stored preference
    // always wins).
    try {
      if (!localStorage.getItem('suzubase.language') && profile.language) choose(profile.language);
    } catch { /* Storage may be unavailable. */ }
    onLogin({ token: accessToken, profile, draftAllowed: { current: true } });
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError('');
    const values = new FormData(event.currentTarget);
    const account = String(values.get('account')).trim();
    try {
      const result = await api<{ accessToken: string; passwordChangeRequired?: true; reason?: 'must_change' | 'expired' } | { secondFactorRequired: true }>('/auth/login', undefined, json('POST', {
        [account.includes('@') ? 'email' : 'loginName']: account,
        password: values.get('password'),
        ...(challenge && { factor: values.get('factor') }),
      }));
      if ('secondFactorRequired' in result) {
        setChallenge(true);
        return;
      }
      if (result.passwordChangeRequired) {
        setRestricted({ token: result.accessToken, reason: result.reason ?? 'must_change' });
        return;
      }
      await complete(result.accessToken);
    } catch (error) {
      setError(message(error));
    } finally {
      setBusy(false);
    }
  }
  if (restricted) {
    return <Suspense fallback={<AppLoading />}>
      <ChangePasswordRequired token={restricted.token} reason={restricted.reason} onChanged={complete}
        onCancel={() => { setRestricted(undefined); setChallenge(false); }} />
    </Suspense>;
  }
  return <main className="sb-loginpage" style={loginBranding?.backgroundUrl
    ? { backgroundImage: `url(/api${loginBranding.backgroundUrl})`, backgroundSize: 'cover', backgroundPosition: 'center' }
    : undefined}>
    <div className="sb-login-top">
      <SuzuWordmark size={24} />
      <span className="sb-publang"><LanguageSwitcher /></span>
    </div>
    <div className="sb-login-col">
      {onBack && <button type="button" className="sb-backlink" onClick={onBack}>
        <IconArrowLeft size={15} />{t('lgBackToTop')}
      </button>}
      <section className="sb-logincard">
        {loginTenantHint && <TenantBrand tenantId={loginTenantHint} />}
        <span className={`sb-envbadge${variant === 'demo' ? ' sb-envbadge-warn' : ''}`}>
          {variant === 'demo' ? t('lgEnvDemo') : t('lgEnvFormal')}
        </span>
        <h1 className="sb-h1">{t('f1Login')}</h1>
        <p className="sb-login-purpose">{variant === 'demo' ? t('lgPurposeDemo') : t('lgPurposeFormal')}</p>
        {notice && <p role="status">{notice}</p>}
        <form className="sb-loginform" onSubmit={(event) => void submit(event)}>
          <label className="sb-login-label">{t('f1Email')}
            <input className="sb-input" name="account" required autoComplete="username" /></label>
          <label className="sb-login-label">{t('f1Password')}
            <input className="sb-input" type="password" name="password" required autoComplete="current-password" /></label>
          {challenge && <label className="sb-login-label">{t('f1MfaCode')}
            <input className="sb-input" name="factor" required autoComplete="one-time-code" autoFocus />
          </label>}
          <Button variant="primary" size="lg" className="sb-login-btn" disabled={busy}>
            {busy ? t('f1SigningIn') : t('f1Login')}</Button>
        </form>
        {error && <p className="sb-field-error" role="alert">{error}</p>}
        <div className="sb-login-help">
          <a href="#" className="sb-textlink" onClick={(event) => { event.preventDefault(); onForgot(); }}>{t('lgForgot')}</a>
          <a href="#" className="sb-textlink" onClick={(event) => { event.preventDefault(); onHelp(); }}>{t('lgHelp')}</a>
        </div>
      </section>
    </div>
  </main>;
}

export { recordTitle } from './record-list';

/** Aggregate values arrive as raw decimal strings; show them grouped and rounded. */
export function formatAggregate(value: string | null): string {
  return formatDecimal(value);
}

function Records({ appId, initialRecord, initialSettingsTab, session, narrow, leave, refreshUnread, prefill, navigate, onFullTextSearch, onOpenMail, onTrail }: { appId: string; initialRecord?: string; initialSettingsTab?: 'Notifications' | 'Automation' | 'Form'; refreshUnread: () => void; session: Session; narrow: boolean; leave: () => void; prefill?: RecordData; navigate?: (appId: string, prefill?: RecordData) => void; onFullTextSearch?: () => void; onOpenMail?: (target: MailTarget) => void; onTrail?: (trail: { appName?: string; tail?: string } | undefined, backToList?: () => void) => void }) {
  const { language, t } = useLanguage();
  const [rawApp, setApp] = useState<App>();
  const app = useMemo(() => rawApp && { ...rawApp, fields: rawApp.fields.map((field) => localizedField(field, language)) }, [rawApp, language]);
  const selectors = useSelectorOptions(rawApp, session);
  const [chosenView, setView] = useState<string>();
  const view = app?.views.some(({ id }) => id === chosenView) ? chosenView : undefined;
  const listRequest = useRef<AbortController | undefined>(undefined);
  const [category, setCategory] = useState<string>();
  // B2-F X-W9: workflow status-chip filter for the record list. Activating
  // a chip releases the other list filters (view / category / search),
  // mirroring the official status-filter linkage.
  const [statusFilter, setStatusFilter] = useState<string>();
  const [overviewFilter, setOverviewFilter] = useState<string>();
  const [overviewRefresh, setOverviewRefresh] = useState(0);
  const [items, setItems] = useState<Item[]>([]);
  // B5 (R3 §2.6 / D-13): the loaded list is the trusted context for
  // prev/next record navigation on the detail surface. itemsRef mirrors
  // items synchronously so navigation can await a page load and then
  // read the extended list without waiting for a re-render.
  const itemsRef = useRef<Item[]>([]);
  const replaceItems = (next: Item[]) => { itemsRef.current = next; setItems(next); };
  const appendItems = (next: Item[]) => { replaceItems([...itemsRef.current, ...next]); };
  const [navIds, setNavIds] = useState<string[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [total, setTotal] = useState<string>();
  const [viewTotals, setViewTotals] = useState<ListTotals>();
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
  const [screen, setScreen] = useState<'list' | 'detail' | 'edit' | 'new' | 'settings' | 'recycle' | 'tasks' | 'unassigned' | 'notifications' | 'print-record' | 'print-list' | 'ai'>(initialSettingsTab ? 'settings' : 'list');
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
    const params = new URLSearchParams({ view: currentView.id, month });
    if (overviewFilter) params.set('workflowState', overviewFilter);
    void api<{ items: Item[]; truncated: boolean }>(root + '/calendar?' + params, token)
      .then((output) => { if (!cancelled) { setCalendarItems(output.items); setCalendarTruncated(output.truncated); } })
      .catch((error) => { if (!cancelled) setError(message(error)); });
    return () => { cancelled = true; };
  }, [app, view, calendarMonth, screen, overviewFilter]);
  const [confirm, setConfirm] = useState(false);
  const [bulkEdit, setBulkEdit] = useState(false);
  const [workflowBatch, setWorkflowBatch] = useState(false);
  const [chartsOpen, setChartsOpen] = useState(false);
  const [maintenance, setMaintenance] = useState(false);
  // B4 (R3 §2.5): list-surface state — overflow menu, detail-search
  // expansion, CSV export panel, table/card display mode, row selection.
  const [listMenuOpen, setListMenuOpen] = useState(false);
  const [detailSearchOpen, setDetailSearchOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [displayMode, setDisplayMode] = useState<'table' | 'cards'>();
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const listMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!listMenuOpen) return;
    const onDown = (event: PointerEvent) => {
      if (!listMenuRef.current?.contains(event.target as Node)) setListMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setListMenuOpen(false); };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onDown); document.removeEventListener('keydown', onKey); };
  }, [listMenuOpen]);
  useEffect(() => { setSelectedIds(new Set()); }, [appId, view, search, category, statusFilter, overviewFilter]);
  // C2 (N-11/DU-D08): selection must never outlive the records it
  // names -- after any reload (delete, bulk delete, restore), prune
  // ids that are no longer in the list so the "N selected" counter
  // can never count records already in the recycle bin.
  useEffect(() => {
    setSelectedIds((previous) => {
      if (previous.size === 0) return previous;
      const present = new Set(items.map((item) => item.id));
      const next = new Set([...previous].filter((id) => present.has(id)));
      return next.size === previous.size ? previous : next;
    });
  }, [items]);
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
    listRequest.current?.abort();
    const request = new AbortController();
    listRequest.current = request;
    const { signal } = request;
    setBusy(true); setError('');
    if (!after) {
      setViewTotals(undefined);
      setOverviewRefresh((current) => current + 1);
    }
    const params = new URLSearchParams(view ? { view } : {});
    if (category) params.set('category', category);
    if (overviewFilter) params.set('workflowState', overviewFilter);
    const target = app.views.find(({ id }) => id === (view ?? app.defaultId));
    try {
      if (statusFilter && !overviewFilter) {
        const chipParams = new URLSearchParams({ workflowState: statusFilter });
        if (after) chipParams.set('after', after);
        const result = await api<ListPage>(root + '?' + chipParams, token, { signal });
        if (signal.aborted) return;
        if (after) appendItems(result.items); else replaceItems(result.items);
        setCursor(result.nextCursor);
        setSummary([]);
        if (!result.nextCursor) {
          setTotal(String((after ? items.length : 0) + result.items.length));
        } else if (!after) setTotal(undefined);
        return;
      }
      if (search) {
        const output = await api<{ items: Item[]; count: string; totals?: ListTotals }>(root + '/search?' + new URLSearchParams({
          ...search, ...(view && { view }), ...(target?.list && category && { category }),
          ...(overviewFilter && { workflowState: overviewFilter }),
        }), token, { signal });
        if (signal.aborted) return;
        replaceItems(output.items); setTotal(output.count); setViewTotals(output.totals); setSummary([]); setCursor(null);
        return;
      }
      const all = new URLSearchParams(params);
      const codeLike = ({ code }: Field) => code === 'code' || code.endsWith('_code') || code.endsWith('_key');
      const numbers = target?.aggregateFields ?? app.fields.filter((field) => fieldContract[field.type].aggregate && !codeLike(field)).slice(0, 3).map(({ fieldId }) => fieldId);
      if (numbers.length) all.set('fields', numbers.join(','));
      if (after) params.set('after', after);
      const result = await api<ListPage>(root + '?' + params, token, { signal });
      if (signal.aborted) return;
      if (after) appendItems(result.items); else replaceItems(result.items);
      setCursor(result.nextCursor);
      if (overviewFilter) {
        if (!after) {
          setViewTotals(result.totals);
          setSummary([]);
        }
        if (result.totals) setTotal(result.totals.count);
        else if (!result.nextCursor) setTotal(String((after ? items.length : 0) + result.items.length));
        else if (!after) setTotal(undefined);
        return;
      }
      if (!after) {
        setTotal(result.totals?.count);
        setSummary([]);
        setViewTotals(result.totals);
        if (result.totals) return;
        const aggregate = await api<{ count: string; fields: typeof summary }>(root + '/aggregates?' + all, token, { signal });
        if (signal.aborted) return;
        setTotal(aggregate.count); setSummary(aggregate.fields);
      }
    } catch (error) {
      if (!signal.aborted) setError(message(error));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  useEffect(() => {
    if (screen === 'list' && app) void load();
    return () => listRequest.current?.abort();
  }, [app, screen, view, search, category, statusFilter, overviewFilter]);

  async function open(id: string, where: 'detail' | 'edit' = 'detail', keepNav = false) {
    // B5: entering a record from anywhere but the list (notifications,
    // tasks, search, deep link) drops the list context — R3 §2.6 hides
    // prev/next navigation when no trusted list context exists.
    if (!keepNav) setNavIds(null);
    setError(''); setHistory(undefined); setArchive(undefined);
    try {
      setForm(await api<RecordForm>(root + '/' + id + '/form', token));
      setScreen(where);
    } catch (error) {
      setError(message(error));
    }
  }
  function openListed(id: string) {
    setNavIds(itemsRef.current.map((item) => item.id));
    void open(id, 'detail', true);
  }
  // B5: prev/next bound to the list context (view / filters / sort /
  // permissions as loaded). At the edge of the loaded pages, "next"
  // first extends the list through the existing cursor, then advances.
  const navIndex = navIds && form ? navIds.indexOf(form.record.id) : -1;
  const prevRecordId = navIndex > 0 && navIds ? navIds[navIndex - 1] : undefined;
  const nextRecordId = navIndex >= 0 && navIds && navIndex < navIds.length - 1 ? navIds[navIndex + 1] : undefined;
  const canLoadNext = navIndex >= 0 && navIds !== null && navIndex === navIds.length - 1 && !!cursor;
  async function goNextRecord() {
    if (nextRecordId) { void open(nextRecordId, 'detail', true); return; }
    if (!canLoadNext || !cursor || !form) return;
    const currentId = form.record.id;
    await load(cursor);
    const ids = itemsRef.current.map((item) => item.id);
    setNavIds(ids);
    const index = ids.indexOf(currentId);
    if (index >= 0 && index < ids.length - 1) void open(ids[index + 1], 'detail', true);
  }
  // B5: detail context tabs (R3 §2.6) and the header action menu.
  const [detailTab, setDetailTab] = useState<string>();
  const [detailMenuAnchor, setDetailMenuAnchor] = useState<'head' | 'bar'>();
  const detailMenuRef = useRef<HTMLDivElement>(null);
  const detailBarMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => { setDetailTab(undefined); setDetailMenuAnchor(undefined); }, [form?.record.id]);
  useEffect(() => {
    if (!detailMenuAnchor) return;
    const onDown = (event: PointerEvent) => {
      if (!detailMenuRef.current?.contains(event.target as Node)
        && !detailBarMenuRef.current?.contains(event.target as Node)) setDetailMenuAnchor(undefined);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setDetailMenuAnchor(undefined); };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onDown); document.removeEventListener('keydown', onKey); };
  }, [detailMenuAnchor]);
  // B5: editor unsaved-changes guard, registered by RecordEditor.
  const editorGuardRef = useRef<(() => boolean) | null>(null);
  const guardBypassRef = useRef(false);
  const [leaveSignal, setLeaveSignal] = useState(0);
  // B5: when 変更履歴 is the only context tab (no comments, no
  // workflow) it is active by default — load it without a click.
  useEffect(() => {
    if (screen === 'detail' && form && detailTab === undefined && !app?.commentsEnabled
      && !(app?.workflowStates.length) && !history) loadHistory();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screen, detailTab, form?.record.id, app?.commentsEnabled, app?.workflowStates.length, history]);
  useEffect(() => { if (initialRecord) void open(initialRecord); }, [initialRecord]);
  // B1: the app shell owns the breadcrumb row (R3 §1.2/§1.5); report
  // this surface's trail (app name + sub-screen tail) and the
  // back-to-list action upward instead of rendering a local breadcrumb.
  useEffect(() => {
    if (!onTrail) return;
    const tail = screen === 'list' ? undefined
      : screen === 'detail' ? t('shRecord')
      : screen === 'edit' ? t('f1Edit')
      : screen === 'new' ? t('shRecordNew')
      : screen === 'settings' ? t('f1Settings')
      : screen === 'notifications' ? t('f1Notifications')
      : undefined;
    onTrail({ appName: app?.name, tail }, screen === 'list' ? undefined : back);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screen, app?.name, form?.record.id]);
  useEffect(() => { if (prefill && !initialRecord) setScreen('new'); }, []);

  function back() {
    // B5: leaving the editor with unsaved changes asks the editor to
    // confirm first (R3 §2.6); the editor's own discard confirmation
    // sets the bypass before calling back in.
    if (!guardBypassRef.current && (screen === 'edit' || screen === 'new')
      && editorGuardRef.current && !editorGuardRef.current()) {
      setLeaveSignal((value) => value + 1);
      return;
    }
    guardBypassRef.current = false;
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
    setFeedback(t('f1RecordCopiedFeedback', { number: form.record.recordNo })
      + (skippedAttachments ? t('f1SkippedAttachmentsNote') : ''));
  }

  if (!app) return <div className="stack"><button onClick={leave}>{t('f1Application')}</button>
    {maintenance ? <section aria-label={t('f1UnderMaintenance')}><h2>{t('f1UnderMaintenance')}</h2>
      <p>{t('f1MaintenanceMessage')}</p></section>
    : error ? <p role="alert" className="error">{error}</p> : <p role="status">{t('f1Loading')}</p>}</div>;

  const canCreate = app.can.create && !app.archivedAt;
  const selectedView = app.views.find(({ id }) => id === (view ?? app.defaultId));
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
      if (results[0] && results[0].status !== 200) throw new Error(t('f1InlineEditRejected'));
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
        ? displayValue(calendarDateField, raw, session.profile.timeZone, undefined, session.profile.timeFormat).slice(0, 10) : raw.slice(0, 10);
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
  // B4 (R3 §2.5): quick search targets the title (searchMode 'name')
  // field when the app has one, else the first searchable field. The
  // verified API semantics are per-field exact / prefix (customer-id
  // only) / tail (phone only) — D-07; partial-match keyword search does
  // not exist in the API and is NOT simulated here. The detail-search
  // panel carries the full field/method/value editor.
  const quickField = app.fields.find(({ searchMode }) => searchMode === 'name') ?? searchable[0];
  const effectiveMode = displayMode ?? 'table';
  const bulkRows = selectedIds.size > 0 ? items.filter((item) => selectedIds.has(item.id)) : items;
  const toggleSelected = (id: string, next: boolean) => setSelectedIds((previous) => {
    const copy = new Set(previous);
    if (next) copy.add(id); else copy.delete(id);
    return copy;
  });
  // C3 (N-01): record-list entry into the EXISTING bulk-delete task
  // machinery (per-app opt-in switch + task panel in Integrations).
  // Multi-select -> count confirmation -> task -> execute -> the
  // records land in the recycle bin, restorable like any delete.
  async function bulkDeleteSelected() {
    const ids = [...selectedIds];
    if (!ids.length) return;
    if (!window.confirm(t('rlBulkDeleteConfirm', { count: ids.length }))) return;
    try {
      const task = await api<{ id: string }>(base + '/bulk-delete/tasks', token, json('POST', {
        recordIds: ids, conditionSummary: t('rlBulkDeleteSummary'),
      }));
      await api(base + '/bulk-delete/tasks/' + task.id + '/execute', token, json('POST'));
      setSelectedIds(new Set());
      await load();
    } catch (error) { setError(message(error)); }
  }
  const inlineRenderValue = (record: Item, field: Field, value: ReactNode) => inlineEdit?.recordId === record.id && inlineEdit.fieldId === field.fieldId
    ? <span className="inline"><RuntimeField field={field} value={inlineEdit.value} session={session} app={app}
        directory={selectors.options} disabled={false} translate={t} onPending={() => undefined}
        onChange={(value) => setInlineEdit({ recordId: record.id, fieldId: field.fieldId, value })} />
      <button type="button" onClick={() => void saveInlineEdit(record, field)}>{t('f1Save')}</button>
      <button type="button" onClick={() => setInlineEdit(undefined)}>{t('f1Cancel')}</button></span>
    : <span className="inline-value" data-inline-armed={inlineAllowed && field.editable && !inlineExcluded.includes(field.type) ? 'true' : undefined}
      onDoubleClick={inlineAllowed && field.editable && !inlineExcluded.includes(field.type) ? () =>
        setInlineEdit({ recordId: record.id, fieldId: field.fieldId, value: record.data[field.fieldId] ?? '' }) : undefined}
      title={inlineAllowed && field.editable && !inlineExcluded.includes(field.type) ? t('f1DoubleClickToEdit') : undefined}>
      {value}</span>;
  // Aggregate band (D-08): both totals sources aggregate over the whole
  // current view scope (verified against the API), never just the page.
  const aggregateGroups: { key: string; name: string; parts: string[] }[] = [];
  if (selectedView?.list && viewTotals) {
    for (const summary of viewTotals.summaries) {
      const field = app.fields.find(({ fieldId }) => fieldId === summary.fieldId);
      const group = aggregateGroups.find(({ key }) => key === summary.fieldId);
      const part = t(summary.method) + ' ' + formatAggregateValue(field, summary.value);
      if (group) group.parts.push(part);
      else aggregateGroups.push({ key: summary.fieldId, name: field?.name ?? summary.fieldId, parts: [part] });
    }
  } else if (!selectedView?.list) {
    for (const entry of summary) {
      const field = app.fields.find(({ fieldId }) => fieldId === entry.fieldId);
      if (!field) continue;
      aggregateGroups.push({ key: entry.fieldId, name: field.name, parts: [
        t('sum') + ' ' + formatAggregateValue(field, entry.sum),
        t('average') + ' ' + formatAggregateValue(field, entry.average),
      ] });
    }
  }
  const aggregateCount = selectedView?.list ? viewTotals?.count : total;
  const listMenuItems: ({ label: string; icon?: ReactNode; onClick?: () => void } | 'sep')[] = [];
  if (items.length > 0) listMenuItems.push({ label: t('f1PrintList'), icon: <IconPrinter size={17} />, onClick: () => setScreen('print-list') });
  if (app.can.export) listMenuItems.push({ label: t('rlExportPanel'), icon: <IconDownload size={17} />, onClick: () => setExportOpen((open) => !open) });
  if (listMenuItems.length > 0) listMenuItems.push('sep');
  if (app.can.edit && !app.archivedAt && items.length > 0) listMenuItems.push({ label: t('f1BulkEdit'), icon: <IconPencil size={17} />, onClick: () => setBulkEdit((open) => !open) });
  if (app.can.delete && app.bulkDeleteEnabled && !app.archivedAt && selectedIds.size > 0) {
    listMenuItems.push({ label: t('f1BulkDelete'), onClick: () => void bulkDeleteSelected() });
  }
  if (app.can.edit && !app.archivedAt && items.length > 0 && app.workflowStates.length > 0) {
    listMenuItems.push({ label: t('f1BulkProcess'), onClick: () => setWorkflowBatch((open) => !open) });
  }
  listMenuItems.push({ label: t('f1TabCharts'), icon: <IconChart size={17} />, onClick: () => setChartsOpen((open) => !open) });
  listMenuItems.push('sep');
  listMenuItems.push({ label: t('b3bToolsButton'), onClick: () => setScreen('ai') });
  if (onFullTextSearch) listMenuItems.push({ label: t('f1SearchWithinApp'), icon: <IconSearch size={17} />, onClick: onFullTextSearch });
  if (app.workflowStates.length > 0) {
    listMenuItems.push('sep');
    listMenuItems.push({ label: t('f1MyTasks'), onClick: () => setScreen('tasks') });
    if (app.can.manage) listMenuItems.push({ label: t('f1UnassignedRecords'), onClick: () => setScreen('unassigned') });
  }
  if (app.can.manage && (!narrow || session.profile.isAdmin)) {
    listMenuItems.push('sep');
    listMenuItems.push({ label: t('f1Settings'), icon: <IconSettings size={17} />, onClick: () => setScreen('settings') });
  }
  if (session.profile.canManageRecycleBin && app.can.delete) {
    listMenuItems.push({ label: t('f1Trash'), icon: <IconTrash size={17} />, onClick: () => setScreen('recycle') });
  }
  if (narrow) {
    // Mirror the desktop tabs: the all-records pseudo entry (when the app
    // has no explicit default view) plus every saved view.
    const viewEntries = [...(!app.defaultId ? [{ id: '', label: t('viewAllRecords') }] : []),
      ...app.views.map((entry) => ({ id: entry.id, label: entry.name }))];
    if (viewEntries.length > 1) {
      listMenuItems.push('sep');
      for (const entry of viewEntries) {
        listMenuItems.push({ label: (entry.id === (view ?? app.defaultId ?? '') ? '✓ ' : '') + entry.label, onClick: () => setView(entry.id || undefined) });
      }
    }
  }
  const renderListMenu = () => (
    <div className="sb-listmenu-wrap" ref={listMenuRef}>
      <Button variant="secondary" aria-haspopup="menu" aria-expanded={listMenuOpen}
        onClick={() => setListMenuOpen((open) => !open)}>
        <IconEllipsisVertical size={16} />{t('rlOther')}
      </Button>
      {listMenuOpen && <div className="sb-listmenu" onClick={() => setListMenuOpen(false)}>
        <MenuList items={listMenuItems} />
      </div>}
    </div>
  );

  // B5 (R3 §2.6): detail header derivations — workflow status chip,
  // the ︙ action menu (印刷／複製／削除) and the context tab set
  // (コメント／活動履歴／変更履歴). Tabs without a backing capability
  // are omitted rather than shown empty.
  const detailState = form ? app.workflowStates.find(({ code }) => code === form.record.status) : undefined;
  const detailMenuItems: ({ label: string; icon?: ReactNode; danger?: boolean; onClick?: () => void } | 'sep')[] = form ? [
    { label: t('f1Print'), icon: <IconPrinter size={16} />, onClick: () => { setDetailMenuAnchor(undefined); setScreen('print-record'); } },
    ...(canCreate ? [{ label: t('f1ReuseRecord'), onClick: () => { setDetailMenuAnchor(undefined); reuseAsNew(); } }] : []),
    ...(!app.archivedAt && app.can.delete && form.can.delete ? ['sep' as const,
      { label: t('f1MoveToTrash'), icon: <IconTrash size={16} />, danger: true, onClick: () => { setDetailMenuAnchor(undefined); setConfirm(true); } }] : []),
  ] : [];
  const detailTabs = form ? [
    ...(app.commentsEnabled ? [{ id: 'comments', label: t('d5Comments') }] : []),
    ...(app.workflowStates.length > 0 ? [{ id: 'activity', label: t('d5Activity') }] : []),
    { id: 'history', label: t('d5History') },
  ] : [];
  const activeDetailTab = detailTabs.some(({ id }) => id === detailTab) ? detailTab! : detailTabs[0]?.id;

  return <div className="stack">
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
    {(screen === 'new' || screen === 'edit') && selectors.error && <p role="alert">{t('f1DirectoryLoadError')} {selectors.error}</p>}
    <div className="stack" data-customization-app={app.id}>
    {screen === 'notifications' && <NotificationCenter session={session} appId={appId}
      onOpen={(_, recordId) => void open(recordId)} onRead={refreshUnread} />}
    {(screen === 'tasks' || screen === 'unassigned') && <Tasks token={token} appId={app.id} unassigned={screen === 'unassigned'}
      open={(_, recordId) => void open(recordId)} />}
    {screen === 'recycle' && <RecycleBin path={root} session={session} back={back} />}
    {screen === 'ai' && <AiToolsPanel session={session} app={app} />}
    {screen === 'settings' && app.can.manage && (!narrow || session.profile.isAdmin) &&
      <Settings app={app} session={session} narrow={narrow} onClose={back} reload={reload} initialTab={initialSettingsTab}
        onAddRecord={() => { setForm(undefined); setLocalPrefill(undefined); setScreen('new'); }} />}
    {(screen === 'new' || screen === 'edit') && selectors.error && <p role="alert">{t('f1OptionLoadError')}{selectors.error}</p>}
    {(screen === 'new' || screen === 'edit') && <RecordEditor key={form?.record.id ?? 'new'}
      session={session} app={app} directory={selectors.options}
      fields={screen === 'edit' ? (form!.editForm?.fields ?? form!.fields) : (app.formVariant?.fields ?? app.fields)}
      layout={screen === 'edit' ? (form!.editForm?.formLayout ?? form!.formLayout) : (app.formVariant?.formLayout ?? app.formLayout)}
      variant={screen === 'edit'
        ? (form!.editForm ? { name: form!.editForm.name, color: form!.editForm.color } : undefined)
        : (app.formVariant ? { name: app.formVariant.name, color: app.formVariant.color } : undefined)}
      desktopSupported={!narrow}
      record={screen === 'edit' ? form!.record : undefined}
      initialData={screen === 'new' ? (localPrefill ?? prefill) : undefined}
      narrow={narrow}
      leaveSignal={leaveSignal}
      onRegisterGuard={(guard) => { editorGuardRef.current = guard; }}
      onCancel={() => {
        if (screen === 'edit') setScreen('detail');
        else { guardBypassRef.current = true; back(); }
      }}
      onSaved={(saved) => { setFeedback(t('f1Saved')); void open(saved.id); }} />}
    {screen === 'detail' && form && <section className="panel stack sb-detail">
      <div className="sb-detail-head">
        <div className="sb-detail-title">
          <h1>{recordTitle(form.fields, form.record.data) ?? t('f1RecordNumber', { number: form.record.recordNo })}</h1>
          {detailState && <StatusChip tone="neutral">{detailState.name}</StatusChip>}
        </div>
        <div className="sb-detail-actions">
          {navIndex >= 0 && <span className="sb-detail-nav">
            <Button variant="secondary" disabled={!prevRecordId}
              onClick={() => { if (prevRecordId) void open(prevRecordId, 'detail', true); }}>
              <IconChevronLeft size={14} />{t('d5PrevRecord')}</Button>
            <Button variant="secondary" disabled={!nextRecordId && !canLoadNext}
              onClick={() => void goNextRecord()}>
              {t('d5NextRecord')}<IconChevronRight size={14} /></Button>
          </span>}
          {!narrow && !app.archivedAt && app.can.edit && form.can.edit && <Button
            onClick={() => { setFeedback(''); setScreen('edit'); }}>{t('f1Edit')}</Button>}
          {!narrow && <div className="sb-detail-menu-wrap" ref={detailMenuRef}>
            <IconButton label={t('d5OtherActions')} aria-haspopup="menu"
              aria-expanded={detailMenuAnchor === 'head'}
              onClick={() => setDetailMenuAnchor(detailMenuAnchor === 'head' ? undefined : 'head')}>
              <IconEllipsisVertical size={18} /></IconButton>
            {detailMenuAnchor === 'head' && <div className="sb-detail-menu"><MenuList items={detailMenuItems} /></div>}
          </div>}
        </div>
      </div>
      {form.record.migration && <p className="notice">{t('f1MigratedRecord')} {form.record.migration.sourceRecordNo ?? '—'} {t('f1OriginalAuthor')} {form.record.migration.sourceActorName ?? form.record.migration.sourceActorId ?? t('f1Unknown')}</p>}
      {!app.archivedAt && navigate && (app.actions?.length ?? 0) > 0 && <div className="inline" aria-label={t('f1RecordActions')}>
        {app.actions!.map((action) => <button key={action.id} type="button" onClick={() => {
          void api<{ targetAppId: string; data: RecordData }>(root + '/' + form.record.id + '/actions/' + action.id + '/prepare', token, json('POST'))
            .then((prepared) => navigate(prepared.targetAppId, prepared.data))
            .catch((error) => setError(message(error)));
        }}>{action.name}</button>)}
      </div>}
      {confirm && <section className="notice" aria-label={t('f1ConfirmRecordDeletion')}>
        <p>{t('f1ConfirmMoveRecord', { number: form.record.recordNo })}</p>
        <div className="inline"><button onClick={() => setConfirm(false)}>{t('f1Cancel')}</button>
          <button className="danger" onClick={() => { void api(root + '/' + form.record.id, token,
            json('DELETE', { revision: form.record.revision })).then(() => { back(); setFeedback(t('f1RecordMoved')); })
            .catch((error) => setError(message(error))); }}>{t('f1ConfirmMove')}</button></div>
      </section>}
      <RecordValues fields={form.fields} layout={form.formLayout} record={form.record} session={session} app={app} directory={selectors.options}
        onRefresh={!app.archivedAt && app.can.edit && form.can.edit ? (record) => void open(record.id, 'detail', true) : undefined} />
      <Tabs label={t('d5ContextTabs')} items={detailTabs} current={activeDetailTab ?? 'history'}
        onSelect={(id) => {
          setDetailTab(id);
          if (id === 'history' && !history) loadHistory();
        }} />
      {activeDetailTab === 'comments' && app.commentsEnabled && <Comments key={form.record.id} appId={app.id} recordId={form.record.id} session={session}
        archived={!!app.archivedAt} refresh={() => void open(form.record.id, 'detail', true)} />}
      {activeDetailTab === 'activity' && app.workflowStates.length > 0 && <WorkflowDetail key={form.record.id + ':' + form.record.revision}
        record={form.record} session={session} refresh={() => void open(form.record.id, 'detail', true)} />}
      {activeDetailTab === 'history' && <>
      <div className="inline">
        {app.can.export && <button onClick={() => void download(root + '/' + form.record.id + '/history/export', token, 'history.json')
          .catch((error) => setError(message(error)))}>{t('f1ExportHistory')}</button>}
        {session.profile.canReadArchivedFields && <>
          <button onClick={() => void api<Archive>(root + '/' + form.record.id + '/archived-fields', token)
            .then(setArchive).catch((error) => setError(message(error)))}>{t('f1ShowArchivedFields')}</button>
          {app.can.export && <button onClick={() => void download(root + '/' + form.record.id + '/history/export?includeArchived=true',
            token, 'history-with-archived-fields.json').catch((error) => setError(message(error)))}>{t('f1ExportHistoryArchived')}</button>}
        </>}
      </div>
      {!history && <Skeleton rows={3} />}
      {history && <section aria-label={t('f1RecordHistory')}><h2>{t('f1RecordHistory')}</h2>
        <div className="inline">
          <label>{t('f1HistoryEventType')}<select aria-label={t('f1HistoryEventType')} value={historyFilter.kind}
            onChange={(event) => applyHistoryFilter({ ...historyFilter, kind: event.target.value })}>
            <option value="">{t('f1All')}</option>
            {[...new Set(history.events.map(({ kind }) => kind))].map((kind) =>
              <option key={kind} value={kind}>{kind}</option>)}
          </select></label>
          <label>{t('f1Field')}<select aria-label={t('f1HistoryField')} value={historyFilter.fieldId}
            onChange={(event) => applyHistoryFilter({ ...historyFilter, fieldId: event.target.value })}>
            <option value="">{t('f1All')}</option>
            {[...new Map(Object.values(history.schemas).flat().map((field) => [field.fieldId, field])).values()]
              .map((field) => <option key={field.fieldId} value={field.fieldId}>{field.name}</option>)}
          </select></label>
        </div>
        {history.historyDisabled && <p role="note" className="notice">{t('f1HistoryOff')}</p>}
        <ol className="history">{history.events.map((event) =>
        <li key={event.eventId}><strong>{event.kind === 'WORKFLOW_REPAIR' ? t('f1WorkflowRepair') : event.kind}</strong>
          {event.kind === 'restored' && event.restoredFromRevision != null && <span>{t('f1RestoredFromRevision', { revision: event.restoredFromRevision })}</span>} · {event.actorLabel}
          {event.migration && <span>{t('f1MigratedByLine', { author: event.migration.sourceActorId ?? t('f1Unknown') })}</span>}
          {event.recorded === false && <span>{t('f1NotRecordedOff')}</span>}
          <time>{new Date(event.occurredAt).toLocaleString(undefined, { timeZone: session.profile.timeZone, hourCycle: memberHourCycle(session.profile.timeFormat) })}</time>
          {event.workflow && <div>{event.workflow.action ?? event.kind} · {event.workflow.from ?? '—'} → {event.workflow.to ?? '—'}
            {event.workflow.reason && ' · ' + event.workflow.reason}
            {event.workflow.assigneeIds.length > 0 && t('f1AssigneesCountLine', { count: event.workflow.assigneeIds.length })}</div>}
          {event.changes.map((change) => {
            const field = history.schemas[event.schemaVersion]?.find(({ fieldId }) => fieldId === change.fieldId);
            const format = (value: string | null) => value === null ? '—' : field ? displayValue(field, value, session.profile.timeZone, undefined, session.profile.timeFormat) : value;
            const child = field?.table?.fields.find(({ fieldId }) => fieldId === change.childFieldId);
            return <div key={[change.fieldId, change.rowId, change.childFieldId, change.rowChange].join('/')}>
              {field?.name ?? change.fieldId}{child && ' · ' + child.name}{change.rowId && t('f1RowNumberLabel', { row: change.rowId })}
              {change.rowChange && ' · ' + change.rowChange} · {format(change.oldValue)} → {format(change.newValue)}
            </div>;
          })}
          {!app.archivedAt && app.can.edit && form.can.edit && event.recordRevision !== undefined &&
            event.recorded !== false && event.recordRevision < form.record.revision && (restoreTarget === event.recordRevision
              ? <span className="inline"><span>{t('f1RestoreRevisionConfirmText', { revision: event.recordRevision })}</span><button type="button" onClick={() => {
                  void api(root + '/' + form.record.id + '/restore-revision', token, json('POST', {
                    revision: form.record.revision, targetRevision: event.recordRevision,
                  })).then(() => { setRestoreTarget(undefined); setFeedback(t('f1RecordRestored', { revision: event.recordRevision! })); void open(form.record.id); })
                    .catch((error) => setError(message(error)));
                }}>{t('f1ConfirmRestoreRecord')}</button>
                <button type="button" onClick={() => setRestoreTarget(undefined)}>{t('f1Cancel')}</button></span>
              : <button type="button" onClick={() => setRestoreTarget(event.recordRevision)}>{t('f1RestoreRecord')}</button>)}
        </li>)}</ol></section>}
      {archive && <section aria-label={t('f1ArchivedFields')}><h2>{t('f1ArchivedFields')}</h2>
        {Object.keys(archive.data).length ? <dl>{Object.entries(archive.data).map(([id, value]) => <div key={id}>
          <dt>{archive.definitions[id]?.name ?? id}</dt>
          <dd>{archive.definitions[id] ? displayValue(archive.definitions[id], value, session.profile.timeZone, undefined, session.profile.timeFormat) : value}</dd>
        </div>)}</dl> : <p>{t('f1NoArchivedValues')}</p>}
      </section>}
      </>}
      <RecordMailPanel session={session} appId={app.id} recordId={form.record.id}
        onOpenMail={onOpenMail} />
      {narrow && <div className="sb-detail-mobilebar">
        {!app.archivedAt && app.can.edit && form.can.edit && <Button
          onClick={() => { setFeedback(''); setScreen('edit'); }}>{t('f1Edit')}</Button>}
        <div className="sb-detail-menu-wrap" ref={detailBarMenuRef}>
          <IconButton label={t('d5OtherActions')} aria-haspopup="menu"
            aria-expanded={detailMenuAnchor === 'bar'}
            onClick={() => setDetailMenuAnchor(detailMenuAnchor === 'bar' ? undefined : 'bar')}>
            <IconEllipsisVertical size={20} /></IconButton>
          {detailMenuAnchor === 'bar' && <div className="sb-detail-menu sb-detail-menu-up"><MenuList items={detailMenuItems} /></div>}
        </div>
      </div>}
    </section>}
    {screen === 'print-record' && form && <RecordPrint app={app} session={session} record={form.record} fields={form.fields}
      layout={form.formLayout} directory={selectors.options} back={() => setScreen('detail')} />}
    {screen === 'print-list' && <ListPrint app={app} session={session} viewId={view ?? app.defaultId ?? undefined} category={category}
      search={search} directory={selectors.options} back={() => setScreen('list')} />}
    {screen === 'list' && <>
      <div className="sb-records-head heading">
        <AppIcon tone="neutral" size={36}>{app.name.slice(0, 1)}</AppIcon>
        <h1>{app.name}</h1>
        <div className="sb-records-actions">
          <IconButton label={t('rlAppNotificationSettings')} variant="plain" onClick={() => setScreen('notifications')}>
            <IconBell size={20} />
          </IconButton>
          {narrow && renderListMenu()}
          {canCreate && <Button onClick={() => { setForm(undefined); setLocalPrefill(undefined); setScreen('new'); setFeedback(''); }}>
            <IconPlus size={16} />{narrow ? t('rlAddShort') : t('f1AddRecord')}
          </Button>}
        </div>
        {app.description && <p className="muted sb-records-desc">{app.description}</p>}
      </div>
      {app.views.length > 0 && !narrow && <Tabs label={t('viewsTab')}
        items={[...(!app.defaultId ? [{ id: '', label: t('viewAllRecords') }] : []),
          ...app.views.map((entry) => ({ id: entry.id, label: entry.name }))]}
        current={view ?? app.defaultId ?? ''}
        onSelect={(id) => setView(id || undefined)} />}
      <div className="sb-records-toolbar">
        <span className="sb-records-count" role="status">{busy ? t('entryLoading') : total === undefined ? '' : total + ' ' + t('viewRecordsCount')}</span>
        {search && <FilterChip onRemove={() => setSearch(undefined)} removeLabel={t('rlClearSearch')}>
          {(app.fields.find(({ fieldId }) => fieldId === search.field)?.name ?? '') + '：' + search.query}
        </FilterChip>}
        {statusFilter && <FilterChip onRemove={() => setStatusFilter(undefined)} removeLabel={t('f1ClearFilter')}>
          {app.workflowStates.find(({ code }) => code === statusFilter)?.name ?? statusFilter}
        </FilterChip>}
        {overviewFilter && <FilterChip onRemove={() => setOverviewFilter(undefined)} removeLabel={t('f1ClearFilter')}>
          {app.workflowStates.find(({ code }) => code === overviewFilter)?.name ?? overviewFilter}
        </FilterChip>}
        {category && <FilterChip onRemove={() => setCategory(undefined)} removeLabel={t('f1ClearFilter')}>
          {categoryPath(app.categories, category).join(' / ')}
        </FilterChip>}
        {selectedIds.size > 0 && <span className="sb-caption">{t('rlSelectedCount', { count: selectedIds.size })}</span>}
        {app.categories?.enabled && app.categories.nodes.length > 0 && <label>{t('f1Category')}<select value={category ?? ''}
          onChange={(event) => setCategory(event.target.value || undefined)}>
          <option value="">{t('f1AllCategories')}</option>
          {app.categories.nodes.map((node) => <option key={node.id} value={node.id}>
            {categoryPath(app.categories, node.id).join(' / ') || node.name}</option>)}
        </select></label>}
        <span className="sb-records-right">
          {!narrow && !calendar && <span className="sb-seg" role="group" aria-label={t('rlDisplaySwitch')}>
            <button type="button" aria-pressed={effectiveMode === 'table'} onClick={() => setDisplayMode('table')}><IconList size={15} />{t('rlTableView')}</button>
            <button type="button" aria-pressed={effectiveMode === 'cards'} onClick={() => setDisplayMode('cards')}><IconGrid size={15} />{t('rlCardView')}</button>
          </span>}
          {!narrow && renderListMenu()}
        </span>
      </div>
      {searchable.length > 0 && <>
        <div className="sb-records-searchrow">
          <form className="sb-records-keyword" onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            const query = String(data.get('keyword') ?? '').trim();
            if (query && quickField) setSearch({ field: quickField.fieldId, query, mode: 'exact' });
          }}>
            <TextInput name="keyword" type="search" placeholder={t('rlKeywordPlaceholder')} aria-label={t('rlKeywordSearchLabel')} />
            <Button variant="secondary" type="submit">{t('f1Search')}</Button>
          </form>
          <Button variant="text" aria-expanded={detailSearchOpen} onClick={() => setDetailSearchOpen((open) => !open)}>
            {t('rlDetailSearch')}<IconChevronDown size={14} style={detailSearchOpen ? { transform: 'rotate(180deg)' } : undefined} />
          </Button>
        </div>
        {detailSearchOpen && currentSearchField && <div className="sb-records-detailsearch">
          <form className="sb-records-dsrow" onSubmit={(event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            setSearch({ field: currentSearchField.fieldId, query: String(form.get('query')), mode: String(form.get('mode')) });
          }}>
            <label>{t('f1SearchField')}<Select value={currentSearchField.fieldId} onChange={(event) => setSearchField(event.target.value)}>
              {searchable.map((field) => <option key={field.fieldId} value={field.fieldId}>{field.name}</option>)}</Select></label>
            <label>{t('rlSearchMethod')}<Select name="mode" key={currentSearchField.fieldId}>
              <option value="exact">{t('f1ExactMatch')}</option>{currentSearchField.type === 'phone' && <option value="tail">{t('f1PhoneSuffix')}</option>}
              {currentSearchField.searchMode === 'customer-id' && <option value="prefix">{t('f1PrefixMatch')}</option>}</Select></label>
            <label>{t('f1SearchValue')}<TextInput name="query" type="search" required /></label>
            <Button type="submit">{t('f1Search')}</Button>
          </form>
          <p className="sb-field-help" style={{ margin: 0 }}>{t('rlDetailSearchHelp')}</p>
        </div>}
      </>}
      {bulkEdit && app.can.edit && <BulkEdit app={app} directory={selectors.options} path={root} rows={bulkRows} session={session} done={() => load()}
        close={() => setBulkEdit(false)} />}
      {workflowBatch && app.can.edit && <WorkflowBatch app={app} rows={bulkRows} session={session} close={() => setWorkflowBatch(false)} />}
      {chartsOpen && <ChartsPanel app={app} token={token} viewId={view ?? app.defaultId ?? undefined}
        timeZone={session.profile.timeZone} timeFormat={session.profile.timeFormat} directory={selectors.options} close={() => setChartsOpen(false)} />}
      {exportOpen && app.can.export && <div className="sb-records-detailsearch">
        <div className="sb-records-dsrow"><strong>{t('rlExportPanel')}</strong>
          <span style={{ marginLeft: 'auto' }}><IconButton label={t('f1Cancel')} variant="plain" onClick={() => setExportOpen(false)}><IconClose size={16} /></IconButton></span></div>
        <CsvExport path={base + '/csv/export'} token={token} onError={setError}
          filters={{ ...(view && { view }), ...(search && { field: search.field, query: search.query, mode: search.mode }) }}
          csvLabel={search ? t('f1ExportResults') : t('f1ExportCsv')} zipLabel={t('f1ExportCsvAttachments')} />
      </div>}
      {app.archivedAt && <p className="notice">{t('f1ArchivedApp')}</p>}
      {aggregateGroups.length > 0 && <div className="sb-records-agg"
        title={aggregateCount !== undefined ? t('rlAggregateScope', { count: aggregateCount }) : undefined}>
        {aggregateGroups.map((group) => <span key={group.key}><strong>{group.name}</strong> {group.parts.join('　')}</span>)}
        {aggregateCount !== undefined && <span className="sb-records-agg-note">{t('rlAggregateScope', { count: aggregateCount })}</span>}
      </div>}
      {app.workflowStates.length > 0 && <div className="inline workflow-status-filter" role="group" aria-label={t('f1WorkflowStatusFilter')}>
        <span>{t('viewWorkflow')}</span>
        {app.workflowStates.map(({ code, name }) => <button type="button" key={code}
          aria-pressed={statusFilter === code} className={statusFilter === code ? 'primary' : undefined}
          onClick={() => {
            setOverviewFilter(undefined);
            if (statusFilter === code) { setStatusFilter(undefined); return; }
            // B2-F X-W9: choosing a status releases the existing list filters.
            setSearch(undefined);
            setCategory(undefined);
            setView(undefined);
            setStatusFilter(code);
          }}>{name}</button>)}
      </div>}
      <WorkflowOverviewPanel base={base} token={token} refresh={overviewRefresh}
        statusFilter={overviewFilter} setStatusFilter={setOverviewFilter} />
      {calendar ? <section aria-label={t('legacyViewCalendar')} className="stack">
        <div className="inline spread">
          <button type="button" onClick={() => setCalendarMonth(calendarMonth - 1)}>{t('f1PreviousMonth')}</button>
          <strong>{calendarYear} / {calendarMonthIndex + 1}</strong>
          <button type="button" onClick={() => setCalendarMonth(calendarMonth + 1)}>{t('f1NextMonth')}</button>
        </div>
        <div className="calendar-grid">
          {(['f1CalMon', 'f1CalTue', 'f1CalWed', 'f1CalThu', 'f1CalFri', 'f1CalSat', 'f1CalSun'] as const).map((day) => <div key={day} className="calendar-head">{t(day)}</div>)}
          {Array.from({ length: calendarOffset }, (_, index) => <div key={'blank-' + index} className="calendar-cell muted" />)}
          {Array.from({ length: calendarDays }, (_, index) => index + 1).map((day) => <div key={day} className="calendar-cell">
            <button type="button" className="calendar-day" disabled={!canCreate} onClick={() => createOnDay(day)}>{day}</button>
            {(calendarByDay.get(day) ?? []).map((record) => <button type="button" key={record.id} className="calendar-entry"
              onClick={() => { setFeedback(''); openListed(record.id); }}>
              {calendarTitleField && record.data[calendarTitleField.fieldId]
                ? displayValue(calendarTitleField, record.data[calendarTitleField.fieldId], session.profile.timeZone, selectors.options, session.profile.timeFormat)
                : t('f1RecordNumber', { number: record.recordNo })}
            </button>)}
          </div>)}
        </div>
        {calendarTruncated && <p className="muted">{t('f1CalendarLimit')}</p>}
      </section> : items.length > 0 ? (
        narrow && !selectedView?.list ? <RecordSummaryCards
          app={app} session={session} view={selectedView} items={items} directory={selectors.options}
          onOpen={(record) => { setFeedback(''); openListed(record.id); }} />
        : !narrow && effectiveMode === 'table' ? <RecordTable
          app={app} session={session} view={selectedView} items={items} directory={selectors.options}
          onOpen={(record) => { setFeedback(''); openListed(record.id); }}
          renderValue={inlineRenderValue}
          selection={app.can.edit && !app.archivedAt ? {
            selected: selectedIds,
            onToggle: toggleSelected,
            onToggleAll: (next) => setSelectedIds(next ? new Set(items.map((item) => item.id)) : new Set()),
          } : undefined} />
        : <RecordList
          app={app} session={session} view={selectedView} items={items} directory={selectors.options}
          onOpen={(record) => { setFeedback(''); openListed(record.id); }}
          renderValue={inlineRenderValue} />
      ) : !busy && <EmptyState
          kind={search || statusFilter || overviewFilter || category ? 'no-results' : 'not-created'}
          title={search ? t('rlNoMatching', { query: search.query })
            : (statusFilter || overviewFilter || category) ? t('viewEmpty')
            : t('rlNoRecords')}
          action={search ? { label: t('rlClearSearch'), onClick: () => setSearch(undefined) }
            : (statusFilter || overviewFilter || category) ? { label: t('f1ClearFilter'), onClick: () => { setStatusFilter(undefined); setOverviewFilter(undefined); setCategory(undefined); } }
            : canCreate ? { label: t('f1AddRecord'), onClick: () => { setForm(undefined); setLocalPrefill(undefined); setScreen('new'); } }
            : undefined} />}
      {!calendar && items.length > 0 && <div className="sb-records-pager">
        <span className="sb-records-pager-range">{total !== undefined
          ? t('rlPagerRange', { from: 1, to: items.length, total })
          : items.length + ' ' + t('viewRecordsCount')}</span>
        {search && <Button variant="text" onClick={() => setSearch(undefined)}>{t('rlClearSearch')}</Button>}
        {cursor && <span className="sb-records-pager-next"><Button variant="secondary" disabled={busy}
          onClick={() => void load(cursor)}>{t('rlNext')}<IconChevronRight size={14} /></Button></span>}
      </div>}
    </>}
    </div>
  </div>;
}

function GuestAccept({ tokenValue, onDone, onSession }: {
  tokenValue: string; onDone: () => void; onSession: (accessToken: string) => void;
}) {
  const { t } = useLanguage();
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
      <h1>{t('f1GuestInvite')}</h1>
      <p>{t('f1GuestInviteHelp')}</p>
      <label>{t('f1DisplayName')} <input name="displayName" maxLength={120} autoComplete="name" /></label>
      <label>{t('f1Password')} <input name="password" type="password" required autoComplete="new-password" /></label>
      {error && <p className="error" role="alert">{error}</p>}
      <button type="submit" className="primary" disabled={busy}>{t('f1AcceptInvite')}</button>
    </form>
  </main>;
}

function Root() {
  const { t } = useLanguage();
  const [inviteToken] = useState(() => new URLSearchParams(location.hash.replace(/^#/, '')).get('guest-accept'));
  const [inviteDone, setInviteDone] = useState(false);
  // Batch2-A W3: the ACS redirects here with #saml-handoff=<tenant>.<code>
  // (or #saml-error=...). Fragments never reach any server.
  const [samlHandoff, setSamlHandoff] = useState(() => {
    const match = /^#saml-handoff=([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(location.hash);
    return match ? { tenantId: match[1], code: match[2] } : undefined;
  });
  const [samlFailed] = useState(() => location.hash.startsWith('#saml-error='));
  // B2-G X-W6: Web Push click deep link (/#notice=<notificationId>)
  // lands on the notification center once a session exists.
  const [noticeLink] = useState(() => new URLSearchParams(location.hash.replace(/^#/, '')).get('notice'));
  // CORE-B8 (U-02 / P-04): the password-reset mail link lands here
  // (/#reset-password=<sbr1_ token>); the confirm surface renders
  // before any session exists and the fragment is stripped on mount.
  const [resetToken, setResetToken] = useState(() => new URLSearchParams(location.hash.replace(/^#/, '')).get('reset-password'));
  const [session, setSession] = useState<Session>();
  const [sample, setSample] = useState<SampleInfo>();
  // B2: unauthenticated surface state — the landing is the front door
  // whenever the public sample site is enabled; the login carries its
  // entry context as a variant (formal / demo) for the environment
  // badge and purpose line (Contract C C-P02).
  const [authView, setAuthView] = useState<'landing' | 'login' | 'help' | 'reset'>('landing');
  const [loginVariant, setLoginVariant] = useState<'formal' | 'demo'>('formal');
  const [notificationOpen, setNotificationOpen] = useState(false);
  const [current, setCurrent] = useState<{ appId: string; recordId?: string; prefill?: RecordData; settingsTab?: 'Notifications' | 'Automation' | 'Form' }>();
  const [spaceId, setSpaceId] = useState<string>();
  const [security, setSecurity] = useState(false);
  const [directory, setDirectory] = useState(false);
  const [oauthSearch] = useState(() => location.pathname === '/oauth/authorize' ? location.search : '');
  // J2: the anonymous public form page lives outside the signed-in
  // shell (and outside the login flow) at /public/forms/:token.
  const [publicFormToken] = useState(() => /^\/public\/forms\/([^/]+)$/.exec(location.pathname)?.[1]);
  // B0 (UI redesign): the design-system sample pages live outside the
  // signed-in shell at #/design-system (tokens / components / shell /
  // landing samples), mirroring the public-form route pattern.
  const [designSystem] = useState(() => location.hash.startsWith('#/design-system'));
  const [portalAdmin, setPortalAdmin] = useState(false);
  const [notifyAdmin, setNotifyAdmin] = useState(false);
  const [globalSearch, setGlobalSearch] = useState<{ q: string; appId?: string }>();
  const [peopleOpen, setPeopleOpen] = useState(false);
  const [peopleTarget, setPeopleTarget] = useState<PeopleTarget>();
  const [peopleUsable, setPeopleUsable] = useState(false);
  const [mailOpen, setMailOpen] = useState(false);
  const [mailTarget, setMailTarget] = useState<MailTarget>();
  const [mailUsable, setMailUsable] = useState(false);
  const [conditionSearch, setConditionSearch] = useState(false);
  const [importsOpen, setImportsOpen] = useState(false);
  const [notice, setNotice] = useState(() => samlFailed ? t('w3SsoFailed') : '');
  const narrow = useNarrow();
  // B1: record-surface trail for the shell breadcrumb, plus the
  // recent-apps trail the sidebar reads (client-side state only).
  const [recordTrail, setRecordTrail] = useState<{ appName?: string; tail?: string }>();
  const recordsBackRef = useRef<(() => void) | undefined>(undefined);
  const handleTrail = useCallback((trail: { appName?: string; tail?: string } | undefined, backFn?: () => void) => {
    recordsBackRef.current = backFn;
    setRecordTrail((prev) => (prev?.appName === trail?.appName && prev?.tail === trail?.tail ? prev : trail));
  }, []);
  useEffect(() => {
    if (!current) { setRecordTrail(undefined); recordsBackRef.current = undefined; }
  }, [current]);
  useEffect(() => {
    if (session && current?.appId) recordRecentApp(session, current.appId);
  }, [session, current?.appId]);
  useEffect(() => {
    if (samlHandoff || samlFailed || resetToken) history.replaceState(null, '', location.pathname + location.search);
  }, []);
  useEffect(() => {
    if (noticeLink) history.replaceState(null, '', location.pathname + location.search);
  }, []);
  const noticeLinkHandled = useRef(false);
  useEffect(() => {
    if (!session || !noticeLink || noticeLinkHandled.current) return;
    noticeLinkHandled.current = true;
    setNotificationOpen(true);
    // CORE-B8 (W6 real-device notes, 2026-12-13): the push tap used to
    // open the center without ever marking the tapped notification
    // read (note 2: notifications.read_at stayed null) and without
    // locating it in the list (note 1: the tapped item was not
    // surfaced). The tap IS the read event: mark it read here (best
    // effort -- a failure leaves the row unread, never blocks the
    // landing) and hand the id to the center as its focus target.
    void api(`/notifications/${noticeLink}/read`, session.token, json('POST')).catch(() => undefined);
  }, [session, noticeLink]);
  const openNotificationCenter = useCallback(() => setNotificationOpen(true), []);
  // Batch 4: the People entry point exists only while the tenant's
  // xc-people-messages gate leaves the feature usable; when the gate
  // is switched off the button disappears and an open People surface
  // closes (the data itself is retained on the API side).
  useEffect(() => {
    if (!session) { setPeopleUsable(false); return; }
    void api<{ features: { id: string; usable: boolean }[] }>('/tenant/feature-gates/availability', session.token)
      .then((result) => {
        const usable = result.features.some((feature) => feature.id === 'xc-people-messages' && feature.usable);
        setPeopleUsable(usable);
        if (!usable) setPeopleOpen(false);
        const mail = result.features.some((feature) => feature.id === 'j4-mail-sharing' && feature.usable);
        setMailUsable(mail);
        if (!mail) setMailOpen(false);
      })
      .catch(() => { setPeopleUsable(false); setMailUsable(false); });
  }, [session]);
  const unread = useUnread(session?.token);
  useDesktopNotifications(session?.token, openNotificationCenter);
  useEffect(() => {
    if (!session) void sampleInfo().then(setSample).catch(() => undefined);
  }, [session]);
  async function logout() {
    if (!session) return;
    session.draftAllowed.current = false;
    const { tenantId, userId, authMethod } = session.profile;
    setSession(undefined); setNotificationOpen(false); setCurrent(undefined); setSpaceId(undefined); setSecurity(false); setDirectory(false); setPortalAdmin(false); setNotifyAdmin(false); setGlobalSearch(undefined);
    await removeDrafts((draft) => draft.scope[0] === tenantId && draft.scope[1] === userId).catch(() => undefined);
    // Batch2-A W3: local sign-out only (no SAML SLO), then the tenant's
    // configured post-logout destination via the controlled redirect.
    if (authMethod === 'saml') location.assign('/api/auth/saml/' + tenantId + '/logout');
  }
  if (publicFormToken) return <PublicFormPage token={decodeURIComponent(publicFormToken)} />;
  if (designSystem) return <DesignSystemShowcase />;
  if (samlHandoff && !session) {
    return <Suspense fallback={<AppLoading />}>
      <SamlHandoff tenantId={samlHandoff.tenantId} code={samlHandoff.code}
        onSession={async (accessToken) => {
          const profile = await api<Profile>('/auth/profile', accessToken);
          setSamlHandoff(undefined);
          setSession({ token: accessToken, profile, draftAllowed: { current: true } });
        }}
        onFailed={(reason) => { setSamlHandoff(undefined); setNotice(reason === null ? '' : reason || t('w3SsoFailed')); }} />
    </Suspense>;
  }
  if (inviteToken && !inviteDone) {
    return <GuestAccept tokenValue={inviteToken} onDone={() => {
      history.replaceState(null, '', location.pathname);
      setInviteDone(true);
      setNotice(t('f1InviteAccepted'));
    }} onSession={(accessToken) => {
      history.replaceState(null, '', location.pathname);
      setInviteDone(true);
      void api<Profile>('/auth/profile', accessToken).then((profile) => {
        setSession({ token: accessToken, profile, draftAllowed: { current: true } });
      }).catch(() => setNotice(t('f1InviteAccepted')));
    }} />;
  }
  // B1: shell navigation state. The surface mirrors the render
  // precedence below exactly, so the shell's current-nav marker and
  // breadcrumb always describe the page actually on screen.
  const surface: ShellSurface = conditionSearch ? 'conditionSearch'
    : globalSearch ? 'search'
    : notifyAdmin ? 'notifyAdmin'
    : portalAdmin ? 'portalAdmin'
    : mailOpen ? 'mail'
    : peopleOpen ? 'people'
    : notificationOpen ? 'notifications'
    : oauthSearch ? 'oauth'
    : directory ? 'directory'
    : security ? 'security'
    : spaceId ? 'space'
    : current ? 'app'
    : 'home';
  const closeOverlays = () => {
    setNotificationOpen(false); setPeopleOpen(false); setMailOpen(false);
    setSecurity(false); setDirectory(false); setPortalAdmin(false); setNotifyAdmin(false);
    setGlobalSearch(undefined); setConditionSearch(false);
  };
  const goHome = () => {
    closeOverlays();
    setCurrent(undefined); setSpaceId(undefined);
    setPeopleTarget(undefined); setMailTarget(undefined);
  };
  return session ? <>
    <AppShell session={session} surface={surface} recordTrail={recordTrail}
      onBackToList={() => recordsBackRef.current?.()}
      unreadCount={Number.parseInt(unread.count, 10) || 0}
      peopleUsable={peopleUsable} mailUsable={mailUsable}
      currentSpaceId={spaceId} currentAppId={current?.appId}
      banner={session.profile.sampleGuest ? <SampleBanner /> : undefined}
      onHome={goHome}
      onOpenNotifications={() => { closeOverlays(); setNotificationOpen(true); }}
      onOpenPeople={() => { closeOverlays(); setPeopleOpen(true); setPeopleTarget(undefined); }}
      onOpenMail={() => { closeOverlays(); setMailOpen(true); setMailTarget(undefined); }}
      onOpenDirectory={() => { setDirectory(true); setSecurity(false); setNotificationOpen(false); setPortalAdmin(false); setNotifyAdmin(false); }}
      onOpenSecurity={() => { setSecurity(true); setDirectory(false); setNotificationOpen(false); setPortalAdmin(false); setNotifyAdmin(false); }}
      onOpenPortalAdmin={() => { setPortalAdmin(true); setDirectory(false); setSecurity(false); setNotificationOpen(false); setNotifyAdmin(false); }}
      onOpenNotifyAdmin={() => { setNotifyAdmin(true); setPortalAdmin(false); setDirectory(false); setSecurity(false); setNotificationOpen(false); }}
      onSearch={(value) => {
        setGlobalSearch({ q: value }); setNotificationOpen(false); setSecurity(false); setDirectory(false);
        setPortalAdmin(false); setConditionSearch(false); setPeopleOpen(false); setMailOpen(false); setNotifyAdmin(false);
      }}
      onOpenConditionSearch={() => {
        setConditionSearch(true); setGlobalSearch(undefined); setNotificationOpen(false); setSecurity(false);
        setDirectory(false); setPortalAdmin(false); setNotifyAdmin(false); setPeopleOpen(false); setMailOpen(false);
      }}
      onOpenSpace={(id) => { closeOverlays(); setCurrent(undefined); setSpaceId(id); }}
      onOpenApp={(appId) => { closeOverlays(); setSpaceId(undefined); setCurrent({ appId }); }}
      onLogout={() => { setNotice(''); void logout(); }}>
      {conditionSearch ? <ConditionSearchPage session={session}
        back={() => setConditionSearch(false)}
        onOpen={(appId, recordId) => { setConditionSearch(false); setSpaceId(undefined); setCurrent({ appId, recordId }); }} />
      : globalSearch ? <GlobalSearchPage session={session} initial={globalSearch}
        back={() => setGlobalSearch(undefined)}
        onOpen={(appId, recordId) => { setGlobalSearch(undefined); setSpaceId(undefined); setCurrent({ appId, recordId }); }} />
      : notifyAdmin ? <NotificationAdmin session={session} back={() => setNotifyAdmin(false)}
        onJump={(appId, tab) => { setNotifyAdmin(false); setCurrent({ appId, settingsTab: tab }); }} />
      : portalAdmin ? <PortalManager session={session} back={() => setPortalAdmin(false)} />
        : mailOpen ? <MailPage session={session} initialTarget={mailTarget} back={() => setMailOpen(false)} />
        : peopleOpen ? <PeoplePage session={session} initialTarget={peopleTarget} back={() => setPeopleOpen(false)} />
        : notificationOpen ? <NotificationCenter session={session} focusId={noticeLink ?? undefined} onRead={unread.reload} onOpenMail={(target) => {
        setMailTarget(target);
        setMailOpen(true);
        setNotificationOpen(false);
      }} onOpenPeople={(target) => {
        setPeopleTarget(target);
        setPeopleOpen(true);
        setNotificationOpen(false);
      }} onOpen={(appId, recordId) => {
        setCurrent({ appId, recordId });
        setSpaceId(undefined);
        setNotificationOpen(false);
      }} /> : oauthSearch ? <OAuthConsent token={session.token} search={oauthSearch} /> : directory ? <Directory session={session} back={() => setDirectory(false)} /> : security ? <AccountSecurity token={session.token} close={() => setSecurity(false)} signInAgain={() => {
        setNotice(t('f1SecurityChanged'));
        void logout();
      }} /> : spaceId ? <SpacePage session={session} spaceId={spaceId} back={() => setSpaceId(undefined)}
          openApp={(appId) => { setSpaceId(undefined); setCurrent({ appId }); }}
          openAppDesigner={(appId) => { setSpaceId(undefined); setCurrent({ appId, settingsTab: 'Form' }); }} />
        : current ? <Records key={current.appId + (current.recordId ?? '') + (current.settingsTab ?? '')} appId={current.appId} initialRecord={current.recordId} initialSettingsTab={current.settingsTab} refreshUnread={unread.reload} session={session} narrow={narrow} leave={() => setCurrent(undefined)}
          onTrail={handleTrail}
          prefill={current.prefill} navigate={(appId, prefill) => setCurrent({ appId, prefill })}
          onOpenMail={(target) => { setMailTarget(target); setMailOpen(true); setCurrent(undefined); }}
          onFullTextSearch={() => setGlobalSearch({ q: '', appId: current.appId })} />
        : <div className="stack">
            <PortalHome session={session} navigate={(appId, recordId, settingsTab) => setCurrent({ appId, recordId, settingsTab })}
              openSpace={setSpaceId} onOpenNotifications={() => setNotificationOpen(true)} />
            {session.profile.isAdmin && <DeletedSpaces session={session} />}
            {session.profile.canManageRecycleBin && <DeletedApps session={session} />}
            {session.profile.isAdmin && <section className="stack">
              <button type="button" aria-expanded={importsOpen} onClick={() => setImportsOpen(!importsOpen)}>{t('f1ImportPackage')}</button>
              {importsOpen && <ImportWizard session={session} />}
            </section>}
          </div>}
    </AppShell>
  </> : sample?.enabled && authView === 'landing'
    ? <Landing info={sample} notice={notice}
      onLogin={() => { setLoginVariant('formal'); setAuthView('login'); }}
      onDemoAdmin={() => { setLoginVariant('demo'); setAuthView('login'); }}
      onSession={(value) => { setSession(value); setNotice(''); }} />
    : resetToken && !session
      ? <PasswordResetConfirm token={resetToken}
        onDone={() => { setResetToken(null); setNotice(t('prDone')); setAuthView('login'); }}
        onBack={() => { setResetToken(null); setAuthView('login'); }} />
    : authView === 'help'
      ? <LoginHelp onBack={() => setAuthView('login')} />
      : authView === 'reset'
        ? <PasswordResetRequest onBack={() => setAuthView('login')} />
        : <Login notice={notice} variant={loginVariant}
          onBack={sample?.enabled ? () => setAuthView('landing') : undefined}
          onHelp={() => setAuthView('help')}
          onForgot={() => setAuthView('reset')}
          onLogin={(value) => { setSession(value); setNotice(''); }} />;
}

createRoot(document.getElementById('root')!).render(
  <LanguageProvider>
    <PageLoadBoundary>
      <Suspense fallback={<AppLoading />}><Root /></Suspense>
    </PageLoadBoundary>
  </LanguageProvider>,
);
