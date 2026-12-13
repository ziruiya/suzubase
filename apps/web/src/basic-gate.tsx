import { useLanguage } from './i18n';
import { useEffect, useState } from 'react';
import { formatMemberTimestamp, api, json, message, type Profile, type Session } from './api';

// Batch2-A X-S2: BASIC perimeter gate -- tenant administration tab
// (Directory). A shared access password in front of the human ingress; it
// is not a user sign-in. The secret is shown once, right after it is
// generated or replaced, and never again. See docs/secure-access.md.

type View = {
  enabled: boolean; configured: boolean; secretCreatedAt: string | null; secretCreatedBy: string | null;
  version: number; realm: string; trustedCidrs: string[]; failureLimitPerMinute: number;
};
type Member = { id: string; label: string };

const when = (profile: Profile, value: string | null) => value ? formatMemberTimestamp(value, profile) : '-';

export function BasicGatePanel({ session, members }: { session: Session; members: Member[] }) {
  const { t } = useLanguage();
  const { token } = session;
  const [view, setView] = useState<View>();
  const [issued, setIssued] = useState<{ secret: string; username: string }>();
  const [notice, setNotice] = useState('');
  const [problem, setProblem] = useState('');
  useEffect(() => { void api<View>('/tenant/basic-gate', token).then(setView).catch((error) => setProblem(message(error))); }, [token]);
  async function act(operation: () => Promise<View>, done: string) {
    setProblem(''); setNotice(''); setIssued(undefined);
    try { setView(await operation()); setNotice(done); } catch (error) { setProblem(message(error)); }
  }
  async function rotate(reason?: 'rotation' | 'compromised') {
    setProblem(''); setNotice(''); setIssued(undefined);
    try {
      const reply = await api<View & { secret: string; username: string }>('/tenant/basic-gate/secret', token,
        json('POST', { expectedVersion: view!.version, ...(reason && { reason }) }));
      const { secret, username, ...rest } = reply;
      setView(rest);
      setIssued({ secret, username });
    } catch (error) { setProblem(message(error)); }
  }
  if (!view) return problem ? <p role="alert">{problem}</p> : <p role="status">{t('f1Loading')}</p>;
  const by = view.secretCreatedBy ? members.find((member) => member.id === view.secretCreatedBy)?.label ?? view.secretCreatedBy : '-';
  return <div className="stack" aria-label={t('xs2BasicGate')}>
    <p className="muted">{t('xs2Help')}</p>
    {notice && <p role="status">{notice}</p>}
    {problem && <p className="error" role="alert">{problem}</p>}
    <section className="panel stack" aria-label={t('xs2State')}>
      <h3>{t('xs2State')}</h3>
      <p role="status" data-basic-gate={view.enabled ? 'on' : 'off'}>{view.enabled ? t('xs2On') : t('xs2Off')}</p>
      <p>{view.configured ? t('xs2SecretSince', { time: when(session.profile, view.secretCreatedAt), by }) : t('xs2NoSecret')}</p>
      <p className="muted">{view.trustedCidrs.length ? t('xs2Exempt', { cidrs: view.trustedCidrs.join(', ') }) : t('xs2NoExempt')}</p>
      <p className="muted">{t('xs2Limit', { limit: view.failureLimitPerMinute })}</p>
      <div className="inline">
        {view.enabled
          ? <button type="button" onClick={() => void act(() => api('/tenant/basic-gate', token,
            json('PUT', { enabled: false, expectedVersion: view.version })), t('xs2Disabled'))}>{t('xs2Disable')}</button>
          : <button type="button" className="primary" disabled={!view.configured} onClick={() => {
            if (window.confirm(t('xs2EnableConfirm'))) {
              void act(() => api('/tenant/basic-gate', token, json('PUT', { enabled: true, expectedVersion: view.version })), t('xs2Enabled'));
            }
          }}>{t('xs2Enable')}</button>}
      </div>
    </section>
    <section className="panel stack" aria-label={t('xs2Secret')}>
      <h3>{t('xs2Secret')}</h3>
      {issued && <div className="stack" role="alert" aria-label={t('xs2Issued')}>
        <strong>{t('xs2Issued')}</strong>
        <p>{t('xs2IssuedHelp')}</p>
        <p>{t('xs2Username')} <code>{issued.username}</code></p>
        <p>{t('xs2Password')} <code data-basic-secret>{issued.secret}</code></p>
      </div>}
      {!view.configured
        ? <button type="button" className="primary" onClick={() => void rotate()}>{t('xs2Generate')}</button>
        : <div className="inline">
          <button type="button" onClick={() => {
            if (window.confirm(t('xs2RotateConfirm'))) void rotate('rotation');
          }}>{t('xs2Rotate')}</button>
          <button type="button" onClick={() => {
            if (window.confirm(t('xs2CompromisedConfirm'))) void rotate('compromised');
          }}>{t('xs2Compromised')}</button>
          <button type="button" onClick={() => {
            if (window.confirm(t('xs2RevokeConfirm'))) {
              void act(() => api('/tenant/basic-gate/revoke', token, json('POST', { expectedVersion: view.version })), t('xs2Revoked'));
            }
          }}>{t('xs2Revoke')}</button>
        </div>}
      <p className="muted">{t('xs2NoPeriod')}</p>
    </section>
  </div>;
}
