import type { RiskReportEvidenceRepository } from '@archon/db';
import type { AppEnv, Logger } from '@archon/shared';
import {
  closeRedisClientConfirmed,
  createFastFailRedisClient,
  sanitizeRedisTarget,
  waitForRedisReady,
  type CloseRedisClientConfirmedOptions,
  type ConfirmedClosableRedisClient,
  type ConfirmedRedisCloseResult,
  type CreateFastFailRedisClientOptions,
  type OutstandingCommandsInspector,
  type WorkerServiceLifecycle,
} from '@archon/worker';
import type { Redis } from 'ioredis';
import { createGeminiRiskReportProvider, type RiskReportProvider } from './ai/gemini-provider.js';
import {
  DEFAULT_EMBEDDED_RISK_REPORT_CONCURRENCY,
  DEFAULT_STANDALONE_RISK_REPORT_CONCURRENCY,
  createRiskReportAdmissionController,
  type RiskReportAdmissionController,
} from './ai/risk-report-admission.js';
import {
  createRedisRiskReportCacheStore,
  type RiskReportCacheRedisClient,
  type RiskReportCacheStore,
} from './ai/risk-report-cache.js';
import {
  createRedisRiskReportQuotaStore,
  type RiskReportQuotaRedisClient,
  type RiskReportQuotaStore,
} from './ai/risk-report-quota.js';
import { createRedisRateLimitStoreConfig, type RateLimitStoreConfig } from './rate-limit.js';
import {
  createInspectedRedisRateLimitStore,
  type InspectedRedisRateLimitStore,
  type RedisRateLimitClient,
} from './redis-rate-limit-store.js';
import { createRiskReportService, type RiskReportService } from './services/risk-report-service.js';

const EXPECTED_RATE_LIMIT_INSPECTOR_COUNT = 1 as const;
const EXPECTED_AI_INSPECTOR_COUNT = 2 as const;
const MAX_READINESS_TIMEOUT_MS = 60_000 as const;

export type RiskReportRuntimeRedisClient = RedisRateLimitClient &
  RiskReportQuotaRedisClient &
  RiskReportCacheRedisClient &
  ConfirmedClosableRedisClient & {
    readonly connect?: () => Promise<unknown>;
  };

export type RiskReportRuntimeEnv = Pick<
  AppEnv,
  'REDIS_URL' | 'RUN_EMBEDDED_WORKER' | 'HUB_THRESHOLD' | 'GEMINI_API_KEY' | 'GEMINI_MODEL'
>;

export type RiskReportRuntimeLifecycle = Pick<
  WorkerServiceLifecycle,
  'shutdownSignal' | 'isShuttingDown' | 'isFatal' | 'addConfirmedRedisCloser'
>;

export interface RiskReportRedisTransport<
  TClient extends RiskReportRuntimeRedisClient = RiskReportRuntimeRedisClient,
> {
  /**
   * Transport factory contract: when called with `lazyConnect: true`, implementations MUST return
   * a newly owned, unconnected client (`status === 'wait'`) distinct from any existing client,
   * without initiating network I/O or background reconnect timers until `connect` is invoked.
   */
  readonly createClient: (options: CreateFastFailRedisClientOptions) => TClient;
  readonly connect?: (client: TClient) => Promise<unknown>;
  readonly waitForReady: (client: TClient, timeoutMs: number) => Promise<void>;
  readonly closeConfirmed?: (
    client: TClient,
    options: CloseRedisClientConfirmedOptions,
  ) => Promise<ConfirmedRedisCloseResult>;
}

export interface RiskReportRuntimeFactories {
  readonly createAdmissionController?: typeof createRiskReportAdmissionController;
  readonly createRateLimitStore?: typeof createInspectedRedisRateLimitStore;
  readonly createQuotaStore?: typeof createRedisRiskReportQuotaStore;
  readonly createCacheStore?: typeof createRedisRiskReportCacheStore;
  readonly createProvider?: typeof createGeminiRiskReportProvider;
  readonly createService?: typeof createRiskReportService;
}

