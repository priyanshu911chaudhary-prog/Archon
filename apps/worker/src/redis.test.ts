import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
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
  type ConfirmedClosableRedisClient,
  type CreateFastFailRedisClientOptions,
  type RedisCloseUnconfirmedReason,
} from './redis.js';

function createClientWithRawPolicy(redisUrl: string, rawPolicy: unknown) {
  return createFastFailRedisClient({
    redisUrl,
    lazyConnect: true,
    commandPolicy: rawPolicy as CreateFastFailRedisClientOptions['commandPolicy'],
  });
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

class FakeConfirmedRedisClient extends EventEmitter implements ConfirmedClosableRedisClient {
  status: string;
  quitCalls = 0;
  readonly disconnectArgs: (boolean | undefined)[] = [];

  private readonly onQuitImpl: () => Promise<unknown>;
  private readonly onDisconnectImpl: (reconnect?: boolean) => void;

  constructor(options: {
    readonly initialStatus: string;
    readonly onQuit?: (self: FakeConfirmedRedisClient) => Promise<unknown>;
    readonly onDisconnect?: (self: FakeConfirmedRedisClient, reconnect?: boolean) => void;
  }) {
    super();
    this.status = options.initialStatus;
    this.onQuitImpl = () =>
      options.onQuit !== undefined ? options.onQuit(this) : Promise.resolve('OK');
    this.onDisconnectImpl = (reconnect?: boolean) => {
      options.onDisconnect?.(this, reconnect);
    };
  }

  quit(): Promise<unknown> {
    this.quitCalls += 1;
    return this.onQuitImpl();
  }

  disconnect(reconnect?: boolean): void {
    this.disconnectArgs.push(reconnect);
    this.onDisconnectImpl(reconnect);
  }

  transitionToEnd(): void {
    this.status = 'end';
    this.emit('end');
  }
}

async function expectUnconfirmedError(
  promise: Promise<unknown>,
  expectedReason: RedisCloseUnconfirmedReason,
  expectedTerminalReached: boolean,
  forbiddenSubstrings: readonly string[] = [],
): Promise<RedisCloseUnconfirmedError> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(RedisCloseUnconfirmedError);
  if (!(caught instanceof RedisCloseUnconfirmedError)) {
    throw new Error(`Expected RedisCloseUnconfirmedError(${expectedReason}).`);
  }
  expect(caught.code).toBe('REDIS_CLOSE_UNCONFIRMED');
  expect(caught.reason).toBe(expectedReason);
  expect(caught.terminalStatusReached).toBe(expectedTerminalReached);
  expect(caught.cause).toBeUndefined();
  for (const forbidden of forbiddenSubstrings) {
    expect(caught.message).not.toContain(forbidden);
  }
  return caught;
}

