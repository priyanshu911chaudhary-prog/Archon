'use client';

import { useEffect, useState, type ReactElement } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  EDGE_DIRECTIONS,
  EDGE_TYPE_FILTERS,
  type EdgeDirection,
  type EdgeTypeFilter,
} from '@archon/shared/browser';
import { nodeEdgesQuery, recordGraphPage, type GraphPageTrail } from '@/lib/api/graph-queries';
import { ApiClientError } from '@/lib/api/client';
import { graphRecoveryGuidance } from '@/lib/api/graph-recovery';
import { useApiSession } from '@/providers/api-session-provider';

export const evidenceButtonClass =
  'archon-control rounded-md border border-slate-300 px-2.5 py-1.5 text-sm font-medium disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2';

export function SourceExcerpt({ text }: { readonly text: string | null }): ReactElement {
  const [open, setOpen] = useState(false);
  return (
    <div className="min-w-0 space-y-2">
      {text === null ? (
        <p>Stored excerpt not available.</p>
      ) : (
        <>
          <button
            type="button"
            className={evidenceButtonClass}
            aria-expanded={open}
            onClick={() => {
              setOpen(!open);
            }}
          >
            {open ? 'Hide stored excerpt' : 'Show stored excerpt'}
          </button>
          {open && (
            <>
              <p className="text-sm text-slate-600">
                Stored repository text, not executed or redacted. May be incomplete. Line ranges
                describe the persisted source entity, not necessarily this excerpt.
              </p>
              <pre className="archon-code max-h-80 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-slate-950 p-3 text-xs text-slate-200">
                <code>{text}</code>
              </pre>
            </>
          )}
        </>
      )}
    </div>
  );
}

export type LifecycleRejection = (error: ApiClientError) => void;

export function EvidenceReadError({
  error,
  onRetry,
  onUnavailable,
}: {
  readonly error: unknown;
  readonly onRetry: () => void;
  readonly onUnavailable?: LifecycleRejection | undefined;
}): ReactElement {
  useEffect(() => {
    if (
      onUnavailable === undefined ||
      !(error instanceof ApiClientError) ||
      error.detail.kind !== 'http'
    )
      return;
    if (
      [
        'REPO_NOT_FOUND',
        'REPO_EXPIRED',
        'REPO_SUPERSEDED',
        'GRAPH_NOT_READY',
        'LEGACY_GRAPH_UNAVAILABLE',
        'REPO_INGESTION_FAILED',
        'GRAPH_DATA_INTEGRITY_ERROR',
      ].includes(error.detail.code)
    )
      onUnavailable(error);
  }, [error, onUnavailable]);
  return (
    <div className="space-y-2">
      <div role="alert">
        <p>
          {error instanceof ApiClientError ? error.message : 'Unable to verify graph evidence.'}
        </p>
        <p>
          {error instanceof ApiClientError && error.code === 'BLAST_RADIUS_BUDGET_EXCEEDED'
            ? 'Choose a smaller impact depth and request analysis explicitly.'
            : graphRecoveryGuidance(error, 'node')}
        </p>
      </div>
      <button type="button" className={evidenceButtonClass} onClick={onRetry}>
        Retry evidence read
      </button>
    </div>
  );
}

interface PagePosition {
  readonly cursor: string | null;
  readonly previous?: GraphPageTrail;
}
const initial: PagePosition = { cursor: null };

