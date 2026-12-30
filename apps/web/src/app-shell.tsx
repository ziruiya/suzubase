/* App shell (UI redesign B1) — the single global frame for every
   work-layer page, per R3 §1.2 (desktop) / §1.3 (mobile) and Contract C
   §4.4 metrics. Replaces the legacy per-page header: one top bar
   (logo / tenant / global search / bell / account menu), one sidebar
   (primary nav, spaces, recent apps), one breadcrumb row, and on
   mobile a two-piece top bar plus the four-tab bottom bar with the
   spaces drawer and the full-screen menu drawer.

   Preservation notes (R3 §3.8 / §6 invariant 1): every entry the old
   header carried stays reachable — People (メンバー) and Mail (メール
   共有) as sidebar items, the admin surfaces (directory / portal /
   notification settings) inside the account menu's admin group,
   language switching inside the account menu, and 詳細検索 (the
   standalone condition search, R3 §2.7) inside the search expansion
   panel until B4 lands it inside app lists. Space creation posts to
   the same POST /spaces contract the portal widget uses; the entry is
   shown only to non-guest principals, matching the server rule.
   Tenant branding keeps B2-C X-S4 semantics: an uploaded tenant logo
   replaces the wordmark on this surface, otherwise the product
   wordmark shows. */
import {
  useEffect, useMemo, useRef, useState,
  type FormEvent, type ReactNode,
} from 'react';
import './design-system/tokens.css';
import './design-system/design-system.css';
import { api, json, message, type AppSummary, type Session } from './api';
import { LanguageSwitcher, useLanguage } from './i18n';
import { usePublicBranding } from './branding';
import {
  Avatar, Breadcrumb, Button, Field, IconButton, Modal, Select, SuzuWordmark, TextInput,
  IconBell, IconChevronLeft, IconChevronRight, IconClose, IconGrid, IconHome, IconLogout,
  IconMail, IconMenu, IconPanels, IconPlus, IconSearch, IconSettings, IconUsers,
} from './design-system';
import type { SpaceSummary } from './spaces';

type ShellApp = AppSummary & { spaceId?: string | null; isFavorite?: boolean };

export type ShellSurface =
  | 'home' | 'notifications' | 'people' | 'mail' | 'directory' | 'security'
  | 'portalAdmin' | 'notifyAdmin' | 'search' | 'conditionSearch' | 'oauth'
  | 'space' | 'app' | 'other';

export interface ShellCrumb { label: string; onClick?: () => void }

/* ---------- Recent apps / searches (client-side navigation state only;
   app ids and query strings, never credentials or business data —
   R3 §1.5). ---------- */
const recentAppsKey = (tenantId: string, userId: string) => `suzubase.recentApps.${tenantId}.${userId}`;
const recentSearchesKey = (tenantId: string, userId: string) => `suzubase.recentSearches.${tenantId}.${userId}`;

function readList(key: string): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  } catch { return []; }
}
function pushList(key: string, value: string, limit: number) {
  try {
    localStorage.setItem(key, JSON.stringify([value, ...readList(key).filter((item) => item !== value)].slice(0, limit)));
  } catch { /* Storage may be unavailable. */ }
}
export function recordRecentApp(session: Session, appId: string) {
  pushList(recentAppsKey(session.profile.tenantId, session.profile.userId), appId, 8);
}
export function readRecentSearches(session: Session): string[] {
  return readList(recentSearchesKey(session.profile.tenantId, session.profile.userId));
}

