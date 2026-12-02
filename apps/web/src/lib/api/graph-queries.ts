import { queryOptions } from '@tanstack/react-query';
import {
  normalizeCanonicalUuid,
  MAX_GRAPH_CURSOR_CHARS,
  MAX_GRAPH_PAGE_LIMIT,
  type GraphPageMetadata,
} from '@archon/shared/browser';
import type { ApiClient } from '@/lib/api/client';
import {
  GraphContractError,
  graphViewRequest,
  nodeDetailRequest,
  nodeEdgesRequest,
  blastRadiusRequest,
  hubsRequest,
  type GraphViewOptions,
  type NodeDetailOptions,
  type NodeEdgesOptions,
  type BlastRadiusOptions,
  type HubsOptions,
} from '@/lib/api/graph-contracts';

export const GRAPH_QUERY_STALE_MS = 15_000;
export const GRAPH_QUERY_GC_MS = 60_000;
export const MAX_GRAPH_PAGES_PER_TRAVERSAL = 20;

export function repositoryQueryPrefix(client: ApiClient, repoId: string) {
  const repo = normalizeCanonicalUuid(repoId);
  if (repo === null) throw new GraphContractError('INVALID_GRAPH_REQUEST');
  return ['archon-graph', client.origin, repo] as const;
}

export type GraphQueryKey = readonly ['archon-graph', string, string, string];

function graphQuery<T>(
  client: ApiClient,
  repoId: string,
  path: string,
  read: (signal: AbortSignal) => Promise<T>,
) {
  const queryKey: GraphQueryKey = [...repositoryQueryPrefix(client, repoId), path];
  return queryOptions({
    queryKey,
    queryFn: ({ signal }) => read(signal),
    staleTime: GRAPH_QUERY_STALE_MS,
    gcTime: GRAPH_QUERY_GC_MS,
    // Always revalidate on mount: ready snapshots can expire server-side.
    refetchOnMount: 'always',
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: false,
    // No paused request queue that resumes later on reconnect.
    networkMode: 'always',
  });
}

export function repositoryGraphQuery(
  client: ApiClient,
  repoId: string,
  options: GraphViewOptions = {},
) {
  const snapshot = { ...options };
  const request = graphViewRequest(repoId, snapshot);
  return graphQuery(client, repoId, request.path, (signal) =>
    client.getRepositoryGraph(repoId, { ...snapshot, signal }),
  );
}

export function nodeDetailQuery(
  client: ApiClient,
  repoId: string,
  nodeId: string,
  options: NodeDetailOptions = {},
) {
  const snapshot = { ...options };
  const request = nodeDetailRequest(repoId, nodeId, snapshot);
  return graphQuery(client, repoId, request.path, (signal) =>
    client.getNodeDetail(repoId, nodeId, { ...snapshot, signal }),
  );
}

export function nodeEdgesQuery(
  client: ApiClient,
  repoId: string,
  nodeId: string,
  options: NodeEdgesOptions = {},
) {
  const snapshot = { ...options };
  const request = nodeEdgesRequest(repoId, nodeId, snapshot);
  return graphQuery(client, repoId, request.path, (signal) =>
    client.getNodeEdges(repoId, nodeId, { ...snapshot, signal }),
  );
}

export function blastRadiusQuery(
  client: ApiClient,
  repoId: string,
  nodeId: string,
  options: BlastRadiusOptions = {},
) {
  const snapshot = { ...options };
  const request = blastRadiusRequest(repoId, nodeId, snapshot);
  return graphQuery(client, repoId, request.path, (signal) =>
    client.getBlastRadius(repoId, nodeId, { ...snapshot, signal }),
  );
}

export function repositoryHubsQuery(client: ApiClient, repoId: string, options: HubsOptions = {}) {
  const snapshot = { ...options };
  const request = hubsRequest(repoId, snapshot);
  return graphQuery(client, repoId, request.path, (signal) =>
    client.getRepositoryHubs(repoId, { ...snapshot, signal }),
  );
}

export type GraphPaginationErrorCode =
  | 'PAGE_QUERY_MISMATCH'
  | 'INVALID_PAGE'
  | 'DUPLICATE_PAGE_ITEM'
  | 'CURSOR_CYCLE'
  | 'PAGE_TRAVERSAL_STOPPED';

