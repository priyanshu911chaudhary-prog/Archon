import type { ReactElement } from 'react';

export default function RepoWorkspaceLoading(): ReactElement {
  return (
    <section
      role="status"
      aria-live="polite"
      aria-label="Loading repository architecture workspace"
      className="archon-surface p-5 sm:p-6"
    >
      <p className="text-sm font-medium text-slate-700">
        Loading repository architecture workspace...
      </p>
      <div aria-hidden="true" className="mt-5 space-y-3">
        <div className="h-6 w-2/5 rounded bg-slate-200" />
        <div className="h-4 w-4/5 rounded bg-slate-100" />
        <div className="grid gap-3 lg:grid-cols-[1fr_15rem]">
          <div className="h-72 rounded-xl bg-slate-100" />
          <div className="hidden rounded-xl bg-slate-100 lg:block" />
        </div>
      </div>
    </section>
  );
}
