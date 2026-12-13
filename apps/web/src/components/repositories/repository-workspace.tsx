'use client';

import {
  Braces,
  FileCode,
  Folder,
  GitFork,
  ListTree,
  Maximize2,
  Minimize2,
  Network,
  PanelRightClose,
  Search,
  Sparkles,
} from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { GRAPH_ZOOM_LEVELS, type RepositoryGraphViewResponse } from '@archon/shared/browser';
import {
  useCallback,
  useEffect,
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
import type { AnalysisOverlay, GraphCanvasSelection } from '@/lib/graph/graph-canvas';

const PREVIEW_LIMIT = 100;
type Activity = 'inspect' | 'impact' | 'hubs' | 'risk' | 'search';
const activities = [
  { id: 'inspect', label: 'Inspect', icon: FileCode },
  { id: 'impact', label: 'Impact', icon: GitFork },
  { id: 'hubs', label: 'Hubs', icon: Network },
  { id: 'risk', label: 'AI Risk', icon: Sparkles },
  { id: 'search', label: 'Search and Index', icon: Search },
] as const;

const buttonClass =
  'archon-control rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm font-medium text-slate-800 hover:bg-slate-100 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900';

function ConfirmedGraphCanvas({
  graph,
  nodeIds,
  onDrill,
  selection,
  analysisOverlay,
}: {
  readonly graph: RepositoryGraphViewResponse;
  readonly nodeIds: ReadonlySet<string>;
  readonly onDrill: (nodeId: string) => void;
  readonly selection: GraphCanvasSelection;
  readonly analysisOverlay: AnalysisOverlay | null;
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
      <GraphCanvas
        model={model}
        navigation={navigation}
        selection={selection}
        analysisOverlay={analysisOverlay}
      />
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
    <section
      aria-label="Graph node preview"
      className="archon-panel archon-explorer-panel min-w-0 space-y-2"
    >
      <div className="archon-section-kicker">
        <ListTree aria-hidden="true" size={14} /> Structural explorer
      </div>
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
          {visible.map((node, index) => (
            <li
              key={node.id}
              className="archon-node-row archon-explorer-row min-w-0"
              data-selected={selectedNodeId === node.id}
            >
              {(index === 0 ||
                visible[index - 1]?.filePath.split('/').slice(0, -1).join('/') !==
                  node.filePath.split('/').slice(0, -1).join('/')) && (
                <p
                  className="archon-explorer-path font-mono"
                  title="Path grouping, not additional graph nodes"
                >
                  <Folder size={13} aria-hidden="true" />{' '}
                  {node.filePath.split('/').slice(0, -1).join('/') || 'Repository root'}
                </p>
              )}
              <div className="archon-explorer-identity">
                {node.nodeType === 'folder' ? (
                  <Folder size={15} aria-hidden="true" />
                ) : node.nodeType === 'file' ? (
                  <FileCode size={15} aria-hidden="true" />
                ) : (
                  <Braces size={15} aria-hidden="true" />
                )}
                <span className="min-w-0 break-all font-medium">
                  {node.name}{' '}
                  <span className="block text-xs text-slate-600">
                    ({node.nodeType}) · {node.filePath}
                  </span>
                </span>
              </div>
              <div className="flex flex-wrap gap-1">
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
              </div>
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
  const browseRef = useRef<HTMLButtonElement>(null);
  const activityRailRef = useRef<HTMLElement>(null);
  const mapRef = useRef<HTMLDivElement>(null);
  const workbenchHeadingRef = useRef<HTMLHeadingElement>(null);
  const focusWorkbenchRef = useRef(false);
  const focusExplorerRef = useRef(false);
  const focusMapRef = useRef(false);
  const hasNodes = !graph.repository.emptyJsTs && graph.nodes.length > 0;
  const [explorerOpen, setExplorerOpen] = useState(true);
  const [activity, setActivity] = useState<Activity>(hasNodes ? 'inspect' : 'search');
  const [workbenchOpen, setWorkbenchOpen] = useState(!hasNodes);
  const [expanded, setExpanded] = useState(false);
  const [workspaceFocus, setWorkspaceFocus] = useState<'graph' | 'explorer' | 'investigation'>(
    hasNodes ? 'graph' : 'investigation',
  );
  const [analysisOverlay, setAnalysisOverlay] = useState<AnalysisOverlay | null>(null);
  useEffect(() => {
    if (explorerOpen && workspaceFocus === 'explorer' && focusExplorerRef.current) {
      focusExplorerRef.current = false;
      searchRef.current?.focus();
    }
  }, [explorerOpen, workspaceFocus]);
  function browseNodes(): void {
    setWorkspaceFocus('explorer');
    if (explorerOpen && workspaceFocus === 'explorer') searchRef.current?.focus();
    else {
      focusExplorerRef.current = true;
      setExplorerOpen(true);
    }
  }
  useEffect(() => {
    if (workbenchOpen && workspaceFocus === 'investigation' && focusWorkbenchRef.current) {
      focusWorkbenchRef.current = false;
      workbenchHeadingRef.current?.focus();
    }
  }, [activity, workbenchOpen, workspaceFocus]);
  useEffect(() => {
    if (workspaceFocus === 'graph' && focusMapRef.current) {
      focusMapRef.current = false;
      mapRef.current?.focus({ preventScroll: true });
    }
  }, [workspaceFocus]);
  function showActivity(next: Activity): void {
    setWorkspaceFocus('investigation');
    setActivity(next);
    setWorkbenchOpen(true);
  }
  function findCode(): void {
    if (workbenchOpen && activity === 'search' && workspaceFocus === 'investigation')
      workbenchHeadingRef.current?.focus();
    else focusWorkbenchRef.current = true;
    showActivity('search');
  }
  function hideWorkbench(): void {
    setWorkspaceFocus('graph');
    setWorkbenchOpen(false);
    activityRailRef.current
      ?.querySelector<HTMLButtonElement>(`[data-activity="${activity}"]`)
      ?.focus();
  }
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
      if (nodeId !== null) {
        if (
          window.innerWidth < 1280 &&
          (mapRef.current?.contains(document.activeElement) === true ||
            document.getElementById('repository-search-panel')?.contains(document.activeElement) ===
              true)
        ) {
          focusWorkbenchRef.current = true;
        }
        setWorkspaceFocus('investigation');
        setActivity('inspect');
        setWorkbenchOpen(true);
      }
    },
    [isCurrent, visibleIds],
  );
  function selectFromExplorer(nodeId: string): void {
    if (!isCurrent() || !visibleIds.has(nodeId)) return;
    if (workbenchOpen && activity === 'inspect' && workspaceFocus === 'investigation')
      workbenchHeadingRef.current?.focus();
    else focusWorkbenchRef.current = true;
    select(nodeId);
  }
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
          <button type="button" className={buttonClass} onClick={findCode}>
            Find code
          </button>
          {!graph.repository.emptyJsTs && graph.nodes.length > 0 && (
            <button
              type="button"
              className={buttonClass}
              ref={browseRef}
              aria-label="Browse nodes without using the canvas"
              onClick={browseNodes}
            >
              Browse nodes
            </button>
          )}
        </div>
      </div>
      <div className="archon-ide-status" aria-label="Confirmed graph overview">
        <span>{graph.counts.returnedNodes} visible nodes</span>
        <span>{graph.counts.returnedEdges} aggregated edges</span>
        <span className="archon-snapshot-label">Confirmed snapshot · {graph.view.level} view</span>
        {hasNodes && (
          <button
            type="button"
            className={buttonClass}
            aria-expanded={explorerOpen}
            aria-controls="repository-node-browser"
            onClick={() => {
              if (explorerOpen) browseRef.current?.focus();
              setWorkspaceFocus(explorerOpen ? 'graph' : 'explorer');
              setExplorerOpen(!explorerOpen);
            }}
          >
            {explorerOpen ? 'Hide explorer' : 'Show explorer'}
          </button>
        )}
      </div>
      <div
        className="archon-ide-grid"
        data-explorer={hasNodes && explorerOpen ? 'open' : 'closed'}
        data-workbench={workbenchOpen ? (expanded ? 'expanded' : 'compact') : 'closed'}
        data-focus={workspaceFocus}
      >
        <nav
          aria-label="Investigation activities"
          ref={activityRailRef}
          className="archon-activity-rail"
        >
          <button
            type="button"
            className="archon-activity-button archon-focus-navigation"
            aria-label="Focus architecture map"
            aria-controls="repository-map"
            aria-pressed={workspaceFocus === 'graph'}
            onClick={() => {
              if (workspaceFocus === 'graph') mapRef.current?.focus({ preventScroll: true });
              else focusMapRef.current = true;
              setWorkspaceFocus('graph');
            }}
          >
            <Network size={19} aria-hidden="true" />
            <span>Graph</span>
          </button>
          {hasNodes && (
            <button
              type="button"
              className="archon-activity-button archon-focus-navigation"
              aria-label="Focus structural explorer"
              aria-controls="repository-node-browser"
              aria-pressed={workspaceFocus === 'explorer'}
              onClick={browseNodes}
            >
              <ListTree size={19} aria-hidden="true" />
              <span>Explorer</span>
            </button>
          )}
          {activities.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              data-activity={id}
              className="archon-activity-button"
              aria-label={`Open ${label} activity`}
              title={label}
              aria-pressed={workbenchOpen && activity === id}
              aria-controls="repository-workbench"
              onClick={() => {
                showActivity(id);
              }}
            >
              <Icon size={19} aria-hidden="true" />
              <span>{id === 'search' ? 'Search' : label}</span>
            </button>
          ))}
        </nav>
        <div
          className="archon-ide-map min-w-0 space-y-2"
          id="repository-map"
          ref={mapRef}
          tabIndex={-1}
        >
          {graph.repository.emptyJsTs ? (
            <p>No supported JavaScript or TypeScript files were found in this verified snapshot.</p>
          ) : graph.nodes.length === 0 ? (
            <p>
              No nodes in this graph view. This does not establish that the repository is empty.
            </p>
          ) : (
            <ConfirmedGraphCanvas
              graph={graph}
              nodeIds={nodeIds}
              onDrill={onDrill}
              selection={selection}
              analysisOverlay={analysisOverlay}
            />
          )}
          <div className="archon-selection-handoff">
            <span className="text-xs font-semibold">Primary selection</span>
            <span className="min-w-0 break-all font-mono">
              {selectedTarget?.qualifiedName ?? 'No node selected'}
            </span>
            {selectedNodeId !== null && (
              <button
                type="button"
                className={buttonClass}
                onClick={() => {
                  select(null);
                }}
              >
                Clear primary selection
              </button>
            )}
          </div>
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
          id="repository-workbench"
          aria-label="Repository investigation"
          className="archon-ide-workbench min-w-0"
          hidden={!workbenchOpen}
        >
          <header className="archon-workbench-header">
            <h2 ref={workbenchHeadingRef} tabIndex={-1} className="font-semibold">
              {activities.find((item) => item.id === activity)?.label}
            </h2>
            <div className="flex gap-1">
              <button
                type="button"
                className="archon-activity-button"
                aria-label={expanded ? 'Compact workbench' : 'Expand workbench'}
                title={expanded ? 'Compact workbench' : 'Expand workbench'}
                onClick={() => {
                  setExpanded(!expanded);
                }}
              >
                {expanded ? (
                  <Minimize2 size={18} aria-hidden="true" />
                ) : (
                  <Maximize2 size={18} aria-hidden="true" />
                )}
              </button>
              <button
                type="button"
                className="archon-activity-button"
                aria-label="Hide workbench"
                title="Hide workbench"
                onClick={hideWorkbench}
              >
                <PanelRightClose size={18} aria-hidden="true" />
              </button>
            </div>
          </header>
          <div className="archon-workbench-body">
            <a
              className={`${buttonClass} archon-back-to-map inline-flex mb-2`}
              href="#repository-map"
              onClick={() => {
                if (workspaceFocus !== 'graph') focusMapRef.current = true;
                setWorkspaceFocus('graph');
                setExpanded(false);
              }}
            >
              Back to architecture map
            </a>
            <div hidden={activity !== 'search'} className="archon-evidence-layout">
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
                      showActivity('search');
                    }
                  }}
                  onClearInspection={() => {
                    setOffViewSearchId(null);
                  }}
                />
              </div>
              {offViewSearchId !== null && (
                <section
                  aria-label="Off-view search inspection"
                  className="archon-secondary-evidence space-y-2"
                >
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
            </div>
            <div id="repository-inspector" tabIndex={-1} hidden={activity !== 'inspect'}>
              {selectedNodeId === null ? (
                <p className="archon-workbench-empty">
                  Select a node in the graph or structural explorer to inspect persisted metadata
                  and evidence.
                </p>
              ) : (
                <NodeInspector
                  repoId={graph.repository.repoId}
                  nodeId={selectedNodeId}
                  hubThreshold={graph.view.hubThreshold}
                  onUnavailable={onUnavailable}
                />
              )}
            </div>
            <div
              id="repository-impact"
              tabIndex={-1}
              hidden={activity !== 'impact' && activity !== 'hubs'}
            >
              {hasNodes ? (
                <ChangeImpact
                  key={`impact:${selectedNodeId ?? 'no-selection'}`}
                  repoId={graph.repository.repoId}
                  nodeId={selectedNodeId}
                  hubThreshold={graph.view.hubThreshold}
                  visibleIds={visibleIds}
                  onAnalysisChange={setAnalysisOverlay}
                  isCurrent={isCurrent}
                  onUnavailable={onUnavailable}
                  presentation={activity === 'hubs' ? 'hubs' : 'impact'}
                />
              ) : (
                <p className="archon-workbench-empty">
                  No nodes in the confirmed projection. Choose another graph view to investigate
                  structural relationships.
                </p>
              )}
            </div>
            <div id="repository-risk" tabIndex={-1} hidden={activity !== 'risk'}>
              {selectedTarget === undefined ? (
                <p className="archon-workbench-empty">
                  Select a primary graph node before requesting AI advisory analysis.
                </p>
              ) : (
                <RiskReportPanel
                  key={`risk:${selectedTarget.id}`}
                  repository={graph.repository}
                  target={selectedTarget}
                  hubThreshold={graph.view.hubThreshold}
                  isCurrent={isCurrent}
                  onUnavailable={onUnavailable}
                />
              )}
            </div>
          </div>
        </aside>
        {hasNodes && (
          <div
            className="archon-ide-explorer"
            id="repository-node-browser"
            tabIndex={-1}
            hidden={!explorerOpen}
          >
            <GraphNodePreview
              graph={graph}
              nodeIds={nodeIds}
              selectedNodeId={selectedNodeId}
              onSelect={selectFromExplorer}
              onDrill={onDrill}
              searchRef={searchRef}
            />
          </div>
        )}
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
        className="archon-history archon-ide-navigation flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-slate-200 bg-white px-2 py-1"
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
