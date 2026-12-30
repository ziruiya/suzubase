import { validateListView } from './list-view';
import { createHash, randomUUID } from 'node:crypto';
import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Headers, HttpCode, Injectable, NotFoundException,
  Delete, Param, Patch, Post, Put, Query, ServiceUnavailableException, UnprocessableEntityException, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  and, appFavorites, appGroups, appPurgeTasks, apps, appCounters, appVersions, appFormVariants, asc, automationRules, automationRuleVersions, desc, eq, inArray, records, fields, isNull, lte, memberGroups, organizations, or, recordReferences, recordUniqueValues, spaceAuditEvents, spaces, sql, tenantMembers, testrunSessions, users, workflowDefinitions, TenantContext, TenantTransaction, withTenantTransaction,
} from '@suzubase/db';
import { AclConfiguration, AppAction, appActions, appIconKeys, autoNumberHelp, bucketFieldTypeOk, calculationDisplayFormats, conditionFieldTypeOk, defaultNowSentinel, fieldContract, fieldTypes, groupableFieldType, measureFieldTypeOk, isRecordInput, layoutKinds, lookupTargets, multiOptionFieldTypes, notificationPlaceholders, optionFieldTypes, recordActions, type AppRecordAction, type CategoryConfiguration, type ChartDefinition, type FieldAttributes, type FieldDefinition, type FormLayout, type FormVariantDefinition, type NotificationRule, SavedView, type AssigneeSource, type WorkflowAction, type WorkflowState, tableFieldTypes, tableRowLimit, textSearchModes, ViewConfiguration } from '@suzubase/shared-types';
import {
  buildVersionRow, CARRIED_COMPONENTS, classifyVersionCompleteness, componentDigest, componentHash,
  componentHashesOf, insertVersionRow, isEmptyComponent, lockVersionRow, readDraftChain,
  writeVersionAuditEvent, type CarriedComponent, type DraftChain,
} from './version-row';
import { z } from 'zod';
import { AuthorizationService, formulaReferences, RecordAccess } from './authorization';
import { AllowApiToken, AllowOAuth, AuthenticatedTenant, GuestAccessible, SampleGuestAccessible, SessionGuard } from './identity';
import { inboundReferences, inspectWorkflowChanges, lockSchemaChanges, moveToAdministratorPool, outgoingReferences } from './collaboration-preflight';
import { writeTenantAudit } from './tenant-audit';
import { FeatureGateService } from './feature-gates';
import {
  copyVariantRows, formVariantInput, listVariantRows, resolveFormVariant, stripFieldFromVariantRows,
  variantDefinition, variantFieldIds, variantLayoutProblems, FORM_VARIANTS_GATE_ID,
  type FormVariantInput,
} from './form-variants';

/** R7-B (Q10): raised when a non-manager touches an application whose
 * maintenance mode is on. Managers (tenant administrators and holders of
 * the app 'manage' action) are never gated, so the mode can always be
 * inspected and switched off again. */
export class AppMaintenanceException extends ServiceUnavailableException {
  constructor(appName: string) {
    super({ code: 'APP_UNDER_MAINTENANCE', message: `Application "${appName}" is under maintenance` });
  }
}
import { aclInput } from './acl-input';
import { formulaInput, formulaProblems, mapFormulaReferences } from './formula';
import { codePointLength, compareDecimals, normalizeDecimal, normalizeValue } from './field-values';
import { dataPreflight, formLayoutInput, isDestructive, migrationInput, referencesPreflight, uniqueKey,
  validLayout, withoutLayoutField, type MigrationStrategy } from './schema-preflight';
import { retireChangedIndexes } from './runtime-index-state';
import { fieldChanges, serializeRecord, writeRecordEvent } from './record-events';
import { enqueueSearchEvent, projectSearchValues, searchableKinds } from './search-projection';
import { recordReprojectionTask } from './search-reprojection';
import { normalizeReferencePresentation, referencePresentation } from './reference-config';
import { copyWorkflow, currentWorkflow, publishedWorkflowStates, readWorkflowGraph, replaceGraph } from './workflow-graph';
import { conditions, viewInput } from './view-input';
import { chartInput } from './chart-input';
import { categoryConfigurationInput, categoryRemovalProblems, validateCategoryTree } from './categories';
import { identifier, parseInput, postgresErrorCode } from './validation';
import { buildApprovalTemplate, buildCrmTemplate, buildDailyReportTemplate, buildExpensesTemplate, templateCatalog } from './templates';

const codePattern = /^[a-z][a-z0-9_-]{0,63}$/;
const metadata = {
  code: z.string().regex(codePattern),
  name: z.string().trim().min(1).max(120).refine((value) => !/[\x00\p{Surrogate}]/u.test(value)),
};
const appInput = z.strictObject(metadata);
const createAppInput = appInput.extend({
  template: z.enum(['customers', 'crm', 'daily-report', 'expenses', 'approval']).optional(),
  spaceId: identifier.optional(),
  acceptRestrictedSpacePlacement: z.boolean().optional(),
  // CORE-B9 item 2: the creation wizard's step 2 (description + icon)
  // writes through create directly. Icon is the shared-types domain.
  description: z.string().max(4000).optional(),
  icon: z.enum(appIconKeys).nullable().optional(),
});
const settingsInput = z.strictObject({
  name: metadata.name.optional(),
  description: z.string().max(4000).optional(),
  localDrafts: z.boolean().optional(),
  commentsEnabled: z.boolean().optional(),
  inlineEditEnabled: z.boolean().optional(),
  thumbnailsEnabled: z.boolean().optional(),
  historyDisabled: z.boolean().optional(),
  maintenanceMode: z.boolean().optional(),
  searchExcluded: z.boolean().optional(),
  fiscalYearStartMonth: z.int().min(1).max(12).optional(),
  // CORE-B9 item 2: icon writes are restricted to the shared-types
  // domain (or null). Legacy values stored by package imports remain
  // readable; they render as the name initial until re-picked here.
  icon: z.enum(appIconKeys).nullable().optional(),
  themeColor: z.string().regex(/^#[0-9a-f]{6}$/i).nullable().optional(),
  titleFieldId: identifier.nullable().optional(),
  duplicateHint: z.boolean().optional(),
  numericPrecision: z.int().min(0).max(12).optional(),
  adminMemo: z.string().max(4000).optional(),
  attachmentMaxBytes: z.int().min(1).max(8 * 1024 * 1024).optional(),
  attachmentMaxCount: z.int().min(0).max(25).optional(),
  attachmentTypes: z.array(z.enum([
    'image/png', 'image/jpeg', 'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'text/plain', 'text/csv', 'text/markdown',
  ])).max(9).optional(),
}).refine((settings) => Object.keys(settings).length > 0 &&
  [settings.description, settings.icon, settings.adminMemo].every((value) => !value || !/[\x00\p{Surrogate}]/u.test(value)));
const option = z.strictObject({ value: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/i), label: metadata.name, disabled: z.boolean().default(false) });
const numbering = z.strictObject({
  prefix: z.string().max(32).regex(/^[A-Za-z0-9_-]*$/),
  scopeFieldId: identifier.nullable(),
  nextValue: z.string().regex(/^[1-9][0-9]{0,17}$/),
  padding: z.int().min(0).max(32),
  enabled: z.boolean(),
});
const layoutInput = z.strictObject({ kind: z.enum(layoutKinds), text: metadata.name.optional().default('') });
const lookupInput = z.strictObject({
  ...referencePresentation,
  appId: identifier, keyFieldId: identifier, localKeyFieldId: identifier,
  copies: z.array(z.strictObject({ sourceFieldId: identifier, targetFieldId: identifier })).min(1).max(50),
}).refine(({ copies }) => new Set(copies.map(({ targetFieldId }) => targetFieldId)).size === copies.length,
  { message: 'Each lookup destination must be distinct' });
const relatedInput = z.strictObject({
  ...referencePresentation,
  appId: identifier, localFieldId: identifier, matchFieldId: identifier, pageSize: z.int().min(1).max(100),
});
const fieldUnit = z.strictObject({ symbol: z.string().min(1).max(8), position: z.enum(['prefix', 'suffix']) });
const labelsInput = z.strictObject({ ja: metadata.name, zh: metadata.name });
const moneyAttributes = {
  decimalPlaces: z.int().min(0).max(10).optional(),
  thousandsSeparator: z.boolean().optional(),
  unit: fieldUnit.optional(),
};
const fieldAttributes = z.strictObject({
  labels: labelsInput.optional(),
  // CORE-B9 item 4: field help text (one small line under the label).
  helpText: z.string().max(1000).optional(),
  ...moneyAttributes,
  selectorCandidates: z.array(identifier.transform((id) => id.toLowerCase())).min(1).optional(),
  hideName: z.boolean().optional(),
  defaultValue: z.union([z.string().max(100000), z.array(z.string().max(100000)).max(200)]).nullable().optional(),
  minLength: z.int().min(0).max(100000).optional(),
  maxLength: z.int().min(0).max(100000).optional(),
  minValue: z.string().max(200).optional(),
  maxValue: z.string().max(200).optional(),
  roundingMode: z.enum(['half-up', 'floor', 'ceil']).optional(),
  displayFormat: z.enum(calculationDisplayFormats).optional(),
  hideFormula: z.boolean().optional(),
  arrangement: z.enum(['horizontal', 'vertical']).optional(),
  thumbnailSize: z.union([z.literal(50), z.literal(150), z.literal(250), z.literal(500)]).optional(),
});

const tableFieldInput = z.strictObject({
  ...metadata, fieldId: identifier, type: z.enum(tableFieldTypes), required: z.boolean().default(false),
  uniqueValue: z.boolean().default(false), options: z.array(option).max(200).default([]),
  formula: formulaInput.nullable().default(null),
  attributes: z.strictObject({ labels: labelsInput.optional(), ...moneyAttributes }).nullable().optional(),
}).refine(({ type, formula, required, uniqueValue, options, attributes }) =>
  (!attributes || type === 'number' || Object.keys(attributes).every((key) => key === 'labels')) &&
  (type === 'calculation') === Boolean(formula) && !(formula && required) &&
  (!uniqueValue || fieldContract[type].unique) &&
  optionFieldTypes.has(type) === (options.length > 0) && new Set(options.map(({ value }) => value)).size === options.length,
{ message: 'Unsupported child field options, validation or formula' });
const tableInput = z.strictObject({
  fields: z.array(tableFieldInput).min(1).max(25),
  minRows: z.int().min(0).max(tableRowLimit), maxRows: z.int().min(1).max(tableRowLimit),
  addRows: z.boolean(), deleteRows: z.boolean(), reorderRows: z.boolean(),
}).refine(({ fields, minRows, maxRows }) => minRows <= maxRows &&
  new Set(fields.map(({ fieldId }) => fieldId)).size === fields.length &&
  new Set(fields.map(({ code }) => code)).size === fields.length,
{ message: 'Check row bounds and duplicate child field IDs or codes' });

const lengthAttributeTypes = new Set(['text', 'multiline', 'url', 'phone', 'email']);
const selectorTypes = ['user', 'organization', 'group'] as const;
type SelectorType = typeof selectorTypes[number];
const isSelectorType = (type: string): type is SelectorType => selectorTypes.some((kind) => kind === type);
const noDefaultTypes = new Set(['calculation', 'autoNumber', 'layout', 'table', 'related', 'lookup', 'attachment']);

/** R1-00 publish/add/edit gate: attributes must fit the field type and be internally consistent. */
export function validFieldAttributes(
  type: string, attributes: FieldAttributes | null | undefined, options: { value: string }[],
  directoryIds?: ReadonlySet<string>,
): boolean {
  if (!attributes) return true;
  const has = (key: keyof FieldAttributes) => attributes[key] !== undefined;
  // CORE-B9 item 4: help text belongs to input/display fields; layout
  // elements have no label-under help line to render it in.
  if (has('helpText') && type === 'layout') return false;
  if (has('selectorCandidates')) {
    const candidates = attributes.selectorCandidates;
    if (!isSelectorType(type) || !Array.isArray(candidates) || !candidates.length ||
      !candidates.every((id) => identifier.safeParse(id).success && (!directoryIds || directoryIds.has(id)))) return false;
    if (attributes.defaultValue && (typeof attributes.defaultValue !== 'string' ||
      !candidates.includes(attributes.defaultValue.toLowerCase()))) return false;
  }
  if ((has('minLength') || has('maxLength')) && !lengthAttributeTypes.has(type)) return false;
  if (attributes.minLength !== undefined && attributes.maxLength !== undefined && attributes.minLength > attributes.maxLength) return false;
  if ((has('minValue') || has('maxValue')) && type !== 'number') return false;
  if (attributes.minValue !== undefined && normalizeDecimal(attributes.minValue) === undefined) return false;
  if (attributes.maxValue !== undefined && normalizeDecimal(attributes.maxValue) === undefined) return false;
  if (attributes.minValue !== undefined && attributes.maxValue !== undefined &&
    compareDecimals(normalizeDecimal(attributes.minValue)!, normalizeDecimal(attributes.maxValue)!) > 0) return false;
  if (has('decimalPlaces') && type !== 'number' && type !== 'calculation') return false;
  if (has('roundingMode') && type !== 'number' && type !== 'calculation') return false;
  if ((has('thousandsSeparator') || has('unit')) && type !== 'number' && type !== 'calculation') return false;
  if ((has('displayFormat') || has('hideFormula')) && type !== 'calculation') return false;
  if (has('arrangement') && type !== 'radio' && type !== 'checkbox') return false;
  if (has('thumbnailSize') && type !== 'attachment') return false;
  if (has('defaultValue') && attributes.defaultValue !== null && attributes.defaultValue !== undefined) {
    if (noDefaultTypes.has(type)) return false;
    const value = attributes.defaultValue;
    if (multiOptionFieldTypes.has(type as never)) {
      if (!Array.isArray(value)) return false;
      const allowed = new Set(options.map(({ value: optionValue }) => optionValue));
      if (!value.every((entry) => allowed.has(entry))) return false;
    } else if (optionFieldTypes.has(type as never)) {
      if (typeof value !== 'string' || !options.some(({ value: optionValue }) => optionValue === value)) return false;
    } else if (Array.isArray(value)) return false;
    else if (type === 'number') {
      if (normalizeDecimal(value) === undefined) return false;
      if (attributes.minValue !== undefined && compareDecimals(normalizeDecimal(value)!, normalizeDecimal(attributes.minValue)!) < 0) return false;
      if (attributes.maxValue !== undefined && compareDecimals(normalizeDecimal(value)!, normalizeDecimal(attributes.maxValue)!) > 0) return false;
    } else if (type === 'date' || type === 'time' || type === 'datetime') {
      if (value !== defaultNowSentinel && normalizeValue(type, value, []) === undefined) return false;
    } else if (['text', 'multiline', 'richText', 'url', 'phone', 'email'].includes(type)) {
      if (normalizeValue(type as never, value, []) === undefined) return false;
      if (attributes.minLength !== undefined && codePointLength(value) < attributes.minLength) return false;
      if (attributes.maxLength !== undefined && codePointLength(value) > attributes.maxLength) return false;
    }
  }
  return true;
}

const fieldProperties = z.strictObject({
  ...metadata, type: z.enum(fieldTypes), lookup: lookupInput.optional(), related: relatedInput.optional(), table: tableInput.optional(), formula: formulaInput.optional(), layoutElement: layoutInput.optional(), autoNumber: numbering.optional(), searchMode: z.enum(textSearchModes).optional(), required: z.boolean().default(false), uniqueValue: z.boolean().default(false), options: z.array(option).max(200).default([]), attributes: fieldAttributes.nullable().optional(),
});
const fieldPatch = fieldProperties.extend({
  required: z.boolean(), uniqueValue: z.boolean(), options: z.array(option).max(200), formula: formulaInput.nullable(),
}).partial().refine((value) => Object.keys(value).length > 0);
const fieldInput = fieldProperties.refine(({ options, type }) => optionFieldTypes.has(type) === (options.length > 0)
  && new Set(options.map(({ value }) => value)).size === options.length, { path: ['options'] })
  .refine(({ type, uniqueValue }) => !uniqueValue || fieldContract[type].unique, { path: ['uniqueValue'] })
  .refine(({ type, autoNumber, required }) => (type === 'autoNumber') === Boolean(autoNumber) &&
    !(type === 'autoNumber' && required), { path: ['autoNumber'] })
  .refine(({ type, formula, layoutElement, required, uniqueValue }) =>
    // CORE-B4: a calculation field may exist in a draft WITHOUT a formula
    // (the designer creates it unconfigured and the editor shows "not set
    // yet"); the publish preflight is the gate that refuses to publish it
    // in that state ("Calculation formula is not set"). Subtable columns
    // keep the save-time formula requirement in tableFieldInput above.
    (type === 'calculation' || !formula || type === 'text' && !required && !uniqueValue) &&
    (type === 'layout') === Boolean(layoutElement) && (!required || isRecordInput(type) && type !== 'table'), { path: ['type'] })
  .refine(({ type, table }) => (type === 'table') === Boolean(table), { path: ['table'] })
  .refine(({ type, related }) => (type === 'related') === Boolean(related), { path: ['related'] })
  .refine(({ type, lookup }) => (type === 'lookup') === Boolean(lookup), { path: ['lookup'] })
  .refine(({ type, searchMode }) => !searchMode || type === 'text', { path: ['searchMode'], message: 'searchMode is only compatible with text fields' })
  .refine(({ type, attributes, options }) => validFieldAttributes(type, attributes, options), { path: ['attributes'] });
const lifecycleInput = z.strictObject({
  action: z.enum(['archive', 'activate', 'restore']),
  // Q11: only meaningful for restore when the application's space has been
  // deleted -- reassign to an active space the actor administers, or detach
  // the application from its deleted space.
  targetSpaceId: identifier.nullable().optional(),
  detachFromSpace: z.boolean().optional(),
});
const defaultViewInput = z.strictObject({ viewId: identifier.nullable() });
/**
 * NB-G01: designer composite save -- one request, one server transaction.
 * The designer's multi-write saves (field create + layout insert; field
 * PATCH + default list view columns) go through this body so every part
 * commits together or not at all. The new field's id is chosen by the
 * client (uuid, like layout row ids) so the layout in the same request can
 * reference it before the row exists.
 */
const draftCompositeInput = z.strictObject({
  addField: z.strictObject({ fieldId: identifier, field: fieldInput }).optional(),
  editField: z.strictObject({ fieldId: identifier, patch: fieldPatch }).optional(),
  layout: formLayoutInput.optional(),
  listView: z.strictObject({
    viewId: identifier.optional(), value: viewInput, makeDefault: z.boolean().optional(),
  }).optional(),
}).refine((input) => !(input.addField && input.editField), { path: ['editField'] })
  .refine((input) => Boolean(input.addField || input.editField || input.layout || input.listView));
const actionsInput = z.strictObject({
  actions: z.array(z.strictObject({
    id: identifier.optional(),
    name: z.string().trim().min(1).max(120),
    targetAppId: identifier,
    mappings: z.array(z.strictObject({
      targetFieldId: identifier,
      source: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('field'), fieldId: identifier }),
        z.strictObject({ kind: z.literal('constant'), value: z.string().max(100000) }),
      ]),
    })).max(100),
  })).max(20),
});
const previewInput = z.strictObject({
  userId: identifier, recordId: identifier.optional(), conditions: conditions.min(1).optional(),
}).refine((input) => !(input.recordId && input.conditions));
const publishInput = z.strictObject({
  migration: migrationInput.optional(),
  expectedBaseVersion: z.int().min(1).optional(),
  expectedImpactDigest: z.string().min(8).max(128).optional(),
  acknowledgeLowRiskUnknowns: z.array(z.string().min(1).max(200)).max(50).optional(),
  shareWithColleagues: z.boolean().optional(),
});
const impactInput = z.strictObject({
  shareWithColleagues: z.boolean().optional(),
});
const compareInput = z.strictObject({
  userId: identifier, recordId: identifier.optional(),
});
const recheckInput = z.strictObject({
  userId: identifier, recordId: identifier.optional(), draftVersion: z.int().min(1).optional(),
});
const dependencyInput = z.strictObject({
  fieldId: identifier, optionValue: z.string().min(1).max(4000).optional(),
});
const binQuery = z.enum(['true', 'false']).optional();

const takeoverInput = z.strictObject({
  toUserId: identifier.optional(),
  disableSchedule: z.boolean().optional(),
});

/** The components a layout rollback restores from the target version;
 * fieldEdits / aclConfiguration / actions always stay at the current
 * version. This is a DISPLAY rollback, never a whole-app restore. */
const DISPLAY_COMPONENTS = [
  'formLayout', 'viewConfiguration', 'chartConfiguration', 'categoryConfiguration', 'notificationRules',
] as const satisfies readonly CarriedComponent[];

const rollbackDisplayInput = z.strictObject({
  // M-04(a): the confirmation is bound to the exact current/target pair
  // the administrator saw at preflight. Both are required; the service
  // re-resolves the target inside its lock and rejects any mismatch.
  expectedCurrentVersion: z.number().int().positive(),
  expectedTargetVersion: z.number().int().positive(),
  componentDispositions: z.array(z.strictObject({
    component: z.enum(DISPLAY_COMPONENTS),
    disposition: z.enum(['keep-current', 'from-target']),
    // The version the administrator saw when confirming (design section 9.2
    // records sourceVersion per entry). M-04(a): required -- omitting it
    // previously skipped the staleness check entirely.
    sourceVersion: z.number().int().positive(),
  })).max(5).optional(),
});

export type RollbackDisplayInput = z.infer<typeof rollbackDisplayInput>;

export const appHttp = {
  createAppInput, appInput, settingsInput, lifecycleInput, fieldInput, fieldPatch, layoutInput, option, numbering, lookupInput, relatedInput, tableInput,
  formLayoutInput, viewInput, defaultViewInput, draftCompositeInput, aclInput, previewInput, publishInput, impactInput, compareInput, recheckInput, dependencyInput, binQuery, fieldAttributes, actionsInput,
  takeoverInput, rollbackDisplayInput,
};


type AppVersionRow = typeof appVersions.$inferSelect;

/** R2 TRACK-B (B-M01): the colleagues-sharing ACL additions, as a pure
 * function so the publish impact statement can price them into the digest
 * before anything is written. */
export function aclWithColleagueShare(acl: AclConfiguration): AclConfiguration {
  const next: AclConfiguration = JSON.parse(JSON.stringify(acl)) as AclConfiguration;
  const has = (layer: 'app' | 'record', action: string) => next[layer].some((rule) =>
    rule.action === action && rule.subject.kind === 'everyone');
  if (!has('app', 'view')) next.app.push({ id: randomUUID(), action: 'view', subject: { kind: 'everyone' } } as AclConfiguration['app'][number]);
  if (!has('record', 'view')) next.record.push({ id: randomUUID(), action: 'view', subject: { kind: 'everyone' }, conditions: [] } as AclConfiguration['record'][number]);
  if (!has('app', 'create')) next.app.push({ id: randomUUID(), action: 'create', subject: { kind: 'everyone' } } as AclConfiguration['app'][number]);
  return next;
}

/** Deterministic digest over everything a publish would make live: field
 * definitions plus every configuration layer of the draft snapshot, with
 * the sharing intent folded in. Only each rule object's OWN id is
 * excluded (a re-generated share rule must not churn the digest); nested
 * identity ids -- an ACL rule's subject, notification recipients -- are
 * content and stay in the digest, so swapping WHO a rule names always
 * moves the digest and a reviewed confirmation cannot be replayed
 * against a different grantee. */
