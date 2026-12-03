import type { ArchonDatabase } from '@archon/db';
import type { AppEnv, Logger } from '@archon/shared';
import {
  closeRedisClientConfirmed,
  createFastFailRedisClient,
  type WorkerServiceLifecycle,
} from '@archon/worker';
import {
  createEmbeddingQuota,
  createGeminiEmbeddingProvider,
  EmbeddingFailure,
  type ReserveEmbeddingVector,
} from './ai/embedding-provider.js';
import { createRiskReportAdmissionController } from './ai/risk-report-admission.js';
import { createSearchService, type SearchService } from './services/search-service.js';

export interface SearchRuntime {
  readonly service: SearchService;
  readonly stop: () => void;
  readonly drain: () => Promise<void>;
}
export function createSearchRuntime(options: {
  env: AppEnv;
  logger: Logger;
  db: ArchonDatabase;
  lifecycle: WorkerServiceLifecycle;
}): SearchRuntime {
  const { env, logger, db, lifecycle } = options;
  const enabled =
    env.EMBEDDINGS_ENABLED && env.GEMINI_API_KEY !== undefined && env.GEMINI_API_KEY.trim() !== '';
  let reserveVector: ReserveEmbeddingVector = () =>
    Promise.reject(new EmbeddingFailure('disabled'));
  if (enabled) {
    const redis = createFastFailRedisClient({
      redisUrl: env.REDIS_URL,
      logger,
      reconnect: true,
      lazyConnect: true,
      commandPolicy: 'risk-report',
    });
    const quota = createEmbeddingQuota(redis, env.EMBEDDING_DAILY_VECTOR_LIMIT);
    try {
      lifecycle.addConfirmedRedisCloser('embedding_quota_redis', () =>
        closeRedisClientConfirmed(redis, {
          getOutstandingCommands: [quota.getOutstandingCommands],
        }),
      );
    } catch (cause) {
      redis.disconnect();
      throw cause;
    }
    if (!lifecycle.shutdownSignal.aborted) void redis.connect().catch(() => undefined);
    reserveVector = quota;
  }
  const provider = createGeminiEmbeddingProvider({
    enabled,
    apiKey: env.GEMINI_API_KEY,
    reserveVector,
  });
  const indexAdmission = createRiskReportAdmissionController({ maxConcurrent: 1 });
  const readAdmission = createRiskReportAdmissionController({ maxConcurrent: 2 });
  const stop = () => {
    indexAdmission.abortActive();
    readAdmission.abortActive();
  };
  if (lifecycle.shutdownSignal.aborted) stop();
  else lifecycle.shutdownSignal.addEventListener('abort', stop, { once: true });
  return {
    service: createSearchService({ db, enabled, provider, indexAdmission, readAdmission }),
    stop,
    async drain() {
      stop();
      const settled = await Promise.all([
        indexAdmission.waitForIdle(),
        readAdmission.waitForIdle(),
      ]);
      if (settled.some((result) => !result.idle)) throw new Error('Search admission not idle.');
      await provider.waitForIdle();
      lifecycle.shutdownSignal.removeEventListener('abort', stop);
    },
  };
}
