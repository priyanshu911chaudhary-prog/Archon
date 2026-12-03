import { EventEmitter } from 'node:events';
import http from 'node:http';
import type {
  GraphQueryRepository,
  IngestionRepository,
  RiskReportEvidenceRepository,
} from '@archon/db';
import {
  SNIPPET_PROVENANCE_VERSION,
  createLogger,
  repositoryGraphViewResponseSchema,
  riskReportResponseSchema,
  type AppEnv,
  type RiskReportInternalEvidenceBundle,
  type RiskReportLlmOutput,
} from '@archon/shared';
import {
  createWorkerServiceLifecycle,
  type CreateFastFailRedisClientOptions,
  type ShutdownOutcome,
  type SignalTargetLike,
  type UnconfirmedShutdownInfo,
} from '@archon/worker';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { buildApp } from './app.js';
import { RiskReportAdmissionError } from './ai/risk-report-admission.js';
import { createGraphQueryAdmissionGate } from './graph-admission.js';
import { createStubIngestionEnqueuer } from './queue/enqueuer.js';
import { createInspectedRedisRateLimitStore } from './redis-rate-limit-store.js';
import {
  createRiskReportProductionRuntime,
  type RiskReportRedisTransport,
  type RiskReportRuntimeRedisClient,
} from './risk-report-runtime.js';

const REPO_ID = '11111111-1111-4111-8111-111111111111';
const NODE_ID = '22222222-2222-4222-8222-222222222222';
const CALLER_ID = '33333333-3333-4333-8333-333333333333';
const EDGE_ID = '44444444-4444-4444-8444-444444444444';
const COMMIT_SHA = '9fed2eb2f3af672da9f7bf694b996df3831fc207';
const SYNTH_MODEL = 'gemini-2.5-flash';
const SYNTH_API_KEY = ['AIza', 'SyntheticRtKey1234567890abcdefghijklm'].join('');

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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class FakeSignalTarget extends EventEmitter implements SignalTargetLike {
  override on(event: 'SIGINT' | 'SIGTERM', listener: () => void): this {
    return super.on(event, listener);
  }
  override removeListener(event: 'SIGINT' | 'SIGTERM', listener: () => void): this {
    return super.removeListener(event, listener);
  }
}

class FakeRuntimeRedisClient extends EventEmitter implements RiskReportRuntimeRedisClient {
  status: string;
  readonly evalKeys: string[] = [];
  readonly setKeys: string[] = [];
  connectCalls = 0;
  quitCalls = 0;
  readonly disconnectArgs: (boolean | undefined)[] = [];

  private readonly evalHandler: (
    script: string,
    numberOfKeys: number,
    args: readonly (string | number)[],
  ) => Promise<unknown>;
  private readonly setHandler: (
    key: string,
    value: string,
    expiryMode: 'EX',
    seconds: number,
  ) => Promise<unknown>;
  private readonly onConnectHandler?: (self: FakeRuntimeRedisClient) => Promise<unknown>;
  private readonly onQuitHandler?: (self: FakeRuntimeRedisClient) => Promise<unknown>;
  private readonly onDisconnectHandler?: (
    self: FakeRuntimeRedisClient,
    reconnect?: boolean,
  ) => void;

  constructor(
    options: {
      readonly initialStatus?: string;
      readonly onEval?: (
        script: string,
        numberOfKeys: number,
        args: readonly (string | number)[],
      ) => Promise<unknown>;
      readonly onSet?: (
        key: string,
        value: string,
        expiryMode: 'EX',
        seconds: number,
      ) => Promise<unknown>;
      readonly onConnect?: (self: FakeRuntimeRedisClient) => Promise<unknown>;
      readonly onQuit?: (self: FakeRuntimeRedisClient) => Promise<unknown>;
      readonly onDisconnect?: (self: FakeRuntimeRedisClient, reconnect?: boolean) => void;
    } = {},
  ) {
    super();
    this.status = options.initialStatus ?? 'wait';
    this.evalHandler =
      options.onEval ??
      ((_script, _n, args) => {
        const key = String(args[0] ?? '');
        if (key.includes(':quota:')) {
          return Promise.resolve([1, 1, 199, 3_600, 20_787]);
        }
        if (key.includes(':cache:')) {
          return Promise.resolve([0]);
        }
        return Promise.resolve([1, 3_600_000]);
      });
    this.setHandler = options.onSet ?? (() => Promise.resolve('OK'));
    this.onConnectHandler = options.onConnect;
    this.onQuitHandler = options.onQuit;
    this.onDisconnectHandler = options.onDisconnect;
  }

  connect(): Promise<unknown> {
    this.connectCalls += 1;
    if (this.onConnectHandler !== undefined) {
      return this.onConnectHandler(this);
    }
    this.status = 'ready';
    this.emit('ready');
    return Promise.resolve();
  }

  eval(script: string, numberOfKeys: number, ...args: (string | number)[]): Promise<unknown> {
    this.evalKeys.push(String(args[0] ?? ''));
    return this.evalHandler(script, numberOfKeys, args);
  }

  set(key: string, value: string, expiryMode: 'EX', seconds: number): Promise<unknown> {
    this.setKeys.push(key);
    return this.setHandler(key, value, expiryMode, seconds);
  }

  quit(): Promise<unknown> {
    this.quitCalls += 1;
    if (this.onQuitHandler !== undefined) {
      return this.onQuitHandler(this);
    }
    this.status = 'end';
    this.emit('end');
    return Promise.resolve('OK');
  }

  disconnect(reconnect?: boolean): void {
    this.disconnectArgs.push(reconnect);
    if (this.onDisconnectHandler !== undefined) {
      this.onDisconnectHandler(this, reconnect);
      return;
    }
    this.status = 'end';
    this.emit('end');
  }
}

function makeEnv(overrides: Partial<AppEnv> = {}): AppEnv {
  return {
    NODE_ENV: 'test',
    PORT: 4000,
    LOG_LEVEL: 'silent',
    DATABASE_URL: 'postgresql://archon:test@127.0.0.1:5432/archon_test',
    REDIS_URL: 'redis://default:SECRET_REDIS_PW_74C3B@127.0.0.1:6380/0',
    WEB_ORIGIN: 'http://localhost:3000',
    INGEST_RATE_LIMIT_PER_HOUR: 5,
    TRUST_PROXY_HOPS: 0,
    MAX_SUPPORTED_FILES: 500,
    MAX_REPO_SIZE_MB: 50,
    HUB_THRESHOLD: 30,
    RUN_EMBEDDED_WORKER: false,
    EMBEDDINGS_ENABLED: false,
    EMBEDDING_DAILY_VECTOR_LIMIT: 2_000,
    GEMINI_API_KEY: SYNTH_API_KEY,
    GEMINI_MODEL: SYNTH_MODEL,
    ...overrides,
  };
}

interface RecordedLogEntry {
  readonly level: 'info' | 'warn' | 'error';
  readonly args: readonly unknown[];
}

function createSpyLogger() {
  const logger = createLogger({ service: 'api-runtime-test', level: 'silent' });
  const entries: RecordedLogEntry[] = [];

  const record =
    (level: 'info' | 'warn' | 'error') =>
    (...args: unknown[]): void => {
      entries.push({ level, args });
    };

  vi.spyOn(logger, 'info').mockImplementation(record('info'));
  vi.spyOn(logger, 'warn').mockImplementation(record('warn'));
  vi.spyOn(logger, 'error').mockImplementation(record('error'));

  const child = logger.child<string>({});
  vi.spyOn(child, 'info').mockImplementation(record('info'));
  vi.spyOn(child, 'warn').mockImplementation(record('warn'));
  vi.spyOn(child, 'error').mockImplementation(record('error'));
  vi.spyOn(child, 'child').mockReturnValue(child);
  vi.spyOn(logger, 'child').mockReturnValue(child);

  return { logger, entries };
}

function findLogEntryByMessage(
  entries: readonly RecordedLogEntry[],
  expectedMsg: string,
): { readonly level: 'info' | 'warn' | 'error'; readonly obj: Record<string, unknown> } | null {
  for (const entry of entries) {
    if (entry.args[1] === expectedMsg && isPlainRecord(entry.args[0])) {
      return { level: entry.level, obj: entry.args[0] };
    }
  }
  return null;
}

