import {
  BadRequestException, Body, ConflictException, Controller, Delete, Get, Header, HttpCode, HttpException, Injectable,
  NotFoundException, Param, Patch, Post, Put, Query, UnprocessableEntityException, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { createHash } from 'node:crypto';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import {
  and, directoryCsvJobs, eq, groupMembers, inArray, memberGroups, organizations, tenantMembers, users,
  type DirectoryCsvTarget, type TenantContext, type TenantTransaction, type tenants,
} from '@suzubase/db';
import { z } from 'zod';
import { AllowDirectoryScope, AuthenticatedTenant, isDirectoryToken, SessionGuard } from './identity';
import { directoryCode, TenantAdminService, tenantHttp } from './tenant-admin';
import { ProfileFieldService } from './profile-fields';
import { identifier, parseInput } from './validation';
import { writeTenantAudit } from './tenant-audit';

// B2-B segment 2 -- X-S5 User API (frozen closure ①-⑤, contract ②).
//
// Three entries, one write channel: the canonical /directory API (internal
// id axis), the kintone migration compatibility adapter
// /directory/compat/v1/*.json (code locators, resolved to ids here and
// nowhere else) and directory CSV. All three call TenantAdminService
// operations inside its administration transaction; this file holds no
// identity data rule of its own. Coverage table: docs/user-api.md.

type Settings = typeof tenants.$inferSelect;
const name = z.string().trim().min(1).max(120).refine((value) => !/[\x00\p{Surrogate}]/u.test(value));
const loginCode = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/i).transform((value) => value.toLowerCase());
const anyCode = z.string().min(1).max(128);
const listQuery = z.strictObject({
  ids: z.string().max(4000).optional(), codes: z.string().max(4000).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional(), size: z.coerce.number().int().min(1).max(100).optional(),
});
const csvList = (value: string | undefined, item: z.ZodType<string>) => {
  if (value === undefined) return undefined;
  const parsed = z.array(item).min(1).max(100).safeParse(value.split(',').map((part) => part.trim()));
  if (!parsed.success) throw new BadRequestException({ code: 'invalid_locator_list', message: 'Invalid ids or codes list' });
  return parsed.data;
};
const userPatch = z.strictObject({ displayName: name });
const userOrganization = z.strictObject({ organizationId: identifier.nullable() });
const userGroups = z.strictObject({ groupIds: z.array(identifier).max(500).refine((value) => new Set(value).size === value.length) });
const groupUsers = z.strictObject({ userIds: z.array(identifier).max(5000).refine((value) => new Set(value).size === value.length) });
const userCodeChange = z.strictObject({ expectedCode: z.string().min(1).max(128).nullable(), newCode: loginCode });

export const directoryCsvTargets = ['users', 'organizations', 'groups', 'user_organizations', 'user_groups', 'user_services'] as const;
export const directoryCsvFormats: Record<DirectoryCsvTarget, { columns: string[]; required: string[]; notes: string }> = {
  users: { columns: ['code', 'email', 'name', 'password', 'organization_code'], required: ['code'],
    notes: 'code = login name. New users need email, name and password. Existing users: email must match or stay empty (email is not changed here), password must stay empty; empty organization_code clears the primary organization.' },
  organizations: { columns: ['code', 'name', 'parent_code'], required: ['code', 'name'],
    notes: 'parent_code may reference an organization created earlier or later in the same file; empty = top level. Codes of existing organizations change only through the dedicated code-change operation.' },
  groups: { columns: ['code', 'name'], required: ['code', 'name'], notes: 'Groups are the role-assignment unit.' },
  user_organizations: { columns: ['user_code', 'organization_code'], required: ['user_code'],
    notes: 'One primary organization per member (SuzuBase model); empty clears it.' },
  user_groups: { columns: ['user_code', 'group_codes'], required: ['user_code'],
    notes: 'group_codes is a ";"-separated list and replaces the member\'s whole group (role) set; empty removes all.' },
  user_services: { columns: ['user_code', 'can_create_apps', 'can_manage_recycle_bin', 'can_read_archived_fields'], required: ['user_code'],
    notes: 'true / false; empty leaves the flag unchanged. The administrator flag is not part of the service set.' },
};
const csvTarget = z.enum(directoryCsvTargets);
const csvContent = z.string().min(1).max(1_000_000);
const csvPreflight = z.strictObject({
  target: csvTarget, content: csvContent,
  requestKey: z.string().regex(/^[A-Za-z0-9_.:-]{8,128}$/).optional(),
});
const csvExecute = z.strictObject({
  content: csvContent, impactDigest: z.string().regex(/^[a-f0-9]{64}$/),
  mode: z.enum(['atomic', 'partial']).optional(),
});
const csvExportQuery = z.strictObject({ target: csvTarget });
const MAX_CSV_ROWS = 5000;
const JOB_TTL_MS = 60 * 60 * 1000;

// Compatibility adapter bodies (code locators).
const compatUserCreate = z.strictObject({
  code: loginCode, name, email: z.email().max(254).transform((value) => value.toLowerCase()),
  password: z.string().min(1).max(1024), primaryOrganization: anyCode.nullable().optional(),
});
const compatUserUpdate = z.strictObject({ code: anyCode, name: name.optional(), primaryOrganization: anyCode.nullable().optional() });
const compat = {
  usersPost: z.strictObject({ users: z.array(compatUserCreate).min(1).max(100) }),
  usersPut: z.strictObject({ users: z.array(compatUserUpdate).min(1).max(100) }),
  codesDelete: z.strictObject({ codes: z.array(anyCode).min(1).max(100) }),
  codesPut: z.strictObject({ codes: z.array(z.strictObject({ currentCode: anyCode, newCode: anyCode })).min(1).max(100) }),
  codeQuery: z.strictObject({ code: anyCode }),
  listQuery: z.strictObject({
    ids: z.string().max(4000).optional(), codes: z.string().max(4000).optional(),
    offset: z.coerce.number().int().min(0).max(1_000_000).optional(), size: z.coerce.number().int().min(1).max(100).optional(),
  }),
  userOrganizationsPut: z.strictObject({ code: anyCode, organizations: z.array(z.strictObject({ code: anyCode })).max(1) }),
  userGroupsPut: z.strictObject({ code: anyCode, groups: z.array(z.strictObject({ code: anyCode })).max(500) }),
  userServicesPut: z.strictObject({ code: anyCode, services: tenantHttp.servicesInput }),
  organizationsPost: z.strictObject({ organizations: z.array(z.strictObject({ code: directoryCode, name, parentCode: anyCode.nullable().optional() })).min(1).max(100) }),
  organizationsPut: z.strictObject({ organizations: z.array(z.strictObject({ code: anyCode, name: name.optional(), parentCode: anyCode.nullable().optional() })).min(1).max(100) }),
  groupsPost: z.strictObject({ groups: z.array(z.strictObject({ code: directoryCode, name })).min(1).max(100) }),
  groupsPut: z.strictObject({ groups: z.array(z.strictObject({ code: anyCode, name })).min(1).max(100) }),
  groupUsersPut: z.strictObject({ code: anyCode, users: z.array(z.strictObject({ code: anyCode })).max(5000) }),
};

export const directoryHttp = {
  listQuery, userPatch, userOrganization, userGroups, groupUsers, userCodeChange, csvPreflight, csvExecute, csvExportQuery, compat,
};

