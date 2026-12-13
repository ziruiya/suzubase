import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException,
  Get, Injectable, NotFoundException, Param, Patch, Post, Put, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  and, asc, eq, inArray, isNull, sql, tenantMembers, tenants, userProfileFields, userProfileValues, users,
  withTenantTransaction, type ProfileFieldType, type ProfileFieldVisibility, type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import { z } from 'zod';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { identifier, parseInput, postgresErrorCode } from './validation';
import { writeTenantAudit } from './tenant-audit';

// X-S7 user profile custom fields (migration 0118; frozen basis
// BATCH2-DOCS-FREEZE s3 X-S7 + ledger rulings 2026-12-13 on
// XS7-U08-EVIDENCE-20261213; see docs/profile-fields.md).
//
// Contract highlights:
// - Types: SINGLE_LINE_TEXT / USER_SELECT are the official kintone set;
//   NUMBER / DATE are SuzuBase extensions (documented as such).
// - A field's type (and its external code) never changes after creation:
//   a SuzuBase house rule, enforced here (the update schema simply has
//   no type/code member, and the dedicated checks below reject them
//   with a stable code when a client sends them anyway).
// - visibility PUBLIC/PRIVATE: a PRIVATE value is readable only by the
//   member themself and tenant administrators.
// - user_editable is the per-field self-edit switch: when off, only an
//   administrator may write the value; when on, the member may write
//   their own value. Administrators can always write.
// - Deletion is archive-only with a reference listing first: archiving
//   a field that still holds values is blocked unless the caller
//   explicitly confirms; values are preserved in the database.
// - Only administrator-controlled USER_SELECT fields flagged
//   workflow_assignee may serve as a workflow assignee source; the
//   resolution primitive is resolveWorkflowAssignee below.

export const PROFILE_FIELD_LIMIT = 50;
// House limit for a single-line text value (no official figure exists;
// documented in docs/profile-fields.md).
export const PROFILE_TEXT_MAX_LENGTH = 1000;

const fieldName = z.string().trim().min(1).max(120)
  .refine((value) => !/[\x00-\x1f\x7f\p{Surrogate}]/u.test(value), 'Invalid name');
const fieldCode = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, 'Invalid code');
const fieldType = z.enum(['SINGLE_LINE_TEXT', 'NUMBER', 'DATE', 'USER_SELECT']);
const visibility = z.enum(['PUBLIC', 'PRIVATE']);

const createFieldInput = z.strictObject({
  code: fieldCode,
  name: fieldName,
  type: fieldType,
  visibility: visibility.optional(),
  userEditable: z.boolean().optional(),
  workflowAssignee: z.boolean().optional(),
});
const updateFieldInput = z.strictObject({
  name: fieldName.optional(),
  visibility: visibility.optional(),
  userEditable: z.boolean().optional(),
  workflowAssignee: z.boolean().optional(),
});
const reorderInput = z.strictObject({ fieldIds: z.array(identifier).min(1).max(PROFILE_FIELD_LIMIT) });
const archiveInput = z.strictObject({ confirm: z.boolean().optional() });
const valueInput = z.strictObject({ value: z.unknown() });

type FieldRow = typeof userProfileFields.$inferSelect;
type ValueRow = typeof userProfileValues.$inferSelect;

