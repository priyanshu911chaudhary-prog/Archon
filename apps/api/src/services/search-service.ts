import {
  EMBEDDING_MAX_BATCH_SIZE,
  SEARCH_MAX_INDEX_NODES,
  type EmbeddingStatusResponse,
  type SearchRequest,
  type SearchResponse,
} from '@archon/shared';
import {
  SearchRepositoryError,
  claimEmbeddingIndex,
  finishEmbeddingIndex,
  loadEmbeddingSources,
  readEmbeddingStatus,
  retrieveSearch,
  writeEmbeddingBatch,
  type ArchonDatabase,
  type SearchIdentity,
} from '@archon/db';
import { isSafeEmbeddingText, prepareEmbeddingDocument } from '../ai/embedding-input.js';
import { EmbeddingFailure, type EmbeddingProvider } from '../ai/embedding-provider.js';
import type { RiskReportAdmissionController } from '../ai/risk-report-admission.js';

const MAX_SLICE_VECTORS = 32;
const MAX_SLICE_MS = 45_000;
const PROVIDER_TIMEOUT_MS = 12_000;

export interface SearchService {
  readonly status: (repoId: string, signal: AbortSignal) => Promise<EmbeddingStatusResponse>;
  readonly index: (
    identity: SearchIdentity,
    signal: AbortSignal,
  ) => Promise<EmbeddingStatusResponse>;
  readonly search: (
    repoId: string,
    input: SearchRequest,
    signal: AbortSignal,
  ) => Promise<SearchResponse>;
}

