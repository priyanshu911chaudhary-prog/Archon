import { isDeepStrictEqual } from 'node:util';
import {
  DbError,
  GraphQueryError,
  REPOSITORY_STATUSES,
  classifyDbError,
  isPgStatementTimeout,
  type GraphQueryErrorCode,
  type RiskReportEvidenceRepository,
} from '@archon/db';
import {
  GRAPH_ZOOM_LEVELS,
  MAX_HUB_THRESHOLD,
  MIN_HUB_THRESHOLD,
  geminiModelIdentifierSchema,
  riskReportRequestBodySchema,
  riskReportRequestParamsSchema,
  type Logger,
  type RiskReportInternalEvidenceBundle,
  type RiskReportLlmOutput,
  type RiskReportResponse,
} from '@archon/shared';
import {
  EvidencePreparationIntegrityError,
  prepareRiskReportEvidence,
  type PreparedRiskReportEvidence,
} from '../ai/evidence-preparation.js';
import { EvidenceProvenanceIntegrityError } from '../ai/evidence-provenance.js';
import {
  RiskReportProviderError,
  type RiskReportProvider,
  type RiskReportProviderErrorCode,
} from '../ai/gemini-provider.js';
import {
  RiskReportAdmissionError,
  type RiskReportAdmissionController,
  type RiskReportAdmissionErrorCode,
  type RiskReportAdmissionLease,
} from '../ai/risk-report-admission.js';
import {
  RiskReportCacheCancelledError,
  computeRiskReportCacheFingerprint,
  type RiskReportCacheStore,
} from '../ai/risk-report-cache.js';
import {
  RISK_REPORT_INFERENCE_TIMEOUT_MS,
  RiskReportInferenceIntegrityError,
  runRiskReportInference,
  type RiskReportProviderAttemptContext,
} from '../ai/risk-report-inference.js';
import {
  RiskReportQuotaError,
  UTC_DAY_SECONDS,
  type RiskReportQuotaErrorCode,
  type RiskReportQuotaStore,
} from '../ai/risk-report-quota.js';
import { AppApiError } from '../errors.js';

export const RISK_REPORT_SERVICE_TIMEOUT_MS = RISK_REPORT_INFERENCE_TIMEOUT_MS;

export class RiskReportServiceConfigError extends Error {
  readonly code = 'RISK_REPORT_SERVICE_CONFIG_INVALID' as const;

  constructor() {
    super('AI risk-report service configuration is invalid.');
    this.name = 'RiskReportServiceConfigError';
  }
}

/**
 * Distinct cancellation error propagated when the external caller signal aborts.
 * Kept separate from 503 shutdown/busy rejections and 504 deadline expiry so 7.4C HTTP
 * routing can handle disconnected clients cleanly without emitting misleading 5xx responses.
 */
export class RiskReportCancelledError extends Error {
  readonly code = 'RISK_REPORT_CANCELLED' as const;

  constructor() {
    super('AI risk-report request was cancelled.');
    this.name = 'RiskReportCancelledError';
  }
}

export interface GenerateRiskReportInput {
  readonly repoId: string;
  readonly nodeId: string;
  readonly maxDepth?: number;
  readonly hubThreshold?: number;
  readonly signal?: AbortSignal;
}

export interface RiskReportServiceDependencies {
  readonly repository: RiskReportEvidenceRepository;
  readonly provider: RiskReportProvider;
  readonly admission: RiskReportAdmissionController;
  readonly quotaStore: RiskReportQuotaStore;
  readonly cache?: RiskReportCacheStore;
  readonly logger: Pick<Logger, 'warn' | 'error'>;
  readonly defaultHubThreshold: number;
  /** Optional overall monotonic service deadline ceiling in ms (default and max: 15,000). */
  readonly timeoutMs?: number;
  /** Wall-clock Date provider passed into `repository.getRiskReportEvidence({ now })`. */
  readonly now?: () => Date;
  /** Monotonic millisecond clock used for service and aligned inference deadlines. */
  readonly nowMs?: () => number;
}

export interface RiskReportService {
  generateRiskReport(input: GenerateRiskReportInput): Promise<RiskReportResponse>;
}

/**
 * Private control-flow error signalling that a local cache replay failed validation or
 * attempted a corrective retry and must be treated as a cache miss.
 */
class CacheReplayRejectedError extends Error {
  constructor() {
    super('Cached generated risk report failed local replay revalidation.');
    this.name = 'CacheReplayRejectedError';
  }
}

const SAFE_REPO_STATUS_SET = new Set<string>(REPOSITORY_STATUSES);
const SAFE_ZOOM_LEVEL_SET = new Set<string>(GRAPH_ZOOM_LEVELS);
const SAFE_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const SAFE_STAGE_RE = /^[a-z][a-z0-9_]{1,47}$/;

