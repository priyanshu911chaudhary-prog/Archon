'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { GRAPH_ZOOM_LEVELS, type RepositoryGraphViewResponse } from '@archon/shared/browser';
import {
  useCallback,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactElement,
  type RefObject,
} from 'react';
import { GraphGuide } from '@/components/ui/graph-guide';
import { ApiClientError } from '@/lib/api/client';
import { graphRecoveryGuidance } from '@/lib/api/graph-recovery';
import { repositoryGraphQuery } from '@/lib/api/graph-queries';
import { GraphCanvas } from '@/lib/graph/graph-canvas';
import { buildArchitectureGraph, type LayoutDirection } from '@/lib/graph/graph-layout';
import {
  canDrillGraphNode,
  createGraphNavigation,
  deriveDrillableNodeIds,
  navigationGraphOptions,
  navigationViewKey,
  reduceGraphNavigation,
  type GraphLocation,
  type GraphNavigationAction,
  type GraphNavigationState,
} from '@/lib/graph/graph-navigation';
import { useApiSession } from '@/providers/api-session-provider';
import { NodeInspector } from '@/components/repositories/node-inspector';
import { RiskReportPanel } from '@/components/repositories/risk-report-panel';
import { ChangeImpact } from '@/components/repositories/change-impact';
import { SearchPanel } from '@/components/repositories/search-panel';
import type { LifecycleRejection } from '@/components/repositories/source-evidence';
import type { GraphCanvasSelection } from '@/lib/graph/graph-canvas';

const PREVIEW_LIMIT = 100;
const buttonClass =
  'archon-control rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm font-medium text-slate-800 hover:bg-slate-100 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900';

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
  const navigation = useMemo(() => ({ nodeIds, onExplore: onDrill }), [nodeIds, onDrill]);
  return (
    <>
      <fieldset className="archon-layout-controls flex flex-wrap items-center gap-1">
        <legend className="text-xs font-semibold">Layout direction</legend>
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
      <GraphCanvas model={model} navigation={navigation} selection={selection} />
    </>
  );
}

