// BATCH3-A: provider layer of the AI gateway (BATCH3-DECISIONS-20261212
// U3-01). Deliberately free of database imports: this module is the pure
// call path (endpoint validation, request shaping, transport, failure
// classification) so it can be exercised on its own; persistence,
// metering and audit live in ai.ts.
//
// Channels (U3-01 (1)): a tenant BYOK key (OpenAI-compatible / Anthropic
// / Gemini endpoint shapes) or the platform default channel, which may
// only point at subscription-pool / free-tier endpoints configured by
// the platform operator in the environment. No pay-per-use API is wired
// anywhere in this module.
//
// Outbound calls reuse the webhook SSRF gate (resolvePublicIps + the
// pinned-IP transport): every resolved address must be public. A
// platform operator may opt in to local endpoints
// (SUZUBASE_AI_ALLOW_LOCAL_ENDPOINTS=1) for self-hosted model servers
// on the tenant's own network; the flag is off by default and only ever
// widens access to loopback / private / local-name hosts.
import { isIP } from 'node:net';
import {
  defaultWebhookResolver, defaultWebhookTransport, isPublicIp, resolvePublicIps,
} from './automation-webhook';

export type AiProviderKind = 'openai-compatible' | 'anthropic' | 'gemini';

export interface AiChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export type AiFailureCategory =
  | 'timeout' | 'quota' | 'backend' | 'not_configured'
  | 'cap_exceeded' | 'disabled' | 'restricted';

export type AiCallResult =
  | { ok: true; text: string; model: string; inputTokens: number | null; outputTokens: number | null }
  | { ok: false; category: AiFailureCategory; httpStatus: number | null; message: string; code?: string };

export type AiTransportResult =
  | { status: number; bodyText: string }
  | { timeout: true }
  // ATF-P3-2: `code` carries the structured transport error code
  // (resolver WEBHOOK_* codes, RESPONSE_TOO_LARGE, connection codes)
  // alongside the human-readable message; it used to be dropped here,
  // leaving only the message string distinguishable downstream.
  | { error: string; code?: string };

export type AiTransport = (request: {
  url: URL; headers: Record<string, string>; body: string; timeoutMs: number;
}) => Promise<AiTransportResult>;

export const AI_DEFAULT_BASE_URLS: Record<AiProviderKind, string> = {
  'openai-compatible': 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com',
};

// Groq's free tier sits behind Cloudflare, which rejects non-browser
// user agents (custom.groq connector note, verified 2026-11-28); the
// same browser UA is sent to every provider for uniformity.
// Response-size cap for provider calls, passed to the shared pinned
// transport as maxResponseBytes. Provider JSON responses are orders of
// magnitude larger than a webhook delivery summary: long completions
// (reasoning models included) routinely run to hundreds of KB and can
// reach a few MB, so the webhook transport's 2,048-byte summary
// retention must never apply on this path (2026-12-13 defect: truncated
// bodies fed to JSON.parse failed every >~2KB provider response as
// "not valid JSON"). 8 MiB keeps memory bounded while no legitimate
// provider response comes close; beyond the cap the transport fails
// explicitly with RESPONSE_TOO_LARGE instead of truncating.
export const AI_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

const PROVIDER_USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

export function aiLocalEndpointsAllowed(): boolean {
  return process.env.SUZUBASE_AI_ALLOW_LOCAL_ENDPOINTS === '1';
}

export function aiTimeoutMs(): number {
  const parsed = Number(process.env.SUZUBASE_AI_TIMEOUT_MS ?? '30000');
  return Number.isSafeInteger(parsed) && parsed >= 1000 && parsed <= 300_000 ? parsed : 30_000;
}

function isLocalHost(url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || /\.(local|internal)$/i.test(host)) return true;
  return isIP(host) !== 0 && !isPublicIp(host);
}

export type AiEndpointSafety = { ok: true; url: URL } | { ok: false; code: string; message: string };

