import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import {
  buildPoolConfig,
  createDbClient,
  createGraphQueryRepository,
  createIngestionRepository,
  runMigrations,
  sanitizeDatabaseTarget,
  type DbClient,
  type GraphQueryRepository,
  type IngestionRepository,
  type RiskReportEvidenceRepository,
} from '@archon/db';
import {
  SNIPPET_PROVENANCE_VERSION,
  countNodeSnippetRepresentedLines,
  createLogger,
  loadEnv,
  repositoryGraphViewResponseSchema,
  riskReportResponseSchema,
  type AnalysisOutput,
  type AppEnv,
  type ExtractedEdge,
  type ExtractedNode,
  type RiskReportLlmOutput,
} from '@archon/shared';
import {
  closeRedisClientConfirmed,
  createFastFailRedisClient,
  createWorkerServiceLifecycle,
  sanitizeRedisTarget,
  waitForRedisReady,
  type ConfirmedRedisCloseResult,
  type ConfirmedRedisCloserLabel,
  type ShutdownOutcome,
  type WorkerServiceLifecycle,
} from '@archon/worker';
import type { Redis } from 'ioredis';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { prepareRiskReportEvidence } from './ai/evidence-preparation.js';
import { createGeminiRiskReportProvider } from './ai/gemini-provider.js';
import {
  DEFAULT_RISK_REPORT_CACHE_KEY_PREFIX,
  DEFAULT_RISK_REPORT_CACHE_NAMESPACE,
  MAX_RISK_REPORT_CACHE_VALUE_UTF8_BYTES,
  RISK_REPORT_CACHE_FORMAT_VERSION,
  RISK_REPORT_CACHE_POLICY_VERSION,
  computeRiskReportCacheFingerprint,
  createRedisRiskReportCacheStore,
} from './ai/risk-report-cache.js';
import {
  DEFAULT_RISK_REPORT_DAILY_PROVIDER_ATTEMPTS,
  DEFAULT_RISK_REPORT_QUOTA_KEY_PREFIX,
  DEFAULT_RISK_REPORT_QUOTA_NAMESPACE,
  UTC_DAY_SECONDS,
} from './ai/risk-report-quota.js';
import { buildApp } from './app.js';
import { createGraphQueryAdmissionGate } from './graph-admission.js';
import { createStubIngestionEnqueuer } from './queue/enqueuer.js';
import {
  DEFAULT_RISK_REPORT_RATE_LIMIT_MAX,
  DEFAULT_RISK_REPORT_RATE_LIMIT_WINDOW_MS,
} from './rate-limit.js';
import {
  DEFAULT_GRAPH_RATE_LIMIT_KEY_PREFIX,
  DEFAULT_RATE_LIMIT_KEY_PREFIX,
  DEFAULT_RISK_REPORT_RATE_LIMIT_KEY_PREFIX,
} from './redis-rate-limit-store.js';
import {
  createRiskReportProductionRuntime,
  type RiskReportRuntimeFactories,
} from './risk-report-runtime.js';
import { createRiskReportService } from './services/risk-report-service.js';

const REDIS_TEST_DB = 15;
const DISPOSABLE_REDIS_URL_ENV = 'ARCHON_RISK_REPORT_TEST_REDIS_URL' as const;
const DISPOSABLE_REDIS_OWNER_ENV = 'ARCHON_RISK_REPORT_TEST_REDIS_OWNER_TOKEN' as const;
const DISPOSABLE_REDIS_OWNER_KEY = 'archon:test-infra:disposable-owner:v1' as const;

const H1 = '1'.repeat(64);
const H2 = '2'.repeat(64);
const SYNTH_MODEL = 'gemini-2.5-flash';
const SYNTH_API_KEY = ['AIza', 'SyntheticIntKey1234567890abcdefghijklm'].join('');
const DEFAULT_QUOTA_KEY = `${DEFAULT_RISK_REPORT_QUOTA_KEY_PREFIX}:${DEFAULT_RISK_REPORT_QUOTA_NAMESPACE}`;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const DELETE_IF_EQUALS_LUA = [
  "if redis.call('GET', KEYS[1]) == ARGV[1] then",
  "  return redis.call('DEL', KEYS[1])",
  'end',
  'return 0',
].join('\n');

const FORBIDDEN_PUBLIC_KEYS = [
  'graphProvenanceVersion',
  'snippetStartLine',
  'snippetEndLine',
  'snippetTruncated',
  'callSiteSnippetStartLine',
  'callSiteSnippetEndLine',
  'callSiteSnippetTruncated',
  'snippet',
  'persistedSnippet',
  'cacheHit',
  'cached',
  'fromCache',
] as const;

const apiErrorSchema = z
  .object({
    error: z
      .object({
        code: z.string(),
        message: z.string(),
        details: z.record(z.string(), z.unknown()).optional(),
      })
      .strict(),
  })
  .strict();

const storedCacheEnvelopeSchema = z
  .object({
    formatVersion: z.literal(RISK_REPORT_CACHE_FORMAT_VERSION),
    policyVersion: z.literal(RISK_REPORT_CACHE_POLICY_VERSION),
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    response: riskReportResponseSchema,
  })
  .strict();

class RedisKeyOwnershipConflictError extends Error {
  readonly conflictingKey: string;

  constructor(key: string) {
    super(
      `Refusing to claim pre-existing disposable Redis DB ${String(REDIS_TEST_DB)} key: ${key}`,
    );
    this.name = 'RedisKeyOwnershipConflictError';
    this.conflictingKey = key;
  }
}

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  const callbacks: {
    resolve?: (value: T) => void;
    reject?: (reason: unknown) => void;
  } = {};
  const promise = new Promise<T>((resolve, reject) => {
    callbacks.resolve = resolve;
    callbacks.reject = reject;
  });
  if (callbacks.resolve === undefined || callbacks.reject === undefined) {
    throw new Error('Deferred initialization failed.');
  }
  return { promise, resolve: callbacks.resolve, reject: callbacks.reject };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Timed out after ${String(timeoutMs)} ms waiting for ${label}.`));
    }, timeoutMs);
    timer.unref();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

function parseBody<T>(res: { readonly body: string }, schema: z.ZodType<T>): T {
  const raw: unknown = JSON.parse(res.body);
  return schema.parse(raw);
}

function parseUrlStrict(rawUrl: string, label: string): URL {
  try {
    return new URL(rawUrl);
  } catch {
    throw new Error(`Invalid ${label} URL for integration test.`);
  }
}

function assertLoopbackHost(rawUrl: string, label: string): URL {
  const parsed = parseUrlStrict(rawUrl, label);
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `Refusing to run integration tests against non-local ${label} host (${parsed.hostname}).`,
    );
  }
  return parsed;
}

/**
 * Validates local PostgreSQL URL and PoolConfig. Only an optional single sslmode=disable
 * query parameter is permitted, preventing connection-target overrides.
 */
function assertLocalPostgresConfig(databaseUrl: string, label: string) {
  const parsed = assertLoopbackHost(databaseUrl, label);
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`Expected postgres:// or postgresql:// protocol for ${label}.`);
  }
  if (
    [...parsed.searchParams.entries()].some(
      ([key, value]) => key !== 'sslmode' || value !== 'disable',
    ) ||
    parsed.searchParams.getAll('sslmode').length > 1
  ) {
    throw new Error(`Refusing PostgreSQL URL query overrides for ${label}.`);
  }

  const poolCfg = buildPoolConfig({ databaseUrl, max: 2 });
  if (typeof poolCfg.connectionString !== 'string') {
    throw new Error(`Expected connectionString on resolved PostgreSQL PoolConfig for ${label}.`);
  }
  assertLoopbackHost(poolCfg.connectionString, `resolved ${label}`);
  if (poolCfg.host !== undefined && !LOOPBACK_HOSTS.has(poolCfg.host.toLowerCase())) {
    throw new Error(`Refusing non-local resolved PostgreSQL PoolConfig host for ${label}.`);
  }
  if (poolCfg.ssl !== false) {
    throw new Error(`Refusing SSL/remote PostgreSQL PoolConfig for local ${label}.`);
  }
  return poolCfg;
}

function formatHostPort(parsed: URL, defaultPort: string): string {
  return `${parsed.hostname.toLowerCase()}:${parsed.port.length > 0 ? parsed.port : defaultPort}`;
}

/**
 * Allocates an ephemeral loopback port, closes its server, and verifies that a fresh TCP probe
 * fails with `ECONNREFUSED` so degraded-startup tests target a confirmed unavailable endpoint.
 */
async function getVerifiedRefusingLoopbackPort(): Promise<number> {
  const port = await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr === null || typeof addr === 'string') {
        server.close();
        reject(new Error('Expected TCP address from ephemeral loopback server.'));
        return;
      }
      const assignedPort = addr.port;
      server.close((closeErr) => {
        if (closeErr !== undefined) {
          reject(closeErr);
          return;
        }
        resolve(assignedPort);
      });
    });
  });

  await withTimeout(
    new Promise<void>((resolve, reject) => {
      const probe = net.createConnection({ host: '127.0.0.1', port });
      probe.once('connect', () => {
        probe.destroy();
        reject(new Error(`Expected loopback port ${String(port)} to refuse connections.`));
      });
      probe.once('error', (err: NodeJS.ErrnoException) => {
        probe.destroy();
        if (err.code === 'ECONNREFUSED') {
          resolve();
          return;
        }
        reject(
          new Error(
            `Expected ECONNREFUSED probing loopback port ${String(port)}, got ${String(err.code)}.`,
          ),
        );
      });
    }),
    2_000,
    'refusing loopback port verification',
  );

  return port;
}

function expectNoForbiddenPublicFields(rawBody: string): void {
  const parsed: unknown = JSON.parse(rawBody);
  const visit = (value: unknown): void => {
    if (typeof value !== 'object' || value === null) {
      return;
    }
    for (const key of FORBIDDEN_PUBLIC_KEYS) {
      expect(key in value, `Unexpected public field "${key}"`).toBe(false);
    }
    for (const child of Object.values(value)) {
      visit(child);
    }
  };
  visit(parsed);
}

function replaceDatabaseName(databaseUrl: string, newDbName: string): string {
  const parsed = new URL(databaseUrl);
  parsed.pathname = `/${newDbName}`;
  return parsed.toString();
}

function buildDefaultCacheKey(fingerprint: string): string {
  return `${DEFAULT_RISK_REPORT_CACHE_KEY_PREFIX}:${DEFAULT_RISK_REPORT_CACHE_NAMESPACE}:${fingerprint}`;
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
  return readRedisInt(rawSec, 'TIME[0]');
}

async function readRedisExpireTime(client: Redis, key: string): Promise<number> {
  const raw: unknown = await client.call('EXPIRETIME', key);
  return readRedisInt(raw, 'EXPIRETIME');
}

async function ensureSafeFromUtcMidnight(adminRedis: Redis): Promise<number> {
  let nowSec = await readRedisEpochSeconds(adminRedis);
  let today = Math.floor(nowSec / UTC_DAY_SECONDS);
  const secondsUntilMidnight = (today + 1) * UTC_DAY_SECONDS - nowSec;
  if (secondsUntilMidnight <= 10) {
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, (secondsUntilMidnight + 1) * 1_000);
      t.unref();
    });
    nowSec = await readRedisEpochSeconds(adminRedis);
    today = Math.floor(nowSec / UTC_DAY_SECONDS);
  }
  return today;
}

interface CustomDbOwnershipHandle {
  readonly label: string;
  readonly client: DbClient;
  ownership: 'unregistered' | 'lifecycle_owned';
  closed: boolean;
}

function isUnregisteredOpenDbHandle(handle: CustomDbOwnershipHandle | undefined): boolean {
  return handle?.ownership === 'unregistered' && !handle.closed;
}

function isLifecycleOwnedOpenDbHandle(handle: CustomDbOwnershipHandle | undefined): boolean {
  return handle?.ownership === 'lifecycle_owned' && !handle.closed;
}

interface IsolatedNodesTableLock {
  readonly label: string;
  readonly acquire: () => Promise<number>;
  readonly rollback: () => Promise<void>;
  readonly isDisposed: () => boolean;
  readonly dispose: () => Promise<void>;
}

/**
 * Bounded test-owned PostgreSQL ACCESS EXCLUSIVE table lock strictly on the isolated test DB.
 * Uses server-side `lock_timeout` and `statement_timeout`, handles late `pool.connect()`,
 * destroys (rather than recycles) an unsafe client if ROLLBACK fails, and always closes `lockPool`.
 */
function createIsolatedNodesTableLock(databaseUrl: string, label: string): IsolatedNodesTableLock {
  const lockPool = new Pool(
    buildPoolConfig({
      databaseUrl,
      max: 1,
      connectionTimeoutMillis: 3_000,
    }),
  );
  const lockState: {
    connectPromise: Promise<PoolClient> | undefined;
    client: PoolClient | undefined;
    inTransaction: boolean;
    clientReleased: boolean;
    poolClosed: boolean;
  } = {
    connectPromise: undefined,
    client: undefined,
    inTransaction: false,
    clientReleased: false,
    poolClosed: false,
  };

  const releaseClientOnce = (destroyError?: Error): void => {
    if (lockState.client === undefined || lockState.clientReleased) {
      return;
    }
    lockState.clientReleased = true;
    if (destroyError !== undefined) {
      lockState.client.release(destroyError);
    } else {
      lockState.client.release();
    }
  };

  const acquire = async (): Promise<number> => {
    const connecting = lockPool.connect();
    lockState.connectPromise = connecting;
    const acquired = await withTimeout(connecting, 4_000, `${label} lock pool.connect`);
    lockState.client = acquired;

    await acquired.query("SET lock_timeout = '3000ms'");
    await acquired.query("SET statement_timeout = '5000ms'");
    const pidRes = await acquired.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    const holderPid = pidRes.rows[0]?.pid;
    if (typeof holderPid !== 'number' || !Number.isSafeInteger(holderPid)) {
      throw new Error(`Failed to read PostgreSQL lock-holder backend PID for ${label}.`);
    }
    await acquired.query('BEGIN');
    lockState.inTransaction = true;
    await acquired.query('LOCK TABLE nodes IN ACCESS EXCLUSIVE MODE');
    return holderPid;
  };

  const rollback = async (): Promise<void> => {
    if (lockState.client === undefined || !lockState.inTransaction) {
      return;
    }
    try {
      await withTimeout(lockState.client.query('ROLLBACK'), 6_000, `${label} lock ROLLBACK`);
      lockState.inTransaction = false;
    } catch (err) {
      lockState.inTransaction = false;
      releaseClientOnce(
        err instanceof Error ? err : new Error(`${label} ROLLBACK failed; destroying PG client.`),
      );
      throw err;
    }
  };

  const dispose = async (): Promise<void> => {
    const errors: unknown[] = [];

    if (lockState.client === undefined && lockState.connectPromise !== undefined) {
      try {
        const lateClient = await withTimeout(
          lockState.connectPromise,
          3_500,
          `${label} late lock connect`,
        );
        lockState.client = lateClient;
        releaseClientOnce(new Error(`${label} destroying late-connected lock client.`));
      } catch (err) {
        errors.push(err);
      }
    }

    if (lockState.client !== undefined && !lockState.clientReleased) {
      if (lockState.inTransaction) {
        try {
          await rollback();
        } catch (err) {
          errors.push(err);
        }
      }
      releaseClientOnce();
    }

    if (!lockState.poolClosed) {
      try {
        await withTimeout(lockPool.end(), 5_000, `${label} lockPool.end`);
        lockState.poolClosed = true;
      } catch (err) {
        errors.push(err);
      }
    }

    if (errors.length > 0) {
      throw new AggregateError(errors, `${label} PostgreSQL lock cleanup failed.`);
    }
  };

  return {
    label,
    acquire,
    rollback,
    isDisposed: () =>
      lockState.poolClosed &&
      !lockState.inTransaction &&
      (lockState.client === undefined || lockState.clientReleased),
    dispose,
  };
}

interface StackOwnershipRecord {
  readonly label: string;
  readonly customDbHandle?: CustomDbOwnershipHandle;
  status: 'initializing' | 'running' | 'confirmed_closed' | 'unconfirmed';
  dbOwnership: 'shared' | 'unregistered' | 'lifecycle_owned';
  apiRedisOwnership: 'unregistered' | 'lifecycle_owned';
  downstreamDisposedStandardRedis: boolean;
  downstreamClosedDb: boolean;
  lifecycleShutdownConfirmed: boolean;
  pendingRequestsSettled: boolean;
  harnessResourcesSettled: boolean;
  finalOutcome?: ShutdownOutcome;
  readonly unexpectedFetchCalls: string[];
}

function readStackState(record: StackOwnershipRecord) {
  return {
    dbOwnership: record.dbOwnership,
    apiRedisOwnership: record.apiRedisOwnership,
    downstreamDisposedStandardRedis: record.downstreamDisposedStandardRedis,
    downstreamClosedDb: record.downstreamClosedDb,
    lifecycleShutdownConfirmed: record.lifecycleShutdownConfirmed,
    pendingRequestsSettled: record.pendingRequestsSettled,
    harnessResourcesSettled: record.harnessResourcesSettled,
  };
}

interface RedisOwnedKeyScope {
  readonly label: string;
  readonly claimAbsentKeys: (plannedKeys: readonly string[]) => Promise<void>;
  readonly attachWriter: (record: StackOwnershipRecord) => void;
  readonly getOwnedKeys: () => readonly string[];
  readonly cleanup: () => Promise<void>;
}

interface SuiteSettlementResult {
  readonly allLifecycleShutdownsConfirmed: boolean;
  readonly allPendingRequestsSettled: boolean;
  readonly allHarnessResourcesSettled: boolean;
  readonly allCustomDbHandlesClosed: boolean;
  readonly allLocksDisposed: boolean;
  readonly safeToDisposeSharedDb: boolean;
  readonly safeToRestoreGlobalFetch: boolean;
  readonly errors: readonly unknown[];
}

interface SuiteResourceRegistry {
  readonly registerStack: (record: StackOwnershipRecord) => void;
  readonly createCustomDbHandle: (
    label: string,
    databaseUrl: string,
    max: number,
  ) => CustomDbOwnershipHandle;
  readonly createNodesTableLock: (databaseUrl: string, label: string) => IsolatedNodesTableLock;
  readonly createKeyScope: (label: string, adminRedis: Redis) => RedisOwnedKeyScope;
  readonly finalizeSuiteInAfterAll: (
    adminRedis: Redis | undefined,
  ) => Promise<SuiteSettlementResult>;
}

/**
 * Single authoritative suite-level ownership registry.
 * Tracks every stack, custom DB handle, PostgreSQL table lock, and owned Redis key scope from
 * initial acquisition. Redis key cleanup, shared DB disposal, and global fetch restoration are
 * authorized strictly after lifecycle shutdown, pending requests, and harness resources confirm settlement.
 */
