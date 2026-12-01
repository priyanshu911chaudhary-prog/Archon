import {
  TERMINAL_REPOSITORY_STATUSES,
  getJobParamsSchema,
  normalizeCanonicalUuid,
} from '@archon/shared/browser';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { ReactElement } from 'react';

export interface JobProgressPageProps {
  readonly params: Promise<{
    readonly jobId: string;
  }>;
}

export default async function JobProgressPage({
  params,
}: JobProgressPageProps): Promise<ReactElement> {
  const { jobId } = await params;
  const parsedParams = getJobParamsSchema.safeParse({ jobId });

  if (!parsedParams.success) {
    notFound();
  }

  const canonicalJobId = normalizeCanonicalUuid(parsedParams.data.jobId);
  if (canonicalJobId === null) {
    notFound();
  }

  return (
    <div className="space-y-6">
      <section
        aria-labelledby="job-route-heading"
        className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs"
      >
        <h1 id="job-route-heading" className="text-2xl font-semibold tracking-tight text-slate-900">
          Ingestion Job Progress
        </h1>
        <p className="mt-3 text-sm leading-6 text-slate-700">
          This route reserves the job progress workspace for Phase 8.2. No backend request has been
          issued for this identifier, and no job existence or execution status is asserted here.
        </p>

        <dl className="mt-5 grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
            <dt className="text-xs font-semibold tracking-wide text-slate-700 uppercase">
              Validated Job Identifier
            </dt>
            <dd className="mt-2 font-mono text-xs break-all text-slate-900">{canonicalJobId}</dd>
          </div>
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
            <dt className="text-xs font-semibold tracking-wide text-slate-700 uppercase">
              Planned Terminal Polling States
            </dt>
            <dd className="mt-2 flex flex-wrap gap-2">
              {TERMINAL_REPOSITORY_STATUSES.map((status) => (
                <span
                  key={status}
                  className="rounded-md border border-slate-300 bg-white px-2 py-0.5 font-mono text-xs text-slate-900"
                >
                  {status}
                </span>
              ))}
            </dd>
          </div>
        </dl>

        <div className="mt-6">
          <Link
            href="/"
            className="inline-block rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
          >
            Return to Home
          </Link>
        </div>
      </section>
    </div>
  );
}
