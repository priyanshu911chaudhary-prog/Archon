import { describe, expect, it } from 'vitest';
import type { GraphAggregatedEdge } from '@archon/shared/browser';
import { deriveGraphSelection, type GraphSelectionInput } from './graph-selection';

function id(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function edge(source: number, target: number): GraphAggregatedEdge {
  return {
    sourceNodeId: id(source),
    targetNodeId: id(target),
    edgeTypes: ['IMPORTS'],
    importEdgeCount: 1,
    callEdgeCount: 0,
    distinctCallPairs: 0,
    minCallSiteLine: null,
    isSelfEdge: source === target,
  };
}

function graph(nodes: number[], pairs: [number, number][]): GraphSelectionInput {
  return { nodes: nodes.map((n) => ({ id: id(n) })), edges: pairs.map(([a, b]) => edge(a, b)) };
}

function key(source: number, target: number): string {
  return `${id(source)}:${id(target)}`;
}

describe('direct graph selection', () => {
  it('returns neutral roles when no node is selected', () => {
    const result = deriveGraphSelection(graph([1, 2], [[1, 2]]), null);
    expect(result.selectedNodeId).toBeNull();
    expect([...result.nodeRoles.values()]).toEqual(['neutral', 'neutral']);
    expect(result.edgeRoles.get(key(1, 2))).toBe('neutral');
    expect(result.incomingNeighborCount).toBe(0);
    expect(result.outgoingNeighborCount).toBe(0);
  });

  it('clears absent selections and handles an empty projection', () => {
    const stale = deriveGraphSelection(graph([1, 2], [[1, 2]]), id(3));
    expect(stale.selectedNodeId).toBeNull();
    expect(stale.nodeRoles.get(id(1))).toBe('neutral');
    expect(stale.edgeRoles.get(key(1, 2))).toBe('neutral');
    const empty = deriveGraphSelection(graph([], []), id(1));
    expect(empty.selectedNodeId).toBeNull();
    expect(empty.nodeRoles.size).toBe(0);
    expect(empty.edgeRoles.size).toBe(0);
  });

  it('classifies direct incoming and outgoing edges without transitive propagation', () => {
    const result = deriveGraphSelection(
      graph(
        [1, 2, 3, 4, 5],
        [
          [2, 1],
          [1, 3],
          [4, 2],
          [3, 5],
          [2, 3],
        ],
      ),
      id(1),
    );
    expect([...result.nodeRoles.values()]).toEqual([
      'selected',
      'incoming',
      'outgoing',
      'unrelated',
      'unrelated',
    ]);
    expect([...result.edgeRoles.values()]).toEqual([
      'incoming',
      'outgoing',
      'unrelated',
      'unrelated',
      'unrelated',
    ]);
    expect(result.incomingNeighborCount).toBe(1);
    expect(result.outgoingNeighborCount).toBe(1);
  });

  it('classifies reciprocal peers while keeping both edge directions distinct', () => {
    const result = deriveGraphSelection(
      graph(
        [1, 2],
        [
          [1, 2],
          [2, 1],
        ],
      ),
      id(1),
    );
    expect(result.nodeRoles.get(id(2))).toBe('reciprocal');
    expect(result.edgeRoles.get(key(1, 2))).toBe('outgoing');
    expect(result.edgeRoles.get(key(2, 1))).toBe('incoming');
    expect(result.incomingNeighborCount).toBe(1);
    expect(result.outgoingNeighborCount).toBe(1);
  });

  it('treats a selected self-edge separately and excludes it from peer counts', () => {
    const result = deriveGraphSelection(
      graph(
        [1, 2],
        [
          [1, 1],
          [2, 2],
          [2, 1],
        ],
      ),
      id(1),
    );
    expect(result.nodeRoles.get(id(1))).toBe('selected');
    expect(result.edgeRoles.get(key(1, 1))).toBe('self');
    expect(result.edgeRoles.get(key(2, 2))).toBe('unrelated');
    expect(result.selfEdgeCount).toBe(1);
    expect(result.incomingNeighborCount).toBe(1);
    expect(result.outgoingNeighborCount).toBe(0);
  });

  it('counts mixed aggregated dependencies as a single visible neighbor', () => {
    const mixed: GraphAggregatedEdge = {
      ...edge(1, 2),
      edgeTypes: ['IMPORTS', 'CALLS'],
      importEdgeCount: 3,
      callEdgeCount: 7,
      distinctCallPairs: 4,
    };
    const result = deriveGraphSelection({ nodes: graph([1, 2], []).nodes, edges: [mixed] }, id(1));
    expect(result.outgoingNeighborCount).toBe(1);
    expect(result.edgeRoles.size).toBe(1);
  });

  it('selects isolated nodes without fabricating dependencies', () => {
    const result = deriveGraphSelection(graph([1, 2], []), id(1));
    expect(result.nodeRoles.get(id(1))).toBe('selected');
    expect(result.nodeRoles.get(id(2))).toBe('unrelated');
    expect(result.edgeRoles.size).toBe(0);
    expect(result.incomingNeighborCount).toBe(0);
    expect(result.outgoingNeighborCount).toBe(0);
    expect(result.selfEdgeCount).toBe(0);
  });

  it('recomputes selection without mutating input or prior results', () => {
    const input = graph([1, 2], [[1, 2]]);
    Object.freeze(input.nodes);
    Object.freeze(input.edges);
    for (const node of input.nodes) Object.freeze(node);
    for (const item of input.edges) Object.freeze(item);
    const first = deriveGraphSelection(input, id(1));
    const second = deriveGraphSelection(input, id(2));
    expect(first.nodeRoles.get(id(1))).toBe('selected');
    expect(first.edgeRoles.get(key(1, 2))).toBe('outgoing');
    expect(second.edgeRoles.get(key(1, 2))).toBe('incoming');
    expect(deriveGraphSelection(input, null).edgeRoles.get(key(1, 2))).toBe('neutral');
  });

  it('assigns identical roles regardless of input ordering', () => {
    const input = graph(
      [1, 2, 3],
      [
        [1, 2],
        [2, 1],
        [3, 1],
      ],
    );
    expect(
      deriveGraphSelection(
        { nodes: [...input.nodes].reverse(), edges: [...input.edges].reverse() },
        id(1),
      ),
    ).toEqual(deriveGraphSelection(input, id(1)));
  });

  it('rejects duplicate nodes and missing endpoints even without selection', () => {
    expect(() => deriveGraphSelection(graph([1, 1], []), null)).toThrow(
      'Inconsistent selection topology.',
    );
    expect(() => deriveGraphSelection(graph([1], [[1, 2]]), null)).toThrow(
      'Inconsistent selection topology.',
    );
  });

  it('rejects duplicate directed pairs and inconsistent self-edge flags', () => {
    expect(() =>
      deriveGraphSelection(
        graph(
          [1, 2],
          [
            [1, 2],
            [1, 2],
          ],
        ),
        id(1),
      ),
    ).toThrow('Inconsistent selection topology.');
    expect(() =>
      deriveGraphSelection(
        { nodes: graph([1], []).nodes, edges: [{ ...edge(1, 1), isSelfEdge: false }] },
        id(1),
      ),
    ).toThrow('Inconsistent selection topology.');
  });

  it('retains every node and edge in the 500-node 1000-edge fixture', () => {
    const nodes = Array.from({ length: 500 }, (_, i) => i + 1);
    const pairs: [number, number][] = nodes.flatMap((n): [number, number][] => [
      [n, (n % 500) + 1],
      [n, ((n + 1) % 500) + 1],
    ]);
    const result = deriveGraphSelection(graph(nodes, pairs), id(1));
    expect(result.nodeRoles.size).toBe(500);
    expect(result.edgeRoles.size).toBe(1000);
    expect(result.incomingNeighborCount).toBe(2);
    expect(result.outgoingNeighborCount).toBe(2);
    expect(result.selfEdgeCount).toBe(0);
  });
});
