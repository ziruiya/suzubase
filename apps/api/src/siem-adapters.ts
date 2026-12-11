// B2-E X-W7: SIEM transport adapters. One internal event model, three
// wire contracts -- adapters translate, they never redefine the model.
//
//   splunk_hec     Splunk HTTP Event Collector: POST
//                  {endpoint}/services/collector/event with
//                  "Authorization: Splunk <token>", one JSON envelope per
//                  event; {"text":"Success","code":0} is the receiver's
//                  acceptance. With indexer acknowledgment enabled the
//                  batch carries X-Splunk-Request-Channel and the
//                  response ackId is polled on /services/collector/ack --
//                  only a true ack earns the 'indexed' stage.
//   sentinel_logs  Microsoft Sentinel via the Azure Monitor Logs
//                  Ingestion API: Entra ID client-credentials token
//                  (scope https://monitor.azure.com/.default), POST
//                  {dce}/dataCollectionRules/{dcr}/streams/{stream}
//                  ?api-version=2023-01-01 with a JSON array of records.
//                  HTTP 204 is Azure's acceptance ('acknowledged');
//                  indexing inside Sentinel is not API-verifiable, so
//                  this adapter never reports 'indexed'.
//   https_json     Generic HTTPS/JSON (P1): one batch envelope, HMAC
//                  signature headers when a secret is configured. A 2xx
//                  earns only 'sent' -- the receiver confirms nothing.
//
// All sends go through the webhook SSRF gate (resolvePublicIps) and the
// pinned-IP transport from automation-webhook.ts: no redirects, no
// re-resolution at connect time, private/loopback/metadata addresses
// are refused before any byte leaves. Arrival guarantees are layered
// and per-adapter (docs/siem-integration.md); nothing here claims
// exactly-once.

import {
  classifyTransportResult, defaultWebhookResolver, defaultWebhookTransport, resolvePublicIps,
  webhookSignature, WEBHOOK_TIMEOUT_MS,
  type AttemptClassification, type WebhookResolver, type WebhookTransport,
} from './automation-webhook';
import type { SiemEvent } from './siem-events';
import type { SiemDestinationKind } from '@suzubase/db';

export interface SiemDestinationLike {
  id: string;
  kind: SiemDestinationKind;
  endpointUrl: string;
  config: Record<string, unknown>;
  secret: string | null;
}

export type EntraTokenProvider = (destination: SiemDestinationLike) => Promise<string>;

export interface SiemAdapterDeps {
  transport: WebhookTransport;
  resolver: WebhookResolver;
  tokenProvider: EntraTokenProvider;
}

export const defaultSiemAdapterDeps: SiemAdapterDeps = {
  transport: defaultWebhookTransport,
  resolver: defaultWebhookResolver,
  tokenProvider: defaultEntraTokenProvider,
};

export interface SiemBatchOutcome {
  outcome: AttemptClassification['outcome'];
  errorType: string;
  retryAfterMs: number | null;
  stage: 'sent' | 'acknowledged' | null;
  httpStatus: number | null;
  ackId: string | null;
  ackChannel: string | null;
}

const BATCH_ID_FALLBACK = 'siem-batch';

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

async function postWithGate(
  rawUrl: string, headers: Record<string, string>, body: string, deps: SiemAdapterDeps,
): Promise<{ outcome: SiemBatchOutcome } | { status: number; headers: Record<string, string | string[] | undefined>; bodyText: string }> {
  const resolved = await resolvePublicIps(rawUrl, deps.resolver);
  if ('error' in resolved) {
    const permanent = resolved.error.code === 'WEBHOOK_SSRF_BLOCKED'
      || resolved.error.code.startsWith('WEBHOOK_URL_');
    return {
      outcome: {
        outcome: permanent ? 'PERMANENT_FAILURE' : 'RETRYABLE_FAILURE',
        errorType: resolved.error.code, retryAfterMs: null, stage: null,
        httpStatus: null, ackId: null, ackChannel: null,
      },
    };
  }
  const result = await deps.transport({
    url: new URL(rawUrl), pinnedIp: resolved.ips[0], headers, body, timeoutMs: WEBHOOK_TIMEOUT_MS,
  });
  if (result.type !== 'response') {
    const classification = classifyTransportResult(result, new Date());
    return {
      outcome: {
        outcome: classification.outcome, errorType: classification.errorType,
        retryAfterMs: classification.retryAfterMs, stage: null,
        httpStatus: null, ackId: null, ackChannel: null,
      },
    };
  }
  return { status: result.status, headers: result.headers, bodyText: result.bodyText };
}

