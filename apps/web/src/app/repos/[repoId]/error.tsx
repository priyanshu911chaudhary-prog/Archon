'use client';

import Link from 'next/link';
import type { ReactElement } from 'react';

export interface RepoRouteErrorProps {
  readonly error: Error & { readonly digest?: string };
  readonly reset: () => void;
}

export default function RepoError({ error: _error, reset }: RepoRouteErrorProps): ReactElement {
  return (
    <section
      aria-labelledby="repo-error-heading"
      className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs"
    >
      <h1 id="repo-error-heading" className="text-2xl font-semibold tracking-tight text-slate-900">
        Unable to Display Repository Workspace
      </h1>
      <p className="mt-3 text-sm leading-6 text-slate-700">
        An unexpected error occurred while displaying the repository architecture workspace. You can
        retry rendering this view or return to the home page.
      </p>
      <div className="mt-6 flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={reset}
          className="rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
        >
          Try again
        </button>
        <Link
          href="/"
          className="rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
        >
          Return to Home
        </Link>
      </div>
    </section>
  );
}
