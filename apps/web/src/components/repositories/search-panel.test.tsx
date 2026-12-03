import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RepositoryGraphViewResponse } from '@archon/shared/browser';
import { SearchPanel } from '@/components/repositories/search-panel';
import { ApiSessionProvider } from '@/providers/api-session-provider';
import { QueryProvider } from '@/providers/query-provider';
const repoId = '22222222-2222-4222-8222-2222222222bb';
const nodeId = '33333333-3333-4333-8333-3333333333cc';
const snapshot = { commitSha: 'a'.repeat(40), graphPersistedAt: '2026-01-01T00:00:00.000Z' };
const index = {
  ...snapshot,
  repoId,
  status: 'degraded',
  enabled: true,
  totalNodes: 2,
  indexedNodes: 1,
};
const graph: RepositoryGraphViewResponse = {
  repository: {
    ...snapshot,
    repoId,
    owner: 'sample',
    name: 'architecture',
    defaultBranch: 'main',
    status: 'ready',
    fileCount: 1,
    skippedFilesCount: 0,
    emptyJsTs: false,
  },
  view: {
    level: 'file',
    scopeNodeId: null,
    scopeFilePath: null,
    includeImports: true,
    hubThreshold: 30,
    complete: true,
  },
  counts: { returnedNodes: 0, returnedEdges: 0 },
  nodes: [],
  edges: [],
};
function reply(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}
function mount(onInspect: (id: string) => void = () => undefined) {
  return render(
    <ApiSessionProvider>
      <QueryProvider>
        <SearchPanel
          graph={graph}
          isCurrent={() => true}
          onUnavailable={() => undefined}
          onInspect={onInspect}
          onClearInspection={() => undefined}
        />
      </QueryProvider>
    </ApiSessionProvider>,
  );
}
describe('Phase 10 repository search panel', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('requires explicit activation and status confirmation before indexing', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(reply(index))
      .mockResolvedValueOnce(reply({ ...index, status: 'ready', indexedNodes: 2 }));
    mount();
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Open repository search' }));
    expect(screen.getByRole('button', { name: 'Index or continue' })).toBeDisabled();
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Check index status' }));
    expect(await screen.findByText('1 of 2 nodes indexed.')).toBeVisible();
    expect(screen.getByRole('progressbar', { name: 'Indexed node coverage' })).toHaveAttribute(
      'value',
      '1',
    );
    expect(screen.getByRole('progressbar', { name: 'Indexed node coverage' })).toHaveAttribute(
      'max',
      '2',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Index or continue' }));
    expect(await screen.findByText('2 of 2 nodes indexed.')).toBeVisible();
    expect(screen.getByRole('progressbar', { name: 'Indexed node coverage' })).toHaveAttribute(
      'value',
      '2',
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('labels fallback and clears confirmed results when the query changes', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      reply({
        ...snapshot,
        repoId,
        requestedMode: 'hybrid',
        mode: 'keyword',
        fallbackReason: 'provider_unavailable',
        index,
        results: [
          {
            id: nodeId,
            nodeType: 'file',
            name: 'cache.ts',
            qualifiedName: 'file:cache.ts',
            filePath: 'cache.ts',
            startLine: 1,
            endLine: 2,
            keywordRank: 1,
            semanticRank: null,
          },
        ],
      }),
    );
    const inspect = vi.fn<(id: string) => void>();
    mount(inspect);
    fireEvent.click(screen.getByRole('button', { name: 'Open repository search' }));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Repository search query' }), {
      target: { value: 'cache' },
    });
    fireEvent.click(screen.getByRole('radio', { name: 'hybrid' }));
    fireEvent.click(screen.getByRole('button', { name: 'Search repository' }));
    expect(
      await screen.findByText('Keyword fallback: The embedding provider is unavailable.'),
    ).toBeVisible();
    expect(screen.getByText('file:cache.ts')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Inspect cache.ts' }));
    expect(inspect).toHaveBeenCalledWith(nodeId);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Repository search query' }), {
      target: { value: 'other' },
    });
    expect(screen.queryByText('file:cache.ts')).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('shows provider rate limit guidance and retains explicit keyword search', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(reply(index))
      .mockResolvedValueOnce(reply({ ...index, providerRetryAfterSec: 65 }))
      .mockResolvedValueOnce(
        reply({
          ...snapshot,
          repoId,
          requestedMode: 'semantic',
          mode: 'keyword',
          fallbackReason: 'provider_rate_limited',
          index: { ...index, providerRetryAfterSec: 60 },
          results: [],
        }),
      )
      .mockResolvedValueOnce(
        reply({
          ...snapshot,
          repoId,
          requestedMode: 'keyword',
          mode: 'keyword',
          fallbackReason: null,
          index,
          results: [],
        }),
      );
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'Open repository search' }));
    fireEvent.click(screen.getByRole('button', { name: 'Check index status' }));
    await screen.findByText('1 of 2 nodes indexed.');
    fireEvent.click(screen.getByRole('button', { name: 'Index or continue' }));
    expect(await screen.findByText(/Provider rate limit: wait at least 65 seconds/)).toBeVisible();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Repository search query' }), {
      target: { value: 'cache' },
    });
    fireEvent.click(screen.getByRole('radio', { name: 'semantic' }));
    fireEvent.click(screen.getByRole('button', { name: 'Search repository' }));
    expect(
      await screen.findByText(
        'Keyword fallback: The embedding provider is rate limited. Keyword search remains available.',
      ),
    ).toBeVisible();
    fireEvent.click(screen.getByRole('radio', { name: 'keyword' }));
    fireEvent.click(screen.getByRole('button', { name: 'Search repository' }));
    expect(await screen.findByText('Requested: keyword · Actual: keyword')).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});
