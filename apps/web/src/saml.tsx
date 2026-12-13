import { useLanguage } from './i18n';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { formatMemberTimestamp, api, json, message, type Profile, type Session } from './api';
import { TenantBrand } from './branding';
import { ChangePasswordRequired } from './password-policy';

// Batch2-A W3: SAML SSO -- the tenant administration tab (Directory) and
// the sign-in step the SPA runs after the ACS hands it a one-time code.

type NameIdFormat = 'emailAddress' | 'persistent' | 'unspecified';
type Certificate = {
  slot: 'current' | 'next'; fingerprintSha256: string; notBefore: string; notAfter: string;
  activatedAt: string; revokedAt: string | null; usable: boolean;
};
type SamlView = {
  enabled: boolean; idpEntityId: string | null; idpSsoUrl: string | null; nameIdFormat: NameIdFormat;
  enforceSamlOnly: boolean; publicBaseUrl: string | null; postLogoutRedirectUrl: string | null;
  breakGlassAllowedCidrs: string[]; securityContactUserId: string | null; version: number; clockSkewMs: number;
  serviceProvider: { entityId: string; acsUrl: string; loginUrl: string; metadataUrl: string } | null;
  certificates: Certificate[]; breakGlassUserIds: string[];
};
type Member = { id: string; label: string; isAdmin: boolean; disabledAt: string | null };
type Link = { userId: string; nameId: string; createdAt: string };

const when = (profile: Profile, value: string | null) => value ? formatMemberTimestamp(value, profile) : '-';
const blank = (value: FormDataEntryValue | null) => String(value ?? '').trim() || null;

