import { listTotals } from './list-view';
import { viewInput } from './view-input';
import { createHash } from 'node:crypto';
import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Headers, HttpCode, Injectable,
  NotFoundException, Param, Patch, Post, Put, Query, StreamableFile, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiProduces, ApiTags } from '@nestjs/swagger';
import {
  and, or, appCounters, eq, files, gt, inArray, isNull, lte, memberGroups, organizations, tenantMembers, tenants, recordCategories, recordCreateKeys, recordEvents, recordReferences, recordTableRows, recordUniqueValues, recordWorkflowState, records, sql, TenantContext,
  TenantTransaction, users, withTenantTransaction, workflowActions, workflowEvents, workflowStates,
} from '@suzubase/db';
import { categorySubtreeIds, FieldChange, FieldDefinition, isRecordInput, lookupTargets, multiOptionFieldTypes, RecordAction, RecordData, RecordResponse, TableRow } from '@suzubase/shared-types';
import { z } from 'zod';
import { assignAutoNumber, numberScope } from './auto-number';
import { AppSchemaService } from './app-schema';
import { FeatureGateService } from './feature-gates';
import {
  resolveFormVariant, variantDisallowedKeys, variantFieldIds, type VariantPrincipal,
} from './form-variants';
import { AuthorizationService, formulaReferences, RecordAccess } from './authorization';
import { AllowApiToken, AllowOAuth, AuthenticatedTenant, GuestAccessible, SessionGuard } from './identity';
import { NotificationPlanner } from './notification-planner';
import { RecordQueryService, workflowStatePredicate } from './record-query';
import { AggregationService } from './aggregation';
import { fieldChanges, serializeRecord, writeRecordEvent, type EventCausation } from './record-events';
import { writeStandaloneTenantAudit } from './tenant-audit';
import { FileService, fileIds } from './files';
import { assertCategoryAssignments, categoryIdsInput, recordCategoryIds, replaceRecordCategories } from './categories';
import { SEARCH_WINDOW_MAX, SearchService, searchInput } from './search';
import { adhocConditions } from './view-input';
import { enqueueSearchEvent, projectSearchValues } from './search-projection';
import { prepareTableRows, replaceTableRows, tableRowScope } from './table-rows';
import { attachInitialWorkflow, initialWorkflow } from './workflow-data';
import { publishedWorkflowStates } from './workflow-graph';
import { uniqueKey } from './schema-preflight';
import { formulaTableIds, calculateFields, trialCalculateFields } from './formula';
import { formulaTrialSafety } from './testrun';
import { applyFieldDefaults, codePointLength, compareDecimals, normalizeDecimal, normalizeValue } from './field-values';
import { identifier, parseInput } from './validation';
import { SamplePolicy, clientIp, isFreeTextFieldType, isSampleGuest } from './sample';
import { ExternalDataService, externalFailureToHttp } from './external-apps';
import { ExternalCallFailure } from './external-transport';

const dataInput = z.record(identifier, z.string());
const createInput = z.strictObject({ data: dataInput, categoryIds: categoryIdsInput.optional() });
const updateInput = z.strictObject({
  data: dataInput, revision: z.int().min(1).max(2147483647), categoryIds: categoryIdsInput.optional(),
});
const revisionInput = updateInput.pick({ revision: true });
const lookupPreviewInput = z.strictObject({ fieldId: identifier, key: z.string().min(1).max(4000) });
// The bound refine must never throw on non-numeric input: zod runs refinements
// even when the regex check already failed, and a throwing refine escapes
// safeParse as a 500 (the after=abc defect). Non-digits are the regex's job.
const recordNoCursor = z.string().regex(/^[0-9]{1,19}$/)
  .refine((value) => !/^[0-9]+$/.test(value) || BigInt(value) <= 9223372036854775807n);
