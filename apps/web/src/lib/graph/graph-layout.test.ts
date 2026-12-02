import { describe, expect, it } from 'vitest';
import type {
  GraphNodeSummary,
  GraphAggregatedEdge,
  RepositoryGraphViewResponse,
} from '@archon/shared/browser';
import {
  buildArchitectureGraph,
  DAGRE_NODE_LIMIT,
  DAGRE_EDGE_LIMIT,
  GRAPH_NODE_WIDTH,
  GRAPH_NODE_HEIGHT,
  type ArchitectureGraph,
} from './graph-layout';

function id(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}
function node(n: number, overrides: Partial<GraphNodeSummary> = {}): GraphNodeSummary {
  return {
    id: id(n),
    nodeType: 'file',
    name: `file${n}.ts`,
    qualifiedName: `src/file${n}.ts`,
    filePath: `src/file${n}.ts`,
    parentNodeId: null,
    isExported: false,
    startLine: null,
    endLine: null,
    inDegreeDistinct: 0,
    rawIncomingEdgeCount: 0,
    distinctImporterCount: 0,
    distinctCallerCount: 0,
    dependentFileCount: 0,
    isHub: false,
    isFileRollupHub: false,
    ...overrides,
  };
}
function edge(
  a: number,
  b: number,
  overrides: Partial<GraphAggregatedEdge> = {},
): GraphAggregatedEdge {
  return {
    sourceNodeId: id(a),
    targetNodeId: id(b),
    edgeTypes: ['IMPORTS'],
    importEdgeCount: 1,
    callEdgeCount: 0,
    distinctCallPairs: 0,
    minCallSiteLine: null,
    isSelfEdge: a === b,
    ...overrides,
  };
}
function response(
  nodes: GraphNodeSummary[],
  edges: GraphAggregatedEdge[],
): RepositoryGraphViewResponse {
  return {
    repository: {
      repoId: id(9000),
      owner: 'fixture',
      name: 'repo',
      commitSha: 'a'.repeat(40),
      defaultBranch: 'main',
      status: 'ready',
      fileCount: nodes.length,
      skippedFilesCount: 0,
      emptyJsTs: nodes.length === 0,
      graphPersistedAt: '2026-12-01T00:00:00.000Z',
    },
    view: {
      level: 'file',
      scopeNodeId: null,
      scopeFilePath: null,
      includeImports: true,
      hubThreshold: 30,
      complete: true,
    },
    counts: { returnedNodes: nodes.length, returnedEdges: edges.length },
    nodes,
    edges,
  };
}
function expectFiniteNonOverlapping(model: ArchitectureGraph): void {
  for (const [i, a] of model.nodes.entries()) {
    expect(Number.isFinite(a.position.x) && Number.isFinite(a.position.y)).toBe(true);
    expect(a.width).toBe(GRAPH_NODE_WIDTH);
    expect(a.height).toBe(GRAPH_NODE_HEIGHT);
    for (const b of model.nodes.slice(i + 1)) {
      expect(
        Math.abs(a.position.x - b.position.x) >= GRAPH_NODE_WIDTH ||
          Math.abs(a.position.y - b.position.y) >= GRAPH_NODE_HEIGHT,
      ).toBe(true);
    }
  }
}
describe('deterministic architecture graph layout', () => {
  it('returns an explicit empty model for zero visible nodes', () => {
    expect(buildArchitectureGraph(response([], []))).toEqual({
      nodes: [],
      edges: [],
      layoutMode: 'empty',
    });
  });
  it('places a singleton without fabricating edges', () => {
    const model = buildArchitectureGraph(response([node(1)], []));
    expect(model.layoutMode).toBe('dagre');
    expect(model.nodes.map((n) => n.id)).toEqual([id(1)]);
    expect(model.edges).toEqual([]);
    expectFiniteNonOverlapping(model);
  });
  it('lays out directed dependencies left to right without reversing endpoints', () => {
    const model = buildArchitectureGraph(response([node(2), node(1)], [edge(1, 2)]));
    expect(model.layoutMode).toBe('dagre');
    expect(model.nodes[0]?.position.x).toBeLessThan(model.nodes[1]?.position.x ?? -1);
    expect(model.edges[0]).toMatchObject({
      id: `${id(1)}:${id(2)}`,
      source: id(1),
      target: id(2),
      markerEnd: { type: 'arrowclosed' },
    });
    expectFiniteNonOverlapping(model);
  });
  it('preserves mixed dependency counts and independent hub metadata', () => {
    const hub = node(1, {
      isHub: true,
      isFileRollupHub: false,
      inDegreeDistinct: 31,
      dependentFileCount: 2,
      parentNodeId: id(999),
    });
    const mixed = edge(2, 1, {
      edgeTypes: ['IMPORTS', 'CALLS'],
      importEdgeCount: 3,
      callEdgeCount: 7,
      distinctCallPairs: 4,
      minCallSiteLine: 19,
    });
    const model = buildArchitectureGraph(response([hub, node(2)], [mixed]));
    expect(model.nodes.find((n) => n.id === hub.id)?.data.summary).toEqual(hub);
    expect(model.nodes.find((n) => n.id === hub.id)?.parentId).toBeUndefined();
    expect(model.edges[0]?.data.summary).toEqual(mixed);
    expect(model.nodes[0]).toMatchObject({
      draggable: false,
      connectable: false,
      deletable: false,
    });
    expect(model.edges[0]).toMatchObject({
      animated: false,
      reconnectable: false,
      deletable: false,
    });
  });
  it('retains recursive calls reciprocal pairs and directed cycles', () => {
    const root = node(4);
    const nodes = [node(1), node(2), node(3)].map((n) => ({
      ...n,
      nodeType: 'function' as const,
      parentNodeId: root.id,
      filePath: root.filePath,
      dependentFileCount: null,
      isFileRollupHub: null,
    }));
    const call = (a: number, b: number) =>
      edge(a, b, {
        edgeTypes: ['CALLS'],
        importEdgeCount: 0,
        callEdgeCount: 1,
        distinctCallPairs: 1,
      });
    const graph = response(
      [...nodes, root],
      [call(1, 1), call(1, 2), call(2, 1), call(2, 3), call(3, 1)],
    );
    graph.view.level = 'function';
    graph.view.scopeNodeId = root.id;
    graph.view.scopeFilePath = root.filePath;
    const model = buildArchitectureGraph(graph);
    expect(model.layoutMode).toBe('dagre');
    expect(model.edges.map((e) => [e.source, e.target])).toEqual([
      [id(1), id(1)],
      [id(1), id(2)],
      [id(2), id(1)],
      [id(2), id(3)],
      [id(3), id(1)],
    ]);
    expect(model.edges[0]?.data.summary.isSelfEdge).toBe(true);
    expectFiniteNonOverlapping(model);
  });
  it('is deterministic across input permutations and repeated calls', () => {
    const nodes = [node(4), node(3), node(2), node(1)];
    const edges = [edge(4, 2), edge(1, 2), edge(2, 3)];
    const model = buildArchitectureGraph(response(nodes, edges));
    expect(model.layoutMode).toBe('dagre');
    expect(buildArchitectureGraph(response([...nodes].reverse(), [...edges].reverse()))).toEqual(
      model,
    );
    expect(buildArchitectureGraph(response(nodes, edges))).toEqual(model);
  });
  it('places disconnected components and isolated nodes without overlap', () => {
    const model = buildArchitectureGraph(
      response([node(1), node(2), node(3), node(4), node(5)], [edge(1, 2), edge(3, 4)]),
    );
    expect(model.layoutMode).toBe('dagre');
    expect(model.nodes).toHaveLength(5);
    expect(model.edges).toHaveLength(2);
    expectFiniteNonOverlapping(model);
  });
  it('uses a complete deterministic grid above the node layout budget', () => {
    const nodes = Array.from({ length: DAGRE_NODE_LIMIT + 1 }, (_, i) => node(i + 1));
    const edges = [edge(1, 2), edge(2, 1)];
    const model = buildArchitectureGraph(response(nodes, edges));
    expect(model.layoutMode).toBe('grid-budget');
    expect(model.nodes).toHaveLength(nodes.length);
    expect(model.edges).toHaveLength(edges.length);
    expect(buildArchitectureGraph(response([...nodes].reverse(), [...edges].reverse()))).toEqual(
      model,
    );
    expectFiniteNonOverlapping(model);
  });
  it('uses a complete grid above the edge layout budget', () => {
    const nodes = Array.from({ length: 17 }, (_, i) => node(i + 1));
    const edges = nodes.flatMap((_, i) =>
      nodes.flatMap((__, j) => (i === j ? [] : [edge(i + 1, j + 1)])),
    );
    expect(edges.length).toBeGreaterThan(DAGRE_EDGE_LIMIT);
    const model = buildArchitectureGraph(response(nodes, edges));
    expect(model.layoutMode).toBe('grid-budget');
    expect(model.edges).toHaveLength(edges.length);
    expect(new Set(model.edges.map((e) => e.id)).size).toBe(edges.length);
    expectFiniteNonOverlapping(model);
  });
  it('preserves the complete default server ceiling without invoking dense layout', () => {
    const nodes = Array.from({ length: 1500 }, (_, i) => node(i + 1));
    const edges = nodes.flatMap((_, i) => [
      edge(i + 1, ((i + 1) % 1500) + 1),
      edge(i + 1, ((i + 2) % 1500) + 1),
    ]);
    const model = buildArchitectureGraph(response(nodes, edges));
    expect(model.layoutMode).toBe('grid-budget');
    expect(model.nodes).toHaveLength(1500);
    expect(model.edges).toHaveLength(3000);
    expect(new Set(model.nodes.map((n) => `${n.position.x}:${n.position.y}`)).size).toBe(1500);
    expect(new Set(model.edges.map((e) => e.id)).size).toBe(3000);
  });
  it('rejects inconsistent counts duplicate identities and dangling endpoints', () => {
    const badCount = response([node(1)], []);
    badCount.counts.returnedNodes = 2;
    for (const bad of [
      badCount,
      response([node(1), node(1)], []),
      response([node(1)], [edge(1, 2)]),
      response([node(1), node(2)], [edge(1, 2), edge(1, 2)]),
      response([node(1)], [edge(1, 1, { isSelfEdge: false })]),
    ]) {
      expect(() => buildArchitectureGraph(bad)).toThrow('Inconsistent graph topology.');
    }
  });
  it('does not mutate input or share mutable summary objects with it', () => {
    const original = response(
      [node(2), node(1)],
      [edge(1, 2, { edgeTypes: ['CALLS', 'IMPORTS'], callEdgeCount: 2, distinctCallPairs: 1 })],
    );
    const before = JSON.stringify(original);
    const model = buildArchitectureGraph(original);
    expect(JSON.stringify(original)).toBe(before);
    const resultNode = model.nodes[0];
    const resultEdge = model.edges[0];
    if (resultNode === undefined || resultEdge === undefined)
      throw new Error('Missing test result.');
    resultNode.data.summary.name = 'changed';
    resultEdge.data.summary.edgeTypes.reverse();
    expect(JSON.stringify(original)).toBe(before);
  });
});