const NUMERIC_DETAIL_BOUNDS: Readonly<Record<string, readonly [number, number]>> = Object.freeze({
  maxScannedNodes: [1, 1_000_000],
  maxScannedRawEdges: [1, 10_000_000],
  maxReturnedNodes: [1, 1_000_000],
  maxReturnedEdges: [1, 1_000_000],
  returnedEdges: [0, 1_000_000],
  maxResponseBytes: [1, 16 * 1024 * 1024],
  maxContainmentDepth: [1, 1_024],
  maxFrontierSize: [1, 1_000_000],
  maxSeedNodes: [1, 1_000_000],
  maxVisitedStates: [1, 1_000_000],
  visitedStates: [0, 1_000_000],
  maxCumulativeRawEdges: [1, 10_000_000],
  maxEvidenceItems: [1, 1_000_000],
  discoveredLayerSize: [0, 1_000_000],
  hop: [1, 3],
});

function sanitizeGraphErrorDetails(
  raw: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'status' && typeof value === 'string' && SAFE_REPO_STATUS_SET.has(value)) {
      safe.status = value;
      continue;
    }
    if (key === 'suggestedLevel' && typeof value === 'string' && SAFE_ZOOM_LEVEL_SET.has(value)) {
      safe.suggestedLevel = value;
      continue;
    }
    if (key === 'errorCode' && typeof value === 'string' && SAFE_ERROR_CODE_RE.test(value)) {
      safe.errorCode = value;
      continue;
    }
    if (key === 'stage' && typeof value === 'string' && SAFE_STAGE_RE.test(value)) {
      safe.stage = value;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(NUMERIC_DETAIL_BOUNDS, key)) {
      const bounds = NUMERIC_DETAIL_BOUNDS[key];
      if (
        bounds !== undefined &&
        typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value >= bounds[0] &&
        value <= bounds[1]
      ) {
        safe[key] = value;
      }
    }
  }
  return Object.keys(safe).length > 0 ? safe : undefined;
}

const FIXED_GRAPH_ERROR_MAP: Readonly<
  Record<
    GraphQueryErrorCode,
    {
      readonly statusCode: number;
      readonly code: string;
      readonly message: string;
      readonly allowDetails: boolean;
    }
  >
> = Object.freeze({
  INVALID_QUERY: {
    statusCode: 400,
    code: 'VALIDATION_ERROR',
    message: 'Invalid graph query parameters.',
    allowDetails: false,
  },
  INVALID_CURSOR: {
    statusCode: 400,
    code: 'INVALID_CURSOR',
    message: 'Pagination cursor is invalid or does not match query parameters.',
    allowDetails: false,
  },
  REPO_NOT_FOUND: {
    statusCode: 404,
    code: 'REPO_NOT_FOUND',
    message: 'Repository not found.',
    allowDetails: false,
  },
  NODE_NOT_FOUND: {
    statusCode: 404,
    code: 'NODE_NOT_FOUND',
    message: 'Node not found in repository.',
    allowDetails: false,
  },
  GRAPH_NOT_READY: {
    statusCode: 409,
    code: 'GRAPH_NOT_READY',
    message: 'Repository graph is not ready yet.',
    allowDetails: true,
  },
  LEGACY_GRAPH_UNAVAILABLE: {
    statusCode: 409,
    code: 'LEGACY_GRAPH_UNAVAILABLE',
    message: 'Repository graph was not persisted and requires re-ingestion.',
    allowDetails: false,
  },
  REPO_INGESTION_FAILED: {
    statusCode: 409,
    code: 'REPO_INGESTION_FAILED',
    message: 'Repository ingestion failed.',
    allowDetails: true,
  },
  REPO_SUPERSEDED: {
    statusCode: 409,
    code: 'REPO_SUPERSEDED',
    message: 'Repository snapshot has been superseded by a newer ingestion.',
    allowDetails: false,
  },
  REPO_EXPIRED: {
    statusCode: 410,
    code: 'REPO_EXPIRED',
    message: 'Repository snapshot has expired and must be re-ingested.',
    allowDetails: false,
  },
  INVALID_SCOPE_NODE: {
    statusCode: 422,
    code: 'INVALID_SCOPE_NODE',
    message: 'Requested scope node is not valid for this graph zoom level.',
    allowDetails: false,
  },
  GRAPH_SCOPE_REQUIRED: {
    statusCode: 422,
    code: 'GRAPH_SCOPE_REQUIRED',
    message: 'Requested graph view exceeds unscoped limits; narrow the scope.',
    allowDetails: true,
  },
  GRAPH_BUDGET_EXCEEDED: {
    statusCode: 422,
    code: 'GRAPH_BUDGET_EXCEEDED',
    message: 'Graph query exceeded processing budget; narrow the requested scope.',
    allowDetails: true,
  },
  BLAST_RADIUS_BUDGET_EXCEEDED: {
    statusCode: 422,
    code: 'BLAST_RADIUS_BUDGET_EXCEEDED',
    message: 'Blast-radius traversal exceeded processing budget; reduce depth or narrow target.',
    allowDetails: true,
  },
  GRAPH_RESPONSE_TOO_LARGE: {
    statusCode: 422,
    code: 'GRAPH_RESPONSE_TOO_LARGE',
    message: 'Graph query response exceeds maximum allowed size; narrow the requested scope.',
    allowDetails: true,
  },
  GRAPH_CONTAINMENT_INVALID: {
    statusCode: 500,
    code: 'GRAPH_DATA_INTEGRITY_ERROR',
    message: 'Persisted repository graph failed integrity validation.',
    allowDetails: false,
  },
});

