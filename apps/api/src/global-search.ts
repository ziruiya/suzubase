import {
  BadRequestException, ConflictException, Controller, ForbiddenException, Get, HttpCode, Injectable, Post,
  Query, ServiceUnavailableException, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  and, apps, eq, searchIndexState, sql, tenantMembers, withTenantTransaction,
  type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AppMaintenanceException, AppSchemaService } from './app-schema';
import { AuthorizationService } from './authorization';
import { AuthenticatedTenant, GuestAccessible, SearchTokenEndpoint, SessionGuard } from './identity';
import { SearchIndexer } from './search-indexer';
import { AttachmentExtractionService } from './attachment-extraction';
import { fullTextNormalize, searchableKinds } from './search-projection';
import { identifier, parseInput, postgresErrorCode } from './validation';

const PAGE_SIZE = 50;

export const globalSearchInput = z.strictObject({
  q: z.string().trim().min(1).max(512),
  type: z.enum(['record', 'comment']).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  creator: identifier.optional(),
  appId: identifier.optional(),
  spaceId: z.union([identifier, z.literal('none')]).optional(),
  sort: z.enum(['relevance', 'created']).default('relevance'),
  cursor: z.string().min(1).max(4096).optional(),
});
type GlobalSearchInput = z.infer<typeof globalSearchInput>;

/**
 * M-02 frozen cursor: an opaque keyset position bound to the query spec
 * (normalized text + filters + sort) and to a fingerprint of the exact
 * authorization scope it was issued under. Any spec or scope change makes
 * the cursor invalid (400) instead of silently paging a different result
 * set; every page still re-derives authorization from current state.
 */
interface SearchCursor {
  v: 1;
  spec: string;
  scope: string;
  sort: 'relevance' | 'created';
  score?: string;
  createdAt: string;
  recordId: string;
}

function sha256(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

function encodeCursor(cursor: SearchCursor) {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(raw: string): SearchCursor {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as SearchCursor;
    if (parsed?.v !== 1 || typeof parsed.spec !== 'string' || typeof parsed.scope !== 'string'
      || (parsed.sort !== 'relevance' && parsed.sort !== 'created')
      || typeof parsed.createdAt !== 'string' || typeof parsed.recordId !== 'string') {
      throw new Error('shape');
    }
    return parsed;
  } catch {
    throw new BadRequestException('Invalid search cursor. Restart the search.');
  }
}

interface AppInfo {
  appId: string;
  appName: string;
  spaceId: string | null;
  visibleFieldIds: string[];
  visibleAttachmentFieldIds: string[];
  fieldNames: Map<string, string>;
  titleFieldId: string | null;
  recordPredicate: ReturnType<AuthorizationService['recordScope']>;
  scopePart: string;
}

function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, (character) => '\\' + character);
}

function buildSnippet(text: string, query: string) {
  const index = text.indexOf(query);
  if (index < 0) return null;
  const segments: { text: string; hit: boolean }[] = [];
  const start = Math.max(0, index - 40);
  const hitText = query.length > 80 ? query.slice(0, 80) + '…' : query;
  if (start > 0) segments.push({ text: '…', hit: false });
  if (start < index) segments.push({ text: text.slice(start, index), hit: false });
  segments.push({ text: hitText, hit: true });
  const after = text.slice(index + query.length, index + query.length + 80);
  if (after) segments.push({ text: after, hit: false });
  if (index + query.length + 80 < text.length) segments.push({ text: '…', hit: false });
  return segments;
}

/**
 * Contract IV query side. The conjunction "full-text hit AND currently
 * visible range (appScope, recordScope, field visibility, space boundary)"
 * is evaluated inside SQL before counting, sorting and paging -- never by
 * post-filtering a candidate page. Deletions are rejected by authoritative
 * state (records/record_comments deleted_at joins), so a just-deleted
 * record or comment cannot surface through a not-yet-consumed index event.
 * Attachment documents carry the same guarantee through their own joins:
 * the file must still be ATTACHED, an extraction row must match its
 * current sha256, and a reference from this record through this field
 * must still exist -- unlinking, deleting or replacing a file removes it
 * from results immediately, without waiting for the indexer.
 *
 * Consistency (R5-02 P1-02): the whole search runs in ONE REPEATABLE READ
 * transaction, so app enumeration, matching, the exact count, keyset
 * paging and snippets all read a single snapshot -- a permission change
 * committed mid-search cannot mix authorization views inside one response;
 * it takes effect from the next search (the linearization point is the
 * search transaction's snapshot). The exact count (M-05) is carried by a
 * LEFT JOIN against the count CTE, so an empty page still reports the
 * true authorized total instead of a false zero (P1-01).
 */
