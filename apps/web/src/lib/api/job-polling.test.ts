import type { GetJobResponse } from '@archon/shared/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError, type ApiClient } from '@/lib/api/client';
import { createCooldownStore } from '@/lib/api/cooldown';
import { parseRetryAfterHeader } from '@/lib/api/retry-after';
import {
  createJobPollingRegistry,
  JOB_POLL_INTERVAL_MS,
  JOB_POLL_MAX_REQUESTS,
  JOB_POLL_MAX_TRACKED_JOBS,
  JOB_POLL_WINDOW_MS,
} from '@/lib/api/job-polling';

const JOB = '11111111-1111-4111-8111-1111111111aa';
const REPO = '22222222-2222-4222-8222-2222222222bb';
const OTHER = '33333333-3333-4333-8333-3333333333cc';
const GROUP = 'apps/web bounded job polling';

function job(status: GetJobResponse['status'] = 'parsing', progressPct = 40): GetJobResponse {
  return {
    jobId: JOB,
    repoId: REPO,
    status,
    progressPct,
    stats: { fileCount: 8, skippedFilesCount: 2, emptyJsTs: false },
  };
}
function fixture() {
  const cooldown = createCooldownStore({
    origin: 'http://127.0.0.1:4000',
    nowMs: () => Date.now(),
    elapsedNowMs: () => Date.now(),
  });
  const getJob = vi.fn<ApiClient['getJob']>(() => Promise.resolve(job()));
  const registry = createJobPollingRegistry(
    { getJob, getCooldownStatus: (scope) => cooldown.getStatus(scope) },
    () => Date.now(),
  );
  const controller = registry.forJob(JOB);
  return { cooldown, getJob, registry, controller };
}
function networkError(): ApiClientError {
  return new ApiClientError(
    { kind: 'network', code: 'NETWORK_ERROR', outcomeUncertain: false },
    'synthetic',
  );
}
function httpError(status: number): ApiClientError {
  return new ApiClientError(
    { kind: 'http', code: 'HTTP_ERROR', status, retryGuidance: null },
    'synthetic',
  );
}
async function tick(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

describe(GROUP, () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('does not dispatch until retained and schedules one normal request every two seconds after settlement', async () => {
    const { controller, getJob } = fixture();
    expect(getJob).not.toHaveBeenCalled();
    const release = controller.retain();
    await tick();
    expect(getJob).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot()).toMatchObject({
      phase: 'waiting',
      requests: 1,
      job: { status: 'parsing', progressPct: 40 },
    });
    await tick(JOB_POLL_INTERVAL_MS - 1);
    expect(getJob).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(getJob).toHaveBeenCalledTimes(2);
    release();
    await tick(10_000);
    expect(getJob).toHaveBeenCalledTimes(2);
  });

  it('deduplicates canonical identifiers and simultaneous owners', async () => {
    const { controller, registry, getJob } = fixture();
    expect(registry.forJob(JOB.toUpperCase())).toBe(controller);
    const a = controller.retain();
    const b = controller.retain();
    await tick();
    expect(getJob).toHaveBeenCalledTimes(1);
    a();
    a();
    await tick(2_000);
    expect(getJob).toHaveBeenCalledTimes(2);
    b();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retains request count and due time across unmount and remount', async () => {
    const { controller, getJob } = fixture();
    const release = controller.retain();
    await tick();
    release();
    await tick(500);
    const again = controller.retain();
    await tick(1_499);
    expect(getJob).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(controller.getSnapshot().requests).toBe(2);
    again();
  });

  it('aborts an unmounted request and rejects late ready while retaining its in-flight slot', async () => {
    const { controller, getJob } = fixture();
    let complete: ((value: GetJobResponse) => void) | undefined;
    getJob.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const release = controller.retain();
    await tick();
    const signal = getJob.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    release();
    expect(signal?.aborted).toBe(true);
    const again = controller.retain();
    await tick(5_000);
    expect(getJob).toHaveBeenCalledTimes(1);
    complete?.(job('ready', 100));
    await tick(1);
    expect(getJob).toHaveBeenCalledTimes(2);
    expect(controller.getSnapshot().job?.status).toBe('parsing');
    again();
  });

  it('pauses while unavailable and wakes without bypassing the due time', async () => {
    const { controller, getJob } = fixture();
    controller.setAvailable(false);
    const release = controller.retain();
    await tick(1_000);
    expect(getJob).not.toHaveBeenCalled();
    controller.setAvailable(true);
    controller.wake();
    controller.wake();
    await tick();
    expect(getJob).toHaveBeenCalledTimes(1);
    controller.setAvailable(false);
    await tick(500);
    controller.setAvailable(true);
    controller.wake();
    await tick(1_499);
    expect(getJob).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(getJob).toHaveBeenCalledTimes(2);
    release();
  });

  it('stops for all three terminal statuses without fabricating progress or exposing backend error strings', async () => {
    for (const status of ['ready', 'failed', 'superseded'] as const) {
      const { controller, getJob } = fixture();
      getJob.mockResolvedValue({
        ...job(status, 17),
        error: { code: 'SECRET_CODE', message: 'SECRET_MESSAGE' },
      });
      const release = controller.retain();
      await tick();
      expect(controller.getSnapshot()).toMatchObject({
        phase: 'terminal',
        job: { status, progressPct: 17 },
      });
      expect(JSON.stringify(controller.getSnapshot())).not.toContain('SECRET');
      expect(controller.resume()).toBe(false);
      controller.wake();
      await tick(10_000);
      expect(getJob).toHaveBeenCalledTimes(1);
      release();
    }
  });

  it('preserves authoritative progress regression and file statistics', async () => {
    const { controller, getJob } = fixture();
    getJob
      .mockResolvedValueOnce(job('building_graph', 85))
      .mockResolvedValueOnce(job('cloning', 15));
    const release = controller.retain();
    await tick();
    expect(controller.getSnapshot().job?.progressPct).toBe(85);
    await tick(2_000);
    expect(controller.getSnapshot().job).toMatchObject({
      status: 'cloning',
      progressPct: 15,
      stats: { fileCount: 8, skippedFilesCount: 2 },
    });
    release();
  });

  it('pins repository identity and rejects a mismatched later response', async () => {
    const { controller, registry, getJob } = fixture();
    registry.forJob(JOB, REPO.toUpperCase());
    getJob
      .mockResolvedValueOnce(job())
      .mockResolvedValueOnce({ ...job('ready', 100), repoId: OTHER });
    const release = controller.retain();
    await tick();
    expect(getJob.mock.calls[0]?.[1]?.expectedRepoId).toBe(REPO);
    await tick(2_000);
    expect(controller.getSnapshot()).toMatchObject({
      phase: 'stopped',
      reason: 'invalid-response',
      job: { repoId: REPO, status: 'parsing' },
    });
    expect(() => registry.forJob(JOB, OTHER)).toThrow('Conflicting polling identity');
    release();
  });

  it('rejects a wrong job identifier before accepting a terminal observation', async () => {
    const { controller, getJob } = fixture();
    getJob.mockResolvedValue({ ...job('ready', 100), jobId: OTHER });
    const release = controller.retain();
    await tick();
    expect(controller.getSnapshot()).toMatchObject({
      phase: 'stopped',
      reason: 'invalid-response',
      job: null,
    });
    release();
  });

  it('stops on missing job and permanent request failures instead of retrying', async () => {
    for (const [status, reason] of [
      [404, 'not-found'],
      [400, 'request-rejected'],
      [403, 'request-rejected'],
    ] as const) {
      const { controller, getJob } = fixture();
      getJob.mockRejectedValue(httpError(status));
      const release = controller.retain();
      await tick();
      expect(controller.getSnapshot()).toMatchObject({ phase: 'stopped', reason });
      expect(controller.resume()).toBe(false);
      await tick(10_000);
      expect(getJob).toHaveBeenCalledTimes(1);
      release();
    }
  });

  it('backs off at two four eight and ten seconds then stops on the fifth consecutive transient failure', async () => {
    const { controller, getJob } = fixture();
    getJob.mockRejectedValue(networkError());
    const release = controller.retain();
    await tick();
    for (const [i, delay] of [2_000, 4_000, 8_000, 10_000].entries()) {
      await tick(delay - 1);
      expect(getJob).toHaveBeenCalledTimes(i + 1);
      await tick(1);
      expect(getJob).toHaveBeenCalledTimes(i + 2);
    }
    expect(controller.getSnapshot()).toMatchObject({
      phase: 'stopped',
      reason: 'failure-limit',
      consecutiveFailures: 5,
    });
    await tick(30_000);
    expect(getJob).toHaveBeenCalledTimes(5);
    release();
  });

  it('resets consecutive failures only on a successful observation and supports explicit bounded resume', async () => {
    const { controller, getJob } = fixture();
    getJob
      .mockRejectedValue(networkError())
      .mockRejectedValueOnce(networkError())
      .mockResolvedValueOnce(job());
    const release = controller.retain();
    await tick();
    expect(controller.getSnapshot().consecutiveFailures).toBe(1);
    await tick(2_000);
    expect(controller.getSnapshot().consecutiveFailures).toBe(0);
    await tick(26_000);
    expect(controller.getSnapshot().reason).toBe('failure-limit');
    getJob.mockResolvedValue(job());
    expect(controller.resume()).toBe(true);
    await tick();
    expect(controller.getSnapshot()).toMatchObject({
      phase: 'waiting',
      requests: 1,
      consecutiveFailures: 0,
    });
    release();
  });

  it('honors shared job-read cooldown without spending requests and ignores ingestion cooldown', async () => {
    const { controller, getJob, cooldown } = fixture();
    const guidance = parseRetryAfterHeader('5', cooldown.nowMs());
    const ingest = parseRetryAfterHeader('60', cooldown.nowMs());
    if (guidance === null || ingest === null) throw new Error('Invalid fixture guidance');
    cooldown.record('job-read', guidance);
    cooldown.record('ingestion', ingest);
    const release = controller.retain();
    await tick();
    expect(controller.getSnapshot()).toMatchObject({ reason: 'cooldown', requests: 0 });
    controller.wake();
    await tick(4_999);
    expect(getJob).not.toHaveBeenCalled();
    await tick(1);
    expect(getJob).toHaveBeenCalledTimes(1);
    release();
  });

  it('combines a received rate-limit cooldown with transient backoff and never retries early', async () => {
    const { controller, cooldown, getJob } = fixture();
    getJob.mockImplementationOnce(() => {
      const guidance = parseRetryAfterHeader('7', cooldown.nowMs());
      if (guidance === null) throw new Error('Invalid fixture guidance');
      cooldown.record('job-read', guidance);
      return Promise.reject(httpError(429));
    });
    const release = controller.retain();
    await tick();
    expect(controller.getSnapshot().consecutiveFailures).toBe(1);
    await tick(6_999);
    expect(getJob).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(getJob).toHaveBeenCalledTimes(2);
    expect(controller.getSnapshot().consecutiveFailures).toBe(0);
    release();
  });

  it('stops on transport protocol failures and hides arbitrary exception text', async () => {
    const { controller, getJob } = fixture();
    getJob.mockRejectedValue(
      new ApiClientError(
        { kind: 'protocol', code: 'INVALID_RESPONSE_SCHEMA', status: 200 },
        'PRIVATE_PAYLOAD',
      ),
    );
    const release = controller.retain();
    await tick();
    expect(controller.getSnapshot()).toMatchObject({
      phase: 'stopped',
      reason: 'invalid-response',
      job: null,
    });
    expect(JSON.stringify(controller.getSnapshot())).not.toContain('PRIVATE_PAYLOAD');
    await tick(20_000);
    expect(getJob).toHaveBeenCalledTimes(1);
    release();
  });

  it('does not resume automatically or manually through an indefinite server cooldown', async () => {
    const { controller, cooldown, getJob } = fixture();
    const guidance = parseRetryAfterHeader('999999999999999999999999999', cooldown.nowMs());
    if (guidance === null) throw new Error('Invalid fixture guidance');
    cooldown.record('job-read', guidance);
    const release = controller.retain();
    await tick();
    expect(controller.getSnapshot()).toMatchObject({
      phase: 'stopped',
      reason: 'cooldown',
      requests: 0,
    });
    expect(controller.resume()).toBe(false);
    await tick(JOB_POLL_WINDOW_MS);
    expect(getJob).not.toHaveBeenCalled();
    release();
  });

  it('enforces the exact 300-attempt cap without automatic reset on remount', async () => {
    const { controller, getJob } = fixture();
    const release = controller.retain();
    await tick(JOB_POLL_MAX_REQUESTS * JOB_POLL_INTERVAL_MS);
    expect(getJob).toHaveBeenCalledTimes(JOB_POLL_MAX_REQUESTS);
    expect(controller.getSnapshot()).toMatchObject({
      phase: 'stopped',
      reason: 'request-limit',
      requests: JOB_POLL_MAX_REQUESTS,
    });
    release();
    const again = controller.retain();
    await tick(20_000);
    expect(getJob).toHaveBeenCalledTimes(JOB_POLL_MAX_REQUESTS);
    again();
  });

  it('enforces the eleven-minute deadline even with an unresolved request and ignores its late result', async () => {
    const { controller, getJob } = fixture();
    let complete: ((value: GetJobResponse) => void) | undefined;
    getJob.mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const release = controller.retain();
    await tick(JOB_POLL_WINDOW_MS);
    expect(getJob).toHaveBeenCalledTimes(1);
    expect(getJob.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(controller.getSnapshot()).toMatchObject({
      phase: 'stopped',
      reason: 'time-limit',
      job: null,
    });
    complete?.(job('ready', 100));
    await tick(1);
    expect(controller.getSnapshot().job).toBeNull();
    release();
  });

  it('ages the same polling window while unmounted and refuses to dispatch after expiry', async () => {
    const { controller, getJob } = fixture();
    const release = controller.retain();
    await tick();
    release();
    await tick(JOB_POLL_WINDOW_MS);
    const again = controller.retain();
    await tick();
    expect(getJob).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().reason).toBe('time-limit');
    again();
  });

  it('bounds registry growth without evicting entries or sharing them across independent sessions', () => {
    const { registry, controller, getJob, cooldown } = fixture();
    for (let i = 1; i < JOB_POLL_MAX_TRACKED_JOBS; i += 1) {
      registry.forJob(`55555555-5555-4555-8555-${i.toString(16).padStart(12, '0')}`);
    }
    expect(() => registry.forJob(OTHER)).toThrow('Polling session capacity reached');
    expect(registry.forJob(JOB)).toBe(controller);
    expect(() => registry.forJob('invalid')).toThrow('Invalid polling identifier');
    const independent = createJobPollingRegistry({
      getJob,
      getCooldownStatus: (scope) => cooldown.getStatus(scope),
    });
    expect(independent.forJob(JOB)).not.toBe(controller);
    expect(getJob).not.toHaveBeenCalled();
  });
});