export function draftContentDigest(input: {
  baseVersion: number; draftVersion: number; fields: unknown; snapshot: AppVersionRow;
  acl: AclConfiguration; shareWithColleagues: boolean;
}): string {
  // Canonical form: object keys sorted recursively, every value kept.
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, canonical(entry)]));
    }
    return value;
  };
  // Remove only each rule object's OWN id; everything nested below a
  // rule (subject, recipients, option identities) keeps its ids.
  const stripRuleIds = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      return value.map((element) => {
        if (element && typeof element === 'object' && !Array.isArray(element)) {
          const copy = { ...(element as Record<string, unknown>) };
          delete copy.id;
          return canonical(copy);
        }
        return canonical(element);
      });
    }
    if (value && typeof value === 'object') {
      const copy = { ...(value as Record<string, unknown>) };
      delete copy.id;
      return Object.fromEntries(Object.entries(copy)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, Array.isArray(entry) ? stripRuleIds(entry) : canonical(entry)]));
    }
    return value;
  };
  const payload = {
    baseVersion: input.baseVersion, draftVersion: input.draftVersion, shareWithColleagues: input.shareWithColleagues,
    fields: stripRuleIds(input.fields),
    acl: stripRuleIds(input.acl),
    formLayout: stripRuleIds(input.snapshot.formLayout), viewConfiguration: stripRuleIds(input.snapshot.viewConfiguration),
    notificationRules: stripRuleIds(input.snapshot.notificationRules),
    categoryConfiguration: stripRuleIds(input.snapshot.categoryConfiguration),
    actions: stripRuleIds(input.snapshot.actions), chartConfiguration: stripRuleIds(input.snapshot.chartConfiguration),
    fieldEdits: stripRuleIds(input.snapshot.fieldEdits),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export interface AppStructureSnapshot {
  sourceAppId: string;
  /** Null only for legacy template snapshots whose stored JSON predates
   * this field (M-07): the source version is then unknown and must never
   * be fabricated. Fresh snapshots from readPublishedStructure always
   * carry a number. */
  sourceVersion: number | null;
  code: string;
  name: string;
  titleFieldId: string | null;
  settings: Record<string, unknown>;
  fields: FieldDefinition[];
  views: ViewConfiguration;
  formLayout: AppVersionRow['formLayout'];
  categories: AppVersionRow['categoryConfiguration'];
  actions: AppVersionRow['actions'];
  charts: AppVersionRow['chartConfiguration'];
  notifications: AppVersionRow['notificationRules'];
  workflow: { states: WorkflowState[]; actions: WorkflowAction[] } | null;
  /** M-07: set only by normalizeTemplateSnapshot (space-templates.ts) when
   * the stored template JSON never recorded one or more of the hotfix
   * snapshot components. The listed components were filled with the safe
   * empty shape purely so the build cannot crash; their historical state
   * is unverifiable, so the classification stays 'legacy-unverifiable'
   * and the gap is disclosed on the built app's birth audit trail. */
  templateProvenance?: {
    classification: 'legacy-unverifiable';
    /** Snapshot keys never recorded: 'chartConfiguration',
     * 'notificationRules' and/or 'sourceVersion'. */
    missingComponents: string[];
    /** Snapshot keys recorded but uninterpretable (M-07-R2-A four-state
     * disclosure): present-but-invalid is disclosed separately from
     * missing and is never reclassified as an explicit empty value. */
    invalidComponents: string[];
    sourceVersionUnknown: boolean;
  };
}

export interface ComponentCarryEntry {
  appCode?: string;
  component: CarriedComponent;
  item: string;
  reason: string;
}

export interface SpaceTemplateBuildOutcome {
  apps: { sourceAppId: string; appId: string; code: string; name: string }[];
  convertedFields: { appCode: string; fieldCode: string; fieldName: string; reason: string }[];
  droppedActions: { appCode: string; actionName: string; reason: string }[];
  strippedAssignees: { appCode: string; count: number }[];
  /** Hotfix §7.4: components/items that could not be carried, itemised --
   * nothing is dropped silently any more. */
  notCarried: ComponentCarryEntry[];
  /** Carried but deliberately neutralised (disabled notification rules,
   * disabled chart schedules, unbound chart views). */
  carriedDisabled: ComponentCarryEntry[];
  /** M-07: apps built from a legacy template snapshot whose stored JSON
   * never recorded the listed components. Those components were built
   * empty for safety; this list is the disclosure that they are missing
   * (unverifiable), not explicitly empty in the source. */
  legacyTemplateApps: {
    appCode: string;
    sourceAppId: string;
    missingComponents: string[];
    /** Recorded but uninterpretable components (M-07-R2-A). */
    invalidComponents: string[];
    sourceVersionUnknown: boolean;
  }[];
}

export interface CopyOutcome {
  notCarried: ComponentCarryEntry[];
  carriedDisabled: ComponentCarryEntry[];
  crossAppActionsKept: { actionName: string; targetAppId: string }[];
}

interface CarryReport {
  notCarried: ComponentCarryEntry[];
  carriedDisabled: ComponentCarryEntry[];
}

/**
 * Hotfix §7.2: rebase a chart configuration onto a copied/instantiated
 * app. Chart ids are regenerated, field references follow the field
 * mapping, view bindings follow the view mapping (an unmapped view
 * unbinds the chart instead of pointing at the source app), createdBy
 * becomes the operator, and schedules are always carried disabled -- a
 * scheduled snapshot executes as its creator, so silently inheriting the
 * source creator plus an enabled schedule would smuggle a foreign
 * execution identity into the new app.
 */
function remapChartsForCarry(
  source: AppVersionRow['chartConfiguration'],
  fieldMapping: ReadonlyMap<string, string>,
  viewMapping: ReadonlyMap<string, string>,
  operatorId: string,
): { configuration: AppVersionRow['chartConfiguration'] } & CarryReport {
  const notCarried: ComponentCarryEntry[] = [];
  const carriedDisabled: ComponentCarryEntry[] = [];
  const charts: AppVersionRow['chartConfiguration']['charts'] = [];
  for (const chart of source.charts) {
    const remapField = (fieldId: string) => fieldMapping.get(fieldId);
    const groupBy = chart.groupBy.map((key) => ({ ...key, fieldId: remapField(key.fieldId) ?? '' }));
    const measures = chart.measures.map((measure) => 'fieldId' in measure && measure.fieldId
      ? { ...measure, fieldId: remapField((measure as { fieldId: string }).fieldId) ?? '' } : measure);
    const conditions = chart.conditions?.map((condition) => ({ ...condition, fieldId: remapField(condition.fieldId) ?? '' }));
    const sort = chart.sort && 'fieldId' in chart.sort && chart.sort.fieldId
      ? { ...chart.sort, fieldId: remapField((chart.sort as { fieldId: string }).fieldId) ?? '' } : chart.sort;
    const unmapped = [...groupBy, ...measures, ...(conditions ?? [])]
      .some((entry) => 'fieldId' in entry && entry.fieldId === '') || (sort && 'fieldId' in sort && sort.fieldId === '');
    if (unmapped) {
      notCarried.push({
        component: 'chartConfiguration', item: chart.name,
        reason: 'Chart references a field that was not carried over',
      });
      continue;
    }
    let viewId = chart.viewId;
    if (viewId) {
      const mapped = viewMapping.get(viewId);
      if (mapped) viewId = mapped;
      else {
        viewId = undefined;
        carriedDisabled.push({
          component: 'chartConfiguration', item: chart.name,
          reason: 'Chart view binding dropped: the bound view was not carried over',
        });
      }
    }
    let schedule = chart.schedule;
    if (schedule?.enabled) {
      schedule = { ...schedule, enabled: false };
      carriedDisabled.push({
        component: 'chartConfiguration', item: chart.name,
        reason: 'Chart schedule is carried disabled; the new app administrator re-enables it after review',
      });
    }
    charts.push({
      ...chart, id: randomUUID(), groupBy, measures, conditions, sort, viewId, schedule,
      createdBy: operatorId,
    });
  }
  return { configuration: { charts }, notCarried, carriedDisabled };
}

/**
 * Hotfix §7.3: rebase notification rules onto a copied/instantiated app.
 * Rules are carried disabled, concrete directory recipients (user /
 * organization / group) are stripped and itemised, relative recipients
 * (creator / assignees / comment-author) survive, user-field recipients
 * and template placeholders follow the field mapping, and a rule whose
 * placeholder, condition, or workflow reference cannot be resolved is
 * not carried at all -- itemised, never silently dropped or silently
 * inherited.
 */
function remapNotificationsForCarry(
  source: NotificationRule[],
  fieldMapping: ReadonlyMap<string, string>,
  workflow: {
    stateCodes: ReadonlySet<string>;
    /** Copy path: workflow ids are preserved, membership is enough. */
    actionIds?: ReadonlySet<string>;
    /** Template path: workflow ids are regenerated, translate via the map. */
    actionIdMap?: ReadonlyMap<string, string>;
  } | null,
): { rules: NotificationRule[] } & CarryReport {
  const notCarried: ComponentCarryEntry[] = [];
  const carriedDisabled: ComponentCarryEntry[] = [];
  const rules: NotificationRule[] = [];
  for (const rule of source) {
    const item = rule.title;
    let unresolved = false;
    const remapText = (text: string) => text.replace(notificationPlaceholders, (match, fieldId: string) => {
      const mapped = fieldMapping.get(fieldId) ?? fieldMapping.get(fieldId.toLowerCase());
      if (!mapped) { unresolved = true; return match; }
      return `{{${mapped}}}`;
    });
    const title = remapText(rule.title);
    const body = remapText(rule.body);
    const conditions = rule.conditions.map((condition) => ({
      ...condition, fieldId: fieldMapping.get(condition.fieldId) ?? '',
    }));
    if (conditions.some(({ fieldId }) => fieldId === '')) unresolved = true;
    if (unresolved) {
      notCarried.push({
        component: 'notificationRules', item,
        reason: 'Rule references a field (placeholder or condition) that was not carried over',
      });
      continue;
    }
    let actionId = rule.actionId;
    if (actionId) {
      if (workflow?.actionIdMap) {
        const mapped = workflow.actionIdMap.get(actionId);
        if (!mapped) {
          notCarried.push({
            component: 'notificationRules', item,
            reason: 'Rule is bound to a workflow action that was not carried over',
          });
          continue;
        }
        actionId = mapped;
      } else if (!workflow?.actionIds?.has(actionId)) {
        notCarried.push({
          component: 'notificationRules', item,
          reason: 'Rule is bound to a workflow action that was not carried over',
        });
        continue;
      }
    }
    if (rule.stateCode && !workflow?.stateCodes.has(rule.stateCode)) {
      notCarried.push({
        component: 'notificationRules', item,
        reason: 'Rule is bound to a workflow state that was not carried over',
      });
      continue;
    }
    const recipients: NotificationRule['recipients'] = [];
    let stripped = 0;
    let userFieldLost = false;
    for (const recipient of rule.recipients) {
      if (recipient.kind === 'user' || recipient.kind === 'organization' || recipient.kind === 'group') {
        stripped += 1;
        notCarried.push({
          component: 'notificationRules', item,
          reason: `Recipient (${recipient.kind}) is a concrete directory identity and is not carried over`,
        });
      } else if (recipient.kind === 'user-field') {
        const mapped = fieldMapping.get(recipient.id);
        if (mapped) recipients.push({ ...recipient, id: mapped });
        else userFieldLost = true;
      } else {
        recipients.push(recipient);
      }
    }
    if (userFieldLost || !recipients.length) {
      notCarried.push({
        component: 'notificationRules', item,
        reason: userFieldLost ? 'Rule user-field recipient was not carried over' : 'All recipients were stripped; the rule is not carried',
      });
      continue;
    }
    void stripped;
    rules.push({ ...rule, id: randomUUID(), enabled: false, title, body, conditions, recipients, actionId });
    carriedDisabled.push({
      component: 'notificationRules', item,
      reason: 'Notification rules are carried disabled; the new app administrator reviews and re-enables them',
    });
  }
  return { rules, notCarried, carriedDisabled };
}

@Injectable()
export class AppSchemaService {
  constructor(
    private readonly authorization: AuthorizationService,
    private readonly featureGates: FeatureGateService,
  ) {}

  private auditRef(context: TenantContext, app: { id: string; spaceId?: string | null }) {
    return {
      tenantId: context.tenantId, spaceId: app.spaceId ?? null, appId: app.id, actorId: context.userId,
    };
  }

  /**
   * Hotfix §8.1 writer discipline: before writing a draft row, lock it and
   * re-verify it is still the app's open draft. If the row was published
   * while this transaction waited, the write aborts -- a published row is
   * never edited as if it were still a draft.
   */
  async lockDraftRow(tx: TenantTransaction, context: TenantContext, appId: string, version: number) {
    const row = await lockVersionRow(tx, context.tenantId, appId, version, 'update');
    if (!row) throw new NotFoundException();
    const [app] = await tx.select({ draftSchemaVersion: apps.draftSchemaVersion }).from(apps)
      .where(and(eq(apps.tenantId, context.tenantId), eq(apps.id, appId)));
    if (!app || app.draftSchemaVersion !== version) {
      throw new ConflictException('The draft was published while editing; reopen it on the new baseline');
    }
    return row;
  }

  /**
   * Hotfix §6: record one component edit in the draft's revision chain.
   * The caller must already hold the draft row lock (lockDraftRow); the
   * revision is allocated here, under that lock, so chain order is total.
   * Publish later accepts a component value only when its hash equals the
   * afterHash of the component's last recorded edit (or the birth
   * manifest's baseline hash when never edited) -- that final-revision
   * match is what separates "user deliberately cleared this" from "a
   * write path silently dropped it".
   */
  async recordComponentEdit(
    tx: TenantTransaction, context: TenantContext, app: { id: string; spaceId?: string | null },
    version: number, component: CarriedComponent, before: unknown, after: unknown,
  ): Promise<number> {
    await lockVersionRow(tx, context.tenantId, app.id, version, 'update');
    const chain = await readDraftChain(tx, context.tenantId, app.id, version);
    const revision = chain.headRevision + 1;
    await writeVersionAuditEvent(tx, this.auditRef(context, app), 'app-config.set', {
      draftVersion: version, component,
      beforeDigest: componentDigest(component, before), afterDigest: componentDigest(component, after),
      beforeHash: componentHash(before), afterHash: componentHash(after), revision,
    });
    return revision;
  }

  private inTransaction<T>(context: TenantContext, transaction: TenantTransaction | undefined,
    operation: (tx: TenantTransaction) => Promise<T>,
  ) {
    return transaction ? operation(transaction) : withTenantTransaction(context, operation);
  }

  async createApp(context: TenantContext,
    { template, spaceId, acceptRestrictedSpacePlacement, initialAudience, ...input }:
      z.infer<typeof createAppInput> & { initialAudience?: 'everyone' | 'creator-only' },
    transaction?: TenantTransaction) {
    try {
      return await this.inTransaction(context, transaction, async (tx) => {
        if (!await this.authorization.canCreateApp(tx, context)) throw new ForbiddenException('Permission denied');
        let restrictedSpacePlacement = false;
        if (spaceId) {
          const access = await this.authorization.spaceAccess(tx, context, spaceId);
          if (!access.canEnter || access.space.status !== 'active') throw new NotFoundException('无权限');
          if (access.space.onlyAdminsCreateApps && !access.isSpaceAdmin && !access.isTenantAdmin) {
            throw new ForbiddenException('Only space administrators can create apps in this space');
          }
          // CORE-B1 (contract 4.4 / M-3): the space boundary makes the
          // workspace-wide default unreachable inside a members-only
          // space, so creating there is a RESTRICTED placement. It is
          // never inferred from the inherited space context: without an
          // explicit confirmation the create is refused with a structured
          // conflict the caller can present and retry; with it, the app
          // starts creator-only (the pre-B1 default) inside that space.
          if (access.space.visibility !== 'public' && !acceptRestrictedSpacePlacement) {
            throw new ConflictException({
              code: 'SPACE_AUDIENCE_CONFLICT',
              message: 'This space does not allow every workspace member to view and add records',
              spaceId, spaceName: access.space.name, visibility: access.space.visibility,
            });
          }
          restrictedSpacePlacement = access.space.visibility !== 'public';
        }
        const [app] = await tx.insert(apps).values({
          ...input, tenantId: context.tenantId, createdBy: context.userId, spaceId: spaceId ?? null,
        }).returning();
        if (spaceId) {
          await tx.insert(spaceAuditEvents).values({
            tenantId: context.tenantId, spaceId, appId: app.id, actorId: context.userId,
            action: 'app.create-in-space', details: { code: app.code },
          });
        }
        const identity = { tenantId: context.tenantId, appId: app.id };
        await insertVersionRow(tx, this.auditRef(context, app), buildVersionRow({
          tenantId: context.tenantId, appId: app.id, version: app.publishedSchemaVersion, kind: 'initial',
        }), { kind: 'initial' });
        await tx.insert(appCounters).values(identity);
        if (template === 'customers') {
          const [customer] = await tx.insert(fields).values([
            { ...identity, introducedIn: 1, type: 'text', code: 'name', name: 'Name', searchMode: 'name' },
            { ...identity, introducedIn: 1, type: 'text', code: 'name-kana', name: 'Name kana', searchMode: 'kana' },
            { ...identity, introducedIn: 1, type: 'text', code: 'customer-id', name: 'Customer ID', searchMode: 'customer-id' },
            { ...identity, introducedIn: 1, type: 'phone', code: 'phone', name: 'Phone' },
            { ...identity, introducedIn: 1, type: 'email', code: 'email', name: 'Email' },
          ]).returning({ fieldId: fields.fieldId });
          app.titleFieldId = customer.fieldId;
          await tx.update(apps).set({ titleFieldId: customer.fieldId }).where(and(
            eq(apps.tenantId, context.tenantId), eq(apps.id, app.id),
          ));
        }
        if (template === 'crm') await buildCrmTemplate(tx, context, app, input);
        if (template === 'daily-report') await buildDailyReportTemplate(tx, context, app);
        if (template === 'expenses') await buildExpensesTemplate(tx, context, app);
        if (template === 'approval') await buildApprovalTemplate(tx, context, app);
        if (template) {
          // A1: built-in templates are born with a real published v1
          // schema (fields land on the published version), so they are
          // published from birth -- stamp the explicit marker.
          await tx.update(apps).set({ firstPublishedAt: sql`clock_timestamp()` }).where(and(
            eq(apps.tenantId, context.tenantId), eq(apps.id, app.id),
          ));
        }
        // CORE-B1 (contract 4.3): the product creation funnels that land
        // here (from-scratch, designer templates, Excel/CSV import, MCP)
        // start life with the colleague-sharing preset already on the
        // DRAFT -- every formal tenant member can view and add records
        // from the first publish, with no second publish round. The
        // published birth row keeps its empty ACL, so an unpublished app
        // stays invisible until the author publishes (B1-01). Explicit
        // opt-outs keep the creator-only start: integration-bound
        // external apps (initialAudience) and confirmed restricted space
        // placements (4.4).
        if (initialAudience !== 'creator-only' && !restrictedSpacePlacement) {
          await this.shareDraftWithColleagues(context, app.id, tx);
          const [fresh] = await tx.select().from(apps).where(and(
            eq(apps.tenantId, context.tenantId), eq(apps.id, app.id),
          ));
          return fresh ?? app;
        }
        return app;
      });
    } catch (error) {
      if (postgresErrorCode(error) === '23505') throw new ConflictException('App code already in use');
      throw error;
    }
  }

  async list(context: TenantContext, bin: boolean, filters: { groupId?: string; spaceId?: string } = {}) {
    return withTenantTransaction(context, async (tx) => {
      if (bin && !await this.authorization.requireRecycleAccess(tx, context)) throw new ForbiddenException('无权限');
      // Q11-CODE-06: the bin list must surface everything the restore
      // disposition can act on. A tenant administrator with recycle access
      // additionally sees applications orphaned by a deleted space (the
      // restore/create fallback scope); ordinary members keep exactly the
      // management scope, nothing widens for them.
      let binScope = this.authorization.appManagementScope(context);
      if (bin) {
        const [member] = await tx.select({ isAdmin: tenantMembers.isAdmin }).from(tenantMembers).where(and(
          eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
          isNull(tenantMembers.disabledAt),
        ));
        if (member?.isAdmin) {
          binScope = or(binScope, and(
            eq(apps.tenantId, context.tenantId),
            sql`EXISTS (SELECT 1 FROM spaces s WHERE s.tenant_id = ${apps.tenantId}
              AND s.id = ${apps.spaceId} AND s.deleted_at IS NOT NULL)`,
          ))!;
        }
      }
      const rows = await tx.select({
        id: apps.id, code: apps.code, name: apps.name, description: apps.description, icon: apps.icon,
        sortOrder: apps.sortOrder,
        archivedAt: apps.archivedAt,
        // A4: the explicit never-published marker drives the UI status
        // label (未公開), never the version number.
        firstPublishedAt: apps.firstPublishedAt,
        deletedAt: apps.deletedAt, spaceId: apps.spaceId,
        groupId: apps.groupId, groupName: appGroups.name,
        isFavorite: sql<boolean>`${appFavorites.appId} IS NOT NULL`,
        // Q11: the restore deadline is a database-clock definition
        // (deleted_at + 14 days); changeLifecycle enforces this predicate.
        restoreDeadline: sql<string | null>`CASE WHEN ${apps.deletedAt} IS NULL THEN NULL ELSE ${apps.deletedAt} + interval '14 days' END`,
        restorable: sql<boolean>`${apps.deletedAt} IS NOT NULL AND ${apps.deletedAt} + interval '14 days' > clock_timestamp()`,
      }).from(apps).leftJoin(appGroups, and(
        eq(appGroups.tenantId, apps.tenantId), eq(appGroups.id, apps.groupId),
      )).leftJoin(appFavorites, and(
        eq(appFavorites.tenantId, apps.tenantId), eq(appFavorites.appId, apps.id),
        eq(appFavorites.userId, context.userId),
      )).where(and(
        filters.groupId ? eq(apps.groupId, filters.groupId) : undefined,
        filters.spaceId ? eq(apps.spaceId, filters.spaceId) : undefined,
        bin ? binScope : this.authorization.appScope(context, undefined),
        bin ? sql`${apps.deletedAt} IS NOT NULL` : isNull(apps.deletedAt),
        // CORE-B9 item 3: inside one space the manager's persisted order
        // leads (NULLS LAST under ASC), then the name order used elsewhere.
      )).orderBy(...(filters.spaceId && !bin
        ? [asc(apps.sortOrder), asc(apps.name), asc(apps.id)]
        : [asc(apps.name), asc(apps.id)]));
      // CORE-B9 item 6 (audit U-06 / B6 section 6-3): each live app's
      // newest record update VISIBLE TO THIS CALLER (record-level view
      // scope, not the manage-scope statistics figure). Apps the
      // caller cannot open for viewing (maintenance mode for
      // non-managers, ACL misses) report null, never another scope's
      // timestamp. The bin list skips the enrichment entirely.
      if (bin) return rows.map((row) => ({ ...row, recordUpdatedAt: null }));
      return this.enrichRecordUpdatedAt(tx, context, rows);
    });
  }

  /**
   * Perfection C5 (P-06, ex C1 #32 / B9-F1): the recordUpdatedAt
   * enrichment used to run access() + a max() query PER APP (5+
   * queries each, linear in the app count). It now bulk-loads the
   * published snapshots and field rows for every listed app in two
   * queries, rebuilds each app's RecordAccess in memory (the exact
   * getFields fieldEdits semantics), groups apps by their record
   * scope signature (published ACL + field types), and answers each
   * UNRESTRICTED group with ONE grouped max() query. Only apps whose
   * ACL actually restricts record visibility keep a per-app query.
   * Semantics are unchanged: maintenance-mode apps report null to
   * non-managers, and a restricted scope never leaks another scope's
   * timestamp.
   */
  private async enrichRecordUpdatedAt<T extends { id: string }>(tx: TenantTransaction, context: TenantContext,
    rows: T[]): Promise<(T & { recordUpdatedAt: string | null })[]> {
    const blank = () => rows.map((row) => ({ ...row, recordUpdatedAt: null as string | null }));
    if (!rows.length) return blank();
    const appIds = rows.map(({ id }) => id);
    const principal = await this.authorization.principal(tx, context).catch(() => undefined);
    if (!principal) return blank();
    const appRows = await tx.select({
      id: apps.id, publishedSchemaVersion: apps.publishedSchemaVersion, maintenanceMode: apps.maintenanceMode,
    }).from(apps).where(and(eq(apps.tenantId, context.tenantId), inArray(apps.id, appIds)));
    const appById = new Map(appRows.map((row) => [row.id, row]));
    const snapshots = await tx.select({
      appId: appVersions.appId, version: appVersions.version,
      aclConfiguration: appVersions.aclConfiguration, fieldEdits: appVersions.fieldEdits,
    }).from(appVersions).where(and(eq(appVersions.tenantId, context.tenantId), inArray(appVersions.appId, appIds)));
    const snapshotByKey = new Map(snapshots.map((row) => [row.appId + ':' + row.version, row]));
    const fieldRows = await tx.select({
      appId: fields.appId, introducedIn: fields.introducedIn,
      fieldId: fields.fieldId, code: fields.code, name: fields.name, type: fields.type, required: fields.required,
      uniqueValue: fields.uniqueValue, autoNumber: fields.autoNumber, searchMode: fields.searchMode,
      options: fields.options, lookup: fields.lookup, related: fields.related, table: fields.table, formula: fields.formula,
      layoutElement: fields.layoutElement, attributes: fields.attributes,
    }).from(fields).where(and(eq(fields.tenantId, context.tenantId), inArray(fields.appId, appIds)))
      .orderBy(fields.introducedIn, fields.code);
    const fieldsByApp = new Map<string, typeof fieldRows>();
    for (const row of fieldRows) {
      const list = fieldsByApp.get(row.appId) ?? [];
      list.push(row);
      fieldsByApp.set(row.appId, list);
    }
    // Maintenance gate (mirrors access()): tenant admins and holders
    // of the app 'manage' action are managers; one query resolves the
    // caller's managed set for every listed app at once.
    const [member] = await tx.select({ isAdmin: tenantMembers.isAdmin }).from(tenantMembers).where(and(
      eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
      isNull(tenantMembers.disabledAt)));
    const managedIds = member?.isAdmin ? new Set(appIds) : new Set((await tx.select({ id: apps.id }).from(apps)
      .where(this.authorization.appScope(context, undefined, 'manage'))).map(({ id }) => id));
    const updatedByApp = new Map<string, string | null>(appIds.map((id) => [id, null]));
    const groups = new Map<string, { access: RecordAccess; appIds: string[] }>();
    for (const row of rows) {
      const app = appById.get(row.id);
      const snapshot = app && snapshotByKey.get(row.id + ':' + app.publishedSchemaVersion);
      if (!app || !snapshot) continue;
      if (app.maintenanceMode && !managedIds.has(row.id)) continue;
      const definitions = (fieldsByApp.get(row.id) ?? [])
        .filter(({ introducedIn }) => introducedIn <= app.publishedSchemaVersion)
        .flatMap((field) => {
          const { appId: _appId, introducedIn: _introducedIn, ...definition } = field;
          const edited = snapshot.fieldEdits[field.fieldId];
          return edited === null ? [] : [edited ?? definition as FieldDefinition];
        });
      const access: RecordAccess = {
        acl: snapshot.aclConfiguration, principal,
        types: new Map(definitions.map((field) => [field.fieldId, field.type])),
        formulaRefs: formulaReferences(definitions),
      };
      const signature = JSON.stringify([snapshot.aclConfiguration,
        definitions.map((field) => [field.fieldId, field.type])]);
      const group = groups.get(signature) ?? { access, appIds: [] };
      group.appIds.push(row.id);
      groups.set(signature, group);
    }
    for (const { access, appIds: groupIds } of groups.values()) {
      const scope = this.authorization.recordScope(access, 'view');
      if (!scope) {
        const latest = await tx.select({
          appId: records.appId, updatedAt: sql<string | null>`max(${records.updatedAt})`,
        }).from(records).where(and(
          eq(records.tenantId, context.tenantId), inArray(records.appId, groupIds), isNull(records.deletedAt),
        )).groupBy(records.appId);
        for (const { appId, updatedAt } of latest) {
          updatedByApp.set(appId, updatedAt ? new Date(updatedAt).toISOString() : null);
        }
      } else {
        for (const appId of groupIds) {
          const [latest] = await tx.select({
            updatedAt: sql<string | null>`max(${records.updatedAt})`,
          }).from(records).where(and(
            eq(records.tenantId, context.tenantId), eq(records.appId, appId),
            isNull(records.deletedAt), scope,
          ));
          updatedByApp.set(appId, latest?.updatedAt ? new Date(latest.updatedAt).toISOString() : null);
        }
      }
    }
    return rows.map((row) => ({ ...row, recordUpdatedAt: updatedByApp.get(row.id) ?? null }));
  }

  async setFavorite(context: TenantContext, appId: string, isFavorite: boolean) {
    if (context.principalKind === 'guest' || context.principalKind === 'sample-guest') {
      throw new ForbiddenException('无权限');
    }
    return withTenantTransaction(context, async (tx) => {
      const { tenantId, userId } = context;
      if (isFavorite) {
        const [app] = await tx.select({ id: apps.id }).from(apps)
          .where(this.authorization.appScope(context, appId)).for('key share');
        if (!app) throw new NotFoundException('无权限');
        await tx.insert(appFavorites).values({ tenantId, userId, appId }).onConflictDoNothing();
      } else {
        await tx.delete(appFavorites).where(and(
          eq(appFavorites.tenantId, tenantId), eq(appFavorites.userId, userId), eq(appFavorites.appId, appId),
        ));
      }
      return { isFavorite };
    });
  }

  async managedApp(tx: TenantTransaction, context: TenantContext, appId: string, deleted = false) {
    const [app] = await tx.select().from(apps).where(and(
      this.authorization.appManagementScope(context), eq(apps.id, appId),
      deleted ? sql`${apps.deletedAt} IS NOT NULL` : isNull(apps.deletedAt),
    )).for('update');
    if (!app) throw new NotFoundException('无权限');
    return app;
  }

  async settings(context: TenantContext, appId: string, input?: z.infer<typeof settingsInput>) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.managedApp(tx, context, appId);
      if (!input) return app;
      if (input.titleFieldId) {
        const definitions = await this.getFields(tx, context, appId, app.publishedSchemaVersion);
        if (!definitions.some(({ fieldId }) => fieldId === input.titleFieldId)) {
          throw new ConflictException('Title field must exist in the published version');
        }
      }
      const [saved] = await tx.update(apps).set(input).where(and(
        eq(apps.tenantId, context.tenantId), eq(apps.id, appId),
      )).returning();
      // R7-B: the history-recording (N5) and maintenance-mode (Q10) toggles
      // are governed switches -- every actual change lands in the tenant
      // audit trail with actor and new value.
      if (input.historyDisabled !== undefined && input.historyDisabled !== app.historyDisabled) {
        await writeTenantAudit(tx, context, 'app.history-recording.update', 'app', appId,
          { historyDisabled: input.historyDisabled });
      }
      if (input.maintenanceMode !== undefined && input.maintenanceMode !== app.maintenanceMode) {
        await writeTenantAudit(tx, context, 'app.maintenance-mode.update', 'app', appId,
          { maintenanceMode: input.maintenanceMode });
      }
      // N4 N1-20: a search-scope change must reach the index layer --
      // audit it and enqueue an application event; the indexer (the
      // single consumer) drops or rebuilds this application's
      // documents according to the new designation.
      if (input.searchExcluded !== undefined && input.searchExcluded !== app.searchExcluded) {
        await writeTenantAudit(tx, context, 'app.search-scope.update', 'app', appId,
          { searchExcluded: input.searchExcluded });
        await enqueueSearchEvent(tx, context.tenantId, 'app', appId);
      }
      return saved;
    });
  }

  /**
   * R7-B (Q10): the settings-facing "applications referencing this app"
   * list -- every other live application's published Lookup / related-record
   * field whose target is this application. Read-only; computed from the
   * published field definitions, never from draft state.
   */
  async referencedBy(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.managedApp(tx, context, appId);
      const rows = await tx.select({
        id: apps.id, name: apps.name, version: apps.publishedSchemaVersion,
      }).from(apps).where(and(eq(apps.tenantId, context.tenantId), isNull(apps.deletedAt)));
      const references: {
        appId: string; appName: string; fieldId: string; fieldName: string; kind: 'lookup' | 'related';
      }[] = [];
      for (const row of rows) {
        if (row.id === appId) continue;
        const definitions = await this.getFields(tx, context, row.id, row.version);
        for (const field of definitions) {
          if (field.lookup?.appId === appId) {
            references.push({ appId: row.id, appName: row.name, fieldId: field.fieldId, fieldName: field.name, kind: 'lookup' });
          } else if (field.related?.appId === appId) {
            references.push({ appId: row.id, appName: row.name, fieldId: field.fieldId, fieldName: field.name, kind: 'related' });
          }
        }
      }
      references.sort((a, b) => a.appName.localeCompare(b.appName) || a.fieldName.localeCompare(b.fieldName));
      return { references };
    });
  }

  async changeLifecycle(context: TenantContext, appId: string, action: 'archive' | 'activate' | 'delete' | 'restore',
    options: { targetSpaceId?: string | null; detachFromSpace?: boolean } = {}) {
    return withTenantTransaction(context, async (tx) => {
      if (action === 'delete' || action === 'restore') await lockSchemaChanges(tx, context);
      if (action === 'restore' && !await this.authorization.requireRecycleAccess(tx, context)) {
        throw new ForbiddenException('无权限');
      }
      let app: typeof apps.$inferSelect;
      try {
        app = await this.managedApp(tx, context, appId, action === 'restore');
      } catch (error) {
        if (action !== 'restore' || !(error instanceof NotFoundException)) throw error;
        // Q11 disposition (mirrors the R3 move gate): an application whose
        // space was deleted falls outside every space boundary, so the bin
        // would be a dead end. A tenant administrator (recycle access was
        // checked above) may still restore it -- into a target space or
        // detached -- through the space checks below.
        const [row] = await tx.select().from(apps).where(and(
          eq(apps.tenantId, context.tenantId), eq(apps.id, appId), sql`${apps.deletedAt} IS NOT NULL`,
        )).for('update');
        const [space] = row?.spaceId ? await tx.select({ status: spaces.status }).from(spaces).where(and(
          eq(spaces.tenantId, context.tenantId), eq(spaces.id, row.spaceId),
        )) : [];
        const [member] = await tx.select({ isAdmin: tenantMembers.isAdmin }).from(tenantMembers).where(and(
          eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
          isNull(tenantMembers.disabledAt),
        ));
        if (!row || space?.status !== 'deleted' || !member?.isAdmin) throw error;
        app = row;
      }
      if (action === 'delete') {
        const definitions = await this.getFields(tx, context, appId, app.publishedSchemaVersion);
        const problems = await inboundReferences(tx, context, this, this.authorization, appId, definitions, [], true);
        if (problems.length) throw new ConflictException({ message: 'Dependency check failed', problems });
      }
      const inbound = await tx.select({ appId: recordReferences.appId }).from(recordReferences).where(and(
        eq(recordReferences.tenantId, context.tenantId), eq(recordReferences.targetAppId, appId),
      )).limit(1);
      if (action === 'delete' && inbound.length) throw new ConflictException('The application has incoming record references');
      let restoreSpaceId: string | null | undefined;
      if (action === 'restore') {
        // Q11: 14-day restore window on the database clock -- the same
        // predicate the recycle-bin list presents as restoreDeadline.
        const [window] = await tx.select({
          expired: sql<boolean>`${apps.deletedAt} + interval '14 days' <= clock_timestamp()`,
        }).from(apps).where(and(eq(apps.tenantId, context.tenantId), eq(apps.id, app.id)));
        if (window?.expired) {
          throw new BadRequestException('The 14-day restore window has passed; the application can only be purged.');
        }
        // An active purge task owns the application exclusively.
        const [activePurge] = await tx.select({ id: appPurgeTasks.id }).from(appPurgeTasks).where(and(
          eq(appPurgeTasks.tenantId, context.tenantId), eq(appPurgeTasks.appId, app.id),
          sql`${appPurgeTasks.status} IN ('PENDING', 'RUNNING', 'VERIFYING')`,
        )).limit(1);
        if (activePurge) throw new ConflictException('A purge task is in progress for this application');
        if (app.spaceId) {
          const [space] = await tx.select().from(spaces).where(and(
            eq(spaces.tenantId, context.tenantId), eq(spaces.id, app.spaceId),
          ));
          if (space && space.status === 'deleted') {
            if (options.detachFromSpace) {
              restoreSpaceId = null;
            } else if (options.targetSpaceId) {
              // Same target-side gate as the application move precheck:
              // the target must be active and administered by the actor.
              const [target] = await tx.select().from(spaces).where(and(
                eq(spaces.tenantId, context.tenantId), eq(spaces.id, options.targetSpaceId),
              )).for('update');
              if (!target) throw new NotFoundException('Target space not found');
              if (target.status !== 'active') throw new BadRequestException('Target space is not active');
              const access = await this.authorization.spaceAccess(tx, context, target.id);
              if (!access.isSpaceAdmin && !access.isTenantAdmin) {
                throw new ForbiddenException('Space admin rights are required to restore an application into this space');
              }
              restoreSpaceId = target.id;
            } else {
              throw new ConflictException({
                message: 'The application space is deleted; restore the space first, choose a target space, or detach the application',
                problems: [{ kind: 'space-deleted', spaceId: space.id, spaceName: space.name }],
              });
            }
          }
        }
      }
      if (action === 'restore') {
        const definitions = await this.getFields(tx, context, appId, app.publishedSchemaVersion);
        const problems = await outgoingReferences(tx, context, this, appId, definitions);
        if (problems.length) throw new ConflictException({ message: 'Dependency check failed', problems });
        const [outbound] = await tx.select({ appId: recordReferences.targetAppId }).from(recordReferences)
          .innerJoin(apps, and(eq(apps.tenantId, recordReferences.tenantId), eq(apps.id, recordReferences.targetAppId)))
          .where(and(eq(recordReferences.tenantId, context.tenantId), eq(recordReferences.appId, appId),
            sql`${apps.deletedAt} IS NOT NULL`)).limit(1);
        if (outbound) throw new ConflictException('A referenced application is in the recycle bin');
      }
      const now = new Date().toISOString();
      const change = {
        archive: { archivedAt: now }, activate: { archivedAt: null }, delete: { deletedAt: now }, restore: { deletedAt: null },
      }[action];
      const finalChange = action === 'restore' && restoreSpaceId !== undefined
        ? { ...change, spaceId: restoreSpaceId } : change;
      const [saved] = await tx.update(apps).set(finalChange).where(and(
        eq(apps.tenantId, context.tenantId), eq(apps.id, app.id),
      )).returning();
      await enqueueSearchEvent(tx, context.tenantId, 'app', appId);
      return saved;
    });
  }

  async copy(context: TenantContext, appId: string, input: z.infer<typeof appInput>) {
    try {
      return await withTenantTransaction(context, async (tx) => {
        await lockSchemaChanges(tx, context);
        if (!await this.authorization.canCreateApp(tx, context)) throw new ForbiddenException('无权限');
        const source = await this.managedApp(tx, context, appId);
        const { description, icon, themeColor, duplicateHint, numericPrecision, adminMemo, attachmentMaxBytes, attachmentMaxCount, attachmentTypes, localDrafts, commentsEnabled, inlineEditEnabled, thumbnailsEnabled } = source;
        const [copy] = await tx.insert(apps).values({
          ...input, description, icon, themeColor, duplicateHint, numericPrecision, adminMemo, attachmentMaxBytes, attachmentMaxCount, attachmentTypes, localDrafts, commentsEnabled, inlineEditEnabled, thumbnailsEnabled,
          tenantId: context.tenantId, createdBy: context.userId,
          // A1: a copy is born published (see the version-row note below).
          firstPublishedAt: sql`clock_timestamp()`,
        }).returning();
        const identity = { tenantId: context.tenantId, appId: copy.id };
        // The version row is inserted ONCE, complete, at the end of the
        // copy (insertVersionRow) -- the old "empty row + per-component
        // UPDATE" assembly is exactly the pattern that silently dropped
        // charts and notification rules.
        await tx.insert(appCounters).values(identity);
        const definitions = await this.getFields(tx, context, appId, source.publishedSchemaVersion);
        const fieldMapping = new Map(definitions.flatMap(({ fieldId, table }) =>
          [fieldId, ...(table?.fields.map((child) => child.fieldId) ?? [])]).map((id) => [id, randomUUID()]));
        // The field rows are inserted AFTER the version row below: fields
        // carry a foreign key to app_versions (introduced_in), so the
        // complete v1 row must exist first. All components are computed
        // from the source snapshot and the pre-generated field mapping,
        // never from the copy's own half-written state.
        const insertCopiedFields = async () => {
          for (const { fieldId, code, name, type, required, uniqueValue, options, autoNumber, searchMode, formula, layoutElement, attributes, lookup, related, table } of definitions) {
            const copiedId = fieldMapping.get(fieldId)!;
            const rowFields = fieldMapping;
            await tx.insert(fields).values({
              ...identity, fieldId: copiedId, code, name, type, required, uniqueValue, options, searchMode, layoutElement, attributes, introducedIn: 1,
              table: table && { ...table, fields: table.fields.map((child) => ({
                ...child, fieldId: rowFields.get(child.fieldId)!,
                formula: child.formula ? mapFormulaReferences(child.formula, (id) => rowFields.get(id)!) : null,
              })) },
              related: related && { ...related, localFieldId: fieldMapping.get(related.localFieldId)! },
              lookup: lookup && {
                ...lookup,
                localKeyFieldId: fieldMapping.get(lookup.localKeyFieldId)!,
                copies: lookup.copies.map((entry) => ({ ...entry, targetFieldId: fieldMapping.get(entry.targetFieldId)! })),
              },
              formula: formula ? mapFormulaReferences(formula, (id) => fieldMapping.get(id)!) : undefined,
              autoNumber: autoNumber && {
                ...autoNumber, scopeFieldId: autoNumber.scopeFieldId && fieldMapping.get(autoNumber.scopeFieldId)!,
              },
            });
            if (source.titleFieldId === fieldId) copy.titleFieldId = copiedId;
          }
          if (copy.titleFieldId) await tx.update(apps).set({ titleFieldId: copy.titleFieldId })
            .where(and(eq(apps.tenantId, context.tenantId), eq(apps.id, copy.id)));
        };
        const sourceViews = await this.getViews(tx, context, appId, source.publishedSchemaVersion);
        const viewMapping = new Map(sourceViews.views.map(({ id }) => [id, randomUUID()]));
        const remap = <T extends { fieldId: string }>(value: T): T => ({
          ...value, fieldId: fieldMapping.get(value.fieldId)!,
        });
        const viewConfiguration: ViewConfiguration = {
          defaultId: sourceViews.defaultId ? viewMapping.get(sourceViews.defaultId)! : null,
          views: sourceViews.views.map((view) => ({
            ...view, id: viewMapping.get(view.id)!,
            columns: view.columns.map(remap), conditions: view.conditions.map(remap),
            aggregateFields: view.aggregateFields?.map((id) => fieldMapping.get(id)!),
            sort: view.sort && remap(view.sort),
            list: view.list && {
              ...view.list, sorts: view.list.sorts.map(remap), filters: view.list.filters.map(remap),
              summaries: view.list.summaries.map(remap),
            },
            pastDateFieldId: view.pastDateFieldId && fieldMapping.get(view.pastDateFieldId),
          })),
        };
        const formLayout = (await this.layout(tx, context, appId, source.publishedSchemaVersion)).map((row) => ({
          ...row, id: randomUUID(), cells: row.cells.map(remap),
          ...(row.groupFieldId && { groupFieldId: fieldMapping.get(row.groupFieldId)! }),
        }));
        // P4-T1: the category tree is copied with fresh node ids (records
        // are not copied, so no assignment remapping is needed). Written
        // unconditionally through the builder -- the old "only when nodes
        // exist" conditional update was another silent-drop surface.
        const sourceCategories = (await this.getVersion(tx, context, appId, source.publishedSchemaVersion)).categoryConfiguration;
        const categoryMapping = new Map(sourceCategories.nodes.map(({ id }) => [id, randomUUID()]));
        const categoryConfiguration: AppVersionRow['categoryConfiguration'] = {
          enabled: sourceCategories.enabled,
          nodes: sourceCategories.nodes.map((node) => ({
            ...node, id: categoryMapping.get(node.id)!,
            parentId: node.parentId ? categoryMapping.get(node.parentId)! : null,
          })),
        };
        // R1-06: record actions are copied too; self-targeting actions are
        // repointed at the copy, cross-app targets keep pointing at the
        // original target application (same rule as Lookup) and are
        // itemised in the outcome.
        const sourceActions = (await this.getVersion(tx, context, appId, source.publishedSchemaVersion)).actions;
        const copiedActions = sourceActions.map((action) => ({
          ...action, id: randomUUID(),
          targetAppId: action.targetAppId === appId ? copy.id : action.targetAppId,
          mappings: action.mappings.map((mapping) => ({
            targetFieldId: action.targetAppId === appId ? fieldMapping.get(mapping.targetFieldId)! : mapping.targetFieldId,
            source: mapping.source.kind === 'field'
              ? { kind: 'field' as const, fieldId: fieldMapping.get(mapping.source.fieldId)! }
              : mapping.source,
          })),
        }));
        const crossAppActionsKept = sourceActions
          .filter((action) => action.targetAppId !== appId)
          .map((action) => ({ actionName: action.name, targetAppId: action.targetAppId }));
        await copyWorkflow(tx, { tenantId: context.tenantId, appId }, identity, fieldMapping);
        const sourceRow = await this.getVersion(tx, context, appId, source.publishedSchemaVersion);
        const chartsCarry = remapChartsForCarry(sourceRow.chartConfiguration, fieldMapping, viewMapping, context.userId);
        // copyWorkflow preserves workflow state/action ids, so workflow
        // references in the source rules stay resolvable for the copy.
        const workflowDefinition = await currentWorkflow(tx, { tenantId: context.tenantId, appId });
        const workflowGraph = workflowDefinition ? await readWorkflowGraph(tx, workflowDefinition) : null;
        const notificationsCarry = remapNotificationsForCarry(sourceRow.notificationRules, fieldMapping,
          workflowGraph ? {
            actionIds: new Set(workflowGraph.actions.map((action) => action.id)),
            stateCodes: new Set(workflowGraph.states.map((state) => state.code)),
          } : null);
        const outcome: CopyOutcome = {
          notCarried: [
            {
              component: 'aclConfiguration', item: 'ACL configuration',
              reason: 'ACL is not copied; the copy starts with the default permissions (everyone in the workspace can view and add records)',
            },
            ...chartsCarry.notCarried, ...notificationsCarry.notCarried,
          ],
          carriedDisabled: [...chartsCarry.carriedDisabled, ...notificationsCarry.carriedDisabled],
          crossAppActionsKept,
        };
        await insertVersionRow(tx, this.auditRef(context, copy), buildVersionRow({
          tenantId: context.tenantId, appId: copy.id, version: 1, kind: 'copy', baseline: sourceRow,
          overrides: {
            // CORE-B1 (contract 4.3 #6): a copy does not inherit the
            // source ACL, but it starts from the same product default as
            // every other creation funnel. A copy is born published, so
            // the preset sits on its first version row directly.
            aclConfiguration: aclWithColleagueShare({ app: [], record: [], field: [] }),
            fieldEdits: {},
            formLayout, viewConfiguration, categoryConfiguration,
            chartConfiguration: chartsCarry.configuration,
            notificationRules: notificationsCarry.rules,
            actions: copiedActions,
          },
        }), { kind: 'copy', baseline: { appId, version: source.publishedSchemaVersion } });
        await insertCopiedFields();
        return { ...copy, outcome };
      });
    } catch (error) {
      if (postgresErrorCode(error) === '23505') throw new ConflictException('App code already in use');
      throw error;
    }
  }

  /**
   * R7-E (B7): read one app's published structure as a self-contained
   * snapshot for a space template. Returns null when the app has never
   * been published (callers record it as skipped). Mirrors exactly what
   * copy() reads: fields, views, layout, categories, actions, charts,
   * notification rules, workflow. (Charts and notifications were missing
   * from this snapshot shape entirely -- defect D3 at the type level.)
   */
  async readPublishedStructure(
    tx: TenantTransaction, context: TenantContext, appId: string,
  ): Promise<AppStructureSnapshot | null> {
    const [app] = await tx.select().from(apps).where(and(
      eq(apps.tenantId, context.tenantId), eq(apps.id, appId), isNull(apps.deletedAt),
    ));
    if (!app || !app.publishedSchemaVersion) return null;
    const version = app.publishedSchemaVersion;
    const fields = await this.getFields(tx, context, appId, version);
    const views = await this.getViews(tx, context, appId, version);
    const formLayout = await this.layout(tx, context, appId, version);
    const versionRow = await this.getVersion(tx, context, appId, version);
    const definition = await currentWorkflow(tx, { tenantId: context.tenantId, appId });
    const workflow = definition ? await readWorkflowGraph(tx, definition) : null;
    const { description, icon, themeColor, duplicateHint, numericPrecision, adminMemo,
      attachmentMaxBytes, attachmentMaxCount, attachmentTypes, localDrafts,
      commentsEnabled, inlineEditEnabled, thumbnailsEnabled, fiscalYearStartMonth, workflowEnabled } = app;
    return {
      sourceAppId: appId, sourceVersion: version, code: app.code, name: app.name, titleFieldId: app.titleFieldId,
      settings: {
        description, icon, themeColor, duplicateHint, numericPrecision, adminMemo,
        attachmentMaxBytes, attachmentMaxCount, attachmentTypes, localDrafts,
        commentsEnabled, inlineEditEnabled, thumbnailsEnabled, fiscalYearStartMonth, workflowEnabled,
      },
      fields, views, formLayout,
      categories: versionRow.categoryConfiguration,
      actions: versionRow.actions,
      charts: versionRow.chartConfiguration,
      notifications: versionRow.notificationRules,
      workflow: workflow ? { states: workflow.states, actions: workflow.actions } : null,
    };
  }

  /**
   * R7-E (B7): build every app of a space template inside the caller's
   * transaction, in two passes. Pass 1 creates the apps and fields;
   * references whose target app is part of the same template are left
   * pointing at the source ids and resolved in pass 2, once every app's
   * field mapping exists. References pointing OUTSIDE the template follow
   * the frozen policy: lookup/related fields are converted to plain text
   * fields, record actions are dropped, and workflow assignees bound to
   * concrete users/organizations/groups are stripped (creator/previous
   * and user-field sources survive). Every loss is reported.
   */
  async buildAppsFromStructure(
    tx: TenantTransaction, context: TenantContext, spaceId: string,
    structures: AppStructureSnapshot[],
  ): Promise<SpaceTemplateBuildOutcome> {
    const remapPresentation = <T extends {
      displayFieldIds?: string[];
      conditions?: { fieldId: string }[];
      sort?: { fieldId: string } | null;
    }>(config: T, mapping: Map<string, string>): T => ({
      ...config,
      displayFieldIds: config.displayFieldIds?.map((id) => mapping.get(id)!),
      conditions: config.conditions?.map((condition) => ({ ...condition, fieldId: mapping.get(condition.fieldId)! })),
      sort: config.sort ? { ...config.sort, fieldId: mapping.get(config.sort.fieldId)! } : config.sort,
    });
    const sourceIds = new Set(structures.map((structure) => structure.sourceAppId));
    const takenCodes = new Set((await tx.select({ code: apps.code }).from(apps)
      .where(eq(apps.tenantId, context.tenantId))).map((row) => row.code));
    const outcome: SpaceTemplateBuildOutcome = {
      apps: [], convertedFields: [], droppedActions: [], strippedAssignees: [],
      notCarried: [], carriedDisabled: [], legacyTemplateApps: [],
    };
    // Field ids are pre-generated, so every app's field mapping exists
    // before any row is written: cross-app references resolve at insert
    // time and no post-insert UPDATE of the fields table is ever needed
    // (its runtime grant is column-scoped by design).
    const fieldMappings = new Map(structures.map((structure) => [
      structure.sourceAppId,
      new Map(structure.fields.flatMap(({ fieldId, table }) =>
        [fieldId, ...(table?.fields.map((child) => child.fieldId) ?? [])]).map((id) => [id, randomUUID()])),
    ]));
    const appMapping = new Map<string, string>();
    const shells = new Map<string, { appId: string; code: string }>();

    // Shells first: every app row exists before any field is written, so
    // references resolve regardless of the order apps are processed in.
    for (const structure of structures) {
      let code = structure.code;
      for (let n = 2; takenCodes.has(code); n++) {
        const suffix = '-' + n;
        code = structure.code.slice(0, 64 - suffix.length) + suffix;
      }
      takenCodes.add(code);
      const [created] = await tx.insert(apps).values({
        tenantId: context.tenantId, code, name: structure.name, spaceId,
        createdBy: context.userId, ...structure.settings,
        // E-CODE-01-R1: an application carrying a workflow is always built
        // DISABLED. The definition starts as a draft (RLS design), and the
        // instantiator enables the workflow only after the legitimate
        // publish flow succeeds — so no crash window can ever persist an
        // enabled application without a published workflow.
        ...(structure.workflow ? { workflowEnabled: false } : {}),
      }).returning();
      const identity = { tenantId: context.tenantId, appId: created.id };
      // The version row is inserted once, complete, in the per-app pass
      // below (insertVersionRow) -- not as an empty shell here.
      await tx.insert(appCounters).values(identity);
      appMapping.set(structure.sourceAppId, created.id);
      shells.set(structure.sourceAppId, { appId: created.id, code });
    }

    for (const structure of structures) {
      const fieldMapping = fieldMappings.get(structure.sourceAppId)!;
      const { appId: createdId, code } = shells.get(structure.sourceAppId)!;
      const created = { id: createdId };
      const identity = { tenantId: context.tenantId, appId: created.id };


      const viewMapping = new Map(structure.views.views.map(({ id }) => [id, randomUUID()]));
      const remap = <T extends { fieldId: string }>(value: T): T => ({
        ...value, fieldId: fieldMapping.get(value.fieldId)!,
      });
      const viewConfiguration: ViewConfiguration = {
        defaultId: structure.views.defaultId ? viewMapping.get(structure.views.defaultId)! : null,
        views: structure.views.views.map((view) => ({
          ...view, id: viewMapping.get(view.id)!,
          columns: view.columns.map(remap), conditions: view.conditions.map(remap),
          aggregateFields: view.aggregateFields?.map((id) => fieldMapping.get(id)!),
          sort: view.sort && remap(view.sort),
          list: view.list && {
            ...view.list, sorts: view.list.sorts.map(remap), filters: view.list.filters.map(remap),
            summaries: view.list.summaries.map(remap),
          },
          pastDateFieldId: view.pastDateFieldId && fieldMapping.get(view.pastDateFieldId),
        })),
      };
      const formLayout = structure.formLayout.map((row) => ({
        ...row, id: randomUUID(), cells: row.cells.map(remap),
        ...(row.groupFieldId && { groupFieldId: fieldMapping.get(row.groupFieldId)! }),
      }));
      const categoryMapping = new Map(structure.categories.nodes.map(({ id }) => [id, randomUUID()]));
      const categoryConfiguration: AppVersionRow['categoryConfiguration'] = {
        enabled: structure.categories.enabled,
        nodes: structure.categories.nodes.map((node) => ({
          ...node, id: categoryMapping.get(node.id)!,
          parentId: node.parentId ? categoryMapping.get(node.parentId)! : null,
        })),
      };
      const keptActions: typeof structure.actions = [];
      for (const action of structure.actions) {
        if (sourceIds.has(action.targetAppId)) {
          const targetMapping = fieldMappings.get(action.targetAppId)!;
          keptActions.push({
            ...action, id: randomUUID(), targetAppId: appMapping.get(action.targetAppId)!,
            mappings: action.mappings.map((mapping) => ({
              targetFieldId: targetMapping.get(mapping.targetFieldId)!,
              source: mapping.source.kind === 'field'
                ? { kind: 'field' as const, fieldId: fieldMapping.get(mapping.source.fieldId)! }
                : mapping.source,
            })),
          });
        } else {
          outcome.droppedActions.push({
            appCode: code, actionName: action.name,
            reason: 'Record action target application is outside the template',
          });
        }
      }
      // Hotfix §7: charts and notification rules are part of the snapshot
      // now and are rebased with the same rules as copy(). Workflow action
      // ids are regenerated below, so the id map is created here and
      // shared with the workflow build.
      const workflowActionIdMap = new Map(
        (structure.workflow?.actions ?? []).map((action) => [action.id, randomUUID()]),
      );
      // M-07 defence in depth: template callers pass structures through
      // normalizeTemplateSnapshot, which guarantees these fields; the
      // nullish fallbacks keep any direct caller from ever traversing
      // undefined here (the original TypeError path).
      const chartsCarry = remapChartsForCarry(structure.charts ?? { charts: [] }, fieldMapping, viewMapping, context.userId);
      const notificationsCarry = remapNotificationsForCarry(structure.notifications ?? [], fieldMapping,
        structure.workflow ? {
          actionIdMap: workflowActionIdMap,
          stateCodes: new Set(structure.workflow.states.map((state) => state.code)),
        } : null);
      outcome.notCarried.push(
        {
          appCode: code, component: 'aclConfiguration', item: 'ACL configuration',
          reason: 'ACL is not carried by space templates; the new app starts with the default permissions (everyone in the workspace can view and add records)',
        },
        ...chartsCarry.notCarried.map((entry) => ({ ...entry, appCode: code })),
        ...notificationsCarry.notCarried.map((entry) => ({ ...entry, appCode: code })),
      );
      outcome.carriedDisabled.push(
        ...chartsCarry.carriedDisabled.map((entry) => ({ ...entry, appCode: code })),
        ...notificationsCarry.carriedDisabled.map((entry) => ({ ...entry, appCode: code })),
      );
      if (structure.templateProvenance) {
        outcome.legacyTemplateApps.push({
          appCode: code, sourceAppId: structure.sourceAppId,
          missingComponents: structure.templateProvenance.missingComponents,
          invalidComponents: structure.templateProvenance.invalidComponents,
          sourceVersionUnknown: structure.templateProvenance.sourceVersionUnknown,
        });
      }
      await insertVersionRow(tx, {
        tenantId: context.tenantId, spaceId, appId: created.id, actorId: context.userId,
      }, buildVersionRow({
        tenantId: context.tenantId, appId: created.id, version: 1, kind: 'template',
        overrides: {
          // CORE-B2 (B1 verdict P2-1, eighth creation source): a space
          // template carries NO source ACL (the snapshot never records
          // one), so there is nothing to stay faithful to -- the built
          // app takes the same birth default as copy(): the colleague
          // preset (app view / record view / app create for everyone).
          // The space boundary in appScope still applies on top, so a
          // members-only space keeps non-members out regardless.
          aclConfiguration: aclWithColleagueShare({ app: [], record: [], field: [] }),
          fieldEdits: {},
          formLayout, viewConfiguration, categoryConfiguration,
          chartConfiguration: chartsCarry.configuration,
          notificationRules: notificationsCarry.rules,
          actions: keptActions,
        },
        // M-07: an unknown source version (legacy snapshot) omits the
        // baseline entirely -- no version number is fabricated. A known
        // source version keeps the explicit baseline source of record.
      }), {
        kind: 'template',
        ...(structure.sourceVersion != null
          ? { baseline: { appId: structure.sourceAppId, version: structure.sourceVersion } }
          : {}),
      });
      if (structure.templateProvenance) {
        // M-07: companion birth-trail disclosure, written in the same
        // transaction as the app-version.built manifest. The built row's
        // own completeness proof covers the NEW row only; the SOURCE
        // stays classified legacy-unverifiable, with the components the
        // legacy snapshot never recorded named explicitly and the source
        // version recorded as unknown (null), never invented.
        await writeVersionAuditEvent(tx, {
          tenantId: context.tenantId, spaceId, appId: created.id, actorId: context.userId,
        }, 'app-version.template-source', {
          version: 1, kind: 'template',
          source: 'legacy-template-snapshot',
          classification: 'legacy-unverifiable',
          sourceAppId: structure.sourceAppId,
          baselineVersion: structure.sourceVersion,
          missingComponents: structure.templateProvenance.missingComponents,
          invalidComponents: structure.templateProvenance.invalidComponents,
          sourceVersionUnknown: structure.templateProvenance.sourceVersionUnknown,
        });
      }

      for (const field of structure.fields) {
        const { fieldId, code: fieldCode, name, required, uniqueValue, options, autoNumber,
          searchMode, formula, layoutElement, attributes, table } = field;
        let type: FieldDefinition['type'] = field.type;
        let lookup = field.lookup ?? null;
        let related = field.related ?? null;
        if (lookup) {
          if (sourceIds.has(lookup.appId)) {
            const targetMapping = fieldMappings.get(lookup.appId)!;
            lookup = remapPresentation({
              ...lookup,
              appId: appMapping.get(lookup.appId)!,
              keyFieldId: targetMapping.get(lookup.keyFieldId)!,
              copies: lookup.copies.map((entry) => ({
                ...entry, sourceFieldId: targetMapping.get(entry.sourceFieldId)!,
              })),
            }, targetMapping);
          } else {
            outcome.convertedFields.push({
              appCode: code, fieldCode, fieldName: name,
              reason: 'Lookup target application is outside the template; converted to a text field',
            });
            type = 'text'; lookup = null;
          }
        }
        if (related) {
          if (sourceIds.has(related.appId)) {
            const targetMapping = fieldMappings.get(related.appId)!;
            related = remapPresentation({
              ...related,
              appId: appMapping.get(related.appId)!,
              matchFieldId: targetMapping.get(related.matchFieldId)!,
            }, targetMapping);
          } else {
            outcome.convertedFields.push({
              appCode: code, fieldCode, fieldName: name,
              reason: 'Related-records target application is outside the template; converted to a text field',
            });
            type = 'text'; related = null;
          }
        }
        const rowFields = fieldMapping;
        await tx.insert(fields).values({
          ...identity, fieldId: fieldMapping.get(fieldId)!, code: fieldCode, name, type,
          required, uniqueValue, options, searchMode, layoutElement, attributes, introducedIn: 1,
          table: table && { ...table, fields: table.fields.map((child) => ({
            ...child, fieldId: rowFields.get(child.fieldId)!,
            formula: child.formula ? mapFormulaReferences(child.formula, (id) => rowFields.get(id)!) : null,
          })) },
          related: related && { ...related, localFieldId: fieldMapping.get(related.localFieldId)! },
          lookup: lookup && {
            ...lookup,
            localKeyFieldId: fieldMapping.get(lookup.localKeyFieldId)!,
            copies: lookup.copies.map((entry) => ({ ...entry, targetFieldId: fieldMapping.get(entry.targetFieldId)! })),
          },
          formula: formula ? mapFormulaReferences(formula, (id) => fieldMapping.get(id)!) : undefined,
          autoNumber: autoNumber && {
            ...autoNumber, scopeFieldId: autoNumber.scopeFieldId && fieldMapping.get(autoNumber.scopeFieldId)!,
          },
        });
        if (structure.titleFieldId === fieldId) {
          await tx.update(apps).set({ titleFieldId: fieldMapping.get(fieldId)! })
            .where(and(eq(apps.tenantId, context.tenantId), eq(apps.id, created.id)));
        }
      }

      if (structure.workflow) {
        let stripped = 0;
        const sources = (rules: AssigneeSource[]): AssigneeSource[] => {
          const kept: AssigneeSource[] = [];
          for (const rule of rules) {
            if (rule.kind === 'user-field') kept.push({ kind: 'user-field', id: fieldMapping.get(rule.id)! });
            else if (rule.kind === 'creator' || rule.kind === 'previous') kept.push(rule);
            else stripped += 1;
          }
          return kept;
        };
        const stateIdMap = new Map(structure.workflow.states.map((state) => [state.id, randomUUID()]));
        const [definition] = await tx.insert(workflowDefinitions).values({
          ...identity, version: 1, status: 'draft',
        }).returning();
        await replaceGraph(tx, definition, {
          states: structure.workflow.states.map((state) => ({
            ...state, id: stateIdMap.get(state.id)!, assignees: sources(state.assignees),
          })),
          actions: structure.workflow.actions.map((action) => ({
            ...action, id: workflowActionIdMap.get(action.id)!,
            fromStateId: stateIdMap.get(action.fromStateId)!,
            toStateId: stateIdMap.get(action.toStateId)!,
            assignees: sources(action.assignees),
            conditions: action.conditions.map((condition) => ({
              ...condition, fieldId: fieldMapping.get(condition.fieldId)!,
            })),
          })),
        });
        if (stripped) outcome.strippedAssignees.push({ appCode: code, count: stripped });
      }
      outcome.apps.push({ sourceAppId: structure.sourceAppId, appId: created.id, code, name: structure.name });
    }
    return outcome;
  }

  async access(
    tx: TenantTransaction, context: TenantContext, appId: string, action: AppAction, lock = false, missingMessage = '无权限',
  ) {
    const query = tx.select().from(apps).where(this.authorization.appScope(context, appId, action));
    const [app] = await (lock ? query.for('update') : query);
    if (!app) throw new NotFoundException(missingMessage);
    if (app.maintenanceMode) {
      // R7-B (Q10): maintenance mode closes the application to everyone
      // except its managers -- tenant administrators and holders of the
      // app 'manage' action -- for every action, reads included.
      const [member] = await tx.select({ isAdmin: tenantMembers.isAdmin }).from(tenantMembers).where(and(
        eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
        isNull(tenantMembers.disabledAt)));
      let manager = member?.isAdmin === true;
      if (!manager) {
        const [managed] = await tx.select({ id: apps.id }).from(apps)
          .where(this.authorization.appScope(context, appId, 'manage'));
        manager = !!managed;
      }
      if (!manager) throw new AppMaintenanceException(app.name);
    }
    const acl = await this.authorization.configuration(tx, context, appId, app.publishedSchemaVersion);
    const fields = await this.getFields(tx, context, appId, app.publishedSchemaVersion);
    const principal = await this.authorization.principal(tx, context);
    const access: RecordAccess = {
      acl, principal, types: new Map(fields.map(({ fieldId, type }) => [fieldId, type])),
      formulaRefs: formulaReferences(fields),
    };
    return { app, fields, access };
  }

  async getPublished(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      const { app, fields, access } = await this.access(tx, context, appId, 'view');
      const definitions = this.formFields(fields, access);
      const can = await this.formActions(tx, context, appId);
      const views = this.visibleViews(await this.getViews(tx, context, appId, app.publishedSchemaVersion), access);
      // J1: when a form variant resolves for this caller, the create
      // form payload rides along as an additive key; without a match
      // the response is byte-identical to the standard shape.
      const variant = await resolveFormVariant(tx, this.featureGates, context, appId,
        app.publishedSchemaVersion, access.principal);
      const variantFields = variant
        ? definitions.filter((field) => variantFieldIds(variant.layout).has(field.fieldId)) : undefined;
      return { id: app.id, name: app.name, code: app.code, description: app.description, icon: app.icon,
        spaceId: app.spaceId,
        themeColor: app.themeColor,
        titleFieldId: app.titleFieldId && this.authorization.fieldDecision(access, app.titleFieldId, 'view').allowed
          ? app.titleFieldId : null,
        formLayout: this.visibleLayout(await this.layout(tx, context, appId, app.publishedSchemaVersion), definitions),
        categories: (await this.getVersion(tx, context, appId, app.publishedSchemaVersion)).categoryConfiguration,
        archivedAt: app.archivedAt, localDrafts: app.localDrafts, can,
        commentsEnabled: app.commentsEnabled,
        inlineEditEnabled: app.inlineEditEnabled,
        thumbnailsEnabled: app.thumbnailsEnabled,
        historyDisabled: app.historyDisabled,
        maintenanceMode: app.maintenanceMode,
        searchExcluded: app.searchExcluded,
        fiscalYearStartMonth: app.fiscalYearStartMonth,
        actions: (await this.getVersion(tx, context, appId, app.publishedSchemaVersion)).actions,
        workflowStates: await publishedWorkflowStates(tx, { tenantId: context.tenantId, appId }),
        schemaVersion: app.publishedSchemaVersion, fields: definitions,
        ...(variant && variantFields ? { formVariant: {
          id: variant.id, name: variant.name, color: variant.color, fields: variantFields,
          formLayout: this.visibleLayout(variant.layout, variantFields),
        } } : {}), ...views };
    });
  }

  async selectorOptions(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      const { fields, access } = await this.access(tx, context, appId, 'view');
      const visible = fields.filter(({ fieldId }) => this.authorization.fieldDecision(access, fieldId, 'view').allowed)
        .flatMap((field) => [field, ...field.table?.fields ?? []]);
      const directory = await this.directoryOptions(tx, context, new Set(visible.map(({ type }) => type)));
      const byField = Object.fromEntries(visible.flatMap((field) => {
        if (!isSelectorType(field.type) || !('attributes' in field) || !field.attributes?.selectorCandidates) return [];
        const candidates = new Set(field.attributes.selectorCandidates);
        return [[field.fieldId, directory[field.type].filter(({ id }) => candidates.has(id))]];
      }));
      // Keep the existing kind lists for callers that use them for display.
      // A kind needs its full list only if a visible field is unrestricted.
      for (const type of selectorTypes) {
        const matching = visible.filter((field) => field.type === type);
        if (matching.some(({ fieldId }) => !Object.hasOwn(byField, fieldId))) continue;
        const allowed = new Set(matching.flatMap(({ fieldId }) => byField[fieldId].map(({ id }) => id)));
        directory[type] = directory[type].filter(({ id }) => allowed.has(id));
      }
      return Object.keys(byField).length ? { ...directory, byField } : directory;
    });
  }

  async directoryOptions(tx: TenantTransaction, context: TenantContext, visible: ReadonlySet<string>):
    Promise<Record<SelectorType, { id: string; name: string; disabled?: boolean }[]>> {
    const user = visible.has('user') ? await tx.select({
      id: users.id, name: sql<string>`COALESCE(${users.displayName}, ${users.loginName}, ${users.email})`,
      disabled: sql<boolean>`${tenantMembers.disabledAt} IS NOT NULL`,
    }).from(users).innerJoin(tenantMembers, and(eq(users.tenantId, tenantMembers.tenantId), eq(users.id, tenantMembers.userId)))
      .where(eq(users.tenantId, context.tenantId)).orderBy(sql`2`, users.id) : [];
    const organization = visible.has('organization') ? await tx.select({ id: organizations.id, name: organizations.name })
      .from(organizations).where(eq(organizations.tenantId, context.tenantId)).orderBy(organizations.name, organizations.id) : [];
    const group = visible.has('group') ? await tx.select({ id: memberGroups.id, name: memberGroups.name })
      .from(memberGroups).where(eq(memberGroups.tenantId, context.tenantId)).orderBy(memberGroups.name, memberGroups.id) : [];
    return { user, organization, group };
  }

  visibleLayout(layout: FormLayout, fields: FieldDefinition[]) {
    const visible = new Set(fields.map(({ fieldId }) => fieldId));
    return layout.map(({ id, groupFieldId, cells }) => ({
      id, ...(groupFieldId && visible.has(groupFieldId) && { groupFieldId }),
      cells: cells.filter(({ fieldId }) => visible.has(fieldId)),
    })).filter(({ cells }) => cells.length);
  }

  formFields(fields: Awaited<ReturnType<AppSchemaService['getFields']>>, access: RecordAccess) {
    const targets = lookupTargets(fields);
    return fields.filter(({ fieldId }) => this.authorization.fieldDecision(access, fieldId, 'view').allowed)
      .map((field) => ({ ...field, editable: isRecordInput(field.type) && !field.formula && !targets.has(field.fieldId) &&
        this.authorization.editable(access, field.fieldId) }));
  }

  async formActions(tx: TenantTransaction, context: TenantContext, appId: string) {
    const [allowed] = await tx.select({
      create: sql<boolean>`COALESCE(${this.authorization.appScope(context, appId, 'create')}, false)`,
      edit: sql<boolean>`COALESCE(${this.authorization.appScope(context, appId, 'edit')}, false)`,
      delete: sql<boolean>`COALESCE(${this.authorization.appScope(context, appId, 'delete')}, false)`,
      manage: sql<boolean>`COALESCE(${this.authorization.appScope(context, appId, 'manage')}, false)`,
      export: sql<boolean>`COALESCE(${this.authorization.appScope(context, appId, 'export')}, false)`,
    }).from(apps).where(and(eq(apps.tenantId, context.tenantId), eq(apps.id, appId)));
    return allowed;
  }

  visibleViews(configuration: ViewConfiguration, access: RecordAccess) {
    const visible = (fieldId: string) => access.types.has(fieldId) && this.authorization.fieldDecision(access, fieldId, 'view').allowed;
    const views = configuration.views.filter((view) =>
      view.conditions.every(({ fieldId }) => visible(fieldId)) && (!view.sort || visible(view.sort.fieldId)) &&
        (!view.pastDateFieldId || visible(view.pastDateFieldId)) &&
        (!view.list || [...view.list.sorts, ...view.list.filters].every(({ fieldId }) => visible(fieldId))),
    ).map((view) => ({
      ...view, columns: view.columns.filter(({ fieldId }) => visible(fieldId)),
      aggregateFields: view.aggregateFields?.filter(visible),
      list: view.list && { ...view.list, summaries: view.list.summaries.filter(({ fieldId }) => visible(fieldId)) },
    }));
    return { views, defaultId: views.some(({ id }) => id === configuration.defaultId) ? configuration.defaultId : null };
  }

  async getFields(tx: TenantTransaction, context: TenantContext, appId: string, version: number): Promise<FieldDefinition[]> {
    const definitionRows = await tx.select({
      fieldId: fields.fieldId, code: fields.code, name: fields.name, type: fields.type, required: fields.required,
      uniqueValue: fields.uniqueValue, autoNumber: fields.autoNumber, searchMode: fields.searchMode,
      options: fields.options, lookup: fields.lookup, related: fields.related, table: fields.table, formula: fields.formula, layoutElement: fields.layoutElement,
      attributes: fields.attributes,
    }).from(fields).where(and(
      eq(fields.tenantId, context.tenantId), eq(fields.appId, appId), lte(fields.introducedIn, version),
    )).orderBy(fields.introducedIn, fields.code);
    const snapshot = await this.getVersion(tx, context, appId, version);
    return definitionRows.flatMap((field) => {
      const edited = snapshot.fieldEdits[field.fieldId];
      return edited === null ? [] : [edited ?? field];
    });
  }

  async layout(tx: TenantTransaction, context: TenantContext, appId: string, version: number) {
    return (await this.getVersion(tx, context, appId, version)).formLayout;
  }

  async archivedDefinitions(tx: TenantTransaction, context: TenantContext, appId: string, version: number, ids: string[]) {
    const definitions = new Map<string, FieldDefinition>();
    const wanted = new Set(ids);
    for (let prior = version - 1; prior > 0 && wanted.size; prior--) {
      for (const field of await this.getFields(tx, context, appId, prior)) {
        if (wanted.delete(field.fieldId)) definitions.set(field.fieldId, field);
      }
    }
    return Object.fromEntries(definitions);
  }

  async getVersion(tx: TenantTransaction, context: TenantContext, appId: string, version: number) {
    const [snapshot] = await tx.select().from(appVersions).where(this.versionScope(context, appId, version));
    if (!snapshot) throw new NotFoundException();
    return snapshot;
  }

  async beginDraft(tx: TenantTransaction, context: TenantContext, app: typeof apps.$inferSelect) {
    const appId = app.id;
    // Allocate above every existing row, not just above the published
    // pointer: an abandoned draft row keeps its number as history, and
    // reusing it would collide on the PK and, worse, merge two drafts'
    // revision chains under one draftVersion (section 6.5 scoping).
    const [latest] = await tx.select({ version: appVersions.version }).from(appVersions)
      .where(and(eq(appVersions.tenantId, context.tenantId), eq(appVersions.appId, appId)))
      .orderBy(sql`${appVersions.version} desc`).limit(1);
    const version = app.draftSchemaVersion ?? (latest ? latest.version + 1 : app.publishedSchemaVersion + 1);
    if (app.draftSchemaVersion === null) {
      // Hotfix: the draft row is built by the single construction entry
      // from the pinned published baseline -- ALL carried components,
      // chartConfiguration included (its omission here was defect D1:
      // any structural publish silently deleted every chart).
      const baseline = await this.getVersion(tx, context, appId, app.publishedSchemaVersion);
      const row = buildVersionRow({
        tenantId: context.tenantId, appId, version, kind: 'draft', baseline,
      });
      await insertVersionRow(tx, this.auditRef(context, app), row, {
        kind: 'draft', baseline: { appId, version: app.publishedSchemaVersion },
      });
      await writeVersionAuditEvent(tx, this.auditRef(context, app), 'app-draft.begin', {
        draftVersion: version, baselineVersion: app.publishedSchemaVersion,
      });
      // J1: form variants are version-scoped rows, not a carried
      // component; copy them forward with ids preserved so a variant
      // keeps its identity across versions.
      await copyVariantRows(tx, context.tenantId, appId, app.publishedSchemaVersion, version, context.userId);
    }
    await tx.update(apps).set({ draftSchemaVersion: version, draftStatus: 'editing' })
      .where(and(eq(apps.tenantId, context.tenantId), eq(apps.id, appId)));
    return version;
  }

  async addField(context: TenantContext, appId: string, input: z.infer<typeof fieldInput>, transaction?: TenantTransaction,
    fieldId?: string) {
    try {
      return await this.inTransaction(context, transaction, async (tx) => {
        const app = await this.managedApp(tx, context, appId);
        const version = await this.beginDraft(tx, context, app);
        const identity = { tenantId: context.tenantId, appId };
        const definitions = await this.getFields(tx, context, appId, version);
        if (definitions.some((field) => field.code === input.code)) throw new ConflictException('Field code already in use');
        if (fieldId) {
          // NB-G01: a client-chosen id must be new for this app across every
          // schema version (archived rows included), never an overwrite.
          const [taken] = await tx.select({ fieldId: fields.fieldId }).from(fields).where(and(
            eq(fields.tenantId, context.tenantId), eq(fields.appId, appId), eq(fields.fieldId, fieldId)));
          if (taken) throw new ConflictException('Field id already in use');
        }
        if (input.autoNumber?.scopeFieldId) {
          const scope = definitions.find(({ fieldId }) => fieldId === input.autoNumber!.scopeFieldId);
          if (!scope || !fieldContract[scope.type].sort || scope.type === 'autoNumber') {
            throw new BadRequestException('Automatic numbering requires a scalar scope field');
          }
        }
        if (input.lookup) await this.validateLookup(tx, context, input.lookup, definitions);
        if (input.related) await this.validateRelated(tx, context, input.related, definitions);
        if (input.table) this.validateTable(input.table);
        const [field] = await tx.insert(fields).values({
          ...identity, ...input, ...(fieldId && { fieldId }), introducedIn: version,
        }).returning();
        const revision = await this.bumpDraftRevision(tx, context, appId);
        return { ...field, revision };
      });
    } catch (error) {
      if (postgresErrorCode(error) === '23505') throw new ConflictException('Field code already in use');
      throw error;
    }
  }

  private validateTable(config: z.infer<typeof tableInput>) {
    const problems = formulaProblems(config.fields, []);
    if (problems.length) throw new BadRequestException(problems);
  }

  private async validateRelated(tx: TenantTransaction, context: TenantContext,
    config: z.infer<typeof relatedInput>, localFields: FieldDefinition[],
  ) {
    const { fields: targetFields } = await this.access(tx, context, config.appId, 'view');
    const local = localFields.find(({ fieldId }) => fieldId === config.localFieldId);
    const target = targetFields.find(({ fieldId }) => fieldId === config.matchFieldId);
    if (!local || !target || local.type !== target.type || !fieldContract[target.type].sort) {
      throw new BadRequestException('Related records require matching scalar field types');
    }
    config.conditions = normalizeReferencePresentation(config, targetFields);
  }

  private async validateLookup(tx: TenantTransaction, context: TenantContext,
    config: z.infer<typeof lookupInput>, localFields: FieldDefinition[],
  ) {
    const local = new Map(localFields.map((field) => [field.fieldId, field]));
    const usedTargets = lookupTargets(localFields);
    const { fields: sourceFields } = await this.access(tx, context, config.appId, 'view');
    config.conditions = normalizeReferencePresentation(config, sourceFields);
    const source = new Map(sourceFields.map((field) => [field.fieldId, field]));
    const key = source.get(config.keyFieldId);
    const localKey = local.get(config.localKeyFieldId);
    if (!key?.uniqueValue) throw new BadRequestException('The reference key must be a published unique field');
    if (!localKey || localKey.formula || localKey.type !== key.type || usedTargets.has(localKey.fieldId)) {
      throw new BadRequestException('The local key must be a writable field of the same type as the reference key');
    }
    for (const { sourceFieldId, targetFieldId } of config.copies) {
      const from = source.get(sourceFieldId);
      const to = local.get(targetFieldId);
      if (!from || !to || to.formula || !isRecordInput(to.type) || ['attachment', 'table'].includes(to.type) || from.type !== to.type ||
          to.required || to.uniqueValue || targetFieldId === config.localKeyFieldId || usedTargets.has(targetFieldId) ||
          localFields.some((field) => field.lookup?.localKeyFieldId === targetFieldId) ||
          JSON.stringify(from.options.map(({ value }) => value).sort()) !== JSON.stringify(to.options.map(({ value }) => value).sort())) {
        throw new BadRequestException('Lookup copies require matching fields and distinct optional destinations');
      }
    }
  }

  // TRACK-S: monotonic per-draft revisions, one per save channel (fields /
  // layout). Every mutation of a channel increments that channel's revision;
  // clients send the revision they based an edit on (header
  // x-draft-base-revision) and the server rejects stale writes on that channel
  // instead of silently overwriting newer work from another window.
  private async bumpDraftRevision(tx: TenantTransaction, context: TenantContext, appId: string,
    channel: 'fields' | 'layout' = 'fields'): Promise<number> {
    if (channel === 'layout') {
      const [row] = await tx.update(apps).set({ draftLayoutRevision: sql`${apps.draftLayoutRevision} + 1` })
        .where(and(eq(apps.tenantId, context.tenantId), eq(apps.id, appId)))
        .returning({ draftLayoutRevision: apps.draftLayoutRevision });
      return row.draftLayoutRevision;
    }
    const [row] = await tx.update(apps).set({ draftRevision: sql`${apps.draftRevision} + 1` })
      .where(and(eq(apps.tenantId, context.tenantId), eq(apps.id, appId)))
      .returning({ draftRevision: apps.draftRevision });
    return row.draftRevision;
  }

  private assertBaseRevision(current: number, baseRevision?: number) {
    if (baseRevision !== undefined && baseRevision !== current) {
      throw new ConflictException({
        message: 'Draft changed in another window', code: 'DRAFT_CONFLICT', revision: current,
      });
    }
  }

  async getDraft(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.managedApp(tx, context, appId);
      const version = app.draftSchemaVersion;
      const publishedFields = await this.getFields(tx, context, appId, app.publishedSchemaVersion);
      const fields = version === null ? [] : await this.getFields(tx, context, appId, version);
      const baseRow = await this.getVersion(tx, context, appId, version ?? app.publishedSchemaVersion);
      return {
        version, status: app.draftStatus, revision: app.draftRevision, layoutRevision: app.draftLayoutRevision, autoNumberHelp,
        publishedFields,
        fields,
        formLayout: baseRow.formLayout,
        categories: baseRow.categoryConfiguration,
        actions: baseRow.actions,
        ...await this.getViews(tx, context, appId, version ?? app.publishedSchemaVersion),
        state: await this.draftState(tx, context, app, { fields, publishedFields }),
      };
    });
  }

  /**
   * CORE-B2 (contract SS2.3 items 1+3): the server-computed draft state
   * the designer and the permissions page present -- which parts of the
   * open draft are not yet effective (form vs permissions), and the last
   * draft edit / last publish as recorded server facts (actor + time
   * from the version audit trail, never client clocks). ACL comparison
   * is canonical: rule ids are stripped and rules sorted per layer,
   * because editAcl re-mints rule ids on every save -- an id-sensitive
   * compare would report a change after a no-op re-save.
   */
  private async draftState(
    tx: TenantTransaction, context: TenantContext,
    app: { id: string; draftSchemaVersion: number | null; publishedSchemaVersion: number },
    materialized: { fields: FieldDefinition[]; publishedFields: FieldDefinition[] },
  ) {
    const canonicalAcl = (acl: AclConfiguration) => JSON.stringify(Object.fromEntries(
      (Object.entries(acl) as [keyof AclConfiguration, { id?: string }[]][]).map(([layer, rules]) => [
        layer,
        rules.map(({ id: _id, ...rest }) => JSON.stringify(rest)).sort(),
      ]),
    ));
    let permissionChanged = false;
    let formChanged = false;
    if (app.draftSchemaVersion !== null) {
      const draftRow = await this.getVersion(tx, context, app.id, app.draftSchemaVersion);
      const publishedRow = await this.getVersion(tx, context, app.id, app.publishedSchemaVersion);
      permissionChanged = canonicalAcl(draftRow.aclConfiguration) !== canonicalAcl(publishedRow.aclConfiguration);
      formChanged = JSON.stringify(materialized.fields) !== JSON.stringify(materialized.publishedFields)
        || JSON.stringify(draftRow.formLayout) !== JSON.stringify(publishedRow.formLayout)
        || JSON.stringify(draftRow.viewConfiguration) !== JSON.stringify(publishedRow.viewConfiguration)
        || JSON.stringify(draftRow.categoryConfiguration) !== JSON.stringify(publishedRow.categoryConfiguration)
        || JSON.stringify(draftRow.chartConfiguration) !== JSON.stringify(publishedRow.chartConfiguration)
        || JSON.stringify(draftRow.notificationRules) !== JSON.stringify(publishedRow.notificationRules)
        || JSON.stringify(draftRow.actions) !== JSON.stringify(publishedRow.actions)
        || Object.keys(draftRow.fieldEdits).length > 0;
    }
    const latestEvent = async (action: string, forVersion: number) => {
      const [event] = await tx.select({
        actorId: spaceAuditEvents.actorId, occurredAt: spaceAuditEvents.occurredAt,
      }).from(spaceAuditEvents).where(and(
        eq(spaceAuditEvents.tenantId, context.tenantId), eq(spaceAuditEvents.appId, app.id),
        eq(spaceAuditEvents.action, action),
        sql`${spaceAuditEvents.details}->>'draftVersion' = ${String(forVersion)}`,
      )).orderBy(desc(spaceAuditEvents.occurredAt)).limit(1);
      if (!event) return null;
      const [actor] = await tx.select({
        name: sql<string | null>`COALESCE(${users.displayName}, ${users.loginName})`,
      }).from(users).where(and(eq(users.tenantId, context.tenantId), eq(users.id, event.actorId)));
      return { by: event.actorId, byName: actor?.name ?? null, at: event.occurredAt };
    };
    return {
      permissionChanged,
      formChanged,
      publishedVersion: app.publishedSchemaVersion,
      lastDraftEdit: app.draftSchemaVersion === null ? null
        : await latestEvent('app-config.set', app.draftSchemaVersion),
      lastPublish: await latestEvent('app-version.validated', app.publishedSchemaVersion),
    };
  }

  async editField(context: TenantContext, appId: string, fieldId: string, patch: z.infer<typeof fieldPatch> | null, baseRevision?: number,
    transaction?: TenantTransaction) {
    return this.inTransaction(context, transaction, async (tx) => {
      const app = await this.managedApp(tx, context, appId);
      this.assertBaseRevision(app.draftRevision, baseRevision);
      const current = app.draftSchemaVersion ?? app.publishedSchemaVersion;
      const definitions = await this.getFields(tx, context, appId, current);
      const field = definitions.find((entry) => entry.fieldId === fieldId);
      if (!field) throw new NotFoundException();
      let edited: FieldDefinition | null = null;
      if (patch) {
        const { fieldId: id, ...before } = field;
        const type = patch.type ?? before.type;
        const sameType = type === before.type;
        if (!sameType && (type === 'table' || before.type === 'table' || !isRecordInput(type) || type === 'attachment' || before.type === 'attachment' || before.type === 'autoNumber')) {
          throw new BadRequestException('Create a separate field when changing attachment, layout or generated value types');
        }
        const input = parseInput(fieldInput, {
          ...before, ...patch, type,
          formula: patch.formula === null ? undefined : patch.formula ?? (sameType ? before.formula ?? undefined : undefined),
          autoNumber: patch.autoNumber ?? (sameType ? before.autoNumber ?? undefined : undefined),
          table: patch.table ?? (sameType ? before.table ?? undefined : undefined),
          related: patch.related ?? (sameType ? before.related ?? undefined : undefined),
          lookup: patch.lookup ?? (sameType ? before.lookup ?? undefined : undefined),
          layoutElement: patch.layoutElement ?? (sameType ? before.layoutElement ?? undefined : undefined),
          searchMode: patch.searchMode ?? (sameType ? before.searchMode ?? undefined : undefined),
          // R1-00 (GPT P1-01): attributes has three-state semantics — absent
          // (undefined) keeps the old value, an object replaces it, and an
          // explicit null clears (mapped to undefined here; the row write
          // below stores null). A plain ?? cannot express this.
          attributes: patch.attributes === null ? undefined
            : patch.attributes !== undefined ? patch.attributes
            : (sameType ? before.attributes ?? undefined : undefined),
          options: patch.options ?? (sameType ? before.options : []),
        });
        if (definitions.some((entry) => entry.fieldId !== id && entry.code === input.code)) {
          throw new ConflictException('Field code already in use');
        }
        if (sameType && field.options.some((option) => !input.options.some((entry) =>
          entry.value === option.value && (!option.disabled || entry.disabled)))) {
          throw new BadRequestException('Existing option values must be retained. Deactivate an option to stop new selections.');
        }
        if (sameType && type === 'autoNumber' && JSON.stringify(input.autoNumber) !== JSON.stringify(before.autoNumber)) {
          throw new BadRequestException('An established automatic-number sequence cannot be reconfigured here');
        }
        if (input.lookup) await this.validateLookup(tx, context, input.lookup, definitions.filter((entry) => entry.fieldId !== id));
        if (input.related) await this.validateRelated(tx, context, input.related, definitions.filter((entry) => entry.fieldId !== id));
        if (input.table) this.validateTable(input.table);
        edited = { ...input, fieldId: id, table: input.table ?? null, related: input.related ?? null, lookup: input.lookup ?? null, autoNumber: input.autoNumber ?? null, formula: input.formula ?? null,
          layoutElement: input.layoutElement ?? null, searchMode: input.searchMode ?? null, attributes: input.attributes ?? null };
      }
      const version = await this.beginDraft(tx, context, app);
      const draftRow = await this.lockDraftRow(tx, context, appId, version);
      const fieldEdits = { ...draftRow.fieldEdits };
      fieldEdits[fieldId] = edited;
      const nextLayout = patch ? draftRow.formLayout : withoutLayoutField(draftRow.formLayout, fieldId);
      await tx.update(appVersions).set({
        fieldEdits, formLayout: nextLayout,
      }).where(this.versionScope(context, appId, version));
      await this.recordComponentEdit(tx, context, app, version, 'fieldEdits', draftRow.fieldEdits, fieldEdits);
      const revision = await this.bumpDraftRevision(tx, context, appId);
      if (!patch) {
        await this.recordComponentEdit(tx, context, app, version, 'formLayout', draftRow.formLayout, nextLayout);
        // J1: a deleted field also leaves every draft variant layout
        // (publish re-validates the remainder).
        await stripFieldFromVariantRows(tx, context.tenantId, appId, version, fieldId);
      }
      if (edited) return { ...edited, revision };
      // R2-A (A-M04): deleting a field also rewrites the layout, so the
      // layout channel revision must advance too — a stale layout save from
      // another window is then rejected instead of resurrecting the field.
      const layoutRevision = await this.bumpDraftRevision(tx, context, appId, 'layout');
      return { fieldId, deleted: true, revision, layoutRevision };
    });
  }

  async saveLayout(context: TenantContext, appId: string, formLayout: FormLayout, transaction?: TenantTransaction, baseRevision?: number) {
    return this.inTransaction(context, transaction, async (tx) => {
      const app = await this.managedApp(tx, context, appId);
      this.assertBaseRevision(app.draftLayoutRevision, baseRevision);
      const version = await this.beginDraft(tx, context, app);
      const draftRow = await this.lockDraftRow(tx, context, appId, version);
      if (!validLayout(formLayout, await this.getFields(tx, context, appId, version))) {
        throw new BadRequestException('Layout contains an unknown field, duplicate references or an overfilled row');
      }
      await tx.update(appVersions).set({ formLayout }).where(this.versionScope(context, appId, version));
      await this.recordComponentEdit(tx, context, app, version, 'formLayout', draftRow.formLayout, formLayout);
      const revision = await this.bumpDraftRevision(tx, context, appId, 'layout');
      return { version, formLayout, revision };
    });
  }

  /**
   * NB-G01: designer composite save. Every part runs through the same
   * service method as its single-item endpoint (same permission checks,
   * validation, draft-row locking, revision bumps and component-edit audit),
   * but all inside ONE withTenantTransaction. Order: field part (create or
   * PATCH) -> layout -> list view (+ default). Any part throwing -- 400
   * validation, 404, 409 DRAFT_CONFLICT, a database error -- aborts the
   * transaction, so no earlier part is committed: the draft (rows, field
   * edits, layout, views, both revision counters, audit chain) is exactly
   * as before the request.
   *
   * Revision guards: `baseRevision` (x-draft-base-revision) guards the
   * fields channel and is checked before anything is written (editField
   * checks it itself; an addField-only request checks it here);
   * `layoutBaseRevision` (x-draft-layout-base-revision) guards the layout
   * part.
   */
  async saveDraftComposite(context: TenantContext, appId: string, input: z.infer<typeof draftCompositeInput>,
    baseRevision?: number, layoutBaseRevision?: number) {
    return withTenantTransaction(context, async (tx) => {
      if (baseRevision !== undefined && !input.editField) {
        const app = await this.managedApp(tx, context, appId);
        this.assertBaseRevision(app.draftRevision, baseRevision);
      }
      let field: Record<string, unknown> | undefined;
      if (input.addField) {
        field = await this.addField(context, appId, input.addField.field, tx, input.addField.fieldId);
      } else if (input.editField) {
        field = await this.editField(context, appId, input.editField.fieldId, input.editField.patch, baseRevision, tx);
      }
      let formLayout: FormLayout | undefined;
      if (input.layout) {
        formLayout = (await this.saveLayout(context, appId, input.layout, tx, layoutBaseRevision)).formLayout;
      }
      let views: Awaited<ReturnType<AppSchemaService['editView']>> | undefined;
      if (input.listView) {
        const { viewId, value, makeDefault } = input.listView;
        views = await this.editView(context, appId, { action: 'save', id: viewId, value }, tx);
        if (makeDefault) {
          const savedId = viewId ?? views.views.at(-1)!.id;
          views = await this.editView(context, appId, { action: 'default', id: savedId }, tx);
        }
      }
      const app = await this.managedApp(tx, context, appId);
      return {
        version: app.draftSchemaVersion,
        revision: app.draftRevision,
        layoutRevision: app.draftLayoutRevision,
        ...(field && { field }),
        ...(formLayout && { formLayout }),
        ...(views && { views }),
      };
    });
  }

  /**
   * Hotfix §9.2 preflight for the layout rollback: classify the target
   * (previous published) version and propose a per-component disposition
   * BEFORE anything executes. A display component whose target value is
   * empty, unverifiable, and would overwrite a non-empty current value
   * defaults to "blocked": the administrator must explicitly choose
   * "keep current value" for that component, or abandon the rollback.
   * Nothing is ever switched first and explained afterwards.
   */
  /**
   * M-03: the rollback target is resolved from the app's actual publish
   * lineage, never from version-number adjacency (publishedSchemaVersion
   * - 1 selects an abandoned draft as soon as numbering is non-dense).
   * Publish evidence -- the version formally became the published version:
   *  - 'app-version.validated' events: publish writes one per publish
   *    (draftVersion = the version that went live) and rollbackDisplay
   *    writes the same proof for the version a rollback puts live;
   *  - an inaugural birth manifest (kind 'initial' | 'copy' | 'template'):
   *    those rows are created together with the app row whose
   *    publishedSchemaVersion points at them, so they were published by
   *    construction.
   * A merely-built draft (kind 'draft'/'rollback' birth manifest, however
   * complete its component hashes) has NO publish evidence and can never
   * be a target. The target is the largest evidenced version strictly
   * below the current published version; when none qualifies, the lineage
   * cannot be confirmed and callers must refuse rather than guess.
   */
  private async resolveRollbackTarget(
    tx: TenantTransaction, tenantId: string, appId: string, currentVersion: number,
  ): Promise<number | null> {
    const events = await tx.select({ action: spaceAuditEvents.action, details: spaceAuditEvents.details })
      .from(spaceAuditEvents).where(and(
        eq(spaceAuditEvents.tenantId, tenantId), eq(spaceAuditEvents.appId, appId),
        sql`${spaceAuditEvents.action} IN ('app-version.validated', 'app-version.built')`,
      ));
    let target: number | null = null;
    for (const event of events) {
      const details = event.details as Record<string, any>;
      let evidenced: number | undefined;
      if (event.action === 'app-version.validated') {
        evidenced = typeof details.draftVersion === 'number' ? details.draftVersion : undefined;
      } else if (details.kind === 'initial' || details.kind === 'copy' || details.kind === 'template') {
        evidenced = typeof details.version === 'number' ? details.version : undefined;
      }
      if (evidenced !== undefined && evidenced < currentVersion && (target === null || evidenced > target)) {
        target = evidenced;
      }
    }
    return target;
  }

  /** M-04 (+ R2-A semantic upgrade): chart references inside a rollback
   * CANDIDATE snapshot -- referencesPreflight has no chart/category
   * parameters, so the final candidate's chartConfiguration is checked
   * here (and its categoryConfiguration via categoryRemovalProblems at
   * the call site) against the CURRENT field set and the candidate's own
   * views. Existence alone is not compatibility: a field that still
   * exists may have been re-typed by a later publish so the chart's
   * aggregation no longer applies to it (the classic case: a SUM measure
   * over a field that is text now). The type/aggregation semantics below
   * are the shared predicates of @suzubase/shared-types
   * (groupableFieldType / bucketFieldTypeOk / measureFieldTypeOk /
   * conditionFieldTypeOk) -- the exact rules AggregationService enforces
   * when the chart is executed, so a candidate the runtime planner would
   * refuse is refused here, before anything is written.
   *
   * J4 parity (R3 pre-review fix): a spec fieldId may also address a
   * subtable COLUMN by the column's own fieldId. The planner resolves it
   * against the owning table and editChart registers it the same way at
   * save time, so the group/measure resolution below uses an index that
   * registers every table column as a synthetic definition carrying the
   * column type on the owning field's shape (a top-level field id always
   * wins on collision). Conditions keep resolving against the top-level
   * map only: the planner refuses conditions on subtable columns. The
   * planner's two structure rules are judged here as well: group keys
   * and value measures may draw columns from at most one subtable, and a
   * top-level value measure may not be combined with subtable columns
   * (it would repeat once per joined row). Count measures are
   * record-level and exempt from both rules, exactly as at runtime. */
  private rollbackChartProblems(
    charts: AppVersionRow['chartConfiguration'], views: AppVersionRow['viewConfiguration'],
    fields: FieldDefinition[],
  ): { fieldId: string; dependency: string; reason: string }[] {
    return chartCompatibilityProblems(charts, views, fields);
  }

  async rollbackDisplayPreflight(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.managedApp(tx, context, appId);
      if (app.draftSchemaVersion !== null) {
        throw new ConflictException('Rollback requires a prior published version and no open draft');
      }
      // M-03: target from the publish lineage, never publishedSchemaVersion - 1.
      const targetVersion = await this.resolveRollbackTarget(tx, context.tenantId, appId, app.publishedSchemaVersion);
      if (targetVersion === null) {
        throw new ConflictException('Rollback target cannot be determined from the publish lineage; refusing to guess a previous version');
      }
      const target = await this.getVersion(tx, context, appId, targetVersion);
      const current = await this.getVersion(tx, context, appId, app.publishedSchemaVersion);
      const classification = await classifyVersionCompleteness(tx, context.tenantId, appId, target);
      const components = DISPLAY_COMPONENTS.map((component) => {
        const targetEmpty = isEmptyComponent(component, target[component]);
        const currentEmpty = isEmptyComponent(component, current[component]);
        const blocked = classification !== 'proven-complete' && targetEmpty && !currentEmpty;
        return {
          component, targetEmpty, currentEmpty, classification, blocked,
          disposition: blocked ? 'blocked' as const : 'from-target' as const,
        };
      });
      return {
        targetVersion: target.version, currentVersion: current.version, classification,
        requiresDispositions: components.some(({ disposition }) => disposition === 'blocked'),
        components,
      };
    });
  }

  async rollbackDisplay(
    context: TenantContext, appId: string,
    input?: RollbackDisplayInput,
  ) {
    const result = await withTenantTransaction(context, async (tx) => {
      await lockSchemaChanges(tx, context);
      const app = await this.managedApp(tx, context, appId);
      if (app.draftSchemaVersion !== null) {
        throw new ConflictException('Rollback requires a prior published version and no open draft');
      }
      // M-03: re-resolve the target from the publish lineage INSIDE the
      // lock; the preflight answer is never trusted.
      const targetVersion = await this.resolveRollbackTarget(tx, context.tenantId, appId, app.publishedSchemaVersion);
      if (targetVersion === null) {
        throw new ConflictException('Rollback target cannot be determined from the publish lineage; refusing to guess a previous version');
      }
      // Hotfix §8.2: tenant lock first, then the current row FOR UPDATE
      // and the target row FOR SHARE, and both rows are re-read under
      // those locks -- the new version is never assembled from values
      // read before locking.
      const current = await lockVersionRow(tx, context.tenantId, appId, app.publishedSchemaVersion, 'update');
      const previous = await lockVersionRow(tx, context.tenantId, appId, targetVersion, 'share');
      if (!current || !previous) throw new NotFoundException();
      // M-04(a): the confirmation must be bound to the exact
      // current/target pair resolved above, and every disposition entry
      // must carry the current version it confirmed (sourceVersion is
      // required by the input schema). Anything stale is a conflict.
      if (!input || input.expectedCurrentVersion !== current.version || input.expectedTargetVersion !== previous.version) {
        throw new ConflictException(
          `Stale rollback confirmation: it confirmed current v${input?.expectedCurrentVersion ?? '?'} -> target v${input?.expectedTargetVersion ?? '?'}, `
          + `but the published version is now v${current.version} with rollback target v${previous.version}; re-run the rollback preflight.`);
      }
      const requested = new Map<(typeof DISPLAY_COMPONENTS)[number], 'keep-current' | 'from-target'>();
      for (const entry of input.componentDispositions ?? []) {
        if (entry.sourceVersion !== current.version) {
          throw new ConflictException(`Stale disposition for ${entry.component}: it confirmed current version ${entry.sourceVersion} but the published version is now ${current.version}; re-run the rollback preflight.`);
        }
        const prior = requested.get(entry.component);
        if (prior !== undefined) {
          throw new ConflictException(prior === entry.disposition
            ? `Duplicate disposition for ${entry.component}: submit each component at most once`
            : `Conflicting dispositions for ${entry.component}: ${prior} vs ${entry.disposition}`);
        }
        requested.set(entry.component, entry.disposition);
      }
      if (DISPLAY_COMPONENTS.every((component) =>
        JSON.stringify(previous[component]) === JSON.stringify(current[component]))) {
        throw new ConflictException('There are no previous layout, view or notification changes to restore');
      }
      // §9.2 + M-04(b/c): per-component sources are settled BEFORE
      // building. keep-current is honoured for every display component
      // (its source is the current row -- never silently ignored); a
      // blocked component (unverifiable target value, empty, would
      // overwrite a non-empty current value) refuses from-target and
      // refuses silence alike: it must be explicitly kept current or the
      // whole rollback is abandoned.
      const classification = await classifyVersionCompleteness(tx, context.tenantId, appId, previous);
      const componentSources = {} as Record<CarriedComponent, AppVersionRow>;
      const componentDispositions: { component: CarriedComponent; disposition: string; sourceVersion: number }[] = [];
      for (const component of DISPLAY_COMPONENTS) {
        const targetEmpty = isEmptyComponent(component, previous[component]);
        const currentEmpty = isEmptyComponent(component, current[component]);
        const blocked = classification !== 'proven-complete' && targetEmpty && !currentEmpty;
        const disposition = requested.get(component);
        if (disposition === 'keep-current') {
          componentSources[component] = current;
          componentDispositions.push({ component, disposition: 'keep-current', sourceVersion: current.version });
        } else if (blocked) {
          throw new ConflictException({
            message: 'Layout rollback blocked: an unverifiable empty component would overwrite the current configuration',
            component,
          });
        } else {
          componentSources[component] = previous;
          componentDispositions.push({
            component,
            disposition: disposition === 'from-target' ? 'from-target'
              : classification === 'proven-complete' ? 'from-target'
              : targetEmpty ? 'from-target (empty)' : 'from-target (unverifiable)',
            sourceVersion: previous.version,
          });
        }
      }
      for (const component of ['fieldEdits', 'aclConfiguration', 'actions'] as const) {
        componentSources[component] = current;
        componentDispositions.push({ component, disposition: 'from-current', sourceVersion: current.version });
      }
      const [latestRow] = await tx.select({ version: appVersions.version }).from(appVersions)
        .where(and(eq(appVersions.tenantId, context.tenantId), eq(appVersions.appId, appId)))
        .orderBy(sql`${appVersions.version} desc`).limit(1);
      const version = (latestRow ? latestRow.version : current.version) + 1;
      const sourceRefs = Object.fromEntries(Object.entries(componentSources)
        .map(([component, row]) => [component, { appId, version: row.version }])) as
        Partial<Record<CarriedComponent, { appId: string; version: number }>>;
      const row = buildVersionRow({
        tenantId: context.tenantId, appId, version, kind: 'rollback', componentSources,
      });
      // M-04: compatibility is judged on the FINAL candidate snapshot --
      // the exact components about to be published -- against the current
      // field set and current record data, never on the target row alone.
      // Nothing has been written yet, so a failure here leaves the
      // pointer, the version rows and all business data untouched.
      const fields = await this.getFields(tx, context, appId, current.version);
      // referencesPreflight(published, draft) is called with the CURRENT
      // field set in both positions on purpose (M-04 R2-A equivalence):
      // a rollback never changes the field set itself -- the candidate's
      // fieldEdits source is the current row -- so the before/after type
      // comparison inside `changed()` degenerates to exactly the
      // existence question this gate must answer for the candidate's
      // views/ACL/notifications: does every referenced field still exist
      // in the set the candidate will run against, with option values
      // still valid? Type-change sensitivity is not lost by this: it is
      // enforced where it can actually bite, by the chart semantic check
      // (rollbackChartProblems) and the record-data migration gates.
      const problems = [
        ...referencesPreflight(fields, fields, row.viewConfiguration, row.aclConfiguration, app.titleFieldId, row.notificationRules),
        ...this.rollbackChartProblems(row.chartConfiguration, row.viewConfiguration, fields),
        ...await categoryRemovalProblems(tx, context, appId, current.categoryConfiguration, row.categoryConfiguration),
      ];
      if (problems.length || !validLayout(row.formLayout, fields)) {
        throw new ConflictException({ message: 'Rollback result is incompatible with the current configuration and data', problems });
      }
      await writeVersionAuditEvent(tx, this.auditRef(context, app), 'app-rollback.build', {
        targetVersion: previous.version, componentSources: sourceRefs, componentDispositions,
      });
      await insertVersionRow(tx, this.auditRef(context, app), row, {
        kind: 'rollback', componentSources: sourceRefs,
      });
      // M-03: the version this rollback puts live receives the same
      // publish-lineage proof a regular publish writes (bound to the
      // final row's component hashes), so a later rollback can resolve
      // its target from the lineage and the row's completeness proof and
      // its publish proof agree.
      await writeVersionAuditEvent(tx, this.auditRef(context, app), 'app-version.validated', {
        draftVersion: version, via: 'rollback-display', rollbackTargetVersion: previous.version,
        componentHashes: componentHashesOf(row),
      });
      const [published] = await tx.update(apps).set({ publishedSchemaVersion: version }).where(and(
        eq(apps.tenantId, context.tenantId), eq(apps.id, appId),
        eq(apps.publishedSchemaVersion, current.version),
      )).returning();
      if (!published) {
        throw new ConflictException('Layout rollback conflict: the baseline advanced while rolling back');
      }
      return published;
    });
    return result;
  }

  /**
   * Hotfix §5 rule 2 (final-revision match): a draft component value is
   * publishable only when its hash equals the afterHash of its last
   * recorded edit in this draft's revision chain -- or, when never
   * edited, the birth manifest's baseline hash. A value produced by an
   * unrecorded write (a construction path that dropped or rewrote a
   * component) matches neither and is rejected, component by component.
   * A deliberate clear passes precisely because the clearing edit is the
   * last recorded edit and its afterHash is the empty value's hash.
   */
  private snapshotCompletenessProblems(draft: AppVersionRow, chain: DraftChain) {
    const problems: { fieldId: string; dependency: string; reason: string }[] = [];
    if (!chain.baselineHashes) {
      problems.push({
        fieldId: '', dependency: 'snapshot-completeness',
        reason: 'Snapshot completeness check failed: the draft has no birth manifest',
      });
      return problems;
    }
    for (const component of CARRIED_COMPONENTS) {
      const expected = chain.lastEditHash[component] ?? chain.baselineHashes[component];
      if (componentHash(draft[component]) !== expected) {
        problems.push({
          fieldId: '', dependency: 'snapshot-completeness',
          reason: `Snapshot completeness check failed: ${component} final value does not match its last recorded edit (or baseline)`,
        });
      }
    }
    return problems;
  }

  async publish(context: TenantContext, appId: string, migration?: MigrationStrategy, transaction?: TenantTransaction,
    guard?: { expectedBaseVersion?: number; expectedImpactDigest?: string; acknowledgeLowRiskUnknowns?: string[]; shareWithColleagues?: boolean }) {
    const result = await this.inTransaction(context, transaction, async (tx) => {
      await lockSchemaChanges(tx, context);
      const app = await this.managedApp(tx, context, appId);
      const version = app.draftSchemaVersion;
      if (version === null) throw new ConflictException('No draft to publish');
      // R2 TRACK-B (B-M01): the publish guard is a server-side invariant, not
      // an opt-in. The impact statement is ALWAYS recomputed against the
      // live draft (sharing intent included); blocking unknowns refuse the
      // publish no matter which API shape the caller used, and a supplied
      // base version / impact digest must still match the draft the caller
      // actually reviewed — editing the draft after the panel opened (even
      // on the same published base) invalidates earlier confirmations.
      const impact = await this.computeImpact(tx, context, app, { shareWithColleagues: guard?.shareWithColleagues });
      if (guard?.expectedBaseVersion !== undefined && guard.expectedBaseVersion !== app.publishedSchemaVersion) {
        throw new ConflictException({ message: 'Publish impact is stale and was recomputed against the current published version', staleImpact: true, impact });
      }
      if (guard?.expectedImpactDigest !== undefined && guard.expectedImpactDigest !== impact.impactDigest) {
        throw new ConflictException({ message: 'Publish impact is stale and was recomputed against the current draft', staleImpact: true, impact });
      }
      // The blocking-unknown gate is enforced below, after the classic
      // dependency problems have been computed, so a publish refused for
      // dependency reasons keeps its established problem report shape and
      // a publish refused by the impact gate carries both reports.
      const previous = await this.getVersion(tx, context, appId, app.publishedSchemaVersion);
      // Hotfix §8.1: lock the draft row itself before reading the content
      // that will be validated. A component save racing this publish now
      // either committed before the lock (and is part of what gets
      // validated) or waits until publish finishes -- there is no window
      // where validated content X is replaced by unvalidated content Y.
      const draft = await lockVersionRow(tx, context.tenantId, appId, version, 'update');
      if (!draft) throw new NotFoundException();
      const chain = await readDraftChain(tx, context.tenantId, appId, version);
      const scope = and(eq(apps.tenantId, context.tenantId), eq(apps.id, appId));
      if (chain.baselineVersion !== undefined && chain.baselineVersion !== app.publishedSchemaVersion) {
        await tx.update(apps).set({ draftStatus: 'validation-failed' }).where(scope);
        return { failure: {
          appId, version,
          message: `Draft is stale: based on v${chain.baselineVersion}, current published is v${app.publishedSchemaVersion}`,
          problems: [], migrationRequired: false, skippedDependencies: [],
        } };
      }
      const completenessProblems = this.snapshotCompletenessProblems(draft, chain);
      if (completenessProblems.length) {
        await tx.update(apps).set({ draftStatus: 'validation-failed' }).where(scope);
        return { failure: {
          appId, version, message: 'Snapshot completeness check failed',
          problems: completenessProblems, migrationRequired: false, skippedDependencies: [],
        } };
      }
      const currentFields = await this.getFields(tx, context, appId, app.publishedSchemaVersion);
      const draftFields = await this.getFields(tx, context, appId, version);
      const dependencyProblems = await this.checkDependencies(tx, context, app, currentFields, draftFields, draft);
      const restricted = draftFields.filter(({ attributes }) => attributes?.selectorCandidates !== undefined);
      if (restricted.length) {
        const directory = await this.directoryOptions(tx, context, new Set(restricted.map(({ type }) => type)));
        const ids = Object.fromEntries(selectorTypes.map((type) => [type, new Set(directory[type].map(({ id }) => id))]));
        for (const { fieldId, type, attributes, options } of restricted) {
          if (!validFieldAttributes(type, attributes, options, isSelectorType(type) ? ids[type] : undefined)) {
            dependencyProblems.push({ fieldId, dependency: 'attributes',
              reason: 'Selector candidates must be a nonempty list of matching tenant directory IDs and include any default value' });
          }
        }
      }
      dependencyProblems.push(...await inboundReferences(tx, context, this, this.authorization, appId, currentFields, draftFields));
      // J1: enabled draft variants must stay valid against the draft
      // fields (a field edit after the variant save can invalidate
      // one); disabled variants are inert and never block a publish.
      const draftVariants = await listVariantRows(tx, context.tenantId, appId, version);
      const publishedVariants = await listVariantRows(tx, context.tenantId, appId, app.publishedSchemaVersion);
      for (const variant of draftVariants) {
        if (!variant.enabled) continue;
        for (const reason of variantLayoutProblems(draftFields, variant.layout)) {
          dependencyProblems.push({ fieldId: '', dependency: 'form-variant',
            reason: `Form variant "${variant.name}": ${reason}` });
        }
      }
      const view = await this.access(tx, context, appId, 'view').catch((error: unknown) => {
        if (error instanceof NotFoundException) return undefined;
        throw error;
      });
      const workflow = await inspectWorkflowChanges(tx, { tenantId: context.tenantId, appId }, currentFields, draftFields,
        app.workflowEnabled, migration?.workflowAssignees === 'administrator-pool', { auth: this.authorization, access: view?.access });
      dependencyProblems.push(...workflow.problems);
      dependencyProblems.push(...await categoryRemovalProblems(tx, context, appId,
        previous.categoryConfiguration, draft.categoryConfiguration));
      // O4 frozen compatibility: searchMode exists only on text fields.
      // The input schema refuses it elsewhere; this gate freezes the
      // same rule at publish for definitions that arrived by any path.
      for (const field of draftFields) {
        if (field.searchMode && field.type !== 'text') {
          dependencyProblems.push({ fieldId: field.fieldId, dependency: 'search', reason: 'searchMode is only compatible with text fields' });
        }
      }
      if (!validLayout(draft.formLayout, draftFields)) {
        dependencyProblems.push({ fieldId: '', dependency: 'layout', reason: 'Update invalid layout references' });
      }
      // R2 TRACK-B (B-M01): the impact gate. Blocking unknowns refuse the
      // publish no matter which API shape the caller used; when classic
      // dependency problems also exist they ride along in the established
      // report fields so existing consumers keep working.
      const blocking = (impact.unknowns as { level: string }[]).filter(({ level }) => level === 'blocking');
      if (blocking.length) {
        throw new ConflictException({ message: 'Publish is blocked by unverified items', blockingUnknowns: blocking, impact,
          problems: dependencyProblems, skippedDependencies: [] });
      }
      // Batch 1 segment B (P2-01): the low-risk acknowledgement gate is
      // unconditional. Whether the caller supplied the stale guard
      // (expectedBaseVersion / expectedImpactDigest) no longer matters:
      // every low-risk unknown in the recomputed impact must be named in
      // acknowledgeLowRiskUnknowns, otherwise 409 with the exact list of
      // items still unacknowledged. NB-G02 ruling (guard fields stay
      // optional; see docs/publish-guard.md): omitting the guard only
      // forfeits the stale check, never this gate or the blocking gate.
      const acknowledged = new Set(guard?.acknowledgeLowRiskUnknowns ?? []);
      const unacknowledged = (impact.unknowns as { id: string; level: string }[])
        .filter(({ level, id }) => level === 'low' && !acknowledged.has(id));
      if (unacknowledged.length) {
        throw new ConflictException({ message: 'Unverified low-risk items require confirmation before publishing',
          unacknowledgedUnknowns: unacknowledged, impact });
      }
      const existing = new Map(currentFields.map((field) => [field.fieldId, field]));
      const destructive = isDestructive(currentFields, draftFields) || draftFields.some(({ fieldId, formula, searchMode, type }) => {
        const old = existing.get(fieldId);
        return old
          ? JSON.stringify(old.formula) !== JSON.stringify(formula) || old.searchMode !== searchMode
          : Boolean(formula && type === 'text');
      });
      const { issues, warnings, repaired, plan, softDeletedCount } = await dataPreflight(tx, context, appId, currentFields, draftFields, destructive, migration, !dependencyProblems.some(({ dependency }) => dependency === 'formula'));
      if (app.archivedAt && plan.length) throw new ConflictException('Application is archived');
      const disclose = async (items: typeof issues) => {
        if (!items.length) return [];
        const { access } = await this.access(tx, context, appId, 'view').catch((error) => {
          if (error instanceof NotFoundException) return { access: undefined };
          throw error;
        });
        if (!access) return [{ reason: 'Incompatible values require review by a user with record access' }];
        const recordRule = this.authorization.recordScope(access, 'view');
        const visible = recordRule ? new Set((await tx.select({ number: records.recordNo }).from(records).where(and(
          eq(records.tenantId, context.tenantId), eq(records.appId, appId), recordRule,
        ))).map(({ number }) => number.toString())) : undefined;
        const details = items.filter(({ recordNo, fieldId }) => (!visible || visible.has(recordNo)) &&
          this.authorization.fieldDecision(access, fieldId, 'view').allowed);
        return details.length === items.length ? details : [...details, { reason: 'Additional incompatible values require authorized review' }];
      };
      const disclosedIssues = await disclose(issues);
      const disclosedRepairs = await disclose(repaired);
      // A1: missing-required warnings are disclosed with the same
      // visibility rules as blocking problems, and ride along on both
      // the failure body and the success confirmation -- a publish that
      // leaves records short of a required value is never silent.
      const disclosedWarnings = await disclose(warnings);
      // R2 merge fix: the no-changes gate must judge the draft AS IT WILL BE
      // PUBLISHED — the same effective ACL computeImpact prices into the
      // impact digest (B-M01). Comparing the pre-share draft ACL here made a
      // share-only publish (no other draft change) read as 'Draft has no
      // changes' and refuse, even though the confirmed impact reported the
      // sharing change. aclWithColleagueShare is idempotent, so an already
      // shared draft still compares equal and a true no-change publish is
      // still refused.
      const effectiveDraftAcl = guard?.shareWithColleagues ? aclWithColleagueShare(draft.aclConfiguration) : draft.aclConfiguration;
      const changes = JSON.stringify([draftFields, draft.formLayout, draft.viewConfiguration, effectiveDraftAcl, draft.notificationRules, draft.categoryConfiguration, draft.actions, draft.chartConfiguration, draftVariants.map(variantDefinition)]) !==
        JSON.stringify([currentFields, previous.formLayout, previous.viewConfiguration, previous.aclConfiguration, previous.notificationRules, previous.categoryConfiguration, previous.actions, previous.chartConfiguration, publishedVariants.map(variantDefinition)]);
      const needsMigration = destructive && plan.length > 0 && !migration;
      if (!changes || issues.length || dependencyProblems.length || needsMigration) {
        await tx.update(apps).set({ draftStatus: 'validation-failed' }).where(scope);
        return { failure: {
          appId, version,
          message: issues.length ? 'Existing records are incompatible' : dependencyProblems.length ? 'Dependency check failed' :
            needsMigration ? 'Choose an explicit data migration strategy' : 'Draft has no changes',
          problems: [...disclosedIssues, ...dependencyProblems], migrationRequired: needsMigration, skippedDependencies: [],
          warnings: disclosedWarnings, softDeletedRecords: softDeletedCount,
        } };
      }
      const retiring = await retireChangedIndexes(tx, context, appId, currentFields, draftFields);
      if (retiring.length) {
        await tx.update(apps).set({ draftStatus: 'validation-failed' }).where(scope);
        return { failure: { appId, version, message: 'Wait for concurrent index retirement, then publish again',
          problems: retiring.map(({ fieldId, id }) => ({ fieldId, indexId: id, dependency: 'runtime-index', reason: 'Retirement queued' })),
          skippedDependencies: [],
        } };
      }
      // R2 TRACK-B (B-M01): the colleagues-sharing ACL is written only now —
      // after every validation gate has passed — inside the same
      // transaction, so a failed publish can never leave an unconfirmed
      // sharing grant behind in the draft.
      if (guard?.shareWithColleagues) {
        const draftSnapshot = await this.getVersion(tx, context, appId, version);
        const shared = aclWithColleagueShare(draftSnapshot.aclConfiguration);
        await tx.update(appVersions).set({ aclConfiguration: shared }).where(this.versionScope(context, appId, version));
      }
      await tx.update(apps).set({ draftStatus: 'publishable' }).where(scope);
      // Hotfix §8.1: the validation proof lands in this same transaction,
      // bound to the exact content that was validated (the draft row has
      // been locked since publish began), before the pointer moves.
      await writeVersionAuditEvent(tx, this.auditRef(context, app), 'app-version.validated', {
        draftVersion: version, headRevision: chain.headRevision,
        componentHashes: componentHashesOf(draft),
      });
      const [published] = await tx.update(apps).set({
        // Perfection A1: the first successful publish stamps the
        // explicit never-published marker; later publishes keep it.
        ...(app.firstPublishedAt ? {} : { firstPublishedAt: sql`clock_timestamp()` }),
        // R2-A (A-M03): revisions are monotonic across draft lifecycles —
        // publishing ADVANCES both counters instead of resetting them to
        // 0, so a stale window from the previous draft cycle can never
        // present a base revision that aliases the next cycle (no ABA).
        publishedSchemaVersion: version, draftSchemaVersion: null, draftStatus: null,
        draftRevision: sql`${apps.draftRevision} + 1`, draftLayoutRevision: sql`${apps.draftLayoutRevision} + 1`,
      }).where(and(scope, eq(apps.publishedSchemaVersion, app.publishedSchemaVersion),
        eq(apps.draftSchemaVersion, version))).returning();
      if (!published) {
        throw new ConflictException('Publish conflict: the baseline advanced while publishing');
      }
      // R2 TRACK-B (B-M06): test-run sessions are bound to the draft
      // generation; a successful publish ends them server-side instead of
      // relying on the browser's best-effort DELETE.
      await tx.delete(testrunSessions).where(and(
        eq(testrunSessions.tenantId, context.tenantId), eq(testrunSessions.appId, appId)));
      const confirmation = { ...published, skippedDependencies: [], resolvedDependencies: workflow.resolved,
        // A1: records left short of a required value are named in the
        // confirmation (never silently waived); recycled records were
        // excluded from the check and are only counted.
        warnings: disclosedWarnings, softDeletedRecords: softDeletedCount };
      const report = plan.length ? await this.applyMigration(tx, context, appId, version, draftFields, plan, disclosedRepairs, migration!) : undefined;
      await moveToAdministratorPool(tx, context, appId, workflow.pool);
      await enqueueSearchEvent(tx, context.tenantId, 'app', appId);
      // O4: a search-relevant definition diff (option display text or
      // availability, formula, searchMode, field type) invalidates
      // projected search text -- record the tracking task for the app
      // event enqueued above so its completion is observable.
      const searchRelevantChange = draftFields.some((draft) => {
        const old = existing.get(draft.fieldId);
        if (!old) return searchableKinds(draft).length > 0;
        return old.type !== draft.type || old.searchMode !== draft.searchMode
          || JSON.stringify(old.formula) !== JSON.stringify(draft.formula)
          || JSON.stringify(old.options) !== JSON.stringify(draft.options);
      });
      if (searchRelevantChange) await recordReprojectionTask(tx, context, appId, 'schema-publish');
      return { published: { ...confirmation, ...(report && { migrationReport: report }) } };
    });
    if (result.failure) throw new ConflictException(result.failure);
    return result.published;
  }

  async checkDependencies(tx: TenantTransaction, context: TenantContext, app: typeof apps.$inferSelect,
    current: FieldDefinition[], next: FieldDefinition[], snapshot: typeof appVersions.$inferSelect,
  ) {
    return [
      ...referencesPreflight(current, next, snapshot.viewConfiguration, snapshot.aclConfiguration, app.titleFieldId, snapshot.notificationRules),
      ...await outgoingReferences(tx, context, this, app.id, next),
    ];
  }

  private async applyMigration(tx: TenantTransaction, context: TenantContext, appId: string, version: number,
    definitions: FieldDefinition[], plan: Awaited<ReturnType<typeof dataPreflight>>['plan'],
    repaired: { reason: string }[], strategy: MigrationStrategy) {
    const identity = { tenantId: context.tenantId, appId };
    await tx.delete(recordUniqueValues).where(and(eq(recordUniqueValues.tenantId, context.tenantId), eq(recordUniqueValues.appId, appId)));
    const lookupIds = definitions.filter(({ lookup }) => lookup).map(({ fieldId }) => fieldId);
    await tx.delete(recordReferences).where(and(eq(recordReferences.tenantId, context.tenantId), eq(recordReferences.appId, appId),
      lookupIds.length ? sql`${recordReferences.fieldId} NOT IN (${sql.join(lookupIds.map((id) => sql`${id}`), sql`,`)})` : undefined));
    const uniqueFields = definitions.filter((field) => field.uniqueValue);
    for (const { row, data, archive } of plan) {
      const [updated] = await tx.update(records).set({
        data, archivedData: archive, schemaVersion: version, revision: sql`${records.revision} + 1`,
        updatedBy: context.userId, updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(records.tenantId, context.tenantId), eq(records.appId, appId), eq(records.id, row.id))).returning();
      if (!row.deletedAt) {
        const values = uniqueFields.filter(({ fieldId }) => data[fieldId]).map(({ fieldId }) => ({
          ...identity, fieldId, recordId: row.id, normalizedValue: uniqueKey(data[fieldId]),
        }));
        if (values.length) await tx.insert(recordUniqueValues).values(values);
      }
      const record = serializeRecord(updated);
      await projectSearchValues(tx, context, record, definitions);
      await writeRecordEvent(tx, context, record, 'schema-migrated', fieldChanges(row.data, data), 'migration');
    }
    const report = { strategy, actorId: context.userId, occurredAt: new Date().toISOString(),
      migrated: plan.length, failed: 0, incompatibleValues: repaired };
    await tx.update(appVersions).set({ migrationReport: report }).where(this.versionScope(context, appId, version));
    return report;
  }

  private versionScope(context: TenantContext, appId: string, version: number) {
    return and(eq(appVersions.tenantId, context.tenantId), eq(appVersions.appId, appId), eq(appVersions.version, version));
  }

  async getViews(tx: TenantTransaction, context: TenantContext, appId: string, version: number) {
    const [snapshot] = await tx.select({ configuration: appVersions.viewConfiguration }).from(appVersions)
      .where(this.versionScope(context, appId, version));
    if (!snapshot) throw new NotFoundException();
    return snapshot.configuration;
  }

  async getCharts(tx: TenantTransaction, context: TenantContext, appId: string, version: number) {
    const [snapshot] = await tx.select({ configuration: appVersions.chartConfiguration }).from(appVersions)
      .where(this.versionScope(context, appId, version));
    if (!snapshot) throw new NotFoundException();
    return snapshot.configuration;
  }

  async draftCharts(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.managedApp(tx, context, appId);
      return this.getCharts(tx, context, appId, app.draftSchemaVersion ?? app.publishedSchemaVersion);
    });
  }

  // ---- J1 form variants -------------------------------------------------
  //
  // Definitions live on the draft version and take effect only on
  // publish (brief 8 C10). The whole surface answers 404 while the
  // j1-form-variants gate is not usable for the caller (C7), exactly
  // like the J2/J3 gated surfaces.

  private async assertFormVariantsGate(tx: TenantTransaction, context: TenantContext) {
    if (!await this.featureGates.isUsable(tx, context, FORM_VARIANTS_GATE_ID)) {
      throw new NotFoundException();
    }
  }

  async draftFormVariants(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.managedApp(tx, context, appId);
      await this.assertFormVariantsGate(tx, context);
      const version = app.draftSchemaVersion ?? app.publishedSchemaVersion;
      const rows = await listVariantRows(tx, context.tenantId, appId, version);
      return { variants: rows.map(variantDefinition), revision: app.draftRevision };
    });
  }

  async saveFormVariant(context: TenantContext, appId: string, variantId: string | undefined,
    input: FormVariantInput) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.managedApp(tx, context, appId);
      await this.assertFormVariantsGate(tx, context);
      const version = await this.beginDraft(tx, context, app);
      await this.lockDraftRow(tx, context, appId, version);
      const fields = await this.getFields(tx, context, appId, version);
      const problems = variantLayoutProblems(fields, input.layout);
      // Brief 8 C2/C3 fix the refusal status at 422 (the codebase's
      // validation-refusal status, cf. ai-features).
      if (problems.length) throw new UnprocessableEntityException(problems);
      const before = (await listVariantRows(tx, context.tenantId, appId, version)).map(variantDefinition);
      const values = {
        name: input.name, color: input.color ?? null, layout: input.layout, subjects: input.subjects,
        priority: input.priority ?? 100, enabled: input.enabled ?? true, updatedBy: context.userId,
      };
      let id = variantId;
      if (id) {
        const [updated] = await tx.update(appFormVariants).set(values).where(and(
          eq(appFormVariants.tenantId, context.tenantId), eq(appFormVariants.appId, appId),
          eq(appFormVariants.appVersion, version), eq(appFormVariants.id, id),
        )).returning();
        if (!updated) throw new NotFoundException();
      } else {
        const [created] = await tx.insert(appFormVariants).values({
          tenantId: context.tenantId, appId, appVersion: version, ...values, createdBy: context.userId,
        }).returning();
        id = created.id;
      }
      const after = (await listVariantRows(tx, context.tenantId, appId, version)).map(variantDefinition);
      await this.recordFormVariantEdit(tx, context, app, version, before, after);
      const revision = await this.bumpDraftRevision(tx, context, appId);
      return { variant: after.find((variant) => variant.id === id)!, revision };
    });
  }

  async deleteFormVariant(context: TenantContext, appId: string, variantId: string) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.managedApp(tx, context, appId);
      await this.assertFormVariantsGate(tx, context);
      const version = await this.beginDraft(tx, context, app);
      await this.lockDraftRow(tx, context, appId, version);
      const before = (await listVariantRows(tx, context.tenantId, appId, version)).map(variantDefinition);
      const deleted = await tx.delete(appFormVariants).where(and(
        eq(appFormVariants.tenantId, context.tenantId), eq(appFormVariants.appId, appId),
        eq(appFormVariants.appVersion, version), eq(appFormVariants.id, variantId),
      )).returning({ id: appFormVariants.id });
      if (!deleted.length) throw new NotFoundException();
      const after = (await listVariantRows(tx, context.tenantId, appId, version)).map(variantDefinition);
      await this.recordFormVariantEdit(tx, context, app, version, before, after);
      const revision = await this.bumpDraftRevision(tx, context, appId);
      return { deleted: true, revision };
    });
  }

  /**
   * J1 variant changes join the draft's audit chain through the same
   * 'app-config.set' event stream as the carried components (C10):
   * the chain reader only tracks the closed carried-component set, so
   * the extra component key advances headRevision without disturbing
   * the snapshot completeness checks, and the stored hashes make
   * every variant mutation attributable in the version history.
   */
  private async recordFormVariantEdit(
    tx: TenantTransaction, context: TenantContext, app: { id: string; spaceId?: string | null },
    version: number, before: FormVariantDefinition[], after: FormVariantDefinition[],
  ): Promise<number> {
    const chain = await readDraftChain(tx, context.tenantId, app.id, version);
    const revision = chain.headRevision + 1;
    const digest = (list: FormVariantDefinition[]) => ({ count: list.length, ids: list.map(({ id }) => id) });
    await writeVersionAuditEvent(tx, this.auditRef(context, app), 'app-config.set', {
      draftVersion: version, component: 'formVariants',
      beforeDigest: digest(before), afterDigest: digest(after),
      beforeHash: componentHash(before), afterHash: componentHash(after), revision,
    });
    return revision;
  }

  /** Chart configurations across the published and draft versions, deduped. */
  private async chartVersions(tx: TenantTransaction, context: TenantContext,
    app: { draftSchemaVersion: number | null; publishedSchemaVersion: number | null }, appId: string) {
    const versions = [...new Set([app.publishedSchemaVersion, app.draftSchemaVersion]
      .filter((version): version is number => version !== null))];
    const found = new Map<string, { chart: ChartDefinition; versions: number[] }>();
    for (const version of versions) {
      const configuration = await this.getCharts(tx, context, appId, version);
      for (const chart of configuration.charts) {
        const entry = found.get(chart.id) ?? { chart, versions: [] };
        entry.versions.push(version);
        found.set(chart.id, entry);
      }
    }
    return { versions, found };
  }

  /** R6-6B: charts whose creator can no longer run them (member disabled or
   * gone). Scheduled snapshots execute as the creator, so an orphaned chart
   * silently stops until an app admin takes it over or disables its schedule. */
  async listOrphanedCharts(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.managedApp(tx, context, appId);
      const { found } = await this.chartVersions(tx, context, app, appId);
      const creators = [...new Set([...found.values()]
        .map(({ chart }) => chart.createdBy).filter((id): id is string => Boolean(id)))];
      if (!creators.length) return [];
      const members = await tx.select({ userId: tenantMembers.userId, disabledAt: tenantMembers.disabledAt })
        .from(tenantMembers).where(and(eq(tenantMembers.tenantId, context.tenantId),
          sql`${tenantMembers.userId} IN (${sql.join(creators.map((id) => sql`${id}`), sql`, `)})`));
      const state = new Map(members.map((member) => [member.userId, member.disabledAt ? 'disabled' : 'active'] as const));
      return [...found.values()]
        .filter(({ chart }) => chart.createdBy && state.get(chart.createdBy) !== 'active')
        .map(({ chart }) => ({
          chartId: chart.id, name: chart.name, createdBy: chart.createdBy!,
          creatorState: (state.get(chart.createdBy!) ?? 'missing') as 'disabled' | 'missing',
          scheduleEnabled: Boolean(chart.schedule?.enabled),
        }));
    });
  }

  /** R6-6B takeover: transfer a chart's createdBy to an active member (the
   * caller by default) in BOTH the published and draft configurations, or
   * disable its schedule. Every change is written to the space audit trail. */
  async takeoverChart(context: TenantContext, appId: string, chartId: string,
    input: z.infer<typeof takeoverInput>) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.managedApp(tx, context, appId);
      const { versions, found } = await this.chartVersions(tx, context, app, appId);
      const entry = found.get(chartId);
      if (!entry) throw new NotFoundException();
      if (input.toUserId && input.disableSchedule) {
        throw new BadRequestException('Choose either toUserId or disableSchedule, not both');
      }
      const target = input.disableSchedule ? null : (input.toUserId ?? context.userId);
      if (target) {
        const [member] = await tx.select({ disabledAt: tenantMembers.disabledAt }).from(tenantMembers)
          .where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, target)));
        if (!member || member.disabledAt) {
          throw new BadRequestException('Takeover target must be an active tenant member');
        }
      }
      let updated = 0;
      for (const version of versions) {
        const configuration = await this.getCharts(tx, context, appId, version);
        const chart = configuration.charts.find(({ id }) => id === chartId);
        if (!chart) continue;
        const before = JSON.parse(JSON.stringify(configuration)) as typeof configuration;
        if (version === app.draftSchemaVersion) await this.lockDraftRow(tx, context, appId, version);
        if (target) chart.createdBy = target;
        if (input.disableSchedule && chart.schedule) chart.schedule = { ...chart.schedule, enabled: false };
        await tx.update(appVersions).set({ chartConfiguration: configuration })
          .where(this.versionScope(context, appId, version));
        if (version === app.draftSchemaVersion) {
          // Takeover also writes the draft row: keep its revision chain
          // sound so publish's final-revision match sees the change as a
          // recorded edit rather than an unexplained rewrite.
          await this.recordComponentEdit(tx, context, app, version, 'chartConfiguration', before, configuration);
        }
        updated++;
      }
      const action = input.disableSchedule ? 'chart.schedule.disable' : 'chart.takeover';
      await tx.insert(spaceAuditEvents).values({
        tenantId: context.tenantId, spaceId: app.spaceId ?? null, appId, actorId: context.userId,
        action, details: { chartId, from: entry.chart.createdBy ?? null, to: target },
      });
      const after = await this.getCharts(tx, context, appId,
        app.publishedSchemaVersion ?? app.draftSchemaVersion ?? versions[0]);
      const chart = after.charts.find(({ id }) => id === chartId);
      return {
        chartId, createdBy: chart?.createdBy ?? null,
        scheduleEnabled: Boolean(chart?.schedule?.enabled), versionsUpdated: updated,
      };
    });
  }

  async getCategories(tx: TenantTransaction, context: TenantContext, appId: string, version: number) {
    const [snapshot] = await tx.select({ configuration: appVersions.categoryConfiguration }).from(appVersions)
      .where(this.versionScope(context, appId, version));
    if (!snapshot) throw new NotFoundException();
    return snapshot.configuration;
  }

  /**
   * P4-T1: read or replace the DRAFT category tree. Replacement validates
   * the tree structurally and refuses to drop a node that still has
   * records (GAIA_CD07 mirror); publish re-checks the same rule.
   */
  async editCategories(context: TenantContext, appId: string,
    input?: z.infer<typeof categoryConfigurationInput>) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.managedApp(tx, context, appId);
      if (!input) {
        return this.getCategories(tx, context, appId, app.draftSchemaVersion ?? app.publishedSchemaVersion);
      }
      const configuration = validateCategoryTree(input);
      const published = await this.getCategories(tx, context, appId, app.publishedSchemaVersion);
      const problems = await categoryRemovalProblems(tx, context, appId, published, configuration);
      if (problems.length) throw new BadRequestException(problems);
      const version = await this.beginDraft(tx, context, app);
      const draftRow = await this.lockDraftRow(tx, context, appId, version);
      await tx.update(appVersions).set({ categoryConfiguration: configuration })
        .where(this.versionScope(context, appId, version));
      await this.recordComponentEdit(tx, context, app, version, 'categoryConfiguration',
        draftRow.categoryConfiguration, configuration);
      return configuration;
    });
  }

  /**
   * R1-06: read or replace the DRAFT record action buttons. Replacement
   * validates targets against the target app's published fields and constant
   * values against the target field types; the buttons take effect on publish.
   */
  async editActions(context: TenantContext, appId: string, input?: z.infer<typeof actionsInput>) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.managedApp(tx, context, appId);
      const current = app.draftSchemaVersion ?? app.publishedSchemaVersion;
      if (!input) return (await this.getVersion(tx, context, appId, current)).actions;
      const sourceFields = new Map((await this.getFields(tx, context, appId, current)).map((field) => [field.fieldId, field]));
      const actions: AppRecordAction[] = [];
      for (const action of input.actions) {
        const [target] = await tx.select({ id: apps.id, publishedSchemaVersion: apps.publishedSchemaVersion }).from(apps)
          .where(and(eq(apps.tenantId, context.tenantId), eq(apps.id, action.targetAppId), isNull(apps.deletedAt)));
        if (!target) throw new BadRequestException('Action target application does not exist');
        const targetFields = new Map((await this.getFields(tx, context, action.targetAppId, target.publishedSchemaVersion))
          .map((field) => [field.fieldId, field]));
        for (const mapping of action.mappings) {
          const targetField = targetFields.get(mapping.targetFieldId);
          if (!targetField || !isRecordInput(targetField.type)) {
            throw new BadRequestException('Action target field is not writable');
          }
          if (mapping.source.kind === 'field') {
            const sourceField = sourceFields.get(mapping.source.fieldId);
            if (!sourceField || sourceField.type === 'table' || sourceField.type === 'layout') {
              throw new BadRequestException('Action source field does not exist');
            }
          } else if (normalizeValue(targetField.type, mapping.source.value, targetField.options) === undefined) {
            throw new BadRequestException('Action constant value is invalid for the target field');
          }
        }
        actions.push({ id: action.id ?? randomUUID(), name: action.name, targetAppId: action.targetAppId, mappings: action.mappings });
      }
      const version = await this.beginDraft(tx, context, app);
      const draftRow = await this.lockDraftRow(tx, context, appId, version);
      await tx.update(appVersions).set({ actions }).where(this.versionScope(context, appId, version));
      await this.recordComponentEdit(tx, context, app, version, 'actions', draftRow.actions, actions);
      return actions;
    });
  }

  async validateView(tx: TenantTransaction, context: TenantContext, appId: string,
    input: z.infer<typeof viewInput>, fields: FieldDefinition[]): Promise<Omit<SavedView, 'id'>> {
    const definitions = new Map(fields.map((field) => [field.fieldId, field]));
    if (input.pastDateFieldId && definitions.get(input.pastDateFieldId)?.type !== 'date') {
      throw new BadRequestException('An overdue filter requires a date field');
    }
    if (input.workflowState && !(await publishedWorkflowStates(tx, { tenantId: context.tenantId, appId }))
      .some(({ code }) => code === input.workflowState)) throw new BadRequestException('Unknown workflow state');
    const columnsValid = input.columns.every(({ fieldId }) => definitions.has(fieldId) && definitions.get(fieldId)!.type !== 'layout');
    const sortField = input.sort && definitions.get(input.sort.fieldId);
    if (input.aggregateFields?.some((id) => {
      const field = definitions.get(id);
      return !field || !fieldContract[field.type].aggregate;
    })) throw new BadRequestException('View summaries require numeric fields');
    if (!columnsValid || (input.sort && (!sortField || !fieldContract[sortField.type].sort))) {
      throw new BadRequestException('Unsupported view column or sort');
    }
    const conditions = [];
    for (const condition of input.conditions) {
      const field = definitions.get(condition.fieldId);
      if (!field || !fieldContract[field.type].filter ||
        (condition.operator === 'current-user' && field.type !== 'user') ||
        (condition.operator === 'current-user-group' && field.type !== 'group')) {
        throw new BadRequestException('Unsupported view condition');
      }
      if ('value' in condition) {
        const value = normalizeValue(field.type, condition.value, field.options);
        if (value === undefined) throw new BadRequestException('Invalid view condition value');
        if (field.type === 'organization' || field.type === 'group') {
          await this.authorization.validateDirectorySubject(tx, context, { kind: field.type, id: value });
        }
        conditions.push({ ...condition, value });
      } else conditions.push(condition);
    }
    if (input.type === 'calendar') {
      if (!input.calendar) throw new BadRequestException('Calendar views require a date field and a title field');
      const dateField = definitions.get(input.calendar.dateFieldId);
      if (!dateField || (dateField.type !== 'date' && dateField.type !== 'datetime')) {
        throw new BadRequestException('Calendar date field must be a date or datetime field');
      }
      if (!definitions.has(input.calendar.titleFieldId)) {
        throw new BadRequestException('Calendar title field does not exist');
      }
    }
    const list = validateListView(input, fields);
    return { ...input, conditions, ...(list && { list }) };
  }

  async editView(
    context: TenantContext, appId: string,
    change: { action: 'save'; id?: string; value: z.infer<typeof viewInput> }
      | { action: 'delete'; id: string } | { action: 'default'; id: string | null },
    transaction?: TenantTransaction,
  ) {
    return this.inTransaction(context, transaction, async (tx) => {
      const app = await this.managedApp(tx, context, appId);
      const current = app.draftSchemaVersion ?? app.publishedSchemaVersion;
      const configuration = await this.getViews(tx, context, appId, current);
      const view = configuration.views.find(({ id }) => id === change.id);
      if (change.id && !view) throw new NotFoundException();
      if (change.action === 'save') {
        const fields = await this.getFields(tx, context, appId, current);
        const input = change.value;
        const saved: SavedView = {
          ...await this.validateView(tx, context, appId, input, fields), id: change.id ?? randomUUID(),
        };
        if (view) configuration.views[configuration.views.indexOf(view)] = saved;
        else configuration.views.push(saved);
      } else if (change.action === 'delete') {
        configuration.views = configuration.views.filter(({ id }) => id !== change.id);
        if (configuration.defaultId === change.id) configuration.defaultId = null;
      } else {
        configuration.defaultId = change.id;
      }
      const version = await this.beginDraft(tx, context, app);
      const draftRow = await this.lockDraftRow(tx, context, appId, version);
      await tx.update(appVersions).set({ viewConfiguration: configuration }).where(this.versionScope(context, appId, version));
      await this.recordComponentEdit(tx, context, app, version, 'viewConfiguration',
        draftRow.viewConfiguration, configuration);
      return { version, ...configuration };
    });
  }

  async editChart(
    context: TenantContext, appId: string,
    change: { action: 'save'; id?: string; value: z.infer<typeof chartInput> }
      | { action: 'delete'; id: string },
  ) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.managedApp(tx, context, appId);
      const current = app.draftSchemaVersion ?? app.publishedSchemaVersion;
      const configuration = await this.getCharts(tx, context, appId, current);
      const chart = configuration.charts.find(({ id }) => id === change.id);
      if (change.id && !chart) throw new NotFoundException();
      if (change.action === 'save') {
        const fields = await this.getFields(tx, context, appId, current);
        const definitions = new Map(fields.map((field) => [field.fieldId, field]));
        // J4: subtable columns are valid chart group/measure targets (the
        // planner resolves them against the owning table at execution), so
        // register each column under its own fieldId with its column type —
        // the checks below only read `.type`. Top-level ids win on collision.
        const columnIds = new Set<string>();
        for (const field of fields) {
          if (field.type !== 'table' || !field.table) continue;
          for (const column of field.table.fields) {
            columnIds.add(column.fieldId);
            if (!definitions.has(column.fieldId)) {
              definitions.set(column.fieldId, { ...field, fieldId: column.fieldId, type: column.type });
            }
          }
        }
        const input = change.value;
        // W2C-CODE-01: the planner's prohibition applies at save time too —
        // a chart mixing subtable columns with top-level value measures is
        // refused here, not left to fail at execution.
        const valueMeasures = input.measures.filter(({ kind }) => kind !== 'count');
        const referencesColumn = input.groupBy.some(({ fieldId }) => columnIds.has(fieldId))
          || valueMeasures.some((measure) => columnIds.has((measure as { fieldId: string }).fieldId));
        if (referencesColumn && valueMeasures.some(
          (measure) => !columnIds.has((measure as { fieldId: string }).fieldId))) {
          throw new BadRequestException(
            'Top-level value measures cannot be combined with subtable columns in one chart');
        }
        const seen = new Set<string>();
        for (const key of input.groupBy) {
          const field = definitions.get(key.fieldId);
          if (!field || !(fieldContract[field.type].filter || field.type === 'calculation')) {
            throw new BadRequestException('Unsupported chart group field');
          }
          if (key.bucket && field.type !== 'date' && field.type !== 'datetime') {
            throw new BadRequestException('Date buckets apply only to date/datetime fields');
          }
          const signature = key.fieldId + ':' + (key.bucket ?? '');
          if (seen.has(signature)) throw new BadRequestException('Duplicate chart group dimension');
          seen.add(signature);
        }
        for (const measure of input.measures) {
          if (measure.kind === 'count') continue;
          const field = definitions.get(measure.fieldId);
          if (!field) throw new BadRequestException('Unknown chart measure field');
          const ok = measure.kind === 'sum' || measure.kind === 'avg'
            ? fieldContract[field.type].aggregate
            : ['number', 'calculation', 'date', 'datetime'].includes(field.type);
          if (!ok) throw new BadRequestException('Unsupported chart measure for that field type');
        }
        if (input.type === 'crosstab') {
          if (input.groupBy.length < 2) {
            throw new BadRequestException('Crosstab requires a large and a medium grouping item');
          }
          if (input.measures.some(({ kind }) => kind === 'min' || kind === 'max')) {
            throw new BadRequestException('Crosstab does not support min/max measures');
          }
        }
        if (input.type === 'pie' && input.groupBy.length < 1) {
          throw new BadRequestException('Pie charts require a grouping field');
        }
        if (input.style && !['bar', 'column', 'area', 'surface'].includes(input.type)) {
          throw new BadRequestException('Chart styles apply to bar/column/area/surface charts');
        }
        if (input.viewId) {
          const views = await this.getViews(tx, context, appId, current);
          if (!views.views.some(({ id }) => id === input.viewId)) {
            throw new BadRequestException('Unknown chart view');
          }
        }
        const conditions = [];
        for (const condition of input.conditions ?? []) {
          const field = definitions.get(condition.fieldId);
          if (!field || !fieldContract[field.type].filter) {
            throw new BadRequestException('Unsupported chart condition');
          }
          if ('value' in condition) {
            const value = normalizeValue(field.type, condition.value, field.options);
            if (value === undefined) throw new BadRequestException('Invalid chart condition value');
            if (field.type === 'organization' || field.type === 'group') {
              await this.authorization.validateDirectorySubject(tx, context, { kind: field.type, id: value });
            }
            conditions.push({ ...condition, value });
          } else conditions.push(condition);
        }
        const saved: ChartDefinition = {
          ...input, conditions, id: change.id ?? randomUUID(),
          createdBy: chart?.createdBy ?? context.userId,
        };
        if (chart) Object.assign(chart, saved);
        else configuration.charts.push(saved);
      } else {
        configuration.charts = configuration.charts.filter(({ id }) => id !== change.id);
      }
      const version = await this.beginDraft(tx, context, app);
      const draftRow = await this.lockDraftRow(tx, context, appId, version);
      await tx.update(appVersions).set({ chartConfiguration: configuration }).where(this.versionScope(context, appId, version));
      await this.recordComponentEdit(tx, context, app, version, 'chartConfiguration',
        draftRow.chartConfiguration, configuration);
      return { version, ...configuration };
    });
  }

  async editAcl(context: TenantContext, appId: string, input?: z.infer<typeof aclInput>) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.managedApp(tx, context, appId);
      const current = app.draftSchemaVersion ?? app.publishedSchemaVersion;
      if (!input) return this.authorization.configuration(tx, context, appId, current);
      const fields = await this.getFields(tx, context, appId, current);
      const definitions = new Map(fields.map((field) => [field.fieldId, field]));
      for (const { subject } of [...input.app, ...input.field, ...input.record]) {
        if (subject.kind === 'user' || subject.kind === 'group' || subject.kind === 'organization') {
          await this.authorization.validateDirectorySubject(tx, context, subject);
        } else if (subject.kind === 'user-field' || subject.kind === 'group-field' || subject.kind === 'organization-field') {
          if (definitions.get(subject.id)?.type !== subject.kind.replace('-field', '')) {
            throw new BadRequestException('Invalid record subject field');
          }
        } else if (subject.kind === 'creator' || subject.kind === 'everyone') {
          continue;
        } else {
          throw new BadRequestException('Invalid record subject field');
        }
      }
      if (input.field.some(({ fieldId }) => !definitions.has(fieldId))) throw new BadRequestException('Unknown permission field');
      for (const rule of input.record) for (const condition of rule.conditions) {
        const field = definitions.get(condition.fieldId);
        if ('value' in condition && (field?.type === 'organization' || field?.type === 'group')) {
          const value = normalizeValue(field.type, condition.value, field.options);
          if (value === undefined) throw new BadRequestException('Invalid permission condition value');
          await this.authorization.validateDirectorySubject(tx, context, { kind: field.type, id: value });
        }
      }
      const aclConfiguration: AclConfiguration = {
        app: input.app.map((rule) => ({ ...rule, id: randomUUID() })),
        field: input.field.map((rule) => ({ ...rule, id: randomUUID() })),
        record: input.record.map((rule) => ({
          ...rule, id: randomUUID(), conditions: rule.conditions.map((condition) => {
            const field = definitions.get(condition.fieldId);
            if (!field || !fieldContract[field.type].filter ||
              (condition.operator === 'current-user' && field.type !== 'user') ||
              (condition.operator === 'current-user-group' && field.type !== 'group')) {
              throw new BadRequestException('Unsupported permission condition');
            }
            if ('value' in condition) {
              const value = normalizeValue(field.type, condition.value, field.options);
              if (value === undefined) throw new BadRequestException('Invalid permission condition value');
              return { ...condition, value };
            }
            return condition;
          }),
        })),
      };
      const version = await this.beginDraft(tx, context, app);
      const draftRow = await this.lockDraftRow(tx, context, appId, version);
      await tx.update(appVersions).set({ aclConfiguration }).where(this.versionScope(context, appId, version));
      await this.recordComponentEdit(tx, context, app, version, 'aclConfiguration',
        draftRow.aclConfiguration, aclConfiguration);
      return aclConfiguration;
    });
  }

  /**
   * Track C (A2): permission comparison. The published side reuses the
   * existing preview engine verbatim; the draft side evaluates the same
   * identity x record against the draft ACL through previewVersion.
   * Indeterminate items are surfaced as their own state, never as allowed.
   */
  async comparePermissions(context: TenantContext, appId: string, target: string,
    selection: { recordId?: string }) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.managedApp(tx, context, appId);
      const publishedFields = await this.getFields(tx, context, appId, app.publishedSchemaVersion);
      const draftVersion = app.draftSchemaVersion ?? app.publishedSchemaVersion;
      const draftFields = draftVersion === app.publishedSchemaVersion ? publishedFields
        : await this.getFields(tx, context, appId, draftVersion);
      // R2 TRACK-B (B-M03): both sides run through engines with the same
      // semantics (published = preview, draft = previewVersion, which now
      // mirrors the space boundary, guest handling and workflow-repair
      // rule). A target whose membership is missing or disabled cannot be
      // evaluated at all: every cell is indeterminate, never a fabricated
      // allowed/denied.
      const [member] = await tx.select({ disabledAt: tenantMembers.disabledAt }).from(tenantMembers)
        .where(and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, target)));
      const memberInvalid = !member || member.disabledAt !== null;
      const synthetic = (reason: string) => ({
        app: Object.fromEntries(appActions.map((action) => [action, { allowed: false, matched: [] as string[] }])),
        record: Object.fromEntries(recordActions.map((action) => [action, { allowed: false, matched: [] as string[] }])),
        fields: {},
        indeterminate: [...appActions.map((action) => ({ scope: 'app', action, object: target, reason, nextStep: 'choose-an-active-member' })),
          ...recordActions.map((action) => ({ scope: 'record', action, object: target, reason, nextStep: 'choose-an-active-member' }))],
      });
      const published = memberInvalid ? synthetic('member-inactive-or-missing')
        : await this.authorization.preview(tx, context, appId, target,
          { recordId: selection.recordId }, publishedFields);
      const draft = memberInvalid ? synthetic('member-inactive-or-missing')
        : await this.authorization.previewVersion(tx, context, appId, target,
          { recordId: selection.recordId }, draftFields, draftVersion);
      // Without a selected record — or with an id that is not a record of
      // this app — record-level cells are indeterminate on BOTH sides; the
      // engines' default "denied" must not be presented as a fact.
      let recordProblem: { reason: string; nextStep: string } | undefined;
      if (!selection.recordId) recordProblem = { reason: 'no-record-selected', nextStep: 'select-a-record' };
      else {
        const [exists] = await tx.select({ id: records.id }).from(records).where(and(
          eq(records.tenantId, context.tenantId), eq(records.appId, appId),
          eq(records.id, selection.recordId), isNull(records.deletedAt)));
        if (!exists) recordProblem = { reason: 'record-not-found', nextStep: 'select-a-record' };
      }
      const publishedIndeterminate = [...((published as typeof draft).indeterminate ?? [])];
      const draftIndeterminate = [...(draft.indeterminate ?? [])];
      if (recordProblem) {
        for (const action of recordActions) {
          publishedIndeterminate.push({ scope: 'record', action, object: selection.recordId ?? 'record', ...recordProblem });
          draftIndeterminate.push({ scope: 'record', action, object: selection.recordId ?? 'record', ...recordProblem });
        }
      }
      const state = (side: typeof published | typeof draft, indeterminate: typeof draftIndeterminate,
        scope: 'app' | 'record', action: string) => {
        if (scope === 'record' && recordProblem) return 'indeterminate' as const;
        const ind = indeterminate.some((item) => item.scope === scope && item.action === action);
        if (ind) return 'indeterminate' as const;
        return side[scope][action as keyof typeof side[typeof scope]].allowed ? 'allowed' as const : 'denied' as const;
      };
      const rows = [
        ...(['view', 'create', 'edit', 'delete'] as const).map((action) => ({
          key: `app.${action}`, scope: 'app' as const, action,
          published: state(published, publishedIndeterminate, 'app', action), draft: state(draft, draftIndeterminate, 'app', action),
          matchedPublished: published.app[action].matched, matchedDraft: draft.app[action].matched,
        })),
        ...(['view', 'edit', 'delete'] as const).map((action) => ({
          key: `record.${action}`, scope: 'record' as const, action,
          published: state(published, publishedIndeterminate, 'record', action), draft: state(draft, draftIndeterminate, 'record', action),
          matchedPublished: published.record[action].matched, matchedDraft: draft.record[action].matched,
        })),
      ].map((row) => ({ ...row, changed: row.published !== row.draft }));
      // The raw engine payloads (full field decision maps) are NOT part of
      // the comparison contract: callers receive rows, the summary and the
      // indeterminate items only, so nothing beyond the comparison's own
      // authorization boundary leaks through this surface.
      return {
        targetUserId: target, recordId: selection.recordId ?? null,
        publishedVersion: app.publishedSchemaVersion, draftVersion,
        rows,
        indeterminate: { published: publishedIndeterminate, draft: draftIndeterminate },
        summary: {
          canViewRecord: { published: state(published, publishedIndeterminate, 'record', 'view'), draft: state(draft, draftIndeterminate, 'record', 'view') },
          canCreate: { published: state(published, publishedIndeterminate, 'app', 'create'), draft: state(draft, draftIndeterminate, 'app', 'create') },
          changedForTarget: rows.some(({ changed }) => changed),
        },
      };
    });
  }

  /** R2 TRACK-B (B-M03): post-publish recheck. Success requires proof, not
   * hope: the caller must name the comparison they made (target, record,
   * draft version), that draft must BE the current published version, and
   * a fresh comparison of the same target x record must show the published
   * side equal to what the draft side promised, with at least one
   * determinate comparable row. Anything else is a failed recheck. */
  async recheckPermissions(context: TenantContext, appId: string, target: string,
    claim: { recordId?: string; draftVersion?: number }) {
    if (!claim.recordId) return { ok: false, reason: 'no-record-selected' as const };
    const readApp = () => withTenantTransaction(context, async (tx) => this.managedApp(tx, context, appId));
    const before = await readApp();
    if (claim.draftVersion === undefined || claim.draftVersion !== before.publishedSchemaVersion) {
      return { ok: false, reason: 'draft-not-published' as const, publishedVersion: before.publishedSchemaVersion };
    }
    const fresh = await this.comparePermissions(context, appId, target, { recordId: claim.recordId });
    const after = await readApp();
    if (after.publishedSchemaVersion !== before.publishedSchemaVersion || fresh.publishedVersion !== before.publishedSchemaVersion) {
      return { ok: false, reason: 'published-differs-from-compared-draft' as const, compare: fresh };
    }
    const comparable = fresh.rows.filter((row) => row.published !== 'indeterminate' && row.draft !== 'indeterminate');
    if (!comparable.length) return { ok: false, reason: 'no-comparable-items' as const, compare: fresh };
    const mismatch = comparable.some((row) => row.published !== row.draft);
    return mismatch
      ? { ok: false, reason: 'published-differs-from-compared-draft' as const, compare: fresh }
      : { ok: true, reason: 'published-matches-compared-draft' as const, publishedVersion: before.publishedSchemaVersion, compare: fresh };
  }

  /** Track C (A3): publish impact statement, computed from draft vs published. */
  async publishImpact(context: TenantContext, appId: string, shareWithColleagues = false) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.managedApp(tx, context, appId);
      return this.computeImpact(tx, context, app, { shareWithColleagues });
    });
  }

  /** R2-A (A-M05): persist a colleague-sharing intent onto the OPEN draft's
   * ACL (used by the designer entry when the audience was chosen but no
   * sample-data publish follows). The intent becomes part of the draft and
   * is published — or discarded — with it; it is never silently dropped. */
  async shareDraftWithColleagues(context: TenantContext, appId: string, transaction?: TenantTransaction) {
    return this.inTransaction(context, transaction, async (tx) => {
      const app = await this.managedApp(tx, context, appId);
      const version = await this.beginDraft(tx, context, app);
      const snapshot = await this.getVersion(tx, context, appId, version);
      const acl = aclWithColleagueShare(snapshot.aclConfiguration);
      await tx.update(appVersions).set({ aclConfiguration: acl }).where(this.versionScope(context, appId, version));
      // Cross-batch adaptation: like every other draft component write,
      // the sharing intent must be recorded in the draft's edit chain --
      // an unrecorded write fails the publish-time snapshot completeness
      // check (final value matches neither last recorded edit nor the
      // birth manifest baseline).
      await this.recordComponentEdit(tx, context, app, version, 'aclConfiguration', snapshot.aclConfiguration, acl);
      return acl;
    });
  }

  async computeImpact(tx: TenantTransaction, context: TenantContext, app: typeof apps.$inferSelect,
    opts: { shareWithColleagues?: boolean } = {}) {
    const appId = app.id;
    const baseVersion = app.publishedSchemaVersion;
    const [{ count: totalRecords }] = await tx.select({ count: sql<string>`count(*)::text` }).from(records)
      .where(and(eq(records.tenantId, context.tenantId), eq(records.appId, appId), isNull(records.deletedAt)));
    const recordsTotal = Number(totalRecords);
    const empty = {
      baseVersion, draftVersion: null as number | null, impactDigest: null as string | null,
      hasDraft: false, changes: [] as unknown[], permissionChanged: false,
      affected: { recordsTotal, removedOptionUsage: [] as unknown[], removedFieldValues: [] as unknown[],
        referencedOnly: [] as unknown[], losingAccessCount: 0, losingAccessUserIds: [] as string[], dataMigration: false },
      unchanged: ['existing-records'], unknowns: [] as unknown[], hasBlockingUnknowns: false, noImpact: true,
    };
    if (app.draftSchemaVersion === null) {
      const published = await this.getVersion(tx, context, appId, baseVersion);
      return { ...empty, audience: await this.audienceSummary(tx, context, app, published.aclConfiguration) };
    }
    const draftVersion = app.draftSchemaVersion;
    const pubFields = await this.getFields(tx, context, appId, baseVersion);
    const draftFields = await this.getFields(tx, context, appId, draftVersion);
    const pubSnap = await this.getVersion(tx, context, appId, baseVersion);
    const draftSnap = await this.getVersion(tx, context, appId, draftVersion);
    // R2 TRACK-B (B-M01): a pending colleagues-sharing grant is part of the
    // snapshot the user confirms, so impact and digest are computed against
    // the ACL as it will be published, not the pre-share draft ACL.
    const effectiveAcl = opts.shareWithColleagues
      ? aclWithColleagueShare(draftSnap.aclConfiguration) : draftSnap.aclConfiguration;
    const impactDigest = draftContentDigest({
      baseVersion, draftVersion, fields: draftFields, snapshot: draftSnap,
      acl: effectiveAcl, shareWithColleagues: Boolean(opts.shareWithColleagues),
    });
    const pubMap = new Map(pubFields.map((field) => [field.fieldId, field]));
    const draftMap = new Map(draftFields.map((field) => [field.fieldId, field]));
    const formulaRefs = formulaReferences(draftFields);
    const referencedBy = (fieldId: string) => {
      const users: string[] = [];
      for (const [owner, refs] of formulaRefs) if (refs.includes(fieldId) && owner !== fieldId) users.push(owner);
      for (const field of draftFields) {
        if (field.lookup?.copies?.some(({ sourceFieldId, targetFieldId }) => sourceFieldId === fieldId || targetFieldId === fieldId)) users.push(field.fieldId);
        if (field.related?.displayFieldIds?.includes(fieldId)) users.push(field.fieldId);
      }
      return [...new Set(users)];
    };
    // R2 TRACK-B (B-M02): dependencies are named by their real business
    // objects (view names, permission-rule descriptors), never placeholders.
    const viewNamesFor = (fieldId: string) => (draftSnap.viewConfiguration.views ?? [])
      .filter((view) => JSON.stringify(view).includes(fieldId)).map((view) => view.name);
    const aclRuleNamesFor = (fieldId: string) => {
      const names: string[] = [];
      for (const rule of draftSnap.aclConfiguration.record) {
        const subject = rule.subject as { kind: string; id?: string };
        if (subject.id === fieldId || rule.conditions.some((condition) => condition.fieldId === fieldId)) {
          names.push(`record permission rule (${rule.action} / ${subject.kind})`);
        }
      }
      for (const rule of draftSnap.aclConfiguration.field) {
        if (rule.fieldId === fieldId) names.push(`field permission rule (${rule.action})`);
      }
      return names;
    };
    const dependencyNames = (fieldId: string) => [...new Set([
      ...referencedBy(fieldId).map((id) => draftMap.get(id)?.name ?? pubMap.get(id)?.name ?? id),
      ...viewNamesFor(fieldId).map((name) => `view "${name}"`),
      ...aclRuleNamesFor(fieldId),
    ])];
    const inViews = (fieldId: string) => JSON.stringify(draftSnap.viewConfiguration).includes(fieldId);
    const inAclConditions = (fieldId: string) => JSON.stringify(draftSnap.aclConfiguration).includes(fieldId);
    const changes: Record<string, unknown>[] = [];
    const referencedOnly: Record<string, unknown>[] = [];
    const removedOptionUsage: Record<string, unknown>[] = [];
    const removedFieldValues: Record<string, unknown>[] = [];
    const unknowns: Record<string, unknown>[] = [];
    const countWhere = async (clause: ReturnType<typeof sql>) => {
      const [{ count }] = await tx.select({ count: sql<string>`count(*)::text` }).from(records).where(and(
        eq(records.tenantId, context.tenantId), eq(records.appId, appId), isNull(records.deletedAt), clause));
      return Number(count);
    };
    for (const field of pubFields) {
      const next = draftMap.get(field.fieldId);
      if (!next) {
        changes.push({ kind: 'field-removed', fieldId: field.fieldId, name: field.name });
        const withValue = await countWhere(sql`(${records.data} ->> ${field.fieldId}::text) IS NOT NULL AND (${records.data} ->> ${field.fieldId}::text) <> ''`);
        if (withValue) removedFieldValues.push({ fieldId: field.fieldId, name: field.name, recordCount: withValue });
        const deps = dependencyNames(field.fieldId);
        if (deps.length) referencedOnly.push({ fieldId: field.fieldId, name: field.name,
          referencedBy: deps, note: 'referenced-not-modified' });
        continue;
      }
      const changesBeforeField = changes.length;
      const removedOptions = field.options.filter((option) => !next.options.some((candidate) => candidate.value === option.value));
      for (const option of removedOptions) {
        changes.push({ kind: 'option-removed', fieldId: field.fieldId, name: field.name, optionValue: option.value, optionLabel: option.label });
        // R2 TRACK-B (B-M02): multi-select values are stored as JSON arrays,
        // so usage is a containment test, not string equality.
        const used = multiOptionFieldTypes.has(field.type)
          ? await countWhere(sql`(CASE WHEN (${records.data} ->> ${field.fieldId}::text) LIKE '[%' THEN (${records.data} ->> ${field.fieldId}::text)::jsonb @> ${JSON.stringify([option.value])}::jsonb ELSE false END) OR (${records.data} ->> ${field.fieldId}::text) = ${option.value}`)
          : await countWhere(sql`(${records.data} ->> ${field.fieldId}::text) = ${option.value}`);
        if (used) removedOptionUsage.push({ fieldId: field.fieldId, name: field.name, optionValue: option.value, optionLabel: option.label, recordCount: used });
      }
      const addedOptions = next.options.filter((option) => !field.options.some((candidate) => candidate.value === option.value));
      for (const option of addedOptions) changes.push({ kind: 'option-added', fieldId: field.fieldId, name: field.name, optionValue: option.value, optionLabel: option.label });
      // Option availability and label edits are real changes too: a
      // deactivated option stops new selections (existing values stay),
      // and a relabelled option changes what users see and search for.
      for (const option of field.options) {
        const candidate = next.options.find((entry) => entry.value === option.value);
        if (!candidate) continue;
        if (Boolean(option.disabled) !== Boolean(candidate.disabled)) {
          changes.push({ kind: candidate.disabled ? 'option-disabled' : 'option-enabled',
            fieldId: field.fieldId, name: field.name, optionValue: option.value, optionLabel: option.label });
        } else if (option.label !== candidate.label) {
          changes.push({ kind: 'option-renamed', fieldId: field.fieldId, name: field.name,
            optionValue: option.value, optionLabel: candidate.label, previousLabel: option.label });
        }
      }
      if (field.name !== next.name) {
        const refs = referencedBy(field.fieldId);
        const labelOnly = !refs.length && !inViews(field.fieldId) && !inAclConditions(field.fieldId)
          && field.type === next.type && JSON.stringify(field.options) === JSON.stringify(next.options);
        changes.push({ kind: 'field-renamed', fieldId: field.fieldId, name: next.name, previousName: field.name, labelOnly });
        if (inViews(field.fieldId)) unknowns.push({ id: `view-reference:${field.fieldId}`, level: 'low', category: 'other',
          object: field.fieldId, message: `Field ${next.name} is referenced by a view; the view display after the rename could not be fully verified` });
      }
      if (field.required !== next.required) changes.push({ kind: 'required-changed', fieldId: field.fieldId, name: next.name, required: next.required });
      if (field.type !== next.type) changes.push({ kind: 'type-changed', fieldId: field.fieldId, name: next.name, fromType: field.type, toType: next.type });
      // R2 TRACK-B (B-M02): formula, Lookup, related, table and attribute
      // changes alter business behaviour and must be itemised, not silent.
      if (JSON.stringify(field.formula) !== JSON.stringify(next.formula)) {
        changes.push({ kind: 'formula-changed', fieldId: field.fieldId, name: next.name });
      }
      if (JSON.stringify(field.lookup) !== JSON.stringify(next.lookup)) {
        changes.push({ kind: 'lookup-changed', fieldId: field.fieldId, name: next.name });
      }
      if (JSON.stringify(field.related) !== JSON.stringify(next.related)) {
        changes.push({ kind: 'related-changed', fieldId: field.fieldId, name: next.name });
      }
      if (JSON.stringify(field.table) !== JSON.stringify(next.table)) {
        changes.push({ kind: 'table-changed', fieldId: field.fieldId, name: next.name });
      }
      if (JSON.stringify(field.attributes ?? null) !== JSON.stringify(next.attributes ?? null)) {
        changes.push({ kind: 'attributes-changed', fieldId: field.fieldId, name: next.name });
      }
      if (field.uniqueValue !== next.uniqueValue) {
        changes.push({ kind: 'unique-changed', fieldId: field.fieldId, name: next.name, uniqueValue: next.uniqueValue });
      }
      // Catch-all: a field whose definition differs in a way none of the
      // specific classifiers above names is still a classified change
      // (its full definition is in the compared snapshots), never silence
      // that would trip the unanalyzed-change fallback.
      if (changes.length === changesBeforeField && JSON.stringify(field) !== JSON.stringify(next)) {
        changes.push({ kind: 'field-updated', fieldId: field.fieldId, name: next.name });
      }
    }
    for (const field of draftFields) if (!pubMap.has(field.fieldId)) changes.push({ kind: 'field-added', fieldId: field.fieldId, name: field.name });
    const permissionChanged = JSON.stringify(pubSnap.aclConfiguration) !== JSON.stringify(effectiveAcl);
    if (permissionChanged) changes.push({ kind: 'acl-changed' });
    if (opts.shareWithColleagues) changes.push({ kind: 'share-colleagues' });
    if (JSON.stringify(pubSnap.formLayout) !== JSON.stringify(draftSnap.formLayout)) changes.push({ kind: 'layout-changed', labelOnly: true });
    // R2 TRACK-B (B-M02): every remaining configuration layer is compared
    // explicitly; a layer that changed is a change, never silence.
    if (JSON.stringify(pubSnap.viewConfiguration) !== JSON.stringify(draftSnap.viewConfiguration)) changes.push({ kind: 'views-changed' });
    if (JSON.stringify(pubSnap.notificationRules) !== JSON.stringify(draftSnap.notificationRules)) changes.push({ kind: 'notifications-changed' });
    if (JSON.stringify(pubSnap.actions) !== JSON.stringify(draftSnap.actions)) changes.push({ kind: 'actions-changed' });
    if (JSON.stringify(pubSnap.categoryConfiguration) !== JSON.stringify(draftSnap.categoryConfiguration)) changes.push({ kind: 'categories-changed' });
    if (JSON.stringify(pubSnap.chartConfiguration) !== JSON.stringify(draftSnap.chartConfiguration)) changes.push({ kind: 'charts-changed' });
    // Automation drafts live outside the app version snapshot: when a draft
    // automation version references a field this publish removes or
    // retypes, its behaviour after publish cannot be verified from here.
    const changedFieldIds = new Set<string>([
      ...pubFields.filter((field) => !draftMap.has(field.fieldId)).map(({ fieldId }) => fieldId),
      ...pubFields.filter((field) => {
        const next = draftMap.get(field.fieldId);
        return next && (next.type !== field.type || JSON.stringify(next.lookup) !== JSON.stringify(field.lookup));
      }).map(({ fieldId }) => fieldId),
    ]);
    const draftAutomation = await tx.select({
      ruleId: automationRuleVersions.ruleId, name: automationRules.name,
      actions: automationRuleVersions.actions, conditions: automationRuleVersions.conditions,
    }).from(automationRuleVersions).innerJoin(automationRules, and(
      eq(automationRules.tenantId, automationRuleVersions.tenantId),
      eq(automationRules.appId, automationRuleVersions.appId),
      eq(automationRules.id, automationRuleVersions.ruleId),
    )).where(and(
      eq(automationRuleVersions.tenantId, context.tenantId), eq(automationRuleVersions.appId, appId),
      eq(automationRuleVersions.status, 'draft'),
    ));
    for (const rule of draftAutomation) {
      const referenced = [...changedFieldIds].filter((fieldId) =>
        JSON.stringify(rule.actions).includes(fieldId) || JSON.stringify(rule.conditions).includes(fieldId));
      if (referenced.length) {
        unknowns.push({ id: `automation-reference:${rule.ruleId}`, level: 'blocking', category: 'automation',
          object: rule.ruleId, message: `Draft automation "${rule.name}" references a field changed by this publish (${referenced.join(', ')}); its behaviour after publish cannot be verified` });
      }
    }
    // Access unknowns: draft record rules keyed on a record field whose value
    // is empty on some records cannot be fully determined -> blocking.
    const draftTypes = new Map(draftFields.map((field) => [field.fieldId, field]));
    for (const rule of draftSnap.aclConfiguration.record) {
      const subject = rule.subject as { kind: string; id?: string };
      if (['user-field', 'organization-field', 'group-field'].includes(subject.kind) && subject.id) {
        if (!draftTypes.has(subject.id)) {
          unknowns.push({ id: `access-indeterminate:${subject.id}`, level: 'blocking', category: 'access',
            object: subject.id, message: 'A record permission rule references a field that no longer exists; who can access the records cannot be verified' });
        } else {
          const emptyCount = await countWhere(sql`COALESCE((${records.data} ->> ${subject.id}::text), '') = ''`);
          if (emptyCount) unknowns.push({ id: `access-indeterminate:${subject.id}`, level: 'blocking', category: 'access',
            object: subject.id, message: `${emptyCount} records have no value in the field that decides who can access them; access for those records cannot be verified` });
        }
      }
    }
    // Cross-app unknowns (B-M02): another app referencing a removed,
    // retyped, re-keyed or remapped field of this app cannot be verified
    // for write-back behaviour from here — not only for deletions.
    const removedIds = pubFields.filter((field) => !draftMap.has(field.fieldId)).map(({ fieldId }) => fieldId);
    if (changedFieldIds.size) {
      const inbound = await inboundReferences(tx, context, this, this.authorization, appId, pubFields, draftFields);
      for (const problem of inbound as { fieldId?: string; dependentAppId?: string; dependentFieldId?: string; reason?: string }[]) {
        if (problem.fieldId && changedFieldIds.has(problem.fieldId)) {
          unknowns.push({ id: `cross-app:${problem.fieldId}:${problem.dependentAppId ?? 'unknown'}`, level: 'blocking', category: 'cross-app',
            object: problem.fieldId, dependentAppId: problem.dependentAppId, dependentFieldId: problem.dependentFieldId,
            message: `Another application references the changed field ${pubMap.get(problem.fieldId)?.name ?? problem.fieldId} (${problem.reason ?? 'inbound reference'}); whether it would write back incorrectly cannot be verified from this application` });
        } else if (!problem.fieldId) {
          unknowns.push({ id: 'cross-app:unverifiable', level: 'blocking', category: 'cross-app',
            object: appId, message: 'An incoming cross-application reference requires review by an authorized application administrator and cannot be verified from this application' });
        }
      }
    }
    // Losing access: per-member visible-record counts, published vs draft ACL.
    let losingAccessUserIds: string[] = [];
    if (permissionChanged) {
      const members = await tx.select({ userId: tenantMembers.userId, isAdmin: tenantMembers.isAdmin }).from(tenantMembers)
        .where(and(eq(tenantMembers.tenantId, context.tenantId), isNull(tenantMembers.disabledAt)));
      const visibleCount = async (targetId: string, version: number, fields: typeof pubFields, acl: typeof pubSnap.aclConfiguration) => {
        const principal = await this.authorization.principal(tx, { tenantId: context.tenantId, userId: targetId });
        const access = { principal, acl, types: new Map(fields.map((field) => [field.fieldId, field.type])), formulaRefs: formulaReferences(fields) };
        const scope = this.authorization.recordScope(access, 'view');
        const [{ count }] = await tx.select({ count: sql<string>`count(*)::text` }).from(records).where(and(
          eq(records.tenantId, context.tenantId), eq(records.appId, appId), isNull(records.deletedAt), scope));
        return Number(count);
      };
      for (const member of members) {
        if (member.isAdmin) continue;
        const before = await visibleCount(member.userId, baseVersion, pubFields, pubSnap.aclConfiguration);
        const after = await visibleCount(member.userId, draftVersion, draftFields, effectiveAcl);
        if (after < before) { losingAccessUserIds.push(member.userId); continue; }
        // R2 TRACK-B (B-M02): record counts alone miss losses at the app
        // gate, in field permissions and through the space boundary; the
        // version preview (same engine as the permission comparison)
        // decides those for both versions.
        try {
          const beforePreview = await this.authorization.previewVersion(tx, context, appId, member.userId, {}, pubFields, baseVersion);
          const afterPreview = await this.authorization.previewVersion(tx, context, appId, member.userId, {}, draftFields, draftVersion);
          const appLost = beforePreview.app.view.allowed && !afterPreview.app.view.allowed;
          const fieldLost = Object.keys(beforePreview.fields).some((fieldId) =>
            beforePreview.fields[fieldId]?.view?.allowed && !afterPreview.fields[fieldId]?.view?.allowed);
          if (appLost || fieldLost) losingAccessUserIds.push(member.userId);
        } catch { /* member vanished mid-check: the record count already ran */ }
      }
    }
    // R2 TRACK-B (B-M02): existing records are only "unchanged" when this
    // publish cannot migrate, clear or reinterpret their values.
    const dataMigration = removedFieldValues.length > 0 || removedOptionUsage.length > 0
      || changes.some((change) => ['type-changed', 'formula-changed', 'lookup-changed'].includes(change.kind as string));
    const unchanged: string[] = [];
    if (!dataMigration) unchanged.push('existing-records');
    if (JSON.stringify(pubSnap.chartConfiguration) === JSON.stringify(draftSnap.chartConfiguration)) unchanged.push('charts');
    if (JSON.stringify(pubSnap.categoryConfiguration) === JSON.stringify(draftSnap.categoryConfiguration)) unchanged.push('categories');
    // Honest three-state rule: if the snapshots differ but no change was
    // itemised above, the analyser missed a category — that is a blocking
    // unknown, never a silent "no impact".
    const snapshotDiffers = draftContentDigest({
      baseVersion, draftVersion: baseVersion, fields: pubFields, snapshot: pubSnap,
      acl: pubSnap.aclConfiguration, shareWithColleagues: false,
    }) !== draftContentDigest({
      baseVersion, draftVersion: baseVersion, fields: draftFields, snapshot: draftSnap,
      acl: effectiveAcl, shareWithColleagues: false,
    });
    if (snapshotDiffers && !changes.length && !unknowns.length) {
      unknowns.push({ id: 'unanalyzed-change', level: 'blocking', category: 'other',
        object: appId, message: 'The draft differs from the published version but the difference could not be classified; impact cannot be verified' });
    }
    const hasBlockingUnknowns = unknowns.some(({ level }) => level === 'blocking');
    const noImpact = changes.length > 0 && changes.every((change) => change.labelOnly === true)
      && !removedOptionUsage.length && !removedFieldValues.length && !unknowns.length && !permissionChanged;
    return {
      baseVersion, draftVersion, impactDigest, hasDraft: true, changes, permissionChanged,
      affected: { recordsTotal, removedOptionUsage, removedFieldValues, referencedOnly,
        losingAccessCount: losingAccessUserIds.length, losingAccessUserIds, dataMigration },
      unchanged, unknowns, hasBlockingUnknowns, noImpact,
      audience: await this.audienceSummary(tx, context, app, effectiveAcl),
    };
  }

  /** CORE-B1 (contract 4.5/4.7): the audience a publish will actually
   * produce, computed server-side from the effective ACL plus the space
   * boundary. A members-only space caps the reachable audience no matter
   * what the ACL grants, so clients never guess the range from rules
   * alone. "everyone" follows the authorization layer's own meaning: a
   * formal tenant member (guests, disabled accounts and other tenants
   * never match). */
  private async audienceSummary(tx: TenantTransaction, context: TenantContext,
    app: { spaceId?: string | null }, acl: AclConfiguration) {
    const has = (layer: 'app' | 'record', action: string) => acl[layer].some((rule) =>
      rule.action === action && rule.subject.kind === 'everyone');
    let spaceRestricted = false;
    let spaceName: string | null = null;
    if (app.spaceId) {
      const [space] = await tx.select({ visibility: spaces.visibility, name: spaces.name }).from(spaces)
        .where(and(eq(spaces.tenantId, context.tenantId), eq(spaces.id, app.spaceId)));
      if (space) {
        spaceRestricted = space.visibility !== 'public';
        spaceName = space.name;
      }
    }
    return {
      viewEveryone: has('app', 'view'), createEveryone: has('app', 'create'),
      recordViewEveryone: has('record', 'view'), spaceRestricted, spaceName,
    };
  }

  /** Track C: named dependencies for a field/option at delete initiation time. */
  async draftDependencies(context: TenantContext, appId: string, input: { fieldId: string; optionValue?: string }) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.managedApp(tx, context, appId);
      const version = app.draftSchemaVersion ?? app.publishedSchemaVersion;
      const fields = await this.getFields(tx, context, appId, version);
      const snapshot = await this.getVersion(tx, context, appId, version);
      const field = fields.find(({ fieldId }) => fieldId === input.fieldId);
      if (!field) throw new NotFoundException();
      const affected: Record<string, unknown>[] = [];
      const formulaRefs = formulaReferences(fields);
      for (const [owner, refs] of formulaRefs) if (refs.includes(input.fieldId) && owner !== input.fieldId) {
        affected.push({ kind: 'formula', name: fields.find(({ fieldId }) => fieldId === owner)?.name ?? owner, fieldId: owner });
      }
      for (const other of fields) {
        if (other.lookup?.copies?.some(({ sourceFieldId, targetFieldId }) => sourceFieldId === input.fieldId || targetFieldId === input.fieldId)) {
          affected.push({ kind: 'lookup', name: other.name, fieldId: other.fieldId });
        }
        if (other.related?.displayFieldIds?.includes(input.fieldId)) affected.push({ kind: 'related', name: other.name, fieldId: other.fieldId });
      }
      // R2 TRACK-B (B-M02): name the real business objects — the views and
      // permission rules that actually reference the field, automation
      // rules that use it, and cross-application dependents.
      for (const view of snapshot.viewConfiguration.views ?? []) {
        if (JSON.stringify(view).includes(input.fieldId)) affected.push({ kind: 'view', name: view.name, viewId: view.id });
      }
      for (const rule of snapshot.aclConfiguration.record) {
        const subject = rule.subject as { kind: string; id?: string };
        if (subject.id === input.fieldId || rule.conditions.some((condition) => condition.fieldId === input.fieldId)) {
          affected.push({ kind: 'permission', name: `record permission rule (${rule.action} / ${subject.kind})`, ruleId: rule.id });
        }
      }
      for (const rule of snapshot.aclConfiguration.field) {
        if (rule.fieldId === input.fieldId) affected.push({ kind: 'permission', name: `field permission rule (${rule.action})`, ruleId: rule.id });
      }
      const automationRefs = await tx.select({
        ruleId: automationRuleVersions.ruleId, name: automationRules.name,
        actions: automationRuleVersions.actions, conditions: automationRuleVersions.conditions,
        trigger: automationRuleVersions.trigger,
      }).from(automationRuleVersions).innerJoin(automationRules, and(
        eq(automationRules.tenantId, automationRuleVersions.tenantId),
        eq(automationRules.appId, automationRuleVersions.appId),
        eq(automationRules.id, automationRuleVersions.ruleId),
      )).where(and(eq(automationRuleVersions.tenantId, context.tenantId), eq(automationRuleVersions.appId, appId)));
      const latestAutomation = new Map<string, typeof automationRefs[number]>();
      for (const row of automationRefs) latestAutomation.set(row.ruleId, row);
      for (const rule of latestAutomation.values()) {
        if (JSON.stringify(rule.actions).includes(input.fieldId) || JSON.stringify(rule.conditions).includes(input.fieldId)
          || JSON.stringify(rule.trigger).includes(input.fieldId)) {
          affected.push({ kind: 'automation', name: rule.name, ruleId: rule.ruleId });
        }
      }
      const clause = input.optionValue
        ? (multiOptionFieldTypes.has(field.type)
          ? sql`(CASE WHEN (${records.data} ->> ${input.fieldId}::text) LIKE '[%' THEN (${records.data} ->> ${input.fieldId}::text)::jsonb @> ${JSON.stringify([input.optionValue])}::jsonb ELSE false END) OR (${records.data} ->> ${input.fieldId}::text) = ${input.optionValue}`
          : sql`(${records.data} ->> ${input.fieldId}::text) = ${input.optionValue}`)
        : sql`(${records.data} ->> ${input.fieldId}::text) IS NOT NULL AND (${records.data} ->> ${input.fieldId}::text) <> ''`;
      const [{ count }] = await tx.select({ count: sql<string>`count(*)::text` }).from(records).where(and(
        eq(records.tenantId, context.tenantId), eq(records.appId, appId), isNull(records.deletedAt), clause));
      return { fieldId: input.fieldId, name: field.name, optionValue: input.optionValue ?? null,
        affected, recordCount: Number(count), hasDependencies: affected.length > 0 || Number(count) > 0 };
    });
  }

  async previewPermissions(context: TenantContext, appId: string, target: string,
    selection: { recordId?: string; conditions?: z.infer<typeof conditions> }) {
    try {
      return await withTenantTransaction(context, async (tx) => {
        if (selection.conditions) await tx.execute(sql`SET LOCAL statement_timeout = '1500ms'`);
        const app = await this.managedApp(tx, context, appId);
        const fields = await this.getFields(tx, context, appId, app.publishedSchemaVersion);
        const byId = new Map(fields.map((field) => [field.fieldId, field]));
        const normalized = selection.conditions?.map((condition) => {
          const field = byId.get(condition.fieldId);
          if (!field || !fieldContract[field.type].filter ||
              (condition.operator === 'current-user' && field.type !== 'user') ||
              (condition.operator === 'current-user-group' && field.type !== 'group')) {
            throw new BadRequestException('Unsupported permission preview condition');
          }
          if (!('value' in condition)) return condition;
          const value = normalizeValue(field.type, condition.value, field.options);
          if (value === undefined) throw new BadRequestException('Invalid permission preview value');
          return { ...condition, value };
        });
        return this.authorization.preview(tx, context, appId, target, { recordId: selection.recordId, conditions: normalized }, fields);
      });
    } catch (error) {
      if (postgresErrorCode(error) === '57014') {
        throw new ServiceUnavailableException('Permission preview timed out. Narrow the conditions and retry.');
      }
      throw error;
    }
  }

  async writable(tx: TenantTransaction, context: TenantContext, appId: string, action: AppAction) {
    // Perfection B4 (C-1/P-05 ruling): the permission matrix is
    // deliberate -- an app the caller cannot see at all answers 404
    // (identical to a nonexistent app, no existence leak), while an
    // app the caller CAN see but may not write answers 403. access()
    // alone collapses both into 404, so writable() first probes view
    // access: viewable + not writable = 403.
    try {
      const authorized = await this.access(tx, context, appId, action, true);
      if (authorized.app.archivedAt) throw new ConflictException('Application is archived');
      return authorized;
    } catch (error) {
      if (error instanceof NotFoundException && action !== 'view') {
        const viewable = await this.access(tx, context, appId, 'view').catch(() => undefined);
        if (viewable) throw new ForbiddenException('无权限');
      }
      throw error;
    }
  }

}


