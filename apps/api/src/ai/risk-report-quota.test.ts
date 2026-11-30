import { describe, expect, it } from 'vitest';
import type { RiskReportProviderAttemptContext } from './risk-report-inference.js';
import {
  DEFAULT_RISK_REPORT_DAILY_PROVIDER_ATTEMPTS,
  DEFAULT_RISK_REPORT_QUOTA_KEY_PREFIX,
  DEFAULT_RISK_REPORT_QUOTA_MAX_OUTSTANDING,
  MAX_RISK_REPORT_QUOTA_DAILY_LIMIT,
  MAX_RISK_REPORT_QUOTA_OUTSTANDING,
  MAX_RISK_REPORT_QUOTA_RESERVATION_TIMEOUT_MS,
  RISK_REPORT_QUOTA_RESERVE_LUA,
  RiskReportQuotaError,
  UTC_DAY_SECONDS,
  createRedisRiskReportQuotaStore,
  type RiskReportQuotaRedisClient,
} from './risk-report-quota.js';

interface Deferred<T = unknown> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (err: unknown) => void;
}

function createDeferred<T = unknown>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * In-memory simulator mirroring the exact Lua script contract for unit tests only.
 * Does NOT replace real Redis 7 Lua integration verification (mandatory in Batch 7.4C).
 */
function createSimulatedQuotaRedis(initialEpochSec: number) {
  let nowSec = initialEpochSec;
  let status = 'ready';
  const hashes = new Map<string, { day: number; count: number; expireAtSec: number }>();
  const evalCalls: {
    readonly script: string;
    readonly numKeys: number;
    readonly args: readonly (string | number)[];
  }[] = [];
  let expireAtWriteCount = 0;

  const client: RiskReportQuotaRedisClient = {
    get status() {
      return status;
    },
    eval(script, numberOfKeys, ...args) {
      evalCalls.push({ script, numKeys: numberOfKeys, args });
      const key = String(args[0] ?? '');
      const limit = Number(args[1] ?? 0);
      const currentDay = Math.floor(nowSec / UTC_DAY_SECONDS);
      const nextResetEpochSec = (currentDay + 1) * UTC_DAY_SECONDS;
      const retryAfterSec = Math.max(1, nextResetEpochSec - nowSec);

      const existing = hashes.get(key);
      if (existing !== undefined && existing.expireAtSec <= nowSec) {
        hashes.delete(key);
      }

      const active = hashes.get(key);
      if (active !== undefined) {
        if (active.day === currentDay) {
          if (
            active.expireAtSec !== nextResetEpochSec ||
            active.count < 1 ||
            active.count > MAX_RISK_REPORT_QUOTA_DAILY_LIMIT
          ) {
            return Promise.resolve([-3, 0, 0, retryAfterSec, currentDay]);
          }
          if (active.count >= limit) {
            return Promise.resolve([0, active.count, 0, retryAfterSec, currentDay]);
          }
          active.count += 1;
          return Promise.resolve([
            1,
            active.count,
            limit - active.count,
            retryAfterSec,
            currentDay,
          ]);
        }
        if (active.day > currentDay) {
          return Promise.resolve([-4, active.count, 0, retryAfterSec, currentDay]);
        }
        return Promise.resolve([-3, 0, 0, retryAfterSec, currentDay]);
      }

      hashes.set(key, { day: currentDay, count: 1, expireAtSec: nextResetEpochSec });
      expireAtWriteCount += 1;
      return Promise.resolve([1, 1, limit - 1, retryAfterSec, currentDay]);
    },
  };

  return {
    client,
    evalCalls,
    hashes,
    getExpireAtWriteCount: () => expireAtWriteCount,
    setNowSec: (nextSec: number) => {
      nowSec = nextSec;
    },
    setStatus: (nextStatus: string) => {
      status = nextStatus;
    },
  };
}