const queryDurations: number[] = [];
function recordQueryDuration(ms: number) {
  queryDurations.push(ms);
  if (queryDurations.length > 200) queryDurations.shift();
}
/** M-05 Query p95 over the recent in-process search calls (ops indicator). */
export function searchQueryP95Ms(): number | null {
  if (!queryDurations.length) return null;
  const sorted = [...queryDurations].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
}

@Injectable()
export class GlobalSearchService {
  constructor(private readonly schema: AppSchemaService, private readonly authorization: AuthorizationService) {}

  async search(context: TenantContext, input: GlobalSearchInput) {
    const startedAt = Date.now();
    try {
      return await this.searchInner(context, input);
    } finally {
      recordQueryDuration(Date.now() - startedAt);
    }
  }

  private async searchInner(context: TenantContext, input: GlobalSearchInput) {
    const query = fullTextNormalize(input.q);
    if (!query) throw new BadRequestException('Enter a valid search value.');
    const spec = sha256(JSON.stringify({
      q: query, type: input.type ?? null, from: input.from ?? null, to: input.to ?? null,
      creator: input.creator ?? null, appId: input.appId ?? null, spaceId: input.spaceId ?? null,
      sort: input.sort,
    }));
    let cursor: SearchCursor | undefined;
    if (input.cursor) {
      cursor = decodeCursor(input.cursor);
      if (cursor.spec !== spec || cursor.sort !== input.sort) {
        throw new BadRequestException('Search cursor does not match this search. Restart the search.');
      }
    }
    try {
      return await withTenantTransaction(context, async (tx) => {
        await tx.execute(sql`SET LOCAL statement_timeout = '3000ms'`);
        const [state] = await tx.select({ activeGeneration: searchIndexState.activeGeneration })
          .from(searchIndexState).where(eq(searchIndexState.tenantId, context.tenantId));
        const generation = state?.activeGeneration ?? 0;
        if (!generation) {
          if (cursor) {
            throw new BadRequestException('Search cursor is stale (index was reset). Restart the search.');
          }
          return { count: '0', pageSize: PAGE_SIZE, indexReady: false, generation: 0, nextCursor: null, items: [] };
        }
        const infos = await this.visibleApps(tx, context, input);
        const scope = sha256(JSON.stringify(infos.map((info) => info.scopePart)));
        if (cursor && cursor.scope !== scope) {
          throw new BadRequestException(
            'Search authorization scope changed while paging. Restart the search.');
        }
        if (!infos.length) {
          return { count: '0', pageSize: PAGE_SIZE, indexReady: true, generation, nextCursor: null, items: [] };
        }
        const visibility = sql`(${sql.join(infos.map((info) => {
          const fieldPart = info.visibleFieldIds.length
            ? sql`(d.source_kind = 'record' AND d.field_id IN (${sql.join(
              info.visibleFieldIds.map((id) => sql`${id}`), sql`, `)}))`
            : sql`false`;
          // R5 gate 2: attachment sources are visible through the fields
          // that carry them (the attachment field itself, or the table
          // field for subtable files), under the same field-view decision
          // the file download authorization uses.
          const attachmentPart = info.visibleAttachmentFieldIds.length
            ? sql`(d.source_kind = 'attachment' AND d.field_id IN (${sql.join(
              info.visibleAttachmentFieldIds.map((id) => sql`${id}`), sql`, `)}))`
            : sql`false`;
          return sql`(d.app_id = ${info.appId} AND (${fieldPart} OR d.source_kind = 'comment' OR ${attachmentPart})${
            info.recordPredicate ? sql` AND ${info.recordPredicate}` : sql``})`;
        }), sql` OR `)})`;
        const pattern = '%' + escapeLike(query) + '%';
        const filters = [
          input.type ? sql`AND d.source_kind = ${input.type}` : sql``,
          input.from ? sql`AND records.created_at >= ${input.from}::date` : sql``,
          input.to ? sql`AND records.created_at < (${input.to}::date + 1)` : sql``,
          input.creator ? sql`AND records.created_by = ${input.creator}` : sql``,
          input.spaceId === 'none' ? sql`AND apps.space_id IS NULL`
            : input.spaceId ? sql`AND apps.space_id = ${input.spaceId}` : sql``,
        ];
        const matched = sql`
          SELECT d.record_id, d.app_id, d.source_kind, d.field_id, d.comment_id, d.text_normalized,
            LEAST(100, ((length(d.text_normalized) - length(replace(d.text_normalized, ${query}, '')))
              / length(${query}))) AS hits
          FROM search_documents d
          JOIN records ON records.tenant_id = d.tenant_id AND records.app_id = d.app_id
            AND records.id = d.record_id AND records.deleted_at IS NULL
          JOIN apps ON apps.tenant_id = d.tenant_id AND apps.id = d.app_id
          LEFT JOIN record_comments ON d.source_kind = 'comment'
            AND record_comments.tenant_id = d.tenant_id AND record_comments.app_id = d.app_id
            AND record_comments.record_id = d.record_id AND record_comments.id = d.comment_id
            AND record_comments.deleted_at IS NULL
          LEFT JOIN files af ON d.source_kind = 'attachment'
            AND af.tenant_id = d.tenant_id AND af.app_id = d.app_id
            AND af.id = CASE WHEN d.source_kind = 'attachment' THEN split_part(d.doc_key, ':', 2)::uuid END
            AND af.state = 'ATTACHED' AND af.sha256 IS NOT NULL
          LEFT JOIN file_extractions ae ON ae.tenant_id = d.tenant_id AND ae.file_id = af.id
            AND ae.status = 'done' AND ae.sha256 = af.sha256
          WHERE d.tenant_id = ${context.tenantId} AND d.generation = ${generation}
            AND d.text_normalized LIKE ${pattern} ESCAPE '\'
            AND (d.source_kind = 'record' OR record_comments.id IS NOT NULL
              OR (d.source_kind = 'attachment' AND af.id IS NOT NULL AND ae.file_id IS NOT NULL
                AND (EXISTS (SELECT 1 FROM file_references afr
                      WHERE afr.tenant_id = d.tenant_id AND afr.app_id = d.app_id
                        AND afr.record_id = d.record_id AND afr.field_id = d.field_id
                        AND afr.file_id = af.id)
                  OR EXISTS (SELECT 1 FROM table_file_references atfr
                      WHERE atfr.tenant_id = d.tenant_id AND atfr.app_id = d.app_id
                        AND atfr.record_id = d.record_id AND atfr.field_id = d.field_id
                        AND atfr.file_id = af.id))))
            AND ${visibility}
            ${sql.join(filters, sql` `)}
        `;
        const order = input.sort === 'created'
          ? sql`records.created_at DESC, pr.record_id DESC`
          : sql`pr.score DESC, records.created_at DESC, pr.record_id DESC`;
        const keyset = !cursor ? sql``
          : input.sort === 'created'
            ? sql`WHERE (records.created_at, pr.record_id)
                < (${cursor.createdAt}::timestamptz, ${cursor.recordId}::uuid)`
            : sql`WHERE (pr.score, records.created_at, pr.record_id)
                < (${cursor.score ?? '0'}::bigint, ${cursor.createdAt}::timestamptz, ${cursor.recordId}::uuid)`;
        // The final SELECT repeats the sort tuple at the outermost level:
        // a CTE's internal ORDER BY is not guaranteed to survive the LEFT
        // JOIN, and nextCursor is taken from the last returned row.
        const outerOrder = input.sort === 'created'
          ? sql`page_rows.created_at DESC, page_rows.record_id DESC`
          : sql`page_rows.score DESC, page_rows.created_at DESC, page_rows.record_id DESC`;
        const { rows } = await tx.execute(sql`
          WITH matched AS (${matched}),
          per_record AS (
            SELECT record_id, app_id, count(*)::int AS doc_count,
              (count(*) * 1000 + COALESCE(sum(hits), 0)) AS score
            FROM matched GROUP BY record_id, app_id
          ),
          tot AS (SELECT count(*)::text AS total FROM per_record),
          page_rows AS (
            SELECT pr.record_id, pr.app_id, pr.score, pr.doc_count,
              records.record_no::text AS record_no, records.data,
              records.created_at, records.updated_at, records.created_by,
              apps.name AS app_name, apps.space_id
            FROM per_record pr
            JOIN records ON records.tenant_id = ${context.tenantId}
              AND records.app_id = pr.app_id AND records.id = pr.record_id
            JOIN apps ON apps.tenant_id = ${context.tenantId} AND apps.id = pr.app_id
            ${keyset}
            ORDER BY ${order}
            LIMIT ${PAGE_SIZE + 1}
          )
          SELECT tot.total, page_rows.record_id, page_rows.app_id, page_rows.score,
            page_rows.doc_count, page_rows.record_no, page_rows.data, page_rows.created_at,
            page_rows.updated_at, page_rows.created_by, page_rows.app_name, page_rows.space_id
          FROM tot LEFT JOIN page_rows ON true
          ORDER BY ${outerOrder}
        `) as unknown as { rows: {
          total: string; record_id: string | null; app_id: string; score: string; doc_count: number;
          record_no: string; data: Record<string, string>; created_at: string; updated_at: string;
          created_by: string; app_name: string; space_id: string | null;
        }[] };
        const total = rows[0]?.total ?? '0';
        const fetched = rows.filter((row) => row.record_id !== null);
        const hasMore = fetched.length > PAGE_SIZE;
        const pageRows = fetched.slice(0, PAGE_SIZE);
        if (!pageRows.length) {
          return { count: total, pageSize: PAGE_SIZE, indexReady: true, generation, nextCursor: null, items: [] };
        }
        const last = pageRows[pageRows.length - 1];
        const nextCursor = hasMore ? encodeCursor({
          v: 1, spec, scope, sort: input.sort, score: last.score,
          createdAt: new Date(last.created_at).toISOString(), recordId: last.record_id!,
        }) : null;
        const snippets = await this.snippets(tx, context, generation, query, pattern, visibility,
          pageRows.map(({ record_id }) => record_id!));
        const byRecord = new Map<string, Map<string, {
          kind: 'field' | 'comment' | 'attachment'; fieldId?: string; fieldName?: string;
          commentId?: string; fileId?: string; fileName?: string;
          segments: { text: string; hit: boolean }[];
        }>>();
        for (const doc of snippets) {
          const info = infos.find(({ appId }) => appId === doc.app_id);
          if (!info) continue;
          const segments = buildSnippet(doc.text_normalized, query);
          if (!segments) continue;
          const key = doc.source_kind === 'comment' ? 'comment:' + doc.comment_id
            : doc.source_kind === 'attachment' ? 'attachment:' + doc.doc_key : 'field:' + doc.field_id;
          if (!byRecord.has(doc.record_id)) byRecord.set(doc.record_id, new Map());
          const sources = byRecord.get(doc.record_id)!;
          if (sources.has(key)) continue;
          sources.set(key, doc.source_kind === 'comment'
            ? { kind: 'comment', commentId: doc.comment_id!, segments }
            : doc.source_kind === 'attachment'
              ? {
                kind: 'attachment', fieldId: doc.field_id!, fileId: doc.doc_key.split(':')[1],
                fileName: doc.file_name ?? '', segments,
              }
              : { kind: 'field', fieldId: doc.field_id!, fieldName: info.fieldNames.get(doc.field_id!) ?? '', segments });
        }
        const items = pageRows.map((row) => {
          const info = infos.find(({ appId }) => appId === row.app_id);
          const title = info?.titleFieldId && row.data[info.titleFieldId]
            ? row.data[info.titleFieldId] : `${row.app_name} #${row.record_no}`;
          return {
            recordId: row.record_id!, recordNo: row.record_no, appId: row.app_id, appName: row.app_name,
            spaceId: row.space_id, title, createdAt: row.created_at, updatedAt: row.updated_at,
            createdBy: row.created_by, score: row.score,
            sources: [...(byRecord.get(row.record_id!)?.values() ?? [])],
          };
        });
        return { count: total, pageSize: PAGE_SIZE, indexReady: true, generation, nextCursor, items };
      }, { isolationLevel: 'repeatable read' });
    } catch (error) {
      if (postgresErrorCode(error) === '57014') {
        throw new ServiceUnavailableException('Search timed out. Narrow the search and retry.');
      }
      throw error;
    }
  }

