import { fireEvent, render, screen, within } from '@testing-library/react';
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
    fireEvent.click(screen.getByRole('button', { name: 'Show index controls' }));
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
    fireEvent.click(screen.getByRole('button', { name: 'Show index controls' }));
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
  it('previews server-ranked metadata without requests or selection changes and clears stale previews', async () => {
    const otherId = '44444444-4444-4444-8444-444444444444';
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      reply({
        ...snapshot,
        repoId,
        requestedMode: 'hybrid',
        mode: 'hybrid',
        fallbackReason: null,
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
            keywordRank: 2,
            semanticRank: 1,
          },
          {
            id: otherId,
            nodeType: 'file',
            name: 'store.ts',
            qualifiedName: 'file:store.ts',
            filePath: 'store.ts',
            startLine: 4,
            endLine: 9,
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
    const list = await screen.findByRole('list', { name: 'Server-ranked results' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    const [first, second] = rows;
    if (first === undefined || second === undefined) throw new Error('Missing ranked results.');
    expect(within(first).getByText('file:cache.ts')).toBeVisible();
    expect(within(second).getByText('file:store.ts')).toBeVisible();
    expect(within(list).getByText('Keyword rank: 2 · Semantic rank: 1')).toBeVisible();
    expect(within(list).getByText('Keyword rank: 1 · Semantic rank: —')).toBeVisible();
    const preview = screen.getByRole('region', { name: 'Search result preview' });
    const previewButton = screen.getByRole('button', { name: 'Preview store.ts' });
    fireEvent.click(previewButton);
    expect(previewButton).toHaveAttribute('aria-pressed', 'true');
    expect(within(preview).getByText('file:store.ts')).toBeVisible();
    expect(within(preview).getByText('store.ts:4–9')).toBeVisible();
    expect(within(preview).getByText('Outside current graph')).toBeVisible();
    expect(inspect).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Inspect store.ts' }));
    expect(inspect).toHaveBeenCalledExactlyOnceWith(otherId);
    fireEvent.click(within(preview).getByRole('button', { name: 'Clear preview' }));
    expect(previewButton).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(previewButton);
    fireEvent.click(screen.getByRole('button', { name: 'Close repository search' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open repository search' }));
    expect(screen.queryByRole('region', { name: 'Search result preview' })).not.toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: 'Repository search query' })).toHaveValue('cache');
    expect(screen.getByRole('radio', { name: 'hybrid' })).toBeChecked();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('distinguishes unchecked partial and empty index coverage without implicit operations', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(reply(index))
      .mockResolvedValueOnce(reply({ ...index, status: 'ready', indexedNodes: 0, totalNodes: 0 }));
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'Open repository search' }));
    expect(screen.getByText('Index status not checked.')).toBeVisible();
    expect(
      screen.queryByRole('progressbar', { name: 'Indexed node coverage' }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show index controls' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(screen.queryByRole('button', { name: 'Check index status' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show index controls' }));
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Check index status' }));
    expect(await screen.findByText('50.0%')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Hide index controls' }));
    expect(screen.getByText('1 of 2 nodes indexed.')).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Show index controls' }));
    fireEvent.click(screen.getByRole('button', { name: 'Check index status' }));
    expect(await screen.findByText('No nodes to index.')).toBeVisible();
    expect(screen.getByText('0 of 0 nodes indexed.')).toBeVisible();
    expect(
      screen.queryByRole('progressbar', { name: 'Indexed node coverage' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Indexed node percentage')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Index or continue' })).toBeDisabled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
