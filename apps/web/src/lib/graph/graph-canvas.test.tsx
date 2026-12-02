import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Position, ReactFlow } from '@xyflow/react';
import type * as ReactFlowModule from '@xyflow/react';
import type { GraphAggregatedEdge, GraphNodeSummary } from '@archon/shared/browser';
import {
  ArchitectureNodeCard,
  GraphCanvas,
  architectureEdgePath,
  dependencyAppearance,
} from './graph-canvas';
import type { ArchitectureGraph, ArchitectureNode } from './graph-layout';

vi.mock('@xyflow/react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactFlowModule>();
  return {
    ...actual,
    ReactFlow: vi.fn(() => <div data-testid="flow-renderer" />),
    Background: () => null,
    Handle: () => null,
    Controls: () => null,
  };
});

const summary: GraphNodeSummary = {
  id: '00000000-0000-4000-8000-000000000001',
  nodeType: 'file',
  name: 'index.ts',
  qualifiedName: 'src/index.ts',
  filePath: 'src/index.ts',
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
};
const edge: GraphAggregatedEdge = {
  sourceNodeId: summary.id,
  targetNodeId: summary.id,
  edgeTypes: ['CALLS'],
  importEdgeCount: 0,
  callEdgeCount: 1,
  distinctCallPairs: 1,
  minCallSiteLine: 1,
  isSelfEdge: true,
};
const geometry = {
  sourceX: 240,
  sourceY: 44,
  targetX: 0,
  targetY: 44,
  sourcePosition: Position.Right,
  targetPosition: Position.Left,
};
function model(layoutMode: ArchitectureGraph['layoutMode'] = 'dagre'): ArchitectureGraph {
  return {
    layoutMode,
    nodes: [
      {
        id: summary.id,
        type: 'archon-node',
        data: { summary },
        position: { x: 0, y: 0 },
        width: 240,
        height: 88,
      },
    ],
    edges: [
      {
        id: `${summary.id}:${summary.id}`,
        type: 'archon-dependency',
        source: summary.id,
        target: summary.id,
        data: { summary: edge },
      },
    ],
  };
}

