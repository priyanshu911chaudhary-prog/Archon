import Link from 'next/link';
import type { ReactElement } from 'react';

export default function NotFound(): ReactElement {
  return (
    <section
      aria-labelledby="not-found-heading"
      className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs"
    >
      <h1 id="not-found-heading" className="text-2xl font-semibold tracking-tight text-slate-900">
        Page Not Found
      </h1>
      <p className="mt-3 text-sm leading-6 text-slate-700">
        The requested page or resource identifier is not valid or could not be found.
      </p>
      <div className="mt-6">
        <Link
          href="/"
          className="inline-block rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
        >
          Return to Home
        </Link>
      </div>
    </section>
  );
}
