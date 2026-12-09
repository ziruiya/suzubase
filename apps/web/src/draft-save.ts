import { useEffect, useState } from 'react';
import { ApiError } from './api';

/**
 * TRACK-S — shared draft save channel for the designer (Track P integrates here).
 *
 * Calling convention:
 *   const service = createDraftSaveService({ fields: draft.revision, layout: draft.layoutRevision });
 *   service.save('fields', async (baseRevision) => {
 *     return api(path + '/draft/fields/' + id, token, {
 *       ...json('PATCH', patch),
 *       headers: baseRevision !== undefined
 *         ? { 'x-draft-base-revision': String(baseRevision) } : {},
 *     }); // MUST resolve with { revision: number } from the server
 *   });
 *
 * Status subscription:
 *   const unsubscribe = service.subscribe((status) => { ... });
 *   Statuses: 'saved' (server confirmed, nothing pending), 'saving' (request in
 *   flight), 'unsaved' (local change not yet confirmed), 'error' (last save
 *   failed; payload retained — call retry()), 'conflict' (server rejected with
 *   409 DRAFT_CONFLICT because another window saved first on that channel;
 *   payload retained — call forceRetry() ONLY after explicit user confirmation,
 *   or adopt the latest state via adoptRevisions() after a draft reload).
 *
 * Revision semantics:
 *   - Two monotonic per-draft counters owned by the server, one per channel:
 *     'fields' (apps.draft_revision: field add/edit/delete) and 'layout'
 *     (apps.draft_layout_revision: layout saves). Both start at 0, increment on
 *     every mutation of their channel, and reset to 0 on publish.
 *   - Every save task receives its channel's current known revision as
 *     baseRevision and sends it in the x-draft-base-revision header. The server
 *     applies the write only if baseRevision still equals its counter for that
 *     channel; otherwise it replies 409 { code: 'DRAFT_CONFLICT', revision:
 *     <current> } and writes nothing. A change on the OTHER channel does not
 *     invalidate a save (no silent overwrite of the same data is possible,
 *     while unrelated channels never block each other).
 *   - A task resolves with the channel's NEW revision, which the service
 *     adopts. Only then may the UI show 「保存済み」.
 *   - Tasks across both channels are serialized through one internal queue.
 *   - forceRetry re-runs the retained task with baseRevision = undefined
 *     (server skips the check). Use only for an explicit user overwrite choice.
 *   - adoptRevisions({...}) resynchronizes after a full draft reload (e.g.
 *     after the user picks 「最新の状態を読み込む」 in a conflict).
 */
export type DraftSaveStatus = 'saved' | 'saving' | 'unsaved' | 'error' | 'conflict';
export type DraftSaveChannel = 'fields' | 'layout';

export type DraftSaveTask = (baseRevision: number | undefined) => Promise<{ revision: number }>;

const isConflict = (error: unknown) =>
  error instanceof ApiError && error.status === 409 && error.body?.code === 'DRAFT_CONFLICT';

export class DraftSaveService {
  private status: DraftSaveStatus = 'saved';
  private revisions: Record<DraftSaveChannel, number>;
  private listeners = new Set<(status: DraftSaveStatus) => void>();
  private queue: Promise<void> = Promise.resolve();
  private pendingCount = 0;
  private lastFailed: { channel: DraftSaveChannel; task: DraftSaveTask } | undefined;
  private lastError: unknown;

  constructor(initial: Record<DraftSaveChannel, number> = { fields: 0, layout: 0 }) {
    this.revisions = { ...initial };
  }

  getStatus(): DraftSaveStatus {
    return this.status;
  }

  getRevision(channel: DraftSaveChannel): number {
    return this.revisions[channel];
  }

  getError(): unknown {
    return this.lastError;
  }

  /** True while any local change has not been confirmed by the server. */
  isDirty(): boolean {
    return this.status === 'unsaved' || this.status === 'saving' ||
      this.status === 'error' || this.status === 'conflict';
  }

  subscribe(listener: (status: DraftSaveStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private setStatus(next: DraftSaveStatus) {
    if (this.status === next) return;
    this.status = next;
    for (const listener of this.listeners) listener(next);
  }

  adoptRevisions(next: Partial<Record<DraftSaveChannel, number>>) {
    if (typeof next.fields === 'number') this.revisions.fields = next.fields;
    if (typeof next.layout === 'number') this.revisions.layout = next.layout;
    this.lastFailed = undefined;
    this.lastError = undefined;
    if (this.pendingCount === 0) this.setStatus('saved');
  }

  save(channel: DraftSaveChannel, task: DraftSaveTask): Promise<void> {
    this.pendingCount += 1;
    if (this.status !== 'conflict') this.setStatus('unsaved');
    const run = async () => {
      if (this.status !== 'conflict') this.setStatus('saving');
      try {
        const result = await task(this.revisions[channel]);
        this.revisions[channel] = result.revision;
        this.lastFailed = undefined;
        this.lastError = undefined;
      } catch (error) {
        this.lastFailed = { channel, task };
        this.lastError = error;
        this.pendingCount -= 1;
        this.setStatus(isConflict(error) ? 'conflict' : 'error');
        throw error;
      }
      this.pendingCount -= 1;
      if (this.pendingCount === 0 && this.status !== 'conflict') this.setStatus('saved');
    };
    const result = this.queue.then(run, run);
    // Keep the queue alive even when a task fails; the failure is retained for retry().
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** Re-run the last failed (non-conflict) task with the current channel revision. */
  async retry(): Promise<void> {
    const failed = this.lastFailed;
    if (!failed || this.status === 'conflict') return;
    this.lastFailed = undefined;
    await this.save(failed.channel, failed.task);
  }

  /** Conflict resolution: overwrite the server state with the retained task. Explicit user action only. */
  async forceRetry(): Promise<void> {
    const failed = this.lastFailed;
    if (!failed) return;
    this.lastFailed = undefined;
    await this.save(failed.channel, async () => failed.task(undefined));
  }
}

export function createDraftSaveService(
  initial: Record<DraftSaveChannel, number> = { fields: 0, layout: 0 },
): DraftSaveService {
  return new DraftSaveService(initial);
}

/** React binding: re-renders when the shared save status changes. */
export function useDraftSaveStatus(service: DraftSaveService): DraftSaveStatus {
  const [status, setStatus] = useState<DraftSaveStatus>(() => service.getStatus());
  useEffect(() => service.subscribe(setStatus), [service]);
  return status;
}
