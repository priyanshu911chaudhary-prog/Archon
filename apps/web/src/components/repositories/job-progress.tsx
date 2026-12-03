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

function JobStages({ status }: { readonly status: keyof typeof stageNames }): ReactElement {
  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
      <p className="mb-3 text-xs font-semibold text-slate-600">Analysis stages</p>
      <ol aria-label="Analysis stages" className="grid gap-2 sm:grid-cols-5">
        {pipeline.map((stage) => (
          <li
            key={stage}
            aria-current={stage === status ? 'step' : undefined}
            className={cn(
              'flex min-w-0 items-center gap-2 rounded-lg border px-2 py-2 text-xs font-medium',
              stage === status
                ? 'border-blue-600 bg-blue-50 text-blue-900'
                : 'border-slate-200 bg-white text-slate-600',
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                'size-2 shrink-0 rounded-full',
                stage === status ? 'bg-blue-700' : 'bg-slate-400',
              )}
            />
            {stageNames[stage]}
          </li>
        ))}
      </ol>
      <p className="mt-3 text-xs leading-5 text-slate-600">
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
    <div className="mt-6 space-y-5">
      {job === null && <p role="status">No job status has been confirmed yet.</p>}
      {job !== null && (
        <div className="space-y-3">
          <p role="status" className="font-semibold text-slate-900">
            {terminal ? 'Job status' : 'Last reported status'}: {stageNames[job.status]}
          </p>
          <JobStages status={job.status} />
          <label htmlFor={progressId} className="block text-sm font-medium text-slate-900">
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
          <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <dt className="text-slate-600">Files reported</dt>
              <dd className="mt-1 text-2xl font-bold tabular-nums">{job.stats.fileCount}</dd>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <dt className="text-slate-600">Skipped files reported</dt>
              <dd className="mt-1 text-2xl font-bold tabular-nums">
                {job.stats.skippedFilesCount}
              </dd>
            </div>
            <div className="min-w-0 text-xs text-slate-600 sm:col-span-2">
              <dt>Repository identifier</dt>
              <dd className="break-all font-mono text-xs">{job.repoId}</dd>
            </div>
          </dl>
        </div>
      )}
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
      {terminal && job?.status === 'ready' && (
        <div className="space-y-2">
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
      <p className="text-xs text-slate-600">
        Status checks attempted: {snapshot.requests}. Leaving this page stops local monitoring, not
        server-side analysis. Progress can move backwards when the worker retries.
      </p>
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
