import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  BlastRadiusResponse,
  GraphNodeSummary,
  NodeDetailResponse,
  NodeEdgesResponse,
  RepositoryGraphViewResponse,
  RepositoryHubsResponse,
} from '@archon/shared/browser';
import { ChangeImpact } from '@/components/repositories/change-impact';
import { NodeInspector } from '@/components/repositories/node-inspector';
import { RepositoryWorkspace } from '@/components/repositories/repository-workspace';
import { QueryProvider } from '@/providers/query-provider';
import { ApiSessionProvider } from '@/providers/api-session-provider';
import type { ReactElement } from 'react';
import type { AnalysisOverlay } from '@/lib/graph/graph-canvas';

vi.mock('@/lib/graph/graph-canvas', () => ({
  GraphCanvas: () => <p>Confirmed architecture canvas</p>,
}));

const REPO = '11111111-1111-4111-8111-1111111111aa';
const NODE = '22222222-2222-4222-8222-2222222222bb';
const PEER = '33333333-3333-4333-8333-3333333333cc';
const EDGE = '44444444-4444-4444-8444-4444444444dd';

function file(id: string = NODE): GraphNodeSummary {
  return {
    id,
    nodeType: 'file',
    name: 'a.ts',
    qualifiedName: 'file:src/a.ts',
    filePath: 'src/a.ts',
    parentNodeId: null,
    isExported: false,
    startLine: 1,
    endLine: 10,
    inDegreeDistinct: 0,
    rawIncomingEdgeCount: 0,
    distinctImporterCount: 0,
    distinctCallerCount: 0,
    dependentFileCount: 0,
    isHub: false,
    isFileRollupHub: false,
  };
}

function graph(): RepositoryGraphViewResponse {
  return {
    repository: {
      repoId: REPO,
      owner: 'owner',
      name: 'repo',
      commitSha: 'abc',
      defaultBranch: 'main',
      status: 'ready',
      fileCount: 1,
      skippedFilesCount: 0,
      emptyJsTs: false,
      graphPersistedAt: '2026-01-01T00:00:00.000Z',
    },
    view: {
      level: 'file',
      scopeNodeId: null,
      scopeFilePath: null,
      includeImports: true,
      hubThreshold: 47,
      complete: true,
    },
    counts: { returnedNodes: 1, returnedEdges: 0 },
    nodes: [file()],
    edges: [],
  };
}

