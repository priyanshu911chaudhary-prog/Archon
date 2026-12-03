import { describe, expect, it, vi } from 'vitest';
import { createApiClient } from '@/lib/api/client';
const id = '22222222-2222-4222-8222-2222222222bb';
const snapshot = { commitSha: 'a'.repeat(40), graphPersistedAt: '2026-01-01T00:00:00.000Z' };
const index = {
  ...snapshot,
  repoId: id,
  status: 'degraded',
  enabled: true,
  totalNodes: 2,
  indexedNodes: 1,
};
const request = { ...snapshot, query: 'cache', mode: 'hybrid' as const, limit: 20 };
function reply(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}
describe('Phase 10 repository search transport', () => {
  it('uses explicit canonical status indexing and search requests and validates the requested mode', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(reply(index))
      .mockResolvedValueOnce(reply(index))
      .mockResolvedValueOnce(
        reply({
          ...snapshot,
          repoId: id,
          requestedMode: 'hybrid',
          mode: 'keyword',
          fallbackReason: 'provider_unavailable',
          index,
          results: [],
        }),
      );
    const client = createApiClient({ apiBaseUrl: 'https://api.example.test', fetchImpl });
    expect(await client.getEmbeddingStatus(id.toUpperCase(), snapshot)).toEqual(index);
    expect(await client.indexRepository(id, snapshot)).toEqual(index);
    expect((await client.searchRepository(id, request)).mode).toBe('keyword');
    expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ['https://api.example.test/api/v1/repos/' + id + '/embedding-status', 'GET'],
      ['https://api.example.test/api/v1/repos/' + id + '/embeddings', 'POST'],
      ['https://api.example.test/api/v1/repos/' + id + '/search', 'POST'],
    ]);
    expect(fetchImpl.mock.calls[1]?.[1]?.body).toBe(JSON.stringify(snapshot));
  });
  it('rejects invalid queries and mismatched snapshots before exposing results', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(reply({ ...index, commitSha: 'b'.repeat(40) }));
    const client = createApiClient({ apiBaseUrl: 'https://api.example.test', fetchImpl });
    await expect(
      client.searchRepository(id, { ...request, query: 'é'.repeat(257) }),
    ).rejects.toMatchObject({ code: 'INVALID_SEARCH_REQUEST' });
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(client.getEmbeddingStatus(id, snapshot)).rejects.toMatchObject({
      code: 'RESPONSE_IDENTITY_MISMATCH',
    });
  });
  it('isolates search cooldown from graph and risk operations', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      reply({ error: { code: 'RATE_LIMITED', message: 'secret diagnostic' } }, 429, {
        'retry-after': '30',
      }),
    );
    const client = createApiClient({ apiBaseUrl: 'https://api.example.test', fetchImpl });
    await expect(client.getEmbeddingStatus(id, snapshot)).rejects.toMatchObject({
      code: 'RATE_LIMITED',
    });
    expect(client.getCooldownStatus('search').active).toBe(true);
    expect(client.getCooldownStatus('graph-read').active).toBe(false);
    expect(client.getCooldownStatus('risk-report').active).toBe(false);
    await expect(client.indexRepository(id, snapshot)).rejects.toMatchObject({
      code: 'LOCAL_COOLDOWN_ACTIVE',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it('blocks overlapping work and ignores a late response after cancellation', async () => {
    let resolveResponse!: (response: Response) => void;
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveResponse = resolve;
          }),
      )
      .mockResolvedValueOnce(reply(index));
    const client = createApiClient({ apiBaseUrl: 'https://api.example.test', fetchImpl });
    const controller = new AbortController();
    const pending = client.indexRepository(id, snapshot, controller.signal);
    await expect(client.getEmbeddingStatus(id, snapshot)).rejects.toMatchObject({
      code: 'INVALID_SEARCH_REQUEST',
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      code: 'REQUEST_CANCELLED',
      detail: { outcomeUncertain: true },
    });
    resolveResponse(reply({ ...index, status: 'ready', indexedNodes: 2 }));
    expect(await client.getEmbeddingStatus(id, snapshot)).toEqual(index);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
