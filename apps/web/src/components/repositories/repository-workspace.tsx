'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { GRAPH_ZOOM_LEVELS, type RepositoryGraphViewResponse } from '@archon/shared/browser';
import { useMemo, useReducer, useRef, useState, type ReactElement } from 'react';
import { ApiClientError } from '@/lib/api/client';
import { repositoryGraphQuery } from '@/lib/api/graph-queries';
import { GraphCanvas } from '@/lib/graph/graph-canvas';
import { buildArchitectureGraph, type LayoutDirection } from '@/lib/graph/graph-layout';
import {
  canDrillGraphNode,
  createGraphNavigation,
  navigationGraphOptions,
  navigationViewKey,
  reduceGraphNavigation,
  type GraphLocation,
  type GraphNavigationAction,
  type GraphNavigationState,
} from '@/lib/graph/graph-navigation';
import { useApiSession } from '@/providers/api-session-provider';
import { NodeInspector } from '@/components/repositories/node-inspector';
import type { GraphCanvasSelection } from '@/lib/graph/graph-canvas';

const PREVIEW_LIMIT = 100;
const buttonClass =
  'rounded-md border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-800 hover:bg-slate-100 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900';

function ConfirmedGraphCanvas({
  graph,
  nodeIds,
  onDrill,
  selection,
}: {
  readonly graph: RepositoryGraphViewResponse;
  readonly nodeIds: ReadonlySet<string>;
  readonly onDrill: (nodeId: string) => void;
  readonly selection: GraphCanvasSelection;
}): ReactElement {
  const [direction, setDirection] = useState<LayoutDirection>('LR');
  const model = useMemo(() => buildArchitectureGraph(graph, direction), [graph, direction]);
  return (
    <>
      <fieldset className="flex flex-wrap items-center gap-2">
        <legend className="text-sm font-semibold">Layout direction</legend>
        <button
          type="button"
          className={buttonClass}
          aria-pressed={direction === 'LR'}
          onClick={() => {
            setDirection('LR');
          }}
        >
          Left to right
        </button>
        <button
          type="button"
          className={buttonClass}
          aria-pressed={direction === 'TB'}
          onClick={() => {
            setDirection('TB');
          }}
        >
          Top to bottom
        </button>
      </fieldset>
      <GraphCanvas
        model={model}
        navigation={{ nodeIds, onExplore: onDrill }}
        selection={selection}
      />
    </>
  );
}

