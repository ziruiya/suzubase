import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Header, HttpCode, HttpException,
  Injectable, NotFoundException, Param, Post, Put, Req, Res, UnauthorizedException, UseGuards,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { createHash, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto';
import { SAML, ValidateInResponseTo, generateServiceProviderMetadata, type CacheProvider, type Profile } from '@node-saml/node-saml';
import { parseDomFromString, xpath } from '@node-saml/node-saml/lib/xml';
import {
  and, eq, isNull, loginEvents, lt, samlAuthnRequests, samlIdentityLinks, samlLoginHandoffs, tenantAuditEvents,
  tenantMembers, tenantSamlConfigs, tenantSamlIdpCertificates, tenants, users, withTenantTransaction,
  type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import { z } from 'zod';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { IpPolicyService, normalizeCidr, SYSTEM_PRINCIPAL_ID } from './ip-policy';
import { WindowLimiter } from './oauth';
import { passwordState } from './password-policy';
import { clientIp } from './client-ip';
import { samlConfigFor, type SamlConfigRow } from './saml-policy';
import { refuseSessionOnMachineHost, SecureAccessService, secureAccessRefusal } from './secure-access-gate';
import { perimeterRefusal, PerimeterService, type ReplyLike } from './basic-gate';
import { writeTenantAudit } from './tenant-audit';
import { lockTotp } from './totp';
import { identifier, parseInput } from './validation';

// Batch2-A seg2 W3: SAML 2.0 SSO, service-provider side.
//
// Frozen scope: one IdP per tenant, SP-initiated only, existing users only
// (no JIT provisioning, no fuzzy merge), no LDAP, no multiple IdPs, no SLO.
// All SAML protocol work -- AuthnRequest generation, safe XML parsing,
// XML signature verification, Issuer / Audience / InResponseTo / time
// checks -- is done by @node-saml/node-saml. This module only supplies
// configuration, the server-side request/RelayState store the library
// consults (bound to the initiating browser by a cookie), two checks the library (v5) merely logs (Response
// Destination, bearer SubjectConfirmation Recipient), and the mapping of
// the verified NameID to an existing member. See docs/saml.md.

export const NAME_ID_FORMATS = {
  emailAddress: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
  persistent: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent',
  unspecified: 'urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified',
} as const;
type NameIdFormat = keyof typeof NAME_ID_FORMATS;

// Clock skew: the library convention (node-saml acceptedClockSkewMs
// default) is 0 ms -- NotBefore / NotOnOrAfter are applied exactly.
export const SAML_CLOCK_SKEW_MS = 0;
const REQUEST_TTL_MS = 10 * 60_000;
const HANDOFF_TTL_MS = 5 * 60_000;
const MAX_HANDOFF_FACTOR_FAILURES = 5;
const BEARER = 'urn:oasis:names:tc:SAML:2.0:cm:bearer';

// Login CSRF defence: the RelayState is bound not only to the server-side
// request row but also to the browser that started the login. /login sets a
// random nonce in this cookie and stores sha256(nonce) with the request;
// ACS requires the cookie and a matching hash, so a SAMLResponse +
// RelayState pair harvested by one IdP account cannot be replayed through a
// victim's browser. SameSite=None is required: ACS is the IdP's cross-site
// form POST, and Lax/Strict cookies would not be sent with it.
export const SAML_BINDING_COOKIE = '__Host-suzubase_saml_binding';
const bindingCookie = (value: string, maxAgeSeconds: number) =>
  `${SAML_BINDING_COOKIE}=${value}; Max-Age=${maxAgeSeconds}; Path=/; HttpOnly; Secure; SameSite=None`;

function cookieValue(request: RequestLike, name: string): string | undefined {
  const raw = request.headers.cookie;
  for (const header of Array.isArray(raw) ? raw : raw ? [raw] : []) {
    for (const part of header.split(';')) {
      const index = part.indexOf('=');
      if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
    }
  }
  return undefined;
}

function sameDigest(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

const limiter = new WindowLimiter();
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const systemContext = (tenantId: string): TenantContext => ({ tenantId, userId: SYSTEM_PRINCIPAL_ID });

function sameUrl(received: string, expected: string): boolean {
  try { return new URL(received).href === new URL(expected).href; } catch { return false; }
}

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
/** Absolute https URL (plain http only for loopback development hosts). */
export function acceptableUrl(raw: string): URL | null {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.username || url.password) return null;
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && loopbackHosts.has(url.hostname)) return url;
  return null;
}

/** Public origin the SP lives at (tenant setting, else platform setting). Never the request Host. */
export function publicBase(config: Pick<SamlConfigRow, 'publicBaseUrl'> | undefined): string | undefined {
  const raw = config?.publicBaseUrl ?? process.env.SUZUBASE_PUBLIC_BASE_URL;
  if (!raw) return undefined;
  const url = acceptableUrl(raw);
  if (!url || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) return undefined;
  return url.origin;
}

// The SPA reaches the API under <origin>/api (apps/web/src/api.ts), so
// that is the SP's public endpoint root.
export function spEndpoints(tenantId: string, base: string) {
  const root = `${base}/api/auth/saml/${tenantId}`;
  return {
    entityId: `${root}/metadata`, acsUrl: `${root}/acs`, loginUrl: `${root}/login`,
    metadataUrl: `${root}/metadata`, logoutUrl: `${root}/logout`, webBase: base,
  };
}
type Endpoints = ReturnType<typeof spEndpoints>;
type CertificateRow = typeof tenantSamlIdpCertificates.$inferSelect;

/** A slot verifies signatures only while activated, inside its validity window and not revoked. */
export function certificateUsable(row: CertificateRow, now = Date.now()): boolean {
  return row.revokedAt === null && Date.parse(row.activatedAt) <= now
    && Date.parse(row.notBefore) <= now && now < Date.parse(row.notAfter);
}

interface Setup { config: SamlConfigRow; endpoints: Endpoints; certificates: string[] }

async function loadSetup(tx: TenantTransaction, tenantId: string): Promise<{ config?: SamlConfigRow; setup?: Setup }> {
  const config = await samlConfigFor(tx, tenantId);
  if (!config) return {};
  const base = publicBase(config);
  if (!config.enabled || !config.idpEntityId || !config.idpSsoUrl || !base) return { config };
  const rows = await tx.select().from(tenantSamlIdpCertificates).where(eq(tenantSamlIdpCertificates.tenantId, tenantId));
  const certificates = rows.filter((row) => certificateUsable(row)).map((row) => row.certificatePem);
  if (!certificates.length) return { config };
  return { config, setup: { config, endpoints: spEndpoints(tenantId, base), certificates } };
}

function samlFor(setup: Setup, cacheProvider: CacheProvider) {
  return new SAML({
    issuer: setup.endpoints.entityId,
    audience: setup.endpoints.entityId,
    callbackUrl: setup.endpoints.acsUrl,
    entryPoint: setup.config.idpSsoUrl!,
    idpIssuer: setup.config.idpEntityId!,
    idpCert: setup.certificates,
    identifierFormat: NAME_ID_FORMATS[setup.config.nameIdFormat],
    wantAssertionsSigned: true,
    wantAuthnResponseSigned: false,
    validateInResponseTo: ValidateInResponseTo.always,
    requestIdExpirationPeriodMs: REQUEST_TTL_MS,
    acceptedClockSkewMs: SAML_CLOCK_SKEW_MS,
    disableRequestedAuthnContext: true,
    cacheProvider,
  });
}

function classify(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/issuer/i.test(message)) return 'issuer';
  if (/audience/i.test(message)) return 'audience';
  if (/InResponseTo/i.test(message)) return 'in_response_to';
  if (/expired|not yet valid|subject confirmation|too old/i.test(message)) return 'assertion_time';
  if (/signature/i.test(message)) return 'signature';
  return 'invalid_response';
}

