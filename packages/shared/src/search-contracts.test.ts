import { describe, expect, it } from 'vitest';
import { searchRequestSchema, searchResponseSchema } from './search-contracts.js';
const snapshot = { commitSha: 'a'.repeat(40), graphPersistedAt: '2026-12-03T00:00:00.000Z' };
const repoId = '11111111-1111-4111-8111-111111111111';
describe('Phase 10 search contracts', () => {
  it('validates strict bounded search requests and canonical snapshot timestamps', () => {
    expect(searchRequestSchema.parse({ ...snapshot, query: ' state ' })).toEqual({
      ...snapshot,
      query: 'state',
      mode: 'hybrid',
      limit: 20,
    });
    for (const patch of [
      { query: ' ' },
      { query: '😀'.repeat(129) },
      { query: 'a\u0000b' },
      { limit: 31 },
      { mode: 'unknown' },
      { graphPersistedAt: '2026-12-03T00:00:00Z' },
      { other: true },
    ]) {
      expect(searchRequestSchema.safeParse({ ...snapshot, query: 'state', ...patch }).success).toBe(
        false,
      );
    }
  });
  it('rejects mislabelled fallback results, foreign index identity, duplicate nodes and impossible coverage', () => {
    const index = {
      ...snapshot,
      repoId,
      status: 'degraded',
      enabled: true,
      totalNodes: 2,
      indexedNodes: 1,
    };
    const result = {
      id: repoId,
      nodeType: 'file',
      name: 'a.ts',
      qualifiedName: 'file:a.ts',
      filePath: 'a.ts',
      startLine: 1,
      endLine: 2,
      keywordRank: 1,
      semanticRank: null,
    };
    const response = {
      ...snapshot,
      repoId,
      requestedMode: 'hybrid',
      mode: 'keyword',
      fallbackReason: 'provider_unavailable',
      index,
      results: [result],
    };
    expect(searchResponseSchema.safeParse(response).success).toBe(true);
    for (const patch of [
      { fallbackReason: null },
      { index: { ...index, indexedNodes: 3 } },
      { index: { ...index, repoId: '22222222-2222-4222-8222-222222222222' } },
      { results: [result, result] },
      { results: [{ ...result, semanticRank: 1 }] },
    ]) {
      expect(searchResponseSchema.safeParse({ ...response, ...patch }).success).toBe(false);
    }
  });
  it('accepts bounded provider cooldown guidance and rejects invalid values', () => {
    const index = {
      ...snapshot,
      repoId,
      status: 'degraded',
      enabled: true,
      totalNodes: 2,
      indexedNodes: 1,
    };
    const response = {
      ...snapshot,
      repoId,
      requestedMode: 'semantic',
      mode: 'keyword',
      fallbackReason: 'provider_rate_limited',
      results: [],
    };
    expect(
      searchResponseSchema.safeParse({
        ...response,
        index: { ...index, providerRetryAfterSec: 65 },
      }).success,
    ).toBe(true);
    for (const invalid of [0, -1, 1.5, 86401, '65']) {
      expect(
        searchResponseSchema.safeParse({
          ...response,
          index: { ...index, providerRetryAfterSec: invalid },
        }).success,
      ).toBe(false);
    }
  });
});