  private async snippets(tx: TenantTransaction, context: TenantContext, generation: number,
    query: string, pattern: string, visibility: ReturnType<typeof sql>, recordIds: string[]) {
    const { rows } = await tx.execute(sql`
      SELECT d.record_id, d.app_id, d.source_kind, d.field_id, d.comment_id, d.text_normalized,
        d.doc_key, af.name AS file_name
      FROM search_documents d
      JOIN records ON records.tenant_id = d.tenant_id AND records.app_id = d.app_id
        AND records.id = d.record_id AND records.deleted_at IS NULL
      LEFT JOIN record_comments ON d.source_kind = 'comment'
        AND record_comments.tenant_id = d.tenant_id AND record_comments.app_id = d.app_id
        AND record_comments.record_id = d.record_id AND record_comments.id = d.comment_id
        AND record_comments.deleted_at IS NULL
      LEFT JOIN files af ON d.source_kind = 'attachment'
        AND af.tenant_id = d.tenant_id AND af.app_id = d.app_id
        AND af.id = CASE WHEN d.source_kind = 'attachment' THEN split_part(d.doc_key, ':', 2)::uuid END
        AND af.state = 'ATTACHED' AND af.sha256 IS NOT NULL
      LEFT JOIN file_extractions ae ON ae.tenant_id = d.tenant_id AND ae.file_id = af.id
        AND ae.status = 'done' AND ae.sha256 = af.sha256
      WHERE d.tenant_id = ${context.tenantId} AND d.generation = ${generation}
        AND d.record_id IN (${sql.join(recordIds.map((id) => sql`${id}`), sql`, `)})
        AND d.text_normalized LIKE ${pattern} ESCAPE '\'
        AND (d.source_kind = 'record' OR record_comments.id IS NOT NULL
          OR (d.source_kind = 'attachment' AND af.id IS NOT NULL AND ae.file_id IS NOT NULL
            AND (EXISTS (SELECT 1 FROM file_references afr
                  WHERE afr.tenant_id = d.tenant_id AND afr.app_id = d.app_id
                    AND afr.record_id = d.record_id AND afr.field_id = d.field_id
                    AND afr.file_id = af.id)
              OR EXISTS (SELECT 1 FROM table_file_references atfr
                  WHERE atfr.tenant_id = d.tenant_id AND atfr.app_id = d.app_id
                    AND atfr.record_id = d.record_id AND atfr.field_id = d.field_id
                    AND atfr.file_id = af.id))))
        AND ${visibility}
      ORDER BY d.record_id, d.source_kind, d.field_id NULLS LAST, d.comment_id
    `) as unknown as { rows: {
      record_id: string; app_id: string; source_kind: 'record' | 'comment' | 'attachment';
      field_id: string | null; comment_id: string | null; text_normalized: string;
      doc_key: string; file_name: string | null;
    }[] };
    return rows.filter((row) => row.text_normalized.includes(query));
  }

