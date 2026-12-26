import { useLanguage, type MessageKey, type Translate } from './i18n';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, json, memberHourCycle, message, type AppSummary, type Session } from './api';
import { IconBell, IconCheck, IconFileText, IconInfo, IconMail, IconMessages, IconUser, IconUsers } from './design-system/icons';

type Notice = {
  id: string;
  appName: string;
  title: string;
  body: string;
  sourceType: 'RECORD' | 'SYSTEM' | 'SPACE' | 'PEOPLE' | 'MAIL';
  payload?: { kind?: string; postId?: string; conversationId?: string; actorUserId?: string; authorUserId?: string };
  ruleKey: string;
  createdAt: string;
  readAt: string | null;
  readLaterAt: string | null;
};
type Page = { items: Notice[]; next: string | null };

const FIXED_NOTICE_TITLES: Record<string, MessageKey> = {
  'Deployment backup failed': 'f1NoticeBackupFailedTitle',
  'Automation problem chain paused': 'f1NoticeAutomationChainPausedTitle',
  'Automation chain stopped': 'f1NoticeAutomationChainStoppedTitle',
};

const FIXED_NOTICE_BODIES: Record<string, MessageKey> = {
  'A backup operation failed. Check deployment logs and local alerts for diagnostics.': 'f1NoticeBackupFailedBody',
  'An automation chain exceeded the five-run depth limit and was paused.': 'f1NoticeAutomationChainDepthPausedBody',
  'An automation problem chain repeated failures and was paused.': 'f1NoticeAutomationChainFailurePausedBody',
  'An automation chain exceeded the five-run depth limit.': 'f1NoticeAutomationChainStoppedBody',
};

export function localizeNoticeText(
  notice: { sourceType?: 'RECORD' | 'SYSTEM' | 'SPACE' | 'PEOPLE' | 'MAIL' | null; ruleKey?: string | null; appName?: string | null; title: string; body: string },
  t: Translate,
): { title: string; body: string } {
  if (notice.sourceType !== 'SYSTEM') {
    return { title: notice.title, body: notice.body };
  }
  const titleKey = Object.hasOwn(FIXED_NOTICE_TITLES, notice.title)
    ? FIXED_NOTICE_TITLES[notice.title]
    : undefined;
  const bodyKey = Object.hasOwn(FIXED_NOTICE_BODIES, notice.body)
    ? FIXED_NOTICE_BODIES[notice.body]
    : undefined;
  return {
    title: titleKey ? t(titleKey) : notice.title,
    body: bodyKey ? t(bodyKey) : notice.body,
  };
}

export function useUnread(token: string | undefined) {
  const [count, setCount] = useState('0');
  const reload = useCallback((signal?: AbortSignal) => {
    if (!token || document.hidden) return;
    void api<{ count: string }>('/notifications/unread', token, { signal })
      .then((result) => { if (!signal?.aborted) setCount(result.count); }).catch(() => undefined);
  }, [token]);
  useEffect(() => {
    if (!token) { setCount('0'); return; }
    let interval: ReturnType<typeof setInterval> | undefined;
    let active: AbortController | undefined;
    function poll() {
      active?.abort();
      active = new AbortController();
      reload(active.signal);
    }
    function visibility() {
      clearInterval(interval);
      active?.abort();
      if (!document.hidden) {
        poll();
        interval = setInterval(poll, 30_000);
      }
    }
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('focus', poll);
    visibility();
    return () => {
      clearInterval(interval);
      active?.abort();
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('focus', poll);
    };
  }, [token, reload]);
  return { count, reload };
}


type EmailPrefs = { emailEnabled: boolean; emailScope: 'all' | 'direct'; emailFormat: 'text' | 'html'; desktopEnabled: boolean };

