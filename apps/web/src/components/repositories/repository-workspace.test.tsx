import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GraphZoomLevel, RepositoryGraphViewResponse } from '@archon/shared/browser';
import type { GraphCanvasNavigation } from '@/lib/graph/graph-canvas';
import type { ArchitectureGraph } from '@/lib/graph/graph-layout';
import { RepositoryWorkspace } from '@/components/repositories/repository-workspace';
import { ApiSessionProvider } from '@/providers/api-session-provider';
import { QueryProvider } from '@/providers/query-provider';

vi.mock('@/lib/graph/graph-canvas', () => ({
  GraphCanvas: ({
    model,
    navigation,
  }: {
    readonly model: ArchitectureGraph;
    readonly navigation?: GraphCanvasNavigation;
  }) => (
    <section aria-label="Interactive dependency graph">
      <p>
        {model.nodes.length} nodes · {model.edges.length} directed aggregated edges
      </p>
      {model.nodes.map((node) => (
        <span key={node.id} data-testid="canvas-node">
          {node.data.summary.qualifiedName}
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