// Structural validation for a tenant-registered BYOK endpoint.
// Public endpoints must be HTTPS; local endpoints (loopback, private
// IP literals, local names) additionally require the operator opt-in
// and may use HTTP (self-hosted model servers).
export function checkAiEndpointUrl(raw: string): AiEndpointSafety {
  let url: URL;
  try { url = new URL(raw); } catch {
    return { ok: false, code: 'AI_ENDPOINT_URL_INVALID', message: 'AI endpoint URL cannot be parsed' };
  }
  if (url.username || url.password) {
    return { ok: false, code: 'AI_ENDPOINT_URL_CREDENTIALS', message: 'AI endpoint URL must not embed credentials' };
  }
  if (url.hash) {
    return { ok: false, code: 'AI_ENDPOINT_URL_INVALID', message: 'AI endpoint URL must not carry a fragment' };
  }
  if (!url.hostname) {
    return { ok: false, code: 'AI_ENDPOINT_URL_INVALID', message: 'AI endpoint URL requires a host' };
  }
  const local = isLocalHost(url);
  if (url.protocol === 'https:') {
    if (local && !aiLocalEndpointsAllowed()) {
      return { ok: false, code: 'AI_ENDPOINT_PRIVATE_HOST', message: 'AI endpoint host is a local/private address and local endpoints are not enabled by the platform operator' };
    }
    return { ok: true, url };
  }
  if (url.protocol === 'http:' && local && aiLocalEndpointsAllowed()) return { ok: true, url };
  return { ok: false, code: 'AI_ENDPOINT_NOT_HTTPS', message: 'AI endpoint URL must use HTTPS' };
}

