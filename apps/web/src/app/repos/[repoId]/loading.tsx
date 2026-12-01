import type { ReactElement } from 'react';

export default function RepoWorkspaceLoading(): ReactElement {
  return (
    <section
      role="status"
      aria-live="polite"
      aria-label="Loading repository architecture workspace"
      className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs"
    >
      <p className="text-sm font-medium text-slate-700">
        Loading repository architecture workspace...
      </p>
      <div aria-hidden="true" className="mt-4 space-y-3">
        <div className="h-6 w-2/5 rounded bg-slate-200" />
        <div className="h-4 w-4/5 rounded bg-slate-100" />
        <div className="h-24 w-full rounded-lg bg-slate-100" />
      </div>
    </section>
  );
}
