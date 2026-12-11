import { createHash } from 'node:crypto';
import {
  BadRequestException, Injectable, NotFoundException, ServiceUnavailableException,
} from '@nestjs/common';
import {
  and, eq, records, recordTableRows, recordWorkflowState, sql, tenants, TenantContext, TenantTransaction, withTenantTransaction,
} from '@suzubase/db';
import {
  fieldContract, multiOptionFieldTypes, AggregateGroupKey, AggregateMeasure, AggregateQuerySpec,
  groupableFieldType, measureFieldTypeOk, conditionFieldTypeOk, bucketFieldTypeOk,
  AggregateResult, AggregateResultRow, FieldDefinition,
} from '@suzubase/shared-types';
import { AppSchemaService } from './app-schema';
import { AuthorizationService } from './authorization';
import { RecordQueryService } from './record-query';
import { postgresErrorCode } from './validation';

/**
 * Contract I (Aggregation Planner). The single execution path for grouped
 * aggregation: charts, crosstab totals and scheduled snapshots all go through
 * here; consumers never write their own SQL against records (R-A1).
 *
 * Guardrails (R-A3, initial caps as frozen in the contract): statement
 * timeout 3000ms, per-dimension cardinality <= 1000 groups, combined
 * cardinality <= 10000 cells, output <= 10000 rows. Cost is estimated from
 * field cardinality BEFORE execution; over-budget specs are rejected with
 * the offending dimension named instead of running first and failing later.
 */
export const AGGREGATE_TIMEOUT_MS = 3000;
export const MAX_DIMENSION_GROUPS = 1000;
export const MAX_COMBINED_GROUPS = 10000;
export const MAX_OUTPUT_ROWS = 10000;
export const MAX_PAGE_LIMIT = 1000;

const NUMERIC_TEXT = /^-?[0-9]+(\.[0-9]+)?$/;

type FieldMap = Map<string, FieldDefinition>;

/**
 * A value source the planner can read: a top-level field, or one subtable
 * column (R7-W2C J4). Column values live in record_table_rows keyed by the
 * column's own fieldId; a spec addresses a column by that fieldId and the
 * planner resolves it against the owning table. The structural subset below
 * is all the planner reads, so top-level fields and table columns both
 * satisfy it.
 */
interface ValueField {
  fieldId: string;
  name: string;
  type: FieldDefinition['type'];
  options: FieldDefinition['options'];
}

interface ResolvedField {
  def: ValueField;
  /** Owning table field when the spec fieldId addresses a subtable column. */
  table?: FieldDefinition;
}

type ResolvedMap = Map<string, ResolvedField>;

interface SortElement {
  /** SQL expression producing the sort value inside the grouped subquery. */
  expr: ReturnType<typeof sql>;
  kind: 'numeric' | 'text';
}

@Injectable()
export class AggregationService {
  constructor(
    private readonly schema: AppSchemaService,
    private readonly authorization: AuthorizationService,
    private readonly queries: RecordQueryService,
  ) {}

  /** Types that may appear as a group key (display-only/storage-less types cannot).
   * The semantics live in @suzubase/shared-types (groupableFieldType /
   * measureFieldTypeOk / conditionFieldTypeOk) so every chart validator
   * -- including the rollback final-candidate check -- enforces exactly
   * what this planner enforces at runtime. */
  private groupable(field: ValueField) {
    return groupableFieldType(field.type);
  }

  private measureFieldOk(kind: AggregateMeasure['kind'], field: ValueField) {
    return measureFieldTypeOk(kind, field.type);
  }

  private rawText(fieldId: string) {
    return sql<string | null>`NULLIF(${records.data} ->> ${fieldId}::text, '')`;
  }

  /** FROM-clause fragment joining one subtable's rows (J4). LEFT JOIN keeps
   * records without rows as a single null-column base row. */
  private tableJoin(table: FieldDefinition) {
    return sql`LEFT JOIN ${recordTableRows} ON ${recordTableRows.tenantId} = ${records.tenantId}
      AND ${recordTableRows.appId} = ${records.appId} AND ${recordTableRows.recordId} = ${records.id}
      AND ${recordTableRows.fieldId} = ${table.fieldId}`;
  }

