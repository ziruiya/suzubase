import { useEffect, useMemo, useRef, useState } from 'react';
import {
  DndContext, DragOverlay, KeyboardSensor, PointerSensor, useSensor, useSensors,
} from '@dnd-kit/core';
import type { FormLayout, ViewConfiguration } from '@suzubase/shared-types';
import { api, ApiError, appPath, json, message, type App, type Field, type Session } from './api';
import { insertCanvasField, type CanvasSource, type CanvasTarget } from './canvas-layout';
import { buildNewFieldPayload, generateUniqueCode, type ComponentDefinition } from './component-catalog';
import { ComponentPanel } from './component-panel';
import { canvasCollision, FormCanvas, type FormCanvasHandle } from './form-canvas';
import { completeLayout } from './form-layout';
import { LanguageSwitcher, useLanguage } from './i18n';
import { PropertyPanel } from './property-panel';
import { createDraftSaveService, useDraftSaveStatus, type DraftSaveService } from './draft-save';
import './form-designer.css';

type DragPayload = CanvasSource | { kind: 'palette'; item: ComponentDefinition };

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
}) {
  const { token } = session;
  const { t, language } = useLanguage();
  const path = appPath(app.id);
  const canvasRef = useRef<FormCanvasHandle>(null);

  const [selectedFieldId, setSelectedFieldId] = useState<string>();
  const [justAddedFieldId, setJustAddedFieldId] = useState<string>();
  const [pendingAdd, setPendingAdd] = useState<{ item: ComponentDefinition; target: CanvasTarget }>();
  const [dragging, setDragging] = useState<DragPayload>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [appName, setAppName] = useState<string>();
  const [error, setError] = useState('');
  const [publishProblems, setPublishProblems] = useState<{ reason?: string; message?: string }[]>();
  const [migrationRequired, setMigrationRequired] = useState(false);
  const [migration, setMigration] = useState('');
  const [workflowFallback, setWorkflowFallback] = useState(false);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }), useSensor(KeyboardSensor));
  const selectedField = definitions.find((field) => field.fieldId === selectedFieldId);

  // TRACK-S: one shared autosave channel for field edits AND layout saves.
  const saveService: DraftSaveService = useMemo(() => createDraftSaveService({ fields: draftRevision, layout: draftLayoutRevision }), [app.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const saveStatus = useDraftSaveStatus(saveService);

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

  /** Resolves once every queued save has finished (barrier task, sends nothing). */
  async function waitForSaves() {
    await saveService.save('fields', async (base) => ({ revision: base ?? saveService.getRevision('fields') })).catch(() => undefined);
  }

  async function loadLatest() {
    const next = await refreshDraft();
    if (next) saveService.adoptRevisions({ fields: next.revision, layout: next.layoutRevision });
  }

  async function overwriteConflict() {
    if (!window.confirm(t('draftOverwriteConfirm'))) return;
    await saveService.forceRetry().catch(() => undefined);
    await refreshDraft();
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

  async function postFieldWithUniqueCode(payload: Record<string, unknown>, baseCode: string): Promise<Field> {
    const taken = new Set(definitions.map((f) => f.code));
    let candidate = String(payload.code || generateUniqueCode(baseCode, taken));
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        return await api<Field>(path + '/fields', token, json('POST', { ...payload, code: candidate }));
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
      const baseLayout = canvasRef.current?.currentLayout() ?? completeLayout(definitions, layout);
      const payload = buildNewFieldPayload(item, definitions, language);
      const created = await postFieldWithUniqueCode(payload, item.preset ?? item.layoutKind ?? item.type);
      const nextGroupIds = new Set([
        ...definitions.filter((f) => f.layoutElement?.kind === 'group').map((f) => f.fieldId),
        ...(created.layoutElement?.kind === 'group' ? [created.fieldId] : []),
      ]);
      const inserted = insertCanvasField(baseLayout, created.fieldId, target, nextGroupIds);
      await api(path + '/draft/layout', token, json('PUT', inserted.rows));
      await refreshDraft();
      setPendingAdd(undefined);
      setSelectedFieldId(created.fieldId);
      setJustAddedFieldId(created.fieldId);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleCompletePending(payload: Record<string, unknown>) {
    if (!pendingAdd) return;
    setError('');
    setNotice('');
    setBusy(true);
    try {
      await flushCanvas();
      const baseLayout = canvasRef.current?.currentLayout() ?? completeLayout(definitions, layout);
      const created = await postFieldWithUniqueCode(payload, pendingAdd.item.type);
      const groupIds = new Set(definitions.filter((f) => f.layoutElement?.kind === 'group').map((f) => f.fieldId));
      const inserted = insertCanvasField(baseLayout, created.fieldId, pendingAdd.target, groupIds);
      await api(path + '/draft/layout', token, json('PUT', inserted.rows));
      await refreshDraft();
      setPendingAdd(undefined);
      setSelectedFieldId(created.fieldId);
      setJustAddedFieldId(created.fieldId);
    } finally {
      setBusy(false);
    }
  }

  async function updateListVisibility(fieldId: string, visible: boolean) {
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
      await api(path + '/draft/views/' + defaultView.id, token, json('PUT', {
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
      }));
    } else {
      const created = await api<ViewConfiguration>(path + '/draft/views', token, json('POST', {
        name: t('showInListDefaultName'),
        columns: nextColumns,
        conditions: [],
      }));
      const createdView = created.views.at(-1);
      if (createdView) {
        await api(path + '/draft/views/default', token, json('PUT', { viewId: createdView.id }));
      }
    }
  }

  async function handleSaveField(fieldId: string, patch: Record<string, unknown>, listVisible?: boolean) {
    setError('');
    setNotice('');
    await flushCanvas().catch(() => undefined);
    // Autosave via the shared channel: the PATCH carries the base revision and
    // the status only becomes 'saved' after the server confirms (see draft-save.ts).
    await saveService.save('fields', async (baseRevision) => {
      const result = await api<{ revision: number }>(path + '/draft/fields/' + fieldId, token, {
        ...json('PATCH', patch),
        headers: baseRevision !== undefined ? { 'x-draft-base-revision': String(baseRevision) } : {},
      });
      if (listVisible !== undefined) {
        await updateListVisibility(fieldId, listVisible);
      }
      return result;
    });
    await refreshDraft();
  }

  async function handleDeleteField(fieldId: string) {
    await runAction(async () => {
      await flushCanvas();
      await api(path + '/draft/fields/' + fieldId, token, json('DELETE'));
      if (selectedFieldId === fieldId) setSelectedFieldId(undefined);
      await refreshDraft();
    });
  }

  async function handlePublish() {
    setPublishProblems(undefined);
    setMigrationRequired(false);
    await runAction(async () => {
      await flushCanvas();
      await waitForSaves();
      if (saveService.isDirty()) throw new Error(t('failed'));
      try {
        await api(path + '/publish', token, json('POST', migration || workflowFallback ? {
          migration: {
            incompatible: migration || 'reject',
            ...(workflowFallback && { workflowAssignees: 'administrator-pool' }),
          },
        } : undefined));
        setWorkflowFallback(false);
        setMigration('');
        await refreshDraft();
        await reload();
        setNotice(t('publishedNotice'));
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          const body = err.body as { problems?: { reason?: string; message?: string }[]; migrationRequired?: boolean };
          setPublishProblems(body.problems);
          setMigrationRequired(!!body.migrationRequired);
          await refreshDraft();
          setError(t('publishConflictNotice'));
          return;
        }
        throw err;
      }
    });
  }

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
        <span className="designer-state-pill">
          {hasUnpublished ? t('unpublishedNotice') : t('allPublishedNotice')}
        </span>
        <span className="draft-save-status" data-testid="draft-save-status" data-status={saveStatus} role="status">
          {saveStatus === 'saving' ? t('saving')
            : saveStatus === 'saved' ? t('saved')
            : saveStatus === 'unsaved' ? t('unsaved')
            : saveStatus === 'error' ? t('failed')
            : t('draftConflictNotice')}
        </span>
        {saveStatus === 'error' && <button type="button" data-testid="draft-save-retry" aria-label={t('draftSaveRetryLabel')} onClick={() => {
          void saveService.retry().then(() => refreshDraft()).catch(() => undefined);
        }}>{t('retry')}</button>}
      </div>
      <div className="inline">
        <LanguageSwitcher />
        {!narrow && !hasUnpublished && app.schemaVersion > 1 && <button type="button" disabled={busy} onClick={() => void runAction(async () => {
          await api(path + '/rollback-display', token, json('POST'));
          await reload();
          await refreshDraft();
          setNotice(t('restoredPreviousLayout'));
        })}>{t('restorePreviousLayout')}</button>}
        {hasUnpublished && <button type="button" className="primary" disabled={busy} onClick={() => void handlePublish()}>
          {t('publishApp')}
        </button>}
        <button type="button" onClick={() => void (async () => {
          await flushCanvas().catch(() => undefined);
          await waitForSaves();
          if (saveService.isDirty() && !window.confirm(t('leaveUnsavedConfirm'))) return;
          onClose();
        })()}>
          {t('backToRecords')}
        </button>
      </div>
    </header>

    {hasUnpublished && !narrow && (migrationRequired || migration || workflowFallback) && <div className="designer-publish-options inline">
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

    {notice && <p role="status" className="notice">{notice}</p>}
    {error && <p role="alert" className="error">{error}</p>}
    {saveStatus === 'conflict' && <div className="draft-conflict inline" role="alert" data-testid="draft-conflict">
      <span>{t('draftConflictNotice')}</span>
      <button type="button" data-testid="draft-conflict-load-latest" onClick={() => void loadLatest()}>{t('draftLoadLatest')}</button>
      <button type="button" data-testid="draft-conflict-overwrite" onClick={() => void overwriteConflict()}>{t('draftOverwrite')}</button>
    </div>}
    {publishProblems && publishProblems.length > 0 && <details open className="notice">
      <summary>{t('publishReportSummary')}</summary>
      <ul className="plain">
        {publishProblems.map((problem, index) => <li key={index}>{problem.reason || problem.message}</li>)}
      </ul>
    </details>}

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
        <ComponentPanel busy={busy} onAdd={(item) => void handleAdd(item, { kind: 'gap' })} />
        <div className="designer-canvas-pane">
          <FormCanvas
            ref={canvasRef}
            key={app.id + ':' + app.schemaVersion}
            wrapDnd={false}
            externalDragging={dragging?.kind === 'palette' ? undefined : dragging}
            selected={selectedFieldId}
            onSelect={(id) => {
              setPendingAdd(undefined);
              setSelectedFieldId(id);
            }}
            justAddedFieldId={justAddedFieldId}
            onFlashDone={() => setJustAddedFieldId(undefined)}
            pendingPreview={pendingAdd ? { icon: pendingAdd.item.icon, name: pendingAdd.item.name[language] } : undefined}
            fields={definitions}
            saved={layout}
            app={app}
            session={session}
            busy={busy}
            save={async (value) => {
              await saveService.save('layout', async (baseRevision) =>
                api<{ revision: number }>(path + '/draft/layout', token, {
                  ...json('PUT', value),
                  headers: baseRevision !== undefined ? { 'x-draft-base-revision': String(baseRevision) } : {},
                }));
              await refreshDraft();
            }}
          />
        </div>
        <PropertyPanel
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
  </section>;
}
