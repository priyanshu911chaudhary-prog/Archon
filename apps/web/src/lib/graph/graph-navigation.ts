import type {
  GraphNodeSummary,
  GraphZoomLevel,
  RepositoryGraphViewResponse,
} from '@archon/shared/browser';
import type { GraphViewOptions } from '@/lib/api/graph-contracts';

export const NAVIGATION_HISTORY_LIMIT = 32;

export interface GraphScope {
  readonly id: string;
  readonly label: string;
}

export interface GraphLocation {
  readonly level: GraphZoomLevel;
  readonly scope: GraphScope | null;
}

export interface GraphNavigationState {
  readonly repoId: string;
  readonly location: GraphLocation;
  readonly includeImports: boolean;
  readonly history: readonly GraphLocation[];
  readonly revision: number;
}

export type GraphNavigationAction =
  | { readonly type: 'projection'; readonly level: GraphZoomLevel }
  | { readonly type: 'imports'; readonly value: boolean }
  | { readonly type: 'clear-scope' }
  | { readonly type: 'back' }
  | { readonly type: 'history'; readonly index: number }
  | {
      readonly type: 'drill';
      readonly revision: number;
      readonly graph: RepositoryGraphViewResponse;
      readonly nodeId: string;
    };

export function createGraphNavigation(repoId: string): GraphNavigationState {
  return {
    repoId,
    location: { level: 'file', scope: null },
    includeImports: true,
    history: [],
    revision: 0,
  };
}

export function navigationGraphOptions(state: GraphNavigationState): GraphViewOptions {
  const { level, scope } = state.location;
  return {
    level,
    includeImports: state.includeImports,
    ...(scope === null ? {} : { scopeNodeId: scope.id }),
  };
}

export function navigationViewKey(state: GraphNavigationState): string {
  return JSON.stringify([
    state.repoId,
    state.location.level,
    state.includeImports,
    state.location.scope?.id ?? null,
  ]);
}

function navigate(state: GraphNavigationState, location: GraphLocation): GraphNavigationState {
  if (state.location.level === location.level && state.location.scope?.id === location.scope?.id)
    return state;
  return {
    ...state,
    location,
    history: [...state.history, state.location].slice(-NAVIGATION_HISTORY_LIMIT),
    revision: state.revision + 1,
  };
}

function restore(state: GraphNavigationState, index: number): GraphNavigationState {
  if (!Number.isInteger(index) || index < 0 || index >= state.history.length) return state;
  const location = state.history[index];
  if (location === undefined) return state;
  return {
    ...state,
    location,
    history: state.history.slice(0, index),
    revision: state.revision + 1,
  };
}

function matchesGraphView(
  state: GraphNavigationState,
  graph: RepositoryGraphViewResponse,
): boolean {
  return (
    graph.repository.repoId === state.repoId &&
    graph.view.level === state.location.level &&
    graph.view.scopeNodeId === (state.location.scope?.id ?? null) &&
    graph.view.includeImports === state.includeImports
  );
}

function isDrillableNode(state: GraphNavigationState, node: GraphNodeSummary): boolean {
  return (
    (node.nodeType === 'folder' && state.location.level === 'folder') ||
    (node.nodeType === 'file' && state.location.level !== 'function')
  );
}

/** Only the current confirmed response can supply a drill target. Callers must gate pending/error states. */
export function canDrillGraphNode(
  state: GraphNavigationState,
  graph: RepositoryGraphViewResponse,
  nodeId: string,
): boolean {
  if (!matchesGraphView(state, graph)) return false;
  const node = graph.nodes.find((item) => item.id === nodeId);
  return node !== undefined && isDrillableNode(state, node);
}

/** Linear-time derivation for the validated graph's unique node identities. */
export function deriveDrillableNodeIds(
  state: GraphNavigationState,
  graph: RepositoryGraphViewResponse,
): ReadonlySet<string> {
  const ids = new Set<string>();
  if (!matchesGraphView(state, graph)) return ids;
  for (const node of graph.nodes) {
    if (isDrillableNode(state, node)) ids.add(node.id);
  }
  return ids;
}

export function reduceGraphNavigation(
  state: GraphNavigationState,
  action: GraphNavigationAction,
): GraphNavigationState {
  switch (action.type) {
    case 'projection':
      return navigate(state, { level: action.level, scope: null });
    case 'imports':
      return action.value === state.includeImports
        ? state
        : { ...state, includeImports: action.value, revision: state.revision + 1 };
    case 'clear-scope':
      return navigate(state, { level: state.location.level, scope: null });
    case 'back':
      return restore(state, state.history.length - 1);
    case 'history':
      return restore(state, action.index);
    case 'drill': {
      if (
        action.revision !== state.revision ||
        !canDrillGraphNode(state, action.graph, action.nodeId)
      )
        return state;
      const node = action.graph.nodes.find((item) => item.id === action.nodeId);
      if (node === undefined) return state;
      return navigate(state, {
        level: node.nodeType === 'folder' ? 'file' : 'function',
        scope: { id: node.id, label: node.filePath },
      });
    }
  }
}
