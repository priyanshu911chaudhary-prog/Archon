'use client';

import { useLayoutEffect, useState, type ReactElement } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  HUB_SCOPES,
  type BlastRadiusResponse,
  type HubScope,
  type RepositoryHubsResponse,
} from '@archon/shared/browser';
import type { AnalysisMark, AnalysisOverlay } from '@/lib/graph/graph-canvas';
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
  readonly onAnalysisChange?: ((overlay: AnalysisOverlay | null) => void) | undefined;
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

type ImpactCategory = 'nodes' | 'files' | 'folders';

// Publish only validated, currently displayed analytical results. Unmounting a read
// (pending, failed, replaced, closed) withdraws its marks; hiding the workbench does not.
function AnalysisProjection({
  data,
  category,
  visibleIds,
  onAnalysisChange,
  label,
}: {
  readonly data: BlastRadiusResponse | RepositoryHubsResponse;
  readonly category?: ImpactCategory;
  readonly visibleIds: ReadonlySet<string>;
  readonly onAnalysisChange: Scope['onAnalysisChange'];
  readonly label: string;
}): null {
  useLayoutEffect(() => {
    if (onAnalysisChange === undefined) return;
    const marks = new Map<string, AnalysisMark>();
    let total = 0;
    function add(id: string, mark: AnalysisMark): void {
      total += 1;
      if (visibleIds.has(id)) marks.set(id, mark);
    }
    function hopMark(hop: number): AnalysisMark {
      return hop === 1 ? 'hop-1' : hop === 2 ? 'hop-2' : 'hop-3';
    }
    if ('impactedNodes' in data) {
      if (category === 'files') {
        for (const item of data.impactedFiles) add(item.fileNodeId, hopMark(item.minHop));
      } else if (category === 'folders') {
        for (const item of data.impactedFolders) add(item.folderNodeId, hopMark(item.minHop));
      } else {
        for (const item of data.impactedNodes) add(item.id, hopMark(item.hop));
      }
    } else {
      for (const item of data.items) add(item.id, 'hub-result');
    }
    onAnalysisChange({ label, marks, total });
    return () => {
      onAnalysisChange(null);
    };
  }, [data, category, visibleIds, onAnalysisChange, label]);
  return null;
}

