'use client';

import { useEffect, useRef, useState, type ReactElement } from 'react';
import {
  searchSnapshotSchema,
  searchRequestSchema,
  type SearchRequest,
  type SearchResponse,
  type EmbeddingStatusResponse,
  type RepositoryGraphViewResponse,
} from '@archon/shared/browser';
import { ApiClientError } from '@/lib/api/client';
import { useApiSession } from '@/providers/api-session-provider';
import {
  evidenceButtonClass,
  type LifecycleRejection,
} from '@/components/repositories/source-evidence';

type Mode = SearchRequest['mode'];
type Action = 'status' | 'index' | 'search';
const fallbackMessages: Record<NonNullable<SearchResponse['fallbackReason']>, string> = {
  disabled: 'Semantic retrieval is disabled.',
  index_unavailable: 'No compatible semantic index is available.',
  unsafe_query: 'The query cannot be sent to the embedding provider.',
  provider_unavailable: 'The embedding provider is unavailable.',
  provider_rate_limited:
    'The embedding provider is rate limited. Keyword search remains available.',
};

export function SearchPanel({
  graph,
  isCurrent,
  onUnavailable,
  onInspect,
  onClearInspection,
}: {
  readonly graph: RepositoryGraphViewResponse;
  readonly isCurrent: () => boolean;
  readonly onUnavailable: LifecycleRejection;
  readonly onInspect: (id: string) => void;
  readonly onClearInspection: () => void;
}): ReactElement {
  const { client } = useApiSession();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<Mode>('keyword');
  const [status, setStatus] = useState<EmbeddingStatusResponse | null>(null);
  const [report, setReport] = useState<SearchResponse | null>(null);
  const [pending, setPending] = useState<Action | null>(null);
  const [error, setError] = useState<string | null>(null);
  const activeRef = useRef<AbortController | null>(null);
  const repository = graph.repository;
  const snapshot = searchSnapshotSchema.safeParse({
    commitSha: repository.commitSha,
    graphPersistedAt: repository.graphPersistedAt,
  });
  const request = snapshot.success
    ? searchRequestSchema.safeParse({ ...snapshot.data, query, mode, limit: 20 })
    : null;
  useEffect(
    () => () => {
      activeRef.current?.abort();
      activeRef.current = null;
    },
    [],
  );

  function clearResults(): void {
    setReport(null);
    onClearInspection();
  }
  async function run(action: Action): Promise<void> {
    if (activeRef.current !== null || !snapshot.success || !isCurrent()) return;
    const controller = new AbortController();
    activeRef.current = controller;
    setPending(action);
    setError(null);
    clearResults();
    setStatus(null);
    try {
      if (action === 'search') {
        if (!request?.success) throw new Error('Invalid search request.');
        const result = await client.searchRepository(
          repository.repoId,
          request.data,
          controller.signal,
        );
        if (activeRef.current !== controller || controller.signal.aborted || !isCurrent()) return;
        setReport(result);
        setStatus(result.index);
      } else {
        const result =
          action === 'index'
            ? await client.indexRepository(repository.repoId, snapshot.data, controller.signal)
            : await client.getEmbeddingStatus(repository.repoId, snapshot.data, controller.signal);
        if (activeRef.current !== controller || controller.signal.aborted || !isCurrent()) return;
        setStatus(result);
      }
    } catch (cause: unknown) {
      if (activeRef.current !== controller || !isCurrent()) return;
      if (cause instanceof ApiClientError) {
        if (
          cause.code === 'RESPONSE_IDENTITY_MISMATCH' ||
          ['REPO_NOT_FOUND', 'REPO_EXPIRED', 'GRAPH_NOT_READY', 'SEARCH_SNAPSHOT_STALE'].includes(
            cause.code,
          )
        ) {
          onUnavailable(cause);
          return;
        }
        setError(
          cause.message +
            (action === 'index'
              ? ' Check index status before continuing; the server outcome may be uncertain.'
              : ' Retry explicitly when appropriate.'),
        );
      } else setError('Unable to verify repository search. Retry explicitly.');
    } finally {
      if (activeRef.current === controller) {
        activeRef.current = null;
        setPending(null);
      }
    }
  }
  return (
    <section aria-label="Repository code search" className="archon-panel min-w-0 space-y-2">
      <h3 className="font-semibold">Repository code search</h3>
      <button
        type="button"
        className={evidenceButtonClass}
        aria-expanded={open}
        disabled={!snapshot.success || pending !== null}
        onClick={() => {
          setOpen(!open);
          clearResults();
          setStatus(null);
          setError(null);
        }}
      >
        {open ? 'Close repository search' : 'Open repository search'}
      </button>
      {!snapshot.success && <p>Search requires a verified commit and graph snapshot.</p>}
      {open && (
        <>
          <p className="text-sm text-slate-600">
            Search the entire analyzed repository, not just visible graph nodes. Semantic indexing
            sends eligible redacted stored excerpts to the configured embedding provider. Semantic
            and hybrid searches may send your query; do not enter secrets.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={evidenceButtonClass}
              disabled={pending !== null}
              onClick={() => {
                void run('status');
              }}
            >
              Check index status
            </button>
            <button
              type="button"
              className={evidenceButtonClass}
              disabled={
                pending !== null ||
                !status?.enabled ||
                status.status === 'ready' ||
                status.status === 'processing'
              }
              onClick={() => {
                void run('index');
              }}
            >
              Index or continue
            </button>
          </div>
          {status !== null && (
            <div aria-label="Embedding index status" className="archon-index-status space-y-1">
              <p>
                Index: {status.status} · {status.enabled ? 'enabled' : 'disabled'}
              </p>
              <p>
                {status.indexedNodes} of {status.totalNodes} nodes indexed.
              </p>
              {status.totalNodes > 0 && (
                <progress
                  aria-label="Indexed node coverage"
                  className="archon-coverage-progress h-2.5 w-full"
                  value={status.indexedNodes}
                  max={status.totalNodes}
                />
              )}
              {status.indexedNodes < status.totalNodes && <p>Semantic coverage is incomplete.</p>}
              {status.providerRetryAfterSec !== undefined && (
                <p role="status">
                  Provider rate limit: wait at least {status.providerRetryAfterSec} seconds before
                  trying indexing or semantic retrieval again. Existing indexed nodes are retained.
                  Keyword search remains available.
                </p>
              )}
            </div>
          )}
          <form
            className="space-y-2"
            onSubmit={(event) => {
              event.preventDefault();
              void run('search');
            }}
          >
            <label className="block text-sm font-medium" htmlFor="repo-search-query">
              Repository search query
            </label>
            <input
              id="repo-search-query"
              type="search"
              className="w-full rounded border border-slate-300 px-3 py-2"
              value={query}
              maxLength={512}
              disabled={pending !== null}
              onChange={(event) => {
                setQuery(event.currentTarget.value);
                clearResults();
                setError(null);
              }}
            />
            <fieldset disabled={pending !== null} className="flex flex-wrap gap-3">
              <legend>Retrieval mode</legend>
              {(['keyword', 'semantic', 'hybrid'] as const).map((value) => (
                <label key={value}>
                  <input
                    type="radio"
                    name="repo-retrieval-mode"
                    value={value}
                    checked={mode === value}
                    onChange={() => {
                      setMode(value);
                      clearResults();
                      setError(null);
                    }}
                  />{' '}
                  {value}
                </label>
              ))}
            </fieldset>
            <button
              className={evidenceButtonClass}
              type="submit"
              disabled={pending !== null || request?.success !== true}
            >
              Search repository
            </button>
          </form>
          {pending !== null && (
            <div>
              <p role="status">
                {pending === 'index' ? 'Indexing a bounded slice…' : 'Checking repository search…'}
              </p>
              <button
                type="button"
                className={evidenceButtonClass}
                onClick={() => {
                  activeRef.current?.abort();
                }}
              >
                Cancel search operation
              </button>
            </div>
          )}
          {error !== null && <p role="alert">{error}</p>}
          {report !== null && (
            <section aria-label="Ranked search results" className="space-y-2">
              <p>
                Requested: {report.requestedMode} · Actual: {report.mode}
              </p>
              {report.fallbackReason !== null && (
                <p role="status">Keyword fallback: {fallbackMessages[report.fallbackReason]}</p>
              )}
              {report.results.length === 0 ? (
                <p>No matching results returned.</p>
              ) : (
                <ol className="space-y-2">
                  {report.results.map((row) => (
                    <li
                      key={row.id}
                      className="archon-result min-w-0 break-all rounded-lg border border-slate-200 p-2.5"
                    >
                      <p className="font-medium">{row.qualifiedName}</p>
                      <p>
                        {row.nodeType} · {row.filePath}:{row.startLine}–{row.endLine}
                      </p>
                      <p>
                        Keyword rank: {row.keywordRank ?? '—'} · Semantic rank:{' '}
                        {row.semanticRank ?? '—'}
                      </p>
                      <button
                        type="button"
                        className={evidenceButtonClass}
                        onClick={() => {
                          if (isCurrent()) onInspect(row.id);
                        }}
                      >
                        Inspect {row.name}
                      </button>
                    </li>
                  ))}
                </ol>
              )}
            </section>
          )}
        </>
      )}
    </section>
  );
}