function httpOutcome(status: number, headers: Record<string, string | string[] | undefined>, bodyText: string): SiemBatchOutcome {
  const classification = classifyTransportResult({ type: 'response', status, headers, bodyText }, new Date());
  return {
    outcome: classification.outcome, errorType: classification.errorType,
    retryAfterMs: classification.retryAfterMs, stage: null,
    httpStatus: status, ackId: null, ackChannel: null,
  };
}

// ---------------------------------------------------------------------------
// Entra ID token provider (Sentinel). Tokens are cached per destination
// until shortly before expiry. The token endpoint goes through the same
// SSRF gate + pinned transport as every other outbound call.
// ---------------------------------------------------------------------------

const entraTokenCache = new Map<string, { token: string; expiresAt: number }>();

export async function defaultEntraTokenProvider(destination: SiemDestinationLike): Promise<string> {
  const cached = entraTokenCache.get(destination.id);
  if (cached && cached.expiresAt > Date.now() + 30_000) return cached.token;
  const tenant = String(destination.config.entraTenantId ?? '');
  const clientId = String(destination.config.clientId ?? '');
  if (!tenant || !clientId || !destination.secret) {
    throw new Error('Sentinel destination is missing its Entra tenant id, client id or client secret');
  }
  const url = `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`;
  const body = new URLSearchParams({
    client_id: clientId, client_secret: destination.secret,
    scope: 'https://monitor.azure.com/.default', grant_type: 'client_credentials',
  }).toString();
  const resolved = await resolvePublicIps(url, defaultWebhookResolver);
  if ('error' in resolved) throw new Error('Entra token endpoint blocked: ' + resolved.error.code);
  const result = await defaultWebhookTransport({
    url: new URL(url), pinnedIp: resolved.ips[0],
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body, timeoutMs: WEBHOOK_TIMEOUT_MS,
  });
  if (result.type !== 'response' || result.status < 200 || result.status >= 300) {
    throw new Error('Entra token request failed' + (result.type === 'response' ? ` (HTTP ${result.status})` : ''));
  }
  const parsed = JSON.parse(result.bodyText) as { access_token?: string; expires_in?: number };
  if (!parsed.access_token) throw new Error('Entra token response carried no access_token');
  entraTokenCache.set(destination.id, {
    token: parsed.access_token, expiresAt: Date.now() + (parsed.expires_in ?? 3600) * 1000,
  });
  return parsed.access_token;
}

export function clearEntraTokenCache() { entraTokenCache.clear(); }

// ---------------------------------------------------------------------------
// Splunk HEC.
// ---------------------------------------------------------------------------

function hecBase(destination: SiemDestinationLike): string {
  return destination.endpointUrl.replace(/\/+$/, '');
}

export function hecAckEnabled(destination: { config: Record<string, unknown> }): boolean {
  return destination.config.ackEnabled === true;
}

export function hecChannel(destination: { config: Record<string, unknown> }): string | null {
  return typeof destination.config.ackChannel === 'string' && destination.config.ackChannel
    ? destination.config.ackChannel : null;
}