export class GraphPaginationError extends Error {
  constructor(readonly code: GraphPaginationErrorCode) {
    super(code);
    this.name = 'GraphPaginationError';
  }
}

/** A bounded, immutable traversal record, not a cache of graph response bodies. */
export interface GraphPageTrail {
  readonly scopeKey: string;
  readonly pageCount: number;
  readonly seenIds: readonly string[];
  readonly seenCursors: readonly string[];
  readonly nextCursor: string | null;
  readonly stopReason: 'complete' | 'page-limit' | null;
}

function validCursor(cursor: string): boolean {
  return cursor.length <= MAX_GRAPH_CURSOR_CHARS && /^[A-Za-z0-9_-]+$/.test(cursor);
}

/** Bind pagination to the full canonical first-page key, including origin and filter set. */
function pageIdentity(key: GraphQueryKey): {
  scopeKey: string;
  cursor: string | null;
  limit: number;
} {
  const url = new URL(key[3], key[1]);
  const root = `/api/v1/repos/${key[2]}`;
  const nodePrefix = `${root}/nodes/`;
  const tail = url.pathname.startsWith(nodePrefix) ? url.pathname.slice(nodePrefix.length) : '';
  const detail = normalizeCanonicalUuid(tail) !== null;
  const edges = tail.endsWith('/edges') && normalizeCanonicalUuid(tail.slice(0, -6)) !== null;
  if (url.origin !== key[1] || (!detail && !edges && url.pathname !== `${root}/hubs`)) {
    throw new GraphPaginationError('PAGE_QUERY_MISMATCH');
  }
  const cursorName = detail ? 'childrenCursor' : 'cursor';
  const cursor = url.searchParams.get(cursorName);
  const limit = Number(url.searchParams.get(detail ? 'childrenLimit' : 'limit'));
  url.searchParams.delete(cursorName);
  return {
    scopeKey: JSON.stringify([key[0], key[1], key[2], url.pathname, url.search]),
    cursor,
    limit,
  };
}

/** Call once for each successfully validated page, in traversal order; never auto-fetch. */
export function recordGraphPage(
  key: GraphQueryKey,
  page: GraphPageMetadata,
  ids: readonly string[],
  previous?: GraphPageTrail,
): GraphPageTrail {
  const { scopeKey, cursor, limit } = pageIdentity(key);
  if (previous !== undefined && previous.scopeKey !== scopeKey)
    throw new GraphPaginationError('PAGE_QUERY_MISMATCH');
  if (previous !== undefined && previous.stopReason !== null)
    throw new GraphPaginationError('PAGE_TRAVERSAL_STOPPED');
  if (cursor !== (previous?.nextCursor ?? null))
    throw new GraphPaginationError('PAGE_QUERY_MISMATCH');
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_GRAPH_PAGE_LIMIT ||
    page.limit !== limit ||
    ids.length > limit ||
    page.hasMore !== (page.nextCursor !== null) ||
    (page.nextCursor !== null && (ids.length !== limit || !validCursor(page.nextCursor))) ||
    ids.some((id) => normalizeCanonicalUuid(id) !== id)
  ) {
    throw new GraphPaginationError('INVALID_PAGE');
  }
  const seenIds = new Set(previous?.seenIds ?? []);
  for (const id of ids) {
    if (seenIds.has(id)) throw new GraphPaginationError('DUPLICATE_PAGE_ITEM');
    seenIds.add(id);
  }
  const seenCursors = new Set(previous?.seenCursors ?? []);
  if (cursor !== null) seenCursors.add(cursor);
  if (page.nextCursor !== null && seenCursors.has(page.nextCursor))
    throw new GraphPaginationError('CURSOR_CYCLE');
  const pageCount = (previous?.pageCount ?? 0) + 1;
  return Object.freeze({
    scopeKey,
    pageCount,
    seenIds: Object.freeze([...seenIds]),
    seenCursors: Object.freeze([...seenCursors]),
    nextCursor: page.nextCursor,
    stopReason:
      page.nextCursor === null
        ? 'complete'
        : pageCount >= MAX_GRAPH_PAGES_PER_TRAVERSAL
          ? 'page-limit'
          : null,
  });
}
