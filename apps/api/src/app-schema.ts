import { validateListView } from './list-view';
import { randomUUID } from 'node:crypto';
import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Headers, Injectable, NotFoundException,
  Delete, Param, Patch, Post, Put, Query, ServiceUnavailableException, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  and, appFavorites, appGroups, appPurgeTasks, apps, appCounters, appVersions, eq, records, fields, isNull, lte, memberGroups, organizations, or, recordReferences, recordUniqueValues, spaceAuditEvents, spaces, sql, tenantMembers, users, workflowDefinitions, TenantContext, TenantTransaction, withTenantTransaction,
} from '@suzubase/db';
import { AclConfiguration, AppAction, autoNumberHelp, calculationDisplayFormats, defaultNowSentinel, fieldContract, fieldTypes, isRecordInput, layoutKinds, lookupTargets, multiOptionFieldTypes, optionFieldTypes, type AppRecordAction, type CategoryConfiguration, type ChartDefinition, type FieldAttributes, type FieldDefinition, type FormLayout, SavedView, type AssigneeSource, type WorkflowAction, type WorkflowState, tableFieldTypes, tableRowLimit, textSearchModes, ViewConfiguration } from '@suzubase/shared-types';
import { z } from 'zod';
import { AuthorizationService, formulaReferences, RecordAccess } from './authorization';
import { AllowApiToken, AllowOAuth, AuthenticatedTenant, SessionGuard } from './identity';
import { inboundReferences, inspectWorkflowChanges, lockSchemaChanges, moveToAdministratorPool, outgoingReferences } from './collaboration-preflight';
import { writeTenantAudit } from './tenant-audit';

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
import { buildCrmTemplate, buildDailyReportTemplate, buildExpensesTemplate, templateCatalog } from './templates';

const codePattern = /^[a-z][a-z0-9_-]{0,63}$/;
const metadata = {
  code: z.string().regex(codePattern),
  name: z.string().trim().min(1).max(120).refine((value) => !/[\x00\p{Surrogate}]/u.test(value)),
};
const appInput = z.strictObject(metadata);
const createAppInput = appInput.extend({
  template: z.enum(['customers', 'crm', 'daily-report', 'expenses']).optional(),
  spaceId: identifier.optional(),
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
  fiscalYearStartMonth: z.int().min(1).max(12).optional(),
  icon: z.string().max(64).nullable().optional(),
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
    (type === 'calculation' ? Boolean(formula) : !formula || type === 'text' && !required && !uniqueValue) &&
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
  acknowledgeLowRiskUnknowns: z.array(z.string().min(1).max(200)).max(50).optional(),
  shareWithColleagues: z.boolean().optional(),
});

export const publishImpactInput = z.strictObject({
  shareWithColleagues: z.boolean().optional(),
});
const compareInput = z.strictObject({
  userId: identifier, recordId: identifier.optional(),
});
const dependencyInput = z.strictObject({
  fieldId: identifier, optionValue: z.string().min(1).max(4000).optional(),
});
const binQuery = z.enum(['true', 'false']).optional();

const takeoverInput = z.strictObject({
  toUserId: identifier.optional(),
  disableSchedule: z.boolean().optional(),
});

export const appHttp = {
  createAppInput, appInput, settingsInput, lifecycleInput, fieldInput, fieldPatch, layoutInput, option, numbering, lookupInput, relatedInput, tableInput,
  formLayoutInput, viewInput, defaultViewInput, aclInput, previewInput, publishInput, compareInput, dependencyInput, binQuery, fieldAttributes, actionsInput,
  takeoverInput,
};


type AppVersionRow = typeof appVersions.$inferSelect;

export interface AppStructureSnapshot {
  sourceAppId: string;
  code: string;
  name: string;
  titleFieldId: string | null;
  settings: Record<string, unknown>;
  fields: FieldDefinition[];
  views: ViewConfiguration;
  formLayout: AppVersionRow['formLayout'];
  categories: AppVersionRow['categoryConfiguration'];
  actions: AppVersionRow['actions'];
  workflow: { states: WorkflowState[]; actions: WorkflowAction[] } | null;
}