function makeEvidenceBundle(
  options: { readonly zeroImpact?: boolean } = {},
): RiskReportInternalEvidenceBundle {
  const zeroImpact = options.zeroImpact ?? false;
  return {
    graphProvenanceVersion: SNIPPET_PROVENANCE_VERSION,
    repository: {
      repoId: REPO_ID,
      owner: 'acme',
      name: 'demo',
      commitSha: COMMIT_SHA,
      defaultBranch: 'main',
      status: 'ready',
      fileCount: 5,
      skippedFilesCount: 0,
      emptyJsTs: false,
      graphPersistedAt: '2026-11-28T12:00:00.000Z',
    },
    target: {
      id: NODE_ID,
      repoId: REPO_ID,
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
      params: { maxDepth: 2, hubThreshold: 30 },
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
    targetCandidate: {
      kind: 'node_snippet',
      role: 'target',
      nodeId: NODE_ID,
      nodeType: 'function',
      qualifiedName: 'src/core.ts::fn:targetFn',
      filePath: 'src/core.ts',
      isExported: true,
      hop: 0,
      isHub: false,
      inDegreeDistinct: zeroImpact ? 0 : 1,
      persistedStartLine: 10,
      persistedEndLine: 12,
      persistedSnippet: 'export function targetFn() {\n  return 42;\n}',
      snippetStartLine: 10,
      snippetEndLine: 12,
      snippetTruncated: false,
    },
    impactedNodeCandidates: zeroImpact
      ? []
      : [
          {
            kind: 'node_snippet',
            role: 'impacted_node',
            nodeId: CALLER_ID,
            nodeType: 'function',
            qualifiedName: 'src/caller1.ts::fn:caller1',
            filePath: 'src/caller1.ts',
            isExported: true,
            hop: 1,
            isHub: false,
            inDegreeDistinct: 0,
            persistedStartLine: 5,
            persistedEndLine: 7,
            persistedSnippet: 'export function caller1() {\n  return targetFn();\n}',
            snippetStartLine: 5,
            snippetEndLine: 7,
            snippetTruncated: false,
          },
        ],
    callSiteCandidates: zeroImpact
      ? []
      : [
          {
            kind: 'call_site',
            edgeId: EDGE_ID,
            sourceNodeId: CALLER_ID,
            targetNodeId: NODE_ID,
            sourceQualifiedName: 'src/caller1.ts::fn:caller1',
            targetQualifiedName: 'src/core.ts::fn:targetFn',
            filePath: 'src/caller1.ts',
            callSiteLine: 6,
            persistedCallSiteSnippet: 'export function caller1() {\n  return targetFn();\n}',
            callSiteSnippetStartLine: 5,
            callSiteSnippetEndLine: 7,
            callSiteSnippetTruncated: true,
          },
        ],
    omittedImpactedNodesBySelectionCap: 0,
    additionalCallSitesBeyondCap: false,
  };
}

function makeValidGeminiHttpResponse(): Response {
  const output: RiskReportLlmOutput = {
    riskLevel: 'medium',
    summary: {
      text: 'Changing targetFn directly affects caller1 at line 6.',
      evidenceIds: ['E0', 'C1'],
    },
    riskExplanation: {
      text: 'caller1 invokes targetFn directly.',
      evidenceIds: ['E1', 'C1'],
    },
    affectedComponents: [
      {
        qualifiedName: 'src/caller1.ts::fn:caller1',
        impactSummary: 'Directly calls targetFn.',
        evidenceIds: ['C1'],
      },
    ],
    migrationChecklist: [
      {
        step: 'Review caller1 before modifying targetFn.',
        rationale: 'Direct CALLS edge couples caller1 to targetFn.',
        evidenceIds: ['C1'],
      },
    ],
  };

  return new Response(
    JSON.stringify({
      candidates: [
        {
          finishReason: 'STOP',
          content: { role: 'model', parts: [{ text: JSON.stringify(output) }] },
        },
      ],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function makeUnusedIngestionRepo(): IngestionRepository {
  return new Proxy({} as IngestionRepository, {
    get(_target, prop) {
      return () => Promise.reject(new Error(`Unexpected IngestionRepository.${String(prop)} call`));
    },
  });
}

function makeCombinedGraphAndEvidenceRepo(
  getEvidence: RiskReportEvidenceRepository['getRiskReportEvidence'],
): GraphQueryRepository & RiskReportEvidenceRepository {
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
    counts: { returnedNodes: 0, returnedEdges: 0 },
    nodes: [],
    edges: [],
  });

  return {
    getRepositoryGraph: vi.fn(() => Promise.resolve(graphFixture)),
    getNodeDetail: vi.fn(() => Promise.reject(new Error('unused'))),
    getNodeEdges: vi.fn(() => Promise.reject(new Error('unused'))),
    getBlastRadius: vi.fn(() => Promise.reject(new Error('unused'))),
    getRepositoryHubs: vi.fn(() => Promise.reject(new Error('unused'))),
    getRiskReportEvidence: getEvidence,
  };
}

const dummyPrecheck = {
  precheckRepository: vi.fn(() => Promise.reject(new Error('not used'))),
};

/**
 * Simulated readiness observer mirroring the frozen `waitForRedisReady` event/timer contract
 * for runtime orchestration unit tests. Direct verification of the installed `ioredis` transport
 * remains a Batch 7.4C.3c real-Redis integration requirement.
 */
function makeWaitForReadyHelper(): (
  client: FakeRuntimeRedisClient,
  timeoutMs: number,
) => Promise<void> {
  return (client, timeoutMs) => {
    if (client.status === 'ready') {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        client.off('ready', onReady);
        client.off('error', onError);
        client.off('end', onEnd);
      };
      const onReady = (): void => {
        cleanup();
        resolve();
      };
      const onError = (err: Error): void => {
        cleanup();
        reject(err);
      };
      const onEnd = (): void => {
        cleanup();
        reject(new Error('Redis ended before ready.'));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Redis did not become ready within ${String(timeoutMs)} ms.`));
      }, timeoutMs);
      timer.unref();
      client.once('ready', onReady);
      client.once('error', onError);
      client.once('end', onEnd);
    });
  };
}

describe('apps/api/src/risk-report-runtime (Batch 7.4C.3b production composition & lifecycle)', () => {
  it.each([
    { embedded: true, expectedCap: 1 },
    { embedded: false, expectedCap: 2 },
  ])(
    'enforces deployment-mode admission capacity ($expectedCap) and isolates standard vs dedicated risk-report Redis transports',
    async ({ embedded, expectedCap }) => {
      const env = makeEnv({ RUN_EMBEDDED_WORKER: embedded });
      const { logger } = createSpyLogger();
      const lifecycle = createWorkerServiceLifecycle({
        serviceName: 'api',
        closeTimeoutMs: 500,
        setExitCode: () => undefined,
      });

      const standardRedis = new FakeRuntimeRedisClient({ initialStatus: 'ready' });
      const rateLimitRedis = new FakeRuntimeRedisClient({ initialStatus: 'wait' });
      const aiRedis = new FakeRuntimeRedisClient({ initialStatus: 'wait' });
      const createdClientOpts: CreateFastFailRedisClientOptions[] = [];
      let createIdx = 0;

      const transport: RiskReportRedisTransport<FakeRuntimeRedisClient> = {
        createClient(opts) {
          createdClientOpts.push(opts);
          createIdx += 1;
          return createIdx === 1 ? rateLimitRedis : aiRedis;
        },
        connect: (c) => c.connect(),
        waitForReady: makeWaitForReadyHelper(),
      };

      const enteredCount = { value: 0 };
      const allEntered = createDeferred();
      const releaseInference = createDeferred<Response>();

      const repo = makeCombinedGraphAndEvidenceRepo(() => Promise.resolve(makeEvidenceBundle()));
      const runtime = createRiskReportProductionRuntime({
        env,
        logger,
        lifecycle,
        repository: repo,
        standardRedis,
        waitForStandardRedisReady: () => Promise.resolve(),
        redisTransport: transport,
        fetchImpl: () => {
          enteredCount.value += 1;
          if (enteredCount.value === expectedCap) {
            allEntered.resolve();
          }
          return releaseInference.promise.then((res) => res.clone());
        },
      });

      expect(runtime.admission.maxConcurrent).toBe(expectedCap);
      expect(createdClientOpts).toHaveLength(2);
      for (const opts of createdClientOpts) {
        expect(opts.commandPolicy).toBe('risk-report');
        expect(opts.reconnect).toBe(true);
        expect(opts.lazyConnect).toBe(true);
      }

      const readiness = await runtime.waitForRedisReadiness(1_000);
      expect(readiness).toEqual({
        aborted: false,
        standardRedisReady: true,
        riskReportRateLimitRedisReady: true,
        riskReportAiRedisReady: true,
      });

      const app = await buildApp({
        env,
        logger,
        repository: makeUnusedIngestionRepo(),
        graphQueryRepository: repo,
        graphQueryAdmission: createGraphQueryAdmissionGate(embedded ? 2 : 3),
        riskReportService: runtime.service,
        riskReportAdmission: runtime.admission,
        rateLimitStore: runtime.rateLimitStoreConfig,
        checkDbHealth: () => Promise.resolve(true),
        checkRedisHealth: () => Promise.resolve(standardRedis.status === 'ready'),
        githubPrecheck: dummyPrecheck,
        enqueuer: createStubIngestionEnqueuer(logger),
      });

      const pendingReqs = Array.from({ length: expectedCap }, () =>
        app.inject({
          method: 'POST',
          url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
          remoteAddress: '198.51.100.10',
          headers: { 'content-type': 'application/json' },
          payload: '{}',
        }),
      );
      const observedPending = Promise.allSettled(pendingReqs);

      try {
        await withTimeout(allEntered.promise, 5_000, 'all risk-report slots entered');
        expect(runtime.admission.getActiveCount()).toBe(expectedCap);

        // Next risk-report request immediately rejected with 503 AI_RISK_REPORT_BUSY
        const busyRes = await app.inject({
          method: 'POST',
          url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
          remoteAddress: '198.51.100.11',
          headers: { 'content-type': 'application/json' },
          payload: '{}',
        });
        expect(busyRes.statusCode).toBe(503);
        expect(busyRes.headers['retry-after']).toBe('1');
        expect(parseBody(busyRes, apiErrorSchema).error.code).toBe('AI_RISK_REPORT_BUSY');

        // Existing graph & health routes remain completely functional on standardRedis
        const healthRes = await app.inject({ method: 'GET', url: '/api/v1/health' });
        expect(healthRes.statusCode).toBe(200);
        const graphRes = await app.inject({
          method: 'GET',
          url: `/api/v1/repos/${REPO_ID}/graph`,
          remoteAddress: '198.51.100.10',
        });
        expect(graphRes.statusCode).toBe(200);

        releaseInference.resolve(makeValidGeminiHttpResponse());
        const settled = await withTimeout(Promise.all(pendingReqs), 5_000, 'pending responses');
        for (const res of settled) {
          expect(res.statusCode).toBe(200);
          expect(parseBody(res, riskReportResponseSchema).analysis.status).toBe('generated');
        }

        // Strict transport separation across all three Redis clients
        expect(standardRedis.evalKeys).toEqual(['archon:rl:graph:198.51.100.10']);
        expect(rateLimitRedis.evalKeys.length).toBeGreaterThanOrEqual(expectedCap + 1);
        expect(rateLimitRedis.evalKeys.every((k) => k.startsWith('archon:rl:risk-report:'))).toBe(
          true,
        );
        expect(aiRedis.evalKeys.some((k) => k.startsWith('archon:quota:'))).toBe(true);
        expect(aiRedis.evalKeys.some((k) => k.startsWith('archon:cache:'))).toBe(true);
        expect(aiRedis.setKeys.some((k) => k.startsWith('archon:cache:'))).toBe(true);

        // Rate-limit Redis outage fails risk-report closed (503) without falling back to standardRedis
        rateLimitRedis.status = 'reconnecting';
        const stdKeysBefore = standardRedis.evalKeys.length;
        const offlineRr = await app.inject({
          method: 'POST',
          url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
          remoteAddress: '198.51.100.12',
          headers: { 'content-type': 'application/json' },
          payload: '{}',
        });
        expect(offlineRr.statusCode).toBe(503);
        expect(standardRedis.evalKeys).toHaveLength(stdKeysBefore);
      } finally {
        releaseInference.resolve(makeValidGeminiHttpResponse());
        await observedPending;
        await app.close();
        await lifecycle.shutdown('EXPLICIT');
      }
    },
  );

  it('preserves optional/missing Gemini configuration semantics without startup network probes or cache bypass', async () => {
    const fetchCalls = { count: 0 };
    const env = makeEnv({ GEMINI_API_KEY: undefined, GEMINI_MODEL: undefined });
    const { logger } = createSpyLogger();
    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 500,
      setExitCode: () => undefined,
    });

    const standardRedis = new FakeRuntimeRedisClient({ initialStatus: 'ready' });
    const rateLimitRedis = new FakeRuntimeRedisClient({ initialStatus: 'ready' });
    const aiRedis = new FakeRuntimeRedisClient({ initialStatus: 'ready' });
    let idx = 0;

    let zeroImpact = true;
    const repo = makeCombinedGraphAndEvidenceRepo(() =>
      Promise.resolve(makeEvidenceBundle({ zeroImpact })),
    );

    const runtime = createRiskReportProductionRuntime({
      env,
      logger,
      lifecycle,
      repository: repo,
      standardRedis,
      waitForStandardRedisReady: () => Promise.resolve(),
      redisTransport: {
        createClient: () => {
          idx += 1;
          return idx === 1 ? rateLimitRedis : aiRedis;
        },
        connect: (c) => c.connect(),
        waitForReady: makeWaitForReadyHelper(),
      },
      fetchImpl: () => {
        fetchCalls.count += 1;
        return Promise.resolve(makeValidGeminiHttpResponse());
      },
    });

    expect(runtime.provider.configuredModel).toBeNull();
    expect(fetchCalls.count).toBe(0);

    const app = await buildApp({
      env,
      logger,
      repository: makeUnusedIngestionRepo(),
      riskReportService: runtime.service,
      riskReportAdmission: runtime.admission,
      rateLimitStore: runtime.rateLimitStoreConfig,
      checkDbHealth: () => Promise.resolve(true),
      checkRedisHealth: () => Promise.resolve(true),
      githubPrecheck: dummyPrecheck,
      enqueuer: createStubIngestionEnqueuer(logger),
    });

    try {
      const insuffRes = await app.inject({
        method: 'POST',
        url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(insuffRes.statusCode).toBe(200);
      expect(parseBody(insuffRes, riskReportResponseSchema).analysis).toMatchObject({
        status: 'insufficient_evidence',
        reasonCode: 'NO_IMPACTED_NODES',
        model: null,
      });
      expect(aiRedis.evalKeys).toHaveLength(0);
      expect(fetchCalls.count).toBe(0);

      zeroImpact = false;
      const unconfRes = await app.inject({
        method: 'POST',
        url: `/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(unconfRes.statusCode).toBe(503);
      expect(parseBody(unconfRes, apiErrorSchema).error.code).toBe('AI_PROVIDER_UNCONFIGURED');
      expect(aiRedis.evalKeys).toHaveLength(0);
      expect(fetchCalls.count).toBe(0);
    } finally {
      await app.close();
      await lifecycle.shutdown('EXPLICIT');
    }
  });

  it('rejects duplicate transport identity without disconnecting or double-registering already-owned clients', async () => {
    const env = makeEnv();
    const { logger } = createSpyLogger();
    const repo = makeCombinedGraphAndEvidenceRepo(() => Promise.resolve(makeEvidenceBundle()));

    // 1. createInspectedRedisRateLimitStore rejects riskReportClient === client directly
    const sharedClient = new FakeRuntimeRedisClient({ initialStatus: 'ready' });
    expect(() =>
      createInspectedRedisRateLimitStore({
        client: sharedClient,
        riskReportClient: sharedClient,
        logger,
      }),
    ).toThrow(RangeError);

    // 2. riskReportRateLimitRedis === standardRedis -> throws without disconnecting standardRedis
    const std2 = new FakeRuntimeRedisClient({ initialStatus: 'ready' });
    const lc2 = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 500,
      setExitCode: () => undefined,
    });
    expect(() =>
      createRiskReportProductionRuntime({
        env,
        logger,
        lifecycle: lc2,
        repository: repo,
        standardRedis: std2,
        waitForStandardRedisReady: () => Promise.resolve(),
        redisTransport: {
          createClient: () => std2,
          waitForReady: makeWaitForReadyHelper(),
        },
      }),
    ).toThrow(RangeError);
    expect(std2.status).toBe('ready');
    expect(std2.disconnectArgs).toEqual([]);

    // 3. riskReportAiRedis === standardRedis -> standardRedis untouched; rateLimitRedis closes once
    const std3 = new FakeRuntimeRedisClient({ initialStatus: 'ready' });
    const rl3 = new FakeRuntimeRedisClient({ initialStatus: 'wait' });
    const lc3 = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 500,
      setExitCode: () => undefined,
    });
    lc3.addRedisClient(std3);
    let idx3 = 0;
    expect(() =>
      createRiskReportProductionRuntime({
        env,
        logger,
        lifecycle: lc3,
        repository: repo,
        standardRedis: std3,
        waitForStandardRedisReady: () => Promise.resolve(),
        redisTransport: {
          createClient: () => {
            idx3 += 1;
            return idx3 === 1 ? rl3 : std3;
          },
          waitForReady: makeWaitForReadyHelper(),
        },
      }),
    ).toThrow(RangeError);
    expect(std3.status).toBe('ready');
    expect(std3.disconnectArgs).toEqual([]);
    const out3 = await lc3.shutdown('STARTUP_FAILURE');
    expect(out3.confirmed).toBe(true);
    expect(rl3.status).toBe('end');
    expect(rl3.disconnectArgs).toEqual([false]);
    expect(std3.quitCalls).toBe(1);

    // 4. riskReportAiRedis === riskReportRateLimitRedis -> rl4 not orphaned; closes cleanly once
    const std4 = new FakeRuntimeRedisClient({ initialStatus: 'ready' });
    const rl4 = new FakeRuntimeRedisClient({ initialStatus: 'wait' });
    const lc4 = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 500,
      setExitCode: () => undefined,
    });
    expect(() =>
      createRiskReportProductionRuntime({
        env,
        logger,
        lifecycle: lc4,
        repository: repo,
        standardRedis: std4,
        waitForStandardRedisReady: () => Promise.resolve(),
        redisTransport: {
          createClient: () => rl4,
          waitForReady: makeWaitForReadyHelper(),
        },
      }),
    ).toThrow(RangeError);
    expect(rl4.status).toBe('wait');
    expect(rl4.disconnectArgs).toEqual([]);
    const out4 = await lc4.shutdown('STARTUP_FAILURE');
    expect(out4.confirmed).toBe(true);
    expect(rl4.status).toBe('end');
    expect(rl4.disconnectArgs).toEqual([false]);
  });

  it('handles every partial initialization failure truthfully with exact inspector accounting, closure order, zero double disposal, and no silent orphan failures', async () => {
    const env = makeEnv();
    const repo = makeCombinedGraphAndEvidenceRepo(() => Promise.resolve(makeEvidenceBundle()));

    const runPartialFailureCase = async (params: {
      readonly failAt:
        'rate_limit_store' | 'ai_client' | 'quota_store' | 'cache_store' | 'provider' | 'service';
    }) => {
      const events: string[] = [];
      const unconfirmed: UnconfirmedShutdownInfo[] = [];
      const sigTarget = new FakeSignalTarget();
      const { logger, entries } = createSpyLogger();
      const lifecycle = createWorkerServiceLifecycle({
        serviceName: 'api',
        closeTimeoutMs: 500,
        logger,
        setExitCode: () => undefined,
        onUnconfirmedShutdown: (info) => {
          unconfirmed.push(info);
        },
      });
      lifecycle.beginStartup();
      lifecycle.installSignalHandlers(sigTarget);

      const standardRedis = new FakeRuntimeRedisClient({
        initialStatus: 'ready',
        onQuit: (self) => {
          events.push('standard_redis.quit');
          self.status = 'end';
          self.emit('end');
          return Promise.resolve('OK');
        },
      });
      lifecycle.addRedisClient(standardRedis);
      lifecycle.setCloseDb(() => {
        events.push('db.close');
        return Promise.resolve();
      });

      const rateLimitRedis = new FakeRuntimeRedisClient({
        initialStatus: 'wait',
        onDisconnect: (self) => {
          events.push('rate_limit_redis.disconnect');
          self.status = 'end';
          self.emit('end');
        },
      });
      const aiRedis = new FakeRuntimeRedisClient({
        initialStatus: 'wait',
        onDisconnect: (self) => {
          events.push('ai_redis.disconnect');
          self.status = 'end';
          self.emit('end');
        },
      });
      let clientSeq = 0;

      expect(() =>
        createRiskReportProductionRuntime({
          env,
          logger,
          lifecycle,
          repository: repo,
          standardRedis,
          waitForStandardRedisReady: () => Promise.resolve(),
          redisTransport: {
            createClient: () => {
              clientSeq += 1;
              if (clientSeq === 1) return rateLimitRedis;
              if (params.failAt === 'ai_client') {
                throw new Error('simulated AI client creation failure');
              }
              return aiRedis;
            },
            waitForReady: makeWaitForReadyHelper(),
          },
          factories: {
            ...(params.failAt === 'rate_limit_store'
              ? {
                  createRateLimitStore: () => {
                    throw new Error('simulated rate-limit store failure');
                  },
                }
              : {}),
            ...(params.failAt === 'quota_store'
              ? {
                  createQuotaStore: () => {
                    throw new Error('simulated quota store failure');
                  },
                }
              : {}),
            ...(params.failAt === 'cache_store'
              ? {
                  createCacheStore: () => {
                    throw new Error('simulated cache store failure');
                  },
                }
              : {}),
            ...(params.failAt === 'provider'
              ? {
                  createProvider: () => {
                    throw new Error('simulated provider failure');
                  },
                }
              : {}),
            ...(params.failAt === 'service'
              ? {
                  createService: () => {
                    throw new Error('simulated service failure');
                  },
                }
              : {}),
          },
        }),
      ).toThrow(/simulated/);

      lifecycle.endStartupOwnership();
      const outcome = await lifecycle.shutdown('STARTUP_FAILURE');
      lifecycle.removeSignalHandlers();
      return { outcome, events, unconfirmed, entries, rateLimitRedis, aiRedis };
    };

    // 1. Rate-limit store failure: rateLimitRedis has 0/1 bound inspectors -> truthful unconfirmed, DB closed
    const rlFail = await runPartialFailureCase({ failAt: 'rate_limit_store' });
    expect(rlFail.outcome).toMatchObject({
      confirmed: false,
      exitCode: 1,
      phase: 'unconfirmed_shutdown',
    });
    expect(rlFail.unconfirmed.at(-1)?.unconfirmedRedisClosers).toEqual([
      'risk_report_rate_limit_redis',
    ]);
    expect(rlFail.events).toEqual([
      'standard_redis.quit',
      'rate_limit_redis.disconnect',
      'db.close',
    ]);
    expect(rlFail.rateLimitRedis.disconnectArgs).toEqual([false]);
    expect(
      findLogEntryByMessage(
        rlFail.entries,
        'AI Redis termination remained unconfirmed after upstream shutdown; retaining signal handlers for external supervision',
      )?.obj,
    ).toMatchObject({ dbCloseAttempted: true, dbCloseSucceeded: true });

    // 2. AI client creation failure: rateLimitRedis already has 1/1 inspector -> confirmed: true, exitCode: 1
    const aiClientFail = await runPartialFailureCase({ failAt: 'ai_client' });
    expect(aiClientFail.outcome).toMatchObject({ confirmed: true, exitCode: 1, phase: 'closed' });
    expect(aiClientFail.events).toEqual([
      'standard_redis.quit',
      'rate_limit_redis.disconnect',
      'db.close',
    ]);

    // 3. Quota store failure: aiRedis has 0/2 inspectors -> truthful unconfirmed, both closed once, DB closed
    const quotaFail = await runPartialFailureCase({ failAt: 'quota_store' });
    expect(quotaFail.outcome).toMatchObject({
      confirmed: false,
      exitCode: 1,
      phase: 'unconfirmed_shutdown',
    });
    expect(quotaFail.unconfirmed.at(-1)?.unconfirmedRedisClosers).toEqual(['risk_report_ai_redis']);
    expect(quotaFail.events).toEqual([
      'standard_redis.quit',
      'rate_limit_redis.disconnect',
      'ai_redis.disconnect',
      'db.close',
    ]);

    // 4. Cache store failure AFTER quota succeeded: aiRedis has 1/2 inspectors -> truthful unconfirmed
    const cacheFail = await runPartialFailureCase({ failAt: 'cache_store' });
    expect(cacheFail.outcome).toMatchObject({
      confirmed: false,
      exitCode: 1,
      phase: 'unconfirmed_shutdown',
    });
    expect(cacheFail.unconfirmed.at(-1)?.unconfirmedRedisClosers).toEqual(['risk_report_ai_redis']);
    expect(cacheFail.events).toEqual([
      'standard_redis.quit',
      'rate_limit_redis.disconnect',
      'ai_redis.disconnect',
      'db.close',
    ]);
    expect(cacheFail.aiRedis.disconnectArgs).toEqual([false]);

    // 5. Provider & service failures: all inspectors bound (1/1 and 2/2) -> confirmed: true, exitCode: 1
    for (const failAt of ['provider', 'service'] as const) {
      const res = await runPartialFailureCase({ failAt });
      expect(res.outcome, failAt).toMatchObject({ confirmed: true, exitCode: 1, phase: 'closed' });
      expect(res.events, failAt).toEqual([
        'standard_redis.quit',
        'rate_limit_redis.disconnect',
        'ai_redis.disconnect',
        'db.close',
      ]);
      expect(res.rateLimitRedis.disconnectArgs, failAt).toEqual([false]);
      expect(res.aiRedis.disconnectArgs, failAt).toEqual([false]);
    }

    // 6. Lifecycle registration failure: lazy client disconnected synchronously; throwing/stuck disconnect raises AggregateError
    const { logger } = createSpyLogger();
    const std = new FakeRuntimeRedisClient({ initialStatus: 'ready' });
    const orphanOk = new FakeRuntimeRedisClient({ initialStatus: 'wait' });
    const brokenLifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 500,
      setExitCode: () => undefined,
    });
    brokenLifecycle.addConfirmedRedisCloser('risk_report_rate_limit_redis', () =>
      Promise.resolve({
        confirmed: true,
        status: 'end',
        method: 'already_closed',
        outstandingVerified: true,
        inspectorCount: 1,
      }),
    );
    expect(() =>
      createRiskReportProductionRuntime({
        env,
        logger,
        lifecycle: brokenLifecycle,
        repository: repo,
        standardRedis: std,
        waitForStandardRedisReady: () => Promise.resolve(),
        redisTransport: {
          createClient: () => orphanOk,
          waitForReady: makeWaitForReadyHelper(),
        },
      }),
    ).toThrow(/already registered/);
    expect(orphanOk.status).toBe('end');
    expect(orphanOk.disconnectArgs).toEqual([false]);

    for (const orphanFailure of [
      new FakeRuntimeRedisClient({
        initialStatus: 'wait',
        onDisconnect: () => {
          throw new Error('disconnect boom');
        },
      }),
      new FakeRuntimeRedisClient({
        initialStatus: 'wait',
        onDisconnect: () => {
          // Deliberately fails to transition to 'end'
        },
      }),
    ]) {
      let caughtAgg: unknown;
      try {
        createRiskReportProductionRuntime({
          env,
          logger,
          lifecycle: brokenLifecycle,
          repository: repo,
          standardRedis: std,
          waitForStandardRedisReady: () => Promise.resolve(),
          redisTransport: {
            createClient: () => orphanFailure,
            waitForReady: makeWaitForReadyHelper(),
          },
        });
      } catch (err) {
        caughtAgg = err;
      }
      expect(caughtAgg).toBeInstanceOf(AggregateError);
    }
    await brokenLifecycle.shutdown('STARTUP_FAILURE');
  });

  it.each([
    {
      label: 'only rate-limit command unresolved',
      leavePending: 'rate_limit' as const,
      expectedConfirmed: false,
      expectedExitCode: 1 as const,
      expectedPhase: 'unconfirmed_shutdown' as const,
      expectedUnconfirmedRoles: ['risk_report_rate_limit_redis'] as const,
      expectedRemainingSignals: 1,
    },
    {
      label: 'only quota command unresolved',
      leavePending: 'quota' as const,
      expectedConfirmed: false,
      expectedExitCode: 1 as const,
      expectedPhase: 'unconfirmed_shutdown' as const,
      expectedUnconfirmedRoles: ['risk_report_ai_redis'] as const,
      expectedRemainingSignals: 1,
    },
    {
      label: 'only cache command unresolved',
      leavePending: 'cache' as const,
      expectedConfirmed: false,
      expectedExitCode: 1 as const,
      expectedPhase: 'unconfirmed_shutdown' as const,
      expectedUnconfirmedRoles: ['risk_report_ai_redis'] as const,
      expectedRemainingSignals: 1,
    },
    {
      label: 'all commands settled',
      leavePending: 'none' as const,
      expectedConfirmed: true,
      expectedExitCode: 0 as const,
      expectedPhase: 'closed' as const,
      expectedUnconfirmedRoles: [] as const,
      expectedRemainingSignals: 0,
    },
  ])(
    'independently enforces all three live outstanding-command inspectors ($label)',
    async ({
      leavePending,
      expectedConfirmed,
      expectedExitCode,
      expectedPhase,
      expectedUnconfirmedRoles,
      expectedRemainingSignals,
    }) => {
      const env = makeEnv();
      const { logger, entries } = createSpyLogger();
      const repo = makeCombinedGraphAndEvidenceRepo(() => Promise.resolve(makeEvidenceBundle()));

      const rlEvalGate = createDeferred<unknown>();
      const quotaEvalGate = createDeferred<unknown>();
      const cacheEvalGate = createDeferred<unknown>();

      const standardRedis = new FakeRuntimeRedisClient({ initialStatus: 'ready' });
      const rateLimitRedis = new FakeRuntimeRedisClient({
        initialStatus: 'ready',
        onEval: () => rlEvalGate.promise,
      });
      const aiRedis = new FakeRuntimeRedisClient({
        initialStatus: 'ready',
        onEval: (_script, _n, args) => {
          const key = String(args[0] ?? '');
          return key.includes(':quota:') ? quotaEvalGate.promise : cacheEvalGate.promise;
        },
      });

      const unconfirmed: UnconfirmedShutdownInfo[] = [];
      const sigTarget = new FakeSignalTarget();
      let dbClosed = false;
      const lifecycle = createWorkerServiceLifecycle({
        serviceName: 'api',
        closeTimeoutMs: 500,
        logger,
        setExitCode: () => undefined,
        onUnconfirmedShutdown: (info) => {
          unconfirmed.push(info);
        },
      });
      lifecycle.installSignalHandlers(sigTarget);
      lifecycle.setCloseDb(() => {
        dbClosed = true;
        return Promise.resolve();
      });

      let idx = 0;
      const runtime = createRiskReportProductionRuntime({
        env,
        logger,
        lifecycle,
        repository: repo,
        standardRedis,
        waitForStandardRedisReady: () => Promise.resolve(),
        confirmedCloseTimeoutMs: 40,
        redisTransport: {
          createClient: () => {
            idx += 1;
            return idx === 1 ? rateLimitRedis : aiRedis;
          },
          waitForReady: makeWaitForReadyHelper(),
        },
      });

      try {
        // Trigger 1 live pending operation in each of the 3 stores
        const rlRoot = new runtime.rateLimitStore.storeCtor({});
        const rlChild = rlRoot.child({
          method: 'POST',
          url: '/api/v1/repos/:repoId/nodes/:nodeId/risk-report',
          path: '/api/v1/repos/:repoId/nodes/:nodeId/risk-report',
          prefix: '',
          handler: () => undefined,
        });
        rlChild.incr('198.51.100.55', () => undefined, 60_000, 10);

        const quotaCtrl = new AbortController();
        const quotaPromise = runtime.quotaStore.reserveAttempt({
          signal: quotaCtrl.signal,
          timeoutMs: 5_000,
        });
        quotaCtrl.abort();
        await quotaPromise.catch(() => undefined);

        const cacheCtrl = new AbortController();
        const cachePromise = runtime.cacheStore.get({
          fingerprint: 'a'.repeat(64),
          expectedModel: SYNTH_MODEL,
          signal: cacheCtrl.signal,
          timeoutMs: 500,
        });
        cacheCtrl.abort();
        await cachePromise.catch(() => undefined);

        // Settle all stores except the single target under test
        if (leavePending !== 'rate_limit') {
          rlEvalGate.resolve([1, 60_000]);
        }
        if (leavePending !== 'quota') {
          quotaEvalGate.resolve([1, 1, 199, 3_600, 20_787]);
        }
        if (leavePending !== 'cache') {
          cacheEvalGate.resolve([0]);
        }
        await Promise.resolve();
        await Promise.resolve();

        expect(runtime.rateLimitStore.getRiskReportOutstandingCommands()).toBe(
          leavePending === 'rate_limit' ? 1 : 0,
        );
        expect(runtime.quotaStore.getOutstandingCommands()).toBe(leavePending === 'quota' ? 1 : 0);
        expect(runtime.cacheStore.getOutstandingCommands()).toBe(leavePending === 'cache' ? 1 : 0);

        const outcome = await lifecycle.shutdown('SIGTERM');
        expect(outcome).toEqual({
          confirmed: expectedConfirmed,
          timedOut: false,
          fatal: false,
          exitCode: expectedExitCode,
          phase: expectedPhase,
        });
        expect(rateLimitRedis.status).toBe('end');
        expect(aiRedis.status).toBe('end');
        expect(dbClosed).toBe(true);
        expect(sigTarget.listenerCount('SIGTERM')).toBe(expectedRemainingSignals);

        if (expectedUnconfirmedRoles.length > 0) {
          expect(unconfirmed.at(-1)?.unconfirmedRedisClosers).toEqual([
            ...expectedUnconfirmedRoles,
          ]);
          const summaryLog = findLogEntryByMessage(
            entries,
            'AI Redis termination remained unconfirmed after upstream shutdown; retaining signal handlers for external supervision',
          );
          expect(summaryLog?.obj).toMatchObject({
            unconfirmedRedisClosers: [...expectedUnconfirmedRoles],
            dbCloseAttempted: true,
            dbCloseSucceeded: true,
          });
        } else {
          expect(unconfirmed).toHaveLength(0);
          const completeLog = findLogEntryByMessage(entries, 'Service shutdown complete');
          expect(completeLog?.obj).toMatchObject({
            dbCloseAttempted: true,
            dbCloseSucceeded: true,
          });
        }
      } finally {
        rlEvalGate.resolve([1, 60_000]);
        quotaEvalGate.resolve([1, 1, 199, 3_600, 20_787]);
        cacheEvalGate.resolve([0]);
        await Promise.resolve();
        await Promise.resolve();
        lifecycle.removeSignalHandlers();
      }
    },
  );

  it('handles already-aborted shutdown during active startup ownership without initiating lazy connections and confirms single disposal on unwind', async () => {
    const env = makeEnv();
    const { logger } = createSpyLogger();
    const repo = makeCombinedGraphAndEvidenceRepo(() => Promise.resolve(makeEvidenceBundle()));
    const events: string[] = [];
    const sigTarget = new FakeSignalTarget();

    // 1. Acquire startup ownership before triggering shutdown
    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 500,
      logger,
      setExitCode: () => undefined,
    });
    lifecycle.beginStartup();
    lifecycle.installSignalHandlers(sigTarget);

    const standardRedis = new FakeRuntimeRedisClient({
      initialStatus: 'ready',
      onQuit: (self) => {
        events.push('standard_redis.close');
        self.status = 'end';
        self.emit('end');
        return Promise.resolve('OK');
      },
    });
    lifecycle.addRedisClient(standardRedis);
    lifecycle.setCloseDb(() => {
      events.push('db.close');
      return Promise.resolve();
    });

    // 2. Trigger shutdown while startup ownership is held
    const shutdownPromise = lifecycle.shutdown('SIGTERM');
    expect(lifecycle.shutdownSignal.aborted).toBe(true);
    expect(lifecycle.isShuttingDown()).toBe(true);

    // 3. Compose real runtime while shutdown is already latched (real addConfirmedRedisCloser!)
    const rlRedis = new FakeRuntimeRedisClient({
      initialStatus: 'wait',
      onDisconnect: (self) => {
        events.push('rate_limit_redis.disconnect');
        self.status = 'end';
        self.emit('end');
      },
    });
    const aiRedis = new FakeRuntimeRedisClient({
      initialStatus: 'wait',
      onDisconnect: (self) => {
        events.push('ai_redis.disconnect');
        self.status = 'end';
        self.emit('end');
      },
    });
    let idx = 0;

    const runtime = createRiskReportProductionRuntime({
      env,
      logger,
      lifecycle,
      repository: repo,
      standardRedis,
      waitForStandardRedisReady: () => Promise.resolve(),
      redisTransport: {
        createClient: () => {
          idx += 1;
          return idx === 1 ? rlRedis : aiRedis;
        },
        connect: (c) => c.connect(),
        waitForReady: makeWaitForReadyHelper(),
      },
    });

    // 4. Admission stopped immediately; readiness exits aborted with zero lazy connect calls
    expect(runtime.admission.isStopping()).toBe(true);
    expect(() => runtime.admission.acquire()).toThrow(RiskReportAdmissionError);
    expect(await runtime.waitForRedisReadiness(1_000)).toEqual({
      aborted: true,
      standardRedisReady: false,
      riskReportRateLimitRedisReady: false,
      riskReportAiRedisReady: false,
    });
    expect(rlRedis.connectCalls).toBe(0);
    expect(aiRedis.connectCalls).toBe(0);
    expect(events).toEqual([]); // Downstream still blocked by startup ownership barrier

    // 5. Release startup ownership -> single confirmed disposal of both dedicated transports + DB
    lifecycle.endStartupOwnership();
    const outcome = await withTimeout(shutdownPromise, 1_000, 'already-aborted startup unwind');
    expect(outcome).toEqual({
      confirmed: true,
      timedOut: false,
      fatal: false,
      exitCode: 0,
      phase: 'closed',
    });
    expect(rlRedis.quitCalls).toBe(0);
    expect(aiRedis.quitCalls).toBe(0);
    expect(rlRedis.disconnectArgs).toEqual([false]);
    expect(aiRedis.disconnectArgs).toEqual([false]);
    expect(rlRedis.status).toBe('end');
    expect(aiRedis.status).toBe('end');
    expect(events).toEqual([
      'standard_redis.close',
      'rate_limit_redis.disconnect',
      'ai_redis.disconnect',
      'db.close',
    ]);
    expect(sigTarget.listenerCount('SIGTERM')).toBe(0);
  });

  it('orchestrates concurrent simulated readiness observers before lazy connect, cleans up listeners and timers across ready/error/end/timeout/abort paths, sanitizes AI diagnostics, and observes late settlements', async () => {
    const env = makeEnv();
    const repo = makeCombinedGraphAndEvidenceRepo(() => Promise.resolve(makeEvidenceBundle()));
    const waitHelper = makeWaitForReadyHelper();

    // 1. Order proof: all 3 readiness observers start BEFORE either lazy connect(), and abort listener cleans up on normal completion
    const order: string[] = [];
    const { logger: orderLogger } = createSpyLogger();
    const orderLifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 500,
      setExitCode: () => undefined,
    });
    const orderStd = new FakeRuntimeRedisClient({ initialStatus: 'ready' });
    const orderRl = new FakeRuntimeRedisClient({
      initialStatus: 'wait',
      onConnect: (self) => {
        order.push('connect:rl');
        self.status = 'ready';
        self.emit('ready');
        return Promise.resolve();
      },
    });
    const orderAi = new FakeRuntimeRedisClient({
      initialStatus: 'wait',
      onConnect: (self) => {
        order.push('connect:ai');
        self.status = 'ready';
        self.emit('ready');
        return Promise.resolve();
      },
    });
    let orderIdx = 0;
    const orderRuntime = createRiskReportProductionRuntime({
      env,
      logger: orderLogger,
      lifecycle: orderLifecycle,
      repository: repo,
      standardRedis: orderStd,
      waitForStandardRedisReady: () => {
        order.push('observe:std');
        return Promise.resolve();
      },
      redisTransport: {
        createClient: () => {
          orderIdx += 1;
          return orderIdx === 1 ? orderRl : orderAi;
        },
        connect: (c) => c.connect(),
        waitForReady: (c, ms) => {
          order.push(c === orderRl ? 'observe:rl' : 'observe:ai');
          return waitHelper(c, ms);
        },
      },
    });

    // Instrument shutdownSignal AFTER runtime construction so counts reflect ONLY waitForRedisReadiness
    let readinessAbortAdds = 0;
    let readinessAbortRemovals = 0;
    const origAdd = orderLifecycle.shutdownSignal.addEventListener.bind(
      orderLifecycle.shutdownSignal,
    );
    const origRemove = orderLifecycle.shutdownSignal.removeEventListener.bind(
      orderLifecycle.shutdownSignal,
    );
    orderLifecycle.shutdownSignal.addEventListener = (
      ...args: Parameters<AbortSignal['addEventListener']>
    ) => {
      if (args[0] === 'abort') readinessAbortAdds += 1;
      origAdd(...args);
    };
    orderLifecycle.shutdownSignal.removeEventListener = (
      ...args: Parameters<AbortSignal['removeEventListener']>
    ) => {
      if (args[0] === 'abort') readinessAbortRemovals += 1;
      origRemove(...args);
    };

    const orderSummary = await orderRuntime.waitForRedisReadiness(500);
    expect(orderSummary).toEqual({
      aborted: false,
      standardRedisReady: true,
      riskReportRateLimitRedisReady: true,
      riskReportAiRedisReady: true,
    });
    expect(order).toEqual(['observe:std', 'observe:rl', 'observe:ai', 'connect:rl', 'connect:ai']);
    expect(readinessAbortAdds).toBe(1);
    expect(readinessAbortRemovals).toBe(1);
    for (const c of [orderRl, orderAi]) {
      expect(c.listenerCount('ready')).toBe(0);
      expect(c.listenerCount('error')).toBe(0);
      expect(c.listenerCount('end')).toBe(0);
    }
    await orderLifecycle.shutdown('EXPLICIT');

    // 2. Error, end, and timeout readiness paths clean up all listeners & timers and sanitize AI logs
    vi.useFakeTimers();
    try {
      const { logger: degLogger, entries: degLogs } = createSpyLogger();
      const degLifecycle = createWorkerServiceLifecycle({
        serviceName: 'api',
        closeTimeoutMs: 500,
        setExitCode: () => undefined,
      });
      // rl emits error with secret; ai emits premature 'end'; std times out
      const degStd = new FakeRuntimeRedisClient({ initialStatus: 'connecting' });
      const degRl = new FakeRuntimeRedisClient({
        initialStatus: 'wait',
        onConnect: (self) => {
          self.status = 'reconnecting';
          self.emit(
            'error',
            new Error('AUTH failed redis://default:SECRET_REDIS_PW_74C3B@127.0.0.1:6380'),
          );
          return Promise.reject(new Error('AUTH failed SECRET_REDIS_PW_74C3B'));
        },
      });
      const degAi = new FakeRuntimeRedisClient({
        initialStatus: 'wait',
        onConnect: (self) => {
          self.status = 'end';
          self.emit('end');
          return Promise.resolve();
        },
      });
      let degIdx = 0;
      const degRuntime = createRiskReportProductionRuntime({
        env,
        logger: degLogger,
        lifecycle: degLifecycle,
        repository: repo,
        standardRedis: degStd,
        waitForStandardRedisReady: (ms) => waitHelper(degStd, ms),
        redisTransport: {
          createClient: () => {
            degIdx += 1;
            return degIdx === 1 ? degRl : degAi;
          },
          connect: (c) => c.connect(),
          waitForReady: waitHelper,
        },
      });

      const degPromise = degRuntime.waitForRedisReadiness(200);
      await vi.advanceTimersByTimeAsync(200);
      const degSummary = await degPromise;
      expect(degSummary).toEqual({
        aborted: false,
        standardRedisReady: false,
        riskReportRateLimitRedisReady: false,
        riskReportAiRedisReady: false,
      });
      expect(vi.getTimerCount()).toBe(0);
      for (const c of [degStd, degRl, degAi]) {
        expect(c.listenerCount('ready')).toBe(0);
        expect(c.listenerCount('error')).toBe(0);
        expect(c.listenerCount('end')).toBe(0);
      }

      // AI Redis warning logs must NEVER contain raw errors, credentials, or auth URLs
      const aiWarnings = degLogs.filter(
        (e) => e.level === 'warn' && isPlainRecord(e.args[0]) && typeof e.args[0].role === 'string',
      );
      expect(aiWarnings).toHaveLength(2);
      const serializedAiWarnings = JSON.stringify(aiWarnings);
      expect(serializedAiWarnings).not.toContain('SECRET_REDIS_PW_74C3B');
      expect(serializedAiWarnings).not.toContain('AUTH failed');
      expect(serializedAiWarnings).not.toContain('redis://');

      await degLifecycle.shutdown('EXPLICIT');
    } finally {
      vi.useRealTimers();
    }

    // 3. Mid-readiness shutdown aborts promptly, removes abort listener, and observes late settlements with zero post-close commands
    const stdGate = createDeferred();
    const rlGate = createDeferred();
    const aiGate = createDeferred();
    const { logger: cancelLogger } = createSpyLogger();
    const cancelLifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 500,
      setExitCode: () => undefined,
    });
    cancelLifecycle.beginStartup();
    const cancelStd = new FakeRuntimeRedisClient({ initialStatus: 'connecting' });
    cancelLifecycle.addRedisClient(cancelStd);
    const cancelRl = new FakeRuntimeRedisClient({
      initialStatus: 'wait',
      onConnect: () => Promise.resolve(),
    });
    const cancelAi = new FakeRuntimeRedisClient({
      initialStatus: 'wait',
      onConnect: () => Promise.resolve(),
    });
    let cancelIdx = 0;

    const cancelRuntime = createRiskReportProductionRuntime({
      env,
      logger: cancelLogger,
      lifecycle: cancelLifecycle,
      repository: repo,
      standardRedis: cancelStd,
      waitForStandardRedisReady: () => stdGate.promise,
      redisTransport: {
        createClient: () => {
          cancelIdx += 1;
          return cancelIdx === 1 ? cancelRl : cancelAi;
        },
        connect: (c) => c.connect(),
        waitForReady: (c) => (c === cancelRl ? rlGate.promise : aiGate.promise),
      },
    });

    let cancelAbortAdds = 0;
    let cancelAbortRemovals = 0;
    const cOrigAdd = cancelLifecycle.shutdownSignal.addEventListener.bind(
      cancelLifecycle.shutdownSignal,
    );
    const cOrigRemove = cancelLifecycle.shutdownSignal.removeEventListener.bind(
      cancelLifecycle.shutdownSignal,
    );
    cancelLifecycle.shutdownSignal.addEventListener = (
      ...args: Parameters<AbortSignal['addEventListener']>
    ) => {
      if (args[0] === 'abort') cancelAbortAdds += 1;
      cOrigAdd(...args);
    };
    cancelLifecycle.shutdownSignal.removeEventListener = (
      ...args: Parameters<AbortSignal['removeEventListener']>
    ) => {
      if (args[0] === 'abort') cancelAbortRemovals += 1;
      cOrigRemove(...args);
    };

    const readinessPromise = cancelRuntime.waitForRedisReadiness(5_000);
    const shutdownPromise = cancelLifecycle.shutdown('SIGTERM');
    const abortedSummary = await withTimeout(readinessPromise, 1_000, 'mid-readiness abort');
    expect(abortedSummary.aborted).toBe(true);
    expect(cancelAbortAdds).toBe(1);
    expect(cancelAbortRemovals).toBe(1);

    cancelLifecycle.endStartupOwnership();
    const outcome = await withTimeout(shutdownPromise, 1_000, 'mid-readiness shutdown unwind');
    expect(outcome).toMatchObject({ confirmed: true, exitCode: 0, phase: 'closed' });

    // Late readiness rejections & resolutions settle safely with zero post-close commands
    stdGate.reject(new Error('late std readiness fail'));
    rlGate.resolve();
    aiGate.reject(new Error('late ai readiness fail'));
    await Promise.resolve();
    await Promise.resolve();
    expect(cancelRl.evalKeys).toEqual([]);
    expect(cancelAi.evalKeys).toEqual([]);
  });

  it('aborts active loopback HTTP inference via Fastify preClose on direct app.close() without lifecycle shutdown', async () => {
    const env = makeEnv({ RUN_EMBEDDED_WORKER: true });
    const { logger } = createSpyLogger();
    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 5_000,
      setExitCode: () => undefined,
    });

    const standardRedis = new FakeRuntimeRedisClient({ initialStatus: 'ready' });
    const rlRedis = new FakeRuntimeRedisClient({ initialStatus: 'ready' });
    const aiRedis = new FakeRuntimeRedisClient({ initialStatus: 'ready' });
    let idx = 0;

    const fetchEntered = createDeferred();
    const fetchAborted = createDeferred();
    let closeResolvedBeforeAbort = false;

    const runtime = createRiskReportProductionRuntime({
      env,
      logger,
      lifecycle,
      repository: makeCombinedGraphAndEvidenceRepo(() => Promise.resolve(makeEvidenceBundle())),
      standardRedis,
      waitForStandardRedisReady: () => Promise.resolve(),
      redisTransport: {
        createClient: () => {
          idx += 1;
          return idx === 1 ? rlRedis : aiRedis;
        },
        waitForReady: makeWaitForReadyHelper(),
      },
      fetchImpl: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          fetchEntered.resolve();
          init?.signal?.addEventListener(
            'abort',
            () => {
              fetchAborted.resolve();
              reject(new Error('aborted by Fastify preClose'));
            },
            { once: true },
          );
        }),
    });

    const app = await buildApp({
      env,
      logger,
      repository: makeUnusedIngestionRepo(),
      riskReportService: runtime.service,
      riskReportAdmission: runtime.admission,
      rateLimitStore: runtime.rateLimitStoreConfig,
      checkDbHealth: () => Promise.resolve(true),
      githubPrecheck: dummyPrecheck,
      enqueuer: createStubIngestionEnqueuer(logger),
    });

    let clientReq: http.ClientRequest | undefined;
    try {
      const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
      const target = new URL(`/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`, baseUrl);
      const httpDone = createDeferred<number>();

      clientReq = http.request(target, {
        method: 'POST',
        agent: false,
        headers: {
          'content-type': 'application/json',
          'content-length': '2',
          connection: 'close',
        },
      });
      clientReq.on('error', () => {
        httpDone.resolve(0);
      });
      clientReq.once('response', (res) => {
        res.resume();
        res.once('end', () => {
          httpDone.resolve(res.statusCode ?? 0);
        });
      });
      clientReq.end('{}');

      await withTimeout(fetchEntered.promise, 5_000, 'direct app.close fetch entered');
      expect(runtime.admission.getActiveCount()).toBe(1);

      // Call app.close() DIRECTLY without invoking lifecycle.shutdown() or abortActive()
      let fetchAbortedFlag = false;
      void fetchAborted.promise.then(() => {
        fetchAbortedFlag = true;
      });
      const closePromise = app.close().then(() => {
        if (!fetchAbortedFlag) {
          closeResolvedBeforeAbort = true;
        }
      });

      await withTimeout(fetchAborted.promise, 5_000, 'preClose aborted inference');
      expect(runtime.admission.isStopping()).toBe(true);
      expect(runtime.admission.isAccepting()).toBe(false);
      expect(() => runtime.admission.acquire()).toThrow(RiskReportAdmissionError);

      const status = await withTimeout(httpDone.promise, 5_000, 'HTTP response on direct close');
      expect(status).toBe(503);

      await withTimeout(closePromise, 5_000, 'direct app.close resolved');
      expect(closeResolvedBeforeAbort).toBe(false);
      expect(runtime.admission.getActiveCount()).toBe(0);
      // Prove lifecycle.shutdownSignal was NOT the source of cancellation
      expect(lifecycle.shutdownSignal.aborted).toBe(false);
      expect(lifecycle.isShuttingDown()).toBe(false);
    } finally {
      clientReq?.destroy();
      await app.close().catch(() => undefined);
      await lifecycle.shutdown('EXPLICIT');
    }
  }, 30_000);

  it('executes full lifecycle shutdown during active loopback HTTP inference in strict ordered disposal', async () => {
    const env = makeEnv({ RUN_EMBEDDED_WORKER: true });
    const { logger } = createSpyLogger();
    const events: string[] = [];
    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 5_000,
      setExitCode: () => undefined,
    });

    const standardRedis = new FakeRuntimeRedisClient({
      initialStatus: 'ready',
      onQuit: (self) => {
        events.push('standard_redis.close');
        self.status = 'end';
        self.emit('end');
        return Promise.resolve('OK');
      },
    });
    const rlRedis = new FakeRuntimeRedisClient({
      initialStatus: 'ready',
      onQuit: (self) => {
        events.push('rate_limit_redis.close');
        self.status = 'end';
        self.emit('end');
        return Promise.resolve('OK');
      },
    });
    const aiRedis = new FakeRuntimeRedisClient({
      initialStatus: 'ready',
      onQuit: (self) => {
        events.push('ai_redis.close');
        self.status = 'end';
        self.emit('end');
        return Promise.resolve('OK');
      },
    });
    lifecycle.addRedisClient(standardRedis);
    lifecycle.setQueue({
      close: () => {
        events.push('queue.close');
        return Promise.resolve();
      },
    });
    lifecycle.setCloseDb(() => {
      events.push('db.close');
      return Promise.resolve();
    });

    let cIdx = 0;
    const fetchEntered = createDeferred();
    const fetchAborted = createDeferred();

    const runtime = createRiskReportProductionRuntime({
      env,
      logger,
      lifecycle,
      repository: makeCombinedGraphAndEvidenceRepo(() => Promise.resolve(makeEvidenceBundle())),
      standardRedis,
      waitForStandardRedisReady: () => Promise.resolve(),
      redisTransport: {
        createClient: () => {
          cIdx += 1;
          return cIdx === 1 ? rlRedis : aiRedis;
        },
        waitForReady: makeWaitForReadyHelper(),
      },
      fetchImpl: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          events.push('fetch.entered');
          fetchEntered.resolve();
          init?.signal?.addEventListener(
            'abort',
            () => {
              events.push('fetch.aborted');
              fetchAborted.resolve();
              reject(new Error('aborted'));
            },
            { once: true },
          );
        }),
    });

    const app = await buildApp({
      env,
      logger,
      repository: makeUnusedIngestionRepo(),
      riskReportService: runtime.service,
      riskReportAdmission: runtime.admission,
      rateLimitStore: runtime.rateLimitStoreConfig,
      checkDbHealth: () => Promise.resolve(true),
      githubPrecheck: dummyPrecheck,
      enqueuer: createStubIngestionEnqueuer(logger),
      onAppCreated: (createdApp) => {
        lifecycle.setHttpClose(async () => {
          events.push('http.close.start');
          await createdApp.close();
          events.push('http.close.done');
        });
      },
    });

    let clientReq: http.ClientRequest | undefined;
    try {
      const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
      const target = new URL(`/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`, baseUrl);
      const httpDone = createDeferred<number>();

      clientReq = http.request(target, {
        method: 'POST',
        agent: false,
        headers: {
          'content-type': 'application/json',
          'content-length': '2',
          connection: 'close',
        },
      });
      clientReq.on('error', () => {
        httpDone.resolve(0);
      });
      clientReq.once('response', (res) => {
        res.resume();
        res.once('end', () => {
          httpDone.resolve(res.statusCode ?? 0);
        });
      });
      clientReq.end('{}');

      await withTimeout(fetchEntered.promise, 5_000, 'active fetch entered');
      expect(runtime.admission.getActiveCount()).toBe(1);

      const shutdownPromise = lifecycle.shutdown('SIGTERM');
      await withTimeout(fetchAborted.promise, 5_000, 'fetch aborted during shutdown');

      const status = await withTimeout(httpDone.promise, 5_000, 'HTTP response after abort');
      expect(status).toBe(503);

      const outcome = await withTimeout(shutdownPromise, 5_000, 'ordered shutdown outcome');
      expect(outcome).toMatchObject({ confirmed: true, exitCode: 0, phase: 'closed' });
      expect(runtime.admission.getActiveCount()).toBe(0);
      expect(events).toEqual([
        'fetch.entered',
        'fetch.aborted',
        'http.close.start',
        'http.close.done',
        'queue.close',
        'standard_redis.close',
        'rate_limit_redis.close',
        'ai_redis.close',
        'db.close',
      ]);
    } finally {
      clientReq?.destroy();
      await lifecycle.shutdown('EXPLICIT');
    }
  }, 30_000);

  it('retains admission lease and blocks downstream disposal after loopback HTTP client disconnect while non-cancellable DB work remains pending, then executes deferred cleanup once on settlement', async () => {
    const env = makeEnv({ RUN_EMBEDDED_WORKER: true });
    const { logger } = createSpyLogger();
    const dbEntered = createDeferred();
    const dbRelease = createDeferred<RiskReportInternalEvidenceBundle>();
    const dbEvents: string[] = [];
    const fetchCalls = { count: 0 };

    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 80,
      setExitCode: () => undefined,
    });
    const dbStd = new FakeRuntimeRedisClient({
      initialStatus: 'ready',
      onQuit: (self) => {
        dbEvents.push('standard_redis');
        self.status = 'end';
        self.emit('end');
        return Promise.resolve('OK');
      },
    });
    const dbRl = new FakeRuntimeRedisClient({
      initialStatus: 'ready',
      onQuit: (self) => {
        dbEvents.push('rate_limit_redis');
        self.status = 'end';
        self.emit('end');
        return Promise.resolve('OK');
      },
    });
    const dbAi = new FakeRuntimeRedisClient({
      initialStatus: 'ready',
      onQuit: (self) => {
        dbEvents.push('ai_redis');
        self.status = 'end';
        self.emit('end');
        return Promise.resolve('OK');
      },
    });
    lifecycle.addRedisClient(dbStd);
    lifecycle.setCloseDb(() => {
      dbEvents.push('db');
      return Promise.resolve();
    });

    let dbIdx = 0;
    const runtime = createRiskReportProductionRuntime({
      env,
      logger,
      lifecycle,
      repository: makeCombinedGraphAndEvidenceRepo(() => {
        dbEntered.resolve();
        return dbRelease.promise;
      }),
      standardRedis: dbStd,
      waitForStandardRedisReady: () => Promise.resolve(),
      redisTransport: {
        createClient: () => {
          dbIdx += 1;
          return dbIdx === 1 ? dbRl : dbAi;
        },
        waitForReady: makeWaitForReadyHelper(),
      },
      fetchImpl: () => {
        fetchCalls.count += 1;
        return Promise.resolve(makeValidGeminiHttpResponse());
      },
    });

    // Observe entry into the real onClose admission waitForIdle() barrier without replacing its behavior
    const waitForIdleEntered = createDeferred();
    let waitForIdleSettled = false;
    const origWaitForIdle = runtime.admission.waitForIdle;
    const waitForIdleSpy = vi.spyOn(runtime.admission, 'waitForIdle').mockImplementation((opts) => {
      waitForIdleEntered.resolve();
      return origWaitForIdle(opts).then((res) => {
        waitForIdleSettled = true;
        return res;
      });
    });

    const app = await buildApp({
      env,
      logger,
      repository: makeUnusedIngestionRepo(),
      riskReportService: runtime.service,
      riskReportAdmission: runtime.admission,
      rateLimitStore: runtime.rateLimitStoreConfig,
      checkDbHealth: () => Promise.resolve(true),
      githubPrecheck: dummyPrecheck,
      enqueuer: createStubIngestionEnqueuer(logger),
      onAppCreated: (createdApp) => {
        lifecycle.setHttpClose(() => createdApp.close());
      },
    });

    let clientReq: http.ClientRequest | undefined;
    let shutdownPromise: Promise<ShutdownOutcome> | undefined;
    let pendingCleanup: Promise<ShutdownOutcome> | undefined;

    try {
      const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
      const target = new URL(`/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`, baseUrl);

      // Observe the actual server-side TCP socket close event before initiating the request
      const serverSocketClosed = createDeferred();
      app.server.once('connection', (socket) => {
        socket.once('close', () => {
          serverSocketClosed.resolve();
        });
      });

      clientReq = http.request(target, {
        method: 'POST',
        agent: false,
        headers: {
          'content-type': 'application/json',
          'content-length': '2',
          connection: 'close',
        },
      });
      clientReq.on('error', () => undefined);
      const clientClosed = createDeferred();
      clientReq.once('close', () => {
        clientClosed.resolve();
      });
      clientReq.end('{}');

      // 1. Wait until DB retrieval has entered and holds an active admission lease
      await withTimeout(dbEntered.promise, 5_000, 'loopback DB retrieval entered');
      expect(runtime.admission.getActiveCount()).toBe(1);

      // 2. Disconnect loopback HTTP client and confirm BOTH client-side and server-side sockets closed
      clientReq.destroy();
      await withTimeout(clientClosed.promise, 5_000, 'loopback client socket closed');
      await withTimeout(serverSocketClosed.promise, 5_000, 'loopback server socket closed');
      expect(runtime.admission.getActiveCount()).toBe(1);

      // 3. Even after server-side socket closure, real onClose waitForIdle() stays pending and blocks disposal
      shutdownPromise = lifecycle.shutdown('SIGTERM');
      await withTimeout(waitForIdleEntered.promise, 5_000, 'onClose admission waitForIdle entered');
      expect(waitForIdleSpy).toHaveBeenCalledTimes(1);
      expect(waitForIdleSettled).toBe(false);
      expect(runtime.admission.getActiveCount()).toBe(1);
      expect(dbEvents).toEqual([]);

      const timedOutOutcome = await withTimeout(
        shutdownPromise,
        5_000,
        'shutdown observation timeout',
      );
      pendingCleanup = timedOutOutcome.pendingCleanup;
      expect(timedOutOutcome).toMatchObject({
        confirmed: false,
        timedOut: true,
        exitCode: 1,
        phase: 'unconfirmed_shutdown',
      });
      expect(waitForIdleSettled).toBe(false);
      expect(dbEvents).toEqual([]);
      expect(runtime.admission.getActiveCount()).toBe(1);

      // 4. Late DB settlement releases admission lease -> waitForIdle resolves -> single ordered deferred cleanup
      dbRelease.resolve(makeEvidenceBundle());
      if (pendingCleanup === undefined) {
        throw new Error('Expected pendingCleanup promise on unconfirmed timeout outcome.');
      }
      const lateOutcome = await withTimeout(
        pendingCleanup,
        5_000,
        'deferred cleanup after late DB settlement',
      );
      expect(waitForIdleSettled).toBe(true);
      expect(lateOutcome).toEqual({
        confirmed: true,
        timedOut: true,
        fatal: false,
        exitCode: 1,
        phase: 'closed',
      });
      expect(runtime.admission.getActiveCount()).toBe(0);
      expect(fetchCalls.count).toBe(0);
      expect(dbEvents).toEqual(['standard_redis', 'rate_limit_redis', 'ai_redis', 'db']);
    } finally {
      dbRelease.resolve(makeEvidenceBundle());
      clientReq?.destroy();
      waitForIdleSpy.mockRestore();
      if (shutdownPromise !== undefined) {
        const settledOutcome = await shutdownPromise.catch(() => undefined);
        pendingCleanup ??= settledOutcome?.pendingCleanup;
      }
      if (pendingCleanup !== undefined) {
        await pendingCleanup.catch(() => undefined);
      }
      await lifecycle.shutdown('EXPLICIT').catch(() => undefined);
    }
  }, 30_000);

  it('propagates unconfirmed AI Redis termination truthfully while closing PostgreSQL after confirmed upstream drain', async () => {
    const env = makeEnv();
    const { logger, entries } = createSpyLogger();
    const sigTarget = new FakeSignalTarget();
    const unconfirmed: UnconfirmedShutdownInfo[] = [];
    const events: string[] = [];

    const lifecycle = createWorkerServiceLifecycle({
      serviceName: 'api',
      closeTimeoutMs: 500,
      logger,
      setExitCode: () => undefined,
      onUnconfirmedShutdown: (info) => {
        unconfirmed.push(info);
      },
    });
    lifecycle.installSignalHandlers(sigTarget);

    const stdRedis = new FakeRuntimeRedisClient({
      initialStatus: 'ready',
      onQuit: (self) => {
        events.push('standard_redis');
        self.status = 'end';
        self.emit('end');
        return Promise.resolve('OK');
      },
    });
    const rlRedis = new FakeRuntimeRedisClient({
      initialStatus: 'ready',
      onQuit: (self) => {
        events.push('rate_limit_redis');
        self.status = 'end';
        self.emit('end');
        return Promise.resolve('OK');
      },
    });
    // AI Redis never reaches terminal 'end' status
    const stuckAiRedis = new FakeRuntimeRedisClient({
      initialStatus: 'ready',
      onQuit: () => new Promise(() => undefined),
      onDisconnect: () => {
        events.push('ai_redis.disconnect_stuck');
      },
    });

    lifecycle.addRedisClient(stdRedis);
    lifecycle.setCloseDb(() => {
      events.push('db.close');
      return Promise.resolve();
    });

    let idx = 0;
    const runtime = createRiskReportProductionRuntime({
      env,
      logger,
      lifecycle,
      repository: makeCombinedGraphAndEvidenceRepo(() => Promise.resolve(makeEvidenceBundle())),
      standardRedis: stdRedis,
      waitForStandardRedisReady: () => Promise.resolve(),
      confirmedCloseTimeoutMs: 40,
      redisTransport: {
        createClient: () => {
          idx += 1;
          return idx === 1 ? rlRedis : stuckAiRedis;
        },
        waitForReady: makeWaitForReadyHelper(),
      },
    });

    const app = await buildApp({
      env,
      logger,
      repository: makeUnusedIngestionRepo(),
      riskReportService: runtime.service,
      riskReportAdmission: runtime.admission,
      rateLimitStore: runtime.rateLimitStoreConfig,
      checkDbHealth: () => Promise.resolve(true),
      githubPrecheck: dummyPrecheck,
      enqueuer: createStubIngestionEnqueuer(logger),
      onAppCreated: (createdApp) => {
        lifecycle.setHttpClose(() => createdApp.close());
      },
    });

    try {
      const outcome = await lifecycle.shutdown('SIGTERM');
      expect(outcome).toEqual({
        confirmed: false,
        timedOut: false,
        fatal: false,
        exitCode: 1,
        phase: 'unconfirmed_shutdown',
      });
      expect(events).toEqual([
        'standard_redis',
        'rate_limit_redis',
        'ai_redis.disconnect_stuck',
        'db.close',
      ]);
      expect(unconfirmed.at(-1)?.unconfirmedRedisClosers).toEqual(['risk_report_ai_redis']);
      expect(sigTarget.listenerCount('SIGTERM')).toBe(1);
      const summaryLog = findLogEntryByMessage(
        entries,
        'AI Redis termination remained unconfirmed after upstream shutdown; retaining signal handlers for external supervision',
      );
      expect(summaryLog?.obj).toMatchObject({
        dbCloseAttempted: true,
        dbCloseSucceeded: true,
      });
    } finally {
      lifecycle.removeSignalHandlers();
      await app.close().catch(() => undefined);
    }
  });
});