export function AppShell(props: {
  session: Session;
  surface: ShellSurface;
  /* Records reports its app name and sub-screen tail (レコード / 編集 /
     設定 …) so the shell breadcrumb can render the full path
     ホーム ＞ スペース名 ＞ アプリ名 ＞ tail (R3 §1.5). */
  recordTrail?: { appName?: string; tail?: string };
  onBackToList?: () => void;
  unreadCount: number;
  peopleUsable: boolean;
  mailUsable: boolean;
  currentSpaceId?: string;
  currentAppId?: string;
  banner?: ReactNode;
  onHome: () => void;
  onOpenNotifications: () => void;
  onOpenPeople: () => void;
  onOpenMail: () => void;
  onOpenDirectory: () => void;
  onOpenSecurity: () => void;
  onOpenPortalAdmin: () => void;
  onOpenNotifyAdmin: () => void;
  onSearch: (q: string) => void;
  onOpenConditionSearch: () => void;
  onOpenSpace: (id: string) => void;
  onOpenApp: (appId: string) => void;
  onLogout: () => void;
  children: ReactNode;
}) {
  const { t } = useLanguage();
  const { session } = props;
  const { profile } = session;
  const branding = usePublicBranding(profile.tenantId);
  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const [apps, setApps] = useState<ShellApp[]>([]);
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem('suzubase.sidebarCollapsed') === '1'; } catch { return false; }
  });
  const [accountOpen, setAccountOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [drawer, setDrawer] = useState<'spaces' | 'menu' | 'search' | undefined>();
  const [createOpen, setCreateOpen] = useState(false);
  const accountRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLDivElement>(null);

  const loadSpaces = () => {
    void api<SpaceSummary[]>('/spaces', session.token).then(setSpaces).catch(() => undefined);
  };
  useEffect(() => {
    let live = true;
    void api<SpaceSummary[]>('/spaces', session.token)
      .then((value) => { if (live) setSpaces(value); }).catch(() => undefined);
    void api<ShellApp[]>('/apps', session.token)
      .then((value) => { if (live) setApps(value); }).catch(() => undefined);
    return () => { live = false; };
  }, [session.token]);

  /* Popovers close on outside pointer-down and on Escape. */
  useEffect(() => {
    if (!accountOpen && !searchOpen) return;
    const onDown = (event: PointerEvent) => {
      if (accountRef.current && !accountRef.current.contains(event.target as Node)) setAccountOpen(false);
      if (searchRef.current && !searchRef.current.contains(event.target as Node)) setSearchOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setAccountOpen(false); setSearchOpen(false); }
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [accountOpen, searchOpen]);

  /* D9 (P-08): pressing "/" anywhere in the shell jumps to the
     global search box. Guards: never steal the key while an IME
     composition is in progress (Japanese input), while the user is
     already typing in a form control or editable region, or with a
     modifier held. */
  useEffect(() => {
    const onSlash = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      const input = searchRef.current?.querySelector('input');
      if (!input) return;
      event.preventDefault();
      input.focus();
      setSearchOpen(true);
    };
    document.addEventListener('keydown', onSlash);
    return () => document.removeEventListener('keydown', onSlash);
  }, []);

  /* Recent apps live in localStorage (written by Root when an app
     opens, i.e. after this component renders), so they are read into
     state and refreshed whenever the surface or an overlay changes —
     a render-time memo would always lag one navigation behind. */
  const [recentIds, setRecentIds] = useState<string[]>([]);
  useEffect(() => {
    setRecentIds(readList(recentAppsKey(profile.tenantId, profile.userId)));
  }, [profile.tenantId, profile.userId, props.currentAppId, props.surface, searchOpen, drawer]);
  const recentApps = useMemo(() => {
    const byId = new Map(apps.map((app) => [app.id, app]));
    /* The open app is by definition the most recent one; heading the
       list with it also covers the effect-ordering race where the
       shell storage read runs before Root record write lands. */
    const ids = [props.currentAppId, ...recentIds].filter((id, index, all): id is string => !!id && all.indexOf(id) === index);
    return ids.map((id) => byId.get(id)).filter((app): app is ShellApp => !!app).slice(0, 5);
  }, [apps, recentIds, props.currentAppId]);
  const recentSearches = useMemo(
    () => readRecentSearches(session),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [session, searchOpen, drawer],
  );
  const panelApps = useMemo(() => {
    const recentIdSet = new Set(recentApps.map((app) => app.id));
    const favorites = apps.filter((app) => app.isFavorite && !recentIdSet.has(app.id));
    const shortcuts = [...recentApps, ...favorites];
    /* With no usage history yet, fall back to the app list itself so
       the search surface never opens onto an empty app section. */
    return (shortcuts.length ? shortcuts : apps).slice(0, 6);
  }, [apps, recentApps]);

  const canCreateSpace = !profile.guest && !profile.sampleGuest;
  const currentNav = props.surface === 'home' ? 'home'
    : props.surface === 'notifications' ? 'notifications'
    : props.surface === 'people' ? 'people'
    : props.surface === 'mail' ? 'mail'
    : props.surface === 'space' ? `space:${props.currentSpaceId ?? ''}`
    : props.surface === 'app' ? `app:${props.currentAppId ?? ''}`
    : '';
  const mobileTab = drawer === 'menu' ? 'menu'
    : drawer === 'spaces' ? 'spaces'
    : props.surface === 'home' ? 'home'
    : props.surface === 'notifications' ? 'notifications'
    : props.surface === 'space' || props.surface === 'app' ? 'spaces'
    : '';

  function toggleCollapsed() {
    setCollapsed((value) => {
      try { localStorage.setItem('suzubase.sidebarCollapsed', value ? '0' : '1'); } catch { /* ignore */ }
      return !value;
    });
  }
  function submitSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = String(new FormData(event.currentTarget).get('q') ?? '').trim();
    if (!value) return;
    pushList(recentSearchesKey(profile.tenantId, profile.userId), value, 5);
    setSearchOpen(false);
    setDrawer(undefined);
    props.onSearch(value);
  }
  function go(action: () => void) {
    setAccountOpen(false);
    setDrawer(undefined);
    action();
  }

  /* Breadcrumb path per the R3 §1.5 navigation-state contract. Names
     resolve from the shell's own /spaces and /apps reads; the record
     tail comes from Records via recordTrail. */
  const homeCrumb: ShellCrumb = { label: t('shHome'), onClick: props.onHome };
  const crumbs: ShellCrumb[] = (() => {
    switch (props.surface) {
      case 'home': return [{ label: t('shHome') }];
      case 'notifications': return [homeCrumb, { label: t('f1Notifications') }];
      case 'people': return [homeCrumb, { label: t('shMembers') }];
      case 'mail': return [homeCrumb, { label: t('j4Mail') }];
      case 'directory': return [homeCrumb, { label: t('f1UserDirectory') }];
      case 'security': return [homeCrumb, { label: t('f1AccountSecurity') }];
      case 'portalAdmin': return [homeCrumb, { label: t('shAdmin') }];
      case 'notifyAdmin': return [homeCrumb, { label: t('f1NotificationSettings') }];
      case 'search': return [homeCrumb, { label: t('f1Search') }];
      case 'conditionSearch': return [homeCrumb, { label: t('shDetailSearch') }];
      case 'oauth': return [{ label: t('shHome') }];
      case 'space': {
        const space = spaces.find((item) => item.id === props.currentSpaceId);
        return [homeCrumb, { label: space?.name ?? t('f1Spaces') }];
      }
      case 'app': {
        const app = apps.find((item) => item.id === props.currentAppId);
        const appName = props.recordTrail?.appName ?? app?.name ?? '';
        const space = app?.spaceId ? spaces.find((item) => item.id === app.spaceId) : undefined;
        const path: ShellCrumb[] = [homeCrumb];
        if (space) path.push({ label: space.name, onClick: () => props.onOpenSpace(space.id) });
        if (appName) {
          path.push(props.recordTrail?.tail && props.onBackToList
            ? { label: appName, onClick: props.onBackToList }
            : { label: appName });
        }
        if (props.recordTrail?.tail) path.push({ label: props.recordTrail.tail });
        return path;
      }
      default: return [{ label: t('shHome') }];
    }
  })();

  const brand = branding?.logoUrl ? (
    branding.logoLinkUrl
      ? <a className="sb-brandbtn" href={branding.logoLinkUrl} target="_blank" rel="noreferrer" aria-label={branding.tenantName}>
          <img className="sb-brandlogo" src={'/api' + branding.logoUrl} alt={branding.tenantName} /></a>
      : <button type="button" className="sb-brandbtn" onClick={props.onHome} aria-label="SuzuBase">
          <img className="sb-brandlogo" src={'/api' + branding.logoUrl} alt={branding.tenantName} /></button>
  ) : (
    <button type="button" className="sb-brandbtn" onClick={props.onHome} aria-label="SuzuBase">
      <SuzuWordmark size={28} />
    </button>
  );

  const navItem = (id: string, icon: ReactNode, label: string, action: () => void, badge?: ReactNode) => (
    <button key={id} type="button" className="sb-nav-item" title={collapsed ? label : undefined}
      aria-current={currentNav === id ? 'page' : undefined} aria-label={label}
      onClick={() => go(action)}>
      {icon}<span className="sb-nav-label">{label}</span>{badge}
    </button>
  );

  const searchPanel = (
    <div className="sb-searchpanel" role="dialog" aria-label={t('shSearchSurface')}>
      {recentSearches.length > 0 && <>
        <div className="sb-panel-group">{t('shRecentSearches')}</div>
        {recentSearches.map((q) => (
          <button key={q} type="button" className="sb-panel-item"
            onClick={() => { setSearchOpen(false); setDrawer(undefined); props.onSearch(q); }}>
            <IconSearch size={18} />{q}
          </button>
        ))}
      </>}
      {panelApps.length > 0 && <>
        <div className="sb-panel-group">{t('f1Applications')}</div>
        {panelApps.map((app) => (
          <button key={app.id} type="button" className="sb-panel-item"
            onClick={() => { setSearchOpen(false); setDrawer(undefined); props.onOpenApp(app.id); }}>
            <IconGrid size={18} />{app.name}
          </button>
        ))}
      </>}
      <div className="sb-menu-sep" />
      <button type="button" className="sb-panel-item"
        onClick={() => { setSearchOpen(false); setDrawer(undefined); props.onOpenConditionSearch(); }}>
        <IconSearch size={18} />{t('shDetailSearch')}
        <span className="sb-panel-meta">{t('f1Applications')}</span>
      </button>
    </div>
  );

  return (
    <div className="sb-root sb-app">
      {/* Desktop top bar: five pieces only (R3 §1.2). */}
      <header className="sb-topbar">
        {brand}
        {profile.sampleGuest
          ? <span className="sb-envbadge">{t('shDemoBadge')}</span>
          : <span className="sb-envname">{branding?.tenantName ?? ''}</span>}
        <div className="sb-searchwrap" ref={searchRef}>
          <form className="sb-searchbox" role="search" onSubmit={submitSearch}>
            <TextInput name="q" type="search" autoComplete="off"
              placeholder={t('shSearchPlaceholder')} aria-label={t('f1GlobalSearch')}
              onFocus={() => setSearchOpen(true)} />
            {searchOpen && searchPanel}
          </form>
        </div>
        <span style={{ position: 'relative', display: 'inline-flex', flex: 'none' }}>
          <IconButton label={t('f1UnreadNotifications', { count: props.unreadCount })} variant="plain"
            aria-expanded={props.surface === 'notifications'} onClick={props.onOpenNotifications}>
            <IconBell size={22} />
          </IconButton>
          {props.unreadCount > 0 && (
            <span className="sb-nbadge" style={{ position: 'absolute', top: -2, right: -4 }}>{props.unreadCount}</span>
          )}
        </span>
        <div className="sb-accountwrap" ref={accountRef}>
          <button type="button" className="sb-accountbtn" aria-haspopup="menu" aria-expanded={accountOpen}
            aria-label={t('shAccountMenu')} onClick={() => setAccountOpen(!accountOpen)}>
            <Avatar name={profile.displayName ?? profile.email} userId={profile.userId} size={32} />
          </button>
          {accountOpen && (
            <div className="sb-accountmenu">
              <div className="sb-menu">
                <div className="sb-menu-head">
                  <strong>{profile.displayName ?? profile.email}</strong>
                  <span>{profile.email}</span>
                </div>
                <div className="sb-menu-sep" />
                <button type="button" onClick={() => go(props.onOpenSecurity)}>
                  <IconSettings size={18} />{t('f1AccountSecurity')}
                </button>
                {props.peopleUsable && (
                  <button type="button" onClick={() => go(props.onOpenPeople)}>
                    <IconUsers size={18} />{t('shMembers')}
                  </button>
                )}
                <div className="sb-menu-lang"><LanguageSwitcher /></div>
                {profile.isAdmin && <>
                  <div className="sb-menu-sep" />
                  <div className="sb-panel-group">{t('shAdminConsole')}</div>
                  <button type="button" onClick={() => go(props.onOpenDirectory)}>
                    <IconUsers size={18} />{t('f1UserDirectory')}
                  </button>
                  <button type="button" onClick={() => go(props.onOpenPortalAdmin)}>
                    <IconPanels size={18} />{t('f1Portal')}
                  </button>
                  <button type="button" onClick={() => go(props.onOpenNotifyAdmin)}>
                    <IconBell size={18} />{t('f1NotificationSettings')}
                  </button>
                </>}
                <div className="sb-menu-sep" />
                <button type="button" className="sb-menu-danger" onClick={() => go(props.onLogout)}>
                  <IconLogout size={18} />{t('f1Logout')}
                </button>
                <div className="sb-menu-version muted">SuzuBase {__SUZUBASE_VERSION__}</div>
              </div>
            </div>
          )}
        </div>
      </header>

      {/* Mobile top bar: two pieces only (R3 §1.3 / C-P07). */}
      <header className="sb-app-mobiletop">
        <button type="button" className="sb-brandbtn" onClick={props.onHome} aria-label="SuzuBase">
          <SuzuWordmark size={24} />
        </button>
        <IconButton label={t('f1Search')} variant="plain" onClick={() => setDrawer('search')}>
          <IconSearch size={22} />
        </IconButton>
      </header>

      {props.banner}

      <div className="sb-app-main">
        {/* Sidebar (desktop / tablet icon state). */}
        <aside className={`sb-sidebar${collapsed ? ' sb-sidebar-collapsed' : ''}`} aria-label={t('shSidebar')}
          style={{ display: 'flex', flexDirection: 'column' }}>
          {navItem('home', <IconHome size={20} />, t('shHome'), props.onHome)}
          {navItem('notifications', <IconBell size={20} />, t('f1Notifications'), props.onOpenNotifications,
            props.unreadCount > 0 ? <span className="sb-nbadge sb-nav-badge">{props.unreadCount}</span> : undefined)}
          {props.peopleUsable && navItem('people', <IconUsers size={20} />, t('shMembers'), props.onOpenPeople)}
          {props.mailUsable && navItem('mail', <IconMail size={20} />, t('j4Mail'), props.onOpenMail)}
          <div className="sb-nav-group">{t('f1Spaces')}</div>
          {spaces.map((space) => navItem(`space:${space.id}`, <IconPanels size={20} />, space.name,
            () => props.onOpenSpace(space.id)))}
          {canCreateSpace && navItem('create-space', <IconPlus size={20} />, t('f1CreateSpace'), () => setCreateOpen(true))}
          <div className="sb-nav-group">{t('shRecentApps')}</div>
          {recentApps.length > 0
            ? recentApps.map((app) => navItem(`app:${app.id}`, <IconGrid size={20} />, app.name,
              () => props.onOpenApp(app.id)))
            : <div className="sb-nav-group" style={{ paddingTop: 0, fontWeight: 400 }}>{t('shNoRecentApps')}</div>}
          <div style={{ marginTop: 'auto' }}>
            {navItem('settings', <IconSettings size={20} />, t('f1AccountSecurity'), props.onOpenSecurity)}
            <button type="button" className="sb-nav-item sb-sidebar-toggle"
              aria-label={collapsed ? t('shExpandSidebar') : t('shCollapseSidebar')}
              title={collapsed ? t('shExpandSidebar') : t('shCollapseSidebar')} onClick={toggleCollapsed}>
              {collapsed ? <IconChevronRight size={20} /> : <IconChevronLeft size={20} />}
              <span className="sb-nav-label">{collapsed ? t('shExpandSidebar') : t('shCollapseSidebar')}</span>
            </button>
          </div>
        </aside>

        <div className="sb-app-content">
          <div className="sb-breadcrumb-row">
            <Breadcrumb items={crumbs} />
          </div>
          <main className="sb-app-scroll">{props.children}</main>
        </div>
      </div>

      {/* Mobile bottom bar: four tabs (R3 §1.3 / C-P07). */}
      <nav className="sb-bottombar sb-app-bottombar" aria-label={t('shNavigation')}>
        {([
          { id: 'home', label: t('shHome'), icon: <IconHome size={22} />, action: () => go(props.onHome) },
          { id: 'spaces', label: t('f1Spaces'), icon: <IconPanels size={22} />, action: () => setDrawer(drawer === 'spaces' ? undefined : 'spaces') },
          {
            id: 'notifications', label: t('f1Notifications'), icon: <IconBell size={22} />,
            badge: props.unreadCount, action: () => go(props.onOpenNotifications),
          },
          { id: 'menu', label: t('shMenu'), icon: <IconMenu size={22} />, action: () => setDrawer(drawer === 'menu' ? undefined : 'menu') },
        ] as const).map((tab) => (
          <button key={tab.id} type="button" className="sb-bottombar-item"
            aria-label={tab.id === 'notifications' && props.unreadCount > 0 ? t('f1UnreadNotifications', { count: props.unreadCount }) : undefined}
            aria-current={mobileTab === tab.id ? 'page' : undefined} onClick={tab.action}>
            <span className="sb-bottombar-icon" style={{ position: 'relative' }}>
              {tab.icon}
              {'badge' in tab && tab.badge > 0 && (
                <span className="sb-nbadge" style={{ position: 'absolute', top: -6, right: -10 }}>{tab.badge}</span>
              )}
            </span>
            {tab.label}
          </button>
        ))}
      </nav>

      {/* Mobile spaces drawer: spaces -> apps, two levels (R3 §1.3). */}
      {drawer === 'spaces' && (
        <SpacesDrawer
          spaces={spaces} apps={apps}
          onClose={() => setDrawer(undefined)}
          onOpenSpace={(id) => go(() => props.onOpenSpace(id))}
          onOpenApp={(id) => go(() => props.onOpenApp(id))}
          canCreateSpace={canCreateSpace}
          onCreateSpace={() => { setDrawer(undefined); setCreateOpen(true); }}
        />
      )}

      {/* Mobile menu drawer (R3 §1.3): low-frequency entries live here. */}
      {drawer === 'menu' && (
        <div className="sb-drawer" role="dialog" aria-modal="true" aria-label={t('shMenu')}>
          <div className="sb-drawer-head">
            <Avatar name={profile.displayName ?? profile.email} userId={profile.userId} size={32} />
            <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
              <strong style={{ fontSize: 15 }}>{profile.displayName ?? profile.email}</strong>
              <span className="sb-caption">{profile.email}</span>
            </span>
            <span style={{ marginLeft: 'auto' }}>
              <IconButton label={t('shClose')} variant="plain" onClick={() => setDrawer(undefined)}>
                <IconClose size={22} />
              </IconButton>
            </span>
          </div>
          <div className="sb-drawer-body">
            {props.peopleUsable && (
              <button type="button" className="sb-menu-row" onClick={() => go(props.onOpenPeople)}>
                <IconUsers size={20} />{t('shMembers')}
              </button>
            )}
            {props.mailUsable && (
              <button type="button" className="sb-menu-row" onClick={() => go(props.onOpenMail)}>
                <IconMail size={20} />{t('j4Mail')}
              </button>
            )}
            <button type="button" className="sb-menu-row" onClick={() => go(props.onOpenSecurity)}>
              <IconSettings size={20} />{t('f1AccountSecurity')}
            </button>
            {profile.isAdmin && <>
              <button type="button" className="sb-menu-row" onClick={() => go(props.onOpenDirectory)}>
                <IconUsers size={20} />{t('f1UserDirectory')}
              </button>
              <button type="button" className="sb-menu-row" onClick={() => go(props.onOpenPortalAdmin)}>
                <IconPanels size={20} />{t('f1Portal')}
              </button>
              <button type="button" className="sb-menu-row" onClick={() => go(props.onOpenNotifyAdmin)}>
                <IconBell size={20} />{t('f1NotificationSettings')}
              </button>
            </>}
            <div className="sb-menu-row" style={{ cursor: 'default' }}>
              <LanguageSwitcher />
            </div>
            {profile.sampleGuest && (
              <button type="button" className="sb-menu-row" onClick={() => go(props.onLogout)}>
                <IconPanels size={20} />{t('shFormalUse')}
              </button>
            )}
            <button type="button" className="sb-menu-row" style={{ color: 'var(--sb-danger-text)' }}
              onClick={() => go(props.onLogout)}>
              <IconLogout size={20} />{t('f1Logout')}
            </button>
            <div className="sb-menu-row muted" style={{ cursor: 'default' }}>SuzuBase {__SUZUBASE_VERSION__}</div>
          </div>
        </div>
      )}

      {/* Mobile full-screen search surface (R3 §2.7). */}
      {drawer === 'search' && (
        <div className="sb-drawer" role="dialog" aria-modal="true" aria-label={t('shSearchSurface')}>
          <div className="sb-drawer-head">
            <form role="search" style={{ flex: 1 }} onSubmit={submitSearch}>
              <TextInput name="q" type="search" autoComplete="off" autoFocus
                placeholder={t('shSearchPlaceholder')} aria-label={t('f1GlobalSearch')} />
            </form>
            <IconButton label={t('shClose')} variant="plain" onClick={() => setDrawer(undefined)}>
              <IconClose size={22} />
            </IconButton>
          </div>
          <div className="sb-drawer-body">
            {recentSearches.length > 0 && <>
              <div className="sb-panel-group">{t('shRecentSearches')}</div>
              {recentSearches.map((q) => (
                <button key={q} type="button" className="sb-menu-row"
                  onClick={() => { setDrawer(undefined); props.onSearch(q); }}>
                  <IconSearch size={20} />{q}
                </button>
              ))}
            </>}
            <div className="sb-panel-group">{t('f1Applications')}</div>
            {panelApps.map((app) => (
              <button key={app.id} type="button" className="sb-menu-row"
                onClick={() => { setDrawer(undefined); props.onOpenApp(app.id); }}>
                <IconGrid size={20} />{app.name}
              </button>
            ))}
            <button type="button" className="sb-menu-row"
              onClick={() => { setDrawer(undefined); props.onOpenConditionSearch(); }}>
              <IconSearch size={20} />{t('shDetailSearch')}
            </button>
          </div>
        </div>
      )}

      {/* Create space (same POST /spaces contract as the portal widget). */}
      <CreateSpaceModal
        open={createOpen}
        session={session}
        onClose={() => setCreateOpen(false)}
        onCreated={(id) => { setCreateOpen(false); loadSpaces(); props.onOpenSpace(id); }}
      />
    </div>
  );
}