/** TRACK-S / R2-A (A-M03): parse the x-draft-base-revision header. Absent =
 * legacy no-check compatibility; a PRESENT but invalid value is rejected
 * outright — it must never silently degrade into an unchecked blind write. */
function baseRevisionHeader(headers: Record<string, string | undefined>,
  name: 'x-draft-base-revision' | 'x-draft-layout-base-revision' = 'x-draft-base-revision'): number | undefined {
  const raw = headers[name];
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw.trim())) {
    throw new BadRequestException('Invalid ' + name + ' header');
  }
  return Number(raw.trim());
}

@ApiTags('app schema')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('apps')
export class AppSchemaController {
  constructor(private readonly schemas: AppSchemaService) {}

  @Post()
  create(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.schemas.createApp(context, parseInput(createAppInput, body));
  }

  @Get('templates')
  templates() {
    return templateCatalog;
  }

  // Guest-auth fix (2026-12-15): the sample guest browses the app list
  // through this handler; the service enforces the app ACL boundary.
  // G1-08/M1 fix (2026-12-16): the app LIST is an enumeration surface.
  // R7 SG-B reserves it to the sample guest: a real space guest gets
  // 403 here (gate1-acl M1) and reaches granted apps only through the
  // space guest surface. The single-app GET below stays the granted-app
  // read surface for both guest kinds; its boundary is the service
  // appScope/ACL predicate (a non-granted app reads as 404).
  @Get()
  @SampleGuestAccessible()
  list(@AuthenticatedTenant() context: TenantContext, @Query('bin') bin: unknown,
    @Query('groupId') groupId: unknown) {
    return this.schemas.list(context, parseInput(binQuery, bin) === 'true', {
      groupId: parseInput(identifier.optional(), groupId),
    });
  }