  /** Raw value text of a resolved field, from records or subtable rows. */
  private valueText(resolved: ResolvedField) {
    if (resolved.table) {
      return sql<string | null>`NULLIF(${recordTableRows.data} ->> ${resolved.def.fieldId}::text, '')`;
    }
    return this.rawText(resolved.def.fieldId);
  }

  /** Numeric value expression; calculation snapshots are guarded to numeric text. */
  private numericExpr(resolved: ResolvedField) {
    const raw = this.valueText(resolved);
    if (resolved.def.type === 'calculation') {
      return sql<string | null>`CASE WHEN ${raw} ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (${raw})::numeric END`;
    }
    return sql<string | null>`(${raw})::numeric`;
  }

  private keyExpr(resolved: ResolvedField, bucket: AggregateGroupKey['bucket'], timeZone: string, explodedColumn?: string, fiscalStartMonth = 1) {
    if (explodedColumn) return sql<string | null>`${sql.raw(explodedColumn)}`;
    const field = resolved.def;
    const raw = this.valueText(resolved);
    if (!bucket) return raw;
    if (field.type === 'date') {
      const d = sql`(${raw})::date`;
      switch (bucket) {
        case 'day': return sql<string | null>`to_char(${d}, 'YYYY-MM-DD')`;
        case 'month': return sql<string | null>`to_char(${d}, 'YYYY-MM')`;
        case 'quarter': return sql<string | null>`to_char(${d}, 'YYYY') || '-Q' || to_char(${d}, 'Q')`;
        case 'year': return sql<string | null>`to_char(${d}, 'YYYY')`;
        // R7-B (Q8): the fiscal year begins in the application's configured
        // start month; the label is the calendar year in which it begins.
        case 'fiscalYear': return sql<string | null>`to_char(${d} - make_interval(months => ${fiscalStartMonth - 1}), 'YYYY')`;
      }
    }
    // datetime: stored as UTC ISO; bucket on the tenant-local calendar (Contract I §3).
    const ts = sql`(${raw})::timestamptz AT TIME ZONE ${timeZone}`;
    switch (bucket) {
      case 'day': return sql<string | null>`to_char(${ts}, 'YYYY-MM-DD')`;
      case 'month': return sql<string | null>`to_char(${ts}, 'YYYY-MM')`;
      case 'quarter': return sql<string | null>`to_char(${ts}, 'YYYY') || '-Q' || to_char(${ts}, 'Q')`;
      case 'year': return sql<string | null>`to_char(${ts}, 'YYYY')`;
      case 'fiscalYear': return sql<string | null>`to_char(${ts} - make_interval(months => ${fiscalStartMonth - 1}), 'YYYY')`;
    }
  }

  /** Canonical (JSON) fragment for one group key — the unique ordering tiebreak. */
  private canonicalPart(field: ValueField, bucket: AggregateGroupKey['bucket'], keyExpr: ReturnType<typeof sql>) {
    if (!bucket && field.type === 'number') {
      return sql`to_jsonb((${keyExpr})::numeric)`;
    }
    return sql`to_jsonb(${keyExpr})`;
  }

  /** Native-order sort expression for one group key. */
  private nativeSort(field: ValueField, bucket: AggregateGroupKey['bucket'], keyExpr: ReturnType<typeof sql>): SortElement {
    if (!bucket && field.type === 'number') return { expr: sql`(${keyExpr})::numeric`, kind: 'numeric' };
    if (!bucket && field.options.length) {
      const values = sql.join(field.options.map(({ value }) => sql`${value}`), sql`, `);
      return { expr: sql`array_position(ARRAY[${values}], ${keyExpr})`, kind: 'numeric' };
    }
    return { expr: keyExpr, kind: 'text' };
  }

  private measureExpr(measure: AggregateMeasure, resolved: ResolvedMap, tableBasis: boolean) {
    // J4: with a subtable in the spec the base rows are record x row, but
    // kintone's record count stays per-record — count distinct records.
    if (measure.kind === 'count') {
      return tableBasis
        ? sql<string>`count(DISTINCT ${records.id})::text`
        : sql<string>`count(*)::text`;
    }
    const entry = resolved.get(measure.fieldId)!;
    const field = entry.def;
    if (measure.kind === 'max' || measure.kind === 'min') {
      if (field.type === 'date' || field.type === 'datetime') {
        const raw = this.valueText(entry);
        return measure.kind === 'max' ? sql<string | null>`max(${raw})` : sql<string | null>`min(${raw})`;
      }
      const num = this.numericExpr(entry);
      return measure.kind === 'max' ? sql<string | null>`max(${num})::text` : sql<string | null>`min(${num})::text`;
    }
    const num = this.numericExpr(entry);
    return measure.kind === 'sum'
      ? sql<string | null>`sum(${num})::text`
      : sql<string | null>`avg(${num})::text`;
  }

