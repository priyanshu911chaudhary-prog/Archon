import type { Logger } from '@archon/shared';
import { Redis, type RedisOptions } from 'ioredis';

const DEFAULT_REDIS_PORT = 6379;
const FAST_FAIL_MAX_RETRIES_PER_REQUEST = 2;
const RISK_REPORT_MAX_RETRIES_PER_REQUEST = 0;
const FAST_FAIL_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_REDIS_CLOSE_TIMEOUT_MS = 3_000;

export const FAST_FAIL_RECONNECT_BASE_MS = 500;
export const FAST_FAIL_RECONNECT_MAX_MS = 10_000;

export const DEFAULT_CONFIRMED_REDIS_CLOSE_TIMEOUT_MS = 3_000 as const;
export const DEFAULT_CONFIRMED_REDIS_QUIT_TIMEOUT_MS = 1_500 as const;
export const MAX_CONFIRMED_REDIS_CLOSE_TIMEOUT_MS = 30_000 as const;
export const DEFAULT_CONFIRMED_REDIS_POLL_INTERVAL_MS = 10 as const;
export const MAX_CONFIRMED_REDIS_POLL_INTERVAL_MS = 250 as const;

export type FastFailRedisCommandPolicy = 'standard' | 'risk-report';

export type RedisCloseUnconfirmedReason =
  | 'INVALID_CLOSE_CONFIG'
  | 'TERMINAL_STATE_UNCONFIRMED'
  | 'DISCONNECT_FAILED'
  | 'OUTSTANDING_COMMANDS_UNSETTLED'
  | 'INVALID_OUTSTANDING_COUNT'
  | 'OUTSTANDING_INSPECTOR_FAILED';

const REDIS_CLOSE_UNCONFIRMED_MESSAGES: Readonly<Record<RedisCloseUnconfirmedReason, string>> =
  Object.freeze({
    INVALID_CLOSE_CONFIG: 'Confirmed Redis close configuration is invalid.',
    TERMINAL_STATE_UNCONFIRMED:
      'Redis client did not reach terminal end status before the close deadline.',
    DISCONNECT_FAILED: 'Redis client disconnect fallback failed before terminal confirmation.',
    OUTSTANDING_COMMANDS_UNSETTLED:
      'Redis client reached terminal status, but outstanding commands did not settle before the close deadline.',
    INVALID_OUTSTANDING_COUNT:
      'Redis outstanding-command inspector reported an invalid count during close confirmation.',
    OUTSTANDING_INSPECTOR_FAILED:
      'Redis outstanding-command inspector threw during close confirmation.',
  });

/**
 * Sanitized typed error thrown by `closeRedisClientConfirmed()` whenever local terminal `'end'`
 * status or application outstanding-command settlement cannot be verified within the bounded
 * absolute deadline. Never carries raw Redis errors, URLs, credentials, or command arguments.
 */
export class RedisCloseUnconfirmedError extends Error {
  readonly code = 'REDIS_CLOSE_UNCONFIRMED' as const;
  readonly reason: RedisCloseUnconfirmedReason;
  readonly terminalStatusReached: boolean;

  constructor(reason: RedisCloseUnconfirmedReason, terminalStatusReached: boolean) {
    super(REDIS_CLOSE_UNCONFIRMED_MESSAGES[reason]);
    this.name = 'RedisCloseUnconfirmedError';
    this.reason = reason;
    this.terminalStatusReached = terminalStatusReached;
  }
}

export function computeFastFailRetryDelay(times: number): number {
  return Math.min(times * FAST_FAIL_RECONNECT_BASE_MS, FAST_FAIL_RECONNECT_MAX_MS);
}

export class RedisConfigError extends Error {
  readonly code = 'REDIS_CONFIG_ERROR' as const;

  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'RedisConfigError';
  }
}

export interface RedisConnectionConfig {
  readonly host: string;
  readonly port: number;
  readonly username?: string;
  readonly password?: string;
  readonly db?: number;
  readonly tls?: Record<string, never>;
  readonly maxRetriesPerRequest: null;
  readonly enableReadyCheck: false;
}

interface ParsedRedisUrlParts {
  readonly host: string;
  readonly port: number;
  readonly username?: string;
  readonly password?: string;
  readonly db?: number;
  readonly useTls: boolean;
}