export function SamlPanel({ session, members }: { session: Session; members: Member[] }) {
  const { t } = useLanguage();
  const { token } = session;
  const [view, setView] = useState<SamlView>();
  const [links, setLinks] = useState<Link[]>([]);
  const [notice, setNotice] = useState('');
  const [problem, setProblem] = useState('');
  const admins = members.filter((member) => member.isAdmin && !member.disabledAt);
  const label = (id: string) => members.find((member) => member.id === id)?.label ?? id;
  async function load() {
    setView(await api<SamlView>('/tenant/saml', token));
    setLinks((await api<{ links: Link[] }>('/tenant/saml/identity-links', token)).links);
  }
  useEffect(() => { void load().catch((error) => setProblem(message(error))); }, [token]);
  async function act(operation: () => Promise<unknown>, done = t('w3Saved')) {
    setProblem(''); setNotice('');
    try { await operation(); await load(); setNotice(done); } catch (error) { setProblem(message(error)); }
  }
  function saveConfig(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    if (data.has('enforceSamlOnly') && !view!.enforceSamlOnly && !window.confirm(t('w3EnforceConfirm'))) return;
    void act(() => api('/tenant/saml', token, json('PUT', {
      enabled: data.has('enabled'), idpEntityId: blank(data.get('idpEntityId')), idpSsoUrl: blank(data.get('idpSsoUrl')),
      nameIdFormat: data.get('nameIdFormat'), enforceSamlOnly: data.has('enforceSamlOnly'),
      publicBaseUrl: blank(data.get('publicBaseUrl')), postLogoutRedirectUrl: blank(data.get('postLogoutRedirectUrl')),
      breakGlassAllowedCidrs: String(data.get('breakGlassAllowedCidrs') ?? '').split(/\s+/).filter(Boolean),
      securityContactUserId: blank(data.get('securityContactUserId')), expectedVersion: view!.version,
    })));
  }
  function registerCertificate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    void act(() => api('/tenant/saml/certificates', token, json('PUT', {
      slot: data.get('slot'), certificatePem: String(data.get('certificatePem') ?? ''),
    })).then(() => form.reset()));
  }
  function addLink(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    void act(() => api('/tenant/saml/identity-links', token, json('PUT', {
      userId: data.get('userId'), nameId: String(data.get('nameId') ?? ''),
    })).then(() => form.reset()));
  }
  if (!view) return problem ? <p role="alert">{problem}</p> : <p role="status">{t('f1Loading')}</p>;
  return <div className="stack" aria-label={t('w3Saml')}>
    <p className="muted">{t('w3SamlHelp')}</p>
    {view.serviceProvider ? <dl className="panel stack" aria-label={t('w3ServiceProvider')}>
      <dt>{t('w3SpEntityId')}</dt><dd><code>{view.serviceProvider.entityId}</code></dd>
      <dt>{t('w3AcsUrl')}</dt><dd><code>{view.serviceProvider.acsUrl}</code></dd>
      <dt>{t('w3LoginUrl')}</dt><dd><code>{view.serviceProvider.loginUrl}</code></dd>
      <dt>{t('w3MetadataUrl')}</dt><dd><a href={view.serviceProvider.metadataUrl} target="_blank" rel="noreferrer">{view.serviceProvider.metadataUrl}</a></dd>
    </dl> : <p className="muted">{t('w3NoPublicBase')}</p>}
    <form className="panel stack" onSubmit={saveConfig} aria-label={t('w3IdpSettings')} key={view.version}>
      <label className="option"><input type="checkbox" name="enabled" defaultChecked={view.enabled} /> {t('w3Enabled')}</label>
      <label>{t('w3IdpEntityId')} <input name="idpEntityId" defaultValue={view.idpEntityId ?? ''} maxLength={1024} /></label>
      <label>{t('w3IdpSsoUrl')} <input name="idpSsoUrl" type="url" defaultValue={view.idpSsoUrl ?? ''} /></label>
      <label>{t('w3NameIdFormat')} <select name="nameIdFormat" defaultValue={view.nameIdFormat}>
        <option value="emailAddress">emailAddress</option>
        <option value="persistent">persistent</option>
        <option value="unspecified">unspecified</option>
      </select></label>
      <label>{t('w3PublicBaseUrl')} <input name="publicBaseUrl" type="url" defaultValue={view.publicBaseUrl ?? ''} placeholder="https://" /></label>
      <label>{t('w3PostLogoutUrl')} <input name="postLogoutRedirectUrl" type="url" defaultValue={view.postLogoutRedirectUrl ?? ''} /></label>
      <label className="option"><input type="checkbox" name="enforceSamlOnly" defaultChecked={view.enforceSamlOnly} /> {t('w3Enforce')}</label>
      <p className="muted">{t('w3EnforceHelp')}</p>
      <label>{t('w3BreakGlassCidrs')} <textarea name="breakGlassAllowedCidrs" rows={3}
        defaultValue={view.breakGlassAllowedCidrs.join('\n')} placeholder="203.0.113.0/24" /></label>
      <label>{t('w3SecurityContact')} <select name="securityContactUserId" defaultValue={view.securityContactUserId ?? ''}>
        <option value="">{t('w3AllAdmins')}</option>
        {admins.map((admin) => <option key={admin.id} value={admin.id}>{admin.label}</option>)}
      </select></label>
      <p className="muted">{t('w3ClockSkew', { ms: view.clockSkewMs })}</p>
      <button className="primary">{t('w3Save')}</button>
    </form>
    <section className="panel stack" aria-label={t('w3Certificates')}>
      <h3>{t('w3Certificates')}</h3>
      {(['current', 'next'] as const).map((slot) => {
        const certificate = view.certificates.find((entry) => entry.slot === slot);
        return <div key={slot} className="stack" data-slot={slot}>
          <strong>{slot === 'current' ? t('w3SlotCurrent') : t('w3SlotNext')}</strong>
          {certificate ? <>
            <code>{certificate.fingerprintSha256}</code>
            <span>{t('w3Validity', { from: when(session.profile, certificate.notBefore), to: when(session.profile, certificate.notAfter) })}</span>
            <span>{t('w3Activated', { time: when(session.profile, certificate.activatedAt) })}</span>
            <span role="status">{certificate.revokedAt ? t('w3Revoked', { time: when(session.profile, certificate.revokedAt) })
              : certificate.usable ? t('w3Usable') : t('w3NotUsable')}</span>
            {!certificate.revokedAt && <button type="button" onClick={() => {
              if (window.confirm(t('w3RevokeConfirm'))) {
                void act(() => api('/tenant/saml/certificates/revoke', token, json('POST', { slot })));
              }
            }}>{t('w3Revoke')}</button>}
          </> : <span className="muted">{t('w3SlotEmpty')}</span>}
        </div>;
      })}
      <form className="stack" onSubmit={registerCertificate}>
        <label>{t('w3Slot')} <select name="slot" defaultValue="current">
          <option value="current">{t('w3SlotCurrent')}</option>
          <option value="next">{t('w3SlotNext')}</option>
        </select></label>
        <label>{t('w3CertificatePem')} <textarea name="certificatePem" rows={6} required placeholder="-----BEGIN CERTIFICATE-----" /></label>
        <button>{t('w3RegisterCertificate')}</button>
      </form>
    </section>
    <section className="panel stack" aria-label={t('w3BreakGlass')}>
      <h3>{t('w3BreakGlass')}</h3>
      <p className="muted">{t('w3BreakGlassHelp')}</p>
      {admins.map((admin) => {
        const marked = view.breakGlassUserIds.includes(admin.id);
        return <label key={admin.id} className="option"><input type="checkbox" checked={marked}
          onChange={() => void act(() => api('/tenant/saml/break-glass/' + admin.id, token, json('PUT', { breakGlass: !marked })))} /> {admin.label}</label>;
      })}
    </section>
    {view.nameIdFormat === 'persistent' && <section className="panel stack" aria-label={t('w3PersistentLinks')}>
      <h3>{t('w3PersistentLinks')}</h3>
      <p className="muted">{t('w3PersistentHelp')}</p>
      <ul>{links.map((link) => <li key={link.userId}>{label(link.userId)} — <code>{link.nameId}</code>{' '}
        <button type="button" onClick={() => void act(() => api('/tenant/saml/identity-links/' + link.userId, token, { method: 'DELETE' }))}>{t('w3Unlink')}</button></li>)}</ul>
      <form className="inline" onSubmit={addLink}>
        <select name="userId" required>{members.filter((member) => !member.disabledAt).map((member) =>
          <option key={member.id} value={member.id}>{member.label}</option>)}</select>
        <input name="nameId" required maxLength={1024} placeholder="NameID" aria-label="NameID" />
        <button>{t('w3Link')}</button>
      </form>
    </section>}
    {notice && <p role="status">{notice}</p>}
    {problem && <p role="alert">{problem}</p>}
  </div>;
}

