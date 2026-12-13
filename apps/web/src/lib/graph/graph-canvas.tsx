'use client';

import {
  Background,
  BaseEdge,
  Controls,
  Handle,
  Position,
  ReactFlow,
  getBezierPath,
  type EdgeProps,
  type NodeProps,
  type ReactFlowInstance,
  type Viewport,
} from '@xyflow/react';
import type { GraphNodeSummary, GraphAggregatedEdge } from '@archon/shared/browser';
import { createContext, use, useEffect, useMemo, useRef, type ReactElement } from 'react';
import { Folder, FileCode, Braces, Box, Variable } from 'lucide-react';
import {
  GRAPH_NODE_HEIGHT,
  GRAPH_NODE_WIDTH,
  type LayoutDirection,
  type ArchitectureGraph,
  type ArchitectureNode,
  type ArchitectureEdge,
} from './graph-layout';
import {
  deriveGraphSelection,
  type EdgeSelectionRole,
  type GraphSelection,
  type NodeSelectionRole,
} from './graph-selection';
import '@xyflow/react/style.css';

export interface GraphCanvasNavigation {
  readonly nodeIds: ReadonlySet<string>;
  readonly onExplore: (nodeId: string) => void;
}

const GraphNavigationContext = createContext<GraphCanvasNavigation | null>(null);
const GraphDirectionContext = createContext<LayoutDirection>('LR');
export type AnalysisMark = 'hop-1' | 'hop-2' | 'hop-3' | 'hub-result';
export interface AnalysisOverlay {
  readonly label: string;
  readonly marks: ReadonlyMap<string, AnalysisMark>;
  readonly total: number;
}
const GraphAnalysisContext = createContext<AnalysisOverlay | null>(null);
const analysisMarkLabels: Record<AnalysisMark, string> = {
  'hop-1': 'Direct impact (hop 1)',
  'hop-2': 'Transitive impact (hop 2)',
  'hop-3': 'Transitive impact (hop 3)',
  'hub-result': 'Confirmed hub result',
};

export interface GraphCanvasSelection {
  readonly selectedNodeId: string | null;
  readonly onSelect: (nodeId: string | null) => void;
}

interface SelectionPresentation {
  readonly result: GraphSelection;
  readonly onSelect: GraphCanvasSelection['onSelect'];
}

const GraphSelectionContext = createContext<SelectionPresentation | null>(null);

const selectionBorders: Record<NodeSelectionRole, string> = {
  neutral: 'border-slate-400',
  selected: 'border-blue-700 ring-2 ring-inset ring-blue-700',
  incoming: 'border-amber-700 ring-1 ring-inset ring-amber-700',
  outgoing: 'border-teal-700 ring-1 ring-inset ring-teal-700',
  reciprocal: 'border-violet-700 ring-1 ring-inset ring-violet-700',
  unrelated: 'border-slate-300',
};

const selectionLabels: Record<NodeSelectionRole, string> = {
  neutral: '',
  selected: 'Selected',
  incoming: 'Incoming',
  outgoing: 'Outgoing',
  reciprocal: 'Both directions',
  unrelated: 'Not a direct neighbor',
};

const nodeIcons = {
  folder: Folder,
  file: FileCode,
  function: Braces,
  class: Box,
  symbol: Variable,
} as const;

