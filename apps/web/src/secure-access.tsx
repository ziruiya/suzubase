import { useLanguage } from './i18n';
import { useEffect, useState, type FormEvent } from 'react';
import { formatMemberTimestamp, api, json, message, type Profile, type Session } from './api';

// Batch2-A X-S1: Secure Access (client certificates) -- tenant
// administration tab (Directory). Admission policy, tenant CA trust
// anchors (public certificates only) and user device certificates.
// See docs/secure-access.md.

type Anchor = {
  id: string; label: string; fingerprintSha256: string; subject: string; notBefore: string; notAfter: string;
  certificatePem: string; status: 'active' | 'revoked'; revokedAt: string | null; createdAt: string; usable: boolean;
};
type View = {
  mode: 'off' | 'ip_or_certificate'; trustedCidrs: string[]; maxCertificatesPerUser: number; hardCertificateLimit: number;
  defaultValidityDays: number; version: number; fingerprintHeader: string; anchors: Anchor[];
};
type Certificate = {
  id: string; userId: string; anchorId: string; deviceLabel: string; serialNumber: string; fingerprintSha256: string;
  subject: string; issuedAt: string; expiresAt: string; lastUsedAt: string | null; revokedAt: string | null;
  revokeReason: 'admin' | 'member_disabled' | null; status: 'active' | 'revoked' | 'expired' | 'anchor_inactive';
};
type Member = { id: string; label: string; isAdmin: boolean; disabledAt: string | null };

const when = (profile: Profile, value: string | null) => value ? formatMemberTimestamp(value, profile) : '-';

