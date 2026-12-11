import { graphlib, layout } from '@dagrejs/dagre';

/**
 * B2-F X-W9 segment 2: the single layout foundation for workflow flow
 * diagrams. Both the designer (settings preview) and the runtime record
 * screen consume this module -- there is exactly one layout algorithm.
 *
 * Atlas check (U-27): no reusable layout engine exists in the Atlas, so
 * the engine is the conventional @dagrejs/dagre layered layout; this
 * wrapper owns the SuzuBase graph contract on top of it: cycles and back
 * edges (dagre breaks cycles internally), branches, merges, multiple
 * entries and exits, parallel actions between the same pair of states
 * (multigraph edges named by action id) and self-transitions (routed as
 * an arc above the node, which dagre cannot place).
 */
export interface DiagramState {
  id: string;
  name: string;
  terminal: boolean;
  initial: boolean;
}

export interface DiagramAction {
  id: string;
  name: string;
  fromStateId: string;
  toStateId: string;
  eventType: 'transitioned' | 'rejected';
}

export interface PositionedNode {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PositionedEdge {
  id: string;
  points: { x: number; y: number }[];
  labelX: number;
  labelY: number;
  selfLoop: boolean;
}

export interface WorkflowDiagramLayout {
  width: number;
  height: number;
  nodes: PositionedNode[];
  edges: PositionedEdge[];
}

export const DIAGRAM_NODE_WIDTH = 176;
export const DIAGRAM_NODE_HEIGHT = 48;
const SELF_LOOP_RISE = 36;

export function layoutWorkflow(states: DiagramState[], actions: DiagramAction[]): WorkflowDiagramLayout {
  const graph = new graphlib.Graph({ multigraph: true });
  graph.setGraph({ rankdir: 'LR', nodesep: 40, ranksep: 76, marginx: 20, marginy: 20 });
  graph.setDefaultEdgeLabel(() => ({}));
  const known = new Set(states.map(({ id }) => id));
  for (const state of states) graph.setNode(state.id, { width: DIAGRAM_NODE_WIDTH, height: DIAGRAM_NODE_HEIGHT });
  const selfLoops: DiagramAction[] = [];
  for (const action of actions) {
    if (!known.has(action.fromStateId) || !known.has(action.toStateId)) continue;
    if (action.fromStateId === action.toStateId) selfLoops.push(action);
    else graph.setEdge(action.fromStateId, action.toStateId, {}, action.id);
  }
  layout(graph);
  const nodes: PositionedNode[] = states.filter(({ id }) => graph.hasNode(id)).map(({ id }) => {
    const node = graph.node(id);
    return { id, x: node.x, y: node.y, width: node.width, height: node.height };
  });
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const edges: PositionedEdge[] = [];
  for (const action of actions) {
    if (!known.has(action.fromStateId) || !known.has(action.toStateId) || action.fromStateId === action.toStateId) continue;
    const edge = graph.edge(action.fromStateId, action.toStateId, action.id);
    if (!edge?.points?.length) continue;
    const middle = edge.points[Math.floor(edge.points.length / 2)];
    edges.push({ id: action.id, points: edge.points, labelX: middle.x, labelY: middle.y, selfLoop: false });
  }
  let width = graph.graph().width ?? 0;
  let height = graph.graph().height ?? 0;
  for (const action of selfLoops) {
    const node = byId.get(action.fromStateId);
    if (!node) continue;
    const top = node.y - node.height / 2;
    const points = [
      { x: node.x + 32, y: top },
      { x: node.x + 32, y: top - SELF_LOOP_RISE },
      { x: node.x - 32, y: top - SELF_LOOP_RISE },
      { x: node.x - 32, y: top },
    ];
    edges.push({ id: action.id, points, labelX: node.x, labelY: top - SELF_LOOP_RISE - 6, selfLoop: true });
    height = Math.max(height, node.y + node.height / 2 + 20);
    width = Math.max(width, node.x + node.width / 2 + 20);
  }
  return { width, height, nodes, edges };
}

/** Smooth path through layout points (polyline with rounded joins). */
export function edgePath(points: { x: number; y: number }[]): string {
  if (points.length < 2) return '';
  return points.map(({ x, y }, index) => (index === 0 ? 'M' : 'L') + x.toFixed(1) + ' ' + y.toFixed(1)).join(' ');
}