export function EmailPreferences({ token }: { token: string }) {
  const { t } = useLanguage();
  const [prefs, setPrefs] = useState<EmailPrefs>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    const abort = new AbortController();
    void api<EmailPrefs>('/notification-preferences', token, { signal: abort.signal })
      .then((value) => { if (!abort.signal.aborted) setPrefs(value); })
      .catch((error) => { if (!abort.signal.aborted) setError(message(error)); });
    return () => abort.abort();
  }, [token]);
  async function save(next: EmailPrefs) {
    setPrefs(next);
    setError('');
    setNotice('');
    try {
      const saved = await api<EmailPrefs>('/notification-preferences', token, json('PUT', next));
      setPrefs(saved);
      // L7 immediacy (FGJ-CODE-01): running desktop-notification watchers
      // reload preferences at once instead of waiting for a remount.
      window.dispatchEvent(new Event('suzubase:notification-preferences-changed'));
      setNotice(t('f1MailPrefsSaved'));
    } catch (error) { setError(message(error)); }
  }
  return <fieldset className="stack">
    <legend>{t('f1EmailDelivery')}</legend>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {prefs && <>
      <label className="option"><input type="checkbox" checked={prefs.emailEnabled}
        onChange={(event) => void save({ ...prefs, emailEnabled: event.target.checked })} />
        {t('f1NotificationEmailOptIn')}</label>
      <label>{t('f1NoticeType')}<select value={prefs.emailScope} disabled={!prefs.emailEnabled}
        onChange={(event) => void save({ ...prefs, emailScope: event.target.value as EmailPrefs['emailScope'] })}>
        <option value="all">{t('f1AllNotices')}</option>
        <option value="direct">{t('f1DirectNotices')}</option>
      </select></label>
      <label className="option"><input type="checkbox" checked={prefs.desktopEnabled}
        onChange={(event) => {
          const enabled = event.target.checked;
          if (enabled && 'Notification' in window && Notification.permission === 'default') {
            void Notification.requestPermission();
          }
          void save({ ...prefs, desktopEnabled: enabled });
        }} />
        {t('f1BrowserNotices')}</label>
      <label>{t('f1Format')}<select value={prefs.emailFormat} disabled={!prefs.emailEnabled}
        onChange={(event) => void save({ ...prefs, emailFormat: event.target.value as EmailPrefs['emailFormat'] })}>
        <option value="text">{t('f1PlainText')}</option>
        <option value="html">{t('f1Html')}</option>
      </select></label>
    </>}
  </fieldset>;
}

