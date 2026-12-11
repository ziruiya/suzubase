import {
  All, ArgumentsHost, Body, Catch, Controller, Delete, ExceptionFilter, Get, HttpCode, HttpException, Injectable, Param, Patch,
  Post, Put, Query, Res, UseFilters, UseGuards,
} from '@nestjs/common';
import { ApiExcludeController, ApiTags } from '@nestjs/swagger';
import SCIMMY from 'scimmy';
import {
  and, eq, isNull, scimUsers, sql, tenantMembers, users, withTenantTransaction,
  type TenantContext, type TenantTransaction, type tenants,
} from '@suzubase/db';
import { AuthenticatedTenant, isScimToken, ScimEndpoint, SessionGuard, type ScimTokenContext } from './identity';
import { TenantAdminService, tenantHttp } from './tenant-admin';
import { parseInput, postgresErrorCode } from './validation';
import { writeTenantAudit } from './tenant-audit';

// =========================================================================
// B2-B segment 3 -- X-S6 SCIM 2.0 service provider (Users only).
//
// Protocol library: SCIMMY (npm "scimmy", MIT, zero dependencies; Atlas has
// no SAML/SCIM protocol library entry, U-24). SCIMMY owns the RFC 7643/7644
// mechanics: schema validation and coercion of User resources, filter
// expression parsing, PatchOp application, ListResponse pagination/sorting,
// discovery documents (/ServiceProviderConfig, /ResourceTypes, /Schemas) and
// the SCIM error message format. SuzuBase implements only what SCIMMY leaves
// to the service provider by design: the ingress / egress / degress handlers
// (storage) and the evaluation of the already-parsed filter against stored
// users (SCIMMY hands the parsed filter to egress; see evaluateFilter).
//
// One write channel (contract ②): every write goes through TenantAdminService
// (createUserTx / updateUserTx / changeCodeTx / changeEmailTx / disableTx /
// reactivateTx) inside its administration transaction. SCIM holds no identity
// data rule of its own besides the SCIM binding row (scim_users).
//
// Identity binding (frozen §9-3, closure ②): see docs/scim.md.
//   SCIM id         = the member's immutable internal user id (server-assigned)
//   externalId      = unique per (tenant, connector) -> the IdP object binding
//   userName        = the official Entra matching key (照合キー, required);
//                     stored as the member's login name (case-insensitive,
//                     tenant-unique) with the client spelling kept in
//                     scim_users.user_name
// =========================================================================

const { Config, Resources, Schemas, Types } = SCIMMY;
export const SCIM_BASE = '/scim/v2';
const SCIM_MEDIA = 'application/scim+json';
const MAX_RESULTS = 200;
const userSchemaId = 'urn:ietf:params:scim:schemas:core:2.0:User';

// Truthful capability declaration (closure ①/④): Users only, PATCH yes,
// filter yes (<= 200), sort yes (SCIMMY ListResponse), bulk / password change
// / ETag no. Groups is not a declared resource type at all.
Config.set({
  patch: true, filter: MAX_RESULTS, sort: true, bulk: false, changePassword: false, etag: false,
  authenticationSchemes: [{
    type: 'oauthbearertoken', name: 'SCIM bearer token',
    description: 'Per-connector SCIM token (sbs1_) issued by a tenant administrator holding the identity-provisioning permission.',
  }],
});
// The User schema advertises only the attributes SuzuBase stores. Notably
// `password` is removed (never accepted, never returned) and `groups` is
// removed (Groups are not provisioned in this version).
Schemas.User.truncate([
  'password', 'nickName', 'profileUrl', 'title', 'userType', 'preferredLanguage', 'locale', 'timezone',
  'phoneNumbers', 'ims', 'photos', 'addresses', 'groups', 'entitlements', 'roles', 'x509Certificates',
  'name.formatted', 'name.middleName', 'name.honorificPrefix', 'name.honorificSuffix', 'emails.display',
]);

// ---------------------------------------------------------------------------
// Storage mapping
// ---------------------------------------------------------------------------

type Settings = typeof tenants.$inferSelect;
interface HandlerContext {
  tx: TenantTransaction; context: ScimTokenContext; settings: Settings; admin: TenantAdminService;
  outcome: { targetId?: string; changes: string[]; deactivation?: unknown; reactivation?: unknown };
}
interface ScimUser {
  id: string; externalId?: string; userName: string; displayName?: string; active: boolean;
  name?: { givenName?: string; familyName?: string };
  emails: { value: string; type: string; primary: boolean }[];
  meta: { created: Date; lastModified: Date };
}