export interface SpaceTemplateBuildOutcome {
  apps: { sourceAppId: string; appId: string; code: string; name: string }[];
  convertedFields: { appCode: string; fieldCode: string; fieldName: string; reason: string }[];
  droppedActions: { appCode: string; actionName: string; reason: string }[];
  strippedAssignees: { appCode: string; count: number }[];
}

@Injectable()
export class AppSchemaService {
  constructor(private readonly authorization: AuthorizationService) {}

  private inTransaction<T>(context: TenantContext, transaction: TenantTransaction | undefined,
    operation: (tx: TenantTransaction) => Promise<T>,
  ) {
    return transaction ? operation(transaction) : withTenantTransaction(context, operation);
  }

  async createApp(context: TenantContext, { template, spaceId, ...input }: z.infer<typeof createAppInput>, transaction?: TenantTransaction) {
    try {
      return await this.inTransaction(context, transaction, async (tx) => {
        if (!await this.authorization.canCreateApp(tx, context)) throw new ForbiddenException('Permission denied');
        if (spaceId) {
          const access = await this.authorization.spaceAccess(tx, context, spaceId);
          if (!access.canEnter || access.space.status !== 'active') throw new NotFoundException('无权限');
          if (access.space.onlyAdminsCreateApps && !access.isSpaceAdmin && !access.isTenantAdmin) {
            throw new ForbiddenException('Only space administrators can create apps in this space');
          }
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
        await tx.insert(appVersions).values({ ...identity, version: app.publishedSchemaVersion });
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
      return tx.select({
        id: apps.id, code: apps.code, name: apps.name, description: apps.description, archivedAt: apps.archivedAt,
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
      )).orderBy(apps.name, apps.id);
    });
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
        }).returning();
        const identity = { tenantId: context.tenantId, appId: copy.id };
        await tx.insert(appVersions).values({ ...identity, version: 1 });
        await tx.insert(appCounters).values(identity);
        const definitions = await this.getFields(tx, context, appId, source.publishedSchemaVersion);
        const fieldMapping = new Map(definitions.flatMap(({ fieldId, table }) =>
          [fieldId, ...(table?.fields.map((child) => child.fieldId) ?? [])]).map((id) => [id, randomUUID()]));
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
        await tx.update(appVersions).set({ viewConfiguration, formLayout }).where(this.versionScope(context, copy.id, 1));
        // P4-T1: the category tree is copied with fresh node ids (records
        // are not copied, so no assignment remapping is needed).
        const sourceCategories = (await this.getVersion(tx, context, appId, source.publishedSchemaVersion)).categoryConfiguration;
        if (sourceCategories.nodes.length) {
          const categoryMapping = new Map(sourceCategories.nodes.map(({ id }) => [id, randomUUID()]));
          await tx.update(appVersions).set({
            categoryConfiguration: {
              enabled: sourceCategories.enabled,
              nodes: sourceCategories.nodes.map((node) => ({
                ...node, id: categoryMapping.get(node.id)!,
                parentId: node.parentId ? categoryMapping.get(node.parentId)! : null,
              })),
            },
          }).where(this.versionScope(context, copy.id, 1));
        }
        // R1-06: record actions are copied too; self-targeting actions are
        // repointed at the copy, cross-app targets keep pointing at the
        // original target application (same rule as Lookup).
        const sourceActions = (await this.getVersion(tx, context, appId, source.publishedSchemaVersion)).actions;
        if (sourceActions.length) {
          await tx.update(appVersions).set({
            actions: sourceActions.map((action) => ({
              ...action, id: randomUUID(),
              targetAppId: action.targetAppId === appId ? copy.id : action.targetAppId,
              mappings: action.mappings.map((mapping) => ({
                targetFieldId: action.targetAppId === appId ? fieldMapping.get(mapping.targetFieldId)! : mapping.targetFieldId,
                source: mapping.source.kind === 'field'
                  ? { kind: 'field' as const, fieldId: fieldMapping.get(mapping.source.fieldId)! }
                  : mapping.source,
              })),
            })),
          }).where(this.versionScope(context, copy.id, 1));
        }
        await copyWorkflow(tx, { tenantId: context.tenantId, appId }, identity, fieldMapping);
        return copy;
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
   * copy() reads: fields, views, layout, categories, actions, workflow.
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
      sourceAppId: appId, code: app.code, name: app.name, titleFieldId: app.titleFieldId,
      settings: {
        description, icon, themeColor, duplicateHint, numericPrecision, adminMemo,
        attachmentMaxBytes, attachmentMaxCount, attachmentTypes, localDrafts,
        commentsEnabled, inlineEditEnabled, thumbnailsEnabled, fiscalYearStartMonth, workflowEnabled,
      },
      fields, views, formLayout,
      categories: versionRow.categoryConfiguration,
      actions: versionRow.actions,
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
      await tx.insert(appVersions).values({ ...identity, version: 1 });
      await tx.insert(appCounters).values(identity);
      appMapping.set(structure.sourceAppId, created.id);
      shells.set(structure.sourceAppId, { appId: created.id, code });
    }

