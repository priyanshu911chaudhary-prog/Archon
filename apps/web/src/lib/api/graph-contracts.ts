import {
  DEFAULT_BLAST_RADIUS_MAX_DEPTH,
  DEFAULT_GRAPH_PAGE_LIMIT,
  MAX_GRAPH_CURSOR_CHARS,
  MAX_GRAPH_FILE_PATH_CHARS,
  MAX_GRAPH_PAGE_LIMIT,
  MAX_HUB_THRESHOLD,
  MIN_HUB_THRESHOLD,
  MAX_BLAST_RADIUS_MAX_DEPTH,
  MIN_BLAST_RADIUS_MAX_DEPTH,
  blastRadiusResponseSchema,
  edgeDirectionSchema,
  edgeTypeFilterSchema,
  graphZoomLevelSchema,
  hubScopeSchema,
  nodeDetailResponseSchema,
  nodeEdgesResponseSchema,
  normalizeCanonicalUuid,
  repositoryGraphViewResponseSchema,
  repositoryHubsResponseSchema,
  type BlastRadiusResponse,
  type EdgeDirection,
  type EdgeTypeFilter,
  type GraphZoomLevel,
  type GraphPageMetadata,
  type HubScope,
  type NodeDetailResponse,
  type NodeEdgesResponse,
  type RepositoryGraphViewResponse,
  type RepositoryHubsResponse,
} from '@archon/shared/browser';

export const MAX_GRAPH_RESPONSE_BYTES = 2 * 1024 * 1024;

export type GraphContractErrorCode =
  | 'INVALID_GRAPH_REQUEST'
  | 'INVALID_RESPONSE_SCHEMA'
  | 'RESPONSE_IDENTITY_MISMATCH'
  | 'INCONSISTENT_GRAPH_RESPONSE';

export class GraphContractError extends Error {
  constructor(readonly code: GraphContractErrorCode) {
    super(code);
    this.name = 'GraphContractError';
  }
}

export interface GraphRequest<T> {
  readonly path: string;
  readonly parse: (body: unknown) => T;
}

export interface GraphViewOptions {
  readonly level?: GraphZoomLevel;
  readonly scopeNodeId?: string;
  readonly filePath?: string;
  readonly includeImports?: boolean;
  readonly hubThreshold?: number;
}

export interface NodeDetailOptions {
  readonly hubThreshold?: number;
  readonly childrenLimit?: number;
  readonly childrenCursor?: string;
}

export interface NodeEdgesOptions {
  readonly direction?: EdgeDirection;
  readonly edgeType?: EdgeTypeFilter;
  readonly peerNodeId?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface BlastRadiusOptions {
  readonly maxDepth?: number;
  readonly hubThreshold?: number;
}

export interface HubsOptions {
  readonly threshold?: number;
  readonly scope?: HubScope;
  readonly limit?: number;
  readonly cursor?: string;
}

function requireRequest(ok: boolean): asserts ok {
  if (!ok) throw new GraphContractError('INVALID_GRAPH_REQUEST');
}

function requireResponse(ok: boolean): asserts ok {
  if (!ok) throw new GraphContractError('INCONSISTENT_GRAPH_RESPONSE');
}

function requireIdentity(ok: boolean): asserts ok {
  if (!ok) throw new GraphContractError('RESPONSE_IDENTITY_MISMATCH');
}

function uuid(value: string): string {
  const normalized = normalizeCanonicalUuid(value);
  requireRequest(normalized !== null);
  return normalized;
}

function canonical(value: string): boolean {
  return normalizeCanonicalUuid(value) === value;
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function optionalInteger(value: number | undefined, min: number, max: number): void {
  requireRequest(
    value === undefined || (Number.isSafeInteger(value) && value >= min && value <= max),
  );
}

function validCursor(value: string): boolean {
  return value.length <= MAX_GRAPH_CURSOR_CHARS && /^[A-Za-z0-9_-]+$/.test(value);
}

function optionalCursor(value: string | undefined): void {
  requireRequest(value === undefined || validCursor(value));
}

function url(
  path: string,
  values: Readonly<Record<string, string | number | boolean | undefined>>,
): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) query.set(key, String(value));
  }
  const suffix = query.toString();
  return suffix.length > 0 ? `${path}?${suffix}` : path;
}