type XmlJs = { $?: Record<string, string>; [key: string]: unknown };
/** Recipient is read from the library's verified assertion (profile.getAssertion()). */
function bearerRecipientMatches(profile: Profile, acsUrl: string): boolean {
  const assertion = (profile.getAssertion?.() as { Assertion?: XmlJs } | undefined)?.Assertion;
  const subject = (assertion?.Subject as XmlJs[] | undefined)?.[0];
  const confirmations = (subject?.SubjectConfirmation as XmlJs[] | undefined) ?? [];
  return confirmations.some((confirmation) => confirmation.$?.Method === BEARER
    && ((confirmation.SubjectConfirmationData as XmlJs[] | undefined) ?? [])
      .some((data) => typeof data.$?.Recipient === 'string' && sameUrl(data.$.Recipient, acsUrl)));
}

function nameIdFormatMatches(configured: NameIdFormat, received: string | undefined): boolean {
  if (configured === 'unspecified') return !received || received === NAME_ID_FORMATS.unspecified;
  return received === NAME_ID_FORMATS[configured];
}

const acsInput = z.object({ SAMLResponse: z.string().min(1).max(1_000_000), RelayState: z.string().min(1).max(200) });
const exchangeInput = z.strictObject({
  tenantId: identifier,
  code: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  factor: z.string().trim().regex(/^(?:[0-9]{6}|[a-f0-9]{32})$/i).optional(),
});

type ReplyChain = { header: (name: string, value: string) => ReplyChain; send: (body?: unknown) => void };
type Reply = { header: (name: string, value: string) => ReplyChain; status: (code: number) => ReplyChain };
type RequestLike = { ip?: string; headers: Record<string, string | string[] | undefined> };

function redirect(reply: Reply, location: string, status = 303) {
  reply.status(status).header('Location', location).header('Cache-Control', 'no-store').send();
}
function tooMany() { return new HttpException('Too many requests', 429); }

type AcsOutcome = { ok: true; location: string } | { ok: false; webBase?: string };

@ApiTags('saml')
@Controller('auth/saml')
export class SamlController {
  constructor(
    private readonly sessions: JwtService,
    private readonly ipPolicy: IpPolicyService,
    private readonly secureAccess: SecureAccessService,
    private readonly perimeter: PerimeterService,
  ) {}

  @Get(':tenantId/metadata')
  @Header('Content-Type', 'application/samlmetadata+xml; charset=utf-8')
  async metadata(@Param('tenantId') raw: string) {
    const tenantId = parseInput(identifier, raw);
    const config = await withTenantTransaction(systemContext(tenantId), (tx) => samlConfigFor(tx, tenantId));
    const base = publicBase(config);
    if (!config || !base) throw new NotFoundException('SAML is not configured for this tenant');
    const endpoints = spEndpoints(tenantId, base);
    return generateServiceProviderMetadata({
      issuer: endpoints.entityId, callbackUrl: endpoints.acsUrl,
      identifierFormat: NAME_ID_FORMATS[config.nameIdFormat], wantAssertionsSigned: true,
    });
  }

