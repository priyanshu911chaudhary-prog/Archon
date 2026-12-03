import {
  apiErrorEnvelopeSchema,
  searchSnapshotSchema,
  searchRequestSchema,
  embeddingStatusResponseSchema,
  searchResponseSchema,
  type SearchSnapshot,
  type SearchRequest,
  type EmbeddingStatusResponse,
  type SearchResponse,
  createRepoBodySchema,
  createRepoResponseSchema,
  getJobParamsSchema,
  getJobResponseSchema,
  graphZoomLevelSchema,
  repositoryStatusSchema,
  isActiveRepositoryStatus,
  normalizeCanonicalUuid,
  safeParseGitHubRepoUrl,
  type CreateRepoResponse,
  type GetJobResponse,
  type BlastRadiusResponse,
  type GraphZoomLevel,
  type NodeDetailResponse,
  type NodeEdgesResponse,
  type RepositoryGraphViewResponse,
  type RepositoryHubsResponse,
  type RepositoryStatus,
  type RiskReportResponse,
} from '@archon/shared/browser';
import { createCooldownStore, type CooldownScope, type CooldownSnapshot } from '@/lib/api/cooldown';
import {
  parseRetryAfterHeader,
  resolveRetryGuidance,
  type RetryGuidance,
} from '@/lib/api/retry-after';
import {
  GraphContractError,
  MAX_GRAPH_RESPONSE_BYTES,
  graphViewRequest,
  nodeDetailRequest,
  nodeEdgesRequest,
  blastRadiusRequest,
  hubsRequest,
  type GraphRequest,
  type GraphViewOptions,
  type NodeDetailOptions,
  type NodeEdgesOptions,
  type BlastRadiusOptions,
  type HubsOptions,
} from '@/lib/api/graph-contracts';
import {
  MAX_RISK_REPORT_RESPONSE_BYTES,
  RiskReportContractError,
  riskReportRequest,
  type RiskReportOptions,
  type RiskReportSnapshot,
} from '@/lib/api/risk-report-contracts';
import { getPublicEnv, parsePublicEnv } from '@/lib/env';

export const GET_REQUEST_TIMEOUT_MS = 12_000 as const;
export const POST_REQUEST_TIMEOUT_MS = 20_000 as const;
export const MAX_API_RESPONSE_BYTES = 64 * 1024;

export type ApiErrorKind =
  'validation' | 'cooldown' | 'cancelled' | 'timeout' | 'network' | 'protocol' | 'http';

export type ValidationErrorCode =
  | 'INVALID_GITHUB_URL'
  | 'INVALID_JOB_ID'
  | 'INVALID_EXPECTED_REPO_ID'
  | 'INVALID_GRAPH_REQUEST'
  | 'INVALID_RISK_REPORT_REQUEST'
  | 'INVALID_SEARCH_REQUEST';

export type ProtocolErrorCode =
  | 'UNEXPECTED_HTTP_STATUS'
  | 'INVALID_CONTENT_TYPE'
  | 'RESPONSE_TOO_LARGE'
  | 'INVALID_UTF8'
  | 'INVALID_JSON'
  | 'INVALID_RESPONSE_SCHEMA'
  | 'CONTRADICTORY_RESPONSE_STATE'
  | 'RESPONSE_IDENTITY_MISMATCH'
  | 'INCONSISTENT_GRAPH_RESPONSE'
  | 'INCONSISTENT_RISK_REPORT_RESPONSE';

export type KnownHttpErrorCode =
  | 'INVALID_URL'
  | 'VALIDATION_ERROR'
  | 'BAD_REQUEST'
  | 'PAYLOAD_TOO_LARGE'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'REPO_NOT_FOUND_OR_PRIVATE'
  | 'REPO_EMPTY'
  | 'REPO_BLOCKED'
  | 'REPO_TOO_LARGE'
  | 'FILE_LIMIT_EXCEEDED'
  | 'GITHUB_RATE_LIMITED'
  | 'GITHUB_UPSTREAM_ERROR'
  | 'RATE_LIMITED'
  | 'QUEUE_UNAVAILABLE'
  | 'DATABASE_ERROR'
  | 'INTERNAL_ERROR'
  | 'JOB_NOT_FOUND'
  | 'NOT_FOUND'
  | 'GRAPH_QUERY_BUSY'
  | 'AI_RISK_REPORT_BUSY'
  | 'SERVICE_UNAVAILABLE'
  | 'INVALID_CURSOR'
  | 'REPO_NOT_FOUND'
  | 'NODE_NOT_FOUND'
  | 'GRAPH_NOT_READY'
  | 'LEGACY_GRAPH_UNAVAILABLE'
  | 'REPO_INGESTION_FAILED'
  | 'REPO_SUPERSEDED'
  | 'REPO_EXPIRED'
  | 'INVALID_SCOPE_NODE'
  | 'GRAPH_SCOPE_REQUIRED'
  | 'GRAPH_BUDGET_EXCEEDED'
  | 'BLAST_RADIUS_BUDGET_EXCEEDED'
  | 'GRAPH_RESPONSE_TOO_LARGE'
  | 'GRAPH_DATA_INTEGRITY_ERROR'
  | 'GRAPH_QUERY_TIMEOUT'
  | 'GRAPH_QUERY_CANCELED'
  | 'AI_QUOTA_EXHAUSTED'
  | 'AI_PROVIDER_QUOTA_EXHAUSTED'
  | 'AI_QUOTA_UNAVAILABLE'
  | 'AI_PROVIDER_UNCONFIGURED'
  | 'AI_PROVIDER_UNAVAILABLE'
  | 'AI_PROVIDER_TIMEOUT'
  | 'AI_RISK_REPORT_TIMEOUT'
  | 'SEARCH_SNAPSHOT_STALE'
  | 'SEARCH_BUDGET_EXCEEDED'
  | 'SEARCH_BUSY'
  | 'SEARCH_UNAVAILABLE'
  | 'EMBEDDING_BUSY'
  | 'EMBEDDING_DISABLED'
  | 'EMBEDDING_UNAVAILABLE'
  | 'EMBEDDING_LEGACY_GRAPH';

export interface SafeHttpErrorDetails {
  readonly sizeKb?: number;
  readonly maxRepoSizeMb?: number;
  readonly supportedFileCount?: number;
  readonly maxSupportedFiles?: number;
  readonly truncated?: boolean;
  readonly retryAfterSec?: number;
  readonly status?: RepositoryStatus;
  readonly suggestedLevel?: GraphZoomLevel;
  readonly maxResponseBytes?: number;
}

