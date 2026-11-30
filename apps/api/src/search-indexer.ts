import { Injectable } from '@nestjs/common';
import {
  and, apps, eq, gt, isNull, recordComments, records, searchDocuments, searchIndexOutbox, searchIndexState,
  sql, withTenantTransaction, type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import type { FieldDefinition } from '@suzubase/shared-types';
import { AppSchemaService } from './app-schema';
import { enqueueSearchEvent, fullTextNormalize, searchableKinds } from './search-projection';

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
  sourceKind: 'record' | 'comment';
  fieldId: string | null;
  commentId: string | null;
  docKey: string;
  textNormalized: string;
  changeSeq: number;
}

/**
 * Contract IV indexer. Write paths only enqueue outbox events in their own
 * transaction; this indexer is the single consumer. It maintains one active
 * generation per tenant: normal events are applied in seq order, and a
 * rebuild projects a snapshot into a new generation, catches up the events
 * past the snapshot watermark, then flips the active generation atomically.
 * Deletes are tombstones by construction: applying an event for a record
 * whose authoritative row is deleted (or missing) removes its documents,
 * and events are never applied out of order, so a late update cannot
 * resurrect a deleted record.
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

  private async computeDocs(tx: TenantTransaction, context: TenantContext, generation: number,
    appId: string, record: typeof records.$inferSelect, fields: FieldDefinition[], seq: number): Promise<DocRow[]> {
    const docs: DocRow[] = [];
    const base = { tenantId: context.tenantId, generation, appId, recordId: record.id, changeSeq: seq };
    for (const field of fields) {
      if (!searchableKinds(field).length) continue;
      const raw = record.data[field.fieldId];
      if (typeof raw !== 'string' || !raw) continue;
      const textNormalized = fullTextNormalize(raw);
      if (textNormalized) docs.push({
        ...base, sourceKind: 'record', fieldId: field.fieldId, commentId: null,
        docKey: field.fieldId, textNormalized,
      });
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
    return docs;
  }

  private async applyRecord(tx: TenantTransaction, context: TenantContext, generation: number,
    appId: string, recordId: string, seq: number, app?: typeof apps.$inferSelect) {
    const scope = and(eq(searchDocuments.tenantId, context.tenantId),
      eq(searchDocuments.generation, generation), eq(searchDocuments.recordId, recordId));
    const [record] = await tx.select().from(records).where(and(
      eq(records.tenantId, context.tenantId), eq(records.appId, appId), eq(records.id, recordId),
    ));
    if (!record || record.deletedAt || !app || app.deletedAt) {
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
    if (!app || app.deletedAt) {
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

  /** Full (re)build of one generation: snapshot projection + catch-up + flip. */
  private async build(tx: TenantTransaction, context: TenantContext, state: IndexState) {
    const tenantId = context.tenantId;
    const target = state.buildGeneration ?? state.activeGeneration + 1;
    const [{ max }] = await tx.select({ max: sql<number>`COALESCE(MAX(${searchIndexOutbox.seq}), 0)::int` })
      .from(searchIndexOutbox).where(eq(searchIndexOutbox.tenantId, tenantId));
    const snapshotSeq = Number(max);
    await tx.update(searchIndexState).set({
      buildGeneration: target, buildSnapshotSeq: snapshotSeq, buildStatus: 'building', buildError: null,
      updatedAt: sql`now()`,
    }).where(eq(searchIndexState.tenantId, tenantId));
    await tx.delete(searchDocuments).where(and(eq(searchDocuments.tenantId, tenantId),
      eq(searchDocuments.generation, target)));
    const appRows = await tx.select().from(apps).where(and(
      eq(apps.tenantId, tenantId), isNull(apps.deletedAt), eq(apps.activationState, 'active'),
    ));
    for (const app of appRows) {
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
    // Catch up everything past the snapshot watermark before the flip.
    let consumed = snapshotSeq;
    for (;;) {
      const events = await tx.select().from(searchIndexOutbox).where(and(
        eq(searchIndexOutbox.tenantId, tenantId), gt(searchIndexOutbox.seq, consumed),
      )).orderBy(searchIndexOutbox.seq).limit(EVENT_BATCH);
      if (!events.length) break;
      for (const event of events) {
        await this.applyEvent(tx, context, target, event);
        consumed = event.seq;
      }
      if (events.length < EVENT_BATCH) break;
    }
    await tx.update(searchIndexState).set({
      activeGeneration: target, consumedSeq: consumed, buildGeneration: null, buildSnapshotSeq: null,
      buildStatus: 'idle', buildError: null, lastBuiltAt: sql`now()`, updatedAt: sql`now()`,
    }).where(eq(searchIndexState.tenantId, tenantId));
    if (state.activeGeneration && state.activeGeneration !== target) {
      await tx.delete(searchDocuments).where(and(eq(searchDocuments.tenantId, tenantId),
        eq(searchDocuments.generation, state.activeGeneration)));
    }
    await tx.delete(searchIndexOutbox).where(and(eq(searchIndexOutbox.tenantId, tenantId),
      sql`${searchIndexOutbox.seq} <= ${consumed}`));
    return { built: target, applied: 0, consumed };
  }

  async process(context: TenantContext): Promise<{ built: number; applied: number; backlog: number; lagSeconds: number }> {
    let wasBuilding = false;
    try {
      return await withTenantTransaction(context, async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'search-index:' + context.tenantId}))`);
        const state = await this.ensureState(tx, context.tenantId);
        const needsBuild = state.activeGeneration === 0 || state.buildStatus === 'requested'
          || state.buildStatus === 'building';
        if (needsBuild) {
          wasBuilding = true;
          const { consumed, ...result } = await this.build(tx, context, state);
          return { ...result, ...(await this.backlog(tx, context.tenantId, consumed)) };
        }
        let applied = 0;
        let consumed = state.consumedSeq;
        let applyLagMs = 0;
        const events = await tx.select().from(searchIndexOutbox).where(and(
          eq(searchIndexOutbox.tenantId, context.tenantId), gt(searchIndexOutbox.seq, consumed),
        )).orderBy(searchIndexOutbox.seq).limit(EVENT_BATCH);
        for (const event of events) {
          await this.applyEvent(tx, context, state.activeGeneration, event);
          consumed = event.seq;
          applied++;
          applyLagMs = Math.max(applyLagMs, Date.now() - new Date(event.createdAt).getTime());
        }
        if (applied) {
          await tx.update(searchIndexState).set({
            consumedSeq: consumed, lastApplyLagMs: applyLagMs, updatedAt: sql`now()`,
          }).where(eq(searchIndexState.tenantId, context.tenantId));
          await tx.delete(searchIndexOutbox).where(and(eq(searchIndexOutbox.tenantId, context.tenantId),
            sql`${searchIndexOutbox.seq} <= ${consumed}`));
        }
        return { built: 0, applied, ...(await this.backlog(tx, context.tenantId, consumed)) };
      });
    } catch (error) {
      if (wasBuilding) {
        await withTenantTransaction(context, async (tx) => {
          await tx.update(searchIndexState).set({
            buildStatus: 'failed',
            buildError: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
            updatedAt: sql`now()`,
          }).where(eq(searchIndexState.tenantId, context.tenantId));
        }).catch(() => undefined);
      }
      throw error;
    }
  }

  private async backlog(tx: TenantTransaction, tenantId: string, consumedSeq: number) {
    const [row] = await tx.select({
      backlog: sql<number>`count(*)::int`,
      lagSeconds: sql<number>`COALESCE(EXTRACT(EPOCH FROM (now() - min(${searchIndexOutbox.createdAt}))), 0)::int`,
    }).from(searchIndexOutbox).where(and(eq(searchIndexOutbox.tenantId, tenantId),
      gt(searchIndexOutbox.seq, consumedSeq)));
    return { backlog: Number(row?.backlog ?? 0), lagSeconds: Number(row?.lagSeconds ?? 0) };
  }

  async status(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      const state = await this.ensureState(tx, context.tenantId);
      const [docs] = await tx.select({ count: sql<number>`count(*)::int` }).from(searchDocuments)
        .where(and(eq(searchDocuments.tenantId, context.tenantId),
          eq(searchDocuments.generation, state.activeGeneration)));
      const pending = await this.backlog(tx, context.tenantId, state.consumedSeq);
      const [stateRow] = await tx.select().from(searchIndexState)
        .where(eq(searchIndexState.tenantId, context.tenantId));
      const building = stateRow.buildStatus === 'requested' || stateRow.buildStatus === 'building';
      const [rebuild] = building ? await tx.select({ count: sql<number>`count(*)::int` })
        .from(searchIndexOutbox).where(and(eq(searchIndexOutbox.tenantId, context.tenantId),
          gt(searchIndexOutbox.seq, stateRow.buildSnapshotSeq ?? state.consumedSeq))) : [{ count: 0 }];
      return {
        activeGeneration: state.activeGeneration,
        consumedSeq: state.consumedSeq,
        documentCount: Number(docs?.count ?? 0),
        backlog: pending.backlog,
        lagSeconds: pending.lagSeconds,
        buildStatus: stateRow.buildStatus,
        buildError: stateRow.buildError,
        lastBuiltAt: stateRow.lastBuiltAt,
        lastRebuildBy: stateRow.lastRebuildBy,
        lastRebuildAt: stateRow.lastRebuildAt,
        // Contract IV / prefreeze M-05 latency indicators. Watermark lag is
        // the count of consumable events past the applied watermark (the
        // outbox sequence is global, so a raw seq gap would overstate it).
        metrics: {
          outboxAgeSeconds: pending.lagSeconds,
          applyLagMs: stateRow.lastApplyLagMs,
          watermarkLag: pending.backlog,
          rebuildLag: Number(rebuild?.count ?? 0),
        },
      };
    });
  }

  async requestRebuild(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      const state = await this.ensureState(tx, context.tenantId);
      if (state.buildStatus === 'requested' || state.buildStatus === 'building') return false;
      await tx.update(searchIndexState).set({
        buildStatus: 'requested', buildGeneration: null, buildError: null,
        lastRebuildBy: context.userId, lastRebuildAt: sql`now()`, updatedAt: sql`now()`,
      }).where(eq(searchIndexState.tenantId, context.tenantId));
      return true;
    });
  }
}
