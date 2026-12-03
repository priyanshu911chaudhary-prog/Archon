import rateLimit from '@fastify/rate-limit';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { EmbeddingStatusResponse, SearchResponse } from '@archon/shared';
import { SearchRepositoryError } from '@archon/db';
import { registerErrorHandlers } from './errors.js';
import { registerSearchRoutes } from './routes/search.js';
import type { SearchService } from './services/search-service.js';
const repoId = '11111111-1111-4111-8111-1111111111aa';
const snapshot = { commitSha: 'a'.repeat(40), graphPersistedAt: '2026-12-03T00:00:00.000Z' };
const index: EmbeddingStatusResponse = {
  repoId,
  ...snapshot,
  enabled: false,
  status: 'pending',
  indexedNodes: 0,
  totalNodes: 1,
};
const response: SearchResponse = {
  ...snapshot,
  repoId,
  index,
  requestedMode: 'hybrid',
  mode: 'keyword',
  fallbackReason: 'disabled',
  results: [],
};
async function fixture() {
  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false });
  registerErrorHandlers(app);
  const service = {
    status: vi.fn<SearchService['status']>(() => Promise.resolve(index)),
    index: vi.fn<SearchService['index']>(() => Promise.resolve(index)),
    search: vi.fn<SearchService['search']>(() => Promise.resolve(response)),
  };
  registerSearchRoutes(app, service);
  return { app, service };
}
describe('Phase 10 search HTTP boundary', () => {
  it('normalizes repository UUIDs and validates no-store indexing and fallback response identities', async () => {
    const { app, service } = await fixture();
    try {
      const base = `/api/v1/repos/${repoId.toUpperCase()}`;
      const status = await app.inject({ method: 'GET', url: `${base}/embedding-status` });
      expect(status.statusCode).toBe(200);
      expect(status.headers['cache-control']).toBe('no-store');
      expect(service.status).toHaveBeenCalledTimes(1);
      expect(service.status.mock.calls[0]?.[0]).toBe(repoId);
      const indexed = await app.inject({
        method: 'POST',
        url: `${base}/embeddings`,
        payload: snapshot,
      });
      expect(indexed.statusCode).toBe(200);
      const searched = await app.inject({
        method: 'POST',
        url: `${base}/search`,
        payload: { ...snapshot, query: 'state' },
      });
      expect(searched.statusCode).toBe(200);
      expect(searched.headers['cache-control']).toBe('no-store');
      expect(service.search.mock.calls[0]?.slice(0, 2)).toEqual([
        repoId,
        { ...snapshot, query: 'state', mode: 'hybrid', limit: 20 },
      ]);
      expect(service.search.mock.calls[0]?.[2]).toBeInstanceOf(AbortSignal);
      expect(JSON.parse(searched.body) as unknown).toEqual(response);
    } finally {
      await app.close();
    }
  });
  it('rejects invalid input and media types without dispatch or diagnostic reflection', async () => {
    const { app, service } = await fixture();
    try {
      const base = `/api/v1/repos/${repoId}`;
      for (const payload of [
        { ...snapshot, query: 'state', SECRET_SENTINEL: 'not-public' },
        { ...snapshot, query: '' },
        { ...snapshot, query: 'state', limit: 31 },
      ]) {
        const result = await app.inject({ method: 'POST', url: `${base}/search`, payload });
        expect(result.statusCode).toBe(400);
        expect(result.body).not.toContain('SECRET_SENTINEL');
      }
      expect(
        (await app.inject({ method: 'GET', url: `${base}/embedding-status?x=1` })).statusCode,
      ).toBe(400);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `${base}/search`,
            headers: { 'content-type': 'text/plain' },
            payload: 'state',
          })
        ).statusCode,
      ).toBe(415);
      expect(service.search).not.toHaveBeenCalled();
      expect(service.status).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
  it('rejects foreign responses and sanitizes repository lifecycle failures', async () => {
    const { app, service } = await fixture();
    try {
      const base = `/api/v1/repos/${repoId}`;
      service.status.mockRejectedValueOnce(new SearchRepositoryError('expired'));
      expect(
        (await app.inject({ method: 'GET', url: `${base}/embedding-status` })).statusCode,
      ).toBe(410);
      service.search.mockResolvedValueOnce({
        ...response,
        repoId: '22222222-2222-4222-8222-222222222222',
      });
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `${base}/search`,
            payload: { ...snapshot, query: 'state' },
          })
        ).statusCode,
      ).toBe(503);
      service.search.mockRejectedValueOnce(new Error('SECRET_SENTINEL'));
      const rejected = await app.inject({
        method: 'POST',
        url: `${base}/search`,
        payload: { ...snapshot, query: 'state' },
      });
      expect(rejected.statusCode).toBe(503);
      expect(rejected.body).not.toContain('SECRET_SENTINEL');
    } finally {
      await app.close();
    }
  });
});
