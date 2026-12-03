import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MAX_BATCH_SIZE,
  EMBEDDING_MODEL,
  normalizeEmbeddingVector,
} from '@archon/shared';
import { z } from 'zod';
import { isSafeEmbeddingText } from './embedding-input.js';
import {
  createRedisRiskReportQuotaStore,
  RiskReportQuotaError,
  type RiskReportQuotaRedisClient,
} from './risk-report-quota.js';

const MODEL = `models/${EMBEDDING_MODEL}`;
const BASE = `https://generativelanguage.googleapis.com/v1beta/${MODEL}`;
const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_REQUEST_BYTES = 32 * 1024;
const MAX_DEADLINE_MS = 15_000;
const DEFAULT_COOLDOWN_SEC = 65;
const MAX_COOLDOWN_SEC = 86_400;

// Only bounded, sanitized retry guidance is retained; no upstream body or credentials.
function cooldownSeconds(header: string | null): number {
  if (header === null) return DEFAULT_COOLDOWN_SEC;
  const value = header.trim();
  const seconds = /^\d+$/.test(value)
    ? Number(value)
    : /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)
      ? Math.ceil((Date.parse(value) - Date.now()) / 1000)
      : NaN;
  return Number.isNaN(seconds)
    ? DEFAULT_COOLDOWN_SEC
    : Math.max(DEFAULT_COOLDOWN_SEC, Math.min(MAX_COOLDOWN_SEC, seconds));
}

export type EmbeddingFailureCode =
  | 'disabled'
  | 'invalid_input'
  | 'busy'
  | 'cancelled'
  | 'timeout'
  | 'quota'
  | 'quota_unavailable'
  | 'provider_quota'
  | 'provider_unavailable'
  | 'invalid_response';

export class EmbeddingFailure extends Error {
  constructor(
    readonly code: EmbeddingFailureCode,
    readonly retryAfterSec?: number,
  ) {
    super(`Embedding operation failed: ${code}.`);
    this.name = 'EmbeddingFailure';
  }
}

export type ReserveEmbeddingVector = (signal: AbortSignal, timeoutMs: number) => Promise<void>;

/** Reuse the independently tested atomic UTC-day counter under a distinct fixed namespace.
 * Charge every input vector, including uncertain attempts. No refund or implicit retry.
 */
export function createEmbeddingQuota(
  client: RiskReportQuotaRedisClient,
  dailyLimit: number,
  deploymentNamespace?: string,
): ReserveEmbeddingVector & { readonly getOutstandingCommands: () => number } {
  const store = createRedisRiskReportQuotaStore({
    client,
    dailyLimit,
    keyPrefix: 'archon:quota:embedding-vector:v1',
    deploymentNamespace,
  });
  const reserve: ReserveEmbeddingVector = async (signal, timeoutMs) => {
    try {
      await store.reserveAttempt({ signal, timeoutMs });
    } catch (error) {
      throw new EmbeddingFailure(
        error instanceof RiskReportQuotaError && error.code === 'AI_QUOTA_EXHAUSTED'
          ? 'quota'
          : 'quota_unavailable',
      );
    }
  };
  return Object.assign(reserve, { getOutstandingCommands: store.getOutstandingCommands });
}

const vectorSchema = z.object({ values: z.array(z.number()).length(EMBEDDING_DIMENSIONS) });
const batchSchema = z.object({
  embeddings: z.array(vectorSchema).min(1).max(EMBEDDING_MAX_BATCH_SIZE),
});
const singleSchema = z.object({ embedding: vectorSchema });