const lookupSearchInput = z.strictObject({
  fieldId: identifier, query: z.string().max(200).regex(/^[^\x00\p{Surrogate}]*$/u).default(''),
  recordId: identifier.optional(),
  after: recordNoCursor.optional(),
});
const lookupRefreshInput = revisionInput.extend({ confirmation: z.string().regex(/^[a-f0-9]{64}$/) });
const batchUpdateInput = z.strictObject({
  fieldId: identifier, value: z.string().nullable(),
  items: z.array(revisionInput.extend({ id: identifier })).min(1).max(100)
    .refine((items) => new Set(items.map(({ id }) => id.toLowerCase())).size === items.length),
});
type SingleFieldUpdate = z.infer<typeof batchUpdateInput>['items'][number] & { fieldId: string; value: string | null };
const restoreInput = z.strictObject({
  revision: z.number().int().min(0), targetRevision: z.number().int().min(1),
});
const pageInput = z.strictObject({
  view: identifier.optional(),
  category: identifier.optional(),
  // B2-F X-W9: ad-hoc workflow-state filter for the record list (the
  // status-chip linkage); validated against the app's published states.
  workflowState: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/).optional(),
  after: recordNoCursor.optional(),
  // CORE-B8 (U-03 / D-07): numbered-page access (1-based) as an
  // alternative to the keyset cursor. Mutually exclusive with `after`;
  // the service enforces page * limit <= SEARCH_WINDOW_MAX so a page
  // request can never become an unbounded offset scan.
  page: z.string().regex(/^[1-9][0-9]{0,6}$/).transform(Number).optional(),
  limit: z.string().regex(/^[1-9][0-9]{0,2}$/).transform(Number).pipe(z.number().max(100)).optional(),
});
const relatedQuery = pageInput.pick({ after: true });
const conditionSearchInput = z.strictObject({
  // CORE-B8 (U-03 / D-07): ad-hoc groups accept the extended condition
  // set (adhocConditions adds contains / notContains partial matching);
  // saved views keep the frozen `conditions` set.
  groups: z.array(z.strictObject({ conditions: adhocConditions })).min(1).max(5),
  after: recordNoCursor.optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
const calendarQuery = z.strictObject({
  view: identifier,
  workflowState: pageInput.shape.workflowState,
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
});
const aggregateQuery = z.strictObject({
  view: identifier.optional(),
  fields: z.string().max(369).transform((value) => value.split(','))
    .pipe(z.array(identifier).max(10).refine((values) => new Set(values).size === values.length)).optional(),
});
const recycleQuery = pageInput.omit({ view: true, page: true });
const calculatePreviewInput = z.strictObject({ values: z.record(z.string(), z.string()) });
const batchCreateInput = z.strictObject({ items: z.array(createInput).min(1).max(100) });
const historyExportQuery = z.strictObject({ includeArchived: z.enum(['true', 'false']).optional() });
const historyQuery = z.strictObject({ kind: z.string().min(1).max(64).optional(), fieldId: identifier.optional() });
export const recordHttp = { createInput, updateInput, revisionInput, batchUpdateInput, batchCreateInput, restoreInput, calendarQuery, conditionSearchInput,
  pageInput, searchInput, aggregateQuery, recycleQuery, historyExportQuery, historyQuery, lookupPreviewInput, lookupRefreshInput, lookupSearchInput, relatedQuery, calculatePreviewInput };

const keyPattern = /^[!-~]{1,128}$/;
const createKey = z.string().regex(keyPattern).optional();

@Injectable()
export class RecordService {
  constructor(
    private readonly appSchema: AppSchemaService,
    private readonly authorization: AuthorizationService,
    private readonly query: RecordQueryService,
    private readonly files: FileService,
    private readonly notifications: NotificationPlanner,
    private readonly external: ExternalDataService,
    private readonly featureGates: FeatureGateService,
  ) {}

  private async normalizeData(
    tx: TenantTransaction, context: TenantContext, appId: string, version: number, data: RecordData,
    existing?: { data: RecordData; fields: Awaited<ReturnType<AppSchemaService['getFields']>> },
  ): Promise<RecordData> {
    const definitions = await this.appSchema.getFields(tx, context, appId, version);
    const fields = new Map(definitions.map((field) => [field.fieldId, field]));
    const published = existing && new Map(existing.fields.map((field) => [field.fieldId, field]));
    const errors: { field: string; fieldName?: string; message: string }[] = [];
    const normalizedData: RecordData = {};
    for (const [fieldId, value] of Object.entries(data)) {
      const field = fields.get(fieldId);
      if (!field) {
        errors.push({ field: fieldId, message: 'Unknown field' });
        continue;
      }
      let normalized: string | undefined;
      if (!isRecordInput(field.type) || field.formula) {
        errors.push({ field: fieldId, message: 'This field is read-only' });
        continue;
      }
      if (field.type === 'attachment') {
        try {
          const parsed = fileIds.safeParse(JSON.parse(value || '[]'));
          if (parsed.success) normalized = JSON.stringify(parsed.data);
        } catch {
          normalized = undefined;
        }
      } else {
        const current = published?.get(fieldId);
        const options = current?.options ?? field.options;
        const previous = existing?.data[fieldId];
        const priorChoices: string[] = previous && multiOptionFieldTypes.has(field.type) ? JSON.parse(previous) : previous ? [previous] : [];
        const allowed = options.map((option) => ({ ...option, disabled: option.disabled && !priorChoices.includes(option.value) }));
        // Records retain their original schema version. For a field whose type
        // still matches, apply the live candidate list, including its removal.
        const attributes = current?.type === field.type
          ? { ...field.attributes, selectorCandidates: current.attributes?.selectorCandidates }
          : field.attributes ?? undefined;
        normalized = value === '' && field.type !== 'number' ? '' : normalizeValue(field.type, value, allowed, attributes);
      }
      if (normalized === undefined || normalized !== existing?.data[fieldId] &&
          !await this.validDirectoryValue(tx, context, field.type, normalized)) {
        errors.push({ field: fieldId, message: `Invalid ${field.type} value` });
      } else {
        normalizedData[fieldId] = normalized;
      }
      // R1-00 attribute limits (create + update share this path). Empty values
      // are governed by `required`, never by length/range limits.
      const accepted = normalizedData[fieldId];
      if (accepted !== undefined && accepted !== '' && accepted !== '[]' && field.attributes) {
        const attributes = field.attributes;
        let problem: string | undefined;
        if (field.type === 'number') {
          if (attributes.minValue !== undefined && compareDecimals(accepted, normalizeDecimal(attributes.minValue) ?? attributes.minValue) < 0) {
            problem = 'Value is below the field minimum';
          } else if (attributes.maxValue !== undefined && compareDecimals(accepted, normalizeDecimal(attributes.maxValue) ?? attributes.maxValue) > 0) {
            problem = 'Value is above the field maximum';
          }
        } else if (['text', 'multiline', 'url', 'phone', 'email'].includes(field.type)) {
          const length = codePointLength(accepted);
          if (attributes.minLength !== undefined && length < attributes.minLength) problem = 'Value is shorter than the field minimum length';
          else if (attributes.maxLength !== undefined && length > attributes.maxLength) problem = 'Value is longer than the field maximum length';
        }
        if (problem) {
          delete normalizedData[fieldId];
          errors.push({ field: fieldId, message: problem });
        }
      }
    }
    for (const field of definitions) {
      const required = existing?.fields.find((entry) => entry.fieldId === field.fieldId)?.required ?? field.required;
      const value = normalizedData[field.fieldId];
      if (required && (!value || ((multiOptionFieldTypes.has(field.type) || field.type === 'attachment') && value === '[]'))) {
        // B2: errors carry the field DISPLAY name, not only the id, so
        // API consumers and the UI can name the field to the user.
        errors.push({ field: field.fieldId, fieldName: field.name, message: 'Required field' });
      }
    }
    if (errors.length) throw new BadRequestException(errors);
    return normalizedData;
  }

  // Sample-guest write discipline (defense in depth on top of field ACL):
  // a guest submit may only carry structured values. Free-text field types
  // and attachments must arrive empty (create) or unchanged (update);
  // subtable rows are checked per child field the same way. Lookup refresh
  // never reaches here with client-supplied values (see persistUpdate).
  private async assertSampleGuestData(
    context: TenantContext, definitions: FieldDefinition[], data: RecordData,
    existing?: RecordData, existingTables?: Map<string, TableRow[]>,
  ) {
    if (!await isSampleGuest(context)) return;
    const byId = new Map(definitions.map((field) => [field.fieldId, field]));
    const errors: { field: string; message: string }[] = [];
    const reject = (fieldId: string) => errors.push({
      field: fieldId, message: 'サンプル環境のゲストが入力できるのは、プルダウン・数値・日付などの構造化項目のみです。テキストと添付ファイルは入力できません',
    });
    for (const [fieldId, value] of Object.entries(data)) {
      const field = byId.get(fieldId);
      if (!field) continue;
      if (existing && (existing[fieldId] ?? '') === value) continue;
      if (isFreeTextFieldType(field.type)) {
        if (value !== '') reject(fieldId);
      } else if (field.type === 'attachment') {
        if (value && value !== '[]') reject(fieldId);
      } else if (field.type === 'table' && field.table && value) {
        let rows: TableRow[] = [];
        try {
          const parsed: unknown = JSON.parse(value);
          if (Array.isArray(parsed)) rows = parsed as TableRow[];
        } catch { continue; }
        const children = new Map(field.table.fields.map((child) => [child.fieldId, child]));
        const prior = new Map((existingTables?.get(fieldId) ?? []).map((row) => [row.rowId, row.data]));
        for (const row of rows) {
          for (const [childId, childValue] of Object.entries(row.data ?? {})) {
            const child = children.get(childId);
            if (!child || !childValue) continue;
            if (prior.get(row.rowId)?.[childId] === childValue) continue;
            if (isFreeTextFieldType(child.type) || child.type === 'attachment') reject(fieldId);
          }
        }
      }
    }
    if (errors.length) throw new BadRequestException(errors);
  }

  private async validDirectoryValue(tx: TenantTransaction, context: TenantContext, type: string, id: string) {
    if (!id) return true;
    switch (type) {
      case 'user': {
        const [user] = await tx.select({ id: tenantMembers.userId }).from(tenantMembers).where(and(
          eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, id), isNull(tenantMembers.disabledAt),
        ));
        return Boolean(user);
      }
      case 'organization': {
        const [organization] = await tx.select({ id: organizations.id }).from(organizations).where(and(
          eq(organizations.tenantId, context.tenantId), eq(organizations.id, id),
        )).for('key share');
        return Boolean(organization);
      }
      case 'group': {
        const [group] = await tx.select({ id: memberGroups.id }).from(memberGroups).where(and(
          eq(memberGroups.tenantId, context.tenantId), eq(memberGroups.id, id),
        )).for('key share');
        return Boolean(group);
      }
      default: return true;
    }
  }

  async create(context: TenantContext, appId: string, input: z.infer<typeof createInput>, key?: string) {
    return withTenantTransaction(context, async (tx) => {
      const grant = await this.appSchema.writable(tx, context, appId, 'create');
      // Perfection A1(4): a never-published app (explicit marker, not the
      // version number) refuses FORMAL record writes through the record
      // API and points at test records instead. Internal funnels
      // (import / template initialisation / automation persistCreate)
      // are deliberately not gated here, per the finalized list.
      if (!grant.app.firstPublishedAt) {
        throw new ConflictException({
          code: 'APP_NOT_PUBLISHED',
          message: 'This application has not been published yet. Publish it first, or use test records while designing.',
        });
      }
      return this.persistCreate(tx, context, appId, input.data, grant, 'api', key, undefined, input.categoryIds);
    });
  }

  async persistCreate(
    tx: TenantTransaction, context: TenantContext, appId: string, input: RecordData,
    { app, access, fields }: Awaited<ReturnType<AppSchemaService['writable']>>,
    source: 'api' | 'import' | 'mail', key?: string, causation?: EventCausation, categoryIds?: string[],
    prevalidatedFileIds?: ReadonlySet<string>,
  ) {
    const schemaVersion = app.publishedSchemaVersion;
    if (categoryIds !== undefined) {
      const configuration = (await this.appSchema.getVersion(tx, context, appId, schemaVersion)).categoryConfiguration;
      assertCategoryAssignments(configuration, categoryIds);
    }
    this.assertEditable(access, input, fields);
    await this.assertVariantWrite(tx, context, appId, schemaVersion, access.principal, fields, input);
    if (source === 'api') await this.assertSampleGuestData(context, fields, input);
    const identity = { tenantId: context.tenantId, appId };
    const counterScope = and(eq(appCounters.tenantId, context.tenantId), eq(appCounters.appId, appId));
    if (key !== undefined) {
      // Serialize key lookup and insertion on the same per-app row used for number allocation.
      await tx.select({ appId: appCounters.appId }).from(appCounters).where(counterScope).for('update');
      const [previous] = await tx.select({ response: recordCreateKeys.response }).from(recordCreateKeys).where(and(
        eq(recordCreateKeys.tenantId, context.tenantId), eq(recordCreateKeys.appId, appId),
        eq(recordCreateKeys.userId, context.userId), eq(recordCreateKeys.key, key),
      ));
      if (previous) {
        await this.findRecord(tx, context, appId, previous.response.id);
        const oldFields = await this.appSchema.getFields(tx, context, appId, previous.response.schemaVersion);
        return this.visibleRecord({ ...access, formulaRefs: formulaReferences(oldFields) }, previous.response);
      }
    }

    const preserved = new Map<string, string>();
    const fieldData: RecordData = { ...input };
    if (source === 'import') {
      for (const field of fields) {
        if (field.autoNumber && Object.hasOwn(fieldData, field.fieldId)) {
          if (fieldData[field.fieldId]) preserved.set(field.fieldId, fieldData[field.fieldId]);
          delete fieldData[field.fieldId];
        }
      }
    }
    // R1-00: field defaults fill absent keys exactly once, here in the single
    // creation funnel shared by REST, CSV import and automation creates.
    const [tenant] = await tx.select({ timeZone: tenants.timeZone }).from(tenants)
      .where(eq(tenants.id, context.tenantId));
    applyFieldDefaults(fields, fieldData, tenant?.timeZone ?? 'Asia/Tokyo');
    const tables = await prepareTableRows(fields, fieldData, new Map(), true, (type, value) =>
      this.validDirectoryValue(tx, context, type, value));
    const data = await this.normalizeData(tx, context, appId, schemaVersion, fieldData);
    for (const field of fields) {
      const config = field.autoNumber;
      const supplied = preserved.get(field.fieldId);
      if (!config || (!config.enabled && supplied === undefined)) continue;
      const scope = numberScope(config, data);
      const number = await assignAutoNumber(tx, context, appId, field.fieldId, config, scope, supplied);
      if (number) data[field.fieldId] = number;
    }
    const references = await this.resolveLookups(tx, context, fields, data);
    calculateFields(fields, data, tables.replacements);
    const [counter] = await tx.update(appCounters).set({ lastValue: sql`${appCounters.lastValue} + 1` })
      .where(counterScope).returning({ recordNo: appCounters.lastValue });
    const initial = app.workflowEnabled ? await initialWorkflow(tx, identity) : undefined;
    const [row] = await tx.insert(records).values({
      ...identity, recordNo: counter.recordNo, schemaVersion, data, status: initial?.state.code,
      createdBy: context.userId, updatedBy: context.userId,
    }).returning();
    const record = serializeRecord(row);
    await replaceTableRows(tx, { ...identity, recordId: record.id }, tables.replacements);
    if (categoryIds !== undefined) {
      await replaceRecordCategories(tx, context, appId, record.id, categoryIds);
      record.categoryIds = categoryIds;
    } else {
      const configuration = (await this.appSchema.getVersion(tx, context, appId, schemaVersion)).categoryConfiguration;
      if (configuration.enabled) record.categoryIds = [];
    }
    await this.saveLookupReferences(tx, context, record, references);
    await this.reserveUniqueValues(tx, context, record);
    await this.reconcileFiles(tx, context, record, tables.replacements, prevalidatedFileIds, 'create');
    await projectSearchValues(tx, context, record, fields);
    await enqueueSearchEvent(tx, context.tenantId, 'record', appId, record.id);
    const eventId = await writeRecordEvent(tx, context, record, 'created', [...fieldChanges({}, data), ...tables.changes], source, undefined, causation);
    if (initial) await attachInitialWorkflow(tx, context.tenantId, record, initial, eventId);
    await this.notifications.recordEvent(tx, context, record, eventId, { source, trigger: 'created', schemaVersion,
      stateCode: initial?.state.code });
    if (key !== undefined) {
      await tx.insert(recordCreateKeys).values({
        ...identity, userId: context.userId, key, recordId: record.id,
        response: { ...record, data: { ...record.data, ...Object.fromEntries(
          [...tables.replacements].map(([id, rows]) => [id, JSON.stringify(rows)]),
        ) } },
      });
    }
    if (source === 'import') return this.visibleRecord(access, record);
    if (access.acl.record.some(({ action }) => action === 'view')) {
      return this.findRecord(tx, context, appId, record.id);
    }
    return this.withTableRows(tx, context, this.visibleRecord(access, record), access);
  }

  // Gate 2 decision (GATE2-REPORT.md): grouped subtable CSV import uses REPLACE
  // semantics per table field present in the file — the file's grouped rows become
  // that table's rows, so an export → import round trip is idempotent.
  async replaceImportedRows(tx: TenantTransaction, context: TenantContext, appId: string, recordNo: string, tables: RecordData) {
    const { access } = await this.appSchema.access(tx, context, appId, 'edit');
    const [entry] = await tx.select({ id: records.id }).from(records).where(and(eq(records.tenantId, context.tenantId),
      eq(records.appId, appId), eq(records.recordNo, BigInt(recordNo)), isNull(records.deletedAt),
      this.authorization.recordScope(access, 'view'), this.authorization.recordScope(access, 'edit')));
    if (!entry) throw new BadRequestException('No visible editable parent matches record number ' + recordNo);
    const current = await this.findRecord(tx, context, appId, entry.id, 'edit', false, true);
    const definitions = await this.appSchema.getFields(tx, context, appId, current.schemaVersion);
    const tableIds = Object.keys(tables);
    const aggregateTables = formulaTableIds(definitions);
    const before = await this.readTableRows(tx, context, appId, entry.id, [...new Set([...tableIds, ...aggregateTables])]);
    const candidate: RecordData = {};
    for (const fieldId of tableIds) {
      const table = definitions.find((field) => field.fieldId === fieldId)?.table;
      if (!table || !access.types.has(fieldId)) throw new BadRequestException('The parent record does not use this subtable');
      if (!this.authorization.editable(access, fieldId)) throw new ForbiddenException('无权限');
      const writable = new Set(table.fields.filter(({ type }) => type !== 'calculation').map((field) => field.fieldId));
      const incoming = (JSON.parse(tables[fieldId]) as TableRow[]).map(({ rowId, data }) => ({
        rowId, data: Object.fromEntries(Object.entries(data).filter(([id]) => writable.has(id))),
      }));
      candidate[fieldId] = JSON.stringify(incoming);
    }
    const { replacements, changes } = await prepareTableRows(definitions, candidate, before, false, (type, value) =>
      this.validDirectoryValue(tx, context, type, value));
    const scope = { tenantId: context.tenantId, appId, recordId: entry.id };
    const data = { ...current.data };
    if (aggregateTables.length) calculateFields(definitions, data, new Map([...before, ...replacements]));
    const [updated] = await tx.update(records).set({ ...(aggregateTables.length && { data }), revision: sql`${records.revision} + 1`,
      updatedBy: context.userId, updatedAt: sql`clock_timestamp()` }).where(and(eq(records.tenantId, scope.tenantId),
      eq(records.appId, scope.appId), eq(records.id, scope.recordId), eq(records.revision, current.revision))).returning();
    if (!updated) throw new ConflictException('The parent record changed. Run preflight again.');
    await replaceTableRows(tx, scope, replacements);
    await this.reconcileFiles(tx, context, serializeRecord(updated), replacements, undefined, 'update');
    await writeRecordEvent(tx, context, serializeRecord(updated), 'updated', [...fieldChanges(current.data, data), ...changes], 'import');
    await enqueueSearchEvent(tx, context.tenantId, 'record', appId, entry.id);
  }

  async get(context: TenantContext, appId: string, recordId: string) {
    return withTenantTransaction(context, (tx) => this.findRecord(tx, context, appId, recordId));
  }

  private async findRecord(
    tx: TenantTransaction, context: TenantContext, appId: string, recordId: string,
    action: RecordAction = 'view', deleted = false, raw = false,
  ) {
    const { access, app } = await this.appSchema.access(tx, context, appId, 'view').catch((error: unknown) => {
      if (error instanceof NotFoundException) throw new NotFoundException();
      throw error;
    });
    const [row] = await tx.select({
      id: records.id, tenantId: records.tenantId, appId: records.appId, recordNo: records.recordNo,
      schemaVersion: records.schemaVersion, revision: records.revision, status: records.status,
      createdAt: records.createdAt, createdBy: records.createdBy, updatedAt: records.updatedAt,
      updatedBy: records.updatedBy, deletedAt: records.deletedAt, deletedBy: records.deletedBy,
      importJobId: records.importJobId, sourceActorId: records.sourceActorId,
      sourceActorName: records.sourceActorName, sourceTimestamp: records.sourceTimestamp,
      sourceRecordNo: records.sourceRecordNo,
      data: raw ? records.data : this.authorization.projection(access),
    }).from(records).where(and(
      eq(records.tenantId, context.tenantId), eq(records.appId, appId), eq(records.id, recordId),
      deleted ? sql`${records.deletedAt} IS NOT NULL` : isNull(records.deletedAt),
      this.authorization.recordScope(access, 'view'),
      action !== 'view' ? this.authorization.recordScope(access, action) : undefined,
    ));
    if (!row) {
      const hasRecordRules = access.acl.record.some((rule) => rule.action === 'view' || rule.action === action);
      throw new NotFoundException(hasRecordRules ? '无权限' : undefined);
    }
    const record = serializeRecord(row);
    // Migration provenance (contracts 4 SS4.5.3): a restored record is visibly
    // marked as migration-sourced, never disguised as locally created.
    if (row.importJobId) {
      record.migration = {
        importJobId: row.importJobId, sourceActorId: row.sourceActorId,
        sourceActorName: row.sourceActorName, sourceTimestamp: row.sourceTimestamp,
        sourceRecordNo: row.sourceRecordNo,
      };
    }
    // P4-T1: categoryIds is an additive response key — present when the
    // app's categories are enabled or the record carries assignments, so
    // applications that never use categories keep the legacy shape.
    // P4 fix batch (C2) semantic lock: absence means "not provided by
    // this compatibility response", never proof of an empty assignment
    // set ([] is the explicit empty set), and the property must never
    // be used as an authorization signal.
    const assignedIds = (await recordCategoryIds(tx, context, appId, [record.id])).get(record.id);
    const categoriesEnabled = (await this.appSchema.getVersion(tx, context, appId, app.publishedSchemaVersion))
      .categoryConfiguration.enabled;
    if (categoriesEnabled || assignedIds?.length) record.categoryIds = assignedIds ?? [];
    return raw || deleted ? record : this.withTableRows(tx, context, record, access);  }

  private async readTableRows(tx: TenantTransaction, context: TenantContext, appId: string, recordId: string, ids: string[]) {
    const result = new Map<string, TableRow[]>();
    if (!ids.length) return result;
    const rows = await tx.select({ fieldId: recordTableRows.fieldId, rowId: recordTableRows.rowId, data: recordTableRows.data })
      .from(recordTableRows).where(and(tableRowScope({ tenantId: context.tenantId, appId, recordId }),
        inArray(recordTableRows.fieldId, ids))).orderBy(recordTableRows.rowOrder);
    for (const { fieldId, ...row } of rows) {
      const existing = result.get(fieldId);
      if (existing) existing.push(row);
      else result.set(fieldId, [row]);
    }
    return result;
  }

  private async withTableRows(tx: TenantTransaction, context: TenantContext, record: RecordResponse, access: RecordAccess) {
    const ids = [...access.types].filter(([id, type]) => type === 'table' &&
      this.authorization.fieldDecision(access, id, 'view').allowed).map(([id]) => id);
    const rows = await this.readTableRows(tx, context, record.appId, record.id, ids);
    for (const id of ids) record.data[id] = JSON.stringify(rows.get(id) ?? []);
    return record;
  }

  private visibleRecord(access: RecordAccess, record: RecordResponse): RecordResponse {
    return { ...record, data: Object.fromEntries(Object.entries(record.data).filter(([id]) =>
      access.types.has(id) && this.authorization.fieldDecision(access, id, 'view').allowed)) };
  }

  // B2-W4: `restoring` is set only by the internal history-restore path, which
  // writes back system-recorded Lookup snapshot values; user writes never set
  // it, so a direct write to a snapshot field stays a 400. Field edit ACL is
  // enforced for every written field either way.
  /**
   * J1 write-path enforcement (brief 8 C5): when a form variant
   * resolves for the caller, payload keys writing fields outside the
   * variant are refused with the same 403 shape as a field ACL
   * denial. Inert unless the gate is usable for the caller and a
   * variant matches, so non-variant traffic is unchanged. History
   * restores skip it (restoreMeta): a restore is a system operation,
   * not variant-form input.
   */
  private async assertVariantWrite(
    tx: TenantTransaction, context: TenantContext, appId: string, version: number,
    principal: VariantPrincipal, fields: FieldDefinition[], data: RecordData,
  ) {
    const variant = await resolveFormVariant(tx, this.featureGates, context, appId, version, principal);
    if (!variant) return null;
    if (variantDisallowedKeys(variant, fields, data).length) throw new ForbiddenException('无权限');
    return variant;
  }

  private assertEditable(access: RecordAccess, data: RecordData, definitions: FieldDefinition[], restoring = false) {
    const targets = lookupTargets(definitions);
    for (const id of Object.keys(data)) {
      if (targets.has(id) && !restoring) throw new BadRequestException([{ field: id, message: 'Lookup snapshot fields are read-only' }]);
      if (!this.authorization.editable(access, id)) throw new ForbiddenException('无权限');
    }
  }

  async update(context: TenantContext, appId: string, recordId: string, input: z.infer<typeof updateInput> | SingleFieldUpdate | { revision: number; lookupFieldId: string; confirmation: string }) {
    return withTenantTransaction(context, (tx) => this.persistUpdate(tx, context, appId, recordId, input));
  }

  /**
   * R1-07 history restore: rebuilds the record's field values as of a past
   * revision — top-level values from that event's snapshot, subtable rows by
   * replaying the recorded row changes forward — then applies them through
   * the normal update pipeline as a new 'restored' event. Workflow state is
   * untouched.
   */
  async restoreToRevision(context: TenantContext, appId: string, recordId: string,
    input: { revision: number; targetRevision: number }) {
    return withTenantTransaction(context, async (tx) => {
      const current = await this.findRecord(tx, context, appId, recordId, 'edit', false, true);
      const scope = and(eq(recordEvents.tenantId, context.tenantId), eq(recordEvents.appId, appId),
        eq(recordEvents.recordId, recordId));
      const [target] = await tx.select({ snapshotData: recordEvents.historySnapshot, schemaVersion: recordEvents.schemaVersion })
        .from(recordEvents)
        .where(and(scope, eq(recordEvents.recordRevision, input.targetRevision)));
      if (!target) throw new NotFoundException('History version not found');
      // R7-B (N5): a revision created while history recording was disabled
      // has no recorded version -- there is nothing to restore to.
      if (target.snapshotData === null || target.snapshotData === undefined) throw new BadRequestException(
        'This history version was not recorded because history recording was disabled for the application at that time');
      // R7-B (N5): an unrecorded change after the target version must never
      // be silently overwritten by a restore. Comment events do not change
      // field values and never block a restore.
      const laterUnrecorded = await tx.select({ kind: recordEvents.kind }).from(recordEvents)
        .where(and(scope, gt(recordEvents.recordRevision, input.targetRevision),
          isNull(recordEvents.historySnapshot)));
      if (laterUnrecorded.some(({ kind }) => kind !== 'comment-created' && kind !== 'comment-deleted')) {
        throw new ConflictException(
          'This record changed while history recording was disabled; restoring this version would overwrite unrecorded changes');
      }
      // GPT P0-01: restore is all-or-nothing. Field definitions are read as
      // of the target revision; a field (or subtable child) that has since
      // been deleted or changed type makes the version NOT fully restorable
      // and the restore fails loudly instead of silently dropping values.
      const definitions = await this.appSchema.getFields(tx, context, appId, target.schemaVersion);
      const nowDefinitions = await this.appSchema.getFields(tx, context, appId, current.schemaVersion);
      const nowById = new Map(nowDefinitions.map((field) => [field.fieldId, field]));
      const drift: string[] = [];
      for (const field of definitions) {
        if (!isRecordInput(field.type)) continue;
        const now = nowById.get(field.fieldId);
        if (!now || now.type !== field.type) { drift.push(field.name); continue; }
        if (field.type === 'table') {
          const nowChildren = new Map((now.table?.fields ?? []).map((child) => [child.fieldId, child]));
          for (const child of field.table?.fields ?? []) {
            const nowChild = nowChildren.get(child.fieldId);
            if (!nowChild || nowChild.type !== child.type) drift.push(field.name + '/' + child.name);
          }
        }
      }
      if (drift.length) throw new BadRequestException(
        'This history version cannot be restored completely because these fields were deleted or changed type: ' +
        drift.join(', '));
      const data: RecordData = {};
      for (const field of definitions) {
        if (!isRecordInput(field.type) || field.formula || nowById.get(field.fieldId)?.formula || field.type === 'table') continue;
        if (Object.hasOwn(target.snapshotData, field.fieldId)) data[field.fieldId] = target.snapshotData[field.fieldId];
      }
      const tableFields = definitions.filter(({ type }) => type === 'table');
      if (tableFields.length) {
        const events = await tx.select({ changes: recordEvents.changes }).from(recordEvents)
          .where(and(scope, lte(recordEvents.recordRevision, input.targetRevision)))
          .orderBy(recordEvents.recordRevision);
        for (const field of tableFields) {
          const rows: { rowId: string; data: RecordData }[] = [];
          const byId = new Map<string, { rowId: string; data: RecordData }>();
          const insertAt = (row: { rowId: string; data: RecordData }, position: string | null | undefined) => {
            const index = Math.max(0, Math.min(Number(position ?? rows.length + 1) - 1, rows.length));
            rows.splice(index, 0, row);
          };
          for (const event of events) {
            for (const change of event.changes) {
              if (change.fieldId !== field.fieldId || !change.rowId) continue;
              if (change.rowChange === 'added') {
                if (byId.has(change.rowId)) continue;
                const row = { rowId: change.rowId, data: {} as RecordData };
                byId.set(change.rowId, row);
                insertAt(row, change.newValue);
              } else if (change.rowChange === 'removed') {
                const row = byId.get(change.rowId);
                if (row) { rows.splice(rows.indexOf(row), 1); byId.delete(change.rowId); }
              } else if (change.rowChange === 'moved') {
                const row = byId.get(change.rowId);
                if (row) { rows.splice(rows.indexOf(row), 1); insertAt(row, change.newValue); }
              } else if (change.childFieldId) {
                const row = byId.get(change.rowId);
                if (row) {
                  if (change.newValue === null) delete row.data[change.childFieldId];
                  else row.data[change.childFieldId] = change.newValue;
                }
              }
            }
          }
          const childIds = new Set(field.table!.fields.map(({ fieldId }) => fieldId));
          data[field.fieldId] = JSON.stringify(rows.map((row) => ({
            rowId: row.rowId,
            data: Object.fromEntries(Object.entries(row.data).filter(([id]) => childIds.has(id))),
          })));
        }
      }
      // GPT P0-01: every attachment the target version references — top-level
      // and inside subtable rows — must still exist and be in a referencable
      // state. A purged or deleted file fails the whole restore before any
      // write; the ids double as the reconcile allowlist for re-referencing
      // files from this record's own history.
      const wanted = new Set<string>();
      for (const field of definitions) {
        if (field.type === 'attachment') {
          for (const id of JSON.parse(data[field.fieldId] || '[]') as string[]) wanted.add(id);
        } else if (field.type === 'table') {
          const attachmentChildren = (field.table?.fields ?? []).filter((child) => child.type === 'attachment');
          if (!attachmentChildren.length) continue;
          const rows = JSON.parse(data[field.fieldId] || '[]') as { data: RecordData }[];
          for (const row of rows) {
            for (const child of attachmentChildren) {
              for (const id of JSON.parse(row.data[child.fieldId] || '[]') as string[]) wanted.add(id);
            }
          }
        }
      }
      if (wanted.size) {
        // A released file is DELETED but its row and bytes survive until the
        // retention purge; only a missing row means truly unrecoverable.
        const found = await tx.select({ id: files.id, name: files.name, state: files.state }).from(files)
          .where(and(eq(files.tenantId, context.tenantId), eq(files.appId, appId), inArray(files.id, [...wanted])));
        const byId = new Map(found.map((file) => [file.id, file]));
        const missing = [...wanted].filter((id) => !byId.has(id));
        if (missing.length) throw new BadRequestException(
          'This history version cannot be restored because these attachments are no longer available: ' +
          missing.map((id) => byId.get(id)?.name ?? id).join(', '));
      }
      return this.persistUpdate(tx, context, appId, recordId,
        { revision: input.revision, data }, undefined, 'restored',
        { targetRevision: input.targetRevision, restorableFileIds: wanted,
          targetFieldIds: new Set(definitions.map(({ fieldId }) => fieldId)) });
    });
  }

  /**
   * R1-06: computes the prefilled values for a record action button. Nothing
   * is written — the client opens the target app's create form with these
   * values and the user confirms there. Source values come only from fields
   * the caller may view; the caller must hold create access on the target.
   */
  async prepareAction(context: TenantContext, appId: string, recordId: string, actionId: string) {
    return withTenantTransaction(context, async (tx) => {
      const { app, fields, access } = await this.appSchema.access(tx, context, appId, 'view');
      const record = await this.findRecord(tx, context, appId, recordId);
      const actions = (await this.appSchema.getVersion(tx, context, appId, app.publishedSchemaVersion)).actions;
      const action = actions.find(({ id }) => id === actionId);
      if (!action) throw new NotFoundException('Action not found');
      await this.appSchema.access(tx, context, action.targetAppId, 'create');
      const visible = new Set(fields
        .filter(({ fieldId }) => this.authorization.fieldDecision(access, fieldId, 'view').allowed)
        .map(({ fieldId }) => fieldId));
      const data: RecordData = {};
      for (const mapping of action.mappings) {
        if (mapping.source.kind === 'constant') {
          data[mapping.targetFieldId] = mapping.source.value;
        } else if (visible.has(mapping.source.fieldId) && record.data[mapping.source.fieldId] !== undefined) {
          data[mapping.targetFieldId] = record.data[mapping.source.fieldId];
        }
      }
      return { targetAppId: action.targetAppId, data };
    });
  }

  // P3-B: transaction-scoped update core shared by the HTTP path and the
  // automation engine, which supplies the delegated grant-approver context
  // plus the causation quintuple for the emitted record event.
  async persistUpdate(tx: TenantTransaction, context: TenantContext, appId: string, recordId: string,
    input: z.infer<typeof updateInput> | SingleFieldUpdate | { revision: number; lookupFieldId: string; confirmation: string },
    causation?: EventCausation, eventKind: 'updated' | 'restored' = 'updated',
    restoreMeta?: { targetRevision: number; restorableFileIds: ReadonlySet<string>; targetFieldIds: ReadonlySet<string> }) {
      const { app, access, fields } = await this.appSchema.writable(tx, context, appId, 'edit');
      const current = await this.findRecord(tx, context, appId, recordId, 'edit', false, true);
      if (current.revision !== input.revision) this.rejectRevision(this.visibleRecord(access, current));
      const definitions = await this.appSchema.getFields(tx, context, appId, current.schemaVersion);
      const inputTypes = new Map(definitions.filter(({ formula }) => !formula).map(({ fieldId, type }) => [fieldId, type]));
      let candidate: RecordData;
      if ('lookupFieldId' in input) {
        candidate = { ...current.data };
      } else if ('fieldId' in input) {
        const type = inputTypes.get(input.fieldId);
        if (!type || type === 'table' || !isRecordInput(type)) throw new BadRequestException([{ field: input.fieldId, message: 'Field is not writable in this record version' }]);
        this.assertEditable(access, { [input.fieldId]: input.value ?? '' }, definitions);
        await this.assertVariantWrite(tx, context, appId, app.publishedSchemaVersion, access.principal,
          definitions, { [input.fieldId]: input.value ?? '' });
        await this.assertSampleGuestData(context, definitions, { [input.fieldId]: input.value ?? '' }, current.data);
        candidate = Object.fromEntries(Object.entries(current.data).filter(([id]) => isRecordInput(inputTypes.get(id))));
        if (input.value === null) delete candidate[input.fieldId];
        else candidate[input.fieldId] = input.value;
      } else {
        this.assertEditable(access, input.data, definitions, restoreMeta !== undefined);
        const variantRow = restoreMeta ? null : await this.assertVariantWrite(tx, context, appId,
          app.publishedSchemaVersion, access.principal, definitions, input.data);
        const guestTableIds = definitions.filter((field) => field.type === 'table' && Object.hasOwn(input.data, field.fieldId))
          .map(({ fieldId }) => fieldId);
        const guestTables = guestTableIds.length
          ? await this.readTableRows(tx, context, appId, recordId, guestTableIds) : undefined;
        await this.assertSampleGuestData(context, definitions, input.data, current.data, guestTables);
        const retained = Object.fromEntries(Object.entries(current.data).filter(([id]) =>
          !this.authorization.editable(access, id) && isRecordInput(inputTypes.get(id))));
        candidate = { ...retained, ...input.data };
        if (variantRow) {
          // J1 (C5): fields outside the resolved variant are not part
          // of this form, so a full update through it must preserve
          // their stored values exactly like fields the caller cannot
          // edit -- the payload was already refused any outside key.
          const allowed = variantFieldIds(variantRow.layout);
          for (const field of definitions) {
            if (!isRecordInput(field.type) || field.formula || allowed.has(field.fieldId)) continue;
            if (candidate[field.fieldId] === undefined && current.data[field.fieldId] !== undefined) {
              candidate[field.fieldId] = current.data[field.fieldId];
            }
          }
        }
      }
      const targets = lookupTargets(definitions);
      // B2-W4: a restore carries the target version's recorded snapshot
      // values; they are set aside here and written back verbatim after
      // lookup resolution, never re-derived from today's source data.
      const restoredSnapshots = restoreMeta && 'data' in input
        ? new Map(Object.entries(input.data).filter(([id]) => targets.has(id))) : undefined;
      for (const id of targets) delete candidate[id];
      const refresh = 'lookupFieldId' in input ? await this.refreshValues(tx, context, current, definitions, access, input.lookupFieldId) : undefined;
      if (refresh && 'lookupFieldId' in input &&
        await this.external.binding(tx, context, refresh.field.lookup!.appId)) {
        // X-W5 (U-12): refreshing a lookup from an external application
        // would copy external values into this record. External lookup
        // values are resolved live at read time and are never copied.
        throw new BadRequestException('Lookup values from an external application are resolved live and cannot be copied into the record');
      }
      if (refresh && 'lookupFieldId' in input && input.confirmation !== refresh.confirmation) {
        throw new ConflictException('Lookup values changed. Preview again before confirming.');
      }
      const tableIds = definitions.filter((field) => field.table && Object.hasOwn(candidate, field.fieldId)).map(({ fieldId }) => fieldId);
      const before = await this.readTableRows(tx, context, appId, recordId, [...new Set([...tableIds, ...formulaTableIds(definitions)])]);
      const tables = await prepareTableRows(definitions, candidate, before, false, (type, value) =>
        this.validDirectoryValue(tx, context, type, value));
      const categoryIds = 'data' in input ? (input as z.infer<typeof updateInput>).categoryIds : undefined;
      if (categoryIds !== undefined) {
        const configuration = (await this.appSchema.getVersion(tx, context, appId, app.publishedSchemaVersion)).categoryConfiguration;
        assertCategoryAssignments(configuration, categoryIds);
      }
      const data = refresh ? { ...current.data } :
        await this.normalizeData(tx, context, appId, current.schemaVersion, candidate, { data: current.data, fields });
      if (!refresh) {
        // Perfection A1(2): a publish that turned a field required only
        // WARNS about existing records that lack a value; the debt is
        // collected here -- the record's next edit-save (full, single
        // field, batch or API, all of which funnel through this method)
        // must fill every field the PUBLISHED schema marks required.
        const publishedFields = await this.appSchema.getFields(tx, context, appId, app.publishedSchemaVersion);
        const recordVersionById = new Map(definitions.map((field) => [field.fieldId, field]));
        const missing = publishedFields.filter((field) => {
          const own = recordVersionById.get(field.fieldId);
          if (!field.required || !own || own.type !== field.type || field.formula || !isRecordInput(field.type)) return false;
          const value = data[field.fieldId];
          return !value || ((multiOptionFieldTypes.has(field.type) || field.type === 'attachment') && value === '[]');
        });
        if (missing.length) {
          throw new BadRequestException(missing.map((field) => ({
            field: field.fieldId, fieldName: field.name, message: 'Required field',
          })));
        }
      }
      const references = refresh ? [] : await this.resolveLookups(tx, context, definitions, data, current.data, fields);
      if (refresh) this.copyLookupValues(refresh.field, refresh.source.data, data, fields);
      if (restoreMeta && restoredSnapshots) {
        // Snapshot fields defined at the target version get exactly the value
        // recorded then; one recorded empty is cleared, mirroring how restore
        // treats every other editable field absent from the snapshot.
        for (const id of targets) {
          if (!restoreMeta.targetFieldIds.has(id)) continue;
          const value = restoredSnapshots.get(id);
          if (value !== undefined) data[id] = value;
          else if (this.authorization.editable(access, id)) delete data[id];
        }
      }
      for (const [id, value] of Object.entries(current.data)) {
        if (inputTypes.get(id) === 'autoNumber') data[id] = value;
      }
      calculateFields(definitions, data, new Map([...before, ...tables.replacements]));
      const [row] = await tx.update(records).set({
        data, revision: sql`${records.revision} + 1`, updatedBy: context.userId, updatedAt: sql`clock_timestamp()`,
      }).where(and(
        eq(records.tenantId, context.tenantId), eq(records.appId, appId), eq(records.id, recordId),
        eq(records.revision, input.revision), isNull(records.deletedAt),
      )).returning();
      if (!row) this.rejectRevision(await this.findRecord(tx, context, appId, recordId));
      const updated = serializeRecord(row);
      await replaceTableRows(tx, { tenantId: context.tenantId, appId, recordId }, tables.replacements);
      if (categoryIds !== undefined) await replaceRecordCategories(tx, context, appId, recordId, categoryIds);
      await this.saveLookupReferences(tx, context, updated, references);
      await tx.delete(recordUniqueValues).where(this.uniqueValuesScope(context, appId, recordId));
      await this.reserveUniqueValues(tx, context, updated);
      await this.reconcileFiles(tx, context, updated, tables.replacements, restoreMeta?.restorableFileIds, 'update');
      await projectSearchValues(tx, context, updated, definitions);
      await enqueueSearchEvent(tx, context.tenantId, 'record', appId, updated.id);
      const eventId = await writeRecordEvent(tx, context, updated, refresh ? 'lookup-refetched' : eventKind,
        [...fieldChanges(current.data, data), ...tables.changes], 'api', undefined, causation,
        restoreMeta?.targetRevision);
      await this.notifications.recordEvent(tx, context, updated, eventId, {
        source: 'api', trigger: 'updated', schemaVersion: app.publishedSchemaVersion,
      });
      return this.findRecord(tx, context, appId, recordId);
  }

  private copyLookupValues(field: FieldDefinition, source: RecordData, data: RecordData, destinations: FieldDefinition[]) {
    for (const { sourceFieldId, targetFieldId } of field.lookup!.copies) {
      const value = source[sourceFieldId];
      const destination = destinations.find(({ fieldId }) => fieldId === targetFieldId);
      if (value && destination?.attributes?.selectorCandidates &&
          normalizeValue(destination.type, value, destination.options, destination.attributes) === undefined) {
        throw new BadRequestException([{ field: targetFieldId, message: `Invalid ${destination.type} value` }]);
      }
      if (value === undefined) delete data[targetFieldId];
      else data[targetFieldId] = value;
    }
  }

  private async resolveLookups(tx: TenantTransaction, context: TenantContext, fields: FieldDefinition[],
    data: RecordData, previous?: RecordData, destinations = fields,
  ) {
    const references: { fieldId: string; targetAppId: string; targetRecordId: string }[] = [];
    for (const field of fields) {
      const config = field.lookup;
      if (!config) continue;
      const key = data[config.localKeyFieldId];
      if (previous?.[config.localKeyFieldId] === key && previous) {
        for (const { targetFieldId } of config.copies) {
          if (previous[targetFieldId] !== undefined) data[targetFieldId] = previous[targetFieldId];
        }
        continue;
      }
      // X-W5 (U-12): a lookup whose source is an external application is
      // validated LIVE (the key must currently resolve on the external
      // side) but NEVER copied: no snapshot values are written into this
      // record and no record_references row is stored (the external key
      // is not a SuzuBase record id). Display resolution stays live via
      // previewLookup / referenceSearch / relatedRecords.
      const externalBinding = await this.external.binding(tx, context, config.appId);
      if (externalBinding) {
        const source = key && await this.query.lookupSource(tx, context, config, { key });
        if (!source && (key || previous?.[config.localKeyFieldId])) {
          throw new BadRequestException([{ field: config.localKeyFieldId, message: 'No visible record matches this lookup key' }]);
        }
        continue;
      }
      const source = key && await this.query.lookupSource(tx, context, config, { key });
      if (!source && (key || previous?.[config.localKeyFieldId])) {
        throw new BadRequestException([{ field: config.localKeyFieldId, message: 'No visible record matches this lookup key' }]);
      }
      if (!source) continue;
      this.copyLookupValues(field, source.data, data, destinations);
      references.push({ fieldId: field.fieldId, targetAppId: config.appId, targetRecordId: source.id });
    }
    return references;
  }

  private async saveLookupReferences(tx: TenantTransaction, context: TenantContext, record: RecordResponse,
    references: { fieldId: string; targetAppId: string; targetRecordId: string }[],
  ) {
    if (!references.length) return;
    const identity = { tenantId: context.tenantId, appId: record.appId, recordId: record.id };
    for (const reference of references) {
      await tx.insert(recordReferences).values({ ...identity, ...reference }).onConflictDoUpdate({
        target: [recordReferences.tenantId, recordReferences.appId, recordReferences.recordId, recordReferences.fieldId],
        set: { targetAppId: reference.targetAppId, targetRecordId: reference.targetRecordId },
      });
    }
  }

  private lookupField(definitions: FieldDefinition[], access: RecordAccess, fieldId: string) {
    const field = definitions.find((field) => field.fieldId === fieldId);
    if (!field?.lookup || !this.authorization.fieldDecision(access, fieldId, 'view').allowed ||
        !this.authorization.editable(access, field.lookup.localKeyFieldId)) throw new NotFoundException('无权限');
    return { ...field, lookup: field.lookup };
  }

  private lookupChanges(definitions: FieldDefinition[], access: RecordAccess, field: FieldDefinition, before: RecordData, source: RecordData) {
    return field.lookup!.copies.filter(({ targetFieldId }) =>
      access.types.has(targetFieldId) && this.authorization.fieldDecision(access, targetFieldId, 'view').allowed)
      .map(({ sourceFieldId, targetFieldId }) => ({
        fieldId: targetFieldId, name: definitions.find(({ fieldId }) => fieldId === targetFieldId)?.name,
        current: before[targetFieldId] ?? null, incoming: source[sourceFieldId] ?? null,
      }));
  }

  /** XW5-P3-2: an external lookup source failing in any §4.3 category
   * (unreachable, timeout, auth, ...) must surface WITH its category,
   * not as an unmapped 500. The preview paths convert an escaping
   * ExternalCallFailure through the shared mapping; every other error
   * passes through untouched. */
  private async mapExternalFailure<T>(run: Promise<T>): Promise<T> {
    try { return await run; } catch (error) {
      if (error instanceof ExternalCallFailure) throw externalFailureToHttp(error);
      throw error;
    }
  }

  async previewLookup(context: TenantContext, appId: string, fieldId: string, rawKey: string, recordId?: string) {
    return this.mapExternalFailure(withTenantTransaction(context, async (tx) => {
      const { app, access } = await this.appSchema.writable(tx, context, appId, recordId ? 'edit' : 'create');
      const record = recordId ? await this.findRecord(tx, context, appId, recordId, 'edit') : undefined;
      const definitions = await this.appSchema.getFields(tx, context, appId, record?.schemaVersion ?? app.publishedSchemaVersion);
      const field = this.lookupField(definitions, access, fieldId);
      const local = definitions.find(({ fieldId }) => fieldId === field.lookup.localKeyFieldId)!;
      const key = normalizeValue(local.type, rawKey, local.options);
      const source = key && await this.query.lookupSource(tx, context, field.lookup, { key });
      if (!source) throw new BadRequestException('No visible record matches this lookup key');
      return { changes: this.lookupChanges(definitions, access, field, record?.data ?? {}, source.data) };
    }));
  }

  async relatedRecords(context: TenantContext, appId: string, recordId: string, fieldId: string, after?: string) {
    return withTenantTransaction(context, async (tx) => {
      const record = await this.findRecord(tx, context, appId, recordId);
      // B2-W5: a related field is a live query, not stored record data, so its
      // definition comes from the published schema -- a record created before
      // the field was added still lists its matches. The local key value is
      // still read from the record's own data; unknown or unviewable fields
      // keep the masked 404.
      const { access, fields: definitions } = await this.appSchema.access(tx, context, appId, 'view');
      const config = definitions.find((field) => field.fieldId === fieldId)?.related;
      if (!config || [fieldId, config.localFieldId].some((id) =>
        !access.types.has(id) || !this.authorization.fieldDecision(access, id, 'view').allowed)) {
        throw new NotFoundException('无权限');
      }
      return this.query.relatedPage(tx, context, config, record.data, after);
    });
  }

  async referenceSearch(context: TenantContext, appId: string, input: z.infer<typeof lookupSearchInput>) {
    return withTenantTransaction(context, async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = '1500ms'`);
      const { app, access } = await this.appSchema.writable(tx, context, appId, input.recordId ? 'edit' : 'create');
      const record = input.recordId ? await this.findRecord(tx, context, appId, input.recordId, 'edit') : undefined;
      const fields = await this.appSchema.getFields(tx, context, appId, record?.schemaVersion ?? app.publishedSchemaVersion);
      const { lookup } = this.lookupField(fields, access, input.fieldId);
      return this.query.referencePage(tx, context, lookup.appId, lookup,
        { fieldId: lookup.keyFieldId, value: input.query, prefix: true }, 20, input.after);
    });
  }

  private async refreshValues(tx: TenantTransaction, context: TenantContext, record: RecordResponse,
    definitions: FieldDefinition[], access: RecordAccess, fieldId: string,
  ) {
    const field = this.lookupField(definitions, access, fieldId);
    // X-W5 (U-12): external lookup sources hold no reference row and no
    // snapshot; the preview resolves the CURRENT external values live by
    // key. Applying them (the refresh POST) is refused in persistUpdate:
    // external values are never copied into a record.
    const externalBinding = await this.external.binding(tx, context, field.lookup.appId);
    if (externalBinding) {
      const key = record.data[field.lookup.localKeyFieldId];
      const source = key && await this.query.lookupSource(tx, context, field.lookup, { key });
      if (!source) throw new NotFoundException('无权限');
      const changes = this.lookupChanges(definitions, access, field, record.data, source.data);
      const confirmation = createHash('sha256').update(JSON.stringify([
        context.tenantId, context.userId, record.appId, record.id, record.revision, fieldId, source.id, source.revision, changes,
      ])).digest('hex');
      return { field, source, changes, confirmation };
    }
    const [reference] = await tx.select().from(recordReferences).where(and(
      eq(recordReferences.tenantId, context.tenantId), eq(recordReferences.appId, record.appId),
      eq(recordReferences.recordId, record.id), eq(recordReferences.fieldId, fieldId),
    ));
    const source = reference && reference.targetAppId === field.lookup.appId &&
      await this.query.lookupSource(tx, context, field.lookup, { recordId: reference.targetRecordId });
    if (!source) throw new NotFoundException('无权限');
    const changes = this.lookupChanges(definitions, access, field, record.data, source.data);
    const confirmation = createHash('sha256').update(JSON.stringify([
      context.tenantId, context.userId, record.appId, record.id, record.revision, fieldId, source.id, source.revision, changes,
    ])).digest('hex');
    return { field, source, changes, confirmation };
  }

  async previewRefresh(context: TenantContext, appId: string, recordId: string, fieldId: string) {
    return this.mapExternalFailure(withTenantTransaction(context, async (tx) => {
      const { access } = await this.appSchema.writable(tx, context, appId, 'edit');
      const record = await this.findRecord(tx, context, appId, recordId, 'edit', false, true);
      const definitions = await this.appSchema.getFields(tx, context, appId, record.schemaVersion);
      const { changes, confirmation } = await this.refreshValues(tx, context, record, definitions, access, fieldId);
      return { changes, confirmation, revision: record.revision };
    }));
  }

  private async reconcileFiles(tx: TenantTransaction, context: TenantContext, record: RecordResponse,
    replacements?: Map<string, TableRow[]>, restorableFileIds?: ReadonlySet<string>,
    bindingMode?: 'create' | 'update') {
    const definitions = await this.appSchema.getFields(tx, context, record.appId, record.schemaVersion);
    const attachments = definitions.filter(({ type }) => type === 'attachment').map(({ fieldId }) => ({
      fieldId, ids: JSON.parse(record.data[fieldId] || '[]') as string[],
    }));
    // P4-T2: subtable attachment references are derived from the same row
    // replacement set that rewrites the rows, so references and rows can
    // never drift apart within a write.
    let table: { managedFieldIds: string[]; refs: { fieldId: string; rowId: string; subFieldId: string; fileId: string }[] } | undefined;
    if (replacements) {
      const refs: NonNullable<typeof table>['refs'] = [];
      const managedFieldIds: string[] = [];
      for (const [fieldId, rows] of replacements) {
        const definition = definitions.find((field) => field.fieldId === fieldId);
        const attachmentChildren = definition?.table?.fields.filter(({ type }) => type === 'attachment') ?? [];
        if (!attachmentChildren.length) continue;
        managedFieldIds.push(fieldId);
        for (const row of rows) {
          for (const child of attachmentChildren) {
            const ids = JSON.parse(row.data[child.fieldId] || '[]') as string[];
            for (const fileId of ids) refs.push({ fieldId, rowId: row.rowId, subFieldId: child.fieldId, fileId });
          }
        }
      }
      table = { managedFieldIds, refs };
    }
    if (attachments.length || table?.managedFieldIds.length) {
      await this.files.reconcile(tx, context, record.appId, record.id, attachments, table, restorableFileIds, bindingMode);
    }
  }

  private uniqueValuesScope(context: TenantContext, appId: string, recordId: string) {
    return and(eq(recordUniqueValues.tenantId, context.tenantId),
      eq(recordUniqueValues.appId, appId), eq(recordUniqueValues.recordId, recordId));
  }

  private async reserveUniqueValues(tx: TenantTransaction, context: TenantContext, record: RecordResponse) {
    const definitions = await this.appSchema.getFields(tx, context, record.appId, record.schemaVersion);
    for (const field of definitions) {
      const value = record.data[field.fieldId];
      if (!field.uniqueValue || !value) continue;
      const normalizedValue = uniqueKey(value);
      // Bound the indexed key in bytes for PostgreSQL's btree entry size.
      if (Buffer.byteLength(normalizedValue) > 1000) {
        throw new BadRequestException([{ field: field.fieldId, message: 'Unique value is too long' }]);
      }
      const identity = { tenantId: context.tenantId, appId: record.appId, fieldId: field.fieldId, normalizedValue };
      const [inserted] = await tx.insert(recordUniqueValues).values({ ...identity, recordId: record.id })
        .onConflictDoNothing().returning({ recordId: recordUniqueValues.recordId });
      if (!inserted) {
        const [holder] = await tx.select({ recordId: recordUniqueValues.recordId }).from(recordUniqueValues).where(and(
          eq(recordUniqueValues.tenantId, identity.tenantId), eq(recordUniqueValues.appId, identity.appId),
          eq(recordUniqueValues.fieldId, identity.fieldId), eq(recordUniqueValues.normalizedValue, normalizedValue),
        ));
        let visibleHolder: string | undefined;
        if (holder) {
          try {
            const visible = await this.findRecord(tx, context, record.appId, holder.recordId);
            if (Object.hasOwn(visible.data, field.fieldId)) visibleHolder = visible.id;
          } catch (error) {
            if (!(error instanceof NotFoundException)) throw error;
          }
        }
        if (!visibleHolder) throw new ForbiddenException('无权限');
        throw new ConflictException({ field: field.fieldId, message: 'Unique value is occupied', recordId: visibleHolder });
      }
    }
  }

  async conditionSearch(context: TenantContext, appId: string, { groups, after, limit = 50 }: z.infer<typeof conditionSearchInput>) {
    return withTenantTransaction(context, async (tx) => {
      const { where, data, fields } = await this.query.adhocScope(tx, context, appId, groups.map(({ conditions }) => conditions));
      const afterCondition = after === undefined ? undefined : gt(records.recordNo, BigInt(after));
      const rows = await tx.select({
        id: records.id, tenantId: records.tenantId, appId: records.appId, recordNo: records.recordNo,
        schemaVersion: records.schemaVersion, revision: records.revision, status: records.status,
        createdAt: records.createdAt, createdBy: records.createdBy, updatedAt: records.updatedAt,
        updatedBy: records.updatedBy, deletedAt: records.deletedAt, deletedBy: records.deletedBy, data,
      }).from(records).where(and(where, afterCondition)).orderBy(records.recordNo).limit(limit + 1);
      const items = rows.slice(0, limit).map(serializeRecord);
      const tables = fields.filter(({ type }) => type === 'table');
      if (items.length && tables.length) {
        const counts = await tx.select({
          recordId: recordTableRows.recordId, fieldId: recordTableRows.fieldId, count: sql<string>`count(*)::text`,
        }).from(recordTableRows).where(and(eq(recordTableRows.tenantId, context.tenantId), eq(recordTableRows.appId, appId),
          inArray(recordTableRows.recordId, items.map(({ id }) => id)), inArray(recordTableRows.fieldId, tables.map(({ fieldId }) => fieldId)),
        )).groupBy(recordTableRows.recordId, recordTableRows.fieldId);
        const byRecordField = new Map(counts.map(({ recordId, fieldId, count }) => [recordId + fieldId, count]));
        for (const item of items) {
          for (const { fieldId } of tables) item.data[fieldId] = byRecordField.get(item.id + fieldId) ?? '0';
        }
      }
      return { items, nextCursor: rows.length > limit ? rows[limit - 1].recordNo.toString() : null };
    });
  }

  async list(context: TenantContext, appId: string, { after, limit = 50, view, category, workflowState, page }: z.infer<typeof pageInput>,
    preview?: z.infer<typeof viewInput>) {
    return withTenantTransaction(context, async (tx) => {
      const { where, order, sorts, data, fields, view: activeView } = await this.query.scope(tx, context, appId, view, 'view', preview);
      // P4-T1: category filtering is descendant-inclusive and deduplicated
      // (EXISTS over the assignment link table), mirroring kintone.
      const { app } = await this.appSchema.access(tx, context, appId, 'view');
      const configuration = (await this.appSchema.getVersion(tx, context, appId, app.publishedSchemaVersion)).categoryConfiguration;
      let categoryCondition;
      if (category) {
        if (!configuration.enabled || !configuration.nodes.some(({ id }) => id === category)) {
          throw new BadRequestException('Unknown category');
        }
        const ids = [...categorySubtreeIds(configuration, category)];
        categoryCondition = sql`EXISTS (SELECT 1 FROM ${recordCategories} WHERE ${recordCategories.tenantId} = ${records.tenantId}
          AND ${recordCategories.appId} = ${records.appId} AND ${recordCategories.recordId} = ${records.id}
          AND ${recordCategories.categoryId} IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)}))`;
      }
      // B2-F X-W9: same predicate shape as the view-level workflowState
      // filter in RecordQueryService.scope, applied ad hoc.
      let workflowStateCondition;
      if (workflowState) {
        if (!(await publishedWorkflowStates(tx, { tenantId: context.tenantId, appId }))
          .some(({ code }) => code === workflowState)) throw new BadRequestException('Unknown workflow state');
        workflowStateCondition = and(eq(records.status, workflowState), sql`EXISTS (
          SELECT 1 FROM ${recordWorkflowState} WHERE ${recordWorkflowState.tenantId} = ${records.tenantId}
            AND ${recordWorkflowState.appId} = ${records.appId} AND ${recordWorkflowState.recordId} = ${records.id}
        )`);
      }
      const scope = and(where, categoryCondition, workflowStateCondition);
      // CORE-B8 (U-03 / D-07): numbered-page mode is an alternative
      // window over the SAME scope and order as the keyset cursor mode;
      // the two windows are mutually exclusive and the page window is
      // capped exactly like the per-field search window.
      if (page !== undefined && after !== undefined) {
        throw new BadRequestException('Specify either page or after, not both');
      }
      if (page !== undefined && page * limit > SEARCH_WINDOW_MAX) {
        throw new BadRequestException('List window exceeds the 10000 record cap');
      }
      let afterCondition = after === undefined ? undefined : gt(records.recordNo, BigInt(after));
      if (after !== undefined && sorts.length) {
        const cursorValues = sql<unknown[]>`jsonb_build_array(${sql.join(sorts.map(({ value }) => sql`(${value})::text`), sql`, `)})`;
        const [cursor] = await tx.select({ values: cursorValues }).from(records)
          .where(and(scope, eq(records.recordNo, BigInt(after))));
        if (!cursor) throw new BadRequestException('Cursor no longer belongs to this view');
        for (let index = sorts.length - 1; index >= 0; index--) {
          const { value, numeric, descending } = sorts[index];
          const anchor = cursor.values[index];
          const argument = numeric ? sql`${anchor}::numeric` : sql`${anchor}::text`;
          afterCondition = anchor === null ? and(isNull(value), afterCondition)
            : or(isNull(value), sql`${value} ${descending ? sql`<` : sql`>`} ${argument}`,
              and(sql`${value} = ${argument}`, afterCondition));
        }
      }
      const selectPage = () => tx.select({
        id: records.id, tenantId: records.tenantId, appId: records.appId, recordNo: records.recordNo,
        schemaVersion: records.schemaVersion, revision: records.revision, status: records.status,
        createdAt: records.createdAt, createdBy: records.createdBy, updatedAt: records.updatedAt,
        updatedBy: records.updatedBy, deletedAt: records.deletedAt, deletedBy: records.deletedBy, data,
      }).from(records);
      // CORE-B8 (U-03 / D-07): in page mode the count runs over the same
      // scope (record-level ACL included), so totalCount/totalPages can
      // never leak the size of a record set the caller cannot see.
      const totalCount = page === undefined ? undefined
        : Number((await tx.select({ count: sql<string>`count(*)::text` }).from(records).where(scope))[0].count);
      const rows = page === undefined
        ? await selectPage().where(and(scope, afterCondition)).orderBy(...order).limit(limit + 1)
        : await selectPage().where(scope).orderBy(...order).offset((page - 1) * limit).limit(limit);
      const items = (page === undefined ? rows.slice(0, limit) : rows).map(serializeRecord);
      // Perfection C4 (U-09): list payloads carry SUMMARIES of long
      // text, never the full body inline (a few 100k-char records made
      // one list response exceed 160 KB). Values over the summary
      // limit are cut at the limit and the field is named in
      // truncatedFields; the record detail keeps returning full text.
      // No new low cap is invented for storage -- this trims only the
      // list representation.
      const LIST_TEXT_SUMMARY_LIMIT = 500;
      const longTextIds = fields.filter(({ type }) => type === 'text' || type === 'multiline' || type === 'richText')
        .map(({ fieldId }) => fieldId);
      if (longTextIds.length) {
        for (const item of items) {
          const truncated: string[] = [];
          for (const fieldId of longTextIds) {
            const value = item.data[fieldId];
            if (typeof value === 'string' && [...value].length > LIST_TEXT_SUMMARY_LIMIT) {
              item.data[fieldId] = [...value].slice(0, LIST_TEXT_SUMMARY_LIMIT).join('');
              truncated.push(fieldId);
            }
          }
          if (truncated.length) item.truncatedFields = truncated;
        }
      }
      if (items.length) {
        const categoryMap = await recordCategoryIds(tx, context, appId, items.map(({ id }) => id));
        for (const item of items) {
          const assignedIds = categoryMap.get(item.id);
          if (configuration.enabled || assignedIds?.length) item.categoryIds = assignedIds ?? [];
        }
      }
      const tables = fields.filter(({ type }) => type === 'table');
      if (items.length && tables.length) {
        const counts = await tx.select({
          recordId: recordTableRows.recordId, fieldId: recordTableRows.fieldId, count: sql<string>`count(*)::text`,
        }).from(recordTableRows).where(and(eq(recordTableRows.tenantId, context.tenantId), eq(recordTableRows.appId, appId),
          inArray(recordTableRows.recordId, items.map(({ id }) => id)), inArray(recordTableRows.fieldId, tables.map(({ fieldId }) => fieldId)),
        )).groupBy(recordTableRows.recordId, recordTableRows.fieldId);
        const byRecordField = new Map(counts.map(({ recordId, fieldId, count }) => [recordId + fieldId, count]));
        for (const item of items) {
          for (const { fieldId } of tables) item.data[fieldId] = byRecordField.get(item.id + fieldId) ?? '0';
        }
      }
      const totals = activeView?.list && after === undefined
        ? await listTotals(tx, scope, activeView.list.summaries) : undefined;
      if (page !== undefined) {
        return {
          items,
          ...(totals && { totals }),
          page, pageSize: limit, totalCount: totalCount!,
          totalPages: Math.ceil(totalCount! / limit),
          nextCursor: null,
        };
      }
      return {
        items,
        ...(totals && { totals }),
        nextCursor: rows.length > limit ? rows[limit - 1].recordNo.toString() : null,
      };
    });
  }

  /**
   * S-02 (R2): month-range query dedicated to calendar views. The visible
   * month is fetched as one scoped range (date fields compare on their
   * literal ISO text; datetime fields compare as instants against the
   * tenant-local month bounds), capped at 1000 rows with an honest
   * truncation flag instead of silently showing only the loaded page.
   */
  async calendarMonth(context: TenantContext, appId: string, { view, month, workflowState }: z.infer<typeof calendarQuery>) {
    return withTenantTransaction(context, async (tx) => {
      const { where, data, view: savedView } = await this.query.scope(tx, context, appId, view);
      if (!savedView?.calendar) throw new BadRequestException('View is not a calendar view');
      const fieldId = savedView.calendar.dateFieldId;
      const { fields } = await this.appSchema.access(tx, context, appId, 'view');
      const field = fields.find(({ fieldId: id }) => id === fieldId);
      if (!field || (field.type !== 'date' && field.type !== 'datetime')) {
        throw new BadRequestException('Calendar view has no date field');
      }
      const raw = sql<string | null>`NULLIF(${records.data} ->> ${fieldId}::text, '')`;
      const [year, mon] = month.split('-').map(Number);
      const start = month + '-01';
      const endDate = new Date(Date.UTC(year, mon, 1));
      const end = endDate.getUTCFullYear() + '-' + String(endDate.getUTCMonth() + 1).padStart(2, '0') + '-01';
      let range;
      if (field.type === 'date') {
        range = and(sql`${raw} >= ${start}`, sql`${raw} < ${end}`);
      } else {
        const [tenant] = await tx.select({ timeZone: tenants.timeZone }).from(tenants)
          .where(eq(tenants.id, context.tenantId));
        range = and(
          sql`(${raw})::timestamptz >= (${start}::date)::timestamp AT TIME ZONE ${tenant.timeZone}`,
          sql`(${raw})::timestamptz < (${end}::date)::timestamp AT TIME ZONE ${tenant.timeZone}`);
      }
      if (workflowState && !(await publishedWorkflowStates(tx, { tenantId: context.tenantId, appId }))
        .some(({ code }) => code === workflowState)) throw new BadRequestException('Unknown workflow state');
      const stateCondition = workflowState ? workflowStatePredicate(workflowState) : undefined;
      const limit = 1000;
      const rows = await tx.select({
        id: records.id, tenantId: records.tenantId, appId: records.appId, recordNo: records.recordNo,
        schemaVersion: records.schemaVersion, revision: records.revision, status: records.status,
        createdAt: records.createdAt, createdBy: records.createdBy, updatedAt: records.updatedAt,
        updatedBy: records.updatedBy, deletedAt: records.deletedAt, deletedBy: records.deletedBy, data,
      }).from(records).where(and(where, range, stateCondition)).orderBy(records.recordNo).limit(limit + 1);
      return { items: rows.slice(0, limit).map(serializeRecord), truncated: rows.length > limit };
    });
  }

  async batchCreate(context: TenantContext, appId: string, inputs: z.infer<typeof createInput>[]) {
    const results = [];
    for (const [index, input] of inputs.entries()) {
      try {
        results.push({ index, record: await this.create(context, appId, input) });
      } catch (error) {
        if (!(error instanceof BadRequestException || error instanceof ConflictException || error instanceof ForbiddenException || error instanceof NotFoundException)) throw error;
        results.push({ index, status: error.getStatus(), error: error.getResponse() });
      }
    }
    return { results };
  }

  async batchUpdate(context: TenantContext, appId: string, { fieldId, value, items }: z.infer<typeof batchUpdateInput>) {
    const results = [];
    for (const [index, item] of items.entries()) {
      const { id } = item;
      try {
        const record = await this.update(context, appId, id, { ...item, fieldId, value });
        results.push({ index, id, status: 200, record });
      } catch (error) {
        if (!(error instanceof BadRequestException || error instanceof ConflictException ||
          error instanceof ForbiddenException || error instanceof NotFoundException)) throw error;
        results.push({ index, id, status: error.getStatus(), error: error.getResponse() });
      }
    }
    return { results };
  }

  async recycleBin(context: TenantContext, appId: string, cursor: { after?: string; limit?: number }) {
    return withTenantTransaction(context, async (tx) => {
      if (!await this.authorization.requireRecycleAccess(tx, context)) throw new ForbiddenException('无权限');
      await this.appSchema.access(tx, context, appId, 'delete');
      const { access } = await this.appSchema.access(tx, context, appId, 'view');
      const limit = cursor.limit ?? 50;
      const rows = await tx.select({ id: records.id, recordNo: records.recordNo, revision: records.revision, deletedAt: records.deletedAt })
        .from(records).where(and(eq(records.tenantId, context.tenantId), eq(records.appId, appId),
          sql`${records.deletedAt} IS NOT NULL`, this.authorization.recordScope(access, 'view'),
          this.authorization.recordScope(access, 'delete'), cursor.after ? sql`${records.recordNo} > ${cursor.after}::bigint` : undefined,
        )).orderBy(records.recordNo).limit(limit + 1);
      const items = rows.slice(0, limit).map((row) => ({ ...row, recordNo: row.recordNo.toString() }));
      return { items, nextCursor: rows.length > limit ? items.at(-1)!.recordNo : null };
    });
  }

  /** CORE-B6 (F5): live calculation preview for the record form. Runs the
   * batch-4 shadow engine (trialCalculateFields -- the same evaluation
   * core as the formal write path) over the values typed so far and
   * writes nothing. Only trial-safe formulas are evaluated
   * (formulaTrialSafety: no reference reaches another record); unsafe
   * ones are omitted from the result so the form keeps its placeholder
   * for them instead of showing a value the save might not reproduce. */
  async calculatePreview(context: TenantContext, appId: string, values: RecordData) {
    return withTenantTransaction(context, async (tx) => {
      const { app } = await this.appSchema.access(tx, context, appId, 'view');
      const definitions = await this.appSchema.getFields(tx, context, appId, app.publishedSchemaVersion);
      const safety = formulaTrialSafety(definitions);
      const known = new Set(definitions.map((field) => field.fieldId));
      const data: RecordData = {};
      for (const [key, value] of Object.entries(values)) if (known.has(key)) data[key] = value;
      const tables = new Map<string, TableRow[]>();
      for (const field of definitions) {
        if (field.type !== 'table' || !data[field.fieldId]) continue;
        try {
          const rows: unknown = JSON.parse(data[field.fieldId]);
          if (Array.isArray(rows)) tables.set(field.fieldId, rows as TableRow[]);
        } catch { /* an unparseable table value simply yields no column sums */ }
      }
      const { values: computed, errors } = trialCalculateFields(definitions, data, tables);
      const result: Record<string, string> = {};
      for (const field of definitions) {
        if (!field.formula || safety.get(field.fieldId) !== true || errors.has(field.fieldId)) continue;
        const value = computed.get(field.fieldId);
        if (value != null) result[field.fieldId] = value;
      }
      return { values: result };
    });
  }

  /** CORE-B6 (F7): permanent deletion of one recycled record -- the
   * recycle bin previously offered restore only. Same access bar as the
   * recycle bin itself (recycle access + app delete access), a revision
   * check against the bin listing, and the destruction itself runs
   * inside purge_record_data (migration 0130), which independently
   * refuses any record that is not in the bin. Audited like the other
   * record egress surfaces (record.purged; denials recorded too). */
  async purgeRecord(context: TenantContext, appId: string, id: string, revision: number) {
    try {
      const result = await this.purgeRecordInner(context, appId, id, revision);
      await writeStandaloneTenantAudit(context, 'record.purged', {
        targetType: 'record', targetId: id,
        detail: { appId, recordNo: String(result.recordNo) },
      });
      return result;
    } catch (error) {
      if (error instanceof ForbiddenException || error instanceof NotFoundException) {
        await writeStandaloneTenantAudit(context, 'record.purged', {
          targetType: 'record', targetId: id, denied: true, detail: { appId },
        });
      }
      throw error;
    }
  }

  private async purgeRecordInner(context: TenantContext, appId: string, id: string, revision: number) {
    return withTenantTransaction(context, async (tx) => {
      if (!await this.authorization.requireRecycleAccess(tx, context)) throw new ForbiddenException('无权限');
      await this.appSchema.access(tx, context, appId, 'delete');
      const [record] = await tx.select({
        id: records.id, recordNo: records.recordNo, revision: records.revision, deletedAt: records.deletedAt,
      }).from(records).where(and(eq(records.tenantId, context.tenantId), eq(records.appId, appId), eq(records.id, id)));
      if (!record || record.deletedAt == null) throw new NotFoundException('无权限');
      if (record.revision !== revision) throw new ConflictException('The record changed. Reload the recycle bin and try again.');
      const { rows } = await tx.execute(sql`
        SELECT public.purge_record_data(${context.tenantId}::uuid, ${appId}::uuid, ${id}::uuid) AS outcome`);
      const outcome = (rows[0] as { outcome?: { purged?: boolean; reason?: string } } | undefined)?.outcome;
      if (!outcome?.purged) throw new Error('Database purge refused: ' + (outcome?.reason ?? 'unknown reason'));
      return { id: record.id, recordNo: record.recordNo.toString(), purged: true as const };
    });
  }

  async changeLifecycle(context: TenantContext, appId: string, id: string, revision: number, restore: boolean,
    guard?: (tx: TenantTransaction) => Promise<void>, egressAudit = false) {
    // B2-G X-S9 (difference 1): single-record delete / restore are
    // audited egress surfaces (record.deleted / record.restored). The
    // bulk-delete path keeps its task-level audit (app.bulk_delete.*)
    // and passes egressAudit = false, so a bulk run never fans out into
    // per-record entries. Denials (Forbidden / NotFound) are recorded
    // with detail.result = 'denied'; a revision Conflict is a stale
    // client, not a denial.
    const action = restore ? 'record.restored' : 'record.deleted';
    try {
      const result = await this.changeLifecycleInner(context, appId, id, revision, restore, guard);
      if (egressAudit) {
        await writeStandaloneTenantAudit(context, action, {
          targetType: 'record', targetId: id,
          detail: { appId, recordNo: String((result as { recordNo?: unknown }).recordNo ?? '') },
        });
      }
      return result;
    } catch (error) {
      if (egressAudit && (error instanceof ForbiddenException || error instanceof NotFoundException)) {
        await writeStandaloneTenantAudit(context, action, {
          targetType: 'record', targetId: id, denied: true, detail: { appId },
        });
      }
      throw error;
    }
  }

  private async changeLifecycleInner(context: TenantContext, appId: string, id: string, revision: number, restore: boolean,
    guard?: (tx: TenantTransaction) => Promise<void>) {
    if (await isSampleGuest(context)) throw new ForbiddenException('サンプル環境のゲストはレコードの削除・復元はできません');
    return withTenantTransaction(context, async (tx) => {
      // Optional caller guard, executed inside this transaction before any
      // mutation: bulk delete uses it to bind lease ownership to the delete
      // itself (P1-01-R2), making check-and-delete one atomic unit whose
      // guard row lock is held until the delete commits.
      if (guard) await guard(tx);
      if (restore && !await this.authorization.requireRecycleAccess(tx, context)) throw new ForbiddenException('无权限');
      const { access } = await this.appSchema.writable(tx, context, appId, 'delete');
      const current = await this.findRecord(tx, context, appId, id, 'delete', restore);
      if (current.revision !== revision) this.rejectRevision(current);
      const [row] = await tx.update(records).set({
        revision: sql`${records.revision} + 1`, updatedBy: context.userId, updatedAt: sql`clock_timestamp()`,
        // C2 (P-02): the lifecycle write must move the record's status
        // WITH deletedAt -- the DELETE response previously serialized
        // the row with status still 'active', contradicting the list.
        status: restore ? 'active' : 'deleted',
        deletedAt: restore ? null : sql`clock_timestamp()`, deletedBy: restore ? null : context.userId,
      }).where(and(
        eq(records.tenantId, context.tenantId), eq(records.appId, appId), eq(records.id, id), eq(records.revision, revision),
      )).returning();
      if (!row) throw new ConflictException('The record changed');
      const record = serializeRecord(row);
      if (restore) await this.reserveUniqueValues(tx, context, record);
      else await tx.delete(recordUniqueValues).where(this.uniqueValuesScope(context, appId, id));
      await writeRecordEvent(tx, context, record, restore ? 'restored' : 'deleted', []);
      await enqueueSearchEvent(tx, context.tenantId, 'record', appId, id);
      return this.visibleRecord(access, record);
    });
  }

  async form(context: TenantContext, appId: string, id: string) {
    return withTenantTransaction(context, async (tx) => {
      const { access, app, fields: published } = await this.appSchema.access(tx, context, appId, 'view');
      const record = await this.findRecord(tx, context, appId, id);
      const fields = await this.appSchema.getFields(tx, context, appId, record.schemaVersion);
      const matchingActions = await tx.select({
        edit: sql<boolean>`COALESCE(${this.authorization.recordScope(access, 'edit') ?? sql`true`}, false)`,
        delete: sql<boolean>`COALESCE(${this.authorization.recordScope(access, 'delete') ?? sql`true`}, false)`,
      }).from(records).where(and(eq(records.tenantId, context.tenantId), eq(records.appId, appId), eq(records.id, id)));
      const visible = this.appSchema.formFields(fields.filter(({ fieldId }) => access.types.has(fieldId)).map((field) => ({
        ...field, options: published.find(({ fieldId }) => fieldId === field.fieldId)?.options ?? field.options,
      })), access);
      const formLayout = this.appSchema.visibleLayout(await this.appSchema.layout(tx, context, appId, app.publishedSchemaVersion), visible);
      // J1: the variant edit form rides along as an additive key when
      // a variant resolves for this caller; the detail payload above
      // stays the standard form, byte-identical when nothing matches.
      const variant = await resolveFormVariant(tx, this.featureGates, context, appId,
        app.publishedSchemaVersion, access.principal);
      const editForm = variant ? (() => {
        const ids = variantFieldIds(variant.layout);
        const editFields = visible.filter((field) => ids.has(field.fieldId));
        return {
          variantId: variant.id, name: variant.name, color: variant.color, fields: editFields,
          formLayout: this.appSchema.visibleLayout(variant.layout, editFields),
        };
      })() : undefined;
      return { record, fields: visible, formLayout, can: matchingActions[0], ...(editForm ? { editForm } : {}) };
    });
  }

  async readArchive(context: TenantContext, appId: string, id: string) {
    return withTenantTransaction(context, (tx) => this.archive(tx, context, appId, id));
  }

  private async archive(tx: TenantTransaction, context: TenantContext, appId: string, id: string) {
    const [grant] = await tx.select({ allowed: tenantMembers.canReadArchivedFields }).from(tenantMembers).where(and(
      eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId), isNull(tenantMembers.disabledAt),
    ));
    if (!grant?.allowed) throw new NotFoundException('无权限');
    const { app, access } = await this.appSchema.access(tx, context, appId, 'view');
    const [row] = await tx.select({ data: records.archivedData }).from(records).where(and(
      eq(records.tenantId, context.tenantId), eq(records.appId, appId), eq(records.id, id),
      isNull(records.deletedAt), this.authorization.recordScope(access, 'view'),
    ));
    if (!row) throw new NotFoundException('无权限');
    const definitions = await this.appSchema.archivedDefinitions(tx, context, appId, app.publishedSchemaVersion, Object.keys(row.data));
    return { data: row.data, definitions };
  }

  async history(context: TenantContext, appId: string, id: string, filter: z.infer<typeof historyQuery> = {}) {
    return withTenantTransaction(context, async (tx) => {
      await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`);
      await this.findRecord(tx, context, appId, id);
      return this.historySnapshot(tx, context, appId, id, filter);
    });
  }

  // B2-G X-S9 (difference 1): the record history export is an audited
  // egress surface (record.history.exported). Division of labour with
  // the record-history (record_events) trail: record_events remains the
  // per-record content history; this tenant-audit entry records the ACT
  // of exporting it (who took the history out, when) — see
  // docs/audit-egress.md.
  async historyExport(context: TenantContext, appId: string, id: string, includeArchived: boolean) {
    try {
      const { file, recordNo } = await this.historyExportAssembled(context, appId, id, includeArchived);
      await writeStandaloneTenantAudit(context, 'record.history.exported', {
        targetType: 'record', targetId: id, detail: { appId, recordNo: String(recordNo), includeArchived },
      });
      return file;
    } catch (error) {
      if (error instanceof ForbiddenException || error instanceof NotFoundException) {
        await writeStandaloneTenantAudit(context, 'record.history.exported', {
          targetType: 'record', targetId: id, denied: true, detail: { appId, includeArchived },
        });
      }
      throw error;
    }
  }

  private async historyExportAssembled(context: TenantContext, appId: string, id: string, includeArchived: boolean) {
    return withTenantTransaction(context, async (tx) => {
      await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`);
      await this.appSchema.access(tx, context, appId, 'export');
      const record = await this.findRecord(tx, context, appId, id);
      const archive = includeArchived ? await this.archive(tx, context, appId, id) : undefined;
      const history = await this.historySnapshot(tx, context, appId, id);
      const body = {
        recordId: record.id, recordNo: record.recordNo, recordRevision: record.revision, ...history,
        ...(archive && { archive }),
      };
      return { recordNo: record.recordNo, file: new StreamableFile(Buffer.from(JSON.stringify(body, null, 2) + '\n'), {
        type: 'application/json; charset=utf-8', disposition: 'attachment; filename="record-' + record.recordNo + '-history.json"',
      }) };
    });
  }

  private async historySnapshot(tx: TenantTransaction, context: TenantContext, appId: string, id: string,
    filter: z.infer<typeof historyQuery> = {}) {
    const { app, access } = await this.appSchema.access(tx, context, appId, 'view');
    const eventScope = and(eq(recordEvents.tenantId, context.tenantId), eq(recordEvents.appId, appId), eq(recordEvents.recordId, id));
    const versions = await tx.selectDistinct({ version: recordEvents.schemaVersion }).from(recordEvents).where(eventScope);
    const schemas = new Map<number, Awaited<ReturnType<AppSchemaService['getFields']>>>();
    const filters = [];
    const versionFields = new Map<number, Awaited<ReturnType<AppSchemaService['getFields']>>>();
    for (const { version } of versions) {
      versionFields.set(version, await this.appSchema.getFields(tx, context, appId, version));
    }
    const restrictedOldCalculations = new Set([...versionFields.values()].flatMap((fields) => {
      const refs = formulaReferences(fields);
      return [...refs.keys()].filter((fieldId) => !this.authorization.fieldDecision({ ...access, formulaRefs: refs }, fieldId, 'view').allowed);
    }));
    for (const [version, fields] of versionFields) {
      const historic = { ...access, formulaRefs: formulaReferences(fields) };
      const allowed = fields.filter(({ fieldId }) => access.types.has(fieldId) &&
        this.authorization.fieldDecision(historic, fieldId, 'view').allowed);
      schemas.set(version, allowed);
      const oldCalculations = allowed.filter(({ fieldId }) => restrictedOldCalculations.has(fieldId));
      const hideMigrationValues = oldCalculations.length ? sql`AND (${recordEvents.source} <> 'migration' OR
        change.value->>'fieldId' NOT IN (${sql.join(oldCalculations.map(({ fieldId }) => sql`${fieldId}`), sql`,`)}))` : sql``;
      if (allowed.length) filters.push(sql`(${recordEvents.schemaVersion} = ${version} AND change.value->>'fieldId' IN
        (${sql.join(allowed.map(({ fieldId }) => sql`${fieldId}`), sql`,`)}) ${hideMigrationValues})`);
    }
    const visibleChanges = filters.length ? sql<FieldChange[]>`COALESCE((
      SELECT jsonb_agg(change.value ORDER BY change.position)
      FROM jsonb_array_elements(${recordEvents.changes}) WITH ORDINALITY AS change(value, position)
      WHERE ${sql.join(filters, sql` OR `)}
    ), '[]'::jsonb)` : sql<FieldChange[]>`'[]'::jsonb`;
    const events = await tx.select({
      event: {
        eventId: recordEvents.eventId, recordRevision: recordEvents.recordRevision, schemaVersion: recordEvents.schemaVersion,
        occurredAt: recordEvents.occurredAt, actorId: recordEvents.actorId, source: recordEvents.source,
        kind: recordEvents.kind, objectType: recordEvents.objectType, objectId: recordEvents.objectId, changes: visibleChanges,
        restoredFromRevision: recordEvents.restoredFromRevision,
        recorded: sql<boolean>`${recordEvents.historySnapshot} IS NOT NULL`,
        importJobId: recordEvents.importJobId, sourceActorId: recordEvents.sourceActorId,
        sourceTimestamp: recordEvents.sourceTimestamp,
      }, name: users.displayName, email: users.email, disabledAt: tenantMembers.disabledAt,
    }).from(recordEvents).innerJoin(users, and(
      eq(users.tenantId, recordEvents.tenantId), eq(users.id, recordEvents.actorId),
    )).innerJoin(tenantMembers, and(
      eq(tenantMembers.tenantId, users.tenantId), eq(tenantMembers.userId, users.id),
    )).where(eventScope).orderBy(recordEvents.recordRevision);
    // Enrich workflow events from the single-source workflow_events side table
    // (the same rows the workflow history view reads) so the record history
    // renders action, from→to state names, reason and assignees inline.
    const workflowDetail = new Map<string, {
      action: string | null; from: string | null; to: string | null; reason: string | null; assigneeIds: string[];
    }>();
    if (events.length) {
      const stateName = (column: typeof workflowEvents.fromStateId | typeof workflowEvents.toStateId) => sql<string | null>`(
        SELECT ${workflowStates.name} FROM ${workflowStates}
        WHERE ${workflowStates.tenantId} = ${workflowEvents.tenantId} AND ${workflowStates.appId} = ${workflowEvents.appId}
          AND ${workflowStates.workflowId} = ${workflowEvents.workflowId} AND ${workflowStates.id} = ${column})`;
      const rows = await tx.select({
        eventId: workflowEvents.eventId, action: workflowActions.name, reason: workflowEvents.reason,
        assigneeIds: workflowEvents.assigneeIds,
        from: stateName(workflowEvents.fromStateId), to: stateName(workflowEvents.toStateId),
      }).from(workflowEvents).leftJoin(workflowActions, and(
        eq(workflowActions.tenantId, workflowEvents.tenantId), eq(workflowActions.appId, workflowEvents.appId),
        eq(workflowActions.workflowId, workflowEvents.workflowId), eq(workflowActions.id, workflowEvents.actionId),
      )).where(and(eq(workflowEvents.tenantId, context.tenantId), eq(workflowEvents.appId, appId),
        inArray(workflowEvents.eventId, events.map(({ event }) => event.eventId))));
      for (const row of rows) workflowDetail.set(row.eventId, row);
    }
    const enriched = events.map(({ event, name, email, disabledAt }) => ({
      ...event, actorLabel: (name ?? email) + (disabledAt ? '（已停用）' : ''),
      ...(event.importJobId ? {
        migration: {
          importJobId: event.importJobId, sourceActorId: event.sourceActorId,
          sourceTimestamp: event.sourceTimestamp,
        },
      } : {}),
      ...(workflowDetail.has(event.eventId) ? { workflow: workflowDetail.get(event.eventId)! } : {}),
    }));
    const filtered = enriched.filter((event) =>
      (!filter.kind || event.kind === filter.kind) &&
      (!filter.fieldId || event.changes.some((change) => change.fieldId === filter.fieldId || change.childFieldId === filter.fieldId)));
    return { events: filtered, schemas: Object.fromEntries(schemas), historyDisabled: app.historyDisabled };
  }

  private rejectRevision(current: RecordResponse): never {
    throw new ConflictException({ code: 'REVISION_CONFLICT', message: 'The record changed', current });
  }
}

@ApiTags('records')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('apps/:appId/records')
export class RecordsController {
  constructor(
    private readonly service: RecordService, private readonly queries: RecordQueryService, private readonly search: SearchService,
    private readonly sample: SamplePolicy, private readonly aggregation: AggregationService,
    private readonly external: ExternalDataService,
  ) {}

  // X-W5: the internal record routes must never serve an external
  // application -- a create here would persist a COPY of external data
  // in the records table (spec 0-4). External records live on the
  // dedicated live surface (/tenant/external-apps/:appId/records). The
  // reference surfaces (reference-search, lookup preview, related) are
  // exempt: they resolve external sources live by design (U-12).
  private async rejectExternal(context: TenantContext, appId: string): Promise<void> {
    const external = await withTenantTransaction(context, (tx) => this.external.isExternalApp(tx, context, appId));
    if (external) {
      throw new BadRequestException('External application: use the external records surface');
    }
  }

  private async guestGate(
    context: TenantContext, token: string | undefined, cfIp: string | undefined, forwardedFor: string | undefined,
  ) {
    await this.sample.requireGuestTurnstile(context, token, clientIp({
      headers: { 'cf-connecting-ip': cfIp, 'x-forwarded-for': forwardedFor },
    }));
  }

  @Post()
  @AllowApiToken('create')
  @AllowOAuth('records:add')
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description: 'Scoped to tenant, user, app and record creation. Retained until physical deletion of the record. A replay returns the original 201 response.',
    schema: { type: 'string', pattern: keyPattern.source },
  })
  @GuestAccessible()
  async create(
    @AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Body() body: unknown, @Headers('idempotency-key') key: unknown,
    @Headers('x-turnstile-token') turnstile: string | undefined,
    @Headers('cf-connecting-ip') cfIp: string | undefined, @Headers('x-forwarded-for') forwardedFor: string | undefined,
  ) {
    await this.guestGate(context, turnstile, cfIp, forwardedFor);
    await this.rejectExternal(context, parseInput(identifier, appId));
    return this.service.create(context, parseInput(identifier, appId), parseInput(createInput, body), parseInput(createKey, key));
  }

  @Get()
  @AllowApiToken('view')
  @AllowOAuth('records:view')
  @GuestAccessible()
  async list(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Query() query: unknown) {
    await this.rejectExternal(context, parseInput(identifier, appId));
    return this.service.list(context, parseInput(identifier, appId), parseInput(pageInput, query));
  }

  @Post('view-preview')
  @HttpCode(200)
  async previewView(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown) {
    await this.rejectExternal(context, parseInput(identifier, appId));
    const { view, after } = parseInput(z.strictObject({
      view: viewInput, after: pageInput.shape.after,
    }), body);
    return this.service.list(context, parseInput(identifier, appId), { after }, view);
  }

  @Post('condition-search')
  @AllowApiToken('view')
  @GuestAccessible()
  async conditionSearch(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown) {
    await this.rejectExternal(context, parseInput(identifier, appId));
    return this.service.conditionSearch(context, parseInput(identifier, appId), parseInput(conditionSearchInput, body));
  }

  @Get(':recordId/related/:fieldId')
  @GuestAccessible()
  relatedRecords(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('recordId') recordId: string, @Param('fieldId') fieldId: string, @Query() query: unknown,
  ) {
    return this.service.relatedRecords(context, parseInput(identifier, appId), parseInput(identifier, recordId),
      parseInput(identifier, fieldId), parseInput(relatedQuery, query).after);
  }

  @Get('reference-search')
  @GuestAccessible()
  referenceSearch(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Query() query: unknown) {
    return this.service.referenceSearch(context, parseInput(identifier, appId), parseInput(lookupSearchInput, query));
  }

  @Post('lookup-preview')
  @GuestAccessible()
  lookupPreview(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown) {
    const input = parseInput(lookupPreviewInput.extend({ recordId: identifier.optional() }), body);
    return this.service.previewLookup(context, parseInput(identifier, appId), input.fieldId, input.key, input.recordId);
  }

  // CORE-B6 (F5): live calculation preview for the record form. Member
  // surface on purpose (no GuestAccessible): the sample guest keeps the
  // save-time calculation exactly as before.
  @Post('calculate-preview')
  @HttpCode(200)
  async calculatePreview(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown) {
    await this.rejectExternal(context, parseInput(identifier, appId));
    const { values } = parseInput(calculatePreviewInput, body);
    return this.service.calculatePreview(context, parseInput(identifier, appId), values);
  }

  @Get(':recordId/lookups/:fieldId/refresh')
  @GuestAccessible()
  lookupRefreshPreview(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('recordId') recordId: string, @Param('fieldId') fieldId: string) {
    return this.service.previewRefresh(context, parseInput(identifier, appId), parseInput(identifier, recordId), parseInput(identifier, fieldId));
  }

  @Post(':recordId/lookups/:fieldId/refresh')
  @GuestAccessible()
  lookupRefresh(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('recordId') recordId: string, @Param('fieldId') fieldId: string, @Body() body: unknown) {
    return this.service.update(context, parseInput(identifier, appId), parseInput(identifier, recordId), {
      ...parseInput(lookupRefreshInput, body), lookupFieldId: parseInput(identifier, fieldId),
    });
  }

  @Get('search')
  @AllowApiToken('view')
  @GuestAccessible()
  async searchRecords(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Query() query: unknown) {
    await this.rejectExternal(context, parseInput(identifier, appId));
    return this.search.search(context, parseInput(identifier, appId), parseInput(searchInput, query));
  }

  @Get('aggregates')
  @AllowApiToken('view')
  @GuestAccessible()
  async aggregate(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Query() query: unknown) {
    await this.rejectExternal(context, parseInput(identifier, appId));
    const { view, fields } = parseInput(aggregateQuery, query);
    return this.aggregation.legacyTotals(context, parseInput(identifier, appId), view, fields ?? []);
  }

  @Get('calendar')
  @AllowApiToken('view')
  @GuestAccessible()
  async calendar(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Query() query: unknown) {
    await this.rejectExternal(context, parseInput(identifier, appId));
    return this.service.calendarMonth(context, parseInput(identifier, appId), parseInput(calendarQuery, query));
  }

  @Get('recycle')
  async recycle(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Query() query: unknown) {
    await this.rejectExternal(context, parseInput(identifier, appId));
    return this.service.recycleBin(context, parseInput(identifier, appId), parseInput(recycleQuery, query));
  }

  // Guest-auth fix (2026-12-15): batch submits stay capability-denied
  // for guests (R7 SG-B-05 contract) -- deliberately NOT @GuestAccessible,
  // so the session guard default-deny covers the sample guest here too.
  // Single-record create/update remain the sample guest's submit surface.
  @Post('batch')
  @AllowApiToken('create')
  async batch(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown,
    @Headers('x-turnstile-token') turnstile: string | undefined,
    @Headers('cf-connecting-ip') cfIp: string | undefined, @Headers('x-forwarded-for') forwardedFor: string | undefined,
  ) {
    await this.guestGate(context, turnstile, cfIp, forwardedFor);
    await this.rejectExternal(context, parseInput(identifier, appId));
    const { items } = parseInput(batchCreateInput, body);
    return this.service.batchCreate(context, parseInput(identifier, appId), items);
  }

  @Patch('batch')
  @AllowApiToken('edit')
  async batchUpdate(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown,
    @Headers('x-turnstile-token') turnstile: string | undefined,
    @Headers('cf-connecting-ip') cfIp: string | undefined, @Headers('x-forwarded-for') forwardedFor: string | undefined,
  ) {
    await this.guestGate(context, turnstile, cfIp, forwardedFor);
    await this.rejectExternal(context, parseInput(identifier, appId));
    return this.service.batchUpdate(context, parseInput(identifier, appId), parseInput(batchUpdateInput, body));
  }

  // SGB-06 (sub-gate B rework SGB-CODE-01): single-record delete IS a
  // guest capability when the ACL grants it; only batch delete, restore,
  // recycle-bin management and purge stay member-only.
  @Delete(':recordId')
  @AllowApiToken('delete')
  @AllowOAuth('records:delete')
  @GuestAccessible()
  async remove(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('recordId') id: string, @Body() body: unknown,
    @Headers('x-turnstile-token') turnstile: string | undefined,
    @Headers('cf-connecting-ip') cfIp: string | undefined, @Headers('x-forwarded-for') forwardedFor: string | undefined,
  ) {
    await this.guestGate(context, turnstile, cfIp, forwardedFor);
    await this.rejectExternal(context, parseInput(identifier, appId));
    const { revision } = parseInput(revisionInput, body);
    return this.service.changeLifecycle(context, parseInput(identifier, appId), parseInput(identifier, id), revision, false, undefined, true);
  }

  // CORE-B6 (F7): permanent deletion from the recycle bin. Member-only
  // like restore (deliberately no GuestAccessible / no API-token grant):
  // destruction is a back-office act, never a guest or token capability.
  @Delete(':recordId/permanent')
  async purgeRecord(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('recordId') id: string, @Body() body: unknown) {
    await this.rejectExternal(context, parseInput(identifier, appId));
    const { revision } = parseInput(revisionInput, body);
    return this.service.purgeRecord(context, parseInput(identifier, appId), parseInput(identifier, id), revision);
  }

  @Post(':recordId/restore')
  @AllowApiToken('delete')
  async restore(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('recordId') id: string, @Body() body: unknown) {
    await this.rejectExternal(context, parseInput(identifier, appId));
    const { revision } = parseInput(revisionInput, body);
    return this.service.changeLifecycle(context, parseInput(identifier, appId), parseInput(identifier, id), revision, true, undefined, true);
  }

  @Get(':recordId/form')
  @AllowApiToken('view')
  @GuestAccessible()
  async form(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Param('recordId') id: string) {
    await this.rejectExternal(context, parseInput(identifier, appId));
    return this.service.form(context, parseInput(identifier, appId), parseInput(identifier, id));
  }

  @Get(':recordId/archived-fields')
  @GuestAccessible()
  async archivedFields(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Param('recordId') id: string) {
    await this.rejectExternal(context, parseInput(identifier, appId));
    return this.service.readArchive(context, parseInput(identifier, appId), parseInput(identifier, id));
  }

  @Get(':recordId/history/export')
  @ApiProduces('application/json')
  async exportHistory(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('recordId') id: string, @Query() query: unknown) {
    await this.rejectExternal(context, parseInput(identifier, appId));
    const { includeArchived } = parseInput(historyExportQuery, query);
    return this.service.historyExport(context, parseInput(identifier, appId), parseInput(identifier, id), includeArchived === 'true');
  }

  @Get(':recordId/history')
  @AllowApiToken('view')
  @GuestAccessible()
  async history(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Param('recordId') id: string,
    @Query() query: unknown) {
    await this.rejectExternal(context, parseInput(identifier, appId));
    return this.service.history(context, parseInput(identifier, appId), parseInput(identifier, id),
      parseInput(historyQuery, query ?? {}));
  }

  @Get(':recordId')
  @AllowApiToken('view')
  @AllowOAuth('records:view')
  @GuestAccessible()
  async get(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Param('recordId') id: string) {
    await this.rejectExternal(context, parseInput(identifier, appId));
    return this.service.get(context, parseInput(identifier, appId), parseInput(identifier, id));
  }

  @Put(':recordId')
  @AllowApiToken('edit')
  @AllowOAuth('records:edit')
  @GuestAccessible()
  async update(
    @AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('recordId') id: string, @Body() body: unknown,
    @Headers('x-turnstile-token') turnstile: string | undefined,
    @Headers('cf-connecting-ip') cfIp: string | undefined, @Headers('x-forwarded-for') forwardedFor: string | undefined,
  ) {
    await this.guestGate(context, turnstile, cfIp, forwardedFor);
    await this.rejectExternal(context, parseInput(identifier, appId));
    return this.service.update(context, parseInput(identifier, appId), parseInput(identifier, id), parseInput(updateInput, body));
  }

  @Post(':recordId/restore-revision')
  async restoreRevision(
    @AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('recordId') id: string, @Body() body: unknown,
    @Headers('x-turnstile-token') turnstile: string | undefined,
    @Headers('cf-connecting-ip') cfIp: string | undefined, @Headers('x-forwarded-for') forwardedFor: string | undefined,
  ) {
    await this.guestGate(context, turnstile, cfIp, forwardedFor);
    await this.rejectExternal(context, parseInput(identifier, appId));
    return this.service.restoreToRevision(context, parseInput(identifier, appId), parseInput(identifier, id),
      parseInput(restoreInput, body));
  }

  @Post(':recordId/actions/:actionId/prepare')
  async prepareAction(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('recordId') id: string, @Param('actionId') actionId: string) {
    await this.rejectExternal(context, parseInput(identifier, appId));
    return this.service.prepareAction(context, parseInput(identifier, appId), parseInput(identifier, id),
      parseInput(identifier, actionId));
  }
}
