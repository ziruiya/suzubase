import { useLanguage, type MessageKey } from './i18n';
import { useEffect, useState } from 'react';
import { api, json, message } from './api';

// R7 T7 consent page. An external client sends the member's browser to
// /oauth/authorize?<oauth query> on this origin; the page asks the API
// to open a consent transaction, shows exactly what is being requested,
// and navigates the browser to the verified redirect target returned by
// the decision call.
interface ConsentView {
  transactionId: string;
  csrfToken: string;
  client: { name: string; clientId: string };
  scopes: Array<{ scope: string; description: string }>;
  apps: Array<{ id: string; name: string }>;
  redirectUri: string;
  expiresAt: string;
}

const scopeLabels: Partial<Record<string, MessageKey>> = {
  'records:view': 'f1OAuthRecordsView',
  'records:add': 'f1OAuthRecordsAdd',
  'records:edit': 'f1OAuthRecordsEdit',
  'records:delete': 'f1OAuthRecordsDelete',
  'comments:view': 'f1OAuthCommentsView',
  'comments:add': 'f1OAuthCommentsAdd',
  'files:view': 'f1OAuthFilesView',
  'schema:view': 'f1OAuthSchemaView',
  'workflow:execute': 'f1OAuthWorkflow',
};

export function OAuthConsent({ token, search }: { token: string; search: string }) {
  const { t } = useLanguage();
  const [view, setView] = useState<ConsentView>();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    void api<ConsentView>('/oauth/authorize' + search, token)
      .then((result) => {
        if (!active) return;
        setView(result);
        setSelected(new Set(result.apps.map((app) => app.id)));
      })
      .catch((caught) => { if (active) setError(message(caught)); });
    return () => { active = false; };
  }, [token, search]);

  async function decide(approve: boolean) {
    if (!view) return;
    setBusy(true);
    setError('');
    try {
      const result = await api<{ location: string }>('/oauth/authorize/decision', token, {
        ...json('POST', {
          transactionId: view.transactionId, csrfToken: view.csrfToken,
          approve, appIds: approve ? [...selected] : [],
        }),
        headers: { 'x-consent-mode': 'json' },
      });
      window.location.href = result.location;
    } catch (caught) {
      setError(message(caught));
      setBusy(false);
    }
  }

  if (error && !view) {
    return <section className="panel stack">
      <h1>{t('f1AuthorizationRequest')}</h1>
      <p role="alert">{error}</p>
      <p>{t('f1InvalidAuthorization')}</p>
    </section>;
  }
  if (!view) {
    return <section className="panel stack"><h1>{t('f1AuthorizationRequest')}</h1><p>{t('f1Loading')}</p></section>;
  }
  return <section className="panel stack">
    <h1>{t('f1AuthorizationRequest')}</h1>
    <p>{t('f1OAuthAccess', { name: view.client.name })}</p>
    <h2>{t('f1RequestedPermissions')}</h2>
    <ul>{view.scopes.map((entry) => <li key={entry.scope}>{
      scopeLabels[entry.scope] ? t(scopeLabels[entry.scope]!) : entry.description
    }</li>)}</ul>
    <h2>{t('f1Applications')}</h2>
    <p>{t('f1OAuthAppsHelp')}</p>
    <ul className="stack">
      {view.apps.map((app) => <li key={app.id}>
        <label>
          <input type="checkbox" checked={selected.has(app.id)} onChange={(event) => {
            setSelected((current) => {
              const next = new Set(current);
              if (event.target.checked) next.add(app.id); else next.delete(app.id);
              return next;
            });
          }} /> {app.name}
        </label>
      </li>)}
    </ul>
    <p>{t('f1OAuthReturn', { address: view.redirectUri })}</p>
    {error && <p role="alert">{error}</p>}
    <div>
      <button disabled={busy || selected.size === 0} onClick={() => void decide(true)}>{t('f1Approve')}</button>{' '}
      <button disabled={busy} onClick={() => void decide(false)}>{t('f1Deny')}</button>
    </div>
  </section>;
}
