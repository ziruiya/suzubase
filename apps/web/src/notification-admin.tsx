import { useEffect, useState } from 'react';
import { api, json, message, type AppSummary, type Session } from './api';
import { EmailPreferences } from './notification-center';

// R6 Q5: one tenant-level notification settings surface. The underlying
// rules stay where they live (per-app notification rules, automation
// rules incl. scheduled/reminder triggers); this page links straight to
// them, and hosts the tenant mail kill switch plus personal mail
// preferences on the same screen.
type TenantSettings = {
  timeZone: string; localDrafts: boolean; allowAppCreation: boolean;
  passwordMinimum: number; passwordComplexity: boolean; notificationEmailDisabled: boolean;
};

export function NotificationAdmin({ session, back, onJump }: {
  session: Session;
  back: () => void;
  onJump: (appId: string, tab: 'Notifications' | 'Automation') => void;
}) {
  const { token } = session;
  const [settings, setSettings] = useState<TenantSettings>();
  const [apps, setApps] = useState<AppSummary[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const abort = new AbortController();
    void api<{ settings: TenantSettings }>('/tenant/directory', token, { signal: abort.signal })
      .then((value) => { if (!abort.signal.aborted) setSettings(value.settings); })
      .catch((error) => { if (!abort.signal.aborted) setError(message(error)); });
    void api<AppSummary[]>('/apps', token, { signal: abort.signal })
      .then((value) => { if (!abort.signal.aborted) setApps(value); })
      .catch(() => undefined);
    return () => abort.abort();
  }, [token]);

  async function setKillSwitch(disabled: boolean) {
    if (!settings) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const next = { ...settings, notificationEmailDisabled: disabled };
      await api('/tenant/settings', token, json('PUT', next));
      setSettings(next);
      setNotice(disabled ? 'Notification email is now disabled for the whole tenant.' : 'Notification email is enabled again.');
    } catch (error) {
      setError(message(error));
    } finally { setBusy(false); }
  }

  return <section className="stack" aria-label="Notification settings">
    <div className="inline spread"><h2>Notification settings</h2><button type="button" onClick={back}>Back</button></div>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <fieldset className="stack">
      <legend>Tenant-wide email</legend>
      <label className="option"><input type="checkbox" disabled={!settings || busy}
        checked={settings?.notificationEmailDisabled ?? false}
        onChange={(event) => void setKillSwitch(event.target.checked)} />
        Disable all notification email for this tenant (in-app notifications keep working)</label>
    </fieldset>
    <EmailPreferences token={token} />
    <fieldset className="stack">
      <legend>Per-app notification rules</legend>
      <p>App notifications, automation notifications and reminders are configured per app.
        Use the shortcuts below to jump straight to the owning settings tab.</p>
      <ul className="plain stack">{apps.map((app) => <li className="panel inline spread" key={app.id}>
        <strong>{app.name}</strong>
        <span className="inline">
          <button type="button" onClick={() => onJump(app.id, 'Notifications')}>Notification rules</button>
          <button type="button" onClick={() => onJump(app.id, 'Automation')}>Automation &amp; reminders</button>
        </span>
      </li>)}</ul>
      {!apps.length && <p>No applications</p>}
    </fieldset>
  </section>;
}
