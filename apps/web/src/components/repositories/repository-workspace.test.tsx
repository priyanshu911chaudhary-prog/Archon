import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  GraphZoomLevel,
  RepositoryGraphViewResponse,
  NodeDetailResponse,
} from '@archon/shared/browser';
import type { GraphCanvasNavigation, GraphCanvasSelection } from '@/lib/graph/graph-canvas';
import type { ArchitectureGraph } from '@/lib/graph/graph-layout';
import * as graphLayout from '@/lib/graph/graph-layout';
import { RepositoryWorkspace } from '@/components/repositories/repository-workspace';
import { ApiSessionProvider } from '@/providers/api-session-provider';
import { QueryProvider } from '@/providers/query-provider';

vi.mock('@/lib/graph/graph-canvas', () => ({
  GraphCanvas: ({
    model,
    navigation,
    selection,
  }: {
    readonly model: ArchitectureGraph;
    readonly navigation?: GraphCanvasNavigation;
    readonly selection?: GraphCanvasSelection;
  }) => (
    <section
      aria-label="Interactive dependency graph"
      data-layout-direction={model.direction ?? 'LR'}
    >
      <p>
        {model.nodes.length} nodes · {model.edges.length} directed aggregated edges
      </p>
      {model.nodes.map((node) => (
        <span key={node.id} data-testid="canvas-node">
          {node.data.summary.qualifiedName}
          {selection !== undefined && (
            <button
              type="button"
              aria-pressed={selection.selectedNodeId === node.id}
              aria-label={`Select ${node.data.summary.qualifiedName} on graph`}
              onClick={() => {
                selection.onSelect(node.id);
              }}
            >
              Select
            </button>
          )}
          {navigation?.nodeIds.has(node.id) && (
            <button
              type="button"
              onClick={() => {
                navigation.onExplore(node.id);
              }}
            >
              Explore {node.data.summary.filePath} on graph
            </button>
          )}
        </span>
      ))}
      {selection?.selectedNodeId != null && (
        <button
          type="button"
          onClick={() => {
            selection.onSelect(null);
          }}
        >
          Clear graph selection
        </button>
      )}
      {model.edges.map((edge) => (
        <span key={edge.id} data-testid="canvas-edge">
          {edge.id}
        </span>
      ))}
    </section>
  ),
}));

const REPO = '22222222-2222-4222-8222-2222222222bb';
const NODE = '33333333-3333-4333-8333-3333333333cc';
function graph(
  level: GraphZoomLevel = 'file',
  includeImports = true,
  scopeNodeId: string | null = null,
): RepositoryGraphViewResponse {
  return {
    repository: {
      repoId: REPO,
      owner: 'sample',
      name: 'architecture',
      commitSha: 'abc',
      defaultBranch: 'main',
      status: 'ready',
      fileCount: 1,
      skippedFilesCount: 2,
      emptyJsTs: false,
      graphPersistedAt: '2026-01-01T00:00:00.000Z',
    },
    view: {
      level,
      scopeNodeId,
      scopeFilePath: scopeNodeId === null ? null : 'src/a.ts',
      includeImports,
      hubThreshold: 47,
      complete: true,
    },
    counts: { returnedNodes: 1, returnedEdges: 0 },
    nodes: [
      {
        id: NODE,
        nodeType: 'file',
        name: 'a.ts',
        qualifiedName: 'file:src/a.ts',
        filePath: 'src/a.ts',
        parentNodeId: null,
        isExported: false,
        startLine: 1,
        endLine: 2,
        inDegreeDistinct: 0,
        rawIncomingEdgeCount: 0,
        distinctImporterCount: 0,
        distinctCallerCount: 0,
        dependentFileCount: 0,
        isHub: false,
        isFileRollupHub: false,
      },
    ],
    edges: [],
  };
}
function response(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}
function mount() {
  return render(
    <QueryProvider>
      <ApiSessionProvider>
        <RepositoryWorkspace repoId={REPO} />
      </ApiSessionProvider>
    </QueryProvider>,
  );
}

