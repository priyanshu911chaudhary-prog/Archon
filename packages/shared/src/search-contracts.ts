import { z } from 'zod';
import { normalizeCanonicalUuid } from './graph-query-contracts.js';

export const SEARCH_MAX_RESULTS = 30;
export const SEARCH_MAX_INDEX_NODES = 2000;
export const SEARCH_MAX_QUERY_BYTES = 512;
const uuid = z
  .string()
  .refine((value) => normalizeCanonicalUuid(value) !== null)
  .transform((value) => value.toLowerCase());
const snapshot = {
  commitSha: z.string().regex(/^[a-f0-9]{40}$/),
  graphPersistedAt: z.iso.datetime().refine((value) => {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) && date.toISOString() === value;
  }),
};
export const searchSnapshotSchema = z.strictObject(snapshot);
export const searchRequestSchema = z.strictObject({
  ...snapshot,
  query: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .refine(
      (value) =>
        new TextEncoder().encode(value).length <= SEARCH_MAX_QUERY_BYTES &&
        Array.from(value).every((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127),
    ),
  mode: z.enum(['keyword', 'semantic', 'hybrid']).default('hybrid'),
  limit: z.number().int().min(1).max(SEARCH_MAX_RESULTS).default(20),
});
export const embeddingStatusResponseSchema = z
  .strictObject({
    ...snapshot,
    repoId: uuid,
    status: z.enum(['pending', 'processing', 'ready', 'degraded', 'failed']),
    enabled: z.boolean(),
    totalNodes: z.number().int().nonnegative(),
    indexedNodes: z.number().int().nonnegative(),
    providerRetryAfterSec: z.number().int().min(1).max(86400).optional(),
  })
  .refine((value) => value.indexedNodes <= value.totalNodes);
const resultSchema = z
  .strictObject({
    id: uuid,
    nodeType: z.enum(['file', 'function', 'class', 'symbol']),
    name: z.string().min(1).max(2048),
    qualifiedName: z.string().min(1).max(2048),
    filePath: z.string().min(1).max(1024),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
    keywordRank: z.number().int().positive().max(60).nullable(),
    semanticRank: z.number().int().positive().max(60).nullable(),
  })
  .refine(
    (value) =>
      value.startLine <= value.endLine &&
      (value.keywordRank !== null || value.semanticRank !== null),
  );
export const searchResponseSchema = z
  .strictObject({
    ...snapshot,
    repoId: uuid,
    requestedMode: z.enum(['keyword', 'semantic', 'hybrid']),
    mode: z.enum(['keyword', 'semantic', 'hybrid']),
    fallbackReason: z
      .enum([
        'disabled',
        'index_unavailable',
        'unsafe_query',
        'provider_unavailable',
        'provider_rate_limited',
      ])
      .nullable(),
    index: embeddingStatusResponseSchema,
    results: z.array(resultSchema).max(SEARCH_MAX_RESULTS),
  })
  .superRefine((value, ctx) => {
    if (
      value.index.repoId !== value.repoId ||
      value.index.commitSha !== value.commitSha ||
      value.index.graphPersistedAt !== value.graphPersistedAt ||
      new Set(value.results.map((row) => row.id)).size !== value.results.length ||
      (value.fallbackReason === null
        ? value.mode !== value.requestedMode
        : value.requestedMode === 'keyword' || value.mode !== 'keyword') ||
      value.results.some(
        (row) =>
          (value.mode === 'keyword' && (row.keywordRank === null || row.semanticRank !== null)) ||
          (value.mode === 'semantic' && (row.semanticRank === null || row.keywordRank !== null)),
      )
    ) {
      ctx.addIssue({ code: 'custom', message: 'Inconsistent search response.' });
    }
  });
export type SearchSnapshot = z.infer<typeof searchSnapshotSchema>;
export type SearchRequest = z.infer<typeof searchRequestSchema>;
export type EmbeddingStatusResponse = z.infer<typeof embeddingStatusResponseSchema>;
export type SearchResponse = z.infer<typeof searchResponseSchema>;
export type SearchResult = z.infer<typeof resultSchema>;