function GraphNodePreview({
  graph,
  nodeIds,
  selectedNodeId,
  onSelect,
  onDrill,
  searchRef,
}: {
  readonly graph: RepositoryGraphViewResponse;
  readonly nodeIds: ReadonlySet<string>;
  readonly selectedNodeId: string | null;
  readonly onSelect: (nodeId: string) => void;
  readonly onDrill: (nodeId: string) => void;
  readonly searchRef: RefObject<HTMLInputElement | null>;
}): ReactElement {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const query = search.trim().toLowerCase();
  const matches = useMemo(() => {
    if (query === '') return graph.nodes;
    return graph.nodes.filter((node) =>
      [node.name, node.filePath, node.qualifiedName, node.nodeType].some((value) =>
        value.toLowerCase().includes(query),
      ),
    );
  }, [graph.nodes, query]);
  const pageCount = Math.max(1, Math.ceil(matches.length / PREVIEW_LIMIT));
  const currentPage = Math.min(page, pageCount - 1);
  const first = currentPage * PREVIEW_LIMIT;
  const visible = matches.slice(first, first + PREVIEW_LIMIT);
  return (
    <section aria-label="Graph node preview" className="archon-panel min-w-0 space-y-2">
      <h3 className="font-semibold">Graph node preview</h3>
      <label className="block space-y-1 text-sm font-medium">
        <span>Search graph nodes</span>
        <input
          ref={searchRef}
          type="search"
          value={search}
          className="block w-full min-w-0 rounded-md border border-slate-400 px-3 py-2 focus-visible:outline-2 focus-visible:outline-offset-2"
          placeholder="Name, path, qualified name or type"
          onChange={(event) => {
            setSearch(event.currentTarget.value);
            setPage(0);
          }}
        />
      </label>
      <p className="text-sm text-slate-600">
        Search and page through the confirmed graph locally. The canvas and selection are unchanged.
      </p>
      <p aria-live="polite" aria-atomic="true" className="text-sm">
        Showing {visible.length} of {matches.length} nodes
        {query === ''
          ? ' in the complete API view.'
          : ` matching the search (${String(graph.nodes.length)} total in the complete API view).`}{' '}
        Select a node to inspect its metadata, or explore a folder or file scope.
      </p>
      {matches.length === 0 ? (
        <p>No graph nodes match your search.</p>
      ) : (
        <ul className="archon-node-list divide-y divide-slate-200 rounded-md border border-slate-200">
          {visible.map((node) => (
            <li
              key={node.id}
              className="archon-node-row flex flex-wrap items-center justify-between gap-1.5 p-2"
            >
              <span className="min-w-0 basis-full break-all font-medium">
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
                  onSelect(node.id);
                }}
              >
                Select
              </button>
              {nodeIds.has(node.id) && (
                <button
                  type="button"
                  className={`${buttonClass} max-w-full break-all`}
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
      )}
      {pageCount > 1 && (
        <nav aria-label="Graph node preview pages" className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className={buttonClass}
            disabled={currentPage === 0}
            onClick={() => {
              setPage(currentPage - 1);
            }}
          >
            Previous nodes page
          </button>
          <span aria-live="polite" aria-atomic="true">
            Page {currentPage + 1} of {pageCount}
          </span>
          <button
            type="button"
            className={buttonClass}
            disabled={currentPage + 1 === pageCount}
            onClick={() => {
              setPage(currentPage + 1);
            }}
          >
            Next nodes page
          </button>
        </nav>
      )}
    </section>
  );
}

function GraphSummary({
  graph,
  state,
  onDrill,
  isCurrent,
  onUnavailable,
}: {
  readonly graph: RepositoryGraphViewResponse;
  readonly state: GraphNavigationState;
  readonly onDrill: (nodeId: string) => void;
  readonly isCurrent: () => boolean;
  readonly onUnavailable: LifecycleRejection;
}): ReactElement {
  const searchRef = useRef<HTMLInputElement>(null);
  const [requestedNodeId, setRequestedNodeId] = useState<string | null>(null);
  const [offViewSearchId, setOffViewSearchId] = useState<string | null>(null);
  const visibleIds = useMemo(() => new Set(graph.nodes.map((node) => node.id)), [graph]);
  const selectedNodeId =
    requestedNodeId !== null && visibleIds.has(requestedNodeId) ? requestedNodeId : null;
  const selectedTarget = graph.nodes.find((node) => node.id === selectedNodeId);
  const select = useCallback(
    (nodeId: string | null): void => {
      if (!isCurrent() || (nodeId !== null && !visibleIds.has(nodeId))) return;
      setOffViewSearchId(null);
      setRequestedNodeId(nodeId);
    },
    [isCurrent, visibleIds],
  );
  const selection = useMemo(() => ({ selectedNodeId, onSelect: select }), [selectedNodeId, select]);
  const nodeIds = useMemo(() => deriveDrillableNodeIds(state, graph), [graph, state]);
  return (
    <div className="space-y-2">
      <div className="archon-repository-toolbar flex flex-wrap items-center justify-between gap-1">
        <h2 className="text-base font-semibold break-all">
          {graph.repository.owner}/{graph.repository.name}
        </h2>
        <div className="archon-quick-actions flex flex-wrap items-center gap-1">
          <GraphGuide />
          <a className={buttonClass} href="#repository-search-panel">
            Find code
          </a>
          {!graph.repository.emptyJsTs && graph.nodes.length > 0 && (
            <button
              type="button"
              className={buttonClass}
              aria-label="Browse nodes without using the canvas"
              onClick={() => {
                searchRef.current?.focus();
              }}
            >
              Browse nodes
            </button>
          )}
        </div>
      </div>
      <div className="archon-workspace-columns">
        <div className="archon-map-column min-w-0 space-y-2" id="repository-map" tabIndex={-1}>
          {graph.repository.emptyJsTs ? (
            <p>No supported JavaScript or TypeScript files were found in this verified snapshot.</p>
          ) : graph.nodes.length === 0 ? (
            <p>
              No nodes in this graph view. This does not establish that the repository is empty.
            </p>
          ) : (
            <>
              <ConfirmedGraphCanvas
                graph={graph}
                nodeIds={nodeIds}
                onDrill={onDrill}
                selection={selection}
              />
            </>
          )}
          <nav aria-label="Investigation shortcuts" className="flex flex-wrap gap-1.5 text-xs">
            <a className={buttonClass} href="#repository-search-panel">
              Repository search
            </a>
            {!graph.repository.emptyJsTs && graph.nodes.length > 0 && (
              <>
                <a className={buttonClass} href="#repository-node-browser">
                  Browse graph nodes
                </a>
                {selectedNodeId !== null && (
                  <a className={buttonClass} href="#repository-inspector">
                    Inspect selection
                  </a>
                )}
                <a className={buttonClass} href="#repository-impact">
                  Impact and hubs
                </a>
                {selectedTarget !== undefined && (
                  <a className={buttonClass} href="#repository-risk">
                    AI advisory
                  </a>
                )}
              </>
            )}
          </nav>
          <section
            aria-label="Analyzed snapshot details"
            className="archon-panel space-y-2 text-xs"
          >
            <p>
              Persisted graph confirmed by the API. This view describes the analyzed snapshot, not
              the current GitHub branch.
            </p>
            <dl className="archon-metrics grid grid-cols-2 gap-2 text-xs sm:grid-cols-3">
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
          </section>
        </div>
        <aside
          aria-label="Repository investigation"
          className="archon-investigation min-w-0 space-y-2"
        >
          <a className={`${buttonClass} archon-back-to-map inline-flex`} href="#repository-map">
            Back to architecture map
          </a>
          <div id="repository-search-panel" tabIndex={-1}>
            <SearchPanel
              graph={graph}
              isCurrent={isCurrent}
              onUnavailable={onUnavailable}
              onInspect={(id) => {
                if (!isCurrent()) return;
                if (visibleIds.has(id)) select(id);
                else {
                  setRequestedNodeId(null);
                  setOffViewSearchId(id);
                }
              }}
              onClearInspection={() => {
                setOffViewSearchId(null);
              }}
            />
          </div>
          {offViewSearchId !== null && (
            <section aria-label="Off-view search inspection" className="space-y-2">
              <p>This result is outside the current graph projection.</p>
              <button
                type="button"
                className={buttonClass}
                onClick={() => {
                  setOffViewSearchId(null);
                }}
              >
                Close search inspection
              </button>
              <NodeInspector
                repoId={graph.repository.repoId}
                nodeId={offViewSearchId}
                hubThreshold={graph.view.hubThreshold}
                onUnavailable={onUnavailable}
              />
            </section>
          )}
          {!graph.repository.emptyJsTs && graph.nodes.length > 0 && (
            <>
              <div id="repository-node-browser" tabIndex={-1}>
                <GraphNodePreview
                  graph={graph}
                  nodeIds={nodeIds}
                  selectedNodeId={selectedNodeId}
                  onSelect={select}
                  onDrill={onDrill}
                  searchRef={searchRef}
                />
              </div>
              {selectedNodeId !== null && (
                <div id="repository-inspector" tabIndex={-1}>
                  <NodeInspector
                    repoId={graph.repository.repoId}
                    nodeId={selectedNodeId}
                    hubThreshold={graph.view.hubThreshold}
                    onUnavailable={onUnavailable}
                  />
                </div>
              )}
              <div id="repository-impact" tabIndex={-1}>
                <ChangeImpact
                  key={`impact:${selectedNodeId ?? 'no-selection'}`}
                  repoId={graph.repository.repoId}
                  nodeId={selectedNodeId}
                  hubThreshold={graph.view.hubThreshold}
                  visibleIds={visibleIds}
                  isCurrent={isCurrent}
                  onUnavailable={onUnavailable}
                />
              </div>
              {selectedTarget !== undefined && (
                <div id="repository-risk" tabIndex={-1}>
                  <RiskReportPanel
                    key={`risk:${selectedTarget.id}`}
                    repository={graph.repository}
                    target={selectedTarget}
                    hubThreshold={graph.view.hubThreshold}
                    isCurrent={isCurrent}
                    onUnavailable={onUnavailable}
                  />
                </div>
              )}
            </>
          )}
        </aside>
      </div>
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
  const [rejectedGraph, setRejectedGraph] = useState<{
    readonly graph: RepositoryGraphViewResponse;
    readonly error: ApiClientError;
  } | null>(null);
  function isCurrent(graph: RepositoryGraphViewResponse, updatedAt: number): boolean {
    const current = queryClient.getQueryState(options.queryKey);
    return (
      rejectedGraph?.graph !== graph &&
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
      className="archon-graph-results min-w-0 space-y-2 rounded-xl border border-slate-200 bg-white p-2 sm:p-3"
    >
      <button
        type="button"
        className={buttonClass}
        disabled={query.isFetching}
        onClick={() => {
          void query.refetch();
          setRejectedGraph(null);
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
            Current graph availability could not be confirmed. No repository submission was made.
          </p>
          <p>{graphRecoveryGuidance(query.error, 'graph')}</p>
        </div>
      ) : rejectedGraph !== null && rejectedGraph.graph === query.data ? (
        <div role="alert" className="space-y-2">
          <p>{rejectedGraph.error.message}</p>
          <p>
            Graph availability was rejected by a subsequent evidence read. Refresh graph to
            revalidate before continuing.
          </p>
          <p>{graphRecoveryGuidance(rejectedGraph.error, 'graph')}</p>
        </div>
      ) : (
        <GraphSummary
          key={JSON.stringify([client.origin, query.dataUpdatedAt])}
          graph={query.data}
          state={state}
          isCurrent={() => isCurrent(query.data, query.dataUpdatedAt)}
          onUnavailable={(error) => {
            if (isCurrent(query.data, query.dataUpdatedAt))
              setRejectedGraph({ graph: query.data, error });
          }}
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
    <div className="space-y-2">
      <nav
        aria-label="Graph navigation history"
        className="archon-history flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-slate-200 bg-white px-2 py-1"
      >
        <h2
          ref={navigationHeadingRef}
          tabIndex={-1}
          className="text-sm font-semibold focus-visible:outline-2 focus-visible:outline-offset-2"
        >
          Graph navigation
        </h2>
        <p className="order-last w-full text-xs text-slate-600">
          Visited graph views, not repository ancestry.
        </p>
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
        <ol className="archon-history-list flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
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
      <fieldset className="archon-projection flex flex-wrap items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1">
        <legend className="text-xs font-semibold">Graph view</legend>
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