// SCIM userName as SuzuBase login name: 1-128 visible characters without
// whitespace (covers UPN / e-mail style names), compared case-insensitively.
const USER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.@+'-]{0,127}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,253}$/;

function scimError(status: number, scimType: string | null, message: string) {
  return new Types.Error(status, scimType as string, message);
}

async function boundRows(handler: HandlerContext, ids?: readonly string[]) {
  const { tx, context } = handler;
  return tx.select({
    id: users.id, email: users.email, displayName: users.displayName, status: tenantMembers.status, isAdmin: tenantMembers.isAdmin,
    externalId: scimUsers.externalId, userName: scimUsers.userName, givenName: scimUsers.givenName, familyName: scimUsers.familyName,
    created: scimUsers.createdAt, updated: scimUsers.updatedAt,
  }).from(scimUsers)
    .innerJoin(users, and(eq(users.tenantId, scimUsers.tenantId), eq(users.id, scimUsers.userId)))
    .innerJoin(tenantMembers, and(eq(tenantMembers.tenantId, scimUsers.tenantId), eq(tenantMembers.userId, scimUsers.userId)))
    .where(and(eq(scimUsers.tenantId, context.tenantId), eq(scimUsers.connectorId, context.scimConnectorId!),
      isNull(scimUsers.deprovisionedAt), eq(tenantMembers.memberKind, 'member'), sql`${users.principalType} <> 'system'`,
      ids ? sql`${scimUsers.userId} IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})` : undefined))
    .orderBy(scimUsers.createdAt, scimUsers.userId);
}