  /** SP-initiated start: AuthnRequest (HTTP-Redirect) + server-bound RelayState. */
  @Get(':tenantId/login')
  async login(@Param('tenantId') raw: string, @Req() request: RequestLike, @Res() reply: Reply) {
    const tenantId = parseInput(identifier, raw);
    if (limiter.exceeded('saml-login:' + clientIp(request), 60)) throw tooMany();
    // Batch2-A X-S1: SAML sign-in is a human path -- never on the machine
    // ingress, and gated by the tenant's Secure Access admission (the
    // principal is not known yet: trusted IP or any valid device
    // certificate of this tenant; the principal match follows at exchange
    // and on every session request). Batch2-A X-S2: then the BASIC
    // perimeter gate (outside the trusted CIDRs: 401 + Basic challenge);
    // an X-S1 refusal stays a 403 and is never turned into a challenge.
    refuseSessionOnMachineHost(request);
    await this.perimeter.enforce(tenantId, request, null, reply);
    const location = await withTenantTransaction(systemContext(tenantId), async (tx) => {
      const { setup } = await loadSetup(tx, tenantId);
      if (!setup) return undefined;
      await tx.delete(samlAuthnRequests).where(and(eq(samlAuthnRequests.tenantId, tenantId),
        lt(samlAuthnRequests.expiresAt, new Date(Date.now() - 86_400_000).toISOString())));
      const relayState = randomBytes(32).toString('base64url');
      const binding = randomBytes(32).toString('base64url');
      const provider: CacheProvider = {
        async saveAsync(key, value) {
          await tx.insert(samlAuthnRequests).values({
            tenantId, requestId: key, relayStateHash: sha256(relayState), browserBindingHash: sha256(binding),
            expiresAt: new Date(Date.now() + REQUEST_TTL_MS).toISOString(),
          });
          return { value, createdAt: Date.now() };
        },
        getAsync: async () => null,
        removeAsync: async () => null,
      };
      return { url: await samlFor(setup, provider).getAuthorizeUrlAsync(relayState, {}), binding };
    });
    if (!location) throw new NotFoundException('SAML sign-in is not available for this tenant');
    reply.header('Set-Cookie', bindingCookie(location.binding, REQUEST_TTL_MS / 1000));
    redirect(reply, location.url, 302);
  }

  /** Assertion consumer service (HTTP-POST binding). Never returns a session. */
  @Post(':tenantId/acs')
  @HttpCode(200)
  async acs(@Param('tenantId') raw: string, @Body() body: unknown, @Req() request: RequestLike, @Res() reply: Reply) {
    const tenantId = parseInput(identifier, raw);
    const ip = clientIp(request);
    if (limiter.exceeded('saml-acs:' + ip, 60)) throw tooMany();
    refuseSessionOnMachineHost(request);
    await this.perimeter.enforce(tenantId, request, null, reply);
    const binding = cookieValue(request, SAML_BINDING_COOKIE);
    const outcome = await withTenantTransaction(systemContext(tenantId), (tx) => this.consume(tx, tenantId, body, ip, binding));
    // The binding nonce is single-use: cleared whatever the outcome.
    reply.header('Set-Cookie', bindingCookie('', 0));
    if (outcome.ok) return redirect(reply, outcome.location);
    if (outcome.webBase) return redirect(reply, `${outcome.webBase}/#saml-error=sign_in_failed`);
    reply.status(400).send({ statusCode: 400, message: 'SAML sign-in failed' });
  }

  private async consume(
    tx: TenantTransaction, tenantId: string, body: unknown, ip: string, binding: string | undefined,
  ): Promise<AcsOutcome> {
    const { config, setup } = await loadSetup(tx, tenantId);
    if (!config) return { ok: false };
    const webBase = setup?.endpoints.webBase ?? publicBase(config);
    const fail = async (reason: string, extra: Record<string, unknown> = {}, actor = systemContext(tenantId)): Promise<AcsOutcome> => {
      await writeTenantAudit(tx, actor, 'auth.saml.login_failed', 'tenant', tenantId, { reason, ip, ...extra });
      return { ok: false, webBase };
    };
    if (!setup) return fail('not_configured');
    const parsed = acsInput.safeParse(body);
    if (!parsed.success) return fail('malformed_request');
    const { SAMLResponse, RelayState } = parsed.data;

    // RelayState is bound server-side to exactly one outstanding request;
    // that request is consumed by this attempt whatever its outcome.
    const [pending] = await tx.select().from(samlAuthnRequests).where(and(
      eq(samlAuthnRequests.tenantId, tenantId), eq(samlAuthnRequests.relayStateHash, sha256(RelayState)),
    )).for('update');
    if (!pending) return fail('relay_state');
    if (pending.consumedAt) return fail('replayed_request');
    const consumed = await tx.update(samlAuthnRequests).set({ consumedAt: new Date().toISOString() }).where(and(
      eq(samlAuthnRequests.tenantId, tenantId), eq(samlAuthnRequests.requestId, pending.requestId),
      isNull(samlAuthnRequests.consumedAt),
    )).returning({ requestId: samlAuthnRequests.requestId });
    if (consumed.length !== 1) return fail('replayed_request');
    // Login CSRF: the response must arrive in the browser that started the
    // login (cookie nonce hash stored with the request). The request is
    // already consumed, so a mismatching attempt also burns the pair.
    if (!binding || !sameDigest(sha256(binding), pending.browserBindingHash)) return fail('browser_binding');
    if (Date.parse(pending.expiresAt) <= Date.now()) return fail('request_expired');

    const xml = Buffer.from(SAMLResponse, 'base64').toString('utf8');
    // Defence in depth ahead of the library parser: SAML messages never
    // need a DTD, so any DOCTYPE / ENTITY declaration is refused outright.
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) return fail('malicious_xml');
    let destination: string | null;
    try {
      const dom = await parseDomFromString(xml);
      destination = xpath.selectAttributes(dom, '/*/@Destination')[0]?.nodeValue ?? null;
    } catch {
      return fail('malformed_xml');
    }
    if (!destination || !sameUrl(destination, setup.endpoints.acsUrl)) return fail('destination');

