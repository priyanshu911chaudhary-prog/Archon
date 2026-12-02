import { describe, expect, it, vi } from 'vitest';
import type { GraphNodeSummary, RepositoryGraphViewResponse } from '@archon/shared/browser';
import {
  createGraphNavigation,
  reduceGraphNavigation,
  navigationGraphOptions,
  navigationViewKey,
  canDrillGraphNode,
  deriveDrillableNodeIds,
  NAVIGATION_HISTORY_LIMIT,
  type GraphNavigationState,
} from './graph-navigation';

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
const repoId = id(9000);
const folder = node(1, {
  nodeType: 'folder',
  filePath: 'src',
  name: 'src',
  qualifiedName: 'src',
  dependentFileCount: null,
  isFileRollupHub: null,
});
const file = node(2, { parentNodeId: folder.id });
function graph(
  state: GraphNavigationState,
  nodes: GraphNodeSummary[],
): RepositoryGraphViewResponse {
  return {
    repository: {
      repoId: state.repoId,
      owner: 'fixture',
      name: 'repo',
      commitSha: 'a'.repeat(40),
      defaultBranch: 'main',
      status: 'ready',
      fileCount: 2,
      skippedFilesCount: 0,
      emptyJsTs: false,
      graphPersistedAt: '2026-12-01T00:00:00.000Z',
    },
    view: {
      level: state.location.level,
      scopeNodeId: state.location.scope?.id ?? null,
      scopeFilePath:
        state.location.level === 'function' ? (state.location.scope?.label ?? null) : null,
      includeImports: state.includeImports,
      hubThreshold: 30,
      complete: true,
    },
    counts: { returnedNodes: nodes.length, returnedEdges: 0 },
    nodes,
    edges: [],
  };
}
function drill(state: GraphNavigationState, node: GraphNodeSummary): GraphNavigationState {
  return reduceGraphNavigation(state, {
    type: 'drill',
    revision: state.revision,
    graph: graph(state, [node]),
    nodeId: node.id,
  });
}
function folderView(): GraphNavigationState {
  return reduceGraphNavigation(createGraphNavigation(repoId), {
    type: 'projection',
    level: 'folder',
  });
}
describe('semantic graph navigation', () => {
  it('starts with the existing unscoped file projection and default imports', () => {
    const state = createGraphNavigation(repoId);
    expect(navigationGraphOptions(state)).toEqual({ level: 'file', includeImports: true });
    expect(state.history).toEqual([]);
    expect(state.revision).toBe(0);
  });
  it('drills from a confirmed folder through file to function using authoritative UUIDs', () => {
    const scoped = drill(folderView(), folder);
    expect(navigationGraphOptions(scoped)).toEqual({
      level: 'file',
      includeImports: true,
      scopeNodeId: folder.id,
    });
    const functions = drill(scoped, file);
    expect(navigationGraphOptions(functions)).toEqual({
      level: 'function',
      includeImports: true,
      scopeNodeId: file.id,
    });
    expect(functions.location.scope?.label).toBe(file.filePath);
  });
  it('allows top-level files in folder projection to drill directly to functions', () => {
    expect(drill(folderView(), file).location).toEqual({
      level: 'function',
      scope: { id: file.id, label: file.filePath },
    });
  });
  it('rejects missing nodes and non-drillable function projection targets', () => {
    const state = createGraphNavigation(repoId);
    expect(canDrillGraphNode(state, graph(state, [file]), id(99))).toBe(false);
    const functions = drill(state, file);
    expect(drill(functions, file)).toBe(functions);
    expect(drill(functions, { ...file, nodeType: 'function' })).toBe(functions);
  });
  it('rejects responses for the wrong repository, projection, scope, or import filter', () => {
    const state = folderView();
    const response = graph(state, [folder]);
    const wrong = [
      { ...response, repository: { ...response.repository, repoId: id(9001) } },
      { ...response, view: { ...response.view, level: 'file' as const } },
      { ...response, view: { ...response.view, scopeNodeId: file.id } },
      { ...response, view: { ...response.view, includeImports: false } },
    ];
    for (const item of wrong)
      expect(
        reduceGraphNavigation(state, {
          type: 'drill',
          revision: state.revision,
          graph: item,
          nodeId: folder.id,
        }),
      ).toBe(state);
  });
  it('rejects obsolete activation revisions even after returning to the same location', () => {
    const state = folderView();
    const response = graph(state, [folder]);
    const back = reduceGraphNavigation(drill(state, folder), { type: 'back' });
    expect(navigationViewKey(back)).toBe(navigationViewKey(state));
    expect(
      reduceGraphNavigation(back, {
        type: 'drill',
        revision: state.revision,
        graph: response,
        nodeId: folder.id,
      }),
    ).toBe(back);
  });
  it('restores preceding locations without rolling back the global import filter', () => {
    const start = folderView();
    const scoped = drill(start, folder);
    const functions = drill(scoped, file);
    const filtered = reduceGraphNavigation(functions, { type: 'imports', value: false });
    const back = reduceGraphNavigation(filtered, { type: 'back' });
    expect(back.location).toEqual(scoped.location);
    expect(back.includeImports).toBe(false);
    expect(reduceGraphNavigation(back, { type: 'back' }).location).toEqual(start.location);
  });
  it('restores a visited history entry and discards the intervening locations', () => {
    const state = drill(drill(folderView(), folder), file);
    const restored = reduceGraphNavigation(state, { type: 'history', index: 1 });
    expect(restored.location).toEqual(folderView().location);
    expect(restored.history).toEqual([{ level: 'file', scope: null }]);
    for (const index of [-1, 1.5, 99, Number.NaN])
      expect(reduceGraphNavigation(state, { type: 'history', index })).toBe(state);
  });
  it('clears scope and allows explicit same-level projection reset', () => {
    const scoped = drill(createGraphNavigation(repoId), file);
    const cleared = reduceGraphNavigation(scoped, { type: 'clear-scope' });
    expect(cleared.location).toEqual({ level: 'function', scope: null });
    expect(reduceGraphNavigation(scoped, { type: 'projection', level: 'function' })).toEqual(
      cleared,
    );
  });
  it('treats identical projection, import filter, clear scope, and empty back as no-ops', () => {
    const state = createGraphNavigation(repoId);
    expect(reduceGraphNavigation(state, { type: 'projection', level: 'file' })).toBe(state);
    expect(reduceGraphNavigation(state, { type: 'imports', value: true })).toBe(state);
    expect(reduceGraphNavigation(state, { type: 'clear-scope' })).toBe(state);
    expect(reduceGraphNavigation(state, { type: 'back' })).toBe(state);
  });
  it('bounds history while keeping the most recent locations and monotonic revisions', () => {
    let state = createGraphNavigation(repoId);
    for (let i = 0; i < 100; i++)
      state = reduceGraphNavigation(state, {
        type: 'projection',
        level: i % 2 === 0 ? 'folder' : 'file',
      });
    expect(state.history).toHaveLength(NAVIGATION_HISTORY_LIMIT);
    expect(state.revision).toBe(100);
    for (let i = 0; i < NAVIGATION_HISTORY_LIMIT; i++)
      state = reduceGraphNavigation(state, { type: 'back' });
    expect(state.history).toEqual([]);
    expect(state.revision).toBe(132);
  });
  it('keeps inputs immutable and isolates repository, scope, and filter view keys', () => {
    const state = Object.freeze(createGraphNavigation(repoId));
    Object.freeze(state.location);
    Object.freeze(state.history);
    const response = graph(state, [file]);
    const snapshot = structuredClone(response);
    const scoped = reduceGraphNavigation(state, {
      type: 'drill',
      revision: state.revision,
      graph: response,
      nodeId: file.id,
    });
    expect(response).toEqual(snapshot);
    expect(scoped.location.scope).not.toBe(file);
    expect(
      new Set([
        navigationViewKey(state),
        navigationViewKey(scoped),
        navigationViewKey(createGraphNavigation(id(9001))),
        navigationViewKey(reduceGraphNavigation(state, { type: 'imports', value: false })),
      ]).size,
    ).toBe(4);
  });
});

