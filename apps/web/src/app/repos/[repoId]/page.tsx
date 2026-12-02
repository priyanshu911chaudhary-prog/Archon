import { normalizeCanonicalUuid } from '@archon/shared/browser';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { ReactElement } from 'react';
import { RepositoryWorkspace } from '@/components/repositories/repository-workspace';

export interface RepoWorkspacePageProps {
  readonly params: Promise<{
    readonly repoId: string;
  }>;
}

export default async function RepoWorkspacePage({
  params,
}: RepoWorkspacePageProps): Promise<ReactElement> {
  const { repoId } = await params;
  const canonicalRepoId = normalizeCanonicalUuid(repoId);

  if (canonicalRepoId === null) {
    notFound();
  }

  return (
    <div className="space-y-6">
      <section
        aria-labelledby="repo-route-heading"
        className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs"
      >
        <h1
          id="repo-route-heading"
          className="text-2xl font-semibold tracking-tight text-slate-900"
        >
          Repository Architecture Map
        </h1>
        <p className="mt-3 text-sm leading-6 text-slate-700">
          Explore the analyzed repository snapshot. Availability is checked against the graph API.
        </p>
        <p className="mt-3 font-mono text-xs break-all">{canonicalRepoId}</p>
        <div className="mt-6">
          <Link
            href="/"
            className="inline-block rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
          >
            Return to Home
          </Link>
        </div>
      </section>
      <RepositoryWorkspace key={canonicalRepoId} repoId={canonicalRepoId} />
    </div>
  );
}
