import { randomBytes } from 'node:crypto';
import { loadEnv } from '@archon/shared';
import {
  closeRedisClient,
  createFastFailRedisClient,
  sanitizeRedisTarget,
  waitForRedisReady,
} from '@archon/worker';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEmbeddingQuota } from './embedding-provider.js';
import type { RiskReportProviderAttemptContext } from './risk-report-inference.js';
import {
  RiskReportQuotaError,
  UTC_DAY_SECONDS,
  createRedisRiskReportQuotaStore,
} from './risk-report-quota.js';

const REDIS_TEST_DB = 15;

function replaceRedisDb(redisUrl: string, dbIndex: number): string {
  const parsed = new URL(redisUrl);
  parsed.pathname = `/${String(dbIndex)}`;
  return parsed.toString();
}

function readRedisInt(raw: unknown, label: string): number {
  if (typeof raw === 'number' && Number.isSafeInteger(raw)) {
    return raw;
  }
  if (typeof raw === 'string' && /^-?\d+$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isSafeInteger(parsed)) {
      return parsed;
    }
  }
  throw new Error(`Expected integer from Redis ${label}, received ${typeof raw}.`);
}

async function readRedisEpochSeconds(client: Redis): Promise<number> {
  const [rawSec] = await client.time();
  const sec = readRedisInt(rawSec, 'TIME[0]');
  if (sec < 0) {
    throw new Error(`Invalid Redis TIME epoch seconds: ${String(sec)}`);
  }
  return sec;
}

async function readRedisExpireTime(client: Redis, key: string): Promise<number> {
  const raw: unknown = await client.call('EXPIRETIME', key);
  return readRedisInt(raw, 'EXPIRETIME');
}

function isRedisClientClosed(client: Redis): boolean {
  return client.status === 'end';
}

async function confirmRedisClientClosed(client: Redis, timeoutMs = 3_000): Promise<void> {
  if (isRedisClientClosed(client)) {
    return;
  }
  if (client.status === 'ready') {
    await closeRedisClient(client, Math.min(timeoutMs, 1_500));
  }
  if (isRedisClientClosed(client)) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const onEnd = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      client.off('end', onEnd);
      if (isRedisClientClosed(client)) {
        resolve();
      } else {
        reject(
          new Error(
            `Redis client did not reach terminal 'end' status within ${String(timeoutMs)} ms (status: ${client.status}).`,
          ),
        );
      }
    }, timeoutMs);
    timer.unref();

    client.once('end', onEnd);
    client.disconnect(false);
    if (isRedisClientClosed(client)) {
      clearTimeout(timer);
      client.off('end', onEnd);
      resolve();
    }
  });
}

async function expectQuotaError(
  promise: Promise<unknown>,
  expectedCode: RiskReportQuotaError['code'],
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
  return caught;
}