/** Keep the complete authoritative name available even when the fixed-size card truncates it. */
export function ArchitectureNodeCard({
  summary,
  onExplore,
  selectionRole = 'neutral',
  analysisMark,
  onSelect,
}: {
  readonly summary: GraphNodeSummary;
  readonly onExplore?: (() => void) | undefined;
  readonly selectionRole?: NodeSelectionRole;
  readonly analysisMark?: AnalysisMark | undefined;
  readonly onSelect?: (() => void) | undefined;
}): ReactElement {
  const NodeIcon = nodeIcons[summary.nodeType];
  return (
    <div
      className={`archon-graph-node flex h-full w-full min-w-0 flex-col justify-center gap-1 overflow-hidden rounded-lg border bg-white px-3 py-2 text-slate-900 shadow-sm ${selectionBorders[selectionRole]}`}
      data-selection-role={selectionRole}
      data-node-kind={summary.nodeType}
      data-analysis-mark={analysisMark}
      title={summary.qualifiedName}
    >
      <div className="flex items-center gap-2 text-xs font-medium">
        <NodeIcon aria-hidden="true" className="size-3.5 shrink-0" />
        <span>{summary.nodeType}</span>
        {analysisMark !== undefined && (
          <span className="sr-only">{analysisMarkLabels[analysisMark]}</span>
        )}
        {summary.isHub && <span className="rounded bg-amber-100 px-1 text-amber-900">Hub</span>}
        {summary.isFileRollupHub === true && (
          <span className="rounded bg-violet-100 px-1 text-violet-900">File hub</span>
        )}
        {selectionRole !== 'neutral' && (
          <span className="ml-auto truncate" title={selectionLabels[selectionRole]}>
            {selectionLabels[selectionRole]}
          </span>
        )}
      </div>
      {onExplore !== undefined && (summary.nodeType === 'folder' || summary.nodeType === 'file') ? (
        <button
          type="button"
          className="nodrag nopan w-full truncate rounded text-left text-sm font-semibold text-blue-800 underline decoration-blue-400 underline-offset-2 focus-visible:outline-2 focus-visible:outline-blue-800"
          style={{ pointerEvents: 'auto' }}
          aria-label={`Explore ${summary.filePath} on graph`}
          title={summary.qualifiedName}
          onClick={(event) => {
            event.stopPropagation();
            onExplore();
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
          }}
          onKeyUp={(event) => {
            if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
          }}
        >
          Explore {summary.name}
        </button>
      ) : (
        <div className="truncate text-sm font-semibold">{summary.name}</div>
      )}
      <div className="flex min-w-0 items-center gap-2 text-xs">
        <span className="min-w-0 flex-1 truncate text-slate-600" title={summary.filePath}>
          {summary.filePath}
        </span>
        {onSelect !== undefined && (
          <button
            type="button"
            className="nodrag nopan shrink-0 rounded px-1 font-semibold text-blue-800 underline focus-visible:outline-2 focus-visible:outline-blue-800"
            style={{ pointerEvents: 'auto' }}
            aria-label={`Select ${summary.qualifiedName} on graph`}
            aria-pressed={selectionRole === 'selected'}
            onClick={(event) => {
              event.stopPropagation();
              onSelect();
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
            }}
            onKeyUp={(event) => {
              if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
            }}
          >
            Select
          </button>
        )}
      </div>
    </div>
  );
}

function ArchitectureNodeView({ data }: NodeProps<ArchitectureNode>): ReactElement {
  const navigation = use(GraphNavigationContext);
  const direction = use(GraphDirectionContext);
  const selection = use(GraphSelectionContext);
  const analysis = use(GraphAnalysisContext);
  const selectionRole = selection?.result.nodeRoles.get(data.summary.id) ?? 'neutral';
  const onSelect =
    selection === null
      ? undefined
      : () => {
          selection.onSelect(data.summary.id);
        };
  const onExplore = navigation?.nodeIds.has(data.summary.id)
    ? () => {
        navigation.onExplore(data.summary.id);
      }
    : undefined;
  return (
    <>
      <Handle
        type="target"
        position={direction === 'TB' ? Position.Top : Position.Left}
        isConnectable={false}
      />
      <ArchitectureNodeCard
        summary={data.summary}
        onExplore={onExplore}
        selectionRole={selectionRole}
        analysisMark={analysis?.marks.get(data.summary.id)}
        onSelect={onSelect}
      />
      <Handle
        type="source"
        position={direction === 'TB' ? Position.Bottom : Position.Right}
        isConnectable={false}
      />
    </>
  );
}

type EdgeGeometry = Pick<
  EdgeProps<ArchitectureEdge>,
  'sourceX' | 'sourceY' | 'targetX' | 'targetY' | 'sourcePosition' | 'targetPosition'
>;

