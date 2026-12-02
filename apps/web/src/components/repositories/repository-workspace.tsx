'use client';

import { useQuery } from '@tanstack/react-query';
import {
  GRAPH_ZOOM_LEVELS,
  type GraphZoomLevel,
  type GraphNodeSummary,
  type RepositoryGraphViewResponse,
} from '@archon/shared/browser';
import { useMemo, useState, type ReactElement } from 'react';
import { ApiClientError } from '@/lib/api/client';
import { repositoryGraphQuery } from '@/lib/api/graph-queries';
import { GraphCanvas } from '@/lib/graph/graph-canvas';
import { buildArchitectureGraph } from '@/lib/graph/graph-layout';
import { useApiSession } from '@/providers/api-session-provider';

const PREVIEW_LIMIT = 100;
const buttonClass =
  'rounded-md border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-800 hover:bg-slate-100 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900';

interface WorkspaceScope {
  readonly id: string;
  readonly label: string;
}

function ConfirmedGraphCanvas({
  graph,
}: {
  readonly graph: RepositoryGraphViewResponse;
}): ReactElement {
  const model = useMemo(() => buildArchitectureGraph(graph), [graph]);
  return <GraphCanvas model={model} />;
}

function GraphSummary({
  graph,
  onDrill,
}: {
  readonly graph: RepositoryGraphViewResponse;
  readonly onDrill: (node: GraphNodeSummary) => void;
}): ReactElement {
  return (
    <div className="space-y-4">
      <h2 className="text-xl font-semibold break-all">
        {graph.repository.owner}/{graph.repository.name}
      </h2>
      <p>
        Persisted graph confirmed by the API. This view describes the analyzed snapshot, not the
        current GitHub branch.
      </p>
      <dl className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
        <div>
          <dt>Analyzed commit</dt>
          <dd className="font-mono break-all">{graph.repository.commitSha}</dd>
        </div>
        <div>
          <dt>Supported files analyzed</dt>
          <dd>{graph.repository.fileCount}</dd>
        </div>
        <div>
          <dt>Skipped files</dt>
          <dd>{graph.repository.skippedFilesCount}</dd>
        </div>
        <div>
          <dt>Visible nodes</dt>
          <dd>{graph.counts.returnedNodes}</dd>
        </div>
        <div>
          <dt>Visible aggregated edges</dt>
          <dd>{graph.counts.returnedEdges}</dd>
        </div>
        <div>
          <dt>Hub threshold</dt>
          <dd>{graph.view.hubThreshold}</dd>
        </div>
      </dl>
      {graph.repository.emptyJsTs ? (
        <p>No supported JavaScript or TypeScript files were found in this verified snapshot.</p>
      ) : graph.nodes.length === 0 ? (
        <p>No nodes in this graph view. This does not establish that the repository is empty.</p>
      ) : (
        <>
          <ConfirmedGraphCanvas graph={graph} />
          <section aria-label="Graph node preview" className="space-y-2">
            <h3 className="font-semibold">Graph node preview</h3>
            <p className="text-sm">
              Showing {Math.min(PREVIEW_LIMIT, graph.nodes.length)} of {graph.nodes.length} nodes in
              the complete API view. Use this list to explore folder or file scopes.
            </p>
            <ul className="divide-y divide-slate-200 rounded-md border border-slate-200">
              {graph.nodes.slice(0, PREVIEW_LIMIT).map((node) => (
                <li key={node.id} className="flex flex-wrap items-center justify-between gap-2 p-3">
                  <span className="min-w-0 break-all">
                    {node.name}{' '}
                    <span className="text-sm text-slate-600">
                      ({node.nodeType}) · {node.filePath}
                    </span>
                  </span>
                  {(node.nodeType === 'folder' || node.nodeType === 'file') && (
                    <button
                      type="button"
                      className={buttonClass}
                      onClick={() => {
                        onDrill(node);
                      }}
                    >
                      Explore {node.filePath}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </section>
        </>
      )}
    </div>
  );
}

function GraphView({
  repoId,
  level,
  includeImports,
  scope,
  onDrill,
}: {
  readonly repoId: string;
  readonly level: GraphZoomLevel;
  readonly includeImports: boolean;
  readonly scope: WorkspaceScope | null;
  readonly onDrill: (node: GraphNodeSummary) => void;
}): ReactElement {
  const { client } = useApiSession();
  const query = useQuery(
    repositoryGraphQuery(client, repoId, {
      level,
      includeImports,
      ...(scope === null ? {} : { scopeNodeId: scope.id }),
    }),
  );
  return (
    <section
      aria-label="Repository graph results"
      className="space-y-4 rounded-xl border border-slate-200 bg-white p-4 sm:p-6"
    >
      <button
        type="button"
        className={buttonClass}
        disabled={query.isFetching}
        onClick={() => {
          void query.refetch();
        }}
      >
        Refresh graph
      </button>
      {query.isFetching || query.isPending ? (
        <p role="status">Checking current graph availability…</p>
      ) : query.isError ? (
        <div role="alert" id="graph-error" className="space-y-2">
          <p>
            {query.error instanceof ApiClientError
              ? query.error.message
              : 'Unable to verify the repository graph.'}
          </p>
          <p>
            Current graph availability could not be confirmed. Choose a narrower view or refresh
            when appropriate. No repository submission was made.
          </p>
        </div>
      ) : (
        <GraphSummary graph={query.data} onDrill={onDrill} />
      )}
    </section>
  );
}

export function RepositoryWorkspace({ repoId }: { readonly repoId: string }): ReactElement {
  const [level, setLevel] = useState<GraphZoomLevel>('file');
  const [includeImports, setIncludeImports] = useState(true);
  const [scope, setScope] = useState<WorkspaceScope | null>(null);
  function drill(node: GraphNodeSummary): void {
    if (node.nodeType !== 'folder' && node.nodeType !== 'file') return;
    setScope({ id: node.id, label: node.filePath });
    setLevel(node.nodeType === 'folder' ? 'file' : 'function');
  }
  return (
    <div className="space-y-4">
      <fieldset className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 bg-white p-4">
        <legend className="font-semibold">Graph view</legend>
        {GRAPH_ZOOM_LEVELS.map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={level === value}
            className={buttonClass}
            onClick={() => {
              setLevel(value);
              setScope(null);
            }}
          >
            {value}
          </button>
        ))}
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={includeImports}
            onChange={(event) => {
              setIncludeImports(event.currentTarget.checked);
            }}
          />{' '}
          Include imports
        </label>
        {scope !== null && (
          <>
            <span className="break-all">Scope: {scope.label}</span>
            <button
              type="button"
              className={buttonClass}
              onClick={() => {
                setScope(null);
              }}
            >
              Clear scope
            </button>
          </>
        )}
      </fieldset>
      <GraphView
        key={JSON.stringify([repoId, level, includeImports, scope?.id ?? null])}
        repoId={repoId}
        level={level}
        includeImports={includeImports}
        scope={scope}
        onDrill={drill}
      />
    </div>
  );
}
