/* B2 (UI redesign): the public front door (R3 §2.1 P-01) and the login
   help surface (P-04). The landing replaces the former sample-only panel:
   it is the unauthenticated surface whenever the public sample site is
   enabled; deployments without the sample site keep the direct login
   surface (Root decides). Visual contract: Contract C V1.1 C-P01/C-P02 —
   graphite primary, brand yellow only on the hero title mark (Y-02) and
   the brand mark itself (Y-01). The demo block is the single demo entry
   (R3 §2.9); Turnstile is deferred until the visitor asks to enter, and
   its container is reserved up front so the layout never jumps (M-05).
   The verification mechanism itself is unchanged (R3 §6 invariant 6). */
import { useRef, useState } from 'react';
import { api, json, message, type Profile, type Session } from './api';
import { LanguageSwitcher, useLanguage } from './i18n';
import { Turnstile, type SampleInfo } from './turnstile';
import { Button, StatusChip } from './design-system/components';
import { IconArrowLeft, IconBuilding, IconFileText, IconMessages, IconUsers, SuzuBlock, SuzuWordmark } from './design-system/icons';
import './design-system/tokens.css';
import './design-system/design-system.css';

/* B7: the consult section is hidden by ruling of the product owner
   (2026-12-17): no contact channel is offered for now. The section, its
   copy and this switch stay in place so a later ruling can re-enable it
   without rebuilding the surface. The demo banner's "formal use" link
   (demo-banner.tsx) is gated by the same switch. */
export const CONSULT_ENABLED = false;

function PublicHeader({ onLogin }: { onLogin?: () => void }) {
  const { t } = useLanguage();
  return (
    <header className="sb-pubhead">
      <SuzuWordmark size={32} />
      <span className="sb-pubspacer" />
      <span className="sb-publang"><LanguageSwitcher /></span>
      {onLogin && (
        <button type="button" className="sb-loginlink" onClick={onLogin}>
          {t('f1Login')}<span aria-hidden="true">→</span>
        </button>
      )}
    </header>
  );
}

/* Static product composition per Contract C C-P01: one data list plus two
   related fragments, captioned as a design-stage image so it is never
   mistaken for a live screenshot. */
function Showcase() {
  const { t } = useLanguage();
  return (
    <div className="sb-show" aria-hidden="true">
      <div className="sb-show-main">
        <div className="sb-show-title">
          <span className="sb-appic" style={{ width: 30, height: 30, background: 'var(--sb-module-blue)' }}>
            <IconUsers size={17} />
          </span>顧客管理
        </div>
        <table className="sb-mini-t">
          <thead><tr><th>顧客名</th><th>ステータス</th><th className="sb-r">予算上限（万円）</th></tr></thead>
          <tbody>
            <tr><td className="sb-strong">田中 健一</td><td><StatusChip tone="info">商談中</StatusChip></td><td className="sb-r sb-num">3,000</td></tr>
            <tr><td className="sb-strong">佐々木 花</td><td><StatusChip tone="success">契約済</StatusChip></td><td className="sb-r sb-num">3,800</td></tr>
            <tr><td className="sb-strong">山本 健二</td><td><StatusChip tone="neutral">検討中</StatusChip></td><td className="sb-r sb-num">3,500</td></tr>
          </tbody>
        </table>
        <p className="sb-caption sb-show-caption">{t('ldShowcaseCaption')}</p>
      </div>
      <div className="sb-show-sub">
        <div className="sb-frag">
          <h4>アプリ</h4>
          <div className="sb-apptiles">
            <div className="sb-apptile"><span className="sb-appic" style={{ width: 26, height: 26, background: 'var(--sb-module-blue)' }}><IconUsers size={15} /></span>顧客管理</div>
            <div className="sb-apptile"><span className="sb-appic" style={{ width: 26, height: 26, background: 'var(--sb-module-green)' }}><IconBuilding size={15} /></span>物件</div>
            <div className="sb-apptile"><span className="sb-appic" style={{ width: 26, height: 26, background: 'var(--sb-module-purple)' }}><IconMessages size={15} /></span>商談</div>
            <div className="sb-apptile"><span className="sb-appic" style={{ width: 26, height: 26, background: 'var(--sb-module-clay)' }}><IconFileText size={15} /></span>契約</div>
          </div>
        </div>
        <div className="sb-frag">
          <h4>レコード</h4>
          <div className="sb-fld"><div className="sb-fl">顧客名</div><div className="sb-fv" /></div>
          <div className="sb-fld"><div className="sb-fl">担当者</div><div className="sb-fv" /></div>
          <div className="sb-fld"><div className="sb-fl">予算上限（万円）</div><div className="sb-fv" /></div>
        </div>
      </div>
    </div>
  );
}