async function expectQuotaError(
  promise: Promise<unknown>,
  expectedCode: RiskReportQuotaError['code'],
  forbiddenSubstrings: readonly string[] = [],
): Promise<RiskReportQuotaError> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(RiskReportQuotaError);
  if (!(caught instanceof RiskReportQuotaError)) {
    throw new Error(`Expected RiskReportQuotaError(${expectedCode})`);
  }
  expect(caught.code).toBe(expectedCode);
  expect(caught.cause).toBeUndefined();
  const serialized = JSON.stringify({ message: caught.message, code: caught.code });
  for (const forbidden of forbiddenSubstrings) {
    expect(serialized).not.toContain(forbidden);
  }
  return caught;
}

describe('apps/api/src/ai/risk-report-quota', () => {
  it('validates configuration bounds and constructs a fixed versioned deployment-scoped key', () => {
    const sim = createSimulatedQuotaRedis(1_795_910_400); // 2026-11-29T00:00:00Z
    const defaults = createRedisRiskReportQuotaStore({ client: sim.client });
    expect(defaults.dailyLimit).toBe(DEFAULT_RISK_REPORT_DAILY_PROVIDER_ATTEMPTS);
    expect(defaults.maxOutstandingCommands).toBe(DEFAULT_RISK_REPORT_QUOTA_MAX_OUTSTANDING);
    expect(defaults.redisKey).toBe(`${DEFAULT_RISK_REPORT_QUOTA_KEY_PREFIX}:default`);
    expect(defaults.getOutstandingCommands()).toBe(0);

    for (const badConfig of [
      { dailyLimit: 0 },
      { dailyLimit: -5 },
      { dailyLimit: 1.5 },
      { dailyLimit: MAX_RISK_REPORT_QUOTA_DAILY_LIMIT + 1 },
      { maxOutstandingCommands: 0 },
      { maxOutstandingCommands: MAX_RISK_REPORT_QUOTA_OUTSTANDING + 1 },
      { defaultTimeoutMs: 0 },
      { defaultTimeoutMs: MAX_RISK_REPORT_QUOTA_RESERVATION_TIMEOUT_MS + 1 },
      { keyPrefix: '' },
      { keyPrefix: 'bad key with spaces' },
      { deploymentNamespace: '' },
      { deploymentNamespace: 'bad/namespace' },
    ]) {
      expect(() => createRedisRiskReportQuotaStore({ client: sim.client, ...badConfig })).toThrow(
        RiskReportQuotaError,
      );
    }
  });

  it('enforces exact configured quota boundary, shares namespace across store instances, uses Redis server UTC-day rollover without extending TTL, and rejects clock rollback', async () => {
    // 2026-11-29T23:59:00Z -> 60 seconds until next UTC midnight
    const startSec = Date.UTC(2026, 10, 29, 23, 59, 0) / 1000;
    const expectedDay = Math.floor(startSec / UTC_DAY_SECONDS);
    const sim = createSimulatedQuotaRedis(startSec);

    const storeA = createRedisRiskReportQuotaStore({
      client: sim.client,
      dailyLimit: 3,
      deploymentNamespace: 'prod',
    });
    const storeB = createRedisRiskReportQuotaStore({
      client: sim.client,
      dailyLimit: 3,
      deploymentNamespace: 'prod',
    });
    expect(storeA.redisKey).toBe('archon:quota:ai-risk-report:v1:prod');
    expect(storeB.redisKey).toBe(storeA.redisKey);

    const r1 = await storeA.reserveAttempt();
    expect(r1).toEqual({
      allowed: true,
      used: 1,
      remaining: 2,
      limit: 3,
      retryAfterSec: 60,
      utcDay: expectedDay,
    });
    expect(sim.evalCalls[0]?.script).toBe(RISK_REPORT_QUOTA_RESERVE_LUA);
    expect(sim.evalCalls[0]?.numKeys).toBe(1);
    expect(sim.evalCalls[0]?.args).toEqual(['archon:quota:ai-risk-report:v1:prod', 3]);

    // Subsequent hits on the same UTC day do NOT extend expiration
    sim.setNowSec(startSec + 15); // 45s left
    const r2 = await storeB.reserveAttempt();
    const r3 = await storeA.reserveAttempt();
    expect(r2).toEqual({
      allowed: true,
      used: 2,
      remaining: 1,
      limit: 3,
      retryAfterSec: 45,
      utcDay: expectedDay,
    });
    expect(r3).toEqual({
      allowed: true,
      used: 3,
      remaining: 0,
      limit: 3,
      retryAfterSec: 45,
      utcDay: expectedDay,
    });
    expect(sim.getExpireAtWriteCount()).toBe(1);

    // 4th attempt rejected without incrementing past 3, carrying exact bounded retryAfterSec
    const exhaustedErr = await expectQuotaError(storeB.reserveAttempt(), 'AI_QUOTA_EXHAUSTED');
    expect(exhaustedErr.retryAfterSec).toBe(45);
    expect(sim.hashes.get(storeA.redisKey)?.count).toBe(3);

    // Rollover across UTC midnight grants fresh day allowance with new EXPIREAT
    sim.setNowSec(startSec + 60); // 2026-11-30T00:00:00Z
    const nextDayRes = await storeA.reserveAttempt();
    expect(nextDayRes).toEqual({
      allowed: true,
      used: 1,
      remaining: 2,
      limit: 3,
      retryAfterSec: UTC_DAY_SECONDS,
      utcDay: expectedDay + 1,
    });
    expect(sim.getExpireAtWriteCount()).toBe(2);

    // Backwards Redis clock skew into a prior UTC day fails closed (never resets to grant extra quota)
    sim.setNowSec(startSec);
    await expectQuotaError(storeA.reserveAttempt(), 'AI_QUOTA_RESPONSE_INVALID');
  });

  it('strictly validates Redis Lua responses and fails closed on corrupt or inconsistent tuples', async () => {
    const malformedPayloads: readonly unknown[] = [
      null,
      'OK',
      [1, 1, 199],
      [1, '1', 199, 60, 20786],
      [1, 0, 200, 60, 20786], // permitted with used=0
      [1, 201, -1, 60, 20786], // permitted exceeding limit
      [1, 1, 198, 60, 20786], // remaining != limit - used
      [1, 1, 199, 0, 20786], // retryAfterSec < 1
      [1, 1, 199, UTC_DAY_SECONDS + 1, 20786], // retryAfterSec > 86400
      [0, 199, 0, 60, 20786], // exhausted while used < dailyLimit
      [0, 200, 1, 60, 20786], // exhausted with non-zero remaining
      [-1, 0, 0, 0, 0],
      [-2, 0, 0, 0, 0],
      [-3, 0, 0, 60, 20786], // corrupt Redis key type/fields
      [-4, 200, 0, 60, 20786], // clock skew
      [2, 1, 199, 60, 20786], // unknown status code
    ];

    for (const payload of malformedPayloads) {
      const store = createRedisRiskReportQuotaStore({
        client: {
          status: 'ready',
          eval: () => Promise.resolve(payload),
        },
        dailyLimit: 200,
      });
      await expectQuotaError(store.reserveAttempt(), 'AI_QUOTA_RESPONSE_INVALID');
      expect(store.getOutstandingCommands()).toBe(0);
    }
  });

  it('fails closed without submitting commands when disconnected and sanitizes Redis script/transport errors without retrying', async () => {
    let evalCount = 0;
    const offlineStore = createRedisRiskReportQuotaStore({
      client: {
        status: 'reconnecting',
        eval() {
          evalCount += 1;
          return Promise.resolve([1, 1, 199, 60, 20786]);
        },
      },
    });
    await expectQuotaError(offlineStore.reserveAttempt(), 'AI_QUOTA_STORE_UNAVAILABLE');
    expect(evalCount).toBe(0);
    expect(offlineStore.getOutstandingCommands()).toBe(0);

    const secretRedisUrl = 'redis://default:superSecretRedisPass99@10.0.0.9:6379';
    let rejectCount = 0;
    const rejectingStore = createRedisRiskReportQuotaStore({
      client: {
        status: 'ready',
        eval() {
          rejectCount += 1;
          return Promise.reject(new Error(`READONLY failed on ${secretRedisUrl}`));
        },
      },
    });
    await expectQuotaError(rejectingStore.reserveAttempt(), 'AI_QUOTA_STORE_UNAVAILABLE', [
      'superSecretRedisPass99',
      'READONLY',
      '10.0.0.9',
    ]);
    expect(rejectCount).toBe(1);
    expect(rejectingStore.getOutstandingCommands()).toBe(0);

    // Synchronous client.eval throw decrements outstandingCommands cleanly
    const syncThrowStore = createRedisRiskReportQuotaStore({
      client: {
        status: 'ready',
        eval() {
          throw new Error(`Sync error ${secretRedisUrl}`);
        },
      },
    });
    await expectQuotaError(syncThrowStore.reserveAttempt(), 'AI_QUOTA_STORE_UNAVAILABLE', [
      'superSecretRedisPass99',
    ]);
    expect(syncThrowStore.getOutstandingCommands()).toBe(0);
  });

  it('respects pre-aborted signals, in-flight cancellation, and deadlines while bounding unresolved outstanding Redis commands', async () => {
    const pending: Deferred[] = [];
    let submitCount = 0;
    const fakeNow = 1_000;

    const client: RiskReportQuotaRedisClient = {
      status: 'ready',
      eval() {
        submitCount += 1;
        const d = createDeferred();
        pending.push(d);
        return d.promise;
      },
    };

    const store = createRedisRiskReportQuotaStore({
      client,
      dailyLimit: 200,
      maxOutstandingCommands: 2,
      defaultTimeoutMs: 500,
      nowMs: () => fakeNow,
    });

    // 1. Pre-aborted signal & non-positive timeout submit zero Redis commands
    const preAborted = new AbortController();
    preAborted.abort();
    await expectQuotaError(
      store.reserveAttempt({ signal: preAborted.signal }),
      'AI_QUOTA_REQUEST_CANCELLED',
    );
    await expectQuotaError(store.reserveAttempt({ timeoutMs: 0 }), 'AI_QUOTA_TIMEOUT');
    await expectQuotaError(
      store.reserveAttempt({ timeoutMs: Number.NaN }),
      'AI_QUOTA_CONFIG_INVALID',
    );
    expect(submitCount).toBe(0);
    expect(store.getOutstandingCommands()).toBe(0);

    // 2. Caller 1 cancels while Redis eval is in flight -> returns promptly, retains outstanding slot
    const ctrl1 = new AbortController();
    const p1 = store.reserveAttempt({ signal: ctrl1.signal, timeoutMs: 5_000 });
    expect(submitCount).toBe(1);
    expect(store.getOutstandingCommands()).toBe(1);
    ctrl1.abort();
    await expectQuotaError(p1, 'AI_QUOTA_REQUEST_CANCELLED');
    expect(store.getOutstandingCommands()).toBe(1);

    // 3. Caller 2 times out while Redis eval is in flight -> returns promptly, retains 2nd outstanding slot
    const p2 = store.reserveAttempt({ timeoutMs: 20 });
    expect(submitCount).toBe(2);
    expect(store.getOutstandingCommands()).toBe(2);
    await expectQuotaError(p2, 'AI_QUOTA_TIMEOUT');
    expect(store.getOutstandingCommands()).toBe(2);

    // 4. Outstanding-command capacity (2/2) is full -> Caller 3 fails closed immediately without submitting!
    await expectQuotaError(store.reserveAttempt(), 'AI_QUOTA_STORE_UNAVAILABLE');
    expect(submitCount).toBe(2);
    expect(store.getOutstandingCommands()).toBe(2);

    // 5. Late resolution of command 1 and late rejection of command 2 free slots cleanly without unhandled rejections
    pending[0]?.resolve([1, 1, 199, 60, 20786]);
    pending[1]?.reject(new Error('late redis disconnect'));
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getOutstandingCommands()).toBe(0);

    // 6. Store recovers once underlying unresolved commands have settled
    const p4 = store.reserveAttempt({ timeoutMs: 5_000 });
    expect(submitCount).toBe(3);
    pending[2]?.resolve([1, 2, 198, 60, 20786]);
    expect(await p4).toEqual({
      allowed: true,
      used: 2,
      remaining: 198,
      limit: 200,
      retryAfterSec: 60,
      utcDay: 20786,
    });
    expect(store.getOutstandingCommands()).toBe(0);
  });

  it('integrates directly with RiskReportInferenceInput.onBeforeProviderAttempt, charging attempt 1 and corrective retry separately', async () => {
    const startSec = Date.UTC(2026, 10, 29, 12, 0, 0) / 1000;
    const sim = createSimulatedQuotaRedis(startSec);
    const store = createRedisRiskReportQuotaStore({
      client: sim.client,
      dailyLimit: 2,
      deploymentNamespace: 'staging',
    });

    const hook = store.createPreDispatchHook();
    const ctrl = new AbortController();
    const mkAttemptCtx = (
      attempt: 1 | 2,
      remainingTimeoutMs: number,
    ): RiskReportProviderAttemptContext => ({
      attempt,
      correctiveRetry: attempt === 2 ? 'OUTPUT_SCHEMA_INVALID' : null,
      model: 'gemini-2.5-flash',
      requestUtf8Bytes: 4_096,
      signal: ctrl.signal,
      remainingTimeoutMs,
    });

    // Attempt 1 consumes permit 1/2
    await hook(mkAttemptCtx(1, 15_000));
    expect(sim.hashes.get(store.redisKey)?.count).toBe(1);

    // Corrective retry (attempt 2) consumes permit 2/2
    await hook(mkAttemptCtx(2, 8_000));
    expect(sim.hashes.get(store.redisKey)?.count).toBe(2);

    // Next attempt hits exact cap (2/2) -> rejects with AI_QUOTA_EXHAUSTED
    await expectQuotaError(hook(mkAttemptCtx(1, 15_000)), 'AI_QUOTA_EXHAUSTED');

    // Non-positive remaining inference deadline fails immediately with AI_QUOTA_TIMEOUT without hitting Redis
    const callsBefore = sim.evalCalls.length;
    await expectQuotaError(hook(mkAttemptCtx(2, 0)), 'AI_QUOTA_TIMEOUT');
    expect(sim.evalCalls).toHaveLength(callsBefore);
  });
  it('rejects an existing quota key with a premature or extended expiration without mutation', async () => {
    const startSec = Date.UTC(2026, 10, 29, 12, 0, 0) / 1000;
    const sim = createSimulatedQuotaRedis(startSec);
    const store = createRedisRiskReportQuotaStore({ client: sim.client, dailyLimit: 3 });
    await store.reserveAttempt();
    const entry = sim.hashes.get(store.redisKey);
    if (entry === undefined) {
      throw new Error('Missing quota fixture.');
    }
    const reset = entry.expireAtSec;
    for (const invalidExpiry of [reset - 1, reset + 1]) {
      entry.expireAtSec = invalidExpiry;
      await expectQuotaError(store.reserveAttempt(), 'AI_QUOTA_RESPONSE_INVALID');
      expect(entry.count).toBe(1);
      expect(entry.expireAtSec).toBe(invalidExpiry);
    }
    entry.expireAtSec = reset;
    expect((await store.reserveAttempt()).used).toBe(2);
  });
});