type RowError = { line: number; column?: string; code: string; message: string };
type Unit = {
  line: number; key: string; kind: 'create' | 'update' | 'unchanged'; depends: string[];
  summary: Record<string, unknown>; apply: (tx: TenantTransaction) => Promise<void>;
};
type Plan = { units: Unit[]; errors: (RowError & { key?: string })[]; impactDigest: string; counts: Record<string, number> };

class CsvAbort extends Error {
  constructor(readonly errors: RowError[]) { super('csv aborted'); }
}

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

function errorOf(line: number, error: unknown): RowError {
  if (error instanceof HttpException) {
    const response = error.getResponse();
    const body = typeof response === 'object' && response ? response as Record<string, unknown> : {};
    const message = typeof body.message === 'string' ? body.message : Array.isArray(body.message) ? body.message.join('; ') : error.message;
    return { line, code: typeof body.code === 'string' ? body.code : 'http_' + error.getStatus(), message };
  }
  return { line, code: 'write_failed', message: 'The row could not be written' };
}

/** Resolves external codes to internal ids (the adapter layer of closure ①). */
async function resolveCodes(tx: TenantTransaction, context: TenantContext, kind: 'user' | 'organization' | 'group', codes: readonly string[]) {
  const unique = [...new Set(codes)];
  if (!unique.length) return new Map<string, string>();
  const rows = kind === 'user'
    ? await tx.select({ id: users.id, code: users.loginName }).from(users)
      .innerJoin(tenantMembers, and(eq(tenantMembers.tenantId, users.tenantId), eq(tenantMembers.userId, users.id)))
      .where(and(eq(users.tenantId, context.tenantId), inArray(users.loginName, unique), eq(tenantMembers.memberKind, 'member')))
    : kind === 'organization'
      ? await tx.select({ id: organizations.id, code: organizations.code }).from(organizations)
        .where(and(eq(organizations.tenantId, context.tenantId), inArray(organizations.code, unique)))
      : await tx.select({ id: memberGroups.id, code: memberGroups.code }).from(memberGroups)
        .where(and(eq(memberGroups.tenantId, context.tenantId), inArray(memberGroups.code, unique)));
  const map = new Map(rows.map(({ id, code }) => [code!, id]));
  const missing = unique.filter((code) => !map.has(code));
  if (missing.length) throw new NotFoundException({ code: 'directory_unknown_code', kind, codes: missing, message: 'Unknown ' + kind + ' code' });
  return map;
}
const resolveOne = async (tx: TenantTransaction, context: TenantContext, kind: 'user' | 'organization' | 'group', code: string) =>
  (await resolveCodes(tx, context, kind, [code])).get(code)!;

@Injectable()
export class DirectoryCsvService {
  constructor(private readonly admin: TenantAdminService) {}

  format() {
    return { targets: directoryCsvTargets.map((target) => ({ target, ...directoryCsvFormats[target] })) };
  }

  private parse(target: DirectoryCsvTarget, content: string) {
    let matrix: { record: string[]; info: { lines: number } }[];
    try {
      matrix = parse(content, { bom: true, skip_empty_lines: true, max_record_size: 32000, info: true, trim: false }) as unknown as typeof matrix;
    } catch {
      throw new BadRequestException({ code: 'csv_unreadable', message: 'The CSV content cannot be parsed' });
    }
    const [header, ...rows] = matrix;
    if (!header) throw new BadRequestException({ code: 'csv_empty', message: 'The CSV content has no header row' });
    const format = directoryCsvFormats[target];
    const columns = header.record.map((cell) => cell.trim().toLowerCase());
    const unknown = columns.filter((column) => !format.columns.includes(column));
    const missing = format.required.filter((column) => !columns.includes(column));
    if (unknown.length || missing.length || new Set(columns).size !== columns.length) {
      throw new BadRequestException({ code: 'csv_header_invalid', unknown, missing, expected: format.columns,
        message: 'The CSV header does not match the ' + target + ' format' });
    }
    if (rows.length > MAX_CSV_ROWS) throw new BadRequestException({ code: 'csv_too_large', message: 'At most ' + MAX_CSV_ROWS + ' rows per file' });
    return rows.map(({ record, info }) => ({
      line: info.lines,
      cell: (column: string) => {
        const index = columns.indexOf(column);
        return index < 0 ? undefined : (record[index] ?? '').trim();
      },
    }));
  }

