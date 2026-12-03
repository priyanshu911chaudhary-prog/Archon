import type { GraphQueryRepository, IngestionRepository } from '@archon/db';
import type { AppEnv, Logger } from '@archon/shared';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import type { RiskReportAdmissionController } from './ai/risk-report-admission.js';
import { registerErrorHandlers } from './errors.js';
import type { GitHubPrecheckClient } from './github/precheck.js';
import {
  DEFAULT_EMBEDDED_GRAPH_QUERY_CONCURRENCY,
  DEFAULT_STANDALONE_GRAPH_QUERY_CONCURRENCY,
  createGraphQueryAdmissionGate,
  type GraphQueryAdmissionGate,
} from './graph-admission.js';
import type { IngestionJobEnqueuer } from './queue/enqueuer.js';
import {
  buildRateLimitPluginOptions,
  createInMemoryRateLimitStore,
  type RateLimitStoreConfig,
} from './rate-limit.js';
import { registerGraphRoutes } from './routes/graph.js';
import { registerHealthRoute } from './routes/health.js';
import { registerJobsRoute } from './routes/jobs.js';
import { registerReposRoute } from './routes/repos.js';
import { registerSearchRoutes } from './routes/search.js';
import type { SearchRuntime } from './search-runtime.js';
import { registerRiskReportRoute, type RiskReportRouteService } from './routes/risk-report.js';
import { createGraphQueryService } from './services/graph-query-service.js';
import { createIngestionService } from './services/ingestion-service.js';

export const API_BODY_LIMIT_BYTES = 2048;

export interface BuildAppDependencies {
  readonly env: AppEnv;
  readonly logger: Logger;
  readonly repository: IngestionRepository;
  readonly graphQueryRepository?: GraphQueryRepository;
  readonly graphQueryAdmission?: GraphQueryAdmissionGate;
  readonly graphQueryMaxConcurrency?: number;
  readonly graphQueryMaxResponseBytes?: number;
  readonly graphRateLimitMax?: number;
  readonly graphRateLimitWindowMs?: number;
  readonly searchRuntime?: SearchRuntime;
  readonly riskReportService?: RiskReportRouteService;
  readonly riskReportAdmission?: RiskReportAdmissionController;
  readonly riskReportRateLimitMax?: number;
  readonly riskReportRateLimitWindowMs?: number;
  readonly checkDbHealth: () => Promise<boolean>;
  readonly checkRedisHealth?: () => Promise<boolean>;
  readonly githubPrecheck: Pick<GitHubPrecheckClient, 'precheckRepository'>;
  readonly enqueuer: IngestionJobEnqueuer;
  readonly rateLimitStore?: RateLimitStoreConfig;
  readonly rateLimitWindowMs?: number;
  readonly staleJobThresholdMs?: number;
  readonly onAppCreated?: (app: FastifyInstance) => void;
  readonly now?: () => Date;
}