describe('explicit graph layout direction', () => {
  it('ranks a directed chain vertically without reversing dependencies or changing node dimensions', () => {
    const graph = response([node(1), node(2), node(3)], [edge(1, 2), edge(2, 3)]);
    const before = structuredClone(graph);
    const vertical = buildArchitectureGraph(graph, 'TB');
    const horizontal = buildArchitectureGraph(graph, 'LR');
    expect(vertical.direction).toBe('TB');
    expect(vertical.layoutMode).toBe('dagre');
    expect(vertical.nodes[0]?.position.y).toBeLessThan(vertical.nodes[1]?.position.y ?? -1);
    expect(vertical.nodes[1]?.position.y).toBeLessThan(vertical.nodes[2]?.position.y ?? -1);
    expect(vertical.edges).toEqual(horizontal.edges);
    expectFiniteNonOverlapping(vertical);
    expect(graph).toEqual(before);
  });
  it('preserves cyclic and recursive topology and is deterministic across vertical input permutations', () => {
    const nodes = [node(1), node(2), node(3)];
    const edges = [edge(1, 1), edge(1, 2), edge(2, 1), edge(2, 3)];
    const model = buildArchitectureGraph(response(nodes, edges), 'TB');
    expect(model.layoutMode).toBe('dagre');
    expect(model.edges.map((e) => [e.source, e.target])).toEqual([
      [id(1), id(1)],
      [id(1), id(2)],
      [id(2), id(1)],
      [id(2), id(3)],
    ]);
    expect(model).toEqual(
      buildArchitectureGraph(response([...nodes].reverse(), [...edges].reverse()), 'TB'),
    );
    expectFiniteNonOverlapping(model);
  });
  it('retains all nodes and edges in the vertical grid fallback', () => {
    const nodes = Array.from({ length: 500 }, (_, i) => node(i + 1));
    const edges = nodes.flatMap((_, i) => [
      edge(i + 1, ((i + 1) % 500) + 1),
      edge(i + 1, ((i + 2) % 500) + 1),
    ]);
    const graph = response(nodes, edges);
    const vertical = buildArchitectureGraph(graph, 'TB');
    const horizontal = buildArchitectureGraph(graph);
    expect(vertical.layoutMode).toBe('grid-budget');
    expect(vertical.direction).toBe('TB');
    expect(vertical.nodes).toHaveLength(500);
    expect(vertical.edges).toEqual(horizontal.edges);
    expect(vertical.nodes[1]?.position.x).toBe(vertical.nodes[0]?.position.x);
    expect(vertical.nodes[1]?.position.y).toBeGreaterThan(vertical.nodes[0]?.position.y ?? -1);
    expect(new Set(vertical.nodes.map((n) => `${n.position.x}:${n.position.y}`)).size).toBe(500);
    for (const n of vertical.nodes) {
      expect((n.position.x - 64) % (GRAPH_NODE_WIDTH + 64)).toBe(0);
      expect((n.position.y - 64) % (GRAPH_NODE_HEIGHT + 64)).toBe(0);
      expect(n.width).toBe(GRAPH_NODE_WIDTH);
      expect(n.height).toBe(GRAPH_NODE_HEIGHT);
    }
  });
});