export function SecureAccessPanel({ session, members }: { session: Session; members: Member[] }) {
  const { t } = useLanguage();
  const { token } = session;
  const [view, setView] = useState<View>();
  const [certificates, setCertificates] = useState<Certificate[]>([]);
  const [notice, setNotice] = useState('');
  const [problem, setProblem] = useState('');
  const label = (id: string) => members.find((member) => member.id === id)?.label ?? id;
  async function load() {
    setView(await api<View>('/tenant/secure-access', token));
    setCertificates((await api<{ certificates: Certificate[] }>('/tenant/secure-access/certificates', token)).certificates);
  }
  useEffect(() => { void load().catch((error) => setProblem(message(error))); }, [token]);
  async function act(operation: () => Promise<unknown>, done = t('xs1Saved')) {
    setProblem(''); setNotice('');
    try { await operation(); await load(); setNotice(done); } catch (error) { setProblem(message(error)); }
  }
  function savePolicy(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const mode = data.get('mode');
    if (mode === 'ip_or_certificate' && view!.mode === 'off' && !window.confirm(t('xs1EnableConfirm'))) return;
    void act(() => api('/tenant/secure-access', token, json('PUT', {
      mode, trustedCidrs: String(data.get('trustedCidrs') ?? '').split(/\s+/).filter(Boolean),
      maxCertificatesPerUser: Number(data.get('maxCertificatesPerUser')), expectedVersion: view!.version,
    })));
  }
  function addAnchor(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    void act(() => api('/tenant/secure-access/anchors', token, json('POST', {
      label: String(data.get('label') ?? ''), certificatePem: String(data.get('certificatePem') ?? ''),
    })).then(() => form.reset()));
  }
  function registerCertificate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const days = String(data.get('validityDays') ?? '').trim();
    void act(() => api('/tenant/secure-access/certificates', token, json('POST', {
      userId: data.get('userId'), deviceLabel: String(data.get('deviceLabel') ?? ''),
      certificatePem: String(data.get('certificatePem') ?? ''), ...(days && { validityDays: Number(days) }),
    })).then(() => form.reset()));
  }
  if (!view) return problem ? <p role="alert">{problem}</p> : <p role="status">{t('f1Loading')}</p>;
  const statusText = (certificate: Certificate) => ({
    active: t('xs1StatusActive'), revoked: certificate.revokeReason === 'member_disabled' ? t('xs1StatusRevokedDisabled') : t('xs1StatusRevoked'),
    expired: t('xs1StatusExpired'), anchor_inactive: t('xs1StatusAnchorInactive'),
  })[certificate.status];
  return <div className="stack" aria-label={t('xs1SecureAccess')}>
    <p className="muted">{t('xs1Help')}</p>
    {notice && <p role="status">{notice}</p>}
    {problem && <p className="error" role="alert">{problem}</p>}
    <form className="panel stack" onSubmit={savePolicy} aria-label={t('xs1Policy')} key={view.version}>
      <h3>{t('xs1Policy')}</h3>
      <label>{t('xs1Mode')} <select name="mode" defaultValue={view.mode}>
        <option value="off">{t('xs1ModeOff')}</option>
        <option value="ip_or_certificate">{t('xs1ModeIpOrCertificate')}</option>
      </select></label>
      <label>{t('xs1TrustedCidrs')} <textarea name="trustedCidrs" rows={3} defaultValue={view.trustedCidrs.join('\n')}
        placeholder="203.0.113.0/24" /></label>
      <label>{t('xs1Limit', { hard: view.hardCertificateLimit })} <input name="maxCertificatesPerUser" type="number" min={1}
        max={view.hardCertificateLimit} required defaultValue={view.maxCertificatesPerUser} /></label>
      <p className="muted">{t('xs1LockoutHelp')}</p>
      <button className="primary">{t('xs1SavePolicy')}</button>
    </form>
    <section className="panel stack" aria-label={t('xs1Anchors')}>
      <h3>{t('xs1Anchors')}</h3>
      <p className="muted">{t('xs1AnchorsHelp')}</p>
      <ul className="stack">{view.anchors.map((anchor) => <li key={anchor.id} data-anchor={anchor.id}>
        <strong>{anchor.label}</strong> <span className="muted">{anchor.subject}</span><br />
        <code>{anchor.fingerprintSha256}</code><br />
        <span>{t('xs1Validity', { from: when(session.profile, anchor.notBefore), to: when(session.profile, anchor.notAfter) })}</span>{' '}
        <span role="status">{anchor.status === 'revoked' ? t('xs1Revoked', { time: when(session.profile, anchor.revokedAt) })
          : anchor.usable ? t('xs1AnchorActive') : t('xs1StatusExpired')}</span>{' '}
        {anchor.status === 'active' && <button type="button" onClick={() => {
          if (window.confirm(t('xs1RevokeAnchorConfirm'))) {
            void act(() => api('/tenant/secure-access/anchors/' + anchor.id + '/revoke', token, json('POST')));
          }
        }}>{t('xs1Revoke')}</button>}
      </li>)}</ul>
      {!view.anchors.length && <p className="muted">{t('xs1NoAnchors')}</p>}
      <form className="stack" onSubmit={addAnchor}>
        <label>{t('xs1AnchorLabel')} <input name="label" required maxLength={200} /></label>
        <label>{t('xs1CaCertificate')} <textarea name="certificatePem" rows={6} required placeholder="-----BEGIN CERTIFICATE-----" /></label>
        <button>{t('xs1AddAnchor')}</button>
      </form>
    </section>
    <section className="panel stack" aria-label={t('xs1Devices')}>
      <h3>{t('xs1Devices')}</h3>
      <table><thead><tr>
        <th>{t('xs1User')}</th><th>{t('xs1DeviceLabel')}</th><th>{t('xs1Serial')}</th><th>{t('xs1Expires')}</th>
        <th>{t('xs1LastUsed')}</th><th>{t('xs1Status')}</th><th />
      </tr></thead><tbody>{certificates.map((certificate) => <tr key={certificate.id} data-certificate={certificate.id}>
        <td>{label(certificate.userId)}</td>
        <td>{certificate.deviceLabel}</td>
        <td><code title={certificate.fingerprintSha256}>{certificate.serialNumber}</code></td>
        <td>{when(session.profile, certificate.expiresAt)}</td>
        <td>{when(session.profile, certificate.lastUsedAt)}</td>
        <td>{statusText(certificate)}</td>
        <td>{!certificate.revokedAt && <button type="button" onClick={() => {
          if (window.confirm(t('xs1RevokeConfirm'))) {
            void act(() => api('/tenant/secure-access/certificates/' + certificate.id + '/revoke', token, json('POST')));
          }
        }}>{t('xs1Revoke')}</button>}</td>
      </tr>)}</tbody></table>
      {!certificates.length && <p className="muted">{t('xs1NoDevices')}</p>}
      <form className="stack" onSubmit={registerCertificate} aria-label={t('xs1RegisterDevice')}>
        <label>{t('xs1User')} <select name="userId" required>{members.filter((member) => !member.disabledAt).map((member) =>
          <option key={member.id} value={member.id}>{member.label}</option>)}</select></label>
        <label>{t('xs1DeviceLabel')} <input name="deviceLabel" required maxLength={200} /></label>
        <label>{t('xs1DeviceCertificate')} <textarea name="certificatePem" rows={6} required placeholder="-----BEGIN CERTIFICATE-----" /></label>
        <label>{t('xs1ValidityDays', { days: view.defaultValidityDays })} <input name="validityDays" type="number" min={1}
          max={view.defaultValidityDays} placeholder={String(view.defaultValidityDays)} /></label>
        <p className="muted">{t('xs1ParsedHelp')}</p>
        <button>{t('xs1RegisterDevice')}</button>
      </form>
    </section>
  </div>;
}
