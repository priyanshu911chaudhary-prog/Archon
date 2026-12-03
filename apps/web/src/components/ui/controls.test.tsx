import { fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

describe('Phase 11 shared controls', () => {
  it('preserves native button activation, submit type and disabled semantics', () => {
    const onClick = vi.fn();
    render(
      <>
        <Button onClick={onClick}>Activate</Button>
        <Button type="submit" disabled>
          Submit
        </Button>
      </>,
    );
    const activate = screen.getByRole('button', { name: 'Activate' });
    expect(activate).toHaveAttribute('type', 'button');
    fireEvent.click(activate);
    expect(onClick).toHaveBeenCalledTimes(1);
    const submit = screen.getByRole('button', { name: 'Submit' });
    expect(submit).toHaveAttribute('type', 'submit');
    expect(submit).toBeDisabled();
  });

  it('forwards the native input ref and preserves accessible validation attributes', () => {
    const ref = createRef<HTMLInputElement>();
    render(
      <>
        <label htmlFor="control-url">Repository URL</label>
        <Input ref={ref} id="control-url" aria-invalid="true" aria-describedby="control-help" />
        <p id="control-help">Enter a public repository.</p>
      </>,
    );
    const input = screen.getByRole('textbox', { name: 'Repository URL' });
    expect(ref.current).toBe(input);
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAccessibleDescription('Enter a public repository.');
    ref.current?.focus();
    expect(input).toHaveFocus();
  });
});