async function sendSplunkHec(events: SiemEvent[], destination: SiemDestinationLike, deps: SiemAdapterDeps): Promise<SiemBatchOutcome> {
  if (!destination.secret) {
    return { outcome: 'PERMANENT_FAILURE', errorType: 'SIEM_SECRET_MISSING', retryAfterMs: null, stage: null, httpStatus: null, ackId: null, ackChannel: null };
  }
  const ack = hecAckEnabled(destination) && hecChannel(destination) !== null;
  const body = events.map((event) => JSON.stringify({
    time: Math.floor(new Date(event.occurred_at).getTime() / 1000),
    host: typeof destination.config.host === 'string' ? destination.config.host : 'suzubase',
    source: typeof destination.config.source === 'string' ? destination.config.source : 'suzubase',
    sourcetype: typeof destination.config.sourcetype === 'string' ? destination.config.sourcetype : 'suzubase:audit',
    ...(typeof destination.config.index === 'string' && destination.config.index ? { index: destination.config.index } : {}),
    event,
  })).join('\n');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Splunk ${destination.secret}`,
    ...(ack ? { 'X-Splunk-Request-Channel': hecChannel(destination)! } : {}),
  };
  const sent = await postWithGate(hecBase(destination) + '/services/collector/event', headers, body, deps);
  if ('outcome' in sent) return sent.outcome;
  if (sent.status < 200 || sent.status >= 300) return httpOutcome(sent.status, sent.headers, sent.bodyText);
  const parsed = parseJsonObject(sent.bodyText);
  if (!parsed || typeof parsed.code !== 'number') {
    // A 2xx we cannot interpret: the transport was accepted, the
    // receiver confirmed nothing we can name.
    return { outcome: 'SUCCEEDED', errorType: 'NONE', retryAfterMs: null, stage: 'sent', httpStatus: sent.status, ackId: null, ackChannel: null };
  }
  const hecCode = parsed.code as number;
  if (hecCode === 0) {
    return {
      outcome: 'SUCCEEDED', errorType: 'NONE', retryAfterMs: null, stage: 'acknowledged',
      httpStatus: sent.status,
      ackId: ack && typeof parsed.ackId === 'number' ? String(parsed.ackId) : null,
      ackChannel: ack ? hecChannel(destination) : null,
    };
  }
  // HEC application codes: 8 (internal error) and 9 (server busy) are
  // transient; the rest (invalid token/format/data) will not heal by
  // retrying the identical batch.
  const retryable = hecCode === 8 || hecCode === 9;
  return {
    outcome: retryable ? 'RETRYABLE_FAILURE' : 'PERMANENT_FAILURE',
    errorType: 'HEC_CODE_' + hecCode, retryAfterMs: null, stage: null,
    httpStatus: sent.status, ackId: null, ackChannel: null,
  };
}

export async function pollSplunkAcks(
  destination: SiemDestinationLike,
  pending: { deliveryId: string; ackId: string; ackChannel: string }[],
  deps: SiemAdapterDeps,
): Promise<Map<string, boolean>> {
  const result = new Map<string, boolean>();
  if (!destination.secret || !pending.length) return result;
  const byChannel = new Map<string, { deliveryId: string; ackId: string }[]>();
  for (const entry of pending) {
    const list = byChannel.get(entry.ackChannel) ?? [];
    list.push(entry);
    byChannel.set(entry.ackChannel, list);
  }
  for (const [channel, entries] of byChannel) {
    // The ack contract (verified live against Splunk 10.6): the
    // channel rides the X-Splunk-Request-Channel header (missing ->
    // HEC code 10) and the body is a flat ack-id array,
    // {"acks":[id,...]}; the reply maps ids to booleans.
    const body = JSON.stringify({ acks: entries.map((entry) => Number(entry.ackId)) });
    const polled = await postWithGate(hecBase(destination) + '/services/collector/ack', {
      'Content-Type': 'application/json', Authorization: `Splunk ${destination.secret}`,
      'X-Splunk-Request-Channel': channel,
    }, body, deps);
    if ('outcome' in polled) continue;
    if (polled.status < 200 || polled.status >= 300) continue;
    const parsed = parseJsonObject(polled.bodyText);
    const acks = parsed?.acks as Record<string, boolean> | undefined;
    if (!acks) continue;
    for (const entry of entries) {
      if (acks[entry.ackId] === true) result.set(entry.deliveryId, true);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Microsoft Sentinel (Azure Monitor Logs Ingestion API).
// ---------------------------------------------------------------------------

export const SENTINEL_DCE_SUFFIXES = ['.ingest.monitor.azure.com', '.ingest.monitor.azure.cn', '.ingest.monitor.azure.us'] as const;

export function isSentinelDceUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && SENTINEL_DCE_SUFFIXES.some((suffix) => url.hostname.endsWith(suffix));
  } catch { return false; }
}

async function sendSentinelLogs(events: SiemEvent[], destination: SiemDestinationLike, deps: SiemAdapterDeps): Promise<SiemBatchOutcome> {
  const dcr = String(destination.config.dcrImmutableId ?? '');
  const stream = String(destination.config.streamName ?? '');
  if (!dcr || !stream) {
    return { outcome: 'PERMANENT_FAILURE', errorType: 'SIEM_CONFIG_MISSING', retryAfterMs: null, stage: null, httpStatus: null, ackId: null, ackChannel: null };
  }
  let token: string;
  try { token = await deps.tokenProvider(destination); } catch (error) {
    return {
      outcome: 'RETRYABLE_FAILURE', errorType: 'ENTRA_TOKEN_FAILED', retryAfterMs: null, stage: null,
      httpStatus: null, ackId: null, ackChannel: null,
    };
  }
  const url = `${destination.endpointUrl.replace(/\/+$/, '')}/dataCollectionRules/${encodeURIComponent(dcr)}/streams/${encodeURIComponent(stream)}?api-version=2023-01-01`;
  const records = events.map((event) => ({
    TimeGenerated: event.occurred_at,
    EventId: event.event_id,
    TenantId: event.tenant_id,
    ActorId: event.actor_id,
    ActorName: event.actor_name,
    Action: event.action,
    Module: event.module,
    TargetType: event.target_type,
    TargetId: event.target_id,
    Result: event.result,
    Severity: event.severity,
    SourceCategory: event.source_category,
    CorrelationId: event.correlation_id,
    SchemaVersion: event.schema_version,
    Detail: JSON.stringify(event.detail),
  }));
  const sent = await postWithGate(url, {
    'Content-Type': 'application/json', Authorization: `Bearer ${token}`,
  }, JSON.stringify(records), deps);
  if ('outcome' in sent) return sent.outcome;
  if (sent.status >= 200 && sent.status < 300) {
    // 204 is the documented acceptance. Indexing inside Sentinel is not
    // verifiable through this API, so the stage stops at 'acknowledged'.
    return { outcome: 'SUCCEEDED', errorType: 'NONE', retryAfterMs: null, stage: 'acknowledged', httpStatus: sent.status, ackId: null, ackChannel: null };
  }
  return httpOutcome(sent.status, sent.headers, sent.bodyText);
}

// ---------------------------------------------------------------------------
// Generic HTTPS/JSON.
// ---------------------------------------------------------------------------

async function sendHttpsJson(events: SiemEvent[], destination: SiemDestinationLike, deps: SiemAdapterDeps): Promise<SiemBatchOutcome> {
  const body = JSON.stringify({
    schema_version: 1, sent_at: new Date().toISOString(), events,
  });
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (destination.secret) {
    const timestamp = String(Date.now());
    const batchId = events[0]?.event_id ?? BATCH_ID_FALLBACK;
    headers['X-Suzubase-Timestamp'] = timestamp;
    headers['X-Suzubase-Batch-Id'] = batchId;
    headers['X-Suzubase-Signature'] = webhookSignature(destination.secret, timestamp, batchId, body);
  }
  const sent = await postWithGate(destination.endpointUrl, headers, body, deps);
  if ('outcome' in sent) return sent.outcome;
  if (sent.status >= 200 && sent.status < 300) {
    return { outcome: 'SUCCEEDED', errorType: 'NONE', retryAfterMs: null, stage: 'sent', httpStatus: sent.status, ackId: null, ackChannel: null };
  }
  return httpOutcome(sent.status, sent.headers, sent.bodyText);
}

export function sendSiemBatch(events: SiemEvent[], destination: SiemDestinationLike, deps: SiemAdapterDeps): Promise<SiemBatchOutcome> {
  switch (destination.kind) {
    case 'splunk_hec': return sendSplunkHec(events, destination, deps);
    case 'sentinel_logs': return sendSentinelLogs(events, destination, deps);
    case 'https_json': return sendHttpsJson(events, destination, deps);
    default: throw new Error('Unknown SIEM destination kind: ' + String(destination.kind));
  }
}
