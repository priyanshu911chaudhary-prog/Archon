'use client';

import Link from 'next/link';
import type { ReactElement } from 'react';
import { CircleAlert } from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';

export interface RouteErrorProps {
  readonly error: Error & { readonly digest?: string };
  readonly reset: () => void;
}

/**
 * Root route-segment error boundary (not `global-error.tsx`).
 * Catches unexpected errors within child route segments, not failures thrown inside `RootLayout`.
 */
export default function RootError({ error: _error, reset }: RouteErrorProps): ReactElement {
  return (
    <section
      aria-labelledby="root-error-heading"
      className="archon-surface mx-auto max-w-2xl p-6 sm:p-9"
    >
      <span
        aria-hidden="true"
        className="mb-4 grid size-12 place-items-center rounded-xl bg-slate-100 text-slate-700"
      >
        <CircleAlert className="size-6" />
      </span>
      <h1 id="root-error-heading" className="text-2xl font-semibold tracking-tight text-slate-900">
        Something went wrong
      </h1>
      <p className="mt-3 text-sm leading-6 text-slate-700">
        An unexpected error occurred while rendering this page. You can try rendering the view again
        or return to the home page.
      </p>
      <div className="mt-6 flex flex-wrap items-center gap-3">
        <Button type="button" onClick={reset}>
          Try again
        </Button>
        <Link href="/" className={buttonVariants({ variant: 'secondary' })}>
          Return to Home
        </Link>
      </div>
    </section>
  );
}
