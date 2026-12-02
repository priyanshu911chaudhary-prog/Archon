import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiClientError,
  createApiClient,
  GET_REQUEST_TIMEOUT_MS,
  MAX_API_RESPONSE_BYTES,
  type KnownHttpErrorCode,
} from '@/lib/api/client';
import { MAX_GRAPH_RESPONSE_BYTES } from '@/lib/api/graph-contracts';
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

const ORIGIN = 'http://127.0.0.1:4000';
const JOB = '55555555-5555-4555-8555-555555555555';
function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}
function jobResponse(): Response {
  return jsonResponse({
    jobId: JOB,
    repoId: REPO,
    status: 'queued',
    progressPct: 0,
    stats: { fileCount: 0, skippedFilesCount: 0, emptyJsTs: false },
  });
}
async function errorOf(promise: Promise<unknown>): Promise<ApiClientError> {
  try {
    await promise;
  } catch (error: unknown) {
    if (error instanceof ApiClientError) return error;
    throw new Error('Unexpected non-API error.', { cause: error });
  }
  throw new Error('Expected API error.');
}

describe('apps/web graph HTTP transport', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('dispatches all five canonical GET requests once with accepted fetch options and parses typed responses', async () => {
    const responses = [graph(), detail(), edges(), blast(), hubs()];
    const fetchMock = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(jsonResponse(responses.shift())),
    );
    const client = createApiClient({ apiBaseUrl: ORIGIN, fetchImpl: fetchMock });
    expect(await client.getRepositoryGraph(REPO.toUpperCase())).toEqual(graph());
    expect(await client.getNodeDetail(REPO, NODE.toUpperCase())).toEqual(detail());
    expect(await client.getNodeEdges(REPO, NODE)).toEqual(edges());
    expect(await client.getBlastRadius(REPO, NODE)).toEqual(blast());
    expect(await client.getRepositoryHubs(REPO)).toEqual(hubs());
    const root = `${ORIGIN}/api/v1/repos/${REPO}`;
    expect(fetchMock.mock.calls.map(([input]) => input)).toEqual([
      `${root}/graph?level=file&includeImports=true`,
      `${root}/nodes/${NODE}?childrenLimit=50`,
      `${root}/nodes/${NODE}/edges?direction=incoming&edgeType=all&limit=50`,
      `${root}/nodes/${NODE}/blast-radius?maxDepth=2`,
      `${root}/hubs?scope=all&limit=50`,
    ]);
    for (const [, init] of fetchMock.mock.calls) {
      expect(init).toMatchObject({
        method: 'GET',
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        headers: { Accept: 'application/json' },
      });
      expect(init?.body).toBeUndefined();
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('validates every endpoint before dispatch and never exposes invalid input', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const client = createApiClient({ apiBaseUrl: ORIGIN, fetchImpl: fetchMock });
    const errors = [
      client.getRepositoryGraph('private-input-sentinel'),
      client.getNodeDetail(REPO, 'private-input-sentinel'),
      client.getNodeEdges(REPO, NODE, { cursor: 'private-input-sentinel?' }),
      client.getBlastRadius(REPO, NODE, { maxDepth: 4 }),
      client.getRepositoryHubs(REPO, { limit: 101 }),
    ];
    // Attach rejection handlers to every promise before awaiting any result.
    for (const error of await Promise.all(errors.map(errorOf))) {
      expect(error.detail).toEqual({ kind: 'validation', code: 'INVALID_GRAPH_REQUEST' });
      expect(error.message).not.toContain('private-input-sentinel');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('passes opaque cursors and exact file paths without overriding omitted hub thresholds', async () => {
    const filePath = 'src/日本 &?+#.ts';
    const scoped = graph();
    scoped.view = { ...scoped.view, level: 'function', scopeNodeId: NODE, scopeFilePath: filePath };
    scoped.nodes = [{ ...file(), filePath }];
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(jsonResponse(scoped))
      .mockResolvedValueOnce(jsonResponse(hubs()));
    const client = createApiClient({ apiBaseUrl: ORIGIN, fetchImpl: fetchMock });
    await expect(client.getRepositoryGraph(REPO, { level: 'function', filePath })).resolves.toEqual(
      scoped,
    );
    await expect(client.getRepositoryHubs(REPO, { cursor: 'opaque_-token' })).resolves.toEqual(
      hubs(),
    );
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `${ORIGIN}/api/v1/repos/${REPO}/graph?level=function&filePath=src%2F%E6%97%A5%E6%9C%AC+%26%3F%2B%23.ts&includeImports=true`,
    );
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      `${ORIGIN}/api/v1/repos/${REPO}/hubs?scope=all&limit=50&cursor=opaque_-token`,
    );
  });

  it('maps schema identity and graph consistency failures to sanitized protocol errors', async () => {
    const invalid = { ...graph(), counts: { returnedNodes: 2, returnedEdges: 0 } };
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(jsonResponse({ secret: 'private-response-sentinel' }))
      .mockResolvedValueOnce(
        jsonResponse({ ...graph(), repository: { ...graph().repository, repoId: PEER } }),
      )
      .mockResolvedValueOnce(jsonResponse(invalid));
    const client = createApiClient({ apiBaseUrl: ORIGIN, fetchImpl: fetchMock });
    for (const code of [
      'INVALID_RESPONSE_SCHEMA',
      'RESPONSE_IDENTITY_MISMATCH',
      'INCONSISTENT_GRAPH_RESPONSE',
    ]) {
      const error = await errorOf(client.getRepositoryGraph(REPO));
      expect(error.detail).toEqual({ kind: 'protocol', code, status: 200 });
      expect(error.message).not.toContain('private-response-sentinel');
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('rejects non-200 successful HTTP statuses and preserves sanitized content type failures', async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(jsonResponse(graph(), 202))
      .mockResolvedValueOnce(
        new Response('<html>private</html>', { headers: { 'content-type': 'text/html' } }),
      );
    const client = createApiClient({ apiBaseUrl: ORIGIN, fetchImpl: fetchMock });
    expect((await errorOf(client.getRepositoryGraph(REPO))).detail).toEqual({
      kind: 'protocol',
      code: 'UNEXPECTED_HTTP_STATUS',
      status: 202,
    });
    expect((await errorOf(client.getRepositoryGraph(REPO))).detail).toEqual({
      kind: 'protocol',
      code: 'INVALID_CONTENT_TYPE',
      status: 200,
    });
  });

  it('accepts the exact two MiB decoded graph budget and rejects one additional byte', async () => {
    const raw = JSON.stringify(graph());
    const exact = raw + ' '.repeat(MAX_GRAPH_RESPONSE_BYTES - raw.length);
    for (const extra of [0, 1]) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(exact + ' '.repeat(extra)));
          controller.close();
        },
      });
      const client = createApiClient({
        apiBaseUrl: ORIGIN,
        fetchImpl: () =>
          Promise.resolve(
            new Response(stream, { headers: { 'content-type': 'application/json' } }),
          ),
      });
      if (extra === 0) await expect(client.getRepositoryGraph(REPO)).resolves.toEqual(graph());
      else
        expect((await errorOf(client.getRepositoryGraph(REPO))).detail).toEqual({
          kind: 'protocol',
          code: 'RESPONSE_TOO_LARGE',
          status: 200,
        });
      expect(stream.locked).toBe(false);
    }
  });

  it('rejects a declared oversized graph body without reading it and retains the smaller ingestion and job limits', async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        jsonResponse(graph(), 200, { 'content-length': String(MAX_GRAPH_RESPONSE_BYTES + 1) }),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            jobId: JOB,
            repoId: REPO,
            status: 'queued',
            progressPct: 0,
            stats: { fileCount: 0, skippedFilesCount: 0, emptyJsTs: false },
          },
          200,
          { 'content-length': String(MAX_API_RESPONSE_BYTES + 1) },
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse({ jobId: JOB, repoId: REPO, status: 'queued', reused: false }, 202, {
          'content-length': String(MAX_API_RESPONSE_BYTES + 1),
        }),
      );
    const client = createApiClient({ apiBaseUrl: ORIGIN, fetchImpl: fetchMock });
    expect((await errorOf(client.getRepositoryGraph(REPO))).detail).toMatchObject({
      kind: 'protocol',
      code: 'RESPONSE_TOO_LARGE',
    });
    expect((await errorOf(client.getJob(JOB))).detail).toMatchObject({
      kind: 'protocol',
      code: 'RESPONSE_TOO_LARGE',
    });
    expect(
      (await errorOf(client.submitRepository('https://github.com/owner/repo'))).detail,
    ).toMatchObject({ kind: 'protocol', code: 'RESPONSE_TOO_LARGE', outcomeUncertain: true });
  });

  it('keeps graph error bodies at 64 KiB while retaining status and retry guidance', async () => {
    const body = JSON.stringify({
      error: {
        code: 'RATE_LIMITED',
        message: 'x'.repeat(MAX_API_RESPONSE_BYTES),
        details: { retryAfterSec: 120 },
      },
    });
    const client = createApiClient({
      apiBaseUrl: ORIGIN,
      fetchImpl: () =>
        Promise.resolve(
          new Response(body, {
            status: 429,
            headers: { 'content-type': 'application/json', 'retry-after': '5' },
          }),
        ),
    });
    const error = await errorOf(client.getRepositoryGraph(REPO));
    expect(error.detail).toMatchObject({
      kind: 'http',
      code: 'HTTP_ERROR',
      status: 429,
      cooldownScope: 'graph-read',
    });
    expect(client.getCooldownStatus('graph-read').remainingSec).toBe(5);
  });

  it('maps graph lifecycle budget and server failures only for their documented HTTP statuses', async () => {
    const cases: readonly (readonly [KnownHttpErrorCode, number])[] = [
      ['INVALID_CURSOR', 400],
      ['REPO_NOT_FOUND', 404],
      ['NODE_NOT_FOUND', 404],
      ['GRAPH_NOT_READY', 409],
      ['LEGACY_GRAPH_UNAVAILABLE', 409],
      ['REPO_INGESTION_FAILED', 409],
      ['REPO_SUPERSEDED', 409],
      ['REPO_EXPIRED', 410],
      ['INVALID_SCOPE_NODE', 422],
      ['GRAPH_SCOPE_REQUIRED', 422],
      ['GRAPH_BUDGET_EXCEEDED', 422],
      ['BLAST_RADIUS_BUDGET_EXCEEDED', 422],
      ['GRAPH_RESPONSE_TOO_LARGE', 422],
      ['GRAPH_DATA_INTEGRITY_ERROR', 500],
      ['GRAPH_QUERY_TIMEOUT', 504],
      ['GRAPH_QUERY_CANCELED', 503],
    ];
    for (const [code, status] of cases) {
      const client = createApiClient({
        apiBaseUrl: ORIGIN,
        fetchImpl: () =>
          Promise.resolve(
            jsonResponse(
              {
                error: {
                  code,
                  message: 'private-response-sentinel',
                  details: { errorCode: 'PRIVATE_TOKEN', stage: 'private_stage', raw: 'secret' },
                },
              },
              status,
            ),
          ),
      });
      const error = await errorOf(client.getRepositoryGraph(REPO));
      expect(error.detail).toMatchObject({ kind: 'http', code, status });
      expect(JSON.stringify(error.detail)).not.toContain('PRIVATE_TOKEN');
      expect(error.message).not.toContain('private-response-sentinel');
    }
    const client = createApiClient({
      apiBaseUrl: ORIGIN,
      fetchImpl: () =>
        Promise.resolve(jsonResponse({ error: { code: 'REPO_EXPIRED', message: 'private' } }, 404)),
    });
    expect((await errorOf(client.getRepositoryGraph(REPO))).detail).toMatchObject({
      kind: 'http',
      code: 'HTTP_ERROR',
      status: 404,
    });
  });

  it('exposes only validated lifecycle and graph budget details, not arbitrary server fields', async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: {
              code: 'GRAPH_NOT_READY',
              message: 'secret',
              details: { status: 'parsing', errorCode: 'SECRET' },
            },
          },
          409,
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: {
              code: 'GRAPH_SCOPE_REQUIRED',
              message: 'secret',
              details: { suggestedLevel: 'folder', maxResponseBytes: 2097152, path: 'secret' },
            },
          },
          422,
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: {
              code: 'GRAPH_RESPONSE_TOO_LARGE',
              message: 'secret',
              details: { suggestedLevel: 'private', maxResponseBytes: -1 },
            },
          },
          422,
        ),
      );
    const client = createApiClient({ apiBaseUrl: ORIGIN, fetchImpl: fetchMock });
    expect((await errorOf(client.getRepositoryGraph(REPO))).detail).toMatchObject({
      details: { status: 'parsing' },
    });
    const budget = (await errorOf(client.getRepositoryGraph(REPO))).detail;
    expect(budget.kind === 'http' ? budget.details : null).toEqual({
      suggestedLevel: 'folder',
      maxResponseBytes: 2097152,
    });
    const invalid = (await errorOf(client.getRepositoryGraph(REPO))).detail;
    expect(invalid.kind === 'http' ? invalid.details : null).toBeUndefined();
  });

  it('shares graph cooldown across endpoints and repositories without blocking job or ingestion traffic', async () => {
    let now = 1000;
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        jsonResponse(
          { error: { code: 'RATE_LIMITED', message: 'private', details: { retryAfterSec: 5 } } },
          429,
          { 'retry-after': '3' },
        ),
      )
      .mockResolvedValueOnce(jobResponse())
      .mockResolvedValueOnce(
        jsonResponse({ repoId: REPO, jobId: JOB, status: 'queued', reused: false }, 202),
      )
      .mockResolvedValueOnce(jsonResponse(hubs()));
    const client = createApiClient({ apiBaseUrl: ORIGIN, fetchImpl: fetchMock, nowMs: () => now });
    expect((await errorOf(client.getRepositoryGraph(REPO))).detail).toMatchObject({
      code: 'RATE_LIMITED',
      cooldownScope: 'graph-read',
    });
    expect((await errorOf(client.getNodeDetail(PEER, NODE))).detail).toMatchObject({
      kind: 'cooldown',
      scope: 'graph-read',
    });
    expect((await errorOf(client.getNodeEdges(REPO, NODE))).detail.kind).toBe('cooldown');
    expect((await errorOf(client.getBlastRadius(REPO, NODE))).detail.kind).toBe('cooldown');
    expect((await errorOf(client.getRepositoryHubs(REPO))).detail.kind).toBe('cooldown');
    expect(await client.getJob(JOB)).toMatchObject({ jobId: JOB });
    expect(await client.submitRepository('https://github.com/owner/repo')).toMatchObject({
      repoId: REPO,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    now += 5000;
    await expect(client.getRepositoryHubs(REPO)).resolves.toEqual(hubs());
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('uses busy fallback without auto retry and does not extend graph-only codes into job errors', async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ error: { code: 'GRAPH_QUERY_BUSY', message: 'busy' } }, 503),
      )
      .mockResolvedValueOnce(
        jsonResponse({ error: { code: 'REPO_EXPIRED', message: 'private' } }, 410),
      );
    const client = createApiClient({ apiBaseUrl: ORIGIN, fetchImpl: fetchMock, nowMs: () => 1000 });
    expect((await errorOf(client.getRepositoryGraph(REPO))).detail).toMatchObject({
      code: 'GRAPH_QUERY_BUSY',
      cooldownScope: 'graph-read',
    });
    expect(client.getCooldownStatus('graph-read').remainingSec).toBe(1);
    expect((await errorOf(client.getJob(JOB))).detail).toMatchObject({
      code: 'HTTP_ERROR',
      status: 410,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('honors pre-abort and late cancellation without dispatching or recording a late cooldown', async () => {
    let finish: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn<typeof globalThis.fetch>(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    const client = createApiClient({ apiBaseUrl: ORIGIN, fetchImpl: fetchMock });
    const early = new AbortController();
    early.abort();
    expect(
      (await errorOf(client.getRepositoryGraph(REPO, { signal: early.signal }))).detail,
    ).toEqual({ kind: 'cancelled', code: 'REQUEST_CANCELLED', outcomeUncertain: false });
    expect(fetchMock).not.toHaveBeenCalled();
    const caller = new AbortController();
    const pending = errorOf(client.getNodeDetail(REPO, NODE, { signal: caller.signal }));
    caller.abort();
    expect((await pending).detail).toMatchObject({ kind: 'cancelled', outcomeUncertain: false });
    finish?.(
      jsonResponse({ error: { code: 'RATE_LIMITED', message: 'late' } }, 429, {
        'retry-after': '90',
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(client.getCooldownStatus('graph-read').active).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('enforces the existing GET deadline during graph stream consumption and releases the reader', async () => {
    vi.useFakeTimers();
    let cancelled = 0;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{'));
      },
      cancel() {
        cancelled += 1;
      },
    });
    const fetchMock = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(new Response(stream, { headers: { 'content-type': 'application/json' } })),
    );
    const client = createApiClient({ apiBaseUrl: ORIGIN, fetchImpl: fetchMock });
    const pending = errorOf(client.getBlastRadius(REPO, NODE));
    await vi.advanceTimersByTimeAsync(GET_REQUEST_TIMEOUT_MS);
    expect((await pending).detail).toEqual({
      kind: 'timeout',
      code: 'REQUEST_TIMEOUT',
      timeoutMs: GET_REQUEST_TIMEOUT_MS,
      outcomeUncertain: false,
    });
    expect(cancelled).toBe(1);
    expect(stream.locked).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
