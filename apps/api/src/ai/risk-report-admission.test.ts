import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EMBEDDED_RISK_REPORT_CONCURRENCY,
  DEFAULT_STANDALONE_RISK_REPORT_CONCURRENCY,
  MAX_RISK_REPORT_ADMISSION_CONCURRENCY,
  MAX_RISK_REPORT_IDLE_WAITERS,
  RiskReportAdmissionError,
  createRiskReportAdmissionController,
} from './risk-report-admission.js';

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

function expectAdmissionError(
  fn: () => unknown,
  expectedCode: RiskReportAdmissionError['code'],
): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(RiskReportAdmissionError);
  if (!(caught instanceof RiskReportAdmissionError)) {
    throw new Error(`Expected RiskReportAdmissionError(${expectedCode})`);
  }
  expect(caught.code).toBe(expectedCode);
  expect(caught.cause).toBeUndefined();
}

describe('apps/api/src/ai/risk-report-admission', () => {
  it('validates explicit concurrency limits and rejects invalid configurations', () => {
    expect(DEFAULT_EMBEDDED_RISK_REPORT_CONCURRENCY).toBe(1);
    expect(DEFAULT_STANDALONE_RISK_REPORT_CONCURRENCY).toBe(2);

    const embedded = createRiskReportAdmissionController({
      maxConcurrent: DEFAULT_EMBEDDED_RISK_REPORT_CONCURRENCY,
    });
    const standalone = createRiskReportAdmissionController({
      maxConcurrent: DEFAULT_STANDALONE_RISK_REPORT_CONCURRENCY,
    });
    expect(embedded.maxConcurrent).toBe(1);
    expect(standalone.maxConcurrent).toBe(2);
    expect(embedded.getActiveCount()).toBe(0);
    expect(embedded.isAccepting()).toBe(true);
    expect(embedded.isStopping()).toBe(false);

    for (const badLimit of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      MAX_RISK_REPORT_ADMISSION_CONCURRENCY + 1,
    ]) {
      expectAdmissionError(
        () => createRiskReportAdmissionController({ maxConcurrent: badLimit }),
        'AI_ADMISSION_CONFIG_INVALID',
      );
    }
  });

  it('admits exactly N concurrent requests for limits 1 and 2, rejects N+1 immediately, and restores slots on idempotent release', () => {
    // Limit 1 (embedded)
    const c1 = createRiskReportAdmissionController({
      maxConcurrent: DEFAULT_EMBEDDED_RISK_REPORT_CONCURRENCY,
    });
    const lease1 = c1.acquire();
    expect(c1.getActiveCount()).toBe(1);
    expect(lease1.isReleased()).toBe(false);
    expectAdmissionError(() => c1.acquire(), 'AI_ADMISSION_CAPACITY_EXHAUSTED');

    // Idempotent release never goes negative
    lease1.release();
    lease1.release();
    lease1.release();
    expect(lease1.isReleased()).toBe(true);
    expect(c1.getActiveCount()).toBe(0);

    const lease1Next = c1.acquire();
    expect(c1.getActiveCount()).toBe(1);
    lease1Next.release();
    expect(c1.getActiveCount()).toBe(0);

    // Limit 2 (standalone): duplicate release of slot A must never free slot B
    const c2 = createRiskReportAdmissionController({
      maxConcurrent: DEFAULT_STANDALONE_RISK_REPORT_CONCURRENCY,
    });
    const leaseA = c2.acquire();
    const leaseB = c2.acquire();
    expect(c2.getActiveCount()).toBe(2);
    expectAdmissionError(() => c2.acquire(), 'AI_ADMISSION_CAPACITY_EXHAUSTED');

    leaseA.release();
    leaseA.release();
    expect(c2.getActiveCount()).toBe(1);

    const leaseC = c2.acquire();
    expect(c2.getActiveCount()).toBe(2);
    expectAdmissionError(() => c2.acquire(), 'AI_ADMISSION_CAPACITY_EXHAUSTED');

    leaseB.release();
    leaseC.release();
    expect(c2.getActiveCount()).toBe(0);
  });

  it('releases leases reliably in runWithLease on both success and failure without leaking permits', async () => {
    const controller = createRiskReportAdmissionController({ maxConcurrent: 1 });
    const gate = createDeferred<string>();

    const activeRun = controller.runWithLease(async (lease) => {
      expect(controller.getActiveCount()).toBe(1);
      expect(lease.signal.aborted).toBe(false);
      return gate.promise;
    });

    expect(controller.getActiveCount()).toBe(1);
    expectAdmissionError(() => controller.acquire(), 'AI_ADMISSION_CAPACITY_EXHAUSTED');

    gate.resolve('ok');
    expect(await activeRun).toBe('ok');
    expect(controller.getActiveCount()).toBe(0);

    await expect(
      controller.runWithLease(() => Promise.reject(new Error('task failed'))),
    ).rejects.toThrow('task failed');
    expect(controller.getActiveCount()).toBe(0);

    const postFailureLease = controller.acquire();
    expect(controller.getActiveCount()).toBe(1);
    postFailureLease.release();
  });

  it('rejects pre-aborted callers without occupying permits and propagates caller abort without prematurely releasing an active lease', () => {
    const controller = createRiskReportAdmissionController({ maxConcurrent: 1 });

    const preAborted = new AbortController();
    preAborted.abort();
    expectAdmissionError(
      () => controller.acquire({ signal: preAborted.signal }),
      'AI_ADMISSION_REQUEST_CANCELLED',
    );
    expect(controller.getActiveCount()).toBe(0);

    // Caller abort propagates to lease signal, but permit remains occupied until release()
    const callerCtrl = new AbortController();
    const lease = controller.acquire({ signal: callerCtrl.signal });
    let leaseAbortObserved = false;
    lease.signal.addEventListener(
      'abort',
      () => {
        leaseAbortObserved = true;
      },
      { once: true },
    );

    callerCtrl.abort();
    expect(lease.signal.aborted).toBe(true);
    expect(leaseAbortObserved).toBe(true);
    expect(lease.isReleased()).toBe(false);
    expect(controller.getActiveCount()).toBe(1);
    expectAdmissionError(() => controller.acquire(), 'AI_ADMISSION_CAPACITY_EXHAUSTED');

    lease.release();
    expect(controller.getActiveCount()).toBe(0);
  });

  it('detaches caller abort listeners on release so later caller aborts do not mutate released leases', () => {
    const controller = createRiskReportAdmissionController({ maxConcurrent: 2 });
    const callerCtrl = new AbortController();

    let addedListeners = 0;
    let removedListeners = 0;
    const origAdd = callerCtrl.signal.addEventListener.bind(callerCtrl.signal);
    const origRemove = callerCtrl.signal.removeEventListener.bind(callerCtrl.signal);

    callerCtrl.signal.addEventListener = (...args: Parameters<AbortSignal['addEventListener']>) => {
      addedListeners += 1;
      origAdd(...args);
    };
    callerCtrl.signal.removeEventListener = (
      ...args: Parameters<AbortSignal['removeEventListener']>
    ) => {
      removedListeners += 1;
      origRemove(...args);
    };

    const lease = controller.acquire({ signal: callerCtrl.signal });
    expect(addedListeners).toBe(1);
    expect(removedListeners).toBe(0);

    lease.release();
    expect(removedListeners).toBe(1);

    // Aborting caller after release must NOT abort the already-released lease signal
    callerCtrl.abort();
    expect(lease.signal.aborted).toBe(false);
  });

  it('supports idempotent stop, abortActive across all leases (with reentrant admission checks), and shared bounded waitForIdle', async () => {
    const controller = createRiskReportAdmissionController({ maxConcurrent: 2 });

    // Idle immediately when no active leases exist
    expect(await controller.waitForIdle()).toEqual({ idle: true, activeCount: 0 });

    const lease1 = controller.acquire();
    const lease2 = controller.acquire();

    // stop() rejects new requests while leaving active leases un-aborted and occupied
    controller.stop();
    controller.stop();
    expect(controller.isStopping()).toBe(true);
    expect(controller.isAccepting()).toBe(false);
    expect(lease1.signal.aborted).toBe(false);
    expect(lease2.signal.aborted).toBe(false);
    expect(controller.getActiveCount()).toBe(2);
    expectAdmissionError(() => controller.acquire(), 'AI_ADMISSION_STOPPING');

    // Reentrant admission must already be stopped when abort listeners run.
    let rejectionCode: string | undefined;
    lease1.signal.addEventListener('abort', () => {
      try {
        controller.acquire().release();
      } catch (err: unknown) {
        if (err instanceof RiskReportAdmissionError) {
          rejectionCode = err.code;
        }
      }
    });
    controller.abortActive();
    controller.abortActive();
    expect(rejectionCode).toBe('AI_ADMISSION_STOPPING');
    expect(lease1.signal.aborted).toBe(true);
    expect(lease2.signal.aborted).toBe(true);
    // Aborting active leases does NOT release them prematurely
    expect(controller.getActiveCount()).toBe(2);

    // Bounded waitForIdle with timeout=0 or aborted signal returns idle: false (not confirmed idle)
    expect(await controller.waitForIdle({ timeoutMs: 0 })).toEqual({
      idle: false,
      reason: 'timeout',
      activeCount: 2,
    });
    const waitCancelCtrl = new AbortController();
    const cancelledWait = controller.waitForIdle({ signal: waitCancelCtrl.signal });
    waitCancelCtrl.abort();
    expect(await cancelledWait).toEqual({
      idle: false,
      reason: 'cancelled',
      activeCount: 2,
    });
    await expect(controller.waitForIdle({ timeoutMs: -1 })).rejects.toMatchObject({
      code: 'AI_ADMISSION_CONFIG_INVALID',
    });

    // Multiple waiters observe the same idle transition and resolve ONLY after BOTH leases release
    let waiter1Done = false;
    let waiter2Done = false;
    const w1 = controller.waitForIdle().then((res) => {
      waiter1Done = true;
      return res;
    });
    const w2 = controller.waitForIdle({ timeoutMs: 5_000 }).then((res) => {
      waiter2Done = true;
      return res;
    });

    lease1.release();
    await Promise.resolve();
    expect(controller.getActiveCount()).toBe(1);
    expect(waiter1Done).toBe(false);
    expect(waiter2Done).toBe(false);

    lease2.release();
    expect(await Promise.all([w1, w2])).toEqual([
      { idle: true, activeCount: 0 },
      { idle: true, activeCount: 0 },
    ]);
    expect(waiter1Done).toBe(true);
    expect(waiter2Done).toBe(true);
    expect(controller.getActiveCount()).toBe(0);
  });
  it('bounds idle observers and removes cancelled observers before active leases drain', async () => {
    const controller = createRiskReportAdmissionController({ maxConcurrent: 1 });
    const lease = controller.acquire();
    controller.stop();
    for (let i = 0; i < MAX_RISK_REPORT_IDLE_WAITERS * 2; i += 1) {
      const ctrl = new AbortController();
      const waiting = controller.waitForIdle({ signal: ctrl.signal });
      ctrl.abort();
      expect(await waiting).toEqual({ idle: false, reason: 'cancelled', activeCount: 1 });
    }
    const waiters = Array.from({ length: MAX_RISK_REPORT_IDLE_WAITERS }, () =>
      controller.waitForIdle(),
    );
    await expect(controller.waitForIdle()).rejects.toMatchObject({
      code: 'AI_ADMISSION_IDLE_WAIT_CAPACITY_EXHAUSTED',
    });
    await expect(controller.waitForIdle({ timeoutMs: 2_147_483_648 })).rejects.toMatchObject({
      code: 'AI_ADMISSION_CONFIG_INVALID',
    });
    lease.release();
    expect(await Promise.all(waiters)).toEqual(
      Array.from({ length: MAX_RISK_REPORT_IDLE_WAITERS }, () => ({ idle: true, activeCount: 0 })),
    );
  });
});