function decode<T>(
  schema: { safeParse: (body: unknown) => { success: true; data: T } | { success: false } },
  body: unknown,
): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new GraphContractError('INVALID_RESPONSE_SCHEMA');
  return parsed.data;
}

function uniqueIds(ids: readonly string[]): void {
  requireResponse(ids.every(canonical) && new Set(ids).size === ids.length);
}

function validatePage(
  page: GraphPageMetadata,
  count: number,
  limit: number,
  cursor: string | undefined,
): void {
  requireResponse(page.limit === limit && count <= limit);
  requireResponse(page.hasMore === (page.nextCursor !== null));
  if (page.nextCursor !== null) {
    requireResponse(count === limit && validCursor(page.nextCursor) && page.nextCursor !== cursor);
  }
}

function checkThreshold(actual: number, requested: number | undefined): void {
  requireIdentity(requested === undefined || actual === requested);
}

export function graphViewRequest(
  repoId: string,
  options: GraphViewOptions = {},
): GraphRequest<RepositoryGraphViewResponse> {
  const repo = uuid(repoId);
  const level = options.level ?? 'file';
  const scope = options.scopeNodeId === undefined ? undefined : uuid(options.scopeNodeId);
  const file = options.filePath;
  const imports = options.includeImports ?? true;
  const threshold = options.hubThreshold;
  requireRequest(graphZoomLevelSchema.safeParse(level).success);
  requireRequest(isBoolean(imports));
  optionalInteger(threshold, MIN_HUB_THRESHOLD, MAX_HUB_THRESHOLD);
  requireRequest(
    file === undefined ||
      (level === 'function' &&
        scope === undefined &&
        file.length > 0 &&
        file.length <= MAX_GRAPH_FILE_PATH_CHARS),
  );
  // URLSearchParams converts lone surrogates to replacement characters; never silently change a path.
  if (file !== undefined) requireRequest(file.isWellFormed());
  return {
    path: url(`/api/v1/repos/${repo}/graph`, {
      level,
      scopeNodeId: scope,
      filePath: file,
      includeImports: imports,
      hubThreshold: threshold,
    }),
    parse: (body) => {
      const result = decode<RepositoryGraphViewResponse>(repositoryGraphViewResponseSchema, body);
      requireIdentity(
        result.repository.repoId === repo &&
          result.view.level === level &&
          result.view.includeImports === imports,
      );
      checkThreshold(result.view.hubThreshold, threshold);
      const view = result.view;
      if (file !== undefined) {
        requireIdentity(view.scopeFilePath === file && view.scopeNodeId !== null);
      } else {
        requireIdentity(view.scopeNodeId === (scope ?? null));
        if (scope === undefined || level !== 'function')
          requireIdentity(view.scopeFilePath === null);
      }
      requireResponse(
        result.counts.returnedNodes === result.nodes.length &&
          result.counts.returnedEdges === result.edges.length,
      );
      uniqueIds(result.nodes.map((node) => node.id));
      const ids = new Set(result.nodes.map((node) => node.id));
      if (view.scopeNodeId !== null) {
        requireResponse(canonical(view.scopeNodeId));
        if (level === 'function') {
          const root = result.nodes.find((node) => node.id === view.scopeNodeId);
          requireResponse(
            root !== undefined && (root.nodeType === 'file' || root.nodeType === 'folder'),
          );
          requireResponse(view.scopeFilePath === (root.nodeType === 'file' ? root.filePath : null));
        }
      }
      const pairs = new Set<string>();
      for (const node of result.nodes) {
        if (level === 'folder')
          requireResponse(node.nodeType === 'folder' || node.nodeType === 'file');
        if (level === 'file') requireResponse(node.nodeType === 'file');
        // Parent IDs may legitimately refer to nodes outside the visible projection.
        requireResponse(node.parentNodeId === null || canonical(node.parentNodeId));
      }
      for (const edge of result.edges) {
        const pair = `${edge.sourceNodeId}:${edge.targetNodeId}`;
        requireResponse(
          ids.has(edge.sourceNodeId) && ids.has(edge.targetNodeId) && !pairs.has(pair),
        );
        pairs.add(pair);
        requireResponse(edge.isSelfEdge === (edge.sourceNodeId === edge.targetNodeId));
        requireResponse(level === 'function' || !edge.isSelfEdge);
        requireResponse(new Set(edge.edgeTypes).size === edge.edgeTypes.length);
        requireResponse(edge.edgeTypes.includes('IMPORTS') === edge.importEdgeCount > 0);
        requireResponse(edge.edgeTypes.includes('CALLS') === edge.callEdgeCount > 0);
        requireResponse(imports || edge.importEdgeCount === 0);
        requireResponse(edge.distinctCallPairs <= edge.callEdgeCount);
      }
      return result;
    },
  };
}

