import { z } from 'zod';

export const REPOSITORY_STATUSES = [
  'queued',
  'cloning',
  'parsing',
  'building_graph',
  'ready',
  'failed',
  'superseded',
] as const;

export type RepositoryStatus = (typeof REPOSITORY_STATUSES)[number];

export const repositoryStatusSchema = z.enum(REPOSITORY_STATUSES);

/**
 * Repository lifecycle statuses considered active for duplicate-submission lookup
 * and snapshot reuse. Includes `'ready'` because an active persisted-ready snapshot
 * is reused on subsequent submissions rather than re-queued.
 */
export const ACTIVE_REPOSITORY_STATUSES = [
  'queued',
  'cloning',
  'parsing',
  'building_graph',
  'ready',
] as const;

export type ActiveRepositoryStatus = (typeof ACTIVE_REPOSITORY_STATUSES)[number];

/**
 * Terminal repository lifecycle statuses for client job-polling termination.
 * Includes `'ready'` (ingestion finished; check `stats.emptyJsTs` for verified-empty
 * TS/JS repositories), `'failed'`, and `'superseded'`.
 */
export const TERMINAL_REPOSITORY_STATUSES = ['ready', 'failed', 'superseded'] as const;

export type TerminalRepositoryStatus = (typeof TERMINAL_REPOSITORY_STATUSES)[number];

export function isActiveRepositoryStatus(
  status: RepositoryStatus,
): status is ActiveRepositoryStatus {
  return (
    status === 'queued' ||
    status === 'cloning' ||
    status === 'parsing' ||
    status === 'building_graph' ||
    status === 'ready'
  );
}

export function isTerminalRepositoryStatus(
  status: RepositoryStatus,
): status is TerminalRepositoryStatus {
  return status === 'ready' || status === 'failed' || status === 'superseded';
}

export const GITHUB_PRECHECK_ERROR_CODES = [
  'REPO_NOT_FOUND_OR_PRIVATE',
  'REPO_EMPTY',
  'REPO_BLOCKED',
  'REPO_TOO_LARGE',
  'FILE_LIMIT_EXCEEDED',
  'GITHUB_RATE_LIMITED',
  'GITHUB_UPSTREAM_ERROR',
] as const;

export type GitHubPrecheckErrorCode = (typeof GITHUB_PRECHECK_ERROR_CODES)[number];

export const githubPrecheckErrorCodeSchema = z.enum(GITHUB_PRECHECK_ERROR_CODES);

export interface ApiErrorEnvelope {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly details?: Record<string, unknown>;
  };
}

export const apiErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});

// Strict object schema: public POST /api/v1/repos accepts ONLY { githubUrl } (no sha field)
export const createRepoBodySchema = z
  .object({
    githubUrl: z.string().min(1),
  })
  .strict();

export type CreateRepoBody = z.infer<typeof createRepoBodySchema>;

export const createRepoResponseSchema = z.object({
  repoId: z.uuid(),
  jobId: z.uuid(),
  status: z.enum(REPOSITORY_STATUSES),
  reused: z.boolean(),
});

export type CreateRepoResponse = z.infer<typeof createRepoResponseSchema>;

export const getJobParamsSchema = z.object({
  jobId: z.uuid(),
});

export type GetJobParams = z.infer<typeof getJobParamsSchema>;

export const getJobResponseSchema = z.object({
  jobId: z.uuid(),
  repoId: z.uuid(),
  status: z.enum(REPOSITORY_STATUSES),
  progressPct: z.number().int().min(0).max(100),
  stats: z.object({
    fileCount: z.number().int().nonnegative(),
    skippedFilesCount: z.number().int().nonnegative(),
    emptyJsTs: z.boolean(),
  }),
  error: z
    .object({
      code: z.string(),
      message: z.string(),
    })
    .optional(),
});

export type GetJobResponse = z.infer<typeof getJobResponseSchema>;

export const healthResponseSchema = z.object({
  status: z.enum(['ok', 'degraded']),
  db: z.enum(['ok', 'error']),
  redis: z.enum(['ok', 'error', 'not_configured']),
  workerMode: z.enum(['embedded', 'external']),
  uptimeSec: z.number().int().nonnegative(),
});

export type HealthResponse = z.infer<typeof healthResponseSchema>;
