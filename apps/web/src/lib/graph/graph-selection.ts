import type { GraphAggregatedEdge, GraphNodeSummary } from '@archon/shared/browser';

export interface GraphSelectionInput {
  readonly nodes: readonly Pick<GraphNodeSummary, 'id'>[];
  readonly edges: readonly Pick<
    GraphAggregatedEdge,
    'sourceNodeId' | 'targetNodeId' | 'isSelfEdge'
  >[];
}

export type NodeSelectionRole =
  'neutral' | 'selected' | 'incoming' | 'outgoing' | 'reciprocal' | 'unrelated';
export type EdgeSelectionRole = 'neutral' | 'incoming' | 'outgoing' | 'self' | 'unrelated';

export interface GraphSelection {
  readonly selectedNodeId: string | null;
  readonly nodeRoles: ReadonlyMap<string, NodeSelectionRole>;
  readonly edgeRoles: ReadonlyMap<string, EdgeSelectionRole>;
  readonly incomingNeighborCount: number;
  readonly outgoingNeighborCount: number;
  readonly selfEdgeCount: number;
}

/** Direct relationships in the current validated projection only, not repository-wide degrees. */
export function deriveGraphSelection(
  graph: GraphSelectionInput,
  requestedNodeId: string | null,
): GraphSelection {
  const ids = new Set(graph.nodes.map((node) => node.id));
  if (ids.size !== graph.nodes.length) throw new Error('Inconsistent selection topology.');
  const selectedNodeId =
    requestedNodeId !== null && ids.has(requestedNodeId) ? requestedNodeId : null;
  const incoming = new Set<string>();
  const outgoing = new Set<string>();
  const edgeRoles = new Map<string, EdgeSelectionRole>();
  let selfEdgeCount = 0;

  for (const edge of graph.edges) {
    const { sourceNodeId: source, targetNodeId: target, isSelfEdge } = edge;
    // Same directed-pair identity as graph-layout.ts. Endpoints are canonical UUIDs.
    const key = `${source}:${target}`;
    if (
      !ids.has(source) ||
      !ids.has(target) ||
      edgeRoles.has(key) ||
      isSelfEdge !== (source === target)
    ) {
      throw new Error('Inconsistent selection topology.');
    }
    let role: EdgeSelectionRole = selectedNodeId === null ? 'neutral' : 'unrelated';
    if (selectedNodeId !== null) {
      if (source === selectedNodeId && target === selectedNodeId) {
        role = 'self';
        selfEdgeCount++;
      } else if (target === selectedNodeId) {
        role = 'incoming';
        incoming.add(source);
      } else if (source === selectedNodeId) {
        role = 'outgoing';
        outgoing.add(target);
      }
    }
    edgeRoles.set(key, role);
  }

  const nodeRoles = new Map<string, NodeSelectionRole>();
  for (const id of ids) {
    let role: NodeSelectionRole = 'unrelated';
    if (selectedNodeId === null) role = 'neutral';
    else if (id === selectedNodeId) role = 'selected';
    else if (incoming.has(id) && outgoing.has(id)) role = 'reciprocal';
    else if (incoming.has(id)) role = 'incoming';
    else if (outgoing.has(id)) role = 'outgoing';
    nodeRoles.set(id, role);
  }

  return {
    selectedNodeId,
    nodeRoles,
    edgeRoles,
    incomingNeighborCount: incoming.size,
    outgoingNeighborCount: outgoing.size,
    selfEdgeCount,
  };
}