function fieldView(row: FieldRow) {
  return {
    id: row.id, code: row.code, name: row.name, type: row.fieldType,
    visibility: row.visibility, userEditable: row.userEditable,
    workflowAssignee: row.workflowAssignee, displayOrder: row.displayOrder,
    archived: row.archivedAt !== null, archivedAt: row.archivedAt,
    createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}

// The stored value rendered per type. USER_SELECT follows the official
// shape (an object carrying the selected user's code and name); the
// code is the directory code, i.e. the login name (the standing
// directory mapping in TenantAdminService.directoryUsersTx).
function valueView(row: FieldRow, value: ValueRow | undefined,
  selectedUser?: { id: string; loginName: string | null; displayName: string | null }) {
  let rendered: unknown = null;
  if (value) {
    if (row.fieldType === 'SINGLE_LINE_TEXT') rendered = value.valueText;
    else if (row.fieldType === 'NUMBER') rendered = value.valueNumber;
    else if (row.fieldType === 'DATE') rendered = value.valueDate;
    else if (row.fieldType === 'USER_SELECT' && value.valueUserId) {
      rendered = selectedUser
        ? { userId: selectedUser.id, code: selectedUser.loginName, name: selectedUser.displayName }
        : { userId: value.valueUserId, code: null, name: null };
    }
  }
  return {
    fieldId: row.id, code: row.code, name: row.name, type: row.fieldType,
    visibility: row.visibility, userEditable: row.userEditable, value: rendered,
  };
}

const NUMBER_PATTERN = /^-?(0|[1-9]\d{0,27})(\.\d{1,10})?$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

// Validates one raw value against the field type and returns the
// storage columns to write (all null = clear the value).
async function validateValue(tx: TenantTransaction, context: TenantContext,
  field: FieldRow, raw: unknown): Promise<{ text: string | null; number: string | null; date: string | null; userId: string | null }> {
  const empty = { text: null, number: null, date: null, userId: null };
  if (raw === null || raw === undefined) return empty;
  if (field.fieldType === 'SINGLE_LINE_TEXT') {
    if (typeof raw !== 'string' || raw.length > PROFILE_TEXT_MAX_LENGTH
      || /[\x00-\x1f\x7f\p{Surrogate}]/u.test(raw)) {
      throw new BadRequestException({ field: 'value', code: 'profile_value_invalid', message: 'Value is not a valid single-line text' });
    }
    return { ...empty, text: raw };
  }
  if (field.fieldType === 'NUMBER') {
    const text = typeof raw === 'number' ? String(raw) : raw;
    if (typeof text !== 'string' || !NUMBER_PATTERN.test(text) || !Number.isFinite(Number(text))) {
      throw new BadRequestException({ field: 'value', code: 'profile_value_invalid', message: 'Value is not a valid number' });
    }
    return { ...empty, number: text };
  }
  if (field.fieldType === 'DATE') {
    const match = typeof raw === 'string' ? DATE_PATTERN.exec(raw) : null;
    if (!match) {
      throw new BadRequestException({ field: 'value', code: 'profile_value_invalid', message: 'Value is not a valid date' });
    }
    const parsed = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
    if (parsed.getUTCFullYear() !== Number(match[1]) || parsed.getUTCMonth() !== Number(match[2]) - 1
      || parsed.getUTCDate() !== Number(match[3])) {
      throw new BadRequestException({ field: 'value', code: 'profile_value_invalid', message: 'Value is not a valid date' });
    }
    return { ...empty, date: raw as string };
  }
  // USER_SELECT: the value names a member of the same tenant (by user id
  // or by directory code / login name). Disabled members and the system
  // principal cannot be newly selected; an existing value is untouched.
  const selectedId = typeof raw === 'string' ? raw
    : (typeof raw === 'object' && raw !== null && 'userId' in raw ? String((raw as { userId: unknown }).userId) : null);
  if (!selectedId) {
    throw new BadRequestException({ field: 'value', code: 'profile_value_invalid', message: 'Value does not name a user' });
  }
  const [selected] = await tx.select({ id: users.id }).from(users)
    .innerJoin(tenantMembers, and(eq(tenantMembers.tenantId, users.tenantId), eq(tenantMembers.userId, users.id)))
    .where(and(eq(users.tenantId, context.tenantId),
      sql`(${users.id}::text = ${selectedId} OR ${users.loginName} = ${selectedId})`,
      eq(tenantMembers.memberKind, 'member'), sql`${users.principalType} <> 'system'`));
  if (!selected) {
    throw new BadRequestException({ field: 'value', code: 'profile_value_invalid', message: 'Selected user is not a member of this tenant' });
  }
  const [member] = await tx.select({ disabledAt: tenantMembers.disabledAt }).from(tenantMembers)
    .where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, selected.id)));
  if (member?.disabledAt) {
    throw new BadRequestException({ field: 'value', code: 'profile_value_invalid', message: 'Selected user is disabled' });
  }
  return { ...empty, userId: selected.id };
}