    // The library's InResponseTo check consults this provider: only the
    // request bound to the presented RelayState is known, and it has
    // already been consumed atomically above (one response per request).
    // The library reads the value back as the request's issue instant.
    const requestValue = new Date(pending.createdAt).toISOString();
    const provider: CacheProvider = {
      saveAsync: async () => null,
      getAsync: async (key) => key === pending.requestId ? requestValue : null,
      removeAsync: async (key) => key === pending.requestId ? requestValue : null,
      consumeAsync: async (key) => key === pending.requestId ? requestValue : null,
    };
    let profile: Profile | null;
    try {
      ({ profile } = await samlFor(setup, provider).validatePostResponseAsync({ SAMLResponse }));
    } catch (error) {
      // The library message names the mismatching values (e.g. received
      // Issuer / Audience), which is what an administrator needs to fix
      // the IdP configuration; it never contains key material.
      return fail(classify(error), { error: (error instanceof Error ? error.message : String(error)).slice(0, 300) });
    }
    if (!profile) return fail('no_assertion');
    if (!bearerRecipientMatches(profile, setup.endpoints.acsUrl)) return fail('recipient');
    const nameId = typeof profile.nameID === 'string' ? profile.nameID : '';
    if (!nameId || nameId.length > 1024) return fail('name_id');
    if (!nameIdFormatMatches(setup.config.nameIdFormat, profile.nameIDFormat || undefined)) {
      return fail('name_id_format', { nameIdFormat: profile.nameIDFormat ?? null });
    }