  @Put(':appId/favorite')
  favorite(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string) {
    return this.schemas.setFavorite(context, parseInput(identifier, id), true);
  }

  @Delete(':appId/favorite')
  unfavorite(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string) {
    return this.schemas.setFavorite(context, parseInput(identifier, id), false);
  }

  @Get(':appId/settings')
  @AllowApiToken('manage')
  settings(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string) {
    return this.schemas.settings(context, parseInput(identifier, id));
  }

  @Patch(':appId/settings')
  @AllowApiToken('manage')
  updateSettings(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string, @Body() body: unknown) {
    return this.schemas.settings(context, parseInput(identifier, id), parseInput(settingsInput, body));
  }

  @Get(':appId/referenced-by')
  @AllowApiToken('manage')
  referencedBy(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string) {
    return this.schemas.referencedBy(context, parseInput(identifier, id));
  }

  @Post(':appId/lifecycle')
  @AllowApiToken('manage')
  lifecycle(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string, @Body() body: unknown) {
    const input = parseInput(lifecycleInput, body);
    return this.schemas.changeLifecycle(context, parseInput(identifier, id), input.action, input);
  }

  @Delete(':appId')
  @AllowApiToken('manage')
  remove(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string) {
    return this.schemas.changeLifecycle(context, parseInput(identifier, id), 'delete');
  }

