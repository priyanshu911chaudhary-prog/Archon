import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { GraphGuide } from '@/components/ui/graph-guide';

describe('Phase 11 graph guide', () => {
  it('opens and closes help through accessible dialog controls', () => {
    render(<GraphGuide />);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Graph help' }));
    expect(screen.getByRole('dialog', { name: 'Explore the architecture' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Close graph help' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
