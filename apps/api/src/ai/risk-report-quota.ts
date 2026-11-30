import { z } from 'zod';
import type { RiskReportProviderAttemptContext } from './risk-report-inference.js';

export const DEFAULT_RISK_REPORT_DAILY_PROVIDER_ATTEMPTS = 200 as const;
export const DEFAULT_RISK_REPORT_QUOTA_KEY_PREFIX = 'archon:quota:ai-risk-report:v1' as const;
export const DEFAULT_RISK_REPORT_QUOTA_NAMESPACE = 'default' as const;
export const DEFAULT_RISK_REPORT_QUOTA_MAX_OUTSTANDING = 8 as const;
export const DEFAULT_RISK_REPORT_QUOTA_RESERVATION_TIMEOUT_MS = 2_000 as const;
export const MAX_RISK_REPORT_QUOTA_DAILY_LIMIT = 100_000 as const;
export const MAX_RISK_REPORT_QUOTA_OUTSTANDING = 64 as const;
export const MAX_RISK_REPORT_QUOTA_RESERVATION_TIMEOUT_MS = 15_000 as const;
export const UTC_DAY_SECONDS = 86_400 as const;

const KEY_PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/;
const NAMESPACE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export type RiskReportQuotaErrorCode =
  | 'AI_QUOTA_EXHAUSTED'
  | 'AI_QUOTA_STORE_UNAVAILABLE'
  | 'AI_QUOTA_REQUEST_CANCELLED'
  | 'AI_QUOTA_TIMEOUT'
  | 'AI_QUOTA_CONFIG_INVALID'
  | 'AI_QUOTA_RESPONSE_INVALID';

const QUOTA_ERROR_MESSAGES: Readonly<Record<RiskReportQuotaErrorCode, string>> = {
  AI_QUOTA_EXHAUSTED:
    'Daily AI risk-report provider attempt allowance has been reached. Please try again after the UTC day reset.',
  AI_QUOTA_STORE_UNAVAILABLE: 'AI risk-report quota store is temporarily unavailable.',
  AI_QUOTA_REQUEST_CANCELLED: 'AI risk-report quota reservation was cancelled.',
  AI_QUOTA_TIMEOUT: 'AI risk-report quota reservation timed out.',
  AI_QUOTA_CONFIG_INVALID: 'AI risk-report quota configuration is invalid.',
  AI_QUOTA_RESPONSE_INVALID: 'AI risk-report quota store returned an invalid state.',
};

/**
 * Sanitized typed error for shared Redis AI provider-attempt quota operations.
 * Never carries raw Redis errors, Lua source, connection URLs, or credentials.
 */
export class RiskReportQuotaError extends Error {
  readonly code: RiskReportQuotaErrorCode;
  readonly retryAfterSec?: number;

  constructor(code: RiskReportQuotaErrorCode, options?: { readonly retryAfterSec?: number }) {
    super(QUOTA_ERROR_MESSAGES[code]);
    this.name = 'RiskReportQuotaError';
    this.code = code;
    if (options?.retryAfterSec !== undefined) {
      this.retryAfterSec = options.retryAfterSec;
    }
  }
}

/**
 * Structural Redis client contract satisfied directly by `ioredis` without casts or `any`.
 *
 * Production transport requirement (to be wired in Batch 7.4C on a long-lived lifecycle-owned
 * connection, never a per-request connection):
 * - `enableOfflineQueue: false`
 * - `autoResendUnfulfilledCommands: false` (ioredis defaults this to `true`; disabling only
 *   `enableOfflineQueue` does NOT prevent automatic resending of previously submitted commands)
 * - `maxRetriesPerRequest: 0`
 * - No application-level retries around quota reservation.
 */
