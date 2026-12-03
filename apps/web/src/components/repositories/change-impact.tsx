'use client';

import { useState, type ReactElement } from 'react';
import { useQuery } from '@tanstack/react-query';
import { HUB_SCOPES, type BlastRadiusResponse, type HubScope } from '@archon/shared/browser';
import {
  blastRadiusQuery,
  repositoryHubsQuery,
  recordGraphPage,
  type GraphPageTrail,
} from '@/lib/api/graph-queries';
import { useApiSession } from '@/providers/api-session-provider';
import { NodeInspector } from '@/components/repositories/node-inspector';
import {
  EvidenceReadError,
  evidenceButtonClass,
  type LifecycleRejection,
} from '@/components/repositories/source-evidence';

interface Scope {
  readonly repoId: string;
  readonly hubThreshold: number;
  readonly visibleIds: ReadonlySet<string>;
  readonly isCurrent: () => boolean;
  readonly onUnavailable?: LifecycleRejection | undefined;
}
interface ImpactRow {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly hop: number;
  readonly detail: string;
}

const reasonLabels = {
  imports_file: 'Imports file',
  calls_exported_symbol: 'Calls exported symbol',
  calls_symbol: 'Calls symbol',
  contains_impacted_callable: 'Contains impacted callable',
} as const;

function ImpactRows({
  rows,
  visibleIds,
  onInspect,
}: {
  readonly rows: readonly ImpactRow[];
  readonly visibleIds: ReadonlySet<string>;
  readonly onInspect: (id: string) => void;
}): ReactElement {
  const [page, setPage] = useState(0);
  const pageCount = Math.max(1, Math.ceil(rows.length / 50));
  const current = Math.min(page, pageCount - 1);
  return (
    <div className="space-y-2">
      <p>
        Showing {rows.length === 0 ? 0 : current * 50 + 1}–
        {Math.min((current + 1) * 50, rows.length)} of {rows.length} entries.
      </p>
      {rows.length === 0 && <p>No impacted entries in this category.</p>}
      <ul className="space-y-2">
        {rows.slice(current * 50, (current + 1) * 50).map((row) => (
          <li key={row.id} className="archon-result min-w-0 space-y-1 rounded-lg p-2.5">
            <p className="break-all font-medium">{row.name}</p>
            <p className="break-all text-sm">
              {row.path} · Hop {row.hop} ·{' '}
              {visibleIds.has(row.id) ? 'In current graph view' : 'Outside current graph view'}
            </p>
            <p className="break-all text-sm">{row.detail}</p>
            <button
              type="button"
              className={evidenceButtonClass}
              onClick={() => {
                onInspect(row.id);
              }}
            >
              Inspect {row.name}
            </button>
          </li>
        ))}
      </ul>
      {pageCount > 1 && (
        <nav aria-label="Impact result pages" className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className={evidenceButtonClass}
            disabled={current === 0}
            onClick={() => {
              setPage(current - 1);
            }}
          >
            Previous impact page
          </button>
          <span aria-live="polite">
            Page {current + 1} of {pageCount}
          </span>
          <button
            type="button"
            className={evidenceButtonClass}
            disabled={current + 1 === pageCount}
            onClick={() => {
              setPage(current + 1);
            }}
          >
            Next impact page
          </button>
        </nav>
      )}
    </div>
  );
}

function ResultInspector({
  repoId,
  hubThreshold,
  nodeId,
  onClose,
  onUnavailable,
}: {
  readonly repoId: string;
  readonly hubThreshold: number;
  readonly nodeId: string;
  readonly onClose: () => void;
  readonly onUnavailable?: LifecycleRejection | undefined;
}): ReactElement {
  return (
    <section aria-label="Impact evidence inspection" className="min-w-0 space-y-2">
      <p>Inspecting a confirmed result independently of the current canvas selection.</p>
      <button type="button" className={evidenceButtonClass} onClick={onClose}>
        Close evidence inspection
      </button>
      <NodeInspector
        repoId={repoId}
        nodeId={nodeId}
        hubThreshold={hubThreshold}
        onUnavailable={onUnavailable}
      />
    </section>
  );
}

