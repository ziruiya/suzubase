import { listPredicate, numericListValue } from './list-view';
import { viewInput } from './view-input';
import type { z } from 'zod';
import { BadRequestException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import {
  and, eq, gt, isNull, or, records, recordUniqueValues, recordWorkflowState, sql, tenants, workflowAssignments, TenantContext, TenantTransaction, withTenantTransaction,
} from '@suzubase/db';
import { fieldContract, AppAction, LookupConfiguration, RecordData, RelatedConfiguration, ReferencePresentation, ViewCondition, SavedView, listFilterKind } from '@suzubase/shared-types';
import { AppSchemaService } from './app-schema';
import { normalizeValue } from './field-values';
import { AuthorizationService } from './authorization';
import { uniqueKey } from './schema-preflight';
import { ExternalDataService } from './external-apps';
import { postgresErrorCode } from './validation';

/** CORE-B8 (U-03 / D-07): saved-view conditions plus the ad-hoc-only
 * partial-match operators. Kept out of the shared ViewCondition type so
 * saved views, ACL rules and reference presentations cannot acquire the
 * new operators by accident. */
export type AdhocCondition = ViewCondition
  | { fieldId: string; operator: 'contains' | 'notContains'; value: string };

export function workflowStatePredicate(code: string) {
  return and(eq(records.status, code), sql`EXISTS (
    SELECT 1 FROM ${recordWorkflowState} WHERE ${recordWorkflowState.tenantId} = ${records.tenantId}
      AND ${recordWorkflowState.appId} = ${records.appId} AND ${recordWorkflowState.recordId} = ${records.id}
  )`);
}

@Injectable()
export class RecordQueryService {
  constructor(private readonly schema: AppSchemaService, private readonly authorization: AuthorizationService,
    private readonly external: ExternalDataService) {}

  async visibleRecords(tx: TenantTransaction, context: TenantContext, appId: string, missingMessage?: string) {
    const source = await this.schema.access(tx, context, appId, 'view', false, missingMessage);
    const visible = and(
      eq(records.tenantId, context.tenantId), eq(records.appId, appId), isNull(records.deletedAt),
      this.authorization.recordScope(source.access, 'view'),
    );
    return { ...source, visible };
  }

  async scope(tx: TenantTransaction, context: TenantContext, appId: string, viewId?: string, action: AppAction = 'view',
    preview?: z.infer<typeof viewInput>) {
    if (action !== 'view') await this.schema.access(tx, context, appId, action);
    const { app, fields: definitions, access, visible } = await this.visibleRecords(tx, context, appId);
    const fields = definitions.filter(({ fieldId }) => this.authorization.fieldDecision(access, fieldId, 'view').allowed);
    const types = new Map(fields.map(({ fieldId, type }) => [fieldId, type]));
    const configuration = this.schema.visibleViews(await this.schema.getViews(tx, context, appId, app.publishedSchemaVersion), access);
    const activeId = viewId ?? configuration.defaultId;
    let view: SavedView | undefined = configuration.views.find(({ id }) => id === activeId);
    if (preview) {
      const managed = await this.schema.managedApp(tx, context, appId);
      const draftFields = await this.schema.getFields(tx, context, appId, managed.draftSchemaVersion ?? managed.publishedSchemaVersion);
      const candidate = await this.schema.validateView(tx, context, appId, preview, draftFields);
      const publishedIds = new Set(definitions.map(({ fieldId }) => fieldId));
      for (const { fieldId, type } of draftFields) {
        if (!publishedIds.has(fieldId) && this.authorization.fieldDecision(access, fieldId, 'view').allowed) {
          types.set(fieldId, type);
        }
      }
      const references: { fieldId: string }[] = [...candidate.conditions, ...candidate.list?.filters ?? [], ...candidate.list?.sorts ?? []];
      if (candidate.sort) references.push(candidate.sort);
      if (candidate.pastDateFieldId) references.push({ fieldId: candidate.pastDateFieldId });
      if (references.some(({ fieldId }) => !types.has(fieldId))) throw new BadRequestException('View fields are unavailable');
      view = {
        ...candidate, id: '',
        list: candidate.list && {
          ...candidate.list, summaries: candidate.list.summaries.filter(({ fieldId }) => types.has(fieldId)),
        },
      };
    } else if (activeId && !view) throw new BadRequestException('Unknown published view');

    const sorts = (view?.list?.sorts ?? (view?.sort ? [view.sort] : [])).map(({ fieldId, direction }) => {
      const numeric = view?.list ? listFilterKind(types.get(fieldId)!) === 'number' : types.get(fieldId) === 'number';
      const raw = sql<string>`NULLIF(${records.data} ->> ${fieldId}::text, '')`;
      const value = numeric ? view?.list ? numericListValue(fieldId) : sql`(${raw})::numeric` : raw;
      return { value, numeric, descending: direction === 'desc' };
    });
    const order = [...sorts.map(({ value, descending }) => sql`${value} ${descending ? sql`DESC` : sql`ASC`} NULLS LAST`), records.recordNo];
    const filters = view?.list?.filters.map((filter) => listPredicate(filter, types.get(filter.fieldId)!)) ?? [];
    const where = and(
      visible,
      view?.workflowState ? workflowStatePredicate(view.workflowState) : undefined,
      view?.assignedToMe ? sql`EXISTS (
        SELECT 1 FROM ${workflowAssignments} WHERE ${workflowAssignments.tenantId} = ${records.tenantId}
          AND ${workflowAssignments.appId} = ${records.appId} AND ${workflowAssignments.recordId} = ${records.id}
          AND ${workflowAssignments.userId} = ${context.userId} AND ${workflowAssignments.active}
      )` : undefined,
      view?.pastDateFieldId ? sql`NULLIF(${records.data}->>${view.pastDateFieldId}::text, '') <
        (SELECT ((CURRENT_TIMESTAMP AT TIME ZONE ${tenants.timeZone})::date)::text FROM ${tenants}
          WHERE ${tenants.id} = ${context.tenantId})` : undefined,
      view?.list?.match === 'any' ? or(...filters) : and(...filters),
      ...view?.conditions.map((condition) => this.authorization.condition(context, condition, access.types.get(condition.fieldId))) ?? [],
    );
    return { where, order, sorts, view, fields, data: this.authorization.projection(access), access };
  }
  // O3 (R7-F): ad-hoc condition search scope. Conditions are evaluated by
  // the SAME AuthorizationService.condition evaluator the view path uses;
  // groups are AND-ed internally and OR-ed across groups (DNF), so a
  // single group is exactly equivalent to a view with those conditions.
  // CORE-B8 (U-03 / D-07): the ad-hoc surface additionally accepts
  // contains / notContains (AdhocCondition). Those two are evaluated
  // locally here -- AuthorizationService.condition and the saved-view /
  // ACL condition semantics stay frozen -- with the exact predicate the
  // shipped list filters use (list-view.ts listPredicate: strpos over
  // the raw stored text, value verbatim, no LIKE wildcards), restricted
  // to fields whose listFilterKind is 'text'. The field-visibility gate
  // above (fields the caller may not view are refused before any
  // predicate is built) and recordScope below apply unchanged, so a
  // partial match can never reach a field or record the caller cannot
  // already see.
  async adhocScope(tx: TenantTransaction, context: TenantContext, appId: string,
    groups: AdhocCondition[][]) {
    const { fields: definitions, access } = await this.schema.access(tx, context, appId, 'view');
    const visible = new Map(definitions
      .filter(({ fieldId }) => this.authorization.fieldDecision(access, fieldId, 'view').allowed)
      .map((field) => [field.fieldId, field]));
    const predicates = groups.map((group) => and(...group.map((raw) => {
      const field = visible.get(raw.fieldId);
      if (!field || !fieldContract[field.type].filter) {
        throw new BadRequestException('Condition field is not searchable');
      }
      if (raw.operator === 'contains' || raw.operator === 'notContains') {
        if (listFilterKind(field.type) !== 'text') {
          throw new BadRequestException('Partial match requires a text field');
        }
        const rawText = sql`(${records.data} ->> ${raw.fieldId}::text)`;
        return raw.operator === 'contains'
          ? sql`strpos(${rawText}, ${raw.value}) > 0`
          : sql`strpos(${rawText}, ${raw.value}) = 0`;
      }
      if (raw.operator === 'current-user' && field.type !== 'user') {
        throw new BadRequestException('current-user requires a user field');
      }
      if (raw.operator === 'current-user-group' && field.type !== 'group') {
        throw new BadRequestException('current-user-group requires a group field');
      }
      let condition = raw;
      if ('value' in raw && raw.value !== undefined) {
        const normalized = normalizeValue(field.type, raw.value, field.options);
        if (normalized === undefined) throw new BadRequestException('Invalid condition value');
        condition = { ...raw, value: normalized };
      }
      return this.authorization.condition(context, condition as never, access.types.get(raw.fieldId));
    })));
    const where = and(
      eq(records.tenantId, context.tenantId), eq(records.appId, appId), isNull(records.deletedAt),
      this.authorization.recordScope(access, 'view'),
      or(...predicates),
    );
    const fields = definitions.filter(({ fieldId }) => this.authorization.fieldDecision(access, fieldId, 'view').allowed);
    return { where, fields, data: this.authorization.projection(access), access };
  }

  async lookupSource(tx: TenantTransaction, context: TenantContext, config: LookupConfiguration,
    match: { key: string } | { recordId: string },
  ) {
    const { fields, access } = await this.schema.access(tx, context, config.appId, 'view');
    const key = fields.find(({ fieldId }) => fieldId === config.keyFieldId);
    const ids = [config.keyFieldId, ...config.copies.map(({ sourceFieldId }) => sourceFieldId)];
    if (!key?.uniqueValue || ids.some((id) => !this.authorization.fieldDecision(access, id, 'view').allowed)) {
      throw new NotFoundException('无权限');
    }
    // X-W5 (U-12): a lookup whose source is an external application
    // resolves LIVE against the external system. No snapshot values are
    // produced for copying by this path's external branch consumers --
    // records.ts skips the copy step for external sources.
    const externalBinding = await this.external.binding(tx, context, config.appId);
    if (externalBinding) {
      if (!externalBinding.connectionEnabled || !externalBinding.validated) throw new NotFoundException('无权限');
      const keyMapping = externalBinding.mappings.find((mapping) => mapping.fieldId === config.keyFieldId);
      if (!keyMapping) throw new NotFoundException('无权限');
      const row = 'recordId' in match
        ? await this.external.getRow(externalBinding, match.recordId)
        : await this.external.sourceByMatch(externalBinding, keyMapping.externalName, match.key);
      if (!row) return undefined;
      const converted = this.external.convertRow(externalBinding, row);
      return { id: converted.key ?? '', revision: 1, data: converted.data as RecordData };
    }
    const scope = and(eq(records.tenantId, context.tenantId), eq(records.appId, config.appId),
      isNull(records.deletedAt), this.authorization.recordScope(access, 'view'));
    const query = tx.select({ id: records.id, revision: records.revision, data: this.authorization.projection(access) }).from(records);
    const [row] = 'recordId' in match
      ? await query.where(and(scope, eq(records.id, match.recordId)))
      : await query.innerJoin(recordUniqueValues, and(
        eq(recordUniqueValues.tenantId, records.tenantId), eq(recordUniqueValues.appId, records.appId),
        eq(recordUniqueValues.recordId, records.id), eq(recordUniqueValues.fieldId, config.keyFieldId),
        eq(recordUniqueValues.normalizedValue, uniqueKey(match.key)),
      )).where(scope);
    return row;
  }

  async relatedPage(tx: TenantTransaction, context: TenantContext, config: RelatedConfiguration, data: RecordData, after?: string) {
    const page = await this.referencePage(tx, context, config.appId, config,
      { fieldId: config.matchFieldId, value: data[config.localFieldId] ?? '' }, config.pageSize, after, true);
    return { ...page, count: page.count! };
  }

  async referencePage(tx: TenantTransaction, context: TenantContext, appId: string, config: ReferencePresentation,
    match: { fieldId: string; value: string; prefix?: boolean }, limit: number, after?: string, includeCount = false,
  ) {
    const { fields, access } = await this.schema.access(tx, context, appId, 'view');
    const visible = (id: string) => access.types.has(id) && this.authorization.fieldDecision(access, id, 'view').allowed;
    const predicates = [match.fieldId, ...config.conditions?.map(({ fieldId }) => fieldId) ?? []];
    if (config.sort) predicates.push(config.sort.fieldId);
    if (predicates.some((id) => !visible(id))) throw new NotFoundException('无权限');

    // X-W5: reference pages whose target is an external application are
    // served live from the external system (U-12); the visibility checks
    // above have already run against the target app's field definitions.
    const externalBinding = await this.external.binding(tx, context, appId);
    if (externalBinding) {
      if (!externalBinding.connectionEnabled || !externalBinding.validated) throw new NotFoundException('无权限');
      return this.external.referencePage(externalBinding, {
        matchFieldId: match.fieldId, match,
        displayFieldIds: config.displayFieldIds ?? [],
        conditions: (config.conditions ?? []).map((condition) => ({
          fieldId: condition.fieldId, operator: condition.operator,
          ...('value' in condition && condition.value !== undefined && { value: condition.value }),
        })),
        ...(config.sort && { sort: config.sort }),
        limit, after, includeCount,
      });
    }
    const display = [...new Set([...config.displayFieldIds ?? [], ...(match.prefix ? [match.fieldId] : [])])];
    const columns = fields.filter(({ fieldId }) => display.includes(fieldId) && visible(fieldId))
      .map(({ fieldId, name }) => ({ fieldId, name }));
    const raw = sql<string>`${records.data} ->> ${match.fieldId}::text`;
    const scope = and(eq(records.tenantId, context.tenantId), eq(records.appId, appId), isNull(records.deletedAt),
      this.authorization.recordScope(access, 'view'),
      match.prefix
        ? sql`length(${raw}) > 0 AND starts_with(lower(${raw}), lower(${match.value}))`
        : match.value === '' ? sql`false`
          : this.authorization.condition(context, { fieldId: match.fieldId, operator: 'eq', value: match.value }, access.types.get(match.fieldId)),
      ...config.conditions?.map((condition) => this.authorization.condition(context, condition, access.types.get(condition.fieldId))) ?? [],
    );
    const sortField = config.sort?.fieldId;
    const direction = config.sort?.direction === 'desc' ? sql`DESC` : sql`ASC`;
    const afterOperator = config.sort?.direction === 'desc' ? sql`<` : sql`>`;
    const sortText = sortField ? sql<string | null>`NULLIF(${records.data} ->> ${sortField}::text, '')` : undefined;
    const numericSort = sortField && access.types.get(sortField) === 'number';
    const sort = sortText && (numericSort ? sql`(${sortText})::numeric` : sortText);

    const afterNumber = after === undefined ? undefined : BigInt(after);
    let cursor = afterNumber === undefined ? undefined : gt(records.recordNo, afterNumber);
    if (cursor && sortText) {
      const [anchor] = await tx.select({ value: sortText }).from(records)
        .where(and(scope, eq(records.recordNo, afterNumber!)));
      if (!anchor) throw new BadRequestException('The reference page changed. Restart the search.');
      if (anchor.value === null) cursor = and(isNull(sort!), cursor);
      else {
        const value = numericSort ? sql`${anchor.value}::numeric` : sql`${anchor.value}`;
        cursor = or(isNull(sort!), sql`${sort} ${afterOperator} ${value}`, and(sql`${sort} = ${value}`, cursor));
      }
    }
    const projection = columns.length
      ? sql<Record<string, string>>`COALESCE((SELECT jsonb_object_agg(key, value) FROM jsonb_each(${records.data})
          WHERE key IN (${sql.join(columns.map(({ fieldId }) => sql`${fieldId}`), sql`,`)})), '{}'::jsonb)`
      : sql<Record<string, string>>`'{}'::jsonb`;
    const rows = await tx.select({ recordNo: records.recordNo, data: projection })
      .from(records).where(and(scope, cursor))
      .orderBy(...sort ? [sql`${sort} ${direction} NULLS LAST`] : [], records.recordNo).limit(limit + 1);
    const total = includeCount
      ? (await tx.select({ count: sql<string>`count(*)::text` }).from(records).where(scope))[0].count
      : undefined;
    return {
      ...(total !== undefined && { count: total }),
      columns, items: rows.slice(0, limit).map(({ data }) => data),
      next: rows.length > limit ? rows[limit - 1].recordNo.toString() : null,
    };
  }

}