  private measureSortKind(measure: AggregateMeasure, resolved: ResolvedMap): 'numeric' | 'text' {
    if (measure.kind === 'max' || measure.kind === 'min') {
      const field = resolved.get(measure.fieldId)!.def;
      if (field.type === 'date' || field.type === 'datetime') return 'text';
    }
    return 'numeric';
  }

  private specHash(appId: string, spec: AggregateQuerySpec) {
    const canonical = JSON.stringify({
      appId, viewId: spec.viewId ?? null, conditions: spec.conditions ?? [],
      workflowState: spec.workflowState ?? null, groupBy: spec.groupBy,
      measures: spec.measures, sort: spec.sort ?? null,
    });
    return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
  }

  private encodeCursor(values: (string | null)[], canonical: string, emitted: number, hash: string) {
    return Buffer.from(JSON.stringify({ v: values, k: canonical, n: emitted, h: hash }), 'utf8').toString('base64url');
  }

  /**
   * Cursor tuples carry EXACT decimal text for numeric elements (GPT R2
   * re-review P1-05): routing a PostgreSQL numeric through JS Number would
   * collapse distinct values beyond 2^53 and break the keyset boundary.
   * decodeCursor therefore requires numeric positions to be canonical
   * decimal strings of bounded length; anything else is a 400.
   */
  private decodeCursor(cursor: string, hash: string, kinds: ('numeric' | 'text' | 'date')[]) {
    let parsed: { v: (string | null)[]; k: string; n: number; h: string };
    try {
      parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    } catch {
      throw new BadRequestException('Invalid aggregation cursor');
    }
    const tupleOk = Array.isArray(parsed.v) && parsed.v.length === kinds.length && parsed.v.every((value, i) => {
      if (value === null) return true;
      if (typeof value !== 'string') return false;
      return kinds[i] !== 'numeric' || (/^-?\d+(\.\d+)?$/.test(value) && value.length <= 128);
    });
    if (parsed.h !== hash || !tupleOk
      || typeof parsed.k !== 'string' || !Number.isSafeInteger(parsed.n) || parsed.n < 0) {
      throw new BadRequestException('Aggregation cursor does not match this query; restart pagination');
    }
    return parsed;
  }

  /**
   * Legacy GET /records/aggregates totals, computed BY the Planner (single
   * aggregation truth, GPT R2 review P1-03): the old URL and response shape
   * are kept; the semantics are the Planner's flat query over the same
   * scope. The historical pre-check is preserved verbatim: asking for a
   * field that is not a visible aggregate-capable field is a 400.
   */
  async legacyTotals(context: TenantContext, appId: string, viewId: string | undefined, fieldIds: string[]) {
    const visible = await withTenantTransaction(context, async (tx) => {
      const { fields } = await this.queries.scope(tx, context, appId, viewId);
      return new Set(fields.filter(({ type }) => fieldContract[type].aggregate).map(({ fieldId }) => fieldId));
    });
    if (fieldIds.some((fieldId) => !visible.has(fieldId))) {
      throw new BadRequestException('Only visible numeric fields support aggregation');
    }
    const measures: AggregateMeasure[] = [{ kind: 'count' },
      ...fieldIds.flatMap((fieldId) => [
        { kind: 'sum', fieldId } as AggregateMeasure, { kind: 'avg', fieldId } as AggregateMeasure,
      ])];
    const result = await this.query(context, appId, { viewId, groupBy: [], measures });
    const row = result.rows[0];
    return {
      count: row?.measures[0] ?? '0',
      fields: fieldIds.map((fieldId, i) => ({
        fieldId, sum: row?.measures[1 + i * 2] ?? null, average: row?.measures[2 + i * 2] ?? null,
      })),
    };
  }