    for (const structure of structures) {
      const fieldMapping = fieldMappings.get(structure.sourceAppId)!;
      const { appId: createdId, code } = shells.get(structure.sourceAppId)!;
      const created = { id: createdId };
      const identity = { tenantId: context.tenantId, appId: created.id };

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
      await tx.update(appVersions).set({ viewConfiguration, formLayout })
        .where(this.versionScope(context, created.id, 1));
      if (structure.categories.nodes.length) {
        const categoryMapping = new Map(structure.categories.nodes.map(({ id }) => [id, randomUUID()]));
        await tx.update(appVersions).set({
          categoryConfiguration: {
            enabled: structure.categories.enabled,
            nodes: structure.categories.nodes.map((node) => ({
              ...node, id: categoryMapping.get(node.id)!,
              parentId: node.parentId ? categoryMapping.get(node.parentId)! : null,
            })),
          },
        }).where(this.versionScope(context, created.id, 1));
      }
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
      if (keptActions.length) {
        await tx.update(appVersions).set({ actions: keptActions })
          .where(this.versionScope(context, created.id, 1));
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
            ...action, id: randomUUID(),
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
    tx: TenantTransaction, context: TenantContext, appId: string, action: AppAction, lock = false,
  ) {
    const query = tx.select().from(apps).where(this.authorization.appScope(context, appId, action));
    const [app] = await (lock ? query.for('update') : query);
    if (!app) throw new NotFoundException('无权限');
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
        fiscalYearStartMonth: app.fiscalYearStartMonth,
        actions: (await this.getVersion(tx, context, appId, app.publishedSchemaVersion)).actions,
        workflowStates: await publishedWorkflowStates(tx, { tenantId: context.tenantId, appId }),
        schemaVersion: app.publishedSchemaVersion, fields: definitions, ...views };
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
    const version = app.draftSchemaVersion ?? app.publishedSchemaVersion + 1;
    if (app.draftSchemaVersion === null) {
      const { aclConfiguration, viewConfiguration, fieldEdits, formLayout, notificationRules, categoryConfiguration, actions } = await this.getVersion(tx, context, appId, app.publishedSchemaVersion);
      await tx.insert(appVersions).values({ tenantId: context.tenantId, appId, version, aclConfiguration, viewConfiguration, fieldEdits, formLayout, notificationRules, categoryConfiguration, actions });
    }
    await tx.update(apps).set({ draftSchemaVersion: version, draftStatus: 'editing' })
      .where(and(eq(apps.tenantId, context.tenantId), eq(apps.id, appId)));
    return version;
  }

