import {
  ARCHON_APP_NAME,
  ARCHON_VERSION,
  DEFAULT_HUB_THRESHOLD,
  EDGE_TYPES,
  GRAPH_ZOOM_LEVELS,
  NODE_TYPES,
  REPOSITORY_STATUSES,
  isTerminalRepositoryStatus,
  sortEdgeTypesCanonical,
} from '@archon/shared/browser';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { metadata } from '@/app/layout';
import HomePage from '@/app/page';

describe('apps/web foundation page', () => {
  it('renders the Archon identity, version metadata, and architecture intelligence description', () => {
    render(<HomePage />);

    expect(screen.getByRole('heading', { level: 1, name: ARCHON_APP_NAME })).toBeInTheDocument();
    expect(screen.getByText(`v${ARCHON_VERSION}`)).toBeInTheDocument();
    expect(
      screen.getByText(/builds static dependency graphs from public GitHub TypeScript/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Deterministic structural truth remains strictly independent/i),
    ).toBeInTheDocument();
  });

  it('exposes expected Next.js root layout metadata derived from @archon/shared/browser', () => {
    expect(ARCHON_APP_NAME).toBe('Archon');
    expect(ARCHON_VERSION).toBe('0.1.0');
    expect(metadata.title).toBe(`${ARCHON_APP_NAME} — Software Architecture Intelligence`);
    expect(metadata.description).toContain(`${ARCHON_APP_NAME} v${ARCHON_VERSION}`);
    expect(metadata.description).toContain('TypeScript and JavaScript dependency graphs');
  });

  it('provides semantic landmarks, ordered headings, and a keyboard-accessible skip link', () => {
    render(<HomePage />);

    expect(screen.getByRole('banner')).toBeInTheDocument();
    const main = screen.getByRole('main');
    expect(main).toHaveAttribute('id', 'main-content');
    expect(screen.getByRole('contentinfo')).toBeInTheDocument();

    const skipLink = screen.getByRole('link', { name: 'Skip to main content' });
    expect(skipLink).toHaveAttribute('href', '#main-content');
    skipLink.focus();
    expect(skipLink).toHaveFocus();
    expect(main).toHaveAttribute('tabindex', '-1');
    main.focus();
    expect(main).toHaveFocus();

    const headings = screen.getAllByRole('heading');
    expect(headings.map((h) => h.tagName)).toEqual(['H1', 'H2', 'H2']);
  });

  it('renders verified browser-safe shared contract values without contacting the backend', () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Network requests are forbidden in the foundation test.'));
    try {
      render(<HomePage />);

      const contractsRegion = screen.getByRole('region', {
        name: /Authoritative Graph & Lifecycle Contracts/i,
      });

      const groups = within(contractsRegion);
      const values = (id: string): (string | null)[] =>
        Array.from(groups.getByTestId(id).querySelectorAll('span'), (item) => item.textContent);

      expect(values('zoom-levels')).toEqual([...GRAPH_ZOOM_LEVELS]);
      expect(values('node-types')).toEqual([...NODE_TYPES]);
      expect(values('edge-types')).toEqual(sortEdgeTypesCanonical(EDGE_TYPES));
      expect(
        groups.getByText(`> ${DEFAULT_HUB_THRESHOLD} distinct dependents`),
      ).toBeInTheDocument();
      expect(values('terminal-statuses')).toEqual(
        REPOSITORY_STATUSES.filter(isTerminalRepositoryStatus),
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('avoids fake interactive submission forms, graph canvases, or unsupported functionality claims', () => {
    const { container } = render(<HomePage />);

    expect(container.querySelector('canvas')).toBeNull();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByRole('form')).not.toBeInTheDocument();
    expect(
      screen.getByText(/planned for subsequent Phase 8 and Phase 9 batches/i),
    ).toBeInTheDocument();
  });
});
