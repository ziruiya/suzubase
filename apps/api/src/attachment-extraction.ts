import { Injectable } from '@nestjs/common';
import {
  and, eq, fileExtractions, fileReferences, files, sql, tableFileReferences,
  withTenantTransaction, type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  decodeTextBytes, parseDone, parseFailed, parseUnsupported,
  type ParseOutcome,
} from './attachment-parse';
import { attachmentKey, localAttachmentStorage } from './storage';
import { enqueueSearchEvent, fullTextNormalize } from './search-projection';

/**
 * R5 gate 2 (R5-05, prefreeze M-03): attachment body extraction pipeline.
 *
 * Attached files are extracted asynchronously into file_extractions (one
 * row per file content version, keyed by files.sha256). The search indexer
 * projects rows with status='done' into search_documents with
 * source_kind='attachment'; the query layer re-checks the file, its
 * references and the version on every search, so a stale row can never
 * leak content whose file was unlinked, deleted or replaced.
 *
 * Failure model is explicit: every attempted version ends in exactly one
 * terminal status -- done / failed (with a reason code) / unsupported --
 * and one file's failure never aborts the batch. Nothing is silently
 * treated as searchable.
 *
 * Claim generations (GPT review P1-01): selecting a candidate is only
 * advisory. The claim itself is a single atomic conditional upsert that
 * stamps a fresh claim_token; exactly one worker wins a file version.
 * A 'processing' row older than PROCESSING_STALE_MS may be re-claimed
 * under a NEW token, and commitOutcome() writes only when the row still
 * carries the caller's token in 'processing' state -- a superseded
 * worker's late result is discarded and produces no index events.
 *
 * Parse isolation (GPT review P1-02/P1-03): PDF and OOXML parsing runs in
 * a one-shot worker thread (parse-worker.ts) with a V8 heap cap
 * (resourceLimits) and a hard wall-clock timeout enforced by
 * worker.terminate() -- a blocked or runaway parser can neither stall
 * this process's event loop nor outlive its budget. Inside the worker,
 * archive expansion is byte-counted chunk by chunk and aborts mid-stream
 * when a cap is crossed. Plain-text decoding is bounded and stays
 * in-process. The pipeline cap is 20MB per file (an extraction-pipeline
 * limit of its own; it does not change the upload limits, and a lower
 * application limit wins first). Format authenticity is checked by magic
 * bytes, never by name alone.
 */
export const EXTRACTION_FILE_CAP_BYTES = 20 * 1024 * 1024;
/** A 'processing' claim older than this is treated as abandoned and retried. */
const PROCESSING_STALE_MS = 10 * 60 * 1000;
const PARSE_WORKER_HEAP_MB = 256;

export type ExtractionStatus = 'processing' | 'done' | 'failed' | 'unsupported';
export type ExtractionReason = NonNullable<ParseOutcome['reasonCode']>;

type Outcome = ParseOutcome;

const failed = parseFailed;
const unsupported = parseUnsupported;
const done = parseDone;

/**
 * Malware scanning hook (M-03: interface only, no engine this stage).
 * The default implementation allows every file; a future engine plugs in
 * here and a non-'clean' verdict must be mapped to a failed extraction by
 * the caller before any text is indexed.
 */
export interface AttachmentScanHook {
  scan(input: { name: string; contentType: string; data: Buffer }): Promise<'clean'>;
}
export const allowAllScanHook: AttachmentScanHook = { scan: async () => 'clean' };

interface Candidate {
  appId: string; fileId: string; name: string; contentType: string; bytes: number; sha256: string;
}