type ExchangeResult = { secondFactorRequired: true }
  | { accessToken: string; expiresIn: number; passwordChangeRequired?: true; reason?: 'must_change' | 'expired' };

/**
 * After the ACS: exchange the one-time code. A TOTP-protected
 * administrator answers the local TOTP challenge here before any session
 * exists; a restricted (password) state goes to the change-password screen.
 */
export function SamlHandoff({ tenantId, code, onSession, onFailed }: {
  tenantId: string; code: string; onSession: (accessToken: string) => Promise<void>; onFailed: (reason: string | null) => void;
}) {
  const { t } = useLanguage();
  const [challenge, setChallenge] = useState(false);
  const [restricted, setRestricted] = useState<{ token: string; reason: 'must_change' | 'expired' }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const started = useRef(false);
  async function run(factor?: string) {
    const result = await api<ExchangeResult>('/auth/saml/exchange', undefined, json('POST', {
      tenantId, code, ...(factor && { factor }),
    }));
    if ('secondFactorRequired' in result) { setChallenge(true); return; }
    if (result.passwordChangeRequired) { setRestricted({ token: result.accessToken, reason: result.reason ?? 'must_change' }); return; }
    await onSession(result.accessToken);
  }
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void run().catch((caught) => onFailed(message(caught)));
  }, []);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError('');
    try { await run(String(new FormData(event.currentTarget).get('factor') ?? '')); }
    catch (caught) { setError(message(caught)); }
    finally { setBusy(false); }
  }
  if (restricted) {
    return <ChangePasswordRequired token={restricted.token} reason={restricted.reason} onChanged={onSession}
      onCancel={() => onFailed(null)} />;
  }
  return <main className="login">
    <section className="panel stack">
      <TenantBrand tenantId={tenantId} />
      <h1>{t('w3SsoSignIn')}</h1>
      {challenge ? <form className="stack" onSubmit={(event) => void submit(event)}>
        <p>{t('w3TotpAfterSso')}</p>
        <label>{t('f1MfaCode')} <input name="factor" required autoComplete="one-time-code" autoFocus /></label>
        <button className="primary" disabled={busy}>{busy ? t('f1SigningIn') : t('f1Login')}</button>
      </form> : <p role="status">{t('f1SigningIn')}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <button type="button" onClick={() => onFailed(null)}>{t('f1Logout')}</button>
    </section>
  </main>;
}