/** Backward and recursive edges route outside endpoint boxes in either layout direction. */
export function architectureEdgePath(geometry: EdgeGeometry, self: boolean): string {
  const { sourceX: sx, sourceY: sy, targetX: tx, targetY: ty } = geometry;
  if (geometry.sourcePosition === Position.Bottom && geometry.targetPosition === Position.Top) {
    if (!self && sy < ty) return getBezierPath(geometry)[0];
    const lane = Math.min(sx, tx) - GRAPH_NODE_WIDTH / 2 - 24;
    const bottom = sy + 24;
    const top = ty - 24;
    return `M ${sx} ${sy} Q ${sx} ${bottom} ${sx - 24} ${bottom} L ${lane} ${bottom} L ${lane} ${top} L ${tx - 24} ${top} Q ${tx} ${top} ${tx} ${ty}`;
  }
  if (!self && sx < tx) return getBezierPath(geometry)[0];
  const lane = Math.min(sy, ty) - GRAPH_NODE_HEIGHT / 2 - 24;
  const right = sx + 24;
  const left = tx - 24;
  return `M ${sx} ${sy} Q ${right} ${sy} ${right} ${sy - 24} L ${right} ${lane} L ${left} ${lane} L ${left} ${ty - 24} Q ${left} ${ty} ${tx} ${ty}`;
}

export function dependencyAppearance(summary: GraphAggregatedEdge): {
  stroke: string;
  strokeWidth: number;
  strokeDasharray?: string;
} {
  if (summary.importEdgeCount > 0 && summary.callEdgeCount > 0)
    return { stroke: '#7c3aed', strokeWidth: 2, strokeDasharray: '8 3 2 3' };
  if (summary.callEdgeCount > 0) return { stroke: '#0f766e', strokeWidth: 2 };
  return { stroke: '#475569', strokeWidth: 1.5, strokeDasharray: '5 4' };
}

/** Keep edge-kind colors, dash patterns and arrow markers intact while emphasizing incident edges. */
export function highlightedDependencyAppearance(
  summary: GraphAggregatedEdge,
  role: EdgeSelectionRole,
): ReturnType<typeof dependencyAppearance> & { opacity?: number } {
  const base = dependencyAppearance(summary);
  if (role === 'neutral') return base;
  if (role === 'unrelated') return { ...base, opacity: 0.3 };
  return { ...base, strokeWidth: base.strokeWidth + 1 };
}

function ArchitectureDependency({
  data,
  markerEnd,
  source,
  target,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
}: EdgeProps<ArchitectureEdge>): ReactElement {
  const selection = use(GraphSelectionContext);
  const role = selection?.result.edgeRoles.get(`${source}:${target}`) ?? 'neutral';
  const path = architectureEdgePath(
    { sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition },
    source === target,
  );
  return (
    <g
      data-selection-role={role}
      data-edge-kind={
        data.summary.callEdgeCount > 0
          ? data.summary.importEdgeCount > 0
            ? 'mixed'
            : 'calls'
          : 'imports'
      }
    >
      <BaseEdge
        path={path}
        markerEnd={markerEnd}
        style={highlightedDependencyAppearance(data.summary, role)}
        interactionWidth={12}
      />
    </g>
  );
}

const nodeTypes = { 'archon-node': ArchitectureNodeView };
const edgeTypes = { 'archon-dependency': ArchitectureDependency };
const fitOptions = { padding: '8%' as const, duration: 0 };

type CanvasSize = Readonly<{ width: number; height: number }>;

/** Retain the world-space point at the center of a deliberately positioned camera. */
export function resizeManualViewport(
  viewport: Viewport,
  previous: CanvasSize,
  next: CanvasSize,
): Viewport {
  return {
    x: viewport.x + (next.width - previous.width) / 2,
    y: viewport.y + (next.height - previous.height) / 2,
    zoom: viewport.zoom,
  };
}

