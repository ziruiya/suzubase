// X-W5: external data source call path (spec BATCH3D-XW5-SPEC-20261212).
//
// Deliberately free of database imports, like ai-providers.ts: this module
// is the pure call path -- URL/address gates, pinned transport, REST and
// relational-DB clients, value conversion and failure classification.
// Persistence, authorization, feature gating and audit live in
// external-apps.ts.
//
// Failure categories implement the spec section 4.3 table (F1..F12):
//   unreachable (F1), timeout (F2 read), uncertain (F2/F6 write),
//   auth (F3), validation (F4), server (F5), gone (F7), conflict (F8),
//   conversion (F9), disabled (F10, raised by the service layer),
//   pool_exhausted (F11). F12 is a per-row outcome of the batch surface.
//
// Network gates (spec section 6 + main-line rulings U-11/U-12):
//  - REST/JSON: HTTPS only, every resolved address must be public
//    (resolvePublicIps from the webhook gate), connection pinned to a
//    validated IP, redirects never followed. NO private-network exception.
//  - Relational DB: the resolved address is checked on EVERY connect;
//    private addresses are refused unless the connection carries the
//    tenant administrator's explicit per-connection private-network flag
//    (U-11). The validated address is pinned as the connect host.
//  - Test seam (operator opt-in, off by default, mirrors the AI plane's
//    SUZUBASE_AI_ALLOW_LOCAL_ENDPOINTS): SUZUBASE_XW5_ALLOW_LOCAL_ENDPOINTS=1
//    lets REST base URLs point at loopback (127.0.0.0/8, ::1, localhost)
//    over http for local verification stubs. It never widens REST access
//    beyond loopback, and it does not affect DB address checks at all.
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { Pool as PgPool, type PoolClient } from 'pg';
import { createPool as createMysqlPool, type Pool as MysqlPool } from 'mysql2/promise';
import {
  defaultWebhookResolver, isPublicIp, resolvePublicIps,
} from './automation-webhook';
import type {
  ExternalDbConfig, ExternalEntityDb, ExternalEntityRest, ExternalFieldType, ExternalRestConfig,
} from '@suzubase/db';

export type ExternalFailureCategory =
  | 'unreachable' | 'timeout' | 'uncertain' | 'auth' | 'validation' | 'server'
  | 'gone' | 'conflict' | 'conversion' | 'disabled' | 'pool_exhausted' | 'unsupported' | 'definition';

export class ExternalCallFailure extends Error {
  constructor(
    readonly category: ExternalFailureCategory,
    message: string,
    readonly status?: number,
    readonly externalMessage?: string,
  ) {
    super(message);
    this.name = 'ExternalCallFailure';
  }
}

export const XW5_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
export const XW5_DEFAULT_MAX_ROWS = 1000;
const POOL_ACQUIRE_TIMEOUT_MS = 2000;

// ---------------------------------------------------------------------------
// Local-endpoint test seam (loopback only; see the header note).
// ---------------------------------------------------------------------------

export function xw5LocalEndpointsAllowed(): boolean {
  return process.env.SUZUBASE_XW5_ALLOW_LOCAL_ENDPOINTS === '1';
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost') return true;
  const version = isIP(host);
  if (version === 4) return host.startsWith('127.');
  if (version === 6) return host === '::1';
  return false;
}

// ---------------------------------------------------------------------------
// REST URL structural safety: HTTPS only, no embedded credentials, no
// fragment. Loopback over http is admitted only under the operator seam.
// ---------------------------------------------------------------------------

export type RestUrlSafety = { ok: true; url: URL; local: boolean } | { ok: false; code: string; message: string };

export function checkExternalRestUrl(raw: string): RestUrlSafety {
  let url: URL;
  try { url = new URL(raw); } catch {
    return { ok: false, code: 'XW5_URL_INVALID', message: 'External base URL cannot be parsed' };
  }
  if (url.username || url.password) {
    return { ok: false, code: 'XW5_URL_CREDENTIALS', message: 'External base URL must not embed credentials' };
  }
  if (url.hash) {
    return { ok: false, code: 'XW5_URL_INVALID', message: 'External base URL must not carry a fragment' };
  }
  if (!url.hostname) {
    return { ok: false, code: 'XW5_URL_INVALID', message: 'External base URL requires a host' };
  }
  const local = isLoopbackHost(url.hostname);
  if (url.protocol === 'https:') {
    if (local && !xw5LocalEndpointsAllowed()) {
      return { ok: false, code: 'XW5_URL_PRIVATE_HOST', message: 'External base URL host is a loopback address and local endpoints are not enabled by the platform operator' };
    }
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(host) && !isPublicIp(host) && !local) {
      return { ok: false, code: 'XW5_URL_PRIVATE_IP', message: 'External base URL host is a non-public IP address' };
    }
    if (!local && /^(localhost|.*\.local|.*\.internal)$/i.test(host)) {
      return { ok: false, code: 'XW5_URL_PRIVATE_HOST', message: 'External base URL host is a local/internal name' };
    }
    return { ok: true, url, local };
  }
  if (url.protocol === 'http:' && local && xw5LocalEndpointsAllowed()) {
    return { ok: true, url, local };
  }
  return { ok: false, code: 'XW5_URL_NOT_HTTPS', message: 'External base URL must use HTTPS' };
}