  @Post(':appId/copy')
  copy(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string, @Body() body: unknown) {
    return this.schemas.copy(context, parseInput(identifier, id), parseInput(appInput, body));
  }

  @Get(':appId')
  @AllowApiToken('view')
  @AllowOAuth('schema:view')
  // G1-08/M1: granted-app read surface for both guest kinds (see the
  // list handler note); non-granted apps are 404 via the service
  // predicate, so this marker does not open enumeration.
  @GuestAccessible()
  get(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string) {
    return this.schemas.getPublished(context, parseInput(identifier, id));
  }

  @Get(':appId/selector-options')
  selectorOptions(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string) {
    return this.schemas.selectorOptions(context, parseInput(identifier, id));
  }

  @Post(':appId/fields')
  @AllowApiToken('manage')
  addField(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string, @Body() body: unknown) {
    return this.schemas.addField(context, parseInput(identifier, id), parseInput(fieldInput, body));
  }

  @Get(':appId/draft')
  @AllowApiToken('manage')
  draft(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string) {
    return this.schemas.getDraft(context, parseInput(identifier, id));
  }

  @Patch(':appId/draft/fields/:fieldId')
  @AllowApiToken('manage')
  editDraft(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string,
    @Param('fieldId') fieldId: string, @Body() body: unknown, @Headers() headers: Record<string, string | undefined>) {
    const baseRevision = baseRevisionHeader(headers);
    return this.schemas.editField(context, parseInput(identifier, id), parseInput(identifier, fieldId),
      parseInput(fieldPatch, body), baseRevision);
  }

