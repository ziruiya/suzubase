import { useLanguage } from './i18n';
import { useEffect, useState, type FormEvent } from 'react';
import { api, json, message } from './api';

// B2-C X-M1-L: the member's own locale (language + display time zone).
// Saving a language also switches the current UI immediately; the
// display time zone falls back to the tenant system zone when cleared.
function LocaleSection({ token }: { token: string }) {
  const { t, choose } = useLanguage();
  const [language, setLanguage] = useState<'ja' | 'zh'>('ja');
  const [timeFormat, setTimeFormat] = useState<'' | '12h' | '24h'>('');
  const [timeZone, setTimeZone] = useState('');
  const [systemTimeZone, setSystemTimeZone] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    let active = true;
    api<{ language?: 'ja' | 'zh'; displayTimeZone?: string | null; systemTimeZone?: string; memberTimeFormat?: '12h' | '24h' | null }>('/auth/profile', token)
      .then((profile) => {
        if (!active) return;
        if (profile.language) setLanguage(profile.language);
        setTimeZone(profile.displayTimeZone ?? '');
        setSystemTimeZone(profile.systemTimeZone ?? '');
        setTimeFormat(profile.memberTimeFormat ?? '');
      })
      .catch((error) => { if (active) setError(message(error)); });
    return () => { active = false; };
  }, [token]);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(''); setNotice('');
    try {
      const next = await api<{ language: 'ja' | 'zh'; timeZone: string }>('/auth/profile/locale', token, json('PUT', {
        language, displayTimeZone: timeZone.trim() ? timeZone.trim() : null,
        timeFormat: timeFormat === '' ? null : timeFormat,
      }));
      choose(next.language);
      setNotice(t('f1DirectorySaved'));
    } catch (error) {
      setError(message(error));
    }
  }
  return <form className="stack" onSubmit={(event) => void save(event)}>
    <h2>{t('b2cPersonalLocale')}</h2>
    {notice && <p role="status">{notice}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    <label>{t('b2cLanguage')} <select value={language} onChange={(event) => setLanguage(event.target.value as 'ja' | 'zh')}>
      <option value="ja">日本語</option><option value="zh">简体中文</option></select></label>
    <label>{t('b2cDisplayTimeZone')} <input value={timeZone} placeholder={systemTimeZone}
      onChange={(event) => setTimeZone(event.target.value)} /></label>
    <label>{t('n4TimeFormat')} <select value={timeFormat} onChange={(event) => setTimeFormat(event.target.value as '' | '12h' | '24h')}>
      <option value="">—</option>
      <option value="24h">{t('n4TimeFormat24')}</option>
      <option value="12h">{t('n4TimeFormat12')}</option></select></label>
    <button>{t('b2cSaveLocale')}</button>
  </form>;
}

export function AccountSecurity({ token, close, signInAgain }: {
  token: string;
  close: () => void;
  signInAgain: () => void;
}) {
  const { t } = useLanguage();
  const [enabled, setEnabled] = useState<boolean>();
  const [secret, setSecret] = useState('');
  const [codes, setCodes] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void api<{ enabled: boolean }>('/auth/totp', token)
      .then((result) => { if (active) setEnabled(result.enabled); })
      .catch((error) => { if (active) setError(message(error)); });
    return () => { active = false; };
  }, [token]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const password = values.get('password');
    const factor = values.get('factor');
    setBusy(true);
    setError('');
    try {
      if (enabled) {
        await api('/auth/totp/disable', token, json('POST', { password, factor }));
        signInAgain();
      } else if (secret) {
        const result = await api<{ recoveryCodes: string[] }>('/auth/totp/enable', token, json('POST', { password, factor }));
        setSecret('');
        setCodes(result.recoveryCodes);
      } else {
        const result = await api<{ secret: string }>('/auth/totp/enrollment', token, json('POST', { password }));
        setSecret(result.secret);
      }
      form.reset();
    } catch (error) {
      setError(message(error));
    } finally {
      setBusy(false);
    }
  }

  return <section className="panel stack">
    <h1>{t('f1AccountSecurity')}</h1>
    <LocaleSection token={token} />
    {codes.length > 0 ? <>
      <h2>{t('f1RecoveryCodes')}</h2>
      <p>{t('f1RecoveryCodesHelp')}</p>
      <ul>{codes.map((code) => <li key={code}><code>{code}</code></li>)}</ul>
      <button onClick={signInAgain}>{t('f1SignInAgain')}</button>
    </> : <>
      <button onClick={close}>{t('f1Back')}</button>
      {enabled !== undefined && <form className="stack" onSubmit={(event) => void submit(event)}>
        <p>{enabled ? t('f1TotpEnabled') : t('f1TotpDisabled')}</p>
        {secret && <>
          <p>{t('f1TotpKeyHelp')}</p>
          <code>{secret}</code>
          <button type="button" onClick={() => setSecret('')} disabled={busy}>{t('f1StartOver')}</button>
        </>}
        <label>{t('f1CurrentPassword')} <input name="password" type="password" autoComplete="current-password" required /></label>
        {(secret || enabled) && <label>{enabled ? t('f1AuthenticatorOrRecovery') : t('f1AuthenticatorCode')}
          <input name="factor" autoComplete="one-time-code" required />
        </label>}
        <button disabled={busy}>{enabled ? t('f1DisableTotp') : secret ? t('f1ConfirmTotp') : t('f1SetupTotp')}</button>
      </form>}
    </>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