// ---------------------------------------------------------------------------
// Pinned HTTP transport (generalized from defaultWebhookTransport): any
// method, never follows redirects, connects to the validated IP while
// keeping the URL host for TLS SNI / Host. Under the local seam the URL is
// dialled directly (loopback only, already enforced structurally).
// ---------------------------------------------------------------------------

export type RestTransportResult =
  | { type: 'response'; status: number; headers: Record<string, string | string[] | undefined>; bodyText: string }
  | { type: 'timeout' }
  | { type: 'error'; code: string; uncertain: boolean; message: string };

export interface RestRequest {
  method: string;
  url: URL;
  headers: Record<string, string>;
  bodyText?: string;
  timeoutMs: number;
  tlsVerify: boolean;
}

function rawRequest(request: RestRequest, pinnedIp: string | null): Promise<RestTransportResult> {
  return new Promise((resolve) => {
    const { url } = request;
    const isHttps = url.protocol === 'https:';
    const port = url.port ? Number(url.port) : (isHttps ? 443 : 80);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const options: Record<string, unknown> = {
      hostname: pinnedIp ?? host,
      port,
      path: url.pathname + url.search,
      method: request.method,
      headers: { ...request.headers, Host: url.host },
      timeout: request.timeoutMs,
    };
    if (isHttps) {
      options.servername = host;
      if (!request.tlsVerify) options.rejectUnauthorized = false;
      if (pinnedIp) {
        options.lookup = ((_hostname: string, _options: unknown, callback: (error: null, address: string, family: number) => void) => {
          callback(null, pinnedIp, isIP(pinnedIp) === 6 ? 6 : 4);
        }) as never;
      }
    }
    const transport = isHttps ? httpsRequest : httpRequest;
    const req = transport(options as never, (response) => {
      const chunks: Buffer[] = [];
      let received = 0;
      let overflow = false;
      response.on('data', (chunk: Buffer) => {
        received += chunk.length;
        if (received > XW5_MAX_RESPONSE_BYTES) {
          overflow = true;
          req.destroy(new Error('External response exceeded the size limit'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve({
        type: 'response', status: response.statusCode ?? 0,
        headers: response.headers, bodyText: Buffer.concat(chunks).toString('utf8'),
      }));
      response.on('error', (error: NodeJS.ErrnoException) => resolve({
        type: 'error', code: error.code ?? 'XW5_RESPONSE_ERROR', uncertain: true,
        message: 'Response stream failed: ' + error.message,
      }));
      void overflow;
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ type: 'timeout' });
    });
    req.on('error', (error: NodeJS.ErrnoException) => {
      const code = error.code ?? 'XW5_CONNECTION_ERROR';
      const uncertain = ['ECONNRESET', 'EPIPE', 'ECONNABORTED'].includes(code) ||
        /socket hang up/i.test(error.message);
      resolve({ type: 'error', code, uncertain, message: error.message });
    });
    if (request.bodyText) req.write(request.bodyText);
    req.end();
  });
}

async function gatedRequest(request: RestRequest): Promise<RestTransportResult> {
  const safety = checkExternalRestUrl(request.url.toString());
  if (!safety.ok) {
    return { type: 'error', code: safety.code, uncertain: false, message: safety.message };
  }
  if (safety.local) return rawRequest(request, null);
  const resolved = await resolvePublicIps(request.url.toString(), defaultWebhookResolver);
  if ('error' in resolved) {
    return { type: 'error', code: resolved.error.code, uncertain: false, message: resolved.error.message };
  }
  return rawRequest(request, resolved.ips[0]);
}

function classifyRestResult(result: RestTransportResult, write: boolean): never {
  if (result.type === 'timeout') {
    // F2: a read timeout is a plain failure; a write timeout may already
    // have been applied by the external side, so it is "uncertain".
    throw new ExternalCallFailure(write ? 'uncertain' : 'timeout',
      write ? 'External write timed out; the result is unknown' : 'External read timed out');
  }
  if (result.type === 'error') {
    if (result.code.startsWith('XW5_URL') || result.code === 'WEBHOOK_SSRF_BLOCKED' ||
      result.code === 'WEBHOOK_URL_PRIVATE_IP' || result.code === 'WEBHOOK_URL_PRIVATE_HOST') {
      throw new ExternalCallFailure('definition', result.message);
    }
    if (result.code === 'WEBHOOK_DNS_FAILED') {
      throw new ExternalCallFailure('unreachable', result.message);
    }
    // F1 (never reached the peer) vs F6 (response lost after sending).
    throw new ExternalCallFailure(write && result.uncertain ? 'uncertain' : 'unreachable',
      result.message);
  }
  throw new Error('classifyRestResult called with a response');
}

function externalErrorMessage(bodyText: string): string | undefined {
  const trimmed = bodyText.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    for (const key of ['message', 'error', 'detail', 'title']) {
      if (typeof parsed[key] === 'string') return (parsed[key] as string).slice(0, 512);
    }
  } catch { /* not JSON: fall through */ }
  // Never echo stack traces or connection strings to the caller (U-9
  // self-house rule): only short, single-line bodies are surfaced.
  if (trimmed.length <= 512 && !/\n\s*at\s|stack|postgres|mysql|password/i.test(trimmed)) return trimmed;
  return undefined;
}

// ---------------------------------------------------------------------------
// REST source client.
// ---------------------------------------------------------------------------

export interface RestFieldMapping {
  externalName: string;
  type: ExternalFieldType;
  options?: { externalValue: string; optionValue: string }[];
}

export class RestSourceClient {
  constructor(
    private readonly config: ExternalRestConfig,
    private readonly credential: string | null,
    private readonly entity: ExternalEntityRest,
    private readonly timeoutMs: number,
  ) {}

  private urlFor(pathTemplate: string, key?: string): URL {
    const base = this.config.baseUrl.replace(/\/+$/, '');
    const path = pathTemplate.replace(/^\//, '')
      .replace('{key}', encodeURIComponent(key ?? ''));
    return new URL(base + '/' + path);
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = { Accept: 'application/json', ...extra };
    for (const { name, value } of this.config.defaultHeaders ?? []) headers[name] = value;
    if (this.credential) {
      if (this.config.authType === 'bearer') headers.Authorization = 'Bearer ' + this.credential;
      if (this.config.authType === 'api_key_header' && this.config.authHeaderName) {
        headers[this.config.authHeaderName] = this.credential;
      }
      if (this.config.authType === 'basic') {
        headers.Authorization = 'Basic ' + Buffer.from(
          `${this.config.authUsername ?? ''}:${this.credential}`, 'utf8').toString('base64');
      }
    }
    return headers;
  }

  private async call(method: string, url: URL, body?: unknown, extraHeaders: Record<string, string> = {}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; json: unknown; bodyText: string }> {
    const write = method !== 'GET';
    const result = await gatedRequest({
      method, url, timeoutMs: this.timeoutMs, tlsVerify: this.config.tlsVerify,
      headers: this.headers({
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
        ...extraHeaders,
      }),
      bodyText: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (result.type !== 'response') classifyRestResult(result, write);
    const response = result as Extract<RestTransportResult, { type: 'response' }>;
    if (response.status === 401 || response.status === 403) {
      throw new ExternalCallFailure('auth', 'External system authentication failed', response.status);
    }
    if (response.status >= 500) {
      throw new ExternalCallFailure('server', 'External system returned a server error',
        response.status, externalErrorMessage(response.bodyText));
    }
    if (response.status >= 300 && response.status < 400) {
      // Redirects are never followed (SSRF via redirect stays closed).
      throw new ExternalCallFailure('server', 'External system returned a redirect, which is never followed', response.status);
    }
    let json: unknown = null;
    if (response.bodyText.trim()) {
      try { json = JSON.parse(response.bodyText); } catch {
        throw new ExternalCallFailure('server', 'External system returned a non-JSON response', response.status);
      }
    }
    return { status: response.status, headers: response.headers, json, bodyText: response.bodyText };
  }

  private listUrl(params: URLSearchParams): URL {
    const template = this.entity.operations.list;
    if (!template) throw new ExternalCallFailure('unsupported', 'This external application does not declare a list operation');
    const url = this.urlFor(template);
    for (const [name, value] of params) url.searchParams.set(name, value);
    return url;
  }

  async list(options: {
    limit: number; cursor?: string | null;
    sort?: { externalName: string; direction: 'asc' | 'desc' } | null;
    filters?: { externalName: string; op: 'eq' | 'prefix'; value: string }[];
  }): Promise<{ rows: Record<string, unknown>[]; nextCursor: string | null }> {
    const paging = this.entity.paging;
    const maxRows = this.entity.maxRows ?? XW5_DEFAULT_MAX_ROWS;
    const params = new URLSearchParams();
    for (const filter of options.filters ?? []) {
      const param = this.entity.listParams?.[filter.externalName];
      if (!param) {
        // Spec 3.3: an undeclared filter is reported as unsupported,
        // never silently post-filtered on the SuzuBase side.
        throw new ExternalCallFailure('unsupported',
          `Filtering by ${filter.externalName} is not declared for this external application`);
      }
      params.set(param, filter.value);
    }
    if (options.sort) {
      if (!this.entity.sortParam) {
        throw new ExternalCallFailure('unsupported', 'Sorting is not declared for this external application');
      }
      params.set(this.entity.sortParam, (options.sort.direction === 'desc' ? '-' : '') + options.sort.externalName);
    }
    let offset = 0;
    if (paging.type === 'offset_limit') {
      offset = options.cursor ? Number(options.cursor) : 0;
      if (!Number.isSafeInteger(offset) || offset < 0) throw new ExternalCallFailure('definition', 'Invalid list cursor');
      params.set(paging.offsetParam ?? 'offset', String(offset));
      params.set(paging.limitParam ?? 'limit', String(options.limit));
    } else if (paging.type === 'cursor') {
      if (options.cursor) params.set(paging.cursorParam ?? 'cursor', options.cursor);
      params.set(paging.limitParam ?? 'limit', String(options.limit));
    }
    const response = await this.call('GET', this.listUrl(params));
    let rows: unknown;
    let nextCursor: string | null = null;
    if (this.entity.listShape === 'array') {
      rows = response.json;
    } else {
      const wrapped = response.json as { items?: unknown } | null;
      rows = wrapped?.items;
      if (paging.type === 'cursor' && paging.nextCursorPath) {
        const value = paging.nextCursorPath.split('.').reduce<unknown>(
          (node, key) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[key] : undefined),
          response.json);
        nextCursor = typeof value === 'string' && value ? value : null;
      }
    }
    if (!Array.isArray(rows)) {
      throw new ExternalCallFailure('server', 'External list response did not match the declared shape', response.status);
    }
    if (rows.length > maxRows) {
      throw new ExternalCallFailure('server', `External list response exceeded the row limit (${maxRows})`, response.status);
    }
    const typed = rows.map((row) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        throw new ExternalCallFailure('server', 'External list contained a non-object row', response.status);
      }
      return row as Record<string, unknown>;
    });
    if (paging.type === 'offset_limit') {
      nextCursor = typed.length >= options.limit ? String(offset + typed.length) : null;
    }
    if (paging.type === 'none') nextCursor = null;
    return { rows: typed, nextCursor };
  }

  async get(key: string): Promise<{ row: Record<string, unknown>; etag: string | null } | null> {
    const template = this.entity.operations.get;
    if (!template) throw new ExternalCallFailure('unsupported', 'This external application does not declare a get operation');
    const response = await this.call('GET', this.urlFor(template, key)).catch((error: unknown) => {
      if (error instanceof ExternalCallFailure) throw error;
      throw error;
    });
    if (response.status === 404) return null;
    if (response.status < 200 || response.status >= 300) {
      throw new ExternalCallFailure('server', 'External get failed', response.status, externalErrorMessage(response.bodyText));
    }
    const row = response.json;
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new ExternalCallFailure('server', 'External get returned a non-object body', response.status);
    }
    const etag = response.headers.etag;
    return { row: row as Record<string, unknown>, etag: typeof etag === 'string' ? etag : null };
  }

  async create(payload: Record<string, unknown>): Promise<{ row: Record<string, unknown> | null; status: number }> {
    const template = this.entity.operations.create;
    if (!template) throw new ExternalCallFailure('unsupported', 'This external application does not declare a create operation');
    const response = await this.call('POST', this.urlFor(template), payload);
    if (response.status === 400 || response.status === 422) {
      throw new ExternalCallFailure('validation', 'External system rejected the record',
        response.status, externalErrorMessage(response.bodyText));
    }
    if (response.status < 200 || response.status >= 300) {
      throw new ExternalCallFailure('server', 'External create failed', response.status, externalErrorMessage(response.bodyText));
    }
    const row = response.json && typeof response.json === 'object' && !Array.isArray(response.json)
      ? response.json as Record<string, unknown> : null;
    return { row, status: response.status };
  }

  async update(key: string, payload: Record<string, unknown>, conflictToken?: string | null): Promise<{ row: Record<string, unknown> | null }> {
    const template = this.entity.operations.update;
    if (!template) throw new ExternalCallFailure('unsupported', 'This external application does not declare an update operation');
    const method = this.entity.operations.updateMethod ?? 'PUT';
    const extra: Record<string, string> = {};
    if (conflictToken) extra['If-Match'] = conflictToken;
    const response = await this.call(method, this.urlFor(template, key), payload, extra);
    if (response.status === 404) {
      throw new ExternalCallFailure('gone', 'The record no longer exists on the external side', response.status);
    }
    if (response.status === 412) {
      throw new ExternalCallFailure('conflict', 'The record was changed on the external side', response.status);
    }
    if (response.status === 400 || response.status === 422) {
      throw new ExternalCallFailure('validation', 'External system rejected the record',
        response.status, externalErrorMessage(response.bodyText));
    }
    if (response.status < 200 || response.status >= 300) {
      throw new ExternalCallFailure('server', 'External update failed', response.status, externalErrorMessage(response.bodyText));
    }
    const row = response.json && typeof response.json === 'object' && !Array.isArray(response.json)
      ? response.json as Record<string, unknown> : null;
    return { row };
  }

  async remove(key: string): Promise<void> {
    const template = this.entity.operations.delete;
    if (!template) throw new ExternalCallFailure('unsupported', 'This external application does not declare a delete operation');
    const response = await this.call('DELETE', this.urlFor(template, key));
    if (response.status === 404) {
      throw new ExternalCallFailure('gone', 'The record no longer exists on the external side', response.status);
    }
    if (response.status < 200 || response.status >= 300) {
      throw new ExternalCallFailure('server', 'External delete failed', response.status, externalErrorMessage(response.bodyText));
    }
  }

  /** Connection test probe: gate + reachability + auth classification. */
  async probe(): Promise<{ ok: boolean; category: ExternalFailureCategory | null; status: number | null }> {
    try {
      const response = await this.call('GET', new URL(this.config.baseUrl));
      return { ok: response.status < 500, category: null, status: response.status };
    } catch (error) {
      if (error instanceof ExternalCallFailure) {
        return { ok: false, category: error.category, status: error.status ?? null };
      }
      throw error;
    }
  }
}