function decodeCredentialComponent(raw: string, fieldName: string): string {
  try {
    return decodeURIComponent(raw);
  } catch (err) {
    throw new RedisConfigError(`Invalid percent-encoding in Redis URL ${fieldName}.`, {
      cause: err,
    });
  }
}

function parseRedisUrlParts(redisUrl: string): ParsedRedisUrlParts {
  const trimmed = redisUrl.trim();
  if (trimmed.length === 0) {
    throw new RedisConfigError('REDIS_URL must not be empty.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    throw new RedisConfigError('REDIS_URL is not a valid URL.', { cause: err });
  }

  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new RedisConfigError(
      `REDIS_URL must use redis:// or rediss:// protocol (received ${parsed.protocol}).`,
    );
  }

  if (parsed.hostname.length === 0) {
    throw new RedisConfigError('REDIS_URL must include a hostname.');
  }

  let port = DEFAULT_REDIS_PORT;
  if (parsed.port.length > 0) {
    if (!/^\d+$/.test(parsed.port)) {
      throw new RedisConfigError(`REDIS_URL contains an invalid port: ${parsed.port}`);
    }
    const numericPort = Number.parseInt(parsed.port, 10);
    if (numericPort < 1 || numericPort > 65535) {
      throw new RedisConfigError(`REDIS_URL port out of range (1-65535): ${numericPort}`);
    }
    port = numericPort;
  }

  const username =
    parsed.username.length > 0 ? decodeCredentialComponent(parsed.username, 'username') : undefined;
  const password =
    parsed.password.length > 0 ? decodeCredentialComponent(parsed.password, 'password') : undefined;

  let db: number | undefined;
  if (parsed.pathname.length > 0 && parsed.pathname !== '/') {
    const match = /^\/(\d+)$/.exec(parsed.pathname);
    if (!match?.[1]) {
      throw new RedisConfigError(
        `REDIS_URL database path must be a non-negative integer (received "${parsed.pathname}").`,
      );
    }
    const parsedDb = Number.parseInt(match[1], 10);
    if (!Number.isSafeInteger(parsedDb)) {
      throw new RedisConfigError(`REDIS_URL database index is out of range: ${parsed.pathname}`);
    }
    db = parsedDb;
  }

  return {
    host: parsed.hostname,
    port,
    username,
    password,
    db,
    useTls: parsed.protocol === 'rediss:',
  };
}

function resolveCommandPolicy(rawPolicy: unknown): FastFailRedisCommandPolicy {
  if (rawPolicy === undefined || rawPolicy === 'standard') {
    return 'standard';
  }
  if (rawPolicy === 'risk-report') {
    return 'risk-report';
  }
  throw new RedisConfigError('Invalid Redis commandPolicy configuration.');
}

/**
 * Parses REDIS_URL into a tightly typed plain connection config object for BullMQ
 * Queue/Worker (`maxRetriesPerRequest: null`, `enableReadyCheck: false`).
 * Never passes an ioredis instance to BullMQ and never hardcodes a port.
 */
export function parseBullMqConnectionOptions(redisUrl: string): RedisConnectionConfig {
  const parts = parseRedisUrlParts(redisUrl);

  return {
    host: parts.host,
    port: parts.port,
    ...(parts.username !== undefined ? { username: parts.username } : {}),
    ...(parts.password !== undefined ? { password: parts.password } : {}),
    ...(parts.db !== undefined ? { db: parts.db } : {}),
    ...(parts.useTls ? { tls: {} } : {}),
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  };
}

export interface CreateFastFailRedisClientOptions {
  readonly redisUrl: string;
  readonly logger?: Pick<Logger, 'warn'>;
  readonly lazyConnect?: boolean;
  /**
   * When true, uses capped linear backoff (`Math.min(times * 500, 10_000)`) so long-lived
   * API servers recover after disconnects while keeping `enableOfflineQueue: false`.
   * Defaults to false (`retryStrategy: () => null`).
   */
  readonly reconnect?: boolean;
  /**
   * Explicit command-replay transport policy:
   * - `'standard'` (default): preserves existing health-check/rate-limit behavior
   *   (`enableOfflineQueue: false`, `maxRetriesPerRequest: 2`).
   * - `'risk-report'`: hardened AI quota/cache policy disabling automatic command replay
   *   and Smart Client Handoff (`enableOfflineQueue: false`,
   *   `autoResendUnfulfilledCommands: false`, `maxRetriesPerRequest: 0`,
   *   `reconnectOnError: null`, `enableAutoPipelining: false`,
   *   `maintNotifications: 'disabled'`, and sanitized static error logging).
   */
  readonly commandPolicy?: FastFailRedisCommandPolicy;
}

