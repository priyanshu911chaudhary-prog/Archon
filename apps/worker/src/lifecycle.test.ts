import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  CONFIRMED_REDIS_CLOSER_LABELS,
  createWorkerServiceLifecycle,
  type ConfirmedRedisCloser,
  type ConfirmedRedisCloserLabel,
  type ShutdownOutcome,
  type SignalTargetLike,
  type UnconfirmedShutdownInfo,
  type WorkerServiceLifecycle,
} from './lifecycle.js';
import { ParserIntegrationError, classifyParserRunnerError } from './parser-integration.js';
import { ParserRunnerError } from './parser-runner.js';
import { IngestionCancelledError, type IngestionProcessorJob } from './processor.js';
import { closeWorkerWithTimeout, shutdownWorkerResources } from './queue.js';
import { RedisCloseUnconfirmedError, type ConfirmedRedisCloseResult } from './redis.js';

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (err: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeSignalTarget extends EventEmitter implements SignalTargetLike {
  override on(event: 'SIGINT' | 'SIGTERM', listener: () => void): this {
    return super.on(event, listener);
  }
  override removeListener(event: 'SIGINT' | 'SIGTERM', listener: () => void): this {
    return super.removeListener(event, listener);
  }
}

function makeDummyJob(): IngestionProcessorJob {
  return {
    id: 'job-1',
    data: {
      repoId: '00000000-0000-4000-8000-000000000001',
      jobId: '00000000-0000-4000-8000-000000000002',
      owner: 'pmndrs',
      name: 'zustand',
      commitSha: '9fed2eb2f3af672da9f7bf694b996df3831fc207',
    },
    attemptsMade: 0,
    attemptsStarted: 1,
    opts: { attempts: 2 },
  };
}

function makeConfirmedRedisResult(
  overrides: Partial<ConfirmedRedisCloseResult> = {},
): ConfirmedRedisCloseResult {
  return {
    confirmed: true,
    status: 'end',
    method: 'quit',
    outstandingVerified: true,
    inspectorCount: 1,
    ...overrides,
  };
}

/**
 * Negative-boundary helper for testing invalid runtime label/callback registration.
 */
function registerRawConfirmedCloser(
  lifecycle: WorkerServiceLifecycle,
  rawLabel: unknown,
  rawCloser: unknown,
): void {
  lifecycle.addConfirmedRedisCloser(
    rawLabel as ConfirmedRedisCloserLabel,
    rawCloser as ConfirmedRedisCloser,
  );
}

/**
 * Negative-boundary helper for testing malformed runtime closer return values.
 */
function makeMalformedCloserForNegativeTest(rawValue: unknown): ConfirmedRedisCloser {
  return () => Promise.resolve(rawValue as ConfirmedRedisCloseResult);
}

interface RecordedLogEntry {
  readonly level: 'info' | 'warn' | 'error';
  readonly obj: Record<string, unknown>;
  readonly msg: string;
}

function createSpyLifecycleLogger() {
  const entries: RecordedLogEntry[] = [];
  const logger = {
    info(obj: unknown, msg?: string): void {
      entries.push({
        level: 'info',
        obj: typeof obj === 'object' && obj !== null ? (obj as Record<string, unknown>) : {},
        msg: msg ?? '',
      });
    },
    warn(obj: unknown, msg?: string): void {
      entries.push({
        level: 'warn',
        obj: typeof obj === 'object' && obj !== null ? (obj as Record<string, unknown>) : {},
        msg: msg ?? '',
      });
    },
    error(obj: unknown, msg?: string): void {
      entries.push({
        level: 'error',
        obj: typeof obj === 'object' && obj !== null ? (obj as Record<string, unknown>) : {},
        msg: msg ?? '',
      });
    },
  };
  return { entries, logger };
}

describe('WorkerServiceLifecycle & fail-closed BullMQ shutdown (Batch 4.3D.2)', () => {
  it('executes single graceful worker.close() without ever calling worker.close(true) and closes Queue -> Redis -> PostgreSQL in strict order', async () => {
    const events: string[] = [];
    const workerCloseCalls: (boolean | undefined)[] = [];
    const exitCodes: (0 | 1)[] = [];

    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'worker',
      closeTimeoutMs: 500,
      setExitCode: (code) => {
        exitCodes.push(code);
      },
    });
    const sigTarget = new FakeSignalTarget();
    lifecycle.installSignalHandlers(sigTarget);

    lifecycle.setWorker({
      close: (force?: boolean) => {
        workerCloseCalls.push(force);
        events.push('worker.close');
        return Promise.resolve();
      },
    });
    lifecycle.setQueue({
      close: () => {
        events.push('queue.close');
        return Promise.resolve();
      },
    });
    lifecycle.addRedisClient({
      quit: () => {
        events.push('redis.quit');
        return Promise.resolve('OK');
      },
      disconnect: () => {
        events.push('redis.disconnect');
      },
    });
    lifecycle.setCloseDb(() => {
      events.push('db.close');
      return Promise.resolve();
    });
    lifecycle.markRunning();

    const outcome = await lifecycle.shutdown('SIGTERM');

    expect(outcome.confirmed).toBe(true);
    expect(outcome.timedOut).toBe(false);
    expect(outcome.exitCode).toBe(0);
    expect(outcome.phase).toBe('closed');
    expect(workerCloseCalls).toEqual([undefined]); // NEVER calls worker.close(true)
    expect(events).toEqual(['worker.close', 'queue.close', 'redis.quit', 'db.close']);
    expect(exitCodes).toEqual([0]);
    // Signal handlers removed cleanly ONLY after confirmed shutdown
    expect(sigTarget.listenerCount('SIGINT')).toBe(0);
    expect(sigTarget.listenerCount('SIGTERM')).toBe(0);
  });

  it('signals ingestion cancellation immediately during embedded API shutdown without waiting for HTTP connections to drain', async () => {
    const events: string[] = [];
    const httpCloseDeferred = createDeferred();
    const workerCloseDeferred = createDeferred();

    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 500,
      setExitCode: () => undefined,
    });

    lifecycle.shutdownSignal.addEventListener('abort', () => {
      events.push('shutdownSignal.aborted');
    });
    lifecycle.setHttpClose(() => {
      events.push('http.close.start');
      return httpCloseDeferred.promise.then(() => {
        events.push('http.close.done');
      });
    });
    lifecycle.setWorker({
      close: () => {
        events.push('worker.close.start');
        return workerCloseDeferred.promise.then(() => {
          events.push('worker.close.done');
        });
      },
    });
    lifecycle.setCloseDb(() => {
      events.push('db.close');
      return Promise.resolve();
    });

    const shutdownPromise = lifecycle.shutdown('SIGTERM');
    await Promise.resolve();

    // Parser cancellation & worker.close() MUST already be initiated while HTTP is still draining
    expect(lifecycle.shutdownSignal.aborted).toBe(true);
    expect(events).toEqual(['shutdownSignal.aborted', 'worker.close.start', 'http.close.start']);

    workerCloseDeferred.resolve();
    httpCloseDeferred.resolve();
    const outcome = await shutdownPromise;
    expect(outcome.confirmed).toBe(true);
    expect(events.at(-1)).toBe('db.close');
  });

  it('keeps repeated SIGINT/SIGTERM triggers idempotent and never starts duplicate worker.close() calls', async () => {
    let workerCloseCount = 0;
    const workerCloseDeferred = createDeferred();
    const workerCloseStarted = createDeferred();
    const sigTarget = new FakeSignalTarget();

    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'worker',
      closeTimeoutMs: 500,
      setExitCode: () => undefined,
    });
    lifecycle.installSignalHandlers(sigTarget);
    lifecycle.setWorker({
      close: () => {
        workerCloseCount += 1;
        workerCloseStarted.resolve();
        return workerCloseDeferred.promise;
      },
    });

    // Repeated SIGINT + SIGTERM while shutdown is still pending
    sigTarget.emit('SIGINT');
    sigTarget.emit('SIGINT');
    sigTarget.emit('SIGTERM');
    const p1 = lifecycle.shutdown('SIGTERM');
    const p2 = lifecycle.shutdown('SIGINT');

    expect(p1).toBe(p2);
    expect(lifecycle.shutdownSignal.aborted).toBe(true);

    await workerCloseStarted.promise;

    expect(workerCloseCount).toBe(1);
    // Persistent listeners remain attached while shutdown is still in progress
    expect(sigTarget.listenerCount('SIGINT')).toBe(1);
    expect(sigTarget.listenerCount('SIGTERM')).toBe(1);

    workerCloseDeferred.resolve();
    const outcome = await p1;
    expect(workerCloseCount).toBe(1);
    expect(outcome.confirmed).toBe(true);
    expect(sigTarget.listenerCount('SIGINT')).toBe(0);
    expect(sigTarget.listenerCount('SIGTERM')).toBe(0);
  });

  it('on observation timeout, refuses to close Queue/Redis/PostgreSQL prematurely, retains signal listeners, and completes ordered cleanup on late closure', async () => {
    const workerCloseDeferred = createDeferred();
    const closedResources: string[] = [];
    const unconfirmedEvents: UnconfirmedShutdownInfo[] = [];
    const lateEvents: ShutdownOutcome[] = [];
    const exitCodes: (0 | 1)[] = [];
    const sigTarget = new FakeSignalTarget();

    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'worker',
      closeTimeoutMs: 30,
      setExitCode: (code) => {
        exitCodes.push(code);
      },
      onUnconfirmedShutdown: (info) => {
        unconfirmedEvents.push(info);
      },
      onLateCleanupComplete: (outcome) => {
        lateEvents.push(outcome);
      },
    });
    lifecycle.installSignalHandlers(sigTarget);

    let closeCallCount = 0;
    lifecycle.setWorker({
      close: () => {
        closeCallCount += 1;
        return workerCloseDeferred.promise;
      },
    });
    lifecycle.setQueue({
      close: () => {
        closedResources.push('queue');
        return Promise.resolve();
      },
    });
    lifecycle.addRedisClient({
      quit: () => {
        closedResources.push('redis');
        return Promise.resolve('OK');
      },
      disconnect: () => undefined,
    });
    lifecycle.setCloseDb(() => {
      closedResources.push('db');
      return Promise.resolve();
    });

    const outcome = await lifecycle.shutdown('SIGTERM');

    expect(outcome.confirmed).toBe(false);
    expect(outcome.timedOut).toBe(true);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.phase).toBe('unconfirmed_shutdown');
    expect(closeCallCount).toBe(1); // NO fake second worker.close(true)
    expect(closedResources).toEqual([]); // DB/Redis/Queue MUST stay open!
    expect(unconfirmedEvents).toHaveLength(1);
    expect(exitCodes).toEqual([1]);
    // Signal handlers remain installed while unconfirmed
    expect(sigTarget.listenerCount('SIGTERM')).toBe(1);

    // Late worker close finally settles -> ordered cleanup runs now
    workerCloseDeferred.resolve();
    const lateOutcome = await outcome.pendingCleanup;
    expect(lateOutcome?.confirmed).toBe(true);
    expect(closedResources).toEqual(['queue', 'redis', 'db']);
    expect(lateEvents).toHaveLength(1);
    expect(sigTarget.listenerCount('SIGTERM')).toBe(0);
  });

  it('distinguishes rejected worker.close() from confirmed closure and refuses to close DB/Redis prematurely', async () => {
    const closedResources: string[] = [];
    const unconfirmedEvents: UnconfirmedShutdownInfo[] = [];

    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'worker',
      closeTimeoutMs: 500,
      setExitCode: () => undefined,
      onUnconfirmedShutdown: (info) => {
        unconfirmedEvents.push(info);
      },
    });
    lifecycle.setWorker({
      close: () => Promise.reject(new Error('Redis connection dropped during close')),
    });
    lifecycle.setCloseDb(() => {
      closedResources.push('db');
      return Promise.resolve();
    });

    const outcome = await lifecycle.shutdown('SIGTERM');
    expect(outcome.confirmed).toBe(false);
    expect(outcome.timedOut).toBe(false);
    expect(outcome.exitCode).toBe(1);
    expect(unconfirmedEvents[0]?.workerCloseRejected).toBe(true);
    expect(closedResources).toEqual([]);
  });

  it('synchronously latches fatal quarantine, aborts fatalSignal, blocks new jobs, preserves active workspace/DB until late close, and stays permanently fatal', async () => {
    const activeJobDeferred = createDeferred();
    const workerCloseDeferred = createDeferred();
    const closedResources: string[] = [];

    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'worker',
      closeTimeoutMs: 30,
      setExitCode: () => undefined,
    });
    lifecycle.setWorker({
      close: () => workerCloseDeferred.promise,
    });
    lifecycle.setCloseDb(() => {
      closedResources.push('db');
      return Promise.resolve();
    });

    const wrapped = lifecycle.wrapProcessor(() => activeJobDeferred.promise);
    const activeRun = wrapped(makeDummyJob());
    expect(lifecycle.hasActiveJob()).toBe(true);

    // Fatal callback fires while active parser job remains pending
    lifecycle.triggerFatal({
      persistedCode: 'PARSER_FATAL_TERMINATION',
      runnerCode: 'FATAL_TERMINATION_UNCONFIRMED',
      safeMessage: 'Parser termination could not be confirmed; worker requires restart.',
      requestId: '11111111-2222-4333-8444-555555555555',
      pid: 99_999,
      processExited: false,
    });

    expect(lifecycle.isFatal()).toBe(true);
    expect(lifecycle.fatalSignal.aborted).toBe(true);
    expect(lifecycle.shutdownSignal.aborted).toBe(true);
    expect(lifecycle.getPhase()).toBe('quarantined_fatal');

    // New jobs are blocked synchronously
    await expect(wrapped(makeDummyJob())).rejects.toBeInstanceOf(IngestionCancelledError);

    // Observation timeout expires while job + worker close are pending -> DB stays open!
    const shutdownOutcome = await lifecycle.shutdown('FATAL_PARSER_STATE');
    expect(shutdownOutcome.confirmed).toBe(false);
    expect(shutdownOutcome.fatal).toBe(true);
    expect(closedResources).toEqual([]);

    // Late OS exit finally resolves active job and worker close -> DB closes, lifecycle stays fatal
    activeJobDeferred.resolve();
    await activeRun;
    workerCloseDeferred.resolve();
    const lateOutcome = await shutdownOutcome.pendingCleanup;
    expect(lateOutcome?.confirmed).toBe(true);
    expect(lateOutcome?.fatal).toBe(true);
    expect(closedResources).toEqual(['db']);
    expect(lifecycle.isFatal()).toBe(true);
    expect(lifecycle.getPhase()).toBe('quarantined_fatal');
  });

  it('waits for active wrapped job (and its heartbeat drain) even if worker.close() resolves early', async () => {
    const activeJobDeferred = createDeferred();
    const events: string[] = [];

    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'worker',
      closeTimeoutMs: 500,
      setExitCode: () => undefined,
    });
    lifecycle.setWorker({
      close: () => {
        events.push('worker.close.resolved');
        return Promise.resolve();
      },
    });
    lifecycle.setCloseDb(() => {
      events.push('db.close');
      return Promise.resolve();
    });

    const wrapped = lifecycle.wrapProcessor(async () => {
      await activeJobDeferred.promise;
      events.push('activeJob.settled');
    });
    const runPromise = wrapped(makeDummyJob());

    const shutdownPromise = lifecycle.shutdown('SIGTERM');
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toEqual(['worker.close.resolved']); // DB MUST NOT close before activeJob settles!

    activeJobDeferred.resolve();
    await runPromise;
    const outcome = await shutdownPromise;
    expect(outcome.confirmed).toBe(true);
    expect(events).toEqual(['worker.close.resolved', 'activeJob.settled', 'db.close']);
  });

  it('releases only actually acquired resources on partial startup failure', async () => {
    const closed: string[] = [];
    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 500,
      setExitCode: () => undefined,
    });

    // Simulate startup acquiring DB + Redis, then failing before Queue/Worker/HTTP are created
    lifecycle.setCloseDb(() => {
      closed.push('db');
      return Promise.resolve();
    });
    lifecycle.addRedisClient({
      quit: () => {
        closed.push('redis');
        return Promise.resolve('OK');
      },
      disconnect: () => undefined,
    });

    const outcome = await lifecycle.shutdown('STARTUP_FAILURE');
    expect(outcome.confirmed).toBe(true);
    expect(outcome.exitCode).toBe(1);
    expect(closed).toEqual(['redis', 'db']);
  });

  it('supports API mode without worker (RUN_EMBEDDED_WORKER=false) closing HTTP -> Queue -> Redis -> DB cleanly', async () => {
    const closed: string[] = [];
    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 500,
      setExitCode: () => undefined,
    });
    lifecycle.setHttpClose(() => {
      closed.push('http');
      return Promise.resolve();
    });
    lifecycle.setQueue({
      close: () => {
        closed.push('queue');
        return Promise.resolve();
      },
    });
    lifecycle.addRedisClient({
      quit: () => {
        closed.push('redis');
        return Promise.resolve('OK');
      },
      disconnect: () => undefined,
    });
    lifecycle.setCloseDb(() => {
      closed.push('db');
      return Promise.resolve();
    });

    const outcome = await lifecycle.shutdown('SIGTERM');
    expect(outcome.confirmed).toBe(true);
    expect(outcome.exitCode).toBe(0);
    expect(closed).toEqual(['http', 'queue', 'redis', 'db']);
  });

  it('closeWorkerWithTimeout & shutdownWorkerResources never call worker.close(true) and keep downstream resources open on timeout/rejection', async () => {
    const closeCalls: (boolean | undefined)[] = [];
    const pending = createDeferred();
    let dbClosed = false;

    const obs = await closeWorkerWithTimeout(
      {
        close: (force?: boolean) => {
          closeCalls.push(force);
          return pending.promise;
        },
      },
      25,
    );
    expect(obs.closed).toBe(false);
    expect(obs.timedOut).toBe(true);
    expect(closeCalls).toEqual([undefined]);

    const res = await shutdownWorkerResources({
      worker: {
        close: () => Promise.reject(new Error('close boom')),
      },
      closeDb: () => {
        dbClosed = true;
        return Promise.resolve();
      },
      workerCloseTimeoutMs: 50,
    });
    expect(res.confirmed).toBe(false);
    expect(res.timedOut).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(dbClosed).toBe(false);

    pending.resolve();
  });
  it('refuses to dispose shared Queue/Redis/PostgreSQL and retains signal handlers on immediate HTTP close rejection even when worker closes cleanly', async () => {
    const closedResources: string[] = [];
    const unconfirmed: UnconfirmedShutdownInfo[] = [];
    const exitCodes: (0 | 1)[] = [];
    const sigTarget = new FakeSignalTarget();

    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 500,
      setExitCode: (code) => {
        exitCodes.push(code);
      },
      onUnconfirmedShutdown: (info) => {
        unconfirmed.push(info);
      },
    });
    lifecycle.installSignalHandlers(sigTarget);
    lifecycle.setWorker({ close: () => Promise.resolve() });
    lifecycle.setHttpClose(() => Promise.reject(new Error('HTTP keep-alive close rejected')));
    lifecycle.setQueue({
      close: () => {
        closedResources.push('queue');
        return Promise.resolve();
      },
    });
    lifecycle.addRedisClient({
      quit: () => {
        closedResources.push('redis');
        return Promise.resolve('OK');
      },
      disconnect: () => undefined,
    });
    lifecycle.setCloseDb(() => {
      closedResources.push('db');
      return Promise.resolve();
    });

    const outcome = await lifecycle.shutdown('SIGTERM');
    expect(outcome.confirmed).toBe(false);
    expect(outcome.timedOut).toBe(false);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.phase).toBe('unconfirmed_shutdown');
    expect(closedResources).toEqual([]);
    expect(exitCodes).toEqual([1]);
    expect(unconfirmed).toHaveLength(1);
    expect(unconfirmed[0]?.httpCloseRejected).toBe(true);
    expect(unconfirmed[0]?.workerCloseRejected).toBe(false);
    expect(sigTarget.listenerCount('SIGTERM')).toBe(1);
    lifecycle.removeSignalHandlers();
  });

  it('treats synchronous HTTP close throw identically to HTTP close rejection without disposing downstream resources', async () => {
    const closedResources: string[] = [];
    const unconfirmed: UnconfirmedShutdownInfo[] = [];

    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 500,
      setExitCode: () => undefined,
      onUnconfirmedShutdown: (info) => {
        unconfirmed.push(info);
      },
    });
    lifecycle.setWorker({ close: () => Promise.resolve() });
    lifecycle.setHttpClose(() => {
      throw new Error('sync HTTP close throw');
    });
    lifecycle.setCloseDb(() => {
      closedResources.push('db');
      return Promise.resolve();
    });

    const outcome = await lifecycle.shutdown('SIGTERM');
    expect(outcome.confirmed).toBe(false);
    expect(outcome.exitCode).toBe(1);
    expect(unconfirmed[0]?.httpCloseRejected).toBe(true);
    expect(closedResources).toEqual([]);
  });

  it('refuses deferred downstream disposal when HTTP close rejects AFTER the observation timeout elapses', async () => {
    const httpCloseDeferred = createDeferred();
    const closedResources: string[] = [];
    const unconfirmed: UnconfirmedShutdownInfo[] = [];
    const sigTarget = new FakeSignalTarget();

    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 25,
      setExitCode: () => undefined,
      onUnconfirmedShutdown: (info) => {
        unconfirmed.push(info);
      },
    });
    lifecycle.installSignalHandlers(sigTarget);
    lifecycle.setWorker({ close: () => Promise.resolve() });
    lifecycle.setHttpClose(() => httpCloseDeferred.promise);
    lifecycle.setCloseDb(() => {
      closedResources.push('db');
      return Promise.resolve();
    });

    const outcome = await lifecycle.shutdown('SIGTERM');
    expect(outcome.confirmed).toBe(false);
    expect(outcome.timedOut).toBe(true);
    expect(closedResources).toEqual([]);

    // HTTP close rejects after observation timeout -> deferred cleanup MUST NOT dispose DB
    httpCloseDeferred.reject(new Error('late HTTP close failure'));
    const deferredOutcome = await outcome.pendingCleanup;
    expect(deferredOutcome?.confirmed).toBe(false);
    expect(deferredOutcome?.exitCode).toBe(1);
    expect(closedResources).toEqual([]);
    expect(unconfirmed.some((u) => u.httpCloseRejected)).toBe(true);
    expect(sigTarget.listenerCount('SIGTERM')).toBe(1);
    lifecycle.removeSignalHandlers();
  });

  it('startup ownership barrier prevents premature DB disposal when SIGTERM arrives mid-startup and disposes late-registered resources cleanly without deadlock', async () => {
    const events: string[] = [];
    const listenDeferred = createDeferred();
    const sigTarget = new FakeSignalTarget();

    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 500,
      setExitCode: () => undefined,
    });
    lifecycle.beginStartup();
    lifecycle.installSignalHandlers(sigTarget);

    lifecycle.setCloseDb(() => {
      events.push('db.close');
      return Promise.resolve();
    });

    // Simulate async startup in progress (e.g. app.listen)
    let workerStarted = false;
    const startupFlow = (async () => {
      await listenDeferred.promise;
      // Late resource registered right before startup releases ownership
      lifecycle.setHttpClose(() => {
        events.push('http.close');
        return Promise.resolve();
      });
      if (lifecycle.isShuttingDown()) {
        lifecycle.endStartupOwnership();
        const pending = lifecycle.waitForShutdown();
        if (pending !== null) {
          await pending;
        }
        return;
      }
      workerStarted = true;
      lifecycle.markRunning();
    })();

    // SIGTERM fires while app.listen is still pending
    const shutdownPromise = lifecycle.shutdown('SIGTERM');
    await new Promise((r) => setTimeout(r, 20));
    // DB MUST NOT be closed while startup still owns resources
    expect(events).toEqual([]);

    // Startup finishes listen, registers httpClose, releases ownership -> shutdown completes cleanly
    listenDeferred.resolve();
    await startupFlow;
    const outcome = await shutdownPromise;

    expect(workerStarted).toBe(false);
    expect(outcome.confirmed).toBe(true);
    expect(outcome.exitCode).toBe(0);
    expect(events).toEqual(['http.close', 'db.close']);
    expect(sigTarget.listenerCount('SIGTERM')).toBe(0);
  });

  it('startup ownership timeout keeps shared resources open until late startup release, then disposes cleanly with exitCode 1', async () => {
    const events: string[] = [];
    const unconfirmed: UnconfirmedShutdownInfo[] = [];

    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'worker',
      closeTimeoutMs: 25,
      setExitCode: () => undefined,
      onUnconfirmedShutdown: (info) => {
        unconfirmed.push(info);
      },
    });
    lifecycle.beginStartup();
    lifecycle.setCloseDb(() => {
      events.push('db.close');
      return Promise.resolve();
    });

    const outcome = await lifecycle.shutdown('SIGTERM');
    expect(outcome.confirmed).toBe(false);
    expect(outcome.timedOut).toBe(true);
    expect(unconfirmed[0]?.startupPending).toBe(true);
    expect(events).toEqual([]);

    // Startup finally unwinds -> deferred cleanup closes DB and preserves monotonic exitCode 1
    lifecycle.endStartupOwnership();
    const lateOutcome = await outcome.pendingCleanup;
    expect(lateOutcome?.confirmed).toBe(true);
    expect(lateOutcome?.exitCode).toBe(1);
    expect(events).toEqual(['db.close']);
  });

  it('preserves monotonic failure exitCode 1 when fatal notification arrives during an active ordinary SIGTERM shutdown', async () => {
    const workerCloseDeferred = createDeferred();
    const exitCodes: (0 | 1)[] = [];

    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'worker',
      closeTimeoutMs: 500,
      setExitCode: (code) => {
        exitCodes.push(code);
      },
    });
    lifecycle.setWorker({ close: () => workerCloseDeferred.promise });
    lifecycle.setCloseDb(() => Promise.resolve());

    const shutdownPromise = lifecycle.shutdown('SIGTERM');
    await Promise.resolve();

    // Fatal notification arrives AFTER ordinary SIGTERM shutdown began
    lifecycle.triggerFatal({
      persistedCode: 'PARSER_FATAL_CLEANUP',
      runnerCode: 'FATAL_CLEANUP_UNCONFIRMED',
      safeMessage: 'Parser resource cleanup could not be confirmed; worker requires restart.',
      requestId: '11111111-2222-4333-8444-555555555555',
      pid: 42_000,
      processExited: true,
    });

    workerCloseDeferred.resolve();
    const outcome = await shutdownPromise;
    expect(outcome.confirmed).toBe(true);
    expect(outcome.fatal).toBe(true);
    expect(outcome.exitCode).toBe(1);
    expect(exitCodes.at(-1)).toBe(1);
    expect(lifecycle.isFatal()).toBe(true);
  });

  it('preserves monotonic failure exitCode 1 when infrastructure failure arrives during graceful shutdown', async () => {
    const workerCloseDeferred = createDeferred();
    const exitCodes: (0 | 1)[] = [];

    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'worker',
      closeTimeoutMs: 500,
      setExitCode: (code) => {
        exitCodes.push(code);
      },
    });
    lifecycle.setWorker({ close: () => workerCloseDeferred.promise });

    const shutdownPromise = lifecycle.shutdown('SIGINT');
    await Promise.resolve();

    const infraErr = new ParserIntegrationError(
      classifyParserRunnerError(
        new ParserRunnerError({
          code: 'MISSING_ENTRYPOINT',
          message: 'missing',
          retryable: false,
          startupFailure: true,
        }),
      ),
    );
    lifecycle.triggerInfrastructureFailure(infraErr);

    workerCloseDeferred.resolve();
    const outcome = await shutdownPromise;
    expect(outcome.confirmed).toBe(true);
    expect(outcome.exitCode).toBe(1);
    expect(exitCodes.at(-1)).toBe(1);
  });

  it('coalesces synchronous shutdown reentrancy from an abort listener into one promise and one worker.close() call', async () => {
    let workerCloseCalls = 0;
    let reentrantPromise: Promise<ShutdownOutcome> | undefined;

    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'worker',
      closeTimeoutMs: 500,
      setExitCode: () => undefined,
    });
    lifecycle.setWorker({
      close: () => {
        workerCloseCalls += 1;
        return Promise.resolve();
      },
    });

    lifecycle.shutdownSignal.addEventListener('abort', () => {
      reentrantPromise = lifecycle.shutdown('SIGINT');
    });

    const outerPromise = lifecycle.shutdown('SIGTERM');
    expect(reentrantPromise).toBe(outerPromise);

    const outcome = await outerPromise;
    expect(outcome.confirmed).toBe(true);
    expect(workerCloseCalls).toBe(1);
  });

  it('survives throwing logger and supervision callbacks without disrupting cancellation or resource cleanup', async () => {
    let dbClosed = false;
    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'worker',
      closeTimeoutMs: 500,
      setExitCode: () => {
        throw new Error('exitCode hook error');
      },
      logger: {
        info: () => {
          throw new Error('logger info failed');
        },
        warn: () => {
          throw new Error('logger warn failed');
        },
        error: () => {
          throw new Error('logger error failed');
        },
      },
    });
    lifecycle.setWorker({ close: () => Promise.resolve() });
    lifecycle.setCloseDb(() => {
      dbClosed = true;
      return Promise.resolve();
    });

    const outcome = await lifecycle.shutdown('SIGTERM');
    expect(outcome.confirmed).toBe(true);
    expect(dbClosed).toBe(true);
  });
});