// ---------------------------------------------------------------------------
// Value conversion (spec 3.5). Internal values are SuzuBase record strings
// (RecordData); conversion failure is a hard error, never a silent drop.
// ---------------------------------------------------------------------------

export interface ConversionField {
  type: ExternalFieldType;
  options?: { externalValue: string; optionValue: string }[];
}

export function toInternalValue(field: ConversionField, raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  switch (field.type) {
    case 'text':
      if (typeof raw === 'object') throw new ExternalCallFailure('conversion', 'External value is not a scalar');
      return String(raw);
    case 'number': {
      if (typeof raw === 'number') {
        if (!Number.isFinite(raw)) throw new ExternalCallFailure('conversion', 'External number is not finite');
        return String(raw);
      }
      if (typeof raw === 'string' && /^-?\d+(\.\d+)?$/.test(raw.trim())) return raw.trim();
      throw new ExternalCallFailure('conversion', 'External value is not a number');
    }
    case 'date': {
      if (raw instanceof Date) {
        // Drivers materialize DATE columns as local-midnight Date
        // objects; the calendar date is the LOCAL date. Reading it as
        // a UTC instant (toISOString) shifts the day for any process
        // running east of UTC.
        const month = String(raw.getMonth() + 1).padStart(2, '0');
        const day = String(raw.getDate()).padStart(2, '0');
        return `${raw.getFullYear()}-${month}-${day}`;
      }
      if (typeof raw === 'string') {
        const match = raw.match(/^(\d{4}-\d{2}-\d{2})/);
        if (match && !Number.isNaN(Date.parse(match[1]))) return match[1];
      }
      throw new ExternalCallFailure('conversion', 'External value is not a date');
    }
    case 'datetime': {
      if (raw instanceof Date) return raw.toISOString();
      if (typeof raw === 'string') {
        const at = Date.parse(raw);
        if (!Number.isNaN(at)) return new Date(at).toISOString();
      }
      throw new ExternalCallFailure('conversion', 'External value is not a datetime');
    }
    case 'boolean': {
      if (typeof raw === 'boolean') return raw ? 'true' : 'false';
      if (raw === 'true' || raw === 'false') return raw;
      if (raw === 1 || raw === 0) return raw === 1 ? 'true' : 'false';
      throw new ExternalCallFailure('conversion', 'External value is not a boolean');
    }
    case 'select': {
      const external = String(raw);
      const option = (field.options ?? []).find(({ externalValue }) => externalValue === external);
      if (!option) throw new ExternalCallFailure('conversion', `External value ${external} has no declared option mapping`);
      return option.optionValue;
    }
  }
}