export type ApiClientErrorDetail =
  | {
      readonly kind: 'validation';
      readonly code: ValidationErrorCode;
    }
  | {
      readonly kind: 'cooldown';
      readonly code: 'LOCAL_COOLDOWN_ACTIVE';
      readonly scope: CooldownScope;
      readonly cooldown: CooldownSnapshot;
    }
  | {
      readonly kind: 'cancelled';
      readonly code: 'REQUEST_CANCELLED';
      readonly outcomeUncertain: boolean;
    }
  | {
      readonly kind: 'timeout';
      readonly code: 'REQUEST_TIMEOUT';
      readonly timeoutMs: number;
      readonly outcomeUncertain: boolean;
    }
  | {
      readonly kind: 'network';
      readonly code: 'NETWORK_ERROR';
      readonly outcomeUncertain: boolean;
    }
  | {
      readonly kind: 'protocol';
      readonly code: ProtocolErrorCode;
      readonly status?: number;
      readonly outcomeUncertain?: true;
    }
  | {
      readonly kind: 'http';
      readonly code: KnownHttpErrorCode | 'HTTP_ERROR';
      readonly status: number;
      readonly details?: SafeHttpErrorDetails;
      readonly retryGuidance: RetryGuidance | null;
      readonly cooldownScope?: CooldownScope;
      readonly outcomeUncertain?: true;
    };

/**
 * Typed, sanitized API client error. Never embeds raw server messages, raw response bodies,
 * request URLs, headers, stack traces, Zod validation dumps, or unknown nested details.
 */
export class ApiClientError extends Error {
  readonly kind: ApiErrorKind;
  readonly code: string;
  readonly detail: ApiClientErrorDetail;

  constructor(detail: ApiClientErrorDetail, message: string) {
    super(message);
    this.name = 'ApiClientError';
    this.kind = detail.kind;
    this.code = detail.code;
    this.detail = Object.freeze(detail);
  }
}

export interface CreateApiClientOptions {
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly nowMs?: () => number;
  readonly elapsedNowMs?: () => number;
}

export interface SubmitRepositoryOptions {
  readonly signal?: AbortSignal;
}

export interface GetJobOptions {
  readonly signal?: AbortSignal;
  readonly expectedRepoId?: string;
}

export type GraphReadOptions<T> = T & { readonly signal?: AbortSignal };

export interface GenerateRiskReportOptions {
  readonly signal?: AbortSignal;
  readonly expectedSnapshot?: RiskReportSnapshot;
}

export interface ApiClient {
  readonly origin: string;
  submitRepository(
    githubUrl: string,
    options?: SubmitRepositoryOptions,
  ): Promise<CreateRepoResponse>;
  getJob(jobId: string, options?: GetJobOptions): Promise<GetJobResponse>;
  getRepositoryGraph(
    repoId: string,
    options?: GraphReadOptions<GraphViewOptions>,
  ): Promise<RepositoryGraphViewResponse>;
  getNodeDetail(
    repoId: string,
    nodeId: string,
    options?: GraphReadOptions<NodeDetailOptions>,
  ): Promise<NodeDetailResponse>;
  getNodeEdges(
    repoId: string,
    nodeId: string,
    options?: GraphReadOptions<NodeEdgesOptions>,
  ): Promise<NodeEdgesResponse>;
  getBlastRadius(
    repoId: string,
    nodeId: string,
    options?: GraphReadOptions<BlastRadiusOptions>,
  ): Promise<BlastRadiusResponse>;
  getRepositoryHubs(
    repoId: string,
    options?: GraphReadOptions<HubsOptions>,
  ): Promise<RepositoryHubsResponse>;
  generateRiskReport(
    repoId: string,
    nodeId: string,
    body?: RiskReportOptions,
    options?: GenerateRiskReportOptions,
  ): Promise<RiskReportResponse>;
  getEmbeddingStatus(
    repoId: string,
    snapshot: SearchSnapshot,
    signal?: AbortSignal,
  ): Promise<EmbeddingStatusResponse>;
  indexRepository(
    repoId: string,
    snapshot: SearchSnapshot,
    signal?: AbortSignal,
  ): Promise<EmbeddingStatusResponse>;
  searchRepository(
    repoId: string,
    request: SearchRequest,
    signal?: AbortSignal,
  ): Promise<SearchResponse>;
  getCooldownStatus(scope: CooldownScope): CooldownSnapshot;
  getAllCooldownStatuses(): Readonly<Record<CooldownScope, CooldownSnapshot>>;
}

interface KnownHttpErrorSpec {
  readonly allowedStatuses: readonly number[];
  readonly graphOnly?: true;
  readonly riskOnly?: true;
  readonly searchOnly?: true;
  readonly message: string;
}

