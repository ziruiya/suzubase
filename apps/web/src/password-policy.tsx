import { useLanguage } from './i18n';
import { useEffect, useState, type FormEvent } from 'react';
import { formatMemberTimestamp, api, ApiError, json, message, type Session } from './api';
import { TenantBrand, tenantIdFromToken } from './branding';

// Batch2-A X-S3: tenant password policy panel (Directory tab) and the
// restricted-session password change screen shown after login.

export type RolePolicy = { minimum: number; complexity: boolean; forbidLoginName: boolean; maxAgeDays: number | null; history: number };
type PolicyView = { member: RolePolicy; admin: RolePolicy; expiryGraceUntil: string | null };
type Preview = { expiredMembers: number; expiredAdmins: number; expiredTotal: number; newlyExpired: number };

const recommended: RolePolicy = { minimum: 15, complexity: false, forbidLoginName: true, maxAgeDays: null, history: 5 };
const presets = {
  recommended: { member: recommended, admin: recommended },
  strict: {
    member: { minimum: 15, complexity: true, forbidLoginName: true, maxAgeDays: 180, history: 10 },
    admin: { minimum: 20, complexity: true, forbidLoginName: true, maxAgeDays: 90, history: 12 },
  },
} as const;

const shortens = (before: number | null, after: number | null) => after !== null && (before === null || after < before);

function useRuleLabels() {
  const { t } = useLanguage();
  const labels: Record<string, string> = {
    too_short: t('xs3RuleTooShort'), complexity: t('xs3RuleComplexity'), login_name: t('xs3RuleLoginName'),
    reused: t('xs3RuleReused'), same_as_current: t('xs3RuleSameAsCurrent'),
  };
  return (error: unknown) => {
    if (error instanceof ApiError && Array.isArray(error.body.reasons)) {
      return t('xs3Rejected', { reasons: (error.body.reasons as string[]).map((reason) => labels[reason] ?? reason).join(' / ') });
    }
    return message(error);
  };
}

function RoleEditor({ title, value, onChange, name }: {
  title: string; value: RolePolicy; onChange: (next: RolePolicy) => void; name: 'member' | 'admin';
}) {
  const { t } = useLanguage();
  return <fieldset className="panel stack" aria-label={title} data-role={name}>
    <legend>{title}</legend>
    <label>{t('xs3Minimum')} <input type="number" min={8} max={128} required value={value.minimum}
      onChange={(event) => onChange({ ...value, minimum: Number(event.target.value) })} /></label>
    <label className="option"><input type="checkbox" checked={value.complexity}
      onChange={(event) => onChange({ ...value, complexity: event.target.checked })} /> {t('xs3Complexity')}</label>
    <label className="option"><input type="checkbox" checked={value.forbidLoginName}
      onChange={(event) => onChange({ ...value, forbidLoginName: event.target.checked })} /> {t('xs3ForbidLoginName')}</label>
    <label>{t('xs3MaxAgeDays')} <input type="number" min={1} max={3650} value={value.maxAgeDays ?? ''}
      placeholder={t('xs3Unlimited')}
      onChange={(event) => onChange({ ...value, maxAgeDays: event.target.value === '' ? null : Number(event.target.value) })} /></label>
    <label>{t('xs3History')} <input type="number" min={0} max={24} required value={value.history}
      onChange={(event) => onChange({ ...value, history: Number(event.target.value) })} /></label>
  </fieldset>;
}

