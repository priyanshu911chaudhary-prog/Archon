import { SearchRepositoryError } from '@archon/db';
import {
  embeddingStatusResponseSchema,
  normalizeCanonicalUuid,
  searchRequestSchema,
  searchResponseSchema,
  searchSnapshotSchema,
} from '@archon/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { EmbeddingFailure } from '../ai/embedding-provider.js';
import { RiskReportAdmissionError } from '../ai/risk-report-admission.js';
import { AppApiError } from '../errors.js';
import type { SearchService } from '../services/search-service.js';

const paramsSchema = z.strictObject({ repoId: z.string() });
const emptyQuery = z.strictObject({});
const error = (code: string, statusCode: number, message: string, retryAfterSec?: number) =>
  new AppApiError({ code, statusCode, message, retryAfterSec });
const invalid = () => error('VALIDATION_ERROR', 400, 'Invalid repository search request.');

function sanitizedError(cause: unknown): AppApiError {
  if (cause instanceof AppApiError) return cause;
  if (cause instanceof SearchRepositoryError) {
    switch (cause.code) {
      case 'missing':
        return error('REPO_NOT_FOUND', 404, 'Repository not found.');
      case 'expired':
        return error('REPO_EXPIRED', 410, 'Repository expired.');
      case 'budget':
        return error(
          'SEARCH_BUDGET_EXCEEDED',
          422,
          'Repository exceeds the bounded search or indexing budget.',
        );
      case 'busy':
        return error('EMBEDDING_BUSY', 503, 'Indexing is already active.', 5);
      case 'legacy':
        return error(
          'EMBEDDING_LEGACY_GRAPH',
          409,
          'This graph has no verified snippet provenance.',
        );
      case 'not_ready':
        return error('GRAPH_NOT_READY', 409, 'Repository graph is not ready.');
      case 'stale':
        return error(
          'SEARCH_SNAPSHOT_STALE',
          409,
          'Repository snapshot changed. Refresh before retrying.',
        );
    }
  }
  if (cause instanceof RiskReportAdmissionError)
    return error('SEARCH_BUSY', 503, 'Search service is busy or stopping.', 1);
  if (cause instanceof EmbeddingFailure)
    return error(
      cause.code === 'disabled' ? 'EMBEDDING_DISABLED' : 'EMBEDDING_UNAVAILABLE',
      503,
      'Embedding operation is unavailable.',
    );
  // Never forward DB diagnostics, provider errors, query text or source snippets.
  return error('SEARCH_UNAVAILABLE', 503, 'Repository search temporarily unavailable.');
}

async function withSignal<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  execute: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  const controller = new AbortController();
  const isAborted = (): boolean => controller.signal.aborted;
  const onReply = () => {
    if (!reply.raw.writableFinished) controller.abort();
  };
  const onRequest = () => {
    if (!request.raw.complete) controller.abort();
  };
  request.raw.on('close', onRequest);
  reply.raw.on('close', onReply);
  try {
    if (
      reply.raw.destroyed ||
      reply.raw.socket?.destroyed === true ||
      (!request.raw.complete && request.raw.destroyed)
    )
      controller.abort();
    if (!isAborted()) {
      const result = await execute(controller.signal);
      if (!isAborted()) return result;
    }
    reply.hijack();
    return undefined;
  } catch (cause) {
    if (isAborted()) {
      reply.hijack();
      return undefined;
    }
    throw sanitizedError(cause);
  } finally {
    request.raw.off('close', onRequest);
    reply.raw.off('close', onReply);
  }
}

export function registerSearchRoutes(app: FastifyInstance, service: SearchService): void {
  function routeOptions(max: number, timeWindow: number, skipOnError: boolean) {
    return {
      bodyLimit: 4096,
      config: {
        rateLimit: {
          max,
          timeWindow,
          skipOnError,
          hook: 'onRequest' as const,
          errorResponseBuilder: (_request: FastifyRequest, context: { ttl: number }) =>
            error(
              'RATE_LIMITED',
              429,
              'Search rate limit exceeded.',
              Math.max(1, Math.ceil(context.ttl / 1000)),
            ),
        },
      },
      onRequest: (_request: FastifyRequest, reply: FastifyReply) => {
        reply.header('Cache-Control', 'no-store');
        return Promise.resolve();
      },
    };
  }
  function repoId(request: FastifyRequest): string {
    const parsed = paramsSchema.safeParse(request.params);
    if (!parsed.success || !emptyQuery.safeParse(request.query).success) throw invalid();
    const id = normalizeCanonicalUuid(parsed.data.repoId);
    if (id === null) throw invalid();
    return id;
  }
  function requireJson(request: FastifyRequest): void {
    if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
      throw error('UNSUPPORTED_MEDIA_TYPE', 415, 'Content-Type must be application/json.');
  }
  app.get(
    '/api/v1/repos/:repoId/embedding-status',
    routeOptions(120, 60_000, true),
    async (request, reply) => {
      const id = repoId(request);
      return withSignal(request, reply, async (signal) => {
        const value = embeddingStatusResponseSchema.parse(await service.status(id, signal));
        if (value.repoId !== id)
          throw error('SEARCH_UNAVAILABLE', 503, 'Invalid index status response.');
        return value;
      });
    },
  );
  app.post(
    '/api/v1/repos/:repoId/embeddings',
    routeOptions(30, 3_600_000, false),
    async (request, reply) => {
      const id = repoId(request);
      requireJson(request);
      const parsed = searchSnapshotSchema.safeParse(request.body);
      if (!parsed.success) throw invalid();
      return withSignal(request, reply, async (signal) => {
        const value = embeddingStatusResponseSchema.parse(
          await service.index({ repoId: id, ...parsed.data }, signal),
        );
        if (
          value.repoId !== id ||
          value.commitSha !== parsed.data.commitSha ||
          value.graphPersistedAt !== parsed.data.graphPersistedAt
        )
          throw error('SEARCH_SNAPSHOT_STALE', 409, 'Repository snapshot changed.');
        return value;
      });
    },
  );
  app.post(
    '/api/v1/repos/:repoId/search',
    routeOptions(60, 60_000, true),
    async (request, reply) => {
      const id = repoId(request);
      requireJson(request);
      const parsed = searchRequestSchema.safeParse(request.body);
      if (!parsed.success) throw invalid();
      return withSignal(request, reply, async (signal) => {
        const value = searchResponseSchema.parse(await service.search(id, parsed.data, signal));
        if (
          value.repoId !== id ||
          value.commitSha !== parsed.data.commitSha ||
          value.graphPersistedAt !== parsed.data.graphPersistedAt ||
          value.requestedMode !== parsed.data.mode ||
          value.results.length > parsed.data.limit
        )
          throw error('SEARCH_SNAPSHOT_STALE', 409, 'Repository snapshot changed.');
        return value;
      });
    },
  );
}