export interface CreateRiskReportProductionRuntimeBaseDependencies {
  readonly env: RiskReportRuntimeEnv;
  readonly logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  readonly lifecycle: RiskReportRuntimeLifecycle;
  readonly repository: RiskReportEvidenceRepository;
  /** Existing standard API Redis client (owned separately via `lifecycle.addRedisClient`). */
  readonly standardRedis: RedisRateLimitClient;
  /** Readiness wait for the existing standard API Redis client, executed concurrently with AI Redis checks. */
  readonly waitForStandardRedisReady: (timeoutMs: number) => Promise<void>;
  /** Optional factory overrides for deterministic partial-initialization unit tests. */
  readonly factories?: RiskReportRuntimeFactories;
  /** Optional fetch implementation forwarded to `createGeminiRiskReportProvider` (for tests only). */
  readonly fetchImpl?: typeof globalThis.fetch;
  /** Optional wall-clock Date provider forwarded to `createRiskReportService`. */
  readonly now?: () => Date;
  /** Optional monotonic clock forwarded to stores/provider/service (for deterministic tests). */
  readonly nowMs?: () => number;
  /** Optional confirmed Redis close timeout override in ms (defaults to helper's 3,000 ms). */
  readonly confirmedCloseTimeoutMs?: number;
}

export interface CreateRiskReportProductionRuntimeDefaultDependencies extends CreateRiskReportProductionRuntimeBaseDependencies {
  readonly redisTransport?: undefined;
}

export interface CreateRiskReportProductionRuntimeCustomTransportDependencies<
  TClient extends RiskReportRuntimeRedisClient,
> extends CreateRiskReportProductionRuntimeBaseDependencies {
  readonly redisTransport: RiskReportRedisTransport<TClient>;
}

export type CreateRiskReportProductionRuntimeDependencies<
  TClient extends RiskReportRuntimeRedisClient = Redis,
> =
  | CreateRiskReportProductionRuntimeDefaultDependencies
  | CreateRiskReportProductionRuntimeCustomTransportDependencies<TClient>;

export interface RiskReportRedisReadinessSummary {
  readonly aborted: boolean;
  readonly standardRedisReady: boolean;
  readonly riskReportRateLimitRedisReady: boolean;
  readonly riskReportAiRedisReady: boolean;
}

export interface RiskReportProductionRuntime<TClient extends RiskReportRuntimeRedisClient = Redis> {
  readonly admission: RiskReportAdmissionController;
  readonly provider: RiskReportProvider;
  readonly quotaStore: RiskReportQuotaStore;
  readonly cacheStore: RiskReportCacheStore;
  readonly service: RiskReportService;
  readonly rateLimitStore: InspectedRedisRateLimitStore;
  readonly rateLimitStoreConfig: RateLimitStoreConfig;
  readonly riskReportRateLimitRedis: TClient;
  readonly riskReportAiRedis: TClient;
  /**
   * Concurrently attaches readiness observers, initiates lazy connections for both dedicated
   * risk-report Redis clients (when still in `'wait'` and shutdown has not started), and observes
   * readiness alongside standard API Redis under one bounded timeout. Never blocks ordinary API
   * startup on AI Redis unavailability.
   */
  readonly waitForRedisReadiness: (timeoutMs: number) => Promise<RiskReportRedisReadinessSummary>;
}

const DEFAULT_PRODUCTION_REDIS_TRANSPORT: RiskReportRedisTransport<Redis> = {
  createClient: createFastFailRedisClient,
  connect: (client) => client.connect(),
  waitForReady: waitForRedisReady,
  closeConfirmed: closeRedisClientConfirmed,
};

function isLifecycleStopping(lifecycle: RiskReportRuntimeLifecycle): boolean {
  return lifecycle.shutdownSignal.aborted || lifecycle.isShuttingDown() || lifecycle.isFatal();
}