describe('parseBullMqConnectionOptions and sanitizeRedisTarget', () => {
  it('parses plain redis:// URLs using the explicit port and omits tls', () => {
    const config = parseBullMqConnectionOptions('redis://127.0.0.1:6380');

    expect(config).toEqual({
      host: '127.0.0.1',
      port: 6380,
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
    });
    expect('tls' in config).toBe(false);
    expect('username' in config).toBe(false);
    expect('password' in config).toBe(false);
  });

  it('falls back to port 6379 only when omitted, enables tls for rediss://, decodes credentials, and parses db index', () => {
    const config = parseBullMqConnectionOptions(
      'rediss://default:p%40ss%3Aword@upstash.example.io/2',
    );

    expect(config).toEqual({
      host: 'upstash.example.io',
      port: 6379,
      username: 'default',
      password: 'p@ss:word',
      db: 2,
      tls: {},
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
    });
  });

  it('rejects non-redis protocols, empty strings, invalid ports, and invalid db paths with RedisConfigError', () => {
    const badUrls = [
      '',
      '   ',
      'http://127.0.0.1:6380',
      'postgresql://user:pass@127.0.0.1:5432/archon',
      'redis://127.0.0.1:6380/not-a-db',
      'redis://127.0.0.1:6380/1/2',
      'redis://:pass@127.0.0.1:6380/%ZZ',
      'not-a-url',
    ];

    for (const url of badUrls) {
      expect(() => parseBullMqConnectionOptions(url), `Expected error for ${url}`).toThrow(
        RedisConfigError,
      );
    }
  });

  it('sanitizes Redis URLs to host:port and never leaks username or password', () => {
    const secretUrl = 'rediss://admin_user:super_secret_redis_pw@cool-redis.upstash.io:6399/3';
    const sanitized = sanitizeRedisTarget(secretUrl);

    expect(sanitized).toBe('cool-redis.upstash.io:6399');
    expect(sanitized).not.toContain('admin_user');
    expect(sanitized).not.toContain('super_secret_redis_pw');

    expect(sanitizeRedisTarget('http://bad.example.com')).toBe('<invalid-redis-url>');
  });
  it('computes capped exponential reconnect delays and rejects waitForRedisReady promptly with reconnect: true', async () => {
    expect(computeFastFailRetryDelay(1)).toBe(500);
    expect(computeFastFailRetryDelay(4)).toBe(2000);
    expect(computeFastFailRetryDelay(20)).toBe(10_000);
    expect(computeFastFailRetryDelay(100)).toBe(10_000);

    const client = createFastFailRedisClient({
      redisUrl: 'redis://127.0.0.1:1',
      reconnect: true,
    });
    try {
      await expect(waitForRedisReady(client, 60)).rejects.toThrow();
    } finally {
      await closeRedisClient(client, 200);
      await closeRedisClientConfirmed(client, { timeoutMs: 500 });
    }
  });

  it('preserves default standard-policy options identically when commandPolicy is omitted or explicitly standard', () => {
    const omittedClient = createFastFailRedisClient({
      redisUrl: 'redis://redis.example.invalid:6380/4',
      lazyConnect: true,
    });
    const explicitStandardClient = createFastFailRedisClient({
      redisUrl: 'redis://redis.example.invalid:6380/4',
      lazyConnect: true,
      commandPolicy: 'standard',
    });

    try {
      for (const client of [omittedClient, explicitStandardClient]) {
        expect(client.status).toBe('wait');
        expect(client.options.enableOfflineQueue).toBe(false);
        expect(client.options.maxRetriesPerRequest).toBe(2);
        expect(client.options.autoResendUnfulfilledCommands).toBe(true);
        expect(client.options.reconnectOnError).toBeNull();
        expect(client.options.maintNotifications).toBe('auto');
        expect(client.options.connectTimeout).toBe(5_000);
        expect(client.options.db).toBe(4);
      }
    } finally {
      omittedClient.disconnect(false);
      explicitStandardClient.disconnect(false);
    }
  });

  it('configures hardened risk-report transport options without initiating connections when lazyConnect is true', () => {
    const reconnectEnabled = createFastFailRedisClient({
      redisUrl: 'rediss://svc_user:p%40ss%3A123@cache.example.invalid:6390/15',
      lazyConnect: true,
      reconnect: true,
      commandPolicy: 'risk-report',
    });
    const reconnectDisabled = createFastFailRedisClient({
      redisUrl: 'redis://cache.example.invalid:6379/2',
      lazyConnect: true,
      reconnect: false,
      commandPolicy: 'risk-report',
    });

    try {
      expect(reconnectEnabled.status).toBe('wait');
      expect(reconnectEnabled.options.enableOfflineQueue).toBe(false);
      expect(reconnectEnabled.options.autoResendUnfulfilledCommands).toBe(false);
      expect(reconnectEnabled.options.maxRetriesPerRequest).toBe(0);
      expect(reconnectEnabled.options.reconnectOnError).toBeNull();
      expect(reconnectEnabled.options.enableAutoPipelining).toBe(false);
      expect(reconnectEnabled.options.maintNotifications).toBe('disabled');
      expect(reconnectEnabled.options.connectTimeout).toBe(5_000);
      expect(reconnectEnabled.options.protocol).toBe(3);
      expect(reconnectEnabled.options.replyMapping).toBe('legacy');
      expect(reconnectEnabled.options.stringNumbers).toBe(false);
      expect(reconnectEnabled.options.host).toBe('cache.example.invalid');
      expect(reconnectEnabled.options.port).toBe(6390);
      expect(reconnectEnabled.options.username).toBe('svc_user');
      expect(reconnectEnabled.options.password).toBe('p@ss:123');
      expect(reconnectEnabled.options.db).toBe(15);
      expect(reconnectEnabled.options.tls).toBeDefined();
      expect(reconnectEnabled.options.retryStrategy).toBe(computeFastFailRetryDelay);

      expect(reconnectDisabled.status).toBe('wait');
      expect(reconnectDisabled.options.maxRetriesPerRequest).toBe(0);
      expect(reconnectDisabled.options.autoResendUnfulfilledCommands).toBe(false);
      expect(reconnectDisabled.options.maintNotifications).toBe('disabled');
      expect(typeof reconnectDisabled.options.retryStrategy).toBe('function');
      if (typeof reconnectDisabled.options.retryStrategy === 'function') {
        expect(reconnectDisabled.options.retryStrategy(1)).toBeNull();
      }
    } finally {
      reconnectEnabled.disconnect(false);
      reconnectDisabled.disconnect(false);
    }
  });

  it('rejects invalid runtime commandPolicy and sanitizes invalid URL errors under risk-report policy', () => {
    for (const badPolicy of ['', 'aggressive', 'SECRET_POLICY_TOKEN', 123, null]) {
      let caught: unknown;
      try {
        createClientWithRawPolicy('redis://127.0.0.1:6379', badPolicy);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(RedisConfigError);
      if (caught instanceof RedisConfigError) {
        expect(caught.message).toBe('Invalid Redis commandPolicy configuration.');
        expect(caught.cause).toBeUndefined();
        expect(caught.message).not.toContain('SECRET_POLICY_TOKEN');
      }
    }

    const secretPath = '/SECRET_DB_PATH_999';
    let urlErr: unknown;
    try {
      createFastFailRedisClient({
        redisUrl: `redis://user:SECRET_PW_999@127.0.0.1:6379${secretPath}`,
        lazyConnect: true,
        commandPolicy: 'risk-report',
      });
    } catch (err) {
      urlErr = err;
    }
    expect(urlErr).toBeInstanceOf(RedisConfigError);
    if (urlErr instanceof RedisConfigError) {
      expect(urlErr.message).toBe('Invalid Redis URL configuration for risk-report transport.');
      expect(urlErr.cause).toBeUndefined();
      expect(urlErr.message).not.toContain('SECRET_DB_PATH_999');
      expect(urlErr.message).not.toContain('SECRET_PW_999');
    }
  });

  it('attaches a sanitized error listener for risk-report clients without leaking raw diagnostics or credentials', () => {
    const noLoggerClient = createFastFailRedisClient({
      redisUrl: 'redis://127.0.0.1:6379',
      lazyConnect: true,
      commandPolicy: 'risk-report',
    });

    const warnings: { readonly obj: unknown; readonly msg?: string }[] = [];
    const loggedClient = createFastFailRedisClient({
      redisUrl: 'redis://admin:SUPER_SECRET_PW_74C1@cache.example.invalid:6388/15',
      lazyConnect: true,
      commandPolicy: 'risk-report',
      logger: {
        warn(obj: unknown, msg?: string): void {
          warnings.push({ obj, msg });
        },
      },
    });

    try {
      expect(noLoggerClient.listenerCount('error')).toBe(1);
      expect(() =>
        noLoggerClient.emit('error', new Error('SYNTHETIC_NO_LOGGER_DIAGNOSTIC')),
      ).not.toThrow();

      expect(loggedClient.listenerCount('error')).toBe(1);
      const syntheticErr = new Error(
        'READONLY synthetic raw diagnostic containing SUPER_SECRET_PW_74C1 and raw snippet text',
      );
      loggedClient.emit('error', syntheticErr);

      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toEqual({
        obj: { target: 'cache.example.invalid:6388', commandPolicy: 'risk-report' },
        msg: 'Risk-report Redis client error',
      });
      const serialized = JSON.stringify(warnings);
      expect(serialized).not.toContain('SUPER_SECRET_PW_74C1');
      expect(serialized).not.toContain('READONLY');
      expect(serialized).not.toContain('raw snippet text');
    } finally {
      noLoggerClient.disconnect(false);
      loggedClient.disconnect(false);
    }
  });
});

describe('closeRedisClientConfirmed (Batch 7.4C.3a)', () => {
  it('confirms graceful QUIT on a ready client only after terminal end and zero outstanding commands, cleans up timers/listeners, and observes late QUIT rejection', async () => {
    vi.useFakeTimers();
    const lateQuitDeferred = createDeferred<string>();
    try {
      // 1. QUIT resolves without 'end' -> MUST stay pending until 'end' actually arrives
      const quitResolveGate = createDeferred<string>();
      const client = new FakeConfirmedRedisClient({
        initialStatus: 'ready',
        onQuit: () => quitResolveGate.promise,
      });
      const unrelatedListener = () => undefined;
      client.on('end', unrelatedListener);

      let resolvedEarly = false;
      const closing = closeRedisClientConfirmed(client, {
        timeoutMs: 1_000,
        quitGraceMs: 500,
        getOutstandingCommands: [() => 0, () => 0],
      }).then((res) => {
        resolvedEarly = true;
        return res;
      });

      quitResolveGate.resolve('OK');
      await Promise.resolve();
      await Promise.resolve();
      expect(resolvedEarly).toBe(false);
      expect(client.quitCalls).toBe(1);
      expect(client.disconnectArgs).toEqual([]);

      // Emitting 'end' while status is still 'ready' MUST NOT confirm termination
      client.emit('end');
      await Promise.resolve();
      expect(resolvedEarly).toBe(false);

      // Real terminal transition confirms graceful QUIT and cleans up timers & owned listener
      client.transitionToEnd();
      const res = await closing;
      expect(res).toEqual({
        confirmed: true,
        status: 'end',
        method: 'quit',
        outstandingVerified: true,
        inspectorCount: 2,
      });
      expect(client.rawListeners('end')).toEqual([unrelatedListener]);
      expect(vi.getTimerCount()).toBe(0);

      // 2. Terminal 'end' arriving BEFORE QUIT settles completes promptly and observes late rejection
      const earlyEndClient = new FakeConfirmedRedisClient({
        initialStatus: 'ready',
        onQuit: () => lateQuitDeferred.promise,
      });
      const earlyClosing = closeRedisClientConfirmed(earlyEndClient, {
        timeoutMs: 1_000,
        quitGraceMs: 500,
        getOutstandingCommands: [() => 0],
      });

      earlyEndClient.transitionToEnd();
      const earlyRes = await earlyClosing;
      expect(earlyRes).toEqual({
        confirmed: true,
        status: 'end',
        method: 'quit',
        outstandingVerified: true,
        inspectorCount: 1,
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      lateQuitDeferred.reject(new Error('late quit socket closed'));
      await Promise.resolve();
      await Promise.resolve();
      vi.useRealTimers();
    }
  });

  it('falls back to disconnect(false) on QUIT rejection, sync throw, hanging QUIT, QUIT-without-end, and all non-ready states including connect/close and real lazy ioredis', async () => {
    vi.useFakeTimers();
    const hangingQuit = createDeferred<string>();
    try {
      // 1. Async QUIT rejection -> immediate disconnect(false) fallback
      const rejectedClient = new FakeConfirmedRedisClient({
        initialStatus: 'ready',
        onQuit: () => Promise.reject(new Error('READONLY secret://cred')),
        onDisconnect: (self) => {
          queueMicrotask(() => {
            self.transitionToEnd();
          });
        },
      });
      const rejRes = await closeRedisClientConfirmed(rejectedClient, {
        timeoutMs: 1_000,
        quitGraceMs: 500,
        getOutstandingCommands: [() => 0],
      });
      expect(rejRes).toEqual({
        confirmed: true,
        status: 'end',
        method: 'disconnect_fallback',
        outstandingVerified: true,
        inspectorCount: 1,
      });
      expect(rejectedClient.quitCalls).toBe(1);
      expect(rejectedClient.disconnectArgs).toEqual([false]);
      expect(vi.getTimerCount()).toBe(0);

      // 2. Synchronous QUIT throw -> immediate disconnect(false) fallback (sync 'end' during disconnect)
      const syncThrowClient = new FakeConfirmedRedisClient({
        initialStatus: 'ready',
        onQuit: () => {
          throw new Error('sync quit boom');
        },
        onDisconnect: (self) => {
          self.transitionToEnd();
        },
      });
      const syncRes = await closeRedisClientConfirmed(syncThrowClient, {
        timeoutMs: 1_000,
        quitGraceMs: 500,
        getOutstandingCommands: [() => 0],
      });
      expect(syncRes.method).toBe('disconnect_fallback');
      expect(syncThrowClient.disconnectArgs).toEqual([false]);
      expect(vi.getTimerCount()).toBe(0);

      // 3. Hanging QUIT -> quitGraceMs expires -> disconnect(false) -> late QUIT rejection observed
      const hangingClient = new FakeConfirmedRedisClient({
        initialStatus: 'ready',
        onQuit: () => hangingQuit.promise,
        onDisconnect: (self) => {
          self.transitionToEnd();
        },
      });
      const hangPromise = closeRedisClientConfirmed(hangingClient, {
        timeoutMs: 1_000,
        quitGraceMs: 200,
        getOutstandingCommands: [() => 0],
      });
      await vi.advanceTimersByTimeAsync(200);
      const hangRes = await hangPromise;
      expect(hangRes.method).toBe('disconnect_fallback');
      expect(hangingClient.quitCalls).toBe(1);
      expect(hangingClient.disconnectArgs).toEqual([false]);
      expect(vi.getTimerCount()).toBe(0);

      // 4. QUIT resolves 'OK' without terminal 'end' ever arriving -> fallback -> unconfirmed at 1 overall deadline
      const unrelatedListener = () => undefined;
      const quitOkNeverEnds = new FakeConfirmedRedisClient({
        initialStatus: 'ready',
        onQuit: () => Promise.resolve('OK'),
      });
      quitOkNeverEnds.on('end', unrelatedListener);
      const neverEndsPromise = closeRedisClientConfirmed(quitOkNeverEnds, {
        timeoutMs: 300,
        quitGraceMs: 100,
        getOutstandingCommands: [() => 0],
      });
      const neverEndsAssertion = expectUnconfirmedError(
        neverEndsPromise,
        'TERMINAL_STATE_UNCONFIRMED',
        false,
      );
      await vi.advanceTimersByTimeAsync(300);
      await neverEndsAssertion;
      expect(quitOkNeverEnds.quitCalls).toBe(1);
      expect(quitOkNeverEnds.disconnectArgs).toEqual([false]);
      expect(quitOkNeverEnds.rawListeners('end')).toEqual([unrelatedListener]);
      expect(vi.getTimerCount()).toBe(0);

      // 5. All non-ready states (connecting, connect, reconnecting, close, wait) skip QUIT and call disconnect(false)
      for (const status of ['connecting', 'connect', 'reconnecting', 'close', 'wait'] as const) {
        const nonReady = new FakeConfirmedRedisClient({
          initialStatus: status,
          onDisconnect: (self) => {
            self.transitionToEnd();
          },
        });
        const res = await closeRedisClientConfirmed(nonReady, {
          timeoutMs: 500,
          getOutstandingCommands: [() => 0],
        });
        expect(res.method, status).toBe('disconnect_fallback');
        expect(nonReady.quitCalls, status).toBe(0);
        expect(nonReady.disconnectArgs, status).toEqual([false]);
        expect(nonReady.listenerCount('end'), status).toBe(0);
        expect(vi.getTimerCount(), status).toBe(0);
      }
    } finally {
      hangingQuit.reject(new Error('late hanging quit failure'));
      await Promise.resolve();
      await Promise.resolve();
      vi.useRealTimers();
    }

    // 6. Real lazy ioredis risk-report client transitions to 'end' via disconnect(false) without connecting
    const realLazy = createFastFailRedisClient({
      redisUrl: 'redis://127.0.0.1:6399',
      lazyConnect: true,
      reconnect: true,
      commandPolicy: 'risk-report',
    });
    expect(realLazy.status).toBe('wait');
    const lazyRes = await closeRedisClientConfirmed(realLazy, {
      timeoutMs: 500,
      getOutstandingCommands: [() => 0],
    });
    expect(lazyRes).toEqual({
      confirmed: true,
      status: 'end',
      method: 'disconnect_fallback',
      outstandingVerified: true,
      inspectorCount: 1,
    });
    expect(realLazy.status).toBe('end');
  });

  it('enforces the authoritative performance.now() deadline even before overdue timer callbacks execute across already_closed, no-inspector, terminal-state, and settlement paths', async () => {
    vi.useFakeTimers();
    let stalledNow = 1_000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => stalledNow);

    try {
      // 1. Already terminal with settled commands -> no QUIT, no disconnect
      const alreadyEnded = new FakeConfirmedRedisClient({ initialStatus: 'end' });
      const res1 = await closeRedisClientConfirmed(alreadyEnded, {
        getOutstandingCommands: [() => 0],
      });
      expect(res1).toEqual({
        confirmed: true,
        status: 'end',
        method: 'already_closed',
        outstandingVerified: true,
        inspectorCount: 1,
      });
      expect(alreadyEnded.quitCalls).toBe(0);
      expect(alreadyEnded.disconnectArgs).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);

      // 2. Omitted inspector -> confirms terminal 'end' only, explicitly sets outstandingVerified: false
      const noInspectorRes = await closeRedisClientConfirmed(alreadyEnded);
      expect(noInspectorRes).toEqual({
        confirmed: true,
        status: 'end',
        method: 'already_closed',
        outstandingVerified: false,
        inspectorCount: 0,
      });
      expect(vi.getTimerCount()).toBe(0);

      // 3. No-inspector path when performance.now() jumps past deadline BEFORE overallTimer executes -> rejects
      let noInspReads = 0;
      nowSpy.mockImplementation(() => {
        noInspReads += 1;
        return noInspReads === 1 ? 1_000 : 1_100;
      });
      await expectUnconfirmedError(
        closeRedisClientConfirmed(alreadyEnded, { timeoutMs: 100 }),
        'TERMINAL_STATE_UNCONFIRMED',
        true,
      );
      expect(vi.getTimerCount()).toBe(0);

      // 4. Terminal 'end' observed during event-loop stall (performance.now() >= deadlineMs, timer NOT fired) -> rejects
      stalledNow = 2_000;
      nowSpy.mockImplementation(() => stalledNow);
      const lateEndClient = new FakeConfirmedRedisClient({
        initialStatus: 'connecting',
        onDisconnect: (self) => {
          stalledNow = 2_150;
          self.transitionToEnd();
        },
      });
      const unrelatedListener = () => undefined;
      lateEndClient.on('end', unrelatedListener);
      await expectUnconfirmedError(
        closeRedisClientConfirmed(lateEndClient, {
          timeoutMs: 100,
          getOutstandingCommands: [() => 0],
        }),
        'TERMINAL_STATE_UNCONFIRMED',
        true,
      );
      expect(lateEndClient.rawListeners('end')).toEqual([unrelatedListener]);
      expect(vi.getTimerCount()).toBe(0);

      // 5. Outstanding commands settling to 0 only after performance.now() passes deadline (timer NOT fired) -> rejects
      stalledNow = 3_000;
      await expectUnconfirmedError(
        closeRedisClientConfirmed(alreadyEnded, {
          timeoutMs: 100,
          getOutstandingCommands: [
            () => {
              stalledNow = 3_100;
              return 0;
            },
          ],
        }),
        'OUTSTANDING_COMMANDS_UNSETTLED',
        true,
      );
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      nowSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('enforces one shared overall deadline across QUIT, disconnect fallback, and delayed command polling with zero leaked timers', async () => {
    vi.useFakeTimers();
    const sharedQuit = createDeferred<string>();
    try {
      // 1. Delayed command settlement BEFORE overall deadline succeeds
      let remainingOps = 2;
      const delayedClient = new FakeConfirmedRedisClient({
        initialStatus: 'ready',
        onQuit: (self) => {
          self.transitionToEnd();
          setTimeout(() => {
            remainingOps = 0;
          }, 30).unref();
          return Promise.resolve('OK');
        },
      });
      const delayedPromise = closeRedisClientConfirmed(delayedClient, {
        timeoutMs: 200,
        pollIntervalMs: 10,
        getOutstandingCommands: [() => remainingOps],
      });
      await vi.advanceTimersByTimeAsync(40);
      expect(await delayedPromise).toEqual({
        confirmed: true,
        status: 'end',
        method: 'quit',
        outstandingVerified: true,
        inspectorCount: 1,
      });
      expect(vi.getTimerCount()).toBe(0);

      // 2. Shared overall timeout across all 3 phases:
      //    QUIT consumes 100 ms -> disconnect takes 60 ms -> polling gets only 40 ms remaining (total 200 ms, NOT multiplied)
      let multiPhaseOps = 1;
      const multiPhaseClient = new FakeConfirmedRedisClient({
        initialStatus: 'ready',
        onQuit: () => sharedQuit.promise,
        onDisconnect: (self) => {
          setTimeout(() => {
            self.transitionToEnd();
          }, 60).unref();
        },
      });
      const multiPromise = closeRedisClientConfirmed(multiPhaseClient, {
        timeoutMs: 200,
        quitGraceMs: 100,
        pollIntervalMs: 10,
        getOutstandingCommands: [() => multiPhaseOps],
      });
      const multiAssertion = expectUnconfirmedError(
        multiPromise,
        'OUTSTANDING_COMMANDS_UNSETTLED',
        true,
      );
      await vi.advanceTimersByTimeAsync(200);
      await multiAssertion;
      multiPhaseOps = 0;
      expect(multiPhaseClient.quitCalls).toBe(1);
      expect(multiPhaseClient.disconnectArgs).toEqual([false]);
      expect(multiPhaseClient.listenerCount('end')).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      sharedQuit.reject(new Error('late multi-phase quit error'));
      await Promise.resolve();
      await Promise.resolve();
      vi.useRealTimers();
    }
  });

  it('rejects invalid config, unsettled or invalid outstanding counts, throwing inspectors, and sync disconnect throws with sanitized errors and zero timer/listener leaks', async () => {
    vi.useFakeTimers();
    const secretSentinel = 'SECRET_REDIS_CLOSE_SENTINEL_74C3A';
    const unrelatedListener = () => undefined;

    try {
      // 1. Invalid timeout / grace / poll configuration
      const dummyEnd = new FakeConfirmedRedisClient({ initialStatus: 'end' });
      for (const badOpts of [
        { timeoutMs: 0 },
        { timeoutMs: MAX_CONFIRMED_REDIS_CLOSE_TIMEOUT_MS + 1 },
        { timeoutMs: 100, quitGraceMs: 101 },
        { pollIntervalMs: 0 },
        { pollIntervalMs: MAX_CONFIRMED_REDIS_POLL_INTERVAL_MS + 1 },
      ]) {
        await expectUnconfirmedError(
          closeRedisClientConfirmed(dummyEnd, badOpts),
          'INVALID_CLOSE_CONFIG',
          false,
        );
        expect(vi.getTimerCount()).toBe(0);
      }

      // 2. Invalid outstanding counts (-1, 1.5, NaN, Infinity) -> INVALID_OUTSTANDING_COUNT
      for (const badCount of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expectUnconfirmedError(
          closeRedisClientConfirmed(dummyEnd, {
            timeoutMs: 100,
            getOutstandingCommands: [() => badCount],
          }),
          'INVALID_OUTSTANDING_COUNT',
          true,
        );
        expect(vi.getTimerCount()).toBe(0);
      }

      // 3. Throwing outstanding inspector -> OUTSTANDING_INSPECTOR_FAILED without leaking raw message
      await expectUnconfirmedError(
        closeRedisClientConfirmed(dummyEnd, {
          timeoutMs: 100,
          getOutstandingCommands: [
            () => {
              throw new Error(`Inspector boom ${secretSentinel}`);
            },
          ],
        }),
        'OUTSTANDING_INSPECTOR_FAILED',
        true,
        [secretSentinel],
      );
      expect(vi.getTimerCount()).toBe(0);

      // 4. Synchronous disconnect(false) throw -> DISCONNECT_FAILED without leaking raw message, listeners, or timers
      const throwingDisconnect = new FakeConfirmedRedisClient({
        initialStatus: 'connecting',
        onDisconnect: () => {
          throw new Error(`Disconnect failure ${secretSentinel}`);
        },
      });
      throwingDisconnect.on('end', unrelatedListener);
      await expectUnconfirmedError(
        closeRedisClientConfirmed(throwingDisconnect, {
          timeoutMs: 100,
          getOutstandingCommands: [() => 0],
        }),
        'DISCONNECT_FAILED',
        false,
        [secretSentinel],
      );
      expect(throwingDisconnect.rawListeners('end')).toEqual([unrelatedListener]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
