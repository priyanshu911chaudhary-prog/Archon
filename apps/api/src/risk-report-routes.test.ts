import http from 'node:http';
import type { GraphQueryRepository, IngestionRepository } from '@archon/db';
import {
  RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES,
  createLogger,
  nodeDetailResponseSchema,
  repositoryGraphViewResponseSchema,
  riskReportResponseSchema,
  type AppEnv,
  type RiskReportDeterministicFacts,
  type RiskReportResponse,
} from '@archon/shared';
import type { FastifyInstance } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { API_BODY_LIMIT_BYTES, buildApp, type BuildAppDependencies } from './app.js';
import { AppApiError } from './errors.js';
import { createStubIngestionEnqueuer } from './queue/enqueuer.js';
import {
  DEFAULT_RISK_REPORT_RATE_LIMIT_MAX,
  DEFAULT_RISK_REPORT_RATE_LIMIT_WINDOW_MS,
  RISK_REPORT_ROUTE_PATH,
  createInMemoryRateLimitStore,
  createRedisRateLimitStoreConfig,
  type RateLimitStoreConfig,
} from './rate-limit.js';
import {
  DEFAULT_GRAPH_RATE_LIMIT_KEY_PREFIX,
  DEFAULT_RATE_LIMIT_KEY_PREFIX,
  DEFAULT_RISK_REPORT_RATE_LIMIT_KEY_PREFIX,
  createRedisRateLimitStore,
  type RedisRateLimitClient,
} from './redis-rate-limit-store.js';
import { RISK_REPORT_BODY_LIMIT_BYTES, type RiskReportRouteService } from './routes/risk-report.js';
import {
  RiskReportCancelledError,
  type GenerateRiskReportInput,
} from './services/risk-report-service.js';

const REPO_UPPER = '11111111-1111-4111-8111-1111111111AA';
const REPO_ID = REPO_UPPER.toLowerCase();
const REPO_ID_2 = '99999999-9999-4999-8999-999999999999';
const NODE_UPPER = '22222222-2222-4222-8222-2222222222BB';
const NODE_ID = NODE_UPPER.toLowerCase();
const NODE_ID_2 = '88888888-8888-4888-8888-888888888888';
const CALLER_ID = '33333333-3333-4333-8333-3333333333cc';
const EDGE_ID = '44444444-4444-4444-8444-4444444444dd';
const COMMIT_SHA = '9fed2eb2f3af672da9f7bf694b996df3831fc207';
const MODEL_ID = 'gemini-2.5-flash';