describe('apps/web functional repository workspace', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows only confirmed persisted metadata and defaults to file projection without overriding the threshold', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response(graph()));
    mount();
    expect(await screen.findByRole('heading', { name: 'sample/architecture' })).toBeVisible();
    expect(screen.getByText('47')).toBeVisible();
    expect(screen.getByText(/Showing 1 of 1 nodes/)).toBeVisible();
    expect(screen.getByRole('region', { name: 'Interactive dependency graph' })).toBeVisible();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      `http://localhost:4000/api/v1/repos/${REPO}/graph?level=file&includeImports=true`,
    );
    expect(fetchSpy.mock.calls[0]?.[1]?.method).toBe('GET');
  });

  it('distinguishes verified empty repositories from empty scoped projections', async () => {
    const empty = graph();
    const noNodes = { ...empty, counts: { returnedNodes: 0, returnedEdges: 0 }, nodes: [] };
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(noNodes))
      .mockResolvedValueOnce(
        response({
          ...noNodes,
          repository: { ...empty.repository, fileCount: 0, skippedFilesCount: 0, emptyJsTs: true },
        }),
      );
    mount();
    expect(
      await screen.findByText(/does not establish that the repository is empty/),
    ).toBeVisible();
    expect(
      screen.queryByRole('region', { name: 'Interactive dependency graph' }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh graph' }));
    expect(await screen.findByText(/No supported JavaScript or TypeScript files/)).toBeVisible();
    expect(
      screen.queryByRole('region', { name: 'Interactive dependency graph' }),
    ).not.toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('hides cached data during revalidation and after an expired repository response', async () => {
    let resolvePending: (value: Response) => void = () => {
      throw new Error('Deferred response not initialized.');
    };
    const pending = new Promise<Response>((resolve) => {
      resolvePending = resolve;
    });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(graph()))
      .mockReturnValueOnce(pending);
    mount();
    expect(await screen.findByRole('heading', { name: 'sample/architecture' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh graph' }));
    expect(await screen.findByText(/Checking current graph availability/)).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'sample/architecture' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('region', { name: 'Interactive dependency graph' }),
    ).not.toBeInTheDocument();
    resolvePending(response({ error: { code: 'REPO_EXPIRED', message: 'RAW_SECRET' } }, 410));
    expect(await screen.findByRole('alert')).toHaveTextContent(/expired/i);
    expect(screen.queryByRole('heading', { name: 'sample/architecture' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('region', { name: 'Interactive dependency graph' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText('RAW_SECRET')).not.toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('uses explicit level and import controls and drills into the selected file scope', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(graph()))
      .mockResolvedValueOnce(response(graph('folder')))
      .mockResolvedValueOnce(response(graph('folder', false)))
      .mockResolvedValueOnce(response(graph('function', false, NODE)));
    mount();
    await screen.findByRole('heading', { name: 'sample/architecture' });
    fireEvent.click(screen.getByRole('button', { name: 'folder' }));
    await screen.findByRole('button', { name: 'Explore src/a.ts' });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Include imports' }));
    await screen.findByRole('button', { name: 'Explore src/a.ts' });
    fireEvent.click(screen.getByRole('button', { name: 'Explore src/a.ts' }));
    expect(await screen.findByRole('heading', { name: 'sample/architecture' })).toBeVisible();
    expect(screen.getByText('Scope: src/a.ts')).toBeVisible();
    expect(fetchSpy.mock.calls.map((call) => call[0])).toEqual([
      `http://localhost:4000/api/v1/repos/${REPO}/graph?level=file&includeImports=true`,
      `http://localhost:4000/api/v1/repos/${REPO}/graph?level=folder&includeImports=true`,
      `http://localhost:4000/api/v1/repos/${REPO}/graph?level=folder&includeImports=false`,
      `http://localhost:4000/api/v1/repos/${REPO}/graph?level=function&scopeNodeId=${NODE}&includeImports=false`,
    ]);
  });

  it('does not dispatch a second graph read while a graph cooldown is active', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      response({ error: { code: 'RATE_LIMITED', message: 'RAW_SECRET' } }, 429, {
        'retry-after': '60',
      }),
    );
    mount();
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh graph' }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/cooldown is active/i);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('aborts an obsolete pending request when the workspace unmounts', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => new Promise<Response>(() => undefined));
    const view = mount();
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
    const signal = fetchSpy.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    view.unmount();
    expect(signal?.aborted).toBe(true);
  });
  it('passes complete confirmed dependency topology to the canvas without additional requests', async () => {
    const first = graph();
    const secondId = '44444444-4444-4444-8444-4444444444dd';
    const firstNode = first.nodes[0];
    if (firstNode === undefined) throw new Error('Missing fixture node.');
    const second = {
      ...firstNode,
      id: secondId,
      name: 'b.ts',
      qualifiedName: 'file:src/b.ts',
      filePath: 'src/b.ts',
      inDegreeDistinct: 1,
      rawIncomingEdgeCount: 1,
      distinctImporterCount: 1,
      dependentFileCount: 1,
    };
    const confirmed: RepositoryGraphViewResponse = {
      ...first,
      repository: { ...first.repository, fileCount: 2 },
      counts: { returnedNodes: 2, returnedEdges: 1 },
      nodes: [...first.nodes, second],
      edges: [
        {
          sourceNodeId: NODE,
          targetNodeId: secondId,
          edgeTypes: ['IMPORTS'],
          importEdgeCount: 1,
          callEdgeCount: 0,
          distinctCallPairs: 0,
          minCallSiteLine: null,
          isSelfEdge: false,
        },
      ],
    };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response(confirmed));
    mount();
    expect(
      await screen.findByRole('region', { name: 'Interactive dependency graph' }),
    ).toBeVisible();
    expect(screen.getAllByTestId('canvas-node')).toHaveLength(2);
    expect(screen.getByTestId('canvas-edge')).toHaveTextContent(`${NODE}:${secondId}`);
    expect(screen.getByText(/Showing 2 of 2 nodes/)).toBeVisible();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('semantic workspace navigation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('drills through graph activation and restores visited views with the current import filter', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(graph()))
      .mockResolvedValueOnce(response(graph('function', true, NODE)))
      .mockResolvedValueOnce(response(graph('function', false, NODE)))
      .mockResolvedValueOnce(response(graph('file', false)));
    mount();
    expect(screen.getByRole('button', { name: 'Back to previous view' })).toBeDisabled();
    fireEvent.click(await screen.findByRole('button', { name: 'Explore src/a.ts on graph' }));
    expect(screen.getByRole('heading', { name: 'Graph navigation' })).toHaveFocus();
    await screen.findByRole('heading', { name: 'sample/architecture' });
    expect(screen.getByText('Scope: src/a.ts')).toBeVisible();
    expect(
      screen.queryByRole('button', { name: 'Explore src/a.ts on graph' }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Include imports' }));
    await screen.findByRole('heading', { name: 'sample/architecture' });
    fireEvent.click(screen.getByRole('button', { name: 'Back to previous view' }));
    expect(await screen.findByRole('button', { name: 'Explore src/a.ts on graph' })).toBeVisible();
    expect(screen.getByRole('checkbox', { name: 'Include imports' })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Back to previous view' })).toBeDisabled();
    expect(fetchSpy.mock.calls.map((call) => call[0])).toEqual([
      `http://localhost:4000/api/v1/repos/${REPO}/graph?level=file&includeImports=true`,
      `http://localhost:4000/api/v1/repos/${REPO}/graph?level=function&scopeNodeId=${NODE}&includeImports=true`,
      `http://localhost:4000/api/v1/repos/${REPO}/graph?level=function&scopeNodeId=${NODE}&includeImports=false`,
      `http://localhost:4000/api/v1/repos/${REPO}/graph?level=file&includeImports=false`,
    ]);
  });

  it('restores a specific historical visit and removes intervening visits', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(graph()))
      .mockResolvedValueOnce(response(graph('folder')))
      .mockResolvedValueOnce(response(graph('function', true, NODE)))
      .mockResolvedValueOnce(response(graph()));
    mount();
    await screen.findByRole('button', { name: 'Explore src/a.ts on graph' });
    fireEvent.click(screen.getByRole('button', { name: 'folder' }));
    await screen.findByRole('button', { name: 'Explore src/a.ts on graph' });
    fireEvent.click(screen.getByRole('button', { name: 'Explore src/a.ts' }));
    await screen.findByRole('heading', { name: 'sample/architecture' });
    fireEvent.click(screen.getByRole('button', { name: 'Return to visit 1: All files' }));
    expect(await screen.findByRole('button', { name: 'Explore src/a.ts on graph' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Back to previous view' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Return to visit/ })).not.toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });

  it('removes both activation paths during refresh and after an unavailable graph response', async () => {
    let settle: (value: Response) => void = () => {
      throw new Error('Deferred response not initialized.');
    };
    const pending = new Promise<Response>((resolve) => {
      settle = resolve;
    });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(graph()))
      .mockReturnValueOnce(pending);
    mount();
    await screen.findByRole('button', { name: 'Explore src/a.ts on graph' });
    expect(screen.getByRole('button', { name: 'Explore src/a.ts' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh graph' }));
    await screen.findByText(/Checking current graph availability/);
    expect(screen.queryByRole('button', { name: /^Explore/ })).not.toBeInTheDocument();
    settle(response({ error: { code: 'REPO_EXPIRED', message: 'RAW_SECRET' } }, 410));
    expect(await screen.findByRole('alert')).toHaveTextContent(/expired/i);
    expect(screen.queryByRole('button', { name: /^Explore/ })).not.toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

describe('local graph layout controls', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('switches layout direction without a graph request or navigation history change', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response(graph()));
    mount();
    const canvas = await screen.findByRole('region', { name: 'Interactive dependency graph' });
    const horizontal = screen.getByRole('button', { name: 'Left to right' });
    const vertical = screen.getByRole('button', { name: 'Top to bottom' });
    expect(horizontal).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(vertical);
    expect(canvas).toHaveAttribute('data-layout-direction', 'TB');
    expect(vertical).toHaveAttribute('aria-pressed', 'true');
    expect(horizontal).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: 'Back to previous view' })).toBeDisabled();
    fireEvent.click(horizontal);
    expect(canvas).toHaveAttribute('data-layout-direction', 'LR');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
  it('resets layout direction when an explicit refresh revalidates the view', async () => {
    let resolveRefresh: (value: Response) => void = () => {
      throw new Error('Refresh not initialized.');
    };
    const pending = new Promise<Response>((resolve) => {
      resolveRefresh = resolve;
    });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(graph()))
      .mockReturnValueOnce(pending);
    mount();
    await screen.findByRole('region', { name: 'Interactive dependency graph' });
    fireEvent.click(screen.getByRole('button', { name: 'Top to bottom' }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh graph' }));
    await screen.findByText(/Checking current graph availability/);
    expect(screen.queryByRole('button', { name: 'Top to bottom' })).toBeNull();
    resolveRefresh(response(graph()));
    expect(
      await screen.findByRole('region', { name: 'Interactive dependency graph' }),
    ).toHaveAttribute('data-layout-direction', 'LR');
    expect(screen.getByRole('button', { name: 'Left to right' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

const OTHER_NODE = '44444444-4444-4444-8444-4444444444dd';
const OTHER_REPO = '55555555-5555-4555-8555-5555555555ee';
function twoNodeGraph(): RepositoryGraphViewResponse {
  const original = graph();
  const first = original.nodes[0];
  if (first === undefined) throw new Error('Missing fixture.');
  return {
    ...original,
    repository: { ...original.repository, fileCount: 2 },
    counts: { returnedNodes: 2, returnedEdges: 0 },
    nodes: [
      first,
      {
        ...first,
        id: OTHER_NODE,
        name: 'b.ts',
        qualifiedName: 'file:src/b.ts',
        filePath: 'src/b.ts',
      },
    ],
  };
}
function selectionDetail(nodeId = NODE, repoId = REPO): NodeDetailResponse {
  const name = nodeId === NODE ? 'a.ts' : 'b.ts';
  return {
    node: {
      id: nodeId,
      repoId,
      nodeType: 'file',
      name,
      qualifiedName: `file:src/${name}`,
      filePath: `src/${name}`,
      parentNodeId: null,
      isExported: false,
      startLine: 1,
      endLine: 2,
      contentHash: null,
      snippet: 'HIDDEN_SOURCE_SENTINEL',
    },
    ancestors: [],
    degree: {
      inDegreeDistinct: 0,
      rawIncomingEdgeCount: 0,
      outDegreeDistinct: 0,
      rawOutgoingEdgeCount: 0,
      distinctImporterCount: 0,
      distinctCallerCount: 0,
      dependentFileCount: 0,
      hubThreshold: 47,
      isHub: false,
      isFileRollupHub: false,
    },
    children: { items: [], totalCount: 0, page: { limit: 20, hasMore: false, nextCursor: null } },
  };
}
function detailUrl(nodeId = NODE, repoId = REPO): string {
  return `http://localhost:4000/api/v1/repos/${repoId}/nodes/${nodeId}?hubThreshold=47&childrenLimit=20`;
}
function selectFirst() {
  fireEvent.click(screen.getByRole('button', { name: 'Select file:src/a.ts on graph' }));
}
function deferredResponse() {
  let resolve: (value: Response) => void = () => {
    throw new Error('Deferred response not initialized.');
  };
  const promise = new Promise<Response>((settle) => {
    resolve = settle;
  });
  return {
    promise,
    resolve: (value: Response) => {
      resolve(value);
    },
  };
}

describe('confirmed workspace selection lifecycle', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('isolates impact and report identity during selection changes without React warnings or stale requests', async () => {
    const errors = vi.spyOn(console, 'error');
    const pending = deferredResponse();
    const confirmed = twoNodeGraph();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        response({
          ...confirmed,
          repository: { ...confirmed.repository, commitSha: 'a'.repeat(40) },
        }),
      )
      .mockResolvedValueOnce(response(selectionDetail()))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(response(selectionDetail(OTHER_NODE)));
    mount();
    await screen.findByRole('button', { name: 'Select file:src/a.ts on graph' });
    selectFirst();
    await screen.findByRole('heading', { name: 'a.ts' });
    fireEvent.click(screen.getByRole('button', { name: 'Open AI Risk activity' }));
    const report = screen.getByRole('region', { name: 'AI risk report' });
    fireEvent.change(within(report).getByRole('combobox', { name: 'Report depth' }), {
      target: { value: '3' },
    });
    fireEvent.click(within(report).getByRole('button', { name: 'Generate risk report' }));
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    });
    const request = fetchSpy.mock.calls[2];
    expect(request?.[0]).toBe(
      `http://localhost:4000/api/v1/repos/${REPO}/nodes/${NODE}/risk-report`,
    );
    expect(request?.[1]?.body).toBe('{"maxDepth":3,"hubThreshold":47}');
    const signal = request?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Select file:src/b.ts from preview' }));
    await screen.findByRole('heading', { name: 'b.ts' });
    expect(signal?.aborted).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Open AI Risk activity' }));
    const replacement = screen.getByRole('region', { name: 'AI risk report' });
    expect(replacement).not.toBe(report);
    expect(within(replacement).getByRole('combobox', { name: 'Report depth' })).toHaveValue('2');
    expect(within(replacement).getByRole('button', { name: 'Generate risk report' })).toBeEnabled();
    await act(async () => {
      pending.resolve(response({ late: 'obsolete result' }));
      await pending.promise;
    });
    expect(within(replacement).queryByRole('alert')).toBeNull();
    expect(within(replacement).queryByRole('region', { name: 'Advisory AI analysis' })).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(4);
    fireEvent.click(screen.getByRole('button', { name: 'Clear graph selection' }));
    expect(screen.queryByRole('region', { name: 'AI risk report' })).toBeNull();
    expect(errors).not.toHaveBeenCalled();
  });
  it('keeps graph and search owners mounted when changing workspace focus', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response(graph()));
    const layoutSpy = vi.spyOn(graphLayout, 'buildArchitectureGraph');
    mount();
    const canvas = await screen.findByRole('region', { name: 'Interactive dependency graph' });
    const grid = canvas.closest('.archon-ide-grid');
    const calls = layoutSpy.mock.calls.length;
    expect(grid).toHaveAttribute('data-focus', 'graph');
    fireEvent.click(screen.getByRole('button', { name: 'Open Search and Index activity' }));
    const panel = screen.getByRole('region', { name: 'Repository code search' });
    expect(grid).toHaveAttribute('data-focus', 'investigation');
    fireEvent.click(screen.getByRole('button', { name: 'Expand workbench' }));
    fireEvent.click(screen.getByRole('button', { name: 'Focus architecture map' }));
    expect(grid).toHaveAttribute('data-focus', 'graph');
    expect(grid).toHaveAttribute('data-workbench', 'expanded');
    expect(screen.getByRole('region', { name: 'Interactive dependency graph' })).toBe(canvas);
    expect(screen.getByRole('region', { name: 'Repository code search' })).toBe(panel);
    fireEvent.click(screen.getByRole('button', { name: 'Focus structural explorer' }));
    expect(grid).toHaveAttribute('data-focus', 'explorer');
    expect(screen.getByRole('searchbox', { name: 'Search graph nodes' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Hide workbench' }));
    expect(panel).toBeInTheDocument();
    expect(panel).not.toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Open Search and Index activity' }));
    expect(screen.getByRole('region', { name: 'Repository code search' })).toBe(panel);
    expect(layoutSpy).toHaveBeenCalledTimes(calls);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('retains the local explorer filter when collapsed and restores keyboard access without graph reads', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response(graph()));
    const layoutSpy = vi.spyOn(graphLayout, 'buildArchitectureGraph');
    mount();
    const preview = await screen.findByRole('region', { name: 'Graph node preview' });
    const search = within(preview).getByRole('searchbox', { name: 'Search graph nodes' });
    const canvas = screen.getByRole('region', { name: 'Interactive dependency graph' });
    const layoutCalls = layoutSpy.mock.calls.length;
    fireEvent.change(search, { target: { value: 'a.ts' } });
    fireEvent.click(screen.getByRole('button', { name: 'Hide explorer' }));
    expect(preview).toBeInTheDocument();
    expect(preview).not.toBeVisible();
    const browse = screen.getByRole('button', { name: 'Browse nodes without using the canvas' });
    expect(browse).toHaveFocus();
    fireEvent.click(browse);
    expect(search).toHaveFocus();
    expect(search).toHaveValue('a.ts');
    expect(preview).toBeVisible();
    expect(screen.getByRole('region', { name: 'Interactive dependency graph' })).toBe(canvas);
    expect(layoutSpy).toHaveBeenCalledTimes(layoutCalls);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps a pending risk request mounted across activities, expansion and workbench hiding', async () => {
    const pending = deferredResponse();
    const confirmed = twoNodeGraph();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        response({
          ...confirmed,
          repository: { ...confirmed.repository, commitSha: 'a'.repeat(40) },
        }),
      )
      .mockResolvedValueOnce(response(selectionDetail()))
      .mockReturnValueOnce(pending.promise);
    mount();
    await screen.findByRole('button', { name: 'Select file:src/a.ts on graph' });
    selectFirst();
    await screen.findByRole('heading', { name: 'a.ts' });
    const openRisk = screen.getByRole('button', { name: 'Open AI Risk activity' });
    fireEvent.click(openRisk);
    const report = screen.getByRole('region', { name: 'AI risk report' });
    fireEvent.click(within(report).getByRole('button', { name: 'Generate risk report' }));
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    });
    const signal = fetchSpy.mock.calls[2]?.[1]?.signal;
    expect(signal).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Open Search and Index activity' }));
    expect(report).toBeInTheDocument();
    expect(report).not.toBeVisible();
    expect(screen.getByRole('button', { name: 'Open repository search' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Expand workbench' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hide workbench' }));
    expect(screen.getByRole('button', { name: 'Open Search and Index activity' })).toHaveFocus();
    expect(report).toBeInTheDocument();
    expect(signal?.aborted).toBe(false);
    fireEvent.click(openRisk);
    expect(screen.getByRole('region', { name: 'AI risk report' })).toBe(report);
    expect(within(report).getByRole('button', { name: 'Generate risk report' })).toBeDisabled();
    expect(within(report).getByRole('button', { name: 'Cancel risk report' })).toBeEnabled();
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    fireEvent.click(within(report).getByRole('button', { name: 'Cancel risk report' }));
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      pending.resolve(response({ late: 'cancelled' }));
      await pending.promise;
    });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('preserves pending index and search operations and keeps explicit close distinct from hiding', async () => {
    const confirmed = graph();
    const snapshot = {
      commitSha: 'a'.repeat(40),
      graphPersistedAt: confirmed.repository.graphPersistedAt,
    };
    const index = {
      ...snapshot,
      repoId: REPO,
      status: 'degraded',
      enabled: true,
      totalNodes: 2,
      indexedNodes: 1,
    };
    const ready = { ...index, status: 'ready', indexedNodes: 2 };
    const indexing = deferredResponse();
    const searching = deferredResponse();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        response({ ...confirmed, repository: { ...confirmed.repository, ...snapshot } }),
      )
      .mockResolvedValueOnce(response(selectionDetail()))
      .mockResolvedValueOnce(response(index))
      .mockReturnValueOnce(indexing.promise)
      .mockReturnValueOnce(searching.promise)
      .mockResolvedValueOnce(response(selectionDetail(OTHER_NODE)))
      .mockResolvedValueOnce(
        response(
          { error: { code: 'SEARCH_UNAVAILABLE', message: 'PRIVATE_SEARCH_DIAGNOSTIC' } },
          503,
        ),
      );
    mount();
    await screen.findByRole('button', { name: 'Select file:src/a.ts on graph' });
    selectFirst();
    await screen.findByRole('heading', { name: 'a.ts' });
    const primaryInspector = screen.getByRole('region', { name: 'Node inspector' });
    const searchActivity = screen.getByRole('button', { name: 'Open Search and Index activity' });
    fireEvent.click(searchActivity);
    const panel = screen.getByRole('region', { name: 'Repository code search' });
    fireEvent.click(within(panel).getByRole('button', { name: 'Open repository search' }));
    fireEvent.change(within(panel).getByRole('searchbox', { name: 'Repository search query' }), {
      target: { value: 'cache' },
    });
    fireEvent.click(within(panel).getByRole('radio', { name: 'hybrid' }));
    fireEvent.click(within(panel).getByRole('button', { name: 'Show index controls' }));
    fireEvent.click(within(panel).getByRole('button', { name: 'Check index status' }));
    await within(panel).findByText('1 of 2 nodes indexed.');
    fireEvent.click(within(panel).getByRole('button', { name: 'Index or continue' }));
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(4);
    });
    const indexSignal = fetchSpy.mock.calls[3]?.[1]?.signal;
    expect(indexSignal).toBeDefined();
    expect(within(panel).getByRole('button', { name: 'Close repository search' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Open Hubs activity' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hide workbench' }));
    expect(indexSignal?.aborted).toBe(false);
    expect(panel).toBeInTheDocument();
    expect(panel).not.toBeVisible();
    await act(async () => {
      indexing.resolve(response(ready));
      await indexing.promise;
    });
    fireEvent.click(searchActivity);
    expect(screen.getByRole('region', { name: 'Repository code search' })).toBe(panel);
    expect(await within(panel).findByText('2 of 2 nodes indexed.')).toBeVisible();
    fireEvent.click(within(panel).getByRole('button', { name: 'Search repository' }));
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(5);
    });
    const searchSignal = fetchSpy.mock.calls[4]?.[1]?.signal;
    expect(searchSignal).toBeDefined();
    expect(within(panel).getByRole('button', { name: 'Close repository search' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Open Impact activity' }));
    expect(searchSignal?.aborted).toBe(false);
    await act(async () => {
      searching.resolve(
        response({
          ...snapshot,
          repoId: REPO,
          requestedMode: 'hybrid',
          mode: 'keyword',
          fallbackReason: 'provider_unavailable',
          index: ready,
          results: [
            {
              id: OTHER_NODE,
              nodeType: 'file',
              name: 'b.ts',
              qualifiedName: 'file:src/b.ts',
              filePath: 'src/b.ts',
              startLine: 1,
              endLine: 2,
              keywordRank: 1,
              semanticRank: null,
            },
          ],
        }),
      );
      await searching.promise;
    });
    fireEvent.click(searchActivity);
    expect(
      await within(panel).findByText('Keyword fallback: The embedding provider is unavailable.'),
    ).toBeVisible();
    fireEvent.click(within(panel).getByRole('button', { name: 'Inspect b.ts' }));
    const offView = await screen.findByRole('region', { name: 'Off-view search inspection' });
    expect(await within(offView).findByRole('heading', { name: 'b.ts' })).toBeVisible();
    expect(screen.getAllByTestId('canvas-node')).toHaveLength(1);
    expect(primaryInspector).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Select file:src/a.ts on graph' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    fireEvent.click(within(panel).getByRole('button', { name: 'Close repository search' }));
    expect(offView).not.toBeInTheDocument();
    fireEvent.click(within(panel).getByRole('button', { name: 'Open repository search' }));
    expect(within(panel).getByRole('searchbox', { name: 'Repository search query' })).toHaveValue(
      'cache',
    );
    expect(within(panel).getByRole('radio', { name: 'hybrid' })).toBeChecked();
    expect(within(panel).queryByRole('region', { name: 'Ranked search results' })).toBeNull();
    expect(within(panel).queryByLabelText('Embedding index status')).toBeNull();
    expect(within(panel).queryByRole('alert')).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(6);
    fireEvent.click(within(panel).getByRole('button', { name: 'Search repository' }));
    expect(await within(panel).findByRole('alert')).toBeVisible();
    expect(screen.queryByText('PRIVATE_SEARCH_DIAGNOSTIC')).toBeNull();
    fireEvent.click(within(panel).getByRole('button', { name: 'Close repository search' }));
    fireEvent.click(within(panel).getByRole('button', { name: 'Open repository search' }));
    expect(within(panel).queryByRole('alert')).toBeNull();
    expect(within(panel).getByRole('searchbox', { name: 'Repository search query' })).toHaveValue(
      'cache',
    );
    expect(within(panel).getByRole('radio', { name: 'hybrid' })).toBeChecked();
    expect(fetchSpy).toHaveBeenCalledTimes(7);
  });

  it('shares selection between canvas and preview and clears without graph reads', async () => {
    const layoutSpy = vi.spyOn(graphLayout, 'buildArchitectureGraph');
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(graph()))
      .mockResolvedValueOnce(response(selectionDetail()))
      .mockResolvedValueOnce(response(selectionDetail()));
    mount();
    const select = await screen.findByRole('button', { name: 'Select file:src/a.ts on graph' });
    const layoutCalls = layoutSpy.mock.calls.length;
    expect(layoutCalls).toBeGreaterThan(0);
    expect(screen.queryByRole('region', { name: 'Node inspector' })).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    fireEvent.click(select);
    expect(await screen.findByRole('heading', { name: 'a.ts' })).toBeVisible();
    expect(select).toHaveAttribute('aria-pressed', 'true');
    expect(
      screen.getByRole('button', { name: 'Select file:src/a.ts from preview' }),
    ).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText('HIDDEN_SOURCE_SENTINEL')).toBeNull();
    expect(screen.getByRole('button', { name: 'Back to previous view' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Clear graph selection' }));
    expect(screen.queryByRole('region', { name: 'Node inspector' })).toBeNull();
    expect(select).toHaveAttribute('aria-pressed', 'false');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Select file:src/a.ts from preview' }));
    expect(await screen.findByRole('heading', { name: 'a.ts' })).toBeVisible();
    expect(select).toHaveAttribute('aria-pressed', 'true');
    expect(fetchSpy.mock.calls.map((call) => call[0])).toEqual([
      `http://localhost:4000/api/v1/repos/${REPO}/graph?level=file&includeImports=true`,
      detailUrl(),
      detailUrl(),
    ]);
    expect(layoutSpy).toHaveBeenCalledTimes(layoutCalls);
  });
  it('cancels obsolete node details and never shows a late response for the previous node', async () => {
    const pending = deferredResponse();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(twoNodeGraph()))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(response(selectionDetail(OTHER_NODE)));
    mount();
    await screen.findByRole('button', { name: 'Select file:src/a.ts on graph' });
    selectFirst();
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });
    const signal = fetchSpy.mock.calls[1]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Select file:src/b.ts from preview' }));
    expect(await screen.findByRole('heading', { name: 'b.ts' })).toBeVisible();
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      pending.resolve(response(selectionDetail()));
      await pending.promise;
    });
    expect(screen.queryByRole('heading', { name: 'a.ts' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Select file:src/b.ts on graph' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(fetchSpy.mock.calls.map((call) => call[0])).toEqual([
      `http://localhost:4000/api/v1/repos/${REPO}/graph?level=file&includeImports=true`,
      detailUrl(),
      detailUrl(OTHER_NODE),
    ]);
  });
  it('retains confirmed selection and inspector across explicit layout direction changes', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(graph()))
      .mockResolvedValueOnce(response(selectionDetail()));
    mount();
    await screen.findByRole('button', { name: 'Select file:src/a.ts on graph' });
    selectFirst();
    const detail = await screen.findByRole('heading', { name: 'a.ts' });
    fireEvent.click(screen.getByRole('button', { name: 'Top to bottom' }));
    expect(screen.getByRole('region', { name: 'Interactive dependency graph' })).toHaveAttribute(
      'data-layout-direction',
      'TB',
    );
    expect(screen.getByRole('heading', { name: 'a.ts' })).toBe(detail);
    expect(screen.getByRole('button', { name: 'Select file:src/a.ts on graph' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
  it('discards selection on semantic drill and history restore even when a node ID is reused', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(graph()))
      .mockResolvedValueOnce(response(selectionDetail()))
      .mockResolvedValueOnce(response(graph('function', true, NODE)))
      .mockResolvedValueOnce(response(graph()));
    mount();
    await screen.findByRole('button', { name: 'Select file:src/a.ts on graph' });
    selectFirst();
    await screen.findByRole('heading', { name: 'a.ts' });
    fireEvent.click(screen.getByRole('button', { name: 'Explore src/a.ts on graph' }));
    expect(
      await screen.findByRole('button', { name: 'Select file:src/a.ts on graph' }),
    ).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByRole('region', { name: 'Node inspector' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back to previous view' }));
    expect(
      await screen.findByRole('button', { name: 'Select file:src/a.ts on graph' }),
    ).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByRole('region', { name: 'Node inspector' })).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });
  it('clears pending selection on filter changes and hides inspector on refresh failure', async () => {
    const pending = deferredResponse();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(graph()))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(response(graph('file', false)))
      .mockResolvedValueOnce(response(selectionDetail()))
      .mockResolvedValueOnce(
        response({ error: { code: 'REPO_EXPIRED', message: 'RAW_SECRET' } }, 410),
      );
    mount();
    await screen.findByRole('button', { name: 'Select file:src/a.ts on graph' });
    selectFirst();
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });
    const signal = fetchSpy.mock.calls[1]?.[1]?.signal;
    fireEvent.click(screen.getByRole('checkbox', { name: 'Include imports' }));
    expect(
      await screen.findByRole('button', { name: 'Select file:src/a.ts on graph' }),
    ).toHaveAttribute('aria-pressed', 'false');
    expect(signal?.aborted).toBe(true);
    expect(screen.queryByRole('region', { name: 'Node inspector' })).toBeNull();
    await act(async () => {
      pending.resolve(response(selectionDetail()));
      await pending.promise;
    });
    selectFirst();
    await screen.findByRole('heading', { name: 'a.ts' });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh graph' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/expired/i);
    expect(screen.queryByRole('region', { name: 'Node inspector' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Select/ })).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(5);
  });
  it('does not carry selection or node detail queries across repository identities', async () => {
    const nextGraph = graph();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(graph()))
      .mockResolvedValueOnce(response(selectionDetail()))
      .mockResolvedValueOnce(
        response({ ...nextGraph, repository: { ...nextGraph.repository, repoId: OTHER_REPO } }),
      )
      .mockResolvedValueOnce(response(selectionDetail(NODE, OTHER_REPO)));
    const view = (repoId: string) => (
      <QueryProvider>
        <ApiSessionProvider>
          <RepositoryWorkspace repoId={repoId} />
        </ApiSessionProvider>
      </QueryProvider>
    );
    const mounted = render(view(REPO));
    await screen.findByRole('button', { name: 'Select file:src/a.ts on graph' });
    selectFirst();
    await screen.findByRole('heading', { name: 'a.ts' });
    mounted.rerender(view(OTHER_REPO));
    expect(
      await screen.findByRole('button', { name: 'Select file:src/a.ts on graph' }),
    ).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByRole('region', { name: 'Node inspector' })).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    selectFirst();
    await screen.findByRole('heading', { name: 'a.ts' });
    expect(fetchSpy.mock.calls.map((call) => call[0])).toEqual([
      `http://localhost:4000/api/v1/repos/${REPO}/graph?level=file&includeImports=true`,
      detailUrl(),
      `http://localhost:4000/api/v1/repos/${OTHER_REPO}/graph?level=file&includeImports=true`,
      detailUrl(NODE, OTHER_REPO),
    ]);
  });
});

function manyNodes(): RepositoryGraphViewResponse {
  const first = graph();
  const node = first.nodes[0];
  if (node === undefined) throw new Error('Missing fixture node.');
  const nodes = [
    node,
    ...Array.from({ length: 104 }, (_, index) => {
      const name = `item-${String(index + 1).padStart(3, '0')}.ts`;
      return {
        ...node,
        id: `55555555-5555-4555-8555-${String(index + 1).padStart(12, '0')}`,
        name,
        filePath: `src/${name}`,
        qualifiedName: `file:src/${name}`,
      };
    }),
  ];
  return {
    ...first,
    repository: { ...first.repository, fileCount: nodes.length },
    counts: { returnedNodes: nodes.length, returnedEdges: 0 },
    nodes,
  };
}

describe('accessible local graph node browsing', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('focuses the local node search without making another request', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response(graph()));
    mount();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Browse nodes without using the canvas' }),
    );
    expect(screen.getByRole('searchbox', { name: 'Search graph nodes' })).toHaveFocus();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
  it('pages all confirmed nodes without changing the graph or recalculating layout', async () => {
    const layoutSpy = vi.spyOn(graphLayout, 'buildArchitectureGraph');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response(manyNodes()));
    mount();
    const preview = within(await screen.findByRole('region', { name: 'Graph node preview' }));
    const layoutCalls = layoutSpy.mock.calls.length;
    expect(preview.getAllByRole('listitem')).toHaveLength(100);
    expect(preview.getByRole('button', { name: 'Previous nodes page' })).toBeDisabled();
    fireEvent.click(preview.getByRole('button', { name: 'Next nodes page' }));
    expect(preview.getAllByRole('listitem')).toHaveLength(5);
    expect(preview.getByText('Page 2 of 2')).toBeVisible();
    expect(preview.getByRole('button', { name: 'Next nodes page' })).toBeDisabled();
    expect(screen.getAllByTestId('canvas-node')).toHaveLength(105);
    fireEvent.click(preview.getByRole('button', { name: 'Previous nodes page' }));
    expect(preview.getAllByRole('listitem')).toHaveLength(100);
    expect(layoutSpy.mock.calls).toHaveLength(layoutCalls);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
  it('searches beyond the first page and preserves selection when filtered out', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(manyNodes()))
      .mockResolvedValueOnce(response(selectionDetail()));
    mount();
    await screen.findByRole('button', { name: 'Select file:src/a.ts on graph' });
    selectFirst();
    await screen.findByRole('heading', { name: 'a.ts' });
    const preview = within(screen.getByRole('region', { name: 'Graph node preview' }));
    const search = preview.getByRole('searchbox', { name: 'Search graph nodes' });
    fireEvent.change(search, { target: { value: '  ITEM-104.TS  ' } });
    expect(preview.getAllByRole('listitem')).toHaveLength(1);
    expect(
      preview.getByRole('button', { name: 'Select file:src/item-104.ts from preview' }),
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Select file:src/a.ts on graph' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByRole('region', { name: 'Node inspector' })).toBeVisible();
    fireEvent.change(search, { target: { value: 'no-such-node' } });
    expect(preview.getByText('No graph nodes match your search.')).toBeVisible();
    expect(preview.queryByRole('listitem')).toBeNull();
    fireEvent.change(search, { target: { value: '' } });
    expect(
      preview.getByRole('button', { name: 'Select file:src/a.ts from preview' }),
    ).toHaveAttribute('aria-pressed', 'true');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
  it('resets search and page on a confirmed view change', async () => {
    const initial = manyNodes();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(initial))
      .mockResolvedValueOnce(
        response({ ...initial, view: { ...initial.view, includeImports: false } }),
      );
    mount();
    const preview = within(await screen.findByRole('region', { name: 'Graph node preview' }));
    fireEvent.click(preview.getByRole('button', { name: 'Next nodes page' }));
    expect(preview.getByText('Page 2 of 2')).toBeVisible();
    fireEvent.change(preview.getByRole('searchbox', { name: 'Search graph nodes' }), {
      target: { value: 'item-104' },
    });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Include imports' }));
    const next = within(await screen.findByRole('region', { name: 'Graph node preview' }));
    expect(next.getByRole('searchbox', { name: 'Search graph nodes' })).toHaveValue('');
    expect(next.getByText('Page 1 of 2')).toBeVisible();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

describe('workspace recovery guidance', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('guides scope recovery without automatic requests or exposing rejected data', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        response({ error: { code: 'GRAPH_SCOPE_REQUIRED', message: 'RAW_SECRET' } }, 422),
      )
      .mockResolvedValueOnce(response(graph('folder')));
    mount();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Choose a coarser projection or narrower scope',
    );
    expect(screen.queryByText('RAW_SECRET')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('region', { name: 'Interactive dependency graph' }),
    ).not.toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'folder' }));
    expect(await screen.findByRole('heading', { name: 'sample/architecture' })).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