const ALLOWED_SERVICE_INPUT_KEYS = new Set([
  'repoId',
  'nodeId',
  'maxDepth',
  'hubThreshold',
  'signal',
]);

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Aligns the frozen `runRiskReportInference()` internal deadline (`nowMs() + 15_000` computed on
 * its first `nowMs()` call) with the service's single original absolute `serviceDeadlineMs`,
 * without extending the service budget or resetting it across cache replay and real inference.
 * Create a fresh instance per `runRiskReportInference()` invocation.
 */
function createInferenceDeadlineAlignedClock(
  serviceDeadlineMs: number,
  nowMs: () => number,
): () => number {
  let initialized = false;
  return (): number => {
    if (!initialized) {
      initialized = true;
      return serviceDeadlineMs - RISK_REPORT_INFERENCE_TIMEOUT_MS;
    }
    return nowMs();
  };
}

function mapUnexpectedErrorCode(_code: never, logger: Pick<Logger, 'error'>): AppApiError {
  logger.error(
    { operation: 'generateRiskReport', errorCategory: 'unexpected_error_code' },
    'Unexpected runtime error code encountered in risk-report service',
  );
  return new AppApiError({
    code: 'INTERNAL_ERROR',
    statusCode: 500,
    message: 'An unexpected internal error occurred.',
  });
}

function mapAdmissionError(
  err: RiskReportAdmissionError,
  logger: Pick<Logger, 'warn' | 'error'>,
): Error {
  const code: RiskReportAdmissionErrorCode = err.code;
  switch (code) {
    case 'AI_ADMISSION_REQUEST_CANCELLED':
      return new RiskReportCancelledError();
    case 'AI_ADMISSION_STOPPING':
      return new AppApiError({
        code: 'SERVICE_UNAVAILABLE',
        statusCode: 503,
        retryAfterSec: 1,
        message: 'AI risk-report service is shutting down.',
      });
    case 'AI_ADMISSION_CAPACITY_EXHAUSTED':
      return new AppApiError({
        code: 'AI_RISK_REPORT_BUSY',
        statusCode: 503,
        retryAfterSec: 1,
        message: 'AI risk-report capacity is currently saturated. Please try again shortly.',
      });
    case 'AI_ADMISSION_CONFIG_INVALID':
    case 'AI_ADMISSION_IDLE_WAIT_CAPACITY_EXHAUSTED':
      logger.error(
        { operation: 'generateRiskReport', errorCode: code },
        'Admission internal error',
      );
      return new AppApiError({
        code: 'INTERNAL_ERROR',
        statusCode: 500,
        message: 'An unexpected internal error occurred.',
      });
    default:
      return mapUnexpectedErrorCode(code, logger);
  }
}

function translateDbEvidenceError(
  err: unknown,
  logger: Pick<Logger, 'warn' | 'error'>,
): AppApiError {
  // A repository must not supply public HTTP errors. In particular, do not let
  // its arbitrary AppApiError.code enter the database error classifier.
  if (err instanceof AppApiError) {
    logger.error(
      { operation: 'generateRiskReport', errorCategory: 'unexpected_repository_http_error' },
      'Unexpected HTTP error from risk-report evidence repository',
    );
    return new AppApiError({
      code: 'INTERNAL_ERROR',
      statusCode: 500,
      message: 'An unexpected internal error occurred.',
    });
  }
  if (err instanceof GraphQueryError) {
    if (!Object.prototype.hasOwnProperty.call(FIXED_GRAPH_ERROR_MAP, err.code)) {
      logger.error(
        { operation: 'generateRiskReport', errorCategory: 'unknown_graph_error_code' },
        'Unexpected graph query error code encountered during risk-report retrieval',
      );
      return new AppApiError({
        code: 'INTERNAL_ERROR',
        statusCode: 500,
        message: 'An unexpected internal error occurred.',
      });
    }
    const spec = FIXED_GRAPH_ERROR_MAP[err.code];
    if (err.code === 'GRAPH_CONTAINMENT_INVALID') {
      logger.error(
        { operation: 'generateRiskReport', errorCode: err.code },
        'Persisted graph containment integrity check failed during risk-report retrieval',
      );
    }
    const details = spec.allowDetails ? sanitizeGraphErrorDetails(err.details) : undefined;
    return new AppApiError({
      code: spec.code,
      statusCode: spec.statusCode,
      message: spec.message,
      ...(details !== undefined ? { details } : {}),
    });
  }

  const classification = classifyDbError(err);

  if (
    classification.category === 'transaction_timeout' ||
    (classification.category === 'query_canceled' && isPgStatementTimeout(err))
  ) {
    logger.warn(
      {
        operation: 'generateRiskReport',
        dbCategory: classification.category,
        pgCode: classification.pgCode,
      },
      'Risk-report evidence database query timed out',
    );
    return new AppApiError({
      code: 'GRAPH_QUERY_TIMEOUT',
      statusCode: 504,
      message: 'Graph query timed out before completion.',
    });
  }

  if (classification.category === 'query_canceled') {
    logger.warn(
      {
        operation: 'generateRiskReport',
        dbCategory: classification.category,
        pgCode: classification.pgCode,
      },
      'Risk-report evidence database query was canceled',
    );
    return new AppApiError({
      code: 'GRAPH_QUERY_CANCELED',
      statusCode: 503,
      message: 'Graph query was canceled before completion.',
    });
  }

  if (
    classification.category === 'connection_error' ||
    (err instanceof DbError && err.code === 'DB_CONNECTION_ERROR')
  ) {
    logger.error(
      {
        operation: 'generateRiskReport',
        dbCategory: classification.category,
        pgCode: classification.pgCode,
      },
      'Risk-report evidence retrieval failed due to database connection error',
    );
    return new AppApiError({
      code: 'DATABASE_ERROR',
      statusCode: 503,
      message: 'Database temporarily unavailable.',
    });
  }

  if (err instanceof DbError || classification.pgCode !== undefined) {
    logger.error(
      {
        operation: 'generateRiskReport',
        dbCategory: classification.category,
        dbCode: err instanceof DbError ? err.code : undefined,
        pgCode: classification.pgCode,
      },
      'Risk-report evidence database error',
    );
    return new AppApiError({
      code: 'DATABASE_ERROR',
      statusCode: 500,
      message: 'Database query failed.',
    });
  }

  logger.error(
    { operation: 'generateRiskReport', errorCategory: 'unexpected_db_error' },
    'Unexpected database error during risk-report retrieval',
  );
  return new AppApiError({
    code: 'INTERNAL_ERROR',
    statusCode: 500,
    message: 'An unexpected internal error occurred.',
  });
}