export interface RiskReportQuotaRedisClient {
  readonly status: string;
  eval(script: string, numberOfKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

export interface CreateRedisRiskReportQuotaStoreOptions {
  readonly client: RiskReportQuotaRedisClient;
  /** UTC-day application-wide attempt allowance (default 200). */
  readonly dailyLimit?: number;
  /** Versioned fixed Redis key prefix (default `archon:quota:ai-risk-report:v1`). */
  readonly keyPrefix?: string;
  /** Deployment namespace segment (default `default`). */
  readonly deploymentNamespace?: string;
  /** Maximum concurrent unresolved submitted Redis commands before failing closed (default 8). */
  readonly maxOutstandingCommands?: number;
  /** Default reservation wait ceiling in milliseconds (default 2,000, max 15,000). */
  readonly defaultTimeoutMs?: number;
  /** Optional monotonic clock in milliseconds for deterministic tests (defaults to `performance.now`). */
  readonly nowMs?: () => number;
}

export interface ReserveRiskReportQuotaOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface RiskReportQuotaReservation {
  readonly allowed: true;
  readonly used: number;
  readonly remaining: number;
  readonly limit: number;
  readonly retryAfterSec: number;
  readonly utcDay: number;
}

export interface RiskReportQuotaStore {
  readonly redisKey: string;
  readonly dailyLimit: number;
  readonly maxOutstandingCommands: number;
  readonly getOutstandingCommands: () => number;
  /**
   * Atomically reserves one provider-attempt permit for the current Redis-server UTC day.
   * Fails closed when Redis is not ready, unresolved-command capacity is exhausted, the command
   * errors/times out/cancels, or the stored counter state is invalid. Never refunds uncertain permits.
   */
  readonly reserveAttempt: (
    options?: ReserveRiskReportQuotaOptions,
  ) => Promise<RiskReportQuotaReservation>;
  /**
   * Returns a pre-dispatch hook directly compatible with `RiskReportInferenceInput.onBeforeProviderAttempt`.
   * Charges one permit per outbound provider attempt (attempt 1 and corrective retry attempt 2 separately).
   */
  readonly createPreDispatchHook: () => (
    context: RiskReportProviderAttemptContext,
  ) => Promise<void>;
}

/**
 * Atomic single-key Redis Lua script (Redis 7 effect-based replication supports `TIME` before writes):
 * - Uses one declared fixed hash key `KEYS[1]` with fields `{ day, count }`.
 * - Reads authoritative UTC epoch seconds via `redis.call('TIME')`.
 * - Computes `currentDay = floor(nowSec / 86400)` and absolute `nextResetEpochSec = (currentDay + 1) * 86400`.
 * - Sets expiration strictly via `EXPIREAT` to `nextResetEpochSec` (never a sliding 24h TTL).
 * - Fails closed on wrong key type, missing/extra/invalid fields or invalid absolute expiration (`-3`), or backwards clock skew (`-4`).
 * - Returns `{ status, used, remaining, retryAfterSec, currentDay }`:
 *   - `1` = permitted (`count` incremented by 1, never exceeding `ARGV[1]`)
 *   - `0` = exhausted (`count` unchanged)
 *   - `< 0` = invalid argument / clock / corrupt stored state
 */
export const RISK_REPORT_QUOTA_RESERVE_LUA = [
  'local maxAttempts = tonumber(ARGV[1])',
  'if not maxAttempts or maxAttempts < 1 or maxAttempts > 100000 or math.floor(maxAttempts) ~= maxAttempts then',
  '  return { -1, 0, 0, 0, 0 }',
  'end',
  "local now = redis.call('TIME')",
  'local nowSec = tonumber(now[1])',
  'if not nowSec or nowSec < 0 then',
  '  return { -2, 0, 0, 0, 0 }',
  'end',
  'local daySeconds = 86400',
  'local currentDay = math.floor(nowSec / daySeconds)',
  'local nextResetEpochSec = (currentDay + 1) * daySeconds',
  'local retryAfterSec = nextResetEpochSec - nowSec',
  'if retryAfterSec < 1 then',
  '  retryAfterSec = 1',
  'end',
  "local exists = redis.call('EXISTS', KEYS[1])",
  'if exists == 1 then',
  "  local keyType = redis.call('TYPE', KEYS[1]).ok",
  "  if keyType ~= 'hash' then",
  '    return { -3, 0, 0, retryAfterSec, currentDay }',
  '  end',
  "  local fieldCount = redis.call('HLEN', KEYS[1])",
  '  if fieldCount ~= 2 then',
  '    return { -3, 0, 0, retryAfterSec, currentDay }',
  '  end',
  "  local fields = redis.call('HMGET', KEYS[1], 'day', 'count')",
  '  local rawDay = fields[1]',
  '  local rawCount = fields[2]',
  '  if not rawDay or not rawCount then',
  '    return { -3, 0, 0, retryAfterSec, currentDay }',
  '  end',
  "  if not string.match(rawDay, '^%d+$') or not string.match(rawCount, '^[1-9]%d*$') then",
  '    return { -3, 0, 0, retryAfterSec, currentDay }',
  '  end',
  '  local storedDay = tonumber(rawDay)',
  '  local storedCount = tonumber(rawCount)',
  '  if not storedDay or not storedCount or storedDay > 9007199254740991 or storedCount < 1 or storedCount > 100000 then',
  '    return { -3, 0, 0, retryAfterSec, currentDay }',
  '  end',
  '  if storedDay > currentDay then',
  '    return { -4, storedCount, 0, retryAfterSec, currentDay }',
  '  end',
  // Existing keys must belong to today and have the exact absolute UTC expiration.
  // A missing/shortened/extended expiration or surviving stale key is corrupt state.
  "  local expiration = redis.call('EXPIRETIME', KEYS[1])",
  '  if storedDay ~= currentDay or expiration ~= nextResetEpochSec then',
  '    return { -3, 0, 0, retryAfterSec, currentDay }',
  '  end',
  '  if storedCount >= maxAttempts then',
  '    return { 0, storedCount, 0, retryAfterSec, currentDay }',
  '  end',
  "  local nextCount = redis.call('HINCRBY', KEYS[1], 'count', 1)",
  '  return { 1, nextCount, maxAttempts - nextCount, retryAfterSec, currentDay }',
  'end',
  "redis.call('HSET', KEYS[1], 'day', tostring(currentDay), 'count', '1')",
  "redis.call('EXPIREAT', KEYS[1], nextResetEpochSec)",
  'return { 1, 1, maxAttempts - 1, retryAfterSec, currentDay }',
].join('\n');

const safeIntSchema = z.number().int().refine(Number.isSafeInteger);
const quotaEvalTupleSchema = z.tuple([
  safeIntSchema,
  safeIntSchema,
  safeIntSchema,
  safeIntSchema,
  safeIntSchema,
]);

function validateSafeIntOption(raw: unknown, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < min || raw > max) {
    throw new RiskReportQuotaError('AI_QUOTA_CONFIG_INVALID');
  }
  return raw;
}

function validatePatternOption(raw: unknown, pattern: RegExp): string {
  if (typeof raw !== 'string' || !pattern.test(raw)) {
    throw new RiskReportQuotaError('AI_QUOTA_CONFIG_INVALID');
  }
  return raw;
}

function validateReservationTimeoutMs(raw: unknown, fallbackMs: number): number {
  if (raw === undefined) {
    return fallbackMs;
  }
  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    raw > MAX_RISK_REPORT_QUOTA_RESERVATION_TIMEOUT_MS
  ) {
    throw new RiskReportQuotaError('AI_QUOTA_CONFIG_INVALID');
  }
  return raw;
}