const KNOWN_HTTP_ERROR_SPECS: Readonly<Record<KnownHttpErrorCode, KnownHttpErrorSpec>> =
  Object.freeze({
    INVALID_URL: {
      allowedStatuses: [400],
      message: 'Enter a valid public GitHub repository URL (https://github.com/owner/repo).',
    },
    VALIDATION_ERROR: {
      allowedStatuses: [400],
      message: 'The request parameters were rejected as invalid.',
    },
    BAD_REQUEST: {
      allowedStatuses: [400],
      message: 'The request could not be processed because the payload was malformed.',
    },
    PAYLOAD_TOO_LARGE: {
      allowedStatuses: [413],
      message: 'The request payload exceeded the server size limit.',
    },
    UNSUPPORTED_MEDIA_TYPE: {
      allowedStatuses: [415],
      message: 'The server rejected the request content type.',
    },
    REPO_NOT_FOUND_OR_PRIVATE: {
      allowedStatuses: [404],
      message:
        'Repository not found or is private. Archon analyzes public GitHub repositories only.',
    },
    REPO_EMPTY: {
      allowedStatuses: [422],
      message: 'This Git repository is empty and has no commits to analyze.',
    },
    REPO_BLOCKED: {
      allowedStatuses: [451],
      message: 'This repository is unavailable due to legal or policy restrictions.',
    },
    REPO_TOO_LARGE: {
      allowedStatuses: [422],
      message: 'This repository exceeds the maximum supported repository size.',
    },
    FILE_LIMIT_EXCEEDED: {
      allowedStatuses: [422],
      message:
        'This repository exceeds the maximum supported TypeScript and JavaScript file limit.',
    },
    GITHUB_RATE_LIMITED: {
      allowedStatuses: [503],
      message: 'GitHub API rate limit reached. Please wait before trying again.',
    },
    GITHUB_UPSTREAM_ERROR: {
      allowedStatuses: [502],
      message: 'Unable to retrieve repository metadata from GitHub right now. Please try again.',
    },
    RATE_LIMITED: {
      allowedStatuses: [429],
      message: 'Rate limit exceeded. Please wait for the cooldown period before retrying.',
    },
    QUEUE_UNAVAILABLE: {
      allowedStatuses: [503],
      message: 'The analysis queue is temporarily unavailable. Please try again shortly.',
    },
    DATABASE_ERROR: {
      allowedStatuses: [500, 503],
      message: 'The backend database is temporarily unavailable. Please try again shortly.',
    },
    INTERNAL_ERROR: {
      allowedStatuses: [500],
      message: 'The server encountered an unexpected error. Please try again later.',
    },
    JOB_NOT_FOUND: {
      allowedStatuses: [404],
      message: 'The requested analysis job could not be found.',
    },
    GRAPH_QUERY_BUSY: { allowedStatuses: [503], message: 'Graph queries are temporarily busy.' },
    AI_RISK_REPORT_BUSY: {
      allowedStatuses: [503],
      message: 'Risk report generation is temporarily busy.',
    },
    SERVICE_UNAVAILABLE: {
      allowedStatuses: [503],
      message: 'The service is temporarily unavailable.',
    },
    INVALID_CURSOR: {
      allowedStatuses: [400],
      graphOnly: true,
      message: 'The pagination cursor is invalid. Return to the first page.',
    },
    REPO_NOT_FOUND: {
      allowedStatuses: [404],
      graphOnly: true,
      message: 'The requested repository could not be found.',
    },
    NODE_NOT_FOUND: {
      allowedStatuses: [404],
      graphOnly: true,
      message: 'The requested node could not be found in the repository.',
    },
    GRAPH_NOT_READY: {
      allowedStatuses: [409],
      graphOnly: true,
      message: 'The repository graph is not ready yet.',
    },
    LEGACY_GRAPH_UNAVAILABLE: {
      allowedStatuses: [409],
      graphOnly: true,
      message: 'This repository graph is unavailable and requires re-ingestion.',
    },
    REPO_INGESTION_FAILED: {
      allowedStatuses: [409],
      graphOnly: true,
      message: 'Repository analysis failed.',
    },
    REPO_SUPERSEDED: {
      allowedStatuses: [409],
      graphOnly: true,
      message: 'This repository snapshot has been superseded.',
    },
    REPO_EXPIRED: {
      allowedStatuses: [410],
      graphOnly: true,
      message: 'This repository snapshot has expired and requires re-ingestion.',
    },
    INVALID_SCOPE_NODE: {
      allowedStatuses: [422],
      graphOnly: true,
      message: 'The selected node is not a valid scope for this graph level.',
    },
    GRAPH_SCOPE_REQUIRED: {
      allowedStatuses: [422],
      graphOnly: true,
      message: 'The graph is too large for this view. Narrow the scope.',
    },
    GRAPH_BUDGET_EXCEEDED: {
      allowedStatuses: [422],
      graphOnly: true,
      message: 'The graph query exceeded its processing budget. Narrow the scope.',
    },
    BLAST_RADIUS_BUDGET_EXCEEDED: {
      allowedStatuses: [422],
      graphOnly: true,
      message: 'The impact query exceeded its budget. Reduce the traversal depth.',
    },
    GRAPH_RESPONSE_TOO_LARGE: {
      allowedStatuses: [422],
      graphOnly: true,
      message: 'The graph response exceeds the server size limit. Narrow the scope.',
    },
    GRAPH_DATA_INTEGRITY_ERROR: {
      allowedStatuses: [500],
      graphOnly: true,
      message: 'The stored graph failed integrity validation.',
    },
    GRAPH_QUERY_TIMEOUT: {
      allowedStatuses: [504],
      graphOnly: true,
      message: 'The graph query timed out on the server.',
    },
    GRAPH_QUERY_CANCELED: {
      allowedStatuses: [503],
      graphOnly: true,
      message: 'The graph query was cancelled on the server.',
    },
    AI_QUOTA_EXHAUSTED: {
      allowedStatuses: [429],
      riskOnly: true,
      message: 'The daily AI attempt quota has been reached.',
    },
    AI_PROVIDER_QUOTA_EXHAUSTED: {
      allowedStatuses: [429],
      riskOnly: true,
      message: 'The AI provider quota has been reached.',
    },
    AI_QUOTA_UNAVAILABLE: {
      allowedStatuses: [503],
      riskOnly: true,
      message: 'AI quota verification is temporarily unavailable.',
    },
    AI_PROVIDER_UNCONFIGURED: {
      allowedStatuses: [503],
      riskOnly: true,
      message: 'AI risk-report generation is not configured.',
    },
    AI_PROVIDER_UNAVAILABLE: {
      allowedStatuses: [503],
      riskOnly: true,
      message: 'The AI provider is temporarily unavailable.',
    },
    AI_PROVIDER_TIMEOUT: {
      allowedStatuses: [504],
      riskOnly: true,
      message: 'The AI provider did not respond within its deadline.',
    },
    AI_RISK_REPORT_TIMEOUT: {
      allowedStatuses: [504],
      riskOnly: true,
      message: 'The risk-report generation deadline was exceeded.',
    },
    SEARCH_SNAPSHOT_STALE: {
      allowedStatuses: [409],
      searchOnly: true,
      message: 'The analyzed snapshot changed. Refresh the graph.',
    },
    SEARCH_BUDGET_EXCEEDED: {
      allowedStatuses: [422],
      searchOnly: true,
      message: 'This repository exceeds the search or indexing budget.',
    },
    SEARCH_BUSY: {
      allowedStatuses: [503],
      searchOnly: true,
      message: 'Repository search is busy.',
    },
    SEARCH_UNAVAILABLE: {
      allowedStatuses: [503],
      searchOnly: true,
      message: 'Repository search is unavailable.',
    },
    EMBEDDING_BUSY: {
      allowedStatuses: [503],
      searchOnly: true,
      message: 'Indexing is already active. Check status before continuing.',
    },
    EMBEDDING_DISABLED: {
      allowedStatuses: [503],
      searchOnly: true,
      message: 'Semantic indexing is disabled or unconfigured.',
    },
    EMBEDDING_UNAVAILABLE: {
      allowedStatuses: [503],
      searchOnly: true,
      message: 'The embedding operation is unavailable.',
    },
    EMBEDDING_LEGACY_GRAPH: {
      allowedStatuses: [409],
      searchOnly: true,
      message: 'This graph has no verified snippet provenance.',
    },
    NOT_FOUND: {
      allowedStatuses: [404],
      message: 'The requested API resource could not be found.',
    },
  });

const VALIDATION_MESSAGES: Readonly<Record<ValidationErrorCode, string>> = Object.freeze({
  INVALID_GITHUB_URL: 'Enter a valid public GitHub repository URL (https://github.com/owner/repo).',
  INVALID_JOB_ID: 'The analysis job identifier must be a valid UUID.',
  INVALID_EXPECTED_REPO_ID: 'The expected repository identifier must be a valid UUID.',
  INVALID_GRAPH_REQUEST: 'The graph query parameters are invalid.',
  INVALID_RISK_REPORT_REQUEST: 'The risk-report request parameters are invalid.',
  INVALID_SEARCH_REQUEST: 'The repository search request is invalid.',
});

