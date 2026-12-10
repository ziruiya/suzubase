import {
  Controller, Get, Header, HttpException, Injectable, Param, Req, Res, ServiceUnavailableException, UnauthorizedException,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { eq, tenantBasicGates, withTenantTransaction, type TenantContext } from '@suzubase/db';
import { clientIp } from './client-ip';
import { SYSTEM_PRINCIPAL_ID } from './ip-policy';
import { WindowLimiter } from './window-limiter';
import {
  configFor, ipTrusted, refuseSessionOnMachineHost, SecureAccessService, secureAccessRefusal, type Admission, type RequestLike,
} from './secure-access-gate';
import { writeTenantAudit } from './tenant-audit';
import { identifier, parseInput } from './validation';

// Batch2-A seg4 X-S2: BASIC authentication as a PERIMETER ACCESS GATE.
//
// Positioning (frozen, docs/secure-access.md "BASIC perimeter gate"): a
// tenant-level SHARED SECRET checked in front of the human ingress. It is
// NOT user authentication -- it identifies nobody, never yields a session
// and never replaces a sign-in -- and it is NOT an OAuth password grant.
// After passing it a browser still signs in through the normal session
// mechanism (password / SAML).
//
// Entry policy shared with X-S1 (secure-access-gate.ts), in this order:
//   1. X-S1 admission first. When it refuses (no trusted IP, no valid
//      certificate) the answer is its 403 -- never a Basic challenge, and
//      a correct Basic secret does not rescue it.
//   2. A client IP inside the tenant's trusted CIDRs (the X-S1 list) is
//      exempt from Basic.
//   3. Otherwise the request must carry `Authorization: Basic` with the
//      tenant's current secret; else 401 + WWW-Authenticate. Passing Basic
//      never exempts anything from step 1.
// Session-authenticated requests (Authorization: Bearer <session>) are not
// re-challenged: the Authorization header carries one credential per
// request, the session was only obtainable through a Basic-gated entry,
// and SessionGuard keeps applying X-S1 to every one of them.

export const BASIC_REALM = 'SuzuBase';
export const BASIC_CHALLENGE = `Basic realm="${BASIC_REALM}", charset="UTF-8"`;
export const BASIC_AUTH_REQUIRED = 'basic_auth_required';
export const BASIC_RATE_LIMITED = 'basic_auth_rate_limited';
export const PERIMETER_CHECK_FAILED = 'perimeter_check_failed';
/** Wrong-secret attempts tolerated per tenant + client IP per 60 s (WindowLimiter). */
export const BASIC_FAILURE_LIMIT = 10;

// ---------------------------------------------------------------------------
// Secret: system-generated, strong hash only (salted scrypt)
// ---------------------------------------------------------------------------

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;

function scryptAsync(secret: string, salt: Buffer, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(secret, salt, SCRYPT_KEYLEN, { N: n, r, p, maxmem: 64 * 1024 * 1024 }, (error, key) => error ? reject(error) : resolve(key));
  });
}

/** 256 random bits, base64url (43 characters). The only way a secret comes into existence. */
export function generateSecret(): string {
  return randomBytes(32).toString('base64url');
}

/** `scrypt$N$r$p$salt$hash` (base64url); the plaintext is never stored. */
export async function hashSecret(secret: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(secret, salt, SCRYPT_N, SCRYPT_R, SCRYPT_P);
  return ['scrypt', SCRYPT_N, SCRYPT_R, SCRYPT_P, salt.toString('base64url'), key.toString('base64url')].join('$');
}