  @Delete(':appId/draft/fields/:fieldId')
  @AllowApiToken('manage')
  deleteField(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string, @Param('fieldId') fieldId: string) {
    return this.schemas.editField(context, parseInput(identifier, id), parseInput(identifier, fieldId), null);
  }

  @Put(':appId/draft/layout')
  @AllowApiToken('manage')
  layout(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string, @Body() body: unknown,
    @Headers() headers: Record<string, string | undefined>) {
    // TRACK-S: body stays the bare layout array; the base revision travels in
    // the x-draft-base-revision header so the wire format is unchanged.
    return this.schemas.saveLayout(context, parseInput(identifier, id), parseInput(formLayoutInput, body),
      undefined, baseRevisionHeader(headers));
  }

  @Post(':appId/draft/composite')
  @HttpCode(200)
  @AllowApiToken('manage')
  composite(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string, @Body() body: unknown,
    @Headers() headers: Record<string, string | undefined>) {
    // NB-G01: header revisions are parsed before the transaction opens; a
    // present-but-invalid header is a 400 with nothing written.
    const baseRevision = baseRevisionHeader(headers);
    const layoutBaseRevision = baseRevisionHeader(headers, 'x-draft-layout-base-revision');
    return this.schemas.saveDraftComposite(context, parseInput(identifier, id), parseInput(draftCompositeInput, body),
      baseRevision, layoutBaseRevision);
  }

