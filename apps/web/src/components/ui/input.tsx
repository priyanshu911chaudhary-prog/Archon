import type { ComponentProps, ReactElement } from 'react';
import { cn } from '@/lib/ui/cn';

export function Input({ className, ...props }: ComponentProps<'input'>): ReactElement {
  return (
    <input
      {...props}
      className={cn(
        'min-h-11 min-w-0 rounded-md border border-[var(--archon-interactive-border)] bg-[var(--archon-surface)] px-3 py-2 text-base text-[color:var(--archon-foreground)] placeholder:text-[color:var(--archon-muted)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--archon-primary)] disabled:bg-[var(--archon-soft)] aria-invalid:border-[var(--archon-danger)] sm:text-sm',
        className,
      )}
    />
  );
}