function ImpactDistribution({
  data,
  category,
}: {
  readonly data: BlastRadiusResponse;
  readonly category: ImpactCategory;
}): ReactElement {
  const buckets = (['1', '2', '3'] as const)
    .filter((hop) => Number(hop) <= data.params.maxDepth)
    .map((hop) => ({ hop, count: data.summary.byHop[hop][category] }));
  const total = buckets.reduce((sum, bucket) => sum + bucket.count, 0);
  return (
    <section aria-label="Impact by minimum hop" className="archon-analysis-distribution">
      <h4 className="font-semibold">Impact propagation</h4>
      <p className="archon-analysis-muted text-xs">Minimum-hop distribution · {category}</p>
      <div className="archon-analysis-hop-strip" aria-hidden="true">
        {buckets.map(({ hop, count }) => (
          <span
            key={hop}
            data-hop={hop}
            style={{ width: `${total === 0 ? 0 : (count / total) * 100}%` }}
          />
        ))}
      </div>
      {total === 0 && <p className="text-sm">No impact in the selected category.</p>}
      <div className="archon-analysis-hop-rows">
        {buckets.map(({ hop, count }) => (
          <div key={hop} className="archon-analysis-hop-row">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-1">
              <p className="text-sm font-medium">
                Hop {hop}: {count} {category}
              </p>
              <span className="archon-analysis-muted text-xs">
                {hop === '1' ? 'Direct' : 'Transitive'}
              </span>
            </div>
            <div className="archon-analysis-track" aria-hidden="true">
              <span
                data-hop={hop}
                style={{ width: `${total === 0 ? 0 : (count / total) * 100}%` }}
              />
            </div>
          </div>
        ))}
      </div>
      <p className="archon-analysis-muted text-xs">
        Groups show minimum-hop counts, not individual dependency edges.
      </p>
    </section>
  );
}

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
      <h4 className="font-semibold">Affected entities</h4>
      <p className="archon-analysis-muted text-xs">
        Showing {rows.length === 0 ? 0 : current * 50 + 1}–
        {Math.min((current + 1) * 50, rows.length)} of {rows.length} entries.
      </p>
      {rows.length === 0 && <p>No impacted entries in this category.</p>}
      <ul className="space-y-2">
        {rows.slice(current * 50, (current + 1) * 50).map((row) => (
          <li
            key={row.id}
            className="archon-result archon-analysis-row min-w-0 space-y-1 rounded-md p-1.5"
            data-hop={row.hop}
          >
            <p className="break-all font-medium">{row.name}</p>
            <p className="archon-analysis-muted break-all text-xs">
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
    <section
      aria-label="Impact evidence inspection"
      className="archon-secondary-evidence min-w-0 space-y-2"
    >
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
  onAnalysisChange,
  isCurrent,
  onUnavailable,
}: Scope & {
  readonly data: BlastRadiusResponse;
}): ReactElement {
  const [inspection, setInspection] = useState<string | null>(null);
  const [category, setCategory] = useState<ImpactCategory>('nodes');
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
    <div className="archon-evidence-layout">
      <div className="space-y-2 min-w-0">
        <AnalysisProjection
          data={data}
          category={category}
          visibleIds={visibleIds}
          onAnalysisChange={onAnalysisChange}
          label={`Blast radius · ${category}`}
        />
        <div className="archon-analysis-target">
          <p className="archon-section-kicker">Confirmed analysis target</p>
          <p className="break-all font-semibold">Target: {data.target.qualifiedName}</p>
        </div>
        <dl className="archon-metrics archon-impact-metrics grid grid-cols-2 gap-2 text-sm">
          <div>
            <dt>Impacted nodes</dt>
            <dd>
              <span className="archon-analysis-value">{summary.totalImpactedNodes}</span>
              <span className="archon-analysis-split">
                {' '}
                ({summary.directNodeCount} direct, {summary.transitiveNodeCount} transitive)
              </span>
            </dd>
          </div>
          <div>
            <dt>Impacted files</dt>
            <dd>
              <span className="archon-analysis-value">{summary.totalImpactedFiles}</span>
              <span className="archon-analysis-split">
                {' '}
                ({summary.directFileCount} direct, {summary.transitiveFileCount} transitive)
              </span>
            </dd>
          </div>
          <div>
            <dt>Impacted folders</dt>
            <dd>
              <span className="archon-analysis-value">{summary.totalImpactedFolders}</span>
              <span className="archon-analysis-split">
                {' '}
                ({summary.directFolderCount} direct, {summary.transitiveFolderCount} transitive)
              </span>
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
        <p>
          {data.semantics.propagationModel === 'calls_only'
            ? 'Reverse call dependencies'
            : 'Conservative file-wide structural propagation'}
          ; potential impact, not proven runtime behavior.
        </p>
        <p className="text-sm">
          Complete within depth {data.params.maxDepth}. Containment projection adds no traversal
          hop. Hub threshold: {data.params.hubThreshold} (strictly greater).
        </p>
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
        <ImpactDistribution data={data} category={category} />
        <p className="archon-analysis-muted text-xs">
          {rows.filter((row) => visibleIds.has(row.id)).length} of {rows.length} entries in this
          graph projection.
        </p>
        <ImpactRows
          key={category}
          rows={rows}
          visibleIds={visibleIds}
          onInspect={(id) => {
            if (isCurrent()) setInspection(id);
          }}
        />
      </div>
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
  onAnalysisChange,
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
      onAnalysisChange={onAnalysisChange}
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
  onAnalysisChange,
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
  // One scale per confirmed page; threshold and values remain absolute.
  const scale = Math.max(data.threshold, 1, ...data.items.map((item) => item.hubDegree));
  return (
    <div className="archon-evidence-layout">
      <div className="space-y-2 min-w-0">
        <AnalysisProjection
          data={data}
          visibleIds={visibleIds}
          onAnalysisChange={onAnalysisChange}
          label={`Hubs · page ${trail.pageCount}`}
        />
        <div className="archon-analysis-target">
          <p className="archon-section-kicker">Repository connectivity</p>
          <p className="archon-analysis-value">{data.totalHubs}</p>
          <p className="archon-analysis-muted text-xs">
            Qualifying hubs · confirmed threshold &gt; {data.threshold}
          </p>
        </div>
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
        {data.items.length > 0 && (
          <div className="archon-analysis-muted text-xs space-y-1">
            <p>Server-ranked degrees · common scale for this page: 0–{scale}</p>
            <p>Dashed marker: threshold {data.threshold}. High connectivity is not a risk score.</p>
          </div>
        )}
        <ul className="space-y-2" aria-label="Ranked hub results">
          {data.items.map((item, index) => (
            <li key={item.id} className="archon-result min-w-0 space-y-1 rounded-md p-1.5">
              <div className="flex min-w-0 items-start gap-2">
                <span className="archon-analysis-muted text-xs tabular-nums">
                  #{trail.seenIds.length - data.items.length + index + 1}
                </span>
                <p className="min-w-0 flex-1 break-all font-medium">{item.qualifiedName}</p>
                <span className="archon-analysis-value">{item.hubDegree}</span>
              </div>
              <div className="archon-analysis-track archon-hub-track" aria-hidden="true">
                <span data-hub-bar="true" style={{ width: `${(item.hubDegree / scale) * 100}%` }} />
                <i
                  data-hub-threshold="true"
                  style={{ left: `${(data.threshold / scale) * 100}%` }}
                />
              </div>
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
      </div>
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

export function ChangeImpact(
  props: Scope & { readonly nodeId: string | null; readonly presentation?: 'impact' | 'hubs' },
): ReactElement {
  const [mode, setMode] = useState<'impact' | 'hubs' | null>(null);
  const [depth, setDepth] = useState(2);
  const [scope, setScope] = useState<HubScope>('all');
  const { nodeId, isCurrent } = props;
  function choose(next: 'impact' | 'hubs'): void {
    if (!isCurrent()) return;
    setMode(mode === next ? null : next);
  }
  return (
    <section
      aria-label="Change impact exploration"
      className="archon-panel archon-analysis-panel min-w-0 space-y-2"
    >
      <h3 className="font-semibold">
        {props.presentation === 'hubs' ? 'Repository connectivity' : 'Change impact'}
      </h3>
      <p className="archon-analysis-muted text-sm">
        Explore persisted static dependencies. No AI inference or source execution is involved.
      </p>
      <div className="flex flex-wrap gap-2">
        <button
          hidden={props.presentation === 'hubs'}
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
          hidden={props.presentation === 'impact'}
          aria-expanded={mode === 'hubs'}
          onClick={() => {
            choose('hubs');
          }}
        >
          {mode === 'hubs' ? 'Close hubs' : 'Explore repository hubs'}
        </button>
      </div>
      {nodeId === null && props.presentation !== 'hubs' && (
        <p>Select a graph node to analyze its potential impact.</p>
      )}
      <div hidden={props.presentation === 'hubs'} className="space-y-2">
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
      </div>
      <div hidden={props.presentation === 'impact'} className="space-y-2">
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
      </div>
    </section>
  );
}
