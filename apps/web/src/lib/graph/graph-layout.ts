import { Graph, layout, type GraphLabel, type NodeLabel, type EdgeLabel } from '@dagrejs/dagre';
import {
  compareGraphNodeSummaries,
  compareGraphAggregatedEdges,
  sortEdgeTypesCanonical,
  type GraphNodeSummary,
  type GraphAggregatedEdge,
  type RepositoryGraphViewResponse,
} from '@archon/shared/browser';
import type { Node, Edge } from '@xyflow/react';

export const GRAPH_NODE_WIDTH = 240;
export const GRAPH_NODE_HEIGHT = 88;
export const DAGRE_NODE_LIMIT = 120;
export const DAGRE_EDGE_LIMIT = 240;
const GAP = 64;

interface GraphPoint {
  x: number;
  y: number;
}
interface NodeData extends Record<string, unknown> {
  summary: GraphNodeSummary;
}
interface EdgeData extends Record<string, unknown> {
  summary: GraphAggregatedEdge;
}
export type ArchitectureNode = Node<NodeData, 'archon-node'>;
export type ArchitectureEdge = Edge<EdgeData, 'archon-dependency'> & { data: EdgeData };
export type LayoutDirection = 'LR' | 'TB';
export type LayoutMode = 'empty' | 'dagre' | 'grid-budget' | 'grid-layout-error';
export interface ArchitectureGraph {
  nodes: ArchitectureNode[];
  edges: ArchitectureEdge[];
  layoutMode: LayoutMode;
  /** Omitted for the legacy left-to-right model. */
  direction?: LayoutDirection;
}

function gridPositions(
  nodes: readonly GraphNodeSummary[],
  direction: LayoutDirection,
): Map<string, GraphPoint> {
  const columns = Math.max(1, Math.ceil(Math.sqrt(nodes.length)));
  return new Map(
    nodes.map((node, index) => [
      node.id,
      {
        x:
          GAP +
          (direction === 'LR' ? index % columns : Math.floor(index / columns)) *
            (GRAPH_NODE_WIDTH + GAP),
        y:
          GAP +
          (direction === 'LR' ? Math.floor(index / columns) : index % columns) *
            (GRAPH_NODE_HEIGHT + GAP),
      },
    ]),
  );
}

function dagrePositions(
  nodes: readonly GraphNodeSummary[],
  edges: readonly GraphAggregatedEdge[],
  direction: LayoutDirection,
): Map<string, GraphPoint> {
  const graph = new Graph<GraphLabel, NodeLabel, EdgeLabel>({
    directed: true,
    multigraph: false,
    compound: false,
  });
  graph.setGraph({
    rankdir: direction,
    ranker: 'longest-path',
    nodesep: GAP,
    ranksep: 96,
    marginx: GAP,
    marginy: GAP,
  });
  graph.setDefaultEdgeLabel(() => ({}));
  for (const node of nodes)
    graph.setNode(node.id, { width: GRAPH_NODE_WIDTH, height: GRAPH_NODE_HEIGHT });
  for (const edge of edges) {
    // Recursive calls do not constrain rank. They remain in the renderer model.
    if (!edge.isSelfEdge)
      graph.setEdge(edge.sourceNodeId, edge.targetNodeId, { weight: 1, minlen: 1 });
  }
  layout(graph, { disableOptimalOrderHeuristic: true });
  const positions = new Map<string, GraphPoint>();
  for (const node of nodes) {
    const { x, y } = graph.node(node.id);
    if (x === undefined || y === undefined || !Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error('Invalid graph layout coordinates.');
    }
    positions.set(node.id, { x: x - GRAPH_NODE_WIDTH / 2, y: y - GRAPH_NODE_HEIGHT / 2 });
  }
  // The quadratic check is bounded by DAGRE_NODE_LIMIT. Reject overlapping boxes.
  const placed = [...positions.values()];
  for (const [i, a] of placed.entries()) {
    for (const b of placed.slice(i + 1)) {
      if (Math.abs(a.x - b.x) < GRAPH_NODE_WIDTH && Math.abs(a.y - b.y) < GRAPH_NODE_HEIGHT) {
        throw new Error('Overlapping graph layout coordinates.');
      }
    }
  }
  return positions;
}

/** Input has already passed the graph HTTP contract. Recheck topology before layout. */
export function buildArchitectureGraph(
  response: RepositoryGraphViewResponse,
  direction: LayoutDirection = 'LR',
): ArchitectureGraph {
  const nodes = [...response.nodes].sort(compareGraphNodeSummaries);
  const edges = response.edges
    .map((edge) => ({ ...edge, edgeTypes: sortEdgeTypesCanonical(edge.edgeTypes) }))
    .sort(compareGraphAggregatedEdges);
  const ids = new Set(nodes.map((node) => node.id));
  if (
    ids.size !== nodes.length ||
    response.counts.returnedNodes !== nodes.length ||
    response.counts.returnedEdges !== edges.length
  ) {
    throw new Error('Inconsistent graph topology.');
  }
  const pairs = new Set<string>();
  for (const edge of edges) {
    const id = `${edge.sourceNodeId}:${edge.targetNodeId}`;
    if (
      !ids.has(edge.sourceNodeId) ||
      !ids.has(edge.targetNodeId) ||
      pairs.has(id) ||
      edge.isSelfEdge !== (edge.sourceNodeId === edge.targetNodeId)
    ) {
      throw new Error('Inconsistent graph topology.');
    }
    pairs.add(id);
  }
  if (nodes.length === 0)
    return {
      nodes: [],
      edges: [],
      layoutMode: 'empty',
      ...(direction === 'TB' ? { direction } : {}),
    };
  let positions: Map<string, GraphPoint>;
  let layoutMode: LayoutMode;
  if (nodes.length > DAGRE_NODE_LIMIT || edges.length > DAGRE_EDGE_LIMIT) {
    positions = gridPositions(nodes, direction);
    layoutMode = 'grid-budget';
  } else {
    try {
      positions = dagrePositions(nodes, edges, direction);
      layoutMode = 'dagre';
    } catch {
      positions = gridPositions(nodes, direction);
      layoutMode = 'grid-layout-error';
    }
  }
  return {
    layoutMode,
    ...(direction === 'TB' ? { direction } : {}),
    nodes: nodes.map((node): ArchitectureNode => {
      const position = positions.get(node.id);
      if (position === undefined) throw new Error('Missing graph layout position.');
      return {
        id: node.id,
        type: 'archon-node',
        position,
        width: GRAPH_NODE_WIDTH,
        height: GRAPH_NODE_HEIGHT,
        draggable: false,
        connectable: false,
        deletable: false,
        ariaLabel: `${node.nodeType}: ${node.qualifiedName}`,
        data: { summary: { ...node } },
      };
    }),
    edges: edges.map((edge): ArchitectureEdge => ({
      id: `${edge.sourceNodeId}:${edge.targetNodeId}`,
      type: 'archon-dependency',
      source: edge.sourceNodeId,
      target: edge.targetNodeId,
      animated: false,
      deletable: false,
      reconnectable: false,
      markerEnd: { type: 'arrowclosed' },
      ariaLabel: `${edge.edgeTypes.join(' and ')}: ${edge.importEdgeCount} imports, ${edge.callEdgeCount} calls`,
      data: { summary: edge },
    })),
  };
}