/** Hard parse budget per file; an ops knob, read per call. */
function parseTimeoutMs(): number {
  const raw = Number(process.env.SUZUBASE_PARSE_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 50 ? Math.floor(raw) : 60_000;
}

@Injectable()
export class AttachmentExtractionService {
  private readonly storage = localAttachmentStorage();
  private readonly scanHook: AttachmentScanHook = allowAllScanHook;

  constructor() {}

  /** Files still needing extraction for the tenant's current versions. */
  private async candidates(tx: TenantTransaction, tenantId: string, limit: number): Promise<Candidate[]> {
    const { rows } = await tx.execute(sql`
      SELECT f.app_id AS "appId", f.id AS "fileId", f.name, f.content_type AS "contentType",
        f.bytes, f.sha256
      FROM files f
      JOIN apps ON apps.tenant_id = f.tenant_id AND apps.id = f.app_id AND apps.deleted_at IS NULL
      LEFT JOIN file_extractions e ON e.tenant_id = f.tenant_id AND e.file_id = f.id
      WHERE f.tenant_id = ${tenantId} AND f.state = 'ATTACHED' AND f.sha256 IS NOT NULL
        AND (e.file_id IS NULL OR e.sha256 <> f.sha256
          OR (e.status = 'processing' AND e.updated_at < now() - ${PROCESSING_STALE_MS / 1000} * interval '1 second'))
      ORDER BY f.created_at
      LIMIT ${limit}
    `) as unknown as { rows: Candidate[] };
    return rows;
  }

  private async reapOrphans(tx: TenantTransaction, tenantId: string) {
    await tx.execute(sql`
      DELETE FROM file_extractions e
      WHERE e.tenant_id = ${tenantId}
        AND NOT EXISTS (
          SELECT 1 FROM files f
          WHERE f.tenant_id = e.tenant_id AND f.app_id = e.app_id AND f.id = e.file_id
            AND f.state <> 'DELETED'
        )
    `);
  }

  /**
   * Atomically claim one candidate under a fresh claim token. The
   * conditional upsert mirrors the candidate predicate: it wins when no
   * row exists, when the row tracks an older content version, or when
   * the row's claim is stale. A live claim by another worker makes the
   * statement match nothing, and the caller skips the file.
   */
  private async claimCandidate(
    context: TenantContext, file: Candidate,
  ): Promise<string | null> {
    const claimToken = randomUUID();
    const rows = await withTenantTransaction(context, async (tx) => {
      const { rows: claimed } = await tx.execute(sql`
        INSERT INTO file_extractions (
          tenant_id, app_id, file_id, sha256, status, reason_code,
          text_normalized, extracted_chars, text_truncated, claim_token,
          created_at, updated_at
        ) VALUES (
          ${context.tenantId}, ${file.appId}, ${file.fileId}, ${file.sha256},
          'processing', NULL, NULL, 0, false, ${claimToken}, now(), now()
        )
        ON CONFLICT (tenant_id, file_id) DO UPDATE SET
          app_id = EXCLUDED.app_id, sha256 = EXCLUDED.sha256,
          status = 'processing', reason_code = NULL, text_normalized = NULL,
          extracted_chars = 0, text_truncated = false,
          claim_token = EXCLUDED.claim_token, updated_at = now()
        WHERE file_extractions.sha256 <> EXCLUDED.sha256
          OR (file_extractions.status = 'processing'
            AND file_extractions.updated_at < now() - ${PROCESSING_STALE_MS / 1000} * interval '1 second')
        RETURNING file_id
      `) as unknown as { rows: { file_id: string }[] };
      return claimed;
    });
    return rows.length ? claimToken : null;
  }

  /**
   * One extraction pass for a tenant. Phased so no database transaction
   * is held while bytes are read or parsed: select candidates and reap
   * orphans in a short transaction, claim each file atomically, parse
   * outside any transaction, then write each result back under the
   * claim + version guard in its own short transaction.
   */
  async process(context: TenantContext, limit = 5): Promise<{ processed: number; done: number; failed: number; unsupported: number }> {
    const tenantId = context.tenantId;
    const found = await withTenantTransaction(context, async (tx) => {
      await this.reapOrphans(tx, tenantId);
      return this.candidates(tx, tenantId, limit);
    });
    const tally = { processed: 0, done: 0, failed: 0, unsupported: 0 };
    for (const file of found) {
      const claimToken = await this.claimCandidate(context, file);
      if (!claimToken) continue;
      tally.processed++;
      const outcome = await this.extractOne(tenantId, file);
      tally[outcome.status]++;
      await this.commitOutcome(context, file, claimToken, outcome).catch((error) => {
        console.error('Attachment extraction commit failed', { tenantId, fileId: file.fileId, error });
      });
    }
    return tally;
  }

  /** Extract one file; never throws -- every failure is a reason-coded outcome. */
  private async extractOne(tenantId: string, file: Candidate): Promise<Outcome> {
    try {
      if (file.bytes > EXTRACTION_FILE_CAP_BYTES) return failed('file_too_large');
      let data: Buffer;
      try {
        data = await this.storage.read(attachmentKey(tenantId, file.appId, file.fileId), file.sha256);
      } catch {
        return failed('storage_read_failed');
      }
      await this.scanHook.scan({ name: file.name, contentType: file.contentType, data });
      return await this.extractBody(file, data);
    } catch {
      return failed('parse_error');
    }
  }

  private async extractBody(file: Candidate, data: Buffer): Promise<Outcome> {
    if (data.subarray(0, 5).toString('latin1') === '%PDF-') return this.runParseWorker('pdf', data);
    if (data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b && data[2] === 0x03 && data[3] === 0x04) {
      return this.runParseWorker('ooxml', data);
    }
    const extension = /\.([a-z0-9]+)$/i.exec(file.name)?.[1]?.toLowerCase();
    const textualName = extension === 'txt' || extension === 'csv' || extension === 'md';
    const textualType = file.contentType.startsWith('text/');
    const hasNul = data.subarray(0, 8192).includes(0);
    if ((textualName || textualType) && !hasNul) {
      const text = decodeTextBytes(data);
      return text === null ? failed('text_decode_failed') : done(text);
    }
    return unsupported();
  }

  /**
   * Run one untrusted parse in a one-shot worker thread. The worker is
   * heap-capped and hard-terminated at the timeout: a parser that blocks
   * its own event loop is killed from this thread, so the timeout is a
   * guarantee, not a race the parser can ignore. A worker that dies from
   * the heap cap during archive expansion maps to archive_too_large.
   */
  private async runParseWorker(kind: 'pdf' | 'ooxml', data: Buffer): Promise<Outcome> {
    const worker = new Worker(path.join(__dirname, 'parse-worker.js'), {
      resourceLimits: {
        maxOldGenerationSizeMb: PARSE_WORKER_HEAP_MB,
        maxYoungGenerationSizeMb: 32,
      },
    });
    try {
      return await new Promise<Outcome>((resolve) => {
        let settled = false;
        let timedOut = false;
        const settle = (outcome: Outcome) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(outcome);
        };
        const timer = setTimeout(() => {
          // Mark first: the exit event raised by terminate() must not
          // win the race and misreport the timeout as a parse error.
          timedOut = true;
          void worker.terminate().catch(() => undefined)
            .finally(() => settle(failed('parse_timeout')));
        }, parseTimeoutMs());
        timer.unref?.();
        worker.once('message', (outcome: Outcome) => settle(outcome));
        worker.once('error', (error: NodeJS.ErrnoException) => {
          if (timedOut) return;
          if (kind === 'ooxml' && error?.code === 'ERR_WORKER_OUT_OF_MEMORY') {
            settle(failed('archive_too_large'));
          } else {
            settle(failed('parse_error'));
          }
        });
        worker.once('exit', (code) => {
          if (code !== 0 && !timedOut) settle(failed('parse_error'));
        });
        const payload = new Uint8Array(data);
        worker.postMessage({ kind, data: payload }, [payload.buffer as ArrayBuffer]);
      });
    } finally {
      await worker.terminate().catch(() => undefined);
    }
  }

  /**
   * Claim + version guard: the outcome is written only if the extraction
   * row still carries this call's claim token in 'processing' state AND
   * the file still carries the exact content version that was extracted
   * and is not deleted. A superseded claim (stale-reclaimed by another
   * worker) or a replaced file makes the write a no-op -- in particular
   * no search events are emitted for a discarded outcome. Referencing
   * records are re-projected via the search outbox in the same
   * transaction as a successful write.
   */
  private async commitOutcome(context: TenantContext, file: Candidate, claimToken: string, outcome: Outcome) {
    const tenantId = context.tenantId;
    await withTenantTransaction(context, async (tx) => {
      const [current] = await tx.select({ sha256: files.sha256, state: files.state })
        .from(files).where(and(
          eq(files.tenantId, tenantId), eq(files.appId, file.appId), eq(files.id, file.fileId),
        )).for('update');
      if (!current || current.sha256 !== file.sha256 || current.state === 'DELETED') return;
      const updated = await tx.update(fileExtractions).set({
        appId: file.appId, sha256: file.sha256, status: outcome.status,
        reasonCode: outcome.reasonCode,
        textNormalized: outcome.status === 'done' ? fullTextNormalize(outcome.text) : null,
        extractedChars: outcome.status === 'done' ? outcome.text.length : 0,
        textTruncated: outcome.truncated, updatedAt: sql`now()`,
      }).where(and(
        eq(fileExtractions.tenantId, tenantId), eq(fileExtractions.fileId, file.fileId),
        eq(fileExtractions.status, 'processing'), eq(fileExtractions.claimToken, claimToken),
      )).returning({ fileId: fileExtractions.fileId });
      if (!updated.length) return;
      const direct = await tx.select({ recordId: fileReferences.recordId }).from(fileReferences)
        .where(and(eq(fileReferences.tenantId, tenantId), eq(fileReferences.appId, file.appId),
          eq(fileReferences.fileId, file.fileId)));
      const nested = await tx.select({ recordId: tableFileReferences.recordId }).from(tableFileReferences)
        .where(and(eq(tableFileReferences.tenantId, tenantId), eq(tableFileReferences.appId, file.appId),
          eq(tableFileReferences.fileId, file.fileId)));
      const recordIds = new Set([...direct, ...nested].map(({ recordId }) => recordId));
      for (const recordId of recordIds) {
        await enqueueSearchEvent(tx, tenantId, 'record', file.appId, recordId);
      }
    });
  }

  /** Admin status surface: per-status counts plus the pending backlog. */
  async summary(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      const { rows } = await tx.execute(sql`
        SELECT status, count(*)::int AS count FROM file_extractions
        WHERE tenant_id = ${context.tenantId} GROUP BY status
      `) as unknown as { rows: { status: ExtractionStatus; count: number }[] };
      const counts: Record<ExtractionStatus, number> = { processing: 0, done: 0, failed: 0, unsupported: 0 };
      for (const row of rows) counts[row.status] = Number(row.count);
      const { rows: pendingRows } = await tx.execute(sql`
        SELECT count(*)::int AS count
        FROM files f
        JOIN apps ON apps.tenant_id = f.tenant_id AND apps.id = f.app_id AND apps.deleted_at IS NULL
        LEFT JOIN file_extractions e ON e.tenant_id = f.tenant_id AND e.file_id = f.id
        WHERE f.tenant_id = ${context.tenantId} AND f.state = 'ATTACHED' AND f.sha256 IS NOT NULL
          AND (e.file_id IS NULL OR e.sha256 <> f.sha256
            OR (e.status = 'processing' AND e.updated_at < now() - ${PROCESSING_STALE_MS / 1000} * interval '1 second'))
      `) as unknown as { rows: { count: number }[] };
      return { ...counts, pending: Number(pendingRows[0]?.count ?? 0) };
    });
  }
}