  /**
   * Preflight / re-validation against CURRENT data inside the caller's
   * administration transaction. Units carry their own apply closures that
   * call TenantAdminService operations (the same write rules as the UI).
   */
  private async plan(tx: TenantTransaction, context: TenantContext, settings: Settings, target: DirectoryCsvTarget, content: string): Promise<Plan> {
    const rows = this.parse(target, content);
    const units: Unit[] = [];
    const errors: (RowError & { key?: string })[] = [];
    const seen = new Map<string, number>();
    const fail = (line: number, code: string, message: string, column?: string, key?: string) =>
      errors.push({ line, code, message, ...(column ? { column } : {}), ...(key ? { key } : {}) });
    const members = await tx.select({
      id: users.id, code: users.loginName, email: users.email, name: users.displayName, principal: users.principalType,
      kind: tenantMembers.memberKind, isAdmin: tenantMembers.isAdmin, organizationId: tenantMembers.organizationId,
      canCreateApps: tenantMembers.canCreateApps, canManageRecycleBin: tenantMembers.canManageRecycleBin,
      canReadArchivedFields: tenantMembers.canReadArchivedFields,
    }).from(users).innerJoin(tenantMembers, and(eq(tenantMembers.tenantId, users.tenantId), eq(tenantMembers.userId, users.id)))
      .where(eq(users.tenantId, context.tenantId));
    const memberByCode = new Map(members.filter(({ code }) => code).map((member) => [member.code!, member]));
    const orgs = await tx.select().from(organizations).where(eq(organizations.tenantId, context.tenantId));
    const orgByCode = new Map(orgs.map((org) => [org.code, org]));
    const groups = await tx.select().from(memberGroups).where(eq(memberGroups.tenantId, context.tenantId));
    const groupByCode = new Map(groups.map((group) => [group.code, group]));
    const viaToken = isDirectoryToken(context);
    const duplicate = (line: number, key: string) => {
      if (seen.has(key)) { fail(line, 'duplicate_row', 'The same key already appears on line ' + seen.get(key), undefined, key); return true; }
      seen.set(key, line);
      return false;
    };
    const existingMember = (line: number, raw: string | undefined, column: string) => {
      const code = (raw ?? '').toLowerCase();
      const member = memberByCode.get(code);
      if (!code) { fail(line, 'required', 'A user code is required', column); return undefined; }
      if (!member || member.principal === 'system') { fail(line, 'unknown_user', 'Unknown user code ' + code, column, 'user:' + code); return undefined; }
      if (member.kind === 'guest') { fail(line, 'guest_not_managed', 'Guests are managed from space settings', column, 'user:' + code); return undefined; }
      return member;
    };
    const adminReserved = (line: number, member: { isAdmin: boolean; code: string | null }) => {
      if (viaToken && member.isAdmin) {
        fail(line, 'directory_admin_target_reserved', 'Tenant administrators cannot be changed with a directory token', undefined, 'user:' + member.code);
        return true;
      }
      return false;
    };
    const flag = (value: string | undefined) => value === undefined || value === '' ? undefined
      : /^(true|1)$/i.test(value) ? true : /^(false|0)$/i.test(value) ? false : null;

    if (target === 'users') {
      const newEmails = new Map<string, number>();
      for (const row of rows) {
        const codeResult = loginCode.safeParse(row.cell('code') ?? '');
        if (!codeResult.success) { fail(row.line, 'invalid_code', 'Invalid login name', 'code'); continue; }
        const code = codeResult.data;
        const key = 'user:' + code;
        if (duplicate(row.line, key)) continue;
        const orgCode = row.cell('organization_code');
        const org = orgCode ? orgByCode.get(orgCode) : undefined;
        if (orgCode && !org) { fail(row.line, 'unknown_organization', 'Unknown organization code ' + orgCode, 'organization_code', key); continue; }
        const organizationId = orgCode === undefined ? undefined : org?.id ?? null;
        const existing = memberByCode.get(code);
        const email = row.cell('email') ?? '';
        const password = row.cell('password') ?? '';
        const displayName = row.cell('name') ?? '';
        if (existing) {
          if (existing.principal === 'system') { fail(row.line, 'unknown_user', 'Not a manageable member', 'code', key); continue; }
          if (existing.kind === 'guest') { fail(row.line, 'guest_not_managed', 'Guests are managed from space settings', 'code', key); continue; }
          if (email && email.toLowerCase() !== existing.email.toLowerCase()) {
            fail(row.line, 'email_change_not_supported', 'The e-mail address of an existing user is not changed by CSV', 'email', key); continue;
          }
          if (password) { fail(row.line, 'password_not_accepted', 'Passwords are only accepted for new users', 'password', key); continue; }
          const nameResult = displayName ? name.safeParse(displayName) : undefined;
          if (nameResult && !nameResult.success) { fail(row.line, 'invalid_name', 'Invalid name', 'name', key); continue; }
          const patch: { displayName?: string; organizationId?: string | null } = {};
          if (nameResult?.success && nameResult.data !== existing.name) patch.displayName = nameResult.data;
          if (organizationId !== undefined && organizationId !== existing.organizationId) patch.organizationId = organizationId;
          const changes = Object.keys(patch);
          if (changes.length && adminReserved(row.line, existing)) continue;
          units.push({ line: row.line, key, depends: [], kind: changes.length ? 'update' : 'unchanged', summary: { code, changes },
            apply: async (inner) => { await this.admin.updateUserTx(inner, context, existing.id, patch); } });
        } else {
          const input = tenantHttp.newUser.safeParse({ email, loginName: code, displayName, password, organizationId: organizationId ?? null });
          if (!input.success) {
            const column = String(input.error.issues[0]?.path[0] ?? '');
            fail(row.line, 'invalid_new_user', 'New users need a valid email, name and password', { loginName: 'code', displayName: 'name' }[column] ?? column, key);
            continue;
          }
          const emailKey = input.data.email;
          if (newEmails.has(emailKey) || members.some((member) => member.email.toLowerCase() === emailKey)) {
            fail(row.line, 'duplicate_email', 'The e-mail address is already used', 'email', key); continue;
          }
          newEmails.set(emailKey, row.line);
          units.push({ line: row.line, key, depends: [], kind: 'create', summary: { code, organizationCode: orgCode || null },
            apply: async (inner) => { await this.admin.createUserTx(inner, context, settings, input.data); } });
        }
      }
    } else if (target === 'organizations') {
      type Row = { line: number; code: string; name: string; parentCode: string | null; existing?: typeof orgs[number] };
      const fileRows = new Map<string, Row>();
      for (const row of rows) {
        const code = directoryCode.safeParse(row.cell('code') ?? '');
        const label = name.safeParse(row.cell('name') ?? '');
        if (!code.success) { fail(row.line, 'invalid_code', 'Invalid organization code', 'code'); continue; }
        const key = 'organization:' + code.data;
        if (!label.success) { fail(row.line, 'invalid_name', 'Invalid name', 'name', key); continue; }
        if (duplicate(row.line, key)) continue;
        fileRows.set(code.data, { line: row.line, code: code.data, name: label.data, parentCode: row.cell('parent_code') || null, existing: orgByCode.get(code.data) });
      }
      // Final tree = current tree overlaid with the file; reject unknown
      // parents and cycles before anything is written.
      const finalParent = new Map<string, string | null>();
      const codeById = new Map(orgs.map((org) => [org.id, org.code]));
      for (const org of orgs) finalParent.set(org.code, org.parentId ? codeById.get(org.parentId)! : null);
      const bad = new Set<string>();
      for (const row of fileRows.values()) {
        if (row.parentCode !== null && !fileRows.has(row.parentCode) && !orgByCode.has(row.parentCode)) {
          fail(row.line, 'unknown_parent', 'Unknown parent organization code ' + row.parentCode, 'parent_code', 'organization:' + row.code);
          bad.add(row.code);
        }
        finalParent.set(row.code, row.parentCode);
      }
      const depth = new Map<string, number>();
      for (const row of fileRows.values()) {
        if (bad.has(row.code)) continue;
        const chain = new Set<string>([row.code]);
        let level = 0;
        for (let parent = finalParent.get(row.code) ?? null; parent !== null; parent = finalParent.get(parent) ?? null) {
          if (chain.has(parent)) {
            fail(row.line, 'organization_cycle', 'The parent chain forms a cycle', 'parent_code', 'organization:' + row.code);
            bad.add(row.code); break;
          }
          chain.add(parent); level += 1;
        }
        depth.set(row.code, level);
      }
      const created = new Map<string, string>();
      const idOf = (code: string | null) => code === null ? null : orgByCode.get(code)?.id ?? created.get(code)!;
      for (const row of [...fileRows.values()].filter(({ code }) => !bad.has(code)).sort((a, b) => depth.get(a.code)! - depth.get(b.code)! || a.line - b.line)) {
        const key = 'organization:' + row.code;
        const depends = row.parentCode && fileRows.has(row.parentCode) ? ['organization:' + row.parentCode] : [];
        if (row.existing) {
          const parentBefore = row.existing.parentId ? codeById.get(row.existing.parentId)! : null;
          const changes = [row.name !== row.existing.name && 'name', row.parentCode !== parentBefore && 'parent'].filter(Boolean);
          units.push({ line: row.line, key, depends, kind: changes.length ? 'update' : 'unchanged', summary: { code: row.code, changes },
            apply: async (inner) => {
              await this.admin.saveOrganizationTx(inner, context, row.existing!.id, { name: row.name, parentId: idOf(row.parentCode) });
            } });
        } else {
          units.push({ line: row.line, key, depends, kind: 'create', summary: { code: row.code, parentCode: row.parentCode },
            apply: async (inner) => {
              const saved = await this.admin.saveOrganizationTx(inner, context, undefined, { code: row.code, name: row.name, parentId: idOf(row.parentCode) });
              created.set(row.code, saved.id);
            } });
        }
      }
    } else if (target === 'groups') {
      for (const row of rows) {
        const code = directoryCode.safeParse(row.cell('code') ?? '');
        const label = name.safeParse(row.cell('name') ?? '');
        if (!code.success) { fail(row.line, 'invalid_code', 'Invalid group code', 'code'); continue; }
        const key = 'group:' + code.data;
        if (!label.success) { fail(row.line, 'invalid_name', 'Invalid name', 'name', key); continue; }
        if (duplicate(row.line, key)) continue;
        const existing = groupByCode.get(code.data);
        units.push(existing
          ? { line: row.line, key, depends: [], kind: existing.name === label.data ? 'unchanged' : 'update', summary: { code: code.data },
            apply: async (inner) => { await this.admin.renameGroupTx(inner, context, existing.id, label.data); } }
          : { line: row.line, key, depends: [], kind: 'create', summary: { code: code.data },
            apply: async (inner) => { await this.admin.createGroupTx(inner, context, label.data, code.data); } });
      }
    } else {
      for (const row of rows) {
        const member = existingMember(row.line, row.cell('user_code'), 'user_code');
        if (!member) continue;
        const key = 'user:' + member.code;
        if (duplicate(row.line, key)) continue;
        if (target === 'user_organizations') {
          const orgCode = row.cell('organization_code') ?? '';
          const org = orgCode ? orgByCode.get(orgCode) : undefined;
          if (orgCode && !org) { fail(row.line, 'unknown_organization', 'Unknown organization code ' + orgCode, 'organization_code', key); continue; }
          const organizationId = org?.id ?? null;
          const changed = organizationId !== member.organizationId;
          if (changed && adminReserved(row.line, member)) continue;
          units.push({ line: row.line, key, depends: [], kind: changed ? 'update' : 'unchanged', summary: { code: member.code, organizationCode: orgCode || null },
            apply: async (inner) => { await this.admin.updateUserTx(inner, context, member.id, { organizationId }); } });
        } else if (target === 'user_groups') {
          const codes = (row.cell('group_codes') ?? '').split(';').map((part) => part.trim()).filter(Boolean);
          const unknownGroups = codes.filter((code) => !groupByCode.has(code));
          if (unknownGroups.length) { fail(row.line, 'unknown_group', 'Unknown group code ' + unknownGroups.join(';'), 'group_codes', key); continue; }
          const wanted = [...new Set(codes.map((code) => groupByCode.get(code)!.id))].sort();
          const current = (await tx.select({ groupId: groupMembers.groupId }).from(groupMembers)
            .where(and(eq(groupMembers.tenantId, context.tenantId), eq(groupMembers.userId, member.id)))).map(({ groupId }) => groupId).sort();
          const changed = wanted.join() !== current.join();
          if (changed && adminReserved(row.line, member)) continue;
          units.push({ line: row.line, key, depends: [], kind: changed ? 'update' : 'unchanged', summary: { code: member.code, groupCodes: codes },
            apply: async (inner) => { await this.admin.setUserGroupsTx(inner, context, member.id, wanted); } });
        } else {
          const values = {
            canCreateApps: flag(row.cell('can_create_apps')), canManageRecycleBin: flag(row.cell('can_manage_recycle_bin')),
            canReadArchivedFields: flag(row.cell('can_read_archived_fields')),
          };
          const invalid = Object.entries(values).filter(([, value]) => value === null).map(([column]) => column);
          if (invalid.length) { fail(row.line, 'invalid_flag', 'Use true or false', invalid.join(','), key); continue; }
          const patch = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as z.infer<typeof tenantHttp.servicesInput>;
          const changed = Object.entries(patch).some(([column, value]) => member[column as keyof typeof member] !== value);
          if (changed && adminReserved(row.line, member)) continue;
          units.push({ line: row.line, key, depends: [], kind: changed ? 'update' : 'unchanged', summary: { code: member.code, services: patch },
            apply: async (inner) => { await this.admin.setUserServicesTx(inner, context, member.id, patch); } });
        }
      }
    }
    const counts = {
      rows: rows.length, create: units.filter(({ kind }) => kind === 'create').length,
      update: units.filter(({ kind }) => kind === 'update').length, unchanged: units.filter(({ kind }) => kind === 'unchanged').length,
      error: errors.length,
    };
    // The digest binds an execution to the impact the administrator saw:
    // it covers every planned unit and every row error, never passwords.
    const impactDigest = sha256(JSON.stringify({
      target, units: units.map(({ line, key, kind, depends, summary }) => ({ line, key, kind, depends, summary })),
      errors: errors.map(({ line, code, column }) => ({ line, code, column })),
    }));
    return { units, errors, impactDigest, counts };
  }

