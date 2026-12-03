import Link from 'next/link';
import type { ReactElement } from 'react';
import { Search } from 'lucide-react';
import { buttonVariants } from '@/components/ui/button';

export default function NotFound(): ReactElement {
  return (
    <section
      aria-labelledby="not-found-heading"
      className="archon-surface mx-auto max-w-2xl p-6 sm:p-9"
    >
      <span
        aria-hidden="true"
        className="mb-4 grid size-12 place-items-center rounded-xl bg-slate-100 text-slate-700"
      >
        <Search className="size-6" />
      </span>
      <h1 id="not-found-heading" className="text-2xl font-semibold tracking-tight text-slate-900">
        Page Not Found
      </h1>
      <p className="mt-3 text-sm leading-6 text-slate-700">
        The requested page or resource identifier is not valid or could not be found.
      </p>
      <div className="mt-6">
        <Link href="/" className={buttonVariants()}>
          Return to Home
        </Link>
      </div>
    </section>
  );
}
