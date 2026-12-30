import { useEffect, useMemo, useRef, useState } from 'react';
import {
  DndContext, DragOverlay, KeyboardSensor, PointerSensor, useSensor, useSensors,
} from '@dnd-kit/core';
import type { FormLayout, ViewConfiguration } from '@suzubase/shared-types';
import { api, ApiError, appPath, formatMemberTimestamp, json, message, type App, type Field, type Session } from './api';
import { insertCanvasField, type CanvasSource, type CanvasTarget } from './canvas-layout';
import {
  buildDuplicatePayload, buildNewFieldPayload, generateOptionValue, generateUniqueCode, generateUniqueName,
  type ComponentDefinition,
} from './component-catalog';
import { ComponentPanel } from './component-panel';
import { canvasCollision, FormCanvas, type FormCanvasHandle } from './form-canvas';
import { completeLayout } from './form-layout';
import { LanguageSwitcher, useLanguage } from './i18n';
import { PropertyPanel } from './property-panel';
import { FormVariantsPanel } from './form-variants-panel';
import { PublishImpactPanel, removeColleaguePresetFromDraft, type ImpactUnknown, type PublishImpactData } from './publish-impact';
import { PublishProblemsReport, type PublishProblem } from './publish-problems';
import { TestrunView } from './testrun';
import { createDraftSaveService, useDraftSaveUiState, type DraftSaveService } from './draft-save';

/** CORE-B2 (contract SS2.3 items 1+3): server-computed draft state from
 * GET /draft -- which parts of the open draft are not yet effective and
 * the last draft edit / last publish as recorded server facts. */
export type DraftStateInfo = {
  permissionChanged: boolean;
  formChanged: boolean;
  publishedVersion: number;
  lastDraftEdit: { by: string; byName: string | null; at: string } | null;
  lastPublish: { by: string; byName: string | null; at: string } | null;
};
import './form-designer.css';

type DragPayload = CanvasSource | { kind: 'palette'; item: ComponentDefinition };

/** CORE-B1 (contract 4.7): what a successful publish produced and who
 * can actually use the app now; persisted per app in sessionStorage so a
 * reload restores the receipt for the confirmed published version. */
type PublishReceipt = {
  appId: string; appName: string; version: number; recordsTotal: number;
  viewEveryone: boolean; createEveryone: boolean;
  spaceRestricted: boolean; spaceName: string | null;
};