function isClientAtTerminalEnd(client: ConfirmedClosableRedisClient): boolean {
  return client.status === 'end';
}

function createConfirmedCloserForRole<TClient extends RiskReportRuntimeRedisClient>(params: {
  readonly client: TClient;
  readonly inspectors: readonly OutstandingCommandsInspector[];
  readonly expectedInspectorCount: number;
  readonly closeConfirmed: (
    client: TClient,
    options: CloseRedisClientConfirmedOptions,
  ) => Promise<ConfirmedRedisCloseResult>;
  readonly closeTimeoutMs?: number;
}): () => Promise<ConfirmedRedisCloseResult> {
  return async (): Promise<ConfirmedRedisCloseResult> => {
    const boundInspectors = [...params.inspectors];
    const closeResult = await params.closeConfirmed(params.client, {
      ...(params.closeTimeoutMs !== undefined ? { timeoutMs: params.closeTimeoutMs } : {}),
      ...(boundInspectors.length > 0 ? { getOutstandingCommands: boundInspectors } : {}),
    });

    // Truthful partial-initialization accounting: never fabricate zero counts or report
    // `outstandingVerified: true` unless every expected store inspector was actually bound.
    if (
      boundInspectors.length !== params.expectedInspectorCount ||
      !closeResult.outstandingVerified ||
      closeResult.inspectorCount !== params.expectedInspectorCount
    ) {
      return {
        ...closeResult,
        outstandingVerified: false,
        inspectorCount: boundInspectors.length,
      };
    }

    return closeResult;
  };
}

/**
 * Cleans up a freshly constructed lazy (`status === 'wait'`) client if `addConfirmedRedisCloser()`
 * fails before lifecycle ownership is established. Never swallows disconnect failures or unconfirmed
 * non-terminal state; propagates an `AggregateError` preserving both causes.
 */
function closeUnregisteredClientOrThrow(
  client: ConfirmedClosableRedisClient,
  registrationErr: unknown,
): never {
  let disconnectErr: unknown;
  let disconnectThrew = false;

  if (!isClientAtTerminalEnd(client)) {
    try {
      client.disconnect(false);
    } catch (err) {
      disconnectThrew = true;
      disconnectErr = err;
    }
  }

  if (disconnectThrew) {
    throw new AggregateError(
      [registrationErr, disconnectErr],
      'Failed to register confirmed Redis closer and failed to disconnect unregistered client.',
      { cause: registrationErr },
    );
  }

  if (!isClientAtTerminalEnd(client)) {
    throw new AggregateError(
      [
        registrationErr,
        new Error('Unregistered Redis client did not reach terminal end status on disconnect.'),
      ],
      'Failed to register confirmed Redis closer and could not confirm unregistered client closure.',
      { cause: registrationErr },
    );
  }

  throw registrationErr;
}

function startReadinessObserver(fn: () => Promise<void>): Promise<void> {
  try {
    return Promise.resolve(fn());
  } catch (err) {
    return Promise.reject(
      err instanceof Error ? err : new Error('Redis readiness wait failed synchronously.'),
    );
  }
}

