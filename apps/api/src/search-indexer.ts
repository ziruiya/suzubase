import { Injectable } from '@nestjs/common';
import {
  and, apps, eq, fileExtractions, fileReferences, files, gt, inArray, isNull, lte, memberGroups,
  organizations, recordComments, records,
  searchDocuments, searchIndexOutbox, searchIndexState, searchReprojectionTasks, spaces,
  sql, tableFileReferences, tenants, users, withTenantTransaction, type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import type { FieldDefinition } from '@suzubase/shared-types';
import { AppSchemaService } from './app-schema';
import {
  enqueueSearchEvent, fullTextNormalize, projectFieldSearchText, searchableKinds,
  type SearchProjectionContext,
} from './search-projection';

export { enqueueSearchEvent };

const EVENT_BATCH = 200;
const RECORD_PAGE = 500;

interface IndexState {
  activeGeneration: number;
  consumedSeq: number;
  buildGeneration: number | null;
  buildStatus: 'idle' | 'requested' | 'building' | 'failed';
}

interface DocRow {
  tenantId: string;
  generation: number;
  appId: string;
  recordId: string;
  sourceKind: 'record' | 'comment' | 'attachment';
  fieldId: string | null;
  commentId: string | null;
  docKey: string;
  textNormalized: string;
  changeSeq: number;
}

/**
 * Contract IV indexer. Write paths only enqueue outbox events in their own
 * transaction; this indexer is the single consumer. It maintains one active
 * generation per tenant: a rebuild projects a snapshot into a new
 * generation, catches up the pending events, then flips the active
 * generation atomically.
 *
 * Consumption safety (P0-01): the outbox IDENTITY seq is allocated before
 * commit, so a seq watermark could permanently skip an event whose writer
 * commits late. Events therefore carry the writer's pg_current_xact_id()
 * and are consumed only once that id is below the current snapshot xmin --
 * proof the writer has finished. Applied events are deleted individually;
 * events from still-running writers stay pending and are picked up after
 * they commit. Deletes are tombstones by construction: applying an event
 * recomputes from the authoritative rows, so a deleted (or not yet
 * committed) record yields no documents and can never be resurrected.
 */
@Injectable()
export class SearchIndexer {
  constructor(private readonly schema: AppSchemaService) {}

  private async ensureState(tx: TenantTransaction, tenantId: string): Promise<IndexState> {
    await tx.insert(searchIndexState).values({ tenantId }).onConflictDoNothing();
    const [state] = await tx.select({
      activeGeneration: searchIndexState.activeGeneration, consumedSeq: searchIndexState.consumedSeq,
      buildGeneration: searchIndexState.buildGeneration, buildStatus: searchIndexState.buildStatus,
    }).from(searchIndexState).where(eq(searchIndexState.tenantId, tenantId));
    return state;
  }

  // O4-CODE-01: the zone is read inside the projection transaction on
  // every call -- never from a process cache -- so a tenant settings
  // change and the reprojection it triggers can never observe a stale
  // zone, and one pass can never mix two zones.
  private async tenantTimeZone(tx: TenantTransaction, tenantId: string) {
    const [tenant] = await tx.select({ timeZone: tenants.timeZone }).from(tenants)
      .where(eq(tenants.id, tenantId));
    return tenant?.timeZone ?? 'Asia/Tokyo';
  }

  /**
   * O4 projection context for one record: the tenant time zone plus the
   * directory display names for exactly the identity values this record
   * carries. A missing directory row means the identity was deleted and
   * projects nothing; a disabled member still resolves (its row exists).
   */
  private async projectionContext(tx: TenantTransaction, context: TenantContext,
    fields: FieldDefinition[], record: typeof records.$inferSelect): Promise<SearchProjectionContext> {
    const directory = new Map<string, string>();
    const wanted = { user: new Set<string>(), organization: new Set<string>(), group: new Set<string>() };
    for (const field of fields) {
      if (field.type === 'user' || field.type === 'organization' || field.type === 'group') {
        const value = record.data[field.fieldId];
        if (typeof value === 'string' && value) wanted[field.type].add(value);
      }
    }
    if (wanted.user.size) {
      const rows = await tx.select({
        id: users.id, displayName: users.displayName, loginName: users.loginName, email: users.email,
      }).from(users).where(and(eq(users.tenantId, context.tenantId), inArray(users.id, [...wanted.user])));
      for (const row of rows) directory.set(row.id, row.displayName ?? row.loginName ?? row.email);
    }
    if (wanted.organization.size) {
      const rows = await tx.select({ id: organizations.id, name: organizations.name })
        .from(organizations).where(and(
          eq(organizations.tenantId, context.tenantId), inArray(organizations.id, [...wanted.organization])));
      for (const row of rows) directory.set(row.id, row.name);
    }
    if (wanted.group.size) {
      const rows = await tx.select({ id: memberGroups.id, name: memberGroups.name })
        .from(memberGroups).where(and(
          eq(memberGroups.tenantId, context.tenantId), inArray(memberGroups.id, [...wanted.group])));
      for (const row of rows) directory.set(row.id, row.name);
    }
    return { timeZone: await this.tenantTimeZone(tx, context.tenantId), directory };
  }

  private async computeDocs(tx: TenantTransaction, context: TenantContext, generation: number,
    appId: string, record: typeof records.$inferSelect, fields: FieldDefinition[], seq: number): Promise<DocRow[]> {
    const docs: DocRow[] = [];
    const base = { tenantId: context.tenantId, generation, appId, recordId: record.id, changeSeq: seq };
    const projCtx = await this.projectionContext(tx, context, fields, record);
    for (const field of fields) {
      if (!searchableKinds(field).length) continue;
      const raw = record.data[field.fieldId];
      if (raw === undefined || raw === null || raw === '') continue;
      for (const segment of projectFieldSearchText(field, raw, projCtx)) {
        const textNormalized = fullTextNormalize(segment.text);
        if (textNormalized) docs.push({
          ...base, sourceKind: 'record', fieldId: field.fieldId, commentId: null,
          docKey: segment.docKey, textNormalized,
        });
      }
    }
    const comments = await tx.select({ id: recordComments.id, body: recordComments.body })
      .from(recordComments).where(and(
        eq(recordComments.tenantId, context.tenantId), eq(recordComments.appId, appId),
        eq(recordComments.recordId, record.id), isNull(recordComments.deletedAt),
      ));
    for (const comment of comments) {
      const textNormalized = fullTextNormalize(comment.body);
      if (textNormalized) docs.push({
        ...base, sourceKind: 'comment', fieldId: null, commentId: comment.id,
        docKey: comment.id, textNormalized,
      });
    }
    // R5 gate 2 (R5-05): attachment documents. The reference tables are the
    // authoritative link set; a file contributes its extracted text only
    // while it is ATTACHED and the extraction row matches its current
    // content version (files.sha256). The field binding (the attachment
    // field, or the table field for subtable files) lets the query layer
    // re-check field visibility per source, exactly like record sources.
    const hasFileFields = fields.some((field) => field.type === 'attachment' || field.type === 'table');
    const directRefs = hasFileFields ? await tx.select({ fieldId: fileReferences.fieldId, fileId: fileReferences.fileId })
      .from(fileReferences).where(and(
        eq(fileReferences.tenantId, context.tenantId), eq(fileReferences.appId, appId),
        eq(fileReferences.recordId, record.id),
      )) : [] as Array<{ fieldId: string; fileId: string }>;
    const tableRefs = hasFileFields ? await tx.select({ fieldId: tableFileReferences.fieldId, fileId: tableFileReferences.fileId })
      .from(tableFileReferences).where(and(
        eq(tableFileReferences.tenantId, context.tenantId), eq(tableFileReferences.appId, appId),
        eq(tableFileReferences.recordId, record.id),
      )) : [] as Array<{ fieldId: string; fileId: string }>;
    const attachmentRefs = new Map<string, { fieldId: string; fileId: string }>();
    for (const ref of [...directRefs, ...tableRefs]) {
      attachmentRefs.set(ref.fieldId + ':' + ref.fileId, ref);
    }
    for (const { fieldId, fileId } of attachmentRefs.values()) {
      const [row] = await tx.select({ textNormalized: fileExtractions.textNormalized })
        .from(files)
        .innerJoin(fileExtractions, and(
          eq(fileExtractions.tenantId, files.tenantId), eq(fileExtractions.fileId, files.id),
        ))
        .where(and(
          eq(files.tenantId, context.tenantId), eq(files.appId, appId), eq(files.id, fileId),
          eq(files.state, 'ATTACHED'),
          sql`${fileExtractions.status} = 'done' AND ${fileExtractions.sha256} = ${files.sha256}`,
        ));
      if (row?.textNormalized) docs.push({
        ...base, sourceKind: 'attachment', fieldId, commentId: null,
        docKey: fieldId + ':' + fileId, textNormalized: row.textNormalized,
      });
    }
    return docs;
  }

  /**
   * N4 N1-20: the search-scope designation lives at the INDEX layer.
   * An application is out of scope when the application itself is
   * designated excluded, or when it belongs to a space that is. The
   * designation is an authorization-independent narrowing: excluded
   * content is never projected, whatever the reader's permissions.
   */
  private async appSearchExcluded(tx: TenantTransaction, tenantId: string,
    app: typeof apps.$inferSelect): Promise<boolean> {
    if (app.searchExcluded) return true;
    if (!app.spaceId) return false;
    const [space] = await tx.select({ searchExcluded: spaces.searchExcluded }).from(spaces)
      .where(and(eq(spaces.tenantId, tenantId), eq(spaces.id, app.spaceId)));
    return space?.searchExcluded ?? false;
  }

  private async applyRecord(tx: TenantTransaction, context: TenantContext, generation: number,
    appId: string, recordId: string, seq: number, app?: typeof apps.$inferSelect) {
    const scope = and(eq(searchDocuments.tenantId, context.tenantId),
      eq(searchDocuments.generation, generation), eq(searchDocuments.recordId, recordId));
    const [record] = await tx.select().from(records).where(and(
      eq(records.tenantId, context.tenantId), eq(records.appId, appId), eq(records.id, recordId),
    ));
    if (!record || record.deletedAt || !app || app.deletedAt
      || await this.appSearchExcluded(tx, context.tenantId, app)) {
      await tx.delete(searchDocuments).where(scope);
      return;
    }
    const fields = await this.schema.getFields(tx, context, appId, app.publishedSchemaVersion);
    const docs = await this.computeDocs(tx, context, generation, appId, record, fields, seq);
    await tx.delete(searchDocuments).where(scope);
    if (docs.length) await tx.insert(searchDocuments).values(docs);
  }

  private async applyApp(tx: TenantTransaction, context: TenantContext, generation: number,
    appId: string, seq: number) {
    const [app] = await tx.select().from(apps).where(and(
      eq(apps.tenantId, context.tenantId), eq(apps.id, appId),
    ));
    if (!app || app.deletedAt || await this.appSearchExcluded(tx, context.tenantId, app)) {
      await tx.delete(searchDocuments).where(and(eq(searchDocuments.tenantId, context.tenantId),
        eq(searchDocuments.generation, generation), eq(searchDocuments.appId, appId)));
      return;
    }
    let lastNo = -1n;
    for (;;) {
      const page = await tx.select({ id: records.id }).from(records).where(and(
        eq(records.tenantId, context.tenantId), eq(records.appId, appId), gt(records.recordNo, lastNo),
      )).orderBy(records.recordNo).limit(RECORD_PAGE);
      if (!page.length) break;
      for (const { id } of page) await this.applyRecord(tx, context, generation, appId, id, seq, app);
      const [last] = await tx.select({ recordNo: records.recordNo }).from(records).where(and(
        eq(records.tenantId, context.tenantId), eq(records.appId, appId), eq(records.id, page[page.length - 1].id),
      ));
      lastNo = last.recordNo;
      if (page.length < RECORD_PAGE) break;
    }
  }

  private async applyEvent(tx: TenantTransaction, context: TenantContext, generation: number,
    event: { kind: 'record' | 'app'; appId: string; recordId: string | null; seq: number }) {
    if (event.kind === 'app' || !event.recordId) {
      await this.applyApp(tx, context, generation, event.appId, event.seq);
      return;
    }
    const [app] = await tx.select().from(apps).where(and(
      eq(apps.tenantId, context.tenantId), eq(apps.id, event.appId),
    ));
    await this.applyRecord(tx, context, generation, event.appId, event.recordId, event.seq, app);
  }

  /** Events whose writer transaction is provably finished (see class doc). */
  private async safeEvents(tx: TenantTransaction, tenantId: string, limit: number) {
    return tx.select().from(searchIndexOutbox).where(and(
      eq(searchIndexOutbox.tenantId, tenantId),
      sql`${searchIndexOutbox.txid} < pg_snapshot_xmin(pg_current_snapshot())`,
    )).orderBy(searchIndexOutbox.seq).limit(limit);
  }

  private async deleteEvents(tx: TenantTransaction, tenantId: string, seqs: number[]) {
    if (!seqs.length) return;
    await tx.delete(searchIndexOutbox).where(and(eq(searchIndexOutbox.tenantId, tenantId),
      sql`${searchIndexOutbox.seq} IN (${sql.join(seqs.map((seq) => sql`${seq}`), sql`, `)})`));
  }

  /** Full (re)build of one generation: snapshot projection + catch-up + flip. */
  private async build(tx: TenantTransaction, context: TenantContext, state: IndexState) {
    const tenantId = context.tenantId;
    const target = state.buildGeneration ?? state.activeGeneration + 1;
    const [{ max }] = await tx.select({ max: sql<number>`COALESCE(MAX(${searchIndexOutbox.seq}), 0)::int` })
      .from(searchIndexOutbox).where(eq(searchIndexOutbox.tenantId, tenantId));
    const snapshotSeq = Number(max);
    // buildStatus/buildStartedAt were already persisted by the marker
    // transaction in process() so observers can see 'building' in real
    // time; only the snapshot watermark is recorded here.
    await tx.update(searchIndexState).set({
      buildGeneration: target, buildSnapshotSeq: snapshotSeq, buildError: null,
      updatedAt: sql`now()`,
    }).where(eq(searchIndexState.tenantId, tenantId));
    await tx.delete(searchDocuments).where(and(eq(searchDocuments.tenantId, tenantId),
      eq(searchDocuments.generation, target)));
    const appRows = await tx.select().from(apps).where(and(
      eq(apps.tenantId, tenantId), isNull(apps.deletedAt), eq(apps.activationState, 'active'),
      eq(apps.searchExcluded, false),
    ));
    // N4 N1-20: space-level exclusion -- load the tenant's space
    // flags once and skip every application inside an excluded space.
    const spaceFlags = new Map((await tx.select({ id: spaces.id, searchExcluded: spaces.searchExcluded })
      .from(spaces).where(eq(spaces.tenantId, tenantId))).map((row) => [row.id, row.searchExcluded]));
    for (const app of appRows) {
      if (app.spaceId && spaceFlags.get(app.spaceId)) continue;
      const fields = await this.schema.getFields(tx, context, app.id, app.publishedSchemaVersion);
      let lastNo = -1n;
      for (;;) {
        const page = await tx.select().from(records).where(and(
          eq(records.tenantId, tenantId), eq(records.appId, app.id), isNull(records.deletedAt),
          gt(records.recordNo, lastNo),
        )).orderBy(records.recordNo).limit(RECORD_PAGE);
        if (!page.length) break;
        for (const record of page) {
          const docs = await this.computeDocs(tx, context, target, app.id, record, fields, snapshotSeq);
          if (docs.length) await tx.insert(searchDocuments).values(docs);
        }
        lastNo = page[page.length - 1].recordNo;
        if (page.length < RECORD_PAGE) break;
      }
    }
    // Catch up every commit-safe pending event before the flip. Events from
    // still-running writers stay in the outbox and are applied to the new
    // active generation by the regular path once their writers commit.
    let consumed = state.consumedSeq;
    let applied = 0;
    for (;;) {
      const events = await this.safeEvents(tx, tenantId, EVENT_BATCH);
      if (!events.length) break;
      for (const event of events) {
        await this.applyEvent(tx, context, target, event);
        consumed = Math.max(consumed, event.seq);
        applied++;
      }
      await this.deleteEvents(tx, tenantId, events.map(({ seq }) => seq));
      if (events.length < EVENT_BATCH) break;
    }
    await tx.update(searchIndexState).set({
      activeGeneration: target, consumedSeq: consumed, buildGeneration: null, buildSnapshotSeq: null,
      buildStatus: 'idle', buildError: null, buildStartedAt: null,
      lastBuiltAt: sql`now()`, updatedAt: sql`now()`,
    }).where(eq(searchIndexState.tenantId, tenantId));
    if (state.activeGeneration && state.activeGeneration !== target) {
      await tx.delete(searchDocuments).where(and(eq(searchDocuments.tenantId, tenantId),
        eq(searchDocuments.generation, state.activeGeneration)));
    }
    return { built: target, applied, consumed };
  }

  async process(context: TenantContext): Promise<{ built: number; applied: number; backlog: number; lagSeconds: number }> {
    let wasBuilding = false;
    // Phase 0: make sure the state row exists and is COMMITTED, so the
    // marker transaction below can update it without waiting on an
    // uncommitted insert from this process call.
    await withTenantTransaction(context, async (tx) => {
      await this.ensureState(tx, context.tenantId);
    });
    try {
      return await withTenantTransaction(context, async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'search-index:' + context.tenantId}))`);
        const state = await this.ensureState(tx, context.tenantId);
        const needsBuild = state.activeGeneration === 0 || state.buildStatus === 'requested'
          || state.buildStatus === 'building';
        if (needsBuild) {
          wasBuilding = true;
          // R5-04 P1-02: persist 'building' + buildStartedAt in a separate
          // short transaction BEFORE the long build transaction, so the
          // admin status endpoint observes the build while it runs. The
          // build itself (projection, catch-up, generation flip) stays
          // atomic in the main transaction; an unfinished generation is
          // never exposed. Holding the advisory lock here means a
          // 'building' row seen at this point can only be an abandoned
          // attempt (its builder is gone), which this call resumes.
          const target = state.buildGeneration ?? state.activeGeneration + 1;
          await withTenantTransaction(context, async (marker) => {
            await marker.update(searchIndexState).set({
              buildStatus: 'building', buildGeneration: target,
              buildStartedAt: sql`now()`, buildError: null, updatedAt: sql`now()`,
            }).where(eq(searchIndexState.tenantId, context.tenantId));
          });
          const { consumed, ...result } = await this.build(tx, context, state);
          await this.settleReprojectionTasks(tx, context.tenantId, consumed);
          return { ...result, ...(await this.backlog(tx, context.tenantId)) };
        }
        let applied = 0;
        let consumed = state.consumedSeq;
        let applyLagMs = 0;
        const events = await this.safeEvents(tx, context.tenantId, EVENT_BATCH);
        for (const event of events) {
          await this.applyEvent(tx, context, state.activeGeneration, event);
          consumed = Math.max(consumed, event.seq);
          applied++;
          applyLagMs = Math.max(applyLagMs, Date.now() - new Date(event.createdAt).getTime());
        }
        if (applied) {
          await tx.update(searchIndexState).set({
            consumedSeq: consumed, lastApplyLagMs: applyLagMs, updatedAt: sql`now()`,
          }).where(eq(searchIndexState.tenantId, context.tenantId));
          await this.deleteEvents(tx, context.tenantId, events.map(({ seq }) => seq));
        }
        await this.settleReprojectionTasks(tx, context.tenantId, consumed);
        return { built: 0, applied, ...(await this.backlog(tx, context.tenantId)) };
      });
    } catch (error) {
      if (wasBuilding) {
        // Report the ROOT cause (walk the cause chain past the ORM wrapper)
        // so the admin status shows the actual database failure.
        let root: unknown = error;
        for (let depth = 0; depth < 5 && root instanceof Error && root.cause instanceof Error; depth++) {
          root = root.cause;
        }
        const message = root instanceof Error ? root.message : String(root);
        await withTenantTransaction(context, async (tx) => {
          await tx.update(searchIndexState).set({
            buildStatus: 'failed',
            buildError: message.slice(0, 500),
            updatedAt: sql`now()`,
          }).where(eq(searchIndexState.tenantId, context.tenantId));
        }).catch(() => undefined);
      }
      throw error;
    }
  }

  /**
   * O4: a reprojection task completes only when the consumed watermark
   * passes its target seq -- the moment the app event that performs the
   * reprojection has actually been applied. Never earlier.
   */
  private async settleReprojectionTasks(tx: TenantTransaction, tenantId: string, consumedSeq: number) {
    if (!consumedSeq) return;
    await tx.update(searchReprojectionTasks).set({
      status: 'DONE', completedAt: sql`now()`, updatedAt: sql`now()`,
    }).where(and(eq(searchReprojectionTasks.tenantId, tenantId),
      eq(searchReprojectionTasks.status, 'PENDING'),
      lte(searchReprojectionTasks.targetSeq, consumedSeq)));
  }

  async reprojectionTasks(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      const rows = await tx.select({
        id: searchReprojectionTasks.id, appId: searchReprojectionTasks.appId,
        reason: searchReprojectionTasks.reason, status: searchReprojectionTasks.status,
        targetSeq: searchReprojectionTasks.targetSeq,
        createdAt: searchReprojectionTasks.createdAt, updatedAt: searchReprojectionTasks.updatedAt,
        completedAt: searchReprojectionTasks.completedAt,
      }).from(searchReprojectionTasks).where(eq(searchReprojectionTasks.tenantId, context.tenantId))
        .orderBy(sql`${searchReprojectionTasks.createdAt} DESC`).limit(50);
      return rows.map((row) => ({ ...row, targetSeq: Number(row.targetSeq) }));
    });
  }

  /** Pending = events still in the outbox (unapplied or writer in flight). */
  private async backlog(tx: TenantTransaction, tenantId: string) {
    const [row] = await tx.select({
      backlog: sql<number>`count(*)::int`,
      lagSeconds: sql<number>`COALESCE(EXTRACT(EPOCH FROM (now() - min(${searchIndexOutbox.createdAt}))), 0)::int`,
    }).from(searchIndexOutbox).where(eq(searchIndexOutbox.tenantId, tenantId));
    return { backlog: Number(row?.backlog ?? 0), lagSeconds: Number(row?.lagSeconds ?? 0) };
  }

  async status(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      const state = await this.ensureState(tx, context.tenantId);
      const [docs] = await tx.select({ count: sql<number>`count(*)::int` }).from(searchDocuments)
        .where(and(eq(searchDocuments.tenantId, context.tenantId),
          eq(searchDocuments.generation, state.activeGeneration)));
      const pending = await this.backlog(tx, context.tenantId);
      const [stateRow] = await tx.select().from(searchIndexState)
        .where(eq(searchIndexState.tenantId, context.tenantId));
      // rebuildLag (seconds): how long the current rebuild has been
      // pending -- since the request while 'requested', since the build
      // start while 'building'; 0 when no rebuild is in flight. (R5-04
      // P1-02: it previously reused the outbox backlog count, which does
      // not measure rebuild progress at all.)
      const rebuildSince = stateRow.buildStatus === 'building' ? stateRow.buildStartedAt
        : stateRow.buildStatus === 'requested' ? stateRow.lastRebuildAt : null;
      return {
        activeGeneration: state.activeGeneration,
        consumedSeq: state.consumedSeq,
        documentCount: Number(docs?.count ?? 0),
        backlog: pending.backlog,
        lagSeconds: pending.lagSeconds,
        buildStatus: stateRow.buildStatus,
        buildError: stateRow.buildError,
        buildStartedAt: stateRow.buildStartedAt,
        lastBuiltAt: stateRow.lastBuiltAt,
        lastRebuildBy: stateRow.lastRebuildBy,
        lastRebuildAt: stateRow.lastRebuildAt,
        // Contract IV / prefreeze M-05 latency indicators. Watermark lag is
        // the count of events not yet safely consumable or applied (the
        // outbox sequence is global, so a raw seq gap would overstate it).
        metrics: {
          outboxAgeSeconds: pending.lagSeconds,
          applyLagMs: stateRow.lastApplyLagMs,
          watermarkLag: pending.backlog,
          rebuildLag: rebuildSince
            ? Math.max(0, Math.round((Date.now() - new Date(rebuildSince).getTime()) / 1000))
            : 0,
        },
      };
    });
  }

  async requestRebuild(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      await this.ensureState(tx, context.tenantId);
      // Atomic compare-and-swap (R5-04 P1-01): the status predicate is part
      // of the UPDATE itself, so two concurrent requests cannot both win.
      // The loser updates zero rows, returns false (the controller answers
      // 409) and never overwrites the winner's lastRebuildBy/At audit.
      const updated = await tx.update(searchIndexState).set({
        buildStatus: 'requested', buildGeneration: null, buildError: null, buildStartedAt: null,
        lastRebuildBy: context.userId, lastRebuildAt: sql`now()`, updatedAt: sql`now()`,
      }).where(and(eq(searchIndexState.tenantId, context.tenantId),
        sql`${searchIndexState.buildStatus} IN ('idle', 'failed')`))
        .returning({ tenantId: searchIndexState.tenantId });
      return updated.length > 0;
    });
  }
}