function createSuiteResourceRegistry(): SuiteResourceRegistry {
  const allStacks: StackOwnershipRecord[] = [];
  const allCustomDbHandles: CustomDbOwnershipHandle[] = [];
  const allLocks: IsolatedNodesTableLock[] = [];
  const allScopes: {
    readonly scope: RedisOwnedKeyScope;
    readonly ownedKeys: Set<string>;
    readonly writers: Set<StackOwnershipRecord>;
  }[] = [];
  const activeKeyOwners = new Map<string, string>();

  const areWritersCompletelySettled = (writers: ReadonlySet<StackOwnershipRecord>): boolean => {
    for (const writer of writers) {
      if (
        !writer.lifecycleShutdownConfirmed ||
        !writer.pendingRequestsSettled ||
        !writer.harnessResourcesSettled
      ) {
        return false;
      }
    }
    return true;
  };

  const createCustomDbHandle = (
    label: string,
    databaseUrl: string,
    max: number,
  ): CustomDbOwnershipHandle => {
    const handle: CustomDbOwnershipHandle = {
      label,
      client: createDbClient({ databaseUrl, max }),
      ownership: 'unregistered',
      closed: false,
    };
    allCustomDbHandles.push(handle);
    return handle;
  };

  const createNodesTableLock = (databaseUrl: string, label: string): IsolatedNodesTableLock => {
    const lock = createIsolatedNodesTableLock(databaseUrl, label);
    allLocks.push(lock);
    return lock;
  };

  const createKeyScope = (label: string, adminRedis: Redis): RedisOwnedKeyScope => {
    const ownedKeys = new Set<string>();
    const writers = new Set<StackOwnershipRecord>();

    const claimAbsentKeys = async (plannedKeys: readonly string[]): Promise<void> => {
      if (adminRedis.status !== 'ready') {
        throw new Error(`Cannot verify Redis key absence (${label}): adminRedis is not ready.`);
      }
      const newlyPlanned: string[] = [];
      for (const key of new Set(plannedKeys)) {
        if (ownedKeys.has(key)) {
          continue;
        }
        if (activeKeyOwners.has(key)) {
          throw new RedisKeyOwnershipConflictError(key);
        }
        const exists = await adminRedis.exists(key);
        if (exists !== 0) {
          throw new RedisKeyOwnershipConflictError(key);
        }
        newlyPlanned.push(key);
      }
      for (const key of newlyPlanned) {
        ownedKeys.add(key);
        activeKeyOwners.set(key, label);
      }
    };

    const cleanup = async (): Promise<void> => {
      const toDelete = [...ownedKeys];
      if (toDelete.length === 0) {
        return;
      }
      if (!areWritersCompletelySettled(writers)) {
        throw new Error(
          `Refusing to delete ${String(toDelete.length)} Redis key(s) for "${label}": associated stack writers are not completely settled.`,
        );
      }
      if (adminRedis.status !== 'ready') {
        throw new Error(
          `Cannot clean up ${String(toDelete.length)} owned Redis key(s) for "${label}": adminRedis is not ready.`,
        );
      }
      await adminRedis.del(...toDelete);
      for (const key of toDelete) {
        ownedKeys.delete(key);
        activeKeyOwners.delete(key);
      }
    };

    const scope: RedisOwnedKeyScope = {
      label,
      claimAbsentKeys,
      attachWriter: (record) => {
        writers.add(record);
      },
      getOwnedKeys: () => [...ownedKeys],
      cleanup,
    };
    allScopes.push({ scope, ownedKeys, writers });
    return scope;
  };

  const finalizeSuiteInAfterAll = async (
    adminRedis: Redis | undefined,
  ): Promise<SuiteSettlementResult> => {
    const errors: unknown[] = [];
    let allLifecycleShutdownsConfirmed = true;
    let allPendingRequestsSettled = true;
    let allHarnessResourcesSettled = true;
    let allCustomDbHandlesClosed = true;
    let allLocksDisposed = true;

    for (const lock of allLocks) {
      if (!lock.isDisposed()) {
        try {
          await lock.dispose();
        } catch (err) {
          allLocksDisposed = false;
          errors.push(err);
        }
        if (!lock.isDisposed()) {
          allLocksDisposed = false;
          errors.push(new Error(`PostgreSQL table lock "${lock.label}" remained undisposed.`));
        }
      }
    }

    for (const stack of allStacks) {
      if (!stack.lifecycleShutdownConfirmed) {
        allLifecycleShutdownsConfirmed = false;
      }
      if (!stack.pendingRequestsSettled) {
        allPendingRequestsSettled = false;
      }
      if (!stack.harnessResourcesSettled) {
        allHarnessResourcesSettled = false;
      }
      if (
        !stack.lifecycleShutdownConfirmed ||
        !stack.pendingRequestsSettled ||
        !stack.harnessResourcesSettled
      ) {
        errors.push(
          new Error(
            `Suite stack "${stack.label}" did not confirm complete settlement (status=${stack.status}, lifecycleConfirmed=${String(stack.lifecycleShutdownConfirmed)}, pendingSettled=${String(stack.pendingRequestsSettled)}, harnessSettled=${String(stack.harnessResourcesSettled)}).`,
          ),
        );
      }
      if (stack.unexpectedFetchCalls.length > 0) {
        errors.push(
          new Error(
            `Suite stack "${stack.label}" triggered ${String(stack.unexpectedFetchCalls.length)} unexpected provider fetch call(s).`,
          ),
        );
      }
    }

    for (const handle of allCustomDbHandles) {
      if (isUnregisteredOpenDbHandle(handle)) {
        try {
          await withTimeout(
            handle.client.close(),
            5_000,
            `unregistered DB "${handle.label}" close`,
          );
          handle.closed = true;
        } catch (err) {
          allCustomDbHandlesClosed = false;
          allHarnessResourcesSettled = false;
          errors.push(err);
        }
      } else if (isLifecycleOwnedOpenDbHandle(handle)) {
        allCustomDbHandlesClosed = false;
        allHarnessResourcesSettled = false;
        errors.push(
          new Error(
            `Custom DB handle "${handle.label}" remained open under lifecycle ownership; refusing unsafe direct closure.`,
          ),
        );
      }
    }

    for (const entry of allScopes) {
      if (entry.ownedKeys.size === 0) {
        continue;
      }
      if (!areWritersCompletelySettled(entry.writers)) {
        errors.push(
          new Error(
            `Retaining ${String(entry.ownedKeys.size)} residual Redis key(s) for "${entry.scope.label}" because associated stack writers remain unsettled.`,
          ),
        );
        continue;
      }
      if (adminRedis?.status !== 'ready') {
        errors.push(
          new Error(
            `Cannot clean up ${String(entry.ownedKeys.size)} residual Redis key(s) for "${entry.scope.label}": adminRedis is unavailable.`,
          ),
        );
        continue;
      }
      try {
        await entry.scope.cleanup();
      } catch (err) {
        errors.push(err);
      }
    }

    const safeToRestoreGlobalFetch =
      allLifecycleShutdownsConfirmed && allPendingRequestsSettled && allHarnessResourcesSettled;
    const safeToDisposeSharedDb =
      safeToRestoreGlobalFetch && allCustomDbHandlesClosed && allLocksDisposed;

    return {
      allLifecycleShutdownsConfirmed,
      allPendingRequestsSettled,
      allHarnessResourcesSettled,
      allCustomDbHandlesClosed,
      allLocksDisposed,
      safeToDisposeSharedDb,
      safeToRestoreGlobalFetch,
      errors,
    };
  };

  return {
    registerStack: (record) => {
      allStacks.push(record);
    },
    createCustomDbHandle,
    createNodesTableLock,
    createKeyScope,
    finalizeSuiteInAfterAll,
  };
}

interface CleanupStep {
  readonly label: string;
  readonly run: () => Promise<void>;
  readonly skipIf?: () => boolean;
}

async function finalizeTestCleanup(
  primaryError: unknown,
  steps: readonly CleanupStep[],
  scenarioLabel: string,
): Promise<void> {
  const cleanupErrors: unknown[] = [];
  for (const step of steps) {
    if (step.skipIf?.() === true) {
      continue;
    }
    try {
      await step.run();
    } catch (err) {
      cleanupErrors.push(new Error(`${step.label} failed`, { cause: err }));
    }
  }
  if (primaryError !== undefined) {
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [primaryError, ...cleanupErrors],
        `${scenarioLabel} failed and cleanup encountered errors.`,
        { cause: primaryError },
      );
    }
    throw primaryError instanceof Error
      ? primaryError
      : new Error(`${scenarioLabel} failed.`, { cause: primaryError });
  }
  if (cleanupErrors.length > 0) {
    throw new AggregateError(cleanupErrors, `${scenarioLabel} cleanup encountered errors.`);
  }
}

function mkFolder(fp: string, parent: string | null): ExtractedNode {
  return {
    nodeType: 'folder',
    name: fp.split('/').at(-1) ?? fp,
    qualifiedName: `folder:${fp}`,
    filePath: fp,
    parentQualifiedName: parent,
    isExported: false,
    startLine: null,
    endLine: null,
    contentHash: null,
    snippet: null,
    snippetStartLine: null,
    snippetEndLine: null,
    snippetTruncated: null,
  };
}

function mkFile(
  fp: string,
  parent: string | null,
  snippet: string,
  endLine?: number,
): ExtractedNode {
  const representedLines = countNodeSnippetRepresentedLines(snippet);
  const completeEndLine =
    snippet.length === 0 ? 1 : representedLines + (snippet.endsWith('\n') ? 1 : 0);
  const resolvedEndLine = endLine ?? completeEndLine;
  return {
    nodeType: 'file',
    name: fp.split('/').at(-1) ?? fp,
    qualifiedName: `file:${fp}`,
    filePath: fp,
    parentQualifiedName: parent,
    isExported: false,
    startLine: 1,
    endLine: resolvedEndLine,
    contentHash: H1,
    snippet,
    snippetStartLine: snippet.length === 0 ? null : 1,
    snippetEndLine: snippet.length === 0 ? null : representedLines,
    snippetTruncated: resolvedEndLine > completeEndLine,
  };
}

function mkFunction(fp: string, fnName: string, startLine: number, snippet: string): ExtractedNode {
  const representedLines = countNodeSnippetRepresentedLines(snippet);
  const endLine = startLine + representedLines - 1;
  return {
    nodeType: 'function',
    name: fnName,
    qualifiedName: `${fp}::fn:${fnName}`,
    filePath: fp,
    parentQualifiedName: `file:${fp}`,
    isExported: true,
    startLine,
    endLine,
    contentHash: H2,
    snippet,
    snippetStartLine: startLine,
    snippetEndLine: endLine,
    snippetTruncated: false,
  };
}

function mkCallEdge(
  sourceQualifiedName: string,
  targetQualifiedName: string,
  callSiteLine: number,
  callSiteSnippet: string,
): ExtractedEdge {
  return {
    sourceQualifiedName,
    targetQualifiedName,
    edgeType: 'CALLS',
    callSiteLine,
    callSiteSnippet,
    callSiteSnippetStartLine: callSiteLine,
    callSiteSnippetEndLine: callSiteLine,
    callSiteSnippetTruncated: true,
  };
}

function makeOutput(
  outNodes: readonly ExtractedNode[],
  outEdges: readonly ExtractedEdge[],
): AnalysisOutput {
  const counts = { folder: 0, file: 0, function: 0, class: 0, symbol: 0 };
  for (const n of outNodes) {
    counts[n.nodeType] += 1;
  }
  return {
    snippetProvenanceVersion: SNIPPET_PROVENANCE_VERSION,
    nodes: outNodes,
    edges: outEdges,
    warnings: [],
    stats: {
      discoveredFilesCount: counts.file,
      parsedFilesCount: counts.file,
      skippedSyntaxErrorFilesCount: 0,
      skippedOversizedFilesCount: 0,
      configFilesCount: 0,
      folderNodeCount: counts.folder,
      fileNodeCount: counts.file,
      functionNodeCount: counts.function,
      classNodeCount: counts.class,
      symbolNodeCount: counts.symbol,
      importsEdgeCount: outEdges.filter((e) => e.edgeType === 'IMPORTS').length,
      callsEdgeCount: outEdges.filter((e) => e.edgeType === 'CALLS').length,
      totalBytesRead: 1024,
      truncatedWarningsCount: 0,
    },
  };
}

function buildEligibleGraphOutput(targetNames: readonly string[]): AnalysisOutput {
  const coreLines: string[] = [];
  const fnNodes: ExtractedNode[] = [];
  const callerNodes: ExtractedNode[] = [];
  const callEdges: ExtractedEdge[] = [];

  for (let i = 0; i < targetNames.length; i += 1) {
    const fnName = targetNames[i];
    if (fnName === undefined) continue;
    const startLine = coreLines.length + 1;
    const fnSnippet = `export function ${fnName}() {\n  return ${String(i + 1)};\n}`;
    coreLines.push(...fnSnippet.split('\n'));
    fnNodes.push(mkFunction('src/core.ts', fnName, startLine, fnSnippet));

    const callerPath = `src/caller_${fnName}.ts`;
    const callerName = `call_${fnName}`;
    const callerSnippet = `export function ${callerName}() {\n  return ${fnName}();\n}`;
    callerNodes.push(
      mkFile(callerPath, 'folder:src', callerSnippet),
      mkFunction(callerPath, callerName, 1, callerSnippet),
    );
    callEdges.push(
      {
        sourceQualifiedName: `file:${callerPath}`,
        targetQualifiedName: 'file:src/core.ts',
        edgeType: 'IMPORTS',
        callSiteLine: null,
        callSiteSnippet: null,
        callSiteSnippetStartLine: null,
        callSiteSnippetEndLine: null,
        callSiteSnippetTruncated: null,
      },
      mkCallEdge(
        `${callerPath}::fn:${callerName}`,
        `src/core.ts::fn:${fnName}`,
        2,
        `  return ${fnName}();`,
      ),
    );
  }

  const leafStartLine = coreLines.length + 1;
  const leafSnippet = 'export function isolatedLeaf() {\n  return 0;\n}';
  coreLines.push(...leafSnippet.split('\n'));
  fnNodes.push(mkFunction('src/core.ts', 'isolatedLeaf', leafStartLine, leafSnippet));

  return makeOutput(
    [
      mkFolder('src', null),
      mkFile('src/core.ts', 'folder:src', coreLines.join('\n')),
      ...fnNodes,
      ...callerNodes,
    ],
    callEdges,
  );
}