const PROTOCOL_MESSAGES: Readonly<Record<ProtocolErrorCode, string>> = Object.freeze({
  UNEXPECTED_HTTP_STATUS: 'The server returned an unexpected response status.',
  INVALID_CONTENT_TYPE: 'The server returned a non-JSON response.',
  RESPONSE_TOO_LARGE: 'The server response exceeded the client size limit.',
  INVALID_UTF8: 'The server response contained invalid UTF-8 data.',
  INVALID_JSON: 'The server returned unreadable JSON data.',
  INVALID_RESPONSE_SCHEMA: 'The server response did not match the expected contract.',
  CONTRADICTORY_RESPONSE_STATE: 'The server returned an inconsistent repository lifecycle state.',
  RESPONSE_IDENTITY_MISMATCH: 'The server response identity did not match the requested resource.',
  INCONSISTENT_GRAPH_RESPONSE: 'The graph response contains inconsistent data.',
  INCONSISTENT_RISK_REPORT_RESPONSE: 'The risk report contains inconsistent evidence references.',
});

const STRUCTURED_JSON_MEDIA_TYPE_RE = /^application\/[a-z0-9][a-z0-9.+-]*\+json$/;
const UNSIGNED_INT_HEADER_RE = /^\d+$/;

function isJsonMediaType(contentType: string | null): boolean {
  if (contentType === null) {
    return false;
  }
  const essence = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return essence === 'application/json' || STRUCTURED_JSON_MEDIA_TYPE_RE.test(essence);
}

function isKnownHttpErrorCode(code: string): code is KnownHttpErrorCode {
  return Object.prototype.hasOwnProperty.call(KNOWN_HTTP_ERROR_SPECS, code);
}

function readPositiveSafeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}

function readNonNegativeSafeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function extractSafeHttpErrorDetails(
  code: KnownHttpErrorCode,
  rawDetails: Record<string, unknown> | undefined,
): SafeHttpErrorDetails | undefined {
  if (rawDetails === undefined) {
    return undefined;
  }

  if (code === 'REPO_TOO_LARGE') {
    const sizeKb = readNonNegativeSafeInt(rawDetails.sizeKb);
    const maxRepoSizeMb = readPositiveSafeInt(rawDetails.maxRepoSizeMb);
    if (sizeKb === undefined && maxRepoSizeMb === undefined) {
      return undefined;
    }
    return Object.freeze({
      ...(sizeKb !== undefined ? { sizeKb } : {}),
      ...(maxRepoSizeMb !== undefined ? { maxRepoSizeMb } : {}),
    });
  }

  if (code === 'FILE_LIMIT_EXCEEDED') {
    const truncated = typeof rawDetails.truncated === 'boolean' ? rawDetails.truncated : undefined;
    const supportedFileCount = readNonNegativeSafeInt(rawDetails.supportedFileCount);
    const maxSupportedFiles = readPositiveSafeInt(rawDetails.maxSupportedFiles);
    if (
      truncated === undefined &&
      supportedFileCount === undefined &&
      maxSupportedFiles === undefined
    ) {
      return undefined;
    }
    return Object.freeze({
      ...(truncated !== undefined ? { truncated } : {}),
      ...(supportedFileCount !== undefined ? { supportedFileCount } : {}),
      ...(maxSupportedFiles !== undefined ? { maxSupportedFiles } : {}),
    });
  }

  if (code === 'GRAPH_NOT_READY') {
    const status = repositoryStatusSchema.safeParse(rawDetails.status);
    if (status.success && status.data !== 'ready' && isActiveRepositoryStatus(status.data)) {
      return Object.freeze({ status: status.data });
    }
    return undefined;
  }

  if (
    code === 'GRAPH_SCOPE_REQUIRED' ||
    code === 'GRAPH_BUDGET_EXCEEDED' ||
    code === 'GRAPH_RESPONSE_TOO_LARGE'
  ) {
    const level = graphZoomLevelSchema.safeParse(rawDetails.suggestedLevel);
    const bytes = readPositiveSafeInt(rawDetails.maxResponseBytes);
    const maxResponseBytes = bytes !== undefined && bytes <= 16 * 1024 * 1024 ? bytes : undefined;
    if (!level.success && maxResponseBytes === undefined) return undefined;
    return Object.freeze({
      ...(level.success ? { suggestedLevel: level.data } : {}),
      ...(maxResponseBytes !== undefined ? { maxResponseBytes } : {}),
    });
  }

  if (code === 'RATE_LIMITED') {
    const retryAfterSec = readPositiveSafeInt(rawDetails.retryAfterSec);
    if (retryAfterSec === undefined) {
      return undefined;
    }
    return Object.freeze({ retryAfterSec });
  }

  return undefined;
}

function genericHttpStatusMessage(status: number): string {
  if (status === 429) {
    return 'Rate limit exceeded. Please wait before retrying.';
  }
  if (status >= 500) {
    return 'The server returned an error while processing the request. Please try again shortly.';
  }
  if (status >= 400) {
    return 'The request could not be completed by the server.';
  }
  return 'The server returned an unexpected HTTP status.';
}

type BoundedBodyResult =
  | { readonly ok: true; readonly text: string }
  | {
      readonly ok: false;
      readonly reason: 'oversized' | 'invalid_utf8' | 'aborted' | 'read_error';
    };

function parseContentLengthBytes(headerValue: string | null): number | null {
  if (headerValue === null) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (!UNSIGNED_INT_HEADER_RE.test(trimmed)) {
    return null;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) ? parsed : Number.MAX_SAFE_INTEGER;
}

function cancelStreamSafely(stream: ReadableStream<Uint8Array> | null): void {
  if (stream !== null && !stream.locked) {
    void stream.cancel().catch(() => undefined);
  }
}

function cancelReaderSafely(
  state: OperationState,
  reader: ReadableStreamDefaultReader<Uint8Array>,
): void {
  if (state.cancelledReader === reader) return;
  state.cancelledReader = reader;
  void reader.cancel().catch(() => undefined);
}

interface OperationState {
  abortCause: 'caller' | 'timeout' | null;
  settled: boolean;
  dispatched: boolean;
  activeReader: ReadableStreamDefaultReader<Uint8Array> | null;
  cancelledReader: ReadableStreamDefaultReader<Uint8Array> | null;
}

// Callback and stream continuations can mutate operation state across awaits.
function operationHasSettled(state: OperationState): boolean {
  return state.settled;
}

function readAbortCause(state: OperationState): OperationState['abortCause'] {
  return state.abortCause;
}

function operationIsInactive(state: OperationState): boolean {
  return state.settled || state.abortCause !== null;
}