    // Existing users only: exact login-name (email) match, or the
    // administrator-registered persistent binding. No match = failure.
    let userId: string | undefined;
    if (setup.config.nameIdFormat === 'persistent') {
      const [link] = await tx.select({ userId: samlIdentityLinks.userId }).from(samlIdentityLinks).where(and(
        eq(samlIdentityLinks.tenantId, tenantId), eq(samlIdentityLinks.idpEntityId, setup.config.idpEntityId!),
        eq(samlIdentityLinks.nameId, nameId),
      ));
      userId = link?.userId;
    } else {
      const [user] = await tx.select({ id: users.id }).from(users).where(and(
        eq(users.tenantId, tenantId), eq(users.email, nameId.toLowerCase()), eq(users.principalType, 'human'),
      ));
      userId = user?.id;
    }
    const nameIdDigest = sha256(nameId).slice(0, 16);
    if (!userId) return fail('no_matching_user', { nameIdDigest });
    const [member] = await tx.select().from(tenantMembers).where(and(
      eq(tenantMembers.tenantId, tenantId), eq(tenantMembers.userId, userId),
    ));
    const actor = { tenantId, userId };
    if (!member || member.disabledAt || member.memberKind !== 'member') {
      return fail('member_unavailable', { nameIdDigest }, member ? actor : undefined);
    }
    const code = randomBytes(32).toString('base64url');
    await tx.delete(samlLoginHandoffs).where(and(eq(samlLoginHandoffs.tenantId, tenantId),
      lt(samlLoginHandoffs.expiresAt, new Date(Date.now() - 86_400_000).toISOString())));
    await tx.insert(samlLoginHandoffs).values({
      tenantId, codeHash: sha256(code), userId, sessionVersion: member.sessionVersion,
      expiresAt: new Date(Date.now() + HANDOFF_TTL_MS).toISOString(),
    });
    await writeTenantAudit(tx, actor, 'auth.saml.assertion_accepted', 'user', userId,
      { ip, nameIdFormat: setup.config.nameIdFormat });
    return { ok: true, location: `${setup.endpoints.webBase}/#saml-handoff=${tenantId}.${code}` };
  }

  /**
   * One-time handoff -> session. TOTP-protected administrators (admin with
   * TOTP enabled, the same class the password login challenges) must pass
   * the local TOTP step here before any session is signed; the answer
   * shapes are the password login's ({ secondFactorRequired } /
   * restricted / full).
   */
  @Post('exchange')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async exchange(@Body() body: unknown, @Req() request: RequestLike, @Res({ passthrough: true }) reply: ReplyLike) {
    const { tenantId, code, factor } = parseInput(exchangeInput, body);
    const ip = clientIp(request);
    refuseSessionOnMachineHost(request);
    // Batch2-A X-S2: the BASIC perimeter gate before the handoff code is
    // looked at (the code stays unconsumed on refusal). An X-S1 refusal is
    // left to the principal-level X-S1 step below (its 403 + audit).
    const perimeter = await this.perimeter.check(tenantId, request, null);
    if (!perimeter.ok && perimeter.kind === 'basic') throw perimeterRefusal(perimeter, reply);
    const outcome = await withTenantTransaction(systemContext(tenantId), async (tx) => {
      const [handoff] = await tx.select().from(samlLoginHandoffs).where(and(
        eq(samlLoginHandoffs.tenantId, tenantId), eq(samlLoginHandoffs.codeHash, sha256(code)),
      )).for('update');
      if (!handoff || handoff.consumedAt || Date.parse(handoff.expiresAt) <= Date.now()) return { kind: 'invalid' as const };
      const scope = and(eq(samlLoginHandoffs.tenantId, tenantId), eq(samlLoginHandoffs.id, handoff.id));
      const consume = () => tx.update(samlLoginHandoffs).set({ consumedAt: new Date().toISOString() }).where(scope);
      const identity = { tenantId, userId: handoff.userId };
      const [member] = await tx.select().from(tenantMembers).where(and(
        eq(tenantMembers.tenantId, tenantId), eq(tenantMembers.userId, handoff.userId),
      )).for('update');
      if (!member || member.disabledAt || member.memberKind !== 'member' || member.sessionVersion !== handoff.sessionVersion) {
        await consume();
        return { kind: 'invalid' as const };
      }
      if (member.isAdmin) {
        const totp = await lockTotp(tx, identity);
        if (totp?.enabled) {
          if (!factor) return { kind: 'challenge' as const };
          if (!await totp.verify(factor)) {
            const failures = handoff.factorFailures + 1;
            await tx.update(samlLoginHandoffs).set({
              factorFailures: failures,
              ...(failures >= MAX_HANDOFF_FACTOR_FAILURES && { consumedAt: new Date().toISOString() }),
            }).where(scope);
            await writeTenantAudit(tx, identity, 'auth.saml.factor_failed', 'user', identity.userId, { ip });
            return { kind: 'invalid' as const };
          }
        }
      }
      await consume();
      return { kind: 'ok' as const, identity, sessionVersion: member.sessionVersion };
    });
    if (outcome.kind === 'challenge') return { secondFactorRequired: true as const };
    if (outcome.kind === 'invalid') throw new UnauthorizedException('Invalid or expired sign-in');
    const { identity, sessionVersion } = outcome;
    // R7 sub-gate A applies to SAML sign-in exactly as to password login.
    if (!await this.ipPolicy.decide(tenantId, ip)) {
      await withTenantTransaction(identity, async (tx) => {
        await tx.insert(tenantAuditEvents).values({
          tenantId, actorId: identity.userId, action: 'auth.ip_restricted',
          targetType: 'tenant', targetId: tenantId, detail: { ip, reason: 'ip_restricted', method: 'saml' },
        });
      }).catch(() => undefined);
      throw new UnauthorizedException('Invalid or expired sign-in');
    }
    // Batch2-A X-S1: the session is signed only if this browser is admitted
    // for THIS principal (trusted IP or the user's own device certificate).
    const admission = await this.secureAccess.admit(tenantId, request, identity.userId);
    if (!admission.allowed) {
      await withTenantTransaction(identity, (tx) => writeTenantAudit(tx, identity, 'auth.secure_access_denied', 'user',
        identity.userId, { ip, method: 'saml', code: admission.code, reason: admission.reason })).catch(() => undefined);
      throw secureAccessRefusal(admission);
    }
    const state = await withTenantTransaction(identity, async (tx) => {
      const [user] = await tx.select({ email: users.email }).from(users)
        .where(and(eq(users.tenantId, tenantId), eq(users.id, identity.userId)));
      const userAgent = request.headers['user-agent'];
      await tx.insert(loginEvents).values({
        tenantId, userId: identity.userId, loginName: user?.email ?? '', success: true, ip,
        userAgent: typeof userAgent === 'string' ? userAgent.slice(0, 500) : null,
      });
      const current = await passwordState(tx, identity);
      await writeTenantAudit(tx, identity, 'auth.saml.login', 'user', identity.userId,
        { ip, ...(current.restricted && { passwordChangeRequired: current.reason }) });
      return current;
    });
    const claims = { tenantId, sessionVersion, amr: 'saml' as const };
    if (state.restricted) {
      return {
        accessToken: await this.sessions.signAsync({ ...claims, restricted: 'password' }, { subject: identity.userId }),
        expiresIn: 3600, passwordChangeRequired: true as const, reason: state.reason,
      };
    }
    return { accessToken: await this.sessions.signAsync(claims, { subject: identity.userId }), expiresIn: 3600 };
  }

  /**
   * Local sign-out only (the SPA discards its session) followed by a
   * controlled redirect to the tenant's configured post-logout URL. The
   * target never comes from the request. This is NOT SAML Single Logout.
   */
  @Get(':tenantId/logout')
  async logout(@Param('tenantId') raw: string, @Res() reply: Reply) {
    const tenantId = parseInput(identifier, raw);
    const config = await withTenantTransaction(systemContext(tenantId), (tx) => samlConfigFor(tx, tenantId));
    const base = publicBase(config);
    const target = config?.postLogoutRedirectUrl ?? (base ? `${base}/` : undefined);
    if (!target) throw new NotFoundException('No post-logout destination is configured');
    redirect(reply, target);
  }
}

// ---------------------------------------------------------------------------
// Tenant administration
// ---------------------------------------------------------------------------

