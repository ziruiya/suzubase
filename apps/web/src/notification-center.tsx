import { useCallback, useEffect, useRef, useState } from 'react';
import { api, json, message, type AppSummary, type Session } from './api';

type Notice = { id: string; appName: string; title: string; body: string; createdAt: string; readAt: string | null; readLaterAt: string | null };
type Page = { items: Notice[]; next: string | null };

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
      setNotice('Email preferences saved.');
    } catch (error) { setError(message(error)); }
  }
  return <fieldset className="stack">
    <legend>Email delivery</legend>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {prefs && <>
      <label className="option"><input type="checkbox" checked={prefs.emailEnabled}
        onChange={(event) => void save({ ...prefs, emailEnabled: event.target.checked })} />
        Send my notifications by email as well</label>
      <label>Which notifications <select value={prefs.emailScope} disabled={!prefs.emailEnabled}
        onChange={(event) => void save({ ...prefs, emailScope: event.target.value as EmailPrefs['emailScope'] })}>
        <option value="all">All notifications</option>
        <option value="direct">Only ones addressed to me (mentions, workflow tasks)</option>
      </select></label>
      <label className="option"><input type="checkbox" checked={prefs.desktopEnabled}
        onChange={(event) => {
          const enabled = event.target.checked;
          if (enabled && 'Notification' in window && Notification.permission === 'default') {
            void Notification.requestPermission();
          }
          void save({ ...prefs, desktopEnabled: enabled });
        }} />
        Desktop notifications (this browser)</label>
      <label>Format <select value={prefs.emailFormat} disabled={!prefs.emailEnabled}
        onChange={(event) => void save({ ...prefs, emailFormat: event.target.value as EmailPrefs['emailFormat'] })}>
        <option value="text">Plain text</option>
        <option value="html">HTML</option>
      </select></label>
    </>}
  </fieldset>;
}

export function NotificationCenter({ session, appId, onOpen, onRead }: {
  session: Session; appId?: string; onOpen: (appId: string, recordId: string) => void; onRead: () => void;
}) {
  const { token } = session;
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

  return <section className="stack" aria-label="Notifications">
    <h2>Notifications</h2>
    <div className="inline">
      {!appId && <label>Application <select value={application} onChange={(event) => {
        setAfter(undefined);
        setApplication(event.target.value);
      }}><option value="">All applications</option>{apps.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}</select></label>}
      <label>Read status <select value={read} onChange={(event) => { setAfter(undefined); setRead(event.target.value); }}>
        <option value="">All</option><option value="unread">Unread</option><option value="read">Read</option><option value="later">Read later</option>
      </select></label>
      <button type="button" disabled={busy} onClick={() => void mark()}>Mark all read</button>
    </div>
    {error && <p role="alert">{error}</p>}
    {page && <>
      {!page.items.length && <p>No notifications</p>}
      <ul className="plain stack">{page.items.map((item) => <li className="panel stack" key={item.id}>
        <div className="inline"><strong>{item.title}</strong>{!item.readAt && <small>Unread</small>}</div>
        {item.appName && <small>{item.appName} · {new Date(item.createdAt).toLocaleString(undefined, { timeZone: session.profile.timeZone })}</small>}
        {item.body && <p className="comment-body">{item.body}</p>}
        <div className="inline">
          <button type="button" disabled={busy} onClick={() => void mutate(async () => {
            const target = await api<{ appId: string; recordId: string }>(path + '/' + item.id + '/open', token, json('POST'));
            onRead();
            onOpen(target.appId, target.recordId);
          })}>Open record</button>
          {!item.readAt && <button type="button" disabled={busy} onClick={() => void mark(item.id)}>Mark read</button>}
          <button type="button" disabled={busy} onClick={() => void mutate(async () => {
            await api(path + '/' + item.id + '/read-later', token, json('POST', { later: !item.readLaterAt }));
            setPage(await list());
          })}>{item.readLaterAt ? 'Remove read later' : 'Read later'}</button>
        </div>
      </li>)}</ul>
      {after && <button type="button" onClick={() => setAfter(undefined)}>First page</button>}
      {page.next && <button type="button" onClick={() => setAfter(page.next!)}>Next page</button>}
    </>}
    <EmailPreferences token={token} />
  </section>;
}


// L7 (R7-G): desktop notifications. Polls the unread count on the same
// cadence as useUnread; when it rises and the user enabled the preference
// and granted browser permission, the newest unread notification is shown
// as a desktop notification. Every unsupported or denied path degrades
// silently to in-app presentation.
export function useDesktopNotifications(token: string | undefined, onNotify: () => void) {
  // The latest callback lives in a ref: the polling effect below is keyed
  // on the token ONLY, so ordinary parent re-renders (including the one
  // triggered by the unread-count update itself) can never reset the
  // watcher's baseline (FGJ-CODE-01).
  const notifyRef = useRef(onNotify);
  notifyRef.current = onNotify;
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
        const notice = new Notification(latest.title || 'SuzuBase', { body: latest.body || '' });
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