function mapQuotaError(
  err: RiskReportQuotaError,
  logger: Pick<Logger, 'warn' | 'error'>,
): AppApiError {
  const code: RiskReportQuotaErrorCode = err.code;
  switch (code) {
    case 'AI_QUOTA_EXHAUSTED': {
      const boundedRetryAfterSec =
        err.retryAfterSec !== undefined &&
        Number.isSafeInteger(err.retryAfterSec) &&
        err.retryAfterSec >= 1 &&
        err.retryAfterSec <= UTC_DAY_SECONDS
          ? err.retryAfterSec
          : 60;
      return new AppApiError({
        code: 'AI_QUOTA_EXHAUSTED',
        statusCode: 429,
        retryAfterSec: boundedRetryAfterSec,
        message:
          'Daily AI risk-report provider attempt allowance has been reached. Please try again later.',
        details: { retryAfterSec: boundedRetryAfterSec },
      });
    }
    case 'AI_QUOTA_STORE_UNAVAILABLE':
    case 'AI_QUOTA_RESPONSE_INVALID':
      logger.warn({ operation: 'generateRiskReport', errorCode: code }, 'AI quota store failure');
      return new AppApiError({
        code: 'AI_QUOTA_UNAVAILABLE',
        statusCode: 503,
        message: 'AI risk-report quota store is temporarily unavailable.',
      });
    case 'AI_QUOTA_TIMEOUT':
      logger.warn({ operation: 'generateRiskReport', errorCode: code }, 'AI quota store timed out');
      return new AppApiError({
        code: 'AI_QUOTA_UNAVAILABLE',
        statusCode: 503,
        message: 'AI risk-report quota store timed out.',
      });
    case 'AI_QUOTA_REQUEST_CANCELLED':
      return new AppApiError({
        code: 'SERVICE_UNAVAILABLE',
        statusCode: 503,
        retryAfterSec: 1,
        message: 'AI risk-report quota reservation was cancelled.',
      });
    case 'AI_QUOTA_CONFIG_INVALID':
      logger.error({ operation: 'generateRiskReport', errorCode: code }, 'Invalid AI quota config');
      return new AppApiError({
        code: 'INTERNAL_ERROR',
        statusCode: 500,
        message: 'An unexpected internal error occurred.',
      });
    default:
      return mapUnexpectedErrorCode(code, logger);
  }
}

