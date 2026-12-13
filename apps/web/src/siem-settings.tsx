import { useLanguage, type MessageKey } from './i18n';
import { useEffect, useState } from 'react';
import { formatMemberTimestamp, api, json, message, type Session } from './api';

// B2-E X-W7: SIEM integration administration (Directory tab).
// Destination management (Splunk HEC / Microsoft Sentinel Logs
// Ingestion / generic HTTPS JSON), the layered delivery status surface
// (sent / receiver-acknowledged / indexed are distinct stages and are
// shown distinctly), manual replay of dead or uncertain deliveries,
// and SIEM Pull token (sba1_) administration. Secrets are write-only:
// the API reports secretSet, never the value.

interface Destination {
  id: string; name: string; kind: string; enabled: boolean;
  endpointUrl: string; config: Record<string, unknown>; secretSet: boolean;
  filter: Record<string, unknown>; redaction: Record<string, unknown>;
  policy: string; rateLimitPerMinute: number; createdAt: string; updatedAt: string;
}
interface DestinationStatus {
  destination: Destination;
  deliveries: Record<string, number>;
  lastSentAt: string | null; lastAcknowledgedAt: string | null; lastIndexedAt: string | null;
}
interface Delivery {
  id: string; destinationId: string; eventId: string; action: string;
  occurredAt: string; status: string; attempts: number;
  lastError: string | null; lastHttpStatus: number | null;
  sentAt: string | null; acknowledgedAt: string | null; indexedAt: string | null;
}
interface PullToken {
  id: string; label: string; expiresAt: string | null;
  lastUsedAt: string | null; createdAt: string; revokedAt: string | null;
}

const STAGES = ['pending', 'sending', 'sent', 'acknowledged', 'indexed', 'uncertain', 'dead', 'permanent_failure'] as const;
const STAGE_LABELS: Record<(typeof STAGES)[number], MessageKey> = {
  pending: 'b2eSiemStage_pending', sending: 'b2eSiemStage_sending', sent: 'b2eSiemStage_sent',
  acknowledged: 'b2eSiemStage_acknowledged', indexed: 'b2eSiemStage_indexed',
  uncertain: 'b2eSiemStage_uncertain', dead: 'b2eSiemStage_dead',
  permanent_failure: 'b2eSiemStage_permanent_failure',
};

