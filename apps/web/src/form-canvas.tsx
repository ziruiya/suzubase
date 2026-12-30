import {
  Fragment, useEffect, useId, useImperativeHandle, useRef, useState,
  type CSSProperties, type PointerEvent, type ReactNode, type Ref,
} from 'react';
import {
  DndContext, DragOverlay, KeyboardSensor, PointerSensor, closestCenter, pointerWithin,
  useDraggable, useDroppable, useSensor, useSensors, type CollisionDetection,
} from '@dnd-kit/core';
import { isRecordInput, layoutWidths, type FormLayout, type LayoutCell } from '@suzubase/shared-types';
import { appPath, type App, type Field, type Session } from './api';
import { changeCanvasGroup, moveCanvasItem, resizeCanvasField, widthOf,
  type CanvasSource, type CanvasTarget } from './canvas-layout';
import { completeLayout, FormGrid, LayoutField } from './form-layout';
import { RuntimeField, Subtable } from './forms';
import { LookupPreview } from './lookup';
import { useLanguage } from './i18n';
import { formulaPlainText } from './formula-editor';
import { stableSignature } from './layout-signature';
import './form-canvas.css';

function GroupActions({ groups, current, change }: {
  groups: Field[]; current?: string; change: (group?: string) => void;
}) {
  const { t } = useLanguage();
  const [choice, setChoice] = useState('');
  const groupLabel = t('group');
  return <>
    <label>{groupLabel} <select aria-label={groupLabel} value={choice} onChange={(event) => setChoice(event.target.value)}>
      <option value="">{t('chooseGroup')}</option>
      {groups.filter(({ fieldId }) => fieldId !== current).map((field) =>
        <option key={field.fieldId} value={field.fieldId}>{field.layoutElement?.text || field.name}</option>)}
    </select></label>
    <button type="button" disabled={!choice} onClick={() => { change(choice); setChoice(''); }}>{t('joinGroup')}</button>
    {current && <button type="button" onClick={() => change()}>{t('leaveGroup')}</button>}
  </>;
}

export const canvasCollision: CollisionDetection = (args) => {
  if (!args.pointerCoordinates) return closestCenter({
    ...args,
    droppableContainers: args.droppableContainers.filter(({ id }) => !String(id).startsWith('half:')),
  });
  const hits = pointerWithin(args);
  const strip = hits.find(({ id }) => /^(before|after):/.test(String(id)));
  return strip ? [strip] : hits;
};
const noChange = () => undefined;

export type InlinePatch = (fieldId: string, patch: Record<string, unknown>) => Promise<void> | void;

function InlineText({ value, hint, autoEdit, onCommit, onDraftChange, onDraftDiscard }: {
  value: string; hint: string; autoEdit?: boolean; onCommit: (next: string) => void;
  onDraftChange?: (draft: string) => void;
  onDraftDiscard?: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const autoEditDone = useRef(false);
  // One editing session commits at most once: Enter commits and unmounts
  // the input, and the resulting blur must not commit a second time — the
  // duplicate save is a full extra base-revision PATCH racing whatever the
  // user does next.
  const finishedRef = useRef(false);
  useEffect(() => {
    if (autoEdit && !autoEditDone.current) {
      autoEditDone.current = true;
      finishedRef.current = false;
      setDraft(value);
      setEditing(true);
    }
  }, [autoEdit, value]);
  if (!editing) {
    // Plain span, not a button: the canvas card itself is the role=button
    // draggable, and a nested button with the same accessible name breaks
    // both assistive tooling and name-based queries. Keyboard users rename
    // via the property panel's name input.
    return <span className="canvas-inline-text" title={hint}
      onClick={(event) => { event.stopPropagation(); finishedRef.current = false; setDraft(value); setEditing(true); }}>{value}</span>;
  }
  const commit = () => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    setEditing(false);
    const next = draft.trim();
    if (next && next !== value) onCommit(next);
    else onDraftDiscard?.();
  };
  return <input className="canvas-inline-input" value={draft} autoFocus aria-label={hint}
    onFocus={(event) => event.currentTarget.select()}
    onChange={(event) => { setDraft(event.target.value); onDraftChange?.(event.target.value); }}
    onPointerDown={(event) => event.stopPropagation()}
    onMouseDown={(event) => event.stopPropagation()}
    onClick={(event) => event.stopPropagation()}
    onKeyDown={(event) => {
      event.stopPropagation();
      if (event.key === 'Enter') { event.preventDefault(); commit(); }
      if (event.key === 'Escape') { event.preventDefault(); finishedRef.current = true; setDraft(value); setEditing(false); onDraftDiscard?.(); }
    }}
    onBlur={commit} />;
}

