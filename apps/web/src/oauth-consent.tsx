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

export function OAuthConsent({ token, search }: { token: string; search: string }) {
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
      <h1>Authorization request</h1>
      <p role="alert">{error}</p>
      <p>This authorization request cannot be processed. You may close this page.</p>
    </section>;
  }
  if (!view) {
    return <section className="panel stack"><h1>Authorization request</h1><p>Loading…</p></section>;
  }
  return <section className="panel stack">
    <h1>Authorization request</h1>
    <p><strong>{view.client.name}</strong> is requesting access to your SuzuBase data.</p>
    <h2>Permissions requested</h2>
    <ul>{view.scopes.map((entry) => <li key={entry.scope}>{entry.description} <code>({entry.scope})</code></li>)}</ul>
    <h2>Applications</h2>
    <p>Access applies only to the applications you keep selected, and never exceeds what you can access yourself.</p>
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
    <p>After approval you will be sent back to <code>{view.redirectUri}</code>.</p>
    {error && <p role="alert">{error}</p>}
    <div>
      <button disabled={busy || selected.size === 0} onClick={() => void decide(true)}>Approve</button>{' '}
      <button disabled={busy} onClick={() => void decide(false)}>Deny</button>
    </div>
  </section>;
}
