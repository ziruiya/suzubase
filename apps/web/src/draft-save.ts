import { useEffect, useState } from 'react';
import { ApiError } from './api';

/**
 * TRACK-S / R2-A — shared draft save channel for the designer.
 *
 * R2-A rework (A-M01/A-M02/A-M03):
 *  - Unresolved work is tracked PER EDIT, not as a single lastFailed slot.
 *    A later successful save of edit B never clears the still-unresolved
 *    edit A; every unresolved edit keeps the service dirty until it is
 *    itself confirmed, retried to success, or explicitly discarded by
 *    adopting the latest server state.
 *  - waitForSaves() is a pure queue barrier: it only awaits the internal
 *    queue and never enqueues a synthetic save, so it cannot mutate the
 *    status or clear failures.
 *  - Local (not yet autosaved) input registers immediately via
 *    registerLocalEdit()/replaceLocalEdit() — the status becomes 'unsaved'
 *    (or stays 'error'/'conflict') at keystroke time, not when the 700ms
 *    autosave poller fires. Invalid local input registers with
 *    invalid=true and likewise blocks the 'saved' display.
 *  - A 409 DRAFT_CONFLICT pauses further writes on that channel: queued
 *    tasks for the channel are retained, not executed, until the conflict
 *    is resolved. forceRetry() re-runs the retained conflicted task as a
 *    CONDITIONAL write bound to the newest server revision the user was
 *    shown (the revision carried by the 409 body, or an explicitly passed
 *    revision) — never as an unconditional overwrite. A successful
 *    forceRetry clears the conflict state for that channel.
 *  - adoptRevisions() (load-latest) drops every unresolved edit and
 *    pending task for the adopted channels, so stale payloads are never
 *    resent after the editor content is resynchronized.
 *
 * Revision semantics (server side, app-schema.ts):
 *  - Two monotonic per-draft counters owned by the server, one per channel:
 *    'fields' (apps.draft_revision) and 'layout'
 *    (apps.draft_layout_revision). They increment on every mutation of
 *    their channel and are NOT reset on publish (publish advances them),
 *    so a base revision captured before a publish can never alias the
 *    next draft cycle (no ABA).
 *  - Every save task receives its channel's current known revision as
 *    baseRevision and sends it in the x-draft-base-revision header. The
 *    server applies the write only if baseRevision still equals its
 *    counter; otherwise it replies 409 { code: 'DRAFT_CONFLICT', revision:
 *    <current> }. A present-but-invalid header is rejected with 400.
 */
export type DraftSaveStatus = 'saved' | 'saving' | 'unsaved' | 'error' | 'conflict';
export type DraftSaveChannel = 'fields' | 'layout';

export type DraftSaveTask = (baseRevision: number | undefined) => Promise<{ revision: number }>;

const isConflict = (error: unknown) =>
  error instanceof ApiError && error.status === 409 && error.body?.code === 'DRAFT_CONFLICT';

const conflictRevisionOf = (error: unknown): number | undefined => {
  if (!isConflict(error)) return undefined;
  const revision = (error as ApiError).body?.revision;
  return typeof revision === 'number' ? revision : undefined;
};

type RetainedTask = {
  key: string;
  channel: DraftSaveChannel;
  task: DraftSaveTask;
  editKey?: string;
  conflict: boolean;
};

export class DraftSaveService {
  private status: DraftSaveStatus = 'saved';
  private revisions: Record<DraftSaveChannel, number>;
  private listeners = new Set<(status: DraftSaveStatus) => void>();
  private stateListeners = new Set<() => void>();
  private lastStateTuple = '';
  private queue: Promise<void> = Promise.resolve();
  private inFlight = 0;
  private retained = new Map<string, RetainedTask>();
  private localEdits = new Map<string, { channel: DraftSaveChannel; invalid: boolean; seq: number }>();
  private localEditSeq = 0;
  private conflictChannels = new Set<DraftSaveChannel>();
  private conflictRevisions = new Map<DraftSaveChannel, number>();
  private lastError: unknown;
  private sequence = 0;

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

  /** Number of edits/tasks whose server confirmation is still outstanding. */
  getUnresolvedCount(): number {
    return this.retained.size + this.localEdits.size;
  }

  /** True when any locally-registered edit is currently invalid (unsent). */
  hasInvalidLocalEdit(): boolean {
    for (const entry of this.localEdits.values()) if (entry.invalid) return true;
    return false;
  }

  isChannelConflicted(channel: DraftSaveChannel): boolean {
    return this.conflictChannels.has(channel);
  }