async function readBoundedResponseBody(
  response: Response,
  maxBytes: number,
  state: OperationState,
): Promise<BoundedBodyResult> {
  const declaredLength = parseContentLengthBytes(response.headers.get('content-length'));
  if (declaredLength !== null && declaredLength > maxBytes) {
    cancelStreamSafely(response.body);
    return { ok: false, reason: 'oversized' };
  }

  const stream = response.body;
  if (stream === null) {
    return { ok: true, text: '' };
  }

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = stream.getReader();
  } catch {
    return { ok: false, reason: 'read_error' };
  }

  state.activeReader = reader;
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    for (;;) {
      if (operationIsInactive(state)) {
        cancelReaderSafely(state, reader);
        return { ok: false, reason: 'aborted' };
      }

      const chunkResult = await reader.read();
      if (operationIsInactive(state)) {
        cancelReaderSafely(state, reader);
        return { ok: false, reason: 'aborted' };
      }

      if (chunkResult.done) {
        break;
      }

      const chunk = chunkResult.value;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        cancelReaderSafely(state, reader);
        return { ok: false, reason: 'oversized' };
      }
      if (chunk.byteLength > 0) chunks.push(chunk);
    }
  } catch {
    if (operationIsInactive(state)) {
      return { ok: false, reason: 'aborted' };
    }
    cancelReaderSafely(state, reader);
    return { ok: false, reason: 'read_error' };
  } finally {
    if (state.activeReader === reader) {
      state.activeReader = null;
    }
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    return { ok: true, text: decoder.decode(combined) };
  } catch {
    return { ok: false, reason: 'invalid_utf8' };
  }
}

function createValidationError(code: ValidationErrorCode): ApiClientError {
  return new ApiClientError({ kind: 'validation', code }, VALIDATION_MESSAGES[code]);
}

function createProtocolError(code: ProtocolErrorCode, status?: number): ApiClientError {
  return new ApiClientError(
    {
      kind: 'protocol',
      code,
      ...(status !== undefined ? { status } : {}),
    },
    PROTOCOL_MESSAGES[code],
  );
}

function createCancelledError(outcomeUncertain: boolean): ApiClientError {
  return new ApiClientError(
    {
      kind: 'cancelled',
      code: 'REQUEST_CANCELLED',
      outcomeUncertain,
    },
    outcomeUncertain
      ? 'The request was cancelled after dispatch. Its server outcome is uncertain.'
      : 'The request was cancelled.',
  );
}

function createTimeoutError(timeoutMs: number, outcomeUncertain: boolean): ApiClientError {
  return new ApiClientError(
    {
      kind: 'timeout',
      code: 'REQUEST_TIMEOUT',
      timeoutMs,
      outcomeUncertain,
    },
    outcomeUncertain
      ? 'The request timed out after dispatch. Its server outcome is uncertain.'
      : 'The request timed out before the server responded.',
  );
}

function createNetworkError(outcomeUncertain: boolean): ApiClientError {
  return new ApiClientError(
    {
      kind: 'network',
      code: 'NETWORK_ERROR',
      outcomeUncertain,
    },
    outcomeUncertain
      ? 'A network error occurred after request dispatch. Its server outcome is uncertain.'
      : 'Unable to reach the Archon API. Check your connection and try again.',
  );
}

function createCooldownError(scope: CooldownScope, cooldown: CooldownSnapshot): ApiClientError {
  const message = cooldown.blockedIndefinitely
    ? 'Requests are paused due to an extended server rate-limit cooldown.'
    : cooldown.exceedsAutomaticHorizon
      ? 'An extended server cooldown is active. Requests remain paused until the full server wait expires.'
      : `Rate-limit cooldown is active. Wait ${cooldown.displayRemainingSec}s before retrying.`;

  return new ApiClientError(
    {
      kind: 'cooldown',
      code: 'LOCAL_COOLDOWN_ACTIVE',
      scope,
      cooldown,
    },
    message,
  );
}

function validateCanonicalUuidParam(raw: string): string | null {
  const schemaCheck = getJobParamsSchema.safeParse({ jobId: raw });
  if (!schemaCheck.success) {
    return null;
  }
  return normalizeCanonicalUuid(schemaCheck.data.jobId);
}

