// J1 form variants (Web-side scene forms): per-version alternate
// input forms for one application, resolved per caller at runtime.
//
// Model (brief 6/7): a variant is a field subset + layout variant of
// the standard form, stored per app version so it travels the
// draft/publish lifecycle (draft edits take effect only on publish).
// The distinguishing axis is scene/purpose; resolution walks the
// enabled variants whose subjects match the caller in priority order
// (priority ascending, then creation order) and falls back to the
// standard form when nothing matches. Subject-based resolution is a
// SuzuBase extension: kintone Touch publishes no per-subject form
// assignment mechanism (brief U-J1-O2), and the docs say so.
//
// Everything here is inert while the j1-form-variants feature gate is
// not usable for the caller: resolution returns null, the definition
// API answers 404 (enforced by the callers in app-schema.ts), and the
// record write paths skip enforcement, so existing behavior is
// byte-identical for tenants that never enable the gate.
import { and, asc, eq, sql, appFormVariants, type TenantContext, type TenantTransaction } from '@suzubase/db';
import {
  isRecordInput, multiOptionFieldTypes,
  type AclSubject, type FieldDefinition, type FormVariantDefinition, type FormVariantLayout,
} from '@suzubase/shared-types';
import type { FeatureGateService } from './feature-gates';
import { validLayout } from './schema-preflight';

export const FORM_VARIANTS_GATE_ID = 'j1-form-variants';

export type FormVariantRow = typeof appFormVariants.$inferSelect;

export interface VariantPrincipal {
  userId: string;
  organizationId: string | null;
  groups: string[];
  principalKind: string;
}

/** AclSubject matching, mirroring AuthorizationService.matches. */
export function subjectMatchesVariant(subject: AclSubject, principal: VariantPrincipal): boolean {
  switch (subject.kind) {
    case 'everyone': return principal.principalKind === 'member';
    case 'user': return subject.id === principal.userId;
    case 'organization': return principal.organizationId !== null && subject.id === principal.organizationId;
    case 'group': return principal.groups.includes(subject.id);
  }
}

export function variantDefinition(row: FormVariantRow): FormVariantDefinition {
  return {
    id: row.id, name: row.name, color: row.color, layout: row.layout,
    subjects: row.subjects, priority: row.priority, enabled: row.enabled,
  };
}

/** Every field id a variant layout references (cells + group headers). */
export function variantFieldIds(layout: FormVariantLayout): Set<string> {
  const ids = new Set<string>();
  for (const row of layout) {
    if (row.groupFieldId) ids.add(row.groupFieldId);
    for (const cell of row.cells) ids.add(cell.fieldId);
  }
  return ids;
}

const largeChoiceTypes = new Set(['radio', 'select', ...multiOptionFieldTypes]);

/**
 * Save-time / publish-time validation of one variant layout against a
 * version's field definitions. Returns human-readable problems; an
 * empty list means the variant may be stored. The same checks run at
 * draft save (422) and again at publish (dependency problems), because
 * field edits after a variant save can invalidate it.
 */