function mapProviderError(
  err: RiskReportProviderError,
  logger: Pick<Logger, 'warn' | 'error'>,
): AppApiError {
  const code: RiskReportProviderErrorCode = err.code;
  switch (code) {
    case 'AI_PROVIDER_UNCONFIGURED':
      return new AppApiError({
        code: 'AI_PROVIDER_UNCONFIGURED',
        statusCode: 503,
        message: 'AI risk-report provider is not configured.',
      });
    case 'AI_PROVIDER_UNAVAILABLE':
      logger.warn({ operation: 'generateRiskReport', errorCode: code }, 'AI provider unavailable');
      return new AppApiError({
        code: 'AI_PROVIDER_UNAVAILABLE',
        statusCode: 503,
        message: 'AI risk-report provider is temporarily unavailable.',
      });
    case 'AI_PROVIDER_TIMEOUT':
      logger.warn({ operation: 'generateRiskReport', errorCode: code }, 'AI provider timed out');
      return new AppApiError({
        code: 'AI_PROVIDER_TIMEOUT',
        statusCode: 504,
        message: 'AI risk-report provider request timed out.',
      });
    case 'AI_PROVIDER_QUOTA_EXHAUSTED':
      logger.warn(
        { operation: 'generateRiskReport', errorCode: code },
        'Upstream AI provider quota exhausted',
      );
      return new AppApiError({
        code: 'AI_PROVIDER_QUOTA_EXHAUSTED',
        statusCode: 429,
        message: 'AI risk-report provider quota exhausted. Please try again later.',
      });
    case 'AI_REQUEST_CANCELLED':
      return new AppApiError({
        code: 'SERVICE_UNAVAILABLE',
        statusCode: 503,
        retryAfterSec: 1,
        message: 'AI risk-report request was cancelled.',
      });
    case 'AI_PROVIDER_OUTPUT_INVALID':
    case 'AI_PROVIDER_INTERNAL_ERROR':
      logger.error(
        { operation: 'generateRiskReport', errorCode: code },
        'AI provider internal error',
      );
      return new AppApiError({
        code: 'INTERNAL_ERROR',
        statusCode: 500,
        message: 'An unexpected internal error occurred.',
      });
    default:
      return mapUnexpectedErrorCode(code, logger);
  }
}

function assertBundleMatchesRequest(
  bundle: RiskReportInternalEvidenceBundle,
  expected: {
    readonly repoId: string;
    readonly nodeId: string;
    readonly maxDepth: number;
    readonly hubThreshold: number;
  },
  logger: Pick<Logger, 'error'>,
): void {
  if (
    bundle.repository.repoId !== expected.repoId ||
    bundle.target.id !== expected.nodeId ||
    bundle.target.repoId !== expected.repoId ||
    bundle.blastRadius.params.maxDepth !== expected.maxDepth ||
    bundle.blastRadius.params.hubThreshold !== expected.hubThreshold
  ) {
    logger.error(
      { operation: 'generateRiskReport', errorCategory: 'bundle_request_mismatch' },
      'Retrieved evidence bundle identity or parameters did not match normalized request',
    );
    throw new AppApiError({
      code: 'INTERNAL_ERROR',
      statusCode: 500,
      message: 'An unexpected internal error occurred.',
    });
  }
}

/**
 * Creates the Phase 7.4B dependency-injected AI risk-report orchestration service.
 * Coordinates strict request validation, non-queuing admission control, single-snapshot DB
 * retrieval, evidence preparation, optional validated generated-report caching via local
 * inference replay, quota-gated Gemini inference, and exhaustive sanitized error mapping.
 *
 * Cooperative deadline limitation: `RiskReportEvidenceRepository.getRiskReportEvidence` does
 * not accept an `AbortSignal`. When cancellation or deadline expiry occurs while the database
 * query is still in flight, the admission lease is retained until the database call settles
 * (bounded separately by PostgreSQL statement/transaction timeouts), after which subsequent
 * cache and provider stages are skipped.
 */
