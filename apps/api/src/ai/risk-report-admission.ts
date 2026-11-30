export const DEFAULT_EMBEDDED_RISK_REPORT_CONCURRENCY = 1 as const;
export const DEFAULT_STANDALONE_RISK_REPORT_CONCURRENCY = 2 as const;
export const MAX_RISK_REPORT_ADMISSION_CONCURRENCY = 64 as const;
export const MAX_RISK_REPORT_IDLE_WAITERS = 64 as const;

export type RiskReportAdmissionErrorCode =
  | 'AI_ADMISSION_CAPACITY_EXHAUSTED'
  | 'AI_ADMISSION_STOPPING'
  | 'AI_ADMISSION_REQUEST_CANCELLED'
  | 'AI_ADMISSION_CONFIG_INVALID'
  | 'AI_ADMISSION_IDLE_WAIT_CAPACITY_EXHAUSTED';

const ADMISSION_ERROR_MESSAGES: Readonly<Record<RiskReportAdmissionErrorCode, string>> = {
  AI_ADMISSION_CAPACITY_EXHAUSTED:
    'AI risk-report admission capacity is currently exhausted. Please try again later.',
  AI_ADMISSION_STOPPING: 'AI risk-report service is shutting down and not accepting new requests.',
  AI_ADMISSION_REQUEST_CANCELLED: 'AI risk-report request was cancelled before admission.',
  AI_ADMISSION_CONFIG_INVALID: 'AI risk-report admission controller configuration is invalid.',
  AI_ADMISSION_IDLE_WAIT_CAPACITY_EXHAUSTED:
    'AI risk-report idle observation capacity is exhausted.',
};

/**
 * Sanitized operational error for process-local AI risk-report admission control.
 * Never carries caller data, HTTP objects, or untrusted causes.
 */
export class RiskReportAdmissionError extends Error {
  readonly code: RiskReportAdmissionErrorCode;

  constructor(code: RiskReportAdmissionErrorCode) {
    super(ADMISSION_ERROR_MESSAGES[code]);
    this.name = 'RiskReportAdmissionError';
    this.code = code;
  }
}

export interface CreateRiskReportAdmissionControllerOptions {
  /**
   * Explicit positive integer permit ceiling (1..64).
   * Production policy: 1 for embedded-worker API deployments, 2 for standalone API deployments.
   */
  readonly maxConcurrent: number;
}

export interface RiskReportAdmissionAcquireOptions {
  /** Optional caller cancellation signal combined with controller shutdown cancellation. */
  readonly signal?: AbortSignal;
}

export interface RiskReportAdmissionLease {
  /**
   * Combined cancellation signal that aborts when either the caller signal aborts
   * or `controller.abortActive()` is invoked.
   *
   * Aborting this signal does NOT release the admission slot; callers must invoke
   * `release()` only after the admitted operation has settled and completed local cleanup.
   */
  readonly signal: AbortSignal;
  readonly isReleased: () => boolean;
  /** Idempotently releases the occupied admission slot and detaches caller listeners. */
  readonly release: () => void;
}

export interface RiskReportAdmissionWaitForIdleOptions {
  /** Optional bounded wait duration in milliseconds (>= 0). */
  readonly timeoutMs?: number;
  /** Optional external cancellation signal for bounded shutdown waiting. */
  readonly signal?: AbortSignal;
}

export type RiskReportAdmissionIdleResult =
  | { readonly idle: true; readonly activeCount: 0 }
  | {
      readonly idle: false;
      readonly reason: 'timeout' | 'cancelled';
      readonly activeCount: number;
    };

export interface RiskReportAdmissionController {
  readonly maxConcurrent: number;
  readonly getActiveCount: () => number;
  readonly isAccepting: () => boolean;
  readonly isStopping: () => boolean;
  /**
   * Synchronously acquires a process-local admission lease or fails immediately (no queue).
   * Pre-aborted callers fail with `AI_ADMISSION_REQUEST_CANCELLED` without occupying a slot.
   */
  readonly acquire: (options?: RiskReportAdmissionAcquireOptions) => RiskReportAdmissionLease;
  /**
   * Acquires a lease, executes `fn(lease)`, and releases the lease strictly in `finally`
   * after `fn(lease)` settles.
   */
  readonly runWithLease: <T>(
    fn: (lease: RiskReportAdmissionLease) => Promise<T>,
    options?: RiskReportAdmissionAcquireOptions,
  ) => Promise<T>;
  /** Idempotently stops accepting new admissions while preserving currently active leases. */
  readonly stop: () => void;
  /**
   * Idempotently stops accepting new admissions first, then aborts every currently active
   * lease's combined signal without releasing their occupied slots.
   */
  readonly abortActive: () => void;
  /**
   * Waits for active admitted leases to reach zero with bounded, removable idle observers.
   * Note: Waiting for idle does not guarantee that an uncooperative admitted task will settle;
   * timeout or cancellation returns `{ idle: false, ... }` and must not be treated as confirmed idle.
   */
  readonly waitForIdle: (
    options?: RiskReportAdmissionWaitForIdleOptions,
  ) => Promise<RiskReportAdmissionIdleResult>;
}

interface ActiveLeaseRecord {
  readonly controller: AbortController;
}

