import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { createApiClient } from '@/lib/api/client';
import { GraphContractError } from '@/lib/api/graph-contracts';
import {
  repositoryGraphQuery,
  nodeDetailQuery,
  nodeEdgesQuery,
  blastRadiusQuery,
  repositoryHubsQuery,
  repositoryQueryPrefix,
  recordGraphPage,
  GraphPaginationError,
  GRAPH_QUERY_STALE_MS,
  GRAPH_QUERY_GC_MS,
  MAX_GRAPH_PAGES_PER_TRAVERSAL,
  type GraphPageTrail,
} from '@/lib/api/graph-queries';
import type { GraphNodeSummary, RepositoryGraphViewResponse } from '@archon/shared/browser';

const REPO = '11111111-1111-4111-8111-1111111111aa';
const NODE = '22222222-2222-4222-8222-2222222222bb';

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

const OTHER_REPO = '99999999-9999-4999-8999-999999999999';
const ORIGIN = 'http://127.0.0.1:4000';
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
function page(nextCursor: string | null) {
  return { limit: 1, hasMore: nextCursor !== null, nextCursor };
}
function id(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
}

describe('apps/web graph query options and pagination', () => {
  const cache = new QueryClient();
  afterEach(() => {
    cache.clear();
    vi.useRealTimers();
  });

  it('canonicalizes all five endpoint keys and distinguishes endpoint identities', () => {
    const client = createApiClient({ apiBaseUrl: ORIGIN });
    const keys = [
      repositoryGraphQuery(client, REPO).queryKey,
      nodeDetailQuery(client, REPO, NODE).queryKey,
      nodeEdgesQuery(client, REPO, NODE).queryKey,
      blastRadiusQuery(client, REPO, NODE).queryKey,
      repositoryHubsQuery(client, REPO).queryKey,
    ];
    const explicit = [
      repositoryGraphQuery(client, REPO.toUpperCase(), { level: 'file', includeImports: true })
        .queryKey,
      nodeDetailQuery(client, REPO.toUpperCase(), NODE.toUpperCase(), { childrenLimit: 50 })
        .queryKey,
      nodeEdgesQuery(client, REPO, NODE.toUpperCase(), {
        direction: 'incoming',
        edgeType: 'all',
        limit: 50,
      }).queryKey,
      blastRadiusQuery(client, REPO, NODE, { maxDepth: 2 }).queryKey,
      repositoryHubsQuery(client, REPO, { scope: 'all', limit: 50 }).queryKey,
    ];
    expect(keys).toEqual(explicit);
    expect(new Set(keys.map((key) => JSON.stringify(key))).size).toBe(5);
    for (const key of keys) expect(key.slice(0, 3)).toEqual(repositoryQueryPrefix(client, REPO));
  });

  it('separates origin repository filters thresholds and opaque page cursors', () => {
    const client = createApiClient({ apiBaseUrl: ORIGIN });
    const otherOrigin = createApiClient({ apiBaseUrl: 'http://localhost:4001' });
    const original = repositoryGraphQuery(client, REPO).queryKey;
    expect(repositoryGraphQuery(otherOrigin, REPO).queryKey).not.toEqual(original);
    expect(repositoryGraphQuery(client, OTHER_REPO).queryKey).not.toEqual(original);
    expect(repositoryGraphQuery(client, REPO, { hubThreshold: 30 }).queryKey).not.toEqual(original);
    expect(repositoryGraphQuery(client, REPO, { includeImports: false }).queryKey).not.toEqual(
      original,
    );
    expect(repositoryGraphQuery(client, REPO, { level: 'folder' }).queryKey).not.toEqual(original);
    expect(repositoryHubsQuery(client, REPO, { cursor: 'abc' }).queryKey).not.toEqual(
      repositoryHubsQuery(client, REPO).queryKey,
    );
    expect(nodeEdgesQuery(client, REPO, NODE, { direction: 'outgoing' }).queryKey).not.toEqual(
      nodeEdgesQuery(client, REPO, NODE).queryKey,
    );
  });

  it('rejects invalid descriptors before allocating cache entries or dispatching network requests', () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const client = createApiClient({ apiBaseUrl: ORIGIN, fetchImpl: fetchMock });
    expect(() => repositoryGraphQuery(client, 'invalid')).toThrow(GraphContractError);
    expect(() => nodeDetailQuery(client, REPO, NODE, { childrenLimit: 101 })).toThrow(
      GraphContractError,
    );
    expect(() => nodeEdgesQuery(client, REPO, NODE, { cursor: 'invalid?' })).toThrow(
      GraphContractError,
    );
    expect(() => blastRadiusQuery(client, REPO, NODE, { maxDepth: 4 })).toThrow(GraphContractError);
    expect(() => repositoryHubsQuery(client, REPO, { threshold: 0 })).toThrow(GraphContractError);
    expect(cache.getQueryCache().getAll()).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses bounded freshness retention and explicit no-retry no-background-refetch policy', () => {
    const client = createApiClient({ apiBaseUrl: ORIGIN });
    expect(repositoryGraphQuery(client, REPO)).toMatchObject({
      staleTime: GRAPH_QUERY_STALE_MS,
      gcTime: GRAPH_QUERY_GC_MS,
      refetchOnMount: 'always',
      retry: false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchInterval: false,
      networkMode: 'always',
    });
  });

  it('deduplicates identical concurrent reads and reuses fresh cached responses', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(jsonResponse(graph())));
    const client = createApiClient({ apiBaseUrl: ORIGIN, fetchImpl: fetchMock });
    const first = repositoryGraphQuery(client, REPO);
    const second = repositoryGraphQuery(client, REPO.toUpperCase(), {
      level: 'file',
      includeImports: true,
    });
    const results = await Promise.all([cache.query(first), cache.query(second)]);
    expect(results).toEqual([graph(), graph()]);
    expect(await cache.query(first)).toEqual(graph());
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('snapshots mutable caller filters so the network request cannot diverge from its cache key', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(jsonResponse(graph())));
    const client = createApiClient({ apiBaseUrl: ORIGIN, fetchImpl: fetchMock });
    const filters = { includeImports: true };
    const options = repositoryGraphQuery(client, REPO, filters);
    filters.includeImports = false;
    await expect(cache.query(options)).resolves.toEqual(graph());
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`${ORIGIN}${options.queryKey[3]}`);
    expect(options.queryKey[3]).toContain('includeImports=true');
  });

  it('propagates query cancellation to the transport and prevents late cache population', async () => {
    let finish: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn<typeof globalThis.fetch>(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    const client = createApiClient({ apiBaseUrl: ORIGIN, fetchImpl: fetchMock });
    const options = repositoryGraphQuery(client, REPO);
    const pending = cache.query(options);
    const rejected = expect(pending).rejects.toBeDefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const signal = fetchMock.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    await cache.cancelQueries({ queryKey: options.queryKey, exact: true });
    await rejected;
    expect(signal?.aborted).toBe(true);
    finish?.(jsonResponse(graph()));
    await Promise.resolve();
    await Promise.resolve();
    expect(cache.getQueryData(options.queryKey)).toBeUndefined();
  });

  it('does not retry lifecycle failures and retains an error state after explicit revalidation', async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(jsonResponse(graph()))
      .mockResolvedValueOnce(
        jsonResponse({ error: { code: 'REPO_EXPIRED', message: 'private' } }, 410),
      );
    const client = createApiClient({ apiBaseUrl: ORIGIN, fetchImpl: fetchMock });
    const options = repositoryGraphQuery(client, REPO);
    await cache.query(options);
    await cache.invalidateQueries({
      queryKey: repositoryQueryPrefix(client, REPO),
      refetchType: 'none',
    });
    await expect(cache.query(options)).rejects.toMatchObject({ code: 'REPO_EXPIRED' });
    expect(cache.getQueryState(options.queryKey)?.status).toBe('error');
    // The UI must gate cached data on current query status, not merely its presence.
    expect(cache.getQueryData(options.queryKey)).toEqual(graph());
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not bypass graph cooldown on another query key or schedule retries', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(
        jsonResponse(
          { error: { code: 'RATE_LIMITED', message: 'private', details: { retryAfterSec: 60 } } },
          429,
        ),
      ),
    );
    const client = createApiClient({ apiBaseUrl: ORIGIN, fetchImpl: fetchMock, nowMs: () => 1000 });
    await expect(cache.query(repositoryGraphQuery(client, REPO))).rejects.toMatchObject({
      code: 'RATE_LIMITED',
    });
    await expect(cache.query(repositoryHubsQuery(client, OTHER_REPO))).rejects.toMatchObject({
      code: 'LOCAL_COOLDOWN_ACTIVE',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('records sequential opaque pages for children edges and hubs without accumulating response bodies', () => {
    const client = createApiClient({ apiBaseUrl: ORIGIN });
    const factories = [
      (cursor?: string) =>
        nodeDetailQuery(client, REPO, NODE, {
          childrenLimit: 1,
          ...(cursor === undefined ? {} : { childrenCursor: cursor }),
        }).queryKey,
      (cursor?: string) =>
        nodeEdgesQuery(client, REPO, NODE, {
          limit: 1,
          ...(cursor === undefined ? {} : { cursor }),
        }).queryKey,
      (cursor?: string) =>
        repositoryHubsQuery(client, REPO, { limit: 1, ...(cursor === undefined ? {} : { cursor }) })
          .queryKey,
    ];
    for (const key of factories) {
      const first = recordGraphPage(key(), page('opaque_1'), [id(1)]);
      const second = recordGraphPage(key('opaque_1'), page(null), [id(2)], first);
      expect(first.pageCount).toBe(1);
      expect(first.seenIds).toEqual([id(1)]);
      expect(second).toMatchObject({
        pageCount: 2,
        seenIds: [id(1), id(2)],
        seenCursors: ['opaque_1'],
        nextCursor: null,
        stopReason: 'complete',
      });
      expect(Object.isFrozen(second.seenIds)).toBe(true);
    }
  });

  it('rejects cross-filter cursor replay skipped pages duplicate IDs and repeated cursor cycles', () => {
    const client = createApiClient({ apiBaseUrl: ORIGIN });
    const key = (cursor?: string) =>
      repositoryHubsQuery(client, REPO, { limit: 1, ...(cursor === undefined ? {} : { cursor }) })
        .queryKey;
    const first = recordGraphPage(key(), page('one'), [id(1)]);
    expect(() =>
      recordGraphPage(
        repositoryHubsQuery(client, REPO, { limit: 1, scope: 'file', cursor: 'one' }).queryKey,
        page(null),
        [id(2)],
        first,
      ),
    ).toThrow('PAGE_QUERY_MISMATCH');
    expect(() => recordGraphPage(key('other'), page(null), [id(2)], first)).toThrow(
      'PAGE_QUERY_MISMATCH',
    );
    expect(() => recordGraphPage(key('one'), page(null), [id(1)], first)).toThrow(
      'DUPLICATE_PAGE_ITEM',
    );
    const second = recordGraphPage(key('one'), page('two'), [id(2)], first);
    expect(() => recordGraphPage(key('two'), page('one'), [id(3)], second)).toThrow('CURSOR_CYCLE');
    expect(() =>
      recordGraphPage(repositoryGraphQuery(client, REPO).queryKey, page(null), []),
    ).toThrow(GraphPaginationError);
  });

  it('enforces page metadata and canonical identities before recording a page', () => {
    const client = createApiClient({ apiBaseUrl: ORIGIN });
    const key = repositoryHubsQuery(client, REPO, { limit: 1 }).queryKey;
    expect(() => recordGraphPage(key, { limit: 2, hasMore: false, nextCursor: null }, [])).toThrow(
      'INVALID_PAGE',
    );
    expect(() => recordGraphPage(key, { limit: 1, hasMore: true, nextCursor: null }, [])).toThrow(
      'INVALID_PAGE',
    );
    expect(() => recordGraphPage(key, page('one'), [])).toThrow('INVALID_PAGE');
    expect(() => recordGraphPage(key, page(null), ['invalid'])).toThrow('INVALID_PAGE');
    expect(() => recordGraphPage(key, page('invalid?'), [id(1)])).toThrow('INVALID_PAGE');
  });

  it('stops at the explicit traversal cap without pretending the server has no more pages', () => {
    const client = createApiClient({ apiBaseUrl: ORIGIN });
    let trail: GraphPageTrail | undefined;
    for (let n = 1; n <= MAX_GRAPH_PAGES_PER_TRAVERSAL; n += 1) {
      const cursor = trail?.nextCursor ?? undefined;
      const key = repositoryHubsQuery(client, REPO, {
        limit: 1,
        ...(cursor === undefined ? {} : { cursor }),
      }).queryKey;
      trail = recordGraphPage(key, page(`cursor_${n}`), [id(n)], trail);
    }
    expect(trail).toMatchObject({
      pageCount: MAX_GRAPH_PAGES_PER_TRAVERSAL,
      stopReason: 'page-limit',
      nextCursor: `cursor_${MAX_GRAPH_PAGES_PER_TRAVERSAL}`,
    });
    const key = repositoryHubsQuery(client, REPO, {
      limit: 1,
      cursor: `cursor_${MAX_GRAPH_PAGES_PER_TRAVERSAL}`,
    }).queryKey;
    expect(() => recordGraphPage(key, page(null), [id(100)], trail)).toThrow(
      'PAGE_TRAVERSAL_STOPPED',
    );
  });
});
