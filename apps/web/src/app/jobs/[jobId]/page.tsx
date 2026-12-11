import { getJobParamsSchema, normalizeCanonicalUuid } from '@archon/shared/browser';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { ReactElement } from 'react';
import { JobProgress } from '@/components/repositories/job-progress';
import { buttonVariants } from '@/components/ui/button';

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
    <div className="mx-auto max-w-4xl space-y-3 pt-3 sm:pt-6">
      <section aria-labelledby="job-route-heading" className="min-w-0">
        <p className="mb-2 text-xs font-semibold tracking-widest text-[color:var(--archon-primary)] uppercase">
          Repository preparation
        </p>
        <h1
          id="job-route-heading"
          className="text-2xl font-semibold tracking-tight text-slate-900 sm:text-4xl"
        >
          Ingestion Job Progress
        </h1>
        <p className="mt-2 text-sm leading-5 text-slate-700">
          Status is checked in the browser using the validated job identifier.
        </p>
        <JobProgress key={canonicalJobId} jobId={canonicalJobId} />
        <dl className="mt-3 border-t border-slate-200 pt-3 text-slate-600">
          <dt className="text-xs font-medium">Validated Job Identifier</dt>
          <dd className="mt-1 break-all font-mono text-xs">{canonicalJobId}</dd>
        </dl>

        <div className="mt-6">
          <Link href="/" className={buttonVariants({ variant: 'secondary' })}>
            Return to Home
          </Link>
        </div>
      </section>
    </div>
  );
}