export function NotificationCenter({ session, appId, onOpen, onRead, onOpenPeople, onOpenMail, focusId }: {
  session: Session; appId?: string; onOpen: (appId: string, recordId: string) => void; onRead: () => void;
  onOpenPeople?: (target: { userId?: string; threadWith?: string }) => void;
  onOpenMail?: (target: { applicationId?: string; threadId?: string }) => void;
  // CORE-B8 (W6 note 1): the notification a Web Push tap landed on
  // (/#notice=<id>). The center walks the cursor chain until the item
  // is in the loaded list, then highlights and scrolls to it, so the
  // tapped notification is always visibly present in the center.
  focusId?: string;
}) {
  const { t } = useLanguage();
  const { token } = session;
  // B5 (R3 §2.8): relative time for list rows — just now / minutes /
  // hours / days, falling back to the absolute date past a week. The
  // unread state is the same readAt the portal bell counts, so the two
  // surfaces cannot drift apart.
  const relativeTime = (value: string) => {
    const diff = Date.now() - new Date(value).getTime();
    if (diff < 60_000) return t('d5JustNow');
    if (diff < 3_600_000) return t('d5MinutesAgo', { count: Math.floor(diff / 60_000) });
    if (diff < 86_400_000) return t('d5HoursAgo', { count: Math.floor(diff / 3_600_000) });
    if (diff < 7 * 86_400_000) return t('d5DaysAgo', { count: Math.floor(diff / 86_400_000) });
    return new Date(value).toLocaleString(undefined, {
      timeZone: session.profile.timeZone,
      hourCycle: memberHourCycle(session.profile.timeFormat),
    });
  };
  const typeIcon = (sourceType: string): ReactNode => {
    switch (sourceType) {
      case 'comment': return <IconMessages size={18} />;
      case 'mention': return <IconUser size={18} />;
      case 'assignment': return <IconUsers size={18} />;
      case 'people': return <IconUsers size={18} />;
      case 'workflow': return <IconCheck size={18} />;
      case 'mail': return <IconMail size={18} />;
      case 'task': return <IconFileText size={18} />;
      case 'system': return <IconInfo size={18} />;
      default: return <IconBell size={18} />;
    }
  };
  const [apps, setApps] = useState<AppSummary[]>([]);
  const [application, setApplication] = useState('');
  const [read, setRead] = useState('');
  const [after, setAfter] = useState<string>();
  const [page, setPage] = useState<Page>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const selectedApp = appId ?? application;
  const path = '/notifications';
  const list = useCallback((signal?: AbortSignal) => {
    const parameters = new URLSearchParams();
    if (selectedApp) parameters.set('appId', selectedApp);
    if (read) parameters.set('read', read);
    if (after) parameters.set('after', after);
    return api<Page>(path + '?' + parameters, token, { signal });
  }, [selectedApp, read, after, token]);

  useEffect(() => {
    const abort = new AbortController();
    setPage(undefined);
    setError('');
    void list(abort.signal).then((value) => { if (!abort.signal.aborted) setPage(value); })
      .catch((error) => { if (!abort.signal.aborted) setError(message(error)); });
    return () => abort.abort();
  }, [list]);
  useEffect(() => {
    if (appId) return;
    const abort = new AbortController();
    void api<AppSummary[]>('/apps', token, { signal: abort.signal }).then(setApps)
      .catch((error) => { if (!abort.signal.aborted) setError(message(error)); });
    return () => abort.abort();
  }, [appId, token]);

  // CORE-B8 (W6 note 1): focus walk. If the tapped notification is not
  // on the first page, keep fetching cursor pages (same filters, at
  // most 10 pages) and merge them into the loaded list until it is
  // present; the render below highlights it and scrolls it into view.
  const focusHandled = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!focusId || !page || focusHandled.current === focusId) return;
    if (page.items.some((item) => item.id === focusId) || !page.next) {
      focusHandled.current = focusId;
      return;
    }
    let cancelled = false;
    void (async () => {
      let items = page.items;
      let cursor: string | null = page.next;
      for (let depth = 0; depth < 10 && cursor; depth += 1) {
        const parameters = new URLSearchParams();
        if (selectedApp) parameters.set('appId', selectedApp);
        if (read) parameters.set('read', read);
        parameters.set('after', cursor);
        const nextPage = await api<Page>(path + '?' + parameters, token);
        if (cancelled) return;
        items = [...items, ...nextPage.items];
        cursor = nextPage.next;
        if (nextPage.items.some((item) => item.id === focusId)) break;
      }
      if (!cancelled) {
        focusHandled.current = focusId;
        setPage({ items, next: cursor });
      }
    })().catch(() => { focusHandled.current = focusId; });
    return () => { cancelled = true; };
  }, [focusId, page, selectedApp, read, token]);
  useEffect(() => {
    if (!focusId || !page?.items.some((item) => item.id === focusId)) return;
    document.querySelector('[data-notice-focus="true"]')?.scrollIntoView({ block: 'center' });
  }, [focusId, page]);

  async function mark(id?: string) {
    const suffix = id ? '/' + id + '/read' : '/read-all' + (selectedApp ? '?appId=' + selectedApp : '');
    await mutate(async () => {
      await api(path + suffix, token, json('POST'));
      onRead();
      if (after) setAfter(undefined);
      else setPage(await list());
    });
  }

  async function mutate(operation: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await operation(); } catch (error) { setError(message(error)); } finally { setBusy(false); }
  }

  return <section className="stack" aria-label={t('f1Notifications')}>
    <h2>{t('f1Notifications')}</h2>
    <div className="inline">
      {!appId && <label>{t('f1Application')}<select value={application} onChange={(event) => {
        setAfter(undefined);
        setApplication(event.target.value);
      }}><option value="">{t('f1AllApps')}</option>{apps.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}</select></label>}
      <label>{t('f1ReadStatus')}<select value={read} onChange={(event) => { setAfter(undefined); setRead(event.target.value); }}>
        <option value="">{t('f1All')}</option><option value="unread">{t('f1Unread')}</option><option value="read">{t('f1Read')}</option><option value="later">{t('f1ReadLater')}</option>
      </select></label>
      <button type="button" disabled={busy} onClick={() => void mark()}>{appId ? t('d5MarkAllReadApp') : selectedApp ? t('d5MarkAllReadFiltered') : t('f1MarkAllRead')}</button>
    </div>
    {error && <p role="alert">{error}</p>}
    {page && <>
      {!page.items.length && <div className="stack">
        <p>{t('f1NoNotifications')}</p>
        <p className="muted">{t('d5NoNotificationsBody')}</p>
      </div>}
      <ul className="plain stack">{page.items.map((item) => {
        const display = localizeNoticeText(item, t);
        return <li className={'sb-notice-item' + (item.id === focusId ? ' sb-notice-focus' : '')}
          data-notice-focus={item.id === focusId || undefined} key={item.id}>
          <span className="sb-notice-icon">{typeIcon(item.sourceType.toLowerCase())}</span>
          <div className="sb-notice-main">
          <div className="sb-notice-title"><strong>{display.title}</strong>{!item.readAt && <span className="sb-unread-dot"><span className="sr-only">{t('f1Unread')}</span></span>}</div>
          <small className="muted">{item.appName ? item.appName + ' · ' : ''}{relativeTime(item.createdAt)}</small>
          {display.body && <p className="comment-body">{display.body}</p>}
        <div className="inline">
          <button type="button" disabled={busy} onClick={() => void mutate(async () => {
            const target = await api<{ appId: string | null; recordId: string | null; sourceType?: string; payload?: Notice['payload'] }>(path + '/' + item.id + '/open', token, json('POST'));
            onRead();
            if (item.sourceType === 'MAIL' && onOpenMail) {
              const payload = (target.payload ?? item.payload ?? {}) as { mailApplicationId?: string; threadId?: string };
              onOpenMail({ applicationId: payload.mailApplicationId, threadId: payload.threadId });
              return;
            }
            if (item.sourceType === 'PEOPLE' && onOpenPeople) {
              // Batch 4: people arrival lands on the People surface --
              // a message opens its thread, everything else opens the
              // acting member's page.
              const payload = target.payload ?? item.payload ?? {};
              onOpenPeople(payload.kind === 'message'
                ? { threadWith: payload.actorUserId }
                : { userId: payload.authorUserId ?? payload.actorUserId });
              return;
            }
            onOpen(target.appId ?? '', target.recordId ?? '');
          })}>{t('f1OpenRecord')}</button>
          {!item.readAt && <button type="button" disabled={busy} onClick={() => void mark(item.id)}>{t('f1MarkRead')}</button>}
          <button type="button" disabled={busy} onClick={() => void mutate(async () => {
            await api(path + '/' + item.id + '/read-later', token, json('POST', { later: !item.readLaterAt }));
            setPage(await list());
          })}>{item.readLaterAt ? t('f1UndoReadLater') : t('f1ReadLater')}</button>
        </div>
          </div>
      </li>;
      })}</ul>
      {after && <button type="button" onClick={() => setAfter(undefined)}>{t('f1FirstPage')}</button>}
      {page.next && <button type="button" onClick={() => setAfter(page.next!)}>{t('f1NextPage')}</button>}
    </>}
    <EmailPreferences token={token} />
    <PushPreferences token={token} />
  </section>;
}