export function Landing({ info, notice, onLogin, onDemoAdmin, onSession }: {
  info: SampleInfo;
  notice: string;
  onLogin: () => void;
  onDemoAdmin: () => void;
  onSession: (session: Session) => void;
}) {
  const { t } = useLanguage();
  const [verifyOpen, setVerifyOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [resetSignal, setResetSignal] = useState(0);
  const enteredFor = useRef<string | null>(null);

  async function enter(token: string) {
    setBusy(true); setError('');
    try {
      const { accessToken } = await api<{ accessToken: string }>('/auth/sample-session', undefined,
        json('POST', { turnstileToken: token }));
      const profile = await api<Profile>('/auth/profile', accessToken);
      onSession({ token: accessToken, profile, draftAllowed: { current: true } });
    } catch (error) {
      setError(message(error));
      enteredFor.current = null;
      setResetSignal((value) => value + 1);
    } finally {
      setBusy(false);
    }
  }

  function handleToken(token: string | null) {
    if (!token || enteredFor.current === token) return;
    enteredFor.current = token;
    void enter(token);
  }

  return (
    <div className="sb-landing">
      <PublicHeader onLogin={onLogin} />
      <div className="sb-wrap">
        {notice && <p role="status" className="sb-landing-notice">{notice}</p>}
        <section className="sb-hero">
          <div>
            <div className="sb-eyebrow">{t('ldEyebrow')}</div>
            <div className="sb-dtitle">
              {t('ldTagline1')}<br />{t('ldTagline2')}<br />
              <span className="sb-hl">{t('ldTagline3')}</span>
            </div>
            <p className="sb-lead">{t('ldLead')}</p>
            <div className="sb-hero-cta">
              <Button variant="primary" size="lg" onClick={onLogin}>{t('f1Login')} →</Button>
            </div>
          </div>
          <Showcase />
        </section>
        <hr className="sb-hrk" />
        <section className="sb-sect" aria-labelledby="sb-demo-heading">
          <h2 id="sb-demo-heading" className="sb-h2">{t('ldDemoHeading')}</h2>
          <p>{t('ldDemoLine1')}</p>
          <p>{t('ldDemoLine2')}</p>
          <p>{t('ldDemoLine3')}</p>
          <div className="sb-demo-cta">
            <Button variant="secondary" size="lg" disabled={verifyOpen} onClick={() => setVerifyOpen(true)}>
              {t('f1EnterSample')}
            </Button>
          </div>
          <div className="sb-vslot">
            {!verifyOpen || !info.siteKey
              ? <p className="sb-vslot-note">{t('ldDemoVerifyNote')}</p>
              : <Turnstile siteKey={info.siteKey} onToken={handleToken} resetSignal={resetSignal} />}
            {busy && <p role="status" className="sb-vslot-note">{t('f1EnteringSample')}</p>}
            {error && <p className="sb-field-error" role="alert">{error}</p>}
          </div>
          <p className="sb-demo-admin">
            <a href="#" className="sb-textlink" onClick={(event) => { event.preventDefault(); onDemoAdmin(); }}>{t('ldDemoAdminLogin')}</a>
          </p>
        </section>
        {CONSULT_ENABLED && <>
          <hr className="sb-hr" />
          <section className="sb-sect sb-consult" id="consult" aria-labelledby="sb-consult-heading">
            <h2 id="sb-consult-heading" className="sb-h2">{t('ldConsultHeading')}</h2>
            <p>{t('ldConsultText')}</p>
          </section>
        </>}
        <footer className="sb-foot">
          <SuzuBlock size={20} />
          <span className="sb-foot-brand">SuzuBase</span>
          <span className="sb-caption">© {new Date().getFullYear()} SuzuBase</span>
          <span className="sb-pubspacer" />
          <span className="sb-caption sb-foot-tag">{t('ldEyebrow')}</span>
        </footer>
      </div>
    </div>
  );
}

/* P-04 login help. Pre-construction check (B2): the API has no
   self-service password-reset flow (no request/token endpoints), and R3
   §6 invariant 1 keeps API additions out of this redesign — so this
   surface gives the factual route that exists today (a workspace
   administrator resets the password; tenant-admin password_reset) and
   never presents a fictitious send form. */
export function LoginHelp({ onBack }: { onBack: () => void }) {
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
          <h1 className="sb-h1">{t('lhTitle')}</h1>
          <h2 className="sb-h3 sb-help-h">{t('lhForgotTitle')}</h2>
          <p className="sb-body">{t('lhForgotBody')}</p>
          <h2 className="sb-h3 sb-help-h">{t('lhTroubleTitle')}</h2>
          <p className="sb-body">{t('lhTroubleBody')}</p>
        </section>
      </div>
    </main>
  );
}
