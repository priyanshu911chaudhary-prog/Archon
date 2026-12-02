import { getJobParamsSchema, normalizeCanonicalUuid } from '@archon/shared/browser';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { ReactElement } from 'react';
import { JobProgress } from '@/components/repositories/job-progress';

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
          Status is checked in the browser using the validated job identifier.
        </p>
        <dl className="mt-5">
          <dt className="text-sm font-medium">Validated Job Identifier</dt>
          <dd className="mt-2 break-all font-mono text-xs">{canonicalJobId}</dd>
        </dl>
        <JobProgress key={canonicalJobId} jobId={canonicalJobId} />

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
