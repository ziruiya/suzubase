import { useEffect, useState } from 'react';
import { api, formatMemberTimestamp, json, message, type Session } from './api';
import { useLanguage } from './i18n';

// J5 wave 1: the tenant connector-connection administration surface
// (Directory tab). Tenant administrators register Teams / Outlook
// connections, run the delegated OAuth authorization once, inspect the
// authorization state (including expiry, which must be visible per
// U-J-21), enumerate the targets the authorized account can see, and
// revoke or delete connections. Credential material is never shown:
// the API only reports whether credentials are stored.
interface ConnectorConnectionView {
  id: string;
  service: 'teams' | 'outlook' | 'onedrive' | 'sharepoint' | 'excel';
  name: string;
  externalTenantId: string | null;
  status: 'pending_auth' | 'active' | 'expired' | 'revoked' | 'error';
  subject: string | null;
  credentialSet: boolean;
  lastErrorCategory: string | null;
  lastErrorMessage: string | null;
  /** D1: dedicated last-live-verification instant; null = not verified. */
  lastVerifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface TargetEntry { id: string; displayName: string }

export function ConnectorsPanel({ session }: { session: Session }) {
  const { t } = useLanguage();
  const { token } = session;
  const [connections, setConnections] = useState<ConnectorConnectionView[]>([]);
  const [usage, setUsage] = useState<{ month: string; steps: number; cap: number; configured: boolean }>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [unavailable, setUnavailable] = useState(false);
  const [service, setService] = useState<'teams' | 'outlook' | 'onedrive' | 'sharepoint' | 'excel'>('teams');
  const [name, setName] = useState('');
  const [externalTenantId, setExternalTenantId] = useState('');
  const [authorizeUrl, setAuthorizeUrl] = useState('');
  const [authorizeState, setAuthorizeState] = useState('');
  const [authorizeTarget, setAuthorizeTarget] = useState('');
  const [redirectUrl, setRedirectUrl] = useState('');
  const [targets, setTargets] = useState<Record<string, TargetEntry[]>>({});

  const statusLabel = (status: ConnectorConnectionView['status']) => t(status === 'active'
    ? 'j5StatusActive' : status === 'expired' ? 'j5StatusExpired' : status === 'revoked'
    ? 'j5StatusRevoked' : status === 'error' ? 'j5StatusError' : 'j5StatusPending');

  async function refresh() {
    try {
      const view = await api<{ connections: ConnectorConnectionView[] }>('/tenant/connector-connections', token);
      setConnections(view.connections);
      setUnavailable(false);
      const usageView = await api<{ month: string; steps: number; cap: number; configured: boolean }>(
        '/tenant/connector-connections/usage', token).catch(() => undefined);
      if (usageView) setUsage(usageView);
    } catch (cause) {
      if ((cause as { status?: number })?.status === 404) { setUnavailable(true); return; }
      setError(message(cause));
    }
  }

  useEffect(() => { void refresh(); }, [token]);

  async function run(operation: () => Promise<void>) {
    setError(''); setNotice('');
    try { await operation(); } catch (cause) { setError(message(cause)); }
  }

  async function create() {
    await run(async () => {
      await api('/tenant/connector-connections', token, json('POST', {
        service, name,
        ...(externalTenantId.trim() ? { externalTenantId: externalTenantId.trim() } : {}),
      }));
      setName(''); setExternalTenantId('');
      await refresh();
      setNotice(t('j5ConnectionCreated'));
    });
  }

  async function startAuthorize(connection: ConnectorConnectionView) {
    await run(async () => {
      const result = await api<{ authorizeUrl: string; state: string }>(
        `/tenant/connector-connections/${connection.id}/authorize-start`, token, json('POST', {}));
      setAuthorizeUrl(result.authorizeUrl);
      setAuthorizeState(result.state);
      setAuthorizeTarget(connection.id);
      setRedirectUrl('');
      setNotice(t('j5AuthorizeStarted'));
    });
  }

  async function completeAuthorize() {
    await run(async () => {
      const params = new URL(redirectUrl).searchParams;
      const body: Record<string, string> = {};
      for (const key of ['code', 'state', 'error', 'error_description'] as const) {
        const value = params.get(key);
        if (value) body[key === 'error_description' ? 'errorDescription' : key] = value;
      }
      if (!body.state && authorizeState) body.state = authorizeState;
      await api(`/tenant/connector-connections/${authorizeTarget}/authorize-complete`, token, json('POST', body));
      setAuthorizeUrl(''); setAuthorizeState(''); setAuthorizeTarget(''); setRedirectUrl('');
      await refresh();
      setNotice(t('j5AuthorizeCompleted'));
    });
  }

  async function revoke(connection: ConnectorConnectionView) {
    await run(async () => {
      await api(`/tenant/connector-connections/${connection.id}/revoke`, token, json('POST', {}));
      await refresh();
    });
  }

  async function remove(connection: ConnectorConnectionView) {
    if (!window.confirm(t('j5ConfirmDelete', { name: connection.name }))) return;
    await run(async () => {
      await api(`/tenant/connector-connections/${connection.id}`, token, json('DELETE'));
      await refresh();
    });
  }

  async function loadTargets(connection: ConnectorConnectionView, kind: 'teams' | 'calendars' | 'drives' | 'sites') {
    await run(async () => {
      const view = await api<Record<string, TargetEntry[]>>(
        `/tenant/connector-connections/${connection.id}/${kind}`, token);
      setTargets((current) => ({ ...current, [`${connection.id}:${kind}`]: view[kind] }));
    });
  }

  async function loadSiteTargets(connection: ConnectorConnectionView, siteId: string, kind: 'drives' | 'lists') {
    await run(async () => {
      const view = await api<Record<string, TargetEntry[]>>(
        `/tenant/connector-connections/${connection.id}/sites/${encodeURIComponent(siteId)}/${kind}`, token);
      setTargets((current) => ({ ...current, [`${connection.id}:site:${siteId}:${kind}`]: view[kind] }));
    });
  }

  async function loadChannels(connection: ConnectorConnectionView, teamId: string) {
    await run(async () => {
      const view = await api<{ channels: TargetEntry[] }>(
        `/tenant/connector-connections/${connection.id}/teams/${encodeURIComponent(teamId)}/channels`, token);
      setTargets((current) => ({ ...current, [`${connection.id}:channels:${teamId}`]: view.channels }));
    });
  }

  if (unavailable) {
    return <section className="stack">
      <h2>{t('j5TabConnectors')}</h2>
      <p className="muted">{t('j5NotEnabled')}</p>
    </section>;
  }

  return <section className="stack">
    <h2>{t('j5TabConnectors')}</h2>
    <p className="muted">{t('j5ConnectorsIntro')}</p>
    {usage && !usage.configured && <p className="error" role="alert">{t('j5NotConfigured')}</p>}
    {usage && <p className="muted">{t('j5Usage', { month: usage.month, steps: usage.steps, cap: usage.cap })}</p>}
    {notice && <p role="status">{notice}</p>}
    {error && <p className="error" role="alert">{error}</p>}

    <form className="stack" onSubmit={(event) => { event.preventDefault(); void create(); }}>
      <label>{t('j5Service')} <select value={service} onChange={(event) => setService(event.target.value as 'teams' | 'outlook' | 'onedrive' | 'sharepoint' | 'excel')}>
        <option value="teams">{t('j5ServiceTeams')}</option>
        <option value="outlook">{t('j5ServiceOutlook')}</option>
        <option value="onedrive">{t('j5ServiceOneDrive')}</option>
        <option value="sharepoint">{t('j5ServiceSharePoint')}</option>
        <option value="excel">{t('j5ServiceExcel')}</option>
      </select></label>
      <label>{t('j5Name')} <input value={name} onChange={(event) => setName(event.target.value)} required /></label>
      <label>{t('j5ExternalTenant')} <input value={externalTenantId}
        onChange={(event) => setExternalTenantId(event.target.value)} /></label>
      <button type="submit" disabled={!name.trim()}>{t('j5Create')}</button>
    </form>

    {authorizeUrl && <div className="stack">
      <p>{t('j5AuthorizeHint')}</p>
      <p><a href={authorizeUrl} target="_blank" rel="noreferrer">{t('j5OpenAuthorize')}</a></p>
      <label>{t('j5RedirectUrl')} <input value={redirectUrl}
        onChange={(event) => setRedirectUrl(event.target.value)} /></label>
      <button type="button" disabled={!redirectUrl.trim()} onClick={() => void completeAuthorize()}>
        {t('j5CompleteAuthorization')}</button>
    </div>}

    <table>
      <thead><tr>
        <th>{t('j5Name')}</th><th>{t('j5Service')}</th><th>{t('j5Status')}</th>
        <th>{t('j5Subject')}</th><th>{t('j5CredentialSet')}</th><th>{t('j5LastVerified')}</th><th>{t('j5Actions')}</th>
      </tr></thead>
      <tbody>{connections.map((connection) => <tr key={connection.id}>
        <td>{connection.name}
          {connection.lastErrorCategory && <div className="error">
            {connection.lastErrorCategory}: {connection.lastErrorMessage}</div>}
          {(targets[`${connection.id}:teams`] ?? []).map((team) => <div key={team.id}>
            {team.displayName}
            <button type="button" onClick={() => void loadChannels(connection, team.id)}>{t('j5LoadChannels')}</button>
            {(targets[`${connection.id}:channels:${team.id}`] ?? []).map((channel) =>
              <div key={channel.id} className="muted">{channel.displayName} ({channel.id})</div>)}
          </div>)}
          {(targets[`${connection.id}:calendars`] ?? []).map((calendar) =>
            <div key={calendar.id} className="muted">{calendar.displayName} ({calendar.id})</div>)}
          {(targets[`${connection.id}:drives`] ?? []).map((drive) =>
            <div key={drive.id} className="muted">{drive.displayName} ({drive.id})</div>)}
          {(targets[`${connection.id}:sites`] ?? []).map((site) => <div key={site.id}>
            {site.displayName} ({site.id})
            <button type="button" onClick={() => void loadSiteTargets(connection, site.id, 'drives')}>{t('j5LoadDrives')}</button>
            <button type="button" onClick={() => void loadSiteTargets(connection, site.id, 'lists')}>{t('j5LoadLists')}</button>
            {(targets[`${connection.id}:site:${site.id}:drives`] ?? []).map((drive) =>
              <div key={drive.id} className="muted">{drive.displayName} ({drive.id})</div>)}
            {(targets[`${connection.id}:site:${site.id}:lists`] ?? []).map((list) =>
              <div key={list.id} className="muted">{list.displayName} ({list.id})</div>)}
          </div>)}
        </td>
        <td>{connection.service === 'teams' ? t('j5ServiceTeams')
          : connection.service === 'onedrive' ? t('j5ServiceOneDrive')
            : connection.service === 'sharepoint' ? t('j5ServiceSharePoint')
            : connection.service === 'excel' ? t('j5ServiceExcel') : t('j5ServiceOutlook')}</td>
        <td>{statusLabel(connection.status)}</td>
        <td>{connection.subject ?? ''}</td>
        <td>{connection.credentialSet ? t('j5Yes') : t('j5No')}</td>
        <td>{connection.lastVerifiedAt
          ? formatMemberTimestamp(connection.lastVerifiedAt, session.profile)
          : t('j5NotVerified')}</td>
        <td>
          <button type="button" disabled={usage !== undefined && !usage.configured}
            onClick={() => void startAuthorize(connection)}>{t('j5Authorize')}</button>
          {connection.service === 'teams'
            ? <button type="button" onClick={() => void loadTargets(connection, 'teams')}>{t('j5LoadTeams')}</button>
            : connection.service === 'onedrive' || connection.service === 'excel'
              ? <button type="button" onClick={() => void loadTargets(connection, 'drives')}>{t('j5LoadDrives')}</button>
              : connection.service === 'sharepoint'
                ? <button type="button" onClick={() => void loadTargets(connection, 'sites')}>{t('j5LoadSites')}</button>
                : <button type="button" onClick={() => void loadTargets(connection, 'calendars')}>{t('j5LoadCalendars')}</button>}
          <button type="button" onClick={() => void revoke(connection)}>{t('j5Revoke')}</button>
          <button type="button" onClick={() => void remove(connection)}>{t('j5Delete')}</button>
        </td>
      </tr>)}</tbody>
    </table>
  </section>;
}