  private jobView(job: typeof directoryCsvJobs.$inferSelect, extra: Record<string, unknown> = {}) {
    return {
      jobId: job.id, target: job.target, status: job.status, mode: job.mode, requestKey: job.requestKey,
      impactDigest: job.impactDigest, preview: job.preview, errors: job.errors, result: job.result,
      createdAt: job.createdAt, expiresAt: job.expiresAt, executedAt: job.executedAt, ...extra,
    };
  }

  preflight(context: TenantContext, input: z.infer<typeof csvPreflight>) {
    const contentSha256 = sha256(input.content);
    return this.admin.withAdministration(context, async (tx, settings) => {
      if (input.requestKey) {
        const [prior] = await tx.select().from(directoryCsvJobs).where(and(eq(directoryCsvJobs.tenantId, context.tenantId),
          eq(directoryCsvJobs.requestKey, input.requestKey)));
        if (prior) {
          // Duplicate submission: the same request key returns the job it
          // created; a different file under the same key is refused.
          if (prior.contentSha256 !== contentSha256 || prior.target !== input.target) {
            throw new ConflictException({ code: 'csv_request_key_reused', message: 'The request key was already used for different content' });
          }
          return this.jobView(prior, { replayed: true });
        }
      }
      const plan = await this.plan(tx, context, settings, input.target, input.content);
      const [job] = await tx.insert(directoryCsvJobs).values({
        tenantId: context.tenantId, target: input.target, requestKey: input.requestKey ?? null, contentSha256,
        impactDigest: plan.impactDigest,
        preview: { counts: plan.counts, rows: plan.units.map(({ line, key, kind, depends, summary }) => ({ line, key, kind, depends, summary })) },
        errors: plan.errors.map(({ key: _key, ...error }) => error), createdBy: context.userId,
        expiresAt: new Date(Date.now() + JOB_TTL_MS).toISOString(),
      }).returning();
      await writeTenantAudit(tx, context, 'directory.csv.preflight', 'directory_csv_job', job.id,
        { target: input.target, counts: plan.counts, contentSha256 });
      return this.jobView(job, { replayed: false });
    });
  }

  job(context: TenantContext, id: string) {
    return this.admin.withAdministration(context, async (tx) => this.jobView(await this.jobRow(tx, context, id)));
  }

  private async jobRow(tx: TenantTransaction, context: TenantContext, id: string, lock = false) {
    const query = tx.select().from(directoryCsvJobs).where(and(eq(directoryCsvJobs.tenantId, context.tenantId), eq(directoryCsvJobs.id, id)));
    const [job] = lock ? await query.for('update') : await query;
    if (!job) throw new NotFoundException();
    return job;
  }

  async errorsCsv(context: TenantContext, id: string) {
    const job = await this.admin.withAdministration(context, (tx) => this.jobRow(tx, context, id));
    const errors = job.errors as RowError[];
    return stringify([['line', 'column', 'code', 'message'], ...errors.map((error) => [String(error.line), error.column ?? '', error.code, error.message])],
      { escape_formulas: true });
  }