function GraphSummary({
  graph,
  state,
  onDrill,
  isCurrent,
}: {
  readonly graph: RepositoryGraphViewResponse;
  readonly state: GraphNavigationState;
  readonly onDrill: (nodeId: string) => void;
  readonly isCurrent: () => boolean;
}): ReactElement {
  const [requestedNodeId, setRequestedNodeId] = useState<string | null>(null);
  const visibleIds = useMemo(() => new Set(graph.nodes.map((node) => node.id)), [graph]);
  const selectedNodeId =
    requestedNodeId !== null && visibleIds.has(requestedNodeId) ? requestedNodeId : null;
  function select(nodeId: string | null): void {
    if (!isCurrent() || (nodeId !== null && !visibleIds.has(nodeId))) return;
    setRequestedNodeId(nodeId);
  }
  const nodeIds = useMemo(
    () =>
      new Set(
        graph.nodes
          .filter((node) => canDrillGraphNode(state, graph, node.id))
          .map((node) => node.id),
      ),
    [graph, state],
  );
  return (
    <div className="space-y-4">
      <h2 className="text-xl font-semibold break-all">
        {graph.repository.owner}/{graph.repository.name}
      </h2>
      <p>
        Persisted graph confirmed by the API. This view describes the analyzed snapshot, not the
        current GitHub branch.
      </p>
      <dl className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
        <div>
          <dt>Analyzed commit</dt>
          <dd className="font-mono break-all">{graph.repository.commitSha}</dd>
        </div>
        <div>
          <dt>Supported files analyzed</dt>
          <dd>{graph.repository.fileCount}</dd>
        </div>
        <div>
          <dt>Skipped files</dt>
          <dd>{graph.repository.skippedFilesCount}</dd>
        </div>
        <div>
          <dt>Visible nodes</dt>
          <dd>{graph.counts.returnedNodes}</dd>
        </div>
        <div>
          <dt>Visible aggregated edges</dt>
          <dd>{graph.counts.returnedEdges}</dd>
        </div>
        <div>
          <dt>Hub threshold</dt>
          <dd>{graph.view.hubThreshold}</dd>
        </div>
      </dl>
      {graph.repository.emptyJsTs ? (
        <p>No supported JavaScript or TypeScript files were found in this verified snapshot.</p>
      ) : graph.nodes.length === 0 ? (
        <p>No nodes in this graph view. This does not establish that the repository is empty.</p>
      ) : (
        <>
          <ConfirmedGraphCanvas
            graph={graph}
            nodeIds={nodeIds}
            onDrill={onDrill}
            selection={{ selectedNodeId, onSelect: select }}
          />
          {selectedNodeId !== null && (
            <NodeInspector
              repoId={graph.repository.repoId}
              nodeId={selectedNodeId}
              hubThreshold={graph.view.hubThreshold}
            />
          )}
          <section aria-label="Graph node preview" className="space-y-2">
            <h3 className="font-semibold">Graph node preview</h3>
            <p className="text-sm">
              Showing {Math.min(PREVIEW_LIMIT, graph.nodes.length)} of {graph.nodes.length} nodes in
              the complete API view. Select a node to inspect its metadata, or explore a folder or
              file scope.
            </p>
            <ul className="divide-y divide-slate-200 rounded-md border border-slate-200">
              {graph.nodes.slice(0, PREVIEW_LIMIT).map((node) => (
                <li key={node.id} className="flex flex-wrap items-center justify-between gap-2 p-3">
                  <span className="min-w-0 break-all">
                    {node.name}{' '}
                    <span className="text-sm text-slate-600">
                      ({node.nodeType}) · {node.filePath}
                    </span>
                  </span>
                  <button
                    type="button"
                    className={buttonClass}
                    aria-label={`Select ${node.qualifiedName} from preview`}
                    aria-pressed={selectedNodeId === node.id}
                    onClick={() => {
                      select(node.id);
                    }}
                  >
                    Select
                  </button>
                  {nodeIds.has(node.id) && (
                    <button
                      type="button"
                      className={buttonClass}
                      onClick={() => {
                        onDrill(node.id);
                      }}
                    >
                      Explore {node.filePath}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </section>
        </>
      )}
    </div>
  );
}

function GraphView({
  state,
  onNavigate,
}: {
  readonly state: GraphNavigationState;
  readonly onNavigate: (action: GraphNavigationAction) => void;
}): ReactElement {
  const { client } = useApiSession();
  const queryClient = useQueryClient();
  const options = repositoryGraphQuery(client, state.repoId, navigationGraphOptions(state));
  const query = useQuery(options);
  function isCurrent(graph: RepositoryGraphViewResponse, updatedAt: number): boolean {
    const current = queryClient.getQueryState(options.queryKey);
    return (
      current?.status === 'success' &&
      current.fetchStatus === 'idle' &&
      current.data === graph &&
      current.dataUpdatedAt === updatedAt
    );
  }
  function drill(graph: RepositoryGraphViewResponse, nodeId: string): void {
    if (!isCurrent(graph, query.dataUpdatedAt) || !canDrillGraphNode(state, graph, nodeId)) return;
    onNavigate({ type: 'drill', revision: state.revision, graph, nodeId });
  }
  return (
    <section
      aria-label="Repository graph results"
      className="space-y-4 rounded-xl border border-slate-200 bg-white p-4 sm:p-6"
    >
      <button
        type="button"
        className={buttonClass}
        disabled={query.isFetching}
        onClick={() => {
          void query.refetch();
        }}
      >
        Refresh graph
      </button>
      {query.isFetching || query.isPending ? (
        <p role="status">Checking current graph availability…</p>
      ) : query.isError ? (
        <div role="alert" id="graph-error" className="space-y-2">
          <p>
            {query.error instanceof ApiClientError
              ? query.error.message
              : 'Unable to verify the repository graph.'}
          </p>
          <p>
            Current graph availability could not be confirmed. Choose a narrower view or refresh
            when appropriate. No repository submission was made.
          </p>
        </div>
      ) : (
        <GraphSummary
          key={JSON.stringify([client.origin, query.dataUpdatedAt])}
          graph={query.data}
          state={state}
          isCurrent={() => isCurrent(query.data, query.dataUpdatedAt)}
          onDrill={(nodeId) => {
            drill(query.data, nodeId);
          }}
        />
      )}
    </section>
  );
}

function locationLabel(location: GraphLocation): string {
  return location.scope === null
    ? `All ${location.level}s`
    : `${location.level}: ${location.scope.label}`;
}

function NavigationWorkspace({ repoId }: { readonly repoId: string }): ReactElement {
  const [state, dispatch] = useReducer(reduceGraphNavigation, repoId, createGraphNavigation);
  const navigationHeadingRef = useRef<HTMLHeadingElement>(null);
  const { level, scope } = state.location;
  function navigate(action: GraphNavigationAction): void {
    dispatch(action);
    if (
      action.type === 'drill' ||
      action.type === 'back' ||
      action.type === 'history' ||
      action.type === 'clear-scope'
    )
      navigationHeadingRef.current?.focus();
  }
  return (
    <div className="space-y-4">
      <nav
        aria-label="Graph navigation history"
        className="space-y-2 rounded-xl border border-slate-200 bg-white p-4"
      >
        <h2
          ref={navigationHeadingRef}
          tabIndex={-1}
          className="font-semibold focus-visible:outline-2 focus-visible:outline-offset-2"
        >
          Graph navigation
        </h2>
        <p className="text-sm text-slate-600">Visited graph views, not repository ancestry.</p>
        <button
          type="button"
          className={buttonClass}
          disabled={state.history.length === 0}
          onClick={() => {
            navigate({ type: 'back' });
          }}
        >
          Back to previous view
        </button>
        <ol className="flex flex-wrap items-center gap-2 text-sm">
          {state.history.map((location, index) => {
            const occurrence = state.history
              .slice(0, index)
              .filter(
                (previous) =>
                  previous.level === location.level && previous.scope?.id === location.scope?.id,
              ).length;
            return (
              <li
                key={JSON.stringify([location.level, location.scope?.id ?? null, occurrence])}
                className="min-w-0"
              >
                <button
                  type="button"
                  className={`${buttonClass} break-all`}
                  aria-label={`Return to visit ${index + 1}: ${locationLabel(location)}`}
                  onClick={() => {
                    navigate({ type: 'history', index });
                  }}
                >
                  {locationLabel(location)}
                </button>
              </li>
            );
          })}
          <li aria-current="location" className="break-all font-semibold">
            {locationLabel(state.location)}
          </li>
        </ol>
      </nav>
      <fieldset className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 bg-white p-4">
        <legend className="font-semibold">Graph view</legend>
        {GRAPH_ZOOM_LEVELS.map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={level === value}
            className={buttonClass}
            onClick={() => {
              navigate({ type: 'projection', level: value });
            }}
          >
            {value}
          </button>
        ))}
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={state.includeImports}
            onChange={(event) => {
              navigate({ type: 'imports', value: event.currentTarget.checked });
            }}
          />{' '}
          Include imports
        </label>
        {scope !== null && (
          <>
            <span className="break-all">Scope: {scope.label}</span>
            <button
              type="button"
              className={buttonClass}
              onClick={() => {
                navigate({ type: 'clear-scope' });
              }}
            >
              Clear scope
            </button>
          </>
        )}
      </fieldset>
      <GraphView
        key={`${navigationViewKey(state)}:${state.revision}`}
        state={state}
        onNavigate={navigate}
      />
    </div>
  );
}

export function RepositoryWorkspace({ repoId }: { readonly repoId: string }): ReactElement {
  return <NavigationWorkspace key={repoId} repoId={repoId} />;
}