// L7 (R7-G): desktop notifications. Polls the unread count on the same
// cadence as useUnread; when it rises and the user enabled the preference
// and granted browser permission, the newest unread notification is shown
// as a desktop notification. Every unsupported or denied path degrades
// silently to in-app presentation.
export function useDesktopNotifications(token: string | undefined, onNotify: () => void) {
  // The latest callback and translator live in refs: the polling effect
  // below is keyed on the token ONLY, so ordinary parent re-renders
  // (including the one triggered by the unread-count update itself or
  // language switches) can never reset the watcher's baseline (FGJ-CODE-01).
  const { t } = useLanguage();
  const notifyRef = useRef(onNotify);
  notifyRef.current = onNotify;
  const tRef = useRef(t);
  tRef.current = t;
  useEffect(() => {
    if (!token) return;
    let active = true;
    let timer: ReturnType<typeof setInterval> | undefined;
    let lastCount: number | null = null;
    let enabled = false;
    // Bumped on every preference reload: a check that started under an
    // older preference generation must not fire (FGJ-CODE-01-R1).
    let generation = 0;
    async function loadPreferences() {
      // The preference response itself is generation-guarded
      // (FGJ-CODE-01-R1-R1): two overlapping preference reads may complete
      // out of order, and a stale response must neither resurrect an old
      // enabled state nor let a stale failure disable a newer state.
      const started = ++generation;
      try {
        const prefs = await api<EmailPrefs>('/notification-preferences', token!);
        if (!active || started !== generation) return;
        // Disabled -> enabled transition: reset the baseline so the first
        // check under the new generation only re-baselines silently and
        // never catch-up fires notifications that arrived while disabled.
        if (prefs.desktopEnabled && !enabled) lastCount = null;
        enabled = prefs.desktopEnabled;
      } catch {
        if (!active || started !== generation) return;
        enabled = false;
      }
    }
    async function check() {
      if (!enabled || !('Notification' in window) || Notification.permission !== 'granted') return;
      const started = generation;
      try {
        const { count } = await api<{ count: string }>('/notifications/unread', token!);
        if (!active || started !== generation) return;
        const current = Number(count);
        const previous = lastCount;
        lastCount = current;
        if (previous === null || current <= previous) return;
        const page = await api<Page>('/notifications?read=unread', token!);
        const latest = page.items[0];
        if (!latest || !active || started !== generation) return;
        const localized = localizeNoticeText(latest, tRef.current);
        const notice = new Notification(localized.title || 'SuzuBase', { body: localized.body || '' });
        notice.onclick = () => { window.focus(); notifyRef.current(); notice.close(); };
      } catch { /* silent degradation */ }
    }
    function visibility() {
      clearInterval(timer);
      if (!document.hidden) {
        void loadPreferences().then(check);
        timer = setInterval(() => void check(), 30_000);
      }
    }
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('suzubase:notification-preferences-changed', visibility);
    visibility();
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('suzubase:notification-preferences-changed', visibility);
    };
  }, [token]);
}

