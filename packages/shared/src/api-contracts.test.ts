import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  ACTIVE_REPOSITORY_STATUSES,
  GITHUB_PRECHECK_ERROR_CODES,
  REPOSITORY_STATUSES,
  TERMINAL_REPOSITORY_STATUSES,
  apiErrorEnvelopeSchema,
  createRepoBodySchema,
  createRepoResponseSchema,
  getJobParamsSchema,
  getJobResponseSchema,
  githubPrecheckErrorCodeSchema,
  healthResponseSchema,
  isActiveRepositoryStatus,
  isTerminalRepositoryStatus,
  repositoryStatusSchema,
  type ApiErrorEnvelope,
  type RepositoryStatus,
} from './api-contracts.js';

const REPO_ID = '11111111-1111-4111-8111-111111111111';
const JOB_ID = '22222222-2222-4222-8222-222222222222';

describe('packages/shared/src/api-contracts', () => {
  it('preserves the exact repository status tuple, order, active/terminal classifications, and lifecycle helpers', () => {
    expect(REPOSITORY_STATUSES).toEqual([
      'queued',
      'cloning',
      'parsing',
      'building_graph',
      'ready',
      'failed',
      'superseded',
    ]);
    expect(ACTIVE_REPOSITORY_STATUSES).toEqual([
      'queued',
      'cloning',
      'parsing',
      'building_graph',
      'ready',
    ]);
    expect(TERMINAL_REPOSITORY_STATUSES).toEqual(['ready', 'failed', 'superseded']);

    // 'ready' is intentionally both active (snapshot reuse) and terminal (polling completion)
    expect(isActiveRepositoryStatus('ready')).toBe(true);
    expect(isTerminalRepositoryStatus('ready')).toBe(true);

    const activeSet = new Set<RepositoryStatus>(ACTIVE_REPOSITORY_STATUSES);
    const terminalSet = new Set<RepositoryStatus>(TERMINAL_REPOSITORY_STATUSES);

    for (const status of REPOSITORY_STATUSES) {
      expect(repositoryStatusSchema.safeParse(status)).toEqual({
        success: true,
        data: status,
      });
      expect(isActiveRepositoryStatus(status)).toBe(activeSet.has(status));
      expect(isTerminalRepositoryStatus(status)).toBe(terminalSet.has(status));
    }

    expect(repositoryStatusSchema.safeParse('unknown_status').success).toBe(false);
    expect(repositoryStatusSchema.safeParse('').success).toBe(false);
  });

  it('validates POST /api/v1/repos request and response schemas with exact strictness and unknown-key behavior', () => {
    expect(
      createRepoBodySchema.safeParse({ githubUrl: 'https://github.com/pmndrs/zustand' }),
    ).toEqual({
      success: true,
      data: { githubUrl: 'https://github.com/pmndrs/zustand' },
    });

    // Strict request schema rejects empty URL, missing field, and any unknown key such as `sha`
    expect(createRepoBodySchema.safeParse({ githubUrl: '' }).success).toBe(false);
    expect(createRepoBodySchema.safeParse({}).success).toBe(false);
    expect(
      createRepoBodySchema.safeParse({
        githubUrl: 'https://github.com/pmndrs/zustand',
        sha: '9fed2eb2f3af672da9f7bf694b996df3831fc207',
      }).success,
    ).toBe(false);

    // Valid queued, verified-empty ready (202), reused ready (200), and in-flight responses
    for (const fixture of [
      { repoId: REPO_ID, jobId: JOB_ID, status: 'queued', reused: false },
      { repoId: REPO_ID, jobId: JOB_ID, status: 'ready', reused: false },
      { repoId: REPO_ID, jobId: JOB_ID, status: 'ready', reused: true },
      { repoId: REPO_ID, jobId: JOB_ID, status: 'parsing', reused: true },
    ] as const) {
      expect(createRepoResponseSchema.safeParse(fixture)).toEqual({
        success: true,
        data: fixture,
      });
    }

    // Non-strict response schema accepts input with unknown keys and strips them from parsed data
    const withExtra = createRepoResponseSchema.safeParse({
      repoId: REPO_ID,
      jobId: JOB_ID,
      status: 'ready',
      reused: true,
      extraMetadata: 'should-be-stripped',
    });
    expect(withExtra).toEqual({
      success: true,
      data: {
        repoId: REPO_ID,
        jobId: JOB_ID,
        status: 'ready',
        reused: true,
      },
    });
    if (withExtra.success) {
      expect('extraMetadata' in withExtra.data).toBe(false);
    }

    expect(
      createRepoResponseSchema.safeParse({
        repoId: 'not-a-uuid',
        jobId: JOB_ID,
        status: 'queued',
        reused: false,
      }).success,
    ).toBe(false);
    expect(
      createRepoResponseSchema.safeParse({
        repoId: REPO_ID,
        jobId: JOB_ID,
        status: 'invalid',
        reused: false,
      }).success,
    ).toBe(false);
    expect(
      createRepoResponseSchema.safeParse({
        repoId: REPO_ID,
        jobId: JOB_ID,
        status: 'ready',
        reused: 'true',
      }).success,
    ).toBe(false);
  });

  it('validates GET /api/v1/jobs/:jobId params and response structures including nested unknown-key stripping', () => {
    expect(getJobParamsSchema.safeParse({ jobId: JOB_ID })).toEqual({
      success: true,
      data: { jobId: JOB_ID },
    });

    // Non-strict params schema strips unknown keys
    const paramsWithExtra = getJobParamsSchema.safeParse({
      jobId: JOB_ID,
      extraParam: 'should-be-stripped',
    });
    expect(paramsWithExtra).toEqual({
      success: true,
      data: { jobId: JOB_ID },
    });
    if (paramsWithExtra.success) {
      expect('extraParam' in paramsWithExtra.data).toBe(false);
    }
    expect(getJobParamsSchema.safeParse({ jobId: 'bad-uuid' }).success).toBe(false);

    const activeJob = {
      jobId: JOB_ID,
      repoId: REPO_ID,
      status: 'parsing',
      progressPct: 45,
      stats: {
        fileCount: 49,
        skippedFilesCount: 90,
        emptyJsTs: false,
      },
    } as const;
    const parsedActive = getJobResponseSchema.safeParse(activeJob);
    expect(parsedActive).toEqual({
      success: true,
      data: activeJob,
    });
    if (parsedActive.success) {
      expect(parsedActive.data.error).toBeUndefined();
    }

    const verifiedEmptyReadyJob = {
      jobId: JOB_ID,
      repoId: REPO_ID,
      status: 'ready',
      progressPct: 100,
      stats: {
        fileCount: 0,
        skippedFilesCount: 12,
        emptyJsTs: true,
      },
    } as const;
    expect(getJobResponseSchema.safeParse(verifiedEmptyReadyJob)).toEqual({
      success: true,
      data: verifiedEmptyReadyJob,
    });

    const failedJob = {
      jobId: JOB_ID,
      repoId: REPO_ID,
      status: 'failed',
      progressPct: 30,
      stats: {
        fileCount: 0,
        skippedFilesCount: 0,
        emptyJsTs: false,
      },
      error: {
        code: 'JOB_TIMEOUT',
        message: 'Ingestion timed out before completion. Please try again.',
      },
    } as const;
    expect(getJobResponseSchema.safeParse(failedJob)).toEqual({
      success: true,
      data: failedJob,
    });

    const supersededJob = {
      jobId: JOB_ID,
      repoId: REPO_ID,
      status: 'superseded',
      progressPct: 100,
      stats: {
        fileCount: 49,
        skippedFilesCount: 0,
        emptyJsTs: false,
      },
    } as const;
    expect(getJobResponseSchema.safeParse(supersededJob)).toEqual({
      success: true,
      data: supersededJob,
    });

    // Non-strict job response and nested stats/error objects strip unknown properties
    const failedWithExtras = getJobResponseSchema.safeParse({
      ...failedJob,
      topLevelExtra: true,
      stats: {
        ...failedJob.stats,
        nestedStatsExtra: 'strip-me',
      },
      error: {
        ...failedJob.error,
        nestedErrorExtra: 'strip-me',
      },
    });
    expect(failedWithExtras).toEqual({
      success: true,
      data: failedJob,
    });
    if (failedWithExtras.success) {
      expect('topLevelExtra' in failedWithExtras.data).toBe(false);
      expect('nestedStatsExtra' in failedWithExtras.data.stats).toBe(false);
      expect(failedWithExtras.data.error).toBeDefined();
      if (failedWithExtras.data.error !== undefined) {
        expect('nestedErrorExtra' in failedWithExtras.data.error).toBe(false);
      }
    }

    // Rejects out-of-range progressPct, negative counts, non-integers, or null error
    expect(
      getJobResponseSchema.safeParse({
        ...activeJob,
        progressPct: 101,
      }).success,
    ).toBe(false);
    expect(
      getJobResponseSchema.safeParse({
        ...activeJob,
        progressPct: -1,
      }).success,
    ).toBe(false);
    expect(
      getJobResponseSchema.safeParse({
        ...activeJob,
        progressPct: 50.5,
      }).success,
    ).toBe(false);
    expect(
      getJobResponseSchema.safeParse({
        ...activeJob,
        stats: { ...activeJob.stats, fileCount: -1 },
      }).success,
    ).toBe(false);
    expect(
      getJobResponseSchema.safeParse({
        ...activeJob,
        error: null,
      }).success,
    ).toBe(false);
  });

  it('validates healthy and degraded GET /api/v1/health responses and strips unknown keys', () => {
    const healthy = {
      status: 'ok',
      db: 'ok',
      redis: 'ok',
      workerMode: 'external',
      uptimeSec: 0,
    } as const;
    expect(healthResponseSchema.safeParse(healthy)).toEqual({
      success: true,
      data: healthy,
    });

    const degraded = {
      status: 'degraded',
      db: 'error',
      redis: 'not_configured',
      workerMode: 'embedded',
      uptimeSec: 1234,
    } as const;
    expect(healthResponseSchema.safeParse(degraded)).toEqual({
      success: true,
      data: degraded,
    });

    const healthWithExtra = healthResponseSchema.safeParse({
      ...healthy,
      extraHealthField: 'strip-me',
    });
    expect(healthWithExtra).toEqual({
      success: true,
      data: healthy,
    });
    if (healthWithExtra.success) {
      expect('extraHealthField' in healthWithExtra.data).toBe(false);
    }

    expect(
      healthResponseSchema.safeParse({
        ...healthy,
        status: 'unhealthy',
      }).success,
    ).toBe(false);
    expect(
      healthResponseSchema.safeParse({
        ...healthy,
        uptimeSec: -5,
      }).success,
    ).toBe(false);
  });

  it('validates public API error envelopes, strips unknown outer/error keys while retaining details entries, and preserves all 7 GitHub precheck error codes', () => {
    expect(GITHUB_PRECHECK_ERROR_CODES).toEqual([
      'REPO_NOT_FOUND_OR_PRIVATE',
      'REPO_EMPTY',
      'REPO_BLOCKED',
      'REPO_TOO_LARGE',
      'FILE_LIMIT_EXCEEDED',
      'GITHUB_RATE_LIMITED',
      'GITHUB_UPSTREAM_ERROR',
    ]);

    for (const code of GITHUB_PRECHECK_ERROR_CODES) {
      expect(githubPrecheckErrorCodeSchema.safeParse(code)).toEqual({
        success: true,
        data: code,
      });
    }
    expect(githubPrecheckErrorCodeSchema.safeParse('RATE_LIMITED').success).toBe(false);

    // Minimal error envelope without details (assignable to readonly ApiErrorEnvelope)
    const minimalEnvelope: ApiErrorEnvelope = {
      error: {
        code: 'REPO_BLOCKED',
        message: 'Repository is unavailable for legal reasons (DMCA/takedown).',
      },
    };
    // Assignability in both directions is checked by workspace TypeScript.
    const interfaceAsSchema: z.infer<typeof apiErrorEnvelopeSchema> = minimalEnvelope;
    const schemaAsInterface: ApiErrorEnvelope = apiErrorEnvelopeSchema.parse(interfaceAsSchema);
    expect(schemaAsInterface).toEqual(minimalEnvelope);

    const parsedMinimal = apiErrorEnvelopeSchema.safeParse(minimalEnvelope);
    expect(parsedMinimal).toEqual({
      success: true,
      data: minimalEnvelope,
    });
    if (parsedMinimal.success) {
      expect(parsedMinimal.data.error.details).toBeUndefined();
    }

    // Error envelope with details retains arbitrary details keys while stripping unknown top-level & error keys
    const withExtras = apiErrorEnvelopeSchema.safeParse({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Request validation failed.',
        details: {
          issues: [{ path: '/githubUrl', message: 'Required' }],
          maxSupportedFiles: 500,
        },
        extraDiagnosticTag: 'strip-me',
      },
      requestId: 'req-123',
    });
    expect(withExtras).toEqual({
      success: true,
      data: {
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed.',
          details: {
            issues: [{ path: '/githubUrl', message: 'Required' }],
            maxSupportedFiles: 500,
          },
        },
      },
    });
    if (withExtras.success) {
      expect('requestId' in withExtras.data).toBe(false);
      expect('extraDiagnosticTag' in withExtras.data.error).toBe(false);
    }

    // Rejects malformed envelopes missing error.code, error.message, or with null details
    expect(apiErrorEnvelopeSchema.safeParse({ error: { code: 'ERR' } }).success).toBe(false);
    expect(
      apiErrorEnvelopeSchema.safeParse({
        error: { code: 'ERR', message: 'fail', details: null },
      }).success,
    ).toBe(false);
    expect(apiErrorEnvelopeSchema.safeParse({}).success).toBe(false);
  });
});