@Injectable()
export class ProfileFieldService {
  // Same administrator gate as TenantAdminService.run: tenant row lock +
  // isAdmin + not disabled.
  private adminTx<T>(context: TenantContext,
    operation: (tx: TenantTransaction) => Promise<T>): Promise<T> {
    return withTenantTransaction(context, async (tx) => {
      const [settings] = await tx.select().from(tenants).where(eq(tenants.id, context.tenantId)).for('update');
      const [member] = await tx.select().from(tenantMembers).where(and(
        eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId)));
      if (!settings || !member?.isAdmin || member.disabledAt) throw new ForbiddenException('无权限');
      return operation(tx);
    });
  }

  private memberTx<T>(context: TenantContext,
    operation: (tx: TenantTransaction, viewer: { isAdmin: boolean }) => Promise<T>): Promise<T> {
    return withTenantTransaction(context, async (tx) => {
      const [member] = await tx.select().from(tenantMembers).where(and(
        eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId)));
      if (!member || member.disabledAt) throw new ForbiddenException('无权限');
      return operation(tx, { isAdmin: Boolean(member.isAdmin) });
    });
  }

  private async fieldById(tx: TenantTransaction, context: TenantContext, fieldId: string) {
    const [field] = await tx.select().from(userProfileFields)
      .where(and(eq(userProfileFields.tenantId, context.tenantId), eq(userProfileFields.id, fieldId)));
    if (!field) throw new NotFoundException();
    return field;
  }

  // ---- administrator definition surface --------------------------------

  listFields(context: TenantContext) {
    return this.adminTx(context, async (tx) => ({
      fields: (await tx.select().from(userProfileFields)
        .where(eq(userProfileFields.tenantId, context.tenantId))
        .orderBy(asc(userProfileFields.displayOrder), asc(userProfileFields.createdAt))).map(fieldView),
    }));
  }

  async createField(context: TenantContext, input: z.infer<typeof createFieldInput>) {
    if (input.workflowAssignee && input.type !== 'USER_SELECT') {
      throw new BadRequestException({ field: 'workflowAssignee', code: 'profile_field_assignee_type', message: 'Only USER_SELECT fields can be a workflow assignee source' });
    }
    try {
      return await this.adminTx(context, async (tx) => {
        const active = await tx.select({ id: userProfileFields.id }).from(userProfileFields)
          .where(and(eq(userProfileFields.tenantId, context.tenantId), isNull(userProfileFields.archivedAt)));
        if (active.length >= PROFILE_FIELD_LIMIT) {
          throw new BadRequestException({ field: 'code', code: 'profile_field_limit', message: 'Profile field limit reached' });
        }
        const [max] = await tx.select({ order: sql<number | null>`max(${userProfileFields.displayOrder})` })
          .from(userProfileFields).where(eq(userProfileFields.tenantId, context.tenantId));
        const [created] = await tx.insert(userProfileFields).values({
          tenantId: context.tenantId, code: input.code, name: input.name, fieldType: input.type,
          visibility: input.visibility ?? 'PUBLIC', userEditable: input.userEditable ?? true,
          workflowAssignee: input.workflowAssignee ?? false,
          displayOrder: (max?.order ?? 0) + 1,
          createdBy: context.userId, updatedBy: context.userId,
        }).returning();
        await writeTenantAudit(tx, context, 'profile_field.created', 'profile_field', created.id,
          { code: created.code, type: created.fieldType, visibility: created.visibility });
        return fieldView(created);
      });
    } catch (error) {
      if (postgresErrorCode(error) === '23505') {
        throw new ConflictException({ field: 'code', code: 'profile_field_code_taken', message: 'A profile field with this code already exists' });
      }
      throw error;
    }
  }

  // Type and code are immutable (house rule): an update carrying either
  // is rejected with the stable house code, before schema validation.
  assertMutableShape(rawBody: unknown) {
    if (rawBody !== null && typeof rawBody === 'object'
      && ('type' in (rawBody as Record<string, unknown>) || 'fieldType' in (rawBody as Record<string, unknown>)
        || 'code' in (rawBody as Record<string, unknown>))) {
      throw new BadRequestException({ field: 'type', code: 'profile_field_type_immutable', message: 'A profile field type and code cannot be changed after creation' });
    }
  }

  async updateField(context: TenantContext, fieldId: string, input: z.infer<typeof updateFieldInput>, rawBody: unknown) {
    this.assertMutableShape(rawBody);
    return this.adminTx(context, async (tx) => {
      const field = await this.fieldById(tx, context, fieldId);
      if (field.archivedAt) throw new BadRequestException({ field: 'id', code: 'profile_field_archived', message: 'Archived fields cannot be edited' });
      if (input.workflowAssignee && field.fieldType !== 'USER_SELECT') {
        throw new BadRequestException({ field: 'workflowAssignee', code: 'profile_field_assignee_type', message: 'Only USER_SELECT fields can be a workflow assignee source' });
      }
      const [updated] = await tx.update(userProfileFields).set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
        ...(input.userEditable !== undefined ? { userEditable: input.userEditable } : {}),
        ...(input.workflowAssignee !== undefined ? { workflowAssignee: input.workflowAssignee } : {}),
        updatedBy: context.userId, updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(userProfileFields.tenantId, context.tenantId), eq(userProfileFields.id, fieldId))).returning();
      await writeTenantAudit(tx, context, 'profile_field.updated', 'profile_field', fieldId,
        { code: field.code, changes: Object.keys(input) });
      return fieldView(updated);
    });
  }

  reorderFields(context: TenantContext, input: z.infer<typeof reorderInput>) {
    return this.adminTx(context, async (tx) => {
      const active = await tx.select().from(userProfileFields)
        .where(and(eq(userProfileFields.tenantId, context.tenantId), isNull(userProfileFields.archivedAt)));
      const wanted = new Set(input.fieldIds);
      if (wanted.size !== input.fieldIds.length || wanted.size !== active.length
        || active.some((field) => !wanted.has(field.id))) {
        throw new BadRequestException({ field: 'fieldIds', code: 'profile_field_reorder_set', message: 'Reorder must list every active field exactly once' });
      }
      for (const [index, id] of input.fieldIds.entries()) {
        await tx.update(userProfileFields).set({ displayOrder: index + 1, updatedBy: context.userId, updatedAt: sql`clock_timestamp()` })
          .where(and(eq(userProfileFields.tenantId, context.tenantId), eq(userProfileFields.id, id)));
      }
      await writeTenantAudit(tx, context, 'profile_field.reordered', 'profile_field', undefined,
        { count: input.fieldIds.length });
      return { fields: (await tx.select().from(userProfileFields)
        .where(and(eq(userProfileFields.tenantId, context.tenantId), isNull(userProfileFields.archivedAt)))
        .orderBy(asc(userProfileFields.displayOrder))).map(fieldView) };
    });
  }

  async fieldReferences(context: TenantContext, fieldId: string) {
    return this.adminTx(context, async (tx) => {
      const field = await this.fieldById(tx, context, fieldId);
      return { field: fieldView(field), references: await this.referencesTx(tx, context, field) };
    });
  }

  private async referencesTx(tx: TenantTransaction, context: TenantContext, field: FieldRow) {
    const holders = await tx.select({ userId: userProfileValues.userId }).from(userProfileValues)
      .where(and(eq(userProfileValues.tenantId, context.tenantId), eq(userProfileValues.fieldId, field.id)));
    return {
      valueCount: holders.length,
      holderUserIds: holders.map(({ userId }) => userId),
      workflowAssignee: field.workflowAssignee,
    };
  }

  async archiveField(context: TenantContext, fieldId: string, input: z.infer<typeof archiveInput>) {
    return this.adminTx(context, async (tx) => {
      const field = await this.fieldById(tx, context, fieldId);
      if (field.archivedAt) return fieldView(field);
      const references = await this.referencesTx(tx, context, field);
      if (references.valueCount > 0 && input.confirm !== true) {
        throw new ConflictException({ code: 'profile_field_referenced', message: 'Field still holds values; review the references and confirm to archive', references });
      }
      const [archived] = await tx.update(userProfileFields).set({
        archivedAt: sql`clock_timestamp()`, archivedBy: context.userId,
        updatedBy: context.userId, updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(userProfileFields.tenantId, context.tenantId), eq(userProfileFields.id, fieldId))).returning();
      await writeTenantAudit(tx, context, 'profile_field.archived', 'profile_field', fieldId,
        { code: field.code, valueCount: references.valueCount, confirmed: input.confirm === true });
      return fieldView(archived);
    });
  }

  // ---- value surface ----------------------------------------------------

  // Viewer-relative profile read: self and administrators see every
  // active field; any other member sees PUBLIC fields only (a PRIVATE
  // field does not appear at all).
  profileFor(context: TenantContext, targetUserId: string) {
    return this.memberTx(context, async (tx, viewer) => {
      const [target] = await tx.select({ id: users.id }).from(users)
        .innerJoin(tenantMembers, and(eq(tenantMembers.tenantId, users.tenantId), eq(tenantMembers.userId, users.id)))
        .where(and(eq(users.tenantId, context.tenantId), eq(users.id, targetUserId), sql`${users.principalType} <> 'system'`));
      if (!target) throw new NotFoundException();
      const seeAll = viewer.isAdmin || context.userId === targetUserId;
      return { userId: targetUserId, fields: await this.valuesTx(tx, context, targetUserId, seeAll) };
    });
  }

  // Directory (management credential) read: the full active set,
  // PRIVATE included -- the directory token is a management credential
  // in the common-administrator position (docs/profile-fields.md).
  directoryProfileTx(tx: TenantTransaction, context: TenantContext, targetUserId: string) {
    return this.valuesTx(tx, context, targetUserId, true);
  }

  private async valuesTx(tx: TenantTransaction, context: TenantContext, targetUserId: string, seeAll: boolean) {
    const fields = await tx.select().from(userProfileFields)
      .where(and(eq(userProfileFields.tenantId, context.tenantId), isNull(userProfileFields.archivedAt),
        seeAll ? undefined : eq(userProfileFields.visibility, 'PUBLIC')))
      .orderBy(asc(userProfileFields.displayOrder), asc(userProfileFields.createdAt));
    if (!fields.length) return [];
    const values = await tx.select().from(userProfileValues)
      .where(and(eq(userProfileValues.tenantId, context.tenantId), eq(userProfileValues.userId, targetUserId),
        inArray(userProfileValues.fieldId, fields.map((field) => field.id))));
    const selectedIds = values.filter((value) => value.valueUserId).map((value) => value.valueUserId!);
    const selectedUsers = selectedIds.length ? await tx.select({
      id: users.id, loginName: users.loginName, displayName: users.displayName,
    }).from(users).where(and(eq(users.tenantId, context.tenantId), inArray(users.id, selectedIds))) : [];
    const byId = new Map(selectedUsers.map((user) => [user.id, user]));
    return fields.map((field) => valueView(field,
      values.find((value) => value.fieldId === field.id),
      values.find((value) => value.fieldId === field.id)?.valueUserId
        ? byId.get(values.find((value) => value.fieldId === field.id)!.valueUserId!) : undefined));
  }

  async setValue(context: TenantContext, targetUserId: string, fieldId: string, raw: unknown) {
    return this.memberTx(context, async (tx, viewer) => {
      const field = await this.fieldById(tx, context, fieldId);
      if (field.archivedAt) {
        throw new BadRequestException({ field: 'value', code: 'profile_field_archived', message: 'Archived fields cannot be written' });
      }
      const isSelf = context.userId === targetUserId;
      if (!viewer.isAdmin && !isSelf) throw new ForbiddenException('无权限');
      if (isSelf && !viewer.isAdmin && !field.userEditable) {
        throw new ForbiddenException('无权限');
      }
      const [target] = await tx.select({ id: users.id }).from(users)
        .innerJoin(tenantMembers, and(eq(tenantMembers.tenantId, users.tenantId), eq(tenantMembers.userId, users.id)))
        .where(and(eq(users.tenantId, context.tenantId), eq(users.id, targetUserId), sql`${users.principalType} <> 'system'`));
      if (!target) throw new NotFoundException();
      const columns = await validateValue(tx, context, field, raw);
      if (columns.text === null && columns.number === null && columns.date === null && columns.userId === null) {
        await tx.delete(userProfileValues).where(and(eq(userProfileValues.tenantId, context.tenantId),
          eq(userProfileValues.userId, targetUserId), eq(userProfileValues.fieldId, fieldId)));
      } else {
        await tx.insert(userProfileValues).values({
          tenantId: context.tenantId, userId: targetUserId, fieldId,
          valueText: columns.text, valueNumber: columns.number, valueDate: columns.date,
          valueUserId: columns.userId, updatedBy: context.userId,
        }).onConflictDoUpdate({
          target: [userProfileValues.tenantId, userProfileValues.userId, userProfileValues.fieldId],
          set: { valueText: columns.text, valueNumber: columns.number, valueDate: columns.date,
            valueUserId: columns.userId, updatedBy: context.userId, updatedAt: sql`clock_timestamp()` },
        });
      }
      await writeTenantAudit(tx, context, 'profile_value.updated', 'user', targetUserId,
        { fieldId, fieldCode: field.code, cleared: raw === null || raw === undefined });
      const all = await this.valuesTx(tx, context, targetUserId, true);
      return all.find((entry) => entry.fieldId === fieldId) ?? valueView(field, undefined);
    });
  }

  // Workflow assignee resolution primitive: the value of a flagged
  // USER_SELECT profile field on the subject member names the assignee
  // (e.g. the member's manager). Only fields an administrator created
  // as USER_SELECT and explicitly flagged qualify. A PRIVATE field
  // resolves only for the subject themself and tenant administrators:
  // for any other member the answer is the same 404 as an unknown
  // field id, so the existence of the field is not disclosed (P2-1).
  resolveWorkflowAssignee(context: TenantContext, fieldId: string, subjectUserId: string) {
    return this.memberTx(context, async (tx, viewer) => {
      const field = await this.fieldById(tx, context, fieldId);
      // Visibility precedes the assignee-source check below: applying
      // the profile surface PRIVATE rule here keeps a peer from
      // learning even that a PRIVATE field exists, let alone its value.
      if (field.visibility === 'PRIVATE' && !viewer.isAdmin && context.userId !== subjectUserId) {
        throw new NotFoundException();
      }
      if (field.archivedAt || field.fieldType !== 'USER_SELECT' || !field.workflowAssignee) {
        throw new BadRequestException({ field: 'fieldId', code: 'profile_field_not_assignee_source', message: 'Field is not a workflow assignee source' });
      }
      const [value] = await tx.select().from(userProfileValues)
        .where(and(eq(userProfileValues.tenantId, context.tenantId),
          eq(userProfileValues.userId, subjectUserId), eq(userProfileValues.fieldId, fieldId)));
      return { fieldId, subjectUserId, assigneeUserId: value?.valueUserId ?? null };
    });
  }
}