  async query(context: TenantContext, appId: string, spec: AggregateQuerySpec): Promise<AggregateResult> {
    const started = Date.now();
    try {
      return await withTenantTransaction(context, async (tx) => {
        const result = await this.execute(tx, context, appId, spec);
        console.info('Aggregate query', {
          tenantId: context.tenantId, appId,
          groupBy: spec.groupBy.map(({ fieldId, bucket }) => bucket ? `${fieldId}:${bucket}` : fieldId),
          measures: spec.measures.map(({ kind }) => kind),
          rows: result.rows.length, ms: Date.now() - started,
        });
        return result;
      });
    } catch (error) {
      if (postgresErrorCode(error) === '57014') {
        throw new ServiceUnavailableException('Aggregation timed out. Narrow the filters and retry.');
      }
      throw error;
    }
  }

  /** Fetch every page of a spec (bounded by MAX_OUTPUT_ROWS); used by crosstab assembly. */
  async queryAll(context: TenantContext, appId: string, spec: AggregateQuerySpec): Promise<AggregateResult> {
    const rows: AggregateResultRow[] = [];
    let cursor: string | undefined;
    let basis: AggregateResult | undefined;
    for (;;) {
      const page = await this.query(context, appId, { ...spec, page: { limit: MAX_PAGE_LIMIT, cursor } });
      basis ??= page;
      rows.push(...page.rows);
      if (!page.next) return { ...basis, rows, next: null };
      cursor = page.next;
    }
  }

  /**
   * Crosstab assembly (Contract I §3): cells from the 2-dimension spec; row,
   * column and grand totals are computed as separate record-level specs and
   * returned apart from the cells (cell sums need not equal totals when a
   * multi-value dimension explodes — the bases are labelled per part).
   */
  async crosstab(context: TenantContext, appId: string, spec: AggregateQuerySpec) {
    if (spec.groupBy.length !== 2) throw new BadRequestException('Crosstab requires exactly two group dimensions');
    if (spec.measures.some(({ kind }) => kind === 'min' || kind === 'max')) {
      throw new BadRequestException('Crosstab does not support min/max measures');
    }
    const [rowKey, colKey] = spec.groupBy;
    const base = { viewId: spec.viewId, conditions: spec.conditions, workflowState: spec.workflowState, measures: spec.measures, sort: spec.sort };
    const cells = await this.queryAll(context, appId, { ...base, groupBy: spec.groupBy });
    const rowTotals = await this.queryAll(context, appId, { ...base, groupBy: [rowKey] });
    const colTotals = await this.queryAll(context, appId, { ...base, groupBy: [colKey] });
    const grandTotal = await this.queryAll(context, appId, { ...base, groupBy: [] });
    const rowKeys = new Set(cells.rows.map(({ keys }) => JSON.stringify(keys[0])));
    const colKeys = new Set(cells.rows.map(({ keys }) => JSON.stringify(keys[1])));
    if (rowKeys.size > 1000 || colKeys.size > 50 || cells.rows.length > MAX_COMBINED_GROUPS) {
      throw new BadRequestException(
        `Crosstab exceeds its limits (rows ${rowKeys.size}/1000, columns ${colKeys.size}/50, cells ${cells.rows.length}/${MAX_COMBINED_GROUPS})`);
    }
    return { cells, rowTotals, colTotals, grandTotal: grandTotal.rows[0] ?? null };
  }

