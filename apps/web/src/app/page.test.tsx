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
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RootError from '@/app/error';
import JobError from '@/app/jobs/[jobId]/error';
import JobProgressPage from '@/app/jobs/[jobId]/page';
import { metadata } from '@/app/layout';
import NotFound from '@/app/not-found';
import HomePage from '@/app/page';
import RepoError from '@/app/repos/[repoId]/error';
import RepoWorkspaceLoading from '@/app/repos/[repoId]/loading';
import RepoWorkspacePage from '@/app/repos/[repoId]/page';
import { AppShell } from '@/components/layout/app-shell';
import { ApiSessionProvider } from '@/providers/api-session-provider';
import { QueryProvider } from '@/providers/query-provider';

const { notFoundMock } = vi.hoisted(() => ({
  notFoundMock: vi.fn((): never => {
    throw new Error('NEXT_NOT_FOUND');
  }),
}));

vi.mock('next/navigation', () => ({
  notFound: notFoundMock,
  useRouter: () => ({ push: vi.fn() }),
}));

function renderHomeWithShell() {
  return render(
    <QueryProvider>
      <ApiSessionProvider>
        <AppShell>
          <HomePage />
        </AppShell>
      </ApiSessionProvider>
    </QueryProvider>,
  );
}

describe('apps/web foundation page', () => {
  it('renders the Archon identity, version metadata, and architecture intelligence description', () => {
    renderHomeWithShell();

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
    renderHomeWithShell();

    expect(screen.getAllByRole('banner')).toHaveLength(1);
    const mains = screen.getAllByRole('main');
    expect(mains).toHaveLength(1);
    const main = mains[0];
    expect(main).toHaveAttribute('id', 'main-content');
    expect(screen.getAllByRole('contentinfo')).toHaveLength(1);

    const skipLink = screen.getByRole('link', { name: 'Skip to main content' });
    expect(skipLink).toHaveAttribute('href', '#main-content');
    skipLink.focus();
    expect(skipLink).toHaveFocus();
    expect(main).toHaveAttribute('tabindex', '-1');
    main?.focus();
    expect(main).toHaveFocus();

    const headings = screen.getAllByRole('heading');
    expect(headings.map((h) => h.tagName)).toEqual(['H1', 'H2', 'H2', 'H2', 'H2', 'H2']);
  });

  it('renders verified browser-safe shared contract values without contacting the backend', () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Network requests are forbidden in the foundation test.'));
    try {
      renderHomeWithShell();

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

  it('explains the workflow and eligibility without adding a second submission or live graph', () => {
    const { container } = renderHomeWithShell();
    const workflow = screen.getByRole('region', { name: 'How Archon works' });
    expect(within(workflow).getAllByRole('listitem')).toHaveLength(4);
    expect(
      screen.getByRole('region', { name: 'Explore the architecture, not just the files' }),
    ).toBeInTheDocument();
    expect(screen.getByText(/Illustration only, not analyzed repository data/)).toBeInTheDocument();
    expect(screen.getByText(/Supported source extensions/)).toHaveTextContent(
      '.ts, .tsx, .js, .jsx, .mjs, .cjs',
    );
    expect(screen.getAllByRole('form', { name: 'Analyze a repository' })).toHaveLength(1);
    expect(container.querySelector('canvas')).toBeNull();
  });

  it('avoids fake interactive submission forms, graph canvases, or unsupported functionality claims', () => {
    const { container } = renderHomeWithShell();

    expect(container.querySelector('canvas')).toBeNull();
    expect(screen.getByRole('textbox', { name: 'GitHub repository URL' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Analyze repository' })).toBeEnabled();
    expect(screen.getByRole('form', { name: 'Analyze a repository' })).toBeInTheDocument();
    expect(
      screen.getByText(
        /Track ingestion progress, explore dependency graphs, and investigate change impact/i,
      ),
    ).toBeInTheDocument();
  });
});

describe('apps/web App Router placeholder routes and boundaries', () => {
  afterEach(() => {
    notFoundMock.mockClear();
  });

  it('renders truthful job placeholder route for a valid jobId without asserting job existence or making network requests', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Network requests are forbidden in route placeholder tests.'));
    try {
      const element = await JobProgressPage({
        params: Promise.resolve({ jobId: '11111111-1111-4111-8111-1111111111AA' }),
      });
      const view = render(
        <ApiSessionProvider>
          <AppShell>{element}</AppShell>
        </ApiSessionProvider>,
      );

      expect(
        screen.getByRole('heading', { level: 1, name: 'Ingestion Job Progress' }),
      ).toBeInTheDocument();
      expect(screen.getByText('11111111-1111-4111-8111-1111111111aa')).toBeInTheDocument();
      expect(screen.getByText(/No job status has been confirmed yet/i)).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Return to Home' })).toHaveAttribute('href', '/');
      expect(within(screen.getByRole('main')).queryByRole('button')).not.toBeInTheDocument();
      expect(
        within(screen.getByRole('banner')).getByRole('button', { name: 'Dark appearance' }),
      ).toHaveAttribute('aria-pressed', 'true');
      expect(fetchSpy).not.toHaveBeenCalled();
      view.unmount();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('invokes notFound for malformed jobId route params', async () => {
    await expect(
      JobProgressPage({ params: Promise.resolve({ jobId: 'not-a-uuid' }) }),
    ).rejects.toThrow('NEXT_NOT_FOUND');
    expect(notFoundMock).toHaveBeenCalledTimes(1);
  });

  it('renders repository route with canonical repoId and no unconfirmed availability claim', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => new Promise<Response>(() => undefined));
    try {
      const element = await RepoWorkspacePage({
        params: Promise.resolve({ repoId: '22222222-2222-4222-8222-2222222222BB' }),
      });
      const view = render(
        <QueryProvider>
          <ApiSessionProvider>
            <AppShell>{element}</AppShell>
          </ApiSessionProvider>
        </QueryProvider>,
      );

      expect(
        screen.getByRole('heading', { level: 1, name: 'Repository Architecture Map' }),
      ).toBeInTheDocument();
      expect(screen.getByText('22222222-2222-4222-8222-2222222222bb')).toBeInTheDocument();
      expect(screen.getByText(/Checking current graph availability/i)).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Return to Home' })).toHaveAttribute('href', '/');
      expect(screen.getByRole('button', { name: 'Refresh graph' })).toBeDisabled();
      view.unmount();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('invokes notFound for malformed repoId route params', async () => {
    await expect(
      RepoWorkspacePage({ params: Promise.resolve({ repoId: 'not-a-uuid' }) }),
    ).rejects.toThrow('NEXT_NOT_FOUND');
    expect(notFoundMock).toHaveBeenCalledTimes(1);
  });

  it('renders accessible repository loading state without artificial delay', () => {
    render(
      <AppShell>
        <RepoWorkspaceLoading />
      </AppShell>,
    );

    const status = screen.getByRole('status', {
      name: 'Loading repository architecture workspace',
    });
    expect(status).toBeInTheDocument();
    expect(screen.getByText(/Loading repository architecture workspace/i)).toBeInTheDocument();
  });

  it('renders safe generic not-found view with a home link', () => {
    render(
      <AppShell>
        <NotFound />
      </AppShell>,
    );

    expect(screen.getByRole('heading', { level: 1, name: 'Page Not Found' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Return to Home' })).toHaveAttribute('href', '/');
  });

  it('renders safe generic root, job, and repository error boundaries that invoke reset without leaking error details', () => {
    const sensitiveMessage = 'SECRET_INTERNAL_DATABASE_STACK_TRACE_LEAK';
    const sensitiveDigest = 'DIGEST_SECRET_999';
    const syntheticError: Error & { digest?: string } = Object.assign(new Error(sensitiveMessage), {
      digest: sensitiveDigest,
    });

    const boundaries = [
      { Component: RootError, heading: 'Something went wrong' },
      { Component: JobError, heading: 'Unable to Display Job View' },
      { Component: RepoError, heading: 'Unable to Display Repository Workspace' },
    ] as const;

    for (const { Component, heading } of boundaries) {
      const resetSpy = vi.fn();
      const { container, unmount } = render(
        <AppShell>
          <Component error={syntheticError} reset={resetSpy} />
        </AppShell>,
      );

      expect(screen.getByRole('heading', { level: 1, name: heading })).toBeInTheDocument();
      expect(container.textContent).not.toContain(sensitiveMessage);
      expect(container.textContent).not.toContain(sensitiveDigest);
      expect(screen.getByRole('link', { name: 'Return to Home' })).toHaveAttribute('href', '/');

      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      expect(resetSpy).toHaveBeenCalledTimes(1);
      unmount();
    }
  });
});
