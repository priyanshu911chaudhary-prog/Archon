'use client';

import Link from 'next/link';
import { useEffect, useId, useState, useSyncExternalStore, type ReactElement } from 'react';
import type { JobPollingController, JobPollingReason } from '@/lib/api/job-polling';
import { useApiSession } from '@/providers/api-session-provider';
import { Button, buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/ui/cn';

const reasons: Record<JobPollingReason, string> = {
  inactive: 'Status checking is paused.',
  unavailable: 'Status checking is paused while this page is hidden or the browser is offline.',
  cooldown: 'The server requested a cooldown. Status checks respect the full wait.',
  'transient-error':
    'A temporary status-check failure occurred. Checking will retry within its limits.',
  'time-limit': 'The status-check time limit was reached. Analysis may still be running.',
  'request-limit': 'The status-check request limit was reached. Analysis may still be running.',
  'failure-limit':
    'Repeated status-check failures paused monitoring. Analysis may still be running.',
  'not-found': 'This job was not found. It may have expired or the link may be incorrect.',
  'invalid-response':
    'The server returned an invalid or inconsistent job response. Monitoring stopped.',
  'request-rejected': 'The server rejected the status request. Monitoring stopped.',
};
const stageNames = {
  queued: 'Queued',
  cloning: 'Cloning repository',
  parsing: 'Parsing source files',
  building_graph: 'Building dependency graph',
  ready: 'Ready',
  failed: 'Failed',
  superseded: 'Superseded',
} as const;

const pipeline = ['queued', 'cloning', 'parsing', 'building_graph', 'ready'] as const;

const monitorNames: Record<ReturnType<JobPollingController['getSnapshot']>['phase'], string> = {
  idle: 'Not started',
  loading: 'Checking status',
  waiting: 'Waiting for next check',
  paused: 'Paused',
  terminal: 'Monitoring complete',
  stopped: 'Monitoring stopped',
};

function JobStages({ status }: { readonly status: keyof typeof stageNames }): ReactElement {
  return (
    <div className="border-t border-[var(--archon-border)] pt-3">
      <p className="mb-2 text-xs font-semibold tracking-widest text-[color:var(--archon-muted)] uppercase">
        Analysis stages
      </p>
      <ol aria-label="Analysis stages" className="grid gap-1 sm:grid-cols-5 sm:gap-0">
        {pipeline.map((stage, index) => (
          <li
            key={stage}
            aria-current={stage === status ? 'step' : undefined}
            className={cn(
              'flex min-w-0 items-center gap-2 border-l-2 px-2 py-1 text-sm font-medium sm:flex-col sm:items-start sm:gap-2 sm:border-t-2 sm:border-l-0 sm:px-2 sm:pt-4',
              stage === status
                ? 'border-[var(--archon-primary)] text-[color:var(--archon-selected-text)]'
                : 'border-[var(--archon-interactive-border)] text-[color:var(--archon-muted)]',
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                'grid size-6 shrink-0 place-items-center rounded-full border font-mono text-xs',
                stage === status
                  ? 'border-[var(--archon-primary)]'
                  : 'border-[var(--archon-interactive-border)]',
              )}
            >
              {String(index + 1).padStart(2, '0')}
            </span>
            <span className="min-w-0 break-words">{stageNames[stage]}</span>
          </li>
        ))}
      </ol>
      <p className="mt-3 text-xs leading-5 text-[color:var(--archon-muted)]">
        Highlights the reported stage only. Retries may return to an earlier stage.
      </p>
    </div>
  );
}

function Monitor({ controller }: { readonly controller: JobPollingController }): ReactElement {
  const progressId = useId();
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  const [resumeRejected, setResumeRejected] = useState(false);
  useEffect(() => {
    function available(): void {
      controller.setAvailable(document.visibilityState !== 'hidden' && navigator.onLine);
    }
    function wake(): void {
      available();
      controller.wake();
    }
    available();
    const release = controller.retain();
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
    window.addEventListener('offline', available);
    window.addEventListener('focus', wake);
    return () => {
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
      window.removeEventListener('offline', available);
      window.removeEventListener('focus', wake);
      release();
    };
  }, [controller]);
  const { job, phase, reason } = snapshot;
  const resumable =
    phase === 'stopped' &&
    (reason === 'time-limit' ||
      reason === 'request-limit' ||
      reason === 'failure-limit' ||
      reason === 'cooldown');
  const terminal = phase === 'terminal';
  return (
    <div className="mt-3 space-y-3 sm:mt-5 sm:space-y-4">
      {job === null && (
        <div className="rounded-xl border border-[var(--archon-border)] bg-[var(--archon-stage)] p-5 sm:p-6">
          <p role="status" className="font-semibold">
            No job status has been confirmed yet.
          </p>
          <p className="mt-2 text-sm text-[color:var(--archon-muted)]">
            Stages, progress and file counts will appear only after a valid response.
          </p>
        </div>
      )}
      {terminal && job?.status === 'ready' && (
        <div className="space-y-3 rounded-xl border border-[var(--archon-primary)] bg-[var(--archon-selected)] p-4 sm:p-5">
          {job.stats.emptyJsTs && (
            <p>The job reports no supported JavaScript or TypeScript files.</p>
          )}
          <p>
            The job reported ready. The repository workspace must still verify current graph
            availability.
          </p>
          <Link href={`/repos/${job.repoId}`} prefetch={false} className={buttonVariants()}>
            Open repository workspace
          </Link>
        </div>
      )}
      {job !== null && (
        <div className="space-y-3 rounded-xl border border-[var(--archon-border)] bg-[var(--archon-surface)] p-3 sm:p-5">
          <p role="status" className="text-lg font-semibold text-slate-900">
            {terminal ? 'Job status' : 'Last reported status'}: {stageNames[job.status]}
          </p>
          <label
            htmlFor={progressId}
            className="block text-2xl font-semibold tracking-tight tabular-nums text-slate-900"
          >
            Reported progress: {job.progressPct}%
          </label>
          <progress
            id={progressId}
            data-job-status={job.status}
            value={job.progressPct}
            max={100}
            className={cn(
              'archon-job-progress h-3 w-full',
              job.status === 'failed'
                ? 'accent-red-700'
                : job.status === 'superseded'
                  ? 'accent-amber-700'
                  : job.status === 'ready'
                    ? 'accent-emerald-700'
                    : 'accent-blue-700',
            )}
          />
          <JobStages status={job.status} />
          <dl className="grid grid-cols-2 gap-2 border-t border-[var(--archon-border)] pt-3 text-sm">
            <div className="min-w-0 border-l-2 border-[var(--archon-fact)] pl-4">
              <dt className="text-slate-600">Files reported</dt>
              <dd className="mt-1 text-2xl font-bold tabular-nums">{job.stats.fileCount}</dd>
            </div>
            <div className="min-w-0 border-l-2 border-[var(--archon-fact)] pl-4">
              <dt className="text-slate-600">Skipped files reported</dt>
              <dd className="mt-1 text-2xl font-bold tabular-nums">
                {job.stats.skippedFilesCount}
              </dd>
            </div>
            <div className="min-w-0 text-xs text-slate-600 col-span-2">
              <dt>Repository identifier</dt>
              <dd className="break-all font-mono text-xs">{job.repoId}</dd>
            </div>
          </dl>
        </div>
      )}
      {terminal && job?.status === 'failed' && (
        <p
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-900"
        >
          Analysis failed. Return home if you want to explicitly submit a repository again.
        </p>
      )}
      {terminal && job?.status === 'superseded' && (
        <p
          role="alert"
          className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950"
        >
          This job was superseded. No replacement job is assumed. Return home to submit explicitly.
        </p>
      )}
      <section
        aria-label="Browser monitoring"
        className="space-y-3 rounded-xl border border-[var(--archon-border)] bg-[var(--archon-stage)] p-4 sm:p-5"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <p className="font-semibold">Browser monitoring</p>
          <p
            data-testid="browser-monitor-phase"
            aria-live="polite"
            className="text-sm font-medium text-[color:var(--archon-muted)]"
          >
            {monitorNames[phase]}
          </p>
        </div>
        <p className="text-xs leading-5 text-[color:var(--archon-muted)]">
          Monitoring state is separate from server-side analysis.
        </p>
        {reason !== null && (
          <p
            role={phase === 'stopped' ? 'alert' : 'status'}
            className="rounded-md border border-slate-300 p-3 text-sm"
          >
            {reasons[reason]}
          </p>
        )}
        {phase === 'loading' && <p className="text-sm text-slate-700">Checking job status…</p>}
        {resumable && (
          <Button
            type="button"
            onClick={() => {
              setResumeRejected(!controller.resume());
            }}
          >
            Resume status checks
          </Button>
        )}
        {resumable && resumeRejected && (
          <p role="status">
            Status checks cannot resume yet. Respect the current cooldown and try again after it
            expires.
          </p>
        )}
        <p className="text-xs leading-5 text-slate-600">
          Status checks attempted: {snapshot.requests}. Leaving this page stops local monitoring,
          not server-side analysis. Progress can move backwards when the worker retries.
        </p>
      </section>
    </div>
  );
}

export function JobProgress({ jobId }: { readonly jobId: string }): ReactElement {
  const session = useApiSession();
  const [controller] = useState(() => {
    try {
      return session.polling.forJob(jobId);
    } catch {
      return null;
    }
  });
  if (controller === null)
    return (
      <p role="alert" className="mt-6">
        Monitoring is unavailable in this application session. Open a new session to check this job.
      </p>
    );
  return <Monitor controller={controller} />;
}
