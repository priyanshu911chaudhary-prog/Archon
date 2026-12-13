'use client';

import { useState, type ReactElement } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { NodeDetailResponse } from '@archon/shared/browser';
import { ApiClientError, type ApiClient } from '@/lib/api/client';
import { graphRecoveryGuidance } from '@/lib/api/graph-recovery';
import {
  nodeDetailQuery,
  recordGraphPage,
  type GraphPageTrail,
  type GraphQueryKey,
} from '@/lib/api/graph-queries';
import { useApiSession } from '@/providers/api-session-provider';
import {
  EdgeEvidence,
  SourceExcerpt,
  type LifecycleRejection,
} from '@/components/repositories/source-evidence';

export interface NodeInspectorProps {
  readonly repoId: string;
  readonly nodeId: string;
  readonly hubThreshold: number;
  readonly onUnavailable?: LifecycleRejection | undefined;
}

const CHILDREN_LIMIT = 20;
const buttonClass =
  'archon-control rounded-md border border-slate-300 px-2.5 py-1.5 text-sm font-medium disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2';

interface Position {
  readonly cursor: string | null;
  readonly previous: GraphPageTrail | undefined;
  readonly totalCount: number | undefined;
}

const initialPosition: Position = { cursor: null, previous: undefined, totalCount: undefined };

function validatePage(
  key: GraphQueryKey,
  detail: NodeDetailResponse,
  position: Position,
): GraphPageTrail | null {
  try {
    const trail = recordGraphPage(
      key,
      detail.children.page,
      detail.children.items.map((child) => child.id),
      position.previous,
    );
    const count = trail.seenIds.length;
    const total = detail.children.totalCount;
    if (
      (position.totalCount !== undefined && position.totalCount !== total) ||
      count > total ||
      (detail.children.page.hasMore ? count >= total : count !== total)
    )
      return null;
    return trail;
  } catch {
    return null;
  }
}