const fieldReply = z.object({
  id: identifier, code: z.string(), name: z.string(), type: fieldType, visibility,
  userEditable: z.boolean(), workflowAssignee: z.boolean(), displayOrder: z.int(),
  archived: z.boolean(), archivedAt: z.string().nullable(),
  createdAt: z.string(), updatedAt: z.string(),
});
const fieldListReply = z.object({ fields: z.array(fieldReply) });
const referencesReply = z.object({
  field: fieldReply,
  references: z.object({
    valueCount: z.int(), holderUserIds: z.array(identifier), workflowAssignee: z.boolean(),
  }),
});
const valueReply = z.object({
  fieldId: identifier, code: z.string(), name: z.string(), type: fieldType, visibility,
  userEditable: z.boolean(),
  value: z.union([z.string(), z.object({
    userId: identifier, code: z.string().nullable(), name: z.string().nullable(),
  }), z.null()]),
});
const profileReply = z.object({ userId: identifier, fields: z.array(valueReply) });
const assigneeReply = z.object({
  fieldId: identifier, subjectUserId: identifier, assigneeUserId: identifier.nullable(),
});

export const profileFieldHttp = {
  createFieldInput, updateFieldInput, reorderInput, archiveInput, valueInput,
  fieldReply, fieldListReply, referencesReply, valueReply, profileReply, assigneeReply,
};