describe('linear drill target derivation', () => {
  it('matches single-target eligibility across projections and scope and filter changes', () => {
    const start = createGraphNavigation(repoId);
    const folderState = folderView();
    const scoped = drill(folderState, folder);
    const functions = drill(scoped, file);
    const filtered = reduceGraphNavigation(scoped, { type: 'imports', value: false });
    const nodes = [folder, file, node(3, { nodeType: 'function' })];
    for (const state of [start, folderState, scoped, functions, filtered]) {
      const response = graph(state, nodes);
      expect([...deriveDrillableNodeIds(state, response)]).toEqual(
        nodes.filter((item) => canDrillGraphNode(state, response, item.id)).map((item) => item.id),
      );
    }
  });
  it('rejects mismatched repository projection scope and import filter before scanning nodes', () => {
    const state = folderView();
    const response = graph(state, [folder, file]);
    const mismatches = [
      { ...response, repository: { ...response.repository, repoId: id(9001) } },
      { ...response, view: { ...response.view, level: 'file' as const } },
      { ...response, view: { ...response.view, scopeNodeId: file.id } },
      { ...response, view: { ...response.view, includeImports: false } },
    ];
    for (const mismatch of mismatches) {
      expect(deriveDrillableNodeIds(state, mismatch).size).toBe(0);
    }
  });
  it('derives all 500 drillable file identities without repeated node searches', () => {
    const state = createGraphNavigation(repoId);
    const nodes = Array.from({ length: 500 }, (_, index) => node(index + 1));
    const response = graph(state, nodes);
    const snapshot = structuredClone(response);
    const find = vi.spyOn(nodes, 'find');
    try {
      expect([...deriveDrillableNodeIds(state, response)]).toEqual(nodes.map((item) => item.id));
      expect(find).not.toHaveBeenCalled();
    } finally {
      find.mockRestore();
    }
    expect(response).toEqual(snapshot);
  });
});