export function createSearchService(options: {
  readonly db: ArchonDatabase;
  readonly enabled: boolean;
  readonly provider: EmbeddingProvider;
  readonly indexAdmission: RiskReportAdmissionController;
  readonly readAdmission: RiskReportAdmissionController;
}): SearchService {
  const { db, enabled, provider, indexAdmission, readAdmission } = options;
  const checkSignal = (signal: AbortSignal) => {
    if (signal.aborted) throw new EmbeddingFailure('cancelled');
  };
  return {
    status: (repoId, signal) =>
      readAdmission.runWithLease(
        async (lease) => {
          const status = await readEmbeddingStatus(db, repoId, enabled);
          checkSignal(lease.signal);
          return status;
        },
        { signal },
      ),
    index: (identity, signal) =>
      indexAdmission.runWithLease(
        async (lease) => {
          if (!enabled) throw new EmbeddingFailure('disabled');
          checkSignal(lease.signal);
          const started = performance.now();
          const claim = await claimEmbeddingIndex(db, identity);
          let completed = 0;
          let outcome: 'ready' | 'degraded' | 'failed';
          let failure: Error | undefined;
          try {
            checkSignal(lease.signal);
            const sources = await loadEmbeddingSources(db, claim);
            const missing: {
              nodeId: string;
              text: string;
              inputHash: string;
              contentHash: string;
            }[] = [];
            let skipped = 0;
            for (const source of sources) {
              const prepared = prepareEmbeddingDocument(source);
              if (prepared === null) {
                skipped += 1;
              } else if (source.inputHash === prepared.inputHash) {
                completed += 1;
              } else {
                missing.push({ nodeId: source.id, ...prepared });
              }
            }
            const selected = missing.slice(0, MAX_SLICE_VECTORS);
            for (let offset = 0; offset < selected.length; offset += EMBEDDING_MAX_BATCH_SIZE) {
              checkSignal(lease.signal);
              const remaining = MAX_SLICE_MS - (performance.now() - started);
              if (remaining < 1000) break;
              const batch = selected.slice(offset, offset + EMBEDDING_MAX_BATCH_SIZE);
              const vectors = await provider.embedDocuments(
                batch.map((item) => item.text),
                lease.signal,
                Math.min(PROVIDER_TIMEOUT_MS, remaining),
              );
              checkSignal(lease.signal);
              if (vectors.length !== batch.length) throw new EmbeddingFailure('invalid_response');
              const items = batch.map((item, i) => {
                const embedding = vectors[i];
                if (embedding === undefined) throw new EmbeddingFailure('invalid_response');
                return {
                  nodeId: item.nodeId,
                  inputHash: item.inputHash,
                  contentHash: item.contentHash,
                  embedding,
                };
              });
              await writeEmbeddingBatch(db, {
                repoId: claim.repoId,
                token: claim.token,
                commitSha: claim.commitSha,
                graphPersistedAt: new Date(claim.graphPersistedAt),
                items,
              });
              completed += batch.length;
            }
            outcome = completed === sources.length && skipped === 0 ? 'ready' : 'degraded';
          } catch (error) {
            failure = error instanceof Error ? error : new Error('Embedding indexing failed.');
            outcome = completed > 0 ? 'degraded' : 'failed';
          }
          // No abandonment of a DB operation. If the generation has expired or been superseded,
          // finalization rejects, leaving the newer owner's status untouched.
          await finishEmbeddingIndex(db, claim, outcome);
          checkSignal(lease.signal);
          if (failure !== undefined && !(failure instanceof EmbeddingFailure)) throw failure;
          const status = await readEmbeddingStatus(db, identity.repoId, enabled);
          return failure instanceof EmbeddingFailure &&
            failure.code === 'provider_quota' &&
            failure.retryAfterSec !== undefined
            ? { ...status, providerRetryAfterSec: failure.retryAfterSec }
            : status;
        },
        { signal },
      ),
    search: (repoId, input, signal) =>
      readAdmission.runWithLease(
        async (lease) => {
          const { query, mode, limit, ...snapshot } = input;
          const identity = { repoId, ...snapshot };
          const index = await readEmbeddingStatus(db, repoId, enabled);
          checkSignal(lease.signal);
          // Validate snapshot identity before any quota reservation, not just before returning results.
          if (
            index.commitSha !== snapshot.commitSha ||
            index.graphPersistedAt !== snapshot.graphPersistedAt
          ) {
            throw new SearchRepositoryError('stale');
          }
          if (index.totalNodes > 10000) throw new SearchRepositoryError('budget');
          let fallbackReason: SearchResponse['fallbackReason'] = null;
          let vector: number[] | null = null;
          let providerRetryAfterSec: number | undefined;
          if (mode !== 'keyword') {
            if (!enabled) fallbackReason = 'disabled';
            else if (index.indexedNodes === 0 || index.indexedNodes > SEARCH_MAX_INDEX_NODES)
              fallbackReason = 'index_unavailable';
            else if (!isSafeEmbeddingText(query)) fallbackReason = 'unsafe_query';
            else {
              try {
                vector = await provider.embedQuery(query, lease.signal, PROVIDER_TIMEOUT_MS);
              } catch (error) {
                checkSignal(lease.signal);
                if (!(error instanceof EmbeddingFailure)) throw error;
                fallbackReason =
                  error.code === 'provider_quota'
                    ? 'provider_rate_limited'
                    : 'provider_unavailable';
                if (error.code === 'provider_quota') providerRetryAfterSec = error.retryAfterSec;
              }
            }
          }
          checkSignal(lease.signal);
          const retrieved = await retrieveSearch(
            db,
            identity,
            query,
            fallbackReason === null ? mode : 'keyword',
            vector,
            limit,
            enabled,
          );
          checkSignal(lease.signal);
          if (retrieved.mode !== mode && fallbackReason === null)
            fallbackReason = 'index_unavailable';
          return {
            ...identity,
            requestedMode: mode,
            mode: retrieved.mode,
            fallbackReason,
            index:
              providerRetryAfterSec === undefined
                ? retrieved.index
                : { ...retrieved.index, providerRetryAfterSec },
            results: retrieved.results,
          };
        },
        { signal },
      ),
  };
}