describe('read-only architecture graph canvas', () => {
  it('does not mount the renderer for an empty graph', () => {
    render(<GraphCanvas model={{ nodes: [], edges: [], layoutMode: 'empty' }} />);
    expect(screen.getByRole('status').textContent).toBe('No nodes to display in this graph view.');
    expect(screen.queryByTestId('flow-renderer')).toBeNull();
  });
  it('passes complete directed topology and disables graph mutation', () => {
    const graph = model();
    render(<GraphCanvas model={graph} />);
    const props = vi.mocked(ReactFlow).mock.lastCall?.[0];
    expect(props).toMatchObject({
      nodes: graph.nodes,
      edges: graph.edges,
      nodesDraggable: false,
      nodesConnectable: false,
      edgesReconnectable: false,
      elementsSelectable: false,
      deleteKeyCode: null,
      connectOnClick: false,
      fitView: true,
      panOnDrag: true,
      nodesFocusable: true,
      edgesFocusable: true,
      preventScrolling: false,
      zoomOnScroll: false,
    });
    expect(props?.nodes).toBe(graph.nodes);
    expect(props?.edges).toBe(graph.edges);
    expect(screen.getByRole('region', { name: 'Interactive dependency graph' })).toBeTruthy();
    expect(screen.getByRole('list', { name: 'Dependency legend' })).toBeTruthy();
  });
  it('discloses the budget fallback without implying missing nodes or edges', () => {
    render(<GraphCanvas model={model('grid-budget')} />);
    expect(screen.getByRole('status').textContent).toContain('All nodes and edges are retained.');
    expect(screen.getByTestId('flow-renderer')).toBeTruthy();
  });
  it('discloses the layout error fallback without exposing raw errors', () => {
    render(<GraphCanvas model={model('grid-layout-error')} />);
    expect(screen.getByRole('status').textContent).toBe(
      'Automatic layout unavailable. Grid layout used; all nodes and edges are retained.',
    );
  });
  it('renders authoritative node name path and independent hub flags', () => {
    const { rerender } = render(<ArchitectureNodeCard summary={{ ...summary, isHub: true }} />);
    expect(screen.getByText('index.ts')).toBeTruthy();
    expect(screen.getByText('src/index.ts')).toBeTruthy();
    expect(screen.getByText('Hub')).toBeTruthy();
    expect(screen.queryByText('File hub')).toBeNull();
    rerender(<ArchitectureNodeCard summary={{ ...summary, isFileRollupHub: true }} />);
    expect(screen.queryByText('Hub')).toBeNull();
    expect(screen.getByText('File hub')).toBeTruthy();
  });
  it('renders untrusted names as text rather than markup', () => {
    const name = '<img src=x onerror=alert(1)>';
    const { container } = render(<ArchitectureNodeCard summary={{ ...summary, name }} />);
    expect(screen.getByText(name)).toBeTruthy();
    expect(container.querySelector('img')).toBeNull();
  });
  it('differentiates imports calls and mixed aggregates using stroke patterns', () => {
    const calls = dependencyAppearance(edge);
    const imports = dependencyAppearance({
      ...edge,
      edgeTypes: ['IMPORTS'],
      importEdgeCount: 1,
      callEdgeCount: 0,
    });
    const mixed = dependencyAppearance({
      ...edge,
      edgeTypes: ['IMPORTS', 'CALLS'],
      importEdgeCount: 1,
    });
    expect(calls.strokeDasharray).toBeUndefined();
    expect(imports.strokeDasharray).toBe('5 4');
    expect(mixed.strokeDasharray).toBe('8 3 2 3');
    expect(new Set([calls.stroke, imports.stroke, mixed.stroke]).size).toBe(3);
  });
  it('routes recursive edges above their own node using both distinct ports', () => {
    expect(architectureEdgePath(geometry, true)).toBe(
      'M 240 44 Q 264 44 264 20 L 264 -24 L -24 -24 L -24 20 Q -24 44 0 44',
    );
  });
  it('keeps forward and reverse edge routes directed and visually distinct', () => {
    const forward = architectureEdgePath({ ...geometry, targetX: 336 }, false);
    const reverse = architectureEdgePath({ ...geometry, sourceX: 576 }, false);
    expect(forward.startsWith('M')).toBe(true);
    expect(forward).not.toMatch(/NaN|Infinity/);
    expect(reverse).toBe('M 576 44 Q 600 44 600 20 L 600 -24 L -24 -24 L -24 20 Q -24 44 0 44');
    expect(reverse).not.toBe(forward);
  });
});

const folderSummary: GraphNodeSummary = {
  ...summary,
  id: '00000000-0000-4000-8000-000000000002',
  nodeType: 'folder',
  name: 'src',
  qualifiedName: 'src',
  filePath: 'src',
  dependentFileCount: null,
  isFileRollupHub: null,
};
const functionSummary: GraphNodeSummary = {
  ...summary,
  id: '00000000-0000-4000-8000-000000000003',
  nodeType: 'function',
  name: 'run',
  qualifiedName: 'src/index.ts::run',
  startLine: 1,
  endLine: 3,
  dependentFileCount: null,
  isFileRollupHub: null,
};

function renderNodeViewsOnce(): void {
  vi.mocked(ReactFlow).mockImplementationOnce(({ nodes, nodeTypes }) => {
    const View = nodeTypes?.['archon-node'];
    if (View === undefined) throw new Error('Missing architecture node view.');
    return (
      <div data-testid="flow-renderer">
        {nodes?.map((node) => (
          <View
            key={node.id}
            id={node.id}
            data={node.data}
            type="archon-node"
            dragging={false}
            zIndex={0}
            selectable={false}
            deletable={false}
            selected={false}
            draggable={false}
            isConnectable={false}
            positionAbsoluteX={node.position.x}
            positionAbsoluteY={node.position.y}
          />
        ))}
      </div>
    );
  });
}