type EvalWaitOutcome =
  | { readonly kind: 'resolved'; readonly raw: unknown }
  | { readonly kind: 'rejected' }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'timeout' };

/**
 * Creates a fail-closed, bounded-outstanding-command shared Redis quota store for Gemini
 * provider attempts. Does not connect, read environment variables, or close its injected client.
 */
export function createRedisRiskReportQuotaStore(
  options: CreateRedisRiskReportQuotaStoreOptions,
): RiskReportQuotaStore {
  const dailyLimit = validateSafeIntOption(
    options.dailyLimit ?? DEFAULT_RISK_REPORT_DAILY_PROVIDER_ATTEMPTS,
    1,
    MAX_RISK_REPORT_QUOTA_DAILY_LIMIT,
  );
  const keyPrefix = validatePatternOption(
    options.keyPrefix ?? DEFAULT_RISK_REPORT_QUOTA_KEY_PREFIX,
    KEY_PREFIX_RE,
  );
  const deploymentNamespace = validatePatternOption(
    options.deploymentNamespace ?? DEFAULT_RISK_REPORT_QUOTA_NAMESPACE,
    NAMESPACE_RE,
  );
  const maxOutstandingCommands = validateSafeIntOption(
    options.maxOutstandingCommands ?? DEFAULT_RISK_REPORT_QUOTA_MAX_OUTSTANDING,
    1,
    MAX_RISK_REPORT_QUOTA_OUTSTANDING,
  );
  const defaultTimeoutMs = validateSafeIntOption(
    options.defaultTimeoutMs ?? DEFAULT_RISK_REPORT_QUOTA_RESERVATION_TIMEOUT_MS,
    1,
    MAX_RISK_REPORT_QUOTA_RESERVATION_TIMEOUT_MS,
  );

  const redisKey = `${keyPrefix}:${deploymentNamespace}`;
  const client = options.client;
  const nowMs = options.nowMs ?? (() => performance.now());

  let outstandingCommands = 0;

  const assertCallerActive = (signal: AbortSignal | undefined, deadlineMs: number): void => {
    if (signal?.aborted === true) {
      throw new RiskReportQuotaError('AI_QUOTA_REQUEST_CANCELLED');
    }
    if (nowMs() >= deadlineMs) {
      throw new RiskReportQuotaError('AI_QUOTA_TIMEOUT');
    }
  };

  const reserveAttempt = async (
    reserveOptions: ReserveRiskReportQuotaOptions = {},
  ): Promise<RiskReportQuotaReservation> => {
    const timeoutMs = validateReservationTimeoutMs(reserveOptions.timeoutMs, defaultTimeoutMs);
    const signal = reserveOptions.signal;

    if (signal?.aborted === true) {
      throw new RiskReportQuotaError('AI_QUOTA_REQUEST_CANCELLED');
    }
    if (timeoutMs <= 0) {
      throw new RiskReportQuotaError('AI_QUOTA_TIMEOUT');
    }

    const deadlineMs = nowMs() + timeoutMs;

    // Fail closed immediately when the Redis client is not ready or unresolved-command capacity is full.
    if (client.status !== 'ready') {
      throw new RiskReportQuotaError('AI_QUOTA_STORE_UNAVAILABLE');
    }
    if (outstandingCommands >= maxOutstandingCommands) {
      throw new RiskReportQuotaError('AI_QUOTA_STORE_UNAVAILABLE');
    }

    assertCallerActive(signal, deadlineMs);
    outstandingCommands += 1;
    let evalPromise: Promise<unknown>;
    try {
      evalPromise = Promise.resolve(
        client.eval(RISK_REPORT_QUOTA_RESERVE_LUA, 1, redisKey, dailyLimit),
      );
    } catch {
      outstandingCommands = Math.max(0, outstandingCommands - 1);
      throw new RiskReportQuotaError('AI_QUOTA_STORE_UNAVAILABLE');
    }

    // Track unresolved command lifetime independently of caller cancellation/timeout and observe
    // any late rejection so detached promises can never cause unhandled rejections.
    let releasedOutstanding = false;
    const releaseOutstandingOnce = (): void => {
      if (!releasedOutstanding) {
        releasedOutstanding = true;
        outstandingCommands = Math.max(0, outstandingCommands - 1);
      }
    };
    const trackedEvalPromise = evalPromise.then(
      (raw) => {
        releaseOutstandingOnce();
        return { ok: true as const, raw };
      },
      () => {
        releaseOutstandingOnce();
        return { ok: false as const };
      },
    );

    const waitOutcome = await new Promise<EvalWaitOutcome>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (signal !== undefined) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const finish = (outcome: EvalWaitOutcome): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(outcome);
      };

      const onAbort = (): void => {
        finish({ kind: 'cancelled' });
      };

      if (signal?.aborted === true) {
        finish({ kind: 'cancelled' });
        return;
      }

      const remainingBeforeWait = deadlineMs - nowMs();
      if (remainingBeforeWait <= 0) {
        finish({ kind: 'timeout' });
        return;
      }

      if (signal !== undefined) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(
        () => {
          finish({ kind: 'timeout' });
        },
        Math.max(1, Math.ceil(remainingBeforeWait)),
      );
      timer.unref();

      void trackedEvalPromise.then((res) => {
        if (signal?.aborted === true) {
          finish({ kind: 'cancelled' });
          return;
        }
        if (nowMs() >= deadlineMs) {
          finish({ kind: 'timeout' });
          return;
        }
        if (res.ok) {
          finish({ kind: 'resolved', raw: res.raw });
        } else {
          finish({ kind: 'rejected' });
        }
      });
    });

    if (waitOutcome.kind === 'cancelled') {
      throw new RiskReportQuotaError('AI_QUOTA_REQUEST_CANCELLED');
    }
    if (waitOutcome.kind === 'timeout') {
      throw new RiskReportQuotaError('AI_QUOTA_TIMEOUT');
    }

    assertCallerActive(signal, deadlineMs);

    if (waitOutcome.kind === 'rejected') {
      throw new RiskReportQuotaError('AI_QUOTA_STORE_UNAVAILABLE');
    }

    const parsed = quotaEvalTupleSchema.safeParse(waitOutcome.raw);
    if (!parsed.success) {
      throw new RiskReportQuotaError('AI_QUOTA_RESPONSE_INVALID');
    }

    const [statusCode, used, remaining, retryAfterSec, utcDay] = parsed.data;

    if (statusCode === 1) {
      if (
        used < 1 ||
        used > dailyLimit ||
        remaining !== dailyLimit - used ||
        retryAfterSec < 1 ||
        retryAfterSec > UTC_DAY_SECONDS ||
        utcDay < 0
      ) {
        throw new RiskReportQuotaError('AI_QUOTA_RESPONSE_INVALID');
      }
      assertCallerActive(signal, deadlineMs);
      return {
        allowed: true,
        used,
        remaining,
        limit: dailyLimit,
        retryAfterSec,
        utcDay,
      };
    }

    if (statusCode === 0) {
      if (
        used < dailyLimit ||
        remaining !== 0 ||
        retryAfterSec < 1 ||
        retryAfterSec > UTC_DAY_SECONDS ||
        utcDay < 0
      ) {
        throw new RiskReportQuotaError('AI_QUOTA_RESPONSE_INVALID');
      }
      throw new RiskReportQuotaError('AI_QUOTA_EXHAUSTED', { retryAfterSec });
    }

    throw new RiskReportQuotaError('AI_QUOTA_RESPONSE_INVALID');
  };

  const createPreDispatchHook = (): ((
    context: RiskReportProviderAttemptContext,
  ) => Promise<void>) => {
    return async (context: RiskReportProviderAttemptContext): Promise<void> => {
      const effectiveTimeoutMs = Math.min(context.remainingTimeoutMs, defaultTimeoutMs);
      await reserveAttempt({
        signal: context.signal,
        timeoutMs: effectiveTimeoutMs,
      });
    };
  };

  return {
    redisKey,
    dailyLimit,
    maxOutstandingCommands,
    getOutstandingCommands: () => outstandingCommands,
    reserveAttempt,
    createPreDispatchHook,
  };
}