function validateMaxConcurrent(raw: unknown): number {
  if (
    typeof raw !== 'number' ||
    !Number.isSafeInteger(raw) ||
    raw < 1 ||
    raw > MAX_RISK_REPORT_ADMISSION_CONCURRENCY
  ) {
    throw new RiskReportAdmissionError('AI_ADMISSION_CONFIG_INVALID');
  }
  return raw;
}

function validateOptionalTimeoutMs(raw: unknown): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 2_147_483_647) {
    throw new RiskReportAdmissionError('AI_ADMISSION_CONFIG_INVALID');
  }
  return raw;
}

function safeAbortController(controller: AbortController): void {
  if (controller.signal.aborted) {
    return;
  }
  // AbortSignal listeners must not throw; Node reports listener exceptions asynchronously.
  controller.abort();
}

/**
 * Creates a lightweight, process-local, non-queuing admission controller for AI risk reports.
 * Never reads `process.env`, registers OS signal handlers, or owns downstream DB/Redis resources.
 */
export function createRiskReportAdmissionController(
  options: CreateRiskReportAdmissionControllerOptions,
): RiskReportAdmissionController {
  const maxConcurrent = validateMaxConcurrent(options.maxConcurrent);

  const activeLeases = new Set<ActiveLeaseRecord>();
  let stopping = false;
  const idleWaiters = new Set<() => void>();

  const notifyIdleIfDrained = (): void => {
    if (activeLeases.size === 0) {
      for (const notify of [...idleWaiters]) {
        notify();
      }
    }
  };

  const stop = (): void => {
    stopping = true;
  };

  const abortActive = (): void => {
    // Always stop admission before dispatching shutdown cancellation to active leases
    stopping = true;
    for (const record of [...activeLeases]) {
      safeAbortController(record.controller);
    }
  };

  const acquire = (
    acquireOptions: RiskReportAdmissionAcquireOptions = {},
  ): RiskReportAdmissionLease => {
    const callerSignal = acquireOptions.signal;
    if (callerSignal?.aborted === true) {
      throw new RiskReportAdmissionError('AI_ADMISSION_REQUEST_CANCELLED');
    }
    if (stopping) {
      throw new RiskReportAdmissionError('AI_ADMISSION_STOPPING');
    }
    if (activeLeases.size >= maxConcurrent) {
      throw new RiskReportAdmissionError('AI_ADMISSION_CAPACITY_EXHAUSTED');
    }

    const leaseController = new AbortController();
    const record: ActiveLeaseRecord = { controller: leaseController };
    activeLeases.add(record);

    let released = false;
    const onCallerAbort = (): void => {
      safeAbortController(leaseController);
    };

    if (callerSignal !== undefined) {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }

    const release = (): void => {
      if (released) {
        return;
      }
      released = true;
      if (callerSignal !== undefined) {
        callerSignal.removeEventListener('abort', onCallerAbort);
      }
      activeLeases.delete(record);
      notifyIdleIfDrained();
    };

    return {
      signal: leaseController.signal,
      isReleased: () => released,
      release,
    };
  };

  const runWithLease = async <T>(
    fn: (lease: RiskReportAdmissionLease) => Promise<T>,
    acquireOptions?: RiskReportAdmissionAcquireOptions,
  ): Promise<T> => {
    const lease = acquire(acquireOptions);
    try {
      return await fn(lease);
    } finally {
      lease.release();
    }
  };

  const waitForIdle = async (
    waitOptions: RiskReportAdmissionWaitForIdleOptions = {},
  ): Promise<RiskReportAdmissionIdleResult> => {
    const timeoutMs = validateOptionalTimeoutMs(waitOptions.timeoutMs);
    const waitSignal = waitOptions.signal;

    if (activeLeases.size === 0) {
      return { idle: true, activeCount: 0 };
    }
    if (waitSignal?.aborted === true) {
      return { idle: false, reason: 'cancelled', activeCount: activeLeases.size };
    }
    if (timeoutMs === 0) {
      return { idle: false, reason: 'timeout', activeCount: activeLeases.size };
    }

    if (idleWaiters.size >= MAX_RISK_REPORT_IDLE_WAITERS) {
      throw new RiskReportAdmissionError('AI_ADMISSION_IDLE_WAIT_CAPACITY_EXHAUSTED');
    }

    return new Promise<RiskReportAdmissionIdleResult>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = (): void => {
        idleWaiters.delete(onIdle);
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        waitSignal?.removeEventListener('abort', onAbort);
      };
      const finish = (result: RiskReportAdmissionIdleResult): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(result);
      };
      const onIdle = (): void => {
        finish({ idle: true, activeCount: 0 });
      };
      const onAbort = (): void => {
        finish({ idle: false, reason: 'cancelled', activeCount: activeLeases.size });
      };
      idleWaiters.add(onIdle);
      waitSignal?.addEventListener('abort', onAbort, { once: true });
      if (timeoutMs !== undefined) {
        timer = setTimeout(
          () => {
            finish({ idle: false, reason: 'timeout', activeCount: activeLeases.size });
          },
          Math.max(1, Math.ceil(timeoutMs)),
        );
        timer.unref();
      }
    });
  };

  return {
    maxConcurrent,
    getActiveCount: () => activeLeases.size,
    isAccepting: () => !stopping,
    isStopping: () => stopping,
    acquire,
    runWithLease,
    stop,
    abortActive,
    waitForIdle,
  };
}