async function matchesHash(secret: string, encoded: string): Promise<boolean> {
  const parts = encoded.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [n, r, p] = parts.slice(1, 4).map(Number);
  const expected = Buffer.from(parts[5], 'base64url');
  const actual = await scryptAsync(secret, Buffer.from(parts[4], 'base64url'), n, r, p);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// A page load fans out into many asset requests, each re-checked. A
// successful scrypt verification is remembered for a minute, keyed by the
// secret GENERATION (rotation / revocation change secret_id, so an old
// secret can never hit the cache) and by a digest of the presented value.
// Process memory only; never persisted or logged.
const VERIFIED_TTL_MS = 60_000;
const verified = new Map<string, number>();
async function verifySecret(secretId: string, encoded: string, presented: string): Promise<boolean> {
  const key = secretId + ':' + createHash('sha256').update(presented, 'utf8').digest('base64url');
  const now = Date.now();
  const until = verified.get(key);
  if (until !== undefined && until > now) return true;
  verified.delete(key);
  if (!await matchesHash(presented, encoded)) return false;
  if (verified.size >= 1000) verified.clear();
  verified.set(key, now + VERIFIED_TTL_MS);
  return true;
}

type Presented = { kind: 'none' } | { kind: 'malformed' } | { kind: 'secret'; value: string };

/**
 * The Basic credential, if the Authorization header carries one. Any other
 * scheme (or none) counts as "no Basic credential". The user-name part is
 * ignored: the gate checks the shared secret only (it identifies nobody).
 */
export function presentedBasic(request: RequestLike): Presented {
  const raw = request.headers.authorization;
  if (raw === undefined) return { kind: 'none' };
  if (typeof raw !== 'string') return { kind: 'malformed' };
  const match = /^Basic(?:\s+(\S*))?\s*$/i.exec(raw.trim());
  if (!match) return { kind: 'none' };
  const encoded = match[1] ?? '';
  if (!encoded || encoded.length > 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return { kind: 'malformed' };
  const decoded = Buffer.from(encoded, 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  if (colon < 0) return { kind: 'malformed' };
  const value = decoded.slice(colon + 1);
  if (!value || value.length > 256) return { kind: 'malformed' };
  return { kind: 'secret', value };
}

// ---------------------------------------------------------------------------
// Perimeter check
// ---------------------------------------------------------------------------

export type BasicVerdict =
  | { ok: true; via: 'gate_off' | 'trusted_ip' | 'basic' }
  | { ok: false; reason: 'missing' | 'malformed' | 'mismatch' | 'rate_limited' | 'validation_error' };
export type PerimeterResult =
  | { ok: true; via: 'gate_off' | 'trusted_ip' | 'basic' }
  | { ok: false; kind: 'secure_access'; admission: Extract<Admission, { allowed: false }> }
  | { ok: false; kind: 'basic'; reason: Extract<BasicVerdict, { ok: false }>['reason'] };

/** Minimal reply surface (Fastify reply) for the challenge headers. */
export type ReplyLike = { header(name: string, value: string): unknown };

const limiter = new WindowLimiter();
const systemContext = (tenantId: string): TenantContext => ({ tenantId, userId: SYSTEM_PRINCIPAL_ID });

@Injectable()
export class PerimeterService {
  constructor(private readonly secureAccess: SecureAccessService) {}

  /**
   * The Basic part alone (trusted-IP exemption + secret). Callers that
   * enforce the full entry policy use check(), which runs X-S1 first.
   * Fail-closed: a state that cannot be read refuses.
   */
  async basic(tenantId: string, request: RequestLike): Promise<BasicVerdict> {
    let state: { gate: typeof tenantBasicGates.$inferSelect; cidrs: string[] } | undefined;
    try {
      state = await withTenantTransaction(systemContext(tenantId), async (tx) => {
        const [gate] = await tx.select().from(tenantBasicGates).where(eq(tenantBasicGates.tenantId, tenantId));
        if (!gate?.enabled) return undefined;
        return { gate, cidrs: (await configFor(tx, tenantId))?.trustedCidrs ?? [] };
      });
    } catch {
      return { ok: false, reason: 'validation_error' };
    }
    if (!state) return { ok: true, via: 'gate_off' };
    const ip = clientIp(request);
    if (ipTrusted(state.cidrs, ip)) return { ok: true, via: 'trusted_ip' };
    const presented = presentedBasic(request);
    if (presented.kind === 'none') return { ok: false, reason: 'missing' };
    const key = `basic-fail:${tenantId}:${ip}`;
    if (limiter.blocked(key, BASIC_FAILURE_LIMIT)) return { ok: false, reason: 'rate_limited' };
    const { secretId, secretHash } = state.gate;
    if (presented.kind === 'secret' && secretId && secretHash) {
      try {
        if (await verifySecret(secretId, secretHash, presented.value)) return { ok: true, via: 'basic' };
      } catch {
        return { ok: false, reason: 'validation_error' };
      }
    }
    limiter.exceeded(key, BASIC_FAILURE_LIMIT);
    if (limiter.blocked(key, BASIC_FAILURE_LIMIT)) {
      // The failure that trips the limiter is audited once (no secret, no header).
      await withTenantTransaction(systemContext(tenantId), (tx) => writeTenantAudit(tx, systemContext(tenantId),
        'auth.basic_gate_rate_limited', 'tenant', tenantId, { ip, limit: BASIC_FAILURE_LIMIT, windowSeconds: 60 }))
        .catch(() => undefined);
    }
    return { ok: false, reason: presented.kind === 'malformed' ? 'malformed' : 'mismatch' };
  }

  /** Full entry policy: X-S1 admission first, then Basic (see header comment). */
  async check(tenantId: string, request: RequestLike, principalUserId: string | null): Promise<PerimeterResult> {
    const admission = await this.secureAccess.admit(tenantId, request, principalUserId);
    if (!admission.allowed) return { ok: false, kind: 'secure_access', admission };
    const verdict = await this.basic(tenantId, request);
    return verdict.ok ? verdict : { ok: false, kind: 'basic', reason: verdict.reason };
  }

  /** check(), throwing the human-path refusal (403 / 401 challenge / 429 / 503). */
  async enforce(tenantId: string, request: RequestLike, principalUserId: string | null, reply: ReplyLike): Promise<void> {
    const result = await this.check(tenantId, request, principalUserId);
    if (!result.ok) throw perimeterRefusal(result, reply);
  }
}

export function perimeterRefusal(result: Extract<PerimeterResult, { ok: false }>, reply: ReplyLike): HttpException {
  if (result.kind === 'secure_access') return secureAccessRefusal(result.admission);
  if (result.reason === 'rate_limited') {
    reply.header('Retry-After', '60');
    return new HttpException({ code: BASIC_RATE_LIMITED, message: 'Too many failed access-password attempts' }, 429);
  }
  if (result.reason === 'validation_error') {
    return new ServiceUnavailableException({ code: PERIMETER_CHECK_FAILED, message: 'Access check unavailable' });
  }
  reply.header('WWW-Authenticate', BASIC_CHALLENGE);
  return new UnauthorizedException({ code: BASIC_AUTH_REQUIRED, message: 'The access password for this site is required' });
}

/**
 * Perimeter probe for the human ingress (Caddy forward_auth before the Web
 * UI, deploy/caddy/human-ingress.Caddyfile.tmpl). 200 = pass; otherwise the
 * refusal is returned to the browser as is (401 + WWW-Authenticate makes
 * the browser ask for the access password). Never issues anything.
 */
@ApiTags('session')
@Controller('auth/perimeter')
export class PerimeterController {
  constructor(private readonly perimeter: PerimeterService) {}

  @Get(':tenantId')
  @Header('Cache-Control', 'no-store')
  async check(@Param('tenantId') raw: string, @Req() request: RequestLike, @Res({ passthrough: true }) reply: ReplyLike) {
    const tenantId = parseInput(identifier, raw);
    refuseSessionOnMachineHost(request);
    await this.perimeter.enforce(tenantId, request, null, reply);
    return { admitted: true as const };
  }
}