function toScim(row: Awaited<ReturnType<typeof boundRows>>[number]): ScimUser {
  const name = row.givenName !== null || row.familyName !== null
    ? { ...(row.givenName !== null && { givenName: row.givenName }), ...(row.familyName !== null && { familyName: row.familyName }) } : undefined;
  return {
    id: row.id, ...(row.externalId !== null && { externalId: row.externalId }), userName: row.userName,
    ...(row.displayName !== null && { displayName: row.displayName }), ...(name && { name }),
    emails: [{ value: row.email, type: 'work', primary: true }],
    active: row.status === 'active',
    meta: { created: new Date(row.created), lastModified: new Date(row.updated) },
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Resource ids are opaque to clients: anything that is not one of ours is
// simply not found (and never reaches SCIMMY's id filter).
function resourceId(id: string) {
  if (!UUID.test(id)) throw scimError(404, null, `Resource ${id} not found`);
  return id.toLowerCase();
}
async function boundOne(handler: HandlerContext, id: string) {
  if (!UUID.test(id)) throw scimError(404, null, `Resource ${id} not found`);
  const [row] = await boundRows(handler, [id.toLowerCase()]);
  if (!row) throw scimError(404, null, `Resource ${id} not found`);
  return row;
}

// ---------------------------------------------------------------------------
// Filter evaluation over the SCIMMY-parsed expression (disjunctive form:
// an array of OR branches, each an object of AND-ed attribute conditions;
// a condition is [op, value], ['not', op, value] or an array of those; a
// nested object addresses sub-attributes / a multi-valued complex value).
// Only attributes that SuzuBase stores are filterable; anything else is
// 400 invalidFilter rather than a silent empty result.
// ---------------------------------------------------------------------------

type Attribute = { caseExact: boolean; kind: 'string' | 'boolean' | 'datetime' };
const FILTERABLE: Record<string, Attribute | Record<string, Attribute>> = {
  id: { caseExact: true, kind: 'string' },
  externalid: { caseExact: true, kind: 'string' },
  username: { caseExact: false, kind: 'string' },
  displayname: { caseExact: false, kind: 'string' },
  active: { caseExact: false, kind: 'boolean' },
  name: { givenname: { caseExact: false, kind: 'string' }, familyname: { caseExact: false, kind: 'string' } },
  emails: { value: { caseExact: false, kind: 'string' }, type: { caseExact: false, kind: 'string' }, primary: { caseExact: false, kind: 'boolean' } },
  meta: { created: { caseExact: false, kind: 'datetime' }, lastmodified: { caseExact: false, kind: 'datetime' } },
};
const OPERATORS = new Set(['eq', 'ne', 'co', 'sw', 'ew', 'gt', 'ge', 'lt', 'le', 'pr', 'np']);
const lowerKeys = (value: Record<string, unknown>) => Object.fromEntries(Object.entries(value).map(([key, item]) => [key.toLowerCase(), item]));

function compare(actual: unknown, op: string, expected: unknown, attribute: Attribute): boolean {
  if (op === 'pr') return actual !== undefined && actual !== null && actual !== '';
  if (op === 'np') return actual === undefined || actual === null || actual === '';
  if (expected === undefined) throw scimError(400, 'invalidFilter', `Operator '${op}' requires a comparison value`);
  if (actual === undefined || actual === null) return op === 'ne';
  if (attribute.kind === 'boolean') {
    if (typeof expected !== 'boolean' || !['eq', 'ne'].includes(op)) throw scimError(400, 'invalidFilter', `Unsupported boolean comparison '${op}'`);
    return op === 'eq' ? actual === expected : actual !== expected;
  }
  if (typeof expected !== 'string') throw scimError(400, 'invalidFilter', 'Expected a string comparison value');
  if (attribute.kind === 'datetime') {
    const left = new Date(actual as string | Date).getTime();
    const right = Date.parse(expected);
    if (Number.isNaN(right)) throw scimError(400, 'invalidFilter', 'Invalid dateTime comparison value');
    return { eq: left === right, ne: left !== right, gt: left > right, ge: left >= right, lt: left < right, le: left <= right }[op]
      ?? (() => { throw scimError(400, 'invalidFilter', `Unsupported dateTime comparison '${op}'`); })();
  }
  const fold = (value: string) => attribute.caseExact ? value : value.toLowerCase();
  const left = fold(String(actual));
  const right = fold(expected);
  switch (op) {
    case 'eq': return left === right;
    case 'ne': return left !== right;
    case 'co': return left.includes(right);
    case 'sw': return left.startsWith(right);
    case 'ew': return left.endsWith(right);
    case 'gt': return left > right;
    case 'ge': return left >= right;
    case 'lt': return left < right;
    case 'le': return left <= right;
    default: throw scimError(400, 'invalidFilter', `Unsupported operator '${op}'`);
  }
}

function condition(actual: unknown, raw: unknown, attribute: Attribute): boolean {
  const list = Array.isArray(raw) && Array.isArray(raw[0]) ? raw as unknown[][] : [raw as unknown[]];
  return list.every((entry) => {
    const negate = entry[0] === 'not';
    const [op, expected] = (negate ? entry.slice(1) : entry) as [string, unknown];
    if (typeof op !== 'string' || !OPERATORS.has(op.toLowerCase())) throw scimError(400, 'invalidFilter', 'Invalid filter operator');
    const result = compare(actual, op.toLowerCase(), expected, attribute);
    return negate ? !result : result;
  });
}

function branchMatches(subject: Record<string, unknown>, branch: Record<string, unknown>, schema: Record<string, unknown>): boolean {
  const values = lowerKeys(subject);
  return Object.entries(branch).every(([rawKey, raw]) => {
    const key = rawKey.toLowerCase().replace(/^urn:ietf:params:scim:schemas:core:2\.0:user:/, '');
    const attribute = schema[key] as Attribute | Record<string, Attribute> | undefined;
    if (!attribute) throw scimError(400, 'invalidFilter', `Filtering on '${rawKey}' is not supported`);
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      if ('kind' in attribute) throw scimError(400, 'invalidFilter', `'${rawKey}' has no sub-attributes`);
      const value = values[key];
      const elements = (Array.isArray(value) ? value : value === undefined ? [] : [value]) as Record<string, unknown>[];
      // A sub-attribute condition on an absent complex value still has to be
      // validated (unsupported names / operators are rejected either way).
      if (!elements.length) {
        branchMatches({}, raw as Record<string, unknown>, attribute);
        return false;
      }
      return elements.some((element) => branchMatches(element, raw as Record<string, unknown>, attribute));
    }
    if (!('kind' in attribute)) throw scimError(400, 'invalidFilter', `'${rawKey}' needs a sub-attribute`);
    return condition(values[key], raw, attribute as Attribute);
  });
}

export function evaluateFilter(filter: unknown, items: ScimUser[]) {
  if (!filter) return items;
  const branches = filter as Record<string, unknown>[];
  // Validate every branch once even when there is nothing to match.
  for (const branch of branches) branchMatches({}, branch, FILTERABLE);
  return items.filter((item) => branches.some((branch) => branchMatches(item as unknown as Record<string, unknown>, branch, FILTERABLE)));
}

// ---------------------------------------------------------------------------
// Handlers (SCIMMY ingress / egress / degress)
// ---------------------------------------------------------------------------

// SCIMMY turns any non-SCIM error thrown by a handler into a 404; translate
// SuzuBase's own errors first so status and meaning survive.
function translate(error: unknown): never {
  if (error instanceof Types.Error) throw error;
  if (error instanceof HttpException) {
    const status = error.getStatus();
    const body = error.getResponse() as { message?: unknown; code?: string } | string;
    const message = typeof body === 'string' ? body : typeof body.message === 'string' ? body.message : body.code ?? error.message;
    throw scimError(status, status === 409 ? 'uniqueness' : status === 400 ? 'invalidValue' : null, message);
  }
  if (postgresErrorCode(error) === '23505') throw scimError(409, 'uniqueness', 'A unique attribute value is already used');
  throw Object.assign(scimError(500, null, 'Internal error'), { cause: error });
}

function workEmail(instance: { emails?: { value?: string; type?: string; primary?: boolean }[] }) {
  const emails = instance.emails ?? [];
  const chosen = emails.find((email) => email.primary) ?? emails.find((email) => email.type?.toLowerCase() === 'work') ?? emails[0];
  const value = chosen?.value?.trim();
  if (!value) throw scimError(400, 'invalidValue', 'An e-mail address (emails[type eq "work"].value) is required');
  if (!EMAIL.test(value) || value.length > 254) throw scimError(400, 'invalidValue', 'Invalid e-mail address');
  return value.toLowerCase();
}

function validated(instance: Record<string, any>) {
  const userName = typeof instance.userName === 'string' ? instance.userName.trim() : '';
  if (!USER_NAME.test(userName)) throw scimError(400, 'invalidValue', 'userName must be 1-128 visible characters (letters, digits, _ . @ + \' -)');
  const displayName = typeof instance.displayName === 'string' ? instance.displayName.trim() : undefined;
  if (displayName !== undefined && (!displayName.length || displayName.length > 120 || /[\x00\p{Surrogate}]/u.test(displayName))) {
    throw scimError(400, 'invalidValue', 'displayName must be 1-120 characters');
  }
  const externalId = typeof instance.externalId === 'string' ? instance.externalId : undefined;
  if (externalId !== undefined && (!externalId.length || externalId.length > 256)) throw scimError(400, 'invalidValue', 'externalId must be 1-256 characters');
  const part = (value: unknown, label: string) => {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string' || value.length > 64) throw scimError(400, 'invalidValue', `${label} must be at most 64 characters`);
    return value;
  };
  return {
    userName, loginName: userName.toLowerCase(), displayName, externalId, email: workEmail(instance),
    givenName: part(instance.name?.givenName, 'name.givenName'), familyName: part(instance.name?.familyName, 'name.familyName'),
    // Absent on PUT = keep the current state; absent on POST = active.
    active: instance.active === undefined ? undefined : instance.active === true,
  };
}

async function assertExternalIdFree(handler: HandlerContext, externalId: string | undefined, self?: string) {
  if (externalId === undefined) return;
  const [taken] = await handler.tx.select({ userId: scimUsers.userId }).from(scimUsers).where(and(
    eq(scimUsers.tenantId, handler.context.tenantId), eq(scimUsers.connectorId, handler.context.scimConnectorId!),
    eq(scimUsers.externalId, externalId), isNull(scimUsers.deprovisionedAt),
    self ? sql`${scimUsers.userId} <> ${self}::uuid` : undefined));
  if (taken) throw scimError(409, 'uniqueness', 'externalId is already bound to another user of this connector');
}

async function assertUserNameFree(handler: HandlerContext, loginName: string, self?: string) {
  const [taken] = await handler.tx.select({ id: users.id }).from(users).where(and(eq(users.tenantId, handler.context.tenantId),
    sql`lower(${users.loginName}) = ${loginName}`, self ? sql`${users.id} <> ${self}::uuid` : undefined));
  if (taken) throw scimError(409, 'uniqueness', 'userName is already used in this tenant');
}

async function create(handler: HandlerContext, instance: Record<string, any>) {
  const { tx, context, settings, admin, outcome } = handler;
  const input = validated(instance);
  await assertExternalIdFree(handler, input.externalId);
  await assertUserNameFree(handler, input.loginName);
  const [emailTaken] = await tx.select({ id: users.id }).from(users)
    .where(and(eq(users.tenantId, context.tenantId), sql`lower(${users.email}) = ${input.email}`));
  if (emailTaken) throw scimError(409, 'uniqueness', 'The e-mail address is already used in this tenant');
  const user = await admin.createUserTx(tx, context, settings,
    { email: input.email, loginName: input.loginName, displayName: input.displayName ?? input.userName }, { externallyManaged: true });
  await tx.insert(scimUsers).values({
    tenantId: context.tenantId, userId: user.id, connectorId: context.scimConnectorId!, externalId: input.externalId ?? null,
    userName: input.userName, givenName: input.givenName, familyName: input.familyName,
  });
  outcome.targetId = user.id;
  outcome.changes.push('created');
  if (input.active === false) {
    outcome.deactivation = await admin.disableTx(tx, context, user.id);
    outcome.changes.push('active');
  }
  return toScim(await boundOne(handler, user.id));
}

async function replace(handler: HandlerContext, id: string, instance: Record<string, any>) {
  const { tx, context, admin, outcome } = handler;
  const current = await boundOne(handler, id);
  outcome.targetId = current.id;
  if (current.isAdmin) throw scimError(403, null, 'Tenant administrators cannot be changed through SCIM; use an administrator session');
  const input = validated(instance);
  const changes = outcome.changes;
  // Reactivation first, deactivation last: attribute changes always land on
  // an account in a defined state, and access is revoked after them.
  if (input.active === true && current.status !== 'active') {
    outcome.reactivation = await admin.reactivateTx(tx, context, current.id);
    changes.push('active');
  }
  if (input.externalId !== undefined && input.externalId !== current.externalId) {
    await assertExternalIdFree(handler, input.externalId, current.id);
    changes.push('externalId');
  }
  if (input.userName !== current.userName) {
    if (input.loginName !== current.userName.toLowerCase()) {
      await assertUserNameFree(handler, input.loginName, current.id);
      const [row] = await tx.select({ loginName: users.loginName }).from(users)
        .where(and(eq(users.tenantId, context.tenantId), eq(users.id, current.id)));
      await admin.changeCodeTx(tx, context, 'user', current.id, row?.loginName ?? null, input.loginName);
    }
    changes.push('userName');
  }
  if (input.email !== current.email.toLowerCase()) {
    await admin.changeEmailTx(tx, context, current.id, input.email);
    changes.push('emails');
  }
  if (input.displayName !== undefined && input.displayName !== current.displayName) {
    await admin.updateUserTx(tx, context, current.id, { displayName: input.displayName });
    changes.push('displayName');
  }
  if (input.givenName !== current.givenName || input.familyName !== current.familyName) changes.push('name');
  // U-01 ruling: active=false runs the segment 1 chain (revoke access now,
  // hand over or queue responsibilities, three-state machine).
  if (input.active === false && current.status === 'active') {
    outcome.deactivation = await admin.disableTx(tx, context, current.id);
    changes.push('active');
  }
  if (changes.length) {
    await tx.update(scimUsers).set({
      externalId: input.externalId ?? current.externalId, userName: input.userName,
      givenName: input.givenName, familyName: input.familyName, updatedAt: sql`clock_timestamp()`,
    }).where(and(eq(scimUsers.tenantId, context.tenantId), eq(scimUsers.userId, current.id)));
  }
  return toScim(await boundOne(handler, current.id));
}

let registered = false;
function registerResources() {
  if (registered) return;
  registered = true;
  Resources.User.basepath(SCIM_BASE);
  // Handler signatures are SCIMMY's; the casts only bridge its generic types.
  Resources.declare((Resources.User as any)
    .egress(async (resource: { id?: string; filter?: unknown }, ctx: HandlerContext) => {
      try {
        if (resource.id) return toScim(await boundOne(ctx, resource.id));
        return evaluateFilter(resource.filter, (await boundRows(ctx)).map(toScim));
      } catch (error) { translate(error); }
    })
    .ingress(async (resource: { id?: string }, instance: Record<string, any>, ctx: HandlerContext) => {
      try {
        return resource.id ? await replace(ctx, resource.id, instance) : await create(ctx, instance);
      } catch (error) { translate(error); }
    })
    .degress(async (resource: { id?: string }, ctx: HandlerContext) => {
      try {
        // RFC 7644 §3.6 + U-01: DELETE never removes the member. It runs the
        // same deactivation chain as active=false, then unbinds the SCIM
        // resource (404 from now on). Workflow tasks are never deleted.
        const current = await boundOne(ctx, resource.id!);
        ctx.outcome.targetId = current.id;
        if (current.isAdmin) throw scimError(403, null, 'Tenant administrators cannot be changed through SCIM; use an administrator session');
        if (current.status === 'active') ctx.outcome.deactivation = await ctx.admin.disableTx(ctx.tx, ctx.context, current.id);
        await ctx.tx.update(scimUsers).set({ deprovisionedAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()` })
          .where(and(eq(scimUsers.tenantId, ctx.context.tenantId), eq(scimUsers.userId, current.id)));
        ctx.outcome.changes.push('deprovisioned');
      } catch (error) { translate(error); }
    }), {});
  // Schema / ResourceType / ServiceProviderConfig are SCIMMY internals that
  // describe exactly the declared resources (here: User only).
}

// ---------------------------------------------------------------------------
// Request normalization (interoperability with Microsoft Entra)
// ---------------------------------------------------------------------------

const PATCH_ID = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
const hasPassword = (value: unknown): boolean => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.entries(value as Record<string, unknown>).some(([key, item]) => key.toLowerCase() === 'password'
    || key.toLowerCase().endsWith(':password') || (key.toLowerCase().startsWith('urn:') && hasPassword(item)));

function refusePassword() {
  return scimError(400, 'invalidValue',
    'password is not accepted: SCIM accounts have no local password; local sign-in is enabled only by an administrator invitation');
}

/**
 * Entra sends PatchOp "op" values capitalized ("Replace") and, for some
 * gallery configurations, booleans as strings ("False"). Normalize both
 * before SCIMMY validates the message; nothing else is rewritten.
 */
export function normalizePatch(body: unknown) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return body;
  const message = body as { schemas?: unknown; Operations?: unknown };
  if (!Array.isArray(message.Operations)) return body;
  const asBoolean = (value: unknown) => typeof value === 'string' && /^(true|false)$/i.test(value) ? value.toLowerCase() === 'true' : value;
  return {
    ...message,
    Operations: message.Operations.map((operation: Record<string, unknown>) => {
      if (operation === null || typeof operation !== 'object') return operation;
      const op = typeof operation.op === 'string' ? operation.op.toLowerCase() : operation.op;
      const path = typeof operation.path === 'string' ? operation.path : undefined;
      if (path && /(^|[:.])password$/i.test(path)) throw refusePassword();
      if (hasPassword(operation.value)) throw refusePassword();
      let value = operation.value;
      if (path && /^active$/i.test(path)) value = asBoolean(value);
      else if (!path && value && typeof value === 'object' && !Array.isArray(value)) {
        value = Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) =>
          [key, /^active$/i.test(key) ? asBoolean(item) : item]));
      }
      return { ...operation, op, value };
    }),
  };
}

function listQuery(query: Record<string, unknown>) {
  const integer = (name: string) => {
    const raw = query[name];
    if (raw === undefined) return undefined;
    if (typeof raw !== 'string' || !/^-?\d{1,9}$/.test(raw)) throw scimError(400, 'invalidValue', `${name} must be an integer`);
    return Number(raw);
  };
  const text = (name: string) => {
    const raw = query[name];
    if (raw === undefined) return undefined;
    if (typeof raw !== 'string' || raw.length > 2000) throw scimError(400, 'invalidValue', `Invalid ${name}`);
    return raw;
  };
  const startIndex = integer('startIndex');
  const count = integer('count');
  const sortOrder = text('sortOrder');
  if (sortOrder !== undefined && !['ascending', 'descending'].includes(sortOrder)) throw scimError(400, 'invalidValue', 'sortOrder must be ascending or descending');
  const params: Record<string, string | number | undefined> = {
    filter: text('filter'), attributes: text('attributes'), excludedAttributes: text('excludedAttributes'),
    sortBy: text('sortBy'), sortOrder,
    // RFC 7644 §3.4.2.4: startIndex < 1 is treated as 1, count < 0 as 0;
    // count is capped at the declared filter.maxResults.
    startIndex: startIndex === undefined ? 1 : Math.max(startIndex, 1),
    count: Math.min(count === undefined ? 100 : Math.max(count, 0), MAX_RESULTS),
  };
  // SCIMMY treats a present key as a supplied parameter: drop absent ones.
  for (const key of Object.keys(params)) if (params[key] === undefined) delete params[key];
  return params as { filter?: string; attributes?: string; excludedAttributes?: string; sortBy?: string; sortOrder?: string; startIndex: number; count: number };
}

// ---------------------------------------------------------------------------
// Errors: every response from /scim/v2 uses the SCIM error format.
// ---------------------------------------------------------------------------

@Catch()
export class ScimErrorFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const reply = host.switchToHttp().getResponse<Reply>();
    const request = host.switchToHttp().getRequest<{ tenantContext?: ScimTokenContext }>();
    let status = 500;
    let scimType: string | null = null;
    let detail = 'Internal error';
    if (exception instanceof Types.Error) {
      status = exception.status; scimType = exception.scimType ?? null; detail = exception.message;
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse() as { message?: unknown } | string;
      detail = typeof body === 'string' ? body : typeof body.message === 'string' ? body.message : exception.message;
      if (status === 400) scimType = 'invalidValue';
      if (status === 413) scimType = 'tooMany';
    }
    if (status >= 500) console.error('SCIM request failed', exception);
    const body: Record<string, unknown> = { schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], status: String(status), detail };
    if (scimType) body.scimType = scimType;
    const out = reply.status(status).header('Content-Type', SCIM_MEDIA + '; charset=utf-8');
    if (request.tenantContext && isScimToken(request.tenantContext) && request.tenantContext.requestId) {
      out.header('X-Request-Id', request.tenantContext.requestId);
    }
    if (status === 401) out.header('WWW-Authenticate', 'Bearer realm="SuzuBase SCIM"');
    out.send(JSON.stringify(body));
  }
}

// ---------------------------------------------------------------------------
// Service + controller
// ---------------------------------------------------------------------------

type Operation = 'create' | 'replace' | 'patch' | 'delete';

@Injectable()
export class ScimService {
  constructor(private readonly admin: TenantAdminService) { registerResources(); }

  private async read<T>(context: ScimTokenContext, work: (ctx: HandlerContext) => Promise<T>) {
    return this.admin.withAdministration(context, (tx, settings) =>
      work({ tx, context, settings, admin: this.admin, outcome: { changes: [] } }));
  }

  /**
   * Writes: one administration transaction per request (TenantAdminService
   * lock + rules). Audit (closure ③): connector identity, operation type,
   * target user, result, correlated request id -- success inside the same
   * transaction, failure in its own transaction after the rollback. Never
   * the token, never a request body.
   */
  private async write<T>(context: ScimTokenContext, operation: Operation, targetHint: string | undefined,
    work: (ctx: HandlerContext) => Promise<T>) {
    let handler: HandlerContext | undefined;
    try {
      return await this.admin.withAdministration(context, async (tx, settings) => {
        handler = { tx, context, settings, admin: this.admin, outcome: { changes: [] } };
        const result = await work(handler);
        await writeTenantAudit(tx, context, 'scim.user.' + operation, 'user', handler.outcome.targetId ?? targetHint, {
          result: 'success', changes: handler.outcome.changes,
          ...(handler.outcome.deactivation !== undefined && { deactivation: handler.outcome.deactivation }),
          ...(handler.outcome.reactivation !== undefined && { reactivation: handler.outcome.reactivation }),
        });
        return result;
      });
    } catch (error) {
      const failure = error instanceof Types.Error ? { status: error.status, scimType: error.scimType ?? null, detail: error.message }
        : error instanceof HttpException ? { status: error.getStatus(), scimType: null, detail: error.message }
          : { status: 500, scimType: null, detail: 'Internal error' };
      const target = handler?.outcome.targetId ?? (targetHint && UUID.test(targetHint) ? targetHint.toLowerCase() : undefined);
      await withTenantTransaction(context, (tx) => writeTenantAudit(tx, context, 'scim.user.' + operation, 'user', target,
        { result: 'failure', ...failure })).catch((auditError: unknown) => console.error('SCIM failure audit failed', auditError));
      throw error;
    }
  }

  list(context: ScimTokenContext, query: Record<string, unknown>) {
    const params = listQuery(query);
    return this.read(context, (ctx) => new (Resources.User as any)(params).read(ctx));
  }

  get(context: ScimTokenContext, id: string, query: Record<string, unknown>) {
    const { attributes, excludedAttributes } = listQuery(query);
    const params = { ...(attributes !== undefined && { attributes }), ...(excludedAttributes !== undefined && { excludedAttributes }) };
    return this.read(context, (ctx) => new Resources.User(resourceId(id), params).read(ctx));
  }

  create(context: ScimTokenContext, body: unknown) {
    if (hasPassword(body)) throw refusePassword();
    return this.write(context, 'create', undefined, (ctx) => new Resources.User().write(body, ctx));
  }

  replace(context: ScimTokenContext, id: string, body: unknown) {
    if (hasPassword(body)) throw refusePassword();
    return this.write(context, 'replace', id, (ctx) => new Resources.User(resourceId(id)).write(body, ctx));
  }

  patch(context: ScimTokenContext, id: string, body: unknown) {
    const message = normalizePatch(body) as { schemas: [typeof PATCH_ID]; Operations: never[] };
    return this.write(context, 'patch', id, async (ctx) => {
      await new Resources.User(resourceId(id)).patch(message, ctx);
      // Always answer 200 with the current representation (RFC 7644 §3.5.2).
      return new Resources.User(resourceId(id)).read(ctx);
    });
  }

  remove(context: ScimTokenContext, id: string) {
    return this.write(context, 'delete', id, (ctx) => new Resources.User(resourceId(id)).dispose(ctx));
  }
}

type Reply = { status(code: number): Reply; header(name: string, value: string): Reply; send(body: string): void };

function send(reply: Reply, context: ScimTokenContext, status: number, body?: unknown, location?: string) {
  reply.status(status).header('Content-Type', SCIM_MEDIA + '; charset=utf-8');
  if (context.requestId) reply.header('X-Request-Id', context.requestId);
  if (location) reply.header('Location', location);
  reply.send(body === undefined ? '' : JSON.stringify(body));
}

function notSupported(feature: string) {
  return scimError(501, null, `${feature} is not supported by this service provider (initial version provisions Users only)`);
}

@ApiExcludeController()
@ApiTags('SCIM 2.0 (Users)')
@ScimEndpoint()
@UseGuards(SessionGuard)
@UseFilters(ScimErrorFilter)
@Controller('scim/v2')
export class ScimController {
  constructor(private readonly scim: ScimService) {}

  @Get('ServiceProviderConfig')
  async serviceProviderConfig(@AuthenticatedTenant() context: ScimTokenContext, @Res() reply: Reply) {
    send(reply, context, 200, await new Resources.ServiceProviderConfig().read());
  }

  @Get('ResourceTypes')
  async resourceTypes(@AuthenticatedTenant() context: ScimTokenContext, @Res() reply: Reply) {
    send(reply, context, 200, await new Resources.ResourceType().read());
  }

  @Get('ResourceTypes/:id')
  async resourceType(@AuthenticatedTenant() context: ScimTokenContext, @Param('id') id: string, @Res() reply: Reply) {
    send(reply, context, 200, await new Resources.ResourceType(id).read());
  }

  @Get('Schemas')
  async schemas(@AuthenticatedTenant() context: ScimTokenContext, @Res() reply: Reply) {
    send(reply, context, 200, await new Resources.Schema().read());
  }

  @Get('Schemas/:id')
  async schema(@AuthenticatedTenant() context: ScimTokenContext, @Param('id') id: string, @Res() reply: Reply) {
    send(reply, context, 200, await new Resources.Schema(id).read());
  }

  @Get('Users')
  async list(@AuthenticatedTenant() context: ScimTokenContext, @Query() query: Record<string, unknown>, @Res() reply: Reply) {
    send(reply, context, 200, await this.scim.list(context, query ?? {}));
  }

  @Post('Users/.search')
  search() { throw notSupported('POST /Users/.search'); }

  @Post('Users')
  async create(@AuthenticatedTenant() context: ScimTokenContext, @Body() body: unknown, @Res() reply: Reply) {
    const created = await this.scim.create(context, body) as { meta?: { location?: string } };
    send(reply, context, 201, created, created.meta?.location);
  }

  @Get('Users/:id')
  async get(@AuthenticatedTenant() context: ScimTokenContext, @Param('id') id: string, @Query() query: Record<string, unknown>, @Res() reply: Reply) {
    send(reply, context, 200, await this.scim.get(context, id, query ?? {}));
  }

  @Put('Users/:id')
  async replace(@AuthenticatedTenant() context: ScimTokenContext, @Param('id') id: string, @Body() body: unknown, @Res() reply: Reply) {
    send(reply, context, 200, await this.scim.replace(context, id, body));
  }

  @Patch('Users/:id')
  async patch(@AuthenticatedTenant() context: ScimTokenContext, @Param('id') id: string, @Body() body: unknown, @Res() reply: Reply) {
    send(reply, context, 200, await this.scim.patch(context, id, body));
  }

  @Delete('Users/:id')
  @HttpCode(204)
  async remove(@AuthenticatedTenant() context: ScimTokenContext, @Param('id') id: string, @Res() reply: Reply) {
    await this.scim.remove(context, id);
    send(reply, context, 204);
  }

  // Groups are deliberately not provisioned (frozen X-S6 scope). Explicit
  // "not supported" answers instead of a generic 404 page.
  @All('Groups') groups() { throw notSupported('The Groups resource type'); }
  @All('Groups/:id') group() { throw notSupported('The Groups resource type'); }
  @All('Bulk') bulk() { throw notSupported('Bulk operations'); }
  @All('Me') me() { throw notSupported('The /Me endpoint'); }
}

/** Public acceptance of a local sign-in invitation (no credential needed). */
@ApiTags('session')
@Controller('auth/local-login')
export class LocalLoginInvitationController {
  constructor(private readonly admin: TenantAdminService) {}

  @Post('accept')
  @HttpCode(200)
  accept(@Body() body: unknown) {
    return this.admin.acceptLocalLoginInvitation(parseInput(tenantHttp.localLoginAcceptInput, body));
  }
}