export function variantLayoutProblems(fields: FieldDefinition[], layout: FormVariantLayout): string[] {
  const problems: string[] = [];
  const byId = new Map(fields.map((field) => [field.fieldId, field]));
  const structural = layout.map(({ id, groupFieldId, cells }) => ({
    id, ...(groupFieldId ? { groupFieldId } : {}),
    cells: cells.map(({ fieldId, width }) => ({ fieldId, width })),
  }));
  if (!validLayout(structural, fields)) {
    problems.push('The variant layout is structurally invalid or references an unknown field');
  }
  const included = variantFieldIds(layout);
  for (const fieldId of included) {
    const field = byId.get(fieldId);
    if (field && !isRecordInput(field.type) && field.type !== 'layout') {
      problems.push(`Field ${field.name} cannot appear on an input form variant`);
    }
  }
  for (const field of fields) {
    if (field.required && isRecordInput(field.type) && !included.has(field.fieldId)) {
      problems.push(`Required field ${field.name} must be part of the variant`);
    }
  }
  for (const row of layout) {
    for (const cell of row.cells) {
      if (!cell.ui) continue;
      const field = byId.get(cell.fieldId);
      if (!field) continue;
      if (cell.ui.kind === 'large-choice' && !largeChoiceTypes.has(field.type)) {
        problems.push(`Field ${field.name} does not support the large-choice interface`);
      }
      if (cell.ui.kind === 'count' && field.type !== 'number') {
        problems.push(`Field ${field.name} does not support the count interface`);
      }
      if (cell.ui.kind === 'signature' && field.type !== 'attachment') {
        problems.push(`Field ${field.name} does not support the signature interface`);
      }
      if (cell.ui.step !== undefined && (!Number.isFinite(cell.ui.step) || cell.ui.step <= 0)) {
        problems.push(`Field ${field.name} has an invalid count step`);
      }
    }
  }
  return problems;
}

/** Remove one field from a variant layout (field deletion mirror). */
export function withoutVariantLayoutField(layout: FormVariantLayout, fieldId: string): FormVariantLayout {
  return layout.map(({ groupFieldId, cells, id }) => ({
    id, ...(groupFieldId && groupFieldId !== fieldId ? { groupFieldId } : {}),
    cells: cells.filter((cell) => cell.fieldId !== fieldId),
  })).filter(({ cells }) => cells.length);
}

/** Keep only the rows/cells whose fields survive in `visible`. */
export function visibleVariantLayout(layout: FormVariantLayout, visible: Set<string>): FormVariantLayout {
  return layout.map(({ groupFieldId, cells, id }) => ({
    id, ...(groupFieldId && visible.has(groupFieldId) ? { groupFieldId } : {}),
    cells: cells.filter((cell) => visible.has(cell.fieldId)),
  })).filter(({ cells }) => cells.length);
}

export async function listVariantRows(
  tx: TenantTransaction, tenantId: string, appId: string, version: number,
): Promise<FormVariantRow[]> {
  return tx.select().from(appFormVariants).where(and(
    eq(appFormVariants.tenantId, tenantId), eq(appFormVariants.appId, appId),
    eq(appFormVariants.appVersion, version),
  )).orderBy(asc(appFormVariants.priority), asc(appFormVariants.createdAt), asc(appFormVariants.id));
}

/**
 * Runtime resolution (brief 7): among the version's enabled variants,
 * the first (priority ascending, creation order) whose subjects match
 * the caller wins; no match resolves to null = the standard form.
 * The gate is checked first: while it is not usable for the caller,
 * variants do not exist as far as runtime behavior is concerned.
 */
export async function resolveFormVariant(
  tx: TenantTransaction, gates: FeatureGateService, context: TenantContext,
  appId: string, version: number, principal: VariantPrincipal,
): Promise<FormVariantRow | null> {
  if (!await gates.isUsable(tx, context, FORM_VARIANTS_GATE_ID)) return null;
  const rows = await listVariantRows(tx, context.tenantId, appId, version);
  return rows.find((row) => row.enabled && row.subjects.some((subject) => subjectMatchesVariant(subject, principal))) ?? null;
}

/**
 * Write-path enforcement (brief 8 C5): payload keys that carry record
 * input for fields outside the resolved variant are refused by the
 * caller. Only fields the payload actually writes are considered, and
 * only record-input fields (formula/calculation/system values are not
 * caller input), so updates that leave outside fields untouched pass
 * and their stored values are preserved.
 */
export function variantDisallowedKeys(
  variant: FormVariantRow, fields: FieldDefinition[], data: Record<string, string>,
): string[] {
  const allowed = variantFieldIds(variant.layout);
  return fields.filter((field) => isRecordInput(field.type) && !field.formula
    && data[field.fieldId] !== undefined && !allowed.has(field.fieldId))
    .map((field) => field.fieldId);
}