export function fromInternalValue(field: ConversionField, internal: string | null): unknown {
  if (internal === null) return null;
  switch (field.type) {
    case 'text':
    case 'date':
    case 'datetime':
      return internal;
    case 'number': {
      const value = Number(internal);
      if (!Number.isFinite(value)) throw new ExternalCallFailure('conversion', 'Value is not a number');
      return value;
    }
    case 'boolean':
      if (internal === 'true') return true;
      if (internal === 'false') return false;
      throw new ExternalCallFailure('conversion', 'Value is not a boolean');
    case 'select': {
      const option = (field.options ?? []).find(({ optionValue }) => optionValue === internal);
      if (!option) throw new ExternalCallFailure('conversion', 'Value has no declared option mapping');
      return option.externalValue;
    }
  }
}

// ---------------------------------------------------------------------------
// Relational DB client (PostgreSQL / MySQL). One pool per client instance;
// a semaphore bounds concurrent checkouts and fails fast with
// pool_exhausted (F11) instead of queueing unboundedly.
// ---------------------------------------------------------------------------

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]*$/;

export function quoteDbIdentifier(engine: 'postgresql' | 'mysql', name: string): string {
  const parts = name.split('.');
  if (parts.length > 2 || parts.some((part) => !IDENTIFIER.test(part))) {
    throw new ExternalCallFailure('definition', `Invalid database identifier: ${name}`);
  }
  const quote = engine === 'mysql' ? '`' : '"';
  return parts.map((part) => quote + part + quote).join('.');
}