@ApiTags('tenant-profile-fields')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('tenant/profile-fields')
export class ProfileFieldAdminController {
  constructor(private readonly fields: ProfileFieldService) {}

  @Get()
  list(@AuthenticatedTenant() context: TenantContext) {
    return this.fields.listFields(context);
  }

  @Post()
  create(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.fields.createField(context, parseInput(createFieldInput, body));
  }

  @Patch(':fieldId')
  update(@AuthenticatedTenant() context: TenantContext, @Param('fieldId') fieldId: string, @Body() body: unknown) {
    // The immutability pre-check runs before the strict update schema so
    // a type/code change attempt returns the stable house code instead
    // of a generic unknown-key validation error.
    this.fields.assertMutableShape(body);
    return this.fields.updateField(context, parseInput(identifier, fieldId), parseInput(updateFieldInput, body), body);
  }

  @Post('reorder')
  reorder(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.fields.reorderFields(context, parseInput(reorderInput, body));
  }

  @Get(':fieldId/references')
  references(@AuthenticatedTenant() context: TenantContext, @Param('fieldId') fieldId: string) {
    return this.fields.fieldReferences(context, parseInput(identifier, fieldId));
  }

  @Post(':fieldId/archive')
  archive(@AuthenticatedTenant() context: TenantContext, @Param('fieldId') fieldId: string, @Body() body: unknown) {
    return this.fields.archiveField(context, parseInput(identifier, fieldId),
      parseInput(archiveInput, body ?? {}));
  }
}