  /** True while any local change has not been confirmed by the server. */
  isDirty(): boolean {
    return this.status !== 'saved';
  }

  subscribe(listener: (status: DraftSaveStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private recompute() {
    let next: DraftSaveStatus = 'saved';
    if (this.conflictChannels.size > 0 || [...this.retained.values()].some((entry) => entry.conflict)) {
      next = 'conflict';
    } else if (this.retained.size > 0) {
      next = 'error';
    } else if (this.inFlight > 0) {
      next = 'saving';
    } else if (this.localEdits.size > 0) {
      next = 'unsaved';
    }
    if (this.status !== next) {
      this.status = next;
      for (const listener of this.listeners) listener(next);
    }
    // CORE-B2 (contract SS2.3 item 3): the designer status presentation
    // also distinguishes an invalid (unsent) local edit and the count of
    // unresolved edits; those change without a status transition, so UI
    // subscribers are notified on the derived tuple, not only on status.
    const tuple = this.status + '|' + (this.hasInvalidLocalEdit() ? '1' : '0') + '|' + this.getUnresolvedCount();
    if (tuple !== this.lastStateTuple) {
      this.lastStateTuple = tuple;
      for (const listener of this.stateListeners) listener();
    }
  }

  /** Subscribe to any derived UI state change (status, invalid, unresolved). */
  subscribeState(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  /** Register a local edit the moment it happens (before any autosave). */
  registerLocalEdit(channel: DraftSaveChannel, key: string, invalid = false) {
    this.localEdits.set(key, { channel, invalid, seq: ++this.localEditSeq });
    this.recompute();
  }

  /** Replace a previously registered local edit key (input changed again). */
  replaceLocalEdit(channel: DraftSaveChannel, oldKey: string | undefined, newKey: string, invalid = false) {
    if (oldKey && oldKey !== newKey) this.localEdits.delete(oldKey);
    this.localEdits.set(newKey, { channel, invalid, seq: ++this.localEditSeq });
    this.recompute();
  }

  /** Drop a local edit without saving it (e.g. inline edit cancelled). */
  discardLocalEdit(key: string) {
    this.localEdits.delete(key);
    this.recompute();
  }

  adoptRevisions(next: Partial<Record<DraftSaveChannel, number>>) {
    const channels = (Object.keys(next) as DraftSaveChannel[])
      .filter((channel) => typeof next[channel] === 'number');
    for (const channel of channels) {
      this.revisions[channel] = next[channel]!;
      this.conflictChannels.delete(channel);
      this.conflictRevisions.delete(channel);
      for (const [key, entry] of [...this.retained]) {
        if (entry.channel === channel) this.retained.delete(key);
      }
      for (const [key, entry] of [...this.localEdits]) {
        if (entry.channel === channel) this.localEdits.delete(key);
      }
    }
    if (channels.length) this.lastError = undefined;
    this.recompute();
  }

  /**
   * Advance the known revision after one of THIS session's own writes
   * whose response the caller just re-read (e.g. refreshDraft after a
   * field add/delete). Only the counter moves, and only forward:
   * retained tasks, local edits and conflict state are untouched
   * (adoptRevisions is for external reloads and drops them). Without
   * this, a pending local edit blocks the designer's adopt-on-reload
   * effect, the counter lags every untracked write, and the next
   * tracked save goes out with a stale base and 409s -- pausing the
   * whole channel behind a conflict the user never caused (CORE-B5
   * total-gate finding: check required, add fields, rename one, and
   * both panel edits strand). */
  noteExternalRevision(next: Partial<Record<DraftSaveChannel, number>>) {
    let moved = false;
    for (const channel of Object.keys(next) as DraftSaveChannel[]) {
      const value = next[channel];
      if (typeof value === "number" && value > this.revisions[channel]) {
        this.revisions[channel] = value;
        moved = true;
      }
    }
    if (moved) this.recompute();
  }

  save(channel: DraftSaveChannel, task: DraftSaveTask, options: {
    editKey?: string;
    /** Bind the write to this exact base revision instead of the current one. */
    forceBaseRevision?: number;
    /** Explicit conflict overwrite: run even while the channel is paused. */
    bypassConflictPause?: boolean;
  } = {}): Promise<void> {
    const retainedKey = options.editKey ?? `task-${++this.sequence}`;
    // A-M02 race guard: remember WHICH registration of the edit key this
    // save is confirming. If the user keeps typing under the same key
    // while the save is in flight, the registration is re-issued with a
    // newer sequence and must survive this save's success callback --
    // the newer input is still unconfirmed and must keep status dirty.
    const editSeq = options.editKey ? this.localEdits.get(options.editKey)?.seq : undefined;
    const run = async () => {
      if (this.conflictChannels.has(channel) && !options.bypassConflictPause) {
        // Conflict pause: retain the task unsent instead of writing over
        // the unresolved conflict or silently dropping the edit.
        this.retained.set(retainedKey, { key: retainedKey, channel, task, editKey: options.editKey, conflict: true });
        this.recompute();
        throw new Error('Draft save paused: unresolved conflict on this channel');
      }
      this.inFlight += 1;
      this.recompute();
      try {
        const base = options.forceBaseRevision ?? this.revisions[channel];
        const result = await task(base);
        this.revisions[channel] = result.revision;
        if (options.editKey) {
          const current = this.localEdits.get(options.editKey);
          if (current && current.seq === editSeq) this.localEdits.delete(options.editKey);
        }
        this.retained.delete(retainedKey);
        if (options.bypassConflictPause) {
          this.conflictChannels.delete(channel);
          this.conflictRevisions.delete(channel);
        }
        if (this.retained.size === 0) this.lastError = undefined;
      } catch (error) {
        const conflict = isConflict(error);
        this.retained.set(retainedKey, { key: retainedKey, channel, task, editKey: options.editKey, conflict });
        this.lastError = error;
        if (conflict) {
          this.conflictChannels.add(channel);
          const revision = conflictRevisionOf(error);
          if (revision !== undefined) this.conflictRevisions.set(channel, revision);
        }
        throw error;
      } finally {
        this.inFlight -= 1;
        this.recompute();
      }
    };
    const result = this.queue.then(run, run);
    // Keep the queue alive even when a task fails; failures are retained.
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** Run a designer write that lives OUTSIDE the revision-tracked channels
   * (field add/delete: POST/DELETE carry no base revision) on the same
   * serial queue as the tracked saves. A base-revision PATCH must never
   * overlap such a write: the untracked write advances the server draft
   * revision mid-flight, the PATCH then fails 409 DRAFT_CONFLICT, and the
   * conflict pause strands every later save behind it (the publish/switch
   * barrier can never settle). Queueing both on one chain removes the
   * overlap without weakening any revision check. */
  async runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task, task);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  /** Pure barrier: resolves when the queue drains. Sends nothing, mutates nothing. */
  async waitForSaves(): Promise<void> {
    let current: Promise<void>;
    do {
      current = this.queue;
      await current;
    } while (current !== this.queue);
  }

  /** Re-run every retained non-conflict task, each with the current revision. */
  async retry(): Promise<void> {
    const pending = [...this.retained.values()].filter((entry) => !entry.conflict);
    for (const entry of pending) {
      this.retained.delete(entry.key);
      await this.save(entry.channel, entry.task, { editKey: entry.editKey });
    }
    this.recompute();
  }

  /**
   * Conflict resolution (explicit user overwrite): re-run the retained
   * conflicted task(s) as conditional writes bound to the newest server
   * revision known for the channel — the revision from the 409 body, or
   * `latestRevision` when the caller just re-read it. If a third window
   * wrote in the meantime, the server rejects again and the conflict (and
   * the retained content) stays in place.
   */
  async forceRetry(latestRevision?: number): Promise<void> {
    const pending = [...this.retained.values()]
      .filter((entry) => entry.conflict || this.conflictChannels.has(entry.channel));
    for (const entry of pending) {
      this.retained.delete(entry.key);
      const bound = latestRevision ?? this.conflictRevisions.get(entry.channel) ?? this.revisions[entry.channel];
      await this.save(entry.channel, entry.task, {
        editKey: entry.editKey,
        forceBaseRevision: bound,
        bypassConflictPause: true,
      });
    }
    this.recompute();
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

/** CORE-B2: React binding for the full derived save presentation --
 * status plus whether an invalid local edit is being held unsent and
 * how many edits are still unresolved. */
export function useDraftSaveUiState(service: DraftSaveService): {
  status: DraftSaveStatus; invalid: boolean; unresolved: number;
} {
  const read = () => ({
    status: service.getStatus(),
    invalid: service.hasInvalidLocalEdit(),
    unresolved: service.getUnresolvedCount(),
  });
  const [state, setState] = useState(read);
  useEffect(() => service.subscribeState(() => setState(read())), [service]); // eslint-disable-line react-hooks/exhaustive-deps
  return state;
}