  private async execute(tx: TenantTransaction, context: TenantContext, appId: string, spec: AggregateQuerySpec): Promise<AggregateResult> {
    if (!Array.isArray(spec.measures) || spec.measures.length < 1) {
      throw new BadRequestException('Aggregation requires at least one measure');
    }
    if (!Array.isArray(spec.groupBy) || spec.groupBy.length > 3) {
      throw new BadRequestException('Aggregation supports at most three group dimensions');
    }
    const { app, fields: definitions, access } = await this.schema.access(tx, context, appId, 'view');
    const fields: FieldMap = new Map(definitions.map((field) => [field.fieldId, field]));
    const scoped = await this.queries.scope(tx, context, appId, spec.viewId);
    const [{ timeZone }] = await tx.select({ timeZone: tenants.timeZone }).from(tenants)
      .where(eq(tenants.id, context.tenantId));

    // J4 resolution: a spec fieldId may address a subtable column by the
    // column's own fieldId. Top-level fields win; a column id found in more
    // than one table is ambiguous and rejected.
    const columnOwners = new Map<string, FieldDefinition[]>();
    for (const definition of definitions) {
      if (definition.type !== 'table' || !definition.table) continue;
      for (const column of definition.table.fields) {
        const owners = columnOwners.get(column.fieldId) ?? [];
        owners.push(definition);
        columnOwners.set(column.fieldId, owners);
      }
    }
    const resolved: ResolvedMap = new Map();
    const resolve = (fieldId: string): ResolvedField => {
      const cached = resolved.get(fieldId);
      if (cached) return cached;
      let entry: ResolvedField;
      const top = fields.get(fieldId);
      if (top) {
        entry = { def: top };
      } else {
        const owners = columnOwners.get(fieldId) ?? [];
        if (owners.length > 1) {
          throw new BadRequestException('Field id is ambiguous across subtables in aggregation spec');
        }
        if (!owners.length) throw new BadRequestException('Unknown field in aggregation spec');
        const table = owners[0];
        const column = table.table!.fields.find(({ fieldId: id }) => id === fieldId)!;
        entry = {
          def: {
            fieldId: column.fieldId, name: `${table.name} > ${column.name}`,
            type: column.type, options: column.options,
          },
          table,
        };
      }
      resolved.set(fieldId, entry);
      return entry;
    };

    // Permission gate (R-A2): any invisible spec field rejects the whole
    // query as not-found; fieldDecision already accounts for formula refs.
    // A subtable column is gated by its owning table field's decision.
    const deny = (fieldId: string) => {
      const entry = resolve(fieldId);
      const gateId = entry.table ? entry.table.fieldId : fieldId;
      if (!this.authorization.fieldDecision(access, gateId, 'view').allowed) throw new NotFoundException('无权限');
    };
    for (const { fieldId, bucket } of spec.groupBy) {
      deny(fieldId);
      const field = resolve(fieldId).def;
      if (!this.groupable(field)) throw new BadRequestException(`Field ${field.name} cannot be grouped`);
      if (bucket && !bucketFieldTypeOk(field.type)) {
        throw new BadRequestException('Date buckets apply only to date/datetime fields');
      }
    }
    for (const measure of spec.measures) {
      if (measure.kind === 'count') continue;
      deny(measure.fieldId);
      if (!this.measureFieldOk(measure.kind, resolve(measure.fieldId).def)) {
        throw new BadRequestException(`Measure ${measure.kind} is not supported for that field type`);
      }
    }
    for (const condition of spec.conditions ?? []) {
      deny(condition.fieldId);
      if (resolve(condition.fieldId).table) {
        throw new BadRequestException('Conditions on subtable columns are not supported in aggregation');
      }
      if (!conditionFieldTypeOk(fields.get(condition.fieldId)!.type)) {
        throw new BadRequestException('Unsupported aggregation condition field');
      }
    }
    // J4: one spec may draw columns from at most one subtable — the row
    // explosion is per-table, and two tables would multiply against each
    // other instead of aggregating either.
    const referencedTables = new Map<string, FieldDefinition>();
    for (const { fieldId } of spec.groupBy) {
      const { table } = resolve(fieldId);
      if (table) referencedTables.set(table.fieldId, table);
    }
    for (const measure of spec.measures) {
      if (measure.kind === 'count') continue;
      const { table } = resolve(measure.fieldId);
      if (table) referencedTables.set(table.fieldId, table);
    }
    if (referencedTables.size > 1) {
      throw new BadRequestException('Aggregation can reference columns of only one subtable per query');
    }
    const tableRef = [...referencedTables.values()][0];
    // W2C-CODE-01 (GPT R1, adjudication C): when a spec references subtable
    // columns, a top-level value measure would repeat once per joined row
    // and present an inflated figure as a record-level total. Reject the
    // mix; top-level grouping and the record count stay allowed.
    if (tableRef) {
      for (const measure of spec.measures) {
        if (measure.kind === 'count') continue;
        if (!resolve(measure.fieldId).table) {
          throw new BadRequestException(
            'Top-level value measures cannot be combined with subtable columns in one aggregation');
        }
      }
    }
    const sort = spec.sort ?? { by: 'groupKey' as const, direction: 'asc' as const };
    if (sort.by === 'measure') {
      const index = sort.measureIndex ?? 0;
      if (!spec.measures[index]) throw new BadRequestException('Sort measure index out of range');
    }

    await tx.execute(sql`SET LOCAL statement_timeout = '3000ms'`);

    // Scope: view conditions come from scope(); spec conditions and the
    // optional workflow filter are conjoined on the same path.
    const extra = [
      ...(spec.conditions ?? []).map((condition) =>
        this.authorization.condition(context, condition, access.types.get(condition.fieldId))),
      spec.workflowState ? and(eq(records.status, spec.workflowState), sql`EXISTS (
        SELECT 1 FROM ${recordWorkflowState} WHERE ${recordWorkflowState.tenantId} = ${records.tenantId}
          AND ${recordWorkflowState.appId} = ${records.appId} AND ${recordWorkflowState.recordId} = ${records.id}
      )`) : undefined,
    ];
    const where = and(scoped.where, ...extra);

    // Cost pre-check (R-A3): per-dimension cardinality estimate first.
    const explodedDims = spec.groupBy
      .map(({ fieldId }, index) => ({ field: resolve(fieldId).def, fieldId, index }))
      .filter(({ field }) => multiOptionFieldTypes.has(field.type));
    const estimates: number[] = [];
    for (const [index, key] of spec.groupBy.entries()) {
      const entry = resolve(key.fieldId);
      const field = entry.def;
      const estimate = await this.estimateCardinality(tx, where, entry, key.bucket, timeZone, app.fiscalYearStartMonth);
      if (estimate > MAX_DIMENSION_GROUPS) {
        throw new BadRequestException(
          `Group dimension ${index + 1} (${field.name}) exceeds ${MAX_DIMENSION_GROUPS} groups (estimated ${estimate}); narrow the filters`);
      }
      estimates[index] = estimate;
    }
    const combined = estimates.reduce((a, b) => a * b, 1);
    if (spec.groupBy.length > 1 && combined > MAX_COMBINED_GROUPS) {
      throw new BadRequestException(
        `Combined grouping exceeds ${MAX_COMBINED_GROUPS} cells (estimated ${combined}); narrow the filters`);
    }

    // Base rows: a referenced subtable LEFT JOINs its rows (J4); multi-value
    // group dimensions explode laterally (Contract I §3).
    const exploded = new Map<number, string>(); // groupBy index -> column alias
    let from = sql`${records}`;
    if (tableRef) from = sql`${records} ${this.tableJoin(tableRef)}`;
    if (explodedDims.length) {
      const joins: ReturnType<typeof sql>[] = [];
      for (const { fieldId, index } of explodedDims) {
        const alias = `__gk${index}`;
        exploded.set(index, alias);
        const raw = this.valueText(resolve(fieldId));
        joins.push(sql`LEFT JOIN LATERAL (
          SELECT v AS ${sql.raw(alias)} FROM jsonb_array_elements_text(COALESCE((${raw})::jsonb, '[]'::jsonb)) AS v
          UNION ALL
          SELECT NULL WHERE COALESCE((${raw})::jsonb, '[]'::jsonb) = '[]'::jsonb
        ) ${sql.raw('e' + index)} ON true`);
      }
      from = sql`${from} ${sql.join(joins, sql` `)}`;
    }

    const keyExprs = spec.groupBy.map((key, index) => {
      return this.keyExpr(resolve(key.fieldId), key.bucket, timeZone, exploded.get(index), app.fiscalYearStartMonth);
    });
    const canonical = spec.groupBy.length
      ? sql`jsonb_build_array(${sql.join(spec.groupBy.map((key, index) =>
          this.canonicalPart(resolve(key.fieldId).def, key.bucket, keyExprs[index])), sql`, `)})::text`
      : sql<string>`'[]'`;
    const measureExprs = spec.measures.map((measure) => this.measureExpr(measure, resolved, Boolean(tableRef)));

    // Sort tuple (full ordering tuple, Contract I M-01). Sort expressions
    // are computed in a second projection over the grouped columns (k*, m*)
    // referenced by name: re-interpolating a field expression parameterizes
    // it differently from its GROUP BY occurrence, and PostgreSQL rejects
    // it as ungrouped. Measure sort values are cast to numeric so ordering
    // is numeric, not lexicographic.
    const sortElements: SortElement[] = sort.by === 'measure'
      ? [{
          expr: this.measureSortKind(spec.measures[sort.measureIndex ?? 0], resolved) === 'numeric'
            ? sql`(${sql.raw('m' + (sort.measureIndex ?? 0))})::numeric`
            : sql`${sql.raw('m' + (sort.measureIndex ?? 0))}`,
          kind: this.measureSortKind(spec.measures[sort.measureIndex ?? 0], resolved),
        }]
      : spec.groupBy.map((key, index) =>
          this.nativeSort(resolve(key.fieldId).def, key.bucket, sql.raw('k' + index)));

    // Grouped subquery in two projections: grouping first (keys, canon,
    // measures), then the sort columns over the grouped output. The keyset
    // predicate references the computed columns (k*, m*, s*, canon) by name
    // in the outer query.
    const grouped = sql`(
      SELECT ${sql.join([
        ...keyExprs.map((expr, i) => sql`${expr} AS ${sql.raw('k' + i)}`),
        sql`${canonical} AS canon`,
        ...measureExprs.map((expr, i) => sql`${expr} AS ${sql.raw('m' + i)}`),
      ], sql`, `)}
      FROM ${from}
      WHERE ${where}
      ${keyExprs.length ? sql`GROUP BY ${sql.raw(Array.from({ length: keyExprs.length + 1 }, (_, i) => String(i + 1)).join(', '))}` : sql``}
    )`;
    const inner = sortElements.length
      ? sql`(SELECT *, ${sql.join(sortElements.map(({ expr }, i) => sql`${expr} AS ${sql.raw('s' + i)}`), sql`, `)} FROM ${grouped} AS grouped)`
      : grouped;

    const hash = this.specHash(appId, spec);
    const limit = Math.min(Math.max(spec.page?.limit ?? MAX_PAGE_LIMIT, 1), MAX_PAGE_LIMIT);
    let emitted = 0;
    let predicate: ReturnType<typeof sql> | undefined;
    if (spec.page?.cursor) {
      const cursor = this.decodeCursor(spec.page.cursor, hash, sortElements.map(({ kind }) => kind));
      emitted = cursor.n;
      if (emitted + limit > MAX_OUTPUT_ROWS) {
        throw new BadRequestException(`Aggregation output exceeds ${MAX_OUTPUT_ROWS} rows`);
      }
      predicate = this.keysetPredicate(sortElements, sort.direction, cursor.v, cursor.k);
    }

    // B2B-MERGE-1: the canon tiebreak compares under COLLATE "C" (byte
    // order). Under a linguistic database collation (e.g. en_US.UTF-8)
    // punctuation is ignored at the primary level, so '["won"]' sorts
    // AFTER '[null]' there but before it under C -- tied measure groups
    // flipped order depending on the database's collation, which made
    // the planner's ordering differ between environments. The keyset
    // predicate's canon comparison uses the same collation.
    const order = sql.join([
      ...sortElements.map((_, i) => sql`${sql.raw('s' + i)} ${sql.raw(sort.direction === 'desc' ? 'DESC' : 'ASC')} NULLS LAST`),
      sql`canon COLLATE "C" ASC`,
    ], sql`, `);
    const { rows } = await tx.execute(sql`
      SELECT * FROM ${inner} AS g
      ${predicate ? sql`WHERE ${predicate}` : sql``}
      ORDER BY ${order}
      LIMIT ${limit + 1}
    `) as unknown as { rows: Record<string, unknown>[] };

    const pageRows = rows.slice(0, limit);
    const resultRows: AggregateResultRow[] = pageRows.map((row) => ({
      keys: spec.groupBy.map((_, i) => (row['k' + i] as string | null) ?? null),
      canonical: row.canon as string,
      measures: spec.measures.map((_, i) => (row['m' + i] as string | null) ?? null),
    }));
    let next: string | null = null;
    if (rows.length > limit && pageRows.length) {
      const last = pageRows[pageRows.length - 1];
      const values = sortElements.map((_, i) => {
        const value = last['s' + i];
        if (value === null || value === undefined) return null;
        // Exact text for every kind — numerics keep their full PostgreSQL
        // decimal representation (never a JS Number round-trip).
        return String(value);
      });
      next = this.encodeCursor(values, last.canon as string, emitted + pageRows.length, hash);
    }
    const explodedBasis = explodedDims.length > 0;
    const tableBasis = Boolean(tableRef);
    return {
      rows: resultRows,
      cursorSemantics: 'live',
      // With a subtable in the spec the count is DISTINCT records even when
      // a multi-value dimension also explodes (J4: counts stay per-record).
      countBasis: !tableBasis && spec.groupBy.length && explodedBasis ? 'option-hits' : 'records',
      ...(tableBasis && spec.measures.some(({ kind }) => kind !== 'count')
        ? { measureBasis: 'table-rows' as const }
        : explodedBasis && spec.measures.some(({ kind }) => kind !== 'count')
          ? { measureBasis: 'exploded-contributions' as const }
          : {}),
      next,
    };
  }