export function nodeDetailRequest(
  repoId: string,
  nodeId: string,
  options: NodeDetailOptions = {},
): GraphRequest<NodeDetailResponse> {
  const repo = uuid(repoId);
  const node = uuid(nodeId);
  const threshold = options.hubThreshold;
  const limit = options.childrenLimit ?? DEFAULT_GRAPH_PAGE_LIMIT;
  const cursor = options.childrenCursor;
  optionalInteger(threshold, MIN_HUB_THRESHOLD, MAX_HUB_THRESHOLD);
  optionalInteger(limit, 1, MAX_GRAPH_PAGE_LIMIT);
  optionalCursor(cursor);
  return {
    path: url(`/api/v1/repos/${repo}/nodes/${node}`, {
      hubThreshold: threshold,
      childrenLimit: limit,
      childrenCursor: cursor,
    }),
    parse: (body) => {
      const result = decode<NodeDetailResponse>(nodeDetailResponseSchema, body);
      requireIdentity(result.node.repoId === repo && result.node.id === node);
      checkThreshold(result.degree.hubThreshold, threshold);
      uniqueIds([
        node,
        ...result.ancestors.map((ancestor) => ancestor.id),
        ...result.children.items.map((child) => child.id),
      ]);
      requireResponse((result.ancestors.at(-1)?.id ?? null) === result.node.parentNodeId);
      requireResponse(result.children.items.every((child) => child.parentNodeId === node));
      validatePage(result.children.page, result.children.items.length, limit, cursor);
      requireResponse(result.children.totalCount >= result.children.items.length);
      return result;
    },
  };
}

export function nodeEdgesRequest(
  repoId: string,
  nodeId: string,
  options: NodeEdgesOptions = {},
): GraphRequest<NodeEdgesResponse> {
  const repo = uuid(repoId);
  const node = uuid(nodeId);
  const direction = options.direction ?? 'incoming';
  const edgeType = options.edgeType ?? 'all';
  const peer = options.peerNodeId === undefined ? undefined : uuid(options.peerNodeId);
  const limit = options.limit ?? DEFAULT_GRAPH_PAGE_LIMIT;
  const cursor = options.cursor;
  requireRequest(
    edgeDirectionSchema.safeParse(direction).success &&
      edgeTypeFilterSchema.safeParse(edgeType).success,
  );
  optionalInteger(limit, 1, MAX_GRAPH_PAGE_LIMIT);
  optionalCursor(cursor);
  return {
    path: url(`/api/v1/repos/${repo}/nodes/${node}/edges`, {
      direction,
      edgeType,
      peerNodeId: peer,
      limit,
      cursor,
    }),
    parse: (body) => {
      const result = decode<NodeEdgesResponse>(nodeEdgesResponseSchema, body);
      requireIdentity(
        result.nodeId === node &&
          result.direction === direction &&
          result.edgeType === edgeType &&
          result.peerNodeId === (peer ?? null),
      );
      validatePage(result.page, result.items.length, limit, cursor);
      uniqueIds(result.items.map((item) => item.edgeId));
      for (const item of result.items) {
        requireResponse(
          item.direction === direction && (edgeType === 'all' || item.edgeType === edgeType),
        );
        const anchor = direction === 'incoming' ? item.targetNodeId : item.sourceNodeId;
        const other = direction === 'incoming' ? item.sourceNodeId : item.targetNodeId;
        requireIdentity(
          anchor === node && other === item.peerNode.id && (peer === undefined || other === peer),
        );
        requireResponse(canonical(other));
      }
      return result;
    },
  };
}