// B2-G X-W6: Web Push subscription switch. Lives in the notification
// preferences surface (frozen design): DEFAULT OFF — the only thing
// that ever subscribes a browser is this member's explicit click here.
// Subscribing registers /sw.js (push display + click deep link only, no
// fetch handler), asks for notification permission, subscribes through
// PushManager with the platform VAPID public key, and stores the
// subscription on the server. Unsubscribing removes both sides. Every
// unsupported / unconfigured / denied state degrades to an explanatory
// line, never an error.
type PushState = 'loading' | 'unsupported' | 'unconfigured' | 'off' | 'on' | 'denied';

function urlBase64ToUint8Array(value: string) {
  const padding = '='.repeat((4 - (value.length % 4)) % 4);
  const base64 = (value + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const output = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) output[i] = raw.charCodeAt(i);
  return output;
}

export function PushPreferences({ token }: { token: string }) {
  const { t } = useLanguage();
  const [state, setState] = useState<PushState>('loading');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      setState('unsupported');
      return;
    }
    try {
      const key = await api<{ configured: boolean; publicKey: string | null }>('/notifications/push/public-key', token);
      if (!key.configured) { setState('unconfigured'); return; }
      if (Notification.permission === 'denied') { setState('denied'); return; }
      const registration = await navigator.serviceWorker.getRegistration();
      const subscription = registration ? await registration.pushManager.getSubscription() : null;
      setState(subscription ? 'on' : 'off');
    } catch { setState('off'); }
  }, [token]);

  useEffect(() => { void refresh(); }, [refresh]);

  async function subscribe() {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') { setState('denied'); return; }
      const key = await api<{ configured: boolean; publicKey: string | null }>('/notifications/push/public-key', token);
      if (!key.configured || !key.publicKey) { setState('unconfigured'); return; }
      await navigator.serviceWorker.register('/sw.js');
      // W6R-P3-1: register() resolves with a registration whose worker
      // may not be active yet; on a slow network pushManager.subscribe()
      // then fails with "no active Service Worker" and the first enable
      // attempt always needed a retry. serviceWorker.ready resolves
      // only once the registration is active.
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(key.publicKey),
      });
      const body = subscription.toJSON();
      await api('/notifications/push/subscriptions', token, json('POST', {
        endpoint: body.endpoint, keys: body.keys, userAgent: navigator.userAgent,
      }));
      setState('on');
      setNotice(t('f1MailPrefsSaved'));
    } catch (error) { setError(message(error)); } finally { setBusy(false); }
  }

  async function unsubscribe() {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const registration = await navigator.serviceWorker.getRegistration();
      const subscription = registration ? await registration.pushManager.getSubscription() : null;
      const endpoint = subscription?.endpoint;
      if (subscription) await subscription.unsubscribe();
      if (endpoint) await api('/notifications/push/subscriptions', token, json('DELETE', { endpoint }));
      setState('off');
      setNotice(t('f1MailPrefsSaved'));
    } catch (error) { setError(message(error)); } finally { setBusy(false); }
  }

  return <fieldset className="stack">
    <legend>{t('f1PushNotices')}</legend>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {state === 'unsupported' && <p>{t('f1PushUnsupported')}</p>}
    {state === 'unconfigured' && <p>{t('f1PushUnconfigured')}</p>}
    {state === 'denied' && <p>{t('f1PushDenied')}</p>}
    {(state === 'off' || state === 'on') && <div className="inline">
      <span>{state === 'on' ? t('f1PushStateOn') : t('f1PushStateOff')}</span>
      {state === 'off' && <button type="button" disabled={busy} onClick={() => void subscribe()}>{t('f1PushEnable')}</button>}
      {state === 'on' && <button type="button" disabled={busy} onClick={() => void unsubscribe()}>{t('f1PushDisable')}</button>}
    </div>}
  </fieldset>;
}