/** beginDraft hook: copy a version's variants forward, ids preserved.
 * created_at is carried over too: resolution order is (priority,
 * created_at, id), and the default now() is the copying transaction's
 * timestamp -- a copied row would tie with variants created inside the
 * same beginDraft transaction and the tie would fall to the id lottery,
 * reshuffling same-priority variants on every publish cycle. */
export async function copyVariantRows(
  tx: TenantTransaction, tenantId: string, appId: string, fromVersion: number, toVersion: number, actorId: string,
): Promise<void> {
  const rows = await listVariantRows(tx, tenantId, appId, fromVersion);
  for (const row of rows) {
    await tx.insert(appFormVariants).values({
      tenantId, appId, appVersion: toVersion, id: row.id, name: row.name, color: row.color,
      layout: row.layout, subjects: row.subjects, priority: row.priority, enabled: row.enabled,
      createdBy: row.createdBy, updatedBy: actorId, createdAt: row.createdAt,
    });
  }
}

/** Field-deletion hook: strip a deleted field from draft variants. */
export async function stripFieldFromVariantRows(
  tx: TenantTransaction, tenantId: string, appId: string, version: number, fieldId: string,
): Promise<boolean> {
  const rows = await listVariantRows(tx, tenantId, appId, version);
  let changed = false;
  for (const row of rows) {
    const layout = withoutVariantLayoutField(row.layout, fieldId);
    if (JSON.stringify(layout) !== JSON.stringify(row.layout)) {
      changed = true;
      await tx.update(appFormVariants).set({ layout, updatedAt: sql`clock_timestamp()` }).where(and(
        eq(appFormVariants.tenantId, tenantId), eq(appFormVariants.appId, appId),
        eq(appFormVariants.appVersion, version), eq(appFormVariants.id, row.id),
      ));
    }
  }
  return changed;
}

import { layoutWidths } from '@suzubase/shared-types';
import { z } from 'zod';
import { identifier } from './validation';

const variantSubject = z.union([
  z.strictObject({ kind: z.enum(['user', 'organization', 'group']), id: identifier }),
  z.strictObject({ kind: z.literal('everyone') }),
]);
const variantInterface = z.strictObject({
  kind: z.enum(['large-choice', 'count', 'signature']),
  step: z.number().positive().max(1000000).optional(),
});
export const formVariantLayoutInput = z.array(z.strictObject({
  id: identifier,
  groupFieldId: identifier.optional(),
  cells: z.array(z.strictObject({
    fieldId: identifier, width: z.literal(layoutWidths), ui: variantInterface.optional(),
  })).min(1).max(4),
})).max(500);
export const formVariantInput = z.strictObject({
  name: z.string().trim().min(1).max(120),
  color: z.string().trim().max(40).nullable().optional(),
  layout: formVariantLayoutInput,
  subjects: z.array(variantSubject).max(100),
  priority: z.int().min(0).max(100000).optional(),
  enabled: z.boolean().optional(),
});
export type FormVariantInput = z.infer<typeof formVariantInput>;

const variantReply = z.object({
  id: z.string(), name: z.string(), color: z.string().nullable(),
  layout: z.array(z.object({}).passthrough()), subjects: z.array(z.object({}).passthrough()),
  priority: z.number(), enabled: z.boolean(),
});
export const formVariantsHttp = {
  formVariantInput, variantReply,
  listReply: z.object({ variants: z.array(variantReply), revision: z.number() }),
  saveReply: z.object({ variant: variantReply, revision: z.number() }),
  deleteReply: z.object({ deleted: z.literal(true), revision: z.number() }),
  resolvedReply: z.object({
    id: z.string(), name: z.string(), color: z.string().nullable(),
    fields: z.array(z.object({}).passthrough()), formLayout: z.array(z.object({}).passthrough()),
  }),
  editFormReply: z.object({
    variantId: z.string(), name: z.string(), color: z.string().nullable(),
    fields: z.array(z.object({}).passthrough()), formLayout: z.array(z.object({}).passthrough()),
  }),
};
