import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GraphNodeSummary, NodeDetailResponse } from '@archon/shared/browser';
import { NodeInspector } from '@/components/repositories/node-inspector';
import { QueryProvider } from '@/providers/query-provider';
import { ApiSessionProvider } from '@/providers/api-session-provider';

const REPO = '11111111-1111-4111-8111-1111111111aa';
const NODE = '22222222-2222-4222-8222-2222222222bb';
const OTHER = '33333333-3333-4333-8333-3333333333cc';
const THRESHOLD = 47;
function children(start: number, length: number): GraphNodeSummary[] {
  return Array.from({ length }, (_, i) => ({
    id: `44444444-4444-4444-8444-${String(start + i).padStart(12, '0')}`,
    nodeType: 'function',
    name: `child-${start + i}`,
    qualifiedName: `src/a.ts::fn:child-${start + i}`,
    filePath: 'src/a.ts',
    parentNodeId: NODE,
    isExported: false,
    startLine: 1,
    endLine: 2,
    inDegreeDistinct: 0,
    rawIncomingEdgeCount: 0,
    distinctImporterCount: 0,
    distinctCallerCount: 0,
    dependentFileCount: null,
    isHub: false,
    isFileRollupHub: null,
  }));
}
function detail(
  items: GraphNodeSummary[] = [],
  total = items.length,
  nextCursor: string | null = null,
  nodeId = NODE,
): NodeDetailResponse {
  return {
    node: {
      id: nodeId,
      repoId: REPO,
      nodeType: 'file',
      name: nodeId === NODE ? 'a.ts' : 'b.ts',
      qualifiedName: nodeId === NODE ? 'file:src/a.ts' : 'file:src/b.ts',
      filePath: nodeId === NODE ? 'src/a.ts' : 'src/b.ts',
      parentNodeId: null,
      isExported: false,
      startLine: 1,
      endLine: 10,
      contentHash: null,
      snippet: 'DO_NOT_RENDER_SNIPPET',
    },
    ancestors: [],
    degree: {
      inDegreeDistinct: 2,
      rawIncomingEdgeCount: 3,
      outDegreeDistinct: 4,
      rawOutgoingEdgeCount: 5,
      distinctImporterCount: 2,
      distinctCallerCount: 0,
      dependentFileCount: 2,
      hubThreshold: THRESHOLD,
      isHub: false,
      isFileRollupHub: false,
    },
    children: {
      items,
      totalCount: total,
      page: { limit: 20, hasMore: nextCursor !== null, nextCursor },
    },
  };
}
function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
function view(nodeId = NODE) {
  return (
    <QueryProvider>
      <ApiSessionProvider>
        <NodeInspector repoId={REPO} nodeId={nodeId} hubThreshold={THRESHOLD} />
      </ApiSessionProvider>
    </QueryProvider>
  );
}
function next() {
  fireEvent.click(screen.getByRole('button', { name: 'Next children page' }));
}