const urlField = z.string().trim().max(2000).nullable();
const configInput = z.strictObject({
  enabled: z.boolean(),
  idpEntityId: z.string().trim().min(1).max(1024).nullable(),
  idpSsoUrl: urlField,
  nameIdFormat: z.enum(['emailAddress', 'persistent', 'unspecified']),
  enforceSamlOnly: z.boolean(),
  publicBaseUrl: urlField,
  postLogoutRedirectUrl: urlField,
  breakGlassAllowedCidrs: z.array(z.string().max(64)).max(100),
  securityContactUserId: identifier.nullable(),
  expectedVersion: z.number().int().min(0),
});
const slotInput = z.enum(['current', 'next']);
const certificateInput = z.strictObject({
  slot: slotInput, certificatePem: z.string().min(1).max(20_000), activateAt: z.iso.datetime({ offset: true }).optional(),
});
const revokeInput = z.strictObject({ slot: slotInput });
const linkInput = z.strictObject({ userId: identifier, nameId: z.string().min(1).max(1024) });
const breakGlassInput = z.strictObject({ breakGlass: z.boolean() });

const certificateView = z.object({
  slot: slotInput, fingerprintSha256: z.string(), notBefore: z.string(), notAfter: z.string(),
  activatedAt: z.string(), revokedAt: z.string().nullable(), usable: z.boolean(),
});
const configView = z.object({
  enabled: z.boolean(), idpEntityId: z.string().nullable(), idpSsoUrl: z.string().nullable(),
  nameIdFormat: z.enum(['emailAddress', 'persistent', 'unspecified']), enforceSamlOnly: z.boolean(),
  publicBaseUrl: z.string().nullable(), postLogoutRedirectUrl: z.string().nullable(),
  breakGlassAllowedCidrs: z.array(z.string()), securityContactUserId: z.string().nullable(), version: z.number(),
  clockSkewMs: z.number(),
  serviceProvider: z.object({ entityId: z.string(), acsUrl: z.string(), loginUrl: z.string(), metadataUrl: z.string() }).nullable(),
  certificates: z.array(certificateView),
  breakGlassUserIds: z.array(z.string()),
});
const linkView = z.object({ userId: z.string(), nameId: z.string(), createdAt: z.string() });
export const samlHttp = {
  configInput, certificateInput, revokeInput, linkInput, breakGlassInput, exchangeInput, acsInput,
  configView, linksReply: z.object({ links: z.array(linkView) }),
  exchangeReply: z.union([
    z.object({ secondFactorRequired: z.literal(true) }),
    z.object({ accessToken: z.string(), expiresIn: z.number(), passwordChangeRequired: z.literal(true).optional(),
      reason: z.enum(['must_change', 'expired']).optional() }),
  ]),
  location: z.object({ location: z.string() }),
};

function badRequest(field: string, message: string): never {
  throw new BadRequestException({ field, message });
}

