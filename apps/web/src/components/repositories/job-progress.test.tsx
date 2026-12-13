import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JobProgress } from '@/components/repositories/job-progress';
import { ApiSessionProvider } from '@/providers/api-session-provider';

const JOB = '11111111-1111-4111-8111-1111111111aa';
const REPO = '22222222-2222-4222-8222-2222222222bb';
function response(status: string, progressPct: number, repoId = REPO, emptyJsTs = false): Response {
  return new Response(
    JSON.stringify({
      jobId: JOB,
      repoId,
      status,
      progressPct,
      stats: { fileCount: 8, skippedFilesCount: 2, emptyJsTs },
      ...(status === 'failed'
        ? { error: { code: 'INGESTION_FAILED', message: 'SECRET_BACKEND_FAILURE' } }
        : {}),
    }),
    { headers: { 'content-type': 'application/json' } },
  );
}
function renderJob() {
  return render(
    <ApiSessionProvider>
      <JobProgress jobId={JOB} />
    </ApiSessionProvider>,
  );
}

describe('apps/web live job progress', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('shows no invented job status while the initial read is pending and aborts on unmount', async () => {
    const pending = Promise.withResolvers<Response>();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockReturnValue(pending.promise);
    const view = renderJob();
    expect(screen.getByText('No job status has been confirmed yet.')).toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    const signal = fetchMock.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    view.unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      pending.resolve(response('ready', 100));
      await pending.promise;
    });
  });
  it('renders authoritative progress and statistics without fabricating completion', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response('parsing', 37));
    renderJob();
    expect(
      await screen.findByText('Last reported status: Parsing source files'),
    ).toBeInTheDocument();
    expect(screen.getByRole('progressbar')).toHaveAttribute('value', '37');
    const currentStages = screen
      .getByRole('list', { name: 'Analysis stages' })
      .querySelectorAll('[aria-current="step"]');
    expect(currentStages).toHaveLength(1);
    expect(currentStages[0]).toHaveTextContent('Parsing source files');
    expect(screen.getByText(REPO)).toBeInTheDocument();
    expect(screen.getByText('8')).toBeInTheDocument();
    expect(screen.getByText('2')).toBeInTheDocument();
    expect(
      screen.queryByRole('link', { name: 'Open repository workspace' }),
    ).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      `http://localhost:4000/api/v1/jobs/${JOB}`,
      expect.objectContaining({ method: 'GET' }),
    );
  });
  it('distinguishes a pending browser check from unconfirmed server progress', async () => {
    const pending = Promise.withResolvers<Response>();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockReturnValue(pending.promise);
    renderJob();
    await waitFor(() => {
      expect(screen.getByTestId('browser-monitor-phase')).toHaveTextContent('Checking status');
    });
    expect(screen.getByText('No job status has been confirmed yet.')).toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Analysis stages' })).not.toBeInTheDocument();
    await act(async () => {
      pending.resolve(response('ready', 100));
      await pending.promise;
    });
    expect(
      await screen.findByRole('link', { name: 'Open repository workspace' }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('browser-monitor-phase')).toHaveTextContent('Monitoring complete');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('offers an explicit canonical repository link on ready without asserting graph availability', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(response('ready', 100, REPO, true));
    renderJob();
    expect(await screen.findByRole('link', { name: 'Open repository workspace' })).toHaveAttribute(
      'href',
      `/repos/${REPO}`,
    );
    expect(screen.getByText(/must still verify current graph availability/i)).toBeInTheDocument();
    expect(
      screen.getByText(/reports no supported JavaScript or TypeScript files/i),
    ).toBeInTheDocument();
    fireEvent.focus(window);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('renders failed jobs without exposing arbitrary backend messages or resubmitting', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response('failed', 42));
    renderJob();
    expect(await screen.findByRole('alert')).toHaveTextContent('Analysis failed.');
    expect(
      screen.getByRole('list', { name: 'Analysis stages' }).querySelector('[aria-current="step"]'),
    ).toBeNull();
    expect(screen.queryByText(/SECRET_BACKEND_FAILURE/)).not.toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('renders superseded jobs without inventing a replacement identifier', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(response('superseded', 10));
    renderJob();
    expect(await screen.findByRole('alert')).toHaveTextContent('No replacement job is assumed.');
    expect(
      screen.getByRole('list', { name: 'Analysis stages' }).querySelector('[aria-current="step"]'),
    ).toBeNull();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });
  it('stops on missing jobs without offering automatic or manual retry', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(
          JSON.stringify({ error: { code: 'JOB_NOT_FOUND', message: 'SECRET_NOT_FOUND' } }),
          { status: 404, headers: { 'content-type': 'application/json' } },
        ),
      );
    renderJob();
    expect(await screen.findByRole('alert')).toHaveTextContent('This job was not found.');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByText(/SECRET_NOT_FOUND/)).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('rejects invalid responses without showing progress or a repository link', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{}', { headers: { 'content-type': 'application/json' } }),
    );
    renderJob();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'invalid or inconsistent job response',
    );
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });
  it('deduplicates concurrent views of the same job within one session', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response('ready', 100));
    render(
      <ApiSessionProvider>
        <JobProgress jobId={JOB} />
        <JobProgress jobId={JOB} />
      </ApiSessionProvider>,
    );
    await waitFor(() => {
      expect(screen.getAllByRole('link', { name: 'Open repository workspace' })).toHaveLength(2);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
