import type { Logger } from '@archon/shared';
import type {
  FastifyRateLimitOptions,
  FastifyRateLimitStore,
  FastifyRateLimitStoreCtor,
} from '@fastify/rate-limit';
import { z } from 'zod';
import {
  createRiskReportRateLimitUnavailableError,
  extractRateLimitRouteScope,
} from './rate-limit.js';

export const DEFAULT_RATE_LIMIT_KEY_PREFIX = 'archon:rl:ingest:' as const;
export const DEFAULT_GRAPH_RATE_LIMIT_KEY_PREFIX = 'archon:rl:graph:' as const;
export const DEFAULT_RISK_REPORT_RATE_LIMIT_KEY_PREFIX = 'archon:rl:risk-report:' as const;

export const DEFAULT_RISK_REPORT_RATE_LIMIT_TIMEOUT_MS = 500 as const;
export const MAX_RISK_REPORT_RATE_LIMIT_TIMEOUT_MS = 5_000 as const;
export const DEFAULT_RISK_REPORT_RATE_LIMIT_MAX_OUTSTANDING = 8 as const;
export const MAX_RISK_REPORT_RATE_LIMIT_OUTSTANDING = 64 as const;

const DEFAULT_FALLBACK_TIME_WINDOW_MS = 60 * 60 * 1000;

/**
 * Atomic single-command Lua script modelled on @fastify/rate-limit's built-in RedisStore:
 * - Increments counter for KEYS[1]
 * - Sets PEXPIRE on first hit (or heals a missing TTL if PTTL < 0)
 * - Returns [current, ttlMs]
 */
export const RATE_LIMIT_INCR_LUA = [
  "local current = redis.call('INCR', KEYS[1])",
  'if current == 1 then',
  "  redis.call('PEXPIRE', KEYS[1], ARGV[1])",
  '  return { current, tonumber(ARGV[1]) }',
  'end',
  "local ttl = redis.call('PTTL', KEYS[1])",
  'if ttl < 0 then',
  "  redis.call('PEXPIRE', KEYS[1], ARGV[1])",
  '  ttl = tonumber(ARGV[1])',
  'end',
  'return { current, ttl }',
].join('\n');

/**
 * Minimal structural Redis client contract satisfied directly by ioredis without casts or `any`.
 */