  private async visibleApps(tx: TenantTransaction, context: TenantContext, input: GlobalSearchInput) {
    const appRows = await tx.select().from(apps).where(this.authorization.appScope(context, undefined, 'view'));
    const infos: AppInfo[] = [];
    for (const app of appRows) {
      if (input.appId && app.id !== input.appId) continue;
      if (input.spaceId && input.spaceId !== 'none' && app.spaceId !== input.spaceId) continue;
      if (input.spaceId === 'none' && app.spaceId !== null) continue;
      // R7-B (Q10): an application in maintenance mode is invisible to
      // non-managers in global search (managers pass access() untouched).
      let appAccess: Awaited<ReturnType<AppSchemaService['access']>>;
      try {
        appAccess = await this.schema.access(tx, context, app.id, 'view');
      } catch (error) {
        if (error instanceof AppMaintenanceException) continue;
        throw error;
      }
      const { fields, access } = appAccess;
      const visibleFieldIds = fields.filter((field) => searchableKinds(field).length
        && this.authorization.fieldDecision(access, field.fieldId, 'view').allowed)
        .map(({ fieldId }) => fieldId);
      const visibleAttachmentFieldIds = fields.filter((field) => (field.type === 'attachment' || field.type === 'table')
        && this.authorization.fieldDecision(access, field.fieldId, 'view').allowed)
        .map(({ fieldId }) => fieldId);
      const titleFieldId = app.titleFieldId
        && this.authorization.fieldDecision(access, app.titleFieldId, 'view').allowed
        ? app.titleFieldId : null;
      infos.push({
        appId: app.id, appName: app.name, spaceId: app.spaceId, visibleFieldIds,
        visibleAttachmentFieldIds,
        fieldNames: new Map(fields.map((field) => [field.fieldId, field.name])),
        titleFieldId,
        recordPredicate: this.authorization.recordScope(access, 'view'),
        // M-02 cursor scope fingerprint: any change to this app's ACL,
        // principal, space, visible field set or title field invalidates
        // cursors issued under the previous scope.
        scopePart: JSON.stringify({
          app: app.id, space: app.spaceId, fields: [...visibleFieldIds].sort(),
          attachments: [...visibleAttachmentFieldIds].sort(),
          title: titleFieldId, acl: access.acl, principal: access.principal ?? null,
        }),
      });
    }
    return infos;
  }
}