async function resolveHostAddresses(host: string): Promise<string[]> {
  if (isIP(host)) return [host];
  const records = await lookup(host, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

function splitDbObjectName(name: string): { schema: string | null; object: string } {
  const parts = name.split('.');
  return parts.length === 2 ? { schema: parts[0], object: parts[1] } : { schema: null, object: name };
}

export class DbSourceClient {
  private pgPool: PgPool | null = null;
  private mysqlPool: MysqlPool | null = null;
  private connectHost: string | null = null;
  private inUse = 0;
  private readonly waiters: (() => void)[] = [];
  private detectedObjectType: 'table' | 'view' | null = null;
  private objectTypeProbed = false;

  constructor(
    private readonly config: ExternalDbConfig,
    private readonly credential: string,
    private readonly entity: ExternalEntityDb,
    private readonly allowPrivateNetwork: boolean,
    private readonly timeoutMs: number,
  ) {}

  /** U-11: check the resolved addresses on every (re)connect and pin. */
  async checkAddress(): Promise<string> {
    if (this.connectHost) return this.connectHost;
    let addresses: string[];
    try {
      addresses = await resolveHostAddresses(this.config.host);
    } catch {
      throw new ExternalCallFailure('unreachable', 'External database host could not be resolved');
    }
    if (!addresses.length) throw new ExternalCallFailure('unreachable', 'External database host resolved to no addresses');
    if (!this.allowPrivateNetwork) {
      const blocked = addresses.filter((address) => !isPublicIp(address));
      if (blocked.length) {
        throw new ExternalCallFailure('definition',
          'External database host resolves to a non-public address and private-network access is not enabled for this connection');
      }
    }
    this.connectHost = addresses[0];
    return this.connectHost;
  }

  private async acquire(): Promise<void> {
    if (this.inUse < this.config.poolMax) { this.inUse += 1; return; }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(wake);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new ExternalCallFailure('pool_exhausted', 'External database connection pool is exhausted'));
      }, POOL_ACQUIRE_TIMEOUT_MS);
      const wake = () => { clearTimeout(timer); resolve(); };
      this.waiters.push(wake);
    });
    this.inUse += 1;
  }

  private release(): void {
    this.inUse -= 1;
    const wake = this.waiters.shift();
    if (wake) wake();
  }

  private async ensurePools(): Promise<void> {
    const host = await this.checkAddress();
    if (this.config.engine === 'postgresql' && !this.pgPool) {
      this.pgPool = new PgPool({
        host, port: this.config.port, user: this.config.authUser, password: this.credential,
        database: this.config.database, max: this.config.poolMax,
        connectionTimeoutMillis: this.timeoutMs,
        ssl: this.config.tlsMode === 'require'
          ? { rejectUnauthorized: true, servername: this.config.host } : undefined,
      });
      // An idle external connection terminated by the external server
      // (restart, admin kill, DROP DATABASE ... FORCE) must never crash
      // this process: pg pools emit idle-client errors on the pool.
      this.pgPool.on('error', () => undefined);
    }
    if (this.config.engine === 'mysql' && !this.mysqlPool) {
      this.mysqlPool = createMysqlPool({
        host, port: this.config.port, user: this.config.authUser, password: this.credential,
        database: this.config.database, connectionLimit: this.config.poolMax,
        connectTimeout: this.timeoutMs,
        // mysql2's SslOptions type does not declare servername, but the
        // option is honored at runtime (TLS SNI for the pinned address).
        ssl: this.config.tlsMode === 'require'
          ? ({ servername: this.config.host, rejectUnauthorized: true } as never) : undefined,
      });
      (this.mysqlPool as unknown as import('node:events').EventEmitter).on('error', () => undefined);
    }
  }

  async query(sqlText: string, values: unknown[] = []): Promise<Record<string, unknown>[]> {
    await this.ensurePools();
    await this.acquire();
    try {
      if (this.pgPool) {
        const client: PoolClient = await this.pgPool.connect().catch((error: Error) => {
          throw new ExternalCallFailure('unreachable', 'External database connection failed: ' + error.message);
        });
        try {
          await client.query(`SET statement_timeout = ${this.timeoutMs}`);
          const result = await client.query(sqlText, values as never[]);
          return result.rows as Record<string, unknown>[];
        } finally { client.release(); }
      }
      const [rows] = await this.mysqlPool!.query({ sql: sqlText, values: values as never[], timeout: this.timeoutMs });
      return rows as Record<string, unknown>[];
    } catch (error) {
      if (error instanceof ExternalCallFailure) throw error;
      const err = error as Error & { code?: string; errno?: number };
      if (err.code === '28P01' || err.code === '28000' || err.errno === 1045 || err.errno === 1044) {
        throw new ExternalCallFailure('auth', 'External database authentication failed');
      }
      if (err.code === '42P01' || err.code === '42703' || err.errno === 1146 || err.errno === 1054) {
        throw new ExternalCallFailure('definition', 'External database object is missing: ' + err.message);
      }
      if (/duplicate|unique|23505|1062/i.test(err.message) || err.code === '23505' || err.errno === 1062) {
        throw new ExternalCallFailure('validation', 'External database rejected the record: ' + err.message);
      }
      if (/violates|check constraint|foreign key|23502|23503|23514|1048|1364/i.test(err.message) ||
        ['23502', '23503', '23514'].includes(err.code ?? '') || [1048, 1364, 1451, 1452].includes(err.errno ?? 0)) {
        throw new ExternalCallFailure('validation', 'External database rejected the record: ' + err.message);
      }
      throw new ExternalCallFailure('server', 'External database error: ' + err.message);
    } finally {
      this.release();
    }
  }

  private table(): string {
    return quoteDbIdentifier(this.config.engine, this.entity.table);
  }

  private column(name: string): string {
    return quoteDbIdentifier(this.config.engine, name);
  }

  private placeholder(index: number): string {
    return this.config.engine === 'mysql' ? '?' : '$' + index;
  }

  async list(options: {
    primaryKey: string; limit: number; cursor?: string | null;
    sort?: { externalName: string; direction: 'asc' | 'desc' } | null;
    filters?: { externalName: string; op: 'eq' | 'prefix'; value: string }[];
  }): Promise<{ rows: Record<string, unknown>[]; nextCursor: string | null }> {
    const maxRows = this.entity.maxRows ?? XW5_DEFAULT_MAX_ROWS;
    const values: unknown[] = [];
    const clauses: string[] = [];
    for (const filter of options.filters ?? []) {
      values.push(filter.op === 'prefix' ? filter.value + '%' : filter.value);
      clauses.push(filter.op === 'prefix'
        ? `${this.column(filter.externalName)} LIKE ${this.placeholder(values.length)}`
        : `${this.column(filter.externalName)} = ${this.placeholder(values.length)}`);
    }
    if (options.cursor) {
      values.push(options.cursor);
      clauses.push(`${this.column(options.primaryKey)} > ${this.placeholder(values.length)}`);
    }
    const sortColumn = options.sort ? this.column(options.sort.externalName) : this.column(options.primaryKey);
    const direction = options.sort?.direction === 'desc' ? 'DESC' : 'ASC';
    const effectiveLimit = Math.min(options.limit, maxRows);
    values.push(effectiveLimit + 1);
    const rows = await this.query(
      `SELECT * FROM ${this.table()}${clauses.length ? ' WHERE ' + clauses.join(' AND ') : ''} ORDER BY ${sortColumn} ${direction} LIMIT ${this.placeholder(values.length)}`,
      values);
    const page = rows.slice(0, effectiveLimit);
    const last = page[page.length - 1];
    return {
      rows: page,
      nextCursor: rows.length > effectiveLimit && last ? String(last[options.primaryKey]) : null,
    };
  }

  async get(primaryKey: string, key: string): Promise<Record<string, unknown> | null> {
    const rows = await this.query(
      `SELECT * FROM ${this.table()} WHERE ${this.column(primaryKey)} = ${this.placeholder(1)} LIMIT 1`, [key]);
    return rows[0] ?? null;
  }

  async create(primaryKey: string, payload: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    await this.assertWritable();
    const names = Object.keys(payload);
    if (!names.length) throw new ExternalCallFailure('validation', 'No writable values were supplied');
    const columns = names.map((name) => this.column(name)).join(', ');
    const placeholders = names.map((_, index) => this.placeholder(index + 1)).join(', ');
    const values = names.map((name) => payload[name]);
    if (this.config.engine === 'postgresql') {
      const rows = await this.query(
        `INSERT INTO ${this.table()} (${columns}) VALUES (${placeholders}) RETURNING *`, values);
      return rows[0] ?? null;
    }
    await this.query(`INSERT INTO ${this.table()} (${columns}) VALUES (${placeholders})`, values);
    const key = payload[primaryKey];
    if (key === undefined || key === null) return null;
    return this.get(primaryKey, String(key));
  }

  async update(primaryKey: string, key: string, payload: Record<string, unknown>,
    versionColumn?: string, versionValue?: unknown): Promise<Record<string, unknown> | null> {
    await this.assertWritable();
    const names = Object.keys(payload);
    if (!names.length) throw new ExternalCallFailure('validation', 'No writable values were supplied');
    const values: unknown[] = [];
    const assignments = names.map((name) => {
      values.push(payload[name]);
      return `${this.column(name)} = ${this.placeholder(values.length)}`;
    });
    values.push(key);
    let where = `${this.column(primaryKey)} = ${this.placeholder(values.length)}`;
    if (versionColumn) {
      values.push(versionValue);
      where += ` AND ${this.column(versionColumn)} = ${this.placeholder(values.length)}`;
    }
    if (this.config.engine === 'postgresql') {
      const rows = await this.query(
        `UPDATE ${this.table()} SET ${assignments.join(', ')} WHERE ${where} RETURNING *`, values);
      if (!rows.length) {
        const existing = await this.get(primaryKey, key);
        if (!existing) throw new ExternalCallFailure('gone', 'The record no longer exists on the external side');
        throw new ExternalCallFailure('conflict', 'The record was changed on the external side');
      }
      return rows[0];
    }
    const result = await this.query(
      `UPDATE ${this.table()} SET ${assignments.join(', ')} WHERE ${where}`, values) as unknown as { affectedRows?: number };
    void result;
    const after = await this.get(primaryKey, key);
    if (!after) {
      throw new ExternalCallFailure('gone', 'The record no longer exists on the external side');
    }
    if (versionColumn && String(after[versionColumn]) === String(versionValue) &&
      names.some((name) => String(after[name]) !== String(payload[name]))) {
      throw new ExternalCallFailure('conflict', 'The record was changed on the external side');
    }
    return after;
  }

  async remove(primaryKey: string, key: string): Promise<void> {
    await this.assertWritable();
    if (this.config.engine === 'postgresql') {
      const rows = await this.query(
        `DELETE FROM ${this.table()} WHERE ${this.column(primaryKey)} = ${this.placeholder(1)} RETURNING ${this.column(primaryKey)}`, [key]);
      if (!rows.length) throw new ExternalCallFailure('gone', 'The record no longer exists on the external side');
      return;
    }
    const before = await this.get(primaryKey, key);
    if (!before) throw new ExternalCallFailure('gone', 'The record no longer exists on the external side');
    await this.query(`DELETE FROM ${this.table()} WHERE ${this.column(primaryKey)} = ${this.placeholder(1)}`, [key]);
  }

  async sample(limit: number): Promise<Record<string, unknown>[]> {
    return this.query(`SELECT * FROM ${this.table()} LIMIT ${this.placeholder(1)}`, [limit]);
  }

  /**
   * XW5-P2-1: probe the bound object's type in the external catalog
   * (PostgreSQL and MySQL both expose it via information_schema.tables).
   * A definitive answer is cached on the client -- the entity is part of
   * the client fingerprint, so the answer cannot go stale for a
   * different object. An inconclusive probe (object not visible in the
   * catalog, transient failure) yields null and is NOT cached.
   */
  async objectType(): Promise<'table' | 'view' | null> {
    if (this.objectTypeProbed) return this.detectedObjectType;
    let detected: 'table' | 'view' | null = null;
    try {
      const { schema, object } = splitDbObjectName(this.entity.table);
      let rows: Record<string, unknown>[];
      if (this.config.engine === 'postgresql') {
        rows = schema
          ? await this.query(
            'SELECT table_type FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2',
            [schema, object])
          : await this.query(
            `SELECT table_type FROM information_schema.tables
              WHERE table_name = $1 AND table_schema = ANY(current_schemas(false))
              ORDER BY array_position(current_schemas(false), table_schema) LIMIT 1`,
            [object]);
      } else {
        rows = schema
          ? await this.query(
            'SELECT TABLE_TYPE AS table_type FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
            [schema, object])
          : await this.query(
            'SELECT TABLE_TYPE AS table_type FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
            [object]);
      }
      const raw = rows[0]?.table_type;
      if (raw === 'VIEW') detected = 'view';
      else if (raw === 'BASE TABLE') detected = 'table';
    } catch {
      detected = null;
    }
    if (detected !== null) {
      this.detectedObjectType = detected;
      this.objectTypeProbed = true;
    }
    return detected;
  }

  /**
   * XW5-P2-1 write gate. The declared readOnly flag is honoured, but it
   * is not the authority: a bound VIEW is read-only by object type --
   * including definitions stored before view detection existed with
   * readOnly=false. PostgreSQL accepts writes through simple
   * (auto-updatable) views, so relying on the external side to refuse
   * them is not a control.
   */
  private async assertWritable(): Promise<void> {
    if (this.entity.readOnly) {
      throw new ExternalCallFailure('unsupported', 'This external application is read-only');
    }
    if (await this.objectType() === 'view') {
      throw new ExternalCallFailure('unsupported', 'The bound external object is a view; views are read-only');
    }
  }

  /** DDL-privilege probe (spec 5.3): warn, never refuse. */
  async privilegeWarning(): Promise<boolean> {
    if (this.config.engine === 'postgresql') {
      const rows = await this.query(
        `SELECT (rolsuper OR rolcreatedb OR rolcreaterole) AS powerful,
           has_schema_privilege(current_user, 'public', 'CREATE') AS schema_create
         FROM pg_roles WHERE rolname = current_user`);
      return Boolean(rows[0]?.powerful || rows[0]?.schema_create);
    }
    const rows = await this.query('SHOW GRANTS FOR CURRENT_USER()');
    const grants = rows.map((row) => String(Object.values(row)[0] ?? '')).join(' ');
    return /ALL PRIVILEGES|CREATE|ALTER|DROP|GRANT OPTION/i.test(grants);
  }

  async probe(): Promise<{ ok: boolean; category: ExternalFailureCategory | null; ddlWarning: boolean }> {
    try {
      await this.query('SELECT 1');
      const ddlWarning = await this.privilegeWarning().catch(() => false);
      return { ok: true, category: null, ddlWarning };
    } catch (error) {
      if (error instanceof ExternalCallFailure) return { ok: false, category: error.category, ddlWarning: false };
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.pgPool?.end().catch(() => undefined);
    await this.mysqlPool?.end().catch(() => undefined);
    this.pgPool = null;
    this.mysqlPool = null;
    this.connectHost = null;
  }

  /** Offset paging + exact count for the reference surfaces (lookup /
   * related), where the caller-visible cursor is an offset. */
  async listOffset(options: {
    primaryKey: string; limit: number; offset: number;
    sort?: { externalName: string; direction: 'asc' | 'desc' } | null;
    filters?: { externalName: string; op: 'eq' | 'prefix'; value: string }[];
  }): Promise<Record<string, unknown>[]> {
    const values: unknown[] = [];
    const clauses: string[] = [];
    for (const filter of options.filters ?? []) {
      values.push(filter.op === 'prefix' ? filter.value + '%' : filter.value);
      clauses.push(filter.op === 'prefix'
        ? `${this.column(filter.externalName)} LIKE ${this.placeholder(values.length)}`
        : `${this.column(filter.externalName)} = ${this.placeholder(values.length)}`);
    }
    const sortColumn = options.sort ? this.column(options.sort.externalName) : this.column(options.primaryKey);
    const direction = options.sort?.direction === 'desc' ? 'DESC' : 'ASC';
    values.push(options.limit);
    const limitPlaceholder = this.placeholder(values.length);
    values.push(options.offset);
    const offsetPlaceholder = this.placeholder(values.length);
    return this.query(
      `SELECT * FROM ${this.table()}${clauses.length ? ' WHERE ' + clauses.join(' AND ') : ''} ORDER BY ${sortColumn} ${direction} LIMIT ${limitPlaceholder} OFFSET ${offsetPlaceholder}`,
      values);
  }

  async countMatching(options: {
    filters?: { externalName: string; op: 'eq' | 'prefix'; value: string }[];
  }): Promise<number> {
    const values: unknown[] = [];
    const clauses: string[] = [];
    for (const filter of options.filters ?? []) {
      values.push(filter.op === 'prefix' ? filter.value + '%' : filter.value);
      clauses.push(filter.op === 'prefix'
        ? `${this.column(filter.externalName)} LIKE ${this.placeholder(values.length)}`
        : `${this.column(filter.externalName)} = ${this.placeholder(values.length)}`);
    }
    const rows = await this.query(
      `SELECT COUNT(*) AS n FROM ${this.table()}${clauses.length ? ' WHERE ' + clauses.join(' AND ') : ''}`,
      values);
    return Number(rows[0]?.n ?? 0);
  }
}