function InspectorPage({
  client,
  repoId,
  nodeId,
  hubThreshold,
  position,
  onAdvance,
  onUnavailable,
}: NodeInspectorProps & {
  readonly client: ApiClient;
  readonly position: Position;
  readonly onAdvance: (position: Position) => void;
}): ReactElement {
  const options = nodeDetailQuery(client, repoId, nodeId, {
    hubThreshold,
    childrenLimit: CHILDREN_LIMIT,
    ...(position.cursor === null ? {} : { childrenCursor: position.cursor }),
  });
  const query = useQuery(options);
  if (query.isFetching || query.isPending)
    return <p role="status">Checking current node details…</p>;
  if (query.isError)
    return (
      <div className="space-y-2">
        <div role="alert" className="space-y-2">
          <p>
            {query.error instanceof ApiClientError
              ? query.error.message
              : 'Unable to verify node details.'}
          </p>
          <p>{graphRecoveryGuidance(query.error, 'node')}</p>
        </div>
        <button
          type="button"
          className={buttonClass}
          onClick={() => {
            void query.refetch();
          }}
        >
          Retry node details
        </button>
      </div>
    );
  const detail = query.data;
  const trail = validatePage(options.queryKey, detail, position);
  if (trail === null)
    return <p role="alert">Unable to verify child pagination. Restart inspection to try again.</p>;
  const { node, degree, children } = detail;
  const nextCursor = trail.nextCursor;
  const first = trail.seenIds.length - children.items.length + 1;
  return (
    <div className="archon-inspector-detail space-y-2">
      <div className="archon-inspector-identity">
        <p className="archon-section-kicker">Confirmed node identity</p>
        <h3 className="text-base font-semibold break-all">{node.name}</h3>
      </div>
      <dl className="archon-inspector-fields grid gap-2 text-sm">
        <div>
          <dt>Node type</dt>
          <dd>{node.nodeType}</dd>
        </div>
        <div>
          <dt>File path</dt>
          <dd className="break-all">{node.filePath}</dd>
        </div>
        <div>
          <dt>Qualified name</dt>
          <dd className="break-all">{node.qualifiedName}</dd>
        </div>
        <div>
          <dt>Source lines</dt>
          <dd>
            {node.startLine === null || node.endLine === null
              ? 'Not available'
              : `${node.startLine}–${node.endLine}`}
          </dd>
        </div>
        <div>
          <dt>Exported</dt>
          <dd>{node.isExported ? 'Yes' : 'No'}</dd>
        </div>
      </dl>
      <section aria-label="Persisted structural metrics" className="space-y-2">
        <h4 className="font-semibold">Structural metrics</h4>
        <p className="text-xs text-slate-600">
          Distinct neighbors and raw relationships are different measures.
        </p>
        <dl className="archon-metrics archon-inspector-metrics grid grid-cols-2 gap-2 text-sm">
          <div>
            <dt>Distinct incoming nodes</dt>
            <dd>{degree.inDegreeDistinct}</dd>
          </div>
          <div>
            <dt>Distinct outgoing nodes</dt>
            <dd>{degree.outDegreeDistinct}</dd>
          </div>
          <div>
            <dt>Raw incoming edges</dt>
            <dd>{degree.rawIncomingEdgeCount}</dd>
          </div>
          <div>
            <dt>Raw outgoing edges</dt>
            <dd>{degree.rawOutgoingEdgeCount}</dd>
          </div>
          <div>
            <dt>Node hub (threshold {degree.hubThreshold})</dt>
            <dd>{degree.isHub ? 'Yes' : 'No'}</dd>
          </div>
          <div>
            <dt>Dependent files</dt>
            <dd>{degree.dependentFileCount ?? 'Not applicable'}</dd>
          </div>
          <div>
            <dt>File-rollup hub</dt>
            <dd>
              {degree.isFileRollupHub === null
                ? 'Not applicable'
                : degree.isFileRollupHub
                  ? 'Yes'
                  : 'No'}
            </dd>
          </div>
        </dl>
        <p className="text-sm text-slate-600">
          Persisted node metrics, not counts limited to the visible graph.
        </p>
      </section>
      <dl
        className="archon-inspector-fields grid gap-2 text-sm"
        aria-label="Stored node identifiers"
      >
        <div>
          <dt>Node ID</dt>
          <dd className="font-mono text-xs break-all">{node.id}</dd>
        </div>
        <div>
          <dt>Stored content hash</dt>
          <dd className="font-mono text-xs break-all">{node.contentHash ?? 'Not available'}</dd>
        </div>
      </dl>
      <section aria-label="Stored source excerpt" className="min-w-0 space-y-2">
        <h4 className="font-semibold">Stored source excerpt</h4>
        <SourceExcerpt key={node.id} text={node.snippet} />
      </section>
      <EdgeEvidence
        repoId={repoId}
        nodeId={nodeId}
        sourcePath={node.filePath}
        onUnavailable={onUnavailable}
      />
      <section aria-label="Node ancestry" className="space-y-2">
        <h4 className="font-semibold">Repository ancestry</h4>
        {detail.ancestors.length === 0 ? (
          <p>No parent nodes.</p>
        ) : (
          <ol className="list-decimal space-y-1 pl-5">
            {detail.ancestors.map((ancestor) => (
              <li key={ancestor.id} className="break-all">
                {ancestor.name} ({ancestor.nodeType}) · {ancestor.filePath}
              </li>
            ))}
          </ol>
        )}
      </section>
      <section aria-label="Direct children" className="space-y-2">
        <h4 className="font-semibold">Direct children</h4>
        {children.items.length === 0 ? (
          <p>No direct children.</p>
        ) : (
          <>
            <p>
              Showing children {first}–{trail.seenIds.length} of {children.totalCount}.
            </p>
            <ul className="divide-y divide-slate-200">
              {children.items.map((child) => (
                <li key={child.id} className="break-all py-2">
                  {child.name} ({child.nodeType}) · {child.qualifiedName}
                </li>
              ))}
            </ul>
          </>
        )}
        {trail.stopReason === 'page-limit' && (
          <p role="status">Child page limit reached. Additional children are not displayed.</p>
        )}
        {trail.stopReason === null && nextCursor !== null && (
          <button
            type="button"
            className={buttonClass}
            onClick={() => {
              onAdvance({ cursor: nextCursor, previous: trail, totalCount: children.totalCount });
            }}
          >
            Next children page
          </button>
        )}
      </section>
    </div>
  );
}

function InspectorTraversal({
  client,
  repoId,
  nodeId,
  hubThreshold,
  onUnavailable,
}: NodeInspectorProps & { readonly client: ApiClient }): ReactElement {
  const [position, setPosition] = useState(initialPosition);
  const [revision, setRevision] = useState(0);
  return (
    <section aria-label="Node inspector" className="archon-panel min-w-0 space-y-2">
      <h2 className="text-lg font-semibold">Node inspector</h2>
      <button
        type="button"
        className={buttonClass}
        onClick={() => {
          setPosition(initialPosition);
          setRevision((value) => value + 1);
        }}
      >
        Restart inspection
      </button>
      <InspectorPage
        key={JSON.stringify([revision, position.cursor])}
        client={client}
        repoId={repoId}
        nodeId={nodeId}
        hubThreshold={hubThreshold}
        position={position}
        onAdvance={setPosition}
        onUnavailable={onUnavailable}
      />
    </section>
  );
}

/** A new selected identity starts a new traversal; never reuse another selection's page trail. */
export function NodeInspector(props: NodeInspectorProps): ReactElement {
  const { client } = useApiSession();
  return (
    <InspectorTraversal
      key={JSON.stringify([client.origin, props.repoId, props.nodeId, props.hubThreshold])}
      client={client}
      {...props}
    />
  );
}