export function SiemPanel({ session }: { session: Session }) {
  const { t } = useLanguage();
  const { token } = session;
  const [destinations, setDestinations] = useState<Destination[]>([]);
  const [statuses, setStatuses] = useState<Record<string, DestinationStatus>>({});
  const [deliveries, setDeliveries] = useState<Delivery[]>([]);
  const [pullTokens, setPullTokens] = useState<PullToken[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [issuedToken, setIssuedToken] = useState('');
  // Create form state.
  const [name, setName] = useState('');
  const [kind, setKind] = useState('splunk_hec');
  const [endpointUrl, setEndpointUrl] = useState('');
  const [secret, setSecret] = useState('');
  const [policy, setPolicy] = useState('AUTO_RETRY_AT_LEAST_ONCE');
  const [startFrom, setStartFrom] = useState('now');
  const [ackEnabled, setAckEnabled] = useState(false);
  const [hecIndex, setHecIndex] = useState('');
  const [entraTenantId, setEntraTenantId] = useState('');
  const [clientId, setClientId] = useState('');
  const [dcrImmutableId, setDcrImmutableId] = useState('');
  const [streamName, setStreamName] = useState('');
  const [tokenLabel, setTokenLabel] = useState('');

  async function refresh() {
    const [list, deliveryList, tokenList] = await Promise.all([
      api<{ destinations: Destination[] }>('/api/v1/siem/destinations', token),
      api<{ deliveries: Delivery[] }>('/api/v1/siem/deliveries?limit=50', token),
      api<{ pullTokens: PullToken[] }>('/api/v1/siem/pull-tokens', token),
    ]);
    setDestinations(list.destinations);
    setDeliveries(deliveryList.deliveries);
    setPullTokens(tokenList.pullTokens);
    const next: Record<string, DestinationStatus> = {};
    for (const destination of list.destinations) {
      next[destination.id] = await api<DestinationStatus>(
        '/api/v1/siem/destinations/' + destination.id + '/status', token);
    }
    setStatuses(next);
  }
  useEffect(() => { void refresh().catch((error) => setError(message(error))); }, [token]);

  async function run(operation: () => Promise<unknown>) {
    setError(''); setNotice('');
    try {
      await operation();
      await refresh();
      setNotice(t('b2eSiemSaved'));
    } catch (error) {
      setError(message(error));
    }
  }

  async function createDestination() {
    const config: Record<string, unknown> = {};
    if (kind === 'splunk_hec') {
      config.ackEnabled = ackEnabled;
      if (hecIndex) config.index = hecIndex;
    }
    if (kind === 'sentinel_logs') {
      config.entraTenantId = entraTenantId;
      config.clientId = clientId;
      config.dcrImmutableId = dcrImmutableId;
      config.streamName = streamName;
    }
    await run(() => api('/api/v1/siem/destinations', token, json('POST', {
      name, kind, endpointUrl, config, policy, startFrom,
      ...(secret ? { secret } : {}),
    })));
    setName(''); setEndpointUrl(''); setSecret('');
  }

  async function testDestination(destination: Destination) {
    setError(''); setNotice('');
    try {
      const result = await api<{ outcome: string; stage: string | null; httpStatus: number | null; ackConfirmed: boolean | null }>(
        '/api/v1/siem/destinations/' + destination.id + '/test', token, json('POST', {}));
      setNotice(`${t('b2eSiemTestResult')}: ${result.outcome}`
        + (result.stage ? ` · ${result.stage}` : '')
        + (result.httpStatus ? ` · HTTP ${result.httpStatus}` : '')
        + (result.ackConfirmed !== null ? ` · ack: ${result.ackConfirmed ? '✓' : '…'}` : ''));
      await refresh();
    } catch (error) {
      setError(message(error));
    }
  }

  async function createPullToken() {
    setError(''); setIssuedToken('');
    try {
      const result = await api<{ token: string }>('/api/v1/siem/pull-tokens', token,
        json('POST', { label: tokenLabel }));
      setIssuedToken(result.token);
      setTokenLabel('');
      await refresh();
    } catch (error) {
      setError(message(error));
    }
  }

  return <div className="stack">
    {notice && <p role="status">{notice}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    <fieldset className="panel stack">
      <legend>{t('b2eSiemDestinations')}</legend>
      <table>
        <thead><tr>
          <th>{t('b2eSiemName')}</th><th>{t('b2eSiemKind')}</th><th>{t('b2eSiemEndpoint')}</th>
          <th>{t('b2eSiemEnabled')}</th><th>{t('b2eSiemStages')}</th><th></th>
        </tr></thead>
        <tbody>{destinations.map((destination) => {
          const status = statuses[destination.id];
          return <tr key={destination.id}>
            <td>{destination.name}</td>
            <td>{destination.kind}</td>
            <td>{destination.endpointUrl}</td>
            <td>{destination.enabled ? '✓' : '—'}</td>
            <td>{status
              ? STAGES.filter((stage) => status.deliveries[stage])
                .map((stage) => `${t(STAGE_LABELS[stage])}: ${status.deliveries[stage]}`).join(' · ')
              : '…'}</td>
            <td>
              <button type="button" onClick={() => void testDestination(destination)}>{t('b2eSiemTest')}</button>
              <button type="button" onClick={() => void run(() =>
                api('/api/v1/siem/destinations/' + destination.id, token,
                  json('PATCH', { enabled: !destination.enabled })))}>
                {destination.enabled ? t('b2eSiemDisable') : t('b2eSiemEnable')}</button>
              <button type="button" onClick={() => void run(() =>
                api('/api/v1/siem/destinations/' + destination.id, token, json('DELETE')))}>
                {t('b2eSiemDelete')}</button>
            </td>
          </tr>;
        })}</tbody>
      </table>
      <div className="stack">
        <label>{t('b2eSiemName')} <input value={name} onChange={(event) => setName(event.target.value)} /></label>
        <label>{t('b2eSiemKind')} <select value={kind} onChange={(event) => setKind(event.target.value)}>
          <option value="splunk_hec">Splunk HEC</option>
          <option value="sentinel_logs">Microsoft Sentinel</option>
          <option value="https_json">HTTPS / JSON</option>
        </select></label>
        <label>{t('b2eSiemEndpoint')} <input value={endpointUrl} size={60}
          onChange={(event) => setEndpointUrl(event.target.value)} /></label>
        <label>{t('b2eSiemSecret')} <input type="password" value={secret}
          onChange={(event) => setSecret(event.target.value)} /></label>
        {kind === 'splunk_hec' && <>
          <label>{t('b2eSiemHecIndex')} <input value={hecIndex}
            onChange={(event) => setHecIndex(event.target.value)} /></label>
          <label><input type="checkbox" checked={ackEnabled}
            onChange={(event) => setAckEnabled(event.target.checked)} /> {t('b2eSiemAck')}</label>
        </>}
        {kind === 'sentinel_logs' && <>
          <label>Entra Tenant ID <input value={entraTenantId}
            onChange={(event) => setEntraTenantId(event.target.value)} /></label>
          <label>Client ID <input value={clientId}
            onChange={(event) => setClientId(event.target.value)} /></label>
          <label>DCR Immutable ID <input value={dcrImmutableId}
            onChange={(event) => setDcrImmutableId(event.target.value)} /></label>
          <label>Stream <input value={streamName}
            onChange={(event) => setStreamName(event.target.value)} /></label>
        </>}
        <label>{t('b2eSiemPolicy')} <select value={policy} onChange={(event) => setPolicy(event.target.value)}>
          <option value="AUTO_RETRY_AT_LEAST_ONCE">AUTO_RETRY_AT_LEAST_ONCE</option>
          <option value="MANUAL_ON_UNCERTAIN">MANUAL_ON_UNCERTAIN</option>
        </select></label>
        <label>{t('b2eSiemStartFrom')} <select value={startFrom} onChange={(event) => setStartFrom(event.target.value)}>
          <option value="now">{t('b2eSiemStartNow')}</option>
          <option value="epoch">{t('b2eSiemStartEpoch')}</option>
        </select></label>
        <button type="button" onClick={() => void createDestination()}>{t('b2eSiemCreate')}</button>
      </div>
    </fieldset>
    <fieldset className="panel stack">
      <legend>{t('b2eSiemDeliveries')}</legend>
      <table>
        <thead><tr>
          <th>{t('b2eSiemAction')}</th><th>{t('b2eSiemOccurredAt')}</th>
          <th>{t('b2eSiemStatus')}</th><th>{t('b2eSiemAttempts')}</th>
          <th>{t('b2eSiemError')}</th><th></th>
        </tr></thead>
        <tbody>{deliveries.map((delivery) => <tr key={delivery.id}>
          <td>{delivery.action}</td>
          <td>{formatMemberTimestamp(delivery.occurredAt, session.profile)}</td>
          <td>{t(STAGE_LABELS[delivery.status as (typeof STAGES)[number]] ?? 'b2eSiemStage_pending')}
            {delivery.indexedAt ? ` · ${formatMemberTimestamp(delivery.indexedAt, session.profile)}` : ''}</td>
          <td>{delivery.attempts}</td>
          <td>{delivery.lastError ?? ''}</td>
          <td>{['dead', 'uncertain', 'permanent_failure'].includes(delivery.status) &&
            <button type="button" onClick={() => void run(() =>
              api('/api/v1/siem/deliveries/' + delivery.id + '/replay', token, json('POST', {})))}>
              {t('b2eSiemReplay')}</button>}</td>
        </tr>)}</tbody>
      </table>
    </fieldset>
    <fieldset className="panel stack">
      <legend>{t('b2eSiemPullTokens')}</legend>
      <table>
        <thead><tr>
          <th>{t('b2eSiemName')}</th><th>{t('b2eSiemCreatedAt')}</th>
          <th>{t('b2eSiemLastUsed')}</th><th>{t('b2eSiemStatus')}</th><th></th>
        </tr></thead>
        <tbody>{pullTokens.map((pullToken) => <tr key={pullToken.id}>
          <td>{pullToken.label}</td>
          <td>{formatMemberTimestamp(pullToken.createdAt, session.profile)}</td>
          <td>{pullToken.lastUsedAt ? formatMemberTimestamp(pullToken.lastUsedAt, session.profile) : '—'}</td>
          <td>{pullToken.revokedAt ? t('b2eSiemRevoked') : '✓'}</td>
          <td>{!pullToken.revokedAt && <button type="button" onClick={() => void run(() =>
            api('/api/v1/siem/pull-tokens/' + pullToken.id, token, json('DELETE')))}>
            {t('b2eSiemRevoke')}</button>}</td>
        </tr>)}</tbody>
      </table>
      <label>{t('b2eSiemName')} <input value={tokenLabel}
        onChange={(event) => setTokenLabel(event.target.value)} /></label>
      <button type="button" onClick={() => void createPullToken()}>{t('b2eSiemIssueToken')}</button>
      {issuedToken && <p role="status">{t('b2eSiemTokenOnce')}: <code>{issuedToken}</code></p>}
    </fieldset>
  </div>;
}