/** Read-only renderer; its parent owns authoritative query lifecycle and projection changes. */
export function GraphCanvas({
  model,
  navigation,
  selection,
  analysisOverlay,
}: {
  readonly model: ArchitectureGraph;
  readonly navigation?: GraphCanvasNavigation;
  readonly selection?: GraphCanvasSelection;
  readonly analysisOverlay?: AnalysisOverlay | null;
}): ReactElement {
  const drawableRef = useRef<HTMLDivElement>(null);
  const graphExitRef = useRef<HTMLButtonElement>(null);
  const graphEntryRef = useRef<HTMLButtonElement>(null);
  const instanceRef = useRef<ReactFlowInstance<ArchitectureNode, ArchitectureEdge> | null>(null);
  const manualViewportRef = useRef(false);
  const previousSizeRef = useRef<CanvasSize | null>(null);
  const direction = model.direction ?? 'LR';
  useEffect(() => {
    const drawable = drawableRef.current;
    if (drawable === null || typeof ResizeObserver === 'undefined') return;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        const instance = instanceRef.current;
        const next = { width: drawable.clientWidth, height: drawable.clientHeight };
        if (instance === null || next.width === 0 || next.height === 0) return;
        const previous = previousSizeRef.current;
        previousSizeRef.current = next;
        if (
          previous === null ||
          (previous.width === next.width && previous.height === next.height)
        ) {
          return;
        }
        if (manualViewportRef.current) {
          void instance.setViewport(resizeManualViewport(instance.getViewport(), previous, next));
        } else {
          void instance.fitView(fitOptions);
        }
      });
    });
    observer.observe(drawable);
    return () => {
      observer.disconnect();
      window.cancelAnimationFrame(frame);
    };
  }, [direction]);
  const requestedNodeId = selection?.selectedNodeId ?? null;
  const onSelect = selection?.onSelect;
  const presentation = useMemo<SelectionPresentation | null>(() => {
    if (onSelect === undefined) return null;
    return {
      onSelect,
      result: deriveGraphSelection(
        { nodes: model.nodes, edges: model.edges.map((edge) => edge.data.summary) },
        requestedNodeId,
      ),
    };
  }, [model, requestedNodeId, onSelect]);
  if (model.nodes.length === 0) return <p role="status">No nodes to display in this graph view.</p>;
  return (
    <section aria-label="Interactive dependency graph" className="archon-map min-w-0 space-y-2">
      <h3 className="font-semibold">Architecture map</h3>
      <p className="text-sm text-slate-600">
        {model.nodes.length} nodes · {model.edges.length} directed aggregated edges. Pan or use the
        zoom and fit controls to explore.
      </p>
      {analysisOverlay != null && (
        <section
          aria-label="Confirmed analysis highlighting"
          className="archon-analysis-legend text-xs"
        >
          <p className="font-semibold">
            {analysisOverlay.label}: {analysisOverlay.marks.size} of {analysisOverlay.total} results
            in graph
          </p>
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            {[...new Set(analysisOverlay.marks.values())].map((mark) => (
              <span key={mark} data-mark-legend={mark}>
                {analysisMarkLabels[mark]}
              </span>
            ))}
          </div>
          <p>Only confirmed visible entities are marked. Graph relationships are unchanged.</p>
        </section>
      )}
      <div className="archon-graph-keyboard-nav flex flex-wrap gap-2">
        <button
          type="button"
          ref={graphEntryRef}
          className="archon-control rounded-md border border-slate-300 px-2 py-1"
          onClick={() => {
            drawableRef.current
              ?.querySelector<HTMLButtonElement>('.react-flow__controls-button:not(:disabled)')
              ?.focus();
          }}
        >
          Focus viewport controls
        </button>
        <button
          type="button"
          className="archon-control rounded-md border border-slate-300 px-2 py-1"
          onClick={() => {
            graphExitRef.current?.focus();
          }}
        >
          Skip graph elements
        </button>
      </div>
      <div
        onKeyDownCapture={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            graphExitRef.current?.focus();
          }
        }}
        ref={drawableRef}
        className="archon-drawable w-full min-w-0 overflow-hidden rounded-lg border border-slate-300 bg-slate-50"
      >
        <GraphNavigationContext value={navigation ?? null}>
          <GraphSelectionContext value={presentation}>
            <GraphAnalysisContext value={analysisOverlay ?? null}>
              <GraphDirectionContext value={model.direction ?? 'LR'}>
                <ReactFlow<ArchitectureNode, ArchitectureEdge>
                  key={model.direction ?? 'LR'}
                  nodes={model.nodes}
                  edges={model.edges}
                  nodeTypes={nodeTypes}
                  edgeTypes={edgeTypes}
                  fitView
                  fitViewOptions={fitOptions}
                  onInit={(instance) => {
                    instanceRef.current = instance;
                    manualViewportRef.current = false;
                    const drawable = drawableRef.current;
                    previousSizeRef.current =
                      drawable === null
                        ? null
                        : {
                            width: drawable.clientWidth,
                            height: drawable.clientHeight,
                          };
                  }}
                  onMoveStart={(event) => {
                    if (event != null) manualViewportRef.current = true;
                  }}
                  minZoom={0.005}
                  maxZoom={2}
                  noDragClassName="nodrag"
                  noPanClassName="nopan"
                  nodesDraggable={false}
                  nodesConnectable={false}
                  edgesReconnectable={false}
                  elementsSelectable={false}
                  deleteKeyCode={null}
                  selectionKeyCode={null}
                  multiSelectionKeyCode={null}
                  connectOnClick={false}
                  nodesFocusable
                  edgesFocusable
                  panOnDrag
                  zoomOnScroll={false}
                  zoomOnDoubleClick={false}
                  preventScrolling={false}
                  forceColorMode="light"
                  aria-label="Repository architecture map"
                >
                  <Background gap={24} />
                  <Controls
                    position="top-left"
                    showInteractive={false}
                    fitViewOptions={fitOptions}
                    onZoomIn={() => {
                      manualViewportRef.current = true;
                    }}
                    onZoomOut={() => {
                      manualViewportRef.current = true;
                    }}
                    onFitView={() => {
                      manualViewportRef.current = false;
                    }}
                    aria-label="Graph viewport controls"
                  />
                </ReactFlow>
              </GraphDirectionContext>
            </GraphAnalysisContext>
          </GraphSelectionContext>
        </GraphNavigationContext>
      </div>
      <button
        type="button"
        ref={graphExitRef}
        className="archon-control archon-graph-keyboard-exit rounded-md border border-slate-300 px-2 py-1 text-xs"
        onClick={() => {
          graphEntryRef.current?.focus();
        }}
      >
        Return to graph controls
      </button>
      {navigation !== undefined && navigation.nodeIds.size > 0 && (
        <p className="text-sm text-slate-600">
          Use an Explore button on a folder or file to open its next semantic view. Viewport zoom
          does not change the graph scope.
        </p>
      )}
      {presentation !== null && (
        <div className="space-y-2 text-sm">
          <p role="status" aria-live="polite">
            {presentation.result.selectedNodeId === null
              ? 'Select a node to highlight its direct dependencies in this graph view.'
              : `Visible direct neighbors: ${presentation.result.incomingNeighborCount} incoming · ${presentation.result.outgoingNeighborCount} outgoing · ${presentation.result.selfEdgeCount} self edges.`}
          </p>
          {presentation.result.selectedNodeId !== null && (
            <button
              type="button"
              className="rounded border border-slate-400 px-2 py-1 font-medium"
              onClick={() => {
                presentation.onSelect(null);
              }}
            >
              Clear graph selection
            </button>
          )}
        </div>
      )}
      {model.layoutMode === 'grid-budget' && (
        <p role="status" className="text-sm">
          Grid layout used for this larger graph. All nodes and edges are retained.
        </p>
      )}
      {model.layoutMode === 'grid-layout-error' && (
        <p role="status" className="text-sm">
          Automatic layout unavailable. Grid layout used; all nodes and edges are retained.
        </p>
      )}
      <ul aria-label="Dependency legend" className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
        <li>
          <span
            aria-hidden="true"
            className="archon-legend-imports mr-1 inline-block w-6 border-t-2 border-dashed border-slate-600 align-middle"
          />
          Imports (dashed)
        </li>
        <li>
          <span
            aria-hidden="true"
            className="archon-legend-calls mr-1 inline-block w-6 border-t-2 border-teal-700 align-middle"
          />
          Calls (solid)
        </li>
        <li>
          <span
            aria-hidden="true"
            className="archon-legend-mixed mr-1 inline-block h-0.5 w-8 align-middle"
            style={{
              background:
                'repeating-linear-gradient(to right, #7c3aed 0 8px, transparent 8px 11px, #7c3aed 11px 13px, transparent 13px 16px)',
            }}
          />
          Imports and calls (dash-dot)
        </li>
      </ul>
    </section>
  );
}
