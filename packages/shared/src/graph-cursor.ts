import { createHash } from 'node:crypto';
import { z } from 'zod';
import { MAX_GRAPH_CURSOR_CHARS, normalizeCanonicalUuid } from './graph-query-contracts.js';

export const GRAPH_CURSOR_VERSION = 1 as const;

export const GRAPH_CURSOR_ENDPOINTS = ['node_children', 'node_edges', 'hubs'] as const;
export type GraphCursorEndpoint = (typeof GRAPH_CURSOR_ENDPOINTS)[number];

const LOWER_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const lowerUuidSchema = z.string().regex(LOWER_UUID_RE, 'Expected canonical lowercase UUID.');
const nonNegIntSchema = z
  .number()
  .int()
  .min(0)
  .refine(Number.isSafeInteger, 'Must be a safe integer.');
const posIntSchema = z
  .number()
  .int()
  .min(1)
  .refine(Number.isSafeInteger, 'Must be a safe integer.');

export const nodeChildrenCursorKeySchema = z
  .object({
    id: lowerUuidSchema,
  })
  .strict();

export const nodeEdgesCursorKeySchema = z
  .object({
    edgeId: lowerUuidSchema,
  })
  .strict();

export const hubsCursorKeySchema = z
  .object({
    hubDegree: posIntSchema,
    rawIncomingEdgeCount: nonNegIntSchema,
    id: lowerUuidSchema,
  })
  .strict();

export type NodeChildrenCursorKey = z.infer<typeof nodeChildrenCursorKeySchema>;
export type NodeEdgesCursorKey = z.infer<typeof nodeEdgesCursorKeySchema>;
export type HubsCursorKey = z.infer<typeof hubsCursorKeySchema>;
export type GraphCursorKey = NodeChildrenCursorKey | NodeEdgesCursorKey | HubsCursorKey;

export class GraphCursorValidationError extends Error {
  readonly code = 'INVALID_CURSOR' as const;

  constructor(message: string) {
    super(message);
    this.name = 'GraphCursorValidationError';
  }
}

/**
 * Computes an unsigned SHA-256 query-parameter consistency binding so a pagination cursor
 * cannot be accidentally replayed against a different repository, endpoint, or filter set.
 * Note: This is a consistency binding, NOT cryptographic tamper authentication.
 */
export function computeGraphCursorQueryHash(
  binding: Readonly<Record<string, string | number | boolean | null>>,
): string {
  const sortedKeys = Object.keys(binding).sort();
  const canonical: Record<string, string | number | boolean | null> = {};
  for (const key of sortedKeys) {
    canonical[key] = binding[key] ?? null;
  }
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function encodeGraphCursor(params: {
  readonly endpoint: GraphCursorEndpoint;
  readonly repoId: string;
  readonly queryHash: string;
  readonly key: GraphCursorKey;
}): string {
  const normalizedRepoId = normalizeCanonicalUuid(params.repoId);
  if (normalizedRepoId === null) {
    throw new GraphCursorValidationError('Cursor repoId must be a valid UUID.');
  }
  const encoded = Buffer.from(
    JSON.stringify({
      v: GRAPH_CURSOR_VERSION,
      endpoint: params.endpoint,
      repoId: normalizedRepoId,
      queryHash: params.queryHash,
      key: params.key,
    }),
    'utf8',
  ).toString('base64url');
  if (encoded.length > MAX_GRAPH_CURSOR_CHARS) {
    throw new GraphCursorValidationError('Encoded pagination cursor exceeds maximum byte bound.');
  }
  return encoded;
}

const cursorEnvelopeSchema = z
  .object({
    v: z.literal(GRAPH_CURSOR_VERSION),
    endpoint: z.enum(GRAPH_CURSOR_ENDPOINTS),
    repoId: lowerUuidSchema,
    queryHash: z.string().regex(SHA256_HEX_RE),
    key: z.unknown(),
  })
  .strict();

export function decodeGraphCursor<TKey>(
  rawCursor: string,
  expected: {
    readonly endpoint: GraphCursorEndpoint;
    readonly repoId: string;
    readonly queryHash: string;
  },
  keySchema: z.ZodType<TKey>,
): TKey {
  const normalizedRepoId = normalizeCanonicalUuid(expected.repoId);
  if (normalizedRepoId === null) {
    throw new GraphCursorValidationError('Expected repoId must be a valid UUID.');
  }
  if (
    rawCursor.length === 0 ||
    rawCursor.length > MAX_GRAPH_CURSOR_CHARS ||
    !BASE64URL_RE.test(rawCursor)
  ) {
    throw new GraphCursorValidationError('Pagination cursor is malformed or exceeds size limit.');
  }

  let parsedJson: unknown;
  try {
    const decoded = Buffer.from(rawCursor, 'base64url').toString('utf8');
    parsedJson = JSON.parse(decoded);
  } catch {
    throw new GraphCursorValidationError('Pagination cursor could not be decoded.');
  }

  const envelope = cursorEnvelopeSchema.safeParse(parsedJson);
  if (!envelope.success) {
    throw new GraphCursorValidationError('Pagination cursor envelope is invalid.');
  }
  if (
    envelope.data.endpoint !== expected.endpoint ||
    envelope.data.repoId !== normalizedRepoId ||
    envelope.data.queryHash !== expected.queryHash
  ) {
    throw new GraphCursorValidationError(
      'Pagination cursor does not match repository, endpoint, or query parameters.',
    );
  }

  const keyParsed = keySchema.safeParse(envelope.data.key);
  if (!keyParsed.success) {
    throw new GraphCursorValidationError('Pagination cursor key is invalid.');
  }
  return keyParsed.data;
}