function CanvasField({ field, app, session, onInlinePatch, onInlineDraft, onInlineDiscard, autoEditName, selected, allFields }: {
  field: Field; app: App; session: Session; allFields: Field[];
  onInlinePatch?: InlinePatch;
  onInlineDraft?: (fieldId: string, draft: string) => void;
  onInlineDiscard?: (fieldId: string) => void;
  autoEditName?: boolean; selected?: boolean;
}) {
  const id = useId();
  const { t, language } = useLanguage();
  if (field.type === 'layout') return <LayoutField field={field} />;
  const canInlineEdit = !!onInlinePatch;
  const nameNode = field.attributes?.hideName ? '' : canInlineEdit
    ? <InlineText value={field.name} hint={t('renameFieldHint')} autoEdit={autoEditName}
      onDraftChange={(draft) => onInlineDraft?.(field.fieldId, draft)}
      onDraftDiscard={() => onInlineDiscard?.(field.fieldId)}
      onCommit={(name) => { void onInlinePatch(field.fieldId, { name }); }} />
    : field.name;
  return <div className="form-field">
    <label htmlFor={id} id={id + '-label'}>{nameNode}{field.required ? ' *' : ''}</label>
    <div inert>
      {field.table ? <Subtable field={field} value="" app={app} session={session} disabled emptyLabel={t('emptyTable')} />
        : field.lookup ? <LookupPreview path={appPath(app.id) + '/records/lookup-preview'} token={session.token}
          fieldId={field.fieldId} value="" disabled actionLabel={t('fetchLookup')} />
        : field.related ? <output id={id}>—</output>
        : field.type === 'calculation' ? <output id={id}>{field.formula
          // N-09 reverify: a configured formula renders its plain text;
          // '—' previously also covered "formula set but not
          // renderable", which read as "no value". The two states now
          // have distinct, honest placeholders.
          ? formulaPlainText(field.formula, allFields, language) ?? t('calcFormulaUnreadable')
          : t('calcFormulaUnset')}</output>
        : <RuntimeField controlId={id} field={field} value="" session={session} app={app} disabled
          translate={t} onChange={noChange} onPending={noChange} />}
    </div>
    {selected && canInlineEdit && field.options && field.options.length > 0 && <ul className="canvas-inline-options">
      {field.options.map((option) => <li key={option.value}>
        <InlineText value={option.label} hint={t('editOptionHint')}
          onDraftChange={(draft) => onInlineDraft?.(field.fieldId, draft)}
          onDraftDiscard={() => onInlineDiscard?.(field.fieldId)}
          onCommit={(label) => {
            void onInlinePatch(field.fieldId, {
              options: field.options!.map((opt) => opt.value === option.value ? { ...opt, label } : opt),
            });
          }} />
      </li>)}
    </ul>}
  </div>;
}

function DropZone({ id, target, className, children }: {
  id: string; target: CanvasTarget; className: string; children?: ReactNode;
}) {
  const { setNodeRef, isOver } = useDroppable({ id, data: { target } });
  return <div ref={setNodeRef} data-drop={id} className={className + (isOver ? ' is-over' : '')}>{children}</div>;
}

function DragHandle({ source, label }: { source: CanvasSource; label: string }) {
  const { setNodeRef, attributes, listeners } = useDraggable({ id: source.kind + ':' + source.id, data: { source } });
  return <button type="button" className="canvas-grip" ref={setNodeRef} {...attributes} {...listeners} aria-label={label}>⠿ {label}</button>;
}