  @Get(':appId/rollback-display/preflight')
  @AllowApiToken('manage')
  rollbackDisplayPreflight(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string) {
    return this.schemas.rollbackDisplayPreflight(context, parseInput(identifier, id));
  }

  @Post(':appId/rollback-display')
  @AllowApiToken('manage')
  rollbackDisplay(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string, @Body() body: unknown) {
    const input = body === undefined || body === null ? undefined : parseInput(rollbackDisplayInput, body);
    return this.schemas.rollbackDisplay(context, parseInput(identifier, id), input);
  }

  @Post(':appId/draft/views')
  @AllowApiToken('manage')
  createView(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string, @Body() body: unknown) {
    return this.schemas.editView(context, parseInput(identifier, id), { action: 'save', value: parseInput(viewInput, body) });
  }

  @Put(':appId/draft/views/default')
  @AllowApiToken('manage')
  defaultView(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string, @Body() body: unknown) {
    const { viewId } = parseInput(defaultViewInput, body);
    return this.schemas.editView(context, parseInput(identifier, id), { action: 'default', id: viewId });
  }

  @Put(':appId/draft/views/:viewId')
  @AllowApiToken('manage')
  updateView(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string,
    @Param('viewId') viewId: string, @Body() body: unknown) {
    return this.schemas.editView(context, parseInput(identifier, id), {
      action: 'save', id: parseInput(identifier, viewId), value: parseInput(viewInput, body),
    });
  }