function explorableModel(): ArchitectureGraph {
  const nodes = [summary, folderSummary, functionSummary].map((item, index): ArchitectureNode => ({
    id: item.id,
    type: 'archon-node',
    data: { summary: item },
    position: { x: index * 336, y: 0 },
    width: 240,
    height: 88,
  }));
  return { nodes, edges: [], layoutMode: 'dagre' };
}

describe('explicit graph semantic activation', () => {
  it('exposes no semantic actions unless navigation is supplied', () => {
    renderNodeViewsOnce();
    render(<GraphCanvas model={explorableModel()} />);
    expect(screen.getByText('index.ts')).toBeTruthy();
    expect(screen.getAllByText('src')).toHaveLength(2);
    expect(screen.queryByRole('button')).toBeNull();
  });
  it('forwards exact allowed folder and file node identities without mutating the model', () => {
    const graph = explorableModel();
    const snapshot = structuredClone(graph);
    const onExplore = vi.fn();
    renderNodeViewsOnce();
    render(
      <GraphCanvas
        model={graph}
        navigation={{ nodeIds: new Set([summary.id, folderSummary.id]), onExplore }}
      />,
    );
    expect(screen.getAllByRole('button')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Explore src on graph' }));
    fireEvent.click(screen.getByRole('button', { name: 'Explore src/index.ts on graph' }));
    expect(onExplore.mock.calls).toEqual([[folderSummary.id], [summary.id]]);
    expect(graph).toEqual(snapshot);
    const props = vi.mocked(ReactFlow).mock.lastCall?.[0];
    expect(props?.nodes).toBe(graph.nodes);
    expect(props?.edges).toBe(graph.edges);
    expect(props).toMatchObject({
      elementsSelectable: false,
      nodesDraggable: false,
      nodesConnectable: false,
      deleteKeyCode: null,
      zoomOnDoubleClick: false,
    });
  });
  it('does not expose callable nodes even when explicitly listed as targets', () => {
    const onExplore = vi.fn();
    renderNodeViewsOnce();
    render(
      <GraphCanvas
        model={explorableModel()}
        navigation={{ nodeIds: new Set([functionSummary.id]), onExplore }}
      />,
    );
    expect(screen.getByText('run')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(onExplore).not.toHaveBeenCalled();
  });
  it('replaces permitted activation controls when the allowed targets change', () => {
    const graph = explorableModel();
    const previous = vi.fn();
    const current = vi.fn();
    renderNodeViewsOnce();
    const { rerender } = render(
      <GraphCanvas
        model={graph}
        navigation={{ nodeIds: new Set([summary.id]), onExplore: previous }}
      />,
    );
    expect(screen.getByRole('button', { name: 'Explore src/index.ts on graph' })).toBeTruthy();
    renderNodeViewsOnce();
    rerender(
      <GraphCanvas
        model={graph}
        navigation={{ nodeIds: new Set([folderSummary.id]), onExplore: current }}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Explore src/index.ts on graph' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Explore src on graph' }));
    expect(previous).not.toHaveBeenCalled();
    expect(current.mock.calls).toEqual([[folderSummary.id]]);
  });
  it('uses a native focusable button and isolates activation from ancestor click handling', () => {
    const onExplore = vi.fn();
    const ancestorClick = vi.fn();
    render(
      <div onClick={ancestorClick}>
        <ArchitectureNodeCard summary={summary} onExplore={onExplore} />
      </div>,
    );
    const button = screen.getByRole('button', { name: 'Explore src/index.ts on graph' });
    expect(button.tagName).toBe('BUTTON');
    expect(button.getAttribute('type')).toBe('button');
    expect(button.classList.contains('nodrag')).toBe(true);
    expect(button.classList.contains('nopan')).toBe(true);
    button.focus();
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    expect(onExplore).toHaveBeenCalledTimes(1);
    expect(ancestorClick).not.toHaveBeenCalled();
  });
});