  private async estimateCardinality(
    tx: TenantTransaction,
    where: ReturnType<typeof and>,
    entry: ResolvedField,
    bucket: AggregateGroupKey['bucket'],
    timeZone: string,
    fiscalStartMonth = 1,
  ) {
    const field = entry.def;
    const from = entry.table ? sql`${records} ${this.tableJoin(entry.table)}` : sql`${records}`;
    if (multiOptionFieldTypes.has(field.type)) {
      const raw = this.valueText(entry);
      const { rows } = await tx.execute(sql`
        SELECT count(DISTINCT v)::int AS n FROM ${from}
        LEFT JOIN LATERAL jsonb_array_elements_text(COALESCE((${raw})::jsonb, '[]'::jsonb)) AS v ON true
        WHERE ${where}
      `) as unknown as { rows: { n: number }[] };
      return rows[0].n;
    }
    const expr = this.keyExpr(entry, bucket, timeZone, undefined, fiscalStartMonth);
    const { rows } = await tx.execute(sql`
      SELECT count(DISTINCT ${expr})::int AS n FROM ${from} WHERE ${where}
    `) as unknown as { rows: { n: number }[] };
    return rows[0].n;
  }

  /**
   * Keyset continuation over the full sort tuple with NULLS LAST in both
   * directions; the canonical key is the final tiebreak (Contract I M-01).
   */
  private keysetPredicate(
    elements: SortElement[],
    direction: 'asc' | 'desc',
    values: (string | number | null)[],
    canonical: string,
  ) {
    const cast = (kind: 'numeric' | 'text', value: string | number) =>
      kind === 'numeric' ? sql`${String(value)}::numeric` : sql`${String(value)}::text`;
    const branches: ReturnType<typeof sql>[] = [];
    for (let i = 0; i < elements.length; i++) {
      const column = sql.raw('s' + i);
      const value = values[i];
      const equals: ReturnType<typeof sql>[] = [];
      for (let j = 0; j < i; j++) {
        const prior = sql.raw('s' + j);
        const priorValue = values[j];
        equals.push(priorValue === null
          ? sql`${prior} IS NULL`
          : sql`${prior} = ${cast(elements[j].kind, priorValue)}`);
      }
      // NULL cursor value: nothing sorts after NULL at this element except
      // through later tuple elements, which subsequent branches (whose
      // equality prefix includes this element's IS NULL) and the final
      // canonical branch cover. Emit no branch for this element.
      if (value === null) continue;
      const cmp = direction === 'desc' ? sql`<` : sql`>`;
      let after: ReturnType<typeof sql>;
      after = sql`(${column} IS NOT NULL AND ${column} ${cmp} ${cast(elements[i].kind, value)}) OR ${column} IS NULL`;
      branches.push(equals.length
        ? sql`(${sql.join([...equals, sql`(${after})`], sql` AND `)})`
        : sql`(${after})`);
    }
    const allEqual = elements.map((element, i) => values[i] === null
      ? sql`${sql.raw('s' + i)} IS NULL`
      : sql`${sql.raw('s' + i)} = ${cast(element.kind, values[i]!)}`);
    branches.push(sql`(${sql.join([...allEqual, sql`canon COLLATE "C" > ${canonical}`], sql` AND `)})`);
    return sql`(${sql.join(branches, sql` OR `)})`;
  }
}
