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
    <div className="archon-workspace space-y-2">
      <section
        aria-labelledby="repo-route-heading"
        className="archon-route-header archon-surface flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2"
      >
        <h1 id="repo-route-heading" className="text-lg font-semibold tracking-tight text-slate-900">
          Repository Architecture Map
        </h1>
        <p className="order-3 w-full text-xs leading-4 text-slate-700">
          Explore an analyzed snapshot; graph availability is checked.
        </p>
        <p className="order-4 w-full font-mono text-[11px] break-all text-slate-600">
          {canonicalRepoId}
        </p>
        <div>
          <Link
            href="/"
            className="inline-block rounded-md border border-slate-300 bg-white px-2 py-1 text-xs font-medium text-slate-800 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
          >
            Return to Home
          </Link>
        </div>
      </section>
      <RepositoryWorkspace key={canonicalRepoId} repoId={canonicalRepoId} />
    </div>
  );
}
