import { ARCHON_VERSION, CORE_ENGINE_ID } from '@archon/shared';
export const WORKER_SERVICE_INFO = {
  service: 'worker',
  version: ARCHON_VERSION,
  engine: CORE_ENGINE_ID,
} as const;

export {
  TarballExtractionError,
  type TarballExtractionErrorCode,
  type TarballExtractionErrorOptions,
} from './extractor/errors.js';
export {
  withExtractedRepo,
  type ExtractGitHubTarballOptions,
  type ExtractedRepoWorkspace,
  type ExtractionStats,
} from './extractor/github-tarball.js';
export {
  assertSafeWritePath,
  buildSafeDestinationPath,
  parseAndValidateTarEntryPath,
  type ParsedTarEntryPath,
} from './extractor/path-guard.js';

export {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  NonRetryableIngestionError,
  STAGE_PROGRESS,
  classifyIngestionError,
  createIngestionJobProcessor,
  isFinalJobAttempt,
  type ClassifiedIngestionError,
  type CreateIngestionProcessorDependencies,
  type ExtractRepoFn,
  type IngestionProcessorJob,
} from './processor.js';

export {
  DEFAULT_INGESTION_QUEUE_NAME,
  DEFAULT_JOB_ATTEMPTS,
  DEFAULT_JOB_BACKOFF_MS,
  DEFAULT_REMOVE_ON_COMPLETE_COUNT,
  DEFAULT_REMOVE_ON_FAIL_COUNT,
  DEFAULT_WORKER_CLOSE_TIMEOUT_MS,
  DEFAULT_WORKER_CONCURRENCY,
  DEFAULT_WORKER_DRAIN_DELAY_SEC,
  DEFAULT_WORKER_LOCK_DURATION_MS,
  DEFAULT_WORKER_MAX_STALLED_COUNT,
  DEFAULT_WORKER_STALLED_INTERVAL_MS,
  INGESTION_JOB_NAME,
  closeWorkerWithTimeout,
  createIngestionQueue,
  createIngestionWorker,
  enqueueIngestionJob,
  shutdownWorkerResources,
  type CreateIngestionQueueOptions,
  type CreateIngestionWorkerOptions,
  type EnqueuedIngestionJobResult,
  type IngestionBullMqJob,
  type IngestionQueue,
  type IngestionQueueJobData,
  type IngestionWorker,
  type ShutdownWorkerResourcesInput,
} from './queue.js';

export {
  DEFAULT_CONFIRMED_REDIS_CLOSE_TIMEOUT_MS,
  DEFAULT_CONFIRMED_REDIS_POLL_INTERVAL_MS,
  DEFAULT_CONFIRMED_REDIS_QUIT_TIMEOUT_MS,
  FAST_FAIL_RECONNECT_BASE_MS,
  FAST_FAIL_RECONNECT_MAX_MS,
  MAX_CONFIRMED_REDIS_CLOSE_TIMEOUT_MS,
  MAX_CONFIRMED_REDIS_POLL_INTERVAL_MS,
  RedisCloseUnconfirmedError,
  RedisConfigError,
  closeRedisClient,
  closeRedisClientConfirmed,
  computeFastFailRetryDelay,
  createFastFailRedisClient,
  parseBullMqConnectionOptions,
  sanitizeRedisTarget,
  waitForRedisReady,
  type CloseRedisClientConfirmedOptions,
  type ConfirmedClosableRedisClient,
  type ConfirmedRedisCloseResult,
  type CreateFastFailRedisClientOptions,
  type FastFailRedisCommandPolicy,
  type OutstandingCommandsInspector,
  type RedisCloseUnconfirmedReason,
  type RedisConnectionConfig,
} from './redis.js';

export {
  DEFAULT_PARSER_KILL_CONFIRMATION_MS,
  DEFAULT_PARSER_MAX_DIAGNOSTIC_BYTES,
  DEFAULT_PARSER_MAX_OLD_SPACE_MB,
  DEFAULT_PARSER_TERMINATE_GRACE_MS,
  DEFAULT_PARSER_TIMEOUT_MS,
  PARSER_RUNNER_ERROR_CODES,
  ParserRunnerError,
  createParserRunner,
  type ParserRunInput,
  type ParserRunMetrics,
  type ParserRunResult,
  type ParserRunner,
  type ParserRunnerErrorCode,
  type ParserRunnerFatalEvent,
  type ParserRunnerOptions,
  type ParserRunnerState,
} from './parser-runner.js';

export {
  PARSER_PERSISTED_ERROR_CODES,
  PRODUCTION_PARSER_CONFIG,
  ParserIntegrationError,
  classifyParserRunnerError,
  createProductionParserAdapter,
  preflightProductionParserEntrypoint,
  resolveProductionParserLimitsFromEnv,
  validateProductionParserLimits,
  type AnalysisResultHandoff,
  type AnalysisResultHandoffContext,
  type ClassifiedParserError,
  type ParseWorkspaceRunOptions,
  type ParserFailureDisposition,
  type ParserPersistedErrorCode,
  type ParserWorkspaceInput,
  type ProductionParserAdapter,
  type ProductionParserAdapterOptions,
  type ProductionParserLimits,
  type ProductionParserLogEvent,
  type ResolvedProductionParserLimits,
  type SafeParserErrorLogRecord,
  type SafeParserFatalNotification,
  type ValidatedAnalysisResult,
  type ValidatedAnalysisSummary,
} from './parser-integration.js';

export { SAFE_TARBALL_CANCELLED_MESSAGE } from './extractor/github-tarball.js';
export { IngestionCancelledError, type IngestionParserAdapter } from './processor.js';
export type { ShutdownWorkerResourcesResult, WorkerCloseObservation } from './queue.js';
export {
  CONFIRMED_REDIS_CLOSER_LABELS,
  createWorkerServiceLifecycle,
  type ConfirmedRedisCloser,
  type ConfirmedRedisCloserLabel,
  type ShutdownOutcome,
  type ShutdownTriggerReason,
  type SignalTargetLike,
  type UnconfirmedShutdownInfo,
  type WorkerServiceLifecycle,
  type WorkerServiceLifecycleOptions,
  type WorkerServiceLifecyclePhase,
} from './lifecycle.js';