@Injectable()
export class SamlAdminService {
  private run<T>(context: TenantContext, operation: (tx: TenantTransaction) => Promise<T>) {
    if ((context as TenantContext & { tokenId?: string }).tokenId) throw new ForbiddenException('无权限');
    return withTenantTransaction(context, async (tx) => {
      // Serialize with the rest of tenant administration (tenant row lock).
      const [settings] = await tx.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, context.tenantId)).for('update');
      const [member] = await tx.select().from(tenantMembers).where(and(
        eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
      ));
      if (!settings || !member?.isAdmin || member.disabledAt || member.memberKind !== 'member') throw new ForbiddenException('无权限');
      return operation(tx);
    });
  }

  private async view(tx: TenantTransaction, tenantId: string) {
    const config = await samlConfigFor(tx, tenantId);
    const rows = await tx.select().from(tenantSamlIdpCertificates).where(eq(tenantSamlIdpCertificates.tenantId, tenantId));
    const breakGlass = await tx.select({ userId: tenantMembers.userId }).from(tenantMembers)
      .where(and(eq(tenantMembers.tenantId, tenantId), eq(tenantMembers.breakGlass, true)));
    const base = publicBase(config);
    const endpoints = base ? spEndpoints(tenantId, base) : undefined;
    return {
      enabled: config?.enabled ?? false, idpEntityId: config?.idpEntityId ?? null, idpSsoUrl: config?.idpSsoUrl ?? null,
      nameIdFormat: config?.nameIdFormat ?? 'emailAddress', enforceSamlOnly: config?.enforceSamlOnly ?? false,
      publicBaseUrl: config?.publicBaseUrl ?? null, postLogoutRedirectUrl: config?.postLogoutRedirectUrl ?? null,
      breakGlassAllowedCidrs: config?.breakGlassAllowedCidrs ?? [], securityContactUserId: config?.securityContactUserId ?? null,
      version: config?.version ?? 0, clockSkewMs: SAML_CLOCK_SKEW_MS,
      serviceProvider: endpoints ? {
        entityId: endpoints.entityId, acsUrl: endpoints.acsUrl, loginUrl: endpoints.loginUrl, metadataUrl: endpoints.metadataUrl,
      } : null,
      certificates: rows.sort((a, b) => a.slot.localeCompare(b.slot)).map((row) => ({
        slot: row.slot, fingerprintSha256: row.fingerprintSha256, notBefore: row.notBefore, notAfter: row.notAfter,
        activatedAt: row.activatedAt, revokedAt: row.revokedAt, usable: certificateUsable(row),
      })),
      breakGlassUserIds: breakGlass.map((row) => row.userId).sort(),
    };
  }

  get(context: TenantContext) {
    return this.run(context, (tx) => this.view(tx, context.tenantId));
  }

  update(context: TenantContext, input: z.infer<typeof configInput>) {
    return this.run(context, async (tx) => {
      const current = await samlConfigFor(tx, context.tenantId);
      if ((current?.version ?? 0) !== input.expectedVersion) {
        throw new ConflictException({ code: 'saml_config_version_conflict', version: current?.version ?? 0,
          message: 'SAML settings were changed by another administrator' });
      }
      for (const field of ['idpSsoUrl', 'postLogoutRedirectUrl'] as const) {
        if (input[field] && !acceptableUrl(input[field]!)) badRequest(field, 'An absolute https URL is required');
      }
      if (input.publicBaseUrl && !publicBase({ publicBaseUrl: input.publicBaseUrl })) {
        badRequest('publicBaseUrl', 'An https origin (scheme and host only) is required');
      }
      const cidrs: string[] = [];
      for (const raw of input.breakGlassAllowedCidrs) {
        const parsed = normalizeCidr(raw.trim());
        if (!parsed) badRequest('breakGlassAllowedCidrs', `Invalid CIDR: ${raw}`);
        if (!cidrs.includes(parsed.cidr)) cidrs.push(parsed.cidr);
      }
      if (input.enabled) {
        if (!input.idpEntityId) badRequest('idpEntityId', 'The IdP entity ID is required');
        if (!input.idpSsoUrl) badRequest('idpSsoUrl', 'The IdP SSO URL is required');
        if (!publicBase({ publicBaseUrl: input.publicBaseUrl })) {
          badRequest('publicBaseUrl', 'No public base URL is configured for the service provider');
        }
      }
      if (input.enforceSamlOnly) {
        if (!input.enabled) badRequest('enforceSamlOnly', 'SAML must be enabled before it can be enforced');
        const rows = await tx.select().from(tenantSamlIdpCertificates)
          .where(eq(tenantSamlIdpCertificates.tenantId, context.tenantId));
        if (!rows.some((row) => certificateUsable(row))) {
          badRequest('enforceSamlOnly', 'A usable IdP certificate is required before SAML can be enforced');
        }
      }
      if (input.securityContactUserId) {
        const [contact] = await tx.select().from(tenantMembers).where(and(
          eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, input.securityContactUserId),
        ));
        if (!contact?.isAdmin || contact.disabledAt || contact.memberKind !== 'member') {
          badRequest('securityContactUserId', 'The security contact must be an enabled tenant administrator');
        }
      }
      const values = {
        enabled: input.enabled, idpEntityId: input.idpEntityId, idpSsoUrl: input.idpSsoUrl,
        nameIdFormat: input.nameIdFormat, enforceSamlOnly: input.enforceSamlOnly,
        publicBaseUrl: input.publicBaseUrl ? publicBase({ publicBaseUrl: input.publicBaseUrl })! : null,
        postLogoutRedirectUrl: input.postLogoutRedirectUrl || null, breakGlassAllowedCidrs: cidrs,
        securityContactUserId: input.securityContactUserId, version: (current?.version ?? 0) + 1,
        updatedBy: context.userId, updatedAt: new Date().toISOString(),
      };
      if (current) {
        await tx.update(tenantSamlConfigs).set(values).where(eq(tenantSamlConfigs.tenantId, context.tenantId));
      } else {
        await tx.insert(tenantSamlConfigs).values({ tenantId: context.tenantId, ...values });
      }
      await writeTenantAudit(tx, context, 'tenant.saml.config_updated', 'tenant', context.tenantId, {
        before: current ? { enabled: current.enabled, enforceSamlOnly: current.enforceSamlOnly, nameIdFormat: current.nameIdFormat,
          idpEntityId: current.idpEntityId, breakGlassAllowedCidrs: current.breakGlassAllowedCidrs } : null,
        after: { enabled: values.enabled, enforceSamlOnly: values.enforceSamlOnly, nameIdFormat: values.nameIdFormat,
          idpEntityId: values.idpEntityId, breakGlassAllowedCidrs: cidrs },
      });
      return this.view(tx, context.tenantId);
    });
  }

  putCertificate(context: TenantContext, input: z.infer<typeof certificateInput>) {
    return this.run(context, async (tx) => {
      // Public certificate only; anything carrying key material is refused.
      if (/PRIVATE KEY/.test(input.certificatePem)) badRequest('certificatePem', 'Only the public certificate may be registered');
      let certificate: X509Certificate;
      try { certificate = new X509Certificate(input.certificatePem); } catch {
        badRequest('certificatePem', 'Not a valid X.509 certificate (PEM)');
      }
      const notBefore = new Date(certificate.validFrom).toISOString();
      const notAfter = new Date(certificate.validTo).toISOString();
      if (Date.parse(notAfter) <= Date.now()) badRequest('certificatePem', 'The certificate has expired');
      const values = {
        certificatePem: certificate.toString(), fingerprintSha256: certificate.fingerprint256.toUpperCase(),
        notBefore, notAfter, activatedAt: input.activateAt ? new Date(input.activateAt).toISOString() : new Date().toISOString(),
        revokedAt: null, createdBy: context.userId, createdAt: new Date().toISOString(),
      };
      await tx.insert(tenantSamlIdpCertificates).values({ tenantId: context.tenantId, slot: input.slot, ...values })
        .onConflictDoUpdate({ target: [tenantSamlIdpCertificates.tenantId, tenantSamlIdpCertificates.slot], set: values });
      await writeTenantAudit(tx, context, 'tenant.saml.certificate_registered', 'saml_certificate', undefined, {
        slot: input.slot, fingerprintSha256: values.fingerprintSha256, notBefore, notAfter, activatedAt: values.activatedAt,
      });
      return this.view(tx, context.tenantId);
    });
  }

  revokeCertificate(context: TenantContext, slot: 'current' | 'next') {
    return this.run(context, async (tx) => {
      const scope = and(eq(tenantSamlIdpCertificates.tenantId, context.tenantId), eq(tenantSamlIdpCertificates.slot, slot));
      const [row] = await tx.select().from(tenantSamlIdpCertificates).where(scope);
      if (!row) throw new NotFoundException('No certificate in this slot');
      if (!row.revokedAt) {
        await tx.update(tenantSamlIdpCertificates).set({ revokedAt: new Date().toISOString() }).where(scope);
        await writeTenantAudit(tx, context, 'tenant.saml.certificate_revoked', 'saml_certificate', undefined,
          { slot, fingerprintSha256: row.fingerprintSha256 });
      }
      return this.view(tx, context.tenantId);
    });
  }

  links(context: TenantContext) {
    return this.run(context, async (tx) => {
      const config = await samlConfigFor(tx, context.tenantId);
      if (!config?.idpEntityId) return { links: [] };
      const rows = await tx.select({ userId: samlIdentityLinks.userId, nameId: samlIdentityLinks.nameId, createdAt: samlIdentityLinks.createdAt })
        .from(samlIdentityLinks).where(and(eq(samlIdentityLinks.tenantId, context.tenantId),
          eq(samlIdentityLinks.idpEntityId, config.idpEntityId)));
      return { links: rows };
    });
  }

  link(context: TenantContext, input: z.infer<typeof linkInput>) {
    return this.run(context, async (tx) => {
      const config = await samlConfigFor(tx, context.tenantId);
      if (!config?.idpEntityId) badRequest('nameId', 'Configure the IdP entity ID first');
      const [member] = await tx.select().from(tenantMembers).where(and(
        eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, input.userId),
      ));
      if (!member || member.memberKind !== 'member') badRequest('userId', 'Not a tenant member');
      const [taken] = await tx.select().from(samlIdentityLinks).where(and(eq(samlIdentityLinks.tenantId, context.tenantId),
        eq(samlIdentityLinks.idpEntityId, config.idpEntityId), eq(samlIdentityLinks.nameId, input.nameId)));
      if (taken && taken.userId !== input.userId) {
        throw new ConflictException({ code: 'saml_name_id_bound', message: 'This NameID is bound to another user' });
      }
      await tx.delete(samlIdentityLinks).where(and(eq(samlIdentityLinks.tenantId, context.tenantId),
        eq(samlIdentityLinks.idpEntityId, config.idpEntityId), eq(samlIdentityLinks.userId, input.userId)));
      await tx.insert(samlIdentityLinks).values({
        tenantId: context.tenantId, idpEntityId: config.idpEntityId, nameId: input.nameId, userId: input.userId, createdBy: context.userId,
      });
      await writeTenantAudit(tx, context, 'tenant.saml.identity_linked', 'user', input.userId, { nameIdDigest: sha256(input.nameId).slice(0, 16) });
      return { userId: input.userId, nameId: input.nameId };
    });
  }

  unlink(context: TenantContext, userId: string) {
    return this.run(context, async (tx) => {
      const removed = await tx.delete(samlIdentityLinks).where(and(eq(samlIdentityLinks.tenantId, context.tenantId),
        eq(samlIdentityLinks.userId, userId))).returning({ userId: samlIdentityLinks.userId });
      if (!removed.length) throw new NotFoundException('No SAML identity link for this user');
      await writeTenantAudit(tx, context, 'tenant.saml.identity_unlinked', 'user', userId, {});
      return { removed: true as const };
    });
  }

  setBreakGlass(context: TenantContext, userId: string, breakGlass: boolean) {
    return this.run(context, async (tx) => {
      const scope = and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, userId));
      const [member] = await tx.select().from(tenantMembers).where(scope);
      if (!member) throw new NotFoundException('Not a tenant member');
      if (breakGlass && (!member.isAdmin || member.memberKind !== 'member')) {
        badRequest('userId', 'Only a tenant administrator can be the break-glass account');
      }
      if (member.breakGlass !== breakGlass) {
        await tx.update(tenantMembers).set({ breakGlass }).where(scope);
        await writeTenantAudit(tx, context, 'tenant.saml.break_glass_updated', 'user', userId, { breakGlass });
      }
      return this.view(tx, context.tenantId);
    });
  }
}