function CanvasCard({ children, cell, row, name, selected, flashing, select, resize }: {
  children: ReactNode; cell: LayoutCell; row: string; name: string; selected: boolean; flashing: boolean;
  select: () => void; resize: (width: LayoutCell['width']) => void;
}) {
  const { t } = useLanguage();
  const source: CanvasSource = { kind: 'field', id: cell.fieldId };
  const { setNodeRef, attributes, listeners, isDragging } = useDraggable({ id: 'field:' + cell.fieldId, data: { source } });
  const [preview, setPreview] = useState<LayoutCell['width']>();
  const gesture = useRef<{ x: number; unit: number; width: LayoutCell['width'] } | null>(null);
  const width = preview ?? cell.width;

  function start(event: PointerEvent<HTMLButtonElement>) {
    event.stopPropagation();
    const grid = event.currentTarget.closest('.layout-row');
    if (!grid) return;
    const gap = Number.parseFloat(getComputedStyle(grid).columnGap) || 0;
    gesture.current = { x: event.clientX, unit: (grid.getBoundingClientRect().width + gap) / 12, width: cell.width };
    event.currentTarget.setPointerCapture(event.pointerId);
    setPreview(cell.width);
  }

  return <div className={'layout-cell canvas-cell' + (selected ? ' is-selected' : '') + (preview !== undefined ? ' is-resizing' : '')} style={{ '--field-width': width } as CSSProperties}>
    <div ref={setNodeRef} {...attributes} {...listeners} aria-label={name} aria-pressed={selected}
      className={'canvas-card' + (selected ? ' selected' : '') + (isDragging ? ' lifting' : '') + (flashing ? ' canvas-flash' : '')}
      data-field={cell.fieldId} data-width={width}
      onFocus={select}
      onMouseDown={(event) => {
        // Pointer selection on press would insert the field actions above the drop targets.
        if (event.button === 0) event.preventDefault();
      }}
      onClick={(event) => { event.stopPropagation(); event.currentTarget.focus({ preventScroll: true }); select(); }}>
      {children}
    </div>
    {(['before', 'after'] as const).map((side) => {
      const target: CanvasTarget = { kind: 'edge', row, field: cell.fieldId, side };
      const id = side + ':' + cell.fieldId;
      return <Fragment key={side}>
        <DropZone id={id} className={'canvas-edge ' + side} target={target} />
        <DropZone id={'half:' + id} className={'canvas-half ' + side} target={target} />
      </Fragment>;
    })}
    {selected && <button type="button" className="canvas-resize" role="slider" aria-label={t('resize') + ' · ' + name}
      aria-valuemin={layoutWidths[0]} aria-valuemax={12} aria-valuenow={width} aria-valuetext={t(`width${width}`) + ' ' + width + '/12'}
      onPointerDown={start} onPointerMove={(event) => {
        const drag = gesture.current;
        if (!drag) return;
        const wanted = cell.width + (event.clientX - drag.x) / drag.unit;
        drag.width = layoutWidths.reduce((best, option) => Math.abs(option - wanted) < Math.abs(best - wanted) ? option : best);
        setPreview(drag.width);
      }} onLostPointerCapture={() => { gesture.current = null; setPreview(undefined); }}
      onPointerUp={() => {
        if (gesture.current) resize(gesture.current.width);
        gesture.current = null;
        setPreview(undefined);
      }} onKeyDown={(event) => {
        if (event.key === 'Escape' && gesture.current) {
          gesture.current = null; setPreview(undefined);
          return;
        }
        const offset = event.key === 'ArrowRight' || event.key === 'ArrowUp' ? 1 :
          event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? -1 : 0;
        if (!offset) return;
        event.preventDefault();
        const next = layoutWidths[layoutWidths.indexOf(cell.width) + offset];
        if (next) resize(next);
      }}>⋮</button>}
    {preview !== undefined && <output className="canvas-width">{t(`width${preview}`)}</output>}
    <output className="canvas-width-badge" data-width-badge={width} aria-hidden="true">{t('widthBadge')} {width}/12</output>
  </div>;
}

type History = { past: FormLayout[]; current: FormLayout; future: FormLayout[] };
export type SaveState = 'saving' | 'saved' | 'failed';

export interface FormCanvasHandle {
  flush: () => Promise<void>;
  move: (source: CanvasSource, target: CanvasTarget) => void;
  currentLayout: () => FormLayout;
  renderOverlay: (source: CanvasSource) => ReactNode;
}