export function FormDesigner({
  app,
  session,
  definitions,
  layout,
  views,
  hasUnpublished,
  narrow,
  refreshDraft,
  draftRevision,
  draftLayoutRevision,
  reload,
  onClose,
  onAddRecord,
  onOpenPermissions,
  draftState,
}: {
  app: App;
  session: Session;
  definitions: Field[];
  layout: FormLayout;
  views: ViewConfiguration;
  hasUnpublished: boolean;
  narrow: boolean;
  refreshDraft: () => Promise<{ revision: number; layoutRevision: number } | void>;
  draftRevision: number;
  draftLayoutRevision: number;
  reload: () => Promise<void>;
  onClose: () => void;
  onAddRecord?: () => void;
  onOpenPermissions?: () => void;
  draftState?: DraftStateInfo;
}) {
  const { token } = session;
  const { t, language } = useLanguage();
  const path = appPath(app.id);
  const canvasRef = useRef<FormCanvasHandle>(null);

  const [selectedFieldId, setSelectedFieldId] = useState<string>();
  const [justAddedFieldId, setJustAddedFieldId] = useState<string>();
  const [autoEditFieldId, setAutoEditFieldId] = useState<string>();
  const [lastQuickAdd, setLastQuickAdd] = useState<{ fieldId: string; name: string }>();
  const [pendingAdd, setPendingAdd] = useState<{ item: ComponentDefinition; target: CanvasTarget }>();
  const [dragging, setDragging] = useState<DragPayload>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [appName, setAppName] = useState<string>();
  const [error, setError] = useState('');
  const [publishProblems, setPublishProblems] = useState<{ reason?: string; message?: string }[]>();
  // A3: the rest of the structured publish report (A1 warnings,
  // skipped dependencies, recycle-bin count) shares one component.
  const [publishReport, setPublishReport] = useState<{ warnings?: PublishProblem[]; skippedDependencies?: string[]; softDeletedRecords?: number }>();
  const [migrationRequired, setMigrationRequired] = useState(false);
  const [migration, setMigration] = useState('');
  const [workflowFallback, setWorkflowFallback] = useState(false);
  const [impact, setImpact] = useState<PublishImpactData>();
  // P2-01: the exact items a 409 named as still unacknowledged.
  const [unacknowledged, setUnacknowledged] = useState<ImpactUnknown[]>([]);
  const [shareColleagues, setShareColleagues] = useState(false);
  const [publishedWho, setPublishedWho] = useState('');
  const receiptKey = `sb.publishReceipt.${app.id}`;
  const [receipt, setReceipt] = useState<PublishReceipt>();
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(receiptKey);
      if (!raw) return;
      const stored = JSON.parse(raw) as PublishReceipt;
      if (stored.appId === app.id && stored.version === app.schemaVersion && !hasUnpublished) setReceipt(stored);
    } catch { /* storage unavailable */ }
  }, []);
  useEffect(() => {
    if (hasUnpublished && receipt) {
      setReceipt(undefined);
      try { sessionStorage.removeItem(receiptKey); } catch { /* storage unavailable */ }
    }
  }, [hasUnpublished, receipt, receiptKey]);
  const [deleteWarning, setDeleteWarning] = useState<{ fieldId: string; names: string[]; recordCount: number }>();
  const [testrunOpen, setTestrunOpen] = useState(false);
  const [variantsOpen, setVariantsOpen] = useState(false);
  const [editorEpoch, setEditorEpoch] = useState(0);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }), useSensor(KeyboardSensor));
  const selectedField = definitions.find((field) => field.fieldId === selectedFieldId);

  // TRACK-S: one shared autosave channel for field edits AND layout saves.
  const saveService: DraftSaveService = useMemo(() => createDraftSaveService({ fields: draftRevision, layout: draftLayoutRevision }), [app.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const saveUi = useDraftSaveUiState(saveService);
  const saveStatus = saveUi.status;

  // CORE-B5 (total-gate finding): every refreshDraft in this component
  // follows one of this session's own writes, and its return carries
  // the server's new draft revisions. Feed them into the save service
  // even while a panel edit is unconfirmed -- the adopt-on-reload
  // effect below is gated on !isDirty() and would otherwise leave the
  // tracked base behind every add, so the next panel save 409s and
  // strands the fields channel (see DraftSaveService.noteExternalRevision).
  const refreshDraftTracked = async () => {
    const next = await refreshDraft();
    if (next) saveService.noteExternalRevision({ fields: next.revision, layout: next.layoutRevision });
    return next;
  };

  // Adopt the server revision after external draft reloads (add/delete field,
  // publish, conflict load-latest) — never while local work is unconfirmed.
  useEffect(() => {
    if (!saveService.isDirty()) saveService.adoptRevisions({ fields: draftRevision, layout: draftLayoutRevision });
  }, [draftRevision, draftLayoutRevision, saveService]);

  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => {
      if (saveService.isDirty()) event.preventDefault();
    };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, [saveService]);

  /** R2-A (A-M01): pure queue barrier — waits for outstanding saves only.
   * It enqueues nothing and mutates no save state, so a retained failure
   * can never be cleared by waiting. */
  async function waitForSaves() {
    await saveService.waitForSaves();
  }

  /** R2-A (A-M02): unified unsaved-state barrier for publish / field
   * switch / testrun / leave. Local edits register as dirty immediately,
   * but the autosave poller may not have enqueued them yet — so wait for
   * the queue AND give the poller a bounded grace period to flush local
   * edits. Returns false when unconfirmed work remains (failure, conflict
   * or invalid input), true when everything is server-confirmed. */
  async function settleSaves(timeoutMs = 12000): Promise<boolean> {
    const start = Date.now();
    for (;;) {
      await waitForSaves();
      if (!saveService.isDirty()) return true;
      const status = saveService.getStatus();
      if (status === 'error' || status === 'conflict' || saveService.hasInvalidLocalEdit()) return false;
      if (Date.now() - start > timeoutMs) return false;
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  }

  async function loadLatest() {
    const next = await refreshDraftTracked();
    if (next) saveService.adoptRevisions({ fields: next.revision, layout: next.layoutRevision });
    // R2-A (A-M03): adopting the latest state must also resynchronize the
    // visible editor content; retained tasks were dropped by
    // adoptRevisions, and the epoch remount makes the property panel
    // re-baseline from the freshly loaded draft instead of resending
    // stale local input.
    setEditorEpoch((epoch) => epoch + 1);
  }

  async function overwriteConflict() {
    if (!window.confirm(t('draftOverwriteConfirm'))) return;
    // R2-A (A-M03): forceRetry binds the overwrite to the newest server
    // revision from the 409 body — a third window's newer write is NOT
    // blindly overwritten; the conflict simply remains if it moved.
    await saveService.forceRetry().catch(() => undefined);
    await refreshDraftTracked();
  }

  async function flushCanvas() {
    await canvasRef.current?.flush().catch(() => {
      throw new Error(t('failed'));
    });
  }

  async function runAction(action: () => Promise<void>) {
    setError('');
    setNotice('');
    setBusy(true);
    try {
      await action();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  /** NB-G01: field create + layout insert as ONE server transaction
   * (POST /draft/composite). The new field's id is generated here so the
   * layout sent in the same request can already place it; if any part
   * fails the server rolls back both, so a created-but-unplaced field (or
   * a layout naming a field that was never created) can no longer remain
   * in the draft. A 409 (code taken) retries the whole request with the
   * next free code and a fresh id. */
  async function createFieldWithLayout(payload: Record<string, unknown>, baseCode: string,
    layoutFor: (fieldId: string) => FormLayout): Promise<Field> {
    const taken = new Set(definitions.map((f) => f.code));
    let candidate = String(payload.code || generateUniqueCode(baseCode, taken));
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const fieldId = crypto.randomUUID();
      try {
        const result = await api<{ field: Field }>(path + '/draft/composite', token, json('POST', {
          addField: { fieldId, field: { ...payload, code: candidate } },
          layout: layoutFor(fieldId),
        }));
        return result.field;
      } catch (err) {
        if (err instanceof ApiError && err.status === 409 && attempt < 9) {
          taken.add(candidate);
          const match = /_(\d+)$/.exec(candidate);
          const nextNum = match ? Number(match[1]) + 1 : 2;
          const stem = match ? candidate.slice(0, match.index) : candidate;
          candidate = generateUniqueCode(`${stem.slice(0, 40)}_${nextNum}`, taken);
          continue;
        }
        throw err;
      }
    }
    throw new Error(t('failed'));
  }

  const isGroupPayload = (payload: Record<string, unknown>) =>
    (payload.layoutElement as { kind?: string } | undefined)?.kind === 'group';

  async function handleAdd(item: ComponentDefinition, target: CanvasTarget) {
    setError('');
    setNotice('');
    if (item.requiresConfiguration) {
      setSelectedFieldId(undefined);
      setPendingAdd({ item, target });
      return;
    }
    setBusy(true);
    try {
      await flushCanvas();
      // R2 merge fix: the composite write below carries no base revision but
      // advances the server draft revisions; it runs on the shared save queue
      // (runExclusive) so it never overlaps an in-flight tracked save. Since
      // NB-G01 the queue is only front-end ordering: field create + layout is
      // one server transaction (createFieldWithLayout), not two writes.
      await saveService.runExclusive(async () => {
      const baseLayout = canvasRef.current?.currentLayout() ?? completeLayout(definitions, layout);
      const payload = buildNewFieldPayload(item, definitions, language);
      const created = await createFieldWithLayout(payload, item.preset ?? item.layoutKind ?? item.type, (fieldId) => {
        const nextGroupIds = new Set([
          ...definitions.filter((f) => f.layoutElement?.kind === 'group').map((f) => f.fieldId),
          ...(isGroupPayload(payload) ? [fieldId] : []),
        ]);
        return insertCanvasField(baseLayout, fieldId, target, nextGroupIds).rows;
      });
      await refreshDraftTracked();
      setPendingAdd(undefined);
      setSelectedFieldId(created.fieldId);
      setJustAddedFieldId(created.fieldId);
      setAutoEditFieldId(created.fieldId);
      });
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  // Quick add (Dot -12 甲): the user writes the field NAME first and presses
  // Enter; the type was visible in the bar (suggested from the name, always
  // overridable) before anything was submitted. No inline rename afterwards —
  // the name is already the one the user typed. The just-added field can be
  // undone from the notice under the topbar.
  async function handleQuickAdd(name: string, item: ComponentDefinition, optionLabels: string[]): Promise<boolean> {
    setError('');
    setNotice('');
    try {
      await flushCanvas();
      return await saveService.runExclusive(async () => {
      const baseLayout = canvasRef.current?.currentLayout() ?? completeLayout(definitions, layout);
      const payload = buildNewFieldPayload(item, definitions, language);
      payload.name = generateUniqueName(name, definitions.map((f) => f.name));
      if (optionLabels.length > 0 && Array.isArray(payload.options)) {
        const usedValues: string[] = [];
        payload.options = optionLabels.map((label) => {
          const value = generateOptionValue(usedValues);
          usedValues.push(value);
          return { value, label };
        });
      }
      const created = await createFieldWithLayout(payload, item.preset ?? item.layoutKind ?? item.type, (fieldId) => {
        const nextGroupIds = new Set([
          ...definitions.filter((f) => f.layoutElement?.kind === 'group').map((f) => f.fieldId),
          ...(isGroupPayload(payload) ? [fieldId] : []),
        ]);
        return insertCanvasField(baseLayout, fieldId, { kind: 'gap' }, nextGroupIds).rows;
      });
      await refreshDraftTracked();
      setSelectedFieldId(created.fieldId);
      setJustAddedFieldId(created.fieldId);
      // '' (not undefined): FormCanvas falls back to justAddedFieldId when the
      // prop is undefined, which would wrongly reopen inline rename here.
      setAutoEditFieldId('');
      setLastQuickAdd({ fieldId: created.fieldId, name: created.name });
      return true;
      });
    } catch (err) {
      setError(message(err));
      return false;
    }
  }

  async function undoQuickAdd() {
    if (!lastQuickAdd) return;
    const target = lastQuickAdd;
    setLastQuickAdd(undefined);
    await runAction(async () => { await performDeleteField(target.fieldId); });
  }

  async function handleCompletePending(payload: Record<string, unknown>) {
    if (!pendingAdd) return;
    setError('');
    setNotice('');
    setBusy(true);
    try {
      await flushCanvas();
      await saveService.runExclusive(async () => {
      const baseLayout = canvasRef.current?.currentLayout() ?? completeLayout(definitions, layout);
      const groupIds = new Set(definitions.filter((f) => f.layoutElement?.kind === 'group').map((f) => f.fieldId));
      const created = await createFieldWithLayout(payload, pendingAdd.item.type,
        (fieldId) => insertCanvasField(baseLayout, fieldId, pendingAdd.target, groupIds).rows);
      await refreshDraftTracked();
      setPendingAdd(undefined);
      setSelectedFieldId(created.fieldId);
      setJustAddedFieldId(created.fieldId);
      setAutoEditFieldId(created.fieldId);
      });
    } finally {
      setBusy(false);
    }
  }

  /** CORE-B3 (S5): duplicate a field right after itself. The clone is an
   * ordinary composite create -- same transaction, same server guards as
   * a fresh field; only the payload is derived from the source field. */
  async function handleDuplicateField(source: Field) {
    setError('');
    setNotice('');
    setBusy(true);
    try {
      await flushCanvas();
      await saveService.runExclusive(async () => {
        const baseLayout = canvasRef.current?.currentLayout() ?? completeLayout(definitions, layout);
        const payload = buildDuplicatePayload(source, definitions, t('fieldCopySuffix'));
        const groupIds = new Set(definitions.filter((f) => f.layoutElement?.kind === 'group').map((f) => f.fieldId));
        const row = baseLayout.find((entry) => entry.cells.some((cell) => cell.fieldId === source.fieldId));
        const target: CanvasTarget = row
          ? { kind: 'edge', row: row.id, field: source.fieldId, side: 'after' }
          : { kind: 'gap' };
        const created = await createFieldWithLayout(payload, source.code, (fieldId) =>
          insertCanvasField(baseLayout, fieldId, target, groupIds).rows);
        await refreshDraftTracked();
        setSelectedFieldId(created.fieldId);
        setJustAddedFieldId(created.fieldId);
        setAutoEditFieldId(created.fieldId);
      });
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  /** NB-G01: the default list view change that makes `fieldId` visible or
   * hidden, as the listView part of a composite save. Nothing is written
   * here -- the server applies it in the same transaction as the field
   * PATCH. Without a default view one is created and made the default. */
  function listViewPart(fieldId: string, visible: boolean) {
    const defaultView = views.views.find((view) => view.id === views.defaultId);
    const currentLayout = canvasRef.current?.currentLayout() ?? completeLayout(definitions, layout);
    const orderedIds = currentLayout.flatMap((row) => row.cells.map((cell) => cell.fieldId));
    const defaultColumns = definitions
      .filter((f) => f.type !== 'layout' && f.type !== 'related')
      .sort((a, b) => {
        const ai = orderedIds.indexOf(a.fieldId);
        const bi = orderedIds.indexOf(b.fieldId);
        return (ai < 0 ? 9999 : ai) - (bi < 0 ? 9999 : bi);
      })
      .map((f) => ({ fieldId: f.fieldId, width: 160 }));

    const baseColumns = defaultView && defaultView.columns.length > 0 ? defaultView.columns : defaultColumns;
    const nextColumns = visible
      ? (baseColumns.some((col) => col.fieldId === fieldId) ? baseColumns : [...baseColumns, { fieldId, width: 160 }])
      : baseColumns.filter((col) => col.fieldId !== fieldId);

    if (defaultView) {
      return {
        viewId: defaultView.id,
        value: {
          name: defaultView.name,
          columns: nextColumns,
          sort: defaultView.sort,
          conditions: defaultView.conditions,
          aggregateFields: defaultView.aggregateFields,
          workflowState: defaultView.workflowState,
          assignedToMe: defaultView.assignedToMe,
          pastDateFieldId: defaultView.pastDateFieldId,
          type: defaultView.type,
          calendar: defaultView.calendar,
          freezeFirstColumn: defaultView.freezeFirstColumn,
        },
      };
    }
    return { value: { name: t('showInListDefaultName'), columns: nextColumns, conditions: [] }, makeDefault: true };
  }

  async function handleSaveField(fieldId: string, patch: Record<string, unknown>, listVisible?: boolean, editKey?: string) {
    setError('');
    setNotice('');
    // R2 TRACK-B (B-M01): any edit after the impact panel opened makes the
    // shown statement stale — the panel closes and publish must recompute.
    if (impact) setImpact(undefined);
    await flushCanvas().catch(() => undefined);
    // Autosave via the shared channel: the write carries the base revision and
    // the status only becomes 'saved' after the server confirms (see draft-save.ts).
    const revisionHeaders = (baseRevision: number | undefined): Record<string, string> =>
      baseRevision !== undefined ? { 'x-draft-base-revision': String(baseRevision) } : {};
    if (listVisible === undefined) {
      await saveService.save('fields', async (baseRevision) => {
        return api<{ revision: number }>(path + '/draft/fields/' + fieldId, token, {
          ...json('PATCH', patch),
          headers: revisionHeaders(baseRevision),
        });
      }, { editKey });
    } else {
      // NB-G01: field PATCH + list visibility are ONE composite request and
      // ONE server transaction. Either both land or neither does, so a
      // retry re-sends the whole composite (nothing was half-applied) with
      // the then-current base revision.
      await saveService.save('fields', async (baseRevision) => {
        const result = await api<{ revision: number }>(path + '/draft/composite', token, {
          ...json('POST', { editField: { fieldId, patch }, listView: listViewPart(fieldId, listVisible) }),
          headers: revisionHeaders(baseRevision),
        });
        return { revision: result.revision };
      }, { editKey });
    }
    await refreshDraftTracked();
  }

  async function performDeleteField(fieldId: string) {
    await flushCanvas();
    await saveService.runExclusive(async () => {
      await api(path + '/draft/fields/' + fieldId, token, json('DELETE'));
      if (selectedFieldId === fieldId) setSelectedFieldId(undefined);
      setDeleteWarning(undefined);
      await refreshDraftTracked();
    });
  }

  // Track C: deleting a field names its dependencies at the moment the
  // deletion is initiated — not later at publish time. A field with no
  // dependencies and no values is deleted without any extra warning.
  async function handleDeleteField(fieldId: string) {
    await runAction(async () => {
      await flushCanvas();
      const deps = await api<{ affected: { kind: string; name: string }[]; recordCount: number; hasDependencies: boolean }>(
        path + '/draft/dependencies', token, json('POST', { fieldId }));
      if (deps.hasDependencies) {
        setDeleteWarning({ fieldId, names: deps.affected.map(({ name }) => name), recordCount: deps.recordCount });
        return;
      }
      await performDeleteField(fieldId);
    });
  }

  async function doPublish(current: PublishImpactData, acknowledged: string[]) {
    try {
      const publishResult = await api<{ publishedSchemaVersion?: number; warnings?: PublishProblem[]; softDeletedRecords?: number }>(path + '/publish', token, json('POST', {
        expectedBaseVersion: current.baseVersion,
        ...(current.impactDigest ? { expectedImpactDigest: current.impactDigest } : {}),
        acknowledgeLowRiskUnknowns: acknowledged,
        shareWithColleagues: shareColleagues,
        ...(migration || workflowFallback ? {
          migration: {
            incompatible: migration || 'reject',
            ...(workflowFallback && { workflowAssignees: 'administrator-pool' }),
          },
        } : {}),
      }));
      setWorkflowFallback(false);
      setMigration('');
      // A1/A3: a successful publish can still carry missing-required
      // warnings -- they stay on screen in the confirmation, not buried.
      setPublishReport({ warnings: publishResult?.warnings, softDeletedRecords: publishResult?.softDeletedRecords });
      setImpact(undefined);
      setUnacknowledged([]);
      await refreshDraftTracked();
      await reload();
      // Answer the sharing question at the moment of completion: who can
      // use this app now, read back from the published ACL.
      let everyoneView = false;
      let everyoneCreate = false;
      try {
        const acl = await api<{ app: { action: string; subject: { kind: string; id?: string } }[] }>(path + '/draft/acl', token);
        const viewers = acl.app.filter(({ action }) => action === 'view');
        everyoneView = viewers.some(({ subject }) => subject.kind === 'everyone');
        everyoneCreate = acl.app.some(({ action, subject }) => action === 'create' && subject.kind === 'everyone');
        setShareColleagues(everyoneView && everyoneCreate);
        // R2-A (A-M05): never derive a headcount from the number of view
        // RULES. 'everyone' means every tenant member; a count is shown
        // only when every view rule names an individual user (distinct
        // user subjects); anything else is reported as unconfirmable.
        if (everyoneView) setPublishedWho(t('tcWhoEveryone'));
        else if (viewers.length === 0) setPublishedWho(t('tcWhoSelf'));
        else if (viewers.every(({ subject }) => subject.kind === 'user')) {
          setPublishedWho(t('tcWhoSome', { count: new Set(viewers.map(({ subject }) => subject.id)).size }));
        } else setPublishedWho(t('tcWhoUnknown'));
      } catch { setPublishedWho(t('tcWhoUnknown')); }
      // CORE-B1 (contract 4.7): the receipt binds the publish result to
      // the audience it actually produced (server-computed in the impact
      // statement; the ACL readback above is the fallback).
      const receiptData: PublishReceipt = {
        appId: app.id, appName: app.name,
        version: publishResult?.publishedSchemaVersion ?? app.schemaVersion,
        recordsTotal: current.affected.recordsTotal,
        viewEveryone: current.audience?.viewEveryone ?? everyoneView,
        createEveryone: current.audience?.createEveryone ?? everyoneCreate,
        spaceRestricted: current.audience?.spaceRestricted ?? false,
        spaceName: current.audience?.spaceName ?? null,
      };
      setReceipt(receiptData);
      try { sessionStorage.setItem(receiptKey, JSON.stringify(receiptData)); } catch { /* storage unavailable */ }
      setNotice(t('publishedNotice') + ' \u8a66\u3057\u7528\u306e\u8a18\u9332\u306f\u516c\u958b\u3057\u3066\u3082\u6b63\u5f0f\u30c7\u30fc\u30bf\u306b\u306f\u306a\u308a\u307e\u305b\u3093');
      await api(path + '/testrun/session', token, json('DELETE')).catch(() => undefined);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.body as { problems?: { reason?: string; message?: string }[]; migrationRequired?: boolean;
          warnings?: PublishProblem[]; skippedDependencies?: string[]; softDeletedRecords?: number;
          staleImpact?: boolean; impact?: PublishImpactData; blockingUnknowns?: unknown[]; unacknowledgedUnknowns?: ImpactUnknown[] };
        if (body.impact && (body.staleImpact || body.blockingUnknowns || body.unacknowledgedUnknowns)) {
          setImpact(body.impact);
          setUnacknowledged(body.staleImpact ? [] : body.unacknowledgedUnknowns ?? []);
          setError(body.staleImpact ? t('tcImpactStale') : t('publishConflictNotice'));
          await refreshDraftTracked();
          return;
        }
        setPublishProblems(body.problems);
        setPublishReport({ warnings: body.warnings, skippedDependencies: body.skippedDependencies, softDeletedRecords: body.softDeletedRecords });
        setMigrationRequired(!!body.migrationRequired);
        await refreshDraftTracked();
        setError(t('publishConflictNotice'));
        return;
      }
      throw err;
    }
  }

  // Track C (A3): clicking publish first shows the impact statement; a
  // change with no impact and nothing unverified publishes in one confirm.
  async function handlePublish() {
    setPublishProblems(undefined);
    setUnacknowledged([]);
    setMigrationRequired(false);
    await runAction(async () => {
      await flushCanvas();
      if (!await settleSaves()) throw new Error(t('failed'));
      const current = await api<PublishImpactData>(path + '/publish/impact', token, json('POST', { shareWithColleagues: shareColleagues }));
      // CORE-B1 note: the share checkbox is deliberately NOT re-synced
      // from the projected audience here -- doPublish must send the same
      // shareWithColleagues value this impact was computed with, or the
      // server-side digest check fails as stale. The panel audience
      // section already states the projected audience truthfully; the
      // checkbox only changes through handleShareChange, which
      // recomputes the impact with the new value.
      if (current.noImpact && !current.permissionChanged) {
        await doPublish(current, []);
        return;
      }
      // CORE-B6 (F2): the panel's audience section states the projected
      // audience truthfully (batch 1 puts the colleague preset on the
      // draft, so a new app publishes to everyone), but the share
      // checkbox always started unchecked -- the two contradicted each
      // other and both Duet gate groups felt they had to tick it by
      // hand. When the panel is shown, the checkbox DEFAULT is the
      // projected audience: if this publish will share with everyone,
      // the box starts ticked. The impact is recomputed with the ticked
      // value so doPublish still sends exactly the value the displayed
      // impact was computed with (digest check). Unticking stays an
      // explicit user act (handleShareChange removes the preset).
      if (!shareColleagues && current.audience?.viewEveryone && current.audience?.createEveryone) {
        const shared = await api<PublishImpactData>(path + '/publish/impact', token, json('POST', { shareWithColleagues: true }));
        setShareColleagues(true);
        setImpact(shared);
        return;
      }
      setImpact(current);
    });
  }

  // R2 TRACK-B (B-M01): toggling the sharing option changes what will be
  // published, so the impact statement (and its digest) is recomputed with
  // the sharing grant included before the user can confirm.
  async function handleShareChange(value: boolean) {
    // CORE-B1: the colleague preset now usually sits ON the draft already
    // (creation default), so unchecking must remove it from the draft --
    // the publish flag alone cannot unpublish rules the draft carries.
    // The checkbox stays the user's explicit intent: it is never
    // re-synced from the projected audience, because doPublish must send
    // exactly the value this impact was recomputed with (digest check).
    // The projected audience itself is stated by the panel's audience
    // section, not by the checkbox position.
    if (!value) {
      await runAction(async () => {
        if (await removeColleaguePresetFromDraft(path, token)) await refreshDraftTracked();
      });
    }
    setShareColleagues(value);
    if (!impact) return;
    await runAction(async () => {
      const current = await api<PublishImpactData>(path + '/publish/impact', token, json('POST', { shareWithColleagues: value }));
      setImpact(current);
    });
  }

  if (testrunOpen) return <TestrunView app={app} session={session} definitions={definitions} layout={layout} onClose={() => setTestrunOpen(false)} />;

  return <section className="form-designer stack" lang={language} aria-label={t('designerTitle')}>
    <header className="designer-topbar inline spread">
      <div className="inline">
        <h2>{t('designerTitle')}</h2>
        {appName === undefined
          ? <button type="button" aria-label={t('renameApp')} onClick={() => setAppName(app.name)}>{app.name}</button>
          : <form className="inline" onSubmit={(event) => {
            event.preventDefault();
            const name = appName.trim();
            if (!name) return;
            void runAction(async () => {
              if (name !== app.name) {
                await api(path + '/settings', token, json('PATCH', { name }));
                await reload();
              }
              setAppName(undefined);
            });
          }}>
            <input aria-label={t('appNameLabel')} value={appName} required maxLength={120} autoFocus
              disabled={busy} onChange={(event) => setAppName(event.target.value)} />
            <button type="submit" disabled={busy || !appName.trim()}>{t('renameAppSave')}</button>
            <button type="button" disabled={busy} onClick={() => setAppName(undefined)}>{t('entryCancel')}</button>
          </form>}
        <span className="designer-state-pill" data-testid="designer-state-pill"
          data-form-changed={draftState?.formChanged ? 'true' : undefined}
          data-permission-changed={draftState?.permissionChanged ? 'true' : undefined}>
          {!hasUnpublished ? t('allPublishedNotice')
            : draftState?.permissionChanged && draftState?.formChanged ? t('coreB2FormAndPermissionUnpublished')
            : draftState?.permissionChanged ? t('coreB2PermissionUnpublished')
            : t('unpublishedNotice')}
        </span>
        <span className="draft-save-status" data-testid="draft-save-status" data-status={saveStatus}
          data-unresolved={saveUi.unresolved} data-invalid={saveUi.invalid ? 'true' : undefined} role="status">
          {saveStatus === 'saving' ? t('saving')
            : saveStatus === 'saved' ? t('saved')
            : saveStatus === 'unsaved' && saveUi.invalid ? t('coreB2InvalidUnsent')
            : saveStatus === 'unsaved' ? t('unsaved')
            : saveStatus === 'error' ? t('failed')
            : t('draftConflictNotice')}
        </span>
        {saveStatus === 'error' && <button type="button" data-testid="draft-save-retry" aria-label={t('draftSaveRetryLabel')} onClick={() => {
          void saveService.retry().then(() => refreshDraftTracked()).catch(() => undefined);
        }}>{t('retry')}</button>}
      </div>
      <div className="inline">
        <LanguageSwitcher />
        {!narrow && !hasUnpublished && app.schemaVersion > 1 && <button type="button" disabled={busy} onClick={() => void runAction(async () => {
          // M-04 R2-B: the rollback endpoint requires the confirmation to
          // be bound to the resolved current/target pair; read the
          // preflight first and post its versions back (a body-less POST
          // is refused as a stale confirmation).
          const preflight = await api<{ currentVersion: number; targetVersion: number }>(
            path + '/rollback-display/preflight', token);
          await api(path + '/rollback-display', token, json('POST', {
            expectedCurrentVersion: preflight.currentVersion,
            expectedTargetVersion: preflight.targetVersion,
          }));
          await reload();
          await refreshDraftTracked();
          setNotice(t('restoredPreviousLayout'));
        })}>{t('restorePreviousLayout')}</button>}
        {hasUnpublished && <button type="button" className="primary" disabled={busy} onClick={() => void handlePublish()}>
          {t('publishApp')}
        </button>}
        <button type="button" disabled={busy} onClick={() => void (async () => {
          await flushCanvas().catch(() => undefined);
          if (!await settleSaves() && !window.confirm(t('leaveUnsavedConfirm'))) return;
          setTestrunOpen(true);
        })()}>試してみる</button>
        <button type="button" disabled={busy} aria-expanded={variantsOpen}
          onClick={() => setVariantsOpen((open) => !open)}>{t('variantToggle')}</button>
        <button type="button" onClick={() => void (async () => {
          await flushCanvas().catch(() => undefined);
          if (!await settleSaves() && !window.confirm(t('leaveUnsavedConfirm'))) return;
          onClose();
        })()}>
          {t('backToRecords')}
        </button>
      </div>
    </header>

    {hasUnpublished && (migrationRequired || migration || workflowFallback) && <div className="designer-publish-options inline">
      <label>{t('migrationLabel')}
        <select value={migration} onChange={(event) => setMigration(event.target.value)}>
          <option value="">{t('migrationDefault')}</option>
          <option value="reject">{t('migrationCompatible')}</option>
          <option value="clear-optional">{t('migrationClearOptional')}</option>
        </select>
      </label>
      <label className="option">
        <input type="checkbox" checked={workflowFallback} onChange={(event) => setWorkflowFallback(event.target.checked)} />
        {t('workflowFallbackLabel')}
      </label>
    </div>}

    {draftState && (draftState.lastDraftEdit || draftState.lastPublish) && <p className="draft-state-meta" data-testid="draft-state-meta">
      {draftState.lastDraftEdit && <span>{draftState.lastDraftEdit.byName ? t('coreB2LastDraftEdit', {
        by: draftState.lastDraftEdit.byName,
        at: formatMemberTimestamp(draftState.lastDraftEdit.at, session.profile),
      }) : t('coreB2LastDraftEditNoActor', {
        at: formatMemberTimestamp(draftState.lastDraftEdit.at, session.profile),
      })}</span>}
      {draftState.lastDraftEdit && draftState.lastPublish && <span> ／ </span>}
      {draftState.lastPublish && <span>{draftState.lastPublish.byName ? t('coreB2LastPublish', {
        version: draftState.publishedVersion,
        by: draftState.lastPublish.byName,
        at: formatMemberTimestamp(draftState.lastPublish.at, session.profile),
      }) : t('coreB2LastPublishNoActor', {
        version: draftState.publishedVersion,
        at: formatMemberTimestamp(draftState.lastPublish.at, session.profile),
      })}</span>}
    </p>}
    {notice && <p role="status" className="notice">{notice}</p>}
    {lastQuickAdd && <p role="status" className="notice quick-add-notice">
      {t('quickAddedNotice', { name: lastQuickAdd.name })}
      <button type="button" disabled={busy} onClick={() => void undoQuickAdd()}>{t('quickAddUndo')}</button>
      <button type="button" disabled={busy} onClick={() => setLastQuickAdd(undefined)}>{t('quickAddDismiss')}</button>
    </p>}
    {error && <p role="alert" className="error">{error}</p>}
    {saveStatus === 'conflict' && <div className="draft-conflict inline" role="alert" data-testid="draft-conflict">
      <span>{t('draftConflictNotice')}</span>
      <button type="button" data-testid="draft-conflict-load-latest" onClick={() => void loadLatest()}>{t('draftLoadLatest')}</button>
      <button type="button" data-testid="draft-conflict-overwrite" onClick={() => void overwriteConflict()}>{t('draftOverwrite')}</button>
    </div>}
    <PublishProblemsReport problems={publishProblems} warnings={publishReport?.warnings}
      skippedDependencies={publishReport?.skippedDependencies} softDeletedRecords={publishReport?.softDeletedRecords} />
    {impact && <PublishImpactPanel impact={impact} shareColleagues={shareColleagues} onShareChange={(value) => void handleShareChange(value)}
      busy={busy} unacknowledged={unacknowledged}
      onCancel={() => { setImpact(undefined); setUnacknowledged([]); setShareColleagues(false); }}
      onConfirm={(acknowledged) => void runAction(async () => { await doPublish(impact, acknowledged); })} />}
    {publishedWho && <p role="status" className="notice">{t('tcPublishedUsers', { who: publishedWho })}</p>}
    {receipt && <section className="publish-receipt stack" data-testid="publish-receipt" aria-label={t('tcReceiptTitle')}>
      <h3>{t('tcReceiptTitle')}</h3>
      <p><strong>{receipt.appName}</strong>（{t('tcReceiptVersion', { version: receipt.version })}）</p>
      <ul className="plain">
        <li>{t('tcReceiptView', { who: receipt.viewEveryone ? t('tcWhoEveryone') : t('tcReceiptCustom') })}</li>
        <li>{t('tcReceiptCreate', { who: receipt.createEveryone ? t('tcWhoEveryone') : t('tcReceiptCustom') })}</li>
        {receipt.spaceRestricted
          ? <li className="warning">{t('tcAudienceSpaceRestricted', { space: receipt.spaceName ?? '' })}</li>
          : <li>{t('tcReceiptNoGuests')}</li>}
      </ul>
      <div className="inline">
        <button type="button" className="primary" disabled={busy} onClick={() => (onAddRecord ?? onClose)()}>
          {receipt.recordsTotal > 0 ? t('f1AddRecord') : t('tcReceiptAddFirst')}
        </button>
        <button type="button" disabled={busy} onClick={onClose}>{t('tcReceiptOpenList')}</button>
        {onOpenPermissions && <button type="button" disabled={busy} onClick={onOpenPermissions}>{t('tcReceiptChangeAudience')}</button>}
      </div>
    </section>}
    {deleteWarning && <div className="warning" role="alert">
      <p><strong>{t('tcDeleteWarningTitle')}</strong></p>
      {deleteWarning.names.length > 0 && <p>{t('tcDeleteAffected', { names: deleteWarning.names.join(', ') })}</p>}
      {deleteWarning.recordCount > 0 && <p>{t('tcDeleteRecords', { count: deleteWarning.recordCount })}</p>}
      <div className="inline">
        <button type="button" disabled={busy} onClick={() => void runAction(async () => { await performDeleteField(deleteWarning.fieldId); })}>{t('tcDeleteProceed')}</button>
        <button type="button" disabled={busy} onClick={() => setDeleteWarning(undefined)}>{t('entryCancel')}</button>
      </div>
    </div>}

    <DndContext
      sensors={sensors}
      collisionDetection={canvasCollision}
      accessibility={{
        screenReaderInstructions: { draggable: t('layoutHelp') },
        announcements: {
          onDragStart: () => t('dragging'),
          onDragOver: () => t('drop'),
          onDragEnd: () => '',
          onDragCancel: () => '',
        },
      }}
      onDragStart={({ active }) => setDragging(active.data.current?.source as DragPayload | undefined)}
      onDragCancel={() => setDragging(undefined)}
      onDragEnd={({ active, over }) => {
        setDragging(undefined);
        const source = active.data.current?.source as DragPayload | undefined;
        const target = over?.data.current?.target as CanvasTarget | undefined;
        if (!source || !target) return;
        if (source.kind === 'palette') {
          void handleAdd(source.item, target);
        } else {
          canvasRef.current?.move(source, target);
        }
      }}>
      <div className="designer-columns">
        <ComponentPanel busy={busy} onAdd={(item) => void handleAdd(item, { kind: 'gap' })} onQuickAdd={handleQuickAdd} />
        <div className="designer-canvas-pane">
          <FormCanvas
            ref={canvasRef}
            key={app.id + ':' + app.schemaVersion}
            wrapDnd={false}
            externalDragging={dragging?.kind === 'palette' ? undefined : dragging}
            selected={selectedFieldId}
            onSelect={(id) => {
              void (async () => {
                // R2-A (A-M02): switching fields goes through the same
                // unsaved-state barrier as publish/leave: wait for the
                // queue, and if edits are still unconfirmed ask before
                // switching away from them.
                // R2-A (A-M01/A-M02): switching fields never loses work —
                // every edit is retained in the save service (failed tasks
                // and local edits alike) and the panel flushes on unmount,
                // so after a best-effort settle the switch always proceeds.
                // A blocking confirm here would strand the user on a field
                // whose save is failing.
                await settleSaves(1200);
                setPendingAdd(undefined);
                setSelectedFieldId(id);
              })();
            }}
            justAddedFieldId={justAddedFieldId}
            autoEditFieldId={autoEditFieldId}
            onFlashDone={() => setJustAddedFieldId(undefined)}
            pendingPreview={pendingAdd ? { icon: pendingAdd.item.icon, name: pendingAdd.item.name[language] } : undefined}
            fields={definitions}
            onInlinePatch={(fieldId, patch) => handleSaveField(fieldId, patch, undefined, 'inline:' + fieldId)}
            onInlineDraft={(fieldId, draft) => saveService.replaceLocalEdit('fields',
              'inline:' + fieldId, 'inline:' + fieldId, !draft.trim())}
            onInlineDiscard={(fieldId) => saveService.discardLocalEdit('inline:' + fieldId)}
            saved={layout}
            app={app}
            session={session}
            busy={busy}
            save={async (value) => {
              if (impact) setImpact(undefined);
              await saveService.save('layout', async (baseRevision) =>
                api<{ revision: number }>(path + '/draft/layout', token, {
                  ...json('PUT', value),
                  headers: baseRevision !== undefined ? { 'x-draft-base-revision': String(baseRevision) } : {},
                }));
              await refreshDraftTracked();
            }}
          />
        </div>
        <PropertyPanel
          editorEpoch={editorEpoch}
          onLocalEdit={(oldKey, newKey, invalid) => saveService.replaceLocalEdit('fields', oldKey, newKey, invalid)}
          onLocalClean={(key) => saveService.discardLocalEdit(key)}
          app={app}
          token={token}
          fields={definitions}
          layout={layout}
          views={views}
          selectedField={selectedField}
          pendingItem={pendingAdd?.item}
          busy={busy}
          onSaveField={handleSaveField}
          onDeleteField={handleDeleteField}
          onDuplicateField={handleDuplicateField}
          onCompletePending={handleCompletePending}
          onDiscardPending={() => setPendingAdd(undefined)}
        />
      </div>
      <DragOverlay dropAnimation={null}>
        {dragging?.kind === 'palette'
          ? <div className="canvas-card canvas-overlay palette-overlay">
              <span aria-hidden="true">{dragging.item.icon}</span> <strong>{dragging.item.name[language]}</strong>
            </div>
          : dragging ? canvasRef.current?.renderOverlay(dragging) : null}
      </DragOverlay>
    </DndContext>
    {variantsOpen && <FormVariantsPanel app={app} session={session} definitions={definitions}
      layout={layout} refreshDraft={refreshDraftTracked} />}
  </section>;
}