describe('node inspector', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('renders confirmed persisted metadata without rendering source snippets or fetching other endpoints', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response(detail()));
    render(view());
    expect(await screen.findByRole('heading', { name: 'a.ts' })).toBeVisible();
    expect(screen.getByText('Distinct incoming nodes')).toBeVisible();
    expect(screen.getByText('No direct children.')).toBeVisible();
    expect(screen.queryByText('DO_NOT_RENDER_SNIPPET')).not.toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      `http://localhost:4000/api/v1/repos/${REPO}/nodes/${NODE}?hubThreshold=47&childrenLimit=20`,
    );
    expect(fetchSpy.mock.calls[0]?.[1]?.method).toBe('GET');
  });
  it('fetches the next page only on explicit activation and replaces the previous page', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(detail(children(1, 20), 21, 'page2')))
      .mockResolvedValueOnce(response(detail(children(21, 1), 21)));
    render(view());
    expect(await screen.findByText('Showing children 1–20 of 21.')).toBeVisible();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    next();
    expect(await screen.findByText('Showing children 21–21 of 21.')).toBeVisible();
    expect(screen.queryByText(/child-1 \(function\)/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Next children page' })).not.toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[1]?.[0]).toBe(
      `http://localhost:4000/api/v1/repos/${REPO}/nodes/${NODE}?hubThreshold=47&childrenLimit=20&childrenCursor=page2`,
    );
  });
  it('rejects duplicate children across pages without displaying unconfirmed metadata', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(detail(children(1, 20), 21, 'page2')))
      .mockResolvedValueOnce(response(detail(children(1, 1), 21)));
    render(view());
    await screen.findByText('Showing children 1–20 of 21.');
    next();
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to verify child pagination');
    expect(screen.queryByRole('heading', { name: 'a.ts' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Next children page' })).not.toBeInTheDocument();
  });
  it('rejects inconsistent total counts across pages', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(detail(children(1, 20), 21, 'page2')))
      .mockResolvedValueOnce(response(detail(children(21, 2), 22)));
    render(view());
    await screen.findByText('Showing children 1–20 of 21.');
    next();
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to verify child pagination');
  });
  it('rejects an incomplete terminal page and supports restarting inspection', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(detail([], 1)))
      .mockResolvedValueOnce(response(detail()));
    render(view());
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to verify child pagination');
    fireEvent.click(screen.getByRole('button', { name: 'Restart inspection' }));
    expect(await screen.findByText('No direct children.')).toBeVisible();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
  it('does not automatically retry errors and hides raw server diagnostics', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        response({ error: { code: 'REPO_EXPIRED', message: 'RAW_SECRET' } }, 410),
      )
      .mockResolvedValueOnce(response(detail()));
    render(view());
    expect(await screen.findByRole('alert')).toHaveTextContent(/expired/i);
    expect(screen.queryByText('RAW_SECRET')).not.toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Retry node details' }));
    expect(await screen.findByRole('heading', { name: 'a.ts' })).toBeVisible();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
  it('resets pagination and hides prior node details when the selected identity changes', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(detail(children(1, 20), 21, 'page2')))
      .mockResolvedValueOnce(response(detail(children(21, 1), 21)))
      .mockResolvedValueOnce(response(detail([], 0, null, OTHER)));
    const mounted = render(view());
    await screen.findByText('Showing children 1–20 of 21.');
    next();
    await screen.findByText('Showing children 21–21 of 21.');
    mounted.rerender(view(OTHER));
    expect(screen.queryByRole('heading', { name: 'a.ts' })).not.toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'b.ts' })).toBeVisible();
    expect(fetchSpy.mock.calls[2]?.[0]).toBe(
      `http://localhost:4000/api/v1/repos/${REPO}/nodes/${OTHER}?hubThreshold=47&childrenLimit=20`,
    );
  });
  it('rejects a cursor cycle across three otherwise valid pages', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(detail(children(1, 20), 61, 'page2')))
      .mockResolvedValueOnce(response(detail(children(21, 20), 61, 'page3')))
      .mockResolvedValueOnce(response(detail(children(41, 20), 61, 'page2')));
    render(view());
    await screen.findByText('Showing children 1–20 of 61.');
    next();
    await screen.findByText('Showing children 21–40 of 61.');
    next();
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to verify child pagination');
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole('button', { name: 'Next children page' })).not.toBeInTheDocument();
  });
  it('rejects a response for another node instead of displaying it', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(detail([], 0, null, OTHER)));
    render(view());
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'b.ts' })).not.toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
  it('stops after the existing bounded twenty-page traversal limit', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    for (let i = 0; i < 20; i++)
      fetchSpy.mockResolvedValueOnce(
        response(detail(children(i * 20 + 1, 20), 401, `page${i + 2}`)),
      );
    render(view());
    for (let i = 0; i < 20; i++) {
      expect(
        await screen.findByText(`Showing children ${i * 20 + 1}–${(i + 1) * 20} of 401.`),
      ).toBeVisible();
      if (i < 19) next();
    }
    expect(screen.getByText(/Child page limit reached/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Next children page' })).not.toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(20);
  });
});

describe('node inspector recovery guidance', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('guides invalid cursor recovery through an explicit restart', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(detail(children(1, 20), 21, 'page2')))
      .mockResolvedValueOnce(
        response({ error: { code: 'INVALID_CURSOR', message: 'RAW_SECRET' } }, 400),
      )
      .mockResolvedValueOnce(response(detail(children(1, 20), 21, 'page2')));
    render(view());
    await screen.findByText('Showing children 1–20 of 21.');
    next();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Use Restart inspection to return to the first children page.',
    );
    expect(screen.queryByText('RAW_SECRET')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'a.ts' })).not.toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Restart inspection' }));
    expect(await screen.findByText('Showing children 1–20 of 21.')).toBeVisible();
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(fetchSpy.mock.calls[2]?.[0]).toBe(fetchSpy.mock.calls[0]?.[0]);
  });
});