export function PasswordPolicyPanel({ session }: { session: Session }) {
  const { t } = useLanguage();
  const { token } = session;
  const [saved, setSaved] = useState<PolicyView>();
  const [member, setMember] = useState<RolePolicy>(recommended);
  const [admin, setAdmin] = useState<RolePolicy>(recommended);
  const [preview, setPreview] = useState<Preview>();
  const [graceDays, setGraceDays] = useState(0);
  const [notice, setNotice] = useState('');
  const [problem, setProblem] = useState('');
  async function load() {
    const view = await api<PolicyView>('/tenant/password-policy', token);
    setSaved(view); setMember(view.member); setAdmin(view.admin); setPreview(undefined);
  }
  useEffect(() => { void load().catch((error) => setProblem(message(error))); }, [token]);
  const shortening = Boolean(saved && (shortens(saved.member.maxAgeDays, member.maxAgeDays)
    || shortens(saved.admin.maxAgeDays, admin.maxAgeDays)));
  function edit(role: 'member' | 'admin', next: RolePolicy) {
    (role === 'member' ? setMember : setAdmin)(next);
    setPreview(undefined); setNotice('');
  }
  function applyPreset(key: string) {
    if (key in presets) {
      const preset = presets[key as keyof typeof presets];
      setMember({ ...preset.member }); setAdmin({ ...preset.admin }); setPreview(undefined);
    }
  }
  async function runPreview() {
    setProblem('');
    try { setPreview(await api<Preview>('/tenant/password-policy/preview', token, json('POST', { member, admin }))); }
    catch (error) { setProblem(message(error)); }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setProblem(''); setNotice('');
    if (shortening && !preview) { setProblem(t('xs3ShorteningNotice')); return; }
    try {
      const view = await api<PolicyView>('/tenant/password-policy', token, json('PUT', {
        member, admin,
        ...(shortening && { previewedExpiredCount: preview!.expiredTotal, graceDays }),
      }));
      setSaved(view); setMember(view.member); setAdmin(view.admin); setPreview(undefined);
      setNotice(t('xs3Saved'));
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) setPreview(undefined);
      setProblem(message(error));
    }
  }
  // The editor appears only after the stored policy has loaded, so a
  // preset chosen early can never be overwritten by the initial load.
  if (!saved) return problem ? <p role="alert">{problem}</p> : <p role="status">{t('f1Loading')}</p>;
  return <form className="stack" onSubmit={(event) => void submit(event)} aria-label={t('xs3PasswordPolicy')}>
    <p className="muted">{t('xs3PolicyHelp')}</p>
    <label>{t('xs3Preset')} <select defaultValue="" onChange={(event) => { applyPreset(event.target.value); event.target.value = ''; }}>
      <option value="">{t('xs3PresetChoose')}</option>
      <option value="recommended">{t('xs3PresetRecommended')}</option>
      <option value="strict">{t('xs3PresetStrict')}</option>
    </select></label>
    <div className="inline">
      <RoleEditor name="member" title={t('xs3MemberPolicy')} value={member} onChange={(next) => edit('member', next)} />
      <RoleEditor name="admin" title={t('xs3AdminPolicy')} value={admin} onChange={(next) => edit('admin', next)} />
    </div>
    {saved?.expiryGraceUntil && <p className="muted">{t('xs3GraceUntil', { time: formatMemberTimestamp(saved.expiryGraceUntil, session.profile) })}</p>}
    {shortening && <div className="panel stack">
      <p>{t('xs3ShorteningNotice')}</p>
      <button type="button" onClick={() => void runPreview()}>{t('xs3Preview')}</button>
      {preview && <p role="status">{t('xs3PreviewResult', {
        total: preview.expiredTotal, members: preview.expiredMembers, admins: preview.expiredAdmins, newly: preview.newlyExpired,
      })}</p>}
      <label>{t('xs3GraceDays')} <input type="number" min={0} max={365} value={graceDays}
        onChange={(event) => setGraceDays(Number(event.target.value))} /></label>
    </div>}
    {notice && <p role="status">{notice}</p>}
    {problem && <p role="alert">{problem}</p>}
    <button className="primary" disabled={shortening && !preview}>{t('xs3Save')}</button>
  </form>;
}

/**
 * Restricted session screen: the only thing a password-expired or
 * must-change session can do (besides TOTP and signing out) is set a new
 * password. On success the server returns a fresh full session.
 */
export function ChangePasswordRequired({ token, reason, onChanged, onCancel }: {
  token: string; reason: 'must_change' | 'expired';
  onChanged: (accessToken: string) => Promise<void>; onCancel: () => void;
}) {
  const { t } = useLanguage();
  const explain = useRuleLabels();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    if (values.get('newPassword') !== values.get('confirmPassword')) { setError(t('xs3Mismatch')); return; }
    setBusy(true); setError('');
    try {
      const result = await api<{ accessToken: string }>('/auth/password', token, json('POST', {
        currentPassword: values.get('currentPassword'), newPassword: values.get('newPassword'),
      }));
      await onChanged(result.accessToken);
    } catch (caught) {
      setError(explain(caught));
    } finally {
      setBusy(false);
    }
  }
  return <main className="login">
    <section className="panel stack">
      <TenantBrand tenantId={tenantIdFromToken(token)} />
      <h1>{t('xs3ChangeTitle')}</h1>
      <p role="status">{reason === 'expired' ? t('xs3ReasonExpired') : t('xs3ReasonMustChange')}</p>
      <form className="stack" onSubmit={(event) => void submit(event)}>
        <label>{t('f1CurrentPassword')} <input type="password" name="currentPassword" required autoComplete="current-password" /></label>
        <label>{t('xs3NewPassword')} <input type="password" name="newPassword" required autoComplete="new-password" /></label>
        <label>{t('xs3ConfirmPassword')} <input type="password" name="confirmPassword" required autoComplete="new-password" /></label>
        <button className="primary" disabled={busy}>{t('xs3ChangeSubmit')}</button>
      </form>
      {error && <p className="error" role="alert">{error}</p>}
      <button type="button" onClick={onCancel}>{t('f1Logout')}</button>
    </section>
  </main>;
}
