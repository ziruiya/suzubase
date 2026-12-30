import { listTotals } from './list-view';
import { BadRequestException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import {
  and, eq, inArray, recordCategories, recordSearchValues, records, sql, TenantContext, TenantTransaction, withTenantTransaction,
} from '@suzubase/db';
import { categorySubtreeIds, type FieldDefinition } from '@suzubase/shared-types';
import { z } from 'zod';
import { normalizeSearch, perFieldSearchKinds } from './search-projection';
import { AppSchemaService } from './app-schema';
import { RecordQueryService, workflowStatePredicate } from './record-query';
import { identifier, postgresErrorCode } from './validation';

import { publishedWorkflowStates } from './workflow-graph';

export const searchInput = z.strictObject({
  field: identifier,
  query: z.string().trim().min(1).max(512).refine((value) => !/[\x00\p{Surrogate}]/u.test(value)),
  mode: z.enum(['exact', 'prefix', 'tail', 'partial']).default('exact'),
  view: identifier.optional(),
  category: identifier.optional(),
  workflowState: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/).optional(),
  // Controlled traversal for consumers that must see every match (list
  // printing): the window is hard-capped so offset+limit never exceeds
  // SEARCH_WINDOW_MAX; the response count always reports the full total.
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(10000).default(0),
});

export const SEARCH_WINDOW_MAX = 10000;

function upperPrefixBound(prefix: string) {
  const characters = [...prefix];
  while (characters.length) {
    const codePoint = characters.pop()!.codePointAt(0)!;
    if (codePoint === 0x10ffff) continue;
    const next = codePoint === 0xd7ff ? 0xe000 : codePoint + 1;
    return characters.join('') + String.fromCodePoint(next);
  }
  return undefined;
}

@Injectable()
export class SearchService {
  constructor(private readonly query: RecordQueryService, private readonly schema: AppSchemaService) {}

  matchingRecords(tx: TenantTransaction, context: TenantContext, appId: string,
    fields: Pick<FieldDefinition, 'fieldId' | 'type' | 'searchMode'>[], input: z.infer<typeof searchInput>) {
    const field = fields.find(({ fieldId }) => fieldId === input.field);
    if (!field) throw new NotFoundException('无权限');
    const kinds = perFieldSearchKinds(field);
    const kind = input.mode === 'tail' ? 'phone-reverse' : kinds[0];
    // CORE-B8 (U-03 / D-07): 'partial' is a literal substring match over
    // the same normalized projection values exact/prefix use. It is
    // offered for the text-shaped kinds (name / kana / email /
    // customer-id); phone keeps its exact + tail-suffix semantics, so
    // the phone kinds refuse partial. strpos has no wildcard surface,
    // and the match runs inside the caller's tenant/field scope (the
    // field list here is already view-filtered by RecordQueryService),
    // so partial matching cannot widen visibility. Unlike the range
    // modes it cannot use the projection btree as a range; the search
    // statement_timeout in search() bounds the scan.
    if (!kind || !kinds.includes(kind) || (input.mode === 'prefix' && kind !== 'customer-id' && kind !== 'text')
      || (input.mode === 'partial' && (kind === 'phone' || kind === 'phone-reverse'))) {
      throw new BadRequestException('Search mode is unavailable for this field');
    }
    const value = normalizeSearch(kind, input.query);
    if (!value || (kind === 'phone-reverse' && !/^[0-9]{4,}$/.test(value))) {
      throw new BadRequestException('Enter a valid search value. Phone suffixes require at least four digits.');
    }
    // LIKE is not leakproof in PostgreSQL, so RLS can prevent the planner from
    // turning it into an index range. The text_pattern_ops comparisons are
    // leakproof and use the same byte ordering as the projection index.
    const upper = input.mode === 'exact' || input.mode === 'partial' ? undefined : upperPrefixBound(value);
    const filter = input.mode === 'exact' ? eq(recordSearchValues.value, value)
      : input.mode === 'partial' ? sql`strpos(${recordSearchValues.value}, ${value}) > 0`
      : and(
        sql`${recordSearchValues.value} OPERATOR(pg_catalog.~>=~) ${value}`,
        upper === undefined ? undefined : sql`${recordSearchValues.value} OPERATOR(pg_catalog.~<~) ${upper}`,
      );
    return tx.select({ recordId: recordSearchValues.recordId }).from(recordSearchValues).where(and(
      eq(recordSearchValues.tenantId, context.tenantId), eq(recordSearchValues.appId, appId),
      eq(recordSearchValues.fieldId, input.field), eq(recordSearchValues.kind, kind), filter,
    )).as('matches');
  }

  async search(context: TenantContext, appId: string, input: z.infer<typeof searchInput>) {
    if (input.offset + input.limit > SEARCH_WINDOW_MAX) {
      throw new BadRequestException('Search window exceeds the 10000 record cap');
    }
    try {
      return await withTenantTransaction(context, async (tx) => {
        const scope = await this.query.scope(tx, context, appId, input.view);
        // Category filtering mirrors the record list exactly (descendant-
        // inclusive EXISTS over the assignment link table).
        let categoryCondition;
        if (input.category) {
          const { app } = await this.schema.access(tx, context, appId, 'view');
          const configuration = (await this.schema.getVersion(tx, context, appId, app.publishedSchemaVersion)).categoryConfiguration;
          if (!configuration.enabled || !configuration.nodes.some(({ id }) => id === input.category)) {
            throw new BadRequestException('Unknown category');
          }
          const ids = [...categorySubtreeIds(configuration, input.category)];
          categoryCondition = sql`EXISTS (SELECT 1 FROM ${recordCategories} WHERE ${recordCategories.tenantId} = ${records.tenantId}
            AND ${recordCategories.appId} = ${records.appId} AND ${recordCategories.recordId} = ${records.id}
            AND ${recordCategories.categoryId} IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)}))`;
        }
        if (input.workflowState && !(await publishedWorkflowStates(tx, { tenantId: context.tenantId, appId }))
          .some(({ code }) => code === input.workflowState)) throw new BadRequestException('Unknown workflow state');
        const where = and(scope.where, categoryCondition,
          input.workflowState ? workflowStatePredicate(input.workflowState) : undefined);
        const matches = this.matchingRecords(tx, context, appId, scope.fields, input);
        await tx.execute(sql`SET LOCAL statement_timeout = '1500ms'`);
        const started = performance.now();
        const list = scope.view?.list;
        const totals = list && await listTotals(tx, and(where,
          inArray(records.id, tx.select({ id: matches.recordId }).from(matches))), list.summaries);
        // A single statement supplies both the count and its first page from one snapshot.
        const result = await tx.select({
          id: records.id, recordNo: sql<string>`${records.recordNo}::text`, data: scope.data,
          revision: records.revision, schemaVersion: records.schemaVersion,
          hitCount: sql<string>`count(*) OVER ()::text`,
        }).from(matches).innerJoin(records, and(eq(records.id, matches.recordId), where))
          .orderBy(...(list ? scope.order : [records.recordNo])).limit(input.limit).offset(input.offset);
        const databaseRoundTripMs = performance.now() - started;
        return {
          count: totals?.count ?? result[0]?.hitCount ?? '0',
          ...(totals && { totals }),
          items: result.map(({ hitCount: _hitCount, ...record }) => record),
          ...(process.env.SEARCH_TIMING === '1' && { databaseRoundTripMs }),
        };
      });
    } catch (error) {
      if (postgresErrorCode(error) === '57014') throw new ServiceUnavailableException('Search timed out. Narrow the search and retry.');
      throw error;
    }
  }
}
