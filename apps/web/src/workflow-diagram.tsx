import { useId, useMemo, useRef, useState } from 'react';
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
 *
 * X-W10: the overview panel opts into three extensions -- per-state
 * record-count badges, clickable nodes (list filter linkage) with a
 * selected state, and the category legend. All three are opt-in props;
 * the settings preview and the record screen render exactly as before.
 */
export function WorkflowDiagram({ states, actions, currentStateId, label, counts, selectedStateId, onStateClick, legend }: {
  states: DiagramState[];
  actions: DiagramAction[];
  currentStateId?: string;
  label: string;
  counts?: ReadonlyMap<string, number>;
  selectedStateId?: string;
  onStateClick?: (state: DiagramState) => void;
  legend?: boolean;
}) {
  const { t } = useLanguage();
  const markerId = useId();
  const arrow = `url(#${markerId})`;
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
    <svg data-testid="workflow-diagram" role={onStateClick ? 'group' : 'img'} aria-label={label}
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
        <marker id={markerId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0 0L10 5L0 10z" className="workflow-diagram-arrow" />
        </marker>
      </defs>
      <g transform={'translate(' + view.x + ' ' + view.y + ') scale(' + view.k + ')'}>
        {diagram.edges.map((edge) => {
          const action = actionById.get(edge.id);
          return <g key={edge.id} className={action?.eventType === 'rejected' ? 'workflow-edge rejected' : 'workflow-edge'}>
            <path d={edgePath(edge.points)} markerEnd={arrow} />
            {action && <text x={edge.labelX} y={edge.labelY - 4} textAnchor="middle" className="workflow-edge-label">{action.name}</text>}
          </g>;
        })}
        {diagram.nodes.map((node) => {
          const state = stateById.get(node.id);
          if (!state) return null;
          const current = node.id === currentStateId;
          const selected = node.id === selectedStateId;
          const count = counts?.get(node.id);
          const note = current ? t('f1cCurrentState') : state.initial ? t('f1InitialState') : state.terminal ? t('f1TerminalState') : '';
          return <g key={node.id} data-state-id={node.id} data-current={current || undefined}
            data-count={count}
            transform={'translate(' + (node.x - node.width / 2) + ' ' + (node.y - node.height / 2) + ')'}
            className={'workflow-node' + (current ? ' current' : '') + (state.terminal ? ' terminal' : '')
              + (selected ? ' selected' : '') + (onStateClick ? ' selectable' : '')}
            role={onStateClick ? 'button' : undefined}
            tabIndex={onStateClick ? 0 : undefined}
            aria-pressed={onStateClick ? selected : undefined}
            aria-label={onStateClick ? `${state.name} (${t('xw10RecordCount')}: ${count})` : undefined}
            onPointerDown={onStateClick ? (event) => event.stopPropagation() : undefined}
            onClick={onStateClick ? () => onStateClick(state) : undefined}
            onKeyDown={onStateClick ? (event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return;
              event.preventDefault();
              if (!event.repeat) onStateClick(state);
            } : undefined}>
            <rect width={node.width} height={node.height} rx={9} />
            <text x={node.width / 2} y={note ? 21 : node.height / 2 + 5} textAnchor="middle">{state.name}</text>
            {note && <text x={node.width / 2} y={38} textAnchor="middle" className="workflow-node-note">{note}</text>}
            {count !== undefined && <g className="workflow-node-count" aria-hidden="true">
              <circle cx={node.width - 4} cy={4} r={10} />
              <text x={node.width - 4} y={8} textAnchor="middle">{count}</text>
            </g>}
          </g>;
        })}
      </g>
    </svg>
    {legend && <ul className="workflow-legend" aria-label={t('xw10Legend')}>
      <li>
        <svg width="52" height="34" aria-hidden="true"><g className="workflow-node">
          <rect x="3" y="2" width="46" height="20" rx="6" />
          <text x="26" y="31" textAnchor="middle" className="workflow-node-note">{t('f1InitialState')}</text>
        </g></svg>
        {t('f1InitialState')}
      </li>
      <li>
        <svg width="52" height="34" aria-hidden="true"><g className="workflow-node">
          <rect x="3" y="7" width="46" height="20" rx="6" />
        </g></svg>
        {t('xw10InProgressState')}
      </li>
      <li>
        <svg width="52" height="34" aria-hidden="true"><g className="workflow-node terminal">
          <rect x="3" y="2" width="46" height="20" rx="6" />
          <text x="26" y="31" textAnchor="middle" className="workflow-node-note">{t('f1TerminalState')}</text>
        </g></svg>
        {t('f1TerminalState')}
      </li>
      <li>
        <svg width="52" height="34" aria-hidden="true"><g className="workflow-edge">
          <path d="M4 17 H42" markerEnd={arrow} />
        </g></svg>
        {t('xw10NormalTransition')}
      </li>
      <li>
        <svg width="52" height="34" aria-hidden="true"><g className="workflow-edge rejected">
          <path d="M4 17 H42" markerEnd={arrow} />
        </g></svg>
        {t('xw10RejectedTransition')}
      </li>
      <li>
        <svg width="52" height="34" aria-hidden="true"><g className="workflow-edge">
          <path d="M39 25 V9 H13 V25" markerEnd={arrow} />
        </g><g className="workflow-node"><rect x="6" y="26" width="40" height="6" rx="3" /></g></svg>
        {t('xw10SelfTransition')}
      </li>
    </ul>}
  </div>;
}