function detail(): NodeDetailResponse {
  return {
    node: {
      id: NODE,
      repoId: REPO,
      nodeType: 'file',
      name: 'a.ts',
      qualifiedName: 'file:src/a.ts',
      filePath: 'src/a.ts',
      parentNodeId: null,
      isExported: false,
      startLine: 1,
      endLine: 10,
      contentHash: null,
      snippet: 'const x = 1;',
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

function edges(): NodeEdgesResponse {
  return {
    nodeId: NODE,
    direction: 'incoming',
    edgeType: 'all',
    peerNodeId: null,
    items: [
      {
        edgeId: EDGE,
        edgeType: 'CALLS',
        direction: 'incoming',
        sourceNodeId: PEER,
        targetNodeId: NODE,
        peerNode: {
          id: PEER,
          nodeType: 'function',
          name: 'f',
          qualifiedName: 'src/b.ts::fn:f',
          filePath: 'src/b.ts',
          isExported: false,
          startLine: 1,
          endLine: 2,
        },
        callSiteLine: 2,
        callSiteSnippet: 'f();',
      },
    ],
    page: { limit: 20, hasMore: false, nextCursor: null },
  };
}

function hubs(): RepositoryHubsResponse {
  return {
    threshold: 47,
    scope: 'all',
    degreeMetric: 'distinct_dependent_nodes',
    totalHubs: 1,
    items: [
      {
        ...file(),
        inDegreeDistinct: 48,
        rawIncomingEdgeCount: 48,
        distinctImporterCount: 48,
        isHub: true,
        hubDegree: 48,
      },
    ],
    page: { limit: 20, hasMore: false, nextCursor: null },
  };
}

function blast(): BlastRadiusResponse {
  return {
    target: {
      id: NODE,
      repoId: REPO,
      nodeType: 'function',
      name: 'f',
      qualifiedName: 'src/a.ts::fn:f',
      filePath: 'src/a.ts',
      isExported: false,
      seedFileCount: 0,
      seedExportedCallableCount: 0,
      excludedSubtreeNodeCount: 1,
    },
    params: { maxDepth: 2, hubThreshold: 47 },
    semantics: {
      propagationModel: 'calls_only',
      fileWidePropagationNote: 'No file-wide propagation.',
      containmentProjectionHops: 0,
      hubPredicate: 'inDegreeDistinct > hubThreshold',
      fileRollupHubPredicate: 'dependentFileCount > hubThreshold',
    },
    completeness: {
      complete: true,
      traversalStrategy: 'bounded_reverse_frontier_bfs',
      visitedFileStates: 0,
      visitedCallableStates: 1,
      virtualExportedTargetsExpanded: 0,
      cumulativeRawEdgesScanned: 0,
      totalEvidenceItems: 0,
    },
    summary: {
      totalImpactedNodes: 0,
      directNodeCount: 0,
      transitiveNodeCount: 0,
      totalImpactedFiles: 0,
      directFileCount: 0,
      transitiveFileCount: 0,
      totalImpactedFolders: 0,
      directFolderCount: 0,
      transitiveFolderCount: 0,
      impactedNodeHubCount: 0,
      impactedFileRollupHubCount: 0,
      byHop: {
        '1': { nodes: 0, files: 0, folders: 0 },
        '2': { nodes: 0, files: 0, folders: 0 },
        '3': { nodes: 0, files: 0, folders: 0 },
      },
    },
    impactedNodes: [],
    impactedFiles: [],
    impactedFolders: [],
  };
}

function response(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function wrap(child: ReactElement): ReactElement {
  return (
    <QueryProvider>
      <ApiSessionProvider>{child}</ApiSessionProvider>
    </QueryProvider>
  );
}

const visibleIds = new Set([NODE]);
function impact(nodeId: string | null = NODE): ReactElement {
  return wrap(
    <ChangeImpact
      key={nodeId ?? 'none'}
      repoId={REPO}
      nodeId={nodeId}
      hubThreshold={47}
      visibleIds={visibleIds}
      isCurrent={() => true}
    />,
  );
}
function click(name: string): void {
  fireEvent.click(screen.getByRole('button', { name }));
}

function nonemptyBlast(): BlastRadiusResponse {
  const result = blast();
  result.impactedNodes = [
    {
      ...file(PEER),
      nodeType: 'function',
      name: 'caller',
      qualifiedName: 'src/b.ts::fn:caller',
      filePath: 'src/b.ts',
      dependentFileCount: null,
      isFileRollupHub: null,
      hop: 1,
      reasons: ['calls_symbol'],
      viaNodeIds: [NODE],
      callSiteCount: 1,
      callSites: [{ viaNodeId: NODE, callSiteLine: 2 }],
    },
  ];
  result.completeness.totalEvidenceItems = 1;
  result.summary.totalImpactedNodes = 1;
  result.summary.directNodeCount = 1;
  result.summary.byHop['1'].nodes = 1;
  return result;
}

describe('Phase 9 deterministic change impact', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not read impact or hubs before activation and disables analysis without a target', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    render(impact(null));
    expect(screen.getByRole('button', { name: 'Analyze blast radius' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Explore repository hubs' })).toBeEnabled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('shows confirmed server hop counts and inspects an out-of-view node without replacing the target', async () => {
    const inspected = detail();
    inspected.node = {
      ...inspected.node,
      id: PEER,
      name: 'caller',
      qualifiedName: 'src/b.ts::fn:caller',
      filePath: 'src/b.ts',
    };
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(nonemptyBlast()))
      .mockResolvedValueOnce(response(inspected));
    render(impact());
    click('Analyze blast radius');
    expect(await screen.findByText('Hop 1: 1 nodes')).toBeVisible();
    expect(screen.getByText(/potential impact, not proven runtime behavior/)).toBeVisible();
    expect(screen.getByText(/Outside current graph view/)).toBeVisible();
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      `http://localhost:4000/api/v1/repos/${REPO}/nodes/${NODE}/blast-radius?maxDepth=2&hubThreshold=47`,
    );
    click('Inspect src/b.ts::fn:caller');
    expect(await screen.findByRole('heading', { name: 'caller' })).toBeVisible();
    expect(screen.getByText('Target: src/a.ts::fn:f')).toBeVisible();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('cancels obsolete depth reads and ignores their late responses', async () => {
    const pending = Promise.withResolvers<Response>();
    const shallow = blast();
    shallow.params.maxDepth = 1;
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(response(shallow));
    render(impact());
    click('Analyze blast radius');
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
    click('1 hops');
    expect(await screen.findByText(/Complete within depth 1/)).toBeVisible();
    expect(fetchSpy.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await act(async () => {
      pending.resolve(response(nonemptyBlast()));
      await pending.promise;
    });
    expect(screen.queryByText(/Outside current graph view/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Complete within depth 2/)).not.toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('hides failed impact results without exposing diagnostics or retrying automatically', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        response(
          { error: { code: 'BLAST_RADIUS_BUDGET_EXCEEDED', message: 'PRIVATE_BACKEND' } },
          422,
        ),
      );
    render(impact());
    click('Analyze blast radius');
    expect(await screen.findByRole('alert')).toHaveTextContent(/smaller impact depth/);
    expect(screen.queryByText('PRIVATE_BACKEND')).not.toBeInTheDocument();
    expect(screen.queryByText('Impacted nodes')).not.toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('reads hubs explicitly with the confirmed threshold and distinguishes file-rollup metrics', async () => {
    const rollup = hubs();
    rollup.scope = 'file_rollup';
    rollup.degreeMetric = 'distinct_dependent_files';
    rollup.items = [{ ...file(), dependentFileCount: 48, isFileRollupHub: true, hubDegree: 48 }];
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(hubs()))
      .mockResolvedValueOnce(response(rollup));
    render(impact(null));
    click('Explore repository hubs');
    expect(await screen.findByText('1 hubs · Distinct dependent nodes > 47')).toBeVisible();
    click('File rollup');
    expect(await screen.findByText('1 hubs · Distinct dependent files > 47')).toBeVisible();
    expect(fetchSpy.mock.calls.map(([input]) => input)).toEqual([
      `http://localhost:4000/api/v1/repos/${REPO}/hubs?threshold=47&scope=all&limit=20`,
      `http://localhost:4000/api/v1/repos/${REPO}/hubs?threshold=47&scope=file_rollup&limit=20`,
    ]);
  });

  it('rejects inconsistent hub traversal totals and does not retain a previous page', async () => {
    const first = hubs();
    const item = first.items[0];
    if (item === undefined) throw new Error('Missing fixture item');
    first.items = Array.from({ length: 20 }, (_, index) => ({
      ...item,
      id: `55555555-5555-4555-8555-${String(index).padStart(12, '0')}`,
    }));
    first.totalHubs = 21;
    first.page = { limit: 20, hasMore: true, nextCursor: 'page2' };
    const second = hubs();
    second.totalHubs = 22;
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(first))
      .mockResolvedValueOnce(response(second));
    render(impact(null));
    click('Explore repository hubs');
    expect(await screen.findByText('Page 1; 20 entries visited.')).toBeVisible();
    click('Next hubs page');
    expect(await screen.findByRole('alert')).toHaveTextContent(/Unable to verify hub pagination/);
    expect(screen.queryByText('Page 1; 20 entries visited.')).not.toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('shows stored source and call-site excerpts as literal text only after explicit activation', async () => {
    const node = detail();
    const unsafeText = '<img src=x onerror=alert(1)>';
    node.node.snippet = unsafeText;
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(node))
      .mockResolvedValueOnce(response(edges()));
    const mounted = render(wrap(<NodeInspector repoId={REPO} nodeId={NODE} hubThreshold={47} />));
    await screen.findByRole('heading', { name: 'a.ts' });
    expect(screen.queryByText(unsafeText)).not.toBeInTheDocument();
    click('Show stored excerpt');
    expect(screen.getByText(unsafeText)).toBeVisible();
    expect(mounted.container.querySelector('img')).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    click('Inspect stored edges');
    const region = screen.getByRole('region', { name: 'Stored edge evidence' });
    expect(await within(region).findByText(/Call-site line: 2/)).toBeVisible();
    expect(within(region).queryByText('f();')).not.toBeInTheDocument();
    fireEvent.click(within(region).getByRole('button', { name: 'Show stored excerpt' }));
    expect(within(region).getByText('f();')).toBeVisible();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('cancels pending evidence on selection change and never renders the late target', async () => {
    const pending = Promise.withResolvers<Response>();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(pending.promise);
    const mounted = render(impact());
    click('Analyze blast radius');
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
    mounted.rerender(impact(PEER));
    expect(fetchSpy.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await act(async () => {
      pending.resolve(response(nonemptyBlast()));
      await pending.promise;
    });
    expect(screen.queryByText('Target: src/a.ts::fn:f')).not.toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('integrates with confirmed graph selection and discards impact on explicit graph refresh', async () => {
    const fileImpact = blast();
    fileImpact.target = {
      ...fileImpact.target,
      nodeType: 'file',
      name: 'a.ts',
      qualifiedName: 'file:src/a.ts',
      seedFileCount: 1,
    };
    fileImpact.semantics.propagationModel = 'conservative_file_wide_structural';
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(graph()))
      .mockResolvedValueOnce(response(detail()))
      .mockResolvedValueOnce(response(fileImpact))
      .mockResolvedValueOnce(response(graph()));
    render(wrap(<RepositoryWorkspace repoId={REPO} />));
    await screen.findByText('Confirmed architecture canvas');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    click('Select file:src/a.ts from preview');
    await screen.findByRole('heading', { name: 'a.ts' });
    click('Open Impact activity');
    click('Analyze blast radius');
    const result = await screen.findByText(/Complete within depth 2/);
    expect(result).toBeVisible();
    click('Open Hubs activity');
    expect(result).not.toBeVisible();
    expect(screen.getByRole('button', { name: 'Explore repository hubs' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    click('Open Impact activity');
    expect(result).toBeVisible();
    expect(screen.getByRole('button', { name: 'Close blast radius' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    click('Refresh graph');
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(4);
    });
    await screen.findByText('Confirmed architecture canvas');
    expect(screen.queryByText(/Complete within depth 2/)).not.toBeInTheDocument();
    click('Open Impact activity');
    expect(screen.getByRole('button', { name: 'Analyze blast radius' })).toBeDisabled();
  });

  it('invalidates the confirmed workspace on repository expiry from an evidence read without automatically fetching', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(graph()))
      .mockResolvedValueOnce(
        response({ error: { code: 'REPO_EXPIRED', message: 'PRIVATE_BACKEND' } }, 410),
      )
      .mockResolvedValueOnce(response(graph()));
    render(wrap(<RepositoryWorkspace repoId={REPO} />));
    await screen.findByText('Confirmed architecture canvas');
    click('Open Hubs activity');
    click('Explore repository hubs');
    expect(
      await screen.findByText(/Graph availability was rejected by a subsequent evidence read/),
    ).toBeVisible();
    expect(screen.queryByText('Confirmed architecture canvas')).not.toBeInTheDocument();
    expect(screen.queryByText('PRIVATE_BACKEND')).not.toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    click('Refresh graph');
    expect(await screen.findByText('Confirmed architecture canvas')).toBeVisible();
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('rejects a duplicate edge ID across pages while allowing multiple edges to the same peer', async () => {
    const first = edges();
    const edge = first.items[0];
    if (edge === undefined) throw new Error('Missing fixture edge');
    first.items = Array.from({ length: 20 }, (_, index) => ({
      ...edge,
      edgeId: `66666666-6666-4666-8666-${String(index).padStart(12, '0')}`,
    }));
    first.page = { limit: 20, hasMore: true, nextCursor: 'edgepage2' };
    const second = edges();
    const duplicate = first.items[0];
    if (duplicate === undefined) throw new Error('Missing first page edge');
    second.items = [duplicate];
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(detail()))
      .mockResolvedValueOnce(response(first))
      .mockResolvedValueOnce(response(second));
    render(wrap(<NodeInspector repoId={REPO} nodeId={NODE} hubThreshold={47} />));
    await screen.findByRole('heading', { name: 'a.ts' });
    click('Inspect stored edges');
    expect(await screen.findByText(/Confirmed raw edges · page 1/)).toBeVisible();
    click('Next edges page');
    expect(await screen.findByRole('alert')).toHaveTextContent(/Unable to verify edge pagination/);
    expect(screen.queryByText(/Confirmed raw edges · page 1/)).not.toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('honors the existing shared graph cooldown when switching from impact to hubs', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      response({ error: { code: 'RATE_LIMITED', message: 'PRIVATE_BACKEND' } }, 429, {
        'retry-after': '60',
      }),
    );
    render(impact());
    click('Analyze blast radius');
    expect(await screen.findByRole('alert')).toHaveTextContent(/cooldown/i);
    click('Explore repository hubs');
    expect(await screen.findByRole('alert')).toHaveTextContent(/cooldown/i);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('pages large confirmed impact results locally without issuing additional reads', async () => {
    const result = nonemptyBlast();
    const item = result.impactedNodes[0];
    if (item === undefined) throw new Error('Missing impact fixture');
    result.impactedNodes = Array.from({ length: 51 }, (_, index) => ({
      ...item,
      id: `77777777-7777-4777-8777-${String(index).padStart(12, '0')}`,
      name: `caller-${index}`,
      qualifiedName: `src/b.ts::fn:caller-${index}`,
    }));
    result.summary.totalImpactedNodes = 51;
    result.summary.directNodeCount = 51;
    result.summary.byHop['1'].nodes = 51;
    result.completeness.totalEvidenceItems = 51;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response(result));
    render(impact());
    click('Analyze blast radius');
    expect(await screen.findByText('Showing 1–50 of 51 entries.')).toBeVisible();
    click('Next impact page');
    expect(screen.getByText('Showing 51–51 of 51 entries.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Inspect src/b.ts::fn:caller-50' })).toBeVisible();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('projects only visible impact identities and withdraws marks when the confirmed analysis closes', async () => {
    const result = nonemptyBlast();
    const direct = result.impactedNodes[0];
    if (direct === undefined) throw new Error('Missing fixture');
    const outside = '88888888-8888-4888-8888-888888888888';
    result.impactedNodes.push({ ...direct, id: outside, hop: 2, callSiteCount: 0, callSites: [] });
    result.summary.totalImpactedNodes = 2;
    result.summary.transitiveNodeCount = 1;
    result.summary.byHop['2'].nodes = 1;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response(result));
    const onAnalysisChange = vi.fn<(overlay: AnalysisOverlay | null) => void>();
    render(
      wrap(
        <ChangeImpact
          repoId={REPO}
          nodeId={NODE}
          hubThreshold={47}
          visibleIds={new Set([NODE, PEER])}
          isCurrent={() => true}
          onAnalysisChange={onAnalysisChange}
        />,
      ),
    );
    click('Analyze blast radius');
    expect(await screen.findByText('Hop 1: 1 nodes')).toBeVisible();
    expect(screen.getByText('Hop 2: 1 nodes')).toBeVisible();
    const chart = screen.getByRole('region', { name: 'Impact by minimum hop' });
    const strip = chart.querySelector('.archon-analysis-hop-strip');
    expect(strip?.querySelector('[data-hop="1"]')).toHaveStyle({ width: '50%' });
    expect(strip?.querySelector('[data-hop="2"]')).toHaveStyle({ width: '50%' });
    expect(onAnalysisChange).toHaveBeenLastCalledWith({
      label: 'Blast radius · nodes',
      marks: new Map([[PEER, 'hop-1']]),
      total: 2,
    });
    click('files');
    expect(screen.getByText('No impact in the selected category.')).toBeVisible();
    expect(
      screen
        .getByRole('region', { name: 'Impact by minimum hop' })
        .querySelector('.archon-analysis-hop-strip [data-hop="1"]'),
    ).toHaveStyle({ width: '0%' });
    expect(onAnalysisChange).toHaveBeenLastCalledWith({
      label: 'Blast radius · files',
      marks: new Map(),
      total: 0,
    });
    click('Close blast radius');
    expect(onAnalysisChange).toHaveBeenLastCalledWith(null);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('uses one absolute hub scale and preserves server order and confirmed threshold across scope changes', async () => {
    const result = hubs();
    const first = result.items[0];
    if (first === undefined) throw new Error('Missing hub fixture');
    result.items = [
      {
        ...first,
        inDegreeDistinct: 96,
        rawIncomingEdgeCount: 96,
        distinctImporterCount: 96,
        hubDegree: 96,
      },
      { ...first, id: PEER, name: 'b.ts', qualifiedName: 'file:src/b.ts', filePath: 'src/b.ts' },
    ];
    result.totalHubs = 2;
    const rollup = hubs();
    rollup.scope = 'file_rollup';
    rollup.degreeMetric = 'distinct_dependent_files';
    rollup.items = [
      { ...file(PEER), dependentFileCount: 48, isFileRollupHub: true, hubDegree: 48 },
    ];
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(result))
      .mockResolvedValueOnce(response(rollup));
    const onAnalysisChange = vi.fn<(overlay: AnalysisOverlay | null) => void>();
    render(
      wrap(
        <ChangeImpact
          repoId={REPO}
          nodeId={null}
          hubThreshold={47}
          visibleIds={visibleIds}
          isCurrent={() => true}
          onAnalysisChange={onAnalysisChange}
        />,
      ),
    );
    click('Explore repository hubs');
    expect(await screen.findByText('2 hubs · Distinct dependent nodes > 47')).toBeVisible();
    const list = screen.getByRole('list', { name: 'Ranked hub results' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('file:src/a.ts');
    expect(rows[1]).toHaveTextContent('file:src/b.ts');
    expect(rows[0]?.querySelector('[data-hub-bar]')).toHaveStyle({ width: '100%' });
    expect(rows[1]?.querySelector('[data-hub-bar]')).toHaveStyle({ width: '50%' });
    for (const row of rows) {
      const marker = row.querySelector<HTMLElement>('[data-hub-threshold]');
      expect(Number.parseFloat(marker?.style.left ?? '')).toBeCloseTo((47 / 96) * 100, 5);
    }
    expect(onAnalysisChange).toHaveBeenLastCalledWith({
      label: 'Hubs · page 1',
      marks: new Map([[NODE, 'hub-result']]),
      total: 2,
    });
    click('File rollup');
    expect(await screen.findByText('1 hubs · Distinct dependent files > 47')).toBeVisible();
    expect(onAnalysisChange).toHaveBeenLastCalledWith({
      label: 'Hubs · page 1',
      marks: new Map(),
      total: 1,
    });
    click('Close hubs');
    expect(onAnalysisChange).toHaveBeenLastCalledWith(null);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