  /**
   * Closure ③. Default mode is atomic: any hard error (validation or write)
   * rolls back the whole file and returns the row-level error list. Partial
   * mode must be chosen explicitly; each row is one atomic unit (savepoint)
   * and a unit whose dependency failed is not written. Re-executing a
   * finished job replays its stored result (idempotent retry) and never
   * writes twice.
   */
  async execute(context: TenantContext, id: string, input: z.infer<typeof csvExecute>) {
    const mode = input.mode ?? 'atomic';
    try {
      return await this.admin.withAdministration(context, async (tx, settings) => {
        const job = await this.jobRow(tx, context, id, true);
        if (job.contentSha256 !== sha256(input.content)) {
          throw new ConflictException({ code: 'csv_content_mismatch', message: 'The content differs from the previewed file' });
        }
        if (job.status === 'completed' || job.status === 'completed_with_errors') return this.jobView(job, { replayed: true });
        if (job.status === 'failed') throw new ConflictException({ code: 'csv_job_failed', message: 'This job was rejected; run a new preflight' });
        if (new Date(job.expiresAt).getTime() <= Date.now()) throw new ConflictException({ code: 'csv_job_expired', message: 'The preview expired; run a new preflight' });
        if (input.impactDigest !== job.impactDigest) {
          throw new ConflictException({ code: 'csv_preview_not_confirmed', message: 'Confirm the current preview before executing' });
        }
        const plan = await this.plan(tx, context, settings, job.target, input.content);
        if (plan.impactDigest !== job.impactDigest) {
          throw new ConflictException({ code: 'csv_preview_stale', message: 'Directory data changed since the preview; run a new preflight' });
        }
        if (mode === 'atomic' && plan.errors.length) throw new CsvAbort(plan.errors);
        const errors: RowError[] = plan.errors.map(({ key: _key, ...error }) => error);
        const failed = new Set(plan.errors.flatMap(({ key }) => key ? [key] : []));
        let applied = 0;
        for (const unit of plan.units) {
          if (unit.kind === 'unchanged') continue;
          if (unit.depends.some((key) => failed.has(key))) {
            errors.push({ line: unit.line, code: 'dependency_failed', message: 'Not written because a row it depends on failed' });
            failed.add(unit.key);
            continue;
          }
          try {
            await tx.transaction((inner) => unit.apply(inner as unknown as TenantTransaction));
            applied += 1;
          } catch (error) {
            errors.push(errorOf(unit.line, error));
            failed.add(unit.key);
          }
        }
        if (mode === 'atomic' && errors.length) throw new CsvAbort(errors);
        errors.sort((a, b) => a.line - b.line);
        const status = errors.length ? 'completed_with_errors' as const : 'completed' as const;
        const result = { mode, applied, unchanged: plan.counts.unchanged, failed: errors.length };
        const [done] = await tx.update(directoryCsvJobs).set({
          status, mode, errors, result, executedBy: context.userId, executedAt: new Date().toISOString(),
        }).where(and(eq(directoryCsvJobs.tenantId, context.tenantId), eq(directoryCsvJobs.id, id))).returning();
        await writeTenantAudit(tx, context, 'directory.csv.executed', 'directory_csv_job', id, { target: job.target, status, ...result });
        return this.jobView(done, { replayed: false });
      });
    } catch (error) {
      if (!(error instanceof CsvAbort)) throw error;
      // Nothing of the file was written (the transaction rolled back); the
      // rejection and its row errors are recorded for the error download.
      const errors = error.errors.sort((a, b) => a.line - b.line);
      await this.admin.withAdministration(context, async (tx) => {
        const job = await this.jobRow(tx, context, id, true);
        if (job.status !== 'previewed') return;
        await tx.update(directoryCsvJobs).set({
          status: 'failed', mode, errors, result: { mode, applied: 0, failed: errors.length }, executedBy: context.userId,
          executedAt: new Date().toISOString(),
        }).where(and(eq(directoryCsvJobs.tenantId, context.tenantId), eq(directoryCsvJobs.id, id)));
        await writeTenantAudit(tx, context, 'directory.csv.rejected', 'directory_csv_job', id, { target: job.target, mode, failed: errors.length });
      });
      throw new UnprocessableEntityException({ code: 'csv_atomic_rejected', jobId: id, message: 'Nothing was written: the file has errors', errors });
    }
  }

  exportCsv(context: TenantContext, target: DirectoryCsvTarget) {
    return this.admin.withAdministration(context, async (tx) => {
      const header = directoryCsvFormats[target].columns;
      let rows: string[][] = [];
      if (target === 'organizations') {
        rows = (await this.admin.directoryOrganizationsTx(tx, context)).map((org) => [org.code, org.name, org.parentCode ?? '']);
      } else if (target === 'groups') {
        rows = (await this.admin.directoryGroupsTx(tx, context)).map((group) => [group.code, group.name]);
      } else {
        const all = [];
        for (let offset = 0; ; offset += 100) {
          const page = await this.admin.directoryUsersTx(tx, context, { offset, size: 100 });
          all.push(...page);
          if (page.length < 100) break;
        }
        const coded = all.filter(({ code }) => code);
        rows = coded.map((user) => target === 'users' ? [user.code!, user.email, user.name ?? '', '', user.primaryOrganization?.code ?? '']
          : target === 'user_organizations' ? [user.code!, user.primaryOrganization?.code ?? '']
            : target === 'user_groups' ? [user.code!, user.groups.map(({ code }) => code).join(';')]
              : [user.code!, String(user.services.canCreateApps), String(user.services.canManageRecycleBin), String(user.services.canReadArchivedFields)]);
      }
      await writeTenantAudit(tx, context, 'directory.csv.exported', 'tenant', context.tenantId, { target, rows: rows.length });
      return stringify([header, ...rows], { escape_formulas: true });
    });
  }
}

/**
 * Canonical User API (internal id axis). Authentication (U-06 order):
 * directory API token (Bearer sbd1_) > password (not provided, refused
 * explicitly) > administrator session. sb1_ application tokens never reach
 * these handlers (no application action is declared).
 */
@ApiTags('directory (User API)')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('directory')
export class DirectoryController {
  constructor(private readonly admin: TenantAdminService, private readonly csv: DirectoryCsvService,
    private readonly profileFields: ProfileFieldService) {}

  @Get('users') @AllowDirectoryScope('directory.users.read')
  listUsers(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    const input = parseInput(listQuery, query ?? {});
    return this.admin.withAdministration(context, async (tx) => ({ users: await this.admin.directoryUsersTx(tx, context, {
      ids: csvList(input.ids, identifier), codes: csvList(input.codes, anyCode), offset: input.offset, size: input.size,
    }) }));
  }

  @Post('users') @AllowDirectoryScope('directory.users.write')
  async createUser(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const input = parseInput(tenantHttp.newUser, body);
    return this.admin.withAdministration(context, async (tx, settings) => {
      const created = await this.admin.createUserTx(tx, context, settings, input);
      return this.admin.directoryUserTx(tx, context, created.id);
    });
  }

  @Get('users/:id') @AllowDirectoryScope('directory.users.read')
  getUser(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    // X-S7: the directory view carries the member's custom profile
    // fields. The directory credential is a management credential, so
    // PRIVATE values are included (docs/profile-fields.md).
    return this.admin.withAdministration(context, async (tx) => {
      const user = await this.admin.directoryUserTx(tx, context, parseInput(identifier, id));
      return { ...user, customFields: await this.profileFields.directoryProfileTx(tx, context, user.id) };
    });
  }

  @Patch('users/:id') @AllowDirectoryScope('directory.users.write')
  updateUser(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    const userId = parseInput(identifier, id);
    const input = parseInput(userPatch, body);
    return this.admin.withAdministration(context, async (tx) => {
      await this.admin.updateUserTx(tx, context, userId, input);
      return this.admin.directoryUserTx(tx, context, userId);
    });
  }

