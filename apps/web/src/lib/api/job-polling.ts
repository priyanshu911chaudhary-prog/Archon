import {
  getJobParamsSchema,
  isTerminalRepositoryStatus,
  normalizeCanonicalUuid,
  type GetJobResponse,
} from '@archon/shared/browser';
import { ApiClientError, type ApiClient } from '@/lib/api/client';

export const JOB_POLL_INTERVAL_MS = 2_000;
export const JOB_POLL_WINDOW_MS = 11 * 60_000;
export const JOB_POLL_MAX_REQUESTS = 300;
export const JOB_POLL_MAX_FAILURES = 5;
export const JOB_POLL_MAX_TRACKED_JOBS = 64;
const BACKOFF_MS = [2_000, 4_000, 8_000, 10_000] as const;

type PollingClient = Pick<ApiClient, 'getJob' | 'getCooldownStatus'>;
export type JobPollingReason =
  | 'inactive'
  | 'unavailable'
  | 'cooldown'
  | 'transient-error'
  | 'time-limit'
  | 'request-limit'
  | 'failure-limit'
  | 'not-found'
  | 'invalid-response'
  | 'request-rejected';

// Keep the authoritative status and counters, but never expose arbitrary backend error strings.
export type JobObservation = Readonly<
  Omit<GetJobResponse, 'error' | 'stats'> & {
    readonly stats: Readonly<GetJobResponse['stats']>;
  }
>;

export interface JobPollingSnapshot {
  readonly phase: 'idle' | 'loading' | 'waiting' | 'paused' | 'terminal' | 'stopped';
  readonly reason: JobPollingReason | null;
  readonly job: JobObservation | null;
  readonly requests: number;
  readonly consecutiveFailures: number;
}

export interface JobPollingController {
  readonly getSnapshot: () => JobPollingSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly retain: () => () => void;
  readonly setAvailable: (available: boolean) => void;
  readonly wake: () => void;
  readonly resume: () => boolean;
}

interface RegistryEntry {
  readonly controller: JobPollingController;
  readonly bindRepoId: (repoId: string) => void;
}

export interface JobPollingRegistry {
  readonly forJob: (jobId: string, expectedRepoId?: string) => JobPollingController;
}

function canonicalId(value: string): string {
  const parsed = getJobParamsSchema.safeParse({ jobId: value });
  const normalized = parsed.success ? normalizeCanonicalUuid(parsed.data.jobId) : null;
  if (normalized === null) throw new Error('Invalid polling identifier.');
  return normalized;
}

function failureReason(error: unknown): JobPollingReason {
  if (!(error instanceof ApiClientError)) return 'invalid-response';
  switch (error.detail.kind) {
    case 'cooldown':
      return 'cooldown';
    case 'network':
    case 'timeout':
    case 'cancelled':
      return 'transient-error';
    case 'validation':
    case 'protocol':
      return 'invalid-response';
    case 'http': {
      const status = error.detail.status;
      if (status === 404) return 'not-found';
      if (status === 408 || status === 429 || (status >= 500 && status < 600))
        return 'transient-error';
      return 'request-rejected';
    }
  }
}

