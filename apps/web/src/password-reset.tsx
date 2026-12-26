import { useState, type FormEvent } from 'react';
import { ApiError, api, json, message } from './api';
import { LanguageSwitcher, useLanguage } from './i18n';
import { Button } from './design-system/components';
import { IconArrowLeft, SuzuWordmark } from './design-system/icons';

// CORE-B8 (U-02 / P-04): self-service password reset surfaces.
// PasswordResetRequest is reached from the login card's
// "パスワードをお忘れの方" link (normal navigation, no direct-link-only
// delivery); PasswordResetConfirm is where the mailed
// /#reset-password=<sbr1_ token> link lands. The request surface shows
// the same confirmation whether or not the address belongs to an
// account -- the API answers identically by design (anti-enumeration),
// so this surface never has to guess.

function ResetShell({ onBack, children }: { onBack: () => void; children: React.ReactNode }) {
  const { t } = useLanguage();
  return (
    <main className="sb-loginpage">
      <div className="sb-login-top">
        <SuzuWordmark size={24} />
        <span className="sb-publang"><LanguageSwitcher /></span>
      </div>
      <div className="sb-login-col">
        <button type="button" className="sb-backlink" onClick={onBack}>
          <IconArrowLeft size={15} />{t('lhBackToLogin')}
        </button>
        <section className="sb-logincard">
          <h1 className="sb-h1">{t('prTitle')}</h1>
          {children}
        </section>
      </div>
    </main>
  );
}

export function PasswordResetRequest({ onBack }: { onBack: () => void }) {
  const { t } = useLanguage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError('');
    const values = new FormData(event.currentTarget);
    try {
      await api('/auth/password-reset/request', undefined, json('POST', { email: values.get('email') }));
      setSent(true);
    } catch (caught) {
      setError(message(caught));
    } finally {
      setBusy(false);
    }
  }
  if (sent) {
    return <ResetShell onBack={onBack}>
      <p className="sb-body" role="status">{t('prSent')}</p>
    </ResetShell>;
  }
  return <ResetShell onBack={onBack}>
    <p className="sb-body">{t('prRequestIntro')}</p>
    <form className="sb-loginform" onSubmit={(event) => void submit(event)}>
      <label className="sb-login-label">{t('f1Email')}
        <input className="sb-input" name="email" type="email" required autoComplete="email" /></label>
      <Button variant="primary" size="lg" className="sb-login-btn" disabled={busy}>
        {t('prSendLink')}</Button>
    </form>
    {error && <p className="sb-field-error" role="alert">{error}</p>}
  </ResetShell>;
}

export function PasswordResetConfirm({ token, onDone, onBack }: {
  token: string; onDone: () => void; onBack: () => void;
}) {
  const { t } = useLanguage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    if (values.get('newPassword') !== values.get('confirmPassword')) { setError(t('xs3Mismatch')); return; }
    setBusy(true); setError('');
    try {
      await api('/auth/password-reset/confirm', undefined, json('POST', {
        token, newPassword: values.get('newPassword'),
      }));
      onDone();
    } catch (caught) {
      // An invalid / used / expired token is one indistinguishable 401
      // at the API; present it as such instead of the raw server text.
      setError(caught instanceof ApiError && caught.status === 401 ? t('prInvalid') : message(caught));
    } finally {
      setBusy(false);
    }
  }
  // CORE-B8 B8-F2: the shell's back link takes onBack (plain return
  // to the login view); onDone is reserved for a completed reset, so
  // merely leaving this page never shows the "password changed"
  // success notice.
  return <ResetShell onBack={onBack}>
    <p className="sb-body">{t('prConfirmIntro')}</p>
    <form className="sb-loginform" onSubmit={(event) => void submit(event)}>
      <label className="sb-login-label">{t('xs3NewPassword')}
        <input className="sb-input" type="password" name="newPassword" required autoComplete="new-password" /></label>
      <label className="sb-login-label">{t('xs3ConfirmPassword')}
        <input className="sb-input" type="password" name="confirmPassword" required autoComplete="new-password" /></label>
      <Button variant="primary" size="lg" className="sb-login-btn" disabled={busy}>
        {t('prSetPassword')}</Button>
    </form>
    {error && <p className="sb-field-error" role="alert">{error}</p>}
  </ResetShell>;
}
