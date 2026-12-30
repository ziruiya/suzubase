import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, HttpException, Injectable,
  NotFoundException, Param, Post, Put, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  and, desc, eq, inArray, isNull, sql,
  connectorConnections, fileReferences, files, notifications, tenantMembers, tenants, withTenantTransaction,
  type ConnectorConnectionStatus, type ConnectorService as ConnectorServiceKind,
  type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { identifier, parseInput } from './validation';
import { z } from 'zod';
import { decryptWebhookSecret, encryptWebhookSecret } from './automation-webhook';
import { attachmentKey, localAttachmentStorage } from './storage';
import { writeTenantAudit } from './tenant-audit';
import { FeatureGateService } from './feature-gates';

/**
 * J5 wave 1: the integration-connector framework (brief
 * J5-CONSTRUCTION-BRIEF-20261213 §3). Connections are a first-class tenant
 * resource (NOT the X-W5 SIEM forwarder and NOT the automation WEBHOOK
 * action): an admin registers a connection, authorizes it once through a
 * delegated OAuth flow (Entra authorization code + PKCE), and automation
 * scenarios then act through it as new action types executed by the
 * existing automation engine.
 *
 * Wave 1 ships the framework plus Microsoft Teams (post a channel
 * message) and Outlook (create a calendar event, send mail) against the
 * Microsoft Graph contract. REAL Microsoft 365 live verification is
 * deferred by the 2026-12-13 ledger ruling: this batch closes on mock
 * contract proof, and nothing here may be described as "connected to
 * Microsoft 365" until the live gate passes. J5-2 (scope verdict
 * 2026-12-25) raises the factory FeatureGate state to `preview` so
 * tenant administrators can configure the surface, wires the operator
 * environment through the deployment, and adds the Q9 expiry email;
 * the live gate itself remains open.
 *
 * Credential material lives only in connector_connections
 * .credential_encrypted (the gcm1 envelope shared with webhook secrets);
 * API views expose credentialSet booleans and never the material.
 */

// ---------------------------------------------------------------- config

export interface ConnectorEnvironment {
  graphBaseUrl: string;
  entraBaseUrl: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  allowLocalEndpoints: boolean;
  monthlyStepCap: number;
  expiryEmailEnabled: boolean;
}

export function connectorEnvironment(): ConnectorEnvironment {
  return {
    graphBaseUrl: (process.env.SUZUBASE_CONNECTOR_GRAPH_BASE_URL ?? 'https://graph.microsoft.com').replace(/\/+$/, ''),
    entraBaseUrl: (process.env.SUZUBASE_CONNECTOR_ENTRA_BASE_URL ?? 'https://login.microsoftonline.com').replace(/\/+$/, ''),
    clientId: process.env.SUZUBASE_CONNECTOR_ENTRA_CLIENT_ID ?? '',
    clientSecret: process.env.SUZUBASE_CONNECTOR_ENTRA_CLIENT_SECRET ?? '',
    redirectUri: process.env.SUZUBASE_CONNECTOR_REDIRECT_URI ?? '',
    allowLocalEndpoints: process.env.SUZUBASE_CONNECTOR_ALLOW_LOCAL_ENDPOINTS === '1',
    monthlyStepCap: Number(process.env.SUZUBASE_CONNECTOR_MONTHLY_STEP_CAP ?? 1000),
    // Q9 (J5 scope verdict 2026-12-25): when a connection flips to
    // expired, tenant administrators receive one email by default.
    // The operator turns it off with SUZUBASE_CONNECTOR_EXPIRY_EMAIL=0;
    // the tenant-wide and per-member mail switches still apply at
    // delivery time (see notification-worker).
    expiryEmailEnabled: process.env.SUZUBASE_CONNECTOR_EXPIRY_EMAIL !== '0',
  };
}

/**
 * Whether this deployment can run the delegated OAuth flow at all:
 * the Entra application credentials and the redirect URI must ALL be
 * configured. Anything less fails closed -- authorization cannot
 * start, and the administration surface reports the deployment as
 * not configured instead of pretending connections can be authorized.
 */
export function connectorOAuthConfigured(env: ConnectorEnvironment): boolean {
  return Boolean(env.clientId && env.clientSecret && env.redirectUri);
}

function assertEndpointAllowed(rawUrl: string, env: ConnectorEnvironment) {
  let url: URL;
  try { url = new URL(rawUrl); } catch { throw new Error('Connector endpoint is not a valid URL: ' + rawUrl); }
  if (url.protocol === 'https:') return;
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(url.hostname);
  if (url.protocol === 'http:' && loopback && env.allowLocalEndpoints) return;
  throw new Error('Connector endpoints must use https (plain http is limited to loopback test endpoints explicitly enabled by the operator)');
}

// ------------------------------------------------------- failure taxonomy

/** The six provider-failure categories of brief §3.2, plus two internal
 * categories (usage cap, consent) that never describe a provider call. */
export type ConnectorFailureCategory =
  | 'auth_expired' | 'forbidden' | 'rate_limited' | 'upstream'
  | 'configuration' | 'internal' | 'usage_cap' | 'consent_required';

const CATEGORY_CODES: Record<ConnectorFailureCategory, string> = {
  auth_expired: 'CONNECTOR_AUTH_EXPIRED',
  forbidden: 'CONNECTOR_FORBIDDEN',
  rate_limited: 'CONNECTOR_RATE_LIMITED',
  upstream: 'CONNECTOR_UPSTREAM_ERROR',
  configuration: 'CONNECTOR_CONFIGURATION_ERROR',
  internal: 'CONNECTOR_INTERNAL',
  usage_cap: 'CONNECTOR_USAGE_CAP_REACHED',
  consent_required: 'CONNECTOR_CONSENT_REQUIRED',
};

export class ConnectorFailure extends Error {
  readonly category: ConnectorFailureCategory;
  readonly code: string;
  connectionId?: string;
  service?: ConnectorServiceKind;
  constructor(category: ConnectorFailureCategory, message: string, code = CATEGORY_CODES[category]) {
    super(message);
    this.name = 'ConnectorFailure';
    this.category = category;
    this.code = code;
    // automation's actionErrorCode reads error.code; keep it visible.
    (this as unknown as { code: string }).code = code;
  }
}

export function asConnectorFailure(error: unknown): ConnectorFailure | undefined {
  if (error instanceof ConnectorFailure) return error;
  const candidate = error as { category?: unknown; code?: unknown } | null;
  if (candidate && typeof candidate.category === 'string' && typeof candidate.code === 'string' &&
    (Object.values(CATEGORY_CODES) as string[]).includes(candidate.code)) {
    const failure = new ConnectorFailure(candidate.category as ConnectorFailureCategory,
      error instanceof Error ? error.message : String(error), candidate.code as string);
    const extra = error as { connectionId?: string; service?: ConnectorServiceKind };
    failure.connectionId = extra.connectionId;
    failure.service = extra.service;
    return failure;
  }
  return undefined;
}

// ------------------------------------------------------------- transport

export interface ConnectorHttpRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH';
  url: string;
  headers?: Record<string, string>;
  body?: string;
  /** Raw payload for binary transfers (OneDrive content upload); when
   * present it wins over `body`. */
  bodyBytes?: Buffer;
}

export interface ConnectorHttpResponse {
  status: number;
  headers: Record<string, string>;
  bodyText: string;
  /** Authoritative payload bytes (bodyText is a UTF-8 view of them and
   * is lossy for binary content). */
  bodyBytes?: Buffer;
}

export type ConnectorHttp = (request: ConnectorHttpRequest) => Promise<ConnectorHttpResponse>;

export interface ConnectorDeps {
  http?: ConnectorHttp;
  now?: () => Date;
}

const defaultConnectorHttp: ConnectorHttp = async (request) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(request.url, {
      method: request.method, headers: request.headers,
      body: request.bodyBytes ? new Uint8Array(request.bodyBytes) : request.body,
      redirect: 'manual', signal: controller.signal,
    });
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => { headers[key.toLowerCase()] = value; });
    const bytes = Buffer.from(await response.arrayBuffer());
    return { status: response.status, headers, bodyText: bytes.toString('utf8'), bodyBytes: bytes };
  } finally {
    clearTimeout(timer);
  }
};