export function blastRadiusRequest(
  repoId: string,
  nodeId: string,
  options: BlastRadiusOptions = {},
): GraphRequest<BlastRadiusResponse> {
  const repo = uuid(repoId);
  const node = uuid(nodeId);
  const depth = options.maxDepth ?? DEFAULT_BLAST_RADIUS_MAX_DEPTH;
  const threshold = options.hubThreshold;
  optionalInteger(depth, MIN_BLAST_RADIUS_MAX_DEPTH, MAX_BLAST_RADIUS_MAX_DEPTH);
  optionalInteger(threshold, MIN_HUB_THRESHOLD, MAX_HUB_THRESHOLD);
  return {
    path: url(`/api/v1/repos/${repo}/nodes/${node}/blast-radius`, {
      maxDepth: depth,
      hubThreshold: threshold,
    }),
    parse: (body) => {
      const result = decode<BlastRadiusResponse>(blastRadiusResponseSchema, body);
      requireIdentity(
        result.target.repoId === repo &&
          result.target.id === node &&
          result.params.maxDepth === depth,
      );
      checkThreshold(result.params.hubThreshold, threshold);
      // File/folder projection identities may overlap impactedNodes by design.
      uniqueIds(result.impactedNodes.map((item) => item.id));
      uniqueIds(result.impactedFiles.map((item) => item.fileNodeId));
      uniqueIds(result.impactedFolders.map((item) => item.folderNodeId));
      requireResponse(result.impactedNodes.every((item) => item.hop <= depth));
      requireResponse(result.impactedFiles.every((item) => item.minHop <= depth));
      requireResponse(result.impactedFolders.every((item) => item.minHop <= depth));
      return result;
    },
  };
}

export function hubsRequest(
  repoId: string,
  options: HubsOptions = {},
): GraphRequest<RepositoryHubsResponse> {
  const repo = uuid(repoId);
  const scope = options.scope ?? 'all';
  const threshold = options.threshold;
  const limit = options.limit ?? DEFAULT_GRAPH_PAGE_LIMIT;
  const cursor = options.cursor;
  requireRequest(hubScopeSchema.safeParse(scope).success);
  optionalInteger(threshold, MIN_HUB_THRESHOLD, MAX_HUB_THRESHOLD);
  optionalInteger(limit, 1, MAX_GRAPH_PAGE_LIMIT);
  optionalCursor(cursor);
  return {
    path: url(`/api/v1/repos/${repo}/hubs`, { threshold, scope, limit, cursor }),
    parse: (body) => {
      const result = decode<RepositoryHubsResponse>(repositoryHubsResponseSchema, body);
      requireIdentity(result.scope === scope);
      checkThreshold(result.threshold, threshold);
      requireResponse(
        result.degreeMetric ===
          (scope === 'file_rollup' ? 'distinct_dependent_files' : 'distinct_dependent_nodes'),
      );
      validatePage(result.page, result.items.length, limit, cursor);
      uniqueIds(result.items.map((item) => item.id));
      requireResponse(result.totalHubs >= result.items.length);
      for (const item of result.items) {
        if (scope === 'file' || scope === 'file_rollup') requireResponse(item.nodeType === 'file');
        if (scope === 'callable')
          requireResponse(
            item.nodeType === 'function' || item.nodeType === 'class' || item.nodeType === 'symbol',
          );
        const degree = scope === 'file_rollup' ? item.dependentFileCount : item.inDegreeDistinct;
        requireResponse(item.hubDegree === degree && item.hubDegree > result.threshold);
      }
      return result;
    },
  };
}