describe('Redis risk-report provider-attempt quota (real Redis 7 integration)', () => {
  const runSuffix = randomBytes(6).toString('hex');
  const keyPrefix = `archon_test_quota_${runSuffix}`;
  const trackedKeys = new Set<string>();
  const trackedClients: Redis[] = [];

  let testRedisUrl = '';
  let adminClient: Redis | undefined;

  function requireAdminClient(): Redis {
    if (adminClient === undefined) {
      throw new Error('Expected initialized adminClient.');
    }

    return adminClient;
  }

  const createTrackedRiskReportClient = (options?: {
    readonly lazyConnect?: boolean;
    readonly reconnect?: boolean;
  }): Redis => {
    const client = createFastFailRedisClient({
      redisUrl: testRedisUrl,
      commandPolicy: 'risk-report',
      reconnect: options?.reconnect ?? true,
      lazyConnect: options?.lazyConnect ?? false,
    });
    trackedClients.push(client);
    return client;
  };

  beforeAll(async () => {
    const env = loadEnv();
    const target = sanitizeRedisTarget(env.REDIS_URL);
    testRedisUrl = replaceRedisDb(env.REDIS_URL, REDIS_TEST_DB);

    adminClient = createTrackedRiskReportClient({ reconnect: false });
    try {
      await waitForRedisReady(adminClient, 5_000);
      const pong: string = await adminClient.ping();
      if (pong !== 'PONG') {
        throw new Error(`Unexpected PING reply: ${pong}`);
      }
    } catch {
      throw new Error(
        `Redis is unreachable at ${target}. Check REDIS_URL in .env and run npm run docker:up.`,
      );
    }
  });

  afterAll(async () => {
    const cleanupErrors: unknown[] = [];

    if (trackedKeys.size > 0) {
      if (adminClient?.status !== 'ready') {
        cleanupErrors.push(
          new Error('Cannot clean up tracked Redis keys: admin client is unavailable.'),
        );
      } else {
        try {
          await adminClient.del(...trackedKeys);
        } catch (err) {
          cleanupErrors.push(err);
        }
      }
    }

    for (const client of trackedClients) {
      try {
        await confirmRedisClientClosed(client);
      } catch (err) {
        cleanupErrors.push(err);
      }
    }

    if (cleanupErrors.length > 0) {
      throw new AggregateError(cleanupErrors, 'Quota Redis integration test cleanup failed.');
    }
  });

  it('reserves permits up to cap across shared stores, charges attempt 1 and corrective retry separately, and preserves exact Redis UTC-midnight EXPIREAT', async () => {
    const adminClient = requireAdminClient();

    const clientA = createTrackedRiskReportClient();
    const clientB = createTrackedRiskReportClient();
    await Promise.all([waitForRedisReady(clientA), waitForRedisReady(clientB)]);

    const namespace = `basic_${randomBytes(4).toString('hex')}`;
    const storeA = createRedisRiskReportQuotaStore({
      client: clientA,
      dailyLimit: 3,
      keyPrefix,
      deploymentNamespace: namespace,
    });
    const storeB = createRedisRiskReportQuotaStore({
      client: clientB,
      dailyLimit: 3,
      keyPrefix,
      deploymentNamespace: namespace,
    });
    expect(storeA.redisKey).toBe(storeB.redisKey);
    trackedKeys.add(storeA.redisKey);

    const epochBefore = await readRedisEpochSeconds(adminClient);
    const dayBefore = Math.floor(epochBefore / UTC_DAY_SECONDS);

    // 1. Fresh key grants first permit with exact hash state and UTC-midnight EXPIREAT
    const first = await storeA.reserveAttempt();
    const epochAfterFirst = await readRedisEpochSeconds(adminClient);
    const dayAfterFirst = Math.floor(epochAfterFirst / UTC_DAY_SECONDS);

    expect(first.allowed).toBe(true);
    expect(first.used).toBe(1);
    expect(first.remaining).toBe(2);
    expect(first.limit).toBe(3);
    expect(first.utcDay).toBeGreaterThanOrEqual(dayBefore);
    expect(first.utcDay).toBeLessThanOrEqual(dayAfterFirst);
    expect(first.retryAfterSec).toBeGreaterThanOrEqual(1);
    expect(first.retryAfterSec).toBeLessThanOrEqual(UTC_DAY_SECONDS);

    const expectedMidnight = (first.utcDay + 1) * UTC_DAY_SECONDS;
    expect(await adminClient.type(storeA.redisKey)).toBe('hash');
    expect(await adminClient.hgetall(storeA.redisKey)).toEqual({
      day: String(first.utcDay),
      count: '1',
    });
    expect(await readRedisExpireTime(adminClient, storeA.redisKey)).toBe(expectedMidnight);

    // 2. First attempt & corrective retry via createPreDispatchHook consume separate permits (2 and 3)
    const hookB = storeB.createPreDispatchHook();
    const hookA = storeA.createPreDispatchHook();
    const ctrl = new AbortController();
    const mkCtx = (attempt: 1 | 2): RiskReportProviderAttemptContext => ({
      attempt,
      correctiveRetry: attempt === 2 ? 'OUTPUT_SCHEMA_INVALID' : null,
      model: 'gemini-2.5-flash',
      requestUtf8Bytes: 2_048,
      signal: ctrl.signal,
      remainingTimeoutMs: 10_000,
    });

    await hookB(mkCtx(1));
    await hookA(mkCtx(2));

    const epochAfterThird = await readRedisEpochSeconds(adminClient);
    const crossedMidnight = Math.floor(epochAfterThird / UTC_DAY_SECONDS) !== first.utcDay;

    expect(crossedMidnight, 'Redis UTC day changed during quota test').toBe(false);
    if (!crossedMidnight) {
      expect(await adminClient.hgetall(storeA.redisKey)).toEqual({
        day: String(first.utcDay),
        count: '3',
      });
      // Repeated reservations MUST NOT extend expiration
      expect(await readRedisExpireTime(adminClient, storeA.redisKey)).toBe(expectedMidnight);

      // 3. 4th attempt rejected as AI_QUOTA_EXHAUSTED without incrementing count or extending expiration
      const exhaustedErr = await expectQuotaError(storeB.reserveAttempt(), 'AI_QUOTA_EXHAUSTED');
      const epochAfterFourth = await readRedisEpochSeconds(adminClient);
      expect(
        Math.floor(epochAfterFourth / UTC_DAY_SECONDS),
        'Redis UTC day changed during quota test',
      ).toBe(first.utcDay);
      if (Math.floor(epochAfterFourth / UTC_DAY_SECONDS) === first.utcDay) {
        expect(exhaustedErr.retryAfterSec).toBeDefined();
        if (exhaustedErr.retryAfterSec !== undefined) {
          expect(exhaustedErr.retryAfterSec).toBeGreaterThanOrEqual(1);
          expect(exhaustedErr.retryAfterSec).toBeLessThanOrEqual(UTC_DAY_SECONDS);
          expect(exhaustedErr.retryAfterSec).toBeLessThanOrEqual(
            expectedMidnight - epochAfterThird + 1,
          );
        }
        expect(await adminClient.hgetall(storeA.redisKey)).toEqual({
          day: String(first.utcDay),
          count: '3',
        });
        expect(await readRedisExpireTime(adminClient, storeA.redisKey)).toBe(expectedMidnight);
      }
    }

    expect(storeA.getOutstandingCommands()).toBe(0);
    expect(storeB.getOutstandingCommands()).toBe(0);
  });

  it('enforces atomic concurrency across independent Redis clients with zero oversubscription', async () => {
    const adminClient = requireAdminClient();

    const client1 = createTrackedRiskReportClient();
    const client2 = createTrackedRiskReportClient();
    const client3 = createTrackedRiskReportClient();
    await Promise.all([
      waitForRedisReady(client1),
      waitForRedisReady(client2),
      waitForRedisReady(client3),
    ]);

    const namespace = `conc_${randomBytes(4).toString('hex')}`;
    const dailyLimit = 5;
    const totalConcurrent = 15;

    const stores = [client1, client2, client3].map((client) =>
      createRedisRiskReportQuotaStore({
        client,
        dailyLimit,
        keyPrefix,
        deploymentNamespace: namespace,
        maxOutstandingCommands: totalConcurrent,
        defaultTimeoutMs: 5_000,
      }),
    );
    const sharedKey = stores[0]?.redisKey;
    if (sharedKey === undefined) {
      throw new Error('Expected initialized quota stores.');
    }
    trackedKeys.add(sharedKey);

    const results = await Promise.allSettled(
      Array.from({ length: totalConcurrent }, (_, idx) => {
        const store = stores[idx % stores.length];
        if (store === undefined) {
          throw new Error('Expected quota store.');
        }
        return store.reserveAttempt();
      }),
    );

    const permitted = results.filter(
      (r): r is PromiseFulfilledResult<Awaited<ReturnType<(typeof stores)[0]['reserveAttempt']>>> =>
        r.status === 'fulfilled',
    );
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    // Guard against an actual live UTC-midnight rollover splitting the concurrent burst across 2 days
    const distinctDays = new Set(permitted.map((p) => p.value.utcDay));

    expect(distinctDays.size, 'Expected successful reservations within one UTC day').toBe(1);

    if (distinctDays.size === 1) {
      expect(permitted).toHaveLength(dailyLimit);
      expect(rejected).toHaveLength(totalConcurrent - dailyLimit);
      expect(permitted.map((p) => p.value.used).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
      for (const rej of rejected) {
        expect(rej.reason).toBeInstanceOf(RiskReportQuotaError);
        if (rej.reason instanceof RiskReportQuotaError) {
          expect(rej.reason.code).toBe('AI_QUOTA_EXHAUSTED');
          expect(rej.reason.retryAfterSec).toBeGreaterThanOrEqual(1);
          expect(rej.reason.retryAfterSec).toBeLessThanOrEqual(UTC_DAY_SECONDS);
        }
      }

      const storedDay = permitted[0]?.value.utcDay;
      if (storedDay !== undefined) {
        expect(await adminClient.hgetall(sharedKey)).toEqual({
          day: String(storedDay),
          count: String(dailyLimit),
        });
        expect(await readRedisExpireTime(adminClient, sharedKey)).toBe(
          (storedDay + 1) * UTC_DAY_SECONDS,
        );
      }
    }

    for (const store of stores) {
      expect(store.getOutstandingCommands()).toBe(0);
    }
  });

  it('fails closed without mutating corrupt stored quota states and conservatively treats reduced-allowance counts as exhausted', async () => {
    const adminClient = requireAdminClient();

    const client = createTrackedRiskReportClient();
    await waitForRedisReady(client);

    const nowSec = await readRedisEpochSeconds(adminClient);
    const today = Math.floor(nowSec / UTC_DAY_SECONDS);
    const nextMidnight = (today + 1) * UTC_DAY_SECONDS;
    expect(
      nextMidnight - nowSec,
      'Run corrupt-state test more than 60 seconds before UTC midnight',
    ).toBeGreaterThan(60);

    const corruptCases: readonly {
      readonly label: string;
      readonly seed: (key: string) => Promise<void>;
      readonly verifyUnchanged: (key: string) => Promise<void>;
    }[] = [
      {
        label: 'wrong Redis data type (string)',
        seed: async (key) => {
          await adminClient.set(key, 'not-a-hash', 'EX', 300);
        },
        verifyUnchanged: async (key) => {
          expect(await adminClient.type(key)).toBe('string');
          expect(await adminClient.get(key)).toBe('not-a-hash');
        },
      },
      {
        label: 'wrong Redis data type (list)',
        seed: async (key) => {
          await adminClient.rpush(key, 'item');
          await adminClient.expireat(key, nextMidnight);
        },
        verifyUnchanged: async (key) => {
          expect(await adminClient.type(key)).toBe('list');
          expect(await adminClient.llen(key)).toBe(1);
        },
      },
      {
        label: 'missing count field',
        seed: async (key) => {
          await adminClient.hset(key, 'day', String(today));
          await adminClient.expireat(key, nextMidnight);
        },
        verifyUnchanged: async (key) => {
          expect(await adminClient.hgetall(key)).toEqual({ day: String(today) });
        },
      },
      {
        label: 'extra hash field',
        seed: async (key) => {
          await adminClient.hset(key, 'day', String(today), 'count', '1', 'extra', '1');
          await adminClient.expireat(key, nextMidnight);
        },
        verifyUnchanged: async (key) => {
          expect(await adminClient.hgetall(key)).toEqual({
            day: String(today),
            count: '1',
            extra: '1',
          });
        },
      },
      {
        label: 'non-decimal day string',
        seed: async (key) => {
          await adminClient.hset(key, 'day', 'not-a-day', 'count', '1');
          await adminClient.expireat(key, nextMidnight);
        },
        verifyUnchanged: async (key) => {
          expect(await adminClient.hgetall(key)).toEqual({ day: 'not-a-day', count: '1' });
        },
      },
      {
        label: 'non-decimal count string',
        seed: async (key) => {
          await adminClient.hset(key, 'day', String(today), 'count', 'abc');
          await adminClient.expireat(key, nextMidnight);
        },
        verifyUnchanged: async (key) => {
          expect(await adminClient.hgetall(key)).toEqual({ day: String(today), count: 'abc' });
        },
      },
      {
        label: 'zero count',
        seed: async (key) => {
          await adminClient.hset(key, 'day', String(today), 'count', '0');
          await adminClient.expireat(key, nextMidnight);
        },
        verifyUnchanged: async (key) => {
          expect(await adminClient.hgetall(key)).toEqual({ day: String(today), count: '0' });
        },
      },
      {
        label: 'negative count',
        seed: async (key) => {
          await adminClient.hset(key, 'day', String(today), 'count', '-2');
          await adminClient.expireat(key, nextMidnight);
        },
        verifyUnchanged: async (key) => {
          expect(await adminClient.hgetall(key)).toEqual({ day: String(today), count: '-2' });
        },
      },
      {
        label: 'fractional count',
        seed: async (key) => {
          await adminClient.hset(key, 'day', String(today), 'count', '1.5');
          await adminClient.expireat(key, nextMidnight);
        },
        verifyUnchanged: async (key) => {
          expect(await adminClient.hgetall(key)).toEqual({ day: String(today), count: '1.5' });
        },
      },
      {
        label: 'count above absolute 100000 ceiling',
        seed: async (key) => {
          await adminClient.hset(key, 'day', String(today), 'count', '100001');
          await adminClient.expireat(key, nextMidnight);
        },
        verifyUnchanged: async (key) => {
          expect(await adminClient.hgetall(key)).toEqual({
            day: String(today),
            count: '100001',
          });
        },
      },
      {
        label: 'missing expiration (EXPIRETIME = -1)',
        seed: async (key) => {
          await adminClient.hset(key, 'day', String(today), 'count', '1');
        },
        verifyUnchanged: async (key) => {
          expect(await adminClient.hgetall(key)).toEqual({ day: String(today), count: '1' });
          expect(await readRedisExpireTime(adminClient, key)).toBe(-1);
        },
      },
      {
        label: 'early expiration before UTC midnight',
        seed: async (key) => {
          await adminClient.hset(key, 'day', String(today), 'count', '1');
          await adminClient.expireat(key, nextMidnight - 60);
        },
        verifyUnchanged: async (key) => {
          expect(await adminClient.hgetall(key)).toEqual({ day: String(today), count: '1' });
          expect(await readRedisExpireTime(adminClient, key)).toBe(nextMidnight - 60);
        },
      },
      {
        label: 'extended expiration past UTC midnight',
        seed: async (key) => {
          await adminClient.hset(key, 'day', String(today), 'count', '1');
          await adminClient.expireat(key, nextMidnight + 60);
        },
        verifyUnchanged: async (key) => {
          expect(await adminClient.hgetall(key)).toEqual({ day: String(today), count: '1' });
          expect(await readRedisExpireTime(adminClient, key)).toBe(nextMidnight + 60);
        },
      },
      {
        label: 'surviving previous-day hash key',
        seed: async (key) => {
          await adminClient.hset(key, 'day', String(today - 1), 'count', '2');
          await adminClient.expireat(key, nextMidnight);
        },
        verifyUnchanged: async (key) => {
          expect(await adminClient.hgetall(key)).toEqual({
            day: String(today - 1),
            count: '2',
          });
        },
      },
      {
        label: 'future-day hash key (clock rollback)',
        seed: async (key) => {
          await adminClient.hset(key, 'day', String(today + 1), 'count', '2');
          await adminClient.expireat(key, (today + 2) * UTC_DAY_SECONDS);
        },
        verifyUnchanged: async (key) => {
          expect(await adminClient.hgetall(key)).toEqual({
            day: String(today + 1),
            count: '2',
          });
        },
      },
    ];

    for (let i = 0; i < corruptCases.length; i += 1) {
      const tc = corruptCases[i];
      if (tc === undefined) continue;
      const store = createRedisRiskReportQuotaStore({
        client,
        dailyLimit: 5,
        keyPrefix,
        deploymentNamespace: `corrupt_${String(i)}_${randomBytes(3).toString('hex')}`,
      });
      trackedKeys.add(store.redisKey);
      await tc.seed(store.redisKey);

      await expectQuotaError(store.reserveAttempt(), 'AI_QUOTA_RESPONSE_INVALID');
      await tc.verifyUnchanged(store.redisKey);
      expect(store.getOutstandingCommands()).toBe(0);
    }

    // Valid stored count above reduced configured allowance (10 >= 5, <= 100000) -> AI_QUOTA_EXHAUSTED, unchanged
    const reducedStore = createRedisRiskReportQuotaStore({
      client,
      dailyLimit: 5,
      keyPrefix,
      deploymentNamespace: `reduced_${randomBytes(4).toString('hex')}`,
    });
    trackedKeys.add(reducedStore.redisKey);
    await adminClient.hset(reducedStore.redisKey, 'day', String(today), 'count', '10');
    await adminClient.expireat(reducedStore.redisKey, nextMidnight);

    const epochCheck = await readRedisEpochSeconds(adminClient);
    expect(
      Math.floor(epochCheck / UTC_DAY_SECONDS),
      'Redis UTC day changed during quota test',
    ).toBe(today);
    if (Math.floor(epochCheck / UTC_DAY_SECONDS) === today) {
      const exhausted = await expectQuotaError(reducedStore.reserveAttempt(), 'AI_QUOTA_EXHAUSTED');
      expect(exhausted.retryAfterSec).toBeGreaterThanOrEqual(1);
      expect(exhausted.retryAfterSec).toBeLessThanOrEqual(UTC_DAY_SECONDS);
      expect(await adminClient.hgetall(reducedStore.redisKey)).toEqual({
        day: String(today),
        count: '10',
      });
      expect(await readRedisExpireTime(adminClient, reducedStore.redisKey)).toBe(nextMidnight);
    }
  });

  it('fails closed without creating keys or queuing commands when the risk-report Redis client is disconnected or lazy-unconnected', async () => {
    const adminClient = requireAdminClient();

    // 1. Connected then explicitly disconnected risk-report client
    const disconnectedClient = createTrackedRiskReportClient({ reconnect: false });
    await waitForRedisReady(disconnectedClient);
    await confirmRedisClientClosed(disconnectedClient);
    expect(disconnectedClient.status).toBe('end');

    const disconnectedStore = createRedisRiskReportQuotaStore({
      client: disconnectedClient,
      dailyLimit: 5,
      keyPrefix,
      deploymentNamespace: `disc_${randomBytes(4).toString('hex')}`,
    });
    trackedKeys.add(disconnectedStore.redisKey);

    await expectQuotaError(disconnectedStore.reserveAttempt(), 'AI_QUOTA_STORE_UNAVAILABLE');
    expect(disconnectedStore.getOutstandingCommands()).toBe(0);
    expect(await adminClient.exists(disconnectedStore.redisKey)).toBe(0);

    // 2. Lazy unconnected client (status === 'wait') cannot authorize permits or accumulate deferred commands
    const lazyClient = createTrackedRiskReportClient({ lazyConnect: true, reconnect: false });
    expect(lazyClient.status).toBe('wait');
    const lazyStore = createRedisRiskReportQuotaStore({
      client: lazyClient,
      dailyLimit: 5,
      keyPrefix,
      deploymentNamespace: `lazy_${randomBytes(4).toString('hex')}`,
    });
    trackedKeys.add(lazyStore.redisKey);

    await expectQuotaError(lazyStore.reserveAttempt(), 'AI_QUOTA_STORE_UNAVAILABLE');
    expect(lazyClient.status).toBe('wait');
    expect(lazyStore.getOutstandingCommands()).toBe(0);
    expect(await adminClient.exists(lazyStore.redisKey)).toBe(0);
  });

  it('charges embedding vectors against an independent quota namespace across real Redis clients', async () => {
    const admin = requireAdminClient();
    const a = createTrackedRiskReportClient();
    const b = createTrackedRiskReportClient();
    await Promise.all([waitForRedisReady(a), waitForRedisReady(b)]);
    const namespace = `embedding_test_${randomBytes(12).toString('hex')}`;
    const key = `archon:quota:embedding-vector:v1:${namespace}`;
    expect(await admin.exists(key)).toBe(0);
    trackedKeys.add(key);
    const first = createEmbeddingQuota(a, 2, namespace);
    const second = createEmbeddingQuota(b, 2, namespace);
    const signal = new AbortController().signal;
    await first(signal, 2000);
    await second(signal, 2000);
    await expect(first(signal, 2000)).rejects.toMatchObject({ code: 'quota' });
    expect(await admin.hget(key, 'count')).toBe('2');
    expect(first.getOutstandingCommands()).toBe(0);
    expect(second.getOutstandingCommands()).toBe(0);
  });
});