async function readBoundedJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (type !== 'application/json' || response.body === null) {
    // Do not consume an untrusted error body.
    await response.body?.cancel().catch(() => undefined);
    throw new EmbeddingFailure('invalid_response');
  }
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_RESPONSE_BYTES)) {
    await response.body.cancel().catch(() => undefined);
    throw new EmbeddingFailure('invalid_response');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let complete = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      const item = await reader.read();
      if (item.done) break;
      const chunk: unknown = item.value;
      if (!(chunk instanceof Uint8Array)) throw new EmbeddingFailure('invalid_response');
      total += chunk.byteLength;
      if (total > MAX_RESPONSE_BYTES) throw new EmbeddingFailure('invalid_response');
      chunks.push(chunk);
    }
    signal.throwIfAborted();
    complete = true;
    return JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)),
    ) as unknown;
  } catch {
    throw new EmbeddingFailure('invalid_response');
  } finally {
    if (!complete) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export interface EmbeddingProviderOptions {
  readonly enabled: boolean;
  readonly apiKey?: string;
  readonly reserveVector: ReserveEmbeddingVector;
  readonly fetchImpl?: typeof fetch;
}

export interface EmbeddingProvider {
  readonly waitForIdle: () => Promise<void>;
  readonly embedDocuments: (
    texts: readonly string[],
    signal: AbortSignal,
    timeoutMs: number,
  ) => Promise<number[][]>;
  readonly embedQuery: (text: string, signal: AbortSignal, timeoutMs: number) => Promise<number[]>;
}

/**
 * Single-flight instance, one bounded REST dispatch, no automatic retry.
 * A caller timeout settles promptly but the instance remains busy until underlying
 * work settles, preventing non-cooperative transports from opening more requests.
 */
export function createGeminiEmbeddingProvider(
  options: EmbeddingProviderOptions,
): EmbeddingProvider {
  const apiKey = options.apiKey;
  const enabled = options.enabled;
  const reserve = options.reserveVector;
  const fetchImpl = options.fetchImpl ?? fetch;
  let active = false;
  let cooldownUntil = 0;
  let pending: Promise<number[][]> | null = null;

  async function request(
    texts: readonly string[],
    query: boolean,
    caller: AbortSignal,
    timeoutMs: number,
  ): Promise<number[][]> {
    if (!enabled || apiKey === undefined || apiKey.trim() === '')
      throw new EmbeddingFailure('disabled');
    if (caller.aborted) throw new EmbeddingFailure('cancelled');
    if (
      !Number.isFinite(timeoutMs) ||
      timeoutMs <= 0 ||
      timeoutMs > MAX_DEADLINE_MS ||
      texts.length < 1 ||
      texts.length > EMBEDDING_MAX_BATCH_SIZE ||
      (query && texts.length !== 1) ||
      !Array.from(texts).every(isSafeEmbeddingText)
    )
      throw new EmbeddingFailure('invalid_input');
    const key = apiKey;
    const requests = texts.map((text) => ({
      model: MODEL,
      content: { parts: [{ text }] },
      taskType: query ? 'CODE_RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT',
      outputDimensionality: EMBEDDING_DIMENSIONS,
    }));
    const body = JSON.stringify(query ? requests[0] : { requests });
    if (Buffer.byteLength(body, 'utf8') > MAX_REQUEST_BYTES)
      throw new EmbeddingFailure('invalid_input');
    const remainingCooldown = Math.ceil((cooldownUntil - performance.now()) / 1000);
    if (remainingCooldown > 0) throw new EmbeddingFailure('provider_quota', remainingCooldown);
    if (active) throw new EmbeddingFailure('busy');
    active = true;
    const started = performance.now();
    const controller = new AbortController();
    const signal = controller.signal;
    const onCaller = () => {
      controller.abort(new EmbeddingFailure('cancelled'));
    };
    const timer = setTimeout(() => {
      controller.abort(new EmbeddingFailure('timeout'));
    }, Math.ceil(timeoutMs));
    caller.addEventListener('abort', onCaller, { once: true });

    const checkDeadline = () => {
      if (performance.now() - started >= timeoutMs)
        controller.abort(new EmbeddingFailure('timeout'));
      signal.throwIfAborted();
    };
    const execute = async (): Promise<number[][]> => {
      try {
        for (const _ of requests) {
          checkDeadline();
          await reserve(
            signal,
            Math.max(1, Math.min(2_000, timeoutMs - (performance.now() - started))),
          );
        }
        checkDeadline();
        const response = await fetchImpl(
          `${BASE}:${query ? 'embedContent' : 'batchEmbedContents'}`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
            body,
            signal,
            redirect: 'error',
          },
        );
        if (!response.ok) {
          // Install cooldown before awaiting body cancellation, even for a late response.
          const retryAfterSec =
            response.status === 429
              ? cooldownSeconds(response.headers.get('retry-after'))
              : undefined;
          if (retryAfterSec !== undefined) {
            cooldownUntil = Math.max(cooldownUntil, performance.now() + retryAfterSec * 1000);
          }
          await response.body?.cancel().catch(() => undefined);
          throw new EmbeddingFailure(
            retryAfterSec === undefined ? 'provider_unavailable' : 'provider_quota',
            retryAfterSec,
          );
        }
        if (signal.aborted) await response.body?.cancel().catch(() => undefined);
        checkDeadline();
        const data = await readBoundedJson(response, signal);
        checkDeadline();
        try {
          const vectors = query
            ? [singleSchema.parse(data).embedding]
            : batchSchema.parse(data).embeddings;
          if (vectors.length !== requests.length) throw new EmbeddingFailure('invalid_response');
          return vectors.map((vector) => normalizeEmbeddingVector(vector.values));
        } catch {
          throw new EmbeddingFailure('invalid_response');
        }
      } catch (error) {
        if (signal.aborted) {
          const reason: unknown = signal.reason;
          if (reason instanceof EmbeddingFailure) throw reason;
          throw new EmbeddingFailure('cancelled');
        }
        if (error instanceof EmbeddingFailure) throw error;
        throw new EmbeddingFailure('provider_unavailable');
      } finally {
        active = false;
      }
    };
    let rejectAbort!: (error: EmbeddingFailure) => void;
    const abort = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    const onAbort = () => {
      const reason: unknown = signal.reason;
      rejectAbort(reason instanceof EmbeddingFailure ? reason : new EmbeddingFailure('cancelled'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const task = execute();
      pending = task;
      const clear = () => {
        if (pending === task) pending = null;
      };
      void task.then(clear, clear);
      return await Promise.race([task, abort]);
    } finally {
      clearTimeout(timer);
      caller.removeEventListener('abort', onCaller);
      signal.removeEventListener('abort', onAbort);
    }
  }

  return {
    waitForIdle: () =>
      pending?.then(
        () => undefined,
        () => undefined,
      ) ?? Promise.resolve(),
    embedDocuments: (texts, signal, timeoutMs) => request(texts, false, signal, timeoutMs),
    async embedQuery(text, signal, timeoutMs) {
      const [vector] = await request([text], true, signal, timeoutMs);
      if (vector === undefined) throw new EmbeddingFailure('invalid_response');
      return vector;
    },
  };
}
