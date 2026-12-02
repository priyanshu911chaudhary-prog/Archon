import { describe, expect, it } from 'vitest';
import {
  blastRadiusRequest,
  graphViewRequest,
  hubsRequest,
  nodeDetailRequest,
  nodeEdgesRequest,
  GraphContractError,
  MAX_GRAPH_RESPONSE_BYTES,
} from '@/lib/api/graph-contracts';
import type {
  BlastRadiusResponse,
  GraphNodeSummary,
  NodeDetailResponse,
  NodeEdgesResponse,
  RepositoryGraphViewResponse,
  RepositoryHubsResponse,
} from '@archon/shared/browser';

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
    children: { items: [], totalCount: 0, page: { limit: 50, hasMore: false, nextCursor: null } },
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
    page: { limit: 50, hasMore: false, nextCursor: null },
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
    page: { limit: 50, hasMore: false, nextCursor: null },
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

describe('apps/web graph request contracts', () => {
  it('constructs all five canonical relative URLs without overriding server hub defaults', () => {
    expect(MAX_GRAPH_RESPONSE_BYTES).toBe(2097152);
    const base = `/api/v1/repos/${REPO}`;
    expect(graphViewRequest(REPO.toUpperCase()).path).toBe(
      `${base}/graph?level=file&includeImports=true`,
    );
    expect(nodeDetailRequest(REPO, NODE.toUpperCase()).path).toBe(
      `${base}/nodes/${NODE}?childrenLimit=50`,
    );
    expect(nodeEdgesRequest(REPO, NODE).path).toBe(
      `${base}/nodes/${NODE}/edges?direction=incoming&edgeType=all&limit=50`,
    );
    expect(blastRadiusRequest(REPO, NODE).path).toBe(
      `${base}/nodes/${NODE}/blast-radius?maxDepth=2`,
    );
    expect(hubsRequest(REPO).path).toBe(`${base}/hubs?scope=all&limit=50`);
  });

  it('encodes exact file paths and cursor filters without introducing additional parameters', () => {
    const filePath = 'src/日本 &?+#.ts';
    const path = graphViewRequest(REPO, {
      level: 'function',
      filePath,
      includeImports: false,
      hubThreshold: 2,
    }).path;
    const query = new URL(path, 'https://api.example').searchParams;
    expect([...query.entries()]).toEqual([
      ['level', 'function'],
      ['filePath', filePath],
      ['includeImports', 'false'],
      ['hubThreshold', '2'],
    ]);
    expect(
      nodeEdgesRequest(REPO, NODE, { peerNodeId: PEER.toUpperCase(), cursor: 'abc_-', limit: 100 })
        .path,
    ).toContain(`peerNodeId=${PEER}&limit=100&cursor=abc_-`);
  });

  it('rejects invalid identities, conflicting scopes, bad ranges, invalid Unicode and cursor injection locally', () => {
    for (const run of [
      () => graphViewRequest('bad-secret'),
      () => graphViewRequest(REPO, { scopeNodeId: NODE, filePath: 'a.ts', level: 'function' }),
      () => graphViewRequest(REPO, { filePath: 'a.ts' }),
      () => graphViewRequest(REPO, { level: 'function', filePath: '\ud800' }),
      () => graphViewRequest(REPO, { hubThreshold: 10001 }),
      () => nodeDetailRequest(REPO, NODE, { childrenLimit: 0 }),
      () => nodeEdgesRequest(REPO, NODE, { cursor: 'a&limit=9' }),
      () => blastRadiusRequest(REPO, NODE, { maxDepth: 4 }),
      () => hubsRequest(REPO, { limit: 101 }),
    ]) {
      expect(run).toThrow(GraphContractError);
      expect(run).toThrow('INVALID_GRAPH_REQUEST');
    }
  });

  it('accepts all five shared response schemas with configured non-default server hub thresholds', () => {
    expect(graphViewRequest(REPO).parse(graph())).toEqual(graph());
    expect(nodeDetailRequest(REPO, NODE).parse(detail())).toEqual(detail());
    expect(nodeEdgesRequest(REPO, NODE).parse(edges())).toEqual(edges());
    expect(blastRadiusRequest(REPO, NODE).parse(blast())).toEqual(blast());
    expect(hubsRequest(REPO).parse(hubs())).toEqual(hubs());
  });

  it('rejects response identity mismatches and explicitly requested threshold contradictions', () => {
    expect(() => graphViewRequest(PEER).parse(graph())).toThrow('RESPONSE_IDENTITY_MISMATCH');
    expect(() => graphViewRequest(REPO, { hubThreshold: 30 }).parse(graph())).toThrow(
      'RESPONSE_IDENTITY_MISMATCH',
    );
    expect(() => nodeDetailRequest(REPO, PEER).parse(detail())).toThrow(
      'RESPONSE_IDENTITY_MISMATCH',
    );
    expect(() => nodeEdgesRequest(REPO, NODE, { direction: 'outgoing' }).parse(edges())).toThrow(
      'RESPONSE_IDENTITY_MISMATCH',
    );
    expect(() => blastRadiusRequest(REPO, NODE, { maxDepth: 1 }).parse(blast())).toThrow(
      'RESPONSE_IDENTITY_MISMATCH',
    );
    expect(() => hubsRequest(REPO, { scope: 'file' }).parse(hubs())).toThrow(
      'RESPONSE_IDENTITY_MISMATCH',
    );
  });

  it('accepts a complete empty projection without treating it as an empty repository', () => {
    const empty = { ...graph(), nodes: [], counts: { returnedNodes: 0, returnedEdges: 0 } };
    expect(graphViewRequest(REPO).parse(empty).repository.emptyJsTs).toBe(false);
  });

  it('rejects graph duplicates, dangling edges, inconsistent counts and invalid projections', () => {
    const request = graphViewRequest(REPO);
    const edge = {
      sourceNodeId: NODE,
      targetNodeId: PEER,
      edgeTypes: ['CALLS'],
      importEdgeCount: 0,
      callEdgeCount: 1,
      distinctCallPairs: 1,
      minCallSiteLine: 2,
      isSelfEdge: false,
    };
    expect(() =>
      request.parse({
        ...graph(),
        nodes: [file(), file()],
        counts: { returnedNodes: 2, returnedEdges: 0 },
      }),
    ).toThrow('INCONSISTENT_GRAPH_RESPONSE');
    expect(() =>
      request.parse({ ...graph(), edges: [edge], counts: { returnedNodes: 1, returnedEdges: 1 } }),
    ).toThrow('INCONSISTENT_GRAPH_RESPONSE');
    expect(() =>
      request.parse({ ...graph(), counts: { returnedNodes: 0, returnedEdges: 0 } }),
    ).toThrow('INCONSISTENT_GRAPH_RESPONSE');
    expect(() =>
      request.parse({ ...graph(), nodes: [{ ...file(), nodeType: 'function' }] }),
    ).toThrow('INCONSISTENT_GRAPH_RESPONSE');
  });

  it('accepts function file scope resolution and rejects a mismatched resolved file path', () => {
    const body = {
      ...graph(),
      view: { ...graph().view, level: 'function', scopeNodeId: NODE, scopeFilePath: 'src/a.ts' },
    };
    expect(
      graphViewRequest(REPO, { level: 'function', filePath: 'src/a.ts' }).parse(body).view
        .scopeNodeId,
    ).toBe(NODE);
    expect(() =>
      graphViewRequest(REPO, { level: 'function', filePath: 'src/b.ts' }).parse(body),
    ).toThrow('RESPONSE_IDENTITY_MISMATCH');
  });

  it('validates child containment and cursor progress while allowing an empty final page', () => {
    const body = detail();
    const child = {
      ...file(PEER),
      nodeType: 'function',
      parentNodeId: NODE,
      dependentFileCount: null,
      isFileRollupHub: null,
    };
    const page = { limit: 1, hasMore: true, nextCursor: 'next' };
    const withChild = { ...body, children: { items: [child], totalCount: 2, page } };
    expect(
      nodeDetailRequest(REPO, NODE, { childrenLimit: 1 }).parse(withChild).children.page.nextCursor,
    ).toBe('next');
    expect(() =>
      nodeDetailRequest(REPO, NODE, { childrenLimit: 1, childrenCursor: 'next' }).parse(withChild),
    ).toThrow('INCONSISTENT_GRAPH_RESPONSE');
    expect(() =>
      nodeDetailRequest(REPO, NODE, { childrenLimit: 1 }).parse({
        ...withChild,
        children: { ...withChild.children, items: [{ ...child, parentNodeId: PEER }] },
      }),
    ).toThrow('INCONSISTENT_GRAPH_RESPONSE');
    expect(
      nodeDetailRequest(REPO, NODE, { childrenCursor: 'next' }).parse(body).children.items,
    ).toEqual([]);
  });

  it('rejects inconsistent edge anchors and pagination metadata without rejecting repeated peer identities', () => {
    const body = edges();
    const first = body.items[0];
    if (first === undefined) throw new Error('Missing fixture edge.');
    expect(
      nodeEdgesRequest(REPO, NODE).parse({ ...body, items: [first, { ...first, edgeId: REPO }] })
        .items,
    ).toHaveLength(2);
    expect(() =>
      nodeEdgesRequest(REPO, NODE).parse({ ...body, items: [{ ...first, targetNodeId: PEER }] }),
    ).toThrow('RESPONSE_IDENTITY_MISMATCH');
    expect(() =>
      nodeEdgesRequest(REPO, NODE).parse({
        ...body,
        page: { limit: 50, hasMore: false, nextCursor: 'bad' },
      }),
    ).toThrow('INCONSISTENT_GRAPH_RESPONSE');
  });

  it('validates strict hub predicates and shared blast-radius summary consistency', () => {
    const body = hubs();
    const first = body.items[0];
    if (first === undefined) throw new Error('Missing fixture hub.');
    expect(() =>
      hubsRequest(REPO).parse({ ...body, items: [{ ...first, hubDegree: 47 }] }),
    ).toThrow('INCONSISTENT_GRAPH_RESPONSE');
    const impact = blast();
    expect(() =>
      blastRadiusRequest(REPO, NODE).parse({
        ...impact,
        summary: { ...impact.summary, totalImpactedNodes: 1 },
      }),
    ).toThrow('INVALID_RESPONSE_SCHEMA');
  });

  it('rejects malformed or unexpected schema keys without exposing response contents', () => {
    for (const request of [
      graphViewRequest(REPO),
      nodeDetailRequest(REPO, NODE),
      nodeEdgesRequest(REPO, NODE),
      blastRadiusRequest(REPO, NODE),
      hubsRequest(REPO),
    ]) {
      expect(() => request.parse({ secret: 'RAW_SECRET_SENTINEL' })).toThrow(
        'INVALID_RESPONSE_SCHEMA',
      );
    }
    expect(() =>
      graphViewRequest(REPO).parse({ ...graph(), secret: 'RAW_SECRET_SENTINEL' }),
    ).toThrow('INVALID_RESPONSE_SCHEMA');
  });

  it('retains valid aggregate counts and external parents while restricting self edges to function views', () => {
    const edge = {
      sourceNodeId: NODE,
      targetNodeId: PEER,
      edgeTypes: ['IMPORTS', 'CALLS'],
      importEdgeCount: 1,
      callEdgeCount: 2,
      distinctCallPairs: 1,
      minCallSiteLine: 2,
      isSelfEdge: false,
    };
    const body = {
      ...graph(),
      nodes: [{ ...file(), parentNodeId: EDGE }, file(PEER)],
      edges: [edge],
      counts: { returnedNodes: 2, returnedEdges: 1 },
    };
    expect(graphViewRequest(REPO).parse(body).edges).toEqual([edge]);
    expect(() =>
      graphViewRequest(REPO, { includeImports: false }).parse({
        ...body,
        view: { ...body.view, includeImports: false },
      }),
    ).toThrow('INCONSISTENT_GRAPH_RESPONSE');
    const self = {
      ...edge,
      targetNodeId: NODE,
      edgeTypes: ['CALLS'],
      importEdgeCount: 0,
      isSelfEdge: true,
    };
    const selfBody = { ...body, edges: [self] };
    expect(() => graphViewRequest(REPO).parse(selfBody)).toThrow('INCONSISTENT_GRAPH_RESPONSE');
    expect(
      graphViewRequest(REPO, { level: 'function' }).parse({
        ...selfBody,
        view: { ...body.view, level: 'function' },
      }).edges,
    ).toEqual([self]);
  });
});