/** One controller per canonical job, retained for the lifetime of the application session. */
function createController(
  client: PollingClient,
  jobId: string,
  clock: () => number,
): RegistryEntry {
  const listeners = new Set<() => void>();
  let snapshot: JobPollingSnapshot = Object.freeze({
    phase: 'idle',
    reason: null,
    job: null,
    requests: 0,
    consecutiveFailures: 0,
  });
  let expectedRepoId: string | undefined;
  let owners = 0;
  let available = true;
  let deadline: number | null = null;
  let due = 0;
  let highWater = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let flight: AbortController | null = null;

  function now(): number {
    highWater = Math.max(highWater, clock());
    return highWater;
  }
  function publish(update: Partial<JobPollingSnapshot>): void {
    snapshot = Object.freeze({ ...snapshot, ...update });
    for (const listener of listeners) listener();
  }
  function finished(): boolean {
    return snapshot.phase === 'terminal' || snapshot.phase === 'stopped';
  }
  function active(): boolean {
    return owners > 0 && available && !finished();
  }
  function clearTimer(): void {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }
  function stop(reason: JobPollingReason): void {
    clearTimer();
    flight?.abort();
    publish({ phase: 'stopped', reason });
  }
  function schedule(at: number): void {
    clearTimer();
    if (!active() || deadline === null) return;
    timer = setTimeout(
      () => {
        timer = undefined;
        pump();
      },
      Math.max(0, Math.ceil(Math.min(at, deadline) - now())),
    );
  }
  function pause(reason: 'inactive' | 'unavailable'): void {
    clearTimer();
    flight?.abort();
    if (!finished()) publish({ phase: 'paused', reason });
  }
  function checkBudget(): boolean {
    if (deadline !== null && now() >= deadline) {
      stop('time-limit');
      return false;
    }
    if (snapshot.requests >= JOB_POLL_MAX_REQUESTS) {
      stop('request-limit');
      return false;
    }
    return true;
  }
  function receive(response: GetJobResponse): void {
    // The transport already validates and canonicalizes these identities. Pin the repository on
    // the first observation as an additional guard for subsequent polling and explicit bindings.
    if (
      response.jobId !== jobId ||
      (expectedRepoId !== undefined && response.repoId !== expectedRepoId)
    ) {
      stop('invalid-response');
      return;
    }
    expectedRepoId = response.repoId;
    const job: JobObservation = Object.freeze({
      jobId: response.jobId,
      repoId: response.repoId,
      status: response.status,
      progressPct: response.progressPct,
      stats: Object.freeze({ ...response.stats }),
    });
    if (isTerminalRepositoryStatus(job.status)) {
      clearTimer();
      publish({ phase: 'terminal', reason: null, job, consecutiveFailures: 0 });
    } else {
      due = now() + JOB_POLL_INTERVAL_MS;
      publish({ phase: 'waiting', reason: null, job, consecutiveFailures: 0 });
    }
  }
  function reject(error: unknown): void {
    const reason = failureReason(error);
    if (reason === 'cooldown') {
      due = now() + JOB_POLL_INTERVAL_MS;
      publish({ phase: 'waiting', reason });
      return;
    }
    if (reason !== 'transient-error') {
      stop(reason);
      return;
    }
    const failures = snapshot.consecutiveFailures + 1;
    publish({ consecutiveFailures: failures });
    if (failures >= JOB_POLL_MAX_FAILURES) {
      stop('failure-limit');
      return;
    }
    due = now() + (BACKOFF_MS[failures - 1] ?? JOB_POLL_INTERVAL_MS);
    publish({ phase: 'waiting', reason });
  }
  function mayAccept(controller: AbortController): boolean {
    return flight === controller && !controller.signal.aborted && active();
  }
  async function execute(controller: AbortController): Promise<void> {
    try {
      const result = await client.getJob(jobId, { signal: controller.signal, expectedRepoId });
      if (mayAccept(controller)) {
        if (deadline !== null && now() >= deadline) stop('time-limit');
        else receive(result);
      }
    } catch (error: unknown) {
      if (mayAccept(controller)) {
        if (deadline !== null && now() >= deadline) stop('time-limit');
        else reject(error);
      }
    } finally {
      if (flight === controller) flight = null;
      if (active()) schedule(due);
    }
  }
  function pump(): void {
    if (!active() || deadline === null) return;
    if (now() >= deadline) {
      stop('time-limit');
      return;
    }
    // Retain an aborted in-flight slot until its promise actually settles. A remount cannot
    // overlap the old operation, even if its implementation takes time to observe abort.
    if (flight !== null) {
      schedule(deadline);
      return;
    }
    if (!checkBudget()) return;
    const cooldown = client.getCooldownStatus('job-read');
    if (cooldown.active) {
      if (cooldown.automaticRetryBlocked || cooldown.remainingMs === null) {
        stop('cooldown');
        return;
      }
      due = Math.max(due, now() + Math.max(1, Math.ceil(cooldown.remainingMs)));
      publish({ phase: 'waiting', reason: 'cooldown' });
    }
    if (now() < due) {
      schedule(due);
      return;
    }
    const controller = new AbortController();
    flight = controller;
    // Even a locally rejected attempt consumes one slot, conservatively bounding dispatches.
    due = now() + JOB_POLL_INTERVAL_MS;
    publish({ phase: 'loading', reason: null, requests: snapshot.requests + 1 });
    schedule(deadline);
    void execute(controller);
  }
  return {
    bindRepoId(repoId) {
      if (expectedRepoId !== undefined && expectedRepoId !== repoId)
        throw new Error('Conflicting polling identity.');
      expectedRepoId = repoId;
    },
    controller: {
      getSnapshot: () => snapshot,
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      retain() {
        owners += 1;
        if (deadline === null) {
          due = now();
          deadline = due + JOB_POLL_WINDOW_MS;
        }
        if (active()) schedule(due);
        else if (!finished() && !available) publish({ phase: 'paused', reason: 'unavailable' });
        let released = false;
        return () => {
          if (released) return;
          released = true;
          owners -= 1;
          if (owners === 0) pause('inactive');
        };
      },
      setAvailable(next) {
        if (available === next) return;
        available = next;
        if (!next) pause('unavailable');
        else if (active()) schedule(due);
      },
      wake() {
        if (active()) schedule(due);
      },
      resume() {
        if (snapshot.phase !== 'stopped') return false;
        const reason = snapshot.reason;
        if (
          reason !== 'time-limit' &&
          reason !== 'request-limit' &&
          reason !== 'failure-limit' &&
          reason !== 'cooldown'
        )
          return false;
        if (client.getCooldownStatus('job-read').active) return false;
        due = now();
        deadline = due + JOB_POLL_WINDOW_MS;
        publish({ phase: 'idle', reason: null, requests: 0, consecutiveFailures: 0 });
        if (active()) schedule(due);
        return true;
      },
    },
  };
}

/** No eviction: silently dropping an entry would reset its request/time budget on remount.
 * At capacity, require a new application session rather than creating unbounded state.
 * No cross-tab or reload persistence; server rate limits remain authoritative.
 */
export function createJobPollingRegistry(
  client: PollingClient,
  elapsedNowMs: () => number = () => performance.now(),
): JobPollingRegistry {
  const entries = new Map<string, RegistryEntry>();
  return {
    forJob(rawJobId, rawRepoId) {
      const jobId = canonicalId(rawJobId);
      const repoId = rawRepoId === undefined ? undefined : canonicalId(rawRepoId);
      let entry = entries.get(jobId);
      if (entry === undefined) {
        if (entries.size >= JOB_POLL_MAX_TRACKED_JOBS)
          throw new Error('Polling session capacity reached.');
        entry = createController(client, jobId, elapsedNowMs);
        entries.set(jobId, entry);
      }
      if (repoId !== undefined) entry.bindRepoId(repoId);
      return entry.controller;
    },
  };
}
