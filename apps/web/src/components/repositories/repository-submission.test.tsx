import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JobProgress } from '@/components/repositories/job-progress';
import { RepositorySubmission } from '@/components/repositories/repository-submission';
import { createApiClient } from '@/lib/api/client';
import { ApiSessionProvider, createApiSession } from '@/providers/api-session-provider';

const { push } = vi.hoisted(() => ({ push: vi.fn<(path: string) => void>() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));

const URL = 'https://github.com/pmndrs/zustand';
const JOB = '11111111-1111-4111-8111-1111111111aa';
const REPO = '22222222-2222-4222-8222-2222222222bb';

function jsonResponse(body: unknown, status = 202, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}
function queuedResponse(): Response {
  return jsonResponse({ repoId: REPO, jobId: JOB, status: 'queued', reused: false });
}
function renderForm() {
  return render(
    <ApiSessionProvider>
      <RepositorySubmission />
    </ApiSessionProvider>,
  );
}
function fill(value = URL): void {
  fireEvent.change(screen.getByRole('textbox', { name: 'GitHub repository URL' }), {
    target: { value },
  });
}
function submit(): void {
  fireEvent.submit(screen.getByRole('form', { name: 'Analyze a repository' }));
}
function button(): HTMLElement {
  return screen.getByRole('button', { name: 'Analyze repository' });
}

describe('apps/web repository submission', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    push.mockReset();
  });

  it('mounts without requests and rejects an invalid repository URL accessibly before dispatch', () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected request'));
    renderForm();
    expect(fetchMock).not.toHaveBeenCalled();
    fill('https://evil.example/private-secret');
    submit();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Enter a valid public GitHub repository URL',
    );
    expect(screen.getByRole('alert')).not.toHaveTextContent('private-secret');
    expect(screen.getByRole('textbox')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('textbox')).toHaveFocus();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    fill();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveAttribute('aria-invalid', 'false');
  });

  it('submits one canonical URL despite rapid repeated submit events and navigates to the queued job', async () => {
    const deferred = Promise.withResolvers<Response>();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockReturnValue(deferred.promise);
    renderForm();
    fill('  https://GitHub.com/PMNDRS/Zustand.git/  ');
    submit();
    submit();
    expect(button()).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Submitting repository');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:4000/api/v1/repos',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ githubUrl: URL }) }),
    );
    await act(async () => {
      deferred.resolve(queuedResponse());
      await deferred.promise;
    });
    await waitFor(() => {
      expect(push).toHaveBeenCalledExactlyOnceWith(`/jobs/${JOB}`);
    });
    expect(screen.getByRole('link', { name: 'Continue to result' })).toHaveAttribute(
      'href',
      `/jobs/${JOB}`,
    );
    submit();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('routes both ready response variants to the repository workspace regardless of HTTP status', async () => {
    for (const [status, reused] of [
      [200, true],
      [202, false],
    ] as const) {
      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(
          jsonResponse({ repoId: REPO, jobId: JOB, status: 'ready', reused }, status),
        );
      const view = renderForm();
      fill();
      submit();
      await waitFor(() => {
        expect(push).toHaveBeenCalledExactlyOnceWith(`/repos/${REPO}`);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      view.unmount();
      fetchMock.mockRestore();
      push.mockClear();
    }
  });

  it('routes a reused in-flight response to the existing job instead of creating another request', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        jsonResponse({ repoId: REPO, jobId: JOB, status: 'parsing', reused: true }),
      );
    renderForm();
    fill();
    submit();
    await waitFor(() => {
      expect(push).toHaveBeenCalledExactlyOnceWith(`/jobs/${JOB}`);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('renders sanitized backend rejection copy and permits an explicit new submission', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse(
          { error: { code: 'REPO_NOT_FOUND_OR_PRIVATE', message: 'SECRET_RAW_SERVER_ERROR' } },
          404,
        ),
      )
      .mockResolvedValueOnce(queuedResponse());
    renderForm();
    fill();
    submit();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /Repository not found or is private/i,
    );
    expect(screen.getByRole('alert')).not.toHaveTextContent('SECRET_RAW_SERVER_ERROR');
    expect(button()).toBeEnabled();
    expect(push).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    submit();
    await waitFor(() => {
      expect(push).toHaveBeenCalledExactlyOnceWith(`/jobs/${JOB}`);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('explains uncertain POST outcomes without automatic retries or fabricated navigation', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('SECRET_NETWORK_ERROR'));
    renderForm();
    fill();
    submit();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The server may have accepted the request',
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Nothing will retry automatically');
    expect(screen.getByRole('alert')).not.toHaveTextContent('SECRET_NETWORK_ERROR');
    expect(button()).toBeEnabled();
    expect(push).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retains ingestion cooldown across form remounts and does not dispatch during cooldown', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        jsonResponse(
          { error: { code: 'RATE_LIMITED', message: 'RAW', details: { retryAfterSec: 120 } } },
          429,
          { 'retry-after': '120' },
        ),
      );
    const view = renderForm();
    fill();
    submit();
    expect(await screen.findByText(/Server cooldown: \d+ seconds remaining/)).toBeInTheDocument();
    expect(button()).toBeDisabled();
    view.rerender(
      <ApiSessionProvider>
        <div>Another route</div>
      </ApiSessionProvider>,
    );
    view.rerender(
      <ApiSessionProvider>
        <RepositorySubmission />
      </ApiSessionProvider>,
    );
    expect(button()).toBeDisabled();
    fill();
    submit();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
  });

  it('refreshes a short cooldown to re-enable the form without dispatching another request', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ error: { code: 'RATE_LIMITED', message: 'RAW' } }, 429, {
        'retry-after': '1',
      }),
    );
    renderForm();
    fill();
    submit();
    expect(await screen.findByText(/Server cooldown: \d+ seconds remaining/)).toBeInTheDocument();
    expect(button()).toBeDisabled();
    await waitFor(
      () => {
        expect(button()).toBeEnabled();
      },
      { timeout: 3500 },
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
  });

  it('shows extended cooldown without implying a shortened 24-hour wait', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ error: { code: 'GITHUB_RATE_LIMITED', message: 'RAW' } }, 503, {
        'retry-after': '172800',
      }),
    );
    renderForm();
    fill();
    submit();
    expect(
      await screen.findByText(/Submission stays disabled until the full wait expires/),
    ).toBeInTheDocument();
    expect(button()).toBeDisabled();
    expect(push).not.toHaveBeenCalled();
    expect(screen.queryByText(/86400 seconds remaining/)).not.toBeInTheDocument();
  });

  it('aborts on unmount, releases the shared gate and ignores a late successful response', async () => {
    const deferred = Promise.withResolvers<Response>();
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockReturnValueOnce(deferred.promise)
      .mockResolvedValueOnce(queuedResponse());
    const view = renderForm();
    fill();
    submit();
    const signal = fetchMock.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    await act(async () => {
      view.rerender(
        <ApiSessionProvider>
          <div>Another route</div>
        </ApiSessionProvider>,
      );
      await Promise.resolve();
    });
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      deferred.resolve(queuedResponse());
      await deferred.promise;
    });
    expect(push).not.toHaveBeenCalled();
    view.rerender(
      <ApiSessionProvider>
        <RepositorySubmission />
      </ApiSessionProvider>,
    );
    await waitFor(() => {
      expect(button()).toBeEnabled();
    });
    fill();
    submit();
    await waitFor(() => {
      expect(push).toHaveBeenCalledExactlyOnceWith(`/jobs/${JOB}`);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('retains the confirmed destination link when router navigation throws without allowing resubmission', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(queuedResponse());
    push.mockImplementation(() => {
      throw new Error('SECRET_ROUTER_FAILURE');
    });
    renderForm();
    fill();
    submit();
    expect(await screen.findByRole('link', { name: 'Continue to result' })).toHaveAttribute(
      'href',
      `/jobs/${JOB}`,
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(button()).toBeDisabled();
    submit();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('isolates independent application sessions and makes gate release idempotent', () => {
    const client = () => createApiClient({ apiBaseUrl: 'http://localhost:4000' });
    const a = createApiSession(client());
    const b = createApiSession(client());
    const changed = vi.fn();
    const unsubscribe = a.subscribe(changed);
    const release = a.acquire();
    expect(release).not.toBeNull();
    expect(a.acquire()).toBeNull();
    expect(a.getSnapshot().pending).toBe(true);
    expect(b.getSnapshot().pending).toBe(false);
    release?.();
    release?.();
    expect(a.getSnapshot().pending).toBe(false);
    expect(changed).toHaveBeenCalledTimes(2);
    unsubscribe();
    a.acquire()?.();
    expect(changed).toHaveBeenCalledTimes(2);
  });
  it('pins the submitted repository identity across navigation before the first job read', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(queuedResponse())
      .mockResolvedValueOnce(
        jsonResponse(
          {
            jobId: JOB,
            repoId: '33333333-3333-4333-8333-333333333333',
            status: 'ready',
            progressPct: 100,
            stats: { fileCount: 8, skippedFilesCount: 0, emptyJsTs: false },
          },
          200,
        ),
      );
    const view = renderForm();
    fill();
    submit();
    await waitFor(() => {
      expect(push).toHaveBeenCalledExactlyOnceWith(`/jobs/${JOB}`);
    });
    view.rerender(
      <ApiSessionProvider>
        <JobProgress jobId={JOB} />
      </ApiSessionProvider>,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'invalid or inconsistent job response',
    );
    expect(
      screen.queryByRole('link', { name: 'Open repository workspace' }),
    ).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