function makeGeminiOkResponse(callerQualifiedName: string, targetName: string): Response {
  const output: RiskReportLlmOutput = {
    riskLevel: 'medium',
    summary: {
      text: `Modifying ${targetName} directly impacts ${callerQualifiedName} at its call site.`,
      evidenceIds: ['E0', 'C1'],
    },
    riskExplanation: {
      text: `${callerQualifiedName} invokes ${targetName} directly on line 2.`,
      evidenceIds: ['E1', 'C1'],
    },
    affectedComponents: [
      {
        qualifiedName: callerQualifiedName,
        impactSummary: `Directly calls ${targetName}.`,
        evidenceIds: ['E1', 'C1'],
      },
    ],
    migrationChecklist: [
      {
        step: `Verify ${callerQualifiedName} call compatibility with ${targetName}.`,
        rationale: 'Direct CALLS edge verified in static graph.',
        evidenceIds: ['C1'],
      },
    ],
  };

  return new Response(
    JSON.stringify({
      candidates: [
        {
          finishReason: 'STOP',
          content: { role: 'model', parts: [{ text: JSON.stringify(output) }] },
        },
      ],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function makeGeminiInvalidCitationResponse(): Response {
  const invalid: RiskReportLlmOutput = {
    riskLevel: 'high',
    summary: { text: 'Invalid citation claim.', evidenceIds: ['E99'] },
    riskExplanation: { text: 'Unresolved reference.', evidenceIds: ['E99'] },
    affectedComponents: [],
    migrationChecklist: [],
  };
  return new Response(
    JSON.stringify({
      candidates: [
        {
          finishReason: 'STOP',
          content: { role: 'model', parts: [{ text: JSON.stringify(invalid) }] },
        },
      ],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function createAbortableHangingFetch(params: {
  readonly onEnter: () => void;
  readonly onAbort: () => void;
  readonly abortMessage: string;
}): typeof globalThis.fetch {
  return (_url, init) => {
    if (init?.signal === undefined || init.signal === null) {
      return Promise.reject(
        new Error('Abortable hanging fetch fixture requires an AbortSignal on RequestInit.'),
      );
    }
    const signal = init.signal;
    params.onEnter();
    return new Promise<Response>((_resolve, reject) => {
      if (signal.aborted) {
        params.onAbort();
        reject(new Error(params.abortMessage));
        return;
      }
      signal.addEventListener(
        'abort',
        () => {
          params.onAbort();
          reject(new Error(params.abortMessage));
        },
        { once: true },
      );
    });
  };
}

async function publishGraphFixture(
  ingestionRepo: IngestionRepository,
  params: {
    readonly owner: string;
    readonly name: string;
    readonly commitSha: string;
    readonly output: AnalysisOutput;
    readonly ttlDays?: number;
    readonly now: Date;
  },
) {
  const created = await ingestionRepo.createOrGetActive({
    githubUrl: `https://github.com/${params.owner}/${params.name}`,
    owner: params.owner,
    name: params.name,
    defaultBranch: 'main',
    commitSha: params.commitSha,
    sizeKb: 64,
    ttlDays: params.ttlDays ?? 1,
    now: params.now,
  });
  const claimed = await ingestionRepo.claimIngestionAttempt({
    repoId: created.repository.id,
    jobId: created.job.id,
    bullmqJobId: created.job.id,
    commitSha: params.commitSha,
    attemptGeneration: 1,
    now: params.now,
  });
  if (claimed.outcome !== 'claimed') {
    throw new Error('Expected claimIngestionAttempt to succeed.');
  }
  await ingestionRepo.transitionJobStage(claimed.ownership, {
    toStatus: 'building_graph',
    progressPct: 85,
    now: params.now,
  });
  const pub = await ingestionRepo.publishRepositoryGraph(claimed.ownership, {
    output: params.output,
    extractionStats: {
      supportedFilesCount: params.output.stats.discoveredFilesCount,
      skippedFilesCount: 0,
      oversizedSupportedFilesCount: 0,
    },
    now: params.now,
  });
  if (pub.outcome !== 'published') {
    throw new Error('Expected publishRepositoryGraph to succeed.');
  }
  expect(pub.repository.graphProvenanceVersion).toBe(SNIPPET_PROVENANCE_VERSION);
  return pub.repository;
}

interface RecordedConfirmedClose {
  readonly label: ConfirmedRedisCloserLabel;
  readonly result: ConfirmedRedisCloseResult;
}

function confirmedRedisCloseMatcher(inspectorCount: number): unknown {
  return expect.objectContaining({
    confirmed: true,
    status: 'end',
    outstandingVerified: true,
    inspectorCount,
  });
}

describe('POST /api/v1/repos/:repoId/nodes/:nodeId/risk-report (real PostgreSQL 17 + disposable Redis 7 E2E integration)', () => {
  const runSuffix = randomBytes(6).toString('hex');
  const testDbName = `archon_api_rr_${runSuffix}`;
  const t0 = new Date('2026-11-28T08:00:00.000Z');
  const registry = createSuiteResourceRegistry();
  const globalFetchCalls: string[] = [];

  let origGlobalFetch: typeof globalThis.fetch | undefined;
  let baseEnv: AppEnv | undefined;
  let testDbUrl = '';
  let disposableRedisUrl = '';
  let adminPool: Pool | undefined;
  let dbClient: DbClient | undefined;
  let adminRedis: Redis | undefined;
  let dbCreated = false;

  let ingestionRepo: IngestionRepository | undefined;
  let graphQueryRepo: (GraphQueryRepository & RiskReportEvidenceRepository) | undefined;

  let mainRepoId = '';
  let supersedeRepoId = '';
  let queuedRepoId = '';
  let legacyRepoId = '';
  const mainNodeIds = new Map<string, string>();
  const mainNodeCoords = new Map<
    string,
    {
      readonly id: string;
      readonly filePath: string;
      readonly startLine: number;
      readonly endLine: number;
    }
  >();
  const mainCallEdgeIds = new Map<string, string>();
  const supersedeNodeIds = new Map<string, string>();

  function requireInfra() {
    if (
      baseEnv === undefined ||
      dbClient === undefined ||
      adminRedis === undefined ||
      ingestionRepo === undefined ||
      graphQueryRepo === undefined
    ) {
      throw new Error('Integration test infrastructure was not initialized.');
    }
    return {
      baseEnv,
      dbClient,
      adminRedis,
      ingestionRepo,
      graphQueryRepo,
    };
  }

  function requireNodeId(map: ReadonlyMap<string, string>, qualifiedName: string): string {
    const id = map.get(qualifiedName);
    if (id === undefined) {
      throw new Error(`Missing seeded node "${qualifiedName}".`);
    }
    return id;
  }

  async function computeExpectedFingerprintAndCacheKey(params: {
    readonly repoId: string;
    readonly nodeId: string;
    readonly model?: string;
    readonly now?: Date;
  }): Promise<{ readonly fingerprint: string; readonly cacheKey: string }> {
    const { graphQueryRepo: gqRepo } = requireInfra();
    const bundle = await gqRepo.getRiskReportEvidence({
      repoId: params.repoId,
      nodeId: params.nodeId,
      maxDepth: 2,
      hubThreshold: 30,
      now: params.now ?? t0,
    });
    const prepared = prepareRiskReportEvidence(bundle);
    const fingerprint = computeRiskReportCacheFingerprint({
      model: params.model ?? SYNTH_MODEL,
      deterministic: prepared.deterministic,
      modelEvidence: prepared.modelEvidence,
    });
    return { fingerprint, cacheKey: buildDefaultCacheKey(fingerprint) };
  }

  async function waitForBlockedNodesQueryInPg(
    dbName: string,
    lockHolderPid: number,
    timeoutMs = 5_000,
  ): Promise<number> {
    if (adminPool === undefined) {
      throw new Error('Expected initialized adminPool.');
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await adminPool.query<{ pid: number }>(
        `SELECT pid
         FROM pg_stat_activity
         WHERE datname = $1
           AND state = 'active'
           AND wait_event_type = 'Lock'
           AND $2 = ANY(pg_blocking_pids(pid))
           AND query ILIKE '%nodes%'
         LIMIT 1`,
        [dbName, lockHolderPid],
      );
      const blockedPid = res.rows[0]?.pid;
      if (typeof blockedPid === 'number' && Number.isSafeInteger(blockedPid)) {
        return blockedPid;
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 15);
        t.unref();
      });
    }
    throw new Error(
      `Timed out after ${String(timeoutMs)} ms waiting for PG nodes query blocked by PID ${String(lockHolderPid)}.`,
    );
  }

  async function assertNodesQueryStillBlockedInPg(
    dbName: string,
    evidenceQueryPid: number,
    lockHolderPid: number,
  ): Promise<void> {
    if (adminPool === undefined) {
      throw new Error('Expected initialized adminPool.');
    }
    const res = await adminPool.query<{ pid: number }>(
      `SELECT pid
       FROM pg_stat_activity
       WHERE datname = $1
         AND pid = $2
         AND state = 'active'
         AND wait_event_type = 'Lock'
         AND $3 = ANY(pg_blocking_pids(pid))`,
      [dbName, evidenceQueryPid, lockHolderPid],
    );
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]?.pid).toBe(evidenceQueryPid);
  }

  /**
   * Composes the REAL production runtime (`createRiskReportProductionRuntime` using actual
   * installed `ioredis` clients, `waitForRedisReady`, and `closeRedisClientConfirmed`),
   * REAL `buildApp`, REAL `createWorkerServiceLifecycle`, and REAL PostgreSQL repositories.
   * Tracks production lifecycle confirmation, pending requests, and complete harness resource
   * settlement separately, never marking `confirmed_closed` until all cleanup checks succeed.
   */
  async function createProductionStack(options: {
    readonly label: string;
    readonly keyScope?: RedisOwnedKeyScope;
    readonly envOverrides?: Partial<AppEnv>;
    readonly fetchImpl?: typeof globalThis.fetch;
    readonly now?: () => Date;
    readonly closeTimeoutMs?: number;
    readonly riskReportRateLimitMax?: number;
    readonly graphRateLimitMax?: number;
    readonly customDbHandle?: CustomDbOwnershipHandle;
    readonly repositoryOverride?: GraphQueryRepository & RiskReportEvidenceRepository;
    readonly factories?: RiskReportRuntimeFactories;
    readonly skipReadinessWait?: boolean;
    readonly onLifecycleEvent?: (event: string) => void;
    readonly recordLogs?: boolean;
  }) {
    const infra = requireInfra();
    const customDbHandle = options.customDbHandle;
    const activeDb = customDbHandle !== undefined ? customDbHandle.client : infra.dbClient;
    const activeIngestRepo =
      customDbHandle !== undefined
        ? createIngestionRepository(customDbHandle.client.db)
        : infra.ingestionRepo;
    const activeGraphRepo =
      options.repositoryOverride ??
      (customDbHandle !== undefined
        ? createGraphQueryRepository(customDbHandle.client.db)
        : infra.graphQueryRepo);

    const record: StackOwnershipRecord = {
      label: options.label,
      ...(customDbHandle !== undefined ? { customDbHandle } : {}),
      status: 'initializing',
      dbOwnership: customDbHandle !== undefined ? customDbHandle.ownership : 'shared',
      apiRedisOwnership: 'unregistered',
      downstreamDisposedStandardRedis: false,
      downstreamClosedDb: false,
      lifecycleShutdownConfirmed: false,
      pendingRequestsSettled: true,
      harnessResourcesSettled: false,
      unexpectedFetchCalls: [],
    };
    registry.registerStack(record);
    options.keyScope?.attachWriter(record);

    const env: AppEnv = {
      ...infra.baseEnv,
      REDIS_URL: disposableRedisUrl,
      HUB_THRESHOLD: 30,
      INGEST_RATE_LIMIT_PER_HOUR: 2,
      TRUST_PROXY_HOPS: 0,
      RUN_EMBEDDED_WORKER: false,
      GEMINI_API_KEY: SYNTH_API_KEY,
      GEMINI_MODEL: SYNTH_MODEL,
      ...options.envOverrides,
    };

    const logger = createLogger({ service: 'api-rr-int-test', level: 'silent' });
    const logEntries: { readonly level: string; readonly args: readonly unknown[] }[] = [];
    if (options.recordLogs === true) {
      for (const level of ['info', 'warn', 'error'] as const) {
        vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => {
          logEntries.push({ level, args });
        });
      }
      const child = logger.child<string>({});
      for (const level of ['info', 'warn', 'error'] as const) {
        vi.spyOn(child, level).mockImplementation((...args: unknown[]) => {
          logEntries.push({ level, args });
        });
      }
      vi.spyOn(child, 'child').mockReturnValue(child);
      vi.spyOn(logger, 'child').mockReturnValue(child);
    }

    const exitCodes: (0 | 1)[] = [];
    const effectiveFetch: typeof globalThis.fetch =
      options.fetchImpl ??
      ((input) => {
        const target =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        record.unexpectedFetchCalls.push(target);
        return Promise.reject(new Error('Unexpected outbound Gemini fetch in integration test.'));
      });

    const baseLifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: options.closeTimeoutMs ?? 5_000,
      logger,
      setExitCode: (code) => {
        exitCodes.push(code);
      },
    });

    const confirmedCloseResults: RecordedConfirmedClose[] = [];
    const confirmedCloserCounts = new Map<ConfirmedRedisCloserLabel, number>();
    const lifecycle: WorkerServiceLifecycle = {
      ...baseLifecycle,
      addConfirmedRedisCloser: (label, close) => {
        baseLifecycle.addConfirmedRedisCloser(label, async () => {
          confirmedCloserCounts.set(label, (confirmedCloserCounts.get(label) ?? 0) + 1);
          options.onLifecycleEvent?.(`confirmed_redis:${label}:start`);
          const res = await close();
          confirmedCloseResults.push({ label, result: res });
          options.onLifecycleEvent?.(`confirmed_redis:${label}:done`);
          return res;
        });
      },
    };

    lifecycle.beginStartup();

    let apiRedis: Redis | undefined;
    try {
      if (customDbHandle !== undefined) {
        lifecycle.setCloseDb(async () => {
          options.onLifecycleEvent?.('db.close');
          await customDbHandle.client.close();
          customDbHandle.closed = true;
          record.downstreamClosedDb = true;
        });
        customDbHandle.ownership = 'lifecycle_owned';
        record.dbOwnership = 'lifecycle_owned';
      }

      apiRedis = createFastFailRedisClient({
        redisUrl: env.REDIS_URL,
        logger,
        reconnect: true,
      });
      const ownedApiRedis = apiRedis;
      lifecycle.addRedisClient({
        quit: () => {
          record.downstreamDisposedStandardRedis = true;
          options.onLifecycleEvent?.('standard_redis.close');
          return ownedApiRedis.quit();
        },
        disconnect: () => {
          record.downstreamDisposedStandardRedis = true;
          ownedApiRedis.disconnect();
        },
      });
      record.apiRedisOwnership = 'lifecycle_owned';

      const runtime = createRiskReportProductionRuntime({
        env,
        logger,
        lifecycle,
        repository: activeGraphRepo,
        standardRedis: ownedApiRedis,
        waitForStandardRedisReady: (ms) => waitForRedisReady(ownedApiRedis, ms),
        fetchImpl: effectiveFetch,
        ...(options.now !== undefined ? { now: options.now } : {}),
        ...(options.factories !== undefined ? { factories: options.factories } : {}),
      });

      if (options.skipReadinessWait !== true) {
        const readiness = await runtime.waitForRedisReadiness(5_000);
        expect(readiness).toEqual({
          aborted: false,
          standardRedisReady: true,
          riskReportRateLimitRedisReady: true,
          riskReportAiRedisReady: true,
        });
      }

      const graphAdmission = createGraphQueryAdmissionGate(env.RUN_EMBEDDED_WORKER ? 2 : 3);
      const app = await buildApp({
        env,
        logger,
        repository: activeIngestRepo,
        graphQueryRepository: activeGraphRepo,
        graphQueryAdmission: graphAdmission,
        riskReportService: runtime.service,
        riskReportAdmission: runtime.admission,
        rateLimitStore: runtime.rateLimitStoreConfig,
        ...(options.riskReportRateLimitMax !== undefined
          ? { riskReportRateLimitMax: options.riskReportRateLimitMax }
          : {}),
        ...(options.graphRateLimitMax !== undefined
          ? { graphRateLimitMax: options.graphRateLimitMax }
          : {}),
        checkDbHealth: () => activeDb.ping(),
        checkRedisHealth: async () => {
          if (ownedApiRedis.status !== 'ready') return false;
          try {
            const pong: unknown = await ownedApiRedis.ping();
            return pong === 'PONG';
          } catch {
            return false;
          }
        },
        githubPrecheck: {
          precheckRepository: vi.fn(() => Promise.reject(new Error('unused'))),
        },
        enqueuer: createStubIngestionEnqueuer(logger),
        ...(options.now !== undefined ? { now: options.now } : {}),
        onAppCreated: (createdApp) => {
          lifecycle.setHttpClose(async () => {
            options.onLifecycleEvent?.('http.close.start');
            await createdApp.close();
            options.onLifecycleEvent?.('http.close.done');
          });
        },
      });

      lifecycle.markRunning();
      record.status = 'running';

      const teardown = async (): Promise<void> => {
        const errors: unknown[] = [];

        try {
          lifecycle.endStartupOwnership();
          const existing = lifecycle.waitForShutdown();
          const initialOutcome = await withTimeout(
            existing ?? lifecycle.shutdown('EXPLICIT'),
            10_000,
            `${options.label} lifecycle shutdown`,
          );
          const finalOutcome =
            initialOutcome.pendingCleanup !== undefined
              ? await withTimeout(
                  initialOutcome.pendingCleanup,
                  10_000,
                  `${options.label} lifecycle pendingCleanup`,
                )
              : initialOutcome;

          record.finalOutcome = finalOutcome;
          record.lifecycleShutdownConfirmed = finalOutcome.confirmed;
          if (!finalOutcome.confirmed) {
            errors.push(
              new Error(
                `Lifecycle teardown for "${options.label}" ended unconfirmed (phase=${finalOutcome.phase}, timedOut=${String(finalOutcome.timedOut)}, exitCode=${String(finalOutcome.exitCode)}).`,
              ),
            );
          }
        } catch (err) {
          record.lifecycleShutdownConfirmed = false;
          errors.push(err);
        }

        const snapAfterLifecycle = readStackState(record);

        // Test-harness hygiene only: close legacy apiRedis after confirmed upstream shutdown
        // has executed standard Redis disposal (does NOT represent production confirmed termination).
        let apiRedisHygieneOk = false;
        if (snapAfterLifecycle.downstreamDisposedStandardRedis) {
          try {
            await closeRedisClientConfirmed(ownedApiRedis, { timeoutMs: 2_000 });
            apiRedisHygieneOk = true;
          } catch (err) {
            errors.push(err);
          }
        } else {
          errors.push(
            new Error(
              `Standard API Redis client for "${options.label}" was retained because upstream shutdown ownership was not confirmed.`,
            ),
          );
        }

        let customDbOk = true;
        if (
          snapAfterLifecycle.dbOwnership === 'lifecycle_owned' &&
          (!snapAfterLifecycle.downstreamClosedDb ||
            (customDbHandle !== undefined && !customDbHandle.closed))
        ) {
          customDbOk = false;
          errors.push(
            new Error(
              `Custom PostgreSQL client for "${options.label}" was retained because lifecycle downstream DB disposal did not complete.`,
            ),
          );
        }

        const harnessComplete =
          snapAfterLifecycle.lifecycleShutdownConfirmed &&
          apiRedisHygieneOk &&
          customDbOk &&
          errors.length === 0;
        record.harnessResourcesSettled = harnessComplete;
        record.status =
          harnessComplete && record.pendingRequestsSettled ? 'confirmed_closed' : 'unconfirmed';

        if (errors.length > 0) {
          throw new AggregateError(errors, `Production stack "${options.label}" teardown failed.`);
        }
      };

      return {
        app,
        runtime,
        lifecycle,
        apiRedis: ownedApiRedis,
        record,
        logEntries,
        exitCodes,
        confirmedCloseResults,
        confirmedCloserCounts,
        teardown,
      };
    } catch (initErr) {
      const cleanupErrors: unknown[] = [initErr];
      try {
        lifecycle.endStartupOwnership();
        const initialOutcome = await withTimeout(
          lifecycle.shutdown('STARTUP_FAILURE'),
          10_000,
          `${options.label} partial-startup shutdown`,
        );
        const finalOutcome =
          initialOutcome.pendingCleanup !== undefined
            ? await withTimeout(
                initialOutcome.pendingCleanup,
                10_000,
                `${options.label} partial-startup pendingCleanup`,
              )
            : initialOutcome;
        record.finalOutcome = finalOutcome;
        record.lifecycleShutdownConfirmed = finalOutcome.confirmed;
        if (!finalOutcome.confirmed) {
          cleanupErrors.push(
            new Error(
              `Partial-startup shutdown for "${options.label}" remained unconfirmed (phase=${finalOutcome.phase}).`,
            ),
          );
        }
      } catch (shutErr) {
        record.lifecycleShutdownConfirmed = false;
        cleanupErrors.push(shutErr);
      }

      const snap = readStackState(record);

      let apiRedisHygieneOk = apiRedis === undefined;
      if (apiRedis !== undefined) {
        if (snap.apiRedisOwnership === 'unregistered' || snap.downstreamDisposedStandardRedis) {
          try {
            await closeRedisClientConfirmed(apiRedis, { timeoutMs: 2_000 });
            apiRedisHygieneOk = true;
          } catch (redisErr) {
            cleanupErrors.push(redisErr);
          }
        } else {
          cleanupErrors.push(
            new Error(
              `Partial-startup standard API Redis client for "${options.label}" remained retained.`,
            ),
          );
        }
      }

      let customDbOk = customDbHandle === undefined;
      if (customDbHandle !== undefined) {
        if (isUnregisteredOpenDbHandle(customDbHandle)) {
          try {
            await withTimeout(
              customDbHandle.client.close(),
              5_000,
              `${options.label} partial-startup unregistered DB close`,
            );
            customDbHandle.closed = true;
            customDbOk = true;
          } catch (dbErr) {
            cleanupErrors.push(dbErr);
          }
        } else if (customDbHandle.closed && snap.downstreamClosedDb) {
          customDbOk = true;
        } else if (!customDbHandle.closed) {
          cleanupErrors.push(
            new Error(
              `Partial-startup lifecycle-owned DB "${customDbHandle.label}" remained open.`,
            ),
          );
        } else {
          customDbOk = true;
        }
      }

      const harnessComplete =
        snap.lifecycleShutdownConfirmed &&
        apiRedisHygieneOk &&
        customDbOk &&
        cleanupErrors.length === 1;
      record.harnessResourcesSettled = harnessComplete;
      record.status =
        harnessComplete && snap.pendingRequestsSettled ? 'confirmed_closed' : 'unconfirmed';

      if (cleanupErrors.length > 1) {
        throw new AggregateError(
          cleanupErrors,
          `Production stack "${options.label}" initialization failed and partial cleanup encountered errors.`,
          { cause: initErr },
        );
      }
      throw initErr;
    }
  }

  beforeAll(async () => {
    origGlobalFetch = globalThis.fetch;
    globalThis.fetch = (input: Parameters<typeof globalThis.fetch>[0]) => {
      const target =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      globalFetchCalls.push(target);
      return Promise.reject(
        new Error('Global fetch is forbidden during risk-report integration tests.'),
      );
    };

    baseEnv = loadEnv();
    if (baseEnv.NODE_ENV === 'production') {
      throw new Error('Refusing to run integration tests with NODE_ENV=production.');
    }

    // 1. Validate effective local PostgreSQL configuration (including URL query overrides)
    const pgTarget = sanitizeDatabaseTarget(baseEnv.DATABASE_URL);
    const adminPoolCfg = assertLocalPostgresConfig(baseEnv.DATABASE_URL, 'DATABASE_URL');

    // 2. Require explicit disposable test-owned Redis endpoint distinct from dev REDIS_URL
    const rawDisposableRedisUrl = process.env[DISPOSABLE_REDIS_URL_ENV]?.trim() ?? '';
    const expectedOwnerToken = process.env[DISPOSABLE_REDIS_OWNER_ENV]?.trim() ?? '';
    if (rawDisposableRedisUrl.length === 0 || expectedOwnerToken.length === 0) {
      throw new Error(
        `Missing explicit disposable Redis configuration: set both ${DISPOSABLE_REDIS_URL_ENV} (loopback DB ${String(REDIS_TEST_DB)}) and ${DISPOSABLE_REDIS_OWNER_ENV} via the dedicated test Redis harness.`,
      );
    }

    const devRedisParsed = parseUrlStrict(baseEnv.REDIS_URL, 'REDIS_URL');
    const disposableRedisParsed = assertLoopbackHost(
      rawDisposableRedisUrl,
      DISPOSABLE_REDIS_URL_ENV,
    );
    if (disposableRedisParsed.protocol !== 'redis:') {
      throw new Error(`${DISPOSABLE_REDIS_URL_ENV} must use plain local redis:// protocol.`);
    }
    if (disposableRedisParsed.pathname !== `/${String(REDIS_TEST_DB)}`) {
      throw new Error(
        `${DISPOSABLE_REDIS_URL_ENV} must target logical database /${String(REDIS_TEST_DB)}.`,
      );
    }
    if (formatHostPort(disposableRedisParsed, '6379') === formatHostPort(devRedisParsed, '6379')) {
      throw new Error(
        `Refusing to run against normal development Redis endpoint (${formatHostPort(devRedisParsed, '6379')}); ${DISPOSABLE_REDIS_URL_ENV} must point to a dedicated disposable Redis container.`,
      );
    }
    disposableRedisUrl = rawDisposableRedisUrl;

    // 3. Connect and verify disposable Redis ownership marker BEFORE creating any DB or Redis state
    const disposableTarget = sanitizeRedisTarget(disposableRedisUrl);
    adminRedis = createFastFailRedisClient({
      redisUrl: disposableRedisUrl,
      commandPolicy: 'risk-report',
      reconnect: false,
    });
    expect(
      typeof adminRedis.options.host === 'string' &&
        LOOPBACK_HOSTS.has(adminRedis.options.host.toLowerCase()),
    ).toBe(true);
    expect(adminRedis.options.db).toBe(REDIS_TEST_DB);
    expect(adminRedis.options.tls).toBeUndefined();

    try {
      await waitForRedisReady(adminRedis, 5_000);
      const pong: string = await adminRedis.ping();
      if (pong !== 'PONG') {
        throw new Error('Unexpected Redis PING reply.');
      }
    } catch {
      throw new Error(
        `Disposable test Redis DB ${String(REDIS_TEST_DB)} is unreachable at ${disposableTarget}.`,
      );
    }

    const observedOwnerToken = await adminRedis.get(DISPOSABLE_REDIS_OWNER_KEY);
    if (observedOwnerToken !== expectedOwnerToken) {
      throw new Error(
        `Disposable Redis ownership verification failed at ${disposableTarget}: "${DISPOSABLE_REDIS_OWNER_KEY}" did not match ${DISPOSABLE_REDIS_OWNER_ENV}.`,
      );
    }

    const existingDefaultQuota = await adminRedis.exists(DEFAULT_QUOTA_KEY);
    if (existingDefaultQuota !== 0) {
      throw new Error(
        `Refusing to run: disposable Redis DB ${String(REDIS_TEST_DB)} already contains "${DEFAULT_QUOTA_KEY}".`,
      );
    }

    // 4. Create isolated temporary PostgreSQL database & seed provenanced graph fixtures
    adminPool = new Pool(adminPoolCfg);
    try {
      await adminPool.query('SELECT 1');
    } catch {
      throw new Error(`Local test PostgreSQL is unreachable at ${pgTarget}.`);
    }

    await adminPool.query(`CREATE DATABASE "${testDbName}"`);
    dbCreated = true;
    testDbUrl = replaceDatabaseName(baseEnv.DATABASE_URL, testDbName);
    assertLocalPostgresConfig(testDbUrl, 'isolated test DATABASE_URL');
    dbClient = createDbClient({ databaseUrl: testDbUrl, max: 5 });
    await runMigrations(dbClient.db);
    ingestionRepo = createIngestionRepository(dbClient.db);
    graphQueryRepo = createGraphQueryRepository(dbClient.db);

    const mainOutput = buildEligibleGraphOutput([
      'targetFn',
      'retryFn',
      'degradedFn',
      'infraFn',
      'cacheFaultFn',
      'quotaExhaustFn',
      'disconnectFn',
      'shutdownFn',
      'rateLimitFn',
    ]);
    const mainRepo = await publishGraphFixture(ingestionRepo, {
      owner: 'rr-int',
      name: 'main',
      commitSha: '1111111111111111111111111111111111111111',
      output: mainOutput,
      ttlDays: 1,
      now: t0,
    });
    mainRepoId = mainRepo.id;

    const mainNodeRows = await dbClient.pool.query<{
      id: string;
      qualified_name: string;
      file_path: string;
      start_line: number | null;
      end_line: number | null;
    }>('SELECT id, qualified_name, file_path, start_line, end_line FROM nodes WHERE repo_id = $1', [
      mainRepoId,
    ]);
    for (const row of mainNodeRows.rows) {
      mainNodeIds.set(row.qualified_name, row.id);
      if (row.start_line !== null && row.end_line !== null) {
        mainNodeCoords.set(row.qualified_name, {
          id: row.id,
          filePath: row.file_path,
          startLine: row.start_line,
          endLine: row.end_line,
        });
      }
    }

    const mainEdgeRows = await dbClient.pool.query<{
      id: string;
      target_node_id: string;
    }>(`SELECT id, target_node_id FROM edges WHERE repo_id = $1 AND edge_type = 'CALLS'`, [
      mainRepoId,
    ]);
    for (const row of mainEdgeRows.rows) {
      mainCallEdgeIds.set(row.target_node_id, row.id);
    }

    const supersedeRepo = await publishGraphFixture(ingestionRepo, {
      owner: 'rr-int',
      name: 'supersede-check',
      commitSha: '2222222222222222222222222222222222222222',
      output: buildEligibleGraphOutput(['targetFn']),
      ttlDays: 1,
      now: t0,
    });
    supersedeRepoId = supersedeRepo.id;
    const supRows = await dbClient.pool.query<{ id: string; qualified_name: string }>(
      'SELECT id, qualified_name FROM nodes WHERE repo_id = $1',
      [supersedeRepoId],
    );
    for (const row of supRows.rows) {
      supersedeNodeIds.set(row.qualified_name, row.id);
    }

    const queued = await ingestionRepo.createOrGetActive({
      githubUrl: 'https://github.com/rr-int/queued',
      owner: 'rr-int',
      name: 'queued',
      defaultBranch: 'main',
      commitSha: '3333333333333333333333333333333333333333',
      sizeKb: 10,
      now: t0,
    });
    queuedRepoId = queued.repository.id;

    const legacy = await ingestionRepo.createOrGetActive({
      githubUrl: 'https://github.com/rr-int/legacy',
      owner: 'rr-int',
      name: 'legacy',
      defaultBranch: 'main',
      commitSha: '4444444444444444444444444444444444444444',
      sizeKb: 10,
      initialStatus: 'ready',
      now: t0,
    });
    legacyRepoId = legacy.repository.id;
  });

  afterAll(async () => {
    const cleanupErrors: unknown[] = [];

    const settlement = await registry.finalizeSuiteInAfterAll(adminRedis);
    cleanupErrors.push(...settlement.errors);

    // Administrative Redis client close is always bounded and independent
    if (adminRedis !== undefined) {
      try {
        await closeRedisClientConfirmed(adminRedis, { timeoutMs: 3_000 });
      } catch (err) {
        cleanupErrors.push(err);
      }
    }

    // Shared DB disposal & DROP DATABASE run ONLY when all application ownership is confirmed settled
    if (dbClient !== undefined) {
      if (settlement.safeToDisposeSharedDb) {
        try {
          await withTimeout(dbClient.close(), 5_000, 'shared dbClient close');
        } catch (err) {
          cleanupErrors.push(err);
        }
      } else {
        cleanupErrors.push(
          new Error(
            `Retaining shared dbClient and isolated test database "${testDbName}" because suite ownership settlement remained unconfirmed.`,
          ),
        );
      }
    }

    if (adminPool !== undefined) {
      if (dbCreated && settlement.safeToDisposeSharedDb) {
        try {
          const deadline = Date.now() + 5_000;
          for (;;) {
            const res = await adminPool.query<{ remaining: number }>(
              'SELECT COUNT(*)::int AS remaining FROM pg_stat_activity WHERE datname = $1',
              [testDbName],
            );
            const remaining = res.rows[0]?.remaining;
            if (remaining === 0) break;
            if (remaining === undefined || Date.now() >= deadline) {
              throw new Error('Test database connections did not drain before cleanup.');
            }
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 25);
              t.unref();
            });
          }
          await adminPool.query(`DROP DATABASE IF EXISTS "${testDbName}"`);
        } catch (err) {
          cleanupErrors.push(err);
        }
      }
      try {
        await withTimeout(adminPool.end(), 5_000, 'adminPool end');
      } catch (err) {
        cleanupErrors.push(err);
      }
    }

    // Restore globalThis.fetch ONLY after confirmed lifecycle shutdown, pending-request settlement,
    // and complete test-harness resource settlement; otherwise keep the rejecting guard active.
    if (origGlobalFetch !== undefined) {
      if (settlement.safeToRestoreGlobalFetch) {
        globalThis.fetch = origGlobalFetch;
      } else {
        cleanupErrors.push(
          new Error(
            'Retaining globalThis.fetch guard because suite lifecycle or harness settlement remained unconfirmed.',
          ),
        );
      }
    }

    if (globalFetchCalls.length > 0) {
      cleanupErrors.push(
        new Error(`Unexpected global fetch calls occurred: ${String(globalFetchCalls.length)}`),
      );
    }

    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        cleanupErrors,
        'Risk-report HTTP integration test cleanup encountered errors.',
      );
    }
  });

  it('refuses to claim or delete pre-existing Redis keys when ownership precheck fails', async () => {
    const { adminRedis: redis } = requireInfra();
    const preexistingSentinelKey = `archon_rr_preexisting_${runSuffix}`;
    const freshPlannedKey = `archon_rr_fresh_${runSuffix}`;
    const sentinelValue = `must-not-be-deleted-${runSuffix}`;
    const scope = registry.createKeyScope('ownership-negative-control', redis);

    const seeded = await redis.set(preexistingSentinelKey, sentinelValue, 'PX', 60_000, 'NX');
    expect(seeded).toBe('OK');

    let primaryError: unknown;
    try {
      await expect(
        scope.claimAbsentKeys([freshPlannedKey, preexistingSentinelKey]),
      ).rejects.toBeInstanceOf(RedisKeyOwnershipConflictError);

      expect(scope.getOwnedKeys()).toEqual([]);
      await scope.cleanup();
      expect(await redis.get(preexistingSentinelKey)).toBe(sentinelValue);
    } catch (err) {
      primaryError = err;
    } finally {
      await finalizeTestCleanup(
        primaryError,
        [
          {
            label: 'delete synthetic sentinel key if still owned',
            run: async () => {
              await redis.eval(DELETE_IF_EQUALS_LUA, 1, preexistingSentinelKey, sentinelValue);
            },
          },
        ],
        'Ownership negative control',
      );
    }
  });

  it('executes cold eligible request with exact persisted citations and cache envelope, replays cache hit without TTL/quota change, and enforces fresh PostgreSQL gating', async () => {
    const { adminRedis: redis, dbClient: db } = requireInfra();
    const targetId = requireNodeId(mainNodeIds, 'src/core.ts::fn:targetFn');
    const callerMeta = mainNodeCoords.get('src/caller_targetFn.ts::fn:call_targetFn');
    const targetMeta = mainNodeCoords.get('src/core.ts::fn:targetFn');
    const callEdgeId = mainCallEdgeIds.get(targetId);
    if (!callerMeta || !targetMeta || callEdgeId === undefined) {
      throw new Error('Missing persisted node/edge metadata for targetFn.');
    }
    const supersedeTargetId = requireNodeId(supersedeNodeIds, 'src/core.ts::fn:targetFn');

    const ip = '198.51.100.11';
    const rlKey = `${DEFAULT_RISK_REPORT_RATE_LIMIT_KEY_PREFIX}${ip}`;
    const { fingerprint: mainFp, cacheKey: mainCacheKey } =
      await computeExpectedFingerprintAndCacheKey({ repoId: mainRepoId, nodeId: targetId });
    const { cacheKey: supersedeCacheKey } = await computeExpectedFingerprintAndCacheKey({
      repoId: supersedeRepoId,
      nodeId: supersedeTargetId,
    });

    const scope = registry.createKeyScope('scenario-ab', redis);
    const nowRef = { current: t0 };
    const fetchCalls = { count: 0 };
    let stack: Awaited<ReturnType<typeof createProductionStack>> | undefined;
    let primaryError: unknown;

    try {
      await ensureSafeFromUtcMidnight(redis);
      await scope.claimAbsentKeys([DEFAULT_QUOTA_KEY, rlKey, mainCacheKey, supersedeCacheKey]);
      stack = await createProductionStack({
        label: 'scenario-ab',
        keyScope: scope,
        now: () => nowRef.current,
        fetchImpl: () => {
          fetchCalls.count += 1;
          return Promise.resolve(
            makeGeminiOkResponse('src/caller_targetFn.ts::fn:call_targetFn', 'targetFn'),
          );
        },
      });

      const dayBefore = Math.floor((await readRedisEpochSeconds(redis)) / UTC_DAY_SECONDS);

      // A. Cold eligible request
      const coldRes = await stack.app.inject({
        method: 'POST',
        url: `/api/v1/repos/${mainRepoId}/nodes/${targetId}/risk-report`,
        remoteAddress: ip,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(coldRes.statusCode).toBe(200);
      expect(coldRes.headers['cache-control']).toBe('no-store');
      expectNoForbiddenPublicFields(coldRes.body);
      const coldBody = parseBody(coldRes, riskReportResponseSchema);
      expect(coldBody.analysis.status).toBe('generated');
      if (coldBody.analysis.status === 'generated') {
        expect(coldBody.analysis.model).toBe(SYNTH_MODEL);
      }
      expect(coldBody.citations).toEqual([
        {
          evidenceId: 'E0',
          kind: 'node_snippet',
          nodeId: targetMeta.id,
          filePath: targetMeta.filePath,
          startLine: targetMeta.startLine,
          endLine: targetMeta.endLine,
        },
        {
          evidenceId: 'E1',
          kind: 'node_snippet',
          nodeId: callerMeta.id,
          filePath: callerMeta.filePath,
          startLine: callerMeta.startLine,
          endLine: callerMeta.endLine,
        },
        {
          evidenceId: 'C1',
          kind: 'call_site',
          edgeId: callEdgeId,
          filePath: callerMeta.filePath,
          callSiteLine: 2,
          startLine: 2,
          endLine: 2,
        },
      ]);
      expect(fetchCalls.count).toBe(1);

      const dayAfterCold = Math.floor((await readRedisEpochSeconds(redis)) / UTC_DAY_SECONDS);
      const quotaHashCold = await redis.hgetall(DEFAULT_QUOTA_KEY);
      const storedDay = Number.parseInt(quotaHashCold.day ?? '', 10);
      expect(storedDay).toBeGreaterThanOrEqual(dayBefore);
      expect(storedDay).toBeLessThanOrEqual(dayAfterCold);
      expect(quotaHashCold.count).toBe('1');
      const quotaExpireAfterCold = await readRedisExpireTime(redis, DEFAULT_QUOTA_KEY);
      expect(quotaExpireAfterCold).toBe((storedDay + 1) * UTC_DAY_SECONDS);

      expect(await redis.type(mainCacheKey)).toBe('string');
      const rawCacheJson = await redis.get(mainCacheKey);
      if (rawCacheJson === null) {
        throw new Error('Expected stored generated cache JSON.');
      }
      const parsedEnvelope = storedCacheEnvelopeSchema.parse(JSON.parse(rawCacheJson));
      expect(parsedEnvelope.fingerprint).toBe(mainFp);
      expect(parsedEnvelope.response).toEqual(coldBody);
      const cachePttl = await redis.pttl(mainCacheKey);
      expect(cachePttl).toBeGreaterThan(0);
      expect(cachePttl).toBeLessThanOrEqual(900_000);
      const cacheExpireBeforeHit = await readRedisExpireTime(redis, mainCacheKey);
      expect(cacheExpireBeforeHit).toBeGreaterThan(0);

      // B. Repeated identical request hits validated Redis cache without extra fetch/quota or TTL refresh
      const hitRes = await stack.app.inject({
        method: 'POST',
        url: `/api/v1/repos/${mainRepoId}/nodes/${targetId}/risk-report`,
        remoteAddress: ip,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(hitRes.statusCode).toBe(200);
      expect(hitRes.headers['cache-control']).toBe('no-store');
      expectNoForbiddenPublicFields(hitRes.body);
      expect(parseBody(hitRes, riskReportResponseSchema)).toEqual(coldBody);
      expect(fetchCalls.count).toBe(1);
      expect(await redis.hgetall(DEFAULT_QUOTA_KEY)).toEqual(quotaHashCold);
      expect(await readRedisExpireTime(redis, DEFAULT_QUOTA_KEY)).toBe(quotaExpireAfterCold);
      expect(await readRedisExpireTime(redis, mainCacheKey)).toBe(cacheExpireBeforeHit);

      // Fresh PostgreSQL gating before cache replay: expired repo -> 410 REPO_EXPIRED while cache exists
      nowRef.current = new Date('2026-12-05T00:00:00.000Z');
      const expiredRes = await stack.app.inject({
        method: 'POST',
        url: `/api/v1/repos/${mainRepoId}/nodes/${targetId}/risk-report`,
        remoteAddress: ip,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(expiredRes.statusCode).toBe(410);
      expect(expiredRes.headers['cache-control']).toBe('no-store');
      expect(parseBody(expiredRes, apiErrorSchema).error.code).toBe('REPO_EXPIRED');
      expect(await redis.exists(mainCacheKey)).toBe(1);
      nowRef.current = t0;

      // Fresh PostgreSQL status mutation: warm supersedeRepo cache, then mark superseded -> 409 REPO_SUPERSEDED
      const supWarm = await stack.app.inject({
        method: 'POST',
        url: `/api/v1/repos/${supersedeRepoId}/nodes/${supersedeTargetId}/risk-report`,
        remoteAddress: ip,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(supWarm.statusCode).toBe(200);
      expect(await redis.exists(supersedeCacheKey)).toBe(1);
      expect(fetchCalls.count).toBe(2);

      // Schema CHECK constraints require graph_persisted_at & graph_provenance_version NULL when status <> 'ready'
      await db.pool.query(
        'UPDATE repositories SET status = $1, graph_persisted_at = NULL, graph_provenance_version = NULL WHERE id = $2',
        ['superseded', supersedeRepoId],
      );
      const supBlocked = await stack.app.inject({
        method: 'POST',
        url: `/api/v1/repos/${supersedeRepoId}/nodes/${supersedeTargetId}/risk-report`,
        remoteAddress: ip,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(supBlocked.statusCode).toBe(409);
      expect(supBlocked.headers['cache-control']).toBe('no-store');
      expect(parseBody(supBlocked, apiErrorSchema).error.code).toBe('REPO_SUPERSEDED');
      expect(await redis.exists(supersedeCacheKey)).toBe(1);
      expect(fetchCalls.count).toBe(2);
    } catch (err) {
      primaryError = err;
    } finally {
      let teardownOk = true;
      await finalizeTestCleanup(
        primaryError,
        [
          {
            label: 'stack teardown',
            run: async () => {
              if (stack !== undefined) {
                try {
                  await stack.teardown();
                } catch (err) {
                  teardownOk = false;
                  throw err;
                }
              }
            },
          },
          {
            label: 'Redis key cleanup',
            skipIf: () => !teardownOk,
            run: () => scope.cleanup(),
          },
        ],
        'Scenario A/B',
      );
    }
  });

  it('handles insufficient evidence without provider/quota/cache writes and rejects eligible requests when Gemini is unconfigured without cache bypass', async () => {
    const { adminRedis: redis } = requireInfra();
    const targetId = requireNodeId(mainNodeIds, 'src/core.ts::fn:targetFn');
    const leafId = requireNodeId(mainNodeIds, 'src/core.ts::fn:isolatedLeaf');
    const ip = '198.51.100.12';
    const rlKey = `${DEFAULT_RISK_REPORT_RATE_LIMIT_KEY_PREFIX}${ip}`;
    const { cacheKey: targetCacheKey } = await computeExpectedFingerprintAndCacheKey({
      repoId: mainRepoId,
      nodeId: targetId,
    });
    const { cacheKey: leafCacheKey } = await computeExpectedFingerprintAndCacheKey({
      repoId: mainRepoId,
      nodeId: leafId,
    });

    const scope = registry.createKeyScope('scenario-cd', redis);
    let warmStack: Awaited<ReturnType<typeof createProductionStack>> | undefined;
    let unconfStack: Awaited<ReturnType<typeof createProductionStack>> | undefined;
    let primaryError: unknown;

    try {
      await ensureSafeFromUtcMidnight(redis);
      await scope.claimAbsentKeys([DEFAULT_QUOTA_KEY, rlKey, targetCacheKey, leafCacheKey]);

      const warmFetchCalls = { count: 0 };
      warmStack = await createProductionStack({
        label: 'scenario-cd-warm',
        keyScope: scope,
        now: () => t0,
        fetchImpl: () => {
          warmFetchCalls.count += 1;
          return Promise.resolve(
            makeGeminiOkResponse('src/caller_targetFn.ts::fn:call_targetFn', 'targetFn'),
          );
        },
      });

      // C. Insufficient evidence (isolatedLeaf)
      const leafRes = await warmStack.app.inject({
        method: 'POST',
        url: `/api/v1/repos/${mainRepoId}/nodes/${leafId}/risk-report`,
        remoteAddress: ip,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(leafRes.statusCode).toBe(200);
      expect(leafRes.headers['cache-control']).toBe('no-store');
      expectNoForbiddenPublicFields(leafRes.body);
      expect(parseBody(leafRes, riskReportResponseSchema).analysis).toMatchObject({
        status: 'insufficient_evidence',
        reasonCode: 'NO_IMPACTED_NODES',
        model: null,
        riskLevel: 'unknown',
      });
      expect(warmFetchCalls.count).toBe(0);
      expect(await redis.exists(DEFAULT_QUOTA_KEY)).toBe(0);
      expect(await redis.exists(leafCacheKey)).toBe(0);

      // Warm valid generated cache for targetFn
      const warmRes = await warmStack.app.inject({
        method: 'POST',
        url: `/api/v1/repos/${mainRepoId}/nodes/${targetId}/risk-report`,
        remoteAddress: ip,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(warmRes.statusCode).toBe(200);
      expect(warmFetchCalls.count).toBe(1);
      expect(await redis.exists(targetCacheKey)).toBe(1);
      await warmStack.teardown();
      warmStack = undefined;

      // D. Unconfigured provider MUST reject eligible target with 503 AI_PROVIDER_UNCONFIGURED even with warm cache
      const unconfFetchCalls = { count: 0 };
      unconfStack = await createProductionStack({
        label: 'scenario-cd-unconfigured',
        keyScope: scope,
        now: () => t0,
        envOverrides: { GEMINI_API_KEY: undefined, GEMINI_MODEL: undefined },
        fetchImpl: () => {
          unconfFetchCalls.count += 1;
          return Promise.resolve(
            makeGeminiOkResponse('src/caller_targetFn.ts::fn:call_targetFn', 'targetFn'),
          );
        },
      });
      expect(unconfStack.runtime.provider.configuredModel).toBeNull();

      const quotaBefore = await redis.hget(DEFAULT_QUOTA_KEY, 'count');
      const unconfRes = await unconfStack.app.inject({
        method: 'POST',
        url: `/api/v1/repos/${mainRepoId}/nodes/${targetId}/risk-report`,
        remoteAddress: ip,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(unconfRes.statusCode).toBe(503);
      expect(unconfRes.headers['cache-control']).toBe('no-store');
      expect(parseBody(unconfRes, apiErrorSchema).error.code).toBe('AI_PROVIDER_UNCONFIGURED');
      expect(unconfFetchCalls.count).toBe(0);
      expect(await redis.hget(DEFAULT_QUOTA_KEY, 'count')).toBe(quotaBefore);

      // Unconfigured provider STILL serves insufficient_evidence with 200
      const unconfLeafRes = await unconfStack.app.inject({
        method: 'POST',
        url: `/api/v1/repos/${mainRepoId}/nodes/${leafId}/risk-report`,
        remoteAddress: ip,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(unconfLeafRes.statusCode).toBe(200);
      expect(parseBody(unconfLeafRes, riskReportResponseSchema).analysis).toMatchObject({
        status: 'insufficient_evidence',
        reasonCode: 'NO_IMPACTED_NODES',
        model: null,
      });
      expect(unconfFetchCalls.count).toBe(0);
    } catch (err) {
      primaryError = err;
    } finally {
      let teardownOk = true;
      await finalizeTestCleanup(
        primaryError,
        [
          {
            label: 'warmStack teardown',
            run: async () => {
              if (warmStack !== undefined) {
                try {
                  await warmStack.teardown();
                } catch (err) {
                  teardownOk = false;
                  throw err;
                }
              }
            },
          },
          {
            label: 'unconfStack teardown',
            run: async () => {
              if (unconfStack !== undefined) {
                try {
                  await unconfStack.teardown();
                } catch (err) {
                  teardownOk = false;
                  throw err;
                }
              }
            },
          },
          {
            label: 'Redis key cleanup',
            skipIf: () => !teardownOk,
            run: () => scope.cleanup(),
          },
        ],
        'Scenario C/D',
      );
    }
  });

  it('charges two real Redis quota permits for a corrective retry and returns degraded without caching on exhausted invalid outputs', async () => {
    const { adminRedis: redis } = requireInfra();
    const retryTargetId = requireNodeId(mainNodeIds, 'src/core.ts::fn:retryFn');
    const degradedTargetId = requireNodeId(mainNodeIds, 'src/core.ts::fn:degradedFn');
    const ip = '198.51.100.13';
    const rlKey = `${DEFAULT_RISK_REPORT_RATE_LIMIT_KEY_PREFIX}${ip}`;
    const { cacheKey: retryCacheKey } = await computeExpectedFingerprintAndCacheKey({
      repoId: mainRepoId,
      nodeId: retryTargetId,
    });
    const { cacheKey: degradedCacheKey } = await computeExpectedFingerprintAndCacheKey({
      repoId: mainRepoId,
      nodeId: degradedTargetId,
    });

    const scope = registry.createKeyScope('scenario-ef', redis);
    const modeRef: { current: 'retry_then_ok' | 'always_invalid' } = { current: 'retry_then_ok' };
    const fetchCalls = { count: 0 };
    let stack: Awaited<ReturnType<typeof createProductionStack>> | undefined;
    let primaryError: unknown;

    try {
      await ensureSafeFromUtcMidnight(redis);
      await scope.claimAbsentKeys([DEFAULT_QUOTA_KEY, rlKey, retryCacheKey, degradedCacheKey]);
      stack = await createProductionStack({
        label: 'scenario-ef',
        keyScope: scope,
        now: () => t0,
        fetchImpl: () => {
          fetchCalls.count += 1;
          if (modeRef.current === 'retry_then_ok' && fetchCalls.count === 2) {
            return Promise.resolve(
              makeGeminiOkResponse('src/caller_retryFn.ts::fn:call_retryFn', 'retryFn'),
            );
          }
          return Promise.resolve(makeGeminiInvalidCitationResponse());
        },
      });

      // E. Corrective retry: attempt 1 invalid citation -> attempt 2 valid -> 200 generated, 2 quota permits, cached
      const retryRes = await stack.app.inject({
        method: 'POST',
        url: `/api/v1/repos/${mainRepoId}/nodes/${retryTargetId}/risk-report`,
        remoteAddress: ip,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(retryRes.statusCode).toBe(200);
      expect(retryRes.headers['cache-control']).toBe('no-store');
      const retryBody = parseBody(retryRes, riskReportResponseSchema);
      expect(retryBody.analysis.status).toBe('generated');
      expect(fetchCalls.count).toBe(2);
      expect(await redis.hget(DEFAULT_QUOTA_KEY, 'count')).toBe('2');
      expect(await redis.exists(retryCacheKey)).toBe(1);

      // Repeat replays validated cache with 0 extra fetch/quota
      const replayRes = await stack.app.inject({
        method: 'POST',
        url: `/api/v1/repos/${mainRepoId}/nodes/${retryTargetId}/risk-report`,
        remoteAddress: ip,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(replayRes.statusCode).toBe(200);
      expect(parseBody(replayRes, riskReportResponseSchema)).toEqual(retryBody);
      expect(fetchCalls.count).toBe(2);
      expect(await redis.hget(DEFAULT_QUOTA_KEY, 'count')).toBe('2');

      // F. Exhausted invalid outputs -> 200 degraded, +2 quota permits, NO cache written
      modeRef.current = 'always_invalid';
      const degradedRes = await stack.app.inject({
        method: 'POST',
        url: `/api/v1/repos/${mainRepoId}/nodes/${degradedTargetId}/risk-report`,
        remoteAddress: ip,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(degradedRes.statusCode).toBe(200);
      expect(degradedRes.headers['cache-control']).toBe('no-store');
      const degradedBody = parseBody(degradedRes, riskReportResponseSchema);
      expect(degradedBody.analysis).toMatchObject({
        status: 'degraded',
        degradationReason: 'CITATION_VALIDATION_FAILED',
        riskLevel: 'unknown',
      });
      expect(degradedBody.citations).toEqual([]);
      expect(fetchCalls.count).toBe(4);
      expect(await redis.hget(DEFAULT_QUOTA_KEY, 'count')).toBe('4');
      expect(await redis.exists(degradedCacheKey)).toBe(0);
    } catch (err) {
      primaryError = err;
    } finally {
      let teardownOk = true;
      await finalizeTestCleanup(
        primaryError,
        [
          {
            label: 'stack teardown',
            run: async () => {
              if (stack !== undefined) {
                try {
                  await stack.teardown();
                } catch (err) {
                  teardownOk = false;
                  throw err;
                }
              }
            },
          },
          {
            label: 'Redis key cleanup',
            skipIf: () => !teardownOk,
            run: () => scope.cleanup(),
          },
        ],
        'Scenario E/F',
      );
    }
  });

  it('maps DB gating errors, upstream provider failures, local provider deadline, overall service deadline, invalid envelopes, and quota store corruption with exact accounting and sanitized diagnostics', async () => {
    const { adminRedis: redis } = requireInfra();
    const infraTargetId = requireNodeId(mainNodeIds, 'src/core.ts::fn:infraFn');
    const ip = '198.51.100.14';
    const rlKey = `${DEFAULT_RISK_REPORT_RATE_LIMIT_KEY_PREFIX}${ip}`;
    const secretSentinel = 'UPSTREAM_SECRET_DIAG_74C3C';
    const { cacheKey: infraCacheKey } = await computeExpectedFingerprintAndCacheKey({
      repoId: mainRepoId,
      nodeId: infraTargetId,
    });

    const scope = registry.createKeyScope('scenario-g', redis);
    const fetchCalls = { count: 0 };
    const nextFetchImpl: { fn: (init?: RequestInit) => Promise<Response> } = {
      fn: () => Promise.reject(new Error(`ECONNRESET ${secretSentinel}`)),
    };
    let stack: Awaited<ReturnType<typeof createProductionStack>> | undefined;
    let providerTimeoutStack: Awaited<ReturnType<typeof createProductionStack>> | undefined;
    let serviceDeadlineStack: Awaited<ReturnType<typeof createProductionStack>> | undefined;
    let primaryError: unknown;

    try {
      await ensureSafeFromUtcMidnight(redis);
      await scope.claimAbsentKeys([DEFAULT_QUOTA_KEY, rlKey, infraCacheKey]);
      stack = await createProductionStack({
        label: 'scenario-g-main',
        keyScope: scope,
        now: () => t0,
        riskReportRateLimitMax: 25,
        recordLogs: true,
        fetchImpl: (_url, init) => {
          fetchCalls.count += 1;
          return nextFetchImpl.fn(init);
        },
      });

      // 1. Real PostgreSQL repository gating errors (0 fetch, 0 quota)
      const dbErrorCases: readonly {
        readonly label: string;
        readonly url: string;
        readonly expectedStatus: number;
        readonly expectedCode: string;
      }[] = [
        {
          label: 'missing repo',
          url: `/api/v1/repos/${randomUUID()}/nodes/${infraTargetId}/risk-report`,
          expectedStatus: 404,
          expectedCode: 'REPO_NOT_FOUND',
        },
        {
          label: 'missing node',
          url: `/api/v1/repos/${mainRepoId}/nodes/${randomUUID()}/risk-report`,
          expectedStatus: 404,
          expectedCode: 'NODE_NOT_FOUND',
        },
        {
          label: 'queued repo',
          url: `/api/v1/repos/${queuedRepoId}/nodes/${infraTargetId}/risk-report`,
          expectedStatus: 409,
          expectedCode: 'GRAPH_NOT_READY',
        },
        {
          label: 'legacy unpersisted repo',
          url: `/api/v1/repos/${legacyRepoId}/nodes/${infraTargetId}/risk-report`,
          expectedStatus: 409,
          expectedCode: 'LEGACY_GRAPH_UNAVAILABLE',
        },
      ];
      for (const tc of dbErrorCases) {
        const res = await stack.app.inject({
          method: 'POST',
          url: tc.url,
          remoteAddress: ip,
          headers: { 'content-type': 'application/json' },
          payload: '{}',
        });
        expect(res.statusCode, tc.label).toBe(tc.expectedStatus);
        expect(res.headers['cache-control'], tc.label).toBe('no-store');
        expect(parseBody(res, apiErrorSchema).error.code, tc.label).toBe(tc.expectedCode);
      }
      expect(fetchCalls.count).toBe(0);
      expect(await redis.exists(DEFAULT_QUOTA_KEY)).toBe(0);

      // 2. Upstream provider infrastructure failures (including HTTP 504 classification)
      const providerErrorCases: readonly {
        readonly label: string;
        readonly impl: () => Promise<Response>;
        readonly expectedStatus: number;
        readonly expectedCode: string;
      }[] = [
        {
          label: 'network transport rejection',
          impl: () => Promise.reject(new Error(`ECONNRESET ${secretSentinel}`)),
          expectedStatus: 503,
          expectedCode: 'AI_PROVIDER_UNAVAILABLE',
        },
        {
          label: 'HTTP 503 upstream',
          impl: () =>
            Promise.resolve(new Response(`Service down ${secretSentinel}`, { status: 503 })),
          expectedStatus: 503,
          expectedCode: 'AI_PROVIDER_UNAVAILABLE',
        },
        {
          label: 'HTTP 429 upstream quota',
          impl: () => Promise.resolve(new Response(`Quota ${secretSentinel}`, { status: 429 })),
          expectedStatus: 429,
          expectedCode: 'AI_PROVIDER_QUOTA_EXHAUSTED',
        },
        {
          label: 'HTTP 504 upstream timeout',
          impl: () => Promise.resolve(new Response(`Timeout ${secretSentinel}`, { status: 504 })),
          expectedStatus: 504,
          expectedCode: 'AI_PROVIDER_TIMEOUT',
        },
      ];

      let expectedAttempts = 0;
      for (const tc of providerErrorCases) {
        nextFetchImpl.fn = tc.impl;
        const res = await stack.app.inject({
          method: 'POST',
          url: `/api/v1/repos/${mainRepoId}/nodes/${infraTargetId}/risk-report`,
          remoteAddress: ip,
          headers: { 'content-type': 'application/json' },
          payload: '{}',
        });
        expectedAttempts += 1;
        expect(res.statusCode, tc.label).toBe(tc.expectedStatus);
        expect(res.headers['cache-control'], tc.label).toBe('no-store');
        expect(parseBody(res, apiErrorSchema).error.code, tc.label).toBe(tc.expectedCode);
        expect(res.body, tc.label).not.toContain(secretSentinel);
        expect(fetchCalls.count, tc.label).toBe(expectedAttempts);
        expect(await redis.hget(DEFAULT_QUOTA_KEY, 'count'), tc.label).toBe(
          String(expectedAttempts),
        );
      }

      // 3. Contrast: invalid upstream 200 envelope (finishReason: SAFETY) -> 200 degraded (2 attempts, +2 quota), not cached
      nextFetchImpl.fn = () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              candidates: [{ finishReason: 'SAFETY', content: { role: 'model', parts: [] } }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
      const invalidEnvRes = await stack.app.inject({
        method: 'POST',
        url: `/api/v1/repos/${mainRepoId}/nodes/${infraTargetId}/risk-report`,
        remoteAddress: ip,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expectedAttempts += 2;
      expect(invalidEnvRes.statusCode).toBe(200);
      expect(parseBody(invalidEnvRes, riskReportResponseSchema).analysis).toMatchObject({
        status: 'degraded',
        degradationReason: 'OUTPUT_SCHEMA_INVALID',
      });
      expect(fetchCalls.count).toBe(expectedAttempts);
      expect(await redis.hget(DEFAULT_QUOTA_KEY, 'count')).toBe(String(expectedAttempts));
      expect(await redis.exists(infraCacheKey)).toBe(0);

      // 4a. Genuine local provider deadline (200 ms provider cap inside full 15,000 ms service deadline) -> 504 AI_PROVIDER_TIMEOUT
      const providerEntered = createDeferred();
      const providerAborted = createDeferred();
      const providerCalls = { count: 0 };
      providerTimeoutStack = await createProductionStack({
        label: 'scenario-g-provider-deadline',
        keyScope: scope,
        now: () => t0,
        riskReportRateLimitMax: 25,
        factories: {
          createProvider: (opts) => {
            const realProvider = createGeminiRiskReportProvider(opts);
            return {
              configuredModel: realProvider.configuredModel,
              generateRiskReportJson: (input) =>
                realProvider.generateRiskReportJson({
                  ...input,
                  timeoutMs: Math.min(input.timeoutMs, 200),
                }),
            };
          },
        },
        fetchImpl: createAbortableHangingFetch({
          onEnter: () => {
            providerCalls.count += 1;
            providerEntered.resolve();
          },
          onAbort: () => {
            providerAborted.resolve();
          },
          abortMessage: 'local provider deadline aborted fetch',
        }),
      });
      const providerReq = Promise.resolve(
        providerTimeoutStack.app.inject({
          method: 'POST',
          url: `/api/v1/repos/${mainRepoId}/nodes/${infraTargetId}/risk-report`,
          remoteAddress: ip,
          headers: { 'content-type': 'application/json' },
          payload: '{}',
        }),
      );
      const observedProviderReq = Promise.allSettled([providerReq]);
      providerTimeoutStack.record.pendingRequestsSettled = false;
      try {
        await withTimeout(providerEntered.promise, 5_000, 'local provider deadline fetch entered');
        await withTimeout(providerAborted.promise, 5_000, 'local provider deadline fetch aborted');
        const providerTimeoutRes = await withTimeout(
          providerReq,
          5_000,
          'local provider timeout HTTP',
        );
        expect(providerTimeoutRes.statusCode).toBe(504);
        expect(providerTimeoutRes.headers['cache-control']).toBe('no-store');
        expect(parseBody(providerTimeoutRes, apiErrorSchema).error.code).toBe(
          'AI_PROVIDER_TIMEOUT',
        );
        expect(providerCalls.count).toBe(1);
        expect(providerTimeoutStack.runtime.admission.getActiveCount()).toBe(0);
        expectedAttempts += 1;
        expect(await redis.hget(DEFAULT_QUOTA_KEY, 'count')).toBe(String(expectedAttempts));
        expect(await redis.exists(infraCacheKey)).toBe(0);
      } finally {
        await withTimeout(observedProviderReq, 5_000, 'providerReq settlement');
        providerTimeoutStack.record.pendingRequestsSettled = true;
      }

      // 4b. Genuine overall service deadline (2,000 ms real service budget — bounded real-clock pre-dispatch
      //     assumption over localhost PG+Redis — with provider local timer clamped to 10,000 ms so ONLY the
      //     service's real deadlineTimer fires and aborts fetchImpl) -> 504 AI_RISK_REPORT_TIMEOUT
      const serviceDeadlineEntered = createDeferred();
      const serviceDeadlineAborted = createDeferred();
      const serviceDeadlineCalls = { count: 0 };
      serviceDeadlineStack = await createProductionStack({
        label: 'scenario-g-service-deadline',
        keyScope: scope,
        now: () => t0,
        riskReportRateLimitMax: 25,
        factories: {
          createService: (opts) => createRiskReportService({ ...opts, timeoutMs: 2_000 }),
          createProvider: (opts) => {
            const realProvider = createGeminiRiskReportProvider(opts);
            return {
              configuredModel: realProvider.configuredModel,
              generateRiskReportJson: (input) =>
                realProvider.generateRiskReportJson({
                  ...input,
                  timeoutMs: Math.max(input.timeoutMs, 10_000),
                }),
            };
          },
        },
        fetchImpl: createAbortableHangingFetch({
          onEnter: () => {
            serviceDeadlineCalls.count += 1;
            serviceDeadlineEntered.resolve();
          },
          onAbort: () => {
            serviceDeadlineAborted.resolve();
          },
          abortMessage: 'overall service deadline aborted fetch',
        }),
      });
      const serviceDeadlineReq = Promise.resolve(
        serviceDeadlineStack.app.inject({
          method: 'POST',
          url: `/api/v1/repos/${mainRepoId}/nodes/${infraTargetId}/risk-report`,
          remoteAddress: ip,
          headers: { 'content-type': 'application/json' },
          payload: '{}',
        }),
      );
      const observedServiceDeadlineReq = Promise.allSettled([serviceDeadlineReq]);
      serviceDeadlineStack.record.pendingRequestsSettled = false;
      try {
        await withTimeout(serviceDeadlineEntered.promise, 5_000, 'service deadline fetch entered');
        await withTimeout(serviceDeadlineAborted.promise, 5_000, 'service deadline fetch aborted');
        const serviceTimeoutRes = await withTimeout(
          serviceDeadlineReq,
          5_000,
          'overall service timeout HTTP',
        );
        expect(serviceTimeoutRes.statusCode).toBe(504);
        expect(serviceTimeoutRes.headers['cache-control']).toBe('no-store');
        expect(parseBody(serviceTimeoutRes, apiErrorSchema).error.code).toBe(
          'AI_RISK_REPORT_TIMEOUT',
        );
        expect(serviceDeadlineCalls.count).toBe(1);
        expect(serviceDeadlineStack.runtime.admission.getActiveCount()).toBe(0);
        expectedAttempts += 1;
        expect(await redis.hget(DEFAULT_QUOTA_KEY, 'count')).toBe(String(expectedAttempts));
        expect(await redis.exists(infraCacheKey)).toBe(0);
      } finally {
        await withTimeout(observedServiceDeadlineReq, 5_000, 'serviceDeadlineReq settlement');
        serviceDeadlineStack.record.pendingRequestsSettled = true;
      }

      // 5. Real Redis quota store corruption (wrong-type string) -> 503 AI_QUOTA_UNAVAILABLE, 0 extra fetch
      await redis.del(DEFAULT_QUOTA_KEY);
      await redis.set(DEFAULT_QUOTA_KEY, 'corrupt-string-not-hash', 'EX', 300);
      const callsBeforeQuotaFault = fetchCalls.count;
      const quotaFaultRes = await stack.app.inject({
        method: 'POST',
        url: `/api/v1/repos/${mainRepoId}/nodes/${infraTargetId}/risk-report`,
        remoteAddress: ip,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(quotaFaultRes.statusCode).toBe(503);
      expect(quotaFaultRes.headers['cache-control']).toBe('no-store');
      expect(parseBody(quotaFaultRes, apiErrorSchema).error.code).toBe('AI_QUOTA_UNAVAILABLE');
      expect(fetchCalls.count).toBe(callsBeforeQuotaFault);
      expect(JSON.stringify(stack.logEntries)).not.toContain(secretSentinel);
    } catch (err) {
      primaryError = err;
    } finally {
      let teardownOk = true;
      await finalizeTestCleanup(
        primaryError,
        [
          {
            label: 'serviceDeadlineStack teardown',
            run: async () => {
              if (serviceDeadlineStack !== undefined) {
                try {
                  await serviceDeadlineStack.teardown();
                } catch (err) {
                  teardownOk = false;
                  throw err;
                }
              }
            },
          },
          {
            label: 'providerTimeoutStack teardown',
            run: async () => {
              if (providerTimeoutStack !== undefined) {
                try {
                  await providerTimeoutStack.teardown();
                } catch (err) {
                  teardownOk = false;
                  throw err;
                }
              }
            },
          },
          {
            label: 'stack teardown',
            run: async () => {
              if (stack !== undefined) {
                try {
                  await stack.teardown();
                } catch (err) {
                  teardownOk = false;
                  throw err;
                }
              }
            },
          },
          {
            label: 'Redis key cleanup',
            skipIf: () => !teardownOk,
            run: () => scope.cleanup(),
          },
        ],
        'Scenario G',
      );
    }
  });

  it.each([
    { embedded: true, expectedCap: 1 },
    { embedded: false, expectedCap: 2 },
  ])(
    'enforces real admission concurrency ($expectedCap) with immediately observed requests, exact quota/fetch accounting, and healthy graph/health routes',
    async ({ embedded, expectedCap }) => {
      const { adminRedis: redis } = requireInfra();
      const targetId = requireNodeId(mainNodeIds, 'src/core.ts::fn:targetFn');
      const ip = embedded ? '198.51.100.15' : '198.51.100.16';
      const rlKey = `${DEFAULT_RISK_REPORT_RATE_LIMIT_KEY_PREFIX}${ip}`;
      const graphRlKey = `${DEFAULT_GRAPH_RATE_LIMIT_KEY_PREFIX}${ip}`;
      const { cacheKey } = await computeExpectedFingerprintAndCacheKey({
        repoId: mainRepoId,
        nodeId: targetId,
      });

      const scope = registry.createKeyScope(`scenario-h-${embedded ? 'emb' : 'std'}`, redis);
      const enteredCount = { value: 0 };
      const fetchCalls = { count: 0 };
      const allEntered = createDeferred();
      const releaseFetch = createDeferred<Response>();
      let stack: Awaited<ReturnType<typeof createProductionStack>> | undefined;
      let observedPending: Promise<PromiseSettledResult<unknown>[]> | undefined;
      let primaryError: unknown;

      try {
        await ensureSafeFromUtcMidnight(redis);
        await scope.claimAbsentKeys([DEFAULT_QUOTA_KEY, rlKey, graphRlKey, cacheKey]);
        stack = await createProductionStack({
          label: `scenario-h-${embedded ? 'emb' : 'std'}`,
          keyScope: scope,
          now: () => t0,
          envOverrides: { RUN_EMBEDDED_WORKER: embedded },
          fetchImpl: (_url, init) => {
            if (init?.signal === undefined || init.signal === null) {
              return Promise.reject(
                new Error('Admission fetch fixture requires an AbortSignal on RequestInit.'),
              );
            }
            const signal = init.signal;
            fetchCalls.count += 1;
            enteredCount.value += 1;
            if (enteredCount.value === expectedCap) {
              allEntered.resolve();
            }
            return new Promise<Response>((resolve, reject) => {
              const onAbort = (): void => {
                reject(new Error('admission test fetch aborted'));
              };
              if (signal.aborted) {
                onAbort();
                return;
              }
              signal.addEventListener('abort', onAbort, { once: true });
              void releaseFetch.promise.then((res) => {
                signal.removeEventListener('abort', onAbort);
                resolve(res.clone());
              });
            });
          },
        });
        expect(stack.runtime.admission.maxConcurrent).toBe(expectedCap);

        const activeStack = stack;
        activeStack.record.pendingRequestsSettled = false;
        const pendingReqs = Array.from({ length: expectedCap }, () =>
          Promise.resolve(
            activeStack.app.inject({
              method: 'POST',
              url: `/api/v1/repos/${mainRepoId}/nodes/${targetId}/risk-report`,
              remoteAddress: ip,
              headers: { 'content-type': 'application/json' },
              payload: '{}',
            }),
          ),
        );
        observedPending = Promise.allSettled(pendingReqs);

        await withTimeout(allEntered.promise, 5_000, 'all admission slots entered');
        expect(stack.runtime.admission.getActiveCount()).toBe(expectedCap);
        expect(fetchCalls.count).toBe(expectedCap);
        expect(await redis.hget(DEFAULT_QUOTA_KEY, 'count')).toBe(String(expectedCap));

        const busyRes = await stack.app.inject({
          method: 'POST',
          url: `/api/v1/repos/${mainRepoId}/nodes/${targetId}/risk-report`,
          remoteAddress: ip,
          headers: { 'content-type': 'application/json' },
          payload: '{}',
        });
        expect(busyRes.statusCode).toBe(503);
        expect(busyRes.headers['retry-after']).toBe('1');
        expect(busyRes.headers['cache-control']).toBe('no-store');
        expect(parseBody(busyRes, apiErrorSchema).error.code).toBe('AI_RISK_REPORT_BUSY');
        expect(fetchCalls.count).toBe(expectedCap);
        expect(await redis.hget(DEFAULT_QUOTA_KEY, 'count')).toBe(String(expectedCap));

        expect((await stack.app.inject({ method: 'GET', url: '/api/v1/health' })).statusCode).toBe(
          200,
        );
        const graphRes = await stack.app.inject({
          method: 'GET',
          url: `/api/v1/repos/${mainRepoId}/graph?level=file`,
          remoteAddress: ip,
        });
        expect(graphRes.statusCode).toBe(200);
        expect(parseBody(graphRes, repositoryGraphViewResponseSchema).nodes.length).toBeGreaterThan(
          0,
        );

        releaseFetch.resolve(
          makeGeminiOkResponse('src/caller_targetFn.ts::fn:call_targetFn', 'targetFn'),
        );
        const settled = await withTimeout(Promise.all(pendingReqs), 5_000, 'admitted settlement');
        activeStack.record.pendingRequestsSettled = true;
        for (const res of settled) {
          expect(res.statusCode).toBe(200);
        }
        expect(stack.runtime.admission.getActiveCount()).toBe(0);

        const afterRes = await stack.app.inject({
          method: 'POST',
          url: `/api/v1/repos/${mainRepoId}/nodes/${targetId}/risk-report`,
          remoteAddress: ip,
          headers: { 'content-type': 'application/json' },
          payload: '{}',
        });
        expect(afterRes.statusCode).toBe(200);
      } catch (err) {
        primaryError = err;
      } finally {
        releaseFetch.resolve(
          makeGeminiOkResponse('src/caller_targetFn.ts::fn:call_targetFn', 'targetFn'),
        );
        let teardownOk = true;
        await finalizeTestCleanup(
          primaryError,
          [
            {
              label: 'pending inject settlement',
              run: async () => {
                if (observedPending !== undefined) {
                  await withTimeout(observedPending, 5_000, 'scenario H pending settle');
                }
                if (stack !== undefined) {
                  stack.record.pendingRequestsSettled = true;
                }
              },
            },
            {
              label: 'stack teardown',
              run: async () => {
                if (stack !== undefined) {
                  try {
                    await stack.teardown();
                  } catch (err) {
                    teardownOk = false;
                    throw err;
                  }
                }
              },
            },
            {
              label: 'Redis key cleanup',
              skipIf: () => !teardownOk,
              run: () => scope.cleanup(),
            },
          ],
          'Scenario H',
        );
      }
    },
  );

  it('enforces production default 10/hour real Redis IP rate limit (11th denied), isolates graph and ingestion buckets, and fails closed without standardRedis fallback on rate-limit Redis disconnect', async () => {
    const { adminRedis: redis } = requireInfra();
    const targetId = requireNodeId(mainNodeIds, 'src/core.ts::fn:rateLimitFn');
    const ipA = '198.51.100.17';
    const ipB = '198.51.100.18';
    const rrKeyA = `${DEFAULT_RISK_REPORT_RATE_LIMIT_KEY_PREFIX}${ipA}`;
    const rrKeyB = `${DEFAULT_RISK_REPORT_RATE_LIMIT_KEY_PREFIX}${ipB}`;
    const graphKeyA = `${DEFAULT_GRAPH_RATE_LIMIT_KEY_PREFIX}${ipA}`;
    const graphKeyB = `${DEFAULT_GRAPH_RATE_LIMIT_KEY_PREFIX}${ipB}`;
    const ingestKeyA = `${DEFAULT_RATE_LIMIT_KEY_PREFIX}POST:/api/v1/repos:${ipA}`;
    const { cacheKey } = await computeExpectedFingerprintAndCacheKey({
      repoId: mainRepoId,
      nodeId: targetId,
    });

    const scope = registry.createKeyScope('scenario-i', redis);
    const fetchCalls = { count: 0 };
    let stack: Awaited<ReturnType<typeof createProductionStack>> | undefined;
    let primaryError: unknown;

    try {
      await ensureSafeFromUtcMidnight(redis);
      await scope.claimAbsentKeys([
        DEFAULT_QUOTA_KEY,
        rrKeyA,
        rrKeyB,
        graphKeyA,
        graphKeyB,
        ingestKeyA,
        cacheKey,
      ]);

      stack = await createProductionStack({
        label: 'scenario-i',
        keyScope: scope,
        now: () => t0,
        graphRateLimitMax: 2,
        fetchImpl: () => {
          fetchCalls.count += 1;
          return Promise.resolve(
            makeGeminiOkResponse('src/caller_rateLimitFn.ts::fn:call_rateLimitFn', 'rateLimitFn'),
          );
        },
      });

      // 1. All 10 production-default requests succeed
      for (let i = 0; i < DEFAULT_RISK_REPORT_RATE_LIMIT_MAX; i += 1) {
        const ok = await stack.app.inject({
          method: 'POST',
          url: `/api/v1/repos/${mainRepoId}/nodes/${targetId}/risk-report`,
          remoteAddress: ipA,
          headers: { 'content-type': 'application/json' },
          payload: '{}',
        });
        expect(ok.statusCode, `Request #${String(i + 1)}`).toBe(200);
      }
      expect(fetchCalls.count).toBe(1);
      expect(await redis.hget(DEFAULT_QUOTA_KEY, 'count')).toBe('1');

      // 2. 11th request returns 429 RATE_LIMITED with bounded Retry-After matching error details
      const eleventh = await stack.app.inject({
        method: 'POST',
        url: `/api/v1/repos/${mainRepoId}/nodes/${targetId}/risk-report`,
        remoteAddress: ipA,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(eleventh.statusCode).toBe(429);
      expect(eleventh.headers['cache-control']).toBe('no-store');
      const retryAfter = Number.parseInt(eleventh.headers['retry-after'] ?? '', 10);
      expect(Number.isSafeInteger(retryAfter)).toBe(true);
      expect(retryAfter).toBeGreaterThanOrEqual(1);
      expect(retryAfter).toBeLessThanOrEqual(DEFAULT_RISK_REPORT_RATE_LIMIT_WINDOW_MS / 1000);
      const rateErr = parseBody(eleventh, apiErrorSchema);
      expect(rateErr.error.code).toBe('RATE_LIMITED');
      expect(rateErr.error.details?.retryAfterSec).toBe(retryAfter);
      expect(fetchCalls.count).toBe(1);

      expect(await redis.get(rrKeyA)).toBe('11');
      const pttl = await redis.pttl(rrKeyA);
      expect(pttl).toBeGreaterThan(0);
      expect(pttl).toBeLessThanOrEqual(DEFAULT_RISK_REPORT_RATE_LIMIT_WINDOW_MS);

      // 3. Graph GET + HEAD and ingestion buckets on ipA remain independent
      expect(
        (
          await stack.app.inject({
            method: 'GET',
            url: `/api/v1/repos/${mainRepoId}/graph?level=file`,
            remoteAddress: ipA,
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await stack.app.inject({
            method: 'HEAD',
            url: `/api/v1/repos/${mainRepoId}/graph?level=file`,
            remoteAddress: ipA,
          })
        ).statusCode,
      ).toBe(200);
      expect(await redis.get(graphKeyA)).toBe('2');

      const ingestCheck = await stack.app.inject({
        method: 'POST',
        url: '/api/v1/repos',
        remoteAddress: ipA,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(ingestCheck.statusCode).toBe(400);
      expect(await redis.get(ingestKeyA)).toBe('1');

      // 4. Disconnect ONLY dedicated riskReportRateLimitRedis -> fail closed (503) without standardRedis fallback
      const rateLimitStore = stack.runtime.rateLimitStore;
      await closeRedisClientConfirmed(stack.runtime.riskReportRateLimitRedis, {
        timeoutMs: 2_000,
        getOutstandingCommands: [() => rateLimitStore.getRiskReportOutstandingCommands()],
      });
      expect(stack.runtime.riskReportRateLimitRedis.status).toBe('end');
      expect(stack.apiRedis.status).toBe('ready');

      const offlineRr = await stack.app.inject({
        method: 'POST',
        url: `/api/v1/repos/${mainRepoId}/nodes/${targetId}/risk-report`,
        remoteAddress: ipB,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(offlineRr.statusCode).toBe(503);
      expect(offlineRr.headers['retry-after']).toBe('1');
      expect(offlineRr.headers['cache-control']).toBe('no-store');
      expect(parseBody(offlineRr, apiErrorSchema).error.code).toBe('SERVICE_UNAVAILABLE');
      expect(await redis.exists(rrKeyB)).toBe(0);

      expect((await stack.app.inject({ method: 'GET', url: '/api/v1/health' })).statusCode).toBe(
        200,
      );
      expect(
        (
          await stack.app.inject({
            method: 'GET',
            url: `/api/v1/repos/${mainRepoId}/graph?level=file`,
            remoteAddress: ipB,
          })
        ).statusCode,
      ).toBe(200);
      expect(await redis.get(graphKeyB)).toBe('1');
    } catch (err) {
      primaryError = err;
    } finally {
      let teardownOk = true;
      await finalizeTestCleanup(
        primaryError,
        [
          {
            label: 'stack teardown',
            run: async () => {
              if (stack !== undefined) {
                try {
                  await stack.teardown();
                } catch (err) {
                  teardownOk = false;
                  throw err;
                }
              }
            },
          },
          {
            label: 'Redis key cleanup',
            skipIf: () => !teardownOk,
            run: () => scope.cleanup(),
          },
        ],
        'Scenario I',
      );
    }
  });

  it('denies eligible requests on real Redis quota exhaustion with UTC-midnight safety, bounded Retry-After, zero provider calls, and unchanged state', async () => {
    const { adminRedis: redis } = requireInfra();
    const targetId = requireNodeId(mainNodeIds, 'src/core.ts::fn:quotaExhaustFn');
    const ip = '198.51.100.19';
    const rlKey = `${DEFAULT_RISK_REPORT_RATE_LIMIT_KEY_PREFIX}${ip}`;
    const { cacheKey } = await computeExpectedFingerprintAndCacheKey({
      repoId: mainRepoId,
      nodeId: targetId,
    });

    const scope = registry.createKeyScope('scenario-j', redis);
    const fetchCalls = { count: 0 };
    let stack: Awaited<ReturnType<typeof createProductionStack>> | undefined;
    let primaryError: unknown;

    try {
      const today = await ensureSafeFromUtcMidnight(redis);
      const nextMidnight = (today + 1) * UTC_DAY_SECONDS;
      await scope.claimAbsentKeys([DEFAULT_QUOTA_KEY, rlKey, cacheKey]);
      stack = await createProductionStack({
        label: 'scenario-j',
        keyScope: scope,
        now: () => t0,
        fetchImpl: () => {
          fetchCalls.count += 1;
          return Promise.resolve(
            makeGeminiOkResponse(
              'src/caller_quotaExhaustFn.ts::fn:call_quotaExhaustFn',
              'quotaExhaustFn',
            ),
          );
        },
      });

      await redis.hset(
        DEFAULT_QUOTA_KEY,
        'day',
        String(today),
        'count',
        String(DEFAULT_RISK_REPORT_DAILY_PROVIDER_ATTEMPTS),
      );
      await redis.expireat(DEFAULT_QUOTA_KEY, nextMidnight);

      const res = await stack.app.inject({
        method: 'POST',
        url: `/api/v1/repos/${mainRepoId}/nodes/${targetId}/risk-report`,
        remoteAddress: ip,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(res.statusCode).toBe(429);
      expect(res.headers['cache-control']).toBe('no-store');
      const retryAfter = Number.parseInt(res.headers['retry-after'] ?? '', 10);
      expect(Number.isSafeInteger(retryAfter)).toBe(true);
      expect(retryAfter).toBeGreaterThanOrEqual(1);
      expect(retryAfter).toBeLessThanOrEqual(UTC_DAY_SECONDS);
      const errBody = parseBody(res, apiErrorSchema);
      expect(errBody.error.code).toBe('AI_QUOTA_EXHAUSTED');
      expect(errBody.error.details?.retryAfterSec).toBe(retryAfter);
      expect(fetchCalls.count).toBe(0);
      expect(await redis.exists(cacheKey)).toBe(0);
      expect(await redis.hgetall(DEFAULT_QUOTA_KEY)).toEqual({
        day: String(today),
        count: String(DEFAULT_RISK_REPORT_DAILY_PROVIDER_ATTEMPTS),
      });
      expect(await readRedisExpireTime(redis, DEFAULT_QUOTA_KEY)).toBe(nextMidnight);
    } catch (err) {
      primaryError = err;
    } finally {
      let teardownOk = true;
      await finalizeTestCleanup(
        primaryError,
        [
          {
            label: 'stack teardown',
            run: async () => {
              if (stack !== undefined) {
                try {
                  await stack.teardown();
                } catch (err) {
                  teardownOk = false;
                  throw err;
                }
              }
            },
          },
          {
            label: 'Redis key cleanup',
            skipIf: () => !teardownOk,
            run: () => scope.cleanup(),
          },
        ],
        'Scenario J',
      );
    }
  });

  it('verifies real ioredis observer-before-connect readiness, distinguishes real cache faults vs synthetic store rejection vs shared AI outage, and confirms sanitized degraded startup', async () => {
    const { adminRedis: redis } = requireInfra();
    const targetId = requireNodeId(mainNodeIds, 'src/core.ts::fn:cacheFaultFn');
    const ip = '198.51.100.20';
    const rlKey = `${DEFAULT_RISK_REPORT_RATE_LIMIT_KEY_PREFIX}${ip}`;
    const { cacheKey } = await computeExpectedFingerprintAndCacheKey({
      repoId: mainRepoId,
      nodeId: targetId,
    });

    const scope = registry.createKeyScope('scenario-k', redis);
    const fetchCalls = { count: 0 };
    const injectSyntheticCacheStoreRejection = { active: false };
    let stack: Awaited<ReturnType<typeof createProductionStack>> | undefined;
    let degradedStack: Awaited<ReturnType<typeof createProductionStack>> | undefined;
    let primaryError: unknown;

    try {
      await ensureSafeFromUtcMidnight(redis);
      await scope.claimAbsentKeys([DEFAULT_QUOTA_KEY, rlKey, cacheKey]);
      stack = await createProductionStack({
        label: 'scenario-k-main',
        keyScope: scope,
        now: () => t0,
        skipReadinessWait: true,
        fetchImpl: () => {
          fetchCalls.count += 1;
          return Promise.resolve(
            makeGeminiOkResponse(
              'src/caller_cacheFaultFn.ts::fn:call_cacheFaultFn',
              'cacheFaultFn',
            ),
          );
        },
        // Scoped synthetic cache-store rejection wrapper for K3 ONLY (explicitly NOT a real Redis command rejection)
        factories: {
          createCacheStore: (opts) => {
            const realStore = createRedisRiskReportCacheStore(opts);
            return {
              ...realStore,
              get(input) {
                if (injectSyntheticCacheStoreRejection.active) {
                  return Promise.reject(new Error('synthetic cache-store read rejection'));
                }
                return realStore.get(input);
              },
              set(input) {
                if (injectSyntheticCacheStoreRejection.active) {
                  return Promise.reject(new Error('synthetic cache-store write rejection'));
                }
                return realStore.set(input);
              },
            };
          },
        },
      });

      const rlClient = stack.runtime.riskReportRateLimitRedis;
      const aiClient = stack.runtime.riskReportAiRedis;
      expect(rlClient).not.toBe(stack.apiRedis);
      expect(aiClient).not.toBe(stack.apiRedis);
      expect(aiClient).not.toBe(rlClient);
      expect(rlClient.status).toBe('wait');
      expect(aiClient.status).toBe('wait');

      for (const c of [rlClient, aiClient]) {
        expect(c.options.enableOfflineQueue).toBe(false);
        expect(c.options.autoResendUnfulfilledCommands).toBe(false);
        expect(c.options.maxRetriesPerRequest).toBe(0);
        expect(c.options.reconnectOnError).toBeNull();
        expect(c.options.enableAutoPipelining).toBe(false);
        expect(c.options.maintNotifications).toBe('disabled');
      }

      // Prove real ioredis readiness listeners are installed BEFORE EITHER lazy connect() call,
      // while allowing ioredis._connect() to register its own internal 'ready' listener afterward.
      const readinessEvents: string[] = [];
      const origRlOnce = rlClient.once.bind(rlClient);
      const origAiOnce = aiClient.once.bind(aiClient);
      const origRlConnect = rlClient.connect.bind(rlClient);
      const origAiConnect = aiClient.connect.bind(aiClient);

      const rlOnceSpy = vi.spyOn(rlClient, 'once').mockImplementation((eventName, listener) => {
        if (eventName === 'ready') readinessEvents.push('observe:rl');
        return origRlOnce(eventName, listener);
      });
      const aiOnceSpy = vi.spyOn(aiClient, 'once').mockImplementation((eventName, listener) => {
        if (eventName === 'ready') readinessEvents.push('observe:ai');
        return origAiOnce(eventName, listener);
      });
      const rlConnectSpy = vi.spyOn(rlClient, 'connect').mockImplementation((...args) => {
        readinessEvents.push('connect:rl');
        return origRlConnect(...args);
      });
      const aiConnectSpy = vi.spyOn(aiClient, 'connect').mockImplementation((...args) => {
        readinessEvents.push('connect:ai');
        return origAiConnect(...args);
      });

      try {
        const readiness = await stack.runtime.waitForRedisReadiness(5_000);
        expect(readiness).toEqual({
          aborted: false,
          standardRedisReady: true,
          riskReportRateLimitRedisReady: true,
          riskReportAiRedisReady: true,
        });
      } finally {
        rlOnceSpy.mockRestore();
        aiOnceSpy.mockRestore();
        rlConnectSpy.mockRestore();
        aiConnectSpy.mockRestore();
      }

      const firstObserveRl = readinessEvents.indexOf('observe:rl');
      const firstObserveAi = readinessEvents.indexOf('observe:ai');
      const firstConnectRl = readinessEvents.indexOf('connect:rl');
      const firstConnectAi = readinessEvents.indexOf('connect:ai');
      expect(firstObserveRl).toBeGreaterThanOrEqual(0);
      expect(firstObserveAi).toBeGreaterThanOrEqual(0);
      expect(firstConnectRl).toBeGreaterThanOrEqual(0);
      expect(firstConnectAi).toBeGreaterThanOrEqual(0);
      expect(firstObserveRl).toBeLessThan(firstConnectRl);
      expect(firstObserveRl).toBeLessThan(firstConnectAi);
      expect(firstObserveAi).toBeLessThan(firstConnectRl);
      expect(firstObserveAi).toBeLessThan(firstConnectAi);
      expect(rlClient.status).toBe('ready');
      expect(aiClient.status).toBe('ready');

      // K1: Real Redis wrong-type HASH at cacheKey -> real Lua fails open, real quota authorizes -> 200
      await redis.hset(cacheKey, 'bad', 'hash');
      await redis.expire(cacheKey, 300);
      const k1Res = await stack.app.inject({
        method: 'POST',
        url: `/api/v1/repos/${mainRepoId}/nodes/${targetId}/risk-report`,
        remoteAddress: ip,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(k1Res.statusCode).toBe(200);
      expect(fetchCalls.count).toBe(1);
      expect(await redis.hget(DEFAULT_QUOTA_KEY, 'count')).toBe('1');
      await redis.del(cacheKey);

      // K2: Real Redis oversized (>256 KiB) string at cacheKey -> real Lua STRLEN [-4] fails open -> 200
      await redis.set(cacheKey, 'x'.repeat(MAX_RISK_REPORT_CACHE_VALUE_UTF8_BYTES + 1), 'EX', 300);
      const k2Res = await stack.app.inject({
        method: 'POST',
        url: `/api/v1/repos/${mainRepoId}/nodes/${targetId}/risk-report`,
        remoteAddress: ip,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(k2Res.statusCode).toBe(200);
      expect(fetchCalls.count).toBe(2);
      expect(await redis.hget(DEFAULT_QUOTA_KEY, 'count')).toBe('2');
      await redis.del(cacheKey);

      // K3: Synthetic cache-store rejection (service-level fail-open; real quota on riskReportAiRedis still runs)
      injectSyntheticCacheStoreRejection.active = true;
      const k3Res = await stack.app.inject({
        method: 'POST',
        url: `/api/v1/repos/${mainRepoId}/nodes/${targetId}/risk-report`,
        remoteAddress: ip,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(k3Res.statusCode).toBe(200);
      expect(fetchCalls.count).toBe(3);
      expect(await redis.hget(DEFAULT_QUOTA_KEY, 'count')).toBe('3');
      injectSyntheticCacheStoreRejection.active = false;

      // K4: Real complete shared riskReportAiRedis disconnect -> cache fails open, THEN quota fails closed (503, 0 fetch)
      const quotaStore = stack.runtime.quotaStore;
      const cacheStore = stack.runtime.cacheStore;
      await closeRedisClientConfirmed(aiClient, {
        timeoutMs: 2_000,
        getOutstandingCommands: [
          () => quotaStore.getOutstandingCommands(),
          () => cacheStore.getOutstandingCommands(),
        ],
      });
      expect(aiClient.status).toBe('end');
      const k4Res = await stack.app.inject({
        method: 'POST',
        url: `/api/v1/repos/${mainRepoId}/nodes/${targetId}/risk-report`,
        remoteAddress: ip,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(k4Res.statusCode).toBe(503);
      expect(k4Res.headers['cache-control']).toBe('no-store');
      expect(parseBody(k4Res, apiErrorSchema).error.code).toBe('AI_QUOTA_UNAVAILABLE');
      expect(fetchCalls.count).toBe(3);

      const shutOutcome = await stack.lifecycle.shutdown('SIGTERM');
      expect(shutOutcome).toEqual({
        confirmed: true,
        timedOut: false,
        fatal: false,
        exitCode: 0,
        phase: 'closed',
      });
      expect(rlClient.status).toBe('end');
      expect(aiClient.status).toBe('end');
      expect(stack.confirmedCloseResults).toEqual([
        {
          label: 'risk_report_rate_limit_redis',
          result: confirmedRedisCloseMatcher(1),
        },
        {
          label: 'risk_report_ai_redis',
          result: confirmedRedisCloseMatcher(2),
        },
      ]);

      // K5: Real degraded startup against a verified-refusing loopback port with secret password -> sanitized AI logs + confirmed close
      const refusingPort = await getVerifiedRefusingLoopbackPort();
      const secretPw = ['SECRET', 'DEGRADED', 'PW', '74C3C'].join('_');
      degradedStack = await createProductionStack({
        label: 'scenario-k-degraded',
        now: () => t0,
        skipReadinessWait: true,
        recordLogs: true,
        envOverrides: {
          REDIS_URL: `redis://default:${secretPw}@127.0.0.1:${String(refusingPort)}/15`,
        },
      });
      const degradedSummary = await degradedStack.runtime.waitForRedisReadiness(300);
      expect(degradedSummary).toEqual({
        aborted: false,
        standardRedisReady: false,
        riskReportRateLimitRedisReady: false,
        riskReportAiRedisReady: false,
      });
      expect(degradedStack.record.unexpectedFetchCalls).toEqual([]);

      const aiLogs = degradedStack.logEntries.filter((entry) => {
        const first = entry.args[0];
        return (
          typeof first === 'object' &&
          first !== null &&
          ('role' in first || 'commandPolicy' in first)
        );
      });
      expect(aiLogs.length).toBeGreaterThanOrEqual(2);
      const serializedAi = JSON.stringify(aiLogs);
      expect(serializedAi).not.toContain(secretPw);
      expect(serializedAi).not.toContain('ECONNREFUSED');
      expect(serializedAi).not.toContain('redis://');

      const degradedOutcome = await degradedStack.lifecycle.shutdown('EXPLICIT');
      expect(degradedOutcome).toEqual({
        confirmed: true,
        timedOut: false,
        fatal: false,
        exitCode: 0,
        phase: 'closed',
      });
      expect(degradedStack.runtime.riskReportRateLimitRedis.status).toBe('end');
      expect(degradedStack.runtime.riskReportAiRedis.status).toBe('end');
    } catch (err) {
      primaryError = err;
    } finally {
      let teardownOk = true;
      await finalizeTestCleanup(
        primaryError,
        [
          {
            label: 'degradedStack teardown',
            run: async () => {
              if (degradedStack !== undefined) {
                try {
                  await degradedStack.teardown();
                } catch (err) {
                  teardownOk = false;
                  throw err;
                }
              }
            },
          },
          {
            label: 'stack teardown',
            run: async () => {
              if (stack !== undefined) {
                try {
                  await stack.teardown();
                } catch (err) {
                  teardownOk = false;
                  throw err;
                }
              }
            },
          },
          {
            label: 'Redis key cleanup',
            skipIf: () => !teardownOk,
            run: () => scope.cleanup(),
          },
        ],
        'Scenario K',
      );
    }
  });

  it('propagates real loopback HTTP disconnects to active inference and retains admission during a genuinely active in-flight PostgreSQL transaction', async () => {
    const { adminRedis: redis } = requireInfra();
    const targetId = requireNodeId(mainNodeIds, 'src/core.ts::fn:disconnectFn');
    const loopbackRlKey = `${DEFAULT_RISK_REPORT_RATE_LIMIT_KEY_PREFIX}127.0.0.1`;
    const { cacheKey } = await computeExpectedFingerprintAndCacheKey({
      repoId: mainRepoId,
      nodeId: targetId,
    });

    const scope = registry.createKeyScope('scenario-l', redis);
    const fetchEntered = createDeferred();
    const fetchAborted = createDeferred();
    const fetchCalls = { count: 0 };

    const activeReqs: http.ClientRequest[] = [];
    let lDbHandle: CustomDbOwnershipHandle | undefined;
    let tableLock: IsolatedNodesTableLock | undefined;
    let stack: Awaited<ReturnType<typeof createProductionStack>> | undefined;
    let primaryError: unknown;

    try {
      // Acquire custom DB handle and lock pool INSIDE the protected try block via suite registry
      lDbHandle = registry.createCustomDbHandle('scenario-l-db', testDbUrl, 3);
      // Test-only transaction timeout override (5 s lock/statement, 8 s tx vs production 1 s / 3 s / 5 s)
      // so L2 can hold a genuinely active REPEATABLE READ READ ONLY `nodes` query under a test-owned lock.
      const lRepo = createGraphQueryRepository(lDbHandle.client.db, {
        timeouts: { lockTimeoutMs: 5_000, statementTimeoutMs: 5_000, transactionTimeoutMs: 8_000 },
      });
      tableLock = registry.createNodesTableLock(testDbUrl, 'scenario-l');

      await scope.claimAbsentKeys([DEFAULT_QUOTA_KEY, loopbackRlKey, cacheKey]);
      stack = await createProductionStack({
        label: 'scenario-l',
        keyScope: scope,
        now: () => t0,
        customDbHandle: lDbHandle,
        repositoryOverride: lRepo,
        fetchImpl: createAbortableHangingFetch({
          onEnter: () => {
            fetchCalls.count += 1;
            fetchEntered.resolve();
          },
          onAbort: () => {
            fetchAborted.resolve();
          },
          abortMessage: 'aborted by loopback disconnect',
        }),
      });

      const baseUrl = await stack.app.listen({ host: '127.0.0.1', port: 0 });
      const activeApp = stack.app;
      const sendLoopback = () => {
        const serverClosed = createDeferred();
        activeApp.server.once('connection', (socket) => {
          socket.once('close', () => {
            serverClosed.resolve();
          });
        });
        const req = http.request(
          new URL(`/api/v1/repos/${mainRepoId}/nodes/${targetId}/risk-report`, baseUrl),
          {
            method: 'POST',
            agent: false,
            headers: {
              'content-type': 'application/json',
              'content-length': '2',
              connection: 'close',
            },
          },
        );
        activeReqs.push(req);
        req.on('error', () => undefined);
        const clientClosed = createDeferred();
        req.once('close', () => {
          clientClosed.resolve();
        });
        req.end('{}');
        return { req, clientClosed: clientClosed.promise, serverClosed: serverClosed.promise };
      };

      // L1: Client disconnects during active mocked Gemini inference
      const l1 = sendLoopback();
      await withTimeout(fetchEntered.promise, 5_000, 'L1 fetch entered');
      expect(stack.runtime.admission.getActiveCount()).toBe(1);

      l1.req.destroy();
      await withTimeout(l1.clientClosed, 5_000, 'L1 client socket closed');
      await withTimeout(l1.serverClosed, 5_000, 'L1 server socket closed');
      await withTimeout(fetchAborted.promise, 5_000, 'L1 fetch aborted');
      expect(await stack.runtime.admission.waitForIdle({ timeoutMs: 5_000 })).toEqual({
        idle: true,
        activeCount: 0,
      });
      expect(await redis.exists(cacheKey)).toBe(0);

      // L2: Client disconnects during genuinely active in-flight PostgreSQL `nodes`-locked transaction
      const lockHolderPid = await tableLock.acquire();
      const callsBeforeL2 = fetchCalls.count;
      const l2 = sendLoopback();
      const evidenceQueryPid = await waitForBlockedNodesQueryInPg(testDbName, lockHolderPid, 5_000);
      expect(stack.runtime.admission.getActiveCount()).toBe(1);

      l2.req.destroy();
      await withTimeout(l2.clientClosed, 5_000, 'L2 client socket closed');
      await withTimeout(l2.serverClosed, 5_000, 'L2 server socket closed');
      await assertNodesQueryStillBlockedInPg(testDbName, evidenceQueryPid, lockHolderPid);
      expect(stack.runtime.admission.getActiveCount()).toBe(1);

      await tableLock.rollback();
      expect(await stack.runtime.admission.waitForIdle({ timeoutMs: 5_000 })).toEqual({
        idle: true,
        activeCount: 0,
      });
      expect(fetchCalls.count).toBe(callsBeforeL2);
      expect(await redis.exists(cacheKey)).toBe(0);
    } catch (err) {
      primaryError = err;
    } finally {
      let settlementOk = true;
      await finalizeTestCleanup(
        primaryError,
        [
          {
            label: 'L2 lock dispose',
            run: async () => {
              if (tableLock !== undefined) {
                await tableLock.dispose();
              }
            },
          },
          {
            label: 'L2 client sockets & stack teardown',
            run: async () => {
              for (const req of activeReqs) {
                req.destroy();
              }
              if (stack !== undefined) {
                try {
                  await stack.teardown();
                } catch (err) {
                  settlementOk = false;
                  throw err;
                }
              }
            },
          },
          {
            label: 'L2 unregistered DB handle close',
            run: async () => {
              if (lDbHandle !== undefined && isUnregisteredOpenDbHandle(lDbHandle)) {
                await withTimeout(lDbHandle.client.close(), 5_000, 'L2 unregistered DB close');
                lDbHandle.closed = true;
              }
            },
          },
          {
            label: 'Redis key cleanup',
            skipIf: () => !settlementOk,
            run: () => scope.cleanup(),
          },
        ],
        'Scenario L',
      );
    }
  });

  it('coordinates confirmed lifecycle shutdown during active loopback inference in exact ordered disposal with idempotent repeat shutdown', async () => {
    const { adminRedis: redis } = requireInfra();
    const targetId = requireNodeId(mainNodeIds, 'src/core.ts::fn:shutdownFn');
    const loopbackRlKey = `${DEFAULT_RISK_REPORT_RATE_LIMIT_KEY_PREFIX}127.0.0.1`;
    const { cacheKey } = await computeExpectedFingerprintAndCacheKey({
      repoId: mainRepoId,
      nodeId: targetId,
    });

    const scope = registry.createKeyScope('scenario-m1', redis);
    const m1Events: string[] = [];
    const m1FetchEntered = createDeferred();
    const m1FetchAborted = createDeferred();
    let m1DbHandle: CustomDbOwnershipHandle | undefined;
    let m1Stack: Awaited<ReturnType<typeof createProductionStack>> | undefined;
    let m1Req: http.ClientRequest | undefined;
    let primaryError: unknown;

    try {
      m1DbHandle = registry.createCustomDbHandle('scenario-m1-db', testDbUrl, 3);
      await scope.claimAbsentKeys([DEFAULT_QUOTA_KEY, loopbackRlKey, cacheKey]);
      m1Stack = await createProductionStack({
        label: 'scenario-m1',
        keyScope: scope,
        now: () => t0,
        customDbHandle: m1DbHandle,
        onLifecycleEvent: (ev) => {
          m1Events.push(ev);
        },
        fetchImpl: createAbortableHangingFetch({
          onEnter: () => {
            m1Events.push('fetch.entered');
            m1FetchEntered.resolve();
          },
          onAbort: () => {
            m1Events.push('fetch.aborted');
            m1FetchAborted.resolve();
          },
          abortMessage: 'shutdown abort',
        }),
      });

      const baseUrl = await m1Stack.app.listen({ host: '127.0.0.1', port: 0 });
      const httpDone = createDeferred<number>();
      m1Req = http.request(
        new URL(`/api/v1/repos/${mainRepoId}/nodes/${targetId}/risk-report`, baseUrl),
        {
          method: 'POST',
          agent: false,
          headers: {
            'content-type': 'application/json',
            'content-length': '2',
            connection: 'close',
          },
        },
      );
      m1Req.on('error', () => {
        httpDone.resolve(0);
      });
      m1Req.once('response', (res) => {
        res.resume();
        res.once('end', () => {
          httpDone.resolve(res.statusCode ?? 0);
        });
      });
      m1Req.end('{}');

      await withTimeout(m1FetchEntered.promise, 5_000, 'M1 fetch entered');
      const shutPromise = m1Stack.lifecycle.shutdown('SIGTERM');
      await withTimeout(m1FetchAborted.promise, 5_000, 'M1 fetch aborted');
      expect(await withTimeout(httpDone.promise, 5_000, 'M1 HTTP 503 after abort')).toBe(503);

      const m1Outcome = await withTimeout(shutPromise, 5_000, 'M1 shutdown outcome');
      expect(m1Outcome).toEqual({
        confirmed: true,
        timedOut: false,
        fatal: false,
        exitCode: 0,
        phase: 'closed',
      });
      expect(m1Stack.exitCodes).toEqual([0]);
      expect(m1Stack.runtime.admission.getActiveCount()).toBe(0);
      expect(m1Stack.runtime.riskReportRateLimitRedis.status).toBe('end');
      expect(m1Stack.runtime.riskReportAiRedis.status).toBe('end');
      expect(m1Stack.runtime.rateLimitStore.getRiskReportOutstandingCommands()).toBe(0);
      expect(m1Stack.runtime.quotaStore.getOutstandingCommands()).toBe(0);
      expect(m1Stack.runtime.cacheStore.getOutstandingCommands()).toBe(0);

      expect(m1Stack.confirmedCloserCounts.get('risk_report_rate_limit_redis')).toBe(1);
      expect(m1Stack.confirmedCloserCounts.get('risk_report_ai_redis')).toBe(1);
      expect(m1Stack.confirmedCloseResults).toEqual([
        {
          label: 'risk_report_rate_limit_redis',
          result: confirmedRedisCloseMatcher(1),
        },
        {
          label: 'risk_report_ai_redis',
          result: confirmedRedisCloseMatcher(2),
        },
      ]);
      expect(m1Events).toEqual([
        'fetch.entered',
        'fetch.aborted',
        'http.close.start',
        'http.close.done',
        'standard_redis.close',
        'confirmed_redis:risk_report_rate_limit_redis:start',
        'confirmed_redis:risk_report_rate_limit_redis:done',
        'confirmed_redis:risk_report_ai_redis:start',
        'confirmed_redis:risk_report_ai_redis:done',
        'db.close',
      ]);

      // Repeated shutdown trigger is idempotent and causes zero duplicate disposal
      const repeatOutcome = await m1Stack.lifecycle.shutdown('SIGINT');
      expect(repeatOutcome).toEqual(m1Outcome);
      expect(m1Stack.confirmedCloserCounts.get('risk_report_rate_limit_redis')).toBe(1);
      expect(m1Stack.confirmedCloserCounts.get('risk_report_ai_redis')).toBe(1);
      expect(m1Events.filter((e) => e === 'db.close')).toHaveLength(1);
    } catch (err) {
      primaryError = err;
    } finally {
      let settlementOk = true;
      await finalizeTestCleanup(
        primaryError,
        [
          {
            label: 'M1 socket & stack teardown',
            run: async () => {
              m1Req?.destroy();
              if (m1Stack !== undefined) {
                try {
                  await m1Stack.teardown();
                } catch (err) {
                  settlementOk = false;
                  throw err;
                }
              }
            },
          },
          {
            label: 'M1 unregistered DB handle close',
            run: async () => {
              if (m1DbHandle !== undefined && isUnregisteredOpenDbHandle(m1DbHandle)) {
                await withTimeout(m1DbHandle.client.close(), 5_000, 'M1 unregistered DB close');
                m1DbHandle.closed = true;
              }
            },
          },
          {
            label: 'Redis key cleanup',
            skipIf: () => !settlementOk,
            run: () => scope.cleanup(),
          },
        ],
        'Scenario M1',
      );
    }
  });

  it('blocks premature Redis and PostgreSQL disposal across observation timeout while a real PostgreSQL transaction holds admission after disconnect, then completes single ordered deferred cleanup with monotonic exitCode 1', async () => {
    const { adminRedis: redis } = requireInfra();
    const targetId = requireNodeId(mainNodeIds, 'src/core.ts::fn:shutdownFn');
    const loopbackRlKey = `${DEFAULT_RISK_REPORT_RATE_LIMIT_KEY_PREFIX}127.0.0.1`;
    const { cacheKey } = await computeExpectedFingerprintAndCacheKey({
      repoId: mainRepoId,
      nodeId: targetId,
    });

    const scope = registry.createKeyScope('scenario-m2', redis);
    const m2Events: string[] = [];
    const m2FetchCalls = { count: 0 };
    let m2DbHandle: CustomDbOwnershipHandle | undefined;
    let tableLock: IsolatedNodesTableLock | undefined;
    let m2Stack: Awaited<ReturnType<typeof createProductionStack>> | undefined;
    let m2Req: http.ClientRequest | undefined;
    let m2ShutPromise: Promise<ShutdownOutcome> | undefined;
    let m2PendingCleanup: Promise<ShutdownOutcome> | undefined;
    let restoreWaitForIdle: (() => void) | undefined;
    let primaryError: unknown;

    try {
      // Acquire custom DB handle and lock pool INSIDE the protected try block via suite registry
      m2DbHandle = registry.createCustomDbHandle('scenario-m2-db', testDbUrl, 3);
      // Test-only transaction timeout override (5 s lock/statement, 8 s tx vs production 1 s / 3 s / 5 s)
      // so M2 can observe a genuinely active PostgreSQL transaction across the 150 ms shutdown timeout.
      const m2Repo = createGraphQueryRepository(m2DbHandle.client.db, {
        timeouts: { lockTimeoutMs: 5_000, statementTimeoutMs: 5_000, transactionTimeoutMs: 8_000 },
      });
      tableLock = registry.createNodesTableLock(testDbUrl, 'scenario-m2');

      await scope.claimAbsentKeys([DEFAULT_QUOTA_KEY, loopbackRlKey, cacheKey]);
      m2Stack = await createProductionStack({
        label: 'scenario-m2',
        keyScope: scope,
        now: () => t0,
        closeTimeoutMs: 150,
        customDbHandle: m2DbHandle,
        repositoryOverride: m2Repo,
        onLifecycleEvent: (ev) => {
          m2Events.push(ev);
        },
        fetchImpl: () => {
          m2FetchCalls.count += 1;
          return Promise.resolve(
            makeGeminiOkResponse('src/caller_shutdownFn.ts::fn:call_shutdownFn', 'shutdownFn'),
          );
        },
      });

      const waitForIdleEntered = createDeferred();
      let waitForIdleSettled = false;
      const origWaitForIdle = m2Stack.runtime.admission.waitForIdle;
      const waitForIdleSpy = vi
        .spyOn(m2Stack.runtime.admission, 'waitForIdle')
        .mockImplementation((opts) => {
          waitForIdleEntered.resolve();
          return origWaitForIdle(opts).then((res) => {
            waitForIdleSettled = true;
            return res;
          });
        });
      restoreWaitForIdle = () => {
        waitForIdleSpy.mockRestore();
      };

      const baseUrl = await m2Stack.app.listen({ host: '127.0.0.1', port: 0 });
      const serverSocketClosed = createDeferred();
      m2Stack.app.server.once('connection', (socket) => {
        socket.once('close', () => {
          serverSocketClosed.resolve();
        });
      });

      const lockHolderPid = await tableLock.acquire();

      m2Req = http.request(
        new URL(`/api/v1/repos/${mainRepoId}/nodes/${targetId}/risk-report`, baseUrl),
        {
          method: 'POST',
          agent: false,
          headers: {
            'content-type': 'application/json',
            'content-length': '2',
            connection: 'close',
          },
        },
      );
      m2Req.on('error', () => undefined);
      const clientClosed = createDeferred();
      m2Req.once('close', () => {
        clientClosed.resolve();
      });
      m2Req.end('{}');

      // 1. Confirm exact evidence-query backend PID is actively blocked by lockHolderPid
      const evidenceQueryPid = await waitForBlockedNodesQueryInPg(testDbName, lockHolderPid, 5_000);
      expect(m2Stack.runtime.admission.getActiveCount()).toBe(1);

      // 2. Disconnect client, confirm BOTH sockets closed, and recheck active PG block
      m2Req.destroy();
      await withTimeout(clientClosed.promise, 5_000, 'M2 client socket closed');
      await withTimeout(serverSocketClosed.promise, 5_000, 'M2 server socket closed');
      await assertNodesQueryStillBlockedInPg(testDbName, evidenceQueryPid, lockHolderPid);
      expect(m2Stack.runtime.admission.getActiveCount()).toBe(1);

      // 3. Shutdown hits real onClose waitForIdle() barrier -> observation timeout preserves live Redis & PG
      m2ShutPromise = m2Stack.lifecycle.shutdown('SIGTERM');
      await withTimeout(waitForIdleEntered.promise, 5_000, 'M2 real onClose waitForIdle entered');
      expect(waitForIdleSettled).toBe(false);

      const m2TimedOut = await withTimeout(m2ShutPromise, 5_000, 'M2 observation timeout');
      m2PendingCleanup = m2TimedOut.pendingCleanup;
      expect(m2TimedOut).toMatchObject({
        confirmed: false,
        timedOut: true,
        exitCode: 1,
        phase: 'unconfirmed_shutdown',
      });
      await assertNodesQueryStillBlockedInPg(testDbName, evidenceQueryPid, lockHolderPid);
      expect(waitForIdleSettled).toBe(false);
      expect(m2Stack.exitCodes).toEqual([1]);
      expect(m2Stack.confirmedCloserCounts.size).toBe(0);
      expect(m2Stack.confirmedCloseResults).toEqual([]);
      expect(m2Stack.runtime.riskReportRateLimitRedis.status).toBe('ready');
      expect(m2Stack.runtime.riskReportAiRedis.status).toBe('ready');
      expect(await m2DbHandle.client.ping()).toBe(true);
      expect(m2Events).toEqual(['http.close.start']);

      // 4. Release PostgreSQL lock -> real tx finishes -> admission idle -> single ordered deferred cleanup
      await tableLock.rollback();
      if (m2PendingCleanup === undefined) {
        throw new Error('Expected pendingCleanup on timed-out shutdown outcome.');
      }
      const m2Late = await withTimeout(m2PendingCleanup, 5_000, 'M2 deferred cleanup');
      expect(waitForIdleSettled).toBe(true);
      expect(m2Late).toEqual({
        confirmed: true,
        timedOut: true,
        fatal: false,
        exitCode: 1,
        phase: 'closed',
      });
      expect(m2Stack.exitCodes.length).toBeGreaterThanOrEqual(2);
      expect(m2Stack.exitCodes.every((c) => c === 1)).toBe(true);
      expect(m2FetchCalls.count).toBe(0);
      expect(m2Stack.runtime.admission.getActiveCount()).toBe(0);
      expect(m2Stack.runtime.riskReportRateLimitRedis.status).toBe('end');
      expect(m2Stack.runtime.riskReportAiRedis.status).toBe('end');
      expect(m2Stack.runtime.rateLimitStore.getRiskReportOutstandingCommands()).toBe(0);
      expect(m2Stack.runtime.quotaStore.getOutstandingCommands()).toBe(0);
      expect(m2Stack.runtime.cacheStore.getOutstandingCommands()).toBe(0);
      expect(m2Stack.confirmedCloserCounts.get('risk_report_rate_limit_redis')).toBe(1);
      expect(m2Stack.confirmedCloserCounts.get('risk_report_ai_redis')).toBe(1);
      expect(m2Stack.confirmedCloseResults).toEqual([
        {
          label: 'risk_report_rate_limit_redis',
          result: confirmedRedisCloseMatcher(1),
        },
        {
          label: 'risk_report_ai_redis',
          result: confirmedRedisCloseMatcher(2),
        },
      ]);
      expect(m2Events).toEqual([
        'http.close.start',
        'http.close.done',
        'standard_redis.close',
        'confirmed_redis:risk_report_rate_limit_redis:start',
        'confirmed_redis:risk_report_rate_limit_redis:done',
        'confirmed_redis:risk_report_ai_redis:start',
        'confirmed_redis:risk_report_ai_redis:done',
        'db.close',
      ]);

      // Repeated shutdown after late cleanup cannot repeat downstream disposal
      await m2Stack.lifecycle.shutdown('SIGINT');
      expect(m2Stack.confirmedCloserCounts.get('risk_report_rate_limit_redis')).toBe(1);
      expect(m2Stack.confirmedCloserCounts.get('risk_report_ai_redis')).toBe(1);
      expect(m2Events.filter((e) => e === 'db.close')).toHaveLength(1);
    } catch (err) {
      primaryError = err;
    } finally {
      let settlementOk = true;
      await finalizeTestCleanup(
        primaryError,
        [
          {
            label: 'M2 lock dispose',
            run: async () => {
              if (tableLock !== undefined) {
                try {
                  await tableLock.dispose();
                } catch (err) {
                  settlementOk = false;
                  throw err;
                }
              }
            },
          },
          {
            label: 'M2 socket, spy & shutdown/pendingCleanup settlement',
            run: async () => {
              m2Req?.destroy();
              restoreWaitForIdle?.();
              try {
                if (m2ShutPromise !== undefined) {
                  const settled = await withTimeout(
                    m2ShutPromise,
                    10_000,
                    'M2 cleanup shutdown settle',
                  );
                  m2PendingCleanup ??= settled.pendingCleanup;
                }
                if (m2PendingCleanup !== undefined) {
                  await withTimeout(m2PendingCleanup, 10_000, 'M2 cleanup pendingCleanup');
                }
              } catch (err) {
                settlementOk = false;
                throw err;
              }
            },
          },
          {
            label: 'M2 stack teardown',
            run: async () => {
              if (m2Stack !== undefined) {
                try {
                  await m2Stack.teardown();
                } catch (err) {
                  settlementOk = false;
                  throw err;
                }
              }
            },
          },
          {
            label: 'M2 unregistered DB handle close',
            run: async () => {
              if (m2DbHandle !== undefined && isUnregisteredOpenDbHandle(m2DbHandle)) {
                await withTimeout(m2DbHandle.client.close(), 5_000, 'M2 unregistered DB close');
                m2DbHandle.closed = true;
              }
            },
          },
          {
            label: 'Redis key cleanup',
            skipIf: () => !settlementOk,
            run: () => scope.cleanup(),
          },
        ],
        'Scenario M2',
      );
    }
  });
});