export interface RedisRateLimitClient {
  readonly status: string;
  eval(script: string, numberOfKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

export interface CreateRedisRateLimitStoreOptions {
  readonly client: RedisRateLimitClient;
  /**
   * Optional dedicated risk-report-policy Redis client used exclusively by the
   * `POST /api/v1/repos/:repoId/nodes/:nodeId/risk-report` rate-limit bucket.
   * When supplied, risk-report rate limiting never falls back to `client`.
   * Omitting this field preserves backward compatibility for existing test callers.
   */
  readonly riskReportClient?: RedisRateLimitClient;
  readonly keyPrefix?: string;
  readonly graphKeyPrefix?: string;
  readonly riskReportKeyPrefix?: string;
  /** Bounded operation deadline in ms for risk-report rate-limit Redis calls (default 500, max 5000). */
  readonly riskReportTimeoutMs?: number;
  /** Bounded unresolved Redis command ceiling shared across risk-report child stores (default 8, max 64). */
  readonly riskReportMaxOutstandingCommands?: number;
  /** Optional monotonic clock in ms for deterministic timeout tests (defaults to `performance.now`). */
  readonly nowMs?: () => number;
  readonly logger: Pick<Logger, 'warn'>;
}

export interface CreateInspectedRedisRateLimitStoreOptions extends CreateRedisRateLimitStoreOptions {
  /** Required dedicated risk-report-policy Redis client distinct from the standard `client`. */
  readonly riskReportClient: RedisRateLimitClient;
}

export interface InspectedRedisRateLimitStore {
  readonly storeCtor: FastifyRateLimitStoreCtor;
  readonly getRiskReportOutstandingCommands: () => number;
}

const evalResultSchema = z.tuple([z.number().int().nonnegative(), z.number().int()]);

const positiveSafeIntSchema = z.number().int().min(1).refine(Number.isSafeInteger);
const nonNegativeSafeIntSchema = z.number().int().min(0).refine(Number.isSafeInteger);
const riskReportEvalResultSchema = z.tuple([positiveSafeIntSchema, nonNegativeSafeIntSchema]);

type StoreIncrCallback = (error: Error | null, result?: { current: number; ttl: number }) => void;

interface RiskReportOutstandingState {
  outstandingCommands: number;
}

interface InternalStoreDeps {
  readonly client: RedisRateLimitClient;
  readonly riskReportClient: RedisRateLimitClient;
  readonly basePrefix: string;
  readonly graphPrefix: string;
  readonly riskReportPrefix: string;
  readonly riskReportTimeoutMs: number;
  readonly riskReportMaxOutstandingCommands: number;
  readonly riskReportState: RiskReportOutstandingState;
  readonly nowMs: () => number;
  readonly logger: Pick<Logger, 'warn'>;
}

function validateBoundedInt(name: string, value: number, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer between ${String(min)} and ${String(max)}.`);
  }
  return value;
}

class RedisRateLimitStoreInstance implements FastifyRateLimitStore {
  constructor(
    protected readonly deps: InternalStoreDeps,
    protected readonly routeScope: string,
    protected readonly isGraphReadBucket: boolean,
    protected readonly isRiskReportBucket: boolean,
    protected readonly defaultTimeWindowMs: number,
  ) {}

  incr(key: string, callback: StoreIncrCallback, timeWindow?: number, _max?: number): void {
    const windowMs =
      typeof timeWindow === 'number' && Number.isFinite(timeWindow) && timeWindow > 0
        ? Math.trunc(timeWindow)
        : this.defaultTimeWindowMs;

    if (this.isRiskReportBucket) {
      this.incrRiskReport(key, callback, windowMs);
      return;
    }

    if (this.deps.client.status !== 'ready') {
      const notReadyErr = new Error(
        `Redis rate-limit client is not ready (status: ${this.deps.client.status}).`,
      );
      this.deps.logger.warn(
        { redisStatus: this.deps.client.status, routeScope: this.routeScope },
        'Redis rate-limit store unavailable; failing open via skipOnError',
      );
      callback(notReadyErr);
      return;
    }

    // All 5 graph-read routes (GET & HEAD) share one Redis key per IP (`archon:rl:graph:<ip>`).
    // Ingestion routes preserve exact existing key construction (`archon:rl:ingest:POST:/api/v1/repos:<ip>`).
    const redisKey = this.isGraphReadBucket
      ? `${this.deps.graphPrefix}${key}`
      : `${this.deps.basePrefix}${this.routeScope}:${key}`;

    this.deps.client
      .eval(RATE_LIMIT_INCR_LUA, 1, redisKey, windowMs)
      .then((rawResult: unknown) => {
        const parsed = evalResultSchema.safeParse(rawResult);
        if (!parsed.success) {
          const invalidErr = new Error('Redis rate-limit Lua script returned unexpected payload.');
          this.deps.logger.warn(
            { routeScope: this.routeScope },
            'Invalid Redis rate-limit response; failing open via skipOnError',
          );
          callback(invalidErr);
          return;
        }

        const [current, rawTtl] = parsed.data;
        callback(null, { current, ttl: Math.max(0, rawTtl) });
      })
      .catch((err: unknown) => {
        const error =
          err instanceof Error
            ? err
            : new Error('Redis rate-limit evaluation failed.', { cause: err });
        this.deps.logger.warn(
          { err: error.message, routeScope: this.routeScope },
          'Redis rate-limit store error; failing open via skipOnError',
        );
        callback(error);
      });
  }

  /**
   * Isolated fail-closed, bounded-deadline, bounded-outstanding-command boundary for
   * `POST /api/v1/repos/:repoId/nodes/:nodeId/risk-report`. Uses `deps.riskReportClient`
   * exclusively, never logs raw Redis diagnostics, never retries, enforces one absolute
   * monotonic deadline across dispatch and waiting, and retains outstanding-command
   * accounting until the underlying Redis promise settles.
   */
  private incrRiskReport(key: string, callback: StoreIncrCallback, windowMs: number): void {
    const callbackState = { invoked: false };
    const invokeOnce = (error: Error | null, result?: { current: number; ttl: number }): void => {
      if (callbackState.invoked) {
        return;
      }
      callbackState.invoked = true;
      callback(error, result);
    };

    const failClosed = (reason: string): void => {
      if (callbackState.invoked) {
        return;
      }
      try {
        this.deps.logger.warn(
          { routeScope: this.routeScope, reason },
          'Redis risk-report rate-limit store unavailable; failing closed',
        );
      } catch {
        // Logger failures must never prevent the fail-closed callback from completing
      }
      invokeOnce(createRiskReportRateLimitUnavailableError());
    };

    const clockState: { lastReading: number | null } = { lastReading: null };
    const readMonotonicClock = (): number | null => {
      let value: number;
      try {
        value = this.deps.nowMs();
      } catch {
        return null;
      }
      if (!Number.isFinite(value)) {
        return null;
      }
      if (clockState.lastReading !== null && value < clockState.lastReading) {
        return null;
      }
      clockState.lastReading = value;
      return value;
    };

    if (!Number.isSafeInteger(windowMs) || windowMs < 1) {
      failClosed('invalid_window');
      return;
    }

    const rrClient = this.deps.riskReportClient;
    if (rrClient.status !== 'ready') {
      failClosed('client_not_ready');
      return;
    }

    if (
      this.deps.riskReportState.outstandingCommands >= this.deps.riskReportMaxOutstandingCommands
    ) {
      failClosed('outstanding_capacity_exhausted');
      return;
    }

    const startNow = readMonotonicClock();
    if (startNow === null) {
      failClosed('invalid_clock');
      return;
    }
    const deadlineMs = startNow + this.deps.riskReportTimeoutMs;
    if (!Number.isFinite(deadlineMs) || deadlineMs <= startNow) {
      failClosed('invalid_clock');
      return;
    }
    const redisKey = `${this.deps.riskReportPrefix}${key}`;

    this.deps.riskReportState.outstandingCommands += 1;
    const outstandingState = { released: false };
    const releaseOutstandingOnce = (): void => {
      if (!outstandingState.released) {
        outstandingState.released = true;
        this.deps.riskReportState.outstandingCommands = Math.max(
          0,
          this.deps.riskReportState.outstandingCommands - 1,
        );
      }
    };

    let evalPromise: Promise<unknown>;
    try {
      evalPromise = Promise.resolve(rrClient.eval(RATE_LIMIT_INCR_LUA, 1, redisKey, windowMs));
    } catch {
      releaseOutstandingOnce();
      failClosed('sync_eval_error');
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const clearDeadlineTimer = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    // Always observe the dispatched promise so outstanding accounting and late rejections
    // remain tracked even if the operation deadline already elapsed during eval() dispatch.
    void evalPromise
      .then(
        (rawResult: unknown) => {
          releaseOutstandingOnce();
          clearDeadlineTimer();
          if (callbackState.invoked) {
            return;
          }
          let validated: { readonly current: number; readonly ttl: number };
          try {
            const settledNow = readMonotonicClock();
            if (settledNow === null) {
              failClosed('invalid_clock');
              return;
            }
            if (settledNow >= deadlineMs) {
              failClosed('timeout');
              return;
            }
            if (!Array.isArray(rawResult) || rawResult.length !== 2) {
              failClosed('invalid_response');
              return;
            }
            const parsed = riskReportEvalResultSchema.safeParse(rawResult);
            if (!parsed.success) {
              failClosed('invalid_response');
              return;
            }
            const [current, ttl] = parsed.data;
            if (ttl > windowMs) {
              failClosed('invalid_response');
              return;
            }
            validated = { current, ttl };
          } catch {
            failClosed('invalid_response');
            return;
          }
          const authorizationNow = readMonotonicClock();
          if (authorizationNow === null) {
            failClosed('invalid_clock');
            return;
          }
          if (authorizationNow >= deadlineMs) {
            failClosed('timeout');
            return;
          }
          invokeOnce(null, { current: validated.current, ttl: validated.ttl });
        },
        () => {
          releaseOutstandingOnce();
          clearDeadlineTimer();
          if (callbackState.invoked) {
            return;
          }
          failClosed('eval_rejected');
        },
      )
      .catch(() => {
        releaseOutstandingOnce();
        clearDeadlineTimer();
        failClosed('settlement_error');
      });

    const afterDispatchNow = readMonotonicClock();
    if (afterDispatchNow === null) {
      failClosed('invalid_clock');
      return;
    }
    const remainingMs = deadlineMs - afterDispatchNow;
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
      failClosed('timeout');
      return;
    }

    const clampedDelayMs = Math.min(remainingMs, this.deps.riskReportTimeoutMs);
    timer = setTimeout(
      () => {
        timer = undefined;
        failClosed('timeout');
      },
      Math.max(1, Math.ceil(clampedDelayMs)),
    );
    timer.unref();
  }

  child(routeOptions: Parameters<FastifyRateLimitStore['child']>[0]): FastifyRateLimitStore {
    const extracted = extractRateLimitRouteScope(routeOptions);
    const nextWindow = extracted.timeWindowMs ?? this.defaultTimeWindowMs;
    return new RedisRateLimitStoreInstance(
      this.deps,
      extracted.scope,
      extracted.isGraphRead,
      extracted.isRiskReport,
      nextWindow,
    );
  }
}

function buildRedisRateLimitStore(
  options: CreateRedisRateLimitStoreOptions,
): InspectedRedisRateLimitStore {
  const basePrefix = options.keyPrefix ?? DEFAULT_RATE_LIMIT_KEY_PREFIX;
  const graphPrefix =
    options.graphKeyPrefix ??
    (basePrefix === DEFAULT_RATE_LIMIT_KEY_PREFIX
      ? DEFAULT_GRAPH_RATE_LIMIT_KEY_PREFIX
      : `${basePrefix}graph-read:`);
  const riskReportPrefix =
    options.riskReportKeyPrefix ??
    (basePrefix === DEFAULT_RATE_LIMIT_KEY_PREFIX
      ? DEFAULT_RISK_REPORT_RATE_LIMIT_KEY_PREFIX
      : `${basePrefix}risk-report:`);

  const riskReportTimeoutMs = validateBoundedInt(
    'riskReportTimeoutMs',
    options.riskReportTimeoutMs ?? DEFAULT_RISK_REPORT_RATE_LIMIT_TIMEOUT_MS,
    1,
    MAX_RISK_REPORT_RATE_LIMIT_TIMEOUT_MS,
  );
  const riskReportMaxOutstandingCommands = validateBoundedInt(
    'riskReportMaxOutstandingCommands',
    options.riskReportMaxOutstandingCommands ?? DEFAULT_RISK_REPORT_RATE_LIMIT_MAX_OUTSTANDING,
    1,
    MAX_RISK_REPORT_RATE_LIMIT_OUTSTANDING,
  );

  const deps: InternalStoreDeps = {
    client: options.client,
    riskReportClient: options.riskReportClient ?? options.client,
    basePrefix,
    graphPrefix,
    riskReportPrefix,
    riskReportTimeoutMs,
    riskReportMaxOutstandingCommands,
    riskReportState: { outstandingCommands: 0 },
    nowMs: options.nowMs ?? (() => performance.now()),
    logger: options.logger,
  };

  const storeCtor = class ArchonRedisRateLimitStore extends RedisRateLimitStoreInstance {
    constructor(pluginOptions: FastifyRateLimitOptions) {
      const extracted = extractRateLimitRouteScope(pluginOptions);
      super(
        deps,
        extracted.scope,
        extracted.isGraphRead,
        extracted.isRiskReport,
        extracted.timeWindowMs ?? DEFAULT_FALLBACK_TIME_WINDOW_MS,
      );
    }
  };

  return {
    storeCtor,
    getRiskReportOutstandingCommands: () => deps.riskReportState.outstandingCommands,
  };
}

/**
 * Production factory requiring a dedicated `riskReportClient` distinct from the standard
 * rate-limit `client` and returning both the Fastify store constructor and the exact
 * outstanding-command inspector bound to the risk-report bucket.
 */
export function createInspectedRedisRateLimitStore(
  options: CreateInspectedRedisRateLimitStoreOptions,
): InspectedRedisRateLimitStore {
  if (options.riskReportClient === options.client) {
    throw new RangeError(
      'riskReportClient must be a dedicated Redis client distinct from the standard client.',
    );
  }
  return buildRedisRateLimitStore(options);
}

/**
 * Typed factory returning a FastifyRateLimitStoreCtor closed over our fast-fail Redis client.
 * Avoids @fastify/rate-limit's `redis?: any` option completely.
 */
export function createRedisRateLimitStore(
  options: CreateRedisRateLimitStoreOptions,
): FastifyRateLimitStoreCtor {
  return buildRedisRateLimitStore(options).storeCtor;
}