function ImpactResults({
  data,
  repoId,
  hubThreshold,
  visibleIds,
  isCurrent,
  onUnavailable,
}: Scope & {
  readonly data: BlastRadiusResponse;
}): ReactElement {
  const [inspection, setInspection] = useState<string | null>(null);
  const [category, setCategory] = useState<'nodes' | 'files' | 'folders'>('nodes');
  const rows: ImpactRow[] =
    category === 'nodes'
      ? data.impactedNodes.map((item) => ({
          id: item.id,
          name: item.qualifiedName,
          path: item.filePath,
          hop: item.hop,
          detail: `${item.reasons.map((reason) => reasonLabels[reason]).join(', ')} · ${item.callSiteCount} call-site references${item.isHub ? ' · Node hub' : ''}${item.isFileRollupHub === true ? ' · File-rollup hub' : ''}`,
        }))
      : category === 'files'
        ? data.impactedFiles.map((item) => ({
            id: item.fileNodeId,
            name: item.qualifiedName,
            path: item.filePath,
            hop: item.minHop,
            detail: `${item.reasons.map((reason) => reasonLabels[reason]).join(', ')} · ${item.impactedCallableCount} impacted callables${item.isHub ? ' · Node hub' : ''}${item.isFileRollupHub ? ' · File-rollup hub' : ''}`,
          }))
        : data.impactedFolders.map((item) => ({
            id: item.folderNodeId,
            name: item.qualifiedName,
            path: item.folderPath,
            hop: item.minHop,
            detail: `${item.impactedFileCount} impacted files`,
          }));
  const summary = data.summary;
  return (
    <div className="space-y-3">
      <p className="break-all">Target: {data.target.qualifiedName}</p>
      <p>
        {data.semantics.propagationModel === 'calls_only'
          ? 'Reverse call dependencies'
          : 'Conservative file-wide structural propagation'}
        ; potential impact, not proven runtime behavior.
      </p>
      <p className="text-sm">
        Complete within depth {data.params.maxDepth}. Containment projection adds no traversal hop.
        Hub threshold: {data.params.hubThreshold} (strictly greater).
      </p>
      <dl className="archon-metrics grid grid-cols-2 gap-2 text-sm">
        <div>
          <dt>Impacted nodes</dt>
          <dd>
            {summary.totalImpactedNodes} ({summary.directNodeCount} direct,{' '}
            {summary.transitiveNodeCount} transitive)
          </dd>
        </div>
        <div>
          <dt>Impacted files</dt>
          <dd>
            {summary.totalImpactedFiles} ({summary.directFileCount} direct,{' '}
            {summary.transitiveFileCount} transitive)
          </dd>
        </div>
        <div>
          <dt>Impacted folders</dt>
          <dd>
            {summary.totalImpactedFolders} ({summary.directFolderCount} direct,{' '}
            {summary.transitiveFolderCount} transitive)
          </dd>
        </div>
        <div>
          <dt>Impacted node hubs</dt>
          <dd>{summary.impactedNodeHubCount}</dd>
        </div>
        <div>
          <dt>Impacted file-rollup hubs</dt>
          <dd>{summary.impactedFileRollupHubCount}</dd>
        </div>
      </dl>
      <fieldset className="flex flex-wrap gap-2">
        <legend>Impact category</legend>
        {(['nodes', 'files', 'folders'] as const).map((value) => (
          <button
            key={value}
            type="button"
            className={evidenceButtonClass}
            aria-pressed={category === value}
            onClick={() => {
              setInspection(null);
              setCategory(value);
            }}
          >
            {value}
          </button>
        ))}
      </fieldset>
      <section aria-label="Impact by minimum hop" className="space-y-2">
        {(['1', '2', '3'] as const)
          .filter((hop) => Number(hop) <= data.params.maxDepth)
          .map((hop) => {
            const count = summary.byHop[hop][category];
            return (
              <div key={hop}>
                <p>
                  Hop {hop}: {count} {category}
                </p>
                <div aria-hidden="true" className="h-3 rounded bg-slate-100">
                  <div
                    className={hop === '1' ? 'h-3 rounded bg-amber-600' : 'h-3 rounded bg-blue-700'}
                    style={{ width: `${rows.length === 0 ? 0 : (count / rows.length) * 100}%` }}
                  />
                </div>
              </div>
            );
          })}
      </section>
      <ImpactRows
        key={category}
        rows={rows}
        visibleIds={visibleIds}
        onInspect={(id) => {
          if (isCurrent()) setInspection(id);
        }}
      />
      {inspection !== null && (
        <ResultInspector
          repoId={repoId}
          hubThreshold={hubThreshold}
          nodeId={inspection}
          onClose={() => {
            setInspection(null);
          }}
          onUnavailable={onUnavailable}
        />
      )}
    </div>
  );
}