function buildRiskReportProductionRuntime<TClient extends RiskReportRuntimeRedisClient>(
  deps: CreateRiskReportProductionRuntimeBaseDependencies,
  transport: RiskReportRedisTransport<TClient>,
): RiskReportProductionRuntime<TClient> {
  const createAdmission =
    deps.factories?.createAdmissionController ?? createRiskReportAdmissionController;
  const createRateLimitStore =
    deps.factories?.createRateLimitStore ?? createInspectedRedisRateLimitStore;
  const createQuotaStore = deps.factories?.createQuotaStore ?? createRedisRiskReportQuotaStore;
  const createCacheStore = deps.factories?.createCacheStore ?? createRedisRiskReportCacheStore;
  const createProvider = deps.factories?.createProvider ?? createGeminiRiskReportProvider;
  const createService = deps.factories?.createService ?? createRiskReportService;
  const closeConfirmed = transport.closeConfirmed ?? closeRedisClientConfirmed;

  // 1. Admission controller with deployment-mode concurrency and immediate shutdown abort hook
  const admission = createAdmission({
    maxConcurrent: deps.env.RUN_EMBEDDED_WORKER
      ? DEFAULT_EMBEDDED_RISK_REPORT_CONCURRENCY
      : DEFAULT_STANDALONE_RISK_REPORT_CONCURRENCY,
  });

  const stopAndAbortAdmission = (): void => {
    admission.stop();
    admission.abortActive();
  };

  if (isLifecycleStopping(deps.lifecycle)) {
    stopAndAbortAdmission();
  } else {
    deps.lifecycle.shutdownSignal.addEventListener('abort', stopAndAbortAdmission, { once: true });
  }

  // 2. Dedicated risk-report public IP rate-limit Redis client (lazyConnect until ownership + stores succeed)
  const rateLimitInspectors: OutstandingCommandsInspector[] = [];
  const riskReportRateLimitRedis = transport.createClient({
    redisUrl: deps.env.REDIS_URL,
    logger: deps.logger,
    lazyConnect: true,
    reconnect: true,
    commandPolicy: 'risk-report',
  });
  if (Object.is(riskReportRateLimitRedis, deps.standardRedis)) {
    throw new RangeError(
      'riskReportRateLimitRedis must be a dedicated client distinct from standardRedis.',
    );
  }
  try {
    deps.lifecycle.addConfirmedRedisCloser(
      'risk_report_rate_limit_redis',
      createConfirmedCloserForRole({
        client: riskReportRateLimitRedis,
        inspectors: rateLimitInspectors,
        expectedInspectorCount: EXPECTED_RATE_LIMIT_INSPECTOR_COUNT,
        closeConfirmed,
        ...(deps.confirmedCloseTimeoutMs !== undefined
          ? { closeTimeoutMs: deps.confirmedCloseTimeoutMs }
          : {}),
      }),
    );
  } catch (err) {
    closeUnregisteredClientOrThrow(riskReportRateLimitRedis, err);
  }

  const rateLimitStore = createRateLimitStore({
    client: deps.standardRedis,
    riskReportClient: riskReportRateLimitRedis,
    logger: deps.logger,
    ...(deps.nowMs !== undefined ? { nowMs: deps.nowMs } : {}),
  });
  rateLimitInspectors.push(() => rateLimitStore.getRiskReportOutstandingCommands());
  const rateLimitStoreConfig = createRedisRateLimitStoreConfig(rateLimitStore.storeCtor);

  // 3. Dedicated risk-report AI Redis client shared strictly by quota + cache (2 bound inspectors)
  const aiInspectors: OutstandingCommandsInspector[] = [];
  const riskReportAiRedis = transport.createClient({
    redisUrl: deps.env.REDIS_URL,
    logger: deps.logger,
    lazyConnect: true,
    reconnect: true,
    commandPolicy: 'risk-report',
  });
  if (
    Object.is(riskReportAiRedis, deps.standardRedis) ||
    Object.is(riskReportAiRedis, riskReportRateLimitRedis)
  ) {
    throw new RangeError(
      'riskReportAiRedis must be a dedicated client distinct from standardRedis and riskReportRateLimitRedis.',
    );
  }
  try {
    deps.lifecycle.addConfirmedRedisCloser(
      'risk_report_ai_redis',
      createConfirmedCloserForRole({
        client: riskReportAiRedis,
        inspectors: aiInspectors,
        expectedInspectorCount: EXPECTED_AI_INSPECTOR_COUNT,
        closeConfirmed,
        ...(deps.confirmedCloseTimeoutMs !== undefined
          ? { closeTimeoutMs: deps.confirmedCloseTimeoutMs }
          : {}),
      }),
    );
  } catch (err) {
    closeUnregisteredClientOrThrow(riskReportAiRedis, err);
  }

  const quotaStore = createQuotaStore({
    client: riskReportAiRedis,
    ...(deps.nowMs !== undefined ? { nowMs: deps.nowMs } : {}),
  });
  aiInspectors.push(() => quotaStore.getOutstandingCommands());

  const cacheStore = createCacheStore({
    client: riskReportAiRedis,
    ...(deps.nowMs !== undefined ? { nowMs: deps.nowMs } : {}),
  });
  aiInspectors.push(() => cacheStore.getOutstandingCommands());

  // 4. Optional Gemini REST provider (zero startup network I/O; preserves missing-config semantics)
  const provider = createProvider({
    apiKey: deps.env.GEMINI_API_KEY,
    model: deps.env.GEMINI_MODEL,
    ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.nowMs !== undefined ? { nowMs: deps.nowMs } : {}),
  });

  // 5. Risk-report orchestration service reusing the shared GraphQueryRepository/EvidenceRepository
  const service = createService({
    repository: deps.repository,
    provider,
    admission,
    quotaStore,
    cache: cacheStore,
    logger: deps.logger,
    defaultHubThreshold: deps.env.HUB_THRESHOLD,
    ...(deps.now !== undefined ? { now: deps.now } : {}),
    ...(deps.nowMs !== undefined ? { nowMs: deps.nowMs } : {}),
  });

  const redisTarget = sanitizeRedisTarget(deps.env.REDIS_URL);

  const initiateLazyConnectIfWaiting = (client: TClient): void => {
    if (client.status !== 'wait' || isLifecycleStopping(deps.lifecycle)) {
      return;
    }
    try {
      if (transport.connect !== undefined) {
        void Promise.resolve(transport.connect(client)).catch(() => undefined);
      } else if (client.connect !== undefined) {
        void Promise.resolve(client.connect()).catch(() => undefined);
      }
    } catch {
      // Synchronous connect failures surface through waitForReady / degraded startup handling
    }
  };

  const waitForRedisReadiness = async (
    timeoutMs: number,
  ): Promise<RiskReportRedisReadinessSummary> => {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_READINESS_TIMEOUT_MS) {
      throw new RangeError(
        `timeoutMs must be an integer between 1 and ${String(MAX_READINESS_TIMEOUT_MS)}.`,
      );
    }

    if (isLifecycleStopping(deps.lifecycle)) {
      return {
        aborted: true,
        standardRedisReady: false,
        riskReportRateLimitRedisReady: false,
        riskReportAiRedisReady: false,
      };
    }

    // Attach all readiness observers synchronously BEFORE initiating lazy connect() so
    // immediate ready/error/end transitions cannot be missed.
    const standardWait = startReadinessObserver(() => deps.waitForStandardRedisReady(timeoutMs));
    const rateLimitWait = startReadinessObserver(() =>
      transport.waitForReady(riskReportRateLimitRedis, timeoutMs),
    );
    const aiWait = startReadinessObserver(() =>
      transport.waitForReady(riskReportAiRedis, timeoutMs),
    );

    initiateLazyConnectIfWaiting(riskReportRateLimitRedis);
    initiateLazyConnectIfWaiting(riskReportAiRedis);

    const allSettledPromise = Promise.allSettled([standardWait, rateLimitWait, aiWait]);

    const raceOutcome = await new Promise<
      | { readonly kind: 'aborted' }
      | {
          readonly kind: 'settled';
          readonly results: readonly [
            PromiseSettledResult<void>,
            PromiseSettledResult<void>,
            PromiseSettledResult<void>,
          ];
        }
    >((resolve) => {
      const waitState = { done: false };

      const cleanup = (): void => {
        deps.lifecycle.shutdownSignal.removeEventListener('abort', onShutdownAbort);
      };

      const onShutdownAbort = (): void => {
        if (waitState.done) {
          return;
        }
        waitState.done = true;
        cleanup();
        resolve({ kind: 'aborted' });
      };

      if (isLifecycleStopping(deps.lifecycle)) {
        waitState.done = true;
        resolve({ kind: 'aborted' });
        return;
      }

      deps.lifecycle.shutdownSignal.addEventListener('abort', onShutdownAbort, { once: true });

      void allSettledPromise.then((results) => {
        if (waitState.done) {
          return;
        }
        waitState.done = true;
        cleanup();
        resolve({ kind: 'settled', results });
      });
    });

    if (raceOutcome.kind === 'aborted' || isLifecycleStopping(deps.lifecycle)) {
      return {
        aborted: true,
        standardRedisReady: false,
        riskReportRateLimitRedisReady: false,
        riskReportAiRedisReady: false,
      };
    }

    const [standardRes, rateLimitRes, aiRes] = raceOutcome.results;

    if (standardRes.status === 'fulfilled') {
      deps.logger.info({ redisTarget }, 'API Redis client ready');
    } else {
      deps.logger.warn(
        {
          redisTarget,
          err:
            standardRes.reason instanceof Error
              ? standardRes.reason.message
              : String(standardRes.reason),
        },
        'Redis unavailable at startup; starting API in degraded mode',
      );
    }

    if (rateLimitRes.status === 'fulfilled') {
      deps.logger.info(
        { redisTarget, role: 'risk_report_rate_limit_redis' },
        'Risk-report rate-limit Redis client ready',
      );
    } else {
      deps.logger.warn(
        { redisTarget, role: 'risk_report_rate_limit_redis' },
        'Risk-report rate-limit Redis unavailable at startup; risk-report rate limiting will fail closed until connected',
      );
    }

    if (aiRes.status === 'fulfilled') {
      deps.logger.info(
        { redisTarget, role: 'risk_report_ai_redis' },
        'Risk-report AI Redis client ready',
      );
    } else {
      deps.logger.warn(
        { redisTarget, role: 'risk_report_ai_redis' },
        'Risk-report AI Redis unavailable at startup; risk-report quota will fail closed and cache will fail open until connected',
      );
    }

    return {
      aborted: false,
      standardRedisReady: standardRes.status === 'fulfilled',
      riskReportRateLimitRedisReady: rateLimitRes.status === 'fulfilled',
      riskReportAiRedisReady: aiRes.status === 'fulfilled',
    };
  };

  return {
    admission,
    provider,
    quotaStore,
    cacheStore,
    service,
    rateLimitStore,
    rateLimitStoreConfig,
    riskReportRateLimitRedis,
    riskReportAiRedis,
    waitForRedisReadiness,
  };
}

/**
 * Constructs and registers the production AI risk-report runtime (admission controller,
 * two dedicated `'risk-report'` policy Redis clients with lazy connection and immediate
 * confirmed-close ownership, inspected rate-limit store, quota store, cache store, optional
 * Gemini provider, and risk-report service). Pure at import time; performs zero network I/O.
 */
export function createRiskReportProductionRuntime(
  deps: CreateRiskReportProductionRuntimeDefaultDependencies,
): RiskReportProductionRuntime;
export function createRiskReportProductionRuntime<TClient extends RiskReportRuntimeRedisClient>(
  deps: CreateRiskReportProductionRuntimeCustomTransportDependencies<TClient>,
): RiskReportProductionRuntime<TClient>;
export function createRiskReportProductionRuntime<
  TClient extends RiskReportRuntimeRedisClient = Redis,
>(
  deps: CreateRiskReportProductionRuntimeDependencies<TClient>,
): RiskReportProductionRuntime<TClient> | RiskReportProductionRuntime {
  if (deps.redisTransport !== undefined) {
    return buildRiskReportProductionRuntime(deps, deps.redisTransport);
  }
  return buildRiskReportProductionRuntime(deps, DEFAULT_PRODUCTION_REDIS_TRANSPORT);
}