export function createApiClient(options: CreateApiClientOptions = {}): ApiClient {
  const env =
    options.apiBaseUrl !== undefined ? parsePublicEnv(options.apiBaseUrl) : getPublicEnv();
  const origin = env.apiBaseUrl;
  const fetchFn: typeof globalThis.fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const wallNow = options.nowMs ?? (() => Date.now());
  const cooldownStore = createCooldownStore({
    origin,
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    ...(options.elapsedNowMs !== undefined ? { elapsedNowMs: options.elapsedNowMs } : {}),
  });

  async function executeRequest<T>(config: {
    readonly method: 'GET' | 'POST';
    readonly path: string;
    readonly scope: CooldownScope;
    readonly timeoutMs: number;
    readonly successMaxBytes?: number;
    readonly bodyJson?: string;
    readonly signal?: AbortSignal;
    readonly parseSuccess: (status: number, parsedJson: unknown) => T;
  }): Promise<T> {
    const isMutation = config.method === 'POST';
    const callerIsAborted = (): boolean => config.signal?.aborted === true;

    if (callerIsAborted()) {
      throw createCancelledError(false);
    }

    const activeCooldown = cooldownStore.getStatus(config.scope);
    if (activeCooldown.active) {
      throw createCooldownError(config.scope, activeCooldown);
    }

    const controller = new AbortController();
    const state: OperationState = {
      abortCause: null,
      settled: false,
      dispatched: false,
      activeReader: null,
      cancelledReader: null,
    };

    let rejectAbortRace: ((error: ApiClientError) => void) | undefined;
    const abortRacePromise = new Promise<never>((_resolve, reject) => {
      rejectAbortRace = reject;
    });
    // Prevent unhandled rejections if abortRacePromise rejects after work settles
    void abortRacePromise.catch(() => undefined);

    let pendingRateLimitFallback: RetryGuidance | null = null;
    const triggerAbort = (cause: 'caller' | 'timeout'): void => {
      if (operationIsInactive(state)) return;
      if (pendingRateLimitFallback !== null) {
        cooldownStore.record(config.scope, pendingRateLimitFallback);
        pendingRateLimitFallback = null;
      }
      state.abortCause = cause;
      if (!controller.signal.aborted) {
        controller.abort();
      }
      if (state.activeReader !== null) {
        cancelReaderSafely(state, state.activeReader);
      }
      if (!operationHasSettled(state) && rejectAbortRace !== undefined) {
        const uncertain = state.dispatched && isMutation;
        rejectAbortRace(
          readAbortCause(state) === 'caller'
            ? createCancelledError(uncertain)
            : createTimeoutError(config.timeoutMs, uncertain),
        );
      }
    };

    const onCallerAbort = (): void => {
      triggerAbort('caller');
    };

    if (config.signal !== undefined) {
      config.signal.addEventListener('abort', onCallerAbort, { once: true });
    }

    const timeoutId = setTimeout(() => {
      triggerAbort('timeout');
    }, config.timeoutMs);

    const runWork = async (): Promise<T> => {
      const headers: Record<string, string> = {
        Accept: 'application/json',
        ...(config.bodyJson !== undefined ? { 'Content-Type': 'application/json' } : {}),
      };

      const requestInit: RequestInit = {
        method: config.method,
        headers,
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        signal: controller.signal,
        ...(config.bodyJson !== undefined ? { body: config.bodyJson } : {}),
      };

      let response: Response;
      try {
        state.dispatched = true;
        response = await fetchFn(`${origin}${config.path}`, requestInit);
      } catch {
        if (readAbortCause(state) === 'caller') {
          throw createCancelledError(isMutation);
        }
        if (readAbortCause(state) === 'timeout') {
          throw createTimeoutError(config.timeoutMs, isMutation);
        }
        throw createNetworkError(isMutation);
      }

      if (operationIsInactive(state)) {
        cancelStreamSafely(response.body);
        throw readAbortCause(state) === 'caller'
          ? createCancelledError(isMutation)
          : createTimeoutError(config.timeoutMs, isMutation);
      }

      const status = response.status;
      const contentType = response.headers.get('content-type');
      const isSuccessRange = status >= 200 && status < 300;

      if (isSuccessRange) {
        if (!isJsonMediaType(contentType)) {
          cancelStreamSafely(response.body);
          throw createProtocolError('INVALID_CONTENT_TYPE', status);
        }

        const bodyResult = await readBoundedResponseBody(
          response,
          config.successMaxBytes ?? MAX_API_RESPONSE_BYTES,
          state,
        );
        if (!bodyResult.ok) {
          if (readAbortCause(state) === 'caller') {
            throw createCancelledError(isMutation);
          }
          if (readAbortCause(state) === 'timeout') {
            throw createTimeoutError(config.timeoutMs, isMutation);
          }
          if (bodyResult.reason === 'oversized') {
            throw createProtocolError('RESPONSE_TOO_LARGE', status);
          }
          if (bodyResult.reason === 'invalid_utf8') {
            throw createProtocolError('INVALID_UTF8', status);
          }
          throw createNetworkError(isMutation);
        }

        if (bodyResult.text.length === 0) {
          throw createProtocolError('INVALID_JSON', status);
        }

        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(bodyResult.text);
        } catch {
          throw createProtocolError('INVALID_JSON', status);
        }

        if (operationIsInactive(state)) {
          throw readAbortCause(state) === 'caller'
            ? createCancelledError(isMutation)
            : createTimeoutError(config.timeoutMs, isMutation);
        }

        return config.parseSuccess(status, parsedJson);
      }

      // Non-2xx response path (including 3xx, 4xx, 5xx): preserve status & Retry-After
      const receiptNowMs = cooldownStore.nowMs();
      const retryAfterHeader = response.headers.get('retry-after');
      const receiptWallMs = wallNow();
      if (status === 429 || status === 503) {
        const headerGuidance = parseRetryAfterHeader(retryAfterHeader, receiptNowMs, receiptWallMs);
        if (headerGuidance !== null) {
          cooldownStore.record(config.scope, headerGuidance);
        } else if (status === 429) {
          pendingRateLimitFallback = resolveRetryGuidance({
            status,
            headerValue: null,
            nowMs: receiptNowMs,
          });
        }
      }

      let parsedEnvelopeCode: string | undefined;
      let parsedEnvelopeDetails: Record<string, unknown> | undefined;

      if (isJsonMediaType(contentType)) {
        const bodyResult = await readBoundedResponseBody(response, MAX_API_RESPONSE_BYTES, state);
        if (operationIsInactive(state)) {
          throw readAbortCause(state) === 'caller'
            ? createCancelledError(isMutation)
            : createTimeoutError(config.timeoutMs, isMutation);
        }
        if (bodyResult.ok && bodyResult.text.length > 0) {
          try {
            const rawJson: unknown = JSON.parse(bodyResult.text);
            const envCheck = apiErrorEnvelopeSchema.safeParse(rawJson);
            if (envCheck.success) {
              parsedEnvelopeCode = envCheck.data.error.code;
              parsedEnvelopeDetails = envCheck.data.error.details;
            }
          } catch {
            // Malformed JSON error body is ignored; HTTP status and Retry-After are preserved
          }
        }
      } else {
        cancelStreamSafely(response.body);
      }

      if (operationIsInactive(state)) {
        throw readAbortCause(state) === 'caller'
          ? createCancelledError(isMutation)
          : createTimeoutError(config.timeoutMs, isMutation);
      }

      let normalizedCode: KnownHttpErrorCode | 'HTTP_ERROR' = 'HTTP_ERROR';
      let userMessage = genericHttpStatusMessage(status);
      let safeDetails: SafeHttpErrorDetails | undefined;

      if (parsedEnvelopeCode !== undefined && isKnownHttpErrorCode(parsedEnvelopeCode)) {
        const spec = KNOWN_HTTP_ERROR_SPECS[parsedEnvelopeCode];
        if (
          spec.allowedStatuses.includes(status) &&
          (spec.graphOnly !== true ||
            config.scope === 'graph-read' ||
            config.scope === 'risk-report' ||
            config.scope === 'search') &&
          (spec.riskOnly !== true || config.scope === 'risk-report') &&
          (spec.searchOnly !== true || config.scope === 'search')
        ) {
          normalizedCode = parsedEnvelopeCode;
          userMessage = spec.message;
          safeDetails = extractSafeHttpErrorDetails(parsedEnvelopeCode, parsedEnvelopeDetails);
        }
      }

      const retryGuidance = resolveRetryGuidance({
        status,
        code: normalizedCode,
        headerValue: retryAfterHeader,
        detailsRetryAfterSec: parsedEnvelopeDetails?.retryAfterSec,
        nowMs: receiptNowMs,
        wallNowMs: receiptWallMs,
      });

      pendingRateLimitFallback = null;
      let recordedScope: CooldownScope | undefined;
      if (retryGuidance !== null && !operationIsInactive(state)) {
        cooldownStore.record(config.scope, retryGuidance);
        recordedScope = config.scope;
      }

      throw new ApiClientError(
        {
          kind: 'http',
          code: normalizedCode,
          status,
          ...(safeDetails !== undefined ? { details: safeDetails } : {}),
          retryGuidance,
          ...(isMutation && (status >= 500 || status < 400)
            ? { outcomeUncertain: true as const }
            : {}),
          ...(recordedScope !== undefined ? { cooldownScope: recordedScope } : {}),
        },
        userMessage,
      );
    };

    if (callerIsAborted()) triggerAbort('caller');
    const workPromise = readAbortCause(state) === null ? runWork() : abortRacePromise;
    // Ensure a late rejection from a non-cooperative mock after abort race settlement is handled
    void workPromise.catch(() => undefined);

    try {
      return await Promise.race([workPromise, abortRacePromise]);
    } catch (error: unknown) {
      if (
        isMutation &&
        state.dispatched &&
        error instanceof ApiClientError &&
        error.detail.kind === 'protocol'
      ) {
        throw new ApiClientError(
          { ...error.detail, outcomeUncertain: true },
          `${error.message} The server outcome is uncertain.`,
        );
      }
      throw error;
    } finally {
      state.settled = true;
      clearTimeout(timeoutId);
      if (config.signal !== undefined) {
        config.signal.removeEventListener('abort', onCallerAbort);
      }
      if (state.activeReader !== null) {
        cancelReaderSafely(state, state.activeReader);
      }
    }
  }

  function executeGraphRequest<T>(build: () => GraphRequest<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted === true) return Promise.reject(createCancelledError(false));
    let descriptor: GraphRequest<T>;
    try {
      descriptor = build();
    } catch {
      return Promise.reject(createValidationError('INVALID_GRAPH_REQUEST'));
    }
    return executeRequest({
      method: 'GET',
      path: descriptor.path,
      scope: 'graph-read',
      timeoutMs: GET_REQUEST_TIMEOUT_MS,
      successMaxBytes: MAX_GRAPH_RESPONSE_BYTES,
      signal,
      parseSuccess: (status, body) => {
        if (status !== 200) throw createProtocolError('UNEXPECTED_HTTP_STATUS', status);
        try {
          return descriptor.parse(body);
        } catch (error: unknown) {
          if (error instanceof GraphContractError) {
            if (
              error.code === 'RESPONSE_IDENTITY_MISMATCH' ||
              error.code === 'INCONSISTENT_GRAPH_RESPONSE'
            ) {
              throw createProtocolError(error.code, status);
            }
          }
          throw createProtocolError('INVALID_RESPONSE_SCHEMA', status);
        }
      },
    });
  }

  let searchPending = false;
  async function runSearchOperation<T>(operation: () => Promise<T>): Promise<T> {
    if (searchPending)
      throw new ApiClientError(
        { kind: 'validation', code: 'INVALID_SEARCH_REQUEST' },
        'A search or indexing request is already pending in this session.',
      );
    searchPending = true;
    try {
      return await operation();
    } finally {
      searchPending = false;
    }
  }
  function verifiedSearchIdentity(repoId: string, snapshot: SearchSnapshot) {
    const id = normalizeCanonicalUuid(repoId);
    const parsed = searchSnapshotSchema.safeParse(snapshot);
    if (id === null || !parsed.success) throw createValidationError('INVALID_SEARCH_REQUEST');
    return { id, snapshot: parsed.data };
  }
  function matchSearchIdentity(
    value: SearchSnapshot & { repoId: string },
    id: string,
    snapshot: SearchSnapshot,
  ): void {
    if (
      value.repoId !== id ||
      value.commitSha !== snapshot.commitSha ||
      value.graphPersistedAt !== snapshot.graphPersistedAt
    )
      throw createProtocolError('RESPONSE_IDENTITY_MISMATCH', 200);
  }
  async function embeddingStatusOperation(
    repoId: string,
    snapshot: SearchSnapshot,
    index: boolean,
    signal?: AbortSignal,
  ): Promise<EmbeddingStatusResponse> {
    const identity = verifiedSearchIdentity(repoId, snapshot);
    return runSearchOperation(() =>
      executeRequest({
        method: index ? 'POST' : 'GET',
        path: `/api/v1/repos/${identity.id}/${index ? 'embeddings' : 'embedding-status'}`,
        scope: 'search',
        timeoutMs: index ? 75_000 : GET_REQUEST_TIMEOUT_MS,
        ...(index ? { bodyJson: JSON.stringify(identity.snapshot) } : {}),
        signal,
        parseSuccess(status, raw) {
          if (status !== 200) throw createProtocolError('UNEXPECTED_HTTP_STATUS', status);
          const parsed = embeddingStatusResponseSchema.safeParse(raw);
          if (!parsed.success) throw createProtocolError('INVALID_RESPONSE_SCHEMA', status);
          matchSearchIdentity(parsed.data, identity.id, identity.snapshot);
          return parsed.data;
        },
      }),
    );
  }
  return {
    origin,
    getEmbeddingStatus(repoId, snapshot, signal) {
      return embeddingStatusOperation(repoId, snapshot, false, signal);
    },
    indexRepository(repoId, snapshot, signal) {
      return embeddingStatusOperation(repoId, snapshot, true, signal);
    },
    async searchRepository(repoId, request, signal) {
      const parsed = searchRequestSchema.safeParse(request);
      if (!parsed.success) throw createValidationError('INVALID_SEARCH_REQUEST');
      const identity = verifiedSearchIdentity(repoId, {
        commitSha: parsed.data.commitSha,
        graphPersistedAt: parsed.data.graphPersistedAt,
      });
      return runSearchOperation(() =>
        executeRequest({
          method: 'POST',
          path: `/api/v1/repos/${identity.id}/search`,
          scope: 'search',
          timeoutMs: POST_REQUEST_TIMEOUT_MS,
          successMaxBytes: 512 * 1024,
          bodyJson: JSON.stringify(parsed.data),
          signal,
          parseSuccess(status, raw) {
            if (status !== 200) throw createProtocolError('UNEXPECTED_HTTP_STATUS', status);
            const result = searchResponseSchema.safeParse(raw);
            if (!result.success) throw createProtocolError('INVALID_RESPONSE_SCHEMA', status);
            matchSearchIdentity(result.data, identity.id, identity.snapshot);
            if (
              result.data.requestedMode !== parsed.data.mode ||
              result.data.results.length > parsed.data.limit
            )
              throw createProtocolError('RESPONSE_IDENTITY_MISMATCH', status);
            return result.data;
          },
        }),
      );
    },

    submitRepository(
      githubUrl: string,
      submitOptions?: SubmitRepositoryOptions,
    ): Promise<CreateRepoResponse> {
      if (submitOptions?.signal?.aborted === true) {
        return Promise.reject(createCancelledError(false));
      }

      const parsedUrl = safeParseGitHubRepoUrl(githubUrl);
      if (!parsedUrl.ok) {
        return Promise.reject(createValidationError('INVALID_GITHUB_URL'));
      }

      const bodyCheck = createRepoBodySchema.safeParse({
        githubUrl: parsedUrl.value.canonicalUrl,
      });
      if (!bodyCheck.success) {
        return Promise.reject(createValidationError('INVALID_GITHUB_URL'));
      }

      return executeRequest({
        method: 'POST',
        path: '/api/v1/repos',
        scope: 'ingestion',
        timeoutMs: POST_REQUEST_TIMEOUT_MS,
        bodyJson: JSON.stringify(bodyCheck.data),
        signal: submitOptions?.signal,
        parseSuccess: (status, parsedJson) => {
          if (status !== 200 && status !== 202) {
            throw createProtocolError('UNEXPECTED_HTTP_STATUS', status);
          }

          const parsed = createRepoResponseSchema.safeParse(parsedJson);
          if (!parsed.success) {
            throw createProtocolError('INVALID_RESPONSE_SCHEMA', status);
          }

          const canonicalRepoId = normalizeCanonicalUuid(parsed.data.repoId);
          const canonicalJobId = normalizeCanonicalUuid(parsed.data.jobId);
          if (canonicalRepoId === null || canonicalJobId === null) {
            throw createProtocolError('INVALID_RESPONSE_SCHEMA', status);
          }

          if (!isActiveRepositoryStatus(parsed.data.status)) {
            throw createProtocolError('CONTRADICTORY_RESPONSE_STATE', status);
          }

          if (status === 200) {
            if (parsed.data.status !== 'ready' || !parsed.data.reused) {
              throw createProtocolError('CONTRADICTORY_RESPONSE_STATE', status);
            }
          } else if (parsed.data.status === 'ready' && parsed.data.reused) {
            throw createProtocolError('CONTRADICTORY_RESPONSE_STATE', status);
          }

          return {
            repoId: canonicalRepoId,
            jobId: canonicalJobId,
            status: parsed.data.status,
            reused: parsed.data.reused,
          };
        },
      });
    },

    getJob(jobId: string, jobOptions?: GetJobOptions): Promise<GetJobResponse> {
      if (jobOptions?.signal?.aborted === true) {
        return Promise.reject(createCancelledError(false));
      }

      const canonicalJobId = validateCanonicalUuidParam(jobId);
      if (canonicalJobId === null) {
        return Promise.reject(createValidationError('INVALID_JOB_ID'));
      }

      let canonicalExpectedRepoId: string | undefined;
      if (jobOptions?.expectedRepoId !== undefined) {
        const normalizedRepo = validateCanonicalUuidParam(jobOptions.expectedRepoId);
        if (normalizedRepo === null) {
          return Promise.reject(createValidationError('INVALID_EXPECTED_REPO_ID'));
        }
        canonicalExpectedRepoId = normalizedRepo;
      }

      return executeRequest({
        method: 'GET',
        path: `/api/v1/jobs/${canonicalJobId}`,
        scope: 'job-read',
        timeoutMs: GET_REQUEST_TIMEOUT_MS,
        signal: jobOptions?.signal,
        parseSuccess: (status, parsedJson) => {
          if (status !== 200) {
            throw createProtocolError('UNEXPECTED_HTTP_STATUS', status);
          }

          const parsed = getJobResponseSchema.safeParse(parsedJson);
          if (!parsed.success) {
            throw createProtocolError('INVALID_RESPONSE_SCHEMA', status);
          }

          const responseJobId = normalizeCanonicalUuid(parsed.data.jobId);
          const responseRepoId = normalizeCanonicalUuid(parsed.data.repoId);
          if (responseJobId === null || responseRepoId === null) {
            throw createProtocolError('INVALID_RESPONSE_SCHEMA', status);
          }

          if (responseJobId !== canonicalJobId) {
            throw createProtocolError('RESPONSE_IDENTITY_MISMATCH', status);
          }

          if (canonicalExpectedRepoId !== undefined && responseRepoId !== canonicalExpectedRepoId) {
            throw createProtocolError('RESPONSE_IDENTITY_MISMATCH', status);
          }

          return {
            jobId: responseJobId,
            repoId: responseRepoId,
            status: parsed.data.status,
            progressPct: parsed.data.progressPct,
            stats: parsed.data.stats,
            ...(parsed.data.error !== undefined ? { error: parsed.data.error } : {}),
          };
        },
      });
    },

    getRepositoryGraph(
      repoId: string,
      options?: GraphReadOptions<GraphViewOptions>,
    ): Promise<RepositoryGraphViewResponse> {
      return executeGraphRequest(() => graphViewRequest(repoId, options), options?.signal);
    },

    getNodeDetail(
      repoId: string,
      nodeId: string,
      options?: GraphReadOptions<NodeDetailOptions>,
    ): Promise<NodeDetailResponse> {
      return executeGraphRequest(() => nodeDetailRequest(repoId, nodeId, options), options?.signal);
    },

    getNodeEdges(
      repoId: string,
      nodeId: string,
      options?: GraphReadOptions<NodeEdgesOptions>,
    ): Promise<NodeEdgesResponse> {
      return executeGraphRequest(() => nodeEdgesRequest(repoId, nodeId, options), options?.signal);
    },

    getBlastRadius(
      repoId: string,
      nodeId: string,
      options?: GraphReadOptions<BlastRadiusOptions>,
    ): Promise<BlastRadiusResponse> {
      return executeGraphRequest(
        () => blastRadiusRequest(repoId, nodeId, options),
        options?.signal,
      );
    },

    getRepositoryHubs(
      repoId: string,
      options?: GraphReadOptions<HubsOptions>,
    ): Promise<RepositoryHubsResponse> {
      return executeGraphRequest(() => hubsRequest(repoId, options), options?.signal);
    },

    generateRiskReport(
      repoId: string,
      nodeId: string,
      body?: RiskReportOptions,
      riskOptions?: GenerateRiskReportOptions,
    ): Promise<RiskReportResponse> {
      if (riskOptions?.signal?.aborted === true) {
        return Promise.reject(createCancelledError(false));
      }
      let descriptor: ReturnType<typeof riskReportRequest>;
      try {
        descriptor = riskReportRequest(repoId, nodeId, body, riskOptions?.expectedSnapshot);
      } catch {
        return Promise.reject(createValidationError('INVALID_RISK_REPORT_REQUEST'));
      }
      return executeRequest({
        method: 'POST',
        path: descriptor.path,
        scope: 'risk-report',
        timeoutMs: POST_REQUEST_TIMEOUT_MS,
        successMaxBytes: MAX_RISK_REPORT_RESPONSE_BYTES,
        bodyJson: descriptor.bodyJson,
        signal: riskOptions?.signal,
        parseSuccess: (status, parsedJson) => {
          if (status !== 200) throw createProtocolError('UNEXPECTED_HTTP_STATUS', status);
          try {
            return descriptor.parse(parsedJson);
          } catch (error: unknown) {
            if (
              error instanceof RiskReportContractError &&
              (error.code === 'RESPONSE_IDENTITY_MISMATCH' ||
                error.code === 'INCONSISTENT_RISK_REPORT_RESPONSE')
            ) {
              throw createProtocolError(error.code, status);
            }
            throw createProtocolError('INVALID_RESPONSE_SCHEMA', status);
          }
        },
      });
    },

    getCooldownStatus(scope: CooldownScope): CooldownSnapshot {
      return cooldownStore.getStatus(scope);
    },

    getAllCooldownStatuses(): Readonly<Record<CooldownScope, CooldownSnapshot>> {
      return cooldownStore.getAllStatuses();
    },
  };
}