/**
 * Creates a fast-fail ioredis client for API health checks, rate limiting, AI risk-report
 * quota/cache operations, and integration-test reachability checks (never shared with BullMQ
 * blocking connections).
 */
export function createFastFailRedisClient(options: CreateFastFailRedisClientOptions): Redis {
  const commandPolicy = resolveCommandPolicy(options.commandPolicy);

  let parts: ParsedRedisUrlParts;
  if (commandPolicy === 'risk-report') {
    try {
      parts = parseRedisUrlParts(options.redisUrl);
    } catch {
      throw new RedisConfigError('Invalid Redis URL configuration for risk-report transport.');
    }
  } else {
    parts = parseRedisUrlParts(options.redisUrl);
  }

  const baseOptions: RedisOptions = {
    host: parts.host,
    port: parts.port,
    ...(parts.username !== undefined ? { username: parts.username } : {}),
    ...(parts.password !== undefined ? { password: parts.password } : {}),
    ...(parts.db !== undefined ? { db: parts.db } : {}),
    ...(parts.useTls ? { tls: {} } : {}),
    connectTimeout: FAST_FAIL_CONNECT_TIMEOUT_MS,
    enableOfflineQueue: false,
    lazyConnect: options.lazyConnect ?? false,
    retryStrategy: options.reconnect === true ? computeFastFailRetryDelay : () => null,
  };

  const redisOptions: RedisOptions =
    commandPolicy === 'risk-report'
      ? {
          ...baseOptions,
          maxRetriesPerRequest: RISK_REPORT_MAX_RETRIES_PER_REQUEST,
          autoResendUnfulfilledCommands: false,
          reconnectOnError: null,
          enableAutoPipelining: false,
          maintNotifications: 'disabled',
        }
      : {
          ...baseOptions,
          maxRetriesPerRequest: FAST_FAIL_MAX_RETRIES_PER_REQUEST,
        };

  const client = new Redis(redisOptions);
  const target = `${parts.host}:${parts.port}`;

  if (commandPolicy === 'risk-report') {
    // Always attach an error listener even when no logger is supplied so ioredis does not
    // fall back to printing raw error stacks via silentEmit. Never forward raw error messages.
    client.on('error', () => {
      options.logger?.warn(
        { target, commandPolicy: 'risk-report' },
        'Risk-report Redis client error',
      );
    });
  } else {
    // Attach error listener so an unreachable Redis rejects commands cleanly instead of crashing Node
    client.on('error', (err: Error) => {
      options.logger?.warn({ err: err.message, target }, 'Fast-fail Redis client error');
    });
  }

  return client;
}

/**
 * Resolves once the fast-fail client is connected, or rejects if it cannot connect in time.
 * Needed because enableOfflineQueue is false, so commands sent before connect are rejected.
 */