  /** DELETE = deactivation (closure ②); never a physical deletion. */
  @Delete('users/:id') @AllowDirectoryScope('directory.users.write')
  deleteUser(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.admin.disable(context, parseInput(identifier, id));
  }

  @Post('users/:id/deactivate') @AllowDirectoryScope('directory.users.write')
  deactivate(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.admin.disable(context, parseInput(identifier, id));
  }

  @Post('users/:id/reactivate') @AllowDirectoryScope('directory.users.write')
  reactivate(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.admin.reactivate(context, parseInput(identifier, id));
  }

  @Put('users/:id/code') @AllowDirectoryScope('directory.users.write')
  changeUserCode(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    const input = parseInput(userCodeChange, body);
    return this.admin.changeCode(context, 'user', parseInput(identifier, id), input.expectedCode, input.newCode);
  }

  @Get('users/:id/organization') @AllowDirectoryScope('directory.users.read')
  userOrganization(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.admin.withAdministration(context, async (tx) => {
      const found = await this.admin.directoryUserTx(tx, context, parseInput(identifier, id));
      return { userId: found.id, organization: found.primaryOrganization };
    });
  }

  @Put('users/:id/organization') @AllowDirectoryScope('directory.users.write')
  setUserOrganization(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    const userId = parseInput(identifier, id);
    const input = parseInput(userOrganization, body);
    return this.admin.withAdministration(context, async (tx) => {
      await this.admin.updateUserTx(tx, context, userId, { organizationId: input.organizationId });
      return { userId, organization: (await this.admin.directoryUserTx(tx, context, userId)).primaryOrganization };
    });
  }

  @Get('users/:id/groups') @AllowDirectoryScope('directory.users.read')
  userGroupsOf(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.admin.withAdministration(context, async (tx) => {
      const found = await this.admin.directoryUserTx(tx, context, parseInput(identifier, id));
      return { userId: found.id, groups: found.groups };
    });
  }

  @Put('users/:id/groups') @AllowDirectoryScope('directory.users.write')
  setUserGroups(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    const userId = parseInput(identifier, id);
    const input = parseInput(userGroups, body);
    return this.admin.withAdministration(context, async (tx) => {
      await this.admin.setUserGroupsTx(tx, context, userId, input.groupIds);
      return { userId, groups: (await this.admin.directoryUserTx(tx, context, userId)).groups };
    });
  }

  @Get('users/:id/services') @AllowDirectoryScope('directory.users.read')
  userServices(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.admin.withAdministration(context, async (tx) => {
      const found = await this.admin.directoryUserTx(tx, context, parseInput(identifier, id));
      return { userId: found.id, services: found.services };
    });
  }

  @Put('users/:id/services') @AllowDirectoryScope('directory.users.write')
  setUserServices(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    const userId = parseInput(identifier, id);
    const input = parseInput(tenantHttp.servicesInput, body);
    return this.admin.withAdministration(context, (tx) => this.admin.setUserServicesTx(tx, context, userId, input));
  }

  @Get('organizations') @AllowDirectoryScope('directory.organizations.read')
  listOrganizations(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    const input = parseInput(listQuery, query ?? {});
    return this.admin.withAdministration(context, async (tx) => ({ organizations: await this.admin.directoryOrganizationsTx(tx, context, {
      ids: csvList(input.ids, identifier), codes: csvList(input.codes, anyCode),
    }) }));
  }

  @Post('organizations') @AllowDirectoryScope('directory.organizations.write')
  createOrganization(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.admin.saveOrganization(context, undefined, parseInput(tenantHttp.organizationCreate, body));
  }

  @Get('organizations/:id') @AllowDirectoryScope('directory.organizations.read')
  getOrganization(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.admin.withAdministration(context, async (tx) => {
      const [found] = await this.admin.directoryOrganizationsTx(tx, context, { ids: [parseInput(identifier, id)] });
      if (!found) throw new NotFoundException();
      return found;
    });
  }

  @Put('organizations/:id') @AllowDirectoryScope('directory.organizations.write')
  updateOrganization(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    return this.admin.saveOrganization(context, parseInput(identifier, id), parseInput(tenantHttp.organization, body));
  }

  /** Protected removal: refused while members, child organizations or references exist. */
  @Delete('organizations/:id') @AllowDirectoryScope('directory.organizations.write')
  deleteOrganization(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.admin.deleteOrganization(context, parseInput(identifier, id));
  }

  @Put('organizations/:id/code') @AllowDirectoryScope('directory.organizations.write')
  changeOrganizationCode(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    const input = parseInput(tenantHttp.codeChange, body);
    return this.admin.changeCode(context, 'organization', parseInput(identifier, id), input.expectedCode, input.newCode);
  }

  @Get('organizations/:id/users') @AllowDirectoryScope('directory.organizations.read')
  organizationUsers(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Query() query: unknown) {
    const input = parseInput(listQuery.pick({ offset: true, size: true }), query ?? {});
    return this.admin.withAdministration(context, async (tx) => ({
      users: await this.admin.directoryUsersTx(tx, context, { organizationId: parseInput(identifier, id), ...input }),
    }));
  }

  @Get('groups') @AllowDirectoryScope('directory.groups.read')
  listGroups(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    const input = parseInput(listQuery, query ?? {});
    return this.admin.withAdministration(context, async (tx) => ({ groups: await this.admin.directoryGroupsTx(tx, context, {
      ids: csvList(input.ids, identifier), codes: csvList(input.codes, anyCode),
    }) }));
  }

  @Post('groups') @AllowDirectoryScope('directory.groups.write')
  createGroup(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const input = parseInput(tenantHttp.groupCreate, body);
    return this.admin.createGroup(context, input.name, input.code);
  }

  @Get('groups/:id') @AllowDirectoryScope('directory.groups.read')
  getGroup(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.admin.withAdministration(context, async (tx) => {
      const [found] = await this.admin.directoryGroupsTx(tx, context, { ids: [parseInput(identifier, id)] });
      if (!found) throw new NotFoundException();
      return found;
    });
  }

  @Patch('groups/:id') @AllowDirectoryScope('directory.groups.write')
  renameGroup(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    return this.admin.renameGroup(context, parseInput(identifier, id), parseInput(tenantHttp.groupInput, body).name);
  }

  /** Protected removal: refused while members or references exist. */
  @Delete('groups/:id') @AllowDirectoryScope('directory.groups.write')
  deleteGroup(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.admin.deleteGroup(context, parseInput(identifier, id));
  }

  @Put('groups/:id/code') @AllowDirectoryScope('directory.groups.write')
  changeGroupCode(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    const input = parseInput(tenantHttp.codeChange, body);
    return this.admin.changeCode(context, 'group', parseInput(identifier, id), input.expectedCode, input.newCode);
  }

  @Get('groups/:id/users') @AllowDirectoryScope('directory.groups.read')
  groupUsersOf(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Query() query: unknown) {
    const input = parseInput(listQuery.pick({ offset: true, size: true }), query ?? {});
    return this.admin.withAdministration(context, async (tx) => ({
      users: await this.admin.directoryUsersTx(tx, context, { groupId: parseInput(identifier, id), ...input }),
    }));
  }

  @Put('groups/:id/users') @AllowDirectoryScope('directory.groups.write')
  setGroupUsers(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    const groupId = parseInput(identifier, id);
    const input = parseInput(groupUsers, body);
    return this.admin.withAdministration(context, (tx) => this.admin.setGroupUsersTx(tx, context, groupId, input.userIds));
  }