describe('WorkerServiceLifecycle confirmed AI Redis closers (Batch 7.4C.3a)', () => {
  it('validates confirmed closer registration (allowlist, frozen export, callback type, duplicates, and post-downstream rejection)', async () => {
    expect(Object.isFrozen(CONFIRMED_REDIS_CLOSER_LABELS)).toBe(true);
    expect(CONFIRMED_REDIS_CLOSER_LABELS).toEqual([
      'risk_report_rate_limit_redis',
      'risk_report_ai_redis',
      'risk_report_quota_redis',
      'risk_report_cache_redis',
      'embedding_quota_redis',
    ]);

    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 500,
      setExitCode: () => undefined,
    });

    // Invalid runtime labels & non-function callbacks rejected
    for (const badLabel of ['', 'redis://secret:pw@127.0.0.1:6379', 'unknown_role', 42, null]) {
      expect(() => {
        registerRawConfirmedCloser(lifecycle, badLabel, () =>
          Promise.resolve(makeConfirmedRedisResult()),
        );
      }).toThrow(RangeError);
    }
    for (const badCloser of [null, undefined, 'not-a-fn', 123]) {
      expect(() => {
        registerRawConfirmedCloser(lifecycle, 'risk_report_ai_redis', badCloser);
      }).toThrow(TypeError);
    }

    // Valid registration succeeds; duplicate registration for same role is rejected
    lifecycle.addConfirmedRedisCloser('risk_report_rate_limit_redis', () =>
      Promise.resolve(makeConfirmedRedisResult()),
    );
    expect(() => {
      lifecycle.addConfirmedRedisCloser('risk_report_rate_limit_redis', () =>
        Promise.resolve(makeConfirmedRedisResult()),
      );
    }).toThrow(/already registered/);

    // Registration rejected once downstream disposal has begun
    const gate = createDeferred<ConfirmedRedisCloseResult>();
    const closerStarted = createDeferred();
    lifecycle.addConfirmedRedisCloser('risk_report_ai_redis', () => {
      closerStarted.resolve();
      return gate.promise;
    });

    const shutdownPromise = lifecycle.shutdown('SIGTERM');
    try {
      await closerStarted.promise;
      expect(() => {
        lifecycle.addConfirmedRedisCloser('risk_report_cache_redis', () =>
          Promise.resolve(makeConfirmedRedisResult()),
        );
      }).toThrow(/after downstream shutdown has begun/);
    } finally {
      gate.resolve(makeConfirmedRedisResult({ inspectorCount: 2 }));
      await shutdownPromise;
    }
  });

  it('executes confirmed AI Redis closers strictly after standard Redis and before PostgreSQL with exactly-once invocation across duplicate shutdown triggers', async () => {
    const events: string[] = [];
    const closerCalls = { rateLimit: 0, ai: 0 };
    const httpGate = createDeferred();
    const sigTarget = new FakeSignalTarget();
    const exitCodes: (0 | 1)[] = [];

    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 500,
      setExitCode: (code) => {
        exitCodes.push(code);
      },
    });
    lifecycle.installSignalHandlers(sigTarget);
    lifecycle.setHttpClose(() => {
      events.push('http.close.start');
      return httpGate.promise.then(() => {
        events.push('http.close.done');
      });
    });
    lifecycle.setQueue({
      close: () => {
        events.push('queue.close');
        return Promise.resolve();
      },
    });
    lifecycle.addRedisClient({
      quit: () => {
        events.push('standard_redis.quit');
        return Promise.resolve('OK');
      },
      disconnect: () => undefined,
    });
    lifecycle.addConfirmedRedisCloser('risk_report_rate_limit_redis', () => {
      closerCalls.rateLimit += 1;
      events.push('confirmed_redis.rate_limit');
      return Promise.resolve(makeConfirmedRedisResult({ inspectorCount: 1 }));
    });
    lifecycle.addConfirmedRedisCloser('risk_report_ai_redis', () => {
      closerCalls.ai += 1;
      events.push('confirmed_redis.ai');
      return Promise.resolve(
        makeConfirmedRedisResult({ method: 'disconnect_fallback', inspectorCount: 2 }),
      );
    });
    lifecycle.setCloseDb(() => {
      events.push('db.close');
      return Promise.resolve();
    });

    try {
      sigTarget.emit('SIGINT');
      sigTarget.emit('SIGTERM');
      const p1 = lifecycle.shutdown('SIGTERM');
      const p2 = lifecycle.shutdown('EXPLICIT');
      expect(p1).toBe(p2);

      httpGate.resolve();
      const outcome = await p1;
      expect(outcome).toEqual({
        confirmed: true,
        timedOut: false,
        fatal: false,
        exitCode: 0,
        phase: 'closed',
      });
      expect(closerCalls).toEqual({ rateLimit: 1, ai: 1 });
      expect(events).toEqual([
        'http.close.start',
        'http.close.done',
        'queue.close',
        'standard_redis.quit',
        'confirmed_redis.rate_limit',
        'confirmed_redis.ai',
        'db.close',
      ]);
      expect(exitCodes).toEqual([0]);
      expect(sigTarget.listenerCount('SIGINT')).toBe(0);
      expect(sigTarget.listenerCount('SIGTERM')).toBe(0);
    } finally {
      httpGate.resolve();
    }
  });

  it('attempts all independent confirmed closers even when one fails, yields confirmed: false with exitCode 1, retains signal handlers, keeps fatal quarantine, and reports truthful DB close diagnostics', async () => {
    // 1. Immediate shutdown: closer 1 fails -> closer 2 STILL runs -> DB closes cleanly -> confirmed: false, signal handlers retained
    const events: string[] = [];
    const unconfirmed: UnconfirmedShutdownInfo[] = [];
    const exitCodes: (0 | 1)[] = [];
    const sigTarget = new FakeSignalTarget();
    const { entries, logger } = createSpyLifecycleLogger();

    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 500,
      logger,
      setExitCode: (code) => {
        exitCodes.push(code);
      },
      onUnconfirmedShutdown: (info) => {
        unconfirmed.push(info);
      },
    });
    lifecycle.installSignalHandlers(sigTarget);
    lifecycle.setHttpClose(() => {
      events.push('http.close');
      return Promise.resolve();
    });
    lifecycle.addConfirmedRedisCloser('risk_report_rate_limit_redis', () => {
      events.push('confirmed_redis.rate_limit.fail');
      return Promise.reject(new RedisCloseUnconfirmedError('TERMINAL_STATE_UNCONFIRMED', false));
    });
    lifecycle.addConfirmedRedisCloser('risk_report_ai_redis', () => {
      events.push('confirmed_redis.ai.ok');
      return Promise.resolve(makeConfirmedRedisResult({ inspectorCount: 2 }));
    });
    lifecycle.setCloseDb(() => {
      events.push('db.close');
      return Promise.resolve();
    });

    const outcome = await lifecycle.shutdown('SIGTERM');
    expect(outcome).toEqual({
      confirmed: false,
      timedOut: false,
      fatal: false,
      exitCode: 1,
      phase: 'unconfirmed_shutdown',
    });
    expect(events).toEqual([
      'http.close',
      'confirmed_redis.rate_limit.fail',
      'confirmed_redis.ai.ok',
      'db.close',
    ]);
    expect(exitCodes.at(-1)).toBe(1);
    expect(sigTarget.listenerCount('SIGTERM')).toBe(1);
    expect(unconfirmed).toHaveLength(1);
    expect(unconfirmed[0]?.unconfirmedRedisClosers).toEqual(['risk_report_rate_limit_redis']);
    const unconfirmedLog = entries.find(
      (e) =>
        e.msg ===
        'AI Redis termination remained unconfirmed after upstream shutdown; retaining signal handlers for external supervision',
    );
    expect(unconfirmedLog?.obj).toMatchObject({
      unconfirmedRedisClosers: ['risk_report_rate_limit_redis'],
      dbCloseAttempted: true,
      dbCloseSucceeded: true,
    });
    expect(entries.some((e) => e.msg === 'Service shutdown complete')).toBe(false);
    lifecycle.removeSignalHandlers();

    // 2. Fatal quarantine + confirmed closer failure + DB close failure -> stays quarantined_fatal & logs dbCloseSucceeded: false
    const fatalLogs = createSpyLifecycleLogger();
    const fatalSigTarget = new FakeSignalTarget();
    const fatalLifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 500,
      logger: fatalLogs.logger,
      setExitCode: () => undefined,
    });
    fatalLifecycle.installSignalHandlers(fatalSigTarget);
    fatalLifecycle.addConfirmedRedisCloser('risk_report_ai_redis', () =>
      Promise.reject(new RedisCloseUnconfirmedError('OUTSTANDING_COMMANDS_UNSETTLED', true)),
    );
    fatalLifecycle.setCloseDb(() => Promise.reject(new Error('pg pool end failed')));

    fatalLifecycle.triggerFatal({
      persistedCode: 'PARSER_FATAL_TERMINATION',
      runnerCode: 'FATAL_TERMINATION_UNCONFIRMED',
      safeMessage: 'Parser termination could not be confirmed; worker requires restart.',
      requestId: '11111111-2222-4333-8444-555555555555',
      pid: 77_777,
      processExited: false,
    });
    const fatalOutcome = await fatalLifecycle.shutdown('FATAL_PARSER_STATE');
    expect(fatalOutcome).toEqual({
      confirmed: false,
      timedOut: false,
      fatal: true,
      exitCode: 1,
      phase: 'quarantined_fatal',
    });
    expect(fatalSigTarget.listenerCount('SIGTERM')).toBe(1);
    const fatalUnconfirmedLog = fatalLogs.entries.find(
      (e) =>
        e.msg ===
        'AI Redis termination remained unconfirmed after upstream shutdown; retaining signal handlers for external supervision',
    );
    expect(fatalUnconfirmedLog?.obj).toMatchObject({
      phase: 'quarantined_fatal',
      dbCloseAttempted: true,
      dbCloseSucceeded: false,
    });
    fatalLifecycle.removeSignalHandlers();
  });

  it('rejects malformed or unverified confirmed closer results and sanitizes closer error diagnostics including mutated error reasons', async () => {
    const malformedValues: readonly { readonly label: string; readonly value: unknown }[] = [
      { label: 'null result', value: null },
      { label: 'primitive string', value: 'OK' },
      { label: 'confirmed false', value: { ...makeConfirmedRedisResult(), confirmed: false } },
      { label: 'nonterminal status', value: { ...makeConfirmedRedisResult(), status: 'close' } },
      { label: 'invalid method', value: { ...makeConfirmedRedisResult(), method: 'forced' } },
      {
        label: 'standalone no-inspector result (outstandingVerified: false)',
        value: makeConfirmedRedisResult({ outstandingVerified: false, inspectorCount: 0 }),
      },
      {
        label: 'zero inspectorCount despite outstandingVerified: true',
        value: makeConfirmedRedisResult({ outstandingVerified: true, inspectorCount: 0 }),
      },
      {
        label: 'negative inspectorCount',
        value: makeConfirmedRedisResult({ outstandingVerified: true, inspectorCount: -1 }),
      },
      {
        label: 'fractional inspectorCount',
        value: makeConfirmedRedisResult({ outstandingVerified: true, inspectorCount: 1.5 }),
      },
    ];

    for (const tc of malformedValues) {
      const { entries, logger } = createSpyLifecycleLogger();
      const lifecycle = createWorkerServiceLifecycle({
        serviceName: 'api',
        closeTimeoutMs: 500,
        logger,
        setExitCode: () => undefined,
      });
      lifecycle.addConfirmedRedisCloser(
        'risk_report_ai_redis',
        makeMalformedCloserForNegativeTest(tc.value),
      );
      const outcome = await lifecycle.shutdown('SIGTERM');
      expect(outcome.confirmed, tc.label).toBe(false);
      expect(outcome.exitCode, tc.label).toBe(1);
      expect(outcome.phase, tc.label).toBe('unconfirmed_shutdown');
      expect(
        entries.some(
          (e) =>
            e.obj.resourceRole === 'risk_report_ai_redis' && typeof e.obj.closeReason === 'string',
        ),
        tc.label,
      ).toBe(true);
    }

    // Mutated RedisCloseUnconfirmedError.reason & raw Error with secret credentials MUST be sanitized
    const secretSentinel = 'SECRET_REDIS_URL_PASS_74C3A';
    const mutatedErr = new RedisCloseUnconfirmedError('TERMINAL_STATE_UNCONFIRMED', false);
    Object.defineProperty(mutatedErr, 'reason', { value: `MUTATED_${secretSentinel}` });

    const { entries, logger } = createSpyLifecycleLogger();
    const sanitizedLifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 500,
      logger,
      setExitCode: () => undefined,
    });
    sanitizedLifecycle.addConfirmedRedisCloser('risk_report_rate_limit_redis', () =>
      Promise.reject(mutatedErr),
    );
    sanitizedLifecycle.addConfirmedRedisCloser('risk_report_ai_redis', () =>
      Promise.reject(new Error(`redis://default:${secretSentinel}@10.0.0.5:6379 READONLY`)),
    );

    const sanitizedOutcome = await sanitizedLifecycle.shutdown('SIGTERM');
    expect(sanitizedOutcome.confirmed).toBe(false);
    expect(sanitizedOutcome.exitCode).toBe(1);

    const serializedLogs = JSON.stringify(entries);
    expect(serializedLogs).not.toContain(secretSentinel);
    expect(serializedLogs).not.toContain('READONLY');
    expect(
      entries.some(
        (e) =>
          e.obj.resourceRole === 'risk_report_rate_limit_redis' &&
          e.obj.closeReason === 'UNEXPECTED_UNCONFIRMED_REASON',
      ),
    ).toBe(true);
    expect(
      entries.some(
        (e) =>
          e.obj.resourceRole === 'risk_report_ai_redis' && e.obj.closeReason === 'CLOSER_REJECTED',
      ),
    ).toBe(true);
  });

  it('preserves upstream confirmation barrier before downstream disposal and handles both confirmed and unconfirmed deferred pendingCleanup paths truthfully', async () => {
    // Case A: Upstream timeout -> no premature disposal -> late upstream confirmation -> AI Redis confirmed -> confirmed: true, monotonic exitCode: 1, onLateCleanupComplete called
    const httpGateA = createDeferred();
    const eventsA: string[] = [];
    const lateCompleteA: ShutdownOutcome[] = [];
    const sigTargetA = new FakeSignalTarget();

    const lifecycleA = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 25,
      setExitCode: () => undefined,
      onLateCleanupComplete: (out) => {
        lateCompleteA.push(out);
      },
    });
    lifecycleA.installSignalHandlers(sigTargetA);
    lifecycleA.setHttpClose(() => httpGateA.promise);
    lifecycleA.addConfirmedRedisCloser('risk_report_ai_redis', () => {
      eventsA.push('confirmed_redis.ai');
      return Promise.resolve(makeConfirmedRedisResult({ inspectorCount: 2 }));
    });
    lifecycleA.setCloseDb(() => {
      eventsA.push('db.close');
      return Promise.resolve();
    });

    try {
      const initialA = await lifecycleA.shutdown('SIGTERM');
      expect(initialA.confirmed).toBe(false);
      expect(initialA.timedOut).toBe(true);
      expect(initialA.exitCode).toBe(1);
      expect(eventsA).toEqual([]); // NO premature downstream disposal while upstream HTTP is unconfirmed!

      httpGateA.resolve();
      const lateA = await initialA.pendingCleanup;
      expect(lateA).toEqual({
        confirmed: true,
        timedOut: true,
        fatal: false,
        exitCode: 1,
        phase: 'closed',
      });
      expect(eventsA).toEqual(['confirmed_redis.ai', 'db.close']);
      expect(lateCompleteA).toHaveLength(1);
      expect(lateCompleteA[0]?.confirmed).toBe(true);
      expect(sigTargetA.listenerCount('SIGTERM')).toBe(0);
    } finally {
      httpGateA.resolve();
    }

    // Case B: Upstream timeout -> late upstream confirmation -> AI Redis UNCONFIRMED -> confirmed: false, NO onLateCleanupComplete, signal handlers retained
    const httpGateB = createDeferred();
    const eventsB: string[] = [];
    const lateCompleteB: ShutdownOutcome[] = [];
    const unconfirmedB: UnconfirmedShutdownInfo[] = [];
    const sigTargetB = new FakeSignalTarget();

    const lifecycleB = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 25,
      setExitCode: () => undefined,
      onUnconfirmedShutdown: (info) => {
        unconfirmedB.push(info);
      },
      onLateCleanupComplete: (out) => {
        lateCompleteB.push(out);
      },
    });
    lifecycleB.installSignalHandlers(sigTargetB);
    lifecycleB.setHttpClose(() => httpGateB.promise);
    lifecycleB.addConfirmedRedisCloser('risk_report_rate_limit_redis', () => {
      eventsB.push('confirmed_redis.rate_limit.fail');
      return Promise.reject(new RedisCloseUnconfirmedError('OUTSTANDING_COMMANDS_UNSETTLED', true));
    });
    lifecycleB.setCloseDb(() => {
      eventsB.push('db.close');
      return Promise.resolve();
    });

    try {
      const initialB = await lifecycleB.shutdown('SIGTERM');
      expect(initialB.confirmed).toBe(false);
      expect(initialB.timedOut).toBe(true);
      expect(eventsB).toEqual([]);

      httpGateB.resolve();
      const lateB = await initialB.pendingCleanup;
      expect(lateB).toEqual({
        confirmed: false,
        timedOut: true,
        fatal: false,
        exitCode: 1,
        phase: 'unconfirmed_shutdown',
      });
      expect(eventsB).toEqual(['confirmed_redis.rate_limit.fail', 'db.close']);
      expect(lateCompleteB).toHaveLength(0); // NEVER emits misleading onLateCleanupComplete!
      expect(unconfirmedB.at(-1)?.unconfirmedRedisClosers).toEqual([
        'risk_report_rate_limit_redis',
      ]);
      expect(sigTargetB.listenerCount('SIGTERM')).toBe(1);
    } finally {
      httpGateB.resolve();
      lifecycleB.removeSignalHandlers();
    }
  });

  it('preserves legacy confirmed: true with exitCode 1 when closeDb fails without unconfirmed AI Redis closers and logs dbCloseSucceeded: false truthfully', async () => {
    const { entries, logger } = createSpyLifecycleLogger();
    const exitCodes: (0 | 1)[] = [];
    const sigTarget = new FakeSignalTarget();

    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 500,
      logger,
      setExitCode: (code) => {
        exitCodes.push(code);
      },
    });
    lifecycle.installSignalHandlers(sigTarget);
    lifecycle.addConfirmedRedisCloser('risk_report_ai_redis', () =>
      Promise.resolve(makeConfirmedRedisResult({ inspectorCount: 2 })),
    );
    lifecycle.setCloseDb(() => Promise.reject(new Error('PostgreSQL pool end timed out')));

    const outcome = await lifecycle.shutdown('SIGTERM');
    expect(outcome).toEqual({
      confirmed: true,
      timedOut: false,
      fatal: false,
      exitCode: 1,
      phase: 'closed',
    });
    expect(exitCodes.at(-1)).toBe(1);
    expect(sigTarget.listenerCount('SIGTERM')).toBe(0);
    const finalLog = entries.find((e) =>
      e.msg.includes('Service shutdown finished with downstream close errors'),
    );
    expect(finalLog?.level).toBe('warn');
    expect(finalLog?.obj).toMatchObject({
      dbCloseAttempted: true,
      dbCloseSucceeded: false,
    });
    expect(entries.some((e) => e.msg === 'Service shutdown complete')).toBe(false);
  });

  it('blocks wrapProcessor delegation once downstream disposal starts while preserving delegated stopped-job bookkeeping before downstream disposal', async () => {
    const workerGate = createDeferred();
    const delegatedExecutions: string[] = [];

    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 500,
      setExitCode: () => undefined,
    });
    lifecycle.setWorker({ close: () => workerGate.promise });
    lifecycle.addConfirmedRedisCloser('risk_report_ai_redis', () =>
      Promise.reject(new RedisCloseUnconfirmedError('TERMINAL_STATE_UNCONFIRMED', false)),
    );
    lifecycle.setCloseDb(() => Promise.resolve());

    const wrapped = lifecycle.wrapProcessor(
      (job) => {
        delegatedExecutions.push(job.id ?? 'unknown');
        return Promise.resolve();
      },
      { delegateStoppedToProcessor: true },
    );

    const shutdownPromise = lifecycle.shutdown('SIGTERM');
    try {
      await Promise.resolve();
      // Upstream worker drain is still pending & downstream DB is still open -> delegated stopped-job bookkeeping MUST work
      await wrapped(makeDummyJob());
      expect(delegatedExecutions).toEqual(['job-1']);

      // Release upstream worker -> downstream disposal runs and ends in phase 'unconfirmed_shutdown' (NOT 'closed')
      workerGate.resolve();
      const outcome = await shutdownPromise;
      expect(outcome.phase).toBe('unconfirmed_shutdown');
      expect(outcome.confirmed).toBe(false);

      // Even though phase is 'unconfirmed_shutdown' (not 'closed'), downstream disposal already ran -> MUST reject!
      await expect(wrapped(makeDummyJob())).rejects.toBeInstanceOf(IngestionCancelledError);
      expect(delegatedExecutions).toEqual(['job-1']);
    } finally {
      workerGate.resolve();
      await shutdownPromise;
    }
  });

  it('registers confirmed AI Redis closers during startup ownership and invokes them cleanly when SIGTERM unwinds mid-startup', async () => {
    const events: string[] = [];
    const startupStep = createDeferred();
    const sigTarget = new FakeSignalTarget();

    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 500,
      setExitCode: () => undefined,
    });
    lifecycle.beginStartup();
    lifecycle.installSignalHandlers(sigTarget);
    lifecycle.setCloseDb(() => {
      events.push('db.close');
      return Promise.resolve();
    });

    const startupFlow = (async () => {
      lifecycle.addConfirmedRedisCloser('risk_report_rate_limit_redis', () => {
        events.push('confirmed_redis.rate_limit');
        return Promise.resolve(makeConfirmedRedisResult({ inspectorCount: 1 }));
      });
      await startupStep.promise;
      lifecycle.addConfirmedRedisCloser('risk_report_ai_redis', () => {
        events.push('confirmed_redis.ai');
        return Promise.resolve(makeConfirmedRedisResult({ inspectorCount: 2 }));
      });
      if (lifecycle.isShuttingDown()) {
        lifecycle.endStartupOwnership();
        const pending = lifecycle.waitForShutdown();
        if (pending !== null) {
          await pending;
        }
        return;
      }
      lifecycle.markRunning();
    })();

    const shutdownPromise = lifecycle.shutdown('SIGTERM');
    try {
      await Promise.resolve();
      expect(events).toEqual([]); // Downstream MUST wait for startup ownership release

      startupStep.resolve();
      await startupFlow;
      const outcome = await shutdownPromise;
      expect(outcome).toEqual({
        confirmed: true,
        timedOut: false,
        fatal: false,
        exitCode: 0,
        phase: 'closed',
      });
      expect(events).toEqual(['confirmed_redis.rate_limit', 'confirmed_redis.ai', 'db.close']);
      expect(sigTarget.listenerCount('SIGTERM')).toBe(0);
    } finally {
      startupStep.resolve();
      await startupFlow;
    }
  });

  it('blocks downstream disposal until a delegated stopped job admitted during worker.close() settles, and seals further processor admission once worker closure resolves', async () => {
    const events: string[] = [];
    const workerGate = createDeferred();
    const delegatedJobGate = createDeferred();
    const delegatedJobEntered = createDeferred();
    const sigTarget = new FakeSignalTarget();

    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 500,
      setExitCode: () => undefined,
    });
    lifecycle.installSignalHandlers(sigTarget);
    lifecycle.setWorker({
      close: () => {
        events.push('worker.close.start');
        return workerGate.promise.then(() => {
          events.push('worker.close.resolved');
        });
      },
    });
    lifecycle.setQueue({
      close: () => {
        events.push('queue.close');
        return Promise.resolve();
      },
    });
    lifecycle.addRedisClient({
      quit: () => {
        events.push('standard_redis.quit');
        return Promise.resolve('OK');
      },
      disconnect: () => undefined,
    });
    lifecycle.addConfirmedRedisCloser('risk_report_ai_redis', () => {
      events.push('confirmed_redis.ai');
      return Promise.resolve(makeConfirmedRedisResult({ inspectorCount: 2 }));
    });
    lifecycle.setCloseDb(() => {
      events.push('db.close');
      return Promise.resolve();
    });

    const wrapped = lifecycle.wrapProcessor(
      async () => {
        events.push('delegated_job.start');
        delegatedJobEntered.resolve();
        await delegatedJobGate.promise;
        events.push('delegated_job.settled');
      },
      { delegateStoppedToProcessor: true },
    );

    // 1. Shutdown starts with zero tracked active jobs; worker.close() remains pending
    expect(lifecycle.hasActiveJob()).toBe(false);
    const shutdownPromise = lifecycle.shutdown('SIGTERM');
    let delegatedRun: Promise<void> | undefined;

    try {
      await Promise.resolve();
      expect(events).toEqual(['worker.close.start']);

      // 2. Delegated stopped job begins while worker.close() is pending and stays unresolved
      delegatedRun = wrapped(makeDummyJob());
      await delegatedJobEntered.promise;
      expect(lifecycle.hasActiveJob()).toBe(true);

      // 3. Worker closure resolves BEFORE the tracked delegated job settles
      workerGate.resolve();
      await new Promise((r) => setTimeout(r, 20));

      // 4. Queue, Redis, confirmed AI Redis, and PostgreSQL disposal MUST remain blocked
      expect(events).toEqual([
        'worker.close.start',
        'delegated_job.start',
        'worker.close.resolved',
      ]);
      expect(lifecycle.hasActiveJob()).toBe(true);

      // 5. Processor admission is now sealed -> any late invocation rejects immediately
      await expect(wrapped(makeDummyJob())).rejects.toBeInstanceOf(IngestionCancelledError);

      // 6. Delegated job settles -> ordered downstream disposal proceeds
      delegatedJobGate.resolve();
      await delegatedRun;
      const outcome = await shutdownPromise;

      expect(outcome).toEqual({
        confirmed: true,
        timedOut: false,
        fatal: false,
        exitCode: 0,
        phase: 'closed',
      });
      expect(lifecycle.hasActiveJob()).toBe(false);
      expect(events).toEqual([
        'worker.close.start',
        'delegated_job.start',
        'worker.close.resolved',
        'delegated_job.settled',
        'queue.close',
        'standard_redis.quit',
        'confirmed_redis.ai',
        'db.close',
      ]);
      expect(sigTarget.listenerCount('SIGTERM')).toBe(0);
    } finally {
      workerGate.resolve();
      delegatedJobGate.resolve();
      if (delegatedRun !== undefined) {
        await delegatedRun.catch(() => undefined);
      }
      await shutdownPromise;
    }
  });
});