export function FormCanvas({
  fields, saved, save, app, session, busy, ref,
  selected: controlledSelected, onSelect,
  justAddedFieldId, autoEditFieldId, onFlashDone,
  pendingPreview,
  wrapDnd = true,
  externalDragging,
  onStatusChange,
  onInlinePatch,
  onInlineDraft,
  onInlineDiscard,
}: {
  fields: Field[]; saved: FormLayout; save: (value: FormLayout) => Promise<void>; app: App; session: Session; busy?: boolean;
  ref?: Ref<FormCanvasHandle>;
  selected?: string;
  onSelect?: (fieldId?: string) => void;
  justAddedFieldId?: string;
  autoEditFieldId?: string;
  onFlashDone?: () => void;
  pendingPreview?: { icon: string; name: string };
  wrapDnd?: boolean;
  externalDragging?: CanvasSource;
  onStatusChange?: (status: SaveState) => void;
  onInlinePatch?: InlinePatch;
  onInlineDraft?: (fieldId: string, draft: string) => void;
  onInlineDiscard?: (fieldId: string) => void;
}) {
  const { t, language } = useLanguage();
  const [history, setHistory] = useState<History>(() => ({ past: [], current: completeLayout(fields, saved), future: [] }));
  const [preview, setPreview] = useState<'desktop' | 'mobile'>();
  const [internalSelected, setInternalSelected] = useState<string>();
  const [internalDragging, setInternalDragging] = useState<CanvasSource>();
  const [notice, setNotice] = useState<'spill' | 'rowLimit' | 'widthLimit'>();
  const [status, setStatus] = useState<SaveState>('saved');
  const rootRef = useRef<HTMLElement>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }), useSensor(KeyboardSensor));

  const selected = onSelect ? controlledSelected : internalSelected;
  const selectField = (fieldId?: string) => {
    if (onSelect) onSelect(fieldId);
    else setInternalSelected(fieldId);
  };
  const dragging = externalDragging ?? internalDragging;
  const current = history.current;
  const byId = new Map(fields.map((field) => [field.fieldId, field]));
  const groups = fields.filter((field) => field.layoutElement?.kind === 'group');
  const groupIds = new Set(groups.map(({ fieldId }) => fieldId));
  const rowIndex = current.findIndex(({ cells }) => cells.some(({ fieldId }) => fieldId === selected));
  const selectedRow = current[rowIndex];
  const lastSaved = useRef(current);
  const desired = useRef(current);
  const pending = useRef<Promise<void> | null>(null);
  const saveRef = useRef(save);
  saveRef.current = save;
  const saving = useRef<FormLayout | null>(null);
  const syncedSignature = useRef(stableSignature(completeLayout(fields, saved)));

  useEffect(() => {
    onStatusChange?.(status);
  }, [status, onStatusChange]);

  // Keep canvas synced when external operations (field add/delete) change saved layout or fields.
  useEffect(() => {
    const completed = completeLayout(fields, saved);
    const nextSignature = stableSignature(completed);
    if (nextSignature === syncedSignature.current) return;
    if (saving.current && nextSignature === stableSignature(saving.current)) {
      // Echo of this canvas's own in-flight save (the save callback refetches the
      // draft): not an external change, so it must never stomp local undo/redo
      // state that was committed while the save was in flight.
      syncedSignature.current = nextSignature;
      return;
    }
    syncedSignature.current = nextSignature;
    if (nextSignature === stableSignature(desired.current)) {
      lastSaved.current = desired.current;
      return;
    }
    lastSaved.current = completed;
    desired.current = completed;
    setHistory((prev) => ({ past: prev.past, current: completed, future: [] }));
    setStatus('saved');
  }, [fields, saved]);

  // Scroll newly added card into view and clear one-shot flash marker.
  useEffect(() => {
    if (!justAddedFieldId) return;
    const node = rootRef.current?.querySelector(`[data-field="${justAddedFieldId}"]`) as HTMLElement | null;
    if (node) {
      node.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
    const timer = setTimeout(() => { onFlashDone?.(); }, 1200);
    return () => clearTimeout(timer);
  }, [justAddedFieldId, current, onFlashDone]);

  function flush(): Promise<void> {
    if (pending.current) return pending.current;
    if (desired.current === lastSaved.current) return Promise.resolve();
    setStatus('saving');
    pending.current = (async () => {
      try {
        while (desired.current !== lastSaved.current) {
          const value = desired.current;
          saving.current = value;
          await saveRef.current(value);
          lastSaved.current = value;
          syncedSignature.current = stableSignature(value);
        }
        setStatus('saved');
      } catch (error) {
        setStatus('failed');
        throw error;
      } finally {
        saving.current = null;
        pending.current = null;
      }
    })();
    return pending.current;
  }

  useEffect(() => {
    desired.current = current;
    if (current === lastSaved.current && !pending.current) { setStatus('saved'); return; }
    setStatus('saving');
    const timer = setTimeout(() => { void flush().catch(noChange); }, 450);
    return () => clearTimeout(timer);
  }, [current]);
  useEffect(() => () => { void flush().catch(noChange); }, []);

  function commit(rows: FormLayout, spilled = false) {
    if (rows.length > 500) { setNotice('rowLimit'); return; }
    if (rows.some(({ cells }) => widthOf(cells) > 12)) { setNotice('widthLimit'); return; }
    if (stableSignature(rows) === stableSignature(current)) return;
    desired.current = rows;
    setNotice(spilled ? 'spill' : undefined);
    setHistory({ past: [...history.past, current], current: rows, future: [] });
  }

  function undo(redo: boolean) {
    // Functional update: undo/redo must apply to the latest committed history,
    // never to a stale render closure, so an interleaved sync or commit cannot
    // resurrect the pre-undo layout.
    setHistory((prev) => {
      if (redo && prev.future.length) {
        desired.current = prev.future[0];
        return { past: [...prev.past, prev.current], current: prev.future[0], future: prev.future.slice(1) };
      }
      if (!redo && prev.past.length) {
        const target = prev.past.at(-1)!;
        desired.current = target;
        return { past: prev.past.slice(0, -1), current: target, future: [prev.current, ...prev.future] };
      }
      return prev;
    });
    setNotice(undefined);
  }

  function move(source: CanvasSource, target: CanvasTarget) {
    const result = moveCanvasItem(current, source, target, groupIds);
    commit(result.rows, result.spilled);
  }

  const lookupTargets = new Set(fields.flatMap(({ lookup }) => lookup?.copies.map(({ targetFieldId }) => targetFieldId) ?? []));
  const fieldContent = (field: Field) => <CanvasField
    allFields={fields}
    field={{ ...field, editable: isRecordInput(field.type) && !field.formula && !lookupTargets.has(field.fieldId) }}
    app={app} session={session} onInlinePatch={preview ? undefined : onInlinePatch}
    onInlineDraft={preview ? undefined : onInlineDraft} onInlineDiscard={preview ? undefined : onInlineDiscard}
    autoEditName={!preview && (autoEditFieldId ?? justAddedFieldId) === field.fieldId} selected={!preview && selected === field.fieldId} />;

  function renderOverlay(source: CanvasSource) {
    const overlayRow = source.kind === 'row' ? current.find(({ id }) => id === source.id)
      : source.kind === 'group' ? current.find(({ groupFieldId }) => groupFieldId === source.id) : undefined;
    const overlayField = source.kind === 'field' ? byId.get(source.id) : undefined;
    if (overlayField) return <div className="canvas-card canvas-overlay">{fieldContent(overlayField)}</div>;
    if (overlayRow) return <div className="layout-row canvas-overlay canvas-overlay-row">
      {overlayRow.cells.map(({ fieldId, width }) => {
        const field = byId.get(fieldId);
        return field && <div className="layout-cell canvas-card" key={fieldId}
          style={{ '--field-width': width } as CSSProperties}>{fieldContent(field)}</div>;
      })}
    </div>;
    return null;
  }

  useImperativeHandle(ref, () => ({
    flush,
    move,
    currentLayout: () => desired.current,
    renderOverlay,
  }));

  const seenGroups = new Set<string>();

  const rowsMarkup = <>
    {current.map((row, index) => {
      const groupId = row.groupFieldId;
      const group = groupId && !seenGroups.has(groupId) ? byId.get(groupId) : undefined;
      if (groupId) seenGroups.add(groupId);
      const standaloneGroup = row.cells.map(({ fieldId }) => byId.get(fieldId)).find((field) => field?.layoutElement?.kind === 'group');
      return <div key={row.id}>
        <DropZone id={'gap:' + row.id} className="canvas-gap"
          target={{ kind: 'gap', before: row.id, group: groupId && current[index - 1]?.groupFieldId === groupId ? groupId : undefined }}>
          <span>{t('drop')}</span>
        </DropZone>
        {(group || standaloneGroup) && <DropZone id={'group:' + (group ?? standaloneGroup)!.fieldId} className={'canvas-group' + (group && selected === group.fieldId ? ' selected' : '')}
          target={{ kind: 'group', group: (group ?? standaloneGroup)!.fieldId, row: row.id }}>
          {group && <><div className="canvas-group-title" data-field={group.fieldId} onClick={(event) => {
            event.stopPropagation();
            selectField(group.fieldId);
          }}><LayoutField field={group} /></div><DragHandle label={t('dragGroup')} source={{ kind: 'group', id: group.fieldId }} /></>}
          {standaloneGroup && <span className="canvas-group-title" onClick={(event) => {
            event.stopPropagation();
            selectField(standaloneGroup.fieldId);
          }}>{t('group')} · {standaloneGroup.layoutElement?.text || standaloneGroup.name}</span>}
        </DropZone>}
        <section className={'canvas-row' + (row.cells.some(({ fieldId }) => fieldId === selected) ? ' has-selected' : '')} data-row={row.id} aria-label={t('row') + ' ' + (index + 1)}>
          <div className="canvas-row-header inline">
            <DragHandle label={t('dragRow')} source={{ kind: 'row', id: row.id }} />
            <button type="button" aria-label={t('up') + ' · ' + t('row')} disabled={index === 0} onClick={() =>
              move({ kind: 'row', id: row.id }, { kind: 'gap', before: current[index - 1].id, group: groupId })}>↑</button>
            <button type="button" aria-label={t('down') + ' · ' + t('row')} disabled={index === current.length - 1} onClick={() =>
              move({ kind: 'row', id: row.id }, { kind: 'gap', before: current[index + 2]?.id, group: groupId })}>↓</button>
          </div>
          <DropZone id={'start:' + row.id} className="canvas-row-edge" target={{ kind: 'edge', row: row.id, side: 'before' }} />
          <div className="layout-row">
            {row.cells.map((cell) => {
              const field = byId.get(cell.fieldId);
              if (!field) return null;
              return <CanvasCard key={cell.fieldId} name={field.name} cell={cell} row={row.id}
                selected={selected === cell.fieldId} flashing={justAddedFieldId === cell.fieldId}
                select={() => selectField(cell.fieldId)}
                resize={(width) => {
                  if (width === cell.width) return;
                  const result = resizeCanvasField(current, row, cell.fieldId, width);
                  commit(result.rows, result.spilled);
                }}>{fieldContent(field)}</CanvasCard>;
            })}
          </div>
          <DropZone id={'end:' + row.id} className="canvas-row-edge" target={{ kind: 'edge', row: row.id, side: 'after' }} />
        </section>
      </div>;
    })}
    {pendingPreview && <div className="canvas-row canvas-pending-row" data-field="__pending__">
      <div className="canvas-card selected canvas-pending canvas-flash">
        <div className="form-field">
          <strong>{pendingPreview.icon} {pendingPreview.name}</strong>
          <small className="muted">{t('pendingConfigureNote')}</small>
        </div>
      </div>
    </div>}
    <DropZone id="gap:end" className={'canvas-gap' + (current.length === 0 && !pendingPreview ? ' canvas-empty' : '')} target={{ kind: 'gap' }}>
      <span>{current.length === 0 && !pendingPreview ? t('emptyCanvasHint') : t('drop')}</span>
    </DropZone>
  </>;

  return <section ref={rootRef} className={'form-canvas stack' + (dragging ? ' is-dragging' : '')} data-dragging={dragging ? 'true' : undefined} inert={busy} lang={language} tabIndex={0} aria-label={t('layout')}
    onClick={(event) => {
      if (event.target === event.currentTarget ||
        (event.target instanceof HTMLElement && !event.target.closest('.canvas-card, .canvas-group, .canvas-actions, button, input, select, textarea, label, a'))) {
        selectField(undefined);
      }
    }}
    onKeyDown={(event) => {
      if (event.key.toLowerCase() !== 'z' || !(event.ctrlKey || event.metaKey) || dragging) return;
      event.preventDefault(); undo(event.shiftKey);
    }}>
    <h3>{t('layout')}</h3>
    <p className="muted">{t('layoutHelp')}</p>
    <div className="inline">
      <button type="button" aria-pressed={preview === 'desktop'} onClick={() => setPreview(preview === 'desktop' ? undefined : 'desktop')}>{t('desktop')}</button>
      <button type="button" aria-pressed={preview === 'mobile'} onClick={() => setPreview(preview === 'mobile' ? undefined : 'mobile')}>{t('mobile')}</button>
      {preview && <button type="button" onClick={() => setPreview(undefined)}>{t('editLayout')}</button>}
      <button type="button" disabled={!history.past.length || !!dragging} onClick={() => undo(false)}>{t('undo')}</button>
      <button type="button" disabled={!history.future.length || !!dragging} onClick={() => undo(true)}>{t('redo')}</button>
    </div>
    <div className="inline">
      <output data-layout-status={dragging ? 'dragging' : status}>{t(dragging ? 'dragging' : status)}</output>
      {status === 'failed' && <button type="button" onClick={() => void flush().catch(noChange)}>{t('retry')}</button>}
    </div>
    {notice && <p className="notice" role={notice === 'spill' ? 'status' : 'alert'}>{t(notice)}</p>}
    <p className="canvas-drag-hint" role="status">{t('dragScrollHint')}</p>
    {preview ? <div className={'layout-preview' + (preview === 'mobile' ? ' phone' : '')} aria-label={t(preview)}>
      <FormGrid fields={fields} layout={current} render={fieldContent} />
    </div> : <>
      {selected && selectedRow && <div className="inline canvas-actions" aria-label={byId.get(selected)?.name}>
        {([-1, 1] as const).map((offset) => {
          const neighbor = selectedRow.cells[selectedRow.cells.findIndex(({ fieldId }) => fieldId === selected) + offset];
          const adjacent = current[rowIndex + offset];
          const source: CanvasSource = { kind: 'field', id: selected };
          return <span key={offset} className="inline">
            <button type="button" disabled={!neighbor && !adjacent} onClick={() => {
              if (neighbor) move(source, { kind: 'edge', row: selectedRow.id, field: neighbor.fieldId, side: offset < 0 ? 'before' : 'after' });
              else move(source, {
                kind: 'gap', before: offset < 0 ? adjacent.id : current[rowIndex + 2]?.id, group: selectedRow.groupFieldId,
              });
            }}>{t(offset < 0 ? 'moveEarlierBtn' : 'moveLaterBtn')}</button>
            <button type="button" disabled={!adjacent} onClick={() => move(source, {
              kind: 'edge', row: adjacent.id, side: 'after',
            })}>{t(offset < 0 ? 'previousRow' : 'nextRow')}</button>
          </span>;
        })}
        {groups.length > 0 && !selectedRow.cells.some(({ fieldId }) => groupIds.has(fieldId)) &&
          <GroupActions key={selectedRow.id} groups={groups} current={selectedRow.groupFieldId}
            change={(group) => commit(changeCanvasGroup(current, selectedRow, group))} />}
      </div>}
      {wrapDnd ? <DndContext sensors={sensors} collisionDetection={canvasCollision}
        accessibility={{ screenReaderInstructions: { draggable: t('layoutHelp') }, announcements: {
          onDragStart: () => t('dragging'), onDragOver: () => t('drop'),
          onDragEnd: () => '', onDragCancel: () => '',
        } }}
        onDragStart={({ active }) => setInternalDragging(active.data.current?.source)}
        onDragCancel={() => setInternalDragging(undefined)}
        onDragEnd={({ active, over }) => {
          setInternalDragging(undefined);
          const source = active.data.current?.source as CanvasSource | undefined;
          const target = over?.data.current?.target as CanvasTarget | undefined;
          if (source && target) move(source, target);
        }}>
        {rowsMarkup}
        <DragOverlay dropAnimation={null}>
          {dragging && renderOverlay(dragging)}
        </DragOverlay>
      </DndContext> : rowsMarkup}
    </>}
  </section>;
}