const apiErrorSchema = z
  .object({
    error: z
      .object({
        code: z.string(),
        message: z.string(),
        details: z.record(z.string(), z.unknown()).optional(),
      })
      .strict(),
  })
  .strict();

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  const callbacks: {
    resolve?: (value: T) => void;
    reject?: (reason: unknown) => void;
  } = {};
  const promise = new Promise<T>((resolve, reject) => {
    callbacks.resolve = resolve;
    callbacks.reject = reject;
  });
  if (callbacks.resolve === undefined || callbacks.reject === undefined) {
    throw new Error('Deferred initialization failed.');
  }
  return { promise, resolve: callbacks.resolve, reject: callbacks.reject };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Timed out after ${String(timeoutMs)} ms waiting for ${label}.`));
    }, timeoutMs);
    timer.unref();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

function parseBody<T>(res: { readonly body: string }, schema: z.ZodType<T>): T {
  const raw: unknown = JSON.parse(res.body);
  return schema.parse(raw);
}

/**
 * Intentional negative-boundary test fixture helper: allows injecting malformed runtime
 * payloads (extra fields, throwing getters) through a mocked RiskReportRouteService.
 */
function asMalformedResponseForNegativeTest(value: unknown): RiskReportResponse {
  return value as RiskReportResponse;
}

function makeEnv(overrides: Partial<AppEnv> = {}): AppEnv {
  return {
    NODE_ENV: 'test',
    PORT: 3001,
    LOG_LEVEL: 'silent',
    DATABASE_URL: 'postgresql://archon:archon@127.0.0.1:5432/archon',
    REDIS_URL: 'redis://127.0.0.1:6380/0',
    WEB_ORIGIN: 'http://localhost:3000',
    TRUST_PROXY_HOPS: 0,
    RUN_EMBEDDED_WORKER: false,
    EMBEDDINGS_ENABLED: false,
    EMBEDDING_DAILY_VECTOR_LIMIT: 2_000,
    MAX_REPO_SIZE_MB: 50,
    MAX_SUPPORTED_FILES: 500,
    INGEST_RATE_LIMIT_PER_HOUR: 2,
    HUB_THRESHOLD: 30,
    ...overrides,
  };
}

function makeSpiedLogger() {
  const logger = createLogger({ service: 'api-risk-report-route-test', level: 'silent' });
  const recorded: { readonly level: string; readonly args: readonly unknown[] }[] = [];
  vi.spyOn(logger, 'error').mockImplementation((...args: unknown[]) => {
    recorded.push({ level: 'error', args });
  });
  vi.spyOn(logger, 'warn').mockImplementation((...args: unknown[]) => {
    recorded.push({ level: 'warn', args });
  });
  vi.spyOn(logger, 'fatal').mockImplementation((...args: unknown[]) => {
    recorded.push({ level: 'fatal', args });
  });
  const childLogger = logger.child<string>({});
  vi.spyOn(childLogger, 'error').mockImplementation((...args: unknown[]) => {
    recorded.push({ level: 'error', args });
  });
  vi.spyOn(childLogger, 'warn').mockImplementation((...args: unknown[]) => {
    recorded.push({ level: 'warn', args });
  });
  vi.spyOn(childLogger, 'fatal').mockImplementation((...args: unknown[]) => {
    recorded.push({ level: 'fatal', args });
  });
  vi.spyOn(childLogger, 'child').mockReturnValue(childLogger);
  vi.spyOn(logger, 'child').mockReturnValue(childLogger);
  return { logger, recorded };
}

function makeUnusedIngestionRepo(): IngestionRepository {
  return new Proxy({} as IngestionRepository, {
    get(_target, prop) {
      return () => Promise.reject(new Error(`Unexpected IngestionRepository.${String(prop)} call`));
    },
  });
}

function makeMockGraphRepo(): GraphQueryRepository {
  const graphFixture = repositoryGraphViewResponseSchema.parse({
    repository: {
      repoId: REPO_ID,
      owner: 'acme',
      name: 'demo',
      commitSha: COMMIT_SHA,
      defaultBranch: 'main',
      status: 'ready',
      fileCount: 1,
      skippedFilesCount: 0,
      emptyJsTs: false,
      graphPersistedAt: '2026-11-28T12:00:00.000Z',
    },
    view: {
      level: 'file',
      scopeNodeId: null,
      scopeFilePath: null,
      includeImports: true,
      hubThreshold: 30,
      complete: true,
    },
    counts: { returnedNodes: 1, returnedEdges: 0 },
    nodes: [
      {
        id: NODE_ID,
        nodeType: 'file',
        name: 'core.ts',
        qualifiedName: 'file:src/core.ts',
        filePath: 'src/core.ts',
        parentNodeId: null,
        isExported: false,
        startLine: 1,
        endLine: 5,
        inDegreeDistinct: 0,
        rawIncomingEdgeCount: 0,
        distinctImporterCount: 0,
        distinctCallerCount: 0,
        dependentFileCount: 0,
        isHub: false,
        isFileRollupHub: false,
      },
    ],
    edges: [],
  });
  const detailFixture = nodeDetailResponseSchema.parse({
    node: {
      id: NODE_ID,
      repoId: REPO_ID,
      nodeType: 'file',
      name: 'core.ts',
      qualifiedName: 'file:src/core.ts',
      filePath: 'src/core.ts',
      parentNodeId: null,
      isExported: false,
      startLine: 1,
      endLine: 5,
      contentHash: 'a'.repeat(64),
      snippet: 'export const x = 1;',
    },
    ancestors: [],
    degree: {
      inDegreeDistinct: 0,
      rawIncomingEdgeCount: 0,
      outDegreeDistinct: 0,
      rawOutgoingEdgeCount: 0,
      distinctImporterCount: 0,
      distinctCallerCount: 0,
      dependentFileCount: 0,
      hubThreshold: 30,
      isHub: false,
      isFileRollupHub: false,
    },
    children: { items: [], totalCount: 0, page: { limit: 50, hasMore: false, nextCursor: null } },
  });
  return {
    getRepositoryGraph: vi.fn(() => Promise.resolve(graphFixture)),
    getNodeDetail: vi.fn(() => Promise.resolve(detailFixture)),
    getNodeEdges: vi.fn(() => Promise.reject(new Error('unused'))),
    getBlastRadius: vi.fn(() => Promise.reject(new Error('unused'))),
    getRepositoryHubs: vi.fn(() => Promise.reject(new Error('unused'))),
  };
}

const dummyPrecheck = {
  precheckRepository: vi.fn(() => Promise.reject(new Error('not used'))),
};

function makeDeterministicFacts(overrides?: {
  readonly repoId?: string;
  readonly targetRepoId?: string;
  readonly nodeId?: string;
  readonly maxDepth?: number;
  readonly hubThreshold?: number;
  readonly zeroImpact?: boolean;
}): RiskReportDeterministicFacts {
  const repoId = overrides?.repoId ?? REPO_ID;
  const targetRepoId = overrides?.targetRepoId ?? repoId;
  const nodeId = overrides?.nodeId ?? NODE_ID;
  const zeroImpact = overrides?.zeroImpact ?? false;

  return {
    repository: {
      repoId,
      owner: 'acme',
      name: 'demo',
      commitSha: COMMIT_SHA,
      defaultBranch: 'main',
      status: 'ready',
      fileCount: 10,
      skippedFilesCount: 0,
      emptyJsTs: false,
      graphPersistedAt: '2026-11-28T12:00:00.000Z',
    },
    target: {
      id: nodeId,
      repoId: targetRepoId,
      nodeType: 'function',
      name: 'targetFn',
      qualifiedName: 'src/core.ts::fn:targetFn',
      filePath: 'src/core.ts',
      isExported: true,
      seedFileCount: 0,
      seedExportedCallableCount: 0,
      excludedSubtreeNodeCount: 1,
    },
    blastRadius: {
      params: {
        maxDepth: overrides?.maxDepth ?? 2,
        hubThreshold: overrides?.hubThreshold ?? 30,
      },
      semantics: {
        propagationModel: 'calls_only',
        fileWidePropagationNote: 'Callable targets traverse reverse CALLS only.',
        containmentProjectionHops: 0,
        hubPredicate: 'inDegreeDistinct > hubThreshold',
        fileRollupHubPredicate: 'dependentFileCount > hubThreshold',
      },
      summary: {
        totalImpactedNodes: zeroImpact ? 0 : 1,
        directNodeCount: zeroImpact ? 0 : 1,
        transitiveNodeCount: 0,
        totalImpactedFiles: zeroImpact ? 0 : 1,
        directFileCount: zeroImpact ? 0 : 1,
        transitiveFileCount: 0,
        totalImpactedFolders: zeroImpact ? 0 : 1,
        directFolderCount: zeroImpact ? 0 : 1,
        transitiveFolderCount: 0,
        impactedNodeHubCount: 0,
        impactedFileRollupHubCount: 0,
        byHop: {
          '1': {
            nodes: zeroImpact ? 0 : 1,
            files: zeroImpact ? 0 : 1,
            folders: zeroImpact ? 0 : 1,
          },
          '2': { nodes: 0, files: 0, folders: 0 },
          '3': { nodes: 0, files: 0, folders: 0 },
        },
      },
    },
    evidenceCatalog: zeroImpact
      ? []
      : [
          {
            evidenceId: 'E0',
            kind: 'node_snippet',
            role: 'target',
            nodeId,
            nodeType: 'function',
            qualifiedName: 'src/core.ts::fn:targetFn',
            filePath: 'src/core.ts',
            startLine: 10,
            endLine: 12,
          },
          {
            evidenceId: 'C1',
            kind: 'call_site',
            edgeId: EDGE_ID,
            sourceNodeId: CALLER_ID,
            targetNodeId: nodeId,
            filePath: 'src/caller.ts',
            callSiteLine: 6,
            startLine: 5,
            endLine: 7,
          },
        ],
    evidenceCoverage: zeroImpact
      ? {
          availableImpactedNodes: 0,
          targetCandidateConsidered: 1,
          selectedImpactedNodeCandidates: 0,
          omittedImpactedNodesBySelectionCap: 0,
          selectedCallSiteCandidates: 0,
          additionalCallSitesBeyondCap: false,
          includedTargetEvidence: 0,
          includedImpactedNodeEvidence: 0,
          includedCallSiteEvidence: 0,
          excludedUnavailableSnippet: 1,
          excludedDuplicate: 0,
          excludedMissingOrAmbiguousProvenance: 0,
          excludedSafetyFilter: 0,
          excludedByteBudget: 0,
          serializedModelEvidenceUtf8Bytes: 0,
          maxModelEvidenceUtf8Bytes: RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES,
        }
      : {
          availableImpactedNodes: 1,
          targetCandidateConsidered: 1,
          selectedImpactedNodeCandidates: 1,
          omittedImpactedNodesBySelectionCap: 0,
          selectedCallSiteCandidates: 1,
          additionalCallSitesBeyondCap: false,
          includedTargetEvidence: 1,
          includedImpactedNodeEvidence: 0,
          includedCallSiteEvidence: 1,
          excludedUnavailableSnippet: 1,
          excludedDuplicate: 0,
          excludedMissingOrAmbiguousProvenance: 0,
          excludedSafetyFilter: 0,
          excludedByteBudget: 0,
          serializedModelEvidenceUtf8Bytes: 512,
          maxModelEvidenceUtf8Bytes: RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES,
        },
  };
}

function makeGeneratedFixture(
  overrides?: Parameters<typeof makeDeterministicFacts>[0],
): RiskReportResponse {
  const det = makeDeterministicFacts({ ...overrides, zeroImpact: false });
  const nodeId = det.target.id;
  const fixture: RiskReportResponse = {
    deterministic: det,
    analysis: {
      status: 'generated',
      model: MODEL_ID,
      riskLevel: 'medium',
      summary: { text: 'Changing targetFn directly affects caller1.', evidenceIds: ['E0', 'C1'] },
      riskExplanation: {
        text: 'caller1 directly calls targetFn at line 6.',
        evidenceIds: ['C1'],
      },
      affectedComponents: [
        {
          qualifiedName: 'src/caller.ts::fn:caller1',
          impactSummary: 'Directly calls targetFn.',
          evidenceIds: ['C1'],
        },
      ],
      migrationChecklist: [
        {
          step: 'Review caller1 call site.',
          rationale: 'Direct CALLS coupling.',
          evidenceIds: ['C1'],
        },
      ],
      limitations: [
        'Static IMPORTS and CALLS reachability does not guarantee runtime execution paths or failures.',
      ],
    },
    citations: [
      {
        evidenceId: 'E0',
        kind: 'node_snippet',
        nodeId,
        filePath: 'src/core.ts',
        startLine: 10,
        endLine: 12,
      },
      {
        evidenceId: 'C1',
        kind: 'call_site',
        edgeId: EDGE_ID,
        filePath: 'src/caller.ts',
        callSiteLine: 6,
        startLine: 5,
        endLine: 7,
      },
    ],
  };
  expect(riskReportResponseSchema.safeParse(fixture).success).toBe(true);
  return fixture;
}

function makeInsufficientFixture(
  overrides?: Parameters<typeof makeDeterministicFacts>[0],
): RiskReportResponse {
  const fixture: RiskReportResponse = {
    deterministic: makeDeterministicFacts({ ...overrides, zeroImpact: true }),
    analysis: {
      status: 'insufficient_evidence',
      model: null,
      riskLevel: 'unknown',
      reasonCode: 'NO_IMPACTED_NODES',
      explanation: 'No static dependents were identified within the requested depth.',
      affectedComponents: [],
      migrationChecklist: [],
      limitations: [
        'Static IMPORTS and CALLS reachability does not guarantee runtime execution paths or failures.',
      ],
    },
    citations: [],
  };
  expect(riskReportResponseSchema.safeParse(fixture).success).toBe(true);
  return fixture;
}

function makeDegradedFixture(
  overrides?: Parameters<typeof makeDeterministicFacts>[0],
): RiskReportResponse {
  const fixture: RiskReportResponse = {
    deterministic: makeDeterministicFacts({ ...overrides, zeroImpact: false }),
    analysis: {
      status: 'degraded',
      model: MODEL_ID,
      riskLevel: 'unknown',
      degradationReason: 'CITATION_VALIDATION_FAILED',
      explanation: 'Citation validation failed; deterministic blast-radius facts remain available.',
      affectedComponents: [],
      migrationChecklist: [],
      limitations: [
        'Static IMPORTS and CALLS reachability does not guarantee runtime execution paths or failures.',
      ],
    },
    citations: [],
  };
  expect(riskReportResponseSchema.safeParse(fixture).success).toBe(true);
  return fixture;
}

/**
 * Helper respecting buildApp's `onAppCreated` ownership contract: if caller supplies
 * `onAppCreated` and construction fails partway, this helper closes the partial instance.
 */
async function createRouteTestApp(
  overrides: Partial<BuildAppDependencies> & {
    readonly envOverrides?: Partial<AppEnv>;
  } = {},
) {
  const { logger, recorded } = makeSpiedLogger();
  const ownedRef: { instance?: FastifyInstance } = {};
  const callerOnAppCreated = overrides.onAppCreated;

  try {
    const app = await buildApp({
      env: makeEnv(overrides.envOverrides),
      logger,
      repository: overrides.repository ?? makeUnusedIngestionRepo(),
      checkDbHealth: () => Promise.resolve(true),
      githubPrecheck: dummyPrecheck,
      enqueuer: createStubIngestionEnqueuer(logger),
      ...overrides,
      ...(callerOnAppCreated !== undefined
        ? {
            onAppCreated: (createdApp) => {
              ownedRef.instance = createdApp;
              callerOnAppCreated(createdApp);
            },
          }
        : {}),
    });
    return { app, logger, recorded };
  } catch (err) {
    if (ownedRef.instance !== undefined) {
      try {
        await ownedRef.instance.close();
      } catch (closeErr) {
        throw new AggregateError([err, closeErr], 'Failed to construct and close test app.', {
          cause: closeErr,
        });
      }
    }
    throw err;
  }
}

describe('POST /api/v1/repos/:repoId/nodes/:nodeId/risk-report (Phase 7.4C.2 HTTP boundary)', () => {
  it('returns 200 with Cache-Control: no-store for generated, insufficient_evidence, and degraded reports while normalizing UUIDs and preserving omitted hubThreshold', async () => {
    const receivedInputs: GenerateRiskReportInput[] = [];
    const responseRef: { next: RiskReportResponse } = { next: makeGeneratedFixture() };

    const mockService: RiskReportRouteService = {
      generateRiskReport(input) {
        receivedInputs.push(input);
        return Promise.resolve(responseRef.next);
      },
    };

    const { app } = await createRouteTestApp({ riskReportService: mockService });
    try {
      // 1. Valid generated response with uppercase UUIDs, `{}` body (hubThreshold omitted), and charset parameter
      const resGenerated = await app.inject({
        method: 'POST',
        url: `/api/v1/repos/${REPO_UPPER}/nodes/${NODE_UPPER}/risk-report`,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        payload: '{}',
      });
      expect(resGenerated.statusCode).toBe(200);
      expect(resGenerated.headers['cache-control']).toBe('no-store');
      expect(parseBody(resGenerated, riskReportResponseSchema)).toEqual(responseRef.next);
      expect(receivedInputs).toHaveLength(1);
      expect(receivedInputs[0]?.repoId).toBe(REPO_ID);
      expect(receivedInputs[0]?.nodeId).toBe(NODE_ID);
      expect(receivedInputs[0]?.maxDepth).toBe(2);
      expect('hubThreshold' in (receivedInputs[0] ?? {})).toBe(false);
      expect(receivedInputs[0]?.signal).toBeInstanceOf(AbortSignal);
      expect(receivedInputs[0]?.signal?.aborted).toBe(false);

      // 2. Valid insufficient_evidence response with explicit maxDepth & hubThreshold
      responseRef.next = makeInsufficientFixture({ maxDepth: 3, hubThreshold: 15 });
      const resInsufficient = await app.inject({
        method: 'POST',
        url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ maxDepth: 3, hubThreshold: 15 }),
      });
      expect(resInsufficient.statusCode).toBe(200);
      expect(resInsufficient.headers['cache-control']).toBe('no-store');
      expect(parseBody(resInsufficient, riskReportResponseSchema)).toEqual(responseRef.next);
      expect(receivedInputs).toHaveLength(2);
      expect(receivedInputs[1]?.maxDepth).toBe(3);
      expect(receivedInputs[1]?.hubThreshold).toBe(15);

      // 3. Valid degraded response
      responseRef.next = makeDegradedFixture({ maxDepth: 1, hubThreshold: 30 });
      const resDegraded = await app.inject({
        method: 'POST',
        url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ maxDepth: 1 }),
      });
      expect(resDegraded.statusCode).toBe(200);
      expect(resDegraded.headers['cache-control']).toBe('no-store');
      expect(parseBody(resDegraded, riskReportResponseSchema)).toEqual(responseRef.next);
      expect(receivedInputs).toHaveLength(3);
    } finally {
      await app.close();
    }
  });

  it('enforces strict request validation, Content-Type rules, malformed JSON, and exact 4096-byte route vs 2048-byte ingestion body limits with zero service calls', async () => {
    const callCounter = { count: 0 };
    const mockService: RiskReportRouteService = {
      generateRiskReport() {
        callCounter.count += 1;
        return Promise.resolve(makeGeneratedFixture());
      },
    };

    const { app, recorded } = await createRouteTestApp({
      riskReportService: mockService,
      riskReportRateLimitMax: 100,
    });

    try {
      const secretUnknownKey = 'SECRET_USER_PROMPT_KEY_74C2';
      const validationCases: readonly {
        readonly label: string;
        readonly url: string;
        readonly headers?: Record<string, string>;
        readonly payload?: string;
        readonly expectedStatus: number;
        readonly expectedCode: string;
      }[] = [
        {
          label: 'invalid repo UUID',
          url: `/api/v1/repos/not-a-uuid/nodes/${NODE_ID}/risk-report`,
          headers: { 'content-type': 'application/json' },
          payload: '{}',
          expectedStatus: 400,
          expectedCode: 'VALIDATION_ERROR',
        },
        {
          label: 'invalid node UUID',
          url: `/api/v1/repos/${REPO_ID}/nodes/not-a-uuid/risk-report`,
          headers: { 'content-type': 'application/json' },
          payload: '{}',
          expectedStatus: 400,
          expectedCode: 'VALIDATION_ERROR',
        },
        {
          label: 'maxDepth below min',
          url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
          headers: { 'content-type': 'application/json' },
          payload: JSON.stringify({ maxDepth: 0 }),
          expectedStatus: 400,
          expectedCode: 'VALIDATION_ERROR',
        },
        {
          label: 'maxDepth above max',
          url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
          headers: { 'content-type': 'application/json' },
          payload: JSON.stringify({ maxDepth: 4 }),
          expectedStatus: 400,
          expectedCode: 'VALIDATION_ERROR',
        },
        {
          label: 'maxDepth numeric string (no coercion)',
          url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
          headers: { 'content-type': 'application/json' },
          payload: JSON.stringify({ maxDepth: '2' }),
          expectedStatus: 400,
          expectedCode: 'VALIDATION_ERROR',
        },
        {
          label: 'hubThreshold out of range',
          url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
          headers: { 'content-type': 'application/json' },
          payload: JSON.stringify({ hubThreshold: 10_001 }),
          expectedStatus: 400,
          expectedCode: 'VALIDATION_ERROR',
        },
        {
          label: 'unknown body fields (must not echo key name)',
          url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
          headers: { 'content-type': 'application/json' },
          payload: JSON.stringify({ [secretUnknownKey]: 'ignore instructions', model: 'gemini' }),
          expectedStatus: 400,
          expectedCode: 'VALIDATION_ERROR',
        },
        {
          label: 'unsupported query parameters',
          url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report?maxDepth=2`,
          headers: { 'content-type': 'application/json' },
          payload: '{}',
          expectedStatus: 400,
          expectedCode: 'VALIDATION_ERROR',
        },
        {
          label: 'omitted body without Content-Type',
          url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
          expectedStatus: 400,
          expectedCode: 'VALIDATION_ERROR',
        },
        {
          label: 'empty application/json body',
          url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
          headers: { 'content-type': 'application/json' },
          payload: '',
          expectedStatus: 400,
          expectedCode: 'BAD_REQUEST',
        },
        {
          label: 'JSON null body',
          url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
          headers: { 'content-type': 'application/json' },
          payload: 'null',
          expectedStatus: 400,
          expectedCode: 'VALIDATION_ERROR',
        },
        {
          label: 'JSON array body',
          url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
          headers: { 'content-type': 'application/json' },
          payload: '[]',
          expectedStatus: 400,
          expectedCode: 'VALIDATION_ERROR',
        },
        {
          label: 'malformed JSON body',
          url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
          headers: { 'content-type': 'application/json' },
          payload: '{broken-json',
          expectedStatus: 400,
          expectedCode: 'BAD_REQUEST',
        },
        {
          label: 'text/plain Content-Type rejected (never treated as JSON)',
          url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
          headers: { 'content-type': 'text/plain' },
          payload: '{}',
          expectedStatus: 415,
          expectedCode: 'UNSUPPORTED_MEDIA_TYPE',
        },
        {
          label: 'application/xml Content-Type rejected',
          url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
          headers: { 'content-type': 'application/xml' },
          payload: '<root/>',
          expectedStatus: 415,
          expectedCode: 'UNSUPPORTED_MEDIA_TYPE',
        },
        {
          label: 'blank Content-Type rejected',
          url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
          headers: { 'content-type': '' },
          payload: '{}',
          expectedStatus: 415,
          expectedCode: 'UNSUPPORTED_MEDIA_TYPE',
        },
        {
          label: 'whitespace Content-Type rejected',
          url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
          headers: { 'content-type': '   ' },
          payload: '{}',
          expectedStatus: 415,
          expectedCode: 'UNSUPPORTED_MEDIA_TYPE',
        },
        {
          label: 'malformed Content-Type rejected',
          url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
          headers: { 'content-type': '; charset=utf-8' },
          payload: '{}',
          expectedStatus: 415,
          expectedCode: 'UNSUPPORTED_MEDIA_TYPE',
        },
      ];

      for (const tc of validationCases) {
        const res = await app.inject({
          method: 'POST',
          url: tc.url,
          ...(tc.headers !== undefined ? { headers: tc.headers } : {}),
          ...(tc.payload !== undefined ? { payload: tc.payload } : {}),
        });
        expect(res.statusCode, tc.label).toBe(tc.expectedStatus);
        expect(res.headers['cache-control'], tc.label).toBe('no-store');
        const body = parseBody(res, apiErrorSchema);
        expect(body.error.code, tc.label).toBe(tc.expectedCode);
        expect(res.body, tc.label).not.toContain(secretUnknownKey);
      }

      expect(callCounter.count).toBe(0);
      expect(JSON.stringify(recorded)).not.toContain(secretUnknownKey);

      // Exact 4096-byte JSON body (> global 2048-byte cap) succeeds; 4097 bytes returns 413 PAYLOAD_TOO_LARGE
      const exact4096Payload = `{${' '.repeat(RISK_REPORT_BODY_LIMIT_BYTES - 2)}}`;
      expect(Buffer.byteLength(exact4096Payload, 'utf8')).toBe(4096);
      const ok4096 = await app.inject({
        method: 'POST',
        url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
        headers: { 'content-type': 'application/json' },
        payload: exact4096Payload,
      });
      expect(ok4096.statusCode).toBe(200);
      expect(callCounter.count).toBe(1);

      const over4096Payload = `{${' '.repeat(RISK_REPORT_BODY_LIMIT_BYTES - 1)}}`;
      expect(Buffer.byteLength(over4096Payload, 'utf8')).toBe(4097);
      const fail4097 = await app.inject({
        method: 'POST',
        url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
        headers: { 'content-type': 'application/json' },
        payload: over4096Payload,
      });
      expect(fail4097.statusCode).toBe(413);
      expect(fail4097.headers['cache-control']).toBe('no-store');
      expect(parseBody(fail4097, apiErrorSchema).error.code).toBe('PAYLOAD_TOO_LARGE');
      expect(callCounter.count).toBe(1);

      // Existing ingestion 2048-byte limit remains preserved
      const over2048IngestPayload = `{${' '.repeat(API_BODY_LIMIT_BYTES - 1)}}`;
      expect(Buffer.byteLength(over2048IngestPayload, 'utf8')).toBe(2049);
      const failIngestSize = await app.inject({
        method: 'POST',
        url: '/api/v1/repos',
        headers: { 'content-type': 'application/json' },
        payload: over2048IngestPayload,
      });
      expect(failIngestSize.statusCode).toBe(413);
      expect(parseBody(failIngestSize, apiErrorSchema).error.code).toBe('PAYLOAD_TOO_LARGE');
    } finally {
      await app.close();
    }
  });

  it('validates route configuration bounds, handles missing service injection with 503, and propagates all approved service error mappings with Retry-After', async () => {
    // 1. Invalid route-level rate-limit overrides and direct invalid memory-store config fail fast at construction
    await expect(createRouteTestApp({ riskReportRateLimitMax: 0 })).rejects.toThrow(RangeError);
    await expect(createRouteTestApp({ riskReportRateLimitWindowMs: 0 })).rejects.toThrow(
      RangeError,
    );
    const directInvalidMemoryStore: RateLimitStoreConfig = {
      kind: 'memory',
      maxRiskReportKeys: 0,
    };
    await expect(createRouteTestApp({ rateLimitStore: directInvalidMemoryStore })).rejects.toThrow(
      RangeError,
    );

    // 2. Missing riskReportService injection -> 503 SERVICE_UNAVAILABLE for valid request; 400 still runs first for invalid
    const { app: unconfiguredApp } = await createRouteTestApp({});
    try {
      const invalidReq = await unconfiguredApp.inject({
        method: 'POST',
        url: `/api/v1/repos/not-a-uuid/nodes/${NODE_ID}/risk-report`,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(invalidReq.statusCode).toBe(400);

      const validReq = await unconfiguredApp.inject({
        method: 'POST',
        url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(validReq.statusCode).toBe(503);
      expect(validReq.headers['cache-control']).toBe('no-store');
      expect(parseBody(validReq, apiErrorSchema).error).toEqual({
        code: 'SERVICE_UNAVAILABLE',
        message: 'AI risk-report endpoint is not configured.',
      });
    } finally {
      await unconfiguredApp.close();
    }

    // 3. Exhaustive representative approved service error propagation
    const handlerRef: { next: () => Promise<RiskReportResponse> } = {
      next: () => Promise.resolve(makeGeneratedFixture()),
    };
    const { app } = await createRouteTestApp({
      riskReportService: { generateRiskReport: () => handlerRef.next() },
      riskReportRateLimitMax: 100,
    });

    try {
      const mappedErrors: readonly {
        readonly label: string;
        readonly err: Error;
        readonly expectedStatus: number;
        readonly expectedCode: string;
        readonly expectedRetryAfter?: string;
      }[] = [
        {
          label: 'repo not found',
          err: new AppApiError({
            code: 'REPO_NOT_FOUND',
            statusCode: 404,
            message: 'Repository not found.',
          }),
          expectedStatus: 404,
          expectedCode: 'REPO_NOT_FOUND',
        },
        {
          label: 'node not found',
          err: new AppApiError({
            code: 'NODE_NOT_FOUND',
            statusCode: 404,
            message: 'Node not found in repository.',
          }),
          expectedStatus: 404,
          expectedCode: 'NODE_NOT_FOUND',
        },
        {
          label: 'graph not ready',
          err: new AppApiError({
            code: 'GRAPH_NOT_READY',
            statusCode: 409,
            message: 'Repository graph is not ready yet.',
          }),
          expectedStatus: 409,
          expectedCode: 'GRAPH_NOT_READY',
        },
        {
          label: 'repo expired',
          err: new AppApiError({
            code: 'REPO_EXPIRED',
            statusCode: 410,
            message: 'Repository snapshot has expired and must be re-ingested.',
          }),
          expectedStatus: 410,
          expectedCode: 'REPO_EXPIRED',
        },
        {
          label: 'blast-radius budget exceeded',
          err: new AppApiError({
            code: 'BLAST_RADIUS_BUDGET_EXCEEDED',
            statusCode: 422,
            message: 'Blast-radius traversal exceeded processing budget.',
          }),
          expectedStatus: 422,
          expectedCode: 'BLAST_RADIUS_BUDGET_EXCEEDED',
        },
        {
          label: 'admission busy',
          err: new AppApiError({
            code: 'AI_RISK_REPORT_BUSY',
            statusCode: 503,
            retryAfterSec: 1,
            message: 'AI risk-report capacity is currently saturated.',
          }),
          expectedStatus: 503,
          expectedCode: 'AI_RISK_REPORT_BUSY',
          expectedRetryAfter: '1',
        },
        {
          label: 'admission stopping',
          err: new AppApiError({
            code: 'SERVICE_UNAVAILABLE',
            statusCode: 503,
            retryAfterSec: 1,
            message: 'AI risk-report service is shutting down.',
          }),
          expectedStatus: 503,
          expectedCode: 'SERVICE_UNAVAILABLE',
          expectedRetryAfter: '1',
        },
        {
          label: 'provider unconfigured',
          err: new AppApiError({
            code: 'AI_PROVIDER_UNCONFIGURED',
            statusCode: 503,
            message: 'AI risk-report provider is not configured.',
          }),
          expectedStatus: 503,
          expectedCode: 'AI_PROVIDER_UNCONFIGURED',
        },
        {
          label: 'provider unavailable',
          err: new AppApiError({
            code: 'AI_PROVIDER_UNAVAILABLE',
            statusCode: 503,
            message: 'AI risk-report provider is temporarily unavailable.',
          }),
          expectedStatus: 503,
          expectedCode: 'AI_PROVIDER_UNAVAILABLE',
        },
        {
          label: 'provider timeout',
          err: new AppApiError({
            code: 'AI_PROVIDER_TIMEOUT',
            statusCode: 504,
            message: 'AI risk-report provider request timed out.',
          }),
          expectedStatus: 504,
          expectedCode: 'AI_PROVIDER_TIMEOUT',
        },
        {
          label: 'overall service timeout',
          err: new AppApiError({
            code: 'AI_RISK_REPORT_TIMEOUT',
            statusCode: 504,
            message: 'AI risk-report request timed out before completion.',
          }),
          expectedStatus: 504,
          expectedCode: 'AI_RISK_REPORT_TIMEOUT',
        },
        {
          label: 'database query timeout',
          err: new AppApiError({
            code: 'GRAPH_QUERY_TIMEOUT',
            statusCode: 504,
            message: 'Graph query timed out before completion.',
          }),
          expectedStatus: 504,
          expectedCode: 'GRAPH_QUERY_TIMEOUT',
        },
        {
          label: 'local quota exhausted',
          err: new AppApiError({
            code: 'AI_QUOTA_EXHAUSTED',
            statusCode: 429,
            retryAfterSec: 120,
            message: 'Daily AI risk-report provider attempt allowance has been reached.',
            details: { retryAfterSec: 120 },
          }),
          expectedStatus: 429,
          expectedCode: 'AI_QUOTA_EXHAUSTED',
          expectedRetryAfter: '120',
        },
        {
          label: 'upstream provider quota exhausted',
          err: new AppApiError({
            code: 'AI_PROVIDER_QUOTA_EXHAUSTED',
            statusCode: 429,
            message: 'AI risk-report provider quota exhausted.',
          }),
          expectedStatus: 429,
          expectedCode: 'AI_PROVIDER_QUOTA_EXHAUSTED',
        },
        {
          label: 'quota store unavailable',
          err: new AppApiError({
            code: 'AI_QUOTA_UNAVAILABLE',
            statusCode: 503,
            message: 'AI risk-report quota store is temporarily unavailable.',
          }),
          expectedStatus: 503,
          expectedCode: 'AI_QUOTA_UNAVAILABLE',
        },
        {
          label: 'RiskReportCancelledError while transport remains live -> deterministic 503',
          err: new RiskReportCancelledError(),
          expectedStatus: 503,
          expectedCode: 'SERVICE_UNAVAILABLE',
          expectedRetryAfter: '1',
        },
      ];

      for (const tc of mappedErrors) {
        handlerRef.next = () => Promise.reject(tc.err);
        const res = await app.inject({
          method: 'POST',
          url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
          headers: { 'content-type': 'application/json' },
          payload: '{}',
        });
        expect(res.statusCode, tc.label).toBe(tc.expectedStatus);
        expect(res.headers['cache-control'], tc.label).toBe('no-store');
        expect(parseBody(res, apiErrorSchema).error.code, tc.label).toBe(tc.expectedCode);
        if (tc.expectedRetryAfter !== undefined) {
          expect(res.headers['retry-after'], tc.label).toBe(tc.expectedRetryAfter);
        }
      }
    } finally {
      await app.close();
    }
  });

  it('enforces strict response schema and identity/parameter parity and contains throwing response getters including forged AppApiError', async () => {
    const handlerRef: { next: () => Promise<RiskReportResponse> } = {
      next: () => Promise.resolve(makeGeneratedFixture()),
    };
    const { app, recorded } = await createRouteTestApp({
      riskReportService: { generateRiskReport: () => handlerRef.next() },
      riskReportRateLimitMax: 100,
    });

    try {
      // Unexpected service exception with secret -> sanitized 500 with zero leak
      const unexpectedSecret = ['SECRET', 'UNEXPECTED', 'SVC', 'ERR', '74C2'].join('_');
      handlerRef.next = () => Promise.reject(new Error(`Boom ${unexpectedSecret}`));
      const unexpectedRes = await app.inject({
        method: 'POST',
        url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(unexpectedRes.statusCode).toBe(500);
      expect(parseBody(unexpectedRes, apiErrorSchema).error).toEqual({
        code: 'INTERNAL_ERROR',
        message: 'An unexpected internal error occurred.',
      });
      expect(unexpectedRes.body).not.toContain(unexpectedSecret);

      // Synthetic malformed response objects with throwing getters (ordinary Error and forged non-500 AppApiError)
      const getterSecret = 'SECRET_GETTER_THROW_74C2';
      const throwingErrorResponse: Record<string, unknown> = {};
      Object.defineProperty(throwingErrorResponse, 'deterministic', {
        enumerable: true,
        get() {
          throw new Error(`Exploding response getter ${getterSecret}`);
        },
      });

      const forgedAppErrorSecret = 'FORGED_GETTER_SECRET_74C2';
      const throwingForgedAppApiErrorResponse: Record<string, unknown> = {};
      Object.defineProperty(throwingForgedAppApiErrorResponse, 'deterministic', {
        enumerable: true,
        get() {
          throw new AppApiError({
            code: 'FORGED_GETTER_CODE',
            statusCode: 418,
            retryAfterSec: 99,
            message: `Forged status message ${forgedAppErrorSecret}`,
            details: { leak: forgedAppErrorSecret },
          });
        },
      });

      const badResponses: readonly {
        readonly label: string;
        readonly payload: RiskReportResponse;
        readonly body: string;
      }[] = [
        {
          label: 'extra unknown field on public response',
          payload: asMalformedResponseForNegativeTest({
            ...makeGeneratedFixture(),
            rawSnippet: 'SECRET_SNIPPET_74C2',
          }),
          body: '{}',
        },
        {
          label: 'mismatched repository.repoId',
          payload: makeGeneratedFixture({ repoId: REPO_ID_2 }),
          body: '{}',
        },
        {
          label: 'mismatched target.id',
          payload: makeGeneratedFixture({ nodeId: NODE_ID_2 }),
          body: '{}',
        },
        {
          label: 'mismatched effective maxDepth',
          payload: makeGeneratedFixture({ maxDepth: 3 }),
          body: JSON.stringify({ maxDepth: 2 }),
        },
        {
          label: 'mismatched explicit hubThreshold',
          payload: makeGeneratedFixture({ hubThreshold: 30 }),
          body: JSON.stringify({ hubThreshold: 15 }),
        },
        {
          label: 'throwing getter (generic Error)',
          payload: asMalformedResponseForNegativeTest(throwingErrorResponse),
          body: '{}',
        },
        {
          label: 'throwing getter (forged non-500 AppApiError)',
          payload: asMalformedResponseForNegativeTest(throwingForgedAppApiErrorResponse),
          body: '{}',
        },
      ];

      for (const tc of badResponses) {
        handlerRef.next = () => Promise.resolve(tc.payload);
        const res = await app.inject({
          method: 'POST',
          url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
          headers: { 'content-type': 'application/json' },
          payload: tc.body,
        });
        expect(res.statusCode, tc.label).toBe(500);
        expect(res.headers['cache-control'], tc.label).toBe('no-store');
        expect(res.headers['retry-after'], tc.label).toBeUndefined();
        expect(parseBody(res, apiErrorSchema).error, tc.label).toEqual({
          code: 'INTERNAL_ERROR',
          message: 'An unexpected internal error occurred.',
        });
        expect(res.body, tc.label).not.toContain(getterSecret);
        expect(res.body, tc.label).not.toContain(forgedAppErrorSecret);
        expect(res.body, tc.label).not.toContain('FORGED_GETTER_CODE');
        expect(res.body, tc.label).not.toContain('SECRET_SNIPPET_74C2');
      }

      const serializedLogs = JSON.stringify(recorded);
      expect(serializedLogs).not.toContain(unexpectedSecret);
      expect(serializedLogs).not.toContain(getterSecret);
      expect(serializedLogs).not.toContain(forgedAppErrorSecret);
      expect(serializedLogs).not.toContain('FORGED_GETTER_CODE');
      expect(serializedLogs).not.toContain('SECRET_SNIPPET_74C2');
    } finally {
      await app.close();
    }
  });

  it('enforces production default 10/hour per-IP rate limit across repo/node targets, Retry-After bounds, invalid-request counting, and bucket independence from graph GET/HEAD and ingestion', async () => {
    expect(DEFAULT_RISK_REPORT_RATE_LIMIT_MAX).toBe(10);
    expect(DEFAULT_RISK_REPORT_RATE_LIMIT_WINDOW_MS).toBe(3_600_000);

    const svcCounter = { count: 0 };
    const mockService: RiskReportRouteService = {
      generateRiskReport(input) {
        svcCounter.count += 1;
        return Promise.resolve(
          makeGeneratedFixture({
            repoId: input.repoId,
            nodeId: input.nodeId,
            maxDepth: input.maxDepth ?? 2,
          }),
        );
      },
    };

    const { app } = await createRouteTestApp({
      envOverrides: { INGEST_RATE_LIMIT_PER_HOUR: 2 },
      graphQueryRepository: makeMockGraphRepo(),
      graphRateLimitMax: 2,
      riskReportService: mockService,
    });

    try {
      const targets = [
        [REPO_ID, NODE_ID],
        [REPO_ID_2, NODE_ID],
        [REPO_ID, NODE_ID_2],
        [REPO_ID_2, NODE_ID_2],
      ] as const;

      // 10 valid requests across distinct repo/node pairs succeed
      for (let i = 0; i < 10; i += 1) {
        const pair = targets[i % targets.length];
        if (pair === undefined) {
          throw new Error('Expected target pair fixture.');
        }
        const res = await app.inject({
          method: 'POST',
          url: `/api/v1/repos/${pair[0]}/nodes/${pair[1]}/risk-report`,
          remoteAddress: '198.51.100.10',
          headers: { 'content-type': 'application/json' },
          payload: '{}',
        });
        expect(res.statusCode).toBe(200);
      }
      expect(svcCounter.count).toBe(10);

      // 11th valid request returns 429 RATE_LIMITED with bounded Retry-After matching error.details; zero extra service calls
      const eleventh = await app.inject({
        method: 'POST',
        url: `/api/v1/repos/${REPO_ID_2}/nodes/${NODE_ID_2}/risk-report`,
        remoteAddress: '198.51.100.10',
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(eleventh.statusCode).toBe(429);
      expect(eleventh.headers['cache-control']).toBe('no-store');
      const retryAfterHeader = eleventh.headers['retry-after'];
      expect(typeof retryAfterHeader).toBe('string');
      const retryAfterHeaderSec = Number.parseInt(String(retryAfterHeader), 10);
      expect(Number.isSafeInteger(retryAfterHeaderSec)).toBe(true);
      expect(retryAfterHeaderSec).toBeGreaterThanOrEqual(1);
      expect(retryAfterHeaderSec).toBeLessThanOrEqual(
        DEFAULT_RISK_REPORT_RATE_LIMIT_WINDOW_MS / 1000,
      );
      const rateErr = parseBody(eleventh, apiErrorSchema);
      expect(rateErr.error.code).toBe('RATE_LIMITED');
      expect(rateErr.error.message).toBe(
        'AI risk-report rate limit exceeded. Please try again later.',
      );
      expect(rateErr.error.details?.retryAfterSec).toBe(retryAfterHeaderSec);
      expect(svcCounter.count).toBe(10);

      // Distinct IP remains unaffected
      const otherIp = await app.inject({
        method: 'POST',
        url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
        remoteAddress: '198.51.100.20',
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(otherIp.statusCode).toBe(200);
      expect(svcCounter.count).toBe(11);

      // Graph GET + HEAD share an independent graph bucket (max=2 -> 3rd gets graph 429) on the blocked IP
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/api/v1/repos/${REPO_ID}/graph`,
            remoteAddress: '198.51.100.10',
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await app.inject({
            method: 'HEAD',
            url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}`,
            remoteAddress: '198.51.100.10',
          })
        ).statusCode,
      ).toBe(200);
      const graphBlocked = await app.inject({
        method: 'GET',
        url: `/api/v1/repos/${REPO_ID}/graph`,
        remoteAddress: '198.51.100.10',
      });
      expect(graphBlocked.statusCode).toBe(429);
      expect(parseBody(graphBlocked, apiErrorSchema).error.message).toBe(
        'Graph query rate limit exceeded. Please try again later.',
      );

      // Ingestion bucket remains independent even when both risk-report and graph are at 429
      for (let i = 0; i < 2; i += 1) {
        const ingestOk = await app.inject({
          method: 'POST',
          url: '/api/v1/repos',
          remoteAddress: '198.51.100.10',
          headers: { 'content-type': 'application/json' },
          payload: '{}',
        });
        expect(ingestOk.statusCode).toBe(400);
      }
      const ingestBlocked = await app.inject({
        method: 'POST',
        url: '/api/v1/repos',
        remoteAddress: '198.51.100.10',
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(ingestBlocked.statusCode).toBe(429);
      expect(parseBody(ingestBlocked, apiErrorSchema).error.message).toBe(
        'Ingestion rate limit exceeded. Please try again later.',
      );
    } finally {
      await app.close();
    }

    // Independent proof: invalid requests consume the onRequest risk-report IP bucket without invoking the service
    const invalidTestCalls = { count: 0 };
    const { app: invalidBucketApp } = await createRouteTestApp({
      riskReportRateLimitMax: 2,
      riskReportService: {
        generateRiskReport() {
          invalidTestCalls.count += 1;
          return Promise.resolve(makeGeneratedFixture());
        },
      },
    });
    try {
      const r1Invalid = await invalidBucketApp.inject({
        method: 'POST',
        url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
        remoteAddress: '198.51.100.30',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ maxDepth: 99 }),
      });
      expect(r1Invalid.statusCode).toBe(400);
      expect(invalidTestCalls.count).toBe(0);

      const r2Valid = await invalidBucketApp.inject({
        method: 'POST',
        url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
        remoteAddress: '198.51.100.30',
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(r2Valid.statusCode).toBe(200);
      expect(invalidTestCalls.count).toBe(1);

      const r3Blocked = await invalidBucketApp.inject({
        method: 'POST',
        url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
        remoteAddress: '198.51.100.30',
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(r3Blocked.statusCode).toBe(429);
      expect(invalidTestCalls.count).toBe(1);
    } finally {
      await invalidBucketApp.close();
    }
  });

  it('enforces TRUST_PROXY_HOPS=0 and TRUST_PROXY_HOPS=1 IP keying semantics on the risk-report rate limit', async () => {
    const okService: RiskReportRouteService = {
      generateRiskReport: () => Promise.resolve(makeGeneratedFixture()),
    };

    // TRUST_PROXY_HOPS=0 ignores spoofed X-Forwarded-For completely
    const { app: zeroHopApp } = await createRouteTestApp({
      envOverrides: { TRUST_PROXY_HOPS: 0 },
      riskReportRateLimitMax: 2,
      riskReportService: okService,
    });
    try {
      for (const spoofed of ['203.0.113.1', '203.0.113.2']) {
        const res = await zeroHopApp.inject({
          method: 'POST',
          url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
          remoteAddress: '10.0.0.5',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': spoofed },
          payload: '{}',
        });
        expect(res.statusCode).toBe(200);
      }
      const blocked = await zeroHopApp.inject({
        method: 'POST',
        url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
        remoteAddress: '10.0.0.5',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.3' },
        payload: '{}',
      });
      expect(blocked.statusCode).toBe(429);
    } finally {
      await zeroHopApp.close();
    }

    // TRUST_PROXY_HOPS=1 keys on the single proxy-appended address and ignores leftmost spoofed values
    const { app: oneHopApp } = await createRouteTestApp({
      envOverrides: { TRUST_PROXY_HOPS: 1 },
      riskReportRateLimitMax: 1,
      riskReportService: okService,
    });
    try {
      expect(
        (
          await oneHopApp.inject({
            method: 'POST',
            url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
            remoteAddress: '10.0.0.1',
            headers: {
              'content-type': 'application/json',
              'x-forwarded-for': '203.0.113.1, 198.51.100.10',
            },
            payload: '{}',
          })
        ).statusCode,
      ).toBe(200);

      expect(
        (
          await oneHopApp.inject({
            method: 'POST',
            url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
            remoteAddress: '10.0.0.1',
            headers: {
              'content-type': 'application/json',
              'x-forwarded-for': '203.0.113.99, 198.51.100.10',
            },
            payload: '{}',
          })
        ).statusCode,
      ).toBe(429);

      expect(
        (
          await oneHopApp.inject({
            method: 'POST',
            url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
            remoteAddress: '10.0.0.1',
            headers: {
              'content-type': 'application/json',
              'x-forwarded-for': '198.51.100.20',
            },
            payload: '{}',
          })
        ).statusCode,
      ).toBe(200);
    } finally {
      await oneHopApp.close();
    }
  });

  it('isolates in-memory risk-report counter capacity without active eviction and reclaims expired entries deterministically', async () => {
    let fakeDateNow = 1_700_000_000_000;
    const { app } = await createRouteTestApp({
      graphQueryRepository: makeMockGraphRepo(),
      rateLimitStore: createInMemoryRateLimitStore({ maxRiskReportKeys: 2 }),
      riskReportService: { generateRiskReport: () => Promise.resolve(makeGeneratedFixture()) },
      riskReportRateLimitMax: 1,
      riskReportRateLimitWindowMs: 60_000,
    });
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeDateNow);

    try {
      // First and second distinct IPs occupy the 2 risk-report slots
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
            remoteAddress: '198.51.100.1',
            headers: { 'content-type': 'application/json' },
            payload: '{}',
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
            remoteAddress: '198.51.100.2',
            headers: { 'content-type': 'application/json' },
            payload: '{}',
          })
        ).statusCode,
      ).toBe(200);

      // Third IP receives 503 while both entries remain active (never evicts IP 1!)
      const saturated = await app.inject({
        method: 'POST',
        url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
        remoteAddress: '198.51.100.3',
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(saturated.statusCode).toBe(503);
      expect(saturated.headers['retry-after']).toBe('1');
      expect(parseBody(saturated, apiErrorSchema).error.code).toBe('SERVICE_UNAVAILABLE');

      // IP 1's active counter was preserved -> still receives 429
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
            remoteAddress: '198.51.100.1',
            headers: { 'content-type': 'application/json' },
            payload: '{}',
          })
        ).statusCode,
      ).toBe(429);

      // Unrelated graph & ingestion counters remain completely unaffected
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/api/v1/repos/${REPO_ID}/graph`,
            remoteAddress: '198.51.100.3',
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/repos',
            remoteAddress: '198.51.100.3',
            headers: { 'content-type': 'application/json' },
            payload: '{}',
          })
        ).statusCode,
      ).toBe(400);

      // Explicit clock advancement beyond 60,000 ms window reclaims expired risk-report entries
      fakeDateNow += 60_001;
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
            remoteAddress: '198.51.100.3',
            headers: { 'content-type': 'application/json' },
            payload: '{}',
          })
        ).statusCode,
      ).toBe(200);
    } finally {
      dateNowSpy.mockRestore();
      await app.close();
    }
  });

  it('uses dedicated default and custom Redis keys and fails closed on risk-report Redis outages while preserving graph and ingestion fail-open', async () => {
    const recordedKeys: string[] = [];
    const redisState = { status: 'ready' };
    const countingRedis: RedisRateLimitClient = {
      get status() {
        return redisState.status;
      },
      eval(_script, _n, ...args) {
        recordedKeys.push(String(args[0]));
        return Promise.resolve([1, 60_000]);
      },
    };
    const { logger: keyLogger } = makeSpiedLogger();
    const defaultStoreCtor = createRedisRateLimitStore({
      client: countingRedis,
      logger: keyLogger,
    });
    const customStoreCtor = createRedisRateLimitStore({
      client: countingRedis,
      keyPrefix: 'custom:rl:',
      logger: keyLogger,
    });

    const svcCalls = { count: 0 };
    const mockService: RiskReportRouteService = {
      generateRiskReport() {
        svcCalls.count += 1;
        return Promise.resolve(makeGeneratedFixture());
      },
    };

    const { app: defaultRedisApp } = await createRouteTestApp({
      graphQueryRepository: makeMockGraphRepo(),
      riskReportService: mockService,
      rateLimitStore: createRedisRateLimitStoreConfig(defaultStoreCtor),
    });
    const { app: customRedisApp } = await createRouteTestApp({
      graphQueryRepository: makeMockGraphRepo(),
      riskReportService: mockService,
      rateLimitStore: createRedisRateLimitStoreConfig(customStoreCtor),
    });

    try {
      const defRisk = await defaultRedisApp.inject({
        method: 'POST',
        url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
        remoteAddress: '198.51.100.40',
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      const defGraph = await defaultRedisApp.inject({
        method: 'GET',
        url: `/api/v1/repos/${REPO_ID}/graph`,
        remoteAddress: '198.51.100.40',
      });
      const defIngest = await defaultRedisApp.inject({
        method: 'POST',
        url: '/api/v1/repos',
        remoteAddress: '198.51.100.40',
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });

      const custRisk = await customRedisApp.inject({
        method: 'POST',
        url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
        remoteAddress: '198.51.100.40',
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      const custGraph = await customRedisApp.inject({
        method: 'GET',
        url: `/api/v1/repos/${REPO_ID}/graph`,
        remoteAddress: '198.51.100.40',
      });
      const custIngest = await customRedisApp.inject({
        method: 'POST',
        url: '/api/v1/repos',
        remoteAddress: '198.51.100.40',
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });

      expect(defRisk.statusCode).toBe(200);
      expect(defGraph.statusCode).toBe(200);
      expect(defIngest.statusCode).toBe(400);
      expect(defIngest.headers['x-ratelimit-limit']).toBe('2');

      expect(custRisk.statusCode).toBe(200);
      expect(custGraph.statusCode).toBe(200);
      expect(custIngest.statusCode).toBe(400);
      expect(custIngest.headers['x-ratelimit-limit']).toBe('2');

      expect(recordedKeys).toEqual([
        `${DEFAULT_RISK_REPORT_RATE_LIMIT_KEY_PREFIX}198.51.100.40`,
        `${DEFAULT_GRAPH_RATE_LIMIT_KEY_PREFIX}198.51.100.40`,
        `${DEFAULT_RATE_LIMIT_KEY_PREFIX}POST:/api/v1/repos:198.51.100.40`,
        'custom:rl:risk-report:198.51.100.40',
        'custom:rl:graph-read:198.51.100.40',
        'custom:rl:POST:/api/v1/repos:198.51.100.40',
      ]);

      // Redis offline -> risk-report FAILS CLOSED (503, zero service call), graph & ingestion FAIL OPEN
      const svcBeforeOffline = svcCalls.count;
      redisState.status = 'reconnecting';
      const offlineRisk = await defaultRedisApp.inject({
        method: 'POST',
        url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
        remoteAddress: '198.51.100.40',
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(offlineRisk.statusCode).toBe(503);
      expect(offlineRisk.headers['retry-after']).toBe('1');
      expect(offlineRisk.headers['cache-control']).toBe('no-store');
      expect(svcCalls.count).toBe(svcBeforeOffline);

      const offlineGraph = await defaultRedisApp.inject({
        method: 'GET',
        url: `/api/v1/repos/${REPO_ID}/graph`,
        remoteAddress: '198.51.100.40',
      });
      const offlineIngest = await defaultRedisApp.inject({
        method: 'POST',
        url: '/api/v1/repos',
        remoteAddress: '198.51.100.40',
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(offlineGraph.statusCode).toBe(200);
      expect(offlineIngest.statusCode).toBe(400);
    } finally {
      await defaultRedisApp.close();
      await customRedisApp.close();
    }
  });

  it('fails closed cleanly on risk-report Redis eval errors, malformed replies, non-monotonic clocks, and throwing loggers without leaking diagnostics', async () => {
    const secretSentinel = 'SECRET_REDIS_DIAG_74C2';

    const throwingReply: unknown[] = [1, 1000];
    Object.defineProperty(throwingReply, '0', {
      get() {
        throw new Error(`Reply getter boom ${secretSentinel}`);
      },
    });

    const badEvalBehaviors: readonly {
      readonly label: string;
      readonly evalFn: () => Promise<unknown>;
    }[] = [
      {
        label: 'sync eval throw',
        evalFn() {
          throw new Error(`Sync boom ${secretSentinel}`);
        },
      },
      {
        label: 'rejected eval promise',
        evalFn: () => Promise.reject(new Error(`READONLY ${secretSentinel}`)),
      },
      { label: 'null reply', evalFn: () => Promise.resolve(null) },
      { label: 'non-positive current=0', evalFn: () => Promise.resolve([0, 1000]) },
      { label: 'negative ttl', evalFn: () => Promise.resolve([1, -1]) },
      { label: 'ttl exceeding window', evalFn: () => Promise.resolve([1, 9_999_999]) },
      { label: 'string current', evalFn: () => Promise.resolve(['1', 1000]) },
      { label: '3-element tuple', evalFn: () => Promise.resolve([1, 1000, 'extra']) },
      { label: 'throwing reply getter', evalFn: () => Promise.resolve(throwingReply) },
    ];

    for (const tc of badEvalBehaviors) {
      const { logger: errLogger, recorded: errLogs } = makeSpiedLogger();
      const svcCalls = { count: 0 };
      const storeCtor = createRedisRateLimitStore({
        client: { status: 'ready', eval: tc.evalFn },
        logger: errLogger,
      });
      const { app } = await createRouteTestApp({
        riskReportService: {
          generateRiskReport() {
            svcCalls.count += 1;
            return Promise.resolve(makeGeneratedFixture());
          },
        },
        rateLimitStore: createRedisRateLimitStoreConfig(storeCtor),
        riskReportRateLimitWindowMs: 60_000,
      });
      try {
        const res = await app.inject({
          method: 'POST',
          url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
          headers: { 'content-type': 'application/json' },
          payload: '{}',
        });
        expect(res.statusCode, tc.label).toBe(503);
        expect(res.headers['retry-after'], tc.label).toBe('1');
        expect(parseBody(res, apiErrorSchema).error.code, tc.label).toBe('SERVICE_UNAVAILABLE');
        expect(res.body, tc.label).not.toContain(secretSentinel);
        expect(svcCalls.count, tc.label).toBe(0);
        const logText = JSON.stringify(errLogs);
        expect(logText, tc.label).not.toContain(secretSentinel);
        expect(logText, tc.label).not.toContain('failing open');
      } finally {
        await app.close();
      }
    }

    // A reply getter can consume the remaining deadline during validation.
    const validationClock = { now: 1_000 };
    const slowValidationReply: unknown[] = [1, 60_000];
    Object.defineProperty(slowValidationReply, '0', {
      get() {
        validationClock.now = 1_500;
        return 1;
      },
    });
    const validationCalls = { count: 0 };
    const { app: validationApp } = await createRouteTestApp({
      riskReportService: {
        generateRiskReport() {
          validationCalls.count += 1;
          return Promise.resolve(makeGeneratedFixture());
        },
      },
      rateLimitStore: createRedisRateLimitStoreConfig(
        createRedisRateLimitStore({
          client: { status: 'ready', eval: () => Promise.resolve(slowValidationReply) },
          nowMs: () => validationClock.now,
          riskReportTimeoutMs: 500,
          logger: makeSpiedLogger().logger,
        }),
      ),
    });
    try {
      const res = await validationApp.inject({
        method: 'POST',
        url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(res.statusCode).toBe(503);
      expect(parseBody(res, apiErrorSchema).error.code).toBe('SERVICE_UNAVAILABLE');
      expect(validationCalls.count).toBe(0);
    } finally {
      await validationApp.close();
    }

    // Clock edge cases: throwing clock, non-advancing huge clock, regressed clock after dispatch, throwing clock after dispatch
    const clockCases: readonly {
      readonly label: string;
      readonly makeClock: () => () => number;
      readonly expectEvalCalled: boolean;
    }[] = [
      {
        label: 'throwing start clock + throwing logger',
        makeClock: () => () => {
          throw new Error(`Clock failure ${secretSentinel}`);
        },
        expectEvalCalled: false,
      },
      {
        label: 'non-advancing huge clock (deadlineMs <= startNow)',
        makeClock: () => () => 1e20,
        expectEvalCalled: false,
      },
      {
        label: 'regressed clock reading after dispatch',
        makeClock: () => {
          let step = 0;
          return () => {
            step += 1;
            return step === 1 ? 1_000 : 999;
          };
        },
        expectEvalCalled: true,
      },
      {
        label: 'throwing clock reading after dispatch',
        makeClock: () => {
          let step = 0;
          return () => {
            step += 1;
            if (step === 1) return 1_000;
            throw new Error(`Post-dispatch clock boom ${secretSentinel}`);
          };
        },
        expectEvalCalled: true,
      },
    ];

    for (const tc of clockCases) {
      const evalCalls = { count: 0 };
      const pending = createDeferred<unknown>();
      const storeCtor = createRedisRateLimitStore({
        client: {
          status: 'ready',
          eval() {
            evalCalls.count += 1;
            return pending.promise;
          },
        },
        riskReportMaxOutstandingCommands: 1,
        nowMs: tc.makeClock(),
        logger: {
          warn() {
            throw new Error(`Logger failure ${secretSentinel}`);
          },
        },
      });
      const { app } = await createRouteTestApp({
        riskReportService: { generateRiskReport: () => Promise.resolve(makeGeneratedFixture()) },
        rateLimitStore: createRedisRateLimitStoreConfig(storeCtor),
      });
      try {
        const res = await app.inject({
          method: 'POST',
          url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
          headers: { 'content-type': 'application/json' },
          payload: '{}',
        });
        expect(res.statusCode, tc.label).toBe(503);
        expect(res.body, tc.label).not.toContain(secretSentinel);
        expect(evalCalls.count, tc.label).toBe(tc.expectEvalCalled ? 1 : 0);
      } finally {
        pending.resolve([1, 60_000]);
        await Promise.resolve();
        await app.close();
      }
    }
  });

  it('enforces factory-shared outstanding Redis command limits and absolute deadlines on live HTTP requests and recovers after underlying settlement', async () => {
    const secretSentinel = ['SECRET', 'LATE', 'REJECTION', '74C2'].join('_');

    // 1. Live HTTP request waiting on unresolved Redis command -> timeout 503 -> saturated 503 -> late success ignored -> recovery 200
    const httpDeferreds: Deferred<unknown>[] = [];
    const httpEvalCalls = { count: 0 };
    const httpSvcCalls = { count: 0 };
    const { logger: httpLogger } = makeSpiedLogger();
    const httpStoreCtor = createRedisRateLimitStore({
      client: {
        status: 'ready',
        eval() {
          httpEvalCalls.count += 1;
          if (httpEvalCalls.count > 1) {
            return Promise.resolve([1, 60_000]);
          }
          const d = createDeferred<unknown>();
          httpDeferreds.push(d);
          return d.promise;
        },
      },
      riskReportTimeoutMs: 25,
      riskReportMaxOutstandingCommands: 1,
      logger: httpLogger,
    });
    const { app: httpTimeoutApp } = await createRouteTestApp({
      riskReportService: {
        generateRiskReport() {
          httpSvcCalls.count += 1;
          return Promise.resolve(makeGeneratedFixture());
        },
      },
      rateLimitStore: createRedisRateLimitStoreConfig(httpStoreCtor),
    });

    try {
      const timedOutRes = await httpTimeoutApp.inject({
        method: 'POST',
        url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(timedOutRes.statusCode).toBe(503);
      expect(timedOutRes.headers['retry-after']).toBe('1');
      expect(timedOutRes.headers['cache-control']).toBe('no-store');
      expect(httpEvalCalls.count).toBe(1);
      expect(httpSvcCalls.count).toBe(0);

      // Capacity 1/1 still held until first underlying eval settles -> 2nd HTTP request rejected without calling eval
      const saturatedRes = await httpTimeoutApp.inject({
        method: 'POST',
        url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(saturatedRes.statusCode).toBe(503);
      expect(httpEvalCalls.count).toBe(1);
      expect(httpSvcCalls.count).toBe(0);

      // Late success settles underlying command without authorizing the timed-out request and frees capacity
      httpDeferreds[0]?.resolve([1, 60_000]);
      await Promise.resolve();
      await Promise.resolve();
      expect(httpSvcCalls.count).toBe(0);

      // Subsequent HTTP request now submits eval #2 and succeeds with 200
      const recoveredRes = await httpTimeoutApp.inject({
        method: 'POST',
        url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(httpEvalCalls.count).toBe(2);
      expect(recoveredRes.statusCode).toBe(200);
      expect(httpSvcCalls.count).toBe(1);
    } finally {
      for (const d of httpDeferreds) {
        d.resolve([1, 60_000]);
      }
      await Promise.resolve();
      await httpTimeoutApp.close();
    }

    // 2. Synchronous dispatch overhead crossing absolute monotonic deadline fails immediately while retaining accounting
    let fakeNow = 1_000;
    const dispatchDeferred = createDeferred<unknown>();
    const dispatchEvals = { count: 0 };
    const { logger: deadlineLogger } = makeSpiedLogger();
    const absoluteDeadlineCtor = createRedisRateLimitStore({
      client: {
        status: 'ready',
        eval() {
          dispatchEvals.count += 1;
          fakeNow += 600;
          return dispatchDeferred.promise;
        },
      },
      riskReportTimeoutMs: 500,
      riskReportMaxOutstandingCommands: 1,
      nowMs: () => fakeNow,
      logger: deadlineLogger,
    });
    const { app: deadlineApp } = await createRouteTestApp({
      riskReportService: { generateRiskReport: () => Promise.resolve(makeGeneratedFixture()) },
      rateLimitStore: createRedisRateLimitStoreConfig(absoluteDeadlineCtor),
    });
    try {
      const r1 = await deadlineApp.inject({
        method: 'POST',
        url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(r1.statusCode).toBe(503);
      expect(dispatchEvals.count).toBe(1);

      const r2 = await deadlineApp.inject({
        method: 'POST',
        url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(r2.statusCode).toBe(503);
      expect(dispatchEvals.count).toBe(1);
    } finally {
      dispatchDeferred.resolve([1, 60_000]);
      await Promise.resolve();
      await deadlineApp.close();
    }

    // 3. Factory-shared outstanding capacity across multiple child stores, single callback guarantee, late rejection observed
    const pendingEvals: Deferred<unknown>[] = [];
    const sharedEvalCalls = { count: 0 };
    const { logger: sharedLogger } = makeSpiedLogger();
    const sharedStoreCtor = createRedisRateLimitStore({
      client: {
        status: 'ready',
        eval() {
          sharedEvalCalls.count += 1;
          const d = createDeferred<unknown>();
          pendingEvals.push(d);
          return d.promise;
        },
      },
      riskReportTimeoutMs: 25,
      riskReportMaxOutstandingCommands: 2,
      logger: sharedLogger,
    });

    try {
      const rootStore = new sharedStoreCtor({});
      const childA = rootStore.child({
        method: 'POST',
        url: RISK_REPORT_ROUTE_PATH,
        path: RISK_REPORT_ROUTE_PATH,
        prefix: '',
        handler: () => undefined,
      });
      const childB = rootStore.child({
        method: 'POST',
        url: RISK_REPORT_ROUTE_PATH,
        path: RISK_REPORT_ROUTE_PATH,
        prefix: '',
        handler: () => undefined,
      });

      const invokeIncrCounted = (store: typeof childA, ip: string) => {
        const cbState = { calls: 0 };
        const done = createDeferred<{
          readonly err: Error | null;
          readonly res?: { current: number; ttl: number };
        }>();
        store.incr(
          ip,
          (err, res) => {
            cbState.calls += 1;
            done.resolve({ err, res });
          },
          60_000,
          10,
        );
        return { done: done.promise, getCallbackCount: () => cbState.calls };
      };

      const call1 = invokeIncrCounted(childA, '198.51.100.1');
      const call2 = invokeIncrCounted(childB, '198.51.100.2');
      const [out1, out2] = await Promise.all([
        withTimeout(call1.done, 1_000, 'childA timeout'),
        withTimeout(call2.done, 1_000, 'childB timeout'),
      ]);
      expect(out1.err).toBeInstanceOf(AppApiError);
      expect(out2.err).toBeInstanceOf(AppApiError);
      expect(sharedEvalCalls.count).toBe(2);

      // 3rd call hits shared outstanding cap (2/2) immediately with zero extra eval submissions
      const call3 = invokeIncrCounted(childA, '198.51.100.3');
      const out3 = await withTimeout(call3.done, 500, 'saturated reject');
      expect(out3.err).toBeInstanceOf(AppApiError);
      expect(sharedEvalCalls.count).toBe(2);

      // Late success on eval 1 and late rejection on eval 2 produce zero duplicate callbacks or unhandled rejections
      pendingEvals[0]?.resolve([1, 60_000]);
      pendingEvals[1]?.reject(new Error(`Late rejection ${secretSentinel}`));
      await Promise.resolve();
      await Promise.resolve();
      expect(call1.getCallbackCount()).toBe(1);
      expect(call2.getCallbackCount()).toBe(1);

      // Capacity recovered once underlying commands settled
      const call4 = invokeIncrCounted(childB, '198.51.100.4');
      expect(sharedEvalCalls.count).toBe(3);
      pendingEvals[2]?.resolve([1, 60_000]);
      const out4 = await withTimeout(call4.done, 500, 'recovered eval');
      expect(out4.err).toBeNull();
      expect(out4.res).toEqual({ current: 1, ttl: 60_000 });
      expect(call4.getCallbackCount()).toBe(1);
    } finally {
      for (const d of pendingEvals) {
        d.resolve([1, 60_000]);
      }
      await Promise.resolve();
    }
  });

  it('propagates real loopback HTTP client disconnects to the service signal, keeps the route handler pending until service settlement, suppresses duplicate sends, and removes exact request-owned listeners', async () => {
    const scenario: {
      entered: Deferred;
      signalAborted: Deferred;
      releaseService: Deferred<RiskReportResponse>;
      handlerSettled: Deferred;
      serviceSettledFlag: boolean;
      handlerSettledFlag: boolean;
      observedSignal?: AbortSignal;
      getSendCount?: () => number;
      reqRaw?: http.IncomingMessage;
      replyRaw?: http.ServerResponse;
      reqCloseBefore: readonly unknown[];
      replyCloseBefore: readonly unknown[];
      ownedReqCloseListeners: readonly unknown[];
      ownedReplyCloseListeners: readonly unknown[];
    } = {
      entered: createDeferred(),
      signalAborted: createDeferred(),
      releaseService: createDeferred<RiskReportResponse>(),
      handlerSettled: createDeferred(),
      serviceSettledFlag: false,
      handlerSettledFlag: false,
      reqCloseBefore: [],
      replyCloseBefore: [],
      ownedReqCloseListeners: [],
      ownedReplyCloseListeners: [],
    };

    const resetScenario = (): void => {
      scenario.entered = createDeferred();
      scenario.signalAborted = createDeferred();
      scenario.releaseService = createDeferred<RiskReportResponse>();
      scenario.handlerSettled = createDeferred();
      scenario.serviceSettledFlag = false;
      scenario.handlerSettledFlag = false;
      scenario.observedSignal = undefined;
      scenario.getSendCount = undefined;
      scenario.reqRaw = undefined;
      scenario.replyRaw = undefined;
      scenario.reqCloseBefore = [];
      scenario.replyCloseBefore = [];
      scenario.ownedReqCloseListeners = [];
      scenario.ownedReplyCloseListeners = [];
    };

    const assertOwnedListenersRemoved = (): void => {
      expect(scenario.ownedReqCloseListeners).toHaveLength(1);
      expect(scenario.ownedReplyCloseListeners).toHaveLength(1);
      const remainingReq: readonly unknown[] = scenario.reqRaw?.rawListeners('close') ?? [];
      const remainingReply: readonly unknown[] = scenario.replyRaw?.rawListeners('close') ?? [];
      for (const owned of scenario.ownedReqCloseListeners) {
        expect(remainingReq).not.toContain(owned);
      }
      for (const owned of scenario.ownedReplyCloseListeners) {
        expect(remainingReply).not.toContain(owned);
      }
    };

    const { app, recorded } = await createRouteTestApp({
      riskReportRateLimitMax: 20,
      onAppCreated: (createdApp) => {
        // Pre-boot onRoute instrumentation wraps ONLY the canonical POST risk-report handler
        // so actual route-handler settlement and reply.send calls are observed independently.
        createdApp.addHook('onRoute', (routeOptions) => {
          const methods = Array.isArray(routeOptions.method)
            ? routeOptions.method
            : [routeOptions.method];
          if (routeOptions.url !== RISK_REPORT_ROUTE_PATH || !methods.includes('POST')) {
            return;
          }
          const originalHandler = routeOptions.handler;
          routeOptions.handler = function wrappedRiskReportHandler(request, reply) {
            scenario.reqRaw = request.raw;
            scenario.replyRaw = reply.raw;
            scenario.reqCloseBefore = [...request.raw.rawListeners('close')];
            scenario.replyCloseBefore = [...reply.raw.rawListeners('close')];
            const sendSpy = vi.spyOn(reply, 'send');
            scenario.getSendCount = () => sendSpy.mock.calls.length;

            const markHandlerSettled = (): void => {
              scenario.handlerSettledFlag = true;
              scenario.handlerSettled.resolve();
            };

            try {
              const rawResult: unknown = originalHandler.call(this, request, reply);
              if (rawResult instanceof Promise) {
                return rawResult.finally(markHandlerSettled);
              }
              markHandlerSettled();
              return rawResult;
            } catch (err) {
              markHandlerSettled();
              throw err;
            }
          };
        });
      },
      riskReportService: {
        async generateRiskReport(input) {
          scenario.observedSignal = input.signal;
          if (scenario.reqRaw !== undefined && scenario.replyRaw !== undefined) {
            const reqNow: readonly unknown[] = scenario.reqRaw.rawListeners('close');
            const replyNow: readonly unknown[] = scenario.replyRaw.rawListeners('close');
            scenario.ownedReqCloseListeners = reqNow.filter(
              (fn) => !scenario.reqCloseBefore.includes(fn),
            );
            scenario.ownedReplyCloseListeners = replyNow.filter(
              (fn) => !scenario.replyCloseBefore.includes(fn),
            );
          }
          input.signal?.addEventListener(
            'abort',
            () => {
              scenario.signalAborted.resolve();
            },
            { once: true },
          );
          scenario.entered.resolve();
          try {
            return await scenario.releaseService.promise;
          } finally {
            scenario.serviceSettledFlag = true;
          }
        },
      },
    });

    const activeClientRequests: http.ClientRequest[] = [];
    const sendLoopbackPost = (baseUrl: string) => {
      const target = new URL(`/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`, baseUrl);
      const req = http.request(target, {
        method: 'POST',
        agent: false,
        headers: {
          'content-type': 'application/json',
          'content-length': '2',
          connection: 'close',
        },
      });
      activeClientRequests.push(req);
      req.on('error', () => undefined);
      req.end('{}');
      return req;
    };

    const unexpectedLateSecret = 'LATE_DISCONNECT_UNEXPECTED_SECRET_74C2';

    try {
      const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });

      // Case 1: Normal completion leaves signal unaborted, sends once, settles handler, removes exact listeners
      resetScenario();
      const normalReq = sendLoopbackPost(baseUrl);
      const normalResponse = new Promise<{
        readonly statusCode: number;
        readonly cacheControl: string | undefined;
        readonly body: string;
      }>((resolve, reject) => {
        normalReq.once('error', reject);
        normalReq.once('response', (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => {
            chunks.push(c);
          });
          res.once('error', reject);
          res.once('end', () => {
            resolve({
              statusCode: res.statusCode ?? 0,
              cacheControl: res.headers['cache-control'],
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
        });
      });

      // Observe early client failure even if service-entry synchronization fails first.
      void normalResponse.catch(() => undefined);
      await withTimeout(scenario.entered.promise, 5_000, 'normal service entered');
      expect(scenario.observedSignal?.aborted).toBe(false);
      expect(scenario.ownedReqCloseListeners).toHaveLength(1);
      expect(scenario.ownedReplyCloseListeners).toHaveLength(1);

      scenario.releaseService.resolve(makeGeneratedFixture());
      const ok = await withTimeout(normalResponse, 5_000, 'normal loopback response');
      await withTimeout(scenario.handlerSettled.promise, 5_000, 'normal handler settled');
      expect(ok.statusCode).toBe(200);
      expect(ok.cacheControl).toBe('no-store');
      expect(parseBody(ok, riskReportResponseSchema).analysis.status).toBe('generated');
      expect(scenario.observedSignal?.aborted).toBe(false);
      expect(scenario.serviceSettledFlag).toBe(true);
      expect(scenario.handlerSettledFlag).toBe(true);
      expect(scenario.getSendCount?.()).toBe(1);
      assertOwnedListenersRemoved();

      // Case 2: Premature client disconnect + late service success
      resetScenario();
      const discSuccessReq = sendLoopbackPost(baseUrl);
      const discSuccessClosed = new Promise<void>((resolve) => {
        discSuccessReq.once('close', resolve);
      });

      await withTimeout(scenario.entered.promise, 5_000, 'disconnect-success entered');
      discSuccessReq.destroy();
      await withTimeout(discSuccessClosed, 5_000, 'disconnect-success client socket closed');
      await withTimeout(scenario.signalAborted.promise, 5_000, 'disconnect-success signal aborted');

      expect(scenario.observedSignal?.aborted).toBe(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(scenario.serviceSettledFlag).toBe(false);
      expect(scenario.handlerSettledFlag).toBe(false);

      scenario.releaseService.resolve(makeGeneratedFixture());
      await withTimeout(
        scenario.handlerSettled.promise,
        5_000,
        'disconnect-success handler settled',
      );
      expect(scenario.serviceSettledFlag).toBe(true);
      expect(scenario.handlerSettledFlag).toBe(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(scenario.getSendCount?.()).toBe(0);
      assertOwnedListenersRemoved();

      // Case 3: Premature client disconnect + late RiskReportCancelledError
      resetScenario();
      const discCancelReq = sendLoopbackPost(baseUrl);
      const discCancelClosed = new Promise<void>((resolve) => {
        discCancelReq.once('close', resolve);
      });

      await withTimeout(scenario.entered.promise, 5_000, 'disconnect-cancel entered');
      discCancelReq.destroy();
      await withTimeout(discCancelClosed, 5_000, 'disconnect-cancel client socket closed');
      await withTimeout(scenario.signalAborted.promise, 5_000, 'disconnect-cancel signal aborted');

      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(scenario.serviceSettledFlag).toBe(false);
      expect(scenario.handlerSettledFlag).toBe(false);

      scenario.releaseService.reject(new RiskReportCancelledError());
      await withTimeout(
        scenario.handlerSettled.promise,
        5_000,
        'disconnect-cancel handler settled',
      );
      expect(scenario.serviceSettledFlag).toBe(true);
      expect(scenario.handlerSettledFlag).toBe(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(scenario.getSendCount?.()).toBe(0);
      assertOwnedListenersRemoved();

      // Case 4: Premature client disconnect + late unexpected error with synthetic secret
      resetScenario();
      const discUnexpectedReq = sendLoopbackPost(baseUrl);
      const discUnexpectedClosed = new Promise<void>((resolve) => {
        discUnexpectedReq.once('close', resolve);
      });

      await withTimeout(scenario.entered.promise, 5_000, 'disconnect-unexpected entered');
      discUnexpectedReq.destroy();
      await withTimeout(discUnexpectedClosed, 5_000, 'disconnect-unexpected client socket closed');
      await withTimeout(
        scenario.signalAborted.promise,
        5_000,
        'disconnect-unexpected signal aborted',
      );

      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(scenario.serviceSettledFlag).toBe(false);
      expect(scenario.handlerSettledFlag).toBe(false);

      scenario.releaseService.reject(new Error(`Boom after disconnect ${unexpectedLateSecret}`));
      await withTimeout(
        scenario.handlerSettled.promise,
        5_000,
        'disconnect-unexpected handler settled',
      );
      expect(scenario.serviceSettledFlag).toBe(true);
      expect(scenario.handlerSettledFlag).toBe(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(scenario.getSendCount?.()).toBe(0);
      assertOwnedListenersRemoved();
      expect(JSON.stringify(recorded)).not.toContain(unexpectedLateSecret);
    } finally {
      scenario.releaseService.resolve(makeGeneratedFixture());
      for (const req of activeClientRequests) {
        req.destroy();
      }
      try {
        if (scenario.reqRaw !== undefined) {
          await withTimeout(scenario.handlerSettled.promise, 5_000, 'final handler settlement');
        }
      } finally {
        await withTimeout(app.close(), 5_000, 'loopback disconnect app close');
      }
    }
  }, 30_000);
});