// Production transport: SSRF-gated and IP-pinned for public endpoints;
// a direct fetch only for operator-enabled local endpoints.
export const defaultAiTransport: AiTransport = async ({ url, headers, body, timeoutMs }) => {
  if (aiLocalEndpointsAllowed() && isLocalHost(url)) {
    try {
      const response = await fetch(url, {
        method: 'POST', headers, body, redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { status: response.status, bodyText: await response.text() };
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return { timeout: true };
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }
  const resolved = await resolvePublicIps(url.toString(), defaultWebhookResolver).catch(() => null);
  if (!resolved || 'error' in resolved) {
    return {
      error: resolved && 'error' in resolved ? resolved.error.message : 'AI endpoint did not resolve to a public address',
      ...(resolved && 'error' in resolved ? { code: resolved.error.code } : {}),
    };
  }
  const result = await defaultWebhookTransport({ url, pinnedIp: resolved.ips[0], headers, body, timeoutMs, maxResponseBytes: AI_MAX_RESPONSE_BYTES });
  if (result.type === 'response') return { status: result.status, bodyText: result.bodyText };
  if (result.type === 'timeout') return { timeout: true };
  return { error: result.message, code: result.code };
};

function excerpt(bodyText: string): string {
  return bodyText.replace(/\s+/g, ' ').slice(0, 200);
}

function classify(status: number, bodyText: string): AiCallResult {
  if (status === 429) {
    return { ok: false, category: 'quota', httpStatus: status, message: `Provider quota or rate limit reached (HTTP 429): ${excerpt(bodyText)}` };
  }
  return { ok: false, category: 'backend', httpStatus: status, message: `Provider returned HTTP ${status}: ${excerpt(bodyText)}` };
}

function parseJson(bodyText: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(bodyText) as unknown;
    return value && typeof value === 'object' ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export interface AiCallInput {
  providerKind: AiProviderKind;
  baseUrl?: string | null;
  apiKey: string;
  model: string;
  messages: AiChatMessage[];
  timeoutMs?: number;
  transport?: AiTransport;
}

// One provider call. Never throws: every failure is classified into the
// U3-01 (2) categories (timeout / quota / backend) so the gateway can
// present an honest per-feature degradation state.
export async function callAiProvider(input: AiCallInput): Promise<AiCallResult> {
  const base = (input.baseUrl?.trim() || AI_DEFAULT_BASE_URLS[input.providerKind]).replace(/\/+$/, '');
  const transport = input.transport ?? defaultAiTransport;
  const timeoutMs = input.timeoutMs ?? aiTimeoutMs();
  let url: URL;
  let body: string;
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'User-Agent': PROVIDER_USER_AGENT };
  if (input.providerKind === 'openai-compatible') {
    url = new URL(`${base}/chat/completions`);
    headers.Authorization = `Bearer ${input.apiKey}`;
    body = JSON.stringify({ model: input.model, messages: input.messages });
  } else if (input.providerKind === 'anthropic') {
    url = new URL(`${base}/v1/messages`);
    headers['x-api-key'] = input.apiKey;
    headers['anthropic-version'] = '2023-06-01';
    const system = input.messages.filter(({ role }) => role === 'system').map(({ content }) => content).join('\n\n');
    body = JSON.stringify({
      model: input.model, max_tokens: 8192,
      ...(system && { system }),
      messages: input.messages.filter(({ role }) => role !== 'system')
        .map(({ role, content }) => ({ role, content })),
    });
  } else {
    url = new URL(`${base}/v1beta/models/${encodeURIComponent(input.model)}:generateContent`);
    headers['x-goog-api-key'] = input.apiKey;
    const system = input.messages.filter(({ role }) => role === 'system').map(({ content }) => content).join('\n\n');
    body = JSON.stringify({
      ...(system && { systemInstruction: { parts: [{ text: system }] } }),
      contents: input.messages.filter(({ role }) => role !== 'system')
        .map(({ role, content }) => ({ role: role === 'assistant' ? 'model' : 'user', parts: [{ text: content }] })),
    });
  }
  const result = await transport({ url, headers, body, timeoutMs });
  if ('timeout' in result) {
    return { ok: false, category: 'timeout', httpStatus: null, message: `Provider did not answer within ${timeoutMs}ms` };
  }
  if ('error' in result) {
    return {
      ok: false, category: 'backend', httpStatus: null,
      message: `Provider connection failed: ${result.error}`,
      ...(result.code ? { code: result.code } : {}),
    };
  }
  if (result.status < 200 || result.status >= 300) return classify(result.status, result.bodyText);
  const parsed = parseJson(result.bodyText);
  if (!parsed) return { ok: false, category: 'backend', httpStatus: result.status, message: 'Provider response was not valid JSON' };
  if (input.providerKind === 'openai-compatible') {
    const choices = parsed.choices as { message?: { content?: unknown } }[] | undefined;
    const text = choices?.[0]?.message?.content;
    const usage = parsed.usage as Record<string, unknown> | undefined;
    if (typeof text !== 'string') return { ok: false, category: 'backend', httpStatus: result.status, message: 'Provider response carried no message content' };
    return { ok: true, text, model: input.model, inputTokens: numberOrNull(usage?.prompt_tokens), outputTokens: numberOrNull(usage?.completion_tokens) };
  }
  if (input.providerKind === 'anthropic') {
    const content = parsed.content as { type?: string; text?: unknown }[] | undefined;
    const text = (content ?? []).filter((block) => block.type === 'text').map((block) => block.text)
      .filter((value): value is string => typeof value === 'string').join('');
    const usage = parsed.usage as Record<string, unknown> | undefined;
    if (!text) return { ok: false, category: 'backend', httpStatus: result.status, message: 'Provider response carried no text content' };
    return { ok: true, text, model: input.model, inputTokens: numberOrNull(usage?.input_tokens), outputTokens: numberOrNull(usage?.output_tokens) };
  }
  const candidates = parsed.candidates as { content?: { parts?: { text?: unknown }[] } }[] | undefined;
  const text = (candidates?.[0]?.content?.parts ?? []).map((part) => part.text)
    .filter((value): value is string => typeof value === 'string').join('');
  const usage = parsed.usageMetadata as Record<string, unknown> | undefined;
  if (!text) return { ok: false, category: 'backend', httpStatus: result.status, message: 'Provider response carried no text content' };
  return { ok: true, text, model: input.model, inputTokens: numberOrNull(usage?.promptTokenCount), outputTokens: numberOrNull(usage?.candidatesTokenCount) };
}

// ---------------------------------------------------------------------------
// Platform default channel (environment-level platform configuration).
// Only subscription-pool / free-tier endpoints exist here; the operator
// supplies the keys, this module never persists them.
// ---------------------------------------------------------------------------

export type PlatformProviderName = 'groq' | 'gemini' | 'openrouter';

export interface PlatformProviderConfig {
  provider: PlatformProviderName;
  providerKind: AiProviderKind;
  baseUrl: string;
  apiKey: string;
}

const PLATFORM_PROVIDERS: Record<PlatformProviderName, { providerKind: AiProviderKind; baseUrl: string; keyEnv: string }> = {
  groq: { providerKind: 'openai-compatible', baseUrl: 'https://api.groq.com/openai/v1', keyEnv: 'SUZUBASE_AI_GROQ_API_KEY' },
  gemini: { providerKind: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', keyEnv: 'SUZUBASE_AI_GEMINI_API_KEY' },
  openrouter: { providerKind: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1', keyEnv: 'SUZUBASE_AI_OPENROUTER_API_KEY' },
};

export function platformProviderConfig(provider: PlatformProviderName): PlatformProviderConfig | null {
  const entry = PLATFORM_PROVIDERS[provider];
  const apiKey = process.env[entry.keyEnv]?.trim();
  if (!apiKey) return null;
  return { provider, providerKind: entry.providerKind, baseUrl: entry.baseUrl, apiKey };
}

export function platformConfiguredProviders(): PlatformProviderName[] {
  return (Object.keys(PLATFORM_PROVIDERS) as PlatformProviderName[])
    .filter((provider) => platformProviderConfig(provider) !== null);
}

// U3-06: the platform channel is a shared free pool; the factory
// default cap is 1,000 calls per tenant per month (UTC), adjustable by
// the platform operator. It is pool protection, not billing.
export function platformMonthlyCap(): number {
  const parsed = Number(process.env.SUZUBASE_AI_PLATFORM_MONTHLY_CAP ?? '1000');
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 1000;
}