@ApiTags('tenant administration')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('tenant/saml')
export class SamlAdminController {
  constructor(private readonly saml: SamlAdminService) {}

  @Get()
  get(@AuthenticatedTenant() context: TenantContext) { return this.saml.get(context); }

  @Put()
  update(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.saml.update(context, parseInput(configInput, body));
  }

  @Put('certificates')
  putCertificate(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.saml.putCertificate(context, parseInput(certificateInput, body));
  }

  @Post('certificates/revoke')
  @HttpCode(200)
  revokeCertificate(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.saml.revokeCertificate(context, parseInput(revokeInput, body).slot);
  }

  @Get('identity-links')
  links(@AuthenticatedTenant() context: TenantContext) { return this.saml.links(context); }

  @Put('identity-links')
  link(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.saml.link(context, parseInput(linkInput, body));
  }

  @Delete('identity-links/:userId')
  unlink(@AuthenticatedTenant() context: TenantContext, @Param('userId') userId: string) {
    return this.saml.unlink(context, parseInput(identifier, userId));
  }

  @Put('break-glass/:userId')
  setBreakGlass(@AuthenticatedTenant() context: TenantContext, @Param('userId') userId: string, @Body() body: unknown) {
    return this.saml.setBreakGlass(context, parseInput(identifier, userId), parseInput(breakGlassInput, body).breakGlass);
  }
}
