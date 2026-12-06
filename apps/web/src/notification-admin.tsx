import { useLanguage } from './i18n';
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
  const { t } = useLanguage();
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
      setNotice(disabled ? t('f1TenantEmailDisabled') : t('f1TenantEmailEnabled'));
    } catch (error) {
      setError(message(error));
    } finally { setBusy(false); }
  }

  return <section className="stack" aria-label={t('f1NotificationSettings')}>
    <div className="inline spread"><h2>{t('f1NotificationSettings')}</h2><button type="button" onClick={back}>{t('f1Back')}</button></div>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <fieldset className="stack">
      <legend>{t('f1TenantEmail')}</legend>
      <label className="option"><input type="checkbox" disabled={!settings || busy}
        checked={settings?.notificationEmailDisabled ?? false}
        onChange={(event) => void setKillSwitch(event.target.checked)} />
        {t('f1DisableTenantEmail')}</label>
    </fieldset>
    <EmailPreferences token={token} />
    <fieldset className="stack">
      <legend>{t('f1PerAppRules')}</legend>
      <p>{t('f1PerAppRulesHelp')}</p>
      <ul className="plain stack">{apps.map((app) => <li className="panel inline spread" key={app.id}>
        <strong>{app.name}</strong>
        <span className="inline">
          <button type="button" onClick={() => onJump(app.id, 'Notifications')}>{t('f1NoticeRules')}</button>
          <button type="button" onClick={() => onJump(app.id, 'Automation')}>{t('f1AutomationReminders')}</button>
        </span>
      </li>)}</ul>
      {!apps.length && <p>{t('f1NoApps')}</p>}
    </fieldset>
  </section>;
}
