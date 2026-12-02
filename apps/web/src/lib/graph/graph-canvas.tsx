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
} from '@xyflow/react';
import type { GraphNodeSummary, GraphAggregatedEdge } from '@archon/shared/browser';
import { createContext, use, type ReactElement } from 'react';
import {
  GRAPH_NODE_HEIGHT,
  type ArchitectureGraph,
  type ArchitectureNode,
  type ArchitectureEdge,
} from './graph-layout';
import '@xyflow/react/style.css';

export interface GraphCanvasNavigation {
  readonly nodeIds: ReadonlySet<string>;
  readonly onExplore: (nodeId: string) => void;
}

const GraphNavigationContext = createContext<GraphCanvasNavigation | null>(null);

/** Keep the complete authoritative name available even when the fixed-size card truncates it. */
export function ArchitectureNodeCard({
  summary,
  onExplore,
}: {
  readonly summary: GraphNodeSummary;
  readonly onExplore?: (() => void) | undefined;
}): ReactElement {
  return (
    <div
      className="flex h-full w-full min-w-0 flex-col justify-center gap-1 overflow-hidden rounded-lg border border-slate-400 bg-white px-3 py-2 text-slate-900 shadow-sm"
      title={summary.qualifiedName}
    >
      <div className="flex items-center gap-2 text-xs font-medium">
        <span>{summary.nodeType}</span>
        {summary.isHub && <span className="rounded bg-amber-100 px-1 text-amber-900">Hub</span>}
        {summary.isFileRollupHub === true && (
          <span className="rounded bg-violet-100 px-1 text-violet-900">File hub</span>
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
      <div className="truncate text-xs text-slate-600" title={summary.filePath}>
        {summary.filePath}
      </div>
    </div>
  );
}

function ArchitectureNodeView({ data }: NodeProps<ArchitectureNode>): ReactElement {
  const navigation = use(GraphNavigationContext);
  const onExplore = navigation?.nodeIds.has(data.summary.id)
    ? () => {
        navigation.onExplore(data.summary.id);
      }
    : undefined;
  return (
    <>
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <ArchitectureNodeCard summary={data.summary} onExplore={onExplore} />
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </>
  );
}

type EdgeGeometry = Pick<
  EdgeProps<ArchitectureEdge>,
  'sourceX' | 'sourceY' | 'targetX' | 'targetY' | 'sourcePosition' | 'targetPosition'
>;

/** Fixed left/right ports. Backward edges and recursive calls route above the endpoint boxes. */
export function architectureEdgePath(geometry: EdgeGeometry, self: boolean): string {
  const { sourceX: sx, sourceY: sy, targetX: tx, targetY: ty } = geometry;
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
  const path = architectureEdgePath(
    { sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition },
    source === target,
  );
  return (
    <BaseEdge
      path={path}
      markerEnd={markerEnd}
      style={dependencyAppearance(data.summary)}
      interactionWidth={12}
    />
  );
}

const nodeTypes = { 'archon-node': ArchitectureNodeView };
const edgeTypes = { 'archon-dependency': ArchitectureDependency };
const fitOptions = { padding: '15%' as const, duration: 0 };

/** Read-only renderer; its parent owns authoritative query lifecycle and projection changes. */
export function GraphCanvas({
  model,
  navigation,
}: {
  readonly model: ArchitectureGraph;
  readonly navigation?: GraphCanvasNavigation;
}): ReactElement {
  if (model.nodes.length === 0) return <p role="status">No nodes to display in this graph view.</p>;
  return (
    <section aria-label="Interactive dependency graph" className="min-w-0 space-y-3">
      <h3 className="font-semibold">Architecture map</h3>
      <p className="text-sm text-slate-600">
        {model.nodes.length} nodes · {model.edges.length} directed aggregated edges. Pan or use the
        zoom and fit controls to explore.
      </p>
      {navigation !== undefined && navigation.nodeIds.size > 0 && (
        <p className="text-sm text-slate-600">
          Use an Explore button on a folder or file to open its next semantic view. Viewport zoom
          does not change the graph scope.
        </p>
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
            className="mr-1 inline-block w-6 border-t-2 border-dashed border-slate-600 align-middle"
          />
          Imports (dashed)
        </li>
        <li>
          <span
            aria-hidden="true"
            className="mr-1 inline-block w-6 border-t-2 border-teal-700 align-middle"
          />
          Calls (solid)
        </li>
        <li>
          <span
            aria-hidden="true"
            className="mr-1 inline-block h-0.5 w-8 align-middle"
            style={{
              background:
                'repeating-linear-gradient(to right, #7c3aed 0 8px, transparent 8px 11px, #7c3aed 11px 13px, transparent 13px 16px)',
            }}
          />
          Imports and calls (dash-dot)
        </li>
      </ul>
      <div className="h-[520px] w-full min-w-0 overflow-hidden rounded-lg border border-slate-300 bg-slate-50 sm:h-[620px]">
        <GraphNavigationContext value={navigation ?? null}>
          <ReactFlow<ArchitectureNode, ArchitectureEdge>
            nodes={model.nodes}
            edges={model.edges}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            fitView
            fitViewOptions={fitOptions}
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
              showInteractive={false}
              fitViewOptions={fitOptions}
              aria-label="Graph viewport controls"
            />
          </ReactFlow>
        </GraphNavigationContext>
      </div>
    </section>
  );
}
