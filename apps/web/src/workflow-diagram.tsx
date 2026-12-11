import { useMemo, useRef, useState } from 'react';
import { useLanguage } from './i18n';
import {
  edgePath, layoutWorkflow, type DiagramAction, type DiagramState,
} from './workflow-layout';

/**
 * B2-F X-W9 segment 2: shared workflow flow-diagram component. The
 * designer settings preview and the runtime record screen render through
 * this one component on top of the shared layout foundation
 * (workflow-layout.ts) -- automatic layout only, no manual layout editor.
 * Supports zoom and pan for complex flows (cycles, back edges, branches,
 * merges, multiple entries and exits).
 */
export function WorkflowDiagram({ states, actions, currentStateId, label }: {
  states: DiagramState[];
  actions: DiagramAction[];
  currentStateId?: string;
  label: string;
}) {
  const { t } = useLanguage();
  const diagram = useMemo(() => layoutWorkflow(states, actions), [states, actions]);
  const [view, setView] = useState({ k: 1, x: 0, y: 0 });
  const drag = useRef<{ pointerId: number; startX: number; startY: number; viewX: number; viewY: number } | undefined>(undefined);
  const stateById = new Map(states.map((state) => [state.id, state]));
  const actionById = new Map(actions.map((action) => [action.id, action]));
  if (!diagram.nodes.length) return null;
  const zoom = (factor: number) => setView((current) => ({
    ...current, k: Math.min(3, Math.max(0.2, current.k * factor)),
  }));
  return <div className="workflow-diagram stack">
    <div className="inline">
      <button type="button" aria-label={t('f1cZoomOut')} onClick={() => zoom(1 / 1.2)}>−</button>
      <button type="button" aria-label={t('f1cZoomIn')} onClick={() => zoom(1.2)}>＋</button>
      <button type="button" onClick={() => setView({ k: 1, x: 0, y: 0 })}>{t('f1cResetZoom')}</button>
    </div>
    <svg data-testid="workflow-diagram" role="img" aria-label={label}
      viewBox={'0 0 ' + Math.max(diagram.width, 1) + ' ' + Math.max(diagram.height, 1)}
      className="workflow-diagram-svg"
      onWheel={(event) => { event.preventDefault(); zoom(event.deltaY < 0 ? 1.1 : 1 / 1.1); }}
      onPointerDown={(event) => {
        drag.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, viewX: view.x, viewY: view.y };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        const active = drag.current;
        if (!active || active.pointerId !== event.pointerId) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        const scaleX = diagram.width / bounds.width;
        const scaleY = diagram.height / bounds.height;
        setView((current) => ({
          ...current,
          x: active.viewX + (event.clientX - active.startX) * scaleX / current.k,
          y: active.viewY + (event.clientY - active.startY) * scaleY / current.k,
        }));
      }}
      onPointerUp={() => { drag.current = undefined; }}
      onPointerCancel={() => { drag.current = undefined; }}>
      <defs>
        <marker id="workflow-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0 0L10 5L0 10z" className="workflow-diagram-arrow" />
        </marker>
      </defs>
      <g transform={'translate(' + view.x + ' ' + view.y + ') scale(' + view.k + ')'}>
        {diagram.edges.map((edge) => {
          const action = actionById.get(edge.id);
          return <g key={edge.id} className={action?.eventType === 'rejected' ? 'workflow-edge rejected' : 'workflow-edge'}>
            <path d={edgePath(edge.points)} markerEnd="url(#workflow-arrow)" />
            {action && <text x={edge.labelX} y={edge.labelY - 4} textAnchor="middle" className="workflow-edge-label">{action.name}</text>}
          </g>;
        })}
        {diagram.nodes.map((node) => {
          const state = stateById.get(node.id);
          if (!state) return null;
          const current = node.id === currentStateId;
          const note = current ? t('f1cCurrentState') : state.initial ? t('f1InitialState') : state.terminal ? t('f1TerminalState') : '';
          return <g key={node.id} data-state-id={node.id} data-current={current || undefined}
            transform={'translate(' + (node.x - node.width / 2) + ' ' + (node.y - node.height / 2) + ')'}
            className={'workflow-node' + (current ? ' current' : '') + (state.terminal ? ' terminal' : '')}>
            <rect width={node.width} height={node.height} rx={9} />
            <text x={node.width / 2} y={note ? 21 : node.height / 2 + 5} textAnchor="middle">{state.name}</text>
            {note && <text x={node.width / 2} y={38} textAnchor="middle" className="workflow-node-note">{note}</text>}
          </g>;
        })}
      </g>
    </svg>
  </div>;
}