function EdgePage({
  repoId,
  nodeId,
  sourcePath,
  direction,
  edgeType,
  position,
  onAdvance,
  onUnavailable,
}: {
  readonly repoId: string;
  readonly nodeId: string;
  readonly direction: EdgeDirection;
  readonly edgeType: EdgeTypeFilter;
  readonly sourcePath: string;
  readonly onUnavailable?: LifecycleRejection | undefined;
  readonly position: PagePosition;
  readonly onAdvance: (position: PagePosition) => void;
}): ReactElement {
  const { client } = useApiSession();
  const options = nodeEdgesQuery(client, repoId, nodeId, {
    direction,
    edgeType,
    limit: 20,
    ...(position.cursor === null ? {} : { cursor: position.cursor }),
  });
  const query = useQuery(options);
  if (query.isFetching || query.isPending)
    return <p role="status">Checking stored edge evidence…</p>;
  if (query.isError)
    return (
      <EvidenceReadError
        error={query.error}
        onUnavailable={onUnavailable}
        onRetry={() => {
          void query.refetch();
        }}
      />
    );
  const data = query.data;
  let trail: GraphPageTrail;
  try {
    trail = recordGraphPage(
      options.queryKey,
      data.page,
      data.items.map((item) => item.edgeId),
      position.previous,
    );
  } catch {
    return <p role="alert">Unable to verify edge pagination. Restart edge inspection.</p>;
  }
  const cursor = trail.nextCursor;
  return (
    <div className="space-y-3">
      <p>
        Confirmed raw edges · page {trail.pageCount}. Repeated peers may represent distinct call
        sites.
      </p>
      {data.items.length === 0 && <p>No matching stored edges.</p>}
      <ul className="space-y-3">
        {data.items.map((item) => (
          <li
            key={item.edgeId}
            className="min-w-0 archon-result space-y-2 rounded-lg border border-slate-200 p-2.5"
          >
            <p className="break-all">
              {item.edgeType} · {item.peerNode.qualifiedName}
            </p>
            <p className="break-all text-sm">Peer: {item.peerNode.filePath}</p>
            {item.edgeType === 'CALLS' && (
              <>
                <p className="break-all">
                  Source file: {direction === 'incoming' ? item.peerNode.filePath : sourcePath}
                </p>
                <p>
                  Call-site line: {item.callSiteLine ?? 'Not available'} (source of the directed
                  call)
                </p>
                <SourceExcerpt text={item.callSiteSnippet} />
              </>
            )}
          </li>
        ))}
      </ul>
      {trail.stopReason === 'page-limit' && (
        <p role="status">Edge page limit reached. More edges may remain.</p>
      )}
      {trail.stopReason === null && cursor !== null && (
        <button
          type="button"
          className={evidenceButtonClass}
          onClick={() => {
            onAdvance({ cursor, previous: trail });
          }}
        >
          Next edges page
        </button>
      )}
    </div>
  );
}

function EdgeTraversal({
  repoId,
  nodeId,
  sourcePath,
  direction,
  edgeType,
  onUnavailable,
}: {
  readonly repoId: string;
  readonly nodeId: string;
  readonly sourcePath: string;
  readonly direction: EdgeDirection;
  readonly edgeType: EdgeTypeFilter;
  readonly onUnavailable?: LifecycleRejection | undefined;
}): ReactElement {
  const [position, setPosition] = useState<PagePosition>(initial);
  const [revision, setRevision] = useState(0);
  return (
    <>
      <button
        type="button"
        className={evidenceButtonClass}
        onClick={() => {
          setPosition(initial);
          setRevision((value) => value + 1);
        }}
      >
        Restart edge inspection
      </button>
      <EdgePage
        key={JSON.stringify([revision, position.cursor])}
        repoId={repoId}
        nodeId={nodeId}
        sourcePath={sourcePath}
        onUnavailable={onUnavailable}
        direction={direction}
        edgeType={edgeType}
        position={position}
        onAdvance={setPosition}
      />
    </>
  );
}

export function EdgeEvidence({
  repoId,
  nodeId,
  sourcePath,
  onUnavailable,
}: {
  readonly repoId: string;
  readonly nodeId: string;
  readonly sourcePath: string;
  readonly onUnavailable?: LifecycleRejection | undefined;
}): ReactElement {
  const [open, setOpen] = useState(false);
  const [direction, setDirection] = useState<EdgeDirection>('incoming');
  const [edgeType, setEdgeType] = useState<EdgeTypeFilter>('all');
  return (
    <section aria-label="Stored edge evidence" className="min-w-0 space-y-3">
      <button
        type="button"
        className={evidenceButtonClass}
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
        }}
      >
        {open ? 'Close edge inspection' : 'Inspect stored edges'}
      </button>
      {open && (
        <>
          <fieldset className="flex flex-wrap gap-2">
            <legend>Edge direction</legend>
            {EDGE_DIRECTIONS.map((value) => (
              <button
                key={value}
                type="button"
                className={evidenceButtonClass}
                aria-pressed={value === direction}
                onClick={() => {
                  setDirection(value);
                }}
              >
                {value}
              </button>
            ))}
          </fieldset>
          <fieldset className="flex flex-wrap gap-2">
            <legend>Edge type</legend>
            {EDGE_TYPE_FILTERS.map((value) => (
              <button
                key={value}
                type="button"
                className={evidenceButtonClass}
                aria-pressed={value === edgeType}
                onClick={() => {
                  setEdgeType(value);
                }}
              >
                {value}
              </button>
            ))}
          </fieldset>
          <EdgeTraversal
            key={JSON.stringify([repoId, nodeId, direction, edgeType])}
            repoId={repoId}
            nodeId={nodeId}
            sourcePath={sourcePath}
            onUnavailable={onUnavailable}
            direction={direction}
            edgeType={edgeType}
          />
        </>
      )}
    </section>
  );
}