function ImpactRead({
  repoId,
  nodeId,
  hubThreshold,
  visibleIds,
  depth,
  isCurrent,
  onUnavailable,
}: Scope & {
  readonly nodeId: string;
  readonly depth: number;
}): ReactElement {
  const { client } = useApiSession();
  const query = useQuery(
    blastRadiusQuery(client, repoId, nodeId, { maxDepth: depth, hubThreshold }),
  );
  if (query.isFetching || query.isPending)
    return <p role="status">Checking deterministic change impact…</p>;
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
  return (
    <ImpactResults
      key={query.dataUpdatedAt}
      data={query.data}
      repoId={repoId}
      hubThreshold={hubThreshold}
      visibleIds={visibleIds}
      isCurrent={isCurrent}
      onUnavailable={onUnavailable}
    />
  );
}

interface HubPosition {
  readonly cursor: string | null;
  readonly previous?: GraphPageTrail;
  readonly total?: number;
}
const firstHubPage: HubPosition = { cursor: null };

function HubPage({
  repoId,
  hubThreshold,
  visibleIds,
  scope,
  position,
  onAdvance,
  isCurrent,
  onUnavailable,
}: Scope & {
  readonly scope: HubScope;
  readonly position: HubPosition;
  readonly onAdvance: (next: HubPosition) => void;
}): ReactElement {
  const [inspection, setInspection] = useState<string | null>(null);
  const { client } = useApiSession();
  const options = repositoryHubsQuery(client, repoId, {
    threshold: hubThreshold,
    scope,
    limit: 20,
    ...(position.cursor === null ? {} : { cursor: position.cursor }),
  });
  const query = useQuery(options);
  if (query.isFetching || query.isPending) return <p role="status">Checking repository hubs…</p>;
  if (query.isError)
    return (
      <EvidenceReadError
        error={query.error}
        onUnavailable={onUnavailable}
        onRetry={() => {
          setInspection(null);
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
      data.items.map((item) => item.id),
      position.previous,
    );
    const count = trail.seenIds.length;
    if (
      (position.total !== undefined && position.total !== data.totalHubs) ||
      count > data.totalHubs ||
      (data.page.hasMore ? count >= data.totalHubs : count !== data.totalHubs)
    )
      throw new Error('Invalid hub count');
  } catch {
    return <p role="alert">Unable to verify hub pagination. Restart hub exploration.</p>;
  }
  const cursor = trail.nextCursor;
  return (
    <div className="space-y-3">
      <p>
        {data.totalHubs} hubs ·{' '}
        {data.degreeMetric === 'distinct_dependent_files'
          ? 'Distinct dependent files'
          : 'Distinct dependent nodes'}{' '}
        &gt; {data.threshold}
      </p>
      <p>
        Page {trail.pageCount}; {trail.seenIds.length} entries visited.
      </p>
      {data.items.length === 0 && <p>No hubs for this scope and threshold.</p>}
      <ul className="space-y-2">
        {data.items.map((item) => (
          <li key={item.id} className="archon-result min-w-0 space-y-1 rounded-lg p-2.5">
            <p className="break-all font-medium">{item.qualifiedName}</p>
            <p className="break-all text-sm">
              {item.filePath} · Degree {item.hubDegree} ·{' '}
              {visibleIds.has(item.id) ? 'In current graph view' : 'Outside current graph view'}
            </p>
            <button
              type="button"
              className={evidenceButtonClass}
              onClick={() => {
                if (isCurrent()) setInspection(item.id);
              }}
            >
              Inspect {item.qualifiedName}
            </button>
          </li>
        ))}
      </ul>
      {trail.stopReason === 'page-limit' && (
        <p role="status">Hub page limit reached. More hubs may remain.</p>
      )}
      {trail.stopReason === null && cursor !== null && (
        <button
          type="button"
          className={evidenceButtonClass}
          onClick={() => {
            onAdvance({ cursor, previous: trail, total: data.totalHubs });
          }}
        >
          Next hubs page
        </button>
      )}
      {inspection !== null && (
        <ResultInspector
          repoId={repoId}
          hubThreshold={hubThreshold}
          nodeId={inspection}
          onClose={() => {
            setInspection(null);
          }}
          onUnavailable={onUnavailable}
        />
      )}
    </div>
  );
}

function HubTraversal(props: Scope & { readonly scope: HubScope }): ReactElement {
  const [position, setPosition] = useState<HubPosition>(firstHubPage);
  const [revision, setRevision] = useState(0);
  return (
    <>
      <button
        type="button"
        className={evidenceButtonClass}
        onClick={() => {
          setPosition(firstHubPage);
          setRevision((value) => value + 1);
        }}
      >
        Restart hub exploration
      </button>
      <HubPage
        key={JSON.stringify([revision, position.cursor])}
        {...props}
        position={position}
        onAdvance={setPosition}
      />
    </>
  );
}

export function ChangeImpact(props: Scope & { readonly nodeId: string | null }): ReactElement {
  const [mode, setMode] = useState<'impact' | 'hubs' | null>(null);
  const [depth, setDepth] = useState(2);
  const [scope, setScope] = useState<HubScope>('all');
  const { nodeId, isCurrent } = props;
  function choose(next: 'impact' | 'hubs'): void {
    if (!isCurrent()) return;
    setMode(mode === next ? null : next);
  }
  return (
    <section aria-label="Change impact exploration" className="archon-panel min-w-0 space-y-2">
      <h3 className="font-semibold">Change impact</h3>
      <p>Explore persisted static dependencies. No AI inference or source execution is involved.</p>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={evidenceButtonClass}
          disabled={nodeId === null}
          aria-expanded={mode === 'impact'}
          onClick={() => {
            choose('impact');
          }}
        >
          {mode === 'impact' ? 'Close blast radius' : 'Analyze blast radius'}
        </button>
        <button
          type="button"
          className={evidenceButtonClass}
          aria-expanded={mode === 'hubs'}
          onClick={() => {
            choose('hubs');
          }}
        >
          {mode === 'hubs' ? 'Close hubs' : 'Explore repository hubs'}
        </button>
      </div>
      {nodeId === null && <p>Select a graph node to analyze its potential impact.</p>}
      {mode === 'impact' && nodeId !== null && (
        <>
          <fieldset className="flex flex-wrap gap-2">
            <legend>Maximum impact depth</legend>
            {[1, 2, 3].map((value) => (
              <button
                key={value}
                type="button"
                className={evidenceButtonClass}
                aria-pressed={depth === value}
                onClick={() => {
                  if (isCurrent()) {
                    setDepth(value);
                  }
                }}
              >
                {value} hops
              </button>
            ))}
          </fieldset>
          <ImpactRead
            key={JSON.stringify([nodeId, depth])}
            {...props}
            nodeId={nodeId}
            depth={depth}
          />
        </>
      )}
      {mode === 'hubs' && (
        <>
          <fieldset className="flex flex-wrap gap-2">
            <legend>Hub scope</legend>
            {HUB_SCOPES.map((value) => (
              <button
                key={value}
                type="button"
                className={evidenceButtonClass}
                aria-pressed={scope === value}
                onClick={() => {
                  if (isCurrent()) {
                    setScope(value);
                  }
                }}
              >
                {value === 'file_rollup' ? 'File rollup' : value}
              </button>
            ))}
          </fieldset>
          <HubTraversal key={scope} {...props} scope={scope} />
        </>
      )}
    </section>
  );
}
