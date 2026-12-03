import {
  MAX_AUTOMATIC_RETRY_HORIZON_MS,
  MAX_AUTOMATIC_RETRY_HORIZON_SEC,
  type RetryGuidance,
  type RetryGuidanceSource,
} from '@/lib/api/retry-after';

export const COOLDOWN_SCOPES = [
  'ingestion',
  'job-read',
  'graph-read',
  'risk-report',
  'search',
] as const;

export type CooldownScope = (typeof COOLDOWN_SCOPES)[number];

export interface CooldownSnapshot {
  readonly scope: CooldownScope;
  readonly origin: string;
  readonly active: boolean;
  readonly blockedIndefinitely: boolean;
  readonly deadlineMs: number | null;
  readonly remainingMs: number | null;
  readonly remainingSec: number | null;
  readonly displayRemainingSec: number;
  readonly exceedsAutomaticHorizon: boolean;
  readonly automaticRetryBlocked: boolean;
  readonly source: RetryGuidanceSource | null;
}

export interface CreateCooldownStoreOptions {
  readonly origin: string;
  readonly nowMs?: () => number;
  readonly elapsedNowMs?: () => number;
}

export interface CooldownStore {
  readonly origin: string;
  nowMs(): number;
  getStatus(scope: CooldownScope): CooldownSnapshot;
  getAllStatuses(): Readonly<Record<CooldownScope, CooldownSnapshot>>;
  record(scope: CooldownScope, guidance: RetryGuidance): CooldownSnapshot;
}

type StoredScopeEntry =
  | {
      readonly kind: 'bounded';
      readonly deadlineMs: number;
      readonly source: RetryGuidanceSource;
    }
  | {
      readonly kind: 'unbounded';
      readonly source: RetryGuidanceSource;
    };

/**
 * Origin-scoped, clock-injected client cooldown store (instance-local; no storage, timers,
 * cross-tab sync, or backend enforcement claims).
 *
 * Deadlines use an epoch-like coordinate anchored to elapsed time at creation. Wall-clock
 * changes do not shorten waits with the default performance clock. The coordinate is not a
 * current civil timestamp. Suspended clocks can conservatively delay expiry; reloads reset state.
 */
export function createCooldownStore(options: CreateCooldownStoreOptions): CooldownStore {
  const readWallClock = options.nowMs ?? (() => Date.now());
  // A supplied legacy clock simulates both coordinates unless an independent elapsed clock is supplied.
  const readElapsedClock = options.elapsedNowMs ?? options.nowMs ?? (() => performance.now());
  const wallOrigin = Math.trunc(readWallClock());
  const elapsedOrigin = readElapsedClock();
  if (!Number.isSafeInteger(wallOrigin) || wallOrigin < 0 || !Number.isFinite(elapsedOrigin)) {
    throw new Error('Invalid cooldown clock.');
  }
  const entries = new Map<CooldownScope, StoredScopeEntry>();
  let highWaterNowMs = wallOrigin;

  function readMonotonicNowMs(): number {
    const raw = wallOrigin + Math.max(0, Math.floor(readElapsedClock() - elapsedOrigin));
    if (!Number.isFinite(raw)) {
      return highWaterNowMs;
    }
    const truncated = Math.trunc(raw);
    if (Number.isSafeInteger(truncated) && truncated > highWaterNowMs) {
      highWaterNowMs = truncated;
    }
    return highWaterNowMs;
  }

  function buildSnapshot(scope: CooldownScope, now: number): CooldownSnapshot {
    const entry = entries.get(scope);
    if (entry === undefined) {
      return Object.freeze({
        scope,
        origin: options.origin,
        active: false,
        blockedIndefinitely: false,
        deadlineMs: null,
        remainingMs: 0,
        remainingSec: 0,
        displayRemainingSec: 0,
        exceedsAutomaticHorizon: false,
        automaticRetryBlocked: false,
        source: null,
      });
    }

    if (entry.kind === 'unbounded') {
      return Object.freeze({
        scope,
        origin: options.origin,
        active: true,
        blockedIndefinitely: true,
        deadlineMs: null,
        remainingMs: null,
        remainingSec: null,
        displayRemainingSec: MAX_AUTOMATIC_RETRY_HORIZON_SEC,
        exceedsAutomaticHorizon: true,
        automaticRetryBlocked: true,
        source: entry.source,
      });
    }

    const remainingMs = entry.deadlineMs - now;
    if (remainingMs <= 0) {
      entries.delete(scope);
      return Object.freeze({
        scope,
        origin: options.origin,
        active: false,
        blockedIndefinitely: false,
        deadlineMs: null,
        remainingMs: 0,
        remainingSec: 0,
        displayRemainingSec: 0,
        exceedsAutomaticHorizon: false,
        automaticRetryBlocked: false,
        source: null,
      });
    }

    const remainingSec = Math.max(1, Math.ceil(remainingMs / 1000));
    const exceedsAutomaticHorizon = remainingMs > MAX_AUTOMATIC_RETRY_HORIZON_MS;

    return Object.freeze({
      scope,
      origin: options.origin,
      active: true,
      blockedIndefinitely: false,
      deadlineMs: entry.deadlineMs,
      remainingMs,
      remainingSec,
      displayRemainingSec: Math.min(remainingSec, MAX_AUTOMATIC_RETRY_HORIZON_SEC),
      exceedsAutomaticHorizon,
      automaticRetryBlocked: exceedsAutomaticHorizon,
      source: entry.source,
    });
  }

  return {
    origin: options.origin,

    nowMs(): number {
      return readMonotonicNowMs();
    },

    getStatus(scope: CooldownScope): CooldownSnapshot {
      return buildSnapshot(scope, readMonotonicNowMs());
    },

    getAllStatuses(): Readonly<Record<CooldownScope, CooldownSnapshot>> {
      const now = readMonotonicNowMs();
      return Object.freeze({
        ingestion: buildSnapshot('ingestion', now),
        'job-read': buildSnapshot('job-read', now),
        'graph-read': buildSnapshot('graph-read', now),
        'risk-report': buildSnapshot('risk-report', now),
        search: buildSnapshot('search', now),
      });
    },

    record(scope: CooldownScope, guidance: RetryGuidance): CooldownSnapshot {
      const now = readMonotonicNowMs();
      const existing = entries.get(scope);

      if (existing?.kind === 'unbounded') {
        return buildSnapshot(scope, now);
      }

      if (guidance.kind === 'unbounded') {
        entries.set(scope, {
          kind: 'unbounded',
          source: guidance.source,
        });
        return buildSnapshot(scope, now);
      }

      const incomingDeadline = guidance.deadlineMs;
      if (existing === undefined || incomingDeadline > existing.deadlineMs) {
        if (incomingDeadline > now) {
          entries.set(scope, {
            kind: 'bounded',
            deadlineMs: incomingDeadline,
            source: guidance.source,
          });
        }
      }

      return buildSnapshot(scope, now);
    },
  };
}