  @Get('csv/formats') @AllowDirectoryScope('directory.csv.import')
  csvFormats() {
    return this.csv.format();
  }

  @Get('csv/export') @AllowDirectoryScope('directory.csv.export')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  csvExport(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    return this.csv.exportCsv(context, parseInput(csvExportQuery, query ?? {}).target);
  }

  @Post('csv/preflight') @AllowDirectoryScope('directory.csv.import')
  csvPreflightJob(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.csv.preflight(context, parseInput(csvPreflight, body));
  }

  @Get('csv/jobs/:id') @AllowDirectoryScope('directory.csv.import')
  csvJob(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.csv.job(context, parseInput(identifier, id));
  }

  @Get('csv/jobs/:id/errors') @AllowDirectoryScope('directory.csv.import')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  csvErrors(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string) {
    return this.csv.errorsCsv(context, parseInput(identifier, id));
  }

  @Post('csv/jobs/:id/execute') @AllowDirectoryScope('directory.csv.import') @HttpCode(200)
  csvExecuteJob(@AuthenticatedTenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    return this.csv.execute(context, parseInput(identifier, id), parseInput(csvExecute, body));
  }
}

/**
 * kintone migration compatibility adapter (closure ①): accepts the official
 * code parameters, resolves them to internal ids and delegates to the same
 * TenantAdminService operations. Multi-item requests are atomic (one
 * administration transaction). Coverage: docs/user-api.md.
 */
@ApiTags('directory (kintone compatibility)')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('directory/compat/v1')
export class DirectoryCompatController {
  constructor(private readonly admin: TenantAdminService) {}

  private view(entry: Awaited<ReturnType<TenantAdminService['directoryUsersTx']>>[number]) {
    return {
      id: entry.id, code: entry.code, name: entry.name, email: entry.email, valid: entry.valid, status: entry.status,
      primaryOrganization: entry.primaryOrganization?.code ?? null,
    };
  }

  @Get('users.json') @AllowDirectoryScope('directory.users.read')
  users(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    const input = parseInput(compat.listQuery, query ?? {});
    return this.admin.withAdministration(context, async (tx) => ({ users: (await this.admin.directoryUsersTx(tx, context, {
      ids: csvList(input.ids, identifier), codes: csvList(input.codes, anyCode), offset: input.offset, size: input.size,
    })).map((entry) => this.view(entry)) }));
  }

  @Post('users.json') @AllowDirectoryScope('directory.users.write')
  addUsers(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const input = parseInput(compat.usersPost, body);
    return this.admin.withAdministration(context, async (tx, settings) => {
      const orgs = await resolveCodes(tx, context, 'organization', input.users.flatMap(({ primaryOrganization }) => primaryOrganization ? [primaryOrganization] : []));
      const ids = [];
      for (const entry of input.users) {
        const created = await this.admin.createUserTx(tx, context, settings, {
          loginName: entry.code, email: entry.email, displayName: entry.name, password: entry.password,
          organizationId: entry.primaryOrganization ? orgs.get(entry.primaryOrganization)! : null,
        });
        ids.push({ id: created.id, code: created.loginName });
      }
      return { users: ids };
    });
  }

  @Put('users.json') @AllowDirectoryScope('directory.users.write')
  updateUsers(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const input = parseInput(compat.usersPut, body);
    return this.admin.withAdministration(context, async (tx) => {
      const ids = await resolveCodes(tx, context, 'user', input.users.map(({ code }) => code.toLowerCase()));
      const orgs = await resolveCodes(tx, context, 'organization', input.users.flatMap(({ primaryOrganization }) => primaryOrganization ? [primaryOrganization] : []));
      for (const entry of input.users) {
        await this.admin.updateUserTx(tx, context, ids.get(entry.code.toLowerCase())!, {
          displayName: entry.name,
          organizationId: entry.primaryOrganization === undefined ? undefined : entry.primaryOrganization === null ? null : orgs.get(entry.primaryOrganization)!,
        });
      }
      return { users: input.users.map(({ code }) => ({ id: ids.get(code.toLowerCase())!, code: code.toLowerCase() })) };
    });
  }

  /** Deviation from the official physical delete (frozen §9-2): deactivates the users. */
  @Delete('users.json') @AllowDirectoryScope('directory.users.write')
  deleteUsers(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const input = parseInput(compat.codesDelete, body);
    return this.admin.withAdministration(context, async (tx) => {
      const ids = await resolveCodes(tx, context, 'user', input.codes.map((code) => code.toLowerCase()));
      const results = [];
      for (const code of input.codes) results.push({ code: code.toLowerCase(), ...await this.admin.disableTx(tx, context, ids.get(code.toLowerCase())!) });
      return { semantics: 'deactivation' as const, users: results.map(({ code, status }) => ({ code, status })) };
    });
  }

  @Put('users/codes.json') @AllowDirectoryScope('directory.users.write')
  userCodes(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const input = parseInput(compat.codesPut, body);
    return this.admin.withAdministration(context, async (tx) => {
      const ids = await resolveCodes(tx, context, 'user', input.codes.map(({ currentCode }) => currentCode.toLowerCase()));
      const changed = [];
      for (const { currentCode, newCode } of input.codes) {
        const id = ids.get(currentCode.toLowerCase())!;
        changed.push(await this.admin.changeCodeTx(tx, context, 'user', id, currentCode.toLowerCase(), parseInput(loginCode, newCode)));
      }
      return { codes: changed };
    });
  }

  @Get('user/organizations.json') @AllowDirectoryScope('directory.users.read')
  userOrganizations(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    const { code } = parseInput(compat.codeQuery, query ?? {});
    return this.admin.withAdministration(context, async (tx) => {
      const found = await this.admin.directoryUserTx(tx, context, await resolveOne(tx, context, 'user', code.toLowerCase()));
      return { organizations: found.primaryOrganization ? [{ code: found.primaryOrganization.code, id: found.primaryOrganization.id }] : [] };
    });
  }

  @Put('user/organizations.json') @AllowDirectoryScope('directory.users.write')
  setUserOrganizations(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const input = parseInput(compat.userOrganizationsPut, body);
    return this.admin.withAdministration(context, async (tx) => {
      const userId = await resolveOne(tx, context, 'user', input.code.toLowerCase());
      const organizationId = input.organizations[0] ? await resolveOne(tx, context, 'organization', input.organizations[0].code) : null;
      await this.admin.updateUserTx(tx, context, userId, { organizationId });
      return { code: input.code.toLowerCase(), organizations: input.organizations };
    });
  }

  @Get('user/groups.json') @AllowDirectoryScope('directory.users.read')
  userGroups(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    const { code } = parseInput(compat.codeQuery, query ?? {});
    return this.admin.withAdministration(context, async (tx) => {
      const found = await this.admin.directoryUserTx(tx, context, await resolveOne(tx, context, 'user', code.toLowerCase()));
      return { groups: found.groups };
    });
  }

  @Put('user/groups.json') @AllowDirectoryScope('directory.users.write')
  setUserGroups(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const input = parseInput(compat.userGroupsPut, body);
    return this.admin.withAdministration(context, async (tx) => {
      const userId = await resolveOne(tx, context, 'user', input.code.toLowerCase());
      const groupIds = await resolveCodes(tx, context, 'group', input.groups.map(({ code }) => code));
      await this.admin.setUserGroupsTx(tx, context, userId, [...groupIds.values()]);
      return { code: input.code.toLowerCase(), groups: (await this.admin.directoryUserTx(tx, context, userId)).groups };
    });
  }