function SpacesDrawer(props: {
  spaces: SpaceSummary[];
  apps: ShellApp[];
  canCreateSpace: boolean;
  onClose: () => void;
  onOpenSpace: (id: string) => void;
  onOpenApp: (appId: string) => void;
  onCreateSpace: () => void;
}) {
  const { t } = useLanguage();
  const [expanded, setExpanded] = useState<string>();
  const looseApps = props.apps.filter((app) => !app.spaceId);
  return (
    <div className="sb-drawer" role="dialog" aria-modal="true" aria-label={t('f1Spaces')}>
      <div className="sb-drawer-head">
        <strong style={{ fontSize: 16 }}>{t('f1Spaces')}</strong>
        <span style={{ marginLeft: 'auto' }}>
          <IconButton label={t('shClose')} variant="plain" onClick={props.onClose}>
            <IconClose size={22} />
          </IconButton>
        </span>
      </div>
      <div className="sb-drawer-body">
        {props.spaces.length === 0 && <p className="sb-body sb-sec">{t('shNoSpaces')}</p>}
        {props.spaces.map((space) => {
          const spaceApps = props.apps.filter((app) => app.spaceId === space.id);
          const open = expanded === space.id;
          return (
            <div key={space.id}>
              <button type="button" className="sb-menu-row" aria-expanded={open}
                onClick={() => setExpanded(open ? undefined : space.id)}>
                <IconPanels size={20} />{space.name}
                <span className="sb-panel-meta" style={{ marginLeft: 'auto', color: 'var(--sb-text-secondary)', fontSize: 12 }}>
                  {space.appCount}
                </span>
              </button>
              {open && <>
                <button type="button" className="sb-menu-row" style={{ paddingLeft: 38, fontWeight: 600 }}
                  onClick={() => props.onOpenSpace(space.id)}>
                  <IconHome size={18} />{t('shOpenSpace')}
                </button>
                {spaceApps.map((app) => (
                  <button key={app.id} type="button" className="sb-menu-row" style={{ paddingLeft: 38 }}
                    onClick={() => props.onOpenApp(app.id)}>
                    <IconGrid size={18} />{app.name}
                  </button>
                ))}
              </>}
            </div>
          );
        })}
        {looseApps.length > 0 && <>
          <div className="sb-panel-group">{t('f1Applications')}</div>
          {looseApps.map((app) => (
            <button key={app.id} type="button" className="sb-menu-row"
              onClick={() => props.onOpenApp(app.id)}>
              <IconGrid size={20} />{app.name}
            </button>
          ))}
        </>}
        {props.canCreateSpace && (
          <button type="button" className="sb-menu-row" onClick={props.onCreateSpace}>
            <IconPlus size={20} />{t('f1CreateSpace')}
          </button>
        )}
      </div>
    </div>
  );
}