  async addField(context: TenantContext, appId: string, input: z.infer<typeof fieldInput>, transaction?: TenantTransaction) {
    try {
      return await this.inTransaction(context, transaction, async (tx) => {
        const app = await this.managedApp(tx, context, appId);
        const version = await this.beginDraft(tx, context, app);
        const identity = { tenantId: context.tenantId, appId };
        const definitions = await this.getFields(tx, context, appId, version);
        if (definitions.some((field) => field.code === input.code)) throw new ConflictException('Field code already in use');
        if (input.autoNumber?.scopeFieldId) {
          const scope = definitions.find(({ fieldId }) => fieldId === input.autoNumber!.scopeFieldId);
          if (!scope || !fieldContract[scope.type].sort || scope.type === 'autoNumber') {
            throw new BadRequestException('Automatic numbering requires a scalar scope field');
          }
        }
        if (input.lookup) await this.validateLookup(tx, context, input.lookup, definitions);
        if (input.related) await this.validateRelated(tx, context, input.related, definitions);
        if (input.table) this.validateTable(input.table);
        const [field] = await tx.insert(fields).values({ ...identity, ...input, introducedIn: version }).returning();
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
      return {
        version, status: app.draftStatus, revision: app.draftRevision, layoutRevision: app.draftLayoutRevision, autoNumberHelp,
        publishedFields: await this.getFields(tx, context, appId, app.publishedSchemaVersion),
        fields: version === null ? [] : await this.getFields(tx, context, appId, version),
        formLayout: (await this.getVersion(tx, context, appId, version ?? app.publishedSchemaVersion)).formLayout,
        categories: (await this.getVersion(tx, context, appId, version ?? app.publishedSchemaVersion)).categoryConfiguration,
        actions: (await this.getVersion(tx, context, appId, version ?? app.publishedSchemaVersion)).actions,
        ...await this.getViews(tx, context, appId, version ?? app.publishedSchemaVersion),
      };
    });
  }

  async editField(context: TenantContext, appId: string, fieldId: string, patch: z.infer<typeof fieldPatch> | null, baseRevision?: number) {
    return withTenantTransaction(context, async (tx) => {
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
      const { fieldEdits, formLayout } = await this.getVersion(tx, context, appId, version);
      fieldEdits[fieldId] = edited;
      await tx.update(appVersions).set({
        fieldEdits, formLayout: patch ? formLayout : withoutLayoutField(formLayout, fieldId),
      }).where(this.versionScope(context, appId, version));
      const revision = await this.bumpDraftRevision(tx, context, appId);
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
      if (!validLayout(formLayout, await this.getFields(tx, context, appId, version))) {
        throw new BadRequestException('Layout contains an unknown field, duplicate references or an overfilled row');
      }
      await tx.update(appVersions).set({ formLayout }).where(this.versionScope(context, appId, version));
      const revision = await this.bumpDraftRevision(tx, context, appId, 'layout');
      return { version, formLayout, revision };
    });
  }

  async rollbackDisplay(context: TenantContext, appId: string) {
    const result = await withTenantTransaction(context, async (tx) => {
      const app = await this.managedApp(tx, context, appId);
      if (app.draftSchemaVersion !== null || app.publishedSchemaVersion < 2) {
        throw new ConflictException('Rollback requires a prior published version and no open draft');
      }
      const previous = await this.getVersion(tx, context, appId, app.publishedSchemaVersion - 1);
      const current = await this.getVersion(tx, context, appId, app.publishedSchemaVersion);
      if (JSON.stringify(previous.formLayout) === JSON.stringify(current.formLayout) &&
          JSON.stringify(previous.viewConfiguration) === JSON.stringify(current.viewConfiguration) &&
          JSON.stringify(previous.notificationRules) === JSON.stringify(current.notificationRules)) {
        throw new ConflictException('There are no previous layout, view or notification changes to restore');
      }
      const fields = await this.getFields(tx, context, appId, current.version);
      const earlierFields = await this.getFields(tx, context, appId, previous.version);
      const problems = referencesPreflight(earlierFields, fields, previous.viewConfiguration, current.aclConfiguration, app.titleFieldId, previous.notificationRules);
      if (problems.length || !validLayout(previous.formLayout, fields)) {
        throw new ConflictException({ message: 'Previous display configuration is incompatible', problems });
      }
      const version = current.version + 1;
      await tx.insert(appVersions).values({
        tenantId: context.tenantId, appId, version, fieldEdits: current.fieldEdits, aclConfiguration: current.aclConfiguration,
        formLayout: previous.formLayout, viewConfiguration: previous.viewConfiguration, notificationRules: previous.notificationRules,
        actions: current.actions,
      });
      const [published] = await tx.update(apps).set({ publishedSchemaVersion: version }).where(and(
        eq(apps.tenantId, context.tenantId), eq(apps.id, appId),
      )).returning();
      return published;
    });
    return result;
  }

  async publish(context: TenantContext, appId: string, migration?: MigrationStrategy, transaction?: TenantTransaction,
    guard?: { expectedBaseVersion?: number; acknowledgeLowRiskUnknowns?: string[]; shareWithColleagues?: boolean }) {
    const result = await this.inTransaction(context, transaction, async (tx) => {
      await lockSchemaChanges(tx, context);
      const app = await this.managedApp(tx, context, appId);
      const version = app.draftSchemaVersion;
      if (version === null) throw new ConflictException('No draft to publish');
      // R2-A (A-M05): sharing is a real ACL change. It is appended to the
      // draft BEFORE the guard's impact computation so the impact the user
      // confirmed is computed over the ACL that will actually be published.
      if (guard?.shareWithColleagues) {
        const draftSnapshot = await this.getVersion(tx, context, appId, version);
        const acl = withColleagueShare(draftSnapshot.aclConfiguration);
        await tx.update(appVersions).set({ aclConfiguration: acl }).where(this.versionScope(context, appId, version));
      }
      if (guard?.expectedBaseVersion !== undefined) {
        const impact = await this.computeImpact(tx, context, app);
        if (guard.expectedBaseVersion !== app.publishedSchemaVersion) {
          throw new ConflictException({ message: 'Publish impact is stale and was recomputed against the current published version', staleImpact: true, impact });
        }
        const blocking = (impact.unknowns as { level: string }[]).filter(({ level }) => level === 'blocking');
        if (blocking.length) {
          throw new ConflictException({ message: 'Publish is blocked by unverified items', blockingUnknowns: blocking, impact });
        }
        const unacknowledged = (impact.unknowns as { id: string; level: string }[])
          .filter(({ level }) => level === 'low')
          .filter(({ id }) => !(guard.acknowledgeLowRiskUnknowns ?? []).includes(id));
        if (unacknowledged.length) {
          throw new ConflictException({ message: 'Unverified low-risk items require confirmation before publishing', unacknowledgedUnknowns: unacknowledged, impact });
        }
      }
      const previous = await this.getVersion(tx, context, appId, app.publishedSchemaVersion);
      const draft = await this.getVersion(tx, context, appId, version);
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
      const existing = new Map(currentFields.map((field) => [field.fieldId, field]));
      const destructive = isDestructive(currentFields, draftFields) || draftFields.some(({ fieldId, formula, searchMode, type }) => {
        const old = existing.get(fieldId);
        return old
          ? JSON.stringify(old.formula) !== JSON.stringify(formula) || old.searchMode !== searchMode
          : Boolean(formula && type === 'text');
      });
      const { issues, repaired, plan } = await dataPreflight(tx, context, appId, currentFields, draftFields, destructive, migration, !dependencyProblems.some(({ dependency }) => dependency === 'formula'));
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
      const changes = JSON.stringify([draftFields, draft.formLayout, draft.viewConfiguration, draft.aclConfiguration, draft.notificationRules, draft.categoryConfiguration, draft.actions, draft.chartConfiguration]) !==
        JSON.stringify([currentFields, previous.formLayout, previous.viewConfiguration, previous.aclConfiguration, previous.notificationRules, previous.categoryConfiguration, previous.actions, previous.chartConfiguration]);
      const scope = and(eq(apps.tenantId, context.tenantId), eq(apps.id, appId));
      const needsMigration = destructive && plan.length > 0 && !migration;
      if (version !== app.publishedSchemaVersion + 1 || !changes || issues.length || dependencyProblems.length || needsMigration) {
        await tx.update(apps).set({ draftStatus: 'validation-failed' }).where(scope);
        return { failure: {
          appId, version,
          message: issues.length ? 'Existing records are incompatible' : dependencyProblems.length ? 'Dependency check failed' :
            needsMigration ? 'Choose an explicit data migration strategy' : 'Draft has no changes',
          problems: [...disclosedIssues, ...dependencyProblems], migrationRequired: needsMigration, skippedDependencies: [],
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
      await tx.update(apps).set({ draftStatus: 'publishable' }).where(scope);
      const [published] = await tx.update(apps).set({
        // R2-A (A-M03): revisions are monotonic across draft lifecycles —
        // publishing ADVANCES both counters instead of resetting them to
        // 0, so a stale window from the previous draft cycle can never
        // present a base revision that aliases the next cycle (no ABA).
        publishedSchemaVersion: version, draftSchemaVersion: null, draftStatus: null,
        draftRevision: sql`${apps.draftRevision} + 1`, draftLayoutRevision: sql`${apps.draftLayoutRevision} + 1`,
      }).where(scope).returning();
      const confirmation = { ...published, skippedDependencies: [], resolvedDependencies: workflow.resolved };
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
        if (target) chart.createdBy = target;
        if (input.disableSchedule && chart.schedule) chart.schedule = { ...chart.schedule, enabled: false };
        await tx.update(appVersions).set({ chartConfiguration: configuration })
          .where(this.versionScope(context, appId, version));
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
      await tx.update(appVersions).set({ categoryConfiguration: configuration })
        .where(this.versionScope(context, appId, version));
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
      await tx.update(appVersions).set({ actions }).where(this.versionScope(context, appId, version));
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
  ) {
    return withTenantTransaction(context, async (tx) => {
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
      await tx.update(appVersions).set({ viewConfiguration: configuration }).where(this.versionScope(context, appId, version));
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
      await tx.update(appVersions).set({ chartConfiguration: configuration }).where(this.versionScope(context, appId, version));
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
      await tx.update(appVersions).set({ aclConfiguration }).where(this.versionScope(context, appId, version));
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
      const published = await this.authorization.preview(tx, context, appId, target,
        { recordId: selection.recordId }, publishedFields);
      const draftVersion = app.draftSchemaVersion ?? app.publishedSchemaVersion;
      const draftFields = draftVersion === app.publishedSchemaVersion ? publishedFields
        : await this.getFields(tx, context, appId, draftVersion);
      const draft = await this.authorization.previewVersion(tx, context, appId, target,
        { recordId: selection.recordId }, draftFields, draftVersion);
      const state = (side: typeof published | typeof draft, scope: 'app' | 'record', action: string) => {
        const ind = (side as typeof draft).indeterminate?.some((item) => item.scope === scope && item.action === action);
        if (ind) return 'indeterminate' as const;
        return side[scope][action as keyof typeof side[typeof scope]].allowed ? 'allowed' as const : 'denied' as const;
      };
      const rows = [
        ...(['view', 'create', 'edit', 'delete'] as const).map((action) => ({
          key: `app.${action}`, scope: 'app' as const, action,
          published: state(published, 'app', action), draft: state(draft, 'app', action),
          matchedPublished: published.app[action].matched, matchedDraft: draft.app[action].matched,
        })),
        ...(['view', 'edit', 'delete'] as const).map((action) => ({
          key: `record.${action}`, scope: 'record' as const, action,
          published: state(published, 'record', action), draft: state(draft, 'record', action),
          matchedPublished: published.record[action].matched, matchedDraft: draft.record[action].matched,
        })),
      ].map((row) => ({ ...row, changed: row.published !== row.draft }));
      return {
        targetUserId: target, recordId: selection.recordId ?? null,
        publishedVersion: app.publishedSchemaVersion, draftVersion,
        published, draft, rows,
        indeterminate: { published: [] as unknown[], draft: draft.indeterminate },
        summary: {
          canViewRecord: { published: state(published, 'record', 'view'), draft: state(draft, 'record', 'view') },
          canCreate: { published: state(published, 'app', 'create'), draft: state(draft, 'app', 'create') },
          changedForTarget: rows.some(({ changed }) => changed),
        },
      };
    });
  }

  /** Track C (A3): publish impact statement, computed from draft vs published. */
  async publishImpact(context: TenantContext, appId: string, shareWithColleagues = false) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.managedApp(tx, context, appId);
      return this.computeImpact(tx, context, app, shareWithColleagues);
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
      const acl = withColleagueShare(snapshot.aclConfiguration);
      await tx.update(appVersions).set({ aclConfiguration: acl }).where(this.versionScope(context, appId, version));
      return acl;
    });
  }

  async computeImpact(tx: TenantTransaction, context: TenantContext, app: typeof apps.$inferSelect, sharePreview = false) {
    const appId = app.id;
    const baseVersion = app.publishedSchemaVersion;
    const [{ count: totalRecords }] = await tx.select({ count: sql<string>`count(*)::text` }).from(records)
      .where(and(eq(records.tenantId, context.tenantId), eq(records.appId, appId), isNull(records.deletedAt)));
    const recordsTotal = Number(totalRecords);
    const empty = {
      baseVersion, hasDraft: false, changes: [] as unknown[], permissionChanged: false,
      affected: { recordsTotal, removedOptionUsage: [] as unknown[], removedFieldValues: [] as unknown[],
        referencedOnly: [] as unknown[], losingAccessCount: 0, losingAccessUserIds: [] as string[] },
      unchanged: ['existing-records'], unknowns: [] as unknown[], hasBlockingUnknowns: false, noImpact: true,
    };
    if (app.draftSchemaVersion === null) return empty;
    const draftVersion = app.draftSchemaVersion;
    const pubFields = await this.getFields(tx, context, appId, baseVersion);
    const draftFields = await this.getFields(tx, context, appId, draftVersion);
    const pubSnap = await this.getVersion(tx, context, appId, baseVersion);
    const rawDraftSnap = await this.getVersion(tx, context, appId, draftVersion);
    // R2-A (A-M05): when the user is about to confirm colleague sharing,
    // the impact is computed over the ACL as it will be AFTER the share is
    // appended, so the confirmation shows the real authorization scope.
    const draftSnap = sharePreview
      ? { ...rawDraftSnap, aclConfiguration: withColleagueShare(rawDraftSnap.aclConfiguration) }
      : rawDraftSnap;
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
        const refs = referencedBy(field.fieldId);
        if (refs.length) referencedOnly.push({ fieldId: field.fieldId, name: field.name,
          referencedBy: refs.map((id) => draftMap.get(id)?.name ?? pubMap.get(id)?.name ?? id), note: 'referenced-not-modified' });
        continue;
      }
      const removedOptions = field.options.filter((option) => !next.options.some((candidate) => candidate.value === option.value));
      for (const option of removedOptions) {
        changes.push({ kind: 'option-removed', fieldId: field.fieldId, name: field.name, optionValue: option.value, optionLabel: option.label });
        const used = await countWhere(sql`(${records.data} ->> ${field.fieldId}::text) = ${option.value}`);
        if (used) removedOptionUsage.push({ fieldId: field.fieldId, name: field.name, optionValue: option.value, optionLabel: option.label, recordCount: used });
      }
      const addedOptions = next.options.filter((option) => !field.options.some((candidate) => candidate.value === option.value));
      for (const option of addedOptions) changes.push({ kind: 'option-added', fieldId: field.fieldId, name: field.name, optionValue: option.value, optionLabel: option.label });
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
    }
    for (const field of draftFields) if (!pubMap.has(field.fieldId)) changes.push({ kind: 'field-added', fieldId: field.fieldId, name: field.name });
    const permissionChanged = JSON.stringify(pubSnap.aclConfiguration) !== JSON.stringify(draftSnap.aclConfiguration);
    if (permissionChanged) changes.push({ kind: 'acl-changed' });
    if (JSON.stringify(pubSnap.formLayout) !== JSON.stringify(draftSnap.formLayout)) changes.push({ kind: 'layout-changed' });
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
    // Cross-app unknowns: another app referencing a removed field of this app
    // cannot be verified for write-back behaviour from here.
    const removedIds = pubFields.filter((field) => !draftMap.has(field.fieldId)).map(({ fieldId }) => fieldId);
    if (removedIds.length) {
      const inbound = await inboundReferences(tx, context, this, this.authorization, appId, pubFields, draftFields);
      for (const problem of inbound as { fieldId?: string; dependentAppId?: string }[]) {
        if (problem.fieldId && removedIds.includes(problem.fieldId)) {
          unknowns.push({ id: `cross-app:${problem.fieldId}`, level: 'blocking', category: 'cross-app',
            object: problem.fieldId, dependentAppId: problem.dependentAppId,
            message: 'Another application references the removed field; whether it would write back incorrectly cannot be verified from this application' });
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
        const after = await visibleCount(member.userId, draftVersion, draftFields, draftSnap.aclConfiguration);
        if (after < before) losingAccessUserIds.push(member.userId);
      }
    }
    const unchanged: string[] = ['existing-records'];
    if (JSON.stringify(pubSnap.chartConfiguration) === JSON.stringify(draftSnap.chartConfiguration)) unchanged.push('charts');
    if (JSON.stringify(pubSnap.categoryConfiguration) === JSON.stringify(draftSnap.categoryConfiguration)) unchanged.push('categories');
    const hasBlockingUnknowns = unknowns.some(({ level }) => level === 'blocking');
    const noImpact = changes.every((change) => change.labelOnly === true)
      && !removedOptionUsage.length && !removedFieldValues.length && !unknowns.length && !permissionChanged;
    return {
      baseVersion, hasDraft: true, changes, permissionChanged,
      affected: { recordsTotal, removedOptionUsage, removedFieldValues, referencedOnly,
        losingAccessCount: losingAccessUserIds.length, losingAccessUserIds },
      unchanged, unknowns, hasBlockingUnknowns, noImpact,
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
      if (JSON.stringify(snapshot.viewConfiguration).includes(input.fieldId)) affected.push({ kind: 'view', name: 'view' });
      if (JSON.stringify(snapshot.aclConfiguration).includes(input.fieldId)) affected.push({ kind: 'permission', name: 'permission-rule' });
      const clause = input.optionValue
        ? sql`(${records.data} ->> ${input.fieldId}::text) = ${input.optionValue}`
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
    const authorized = await this.access(tx, context, appId, action, true);
    if (authorized.app.archivedAt) throw new ConflictException('Application is archived');
    return authorized;
  }

}

/** R2-A (A-M05): the colleague-share ACL append, shared by publish, the
 * impact preview and the designer entry. 'everyone' in this codebase means
 * an authenticated TENANT MEMBER (authorization.ts: principalKind ===
 * 'member'); guests and anonymous visitors are NOT included. Grants app
 * view + app create + record view, incrementally \u2014 existing rules are
 * never removed or replaced. */
export function withColleagueShare(acl: AclConfiguration): AclConfiguration {
  const next: AclConfiguration = { ...acl, app: [...acl.app], record: [...acl.record], field: [...acl.field] };
  const has = (layer: 'app' | 'record', action: string) => next[layer].some((rule) =>
    rule.action === action && rule.subject.kind === 'everyone');
  if (!has('app', 'view')) next.app.push({ id: randomUUID(), action: 'view', subject: { kind: 'everyone' } } as typeof next.app[number]);
  if (!has('record', 'view')) next.record.push({ id: randomUUID(), action: 'view', subject: { kind: 'everyone' }, conditions: [] } as typeof next.record[number]);
  if (!has('app', 'create')) next.app.push({ id: randomUUID(), action: 'create', subject: { kind: 'everyone' } } as typeof next.app[number]);
  return next;
}

/** TRACK-S / R2-A (A-M03): parse the x-draft-base-revision header. Absent =
 * legacy no-check compatibility; a PRESENT but invalid value is rejected
 * outright — it must never silently degrade into an unchecked blind write. */
function baseRevisionHeader(headers: Record<string, string | undefined>): number | undefined {
  const raw = headers['x-draft-base-revision'];
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw.trim())) {
    throw new BadRequestException('Invalid x-draft-base-revision header');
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

  @Get()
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

  @Post(':appId/rollback-display')
  @AllowApiToken('manage')
  rollbackDisplay(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string) {
    return this.schemas.rollbackDisplay(context, parseInput(identifier, id));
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

  @Post(':appId/publish/impact')
  @AllowApiToken('manage')
  publishImpact(@AuthenticatedTenant() context: TenantContext, @Param('appId') id: string, @Body() body: unknown) {
    const { shareWithColleagues } = parseInput(publishImpactInput, body ?? {});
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
    const { migration, expectedBaseVersion, acknowledgeLowRiskUnknowns, shareWithColleagues } = parseInput(publishInput, body ?? {});
    return this.schemas.publish(context, parseInput(identifier, id), migration, undefined,
      { expectedBaseVersion, acknowledgeLowRiskUnknowns, shareWithColleagues });
  }
}