  @Delete(':appId/draft/views/:viewId')
  @AllowApiToken('manage')
  deleteView(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string, @Param('viewId') viewId: string) {
    return this.schemas.editView(context, parseInput(identifier, id), { action: 'delete', id: parseInput(identifier, viewId) });
  }

  @Get(':appId/draft/charts')
  @AllowApiToken('manage')
  draftCharts(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string) {
    return this.schemas.draftCharts(context, parseInput(identifier, id));
  }

  @Post(':appId/draft/charts')
  @AllowApiToken('manage')
  createChart(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string, @Body() body: unknown) {
    return this.schemas.editChart(context, parseInput(identifier, id), { action: 'save', value: parseInput(chartInput, body) });
  }

  @Put(':appId/draft/charts/:chartId')
  @AllowApiToken('manage')
  updateChart(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string,
    @Param('chartId') chartId: string, @Body() body: unknown) {
    return this.schemas.editChart(context, parseInput(identifier, id), {
      action: 'save', id: parseInput(identifier, chartId), value: parseInput(chartInput, body),
    });
  }

  @Delete(':appId/draft/charts/:chartId')
  @AllowApiToken('manage')
  deleteChart(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string, @Param('chartId') chartId: string) {
    return this.schemas.editChart(context, parseInput(identifier, id), { action: 'delete', id: parseInput(identifier, chartId) });
  }

  @Get(':appId/charts/orphans')
  @AllowApiToken('manage')
  orphanedCharts(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string) {
    return this.schemas.listOrphanedCharts(context, parseInput(identifier, id));
  }

  @Post(':appId/charts/:chartId/takeover')
  @AllowApiToken('manage')
  takeoverChart(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string,
    @Param('chartId') chartId: string, @Body() body: unknown) {
    return this.schemas.takeoverChart(context, parseInput(identifier, id),
      parseInput(identifier, chartId), parseInput(takeoverInput, body));
  }

  @Get(':appId/draft/acl')
  @AllowApiToken('manage')
  acl(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string) {
    return this.schemas.editAcl(context, parseInput(identifier, id));
  }

  @Put(':appId/draft/acl')
  @AllowApiToken('manage')
  saveAcl(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string, @Body() body: unknown) {
    return this.schemas.editAcl(context, parseInput(identifier, id), parseInput(aclInput, body));
  }

  @Get(':appId/draft/categories')
  @AllowApiToken('manage')
  categories(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string) {
    return this.schemas.editCategories(context, parseInput(identifier, id));
  }

  @Put(':appId/draft/categories')
  @AllowApiToken('manage')
  saveCategories(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string, @Body() body: unknown) {
    return this.schemas.editCategories(context, parseInput(identifier, id),
      parseInput(categoryConfigurationInput, body));
  }

  @Get(':appId/draft/form-variants')
  @AllowApiToken('manage')
  draftFormVariants(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string) {
    return this.schemas.draftFormVariants(context, parseInput(identifier, id));
  }

  @Post(':appId/draft/form-variants')
  @AllowApiToken('manage')
  createFormVariant(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string, @Body() body: unknown) {
    return this.schemas.saveFormVariant(context, parseInput(identifier, id), undefined,
      parseInput(formVariantInput, body));
  }

  @Put(':appId/draft/form-variants/:variantId')
  @AllowApiToken('manage')
  updateFormVariant(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string,
    @Param('variantId') variantId: string, @Body() body: unknown) {
    return this.schemas.saveFormVariant(context, parseInput(identifier, id),
      parseInput(identifier, variantId), parseInput(formVariantInput, body));
  }

  @Delete(':appId/draft/form-variants/:variantId')
  @AllowApiToken('manage')
  deleteFormVariant(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string,
    @Param('variantId') variantId: string) {
    return this.schemas.deleteFormVariant(context, parseInput(identifier, id), parseInput(identifier, variantId));
  }

  @Get(':appId/draft/actions')
  @AllowApiToken('manage')
  actions(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string) {
    return this.schemas.editActions(context, parseInput(identifier, id));
  }

  @Put(':appId/draft/actions')
  @AllowApiToken('manage')
  saveActions(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string, @Body() body: unknown) {
    return this.schemas.editActions(context, parseInput(identifier, id), parseInput(actionsInput, body));
  }

  @Post(':appId/permissions/preview')
  preview(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string, @Body() body: unknown) {
    const { userId, ...selection } = parseInput(previewInput, body);
    return this.schemas.previewPermissions(context, parseInput(identifier, id), userId, selection);
  }

  @Post(':appId/permissions/compare')
  compare(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string, @Body() body: unknown) {
    const { userId, recordId } = parseInput(compareInput, body);
    return this.schemas.comparePermissions(context, parseInput(identifier, id), userId, { recordId });
  }

  @Post(':appId/permissions/compare/recheck')
  recheck(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string, @Body() body: unknown) {
    const { userId, recordId, draftVersion } = parseInput(recheckInput, body);
    return this.schemas.recheckPermissions(context, parseInput(identifier, id), userId, { recordId, draftVersion });
  }

  @Post(':appId/publish/impact')
  @AllowApiToken('manage')
  publishImpact(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string, @Body() body: unknown) {
    const { shareWithColleagues } = parseInput(impactInput, body ?? {});
    return this.schemas.publishImpact(context, parseInput(identifier, id), shareWithColleagues ?? false);
  }

  @Post(':appId/draft/dependencies')
  @AllowApiToken('manage')
  draftDependencies(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string, @Body() body: unknown) {
    return this.schemas.draftDependencies(context, parseInput(identifier, id), parseInput(dependencyInput, body));
  }

  @Post(':appId/publish')
  @AllowApiToken('manage')
  publish(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string, @Body() body: unknown) {
    const { migration, expectedBaseVersion, expectedImpactDigest, acknowledgeLowRiskUnknowns, shareWithColleagues } = parseInput(publishInput, body ?? {});
    return this.schemas.publish(context, parseInput(identifier, id), migration, undefined,
      { expectedBaseVersion, expectedImpactDigest, acknowledgeLowRiskUnknowns, shareWithColleagues });
  }
}

/**
 * M-04 chart semantic compatibility (shared): rollback candidates
 * (AppSchemaService.rollbackChartProblems) and package import preflight
 * (batch 1 segment A, import.ts) judge chart references with the exact
 * same rules -- missing fields / subtable columns, type/aggregation
 * mismatches, multi-subtable and mixed-level structures, unbound views.
 */
export function chartCompatibilityProblems(
  charts: AppVersionRow['chartConfiguration'], views: AppVersionRow['viewConfiguration'],
  fields: FieldDefinition[],
): { fieldId: string; dependency: string; reason: string }[] {
  const topById = new Map(fields.map((field) => [field.fieldId, field]));
  const byId = new Map(topById);
  const columnOwner = new Map<string, string>();
  for (const field of fields) {
    if (field.type !== 'table' || !field.table) continue;
    for (const column of field.table.fields) {
      if (!columnOwner.has(column.fieldId)) columnOwner.set(column.fieldId, field.fieldId);
      if (!byId.has(column.fieldId)) {
        byId.set(column.fieldId, { ...field, fieldId: column.fieldId, type: column.type });
      }
    }
  }
  // A reference is a subtable-column reference only when its id is not
  // a top-level field id (top-level wins, as in the planner's resolve).
  const ownerOf = (fieldId: string): string | undefined =>
    topById.has(fieldId) ? undefined : columnOwner.get(fieldId);
  const viewIds = new Set((views?.views ?? []).map((view) => view.id));
  const problems: { fieldId: string; dependency: string; reason: string }[] = [];
  for (const chart of charts?.charts ?? []) {
    if (chart.viewId && !viewIds.has(chart.viewId)) {
      problems.push({ fieldId: '', dependency: 'chart-view', reason: `Chart ${chart.id} references a view that is not part of the rollback result` });
    }
    const referencedTables = new Set<string>();
    let multiSubtableReported = false;
    const noteTable = (owner: string | undefined, fieldId: string, dependency: string) => {
      if (!owner || referencedTables.has(owner)) return;
      referencedTables.add(owner);
      if (referencedTables.size > 1 && !multiSubtableReported) {
        multiSubtableReported = true;
        problems.push({ fieldId, dependency, reason: `Chart ${chart.id} references columns of more than one subtable` });
      }
    };
    let topLevelValueMeasure: string | null = null;
    for (const key of chart.groupBy) {
      const field = byId.get(key.fieldId);
      if (!field) {
        problems.push({ fieldId: key.fieldId, dependency: 'chart-group', reason: `Chart ${chart.id} groups by a field that no longer exists` });
      } else if (!groupableFieldType(field.type)) {
        problems.push({ fieldId: key.fieldId, dependency: 'chart-group', reason: `Chart ${chart.id} groups by field ${key.fieldId} whose current type ${field.type} cannot be grouped` });
      } else if (key.bucket && !bucketFieldTypeOk(field.type)) {
        problems.push({ fieldId: key.fieldId, dependency: 'chart-group', reason: `Chart ${chart.id} applies a date bucket to field ${key.fieldId} whose current type ${field.type} is not date/datetime` });
      }
      if (field) noteTable(ownerOf(key.fieldId), key.fieldId, 'chart-group');
    }
    for (const measure of chart.measures) {
      if (measure.kind === 'count') continue;
      const field = byId.get(measure.fieldId);
      if (!field) {
        problems.push({ fieldId: measure.fieldId, dependency: 'chart-measure', reason: `Chart ${chart.id} measures a field that no longer exists` });
      } else if (!measureFieldTypeOk(measure.kind, field.type)) {
        problems.push({ fieldId: measure.fieldId, dependency: 'chart-measure', reason: `Chart ${chart.id} measure ${measure.kind} is not supported for field ${measure.fieldId} whose current type is ${field.type}` });
      }
      if (field) {
        const owner = ownerOf(measure.fieldId);
        if (owner) noteTable(owner, measure.fieldId, 'chart-measure');
        else if (topLevelValueMeasure === null) topLevelValueMeasure = measure.fieldId;
      }
    }
    if (referencedTables.size > 0 && topLevelValueMeasure !== null) {
      problems.push({ fieldId: topLevelValueMeasure, dependency: 'chart-measure', reason: `Chart ${chart.id} combines a top-level value measure with subtable columns` });
    }
    for (const condition of chart.conditions ?? []) {
      const field = topById.get(condition.fieldId);
      if (!field) {
        problems.push({ fieldId: condition.fieldId, dependency: 'chart-condition', reason: `Chart ${chart.id} filters on a field that no longer exists` });
      } else if (!conditionFieldTypeOk(field.type)) {
        problems.push({ fieldId: condition.fieldId, dependency: 'chart-condition', reason: `Chart ${chart.id} filters on field ${condition.fieldId} whose current type ${field.type} cannot be an aggregation condition` });
      }
    }
  }
  return problems;
}