function CreateSpaceModal(props: {
  open: boolean;
  session: Session;
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const { t } = useLanguage();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setBusy(true); setError('');
    try {
      const created = await api<SpaceSummary>('/spaces', props.session.token, json('POST', {
        name: data.get('name'), visibility: data.get('visibility'),
      }));
      props.onCreated(created.id);
    } catch (caught) {
      setError(message(caught));
    } finally {
      setBusy(false);
    }
  }
  if (!props.open) return null;
  return (
    <Modal open={props.open} title={t('f1CreateSpace')} onClose={props.onClose} closeLabel={t('shClose')}>
      <form className="sb-field" style={{ gap: 14 }} onSubmit={(event) => void submit(event)}>
        <Field label={t('f1Name')} required>
          <TextInput name="name" required maxLength={120} autoFocus />
        </Field>
        <Field label={t('f1Visibility')}>
          <Select name="visibility" defaultValue="public">
            <option value="public">{t('f1PublicSpace')}</option>
            <option value="members-only">{t('f1PrivateSpace')}</option>
          </Select>
        </Field>
        {error && <p className="sb-field-error" role="alert">{error}</p>}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Button type="button" variant="text" onClick={props.onClose}>{t('f1Cancel')}</Button>
          <Button type="submit" disabled={busy}>{t('f1CreateSpace')}</Button>
        </div>
      </form>
    </Modal>
  );
}