export async function buildApp(deps: BuildAppDependencies): Promise<FastifyInstance> {
  // Hop-count trust via a function (never boolean `true`): trust only the first N
  // addresses counted from the socket; 0 disables proxy trust entirely.
  const trustedHops = deps.env.TRUST_PROXY_HOPS;
  const trustProxy: boolean | ((address: string, hop: number) => boolean) =
    trustedHops === 0 ? false : (_address: string, hop: number): boolean => hop < trustedHops;

  const loggerInstance: FastifyBaseLogger = deps.logger;

  const app = Fastify({
    loggerInstance,
    trustProxy,
    bodyLimit: API_BODY_LIMIT_BYTES,
  });

  deps.onAppCreated?.(app);

  try {
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);

    await app.register(helmet, {
      contentSecurityPolicy: false,
    });

    await app.register(cors, {
      origin: (origin, callback) => {
        // Non-browser clients send no Origin header; allow them (CORS only governs browsers).
        if (origin === undefined || origin === deps.env.WEB_ORIGIN) {
          callback(null, true);
          return;
        }
        callback(null, false);
      },
      methods: ['GET', 'POST', 'OPTIONS'],
      exposedHeaders: ['Retry-After'],
    });

    const store = deps.rateLimitStore ?? createInMemoryRateLimitStore();
    await app.register(rateLimit, buildRateLimitPluginOptions(store));

    registerErrorHandlers(app);

    const nowFn = deps.now ?? (() => new Date());
    const startedAtMs = nowFn().getTime();

    const ingestionService = createIngestionService({
      repository: deps.repository,
      githubPrecheck: deps.githubPrecheck,
      enqueuer: deps.enqueuer,
      logger: deps.logger,
      staleJobThresholdMs: deps.staleJobThresholdMs,
      now: nowFn,
    });

    registerHealthRoute(app, {
      checkDbHealth: deps.checkDbHealth,
      checkRedisHealth: deps.checkRedisHealth,
      workerMode: deps.env.RUN_EMBEDDED_WORKER ? 'embedded' : 'external',
      startedAtMs,
      now: () => nowFn().getTime(),
    });

    registerReposRoute(app, {
      ingestionService,
      rateLimitPerHour: deps.env.INGEST_RATE_LIMIT_PER_HOUR,
      rateLimitWindowMs: deps.rateLimitWindowMs,
    });

    registerJobsRoute(app, {
      ingestionService,
    });

    registerRiskReportRoute(app, {
      ...(deps.riskReportService !== undefined
        ? { riskReportService: deps.riskReportService }
        : {}),
      ...(deps.riskReportRateLimitMax !== undefined
        ? { rateLimitMax: deps.riskReportRateLimitMax }
        : {}),
      ...(deps.riskReportRateLimitWindowMs !== undefined
        ? { rateLimitWindowMs: deps.riskReportRateLimitWindowMs }
        : {}),
    });

    if (deps.riskReportAdmission !== undefined) {
      const riskReportAdmission = deps.riskReportAdmission;
      // Stop admission and abort active AI inference in preClose BEFORE Fastify's server.close()
      // waits for active HTTP requests, then confirm full admission idle in onClose (covering
      // disconnected clients whose handlers are still awaiting non-cancellable DB queries).
      app.addHook('preClose', () => {
        riskReportAdmission.stop();
        riskReportAdmission.abortActive();
        return Promise.resolve();
      });
      app.addHook('onClose', async () => {
        riskReportAdmission.stop();
        riskReportAdmission.abortActive();
        const idleResult = await riskReportAdmission.waitForIdle();
        if (!idleResult.idle) {
          throw new Error('Risk-report admission did not reach idle during HTTP shutdown.');
        }
      });
    }

    if (deps.searchRuntime !== undefined) {
      const runtime = deps.searchRuntime;
      app.addHook('preClose', () => {
        runtime.stop();
        return Promise.resolve();
      });
      app.addHook('onClose', () => runtime.drain());
      registerSearchRoutes(app, runtime.service);
    }

    if (deps.graphQueryRepository !== undefined) {
      const defaultMaxConcurrent = deps.env.RUN_EMBEDDED_WORKER
        ? DEFAULT_EMBEDDED_GRAPH_QUERY_CONCURRENCY
        : DEFAULT_STANDALONE_GRAPH_QUERY_CONCURRENCY;
      const admission =
        deps.graphQueryAdmission ??
        createGraphQueryAdmissionGate(deps.graphQueryMaxConcurrency ?? defaultMaxConcurrent);
      const graphQueryService = createGraphQueryService({
        repository: deps.graphQueryRepository,
        admission,
        logger: deps.logger,
        defaultHubThreshold: deps.env.HUB_THRESHOLD,
        maxResponseBytes: deps.graphQueryMaxResponseBytes,
        now: nowFn,
      });
      registerGraphRoutes(app, {
        graphQueryService,
        rateLimitMax: deps.graphRateLimitMax,
        rateLimitWindowMs: deps.graphRateLimitWindowMs,
      });

      // Immediately reject new graph reads when app.close() starts, then drain in-flight DB queries
      // before app.close() resolves and shared PostgreSQL resources are closed.
      app.addHook('preClose', () => {
        admission.stop();
        return Promise.resolve();
      });
      app.addHook('onClose', async () => {
        admission.stop();
        await admission.waitForIdle();
      });
    }

    return await app;
  } catch (err) {
    // When caller owns the Fastify instance via `onAppCreated`, defer closing to its coordinated
    // lifecycle shutdown so an `app.close()` rejection is never silently masked.
    if (deps.onAppCreated !== undefined) {
      throw err;
    }
    try {
      await app.close();
    } catch (closeErr) {
      throw new AggregateError(
        [err, closeErr],
        'Failed to construct Fastify app and failed to close partial instance.',
        { cause: closeErr },
      );
    }
    throw err;
  }
}