export function createRiskReportService(deps: RiskReportServiceDependencies): RiskReportService {
  if (
    !Number.isSafeInteger(deps.defaultHubThreshold) ||
    deps.defaultHubThreshold < MIN_HUB_THRESHOLD ||
    deps.defaultHubThreshold > MAX_HUB_THRESHOLD
  ) {
    throw new RiskReportServiceConfigError();
  }

  const serviceTimeoutMs = deps.timeoutMs ?? RISK_REPORT_SERVICE_TIMEOUT_MS;
  if (
    !Number.isSafeInteger(serviceTimeoutMs) ||
    serviceTimeoutMs < 1 ||
    serviceTimeoutMs > RISK_REPORT_SERVICE_TIMEOUT_MS
  ) {
    throw new RiskReportServiceConfigError();
  }

  const nowDate = deps.now ?? (() => new Date());
  const readClock = deps.nowMs ?? (() => performance.now());
  const nowMs = (): number => {
    let value: number;
    try {
      value = readClock();
    } catch {
      throw new RiskReportServiceConfigError();
    }
    if (!Number.isFinite(value)) {
      throw new RiskReportServiceConfigError();
    }
    return value;
  };

  return {
    async generateRiskReport(input: GenerateRiskReportInput): Promise<RiskReportResponse> {
      // 1. Strictly reject unexpected input keys & malformed signals before admission or I/O
      const rawInput: unknown = input;
      if (!isPlainRecord(rawInput)) {
        throw new AppApiError({
          code: 'VALIDATION_ERROR',
          statusCode: 400,
          message: 'Invalid risk-report request parameters.',
        });
      }
      for (const key of Reflect.ownKeys(rawInput)) {
        if (typeof key !== 'string' || !ALLOWED_SERVICE_INPUT_KEYS.has(key)) {
          throw new AppApiError({
            code: 'VALIDATION_ERROR',
            statusCode: 400,
            message: 'Invalid risk-report request parameters.',
          });
        }
      }
      const rawSignal: unknown = input.signal;
      if (rawSignal !== undefined && !(rawSignal instanceof AbortSignal)) {
        throw new AppApiError({
          code: 'VALIDATION_ERROR',
          statusCode: 400,
          message: 'Invalid risk-report request parameters.',
        });
      }

      const paramsCheck = riskReportRequestParamsSchema.safeParse({
        repoId: input.repoId,
        nodeId: input.nodeId,
      });
      const bodyPayload: Record<string, unknown> = {};
      if (input.maxDepth !== undefined) {
        bodyPayload.maxDepth = input.maxDepth;
      }
      if (input.hubThreshold !== undefined) {
        bodyPayload.hubThreshold = input.hubThreshold;
      }
      const bodyCheck = riskReportRequestBodySchema.safeParse(bodyPayload);

      if (!paramsCheck.success || !bodyCheck.success) {
        throw new AppApiError({
          code: 'VALIDATION_ERROR',
          statusCode: 400,
          message: 'Invalid risk-report request parameters.',
        });
      }

      const normalizedRepoId = paramsCheck.data.repoId;
      const normalizedNodeId = paramsCheck.data.nodeId;
      const resolvedMaxDepth = bodyCheck.data.maxDepth;
      const resolvedHubThreshold = bodyCheck.data.hubThreshold ?? deps.defaultHubThreshold;
      const callerSignal = rawSignal;

      if (callerSignal?.aborted === true) {
        throw new RiskReportCancelledError();
      }

      // 2. Acquire process-local admission lease (no waiting queue)
      let lease: RiskReportAdmissionLease;
      try {
        lease = deps.admission.acquire(
          callerSignal !== undefined ? { signal: callerSignal } : undefined,
        );
      } catch (err: unknown) {
        if (err instanceof RiskReportAdmissionError) {
          throw mapAdmissionError(err, deps.logger);
        }
        deps.logger.error(
          { operation: 'generateRiskReport', errorCategory: 'unexpected_admission_error' },
          'Unexpected admission controller failure',
        );
        throw new AppApiError({
          code: 'INTERNAL_ERROR',
          statusCode: 500,
          message: 'An unexpected internal error occurred.',
        });
      }

      // 3. Outer lease-protected boundary: guarantees setup failures cannot leak admission permits
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      let leaseAbortListener: (() => void) | undefined;

      try {
        const serviceDeadlineMs = nowMs() + serviceTimeoutMs;
        const serviceAbortController = new AbortController();
        let serviceDeadlineTimerFired = false;

        const onLeaseAbort = (): void => {
          if (!serviceAbortController.signal.aborted) {
            serviceAbortController.abort();
          }
        };

        if (lease.signal.aborted) {
          serviceAbortController.abort();
        } else {
          leaseAbortListener = onLeaseAbort;
          lease.signal.addEventListener('abort', onLeaseAbort, { once: true });
        }

        if (!serviceAbortController.signal.aborted) {
          deadlineTimer = setTimeout(
            () => {
              serviceDeadlineTimerFired = true;
              if (!serviceAbortController.signal.aborted) {
                serviceAbortController.abort();
              }
            },
            Math.max(1, Math.ceil(serviceTimeoutMs)),
          );
          deadlineTimer.unref();
        }

        // Deterministic precedence: caller cancellation > admission shutdown > overall service deadline
        const assertServiceActive = (): number => {
          if (callerSignal?.aborted === true) {
            throw new RiskReportCancelledError();
          }
          if (lease.signal.aborted) {
            throw new AppApiError({
              code: 'SERVICE_UNAVAILABLE',
              statusCode: 503,
              retryAfterSec: 1,
              message: 'AI risk-report service is shutting down.',
            });
          }
          const remaining = serviceDeadlineMs - nowMs();
          if (serviceDeadlineTimerFired || remaining <= 0) {
            throw new AppApiError({
              code: 'AI_RISK_REPORT_TIMEOUT',
              statusCode: 504,
              message: 'AI risk-report request timed out before completion.',
            });
          }
          return remaining;
        };

        const translateInferenceOrOperationalError = (err: unknown): Error => {
          // Always check external cancellation, shutdown, and overall service deadline first so
          // service-deadline aborts are never misclassified as client cancellation.
          try {
            assertServiceActive();
          } catch (activeErr: unknown) {
            if (activeErr instanceof AppApiError || activeErr instanceof RiskReportCancelledError) {
              return activeErr;
            }
            return new AppApiError({
              code: 'INTERNAL_ERROR',
              statusCode: 500,
              message: 'An unexpected internal error occurred.',
            });
          }
          if (err instanceof RiskReportQuotaError) {
            return mapQuotaError(err, deps.logger);
          }
          if (err instanceof RiskReportProviderError) {
            return mapProviderError(err, deps.logger);
          }
          if (
            err instanceof EvidenceProvenanceIntegrityError ||
            err instanceof EvidencePreparationIntegrityError ||
            err instanceof RiskReportInferenceIntegrityError
          ) {
            deps.logger.error(
              { operation: 'generateRiskReport', errorCode: err.code },
              'Risk-report internal integrity check failed',
            );
            return new AppApiError({
              code: 'INTERNAL_ERROR',
              statusCode: 500,
              message: 'An unexpected internal error occurred.',
            });
          }
          deps.logger.error(
            { operation: 'generateRiskReport', errorCategory: 'unexpected_inference_error' },
            'Unexpected failure during risk-report inference',
          );
          return new AppApiError({
            code: 'INTERNAL_ERROR',
            statusCode: 500,
            message: 'An unexpected internal error occurred.',
          });
        };

        const revalidateCachedResponseViaLocalReplay = async (
          bundle: RiskReportInternalEvidenceBundle,
          cachedResponse: RiskReportResponse,
          expectedModel: string,
        ): Promise<RiskReportResponse | null> => {
          if (
            cachedResponse.analysis.status !== 'generated' ||
            cachedResponse.analysis.model !== expectedModel
          ) {
            return null;
          }

          const projectedLlmOutput: RiskReportLlmOutput = {
            riskLevel: cachedResponse.analysis.riskLevel,
            summary: cachedResponse.analysis.summary,
            riskExplanation: cachedResponse.analysis.riskExplanation,
            affectedComponents: cachedResponse.analysis.affectedComponents,
            migrationChecklist: cachedResponse.analysis.migrationChecklist,
          };

          let replayCalls = 0;
          const localReplayProvider: RiskReportProvider = {
            configuredModel: expectedModel,
            generateRiskReportJson(reqInput) {
              replayCalls += 1;
              if (replayCalls > 1 || reqInput.correctiveRetry !== undefined) {
                return Promise.reject(new CacheReplayRejectedError());
              }
              return Promise.resolve({
                model: expectedModel,
                rawJsonText: JSON.stringify(projectedLlmOutput),
              });
            },
          };

          let replayed: RiskReportResponse;
          try {
            replayed = await runRiskReportInference({
              bundle,
              provider: localReplayProvider,
              signal: serviceAbortController.signal,
              nowMs: createInferenceDeadlineAlignedClock(serviceDeadlineMs, nowMs),
            });
          } catch (err: unknown) {
            // Genuine cancellation, shutdown, and overall deadline expiry take precedence
            assertServiceActive();
            if (err instanceof CacheReplayRejectedError) {
              return null;
            }
            if (
              err instanceof RiskReportProviderError &&
              err.code === 'AI_PROVIDER_OUTPUT_INVALID'
            ) {
              return null;
            }
            // Genuine internal integrity/preparation/inference errors must NOT be swallowed as cache misses
            throw translateInferenceOrOperationalError(err);
          }

          assertServiceActive();

          if (
            replayed.analysis.status !== 'generated' ||
            replayed.analysis.model !== expectedModel
          ) {
            return null;
          }

          if (!isDeepStrictEqual(replayed, cachedResponse)) {
            return null;
          }

          return replayed;
        };

        assertServiceActive();

        // 4. Single authoritative DB snapshot retrieval (retained under lease until settlement)
        let bundle: RiskReportInternalEvidenceBundle;
        try {
          bundle = await deps.repository.getRiskReportEvidence({
            repoId: normalizedRepoId,
            nodeId: normalizedNodeId,
            maxDepth: resolvedMaxDepth,
            hubThreshold: resolvedHubThreshold,
            now: nowDate(),
          });
        } catch (dbErr: unknown) {
          assertServiceActive();
          throw translateDbEvidenceError(dbErr, deps.logger);
        }

        assertServiceActive();

        // 5. Verify retrieved bundle identity and resolved parameters against request
        assertBundleMatchesRequest(
          bundle,
          {
            repoId: normalizedRepoId,
            nodeId: normalizedNodeId,
            maxDepth: resolvedMaxDepth,
            hubThreshold: resolvedHubThreshold,
          },
          deps.logger,
        );

        // 6. Prepare evidence via approved provenance/redaction/budgeting pipeline
        let prepared: PreparedRiskReportEvidence;
        try {
          prepared = prepareRiskReportEvidence(bundle);
        } catch (prepErr: unknown) {
          throw translateInferenceOrOperationalError(prepErr);
        }

        assertServiceActive();

        // 7. Insufficient evidence: delegate to frozen inference (zero cache, zero provider, zero quota)
        if (prepared.eligibility.status === 'insufficient_evidence') {
          let insufficientResponse: RiskReportResponse;
          try {
            insufficientResponse = await runRiskReportInference({
              bundle,
              provider: deps.provider,
              signal: serviceAbortController.signal,
              nowMs: createInferenceDeadlineAlignedClock(serviceDeadlineMs, nowMs),
            });
          } catch (err: unknown) {
            throw translateInferenceOrOperationalError(err);
          }
          assertServiceActive();
          return insufficientResponse;
        }

        // 8. Eligible evidence requires a locally configured provider before any cache lookup
        const rawConfiguredModel = deps.provider.configuredModel;
        if (rawConfiguredModel === null) {
          throw new AppApiError({
            code: 'AI_PROVIDER_UNCONFIGURED',
            statusCode: 503,
            message: 'AI risk-report provider is not configured.',
          });
        }
        const modelCheck = geminiModelIdentifierSchema.safeParse(rawConfiguredModel);
        if (!modelCheck.success) {
          deps.logger.error(
            { operation: 'generateRiskReport', errorCategory: 'invalid_provider_model' },
            'Configured provider reported an invalid model identifier',
          );
          throw new AppApiError({
            code: 'INTERNAL_ERROR',
            statusCode: 500,
            message: 'An unexpected internal error occurred.',
          });
        }
        const configuredModel = modelCheck.data;

        // 9. Optional validated cache lookup (revalidated locally via frozen inference replay)
        let cacheFingerprint: string | null = null;
        if (deps.cache !== undefined) {
          try {
            cacheFingerprint = computeRiskReportCacheFingerprint({
              model: configuredModel,
              deterministic: prepared.deterministic,
              modelEvidence: prepared.modelEvidence,
              policyVersion: deps.cache.policyVersion,
            });
          } catch {
            deps.logger.warn(
              { operation: 'generateRiskReport', cacheStage: 'fingerprint' },
              'Failed to compute risk-report cache fingerprint; bypassing cache',
            );
            cacheFingerprint = null;
          }

          if (cacheFingerprint !== null) {
            const remainingForRead = assertServiceActive();
            let cacheLookup: Awaited<ReturnType<RiskReportCacheStore['get']>> | undefined;
            try {
              cacheLookup = await deps.cache.get({
                fingerprint: cacheFingerprint,
                expectedModel: configuredModel,
                signal: serviceAbortController.signal,
                timeoutMs: remainingForRead,
              });
            } catch (cacheErr: unknown) {
              if (cacheErr instanceof RiskReportCacheCancelledError) {
                assertServiceActive();
              }
              deps.logger.warn(
                { operation: 'generateRiskReport', cacheStage: 'read' },
                'Risk-report cache read failed; falling back to inference',
              );
              cacheLookup = undefined;
            }

            assertServiceActive();

            if (cacheLookup?.status === 'hit') {
              const validatedHit = await revalidateCachedResponseViaLocalReplay(
                bundle,
                cacheLookup.response,
                configuredModel,
              );
              if (validatedHit !== null) {
                assertServiceActive();
                return validatedHit;
              }
              deps.logger.warn(
                { operation: 'generateRiskReport', cacheStage: 'replay_validation' },
                'Cached risk report failed local replay validation; treating as cache miss',
              );
            }
          }
        }

        // 10. Cache miss -> run approved inference with quota pre-dispatch hook clamped to service deadline
        assertServiceActive();
        const quotaPreDispatchHook = deps.quotaStore.createPreDispatchHook();
        const guardedQuotaHook = async (
          attemptCtx: RiskReportProviderAttemptContext,
        ): Promise<void> => {
          const remainingServiceMs = assertServiceActive();
          const clampedRemainingMs = Math.min(attemptCtx.remainingTimeoutMs, remainingServiceMs);
          await quotaPreDispatchHook({
            ...attemptCtx,
            remainingTimeoutMs: clampedRemainingMs,
          });
          assertServiceActive();
        };

        let response: RiskReportResponse;
        try {
          response = await runRiskReportInference({
            bundle,
            provider: deps.provider,
            signal: serviceAbortController.signal,
            onBeforeProviderAttempt: guardedQuotaHook,
            nowMs: createInferenceDeadlineAlignedClock(serviceDeadlineMs, nowMs),
          });
        } catch (err: unknown) {
          throw translateInferenceOrOperationalError(err);
        }

        assertServiceActive();

        // 11. Best-effort awaited cache write for validated generated responses ONLY
        if (
          deps.cache !== undefined &&
          cacheFingerprint !== null &&
          response.analysis.status === 'generated'
        ) {
          const remainingForWrite = assertServiceActive();
          try {
            const writeResult = await deps.cache.set({
              fingerprint: cacheFingerprint,
              response,
              signal: serviceAbortController.signal,
              timeoutMs: remainingForWrite,
            });
            if (!writeResult.stored) {
              deps.logger.warn(
                {
                  operation: 'generateRiskReport',
                  cacheStage: 'write',
                  cacheReason: writeResult.reason,
                },
                'Best-effort risk-report cache write did not store entry',
              );
            }
          } catch (cacheErr: unknown) {
            if (cacheErr instanceof RiskReportCacheCancelledError) {
              assertServiceActive();
            }
            deps.logger.warn(
              { operation: 'generateRiskReport', cacheStage: 'write' },
              'Best-effort risk-report cache write failed',
            );
          }
        }

        assertServiceActive();
        return response;
      } catch (err: unknown) {
        if (err instanceof AppApiError || err instanceof RiskReportCancelledError) {
          throw err;
        }
        deps.logger.error(
          { operation: 'generateRiskReport', errorCategory: 'unexpected_service_error' },
          'Unexpected failure during risk-report execution',
        );
        throw new AppApiError({
          code: 'INTERNAL_ERROR',
          statusCode: 500,
          message: 'An unexpected internal error occurred.',
        });
      } finally {
        if (deadlineTimer !== undefined) {
          clearTimeout(deadlineTimer);
        }
        if (leaseAbortListener !== undefined) {
          lease.signal.removeEventListener('abort', leaseAbortListener);
        }
        lease.release();
      }
    },
  };
}