export async function waitForRedisReady(
  client: Redis,
  timeoutMs: number = FAST_FAIL_CONNECT_TIMEOUT_MS,
): Promise<void> {
  if (client.status === 'ready') {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Redis did not become ready within ${timeoutMs} ms.`));
    }, timeoutMs);
    timer.unref();

    const onReady = (): void => {
      cleanup();
      resolve();
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };
    const onEnd = (): void => {
      cleanup();
      reject(new Error('Redis connection ended before becoming ready.'));
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      client.off('ready', onReady);
      client.off('error', onError);
      client.off('end', onEnd);
    };

    client.once('ready', onReady);
    client.once('error', onError);
    client.once('end', onEnd);
  });
}

/**
 * Closes an ioredis client gracefully via QUIT with a timeout fallback to disconnect().
 */
export interface ClosableRedisClient {
  quit(): Promise<unknown>;
  disconnect(): void;
}

export async function closeRedisClient(
  client: ClosableRedisClient,
  timeoutMs: number = DEFAULT_REDIS_CLOSE_TIMEOUT_MS,
): Promise<void> {
  const quitPromise = client.quit().catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      resolve('timeout');
    }, timeoutMs);
    timer.unref();
  });

  try {
    const outcome = await Promise.race([quitPromise.then(() => 'closed' as const), timeoutPromise]);
    if (outcome === 'timeout') {
      client.disconnect();
    }
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Structural contract satisfied directly by `ioredis` `Redis` instances and deterministic
 * test doubles for confirmed AI Redis termination.
 */
export interface ConfirmedClosableRedisClient {
  readonly status: string;
  quit(): Promise<unknown>;
  disconnect(reconnect?: boolean): void;
  on(event: 'end', listener: () => void): unknown;
  off(event: 'end', listener: () => void): unknown;
}

export type OutstandingCommandsInspector = () => number;

export interface CloseRedisClientConfirmedOptions {
  /** Overall monotonic deadline ceiling in ms across QUIT, fallback disconnect, and settlement (default 3,000, max 30,000). */
  readonly timeoutMs?: number;
  /** Graceful QUIT sub-budget in ms when client is `'ready'` (default `min(1500, floor(timeoutMs / 2))`, must be `1..timeoutMs`). */
  readonly quitGraceMs?: number;
  /** Bounded poll interval in ms while awaiting application outstanding-command settlement after `'end'` (default 10, max 250). */
  readonly pollIntervalMs?: number;
  /**
   * Application store outstanding-command inspectors bound to this client.
   * Production wiring must supply every inspector owned by this transport.
   * When omitted or empty, termination confirms `'end'` status only and reports `outstandingVerified: false`.
   */
  readonly getOutstandingCommands?: readonly OutstandingCommandsInspector[];
}

export interface ConfirmedRedisCloseResult {
  readonly confirmed: true;
  readonly status: 'end';
  readonly method: 'already_closed' | 'quit' | 'disconnect_fallback';
  /** True only when one or more inspectors were supplied and every inspector reported 0 before the deadline. */
  readonly outstandingVerified: boolean;
  readonly inspectorCount: number;
}

function isClientAtTerminalEnd(client: ConfirmedClosableRedisClient): boolean {
  return client.status === 'end';
}

function validateSafeIntRange(raw: unknown, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < min || raw > max) {
    throw new RedisCloseUnconfirmedError('INVALID_CLOSE_CONFIG', false);
  }
  return raw;
}

function validateInspectors(
  raw: readonly OutstandingCommandsInspector[] | undefined,
): readonly OutstandingCommandsInspector[] {
  if (raw === undefined) {
    return [];
  }
  const runtimeRaw: unknown = raw;
  if (!Array.isArray(runtimeRaw)) {
    throw new RedisCloseUnconfirmedError('INVALID_CLOSE_CONFIG', false);
  }
  for (const item of runtimeRaw) {
    if (typeof item !== 'function') {
      throw new RedisCloseUnconfirmedError('INVALID_CLOSE_CONFIG', false);
    }
  }
  return raw;
}

type OutstandingInspectionOutcome =
  | { readonly ok: true; readonly total: number; readonly verified: boolean }
  | {
      readonly ok: false;
      readonly reason: 'INVALID_OUTSTANDING_COUNT' | 'OUTSTANDING_INSPECTOR_FAILED';
    };

function inspectOutstandingCommands(
  inspectors: readonly OutstandingCommandsInspector[],
): OutstandingInspectionOutcome {
  if (inspectors.length === 0) {
    return { ok: true, total: 0, verified: false };
  }
  let total = 0;
  for (const inspector of inspectors) {
    let rawCount: unknown;
    try {
      rawCount = inspector();
    } catch {
      return { ok: false, reason: 'OUTSTANDING_INSPECTOR_FAILED' };
    }
    if (typeof rawCount !== 'number' || !Number.isSafeInteger(rawCount) || rawCount < 0) {
      return { ok: false, reason: 'INVALID_OUTSTANDING_COUNT' };
    }
    total += rawCount;
  }
  return { ok: true, total, verified: true };
}

/**
 * Closes an AI Redis client under one bounded absolute deadline (enforced by BOTH the runtime
 * monotonic `performance.now()` clock AND an independent overall timeout timer) and confirms:
 * 1. Terminal `client.status === 'end'` observed strictly before the overall deadline expires.
 * 2. Zero outstanding application commands across every supplied store inspector observed
 *    strictly before the overall deadline expires.
 *
 * Deadline semantics:
 * - The Phase 1 QUIT grace timer (`quitGraceMs`) triggers fallback to `disconnect(false)` if
 *   terminal `'end'` has not yet been reached; if `'end'` is already observed before the overall
 *   deadline expires, Phase 1 completes as `method: 'quit'` and proceeds to Phase 3.
 * - Overall deadline expiry (`overallTimer`, Phase 2 `fallbackTimer`, or `performance.now() >= deadlineMs`)
 *   NEVER confirms success and always rejects with `RedisCloseUnconfirmedError` (attempting
 *   best-effort nonblocking `disconnect(false)` at most once if still nonterminal).
 *
 * Guarantees & honest boundaries:
 * - Already-`'end'` clients never issue `QUIT` or `disconnect(false)`.
 * - Non-`'ready'` clients (`wait`, `connecting`, `connect`, `reconnecting`, `close`) skip `QUIT`
 *   and invoke `disconnect(false)` directly so lazy clients never initiate a fresh connection.
 * - Every dispatched `QUIT` promise is observed (including late rejections after fallback/timeout).
 * - Standalone concurrent calls are NOT coalesced here; single invocation ownership is enforced
 *   by `WorkerServiceLifecycle`.
 * - Confirming local `'end'` state does NOT prove a previously transmitted Redis mutation was
 *   prevented or rolled back on the remote Redis server.
 */
export async function closeRedisClientConfirmed(
  client: ConfirmedClosableRedisClient,
  options: CloseRedisClientConfirmedOptions = {},
): Promise<ConfirmedRedisCloseResult> {
  const timeoutMs = validateSafeIntRange(
    options.timeoutMs ?? DEFAULT_CONFIRMED_REDIS_CLOSE_TIMEOUT_MS,
    1,
    MAX_CONFIRMED_REDIS_CLOSE_TIMEOUT_MS,
  );
  const defaultQuitGraceMs = Math.min(
    DEFAULT_CONFIRMED_REDIS_QUIT_TIMEOUT_MS,
    Math.max(1, Math.floor(timeoutMs / 2)),
  );
  const quitGraceMs = validateSafeIntRange(options.quitGraceMs ?? defaultQuitGraceMs, 1, timeoutMs);
  const pollIntervalMs = validateSafeIntRange(
    options.pollIntervalMs ?? DEFAULT_CONFIRMED_REDIS_POLL_INTERVAL_MS,
    1,
    MAX_CONFIRMED_REDIS_POLL_INTERVAL_MS,
  );
  const inspectors = validateInspectors(options.getOutstandingCommands);

  const startNow = performance.now();
  const deadlineMs = startNow + timeoutMs;

  const deadlineState: {
    expired: boolean;
    onExpire: (() => void) | null;
  } = {
    expired: false,
    onExpire: null,
  };

  const isOverallExpired = (): boolean => deadlineState.expired;

  const overallTimer = setTimeout(() => {
    deadlineState.expired = true;
    const wake = deadlineState.onExpire;
    deadlineState.onExpire = null;
    wake?.();
  }, timeoutMs);
  overallTimer.unref();

  const getRemainingBudgetMs = (): number => {
    if (isOverallExpired()) {
      return 0;
    }
    const rem = deadlineMs - performance.now();
    if (!Number.isFinite(rem) || rem <= 0) {
      deadlineState.expired = true;
      return 0;
    }
    return rem;
  };

  const disconnectState = { called: false };
  const tryBestEffortDisconnect = (): void => {
    if (disconnectState.called || isClientAtTerminalEnd(client)) {
      return;
    }
    disconnectState.called = true;
    try {
      client.disconnect(false);
    } catch {
      // Best-effort cleanup after deadline expiry; caller propagates the expiry error
    }
  };

  try {
    let closeMethod: ConfirmedRedisCloseResult['method'];

    if (isClientAtTerminalEnd(client)) {
      closeMethod = 'already_closed';
    } else {
      let closedViaQuit = false;

      // Phase 1: Graceful QUIT strictly for 'ready' clients within quitGraceMs (clamped to deadlineMs)
      if (client.status === 'ready') {
        const remainingBeforeQuit = getRemainingBudgetMs();
        if (remainingBeforeQuit <= 0) {
          tryBestEffortDisconnect();
          throw new RedisCloseUnconfirmedError(
            'TERMINAL_STATE_UNCONFIRMED',
            isClientAtTerminalEnd(client),
          );
        }

        const quitDeadlineMs = Math.min(deadlineMs, performance.now() + quitGraceMs);

        let quitObserved: Promise<'resolved' | 'rejected'> | null = null;
        try {
          quitObserved = Promise.resolve(client.quit()).then(
            () => 'resolved' as const,
            () => 'rejected' as const,
          );
        } catch {
          quitObserved = null;
        }

        const remainingAfterQuitDispatch = getRemainingBudgetMs();
        if (remainingAfterQuitDispatch <= 0) {
          tryBestEffortDisconnect();
          throw new RedisCloseUnconfirmedError(
            'TERMINAL_STATE_UNCONFIRMED',
            isClientAtTerminalEnd(client),
          );
        }

        if (quitObserved !== null) {
          if (isClientAtTerminalEnd(client)) {
            closedViaQuit = true;
          } else {
            const graceRemainingMs = Math.min(
              remainingAfterQuitDispatch,
              quitDeadlineMs - performance.now(),
            );
            if (graceRemainingMs > 0) {
              closedViaQuit = await new Promise<boolean>((resolve) => {
                const waitState = { settled: false };
                let graceTimer: ReturnType<typeof setTimeout> | undefined;

                const cleanup = (): void => {
                  if (graceTimer !== undefined) {
                    clearTimeout(graceTimer);
                    graceTimer = undefined;
                  }
                  if (deadlineState.onExpire === onOverallExpire) {
                    deadlineState.onExpire = null;
                  }
                  client.off('end', onEnd);
                };

                const finish = (reachedEndWithinDeadline: boolean): void => {
                  if (waitState.settled) {
                    return;
                  }
                  waitState.settled = true;
                  cleanup();
                  resolve(reachedEndWithinDeadline);
                };

                const onOverallExpire = (): void => {
                  finish(false);
                };

                const onEnd = (): void => {
                  if (!isClientAtTerminalEnd(client)) {
                    return;
                  }
                  finish(getRemainingBudgetMs() > 0);
                };

                deadlineState.onExpire = onOverallExpire;
                client.on('end', onEnd);

                if (isClientAtTerminalEnd(client)) {
                  finish(getRemainingBudgetMs() > 0);
                  return;
                }

                if (isOverallExpired()) {
                  finish(false);
                  return;
                }

                // Grace timer ends the QUIT wait and transitions to disconnect fallback unless
                // terminal 'end' was already reached strictly before the overall deadline.
                graceTimer = setTimeout(
                  () => {
                    graceTimer = undefined;
                    if (!isClientAtTerminalEnd(client)) {
                      finish(false);
                      return;
                    }
                    finish(getRemainingBudgetMs() > 0);
                  },
                  Math.max(1, Math.ceil(Math.min(graceRemainingMs, quitGraceMs))),
                );
                graceTimer.unref();

                void quitObserved.then((outcome) => {
                  if (waitState.settled) {
                    return;
                  }
                  if (isClientAtTerminalEnd(client)) {
                    finish(getRemainingBudgetMs() > 0);
                    return;
                  }
                  // QUIT rejection triggers immediate disconnect fallback;
                  // QUIT resolution alone does NOT confirm terminal 'end' status.
                  if (outcome === 'rejected') {
                    finish(false);
                  }
                });
              });
            }
          }
        }
      }

      if (closedViaQuit && isClientAtTerminalEnd(client)) {
        if (getRemainingBudgetMs() <= 0) {
          throw new RedisCloseUnconfirmedError('TERMINAL_STATE_UNCONFIRMED', true);
        }
        closeMethod = 'quit';
      } else {
        // Phase 2: Disconnect fallback strictly within remaining overall deadline
        closeMethod = 'disconnect_fallback';
        const remainingBeforeFallback = getRemainingBudgetMs();
        if (remainingBeforeFallback <= 0) {
          tryBestEffortDisconnect();
          throw new RedisCloseUnconfirmedError(
            'TERMINAL_STATE_UNCONFIRMED',
            isClientAtTerminalEnd(client),
          );
        }

        const reachedEnd = await new Promise<boolean>((resolve, reject) => {
          const waitState = { settled: false };
          const isSettled = (): boolean => waitState.settled;
          let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

          const cleanup = (): void => {
            if (fallbackTimer !== undefined) {
              clearTimeout(fallbackTimer);
              fallbackTimer = undefined;
            }
            if (deadlineState.onExpire === onOverallExpire) {
              deadlineState.onExpire = null;
            }
            client.off('end', onEnd);
          };

          const finish = (ok: boolean): void => {
            if (isSettled()) {
              return;
            }
            waitState.settled = true;
            cleanup();
            resolve(ok);
          };

          const onOverallExpire = (): void => {
            finish(false);
          };

          const onEnd = (): void => {
            if (!isClientAtTerminalEnd(client)) {
              return;
            }
            finish(getRemainingBudgetMs() > 0);
          };

          deadlineState.onExpire = onOverallExpire;
          // Install listener BEFORE disconnect(false) so synchronous 'end' events cannot be missed
          client.on('end', onEnd);

          if (!isClientAtTerminalEnd(client)) {
            disconnectState.called = true;
            try {
              client.disconnect(false);
            } catch {
              waitState.settled = true;
              cleanup();
              reject(
                new RedisCloseUnconfirmedError('DISCONNECT_FAILED', isClientAtTerminalEnd(client)),
              );
              return;
            }
          }

          if (isSettled()) {
            return;
          }

          const remainingAfterDisconnect = getRemainingBudgetMs();
          if (remainingAfterDisconnect <= 0) {
            finish(false);
            return;
          }
          if (isClientAtTerminalEnd(client)) {
            finish(true);
            return;
          }

          fallbackTimer = setTimeout(
            () => {
              fallbackTimer = undefined;
              deadlineState.expired = true;
              finish(false);
            },
            Math.max(1, Math.ceil(Math.min(remainingAfterDisconnect, timeoutMs))),
          );
          fallbackTimer.unref();
        });

        if (!reachedEnd || !isClientAtTerminalEnd(client) || getRemainingBudgetMs() <= 0) {
          throw new RedisCloseUnconfirmedError(
            'TERMINAL_STATE_UNCONFIRMED',
            isClientAtTerminalEnd(client),
          );
        }
      }
    }

    // Phase 3: Enforce final deadline & confirm every supplied outstanding-command inspector reaches 0
    if (inspectors.length === 0) {
      if (getRemainingBudgetMs() <= 0 || !isClientAtTerminalEnd(client)) {
        throw new RedisCloseUnconfirmedError(
          'TERMINAL_STATE_UNCONFIRMED',
          isClientAtTerminalEnd(client),
        );
      }
      return {
        confirmed: true,
        status: 'end',
        method: closeMethod,
        outstandingVerified: false,
        inspectorCount: 0,
      };
    }

    for (;;) {
      const remainingBeforeInspect = getRemainingBudgetMs();
      if (remainingBeforeInspect <= 0) {
        throw new RedisCloseUnconfirmedError(
          'OUTSTANDING_COMMANDS_UNSETTLED',
          isClientAtTerminalEnd(client),
        );
      }

      const inspection = inspectOutstandingCommands(inspectors);
      if (!inspection.ok) {
        throw new RedisCloseUnconfirmedError(inspection.reason, isClientAtTerminalEnd(client));
      }

      const remainingAfterInspect = getRemainingBudgetMs();
      if (remainingAfterInspect <= 0) {
        throw new RedisCloseUnconfirmedError(
          'OUTSTANDING_COMMANDS_UNSETTLED',
          isClientAtTerminalEnd(client),
        );
      }

      if (inspection.total === 0) {
        if (!isClientAtTerminalEnd(client)) {
          throw new RedisCloseUnconfirmedError('TERMINAL_STATE_UNCONFIRMED', false);
        }
        return {
          confirmed: true,
          status: 'end',
          method: closeMethod,
          outstandingVerified: true,
          inspectorCount: inspectors.length,
        };
      }

      const waitMs = Math.max(1, Math.ceil(Math.min(pollIntervalMs, remainingAfterInspect)));
      await new Promise<void>((resolve) => {
        const pollState = { done: false };
        const finishPoll = (): void => {
          if (pollState.done) {
            return;
          }
          pollState.done = true;
          clearTimeout(pollTimer);
          if (deadlineState.onExpire === finishPoll) {
            deadlineState.onExpire = null;
          }
          resolve();
        };
        const pollTimer = setTimeout(finishPoll, waitMs);
        pollTimer.unref();
        deadlineState.onExpire = finishPoll;
        if (isOverallExpired()) {
          finishPoll();
        }
      });
    }
  } finally {
    deadlineState.onExpire = null;
    clearTimeout(overallTimer);
  }
}

/**
 * Formats a Redis URL as `host:port` without ever leaking credentials in logs or errors.
 */
export function sanitizeRedisTarget(redisUrl: string): string {
  try {
    const parts = parseRedisUrlParts(redisUrl);
    return `${parts.host}:${parts.port}`;
  } catch {
    return '<invalid-redis-url>';
  }
}