  @Get('user/services.json') @AllowDirectoryScope('directory.users.read')
  userServices(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    const { code } = parseInput(compat.codeQuery, query ?? {});
    return this.admin.withAdministration(context, async (tx) => ({
      services: (await this.admin.directoryUserTx(tx, context, await resolveOne(tx, context, 'user', code.toLowerCase()))).services,
    }));
  }

  @Put('user/services.json') @AllowDirectoryScope('directory.users.write')
  setUserServices(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const input = parseInput(compat.userServicesPut, body);
    return this.admin.withAdministration(context, async (tx) =>
      this.admin.setUserServicesTx(tx, context, await resolveOne(tx, context, 'user', input.code.toLowerCase()), input.services));
  }

  @Get('organizations.json') @AllowDirectoryScope('directory.organizations.read')
  organizations(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    const input = parseInput(compat.listQuery, query ?? {});
    return this.admin.withAdministration(context, async (tx) => ({ organizations: await this.admin.directoryOrganizationsTx(tx, context, {
      ids: csvList(input.ids, identifier), codes: csvList(input.codes, anyCode),
    }) }));
  }

  @Post('organizations.json') @AllowDirectoryScope('directory.organizations.write')
  addOrganizations(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const input = parseInput(compat.organizationsPost, body);
    return this.admin.withAdministration(context, async (tx) => {
      const created = [];
      for (const entry of input.organizations) {
        const parentId = entry.parentCode ? await resolveOne(tx, context, 'organization', entry.parentCode) : null;
        const saved = await this.admin.saveOrganizationTx(tx, context, undefined, { code: entry.code, name: entry.name, parentId });
        created.push({ id: saved.id, code: saved.code });
      }
      return { organizations: created };
    });
  }

  @Put('organizations.json') @AllowDirectoryScope('directory.organizations.write')
  updateOrganizations(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const input = parseInput(compat.organizationsPut, body);
    return this.admin.withAdministration(context, async (tx) => {
      const ids = await resolveCodes(tx, context, 'organization', input.organizations.map(({ code }) => code));
      for (const entry of input.organizations) {
        const id = ids.get(entry.code)!;
        const [current] = await this.admin.directoryOrganizationsTx(tx, context, { ids: [id] });
        const parentId = entry.parentCode === undefined ? current.parentId
          : entry.parentCode === null ? null : await resolveOne(tx, context, 'organization', entry.parentCode);
        await this.admin.saveOrganizationTx(tx, context, id, { name: entry.name ?? current.name, parentId });
      }
      return { organizations: input.organizations.map(({ code }) => ({ id: ids.get(code)!, code })) };
    });
  }

  @Delete('organizations.json') @AllowDirectoryScope('directory.organizations.write')
  deleteOrganizations(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const input = parseInput(compat.codesDelete, body);
    // Protected removal (refused while referenced); all codes or none.
    return this.admin.withAdministration(context, async (tx) => {
      const ids = await resolveCodes(tx, context, 'organization', input.codes);
      for (const code of input.codes) await this.admin.deleteOrganizationTx(tx, context, ids.get(code)!);
      return { deleted: input.codes };
    });
  }

  @Put('organizations/codes.json') @AllowDirectoryScope('directory.organizations.write')
  organizationCodes(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const input = parseInput(compat.codesPut, body);
    return this.admin.withAdministration(context, async (tx) => {
      const ids = await resolveCodes(tx, context, 'organization', input.codes.map(({ currentCode }) => currentCode));
      const changed = [];
      for (const { currentCode, newCode } of input.codes) {
        changed.push(await this.admin.changeCodeTx(tx, context, 'organization', ids.get(currentCode)!, currentCode, parseInput(directoryCode, newCode)));
      }
      return { codes: changed };
    });
  }

  @Get('organization/users.json') @AllowDirectoryScope('directory.organizations.read')
  organizationUsers(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    const { code } = parseInput(compat.codeQuery, query ?? {});
    return this.admin.withAdministration(context, async (tx) => ({
      users: (await this.admin.directoryUsersTx(tx, context, { organizationId: await resolveOne(tx, context, 'organization', code) }))
        .map((entry) => this.view(entry)),
    }));
  }

  @Get('groups.json') @AllowDirectoryScope('directory.groups.read')
  groups(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    const input = parseInput(compat.listQuery, query ?? {});
    return this.admin.withAdministration(context, async (tx) => ({ groups: await this.admin.directoryGroupsTx(tx, context, {
      ids: csvList(input.ids, identifier), codes: csvList(input.codes, anyCode),
    }) }));
  }

  @Post('groups.json') @AllowDirectoryScope('directory.groups.write')
  addGroups(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const input = parseInput(compat.groupsPost, body);
    return this.admin.withAdministration(context, async (tx) => {
      const created = [];
      for (const entry of input.groups) {
        const group = await this.admin.createGroupTx(tx, context, entry.name, entry.code);
        created.push({ id: group.id, code: group.code });
      }
      return { groups: created };
    });
  }

  @Put('groups.json') @AllowDirectoryScope('directory.groups.write')
  updateGroups(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const input = parseInput(compat.groupsPut, body);
    return this.admin.withAdministration(context, async (tx) => {
      const ids = await resolveCodes(tx, context, 'group', input.groups.map(({ code }) => code));
      for (const entry of input.groups) await this.admin.renameGroupTx(tx, context, ids.get(entry.code)!, entry.name);
      return { groups: input.groups.map(({ code }) => ({ id: ids.get(code)!, code })) };
    });
  }

  @Delete('groups.json') @AllowDirectoryScope('directory.groups.write')
  deleteGroups(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const input = parseInput(compat.codesDelete, body);
    return this.admin.withAdministration(context, async (tx) => {
      const ids = await resolveCodes(tx, context, 'group', input.codes);
      for (const code of input.codes) await this.admin.deleteGroupTx(tx, context, ids.get(code)!);
      return { deleted: input.codes };
    });
  }

  @Put('groups/codes.json') @AllowDirectoryScope('directory.groups.write')
  groupCodes(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const input = parseInput(compat.codesPut, body);
    return this.admin.withAdministration(context, async (tx) => {
      const ids = await resolveCodes(tx, context, 'group', input.codes.map(({ currentCode }) => currentCode));
      const changed = [];
      for (const { currentCode, newCode } of input.codes) {
        changed.push(await this.admin.changeCodeTx(tx, context, 'group', ids.get(currentCode)!, currentCode, parseInput(directoryCode, newCode)));
      }
      return { codes: changed };
    });
  }

  @Get('group/users.json') @AllowDirectoryScope('directory.groups.read')
  groupUsers(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    const { code } = parseInput(compat.codeQuery, query ?? {});
    return this.admin.withAdministration(context, async (tx) => ({
      users: (await this.admin.directoryUsersTx(tx, context, { groupId: await resolveOne(tx, context, 'group', code) })).map((entry) => this.view(entry)),
    }));
  }

  @Put('group/users.json') @AllowDirectoryScope('directory.groups.write')
  setGroupUsers(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    const input = parseInput(compat.groupUsersPut, body);
    return this.admin.withAdministration(context, async (tx) => {
      const groupId = await resolveOne(tx, context, 'group', input.code);
      const userIds = await resolveCodes(tx, context, 'user', input.users.map(({ code }) => code.toLowerCase()));
      return this.admin.setGroupUsersTx(tx, context, groupId, [...userIds.values()]);
    });
  }
}
