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
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [indexExpanded, setIndexExpanded] = useState(false);
  const previewRegionRef = useRef<HTMLElement>(null);
  const previewHeadingRef = useRef<HTMLHeadingElement>(null);
  const rankedListRef = useRef<HTMLOListElement>(null);
  const returnPreviewRef = useRef<string | null>(null);
  useEffect(() => {
    if (previewId !== null) {
      if (window.innerWidth < 1280) {
        previewHeadingRef.current?.focus();
      } else {
        const region = previewRegionRef.current;
        const width = region?.parentElement?.clientWidth ?? 0;
        if (width > 0 && width < 620) region?.scrollIntoView({ block: 'nearest' });
      }
    } else if (returnPreviewRef.current !== null) {
      const id = returnPreviewRef.current;
      returnPreviewRef.current = null;
      rankedListRef.current?.querySelector<HTMLButtonElement>(`[data-preview-id="${id}"]`)?.focus();
    }
  }, [previewId]);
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
    setPreviewId(null);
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
  const preview = report?.results.find((row) => row.id === previewId);
  const previewPosition = report?.results.findIndex((row) => row.id === previewId) ?? -1;
  const visibleIds = new Set(graph.nodes.map((node) => node.id));
  return (
    <section
      aria-label="Repository code search"
      className="archon-panel archon-search-panel min-w-0 space-y-3"
    >
      <div className="archon-search-heading">
        <p className="archon-section-kicker">Discovery</p>
        <h3 className="font-semibold">Repository code search</h3>
        <p className="archon-search-muted">Find code across the analyzed repository.</p>
      </div>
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
          <form
            className="archon-search-query archon-search-persistent space-y-2"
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
              className="archon-search-input w-full rounded border border-slate-300 px-3 py-2"
              value={query}
              maxLength={512}
              disabled={pending !== null}
              onChange={(event) => {
                setQuery(event.currentTarget.value);
                clearResults();
                setError(null);
              }}
            />
            <fieldset disabled={pending !== null} className="archon-search-modes">
              <legend>Retrieval mode</legend>
              {(['keyword', 'semantic', 'hybrid'] as const).map((value) => (
                <label key={value} data-active={mode === value}>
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
            <p className="archon-search-muted">
              {mode === 'keyword'
                ? 'Find textual matches and identifiers.'
                : mode === 'semantic'
                  ? 'Find code by meaning. Semantic searches may send your query to the embedding provider.'
                  : 'Combine keyword and semantic retrieval. Hybrid searches may send your query to the embedding provider.'}
            </p>
            <button
              className={`${evidenceButtonClass} archon-search-submit`}
              type="submit"
              disabled={pending !== null || request?.success !== true}
            >
              Search repository
            </button>
          </form>
          <section
            aria-label="Embedding index management"
            className="archon-search-index space-y-2"
          >
            <div className="archon-search-index-heading">
              <div>
                <h4 className="font-semibold">Embedding index</h4>
                <p className="archon-search-muted">Semantic retrieval coverage</p>
              </div>
              <button
                type="button"
                className={evidenceButtonClass}
                aria-expanded={indexExpanded}
                aria-controls="repo-index-actions"
                onClick={() => {
                  setIndexExpanded(!indexExpanded);
                }}
              >
                {indexExpanded ? 'Hide index controls' : 'Show index controls'}
              </button>
            </div>
            <div id="repo-index-actions" hidden={!indexExpanded}>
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
            </div>
            {status === null && (
              <p className="archon-search-muted">
                {pending === null
                  ? 'Index status not checked.'
                  : 'Awaiting confirmed index status.'}
              </p>
            )}
            {status !== null && (
              <div aria-label="Embedding index status" className="archon-index-status space-y-1">
                <p>
                  Index: {status.status} · {status.enabled ? 'enabled' : 'disabled'}
                </p>
                <div className="archon-search-index-count">
                  <p>
                    {status.indexedNodes} of {status.totalNodes} nodes indexed.
                  </p>
                  {status.totalNodes > 0 && (
                    <p
                      className="archon-search-coverage-value"
                      aria-label="Indexed node percentage"
                    >
                      {((status.indexedNodes / status.totalNodes) * 100).toFixed(1)}%
                    </p>
                  )}
                </div>
                {status.totalNodes === 0 && <p>No nodes to index.</p>}
                {status.totalNodes > 0 && (
                  <progress
                    aria-label="Indexed node coverage"
                    className="archon-coverage-progress h-2.5 w-full"
                    value={status.indexedNodes}
                    max={status.totalNodes}
                  />
                )}
                {status.totalNodes > 0 && (
                  <p className="archon-search-muted">
                    {status.totalNodes - status.indexedNodes} not indexed. Coverage is not a time
                    estimate or retrieval confidence.
                  </p>
                )}
                {status.indexedNodes < status.totalNodes && <p>Semantic coverage is incomplete.</p>}
                {status.providerRetryAfterSec !== undefined && (
                  <p role="status">
                    Provider rate limit: wait at least {status.providerRetryAfterSec} seconds before
                    trying indexing or semantic retrieval again. Existing indexed nodes are
                    retained. Keyword search remains available.
                  </p>
                )}
              </div>
            )}
          </section>
          {pending !== null && (
            <div className="archon-search-operation space-y-2">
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
              <div className="archon-search-index-heading">
                <h4 className="font-semibold">Ranked results</h4>
                <p className="archon-search-muted">{report.results.length} returned</p>
              </div>
              <p className="archon-search-mode-summary">
                Requested: {report.requestedMode} · Actual: {report.mode}
              </p>
              {report.fallbackReason !== null && (
                <p role="status">Keyword fallback: {fallbackMessages[report.fallbackReason]}</p>
              )}
              {report.results.length === 0 ? (
                <p>No matching results returned.</p>
              ) : (
                <div
                  className="archon-search-investigation"
                  data-preview-open={preview !== undefined}
                >
                  <ol
                    ref={rankedListRef}
                    className="archon-search-ranked-list min-w-0"
                    aria-label="Server-ranked results"
                  >
                    {report.results.map((row, position) => (
                      <li
                        key={row.id}
                        className="archon-result archon-search-result min-w-0 rounded-lg border border-slate-200 p-2.5"
                        data-preview-selected={previewId === row.id}
                      >
                        <div className="archon-search-result-heading">
                          <span className="archon-search-rank">{position + 1}</span>
                          <p className="font-semibold">{row.name}</p>
                        </div>
                        <p className="archon-search-muted archon-search-qualified">
                          {row.qualifiedName}
                        </p>
                        <p className="archon-search-source">
                          {row.nodeType} · {row.filePath}:{row.startLine}–{row.endLine}
                        </p>
                        <p className="archon-search-retrieval-ranks">
                          Keyword rank: {row.keywordRank ?? '—'} · Semantic rank:{' '}
                          {row.semanticRank ?? '—'}
                        </p>
                        <p className="archon-search-muted archon-search-membership">
                          {visibleIds.has(row.id) ? 'In current graph' : 'Outside current graph'}
                        </p>
                        <div className="archon-search-row-actions flex flex-wrap gap-2">
                          <button
                            type="button"
                            className={evidenceButtonClass}
                            aria-pressed={previewId === row.id}
                            aria-label={`Preview ${row.name}`}
                            data-preview-id={row.id}
                            onClick={() => {
                              setPreviewId(row.id);
                            }}
                          >
                            Preview
                          </button>
                          <button
                            type="button"
                            className={evidenceButtonClass}
                            aria-label={`Inspect ${row.name}`}
                            onClick={() => {
                              if (isCurrent()) onInspect(row.id);
                            }}
                          >
                            Inspect
                          </button>
                        </div>
                      </li>
                    ))}
                  </ol>
                  <section
                    aria-label="Search result preview"
                    ref={previewRegionRef}
                    className="archon-search-preview space-y-2"
                  >
                    <h5 ref={previewHeadingRef} tabIndex={-1} className="font-semibold">
                      Result details
                    </h5>
                    {preview === undefined ? (
                      <p className="archon-search-muted">
                        Select Preview on a result to compare its metadata without changing graph
                        selection.
                      </p>
                    ) : (
                      <>
                        <p className="font-semibold">{preview.name}</p>
                        <dl className="archon-search-preview-fields">
                          <dt>Qualified identity</dt>
                          <dd>{preview.qualifiedName}</dd>
                          <dt>Entity type</dt>
                          <dd>{preview.nodeType}</dd>
                          <dt>Source location</dt>
                          <dd>
                            {preview.filePath}:{preview.startLine}–{preview.endLine}
                          </dd>
                          <dt>Keyword rank</dt>
                          <dd>{preview.keywordRank ?? '—'}</dd>
                          <dt>Semantic rank</dt>
                          <dd>{preview.semanticRank ?? '—'}</dd>
                          <dt>Graph membership</dt>
                          <dd>
                            {visibleIds.has(preview.id)
                              ? 'In current graph'
                              : 'Outside current graph'}
                          </dd>
                        </dl>
                        <p className="archon-search-muted">
                          Metadata from the confirmed search response. Inspect explicitly for
                          architectural evidence.
                        </p>
                        <div className="archon-search-detail-actions flex flex-wrap gap-1">
                          <button
                            type="button"
                            className={evidenceButtonClass}
                            onClick={() => {
                              returnPreviewRef.current = preview.id;
                              setPreviewId(null);
                            }}
                          >
                            Clear preview
                          </button>
                          <button
                            type="button"
                            className={evidenceButtonClass}
                            onClick={() => {
                              if (isCurrent()) onInspect(preview.id);
                            }}
                          >
                            Inspect previewed node
                          </button>
                          <button
                            type="button"
                            className={evidenceButtonClass}
                            disabled={previewPosition <= 0}
                            onClick={() => {
                              const previous = report.results[previewPosition - 1];
                              if (previous !== undefined) setPreviewId(previous.id);
                            }}
                          >
                            Previous result
                          </button>
                          <button
                            type="button"
                            className={evidenceButtonClass}
                            disabled={previewPosition >= report.results.length - 1}
                            onClick={() => {
                              const next = report.results[previewPosition + 1];
                              if (next !== undefined) setPreviewId(next.id);
                            }}
                          >
                            Next result
                          </button>
                        </div>
                      </>
                    )}
                  </section>
                </div>
              )}
            </section>
          )}
        </>
      )}
    </section>
  );
}