function parseJsonObject(bodyText: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(bodyText) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

function graphErrorMessage(body: Record<string, unknown> | undefined, fallback: string): string {
  const error = body?.error as Record<string, unknown> | undefined;
  const message = typeof error?.message === 'string' ? error.message
    : typeof body?.error_description === 'string' ? body.error_description : undefined;
  const code = typeof error?.code === 'string' ? error.code : undefined;
  return [code, message].filter(Boolean).join(': ') || fallback;
}

/** Classify a Graph/Entra HTTP failure into the §3.2 taxonomy. */
export function classifyHttpFailure(status: number, bodyText: string, headers: Record<string, string>): ConnectorFailure {
  const body = parseJsonObject(bodyText);
  const message = graphErrorMessage(body, `Provider returned HTTP ${status}`);
  if (status === 401) return new ConnectorFailure('auth_expired', message);
  if (status === 403) return new ConnectorFailure('forbidden', message);
  if (status === 429) {
    const retryAfter = headers['retry-after'];
    return new ConnectorFailure('rate_limited',
      retryAfter ? `${message} (Retry-After: ${retryAfter})` : message);
  }
  if (status >= 500) return new ConnectorFailure('upstream', message);
  // Remaining 4xx: the request itself is wrong for the provider's current
  // state (target team/channel/calendar does not exist, malformed target,
  // missing prerequisite) — an operator configuration problem.
  return new ConnectorFailure('configuration', message);
}

// -------------------------------------------------------- credential blobs

interface CredentialBlob {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: number; // epoch ms
  scope?: string;
}

interface PendingAuthBlob {
  state: string;
  codeVerifier: string;
  createdAt: number;
}

function encryptBlob(value: unknown): string {
  return encryptWebhookSecret(JSON.stringify(value));
}

function decryptBlob<T>(encrypted: string | null): T {
  if (!encrypted) throw new ConnectorFailure('internal', 'Connector credential material is missing');
  try {
    return JSON.parse(decryptWebhookSecret(encrypted)) as T;
  } catch {
    throw new ConnectorFailure('internal', 'Connector credential material cannot be decrypted');
  }
}

const SERVICE_SCOPES: Record<ConnectorServiceKind, string> = {
  teams: 'openid profile offline_access User.Read Team.ReadBasic.All Channel.ReadBasic.All ChannelMessage.Send',
  outlook: 'openid profile offline_access User.Read Calendars.ReadWrite Mail.Send',
  onedrive: 'openid profile offline_access User.Read Files.ReadWrite',
  sharepoint: 'openid profile offline_access User.Read Sites.ReadWrite.All',
  // J5-5: Excel rides the same delegated identity as OneDrive (the
  // workbook plane lives under the drive); the connection is still a
  // separate service row so grants, preflight and usage accounting
  // stay per-service.
  excel: 'openid profile offline_access User.Read Files.ReadWrite',
};

export const CONNECTOR_SERVICE_LABELS: Record<ConnectorServiceKind, string> = {
  teams: 'Microsoft Teams',
  outlook: 'Microsoft Outlook',
  onedrive: 'Microsoft OneDrive',
  sharepoint: 'Microsoft SharePoint',
  excel: 'Microsoft Excel',
};

// ------------------------------------------------------------ Entra OAuth

export function buildAuthorizeUrl(env: ConnectorEnvironment, connection: {
  service: ConnectorServiceKind; externalTenantId: string | null;
}, pending: PendingAuthBlob): string {
  const tenant = connection.externalTenantId ?? 'common';
  const challenge = createHash('sha256').update(pending.codeVerifier).digest('base64url');
  const params = new URLSearchParams({
    client_id: env.clientId,
    response_type: 'code',
    redirect_uri: env.redirectUri,
    response_mode: 'query',
    scope: SERVICE_SCOPES[connection.service],
    state: pending.state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  return `${env.entraBaseUrl}/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize?${params.toString()}`;
}

export function adminConsentUrl(env: ConnectorEnvironment, externalTenantId: string | null): string {
  const tenant = externalTenantId ?? 'common';
  const params = new URLSearchParams({ client_id: env.clientId, redirect_uri: env.redirectUri });
  return `${env.entraBaseUrl}/${encodeURIComponent(tenant)}/adminconsent?${params.toString()}`;
}

function isConsentProblem(error: string | undefined, description: string | undefined): boolean {
  const text = `${error ?? ''} ${description ?? ''}`;
  return /AADSTS65001|consent_required|admin_consent|ConsentRequired/i.test(text)
    || /not consented|consent (is )?required/i.test(text);
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
}

async function entraTokenRequest(deps: Required<ConnectorDeps>, env: ConnectorEnvironment,
  tenant: string, form: URLSearchParams): Promise<TokenResponse> {
  const url = `${env.entraBaseUrl}/${encodeURIComponent(tenant)}/oauth2/v2.0/token`;
  assertEndpointAllowed(url, env);
  let response: ConnectorHttpResponse;
  try {
    response = await deps.http({
      method: 'POST', url,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
  } catch (error) {
    throw new ConnectorFailure('upstream', 'Identity provider is unreachable: ' +
      (error instanceof Error ? error.message : String(error)));
  }
  const body = parseJsonObject(response.bodyText);
  if (response.status < 200 || response.status >= 300) {
    const errorCode = typeof body?.error === 'string' ? body.error : undefined;
    const description = typeof body?.error_description === 'string' ? body.error_description : undefined;
    if (isConsentProblem(errorCode, description)) {
      throw new ConnectorFailure('consent_required',
        description ?? 'The organization has not granted admin consent for this application');
    }
    if (errorCode === 'invalid_grant') {
      throw new ConnectorFailure('auth_expired', description ?? 'The authorization grant is no longer valid');
    }
    throw classifyHttpFailure(response.status, response.bodyText, response.headers);
  }
  if (!body || typeof body.access_token !== 'string') {
    throw new ConnectorFailure('upstream', 'Identity provider returned a malformed token response');
  }
  return body as unknown as TokenResponse;
}

function blobFromToken(token: TokenResponse, now: Date, previous?: CredentialBlob): CredentialBlob {
  return {
    accessToken: token.access_token,
    refreshToken: token.refresh_token ?? previous?.refreshToken ?? '',
    accessExpiresAt: now.getTime() + (token.expires_in ?? 3600) * 1000,
    scope: token.scope ?? previous?.scope,
  };
}

// ------------------------------------------------------------- Graph calls

async function graphCall(deps: Required<ConnectorDeps>, env: ConnectorEnvironment, accessToken: string,
  method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown): Promise<{ status: number; headers: Record<string, string>; json: Record<string, unknown> | undefined }> {
  const url = `${env.graphBaseUrl}${path}`;
  assertEndpointAllowed(url, env);
  let response: ConnectorHttpResponse;
  try {
    response = await deps.http({
      method, url,
      headers: {
        authorization: `Bearer ${accessToken}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (error) {
    if (error instanceof ConnectorFailure) throw error;
    throw new ConnectorFailure('upstream', 'Microsoft Graph is unreachable: ' +
      (error instanceof Error ? error.message : String(error)));
  }
  if (response.status < 200 || response.status >= 300) {
    throw classifyHttpFailure(response.status, response.bodyText, response.headers);
  }
  return { status: response.status, headers: response.headers, json: parseJsonObject(response.bodyText) };
}

function graphId(json: Record<string, unknown> | undefined, fallback: string): string {
  return typeof json?.id === 'string' && json.id ? json.id : fallback;
}

export async function graphPostTeamsMessage(deps: Required<ConnectorDeps>, env: ConnectorEnvironment,
  accessToken: string, target: { teamId: string; channelId: string; message: string }): Promise<string> {
  const { json } = await graphCall(deps, env, accessToken, 'POST',
    `/v1.0/teams/${encodeURIComponent(target.teamId)}/channels/${encodeURIComponent(target.channelId)}/messages`,
    { body: { contentType: 'text', content: target.message } });
  return graphId(json, 'teams-message');
}

export async function graphCreateCalendarEvent(deps: Required<ConnectorDeps>, env: ConnectorEnvironment,
  accessToken: string, event: {
    calendarId?: string; subject: string; body?: string;
    startIso: string; endIso: string; timeZone: string;
  }): Promise<string> {
  const calendar = event.calendarId ? `/calendars/${encodeURIComponent(event.calendarId)}` : '';
  const { json } = await graphCall(deps, env, accessToken, 'POST', `/v1.0/me${calendar}/events`, {
    subject: event.subject,
    body: { contentType: 'text', content: event.body ?? '' },
    start: { dateTime: event.startIso, timeZone: event.timeZone },
    end: { dateTime: event.endIso, timeZone: event.timeZone },
  });
  return graphId(json, 'calendar-event');
}

export async function graphSendMail(deps: Required<ConnectorDeps>, env: ConnectorEnvironment,
  accessToken: string, mail: { toRecipients: string[]; subject: string; body: string }): Promise<string> {
  const { headers } = await graphCall(deps, env, accessToken, 'POST', '/v1.0/me/sendMail', {
    message: {
      subject: mail.subject,
      body: { contentType: 'text', content: mail.body },
      toRecipients: mail.toRecipients.map((address) => ({ emailAddress: { address } })),
    },
    saveToSentItems: false,
  });
  return headers['request-id'] ?? 'accepted';
}

async function graphList(deps: Required<ConnectorDeps>, env: ConnectorEnvironment,
  accessToken: string, path: string): Promise<{ id: string; displayName: string }[]> {
  const { json } = await graphCall(deps, env, accessToken, 'GET', path);
  const value = Array.isArray(json?.value) ? json.value as Record<string, unknown>[] : [];
  return value.flatMap((entry) => typeof entry?.id === 'string'
    ? [{ id: entry.id, displayName: typeof entry.displayName === 'string' ? entry.displayName : entry.id }]
    : []);
}

export function graphListTeams(deps: Required<ConnectorDeps>, env: ConnectorEnvironment, accessToken: string) {
  return graphList(deps, env, accessToken, '/v1.0/me/joinedTeams');
}

export function graphListChannels(deps: Required<ConnectorDeps>, env: ConnectorEnvironment,
  accessToken: string, teamId: string) {
  return graphList(deps, env, accessToken, `/v1.0/teams/${encodeURIComponent(teamId)}/channels`);
}

/** Outlook calendars of the authorized account. Graph names the
 * display field `name` on calendars, unlike teams/channels, so the
 * shared graphList mapping (displayName only) fell back to the
 * calendar id and the picker never showed calendar names (live
 * finding 2026-12-27, batch 12). Name wins, displayName is the
 * fallback, then the id. */
export async function graphListCalendars(deps: Required<ConnectorDeps>, env: ConnectorEnvironment,
  accessToken: string): Promise<{ id: string; displayName: string }[]> {
  const { json } = await graphCall(deps, env, accessToken, 'GET', '/v1.0/me/calendars');
  const value = Array.isArray(json?.value) ? json.value as Record<string, unknown>[] : [];
  return value.flatMap((entry) => typeof entry?.id === 'string'
    ? [{
      id: entry.id,
      displayName: typeof entry.name === 'string' ? entry.name
        : typeof entry.displayName === 'string' ? entry.displayName : entry.id,
    }]
    : []);
}

/** OneDrive drives of the authorized account (J5-3). Graph names the
 * display field `name` on drives, unlike teams/channels (calendars
 * use `name` too since batch 12 -- see graphListCalendars). */
export async function graphListDrives(deps: Required<ConnectorDeps>, env: ConnectorEnvironment,
  accessToken: string): Promise<{ id: string; displayName: string }[]> {
  const { json } = await graphCall(deps, env, accessToken, 'GET', '/v1.0/me/drives');
  const value = Array.isArray(json?.value) ? json.value as Record<string, unknown>[] : [];
  return value.flatMap((entry) => typeof entry?.id === 'string'
    ? [{ id: entry.id, displayName: typeof entry.name === 'string' ? entry.name : entry.id }]
    : []);
}

// ------------------------------------------------- SharePoint plane
// (J5-4: SharePoint rides the SAME Graph drives model as OneDrive --
// sites own drives (document libraries), and drive items behave
// identically once addressed by drive id. Enumeration is whatever the
// authorized account itself can see in Graph: the sites search only
// returns sites the account has access to, and a site the account
// cannot see answers exactly like a site that does not exist, so no
// surface here can enumerate or leak beyond the authorized identity.)

export async function graphListSites(deps: Required<ConnectorDeps>, env: ConnectorEnvironment,
  accessToken: string): Promise<{ id: string; displayName: string }[]> {
  const { json } = await graphCall(deps, env, accessToken, 'GET', '/v1.0/sites?search=*');
  const value = Array.isArray(json?.value) ? json.value as Record<string, unknown>[] : [];
  return value.flatMap((entry) => typeof entry?.id === 'string'
    ? [{
      id: entry.id,
      displayName: typeof entry.displayName === 'string' ? entry.displayName
        : typeof entry.name === 'string' ? entry.name : entry.id,
    }]
    : []);
}

export async function graphListSiteDrives(deps: Required<ConnectorDeps>, env: ConnectorEnvironment,
  accessToken: string, siteId: string): Promise<{ id: string; displayName: string }[]> {
  const { json } = await graphCall(deps, env, accessToken, 'GET',
    `/v1.0/sites/${encodeURIComponent(siteId)}/drives`);
  const value = Array.isArray(json?.value) ? json.value as Record<string, unknown>[] : [];
  return value.flatMap((entry) => typeof entry?.id === 'string'
    ? [{ id: entry.id, displayName: typeof entry.name === 'string' ? entry.name : entry.id }]
    : []);
}

export function graphListSiteLists(deps: Required<ConnectorDeps>, env: ConnectorEnvironment,
  accessToken: string, siteId: string) {
  return graphList(deps, env, accessToken, `/v1.0/sites/${encodeURIComponent(siteId)}/lists`);
}

// ------------------------------------------------- OneDrive file plane
// (J5-3: upload / download actions + the polling delta feed behind the
// connector.fileChanged trigger. All calls stay inside the authorized
// account of the connection; item ids and paths come from the rule
// configuration or from delta responses, never from record data the
// executing user could not already read.)
//
// J5-4: the same plane serves SharePoint when a drive id is named --
// Graph addresses a site drive's items identically under
// /drives/{driveId}; without a drive id the calls keep the J5-3 shape
// under /me/drive (the authorized account's own drive).

/** Base path of a drive: the account's own drive, or one named drive
 * (a SharePoint document library) when driveId is given. */
function driveBasePath(driveId?: string): string {
  return driveId ? `/v1.0/drives/${encodeURIComponent(driveId)}` : '/v1.0/me/drive';
}

/**
 * J53-F3 (shared by the OneDrive and SharePoint download paths and the
 * SharePoint upload folder path): reject traversal segments explicitly
 * at the validation layer -- raw or percent-encoded -- instead of
 * relying on downstream URL normalization to collapse them.
 * Normalization resolves '..' against the request URL and can carry
 * the path outside the drive prefix before the request ever leaves; an
 * encoded spelling must not slip past by decoding later, either. A
 * decoded segment that contains a separator is rejected for the same
 * reason. Throws a configuration ConnectorFailure; no request is made.
 */
export function assertDrivePathHasNoTraversal(rawPath: string, label: string): void {
  const segments = rawPath.replace(/^\/+|\/+$/g, '').split('/');
  for (const segment of segments) {
    let decoded = segment;
    try { decoded = decodeURIComponent(segment); } catch { /* keep the raw segment */ }
    const parts = decoded.split(/[\\/]+/);
    if (parts.some((part) => part === '..' || part === '.')) {
      throw new ConnectorFailure('configuration', `${label} must not contain traversal segments`);
    }
  }
}

export interface DriveItem {
  id: string;
  name: string;
  size?: number;
  mimeType?: string;
  eTag?: string;
  cTag?: string;
  lastModifiedDateTime?: string;
  createdDateTime?: string;
  webUrl?: string;
  folder: boolean;
  deleted: boolean;
  parentId?: string;
}

function driveItemFromJson(entry: Record<string, unknown>): DriveItem | undefined {
  if (typeof entry?.id !== 'string' || typeof entry?.name !== 'string') return undefined;
  const file = entry.file as Record<string, unknown> | undefined;
  const parent = entry.parentReference as Record<string, unknown> | undefined;
  return {
    id: entry.id,
    name: entry.name,
    size: typeof entry.size === 'number' ? entry.size : undefined,
    mimeType: typeof file?.mimeType === 'string' ? file.mimeType : undefined,
    eTag: typeof entry.eTag === 'string' ? entry.eTag : undefined,
    cTag: typeof entry.cTag === 'string' ? entry.cTag : undefined,
    lastModifiedDateTime: typeof entry.lastModifiedDateTime === 'string' ? entry.lastModifiedDateTime : undefined,
    createdDateTime: typeof entry.createdDateTime === 'string' ? entry.createdDateTime : undefined,
    webUrl: typeof entry.webUrl === 'string' ? entry.webUrl : undefined,
    folder: Boolean(entry.folder),
    deleted: Boolean(entry.deleted),
    parentId: typeof parent?.id === 'string' ? parent.id : undefined,
  };
}

/** GET an absolute provider URL (delta next/delta links are absolute).
 * The URL still passes the endpoint policy, so a hostile or corrupted
 * link cannot steer the client off the provider surface. */
async function graphAbsoluteGet(deps: Required<ConnectorDeps>, env: ConnectorEnvironment,
  accessToken: string, url: string): Promise<{ status: number; headers: Record<string, string>; json: Record<string, unknown> | undefined; bodyBytes: Buffer }> {
  assertEndpointAllowed(url, env);
  let response: ConnectorHttpResponse;
  try {
    response = await deps.http({ method: 'GET', url, headers: { authorization: `Bearer ${accessToken}` } });
  } catch (error) {
    if (error instanceof ConnectorFailure) throw error;
    throw new ConnectorFailure('upstream', 'Microsoft Graph is unreachable: ' +
      (error instanceof Error ? error.message : String(error)));
  }
  if (response.status < 200 || response.status >= 300) {
    throw classifyHttpFailure(response.status, response.bodyText, response.headers);
  }
  return {
    status: response.status, headers: response.headers,
    json: parseJsonObject(response.bodyText),
    bodyBytes: response.bodyBytes ?? Buffer.from(response.bodyText, 'utf8'),
  };
}

/**
 * One delta pass over a drive folder (or the root): follows nextLink
 * pages and returns the terminal deltaLink as the next cursor. With no
 * cursor this is the initial enumeration (the caller treats it as the
 * baseline and fires nothing).
 */
export async function graphDriveDelta(deps: Required<ConnectorDeps>, env: ConnectorEnvironment,
  accessToken: string, folderItemId: string, cursor: string | null, driveId?: string,
): Promise<{ items: DriveItem[]; deltaLink: string }> {
  const scope = !folderItemId || folderItemId === 'root'
    ? 'root' : `items/${encodeURIComponent(folderItemId)}`;
  let url = cursor ?? `${env.graphBaseUrl}${driveBasePath(driveId)}/${scope}/delta`;
  const items: DriveItem[] = [];
  for (let page = 0; page < 50; page += 1) {
    const { json } = await graphAbsoluteGet(deps, env, accessToken, url);
    const value = Array.isArray(json?.value) ? json.value as Record<string, unknown>[] : [];
    for (const entry of value) {
      const item = driveItemFromJson(entry);
      if (item) items.push(item);
    }
    const nextLink = typeof json?.['@odata.nextLink'] === 'string' ? json['@odata.nextLink'] : undefined;
    const deltaLink = typeof json?.['@odata.deltaLink'] === 'string' ? json['@odata.deltaLink'] : undefined;
    if (nextLink) { url = nextLink; continue; }
    if (!deltaLink) throw new ConnectorFailure('upstream', 'Microsoft Graph delta response carried no delta link');
    return { items, deltaLink };
  }
  throw new ConnectorFailure('upstream', 'Microsoft Graph delta response paged beyond the safety bound');
}

/** J53-F3, shared since J5-5: reject traversal segments in a
 * root-relative drive path explicitly at the validation layer -- raw
 * or percent-encoded -- instead of relying on downstream URL
 * normalization to collapse them. Normalization resolves '..'
 * against the request URL and can carry the path outside the drive
 * prefix before the request ever leaves; an encoded spelling must
 * not slip past by decoding later, either. A decoded segment that
 * contains a separator is rejected for the same reason. Returns the
 * path's segments for the caller to encode. Every drive-addressing
 * surface (download itemPath, Excel workbook itemPath, and -- since
 * J53-FIX-F1 closed inside J5-5 -- the upload drivePath) runs this
 * same check; no surface may grow a weaker variant. */
export function assertDrivePathSegmentsSafe(path: string, refusal: string): string[] {
  const segments = path.replace(/^\/+|\/+$/g, '').split('/');
  for (const segment of segments) {
    let decoded = segment;
    try { decoded = decodeURIComponent(segment); } catch { /* keep the raw segment */ }
    const parts = decoded.split(/[\\/]+/);
    if (parts.some((part) => part === '..' || part === '.')) {
      throw new ConnectorFailure('configuration', refusal);
    }
  }
  return segments;
}

/** Resolves a drive item addressed by its root-relative path, under
 * the shared F3 segment validation (J5-3 download, J5-5 Excel). */
export async function graphResolveDriveItemByPath(deps: Required<ConnectorDeps>,
  env: ConnectorEnvironment, accessToken: string, itemPath: string): Promise<DriveItem> {
  const segments = assertDrivePathSegmentsSafe(itemPath,
    'OneDrive download path must not contain traversal segments');
  const encodedPath = segments.map((segment) => encodeURIComponent(segment)).join('/');
  const { json } = await graphCall(deps, env, accessToken, 'GET',
    `/v1.0/me/drive/root:/${encodedPath}`);
  const item = json ? driveItemFromJson(json) : undefined;
  if (!item) throw new ConnectorFailure('upstream', 'Microsoft Graph returned a malformed drive item');
  return item;
}

export async function graphGetDriveItem(deps: Required<ConnectorDeps>, env: ConnectorEnvironment,
  accessToken: string, itemId: string, driveId?: string): Promise<DriveItem> {
  const { json } = await graphCall(deps, env, accessToken, 'GET',
    `${driveBasePath(driveId)}/items/${encodeURIComponent(itemId)}`);
  const item = json ? driveItemFromJson(json) : undefined;
  if (!item) throw new ConnectorFailure('upstream', 'Microsoft Graph returned a malformed drive item');
  return item;
}

/** Resolve a root-relative path inside a drive to its item (the
 * by-path twin of graphGetDriveItem). The caller must already have run
 * the path through assertDrivePathHasNoTraversal. */
export async function graphGetDriveItemByPath(deps: Required<ConnectorDeps>, env: ConnectorEnvironment,
  accessToken: string, itemPath: string, driveId?: string): Promise<DriveItem> {
  const encodedPath = itemPath.replace(/^\/+|\/+$/g, '').split('/')
    .map((segment) => encodeURIComponent(segment)).join('/');
  const { json } = await graphCall(deps, env, accessToken, 'GET',
    `${driveBasePath(driveId)}/root:/${encodedPath}`);
  const item = json ? driveItemFromJson(json) : undefined;
  if (!item) throw new ConnectorFailure('upstream', 'Microsoft Graph returned a malformed drive item');
  return item;
}

/** Download an item's bytes. Graph answers the content GET with a
 * redirect to a pre-authenticated URL; the follow-up request must NOT
 * carry the bearer token (the URL itself is the credential), and it
 * still passes the endpoint policy. A direct 200 (some stand-ins) is
 * accepted as-is. */
export async function graphDownloadDriveItem(deps: Required<ConnectorDeps>, env: ConnectorEnvironment,
  accessToken: string, itemId: string, driveId?: string): Promise<{ bytes: Buffer; contentType?: string }> {
  const url = `${env.graphBaseUrl}${driveBasePath(driveId)}/items/${encodeURIComponent(itemId)}/content`;
  assertEndpointAllowed(url, env);
  let response: ConnectorHttpResponse;
  try {
    response = await deps.http({ method: 'GET', url, headers: { authorization: `Bearer ${accessToken}` } });
  } catch (error) {
    if (error instanceof ConnectorFailure) throw error;
    throw new ConnectorFailure('upstream', 'Microsoft Graph is unreachable: ' +
      (error instanceof Error ? error.message : String(error)));
  }
  if (response.status >= 300 && response.status < 400 && response.headers.location) {
    const location = response.headers.location;
    assertEndpointAllowed(location, env);
    let followed: ConnectorHttpResponse;
    try {
      followed = await deps.http({ method: 'GET', url: location });
    } catch (error) {
      throw new ConnectorFailure('upstream', 'OneDrive download target is unreachable: ' +
        (error instanceof Error ? error.message : String(error)));
    }
    if (followed.status < 200 || followed.status >= 300) {
      throw classifyHttpFailure(followed.status, followed.bodyText, followed.headers);
    }
    return {
      bytes: followed.bodyBytes ?? Buffer.from(followed.bodyText, 'utf8'),
      contentType: followed.headers['content-type'],
    };
  }
  if (response.status < 200 || response.status >= 300) {
    throw classifyHttpFailure(response.status, response.bodyText, response.headers);
  }
  return {
    bytes: response.bodyBytes ?? Buffer.from(response.bodyText, 'utf8'),
    contentType: response.headers['content-type'],
  };
}

/** Simple upload (PUT content) for payloads up to the Graph simple-upload
 * ceiling of 4 MiB; larger payloads fail as a configuration error rather
 * than silently truncating (resumable upload sessions are out of the
 * J5-3 scope freeze). `drivePath` is a root-relative path such as
 * "Reports/2026/summary.pdf". */
export async function graphUploadDriveItem(deps: Required<ConnectorDeps>, env: ConnectorEnvironment,
  accessToken: string, drivePath: string, bytes: Buffer, contentType: string,
  driveId?: string): Promise<DriveItem> {
  if (bytes.length > 4 * 1024 * 1024) {
    throw new ConnectorFailure('configuration',
      'Drive simple upload is limited to 4 MiB per file in this version');
  }
  // J53-FIX-F1 (closed inside J5-5): the upload drivePath -- the
  // template-rendered folder path joined with the stored file name --
  // passes the same F3 traversal-segment validation as every other
  // drive-addressing surface before the request URL is built, so a
  // crafted folder template or file name cannot carry the upload
  // outside the drive prefix either.
  const safeSegments = assertDrivePathSegmentsSafe(drivePath,
    'OneDrive upload path must not contain traversal segments');
  const encodedPath = safeSegments.map((segment) => encodeURIComponent(segment)).join('/');
  const url = `${env.graphBaseUrl}${driveBasePath(driveId)}/root:/${encodedPath}:/content`;
  assertEndpointAllowed(url, env);
  let response: ConnectorHttpResponse;
  try {
    response = await deps.http({
      method: 'PUT', url,
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': contentType },
      bodyBytes: bytes,
    });
  } catch (error) {
    if (error instanceof ConnectorFailure) throw error;
    throw new ConnectorFailure('upstream', 'Microsoft Graph is unreachable: ' +
      (error instanceof Error ? error.message : String(error)));
  }
  if (response.status < 200 || response.status >= 300) {
    throw classifyHttpFailure(response.status, response.bodyText, response.headers);
  }
  const json = parseJsonObject(response.bodyText);
  const item = json ? driveItemFromJson(json) : undefined;
  if (!item) throw new ConnectorFailure('upstream', 'Microsoft Graph returned a malformed upload result');
  return item;
}

/** Create a folder inside a drive (J5-4, SharePoint document
 * libraries; the Graph shape is drive-generic). The parent is an item
 * id or 'root'. A name collision fails instead of renaming, so a
 * scenario never silently writes into an unexpected folder. */
export async function graphCreateDriveFolder(deps: Required<ConnectorDeps>, env: ConnectorEnvironment,
  accessToken: string, driveId: string, parentItemId: string, folderName: string): Promise<DriveItem> {
  const parent = !parentItemId || parentItemId === 'root' ? 'root' : encodeURIComponent(parentItemId);
  const { json } = await graphCall(deps, env, accessToken, 'POST',
    `${driveBasePath(driveId)}/items/${parent}/children`, {
      name: folderName, folder: {}, '@microsoft.graph.conflictBehavior': 'fail',
    });
  const item = json ? driveItemFromJson(json) : undefined;
  if (!item) throw new ConnectorFailure('upstream', 'Microsoft Graph returned a malformed folder result');
  return item;
}

/** Append one item to a SharePoint list (J5-4 条目追加). Field values
 * are resolved by the automation engine from the trigger record under
 * the run's grant before they reach this call; the list and its
 * columns are the rule author's configuration, never record data. */
export async function graphAppendListItem(deps: Required<ConnectorDeps>, env: ConnectorEnvironment,
  accessToken: string, siteId: string, listId: string,
  fields: { name: string; value: unknown }[]): Promise<string> {
  const fieldSet: Record<string, unknown> = {};
  for (const field of fields) fieldSet[field.name] = field.value;
  const { json } = await graphCall(deps, env, accessToken, 'POST',
    `/v1.0/sites/${encodeURIComponent(siteId)}/lists/${encodeURIComponent(listId)}/items`,
    { fields: fieldSet });
  return graphId(json, 'list-item');
}
// ---------------------------------------------------- Excel plane (J5-5)
// The workbook plane of the authorized account's drive: a workbook is
// a drive item (located by id or by in-drive path through the same
// resolvers as the OneDrive actions), and its tables / worksheets are
// addressed by NAME, which Graph accepts as the resource identifier.
// Cell values are normalized to strings at this boundary -- the frozen
// key-identity semantics of docs/connectors.md -- so every comparison
// the engine makes happens on one canonical form.

/** Canonical string form of a workbook cell: empty stays empty,
 * numbers use their plain decimal spelling, booleans use the
 * spreadsheet spelling, strings pass through untrimmed (trimming is
 * a comparison concern, applied by excelCellKey). */
export function excelCellToString(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  return JSON.stringify(value) ?? '';
}

/** The identity form of a cell used for key matching: the canonical
 * string, trimmed. An empty result means the cell carries no
 * identity (a row with an empty key cell is never matched, appended
 * over, or detected). */
export function excelCellKey(value: unknown): string {
  return excelCellToString(value).trim();
}

function workbookBase(itemId: string): string {
  return `/v1.0/me/drive/items/${encodeURIComponent(itemId)}/workbook`;
}

export async function graphListWorkbookTables(deps: Required<ConnectorDeps>,
  env: ConnectorEnvironment, accessToken: string, itemId: string,
): Promise<{ id: string; name: string }[]> {
  const { json } = await graphCall(deps, env, accessToken, 'GET', `${workbookBase(itemId)}/tables`);
  const value = Array.isArray(json?.value) ? json.value as Record<string, unknown>[] : [];
  return value.flatMap((entry) => typeof entry?.name === 'string'
    ? [{ id: typeof entry.id === 'string' ? entry.id : entry.name, name: entry.name }] : []);
}

export async function graphListWorkbookWorksheets(deps: Required<ConnectorDeps>,
  env: ConnectorEnvironment, accessToken: string, itemId: string,
): Promise<{ id: string; name: string }[]> {
  const { json } = await graphCall(deps, env, accessToken, 'GET', `${workbookBase(itemId)}/worksheets`);
  const value = Array.isArray(json?.value) ? json.value as Record<string, unknown>[] : [];
  return value.flatMap((entry) => typeof entry?.name === 'string'
    ? [{ id: typeof entry.id === 'string' ? entry.id : entry.name, name: entry.name }] : []);
}

function rangeValues(json: Record<string, unknown> | undefined): unknown[][] {
  return Array.isArray(json?.values) ? json.values as unknown[][] : [];
}

/** Reads a whole table as canonical strings: the header row plus the
 * data body rows, each padded/truncated to the header width so row
 * indices line up with the provider's rows/itemAt addressing. */
export async function graphGetWorkbookTable(deps: Required<ConnectorDeps>,
  env: ConnectorEnvironment, accessToken: string, itemId: string, tableName: string,
): Promise<{ headers: string[]; rows: string[][] }> {
  const base = `${workbookBase(itemId)}/tables/${encodeURIComponent(tableName)}`;
  const header = await graphCall(deps, env, accessToken, 'GET', `${base}/headerRowRange`);
  const headers = (rangeValues(header.json)[0] ?? []).map(excelCellToString);
  if (!headers.length) {
    throw new ConnectorFailure('configuration', `Excel table "${tableName}" has no header row`);
  }
  const body = await graphCall(deps, env, accessToken, 'GET', `${base}/dataBodyRange`);
  const rows = rangeValues(body.json).map((row) => headers.map((_, index) => excelCellToString(row?.[index])));
  return { headers, rows };
}

/** Appends one row at the end of the table body; returns the
 * zero-based data-body index the row landed at. */
export async function graphAppendWorkbookTableRow(deps: Required<ConnectorDeps>,
  env: ConnectorEnvironment, accessToken: string, itemId: string, tableName: string,
  row: string[]): Promise<number> {
  const { json } = await graphCall(deps, env, accessToken, 'POST',
    `${workbookBase(itemId)}/tables/${encodeURIComponent(tableName)}/rows/add`,
    { index: null, values: [row] });
  return typeof json?.index === 'number' ? json.index : -1;
}

/** Replaces the data-body row at the given zero-based index. */
export async function graphUpdateWorkbookTableRow(deps: Required<ConnectorDeps>,
  env: ConnectorEnvironment, accessToken: string, itemId: string, tableName: string,
  index: number, row: string[]): Promise<void> {
  await graphCall(deps, env, accessToken, 'PATCH',
    `${workbookBase(itemId)}/tables/${encodeURIComponent(tableName)}/rows/itemAt(index=${index})`,
    { values: [row] });
}

export const EXCEL_CELL_ADDRESS = /^[A-Za-z]{1,3}[0-9]{1,7}$/;

/** Writes one cell of a worksheet through its used-range address
 * (A1 notation). The address is validated before any request: it is
 * interpolated into the resource path, so anything beyond plain A1
 * form is refused as a configuration error. */
export async function graphSetWorkbookWorksheetCell(deps: Required<ConnectorDeps>,
  env: ConnectorEnvironment, accessToken: string, itemId: string, worksheet: string,
  address: string, value: string): Promise<void> {
  if (!EXCEL_CELL_ADDRESS.test(address)) {
    throw new ConnectorFailure('configuration',
      `Excel cell address "${address}" is not a valid A1 address`);
  }
  await graphCall(deps, env, accessToken, 'PATCH',
    `${workbookBase(itemId)}/worksheets/${encodeURIComponent(worksheet)}/range(address='${address.toUpperCase()}')`,
    { values: [[value]] });
}

async function graphProfile(deps: Required<ConnectorDeps>, env: ConnectorEnvironment,
  accessToken: string): Promise<{ subject: string }> {
  const { json } = await graphCall(deps, env, accessToken, 'GET', '/v1.0/me');
  const subject = typeof json?.userPrincipalName === 'string' ? json.userPrincipalName
    : typeof json?.id === 'string' ? json.id : '';
  if (!subject) throw new ConnectorFailure('upstream', 'Microsoft Graph returned no profile for the authorized account');
  return { subject };
}

// -------------------------------------------------- token acquisition path

type ConnectionRow = typeof connectorConnections.$inferSelect;

function resolveDeps(deps: ConnectorDeps): Required<ConnectorDeps> {
  return { http: deps.http ?? defaultConnectorHttp, now: deps.now ?? (() => new Date()) };
}

/** Public view of resolveDeps for the automation engine's detection
 * layer, which drives the same transport with injected test doubles. */
export function resolveConnectorDeps(deps: ConnectorDeps): Required<ConnectorDeps> {
  return resolveDeps(deps);
}

/**
 * Load a connection and return a currently valid access token, refreshing
 * (and persisting) through a STANDALONE tenant transaction: credential
 * state is tenant-level operational state, not run state, so a refreshed
 * token must survive a surrounding automation savepoint rollback.
 */
export async function acquireConnectorAccessToken(deps: ConnectorDeps,
  context: TenantContext, connectionId: string,
  tx?: TenantTransaction): Promise<{ connection: ConnectionRow; accessToken: string }> {
  const resolved = resolveDeps(deps);
  const env = connectorEnvironment();
  const run = async (handle: TenantTransaction) => {
    const [connection] = await handle.select().from(connectorConnections).where(and(
      eq(connectorConnections.tenantId, context.tenantId), eq(connectorConnections.id, connectionId)));
    if (!connection) {
      throw new ConnectorFailure('configuration', 'Connector connection no longer exists',
        'CONNECTOR_CONNECTION_NOT_FOUND');
    }
    if (connection.status === 'revoked') {
      const failure = new ConnectorFailure('auth_expired', 'Connector connection was revoked by an administrator',
        'CONNECTOR_CONNECTION_REVOKED');
      failure.connectionId = connection.id; failure.service = connection.service;
      throw failure;
    }
    if (connection.status !== 'active' || !connection.credentialEncrypted) {
      const failure = new ConnectorFailure('auth_expired',
        `Connector connection is not authorized (status: ${connection.status})`, 'CONNECTOR_CONNECTION_NOT_ACTIVE');
      failure.connectionId = connection.id; failure.service = connection.service;
      throw failure;
    }
    const blob = decryptBlob<CredentialBlob>(connection.credentialEncrypted);
    if (blob.accessExpiresAt - resolved.now().getTime() > 60_000) {
      return { connection, accessToken: blob.accessToken };
    }
    if (!blob.refreshToken) {
      const failure = new ConnectorFailure('auth_expired', 'Connector authorization expired and no refresh token is stored');
      failure.connectionId = connection.id; failure.service = connection.service;
      throw failure;
    }
    const form = new URLSearchParams({
      client_id: env.clientId, client_secret: env.clientSecret,
      grant_type: 'refresh_token', refresh_token: blob.refreshToken,
      scope: SERVICE_SCOPES[connection.service],
    });
    try {
      const token = await entraTokenRequest(resolved, env, connection.externalTenantId ?? 'common', form);
      const next = blobFromToken(token, resolved.now(), blob);
      await handle.update(connectorConnections).set({
        credentialEncrypted: encryptBlob(next), lastErrorCategory: null, lastErrorMessage: null,
        // D1: the provider just accepted this connection's refresh
        // token live -- a real verification instant.
        lastVerifiedAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(connectorConnections.tenantId, context.tenantId),
        eq(connectorConnections.id, connection.id)));
      return { connection, accessToken: next.accessToken };
    } catch (error) {
      const failure = asConnectorFailure(error) ?? new ConnectorFailure('internal',
        error instanceof Error ? error.message : String(error));
      failure.connectionId = connection.id; failure.service = connection.service;
      throw failure;
    }
  };
  try {
    return tx ? await run(tx) : await withTenantTransaction(context, run);
  } catch (error) {
    const failure = asConnectorFailure(error);
    if (!tx && failure?.category === 'auth_expired' && failure.connectionId) {
      // Persist the expiry in a SEPARATE transaction: the failed one
      // above has already rolled back, and an in-transaction update
      // would have been rolled back with it. The update is conditional
      // on the row not already being expired, so the Q9 expiry notice
      // lands exactly once per transition into the expired state.
      await withTenantTransaction(context, async (handle) => {
        const [flipped] = await handle.update(connectorConnections).set({
          status: 'expired' as ConnectorConnectionStatus,
          lastErrorCategory: failure.category,
          lastErrorMessage: failure.message.slice(0, 1000),
          updatedAt: sql`clock_timestamp()`,
        }).where(and(eq(connectorConnections.tenantId, context.tenantId),
          eq(connectorConnections.id, failure.connectionId as string),
          sql`${connectorConnections.status} <> 'expired'`))
          .returning({ id: connectorConnections.id, service: connectorConnections.service,
            name: connectorConnections.name, authEpoch: connectorConnections.authEpoch });
        if (flipped) await notifyConnectionExpired(handle, context.tenantId, flipped);
      }).catch(() => undefined);
    }
    throw error;
  }
}

/**
 * Q9 (J5 scope verdict 2026-12-25, aligning with the kintone
 * connector's 2026-12 expiry notice): when a connection TRANSITIONS
 * into the expired state, every tenant administrator receives one
 * notification-center notice whose email copy is queued by default
 * (emailState 'pending'; the operator can turn the mail off with
 * SUZUBASE_CONNECTOR_EXPIRY_EMAIL=0, and the tenant-wide / per-member
 * mail switches still apply at delivery). Callers must invoke this
 * only on an actual transition -- both flip points guard on the
 * previous status.
 *
 * F-1 (J5-3, semantics ruling of the J5-2 review): the dedup key binds
 * to the connection's authorization generation (auth_epoch, bumped by
 * every successful authorize-complete), NOT to the UTC day. Dedup
 * therefore collapses only duplicate firings of the SAME transition
 * (e.g. both flip points racing one expiry), while a genuine second
 * transition -- the connection was re-authorized and later expired
 * again, even on the same UTC day -- carries a new generation and
 * notifies again, exactly as docs/connectors.md states.
 */
export async function notifyConnectionExpired(tx: TenantTransaction, tenantId: string, connection: {
  id: string; service: ConnectorServiceKind; name: string; authEpoch: number;
}): Promise<void> {
  const admins = await tx.select({ userId: tenantMembers.userId }).from(tenantMembers).where(and(
    eq(tenantMembers.tenantId, tenantId), eq(tenantMembers.isAdmin, true),
    isNull(tenantMembers.disabledAt)));
  if (!admins.length) return;
  const sourceEventId = randomUUID();
  const serviceLabel = CONNECTOR_SERVICE_LABELS[connection.service];
  for (const { userId } of admins) {
    await tx.insert(notifications).values({
      tenantId, userId, sourceType: 'SYSTEM',
      ruleKey: 'CONNECTOR_AUTHORIZATION_EXPIRED',
      title: 'Connector authorization expired',
      body: `The ${serviceLabel} connection "${connection.name}" lost its authorization and is now expired. `
        + 'Scenarios using it will fail until a tenant administrator authorizes it again.',
      dedupKey: `connector-expired:${connection.id}:e${connection.authEpoch}`,
      eventType: 'CONNECTOR_AUTHORIZATION_EXPIRED',
      targetRole: 'TENANT_ADMIN',
      sourceEventId,
      payload: { connectionId: connection.id, service: connection.service },
      emailState: connectorEnvironment().expiryEmailEnabled ? 'pending' : 'skipped',
    }).onConflictDoNothing();
  }
}

// ------------------------------------------------------------ usage counts

/** Monthly connector-step usage for one tenant: successful AND failed
 * connector action executions in automation runs of the current month,
 * aggregated from run history (brief §3.2 — no new usage table). */
export async function countConnectorStepsThisMonth(tx: TenantTransaction, tenantId: string): Promise<number> {
  const rows = await tx.execute(sql`
    SELECT count(*)::int AS steps
    FROM automation_run_actions a
    JOIN automation_runs r
      ON r.tenant_id = a.tenant_id AND r.id = a.run_id
    JOIN automation_rule_versions v
      ON v.tenant_id = r.tenant_id AND v.rule_id = r.rule_id AND v.version = r.rule_version
    WHERE a.tenant_id = ${tenantId}
      AND a.status IN ('SUCCEEDED', 'FAILED')
      AND r.started_at >= date_trunc('month', now())
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(v.actions_json) AS elem
        WHERE elem->>'actionId' = a.action_id::text
          AND elem->>'type' IN ('CONNECTOR_TEAMS_POST', 'CONNECTOR_OUTLOOK_EVENT', 'CONNECTOR_OUTLOOK_MAIL', 'CONNECTOR_ONEDRIVE_UPLOAD', 'CONNECTOR_ONEDRIVE_DOWNLOAD', 'CONNECTOR_SHAREPOINT_UPLOAD', 'CONNECTOR_SHAREPOINT_DOWNLOAD', 'CONNECTOR_SHAREPOINT_CREATE_FOLDER', 'CONNECTOR_SHAREPOINT_APPEND_ITEM', 'CONNECTOR_EXCEL_APPEND_ROW', 'CONNECTOR_EXCEL_UPDATE_ROW', 'CONNECTOR_EXCEL_SET_CELL')
      )`);
  const first = (rows as unknown as { rows?: Record<string, unknown>[] }).rows?.[0]
    ?? (rows as unknown as Record<string, unknown>[])[0];
  return Number(first?.steps ?? 0);
}

// ------------------------------------------------------------ the executor

export type ConnectorActionType =
  | 'CONNECTOR_TEAMS_POST' | 'CONNECTOR_OUTLOOK_EVENT' | 'CONNECTOR_OUTLOOK_MAIL'
  | 'CONNECTOR_ONEDRIVE_UPLOAD' | 'CONNECTOR_ONEDRIVE_DOWNLOAD'
  | 'CONNECTOR_SHAREPOINT_UPLOAD' | 'CONNECTOR_SHAREPOINT_DOWNLOAD'
  | 'CONNECTOR_SHAREPOINT_CREATE_FOLDER' | 'CONNECTOR_SHAREPOINT_APPEND_ITEM'
  | 'CONNECTOR_EXCEL_APPEND_ROW' | 'CONNECTOR_EXCEL_UPDATE_ROW' | 'CONNECTOR_EXCEL_SET_CELL';

export interface ConnectorActionInput {
  type: ConnectorActionType;
  connectionId: string;
  teamId?: string;
  channelId?: string;
  calendarId?: string;
  /** Template-rendered by the caller (automation engine masking rules). */
  message?: string;
  subject?: string;
  body?: string;
  start?: string;
  end?: string;
  durationMinutes?: number;
  timeZone?: string;
  toRecipients?: string[];
  errorNotifyEmail?: boolean;
  // OneDrive (J5-3). sourceFieldId / recordId / recordData serve the
  // upload (the engine passes the trigger record; the file ids are read
  // from its attachment field under the engine's field-masking rules).
  sourceFieldId?: string;
  /** Template-rendered target folder path (upload) -- plain text. */
  folderPath?: string;
  itemId?: string;
  /** Template-rendered root-relative item path (download alternative). */
  itemPath?: string;
  targetFieldId?: string;
  recordId?: string;
  recordData?: Record<string, unknown>;
  // SharePoint (J5-4). driveId names the site drive (document
  // library) every file action addresses; siteId/listId address the
  // list plane of the append-item action.
  driveId?: string;
  siteId?: string;
  listId?: string;
  /** Parent item id for create-folder ('root' when omitted). */
  parentItemId?: string;
  /** Template-rendered folder name for create-folder. */
  folderName?: string;
  /** List field values for append-item, resolved by the engine from
   * the trigger record under the run's readable-field grant. */
  itemFields?: { name: string; value: unknown }[];
  // Excel (J5-5). The workbook is addressed by itemId / itemPath
  // (shared with OneDrive above); tableName / keyColumn address the
  // table and its identity column; excelValues carries the per-column
  // values ALREADY resolved by the engine under its field-masking
  // rules (record data never reaches this layer unresolved).
  tableName?: string;
  keyColumn?: string;
  worksheet?: string;
  cellAddress?: string;
  /** Template-rendered cell value (SET_CELL). */
  cellValue?: string;
  excelValues?: { column: string; value: string }[];
}

/**
 * Execute one connector action for the automation engine. Throws a
 * ConnectorFailure (carrying the run-level error code) on any classified
 * failure; returns the provider-side reference on success. Failure
 * NOTIFICATIONS are not sent here: this runs inside the engine's
 * per-action savepoint, so side effects belong to
 * applyConnectorFailureSideEffects, called by the engine after rollback.
 */
export async function executeConnectorAction(deps: ConnectorDeps,
  tx: TenantTransaction, delegated: TenantContext,
  args: { appId: string; runId: string; ruleId: string; input: ConnectorActionInput },
): Promise<{ resultRef: string; createdFileId?: string }> {
  const resolved = resolveDeps(deps);
  const env = connectorEnvironment();
  const { input } = args;

  const cap = env.monthlyStepCap;
  if (Number.isFinite(cap) && cap > 0) {
    const used = await countConnectorStepsThisMonth(tx, delegated.tenantId);
    if (used >= cap) {
      const failure = new ConnectorFailure('usage_cap',
        `Monthly connector step cap reached (${used}/${cap}); scenarios using connectors are paused until next month`);
      failure.connectionId = input.connectionId;
      throw failure;
    }
  }

  const { connection, accessToken } = await acquireConnectorAccessToken(deps, delegated, input.connectionId);
  try {
    if (input.type === 'CONNECTOR_TEAMS_POST') {
      if (connection.service !== 'teams') {
        throw new ConnectorFailure('configuration', 'The selected connection is not a Teams connection');
      }
      const resultRef = await graphPostTeamsMessage(resolved, env, accessToken, {
        teamId: input.teamId ?? '', channelId: input.channelId ?? '', message: input.message ?? '',
      });
      return { resultRef: `teams-message:${resultRef}` };
    }
    if (input.type === 'CONNECTOR_ONEDRIVE_UPLOAD' || input.type === 'CONNECTOR_ONEDRIVE_DOWNLOAD' ||
      input.type.startsWith('CONNECTOR_SHAREPOINT_')) {
      // J5-4: the SharePoint file actions run through this same body,
      // parameterized by the service label and the named drive id --
      // there is deliberately no second, weaker file path for
      // SharePoint. The list-item append is SharePoint-only and has no
      // drive plane.
      const sharepoint = input.type.startsWith('CONNECTOR_SHAREPOINT_');
      if (sharepoint ? connection.service !== 'sharepoint' : connection.service !== 'onedrive') {
        throw new ConnectorFailure('configuration',
          `The selected connection is not a ${sharepoint ? 'SharePoint' : 'OneDrive'} connection`);
      }
      const label = sharepoint ? 'SharePoint' : 'OneDrive';
      const driveId = sharepoint ? (input.driveId ?? '') : undefined;
      if (sharepoint && !driveId && input.type !== 'CONNECTOR_SHAREPOINT_APPEND_ITEM') {
        throw new ConnectorFailure('configuration', 'SharePoint file actions require a drive id');
      }
      if (input.type.endsWith('_UPLOAD')) {
        // The file ids come from the trigger record's attachment field
        // (already field-masked by the engine). Every id must be bound
        // to THIS record by file_references -- the engine-maintained
        // attachment ledger -- so a crafted record payload can never
        // exfiltrate an unrelated tenant file through the connection.
        const fieldId = input.sourceFieldId ?? '';
        const raw = input.recordData?.[fieldId];
        // Attachment values are stored as a JSON string of file ids;
        // accept a live array too (in-memory record shapes).
        let parsed: unknown = raw;
        if (typeof raw === 'string') {
          try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
        }
        const fileIds = [...new Set(Array.isArray(parsed)
          ? parsed.filter((value): value is string => typeof value === 'string') : [])];
        if (!input.recordId || !fileIds.length) {
          throw new ConnectorFailure('configuration',
            `${label} upload needs a trigger record carrying at least one attachment in the source field`);
        }
        const refs = await tx.select({ fileId: fileReferences.fileId }).from(fileReferences).where(and(
          eq(fileReferences.tenantId, delegated.tenantId), eq(fileReferences.appId, args.appId),
          eq(fileReferences.recordId, input.recordId), eq(fileReferences.fieldId, fieldId),
          inArray(fileReferences.fileId, fileIds)));
        if (refs.length !== fileIds.length) {
          throw new ConnectorFailure('configuration',
            `${label} upload source field references a file that is not attached to the trigger record`);
        }
        const rows = await tx.select().from(files).where(and(
          eq(files.tenantId, delegated.tenantId), eq(files.appId, args.appId),
          inArray(files.id, fileIds)));
        const byId = new Map(rows.map((row) => [row.id, row]));
        const storage = localAttachmentStorage();
        const folder = (input.folderPath ?? '').replace(/^\/+|\/+$/g, '');
        if (sharepoint && folder) assertDrivePathHasNoTraversal(folder, 'SharePoint upload folder path');
        const uploaded: string[] = [];
        for (const fileId of fileIds) {
          const row = byId.get(fileId);
          if (!row || row.state === 'DELETED' || !row.sha256) {
            throw new ConnectorFailure('configuration', `${label} upload source file is not available`);
          }
          const bytes = await storage.read(attachmentKey(delegated.tenantId, args.appId, fileId), row.sha256);
          const item = await graphUploadDriveItem(resolved, env, accessToken,
            folder ? `${folder}/${row.name}` : row.name, bytes, row.contentType, driveId);
          uploaded.push(item.id);
        }
        return { resultRef: `${sharepoint ? 'sharepoint' : 'onedrive'}-upload:${uploaded.join(',')}` };
      }
      if (input.type.endsWith('_DOWNLOAD')) {
        // Download: fetch the item into a NEW tenant file (owned by
        // the delegated actor). The engine attaches it to the trigger
        // record's target field after this returns, through the normal
        // record-write funnel.
        let item: DriveItem;
        if (input.itemId) {
          item = await graphGetDriveItem(resolved, env, accessToken, input.itemId, driveId);
        } else if (input.itemPath) {
          // J53-F3: traversal segments are refused at this validation
          // layer (shared helper), before any request is made.
          assertDrivePathHasNoTraversal(input.itemPath, `${label} download path`);
          item = await graphGetDriveItemByPath(resolved, env, accessToken, input.itemPath, driveId);
        } else {
          throw new ConnectorFailure('configuration', `${label} download needs an item id or an item path`);
        }
        if (item.folder || item.deleted) {
          throw new ConnectorFailure('configuration', `${label} download target is not a downloadable file`);
        }
        const { bytes, contentType } = await graphDownloadDriveItem(resolved, env, accessToken, item.id, driveId);
        const storage = localAttachmentStorage();
        const fileId = randomUUID();
        const stored = await storage.put(attachmentKey(delegated.tenantId, args.appId, fileId), bytes);
        await tx.insert(files).values({
          tenantId: delegated.tenantId, appId: args.appId, id: fileId,
          uploadedBy: delegated.userId, name: item.name,
          contentType: item.mimeType ?? contentType ?? 'application/octet-stream',
          bytes: stored.bytes, sha256: stored.sha256, state: 'READY',
        });
        return { resultRef: `${sharepoint ? 'sharepoint' : 'onedrive'}-download:${item.id}`, createdFileId: fileId };
      }
      if (input.type === 'CONNECTOR_SHAREPOINT_CREATE_FOLDER') {
        const folderName = (input.folderName ?? '').trim();
        if (!folderName || folderName.includes('/') || folderName.includes('\\')) {
          throw new ConnectorFailure('configuration', 'SharePoint create-folder needs a single folder name');
        }
        assertDrivePathHasNoTraversal(folderName, 'SharePoint folder name');
        const item = await graphCreateDriveFolder(resolved, env, accessToken,
          driveId as string, input.parentItemId ?? 'root', folderName);
        return { resultRef: `sharepoint-folder:${item.id}` };
      }
      // CONNECTOR_SHAREPOINT_APPEND_ITEM: the engine has already
      // resolved every field value from the trigger record under the
      // run's grant; this executor only shapes the Graph call.
      if (!input.siteId || !input.listId || !input.itemFields?.length) {
        throw new ConnectorFailure('configuration',
          'SharePoint append-item needs a site, a list and at least one field value');
      }
      const itemId = await graphAppendListItem(resolved, env, accessToken,
        input.siteId, input.listId, input.itemFields);
      return { resultRef: `sharepoint-item:${itemId}` };
    }
    if (input.type === 'CONNECTOR_EXCEL_APPEND_ROW' || input.type === 'CONNECTOR_EXCEL_UPDATE_ROW'
      || input.type === 'CONNECTOR_EXCEL_SET_CELL') {
      if (connection.service !== 'excel') {
        throw new ConnectorFailure('configuration', 'The selected connection is not an Excel connection');
      }
      // The workbook is a drive item of the authorized account,
      // addressed exactly like a OneDrive download target (id, or
      // in-drive path under the shared F3 validation).
      const workbook = input.itemId
        ? await graphGetDriveItem(resolved, env, accessToken, input.itemId)
        : input.itemPath
          ? await graphResolveDriveItemByPath(resolved, env, accessToken, input.itemPath)
          : undefined;
      if (!workbook) {
        throw new ConnectorFailure('configuration', 'Excel actions need a workbook item id or item path');
      }
      if (workbook.folder || workbook.deleted) {
        throw new ConnectorFailure('configuration', 'Excel workbook target is not a workbook file');
      }
      if (input.type === 'CONNECTOR_EXCEL_SET_CELL') {
        const worksheet = input.worksheet ?? '';
        const address = input.cellAddress ?? '';
        if (!worksheet || !address) {
          throw new ConnectorFailure('configuration', 'Excel cell update needs a worksheet and a cell address');
        }
        await graphSetWorkbookWorksheetCell(resolved, env, accessToken, workbook.id,
          worksheet, address, input.cellValue ?? '');
        return { resultRef: `excel-cell:${workbook.id}:${worksheet}!${address.toUpperCase()}` };
      }
      // Row actions share the frozen key-identity semantics
      // (docs/connectors.md): the key column gives a row its
      // identity; APPEND refuses a key that already exists, UPDATE
      // requires exactly one row carrying the key. Both are
      // configuration failures with stable codes -- the scenario is
      // pointed at a table state it cannot safely write.
      const tableName = input.tableName ?? '';
      const keyColumn = (input.keyColumn ?? '').trim();
      if (!tableName || !keyColumn) {
        throw new ConnectorFailure('configuration', 'Excel row actions need a table name and a key column');
      }
      const values = input.excelValues ?? [];
      const keyEntry = values.find((entry) => entry.column.trim() === keyColumn);
      const key = keyEntry ? excelCellKey(keyEntry.value) : '';
      if (!key) {
        throw new ConnectorFailure('configuration',
          'Excel row actions need a non-empty value for the key column', 'CONNECTOR_EXCEL_KEY_REQUIRED');
      }
      const table = await graphGetWorkbookTable(resolved, env, accessToken, workbook.id, tableName);
      const keyIndex = table.headers.findIndex((header) => header.trim() === keyColumn);
      if (keyIndex < 0) {
        throw new ConnectorFailure('configuration',
          `Excel table "${tableName}" has no "${keyColumn}" column`, 'CONNECTOR_EXCEL_KEY_COLUMN_NOT_FOUND');
      }
      const columnIndex = new Map(table.headers.map((header, index) => [header.trim(), index]));
      for (const entry of values) {
        if (!columnIndex.has(entry.column.trim())) {
          throw new ConnectorFailure('configuration',
            `Excel table "${tableName}" has no "${entry.column}" column`, 'CONNECTOR_EXCEL_COLUMN_NOT_FOUND');
        }
      }
      const matches = table.rows
        .map((row, index) => ({ row, index }))
        .filter(({ row }) => excelCellKey(row[keyIndex]) === key);
      if (input.type === 'CONNECTOR_EXCEL_APPEND_ROW') {
        if (matches.length) {
          throw new ConnectorFailure('configuration',
            `Excel table "${tableName}" already has a row with ${keyColumn} = "${key}"`,
            'CONNECTOR_EXCEL_KEY_CONFLICT');
        }
        const row = table.headers.map((header) => {
          const entry = values.find((candidate) => candidate.column.trim() === header.trim());
          return entry ? excelCellToString(entry.value) : '';
        });
        const index = await graphAppendWorkbookTableRow(resolved, env, accessToken,
          workbook.id, tableName, row);
        return { resultRef: `excel-append:${workbook.id}:${tableName}:${index}` };
      }
      if (!matches.length) {
        throw new ConnectorFailure('configuration',
          `Excel table "${tableName}" has no row with ${keyColumn} = "${key}"`,
          'CONNECTOR_EXCEL_KEY_NOT_FOUND');
      }
      if (matches.length > 1) {
        throw new ConnectorFailure('configuration',
          `Excel table "${tableName}" has ${matches.length} rows with ${keyColumn} = "${key}"; the key does not identify one row`,
          'CONNECTOR_EXCEL_KEY_CONFLICT');
      }
      const target = matches[0];
      const merged = [...target.row];
      for (const entry of values) merged[columnIndex.get(entry.column.trim())!] = excelCellToString(entry.value);
      await graphUpdateWorkbookTableRow(resolved, env, accessToken, workbook.id,
        tableName, target.index, merged);
      return { resultRef: `excel-update:${workbook.id}:${tableName}:${target.index}` };
    }
    if (connection.service !== 'outlook') {
      throw new ConnectorFailure('configuration', 'The selected connection is not an Outlook connection');
    }
    if (input.type === 'CONNECTOR_OUTLOOK_EVENT') {
      const startIso = input.start ?? '';
      const start = new Date(startIso);
      if (Number.isNaN(start.getTime())) {
        throw new ConnectorFailure('configuration', 'Calendar event start is not a valid date-time');
      }
      const end = input.end ? new Date(input.end)
        : new Date(start.getTime() + (input.durationMinutes ?? 30) * 60_000);
      if (Number.isNaN(end.getTime()) || end <= start) {
        throw new ConnectorFailure('configuration', 'Calendar event end must be after its start');
      }
      const resultRef = await graphCreateCalendarEvent(resolved, env, accessToken, {
        calendarId: input.calendarId, subject: input.subject ?? '', body: input.body,
        startIso: start.toISOString(), endIso: end.toISOString(), timeZone: input.timeZone ?? 'UTC',
      });
      return { resultRef: `calendar-event:${resultRef}` };
    }
    const resultRef = await graphSendMail(resolved, env, accessToken, {
      toRecipients: input.toRecipients ?? [], subject: input.subject ?? '', body: input.body ?? '',
    });
    return { resultRef: `mail:${resultRef}` };
  } catch (error) {
    const failure = asConnectorFailure(error) ?? new ConnectorFailure('internal',
      error instanceof Error ? error.message : String(error));
    failure.connectionId = connection.id;
    failure.service = connection.service;
    throw failure;
  }
}

/**
 * Post-rollback side effects for a failed connector action, invoked by
 * the automation engine in the outer run transaction: mark a connection
 * expired when its authorization died, and land exactly one notification
 * per failed run action (or one per month for the usage cap) in the
 * tenant notification center for the tenant admins.
 */
export async function applyConnectorFailureSideEffects(tx: TenantTransaction,
  delegated: TenantContext, args: {
    appId: string; runId: string; ruleId: string; actionId: string;
    errorNotifyEmail?: boolean; error: unknown;
  }): Promise<void> {
  const failure = asConnectorFailure(args.error);
  if (!failure) return;
  const now = new Date();
  if (failure.category === 'auth_expired' && failure.connectionId) {
    // Q9: the expiry notice fires only on the transition into the
    // expired state. The token-acquisition path may already have
    // flipped (and notified) in its own transaction; then this update
    // is a no-op reaffirmation and must not notify twice.
    const [existing] = await tx.select({
      id: connectorConnections.id, service: connectorConnections.service,
      name: connectorConnections.name, status: connectorConnections.status,
      authEpoch: connectorConnections.authEpoch,
    }).from(connectorConnections).where(and(
      eq(connectorConnections.tenantId, delegated.tenantId),
      eq(connectorConnections.id, failure.connectionId)));
    await tx.update(connectorConnections).set({
      status: 'expired' as ConnectorConnectionStatus,
      lastErrorCategory: failure.category, lastErrorMessage: failure.message.slice(0, 1000),
      updatedAt: sql`clock_timestamp()`,
    }).where(and(eq(connectorConnections.tenantId, delegated.tenantId),
      eq(connectorConnections.id, failure.connectionId)));
    if (existing && existing.status !== 'expired') {
      await notifyConnectionExpired(tx, delegated.tenantId, existing);
    }
  }
  const admins = await tx.select({ userId: tenantMembers.userId }).from(tenantMembers).where(and(
    eq(tenantMembers.tenantId, delegated.tenantId), eq(tenantMembers.isAdmin, true),
    isNull(tenantMembers.disabledAt)));
  // Perfection B3 (U-03): connector failure notices go ONLY to the
  // people who can act on them -- tenant administrators and the
  // connection's owner (its creator) -- never to ordinary members.
  const recipients = new Map(admins.map(({ userId }) => [userId, true]));
  if (failure.connectionId) {
    const [connection] = await tx.select({ createdBy: connectorConnections.createdBy }).from(connectorConnections)
      .where(and(eq(connectorConnections.tenantId, delegated.tenantId),
        eq(connectorConnections.id, failure.connectionId)));
    if (connection) {
      const [owner] = await tx.select({ userId: tenantMembers.userId }).from(tenantMembers).where(and(
        eq(tenantMembers.tenantId, delegated.tenantId), eq(tenantMembers.userId, connection.createdBy),
        isNull(tenantMembers.disabledAt)));
      if (owner) recipients.set(owner.userId, true);
    }
  }
  const isCap = failure.category === 'usage_cap';
  // SYSTEM notifications require a source event id (notifications_dedup
  // _check); event-less operational notices mint a synthetic one, the
  // same pattern as the break-glass and public-form notices.
  const sourceEventId = randomUUID();
  const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const day = now.toISOString().slice(0, 10);
  // B3: title/body follow the tenant's system language, not the
  // producing code's language.
  const [tenantRow] = await tx.select({ systemLanguage: tenants.systemLanguage }).from(tenants)
    .where(eq(tenants.id, delegated.tenantId));
  const lang = tenantRow?.systemLanguage === 'zh' ? 'zh' : tenantRow?.systemLanguage === 'ja' ? 'ja' : 'en';
  const title = isCap
    ? { ja: 'コネクタの月間上限に達しました', zh: '连接器已达月度上限', en: 'Connector usage cap reached' }[lang]
    : { ja: 'コネクタの処理に失敗しました', zh: '连接器处理失败', en: 'Connector action failed' }[lang];
  const body = isCap
    ? { ja: 'コネクタの月間ステップ上限に達しました。コネクタを使うシナリオは来月まで停止します。',
        zh: '连接器已达月度步骤上限，使用连接器的场景将暂停至下月。',
        en: 'The monthly connector step cap was reached. Scenarios using connectors are paused until next month.' }[lang]
    : `(${failure.category}) ${failure.message}`.slice(0, 1000);
  for (const userId of recipients.keys()) {
    if (isCap) {
      await tx.insert(notifications).values({
        tenantId: delegated.tenantId, userId, sourceType: 'SYSTEM',
        ruleKey: 'CONNECTOR_USAGE_CAP_REACHED',
        title, body,
        dedupKey: `connector-usage-cap:${delegated.tenantId}:${month}`,
        eventType: 'CONNECTOR_USAGE_CAP_REACHED',
        targetRole: 'TENANT_ADMIN',
        sourceEventId,
        payload: {
          runId: args.runId, ruleId: args.ruleId, actionId: args.actionId,
          category: failure.category, code: failure.code,
          connectionId: failure.connectionId ?? null, service: failure.service ?? null,
        },
        emailState: 'skipped',
      }).onConflictDoNothing();
      continue;
    }
    // B3 aggregation: repeats of the same failure (same connection +
    // category, same UTC day) merge into ONE row per recipient via the
    // notifications merge-key index; the row counts occurrences in its
    // payload and always shows the latest message. Fifteen identical
    // failures no longer fill fifteen unread slots.
    const mergeKey = `sys:connector-failure:${userId}:${failure.connectionId ?? 'none'}:${failure.category}:${day}`;
    await tx.insert(notifications).values({
      tenantId: delegated.tenantId, userId, sourceType: 'SYSTEM',
      ruleKey: 'CONNECTOR_ACTION_FAILED',
      title, body,
      dedupKey: `connector-failure:${args.runId}:${args.actionId}`,
      eventType: 'CONNECTOR_ACTION_FAILED',
      targetRole: 'TENANT_ADMIN',
      sourceEventId,
      mergeKey,
      payload: {
        runId: args.runId, ruleId: args.ruleId, actionId: args.actionId,
        category: failure.category, code: failure.code,
        connectionId: failure.connectionId ?? null, service: failure.service ?? null,
        count: 1,
      },
      emailState: args.errorNotifyEmail ? 'pending' : 'skipped',
    }).onConflictDoUpdate({
      target: [notifications.tenantId, notifications.mergeKey],
      targetWhere: sql`${notifications.mergeKey} IS NOT NULL`,
      set: {
        body,
        occurredAt: sql`clock_timestamp()`,
        payload: sql`jsonb_set(COALESCE(${notifications.payload}, '{}'::jsonb), '{count}',
          to_jsonb(COALESCE((${notifications.payload}->>'count')::int, 1) + 1))`,
      },
    });
  }
}

// ------------------------------------------------------------ service + API

const connectionInput = z.strictObject({
  service: z.enum(['teams', 'outlook', 'onedrive', 'sharepoint', 'excel']),
  name: z.string().trim().min(1).max(120),
  externalTenantId: z.string().trim().min(1).max(200).optional(),
});

const connectionUpdateInput = z.strictObject({
  name: z.string().trim().min(1).max(120).optional(),
  externalTenantId: z.string().trim().min(1).max(200).nullable().optional(),
});

const authorizeCompleteInput = z.strictObject({
  code: z.string().min(1).max(8192).optional(),
  state: z.string().min(1).max(512).optional(),
  error: z.string().max(200).optional(),
  errorDescription: z.string().max(2000).optional(),
});

function connectionView(row: ConnectionRow) {
  return {
    id: row.id,
    service: row.service,
    name: row.name,
    externalTenantId: row.externalTenantId,
    status: row.status,
    subject: row.subject,
    credentialSet: Boolean(row.credentialEncrypted),
    lastErrorCategory: row.lastErrorCategory,
    lastErrorMessage: row.lastErrorMessage,
    // D1: dedicated last-verified column (null = never verified live).
    lastVerifiedAt: row.lastVerifiedAt,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}


const connectionViewSchema = z.object({
  id: z.string(), service: z.enum(['teams', 'outlook', 'onedrive', 'sharepoint', 'excel']), name: z.string(),
  externalTenantId: z.string().nullable(),
  status: z.enum(['pending_auth', 'active', 'expired', 'revoked', 'error']),
  subject: z.string().nullable(), credentialSet: z.boolean(),
  lastErrorCategory: z.string().nullable(), lastErrorMessage: z.string().nullable(),
  createdBy: z.string(), createdAt: z.string(), updatedAt: z.string(),
});
const targetEntrySchema = z.object({ id: z.string(), displayName: z.string() });

export const connectorHttp = {
  connectionInput, connectionUpdateInput, authorizeCompleteInput,
  connectionReply: z.object({ connection: connectionViewSchema }),
  connectionListReply: z.object({ connections: z.array(connectionViewSchema) }),
  authorizeStartReply: z.object({ authorizeUrl: z.string(), state: z.string() }),
  usageReply: z.object({ month: z.string(), steps: z.number(), cap: z.number(), configured: z.boolean() }),
  teamsReply: z.object({ teams: z.array(targetEntrySchema) }),
  channelsReply: z.object({ channels: z.array(targetEntrySchema) }),
  calendarsReply: z.object({ calendars: z.array(targetEntrySchema) }),
  drivesReply: z.object({ drives: z.array(targetEntrySchema) }),
  sitesReply: z.object({ sites: z.array(targetEntrySchema) }),
  listsReply: z.object({ lists: z.array(targetEntrySchema) }),
  tablesReply: z.object({ tables: z.array(targetEntrySchema) }),
  worksheetsReply: z.object({ worksheets: z.array(targetEntrySchema) }),
};

/** Translate a classified connector failure into the HTTP surface:
 * the category travels in the body so clients can render the remedy
 * (re-authorize, ask the other organization for consent, retry later)
 * instead of a flattened generic error. */
function connectorHttpError(error: unknown): unknown {
  const failure = asConnectorFailure(error);
  if (!failure) return error;
  const status = failure.category === 'auth_expired' ? 401
    : failure.category === 'forbidden' ? 403
    : failure.category === 'rate_limited' ? 429
    : failure.category === 'upstream' ? 502
    : failure.category === 'internal' ? 500
    : 422;
  return new HttpException({ category: failure.category, code: failure.code, message: failure.message }, status);
}

@Injectable()
export class ConnectorService {
  constructor(private readonly featureGates: FeatureGateService) {}

  /** Gate first (a deferred gate hides the surface entirely), then the
   * tenant-administrator requirement of U-J-21. Both checks run inside
   * the caller's transaction. */
  private async guarded(tx: TenantTransaction, context: TenantContext) {
    if (!(await this.featureGates.isUsable(tx, context, 'j5-connectors'))) {
      throw new NotFoundException();
    }
    const [member] = await tx.select({
      isAdmin: tenantMembers.isAdmin, disabledAt: tenantMembers.disabledAt,
    }).from(tenantMembers).where(and(
      eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId)));
    if (!member?.isAdmin || member.disabledAt) throw new ForbiddenException('无权限');
  }

  private async load(tx: TenantTransaction, context: TenantContext, id: string): Promise<ConnectionRow> {
    const [row] = await tx.select().from(connectorConnections).where(and(
      eq(connectorConnections.tenantId, context.tenantId), eq(connectorConnections.id, id)));
    if (!row) throw new NotFoundException();
    return row;
  }

  async list(context: TenantContext) {
    const rows = await withTenantTransaction(context, async (tx) => {
      await this.guarded(tx, context);
      return tx.select().from(connectorConnections)
        .where(eq(connectorConnections.tenantId, context.tenantId))
        .orderBy(desc(connectorConnections.createdAt));
    });
    return { connections: rows.map(connectionView) };
  }

  async create(context: TenantContext, body: unknown) {
    const input = parseInput(connectionInput, body);
    const connection = await withTenantTransaction(context, async (tx) => {
      await this.guarded(tx, context);
      const [row] = await tx.insert(connectorConnections).values({
        tenantId: context.tenantId, service: input.service, name: input.name,
        externalTenantId: input.externalTenantId ?? null, createdBy: context.userId,
      }).returning();
      await writeTenantAudit(tx, context, 'connector.connection.create',
        'connector_connection', row.id, { service: input.service });
      return row;
    });
    return { connection: connectionView(connection) };
  }

  async update(context: TenantContext, id: string, body: unknown) {
    const input = parseInput(connectionUpdateInput, body);
    const connection = await withTenantTransaction(context, async (tx) => {
      await this.guarded(tx, context);
      const existing = await this.load(tx, context, id);
      const [row] = await tx.update(connectorConnections).set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.externalTenantId !== undefined ? { externalTenantId: input.externalTenantId } : {}),
        updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(connectorConnections.tenantId, context.tenantId),
        eq(connectorConnections.id, existing.id))).returning();
      await writeTenantAudit(tx, context, 'connector.connection.update',
        'connector_connection', row.id, {});
      return row;
    });
    return { connection: connectionView(connection) };
  }

  async remove(context: TenantContext, id: string) {
    await withTenantTransaction(context, async (tx) => {
      await this.guarded(tx, context);
      const existing = await this.load(tx, context, id);
      // Brief §3.2 (J5W1-P2-1): a connection still referenced by a
      // scenario must not be deleted — the reference must be released
      // first. References live in automation rule versions' actions.
      // The operative references are a rule's drafts (working state)
      // and its current published version (rules.current_version);
      // superseded versions keep status 'published' in storage but
      // are history and do not block, and neither do archived rules.
      const referenceRows = await tx.execute(sql`
        SELECT v.rule_id AS rule_id
        FROM automation_rule_versions v
        JOIN automation_rules r
          ON r.tenant_id = v.tenant_id AND r.app_id = v.app_id AND r.id = v.rule_id
        WHERE v.tenant_id = ${context.tenantId}
          AND r.archived_at IS NULL
          AND (v.status = 'draft'
            OR (v.status = 'published' AND v.version = r.current_version))
          AND (
            EXISTS (
              SELECT 1 FROM jsonb_array_elements(v.actions_json) AS elem
              WHERE elem->>'type' IN ('CONNECTOR_TEAMS_POST', 'CONNECTOR_OUTLOOK_EVENT', 'CONNECTOR_OUTLOOK_MAIL', 'CONNECTOR_ONEDRIVE_UPLOAD', 'CONNECTOR_ONEDRIVE_DOWNLOAD', 'CONNECTOR_SHAREPOINT_UPLOAD', 'CONNECTOR_SHAREPOINT_DOWNLOAD', 'CONNECTOR_SHAREPOINT_CREATE_FOLDER', 'CONNECTOR_SHAREPOINT_APPEND_ITEM', 'CONNECTOR_EXCEL_APPEND_ROW', 'CONNECTOR_EXCEL_UPDATE_ROW', 'CONNECTOR_EXCEL_SET_CELL')
                AND elem->'connector'->>'connectionId' = ${existing.id}
            )
            OR v.trigger_json->'connectorFileWatch'->>'connectionId' = ${existing.id}
            OR v.trigger_json->'connectorExcelWatch'->>'connectionId' = ${existing.id}
          )
        GROUP BY v.rule_id`);
      const referencingRuleIds = ((referenceRows as unknown as { rows?: Record<string, unknown>[] }).rows
        ?? (referenceRows as unknown as Record<string, unknown>[]))
        .map((row) => String(row.rule_id));
      if (referencingRuleIds.length) {
        throw new ConflictException({
          code: 'CONNECTOR_CONNECTION_IN_USE',
          message: 'Connection is still referenced by automation rules; remove the references before deleting it',
          referencingRuleIds,
        });
      }
      await tx.delete(connectorConnections).where(and(
        eq(connectorConnections.tenantId, context.tenantId),
        eq(connectorConnections.id, existing.id)));
      await writeTenantAudit(tx, context, 'connector.connection.delete',
        'connector_connection', existing.id, { service: existing.service });
    });
    return { deleted: true };
  }

  async authorizeStart(context: TenantContext, id: string, deps: ConnectorDeps = {}) {
    const env = connectorEnvironment();
    if (!connectorOAuthConfigured(env)) {
      throw new BadRequestException(
        'Connector OAuth is not configured on this deployment (operator must set the Entra application credentials and redirect URI)');
    }
    const resolved = resolveDeps(deps);
    const pending: PendingAuthBlob = {
      state: randomBytes(32).toString('base64url'),
      codeVerifier: randomBytes(64).toString('base64url'),
      createdAt: resolved.now().getTime(),
    };
    const connection = await withTenantTransaction(context, async (tx) => {
      await this.guarded(tx, context);
      const existing = await this.load(tx, context, id);
      const [row] = await tx.update(connectorConnections).set({
        pendingAuthEncrypted: encryptBlob(pending), updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(connectorConnections.tenantId, context.tenantId),
        eq(connectorConnections.id, existing.id))).returning();
      return row;
    });
    return { authorizeUrl: buildAuthorizeUrl(env, connection, pending), state: pending.state };
  }

  async authorizeComplete(context: TenantContext, id: string, body: unknown, deps: ConnectorDeps = {}) {
    const input = parseInput(authorizeCompleteInput, body);
    const env = connectorEnvironment();
    const resolved = resolveDeps(deps);

    const connection = await withTenantTransaction(context, async (tx) => {
      await this.guarded(tx, context);
      return this.load(tx, context, id);
    });

    if (input.error !== undefined) {
      // The identity provider redirected back with an error instead of a
      // code. A missing organization admin consent is its own category
      // with its own guidance (brief §3.2): never flatten it into a
      // generic authorization failure.
      const consent = isConsentProblem(input.error, input.errorDescription);
      const category: ConnectorFailureCategory = consent ? 'consent_required' : 'configuration';
      await withTenantTransaction(context, async (tx) => {
        await tx.update(connectorConnections).set({
          status: 'error' as ConnectorConnectionStatus, pendingAuthEncrypted: null,
          lastErrorCategory: category,
          lastErrorMessage: (input.errorDescription ?? input.error ?? 'authorization_error').slice(0, 1000),
          updatedAt: sql`clock_timestamp()`,
        }).where(and(eq(connectorConnections.tenantId, context.tenantId),
          eq(connectorConnections.id, connection.id)));
      });
      if (consent) {
        throw new HttpException({
          category: 'consent_required',
          message: 'The connected organization has not granted admin consent for this application. ' +
            'An administrator of that organization must consent once before any member can authorize.',
          adminConsentUrl: adminConsentUrl(env, connection.externalTenantId),
        }, 422);
      }
      throw new BadRequestException(input.errorDescription ?? input.error);
    }
    if (!input.code || !input.state) {
      throw new BadRequestException('Authorization completion requires both code and state');
    }
    const pending = connection.pendingAuthEncrypted
      ? decryptBlob<PendingAuthBlob>(connection.pendingAuthEncrypted) : undefined;
    const expected = Buffer.from(pending?.state ?? '');
    const provided = Buffer.from(input.state);
    if (!pending || expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
      throw new BadRequestException('Authorization state does not match the pending authorization request');
    }
    if (resolved.now().getTime() - pending.createdAt > 15 * 60_000) {
      throw new BadRequestException('Authorization request expired; start authorization again');
    }
    const form = new URLSearchParams({
      client_id: env.clientId, client_secret: env.clientSecret,
      grant_type: 'authorization_code', code: input.code,
      redirect_uri: env.redirectUri, code_verifier: pending.codeVerifier,
      scope: SERVICE_SCOPES[connection.service],
    });
    let token: TokenResponse;
    try {
      token = await entraTokenRequest(resolved, env, connection.externalTenantId ?? 'common', form);
    } catch (error) {
      const failure = asConnectorFailure(error);
      if (failure?.category === 'consent_required') {
        await withTenantTransaction(context, async (tx) => {
          await tx.update(connectorConnections).set({
            status: 'error' as ConnectorConnectionStatus, pendingAuthEncrypted: null,
            lastErrorCategory: 'consent_required',
            lastErrorMessage: failure.message.slice(0, 1000),
            updatedAt: sql`clock_timestamp()`,
          }).where(and(eq(connectorConnections.tenantId, context.tenantId),
            eq(connectorConnections.id, connection.id)));
        });
        throw new HttpException({
          category: 'consent_required',
          message: failure.message,
          adminConsentUrl: adminConsentUrl(env, connection.externalTenantId),
        }, 422);
      }
      throw new BadRequestException(failure?.message ?? 'Authorization failed');
    }
    const blob = blobFromToken(token, resolved.now());
    if (!blob.refreshToken) {
      throw new BadRequestException('Identity provider did not issue a refresh token; offline_access scope is required');
    }
    const { subject } = await graphProfile(resolved, env, blob.accessToken);
    const updated = await withTenantTransaction(context, async (tx) => {
      const [row] = await tx.update(connectorConnections).set({
        status: 'active' as ConnectorConnectionStatus, subject,
        credentialEncrypted: encryptBlob(blob), pendingAuthEncrypted: null,
        // F-1: a successful (re-)authorization opens a new authorization
        // generation; a later expiry transition notifies under the new
        // generation's dedup key.
        authEpoch: sql`${connectorConnections.authEpoch} + 1`,
        // D1: authorization completed against the LIVE provider (the
        // Graph profile call above succeeded with the fresh token), so
        // this is a real verification instant -- the only writer of
        // lastVerifiedAt besides a successful live action.
        lastVerifiedAt: sql`clock_timestamp()`,
        lastErrorCategory: null, lastErrorMessage: null, updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(connectorConnections.tenantId, context.tenantId),
        eq(connectorConnections.id, connection.id))).returning();
      await writeTenantAudit(tx, context, 'connector.authorize',
        'connector_connection', connection.id, { service: connection.service, subject });
      return row;
    });
    return { connection: connectionView(updated) };
  }

  async revoke(context: TenantContext, id: string) {
    const connection = await withTenantTransaction(context, async (tx) => {
      await this.guarded(tx, context);
      const existing = await this.load(tx, context, id);
      const [row] = await tx.update(connectorConnections).set({
        status: 'revoked' as ConnectorConnectionStatus, credentialEncrypted: null,
        pendingAuthEncrypted: null, updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(connectorConnections.tenantId, context.tenantId),
        eq(connectorConnections.id, existing.id))).returning();
      await writeTenantAudit(tx, context, 'connector.revoke',
        'connector_connection', existing.id, { service: existing.service });
      return row;
    });
    return { connection: connectionView(connection) };
  }

  async usage(context: TenantContext) {
    const env = connectorEnvironment();
    const steps = await withTenantTransaction(context, async (tx) => {
      await this.guarded(tx, context);
      return countConnectorStepsThisMonth(tx, context.tenantId);
    });
    const now = new Date();
    return {
      month: `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`,
      steps, cap: env.monthlyStepCap,
      // J5-2: the administration surface renders the deployment's
      // configuration state honestly from this flag -- when the
      // operator has not wired the Entra application, the panel
      // presents "not configured" instead of letting administrators
      // walk into an authorization that cannot start.
      configured: connectorOAuthConfigured(env),
    };
  }

  private async targetsGuard(context: TenantContext, id: string) {
    await withTenantTransaction(context, async (tx) => {
      await this.guarded(tx, context);
      await this.load(tx, context, id);
    });
  }

  async teams(context: TenantContext, id: string, deps: ConnectorDeps = {}) {
    await this.targetsGuard(context, id);
    try {
      const { connection, accessToken } = await acquireConnectorAccessToken(deps, context, id);
      if (connection.service !== 'teams') throw new BadRequestException('Connection is not a Teams connection');
      return { teams: await graphListTeams(resolveDeps(deps), connectorEnvironment(), accessToken) };
    } catch (error) { throw connectorHttpError(error); }
  }

  async channels(context: TenantContext, id: string, teamId: string, deps: ConnectorDeps = {}) {
    await this.targetsGuard(context, id);
    try {
      const { connection, accessToken } = await acquireConnectorAccessToken(deps, context, id);
      if (connection.service !== 'teams') throw new BadRequestException('Connection is not a Teams connection');
      return { channels: await graphListChannels(resolveDeps(deps), connectorEnvironment(), accessToken, teamId) };
    } catch (error) { throw connectorHttpError(error); }
  }

  async calendars(context: TenantContext, id: string, deps: ConnectorDeps = {}) {
    await this.targetsGuard(context, id);
    try {
      const { connection, accessToken } = await acquireConnectorAccessToken(deps, context, id);
      if (connection.service !== 'outlook') throw new BadRequestException('Connection is not an Outlook connection');
      return { calendars: await graphListCalendars(resolveDeps(deps), connectorEnvironment(), accessToken) };
    } catch (error) { throw connectorHttpError(error); }
  }

  async drives(context: TenantContext, id: string, deps: ConnectorDeps = {}) {
    await this.targetsGuard(context, id);
    try {
      const { connection, accessToken } = await acquireConnectorAccessToken(deps, context, id);
      // J5-5: Excel workbooks are located through the same drive
      // enumeration, so an excel connection may list drives too.
      if (connection.service !== 'onedrive' && connection.service !== 'excel') {
        throw new BadRequestException('Connection is not a OneDrive or Excel connection');
      }
      return { drives: await graphListDrives(resolveDeps(deps), connectorEnvironment(), accessToken) };
    } catch (error) { throw connectorHttpError(error); }
  }

  async sites(context: TenantContext, id: string, deps: ConnectorDeps = {}) {
    await this.targetsGuard(context, id);
    try {
      const { connection, accessToken } = await acquireConnectorAccessToken(deps, context, id);
      if (connection.service !== 'sharepoint') throw new BadRequestException('Connection is not a SharePoint connection');
      return { sites: await graphListSites(resolveDeps(deps), connectorEnvironment(), accessToken) };
    } catch (error) { throw connectorHttpError(error); }
  }

  async siteDrives(context: TenantContext, id: string, siteId: string, deps: ConnectorDeps = {}) {
    await this.targetsGuard(context, id);
    try {
      const { connection, accessToken } = await acquireConnectorAccessToken(deps, context, id);
      if (connection.service !== 'sharepoint') throw new BadRequestException('Connection is not a SharePoint connection');
      return { drives: await graphListSiteDrives(resolveDeps(deps), connectorEnvironment(), accessToken, siteId) };
    } catch (error) { throw connectorHttpError(error); }
  }

  async siteLists(context: TenantContext, id: string, siteId: string, deps: ConnectorDeps = {}) {
    await this.targetsGuard(context, id);
    try {
      const { connection, accessToken } = await acquireConnectorAccessToken(deps, context, id);
      if (connection.service !== 'sharepoint') throw new BadRequestException('Connection is not a SharePoint connection');
      return { lists: await graphListSiteLists(resolveDeps(deps), connectorEnvironment(), accessToken, siteId) };
    } catch (error) { throw connectorHttpError(error); }
  }
  /** Workbook table picker (J5-5): enumerates the tables of the
   * workbook item through the connection's own authorized account --
   * same visibility rule as every other target picker. */
  async workbookTables(context: TenantContext, id: string, itemId: string, deps: ConnectorDeps = {}) {
    await this.targetsGuard(context, id);
    try {
      const { connection, accessToken } = await acquireConnectorAccessToken(deps, context, id);
      if (connection.service !== 'excel') throw new BadRequestException('Connection is not an Excel connection');
      const tables = await graphListWorkbookTables(resolveDeps(deps), connectorEnvironment(), accessToken, itemId);
      return { tables: tables.map((table) => ({ id: table.id, displayName: table.name })) };
    } catch (error) { throw connectorHttpError(error); }
  }

  async workbookWorksheets(context: TenantContext, id: string, itemId: string, deps: ConnectorDeps = {}) {
    await this.targetsGuard(context, id);
    try {
      const { connection, accessToken } = await acquireConnectorAccessToken(deps, context, id);
      if (connection.service !== 'excel') throw new BadRequestException('Connection is not an Excel connection');
      const worksheets = await graphListWorkbookWorksheets(resolveDeps(deps), connectorEnvironment(), accessToken, itemId);
      return { worksheets: worksheets.map((sheet) => ({ id: sheet.id, displayName: sheet.name })) };
    } catch (error) { throw connectorHttpError(error); }
  }
}

@ApiTags('connectors')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('tenant/connector-connections')
export class ConnectorController {
  constructor(private readonly connectors: ConnectorService) {}

  @Get()
  list(@AuthenticatedTenant() context: TenantContext) {
    return this.connectors.list(context);
  }

  @Get('usage')
  usage(@AuthenticatedTenant() context: TenantContext) {
    return this.connectors.usage(context);
  }

  @Post()
  create(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.connectors.create(context, body);
  }

  @Put(':id')
  update(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    return this.connectors.update(context, parseInput(identifier, id), body);
  }

  @Delete(':id')
  remove(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.connectors.remove(context, parseInput(identifier, id));
  }

  @Post(':id/authorize-start')
  authorizeStart(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.connectors.authorizeStart(context, parseInput(identifier, id));
  }

  @Post(':id/authorize-complete')
  authorizeComplete(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    return this.connectors.authorizeComplete(context, parseInput(identifier, id), body);
  }

  @Post(':id/revoke')
  revoke(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.connectors.revoke(context, parseInput(identifier, id));
  }

  @Get(':id/teams')
  teams(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.connectors.teams(context, parseInput(identifier, id));
  }

  @Get(':id/teams/:teamId/channels')
  channels(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Param('teamId') teamId: string) {
    return this.connectors.channels(context, parseInput(identifier, id), teamId);
  }

  @Get(':id/calendars')
  calendars(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.connectors.calendars(context, parseInput(identifier, id));
  }

  @Get(':id/drives')
  drives(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.connectors.drives(context, parseInput(identifier, id));
  }

  @Get(':id/sites')
  sites(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.connectors.sites(context, parseInput(identifier, id));
  }

  @Get(':id/sites/:siteId/drives')
  siteDrives(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Param('siteId') siteId: string) {
    return this.connectors.siteDrives(context, parseInput(identifier, id), siteId);
  }

  @Get(':id/sites/:siteId/lists')
  siteLists(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Param('siteId') siteId: string) {
    return this.connectors.siteLists(context, parseInput(identifier, id), siteId);
  }
  @Get(':id/workbook-items/:itemId/tables')
  workbookTables(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string,
    @Param('itemId') itemId: string) {
    return this.connectors.workbookTables(context, parseInput(identifier, id), itemId);
  }

  @Get(':id/workbook-items/:itemId/worksheets')
  workbookWorksheets(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string,
    @Param('itemId') itemId: string) {
    return this.connectors.workbookWorksheets(context, parseInput(identifier, id), itemId);
  }
}
