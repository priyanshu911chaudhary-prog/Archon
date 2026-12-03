import type { ComponentProps, ReactElement } from 'react';
import { cn } from '@/lib/ui/cn';

export function Input({ className, ...props }: ComponentProps<'input'>): ReactElement {
  return (
    <input
      {...props}
      className={cn(
        'min-h-11 min-w-0 rounded-lg border border-slate-400 bg-white px-3 py-2 text-base text-slate-900 placeholder:text-slate-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:bg-slate-100 aria-invalid:border-red-700 sm:text-sm',
        className,
      )}
    />
  );
}