@ApiTags('profile-fields')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller()
export class ProfileFieldMemberController {
  constructor(private readonly fields: ProfileFieldService) {}

  // Own profile: every active field with my values.
  @Get('profile/custom-fields')
  mine(@AuthenticatedTenant() context: TenantContext) {
    return this.fields.profileFor(context, context.userId);
  }

  // Another member's profile (viewer-relative visibility).
  @Get('users/:userId/custom-fields')
  ofUser(@AuthenticatedTenant() context: TenantContext, @Param('userId') userId: string) {
    return this.fields.profileFor(context, parseInput(identifier, userId));
  }

  // Workflow assignee resolution for a flagged USER_SELECT field.
  @Get('users/:userId/custom-fields/:fieldId/assignee')
  assignee(@AuthenticatedTenant() context: TenantContext, @Param('userId') userId: string,
    @Param('fieldId') fieldId: string) {
    return this.fields.resolveWorkflowAssignee(context, parseInput(identifier, fieldId),
      parseInput(identifier, userId));
  }

  @Put('users/:userId/custom-fields/:fieldId')
  set(@AuthenticatedTenant() context: TenantContext, @Param('userId') userId: string,
    @Param('fieldId') fieldId: string, @Body() body: unknown) {
    return this.fields.setValue(context, parseInput(identifier, userId), parseInput(identifier, fieldId),
      parseInput(valueInput, body).value);
  }
}