async function assertTenantAdmin(tx: TenantTransaction, context: TenantContext) {
  const [member] = await tx.select({
    isAdmin: tenantMembers.isAdmin, disabledAt: tenantMembers.disabledAt,
  }).from(tenantMembers).where(and(
    eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
  ));
  if (!member?.isAdmin || member.disabledAt) throw new ForbiddenException('无权限');
}

@ApiTags('search')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('search')
export class GlobalSearchController {
  constructor(private readonly search: GlobalSearchService) {}

  @Get('global')
  @GuestAccessible()
  @SearchTokenEndpoint()
  global(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    return this.search.search(context, parseInput(globalSearchInput, query));
  }
}

@ApiTags('search')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('search/admin')
export class GlobalSearchAdminController {
  constructor(
    private readonly indexer: SearchIndexer,
    private readonly extraction: AttachmentExtractionService,
  ) {}

  @Get('status')
  async status(@AuthenticatedTenant() context: TenantContext) {
    await withTenantTransaction(context, (tx) => assertTenantAdmin(tx, context));
    return {
      ...(await this.indexer.status(context)), queryP95Ms: searchQueryP95Ms(),
      attachmentExtraction: await this.extraction.summary(context),
    };
  }

  @Get('reprojection-tasks')
  async reprojectionTasks(@AuthenticatedTenant() context: TenantContext) {
    await withTenantTransaction(context, (tx) => assertTenantAdmin(tx, context));
    return { tasks: await this.indexer.reprojectionTasks(context) };
  }

