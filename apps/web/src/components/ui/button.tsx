import { cva, type VariantProps } from 'class-variance-authority';
import type { ComponentProps, ReactElement } from 'react';
import { cn } from '@/lib/ui/cn';

export const buttonVariants = cva(
  'inline-flex min-h-10 items-center justify-center gap-2 rounded-md px-4 py-2 text-sm font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--archon-primary)] disabled:cursor-not-allowed disabled:opacity-60 motion-reduce:transition-none',
  {
    variants: {
      variant: {
        primary:
          'bg-[var(--archon-action)] text-[color:var(--archon-on-action)] hover:bg-[var(--archon-action-hover)]',
        secondary:
          'border border-[var(--archon-interactive-border)] bg-[var(--archon-surface)] text-[color:var(--archon-foreground)] hover:bg-[var(--archon-soft)]',
      },
    },
    defaultVariants: { variant: 'primary' },
  },
);

type ButtonProps = ComponentProps<'button'> & VariantProps<typeof buttonVariants>;

export function Button({
  className,
  variant,
  type = 'button',
  ...props
}: ButtonProps): ReactElement {
  return <button {...props} type={type} className={cn(buttonVariants({ variant }), className)} />;
}