  @Post('rebuild')
  @HttpCode(200)
  async rebuild(@AuthenticatedTenant() context: TenantContext) {
    await withTenantTransaction(context, (tx) => assertTenantAdmin(tx, context));
    if (!await this.indexer.requestRebuild(context)) {
      throw new ConflictException('Index build already in progress');
    }
    return { requested: true as const };
  }

  @Post('sync')
  @HttpCode(200)
  async sync(@AuthenticatedTenant() context: TenantContext) {
    await withTenantTransaction(context, (tx) => assertTenantAdmin(tx, context));
    // Gate 2: extraction runs before indexing so freshly extracted
    // attachment text is projected by the same sync pass (its outbox
    // events are committed before the indexer takes its snapshot).
    await this.extraction.process(context, 50);
    return this.indexer.process(context);
  }
}

export const searchHttp = {
  globalQuery: z.strictObject({
    q: z.string(), type: z.enum(['record', 'comment']).optional(),
    from: z.string().optional(), to: z.string().optional(),
    creator: identifier.optional(), appId: identifier.optional(), spaceId: z.string().optional(),
    sort: z.enum(['relevance', 'created']).optional(), cursor: z.string().optional(),
  }),
  globalReply: z.object({
    count: z.string().regex(/^[0-9]+$/), pageSize: z.number(),
    indexReady: z.boolean(), generation: z.number(), nextCursor: z.string().nullable(),
    items: z.array(z.object({
      recordId: identifier, recordNo: z.string(), appId: identifier, appName: z.string(),
      spaceId: identifier.nullable(), title: z.string(), createdAt: z.string(), updatedAt: z.string(),
      createdBy: identifier, score: z.string(),
      sources: z.array(z.object({
        kind: z.enum(['field', 'comment', 'attachment']), fieldId: identifier.optional(),
        fieldName: z.string().optional(), commentId: identifier.optional(),
        fileId: identifier.optional(), fileName: z.string().optional(),
        segments: z.array(z.object({ text: z.string(), hit: z.boolean() })),
      })),
    })),
  }),
  statusReply: z.looseObject({
    activeGeneration: z.number(), consumedSeq: z.number(), documentCount: z.number(),
    backlog: z.number(), lagSeconds: z.number(), buildStatus: z.string(),
    buildError: z.string().nullable(), queryP95Ms: z.number().nullable(),
    metrics: z.object({
      outboxAgeSeconds: z.number(), applyLagMs: z.number().nullable(),
      watermarkLag: z.number(), rebuildLag: z.number(),
    }),
  }),
  reprojectionTasksReply: z.object({
    tasks: z.array(z.object({
      id: identifier, appId: identifier, reason: z.string(), status: z.string(),
      targetSeq: z.number(), createdAt: z.string(), updatedAt: z.string(),
      completedAt: z.string().nullable(),
    })),
  }),
  rebuildReply: z.object({ requested: z.literal(true) }),
  syncReply: z.object({
    built: z.number(), applied: z.number(), backlog: z.number(), lagSeconds: z.number(),
  }),
};
