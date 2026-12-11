'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactElement,
} from 'react';
import type {
  GraphNodeSummary,
  RepositoryGraphViewResponse,
  RiskReportEvidenceCatalogEntry,
  RiskReportResponse,
} from '@archon/shared/browser';
import { ApiClientError } from '@/lib/api/client';
import { RiskReportOperationBusyError } from '@/lib/api/risk-report-operation';
import { useApiSession } from '@/providers/api-session-provider';
import {
  evidenceButtonClass,
  type LifecycleRejection,
} from '@/components/repositories/source-evidence';

type Repository = RepositoryGraphViewResponse['repository'];

/** Never derive a source URL from generated prose or a mutable branch name. */
export function pinnedEvidenceUrl(
  repository: Repository,
  entry: RiskReportEvidenceCatalogEntry,
): string | null {
  if (
    !/^[A-Za-z0-9-]+$/.test(repository.owner) ||
    !/^[A-Za-z0-9_.-]+$/.test(repository.name) ||
    repository.name === '.' ||
    repository.name === '..' ||
    !/^[0-9a-f]{40}$/i.test(repository.commitSha) ||
    !Number.isSafeInteger(entry.startLine) ||
    !Number.isSafeInteger(entry.endLine) ||
    entry.startLine < 1 ||
    entry.endLine < entry.startLine
  )
    return null;
  const parts = entry.filePath.split('/');
  if (
    parts.some(
      (part) =>
        part === '' ||
        part === '.' ||
        part === '..' ||
        part.includes('\\') ||
        Array.from(part).some(
          (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
        ),
    )
  )
    return null;
  try {
    const file = parts.map((part) => encodeURIComponent(part)).join('/');
    return `https://github.com/${repository.owner}/${repository.name}/blob/${repository.commitSha}/${file}#L${entry.startLine}-L${entry.endLine}`;
  } catch {
    return null;
  }
}

function stableRows<T extends string | object>(
  items: readonly T[],
): { readonly key: string; readonly item: T }[] {
  const occurrences = new Map<string, number>();
  return items.map((item) => {
    const identity = JSON.stringify(item);
    const count = (occurrences.get(identity) ?? 0) + 1;
    occurrences.set(identity, count);
    return { key: `${identity}:${count}`, item };
  });
}

function References({
  ids,
  onSelect,
}: {
  readonly ids: readonly string[];
  readonly onSelect: (event: MouseEvent<HTMLAnchorElement>) => void;
}): ReactElement {
  return (
    <span className="flex flex-wrap gap-2 text-sm">
      {ids.map((id) => (
        <a
          key={id}
          href={`#risk-evidence-${id}`}
          className="archon-risk-reference"
          onClick={onSelect}
        >
          Evidence {id}
        </a>
      ))}
    </span>
  );
}

function Report({ report }: { readonly report: RiskReportResponse }): ReactElement {
  const { deterministic, analysis, citations } = report;
  const {
    repository,
    target,
    blastRadius,
    evidenceCatalog,
    evidenceCoverage: coverage,
  } = deterministic;
  const summary = blastRadius.summary;
  const cited = new Set(citations.map((citation) => citation.evidenceId));
  const [category, setCategory] = useState<'nodes' | 'files' | 'folders'>('nodes');
  const [selectedEvidence, setSelectedEvidence] = useState<string | null>(null);
  const [navigation, setNavigation] = useState<{
    id: string;
    section: 'overview' | 'advisory' | 'evidence';
    writeHash: boolean;
  } | null>(null);
  const section = navigation?.section ?? 'overview';
  const reportRef = useRef<HTMLDivElement>(null);

  const navigateTo = useCallback((id: string, writeHash: boolean): boolean => {
    const target = document.getElementById(id);
    if (target === null || !reportRef.current?.contains(target)) return false;
    const next =
      id === 'risk-report-overview'
        ? 'overview'
        : id === 'risk-report-advisory' || id.startsWith('risk-claim-')
          ? 'advisory'
          : id === 'risk-report-evidence' || id.startsWith('risk-evidence-')
            ? 'evidence'
            : null;
    if (next === null) return false;
    if (id.startsWith('risk-evidence-')) setSelectedEvidence(id.slice('risk-evidence-'.length));
    setNavigation({ id, section: next, writeHash });
    return true;
  }, []);

  function navigateAnchor(event: MouseEvent<HTMLAnchorElement>): void {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;
    if (navigateTo(event.currentTarget.hash.slice(1), true)) event.preventDefault();
  }

  // Reveal the destination in the committed DOM before fragment navigation and focus.
  useEffect(() => {
    if (navigation === null) return;
    const target = document.getElementById(navigation.id);
    if (target === null || !reportRef.current?.contains(target)) return;
    if (navigation.writeHash && window.location.hash !== `#${navigation.id}`)
      window.location.hash = navigation.id;
    if (document.activeElement !== target) target.focus();
  }, [navigation]);

  useEffect(() => {
    function restoreHash(): void {
      navigateTo(window.location.hash.slice(1), false);
    }
    window.addEventListener('hashchange', restoreHash);
    return () => {
      window.removeEventListener('hashchange', restoreHash);
    };
  }, [navigateTo]);
  const totals = {
    nodes: summary.totalImpactedNodes,
    files: summary.totalImpactedFiles,
    folders: summary.totalImpactedFolders,
  };
  const claims =
    analysis.status === 'generated'
      ? [
          { id: 'risk-claim-summary', label: 'Summary', ids: analysis.summary.evidenceIds },
          {
            id: 'risk-claim-explanation',
            label: 'Risk explanation',
            ids: analysis.riskExplanation.evidenceIds,
          },
          ...analysis.affectedComponents.map((item, index) => ({
            id: `risk-claim-component-${index}`,
            label: `Affected component ${index + 1}`,
            ids: item.evidenceIds,
          })),
          ...analysis.migrationChecklist.map((item, index) => ({
            id: `risk-claim-step-${index}`,
            label: `Migration step ${index + 1}`,
            ids: item.evidenceIds,
          })),
        ]
      : [];
  const hops = (['1', '2', '3'] as const).filter(
    (hop) => Number(hop) <= blastRadius.params.maxDepth,
  );
  return (
    <div
      ref={reportRef}
      data-active-section={section}
      className="archon-risk-report min-w-0 break-words"
    >
      <nav aria-label="Risk report sections" className="archon-risk-nav">
        <a
          href="#risk-report-overview"
          aria-current={section === 'overview' ? 'location' : undefined}
          onClick={navigateAnchor}
        >
          Overview
        </a>
        <a
          href="#risk-report-advisory"
          aria-current={section === 'advisory' ? 'location' : undefined}
          onClick={navigateAnchor}
        >
          Advisory
        </a>
        <a
          href="#risk-report-evidence"
          aria-current={section === 'evidence' ? 'location' : undefined}
          onClick={navigateAnchor}
        >
          Evidence
        </a>
        <span className="archon-risk-overview-status">
          AI advisory: {analysis.status === 'generated' ? analysis.riskLevel : 'unknown'}
        </span>
      </nav>
      <section
        id="risk-report-overview"
        tabIndex={-1}
        aria-label="Deterministic report facts"
        className="archon-report-facts archon-risk-overview space-y-2 rounded-md border border-slate-200 p-2"
      >
        <h4 className="font-semibold">Deterministic report facts</h4>
        <dl className="archon-metrics archon-risk-metrics grid grid-cols-2 gap-2 text-sm">
          <div>
            <dt>Impacted nodes</dt>
            <dd>
              <span className="archon-analysis-value">{summary.totalImpactedNodes}</span>
              <span className="archon-analysis-split">
                {summary.directNodeCount} direct · {summary.transitiveNodeCount} transitive
              </span>
            </dd>
          </div>
          <div>
            <dt>Impacted files</dt>
            <dd>
              <span className="archon-analysis-value">{summary.totalImpactedFiles}</span>
              <span className="archon-analysis-split">
                {summary.directFileCount} direct · {summary.transitiveFileCount} transitive
              </span>
            </dd>
          </div>
          <div>
            <dt>Impacted folders</dt>
            <dd>
              <span className="archon-analysis-value">{summary.totalImpactedFolders}</span>
              <span className="archon-analysis-split">
                {summary.directFolderCount} direct · {summary.transitiveFolderCount} transitive
              </span>
            </dd>
          </div>
        </dl>
        <p className="break-all">
          {target.qualifiedName} · {repository.commitSha}
        </p>
        <p>
          Depth {blastRadius.params.maxDepth} · Hub threshold {blastRadius.params.hubThreshold}
        </p>
        <p>
          {blastRadius.semantics.propagationModel === 'calls_only'
            ? 'Reverse call dependencies'
            : 'Conservative file-wide structural propagation'}
        </p>
        <section aria-label="Risk impact by minimum hop" className="archon-risk-chart">
          <h5 className="font-semibold">Impact by minimum hop</h5>
          <label className="archon-risk-category-control">
            Impact category
            <select
              value={category}
              onChange={(event) => {
                const next = event.target.value;
                if (next === 'nodes' || next === 'files' || next === 'folders') setCategory(next);
              }}
            >
              <option value="nodes">Nodes</option>
              <option value="files">Files</option>
              <option value="folders">Folders</option>
            </select>
          </label>
          {totals[category] === 0 && <p>No impact in the selected category.</p>}
          {hops.map((hop) => {
            const count = summary.byHop[hop][category];
            return (
              <div key={hop} className="archon-risk-bar-row">
                <span>
                  Hop {hop} · {hop === '1' ? 'Direct' : 'Transitive'}
                </span>
                <strong>{count}</strong>
                <progress
                  aria-label={`Hop ${hop} ${category}`}
                  value={count}
                  max={Math.max(totals[category], 1)}
                />
              </div>
            );
          })}
          <p className="archon-analysis-muted text-xs">
            Counts are minimum-hop groups, not individual dependency edges.
          </p>
        </section>
        <p className="archon-analysis-muted text-xs">
          Impacted node hubs: {summary.impactedNodeHubCount} · Impacted file-rollup hubs:{' '}
          {summary.impactedFileRollupHubCount}
        </p>
      </section>
      <section
        id="risk-report-advisory"
        tabIndex={-1}
        aria-label="Advisory AI analysis"
        className="archon-advisory archon-risk-advisory space-y-2 rounded-md border border-slate-200 p-2"
      >
        <h4 className="font-semibold">Advisory AI analysis</h4>
        <p>
          AI assessments are suggestions, not proof of runtime impact or semantic correctness.
          Verify each claim against source before acting.
        </p>
        {analysis.status === 'generated' ? (
          <>
            <p>
              Risk level:{' '}
              <strong className="archon-risk-category" data-risk={analysis.riskLevel}>
                {analysis.riskLevel}
              </strong>{' '}
              · Model: {analysis.model}
            </p>
            <h5 id="risk-claim-summary" tabIndex={-1} className="font-semibold">
              Summary
            </h5>
            <p className="whitespace-pre-wrap">{analysis.summary.text}</p>
            <References ids={analysis.summary.evidenceIds} onSelect={navigateAnchor} />
            <h5 id="risk-claim-explanation" tabIndex={-1} className="font-semibold">
              Risk explanation
            </h5>
            <p className="whitespace-pre-wrap">{analysis.riskExplanation.text}</p>
            <References ids={analysis.riskExplanation.evidenceIds} onSelect={navigateAnchor} />
            <h5 className="font-semibold">Affected components</h5>
            {analysis.affectedComponents.length === 0 && <p>No advisory components returned.</p>}
            <ul className="space-y-2">
              {stableRows(analysis.affectedComponents).map(({ item, key }, index) => (
                <li
                  key={key}
                  id={`risk-claim-component-${index}`}
                  tabIndex={-1}
                  className="archon-risk-claim min-w-0"
                >
                  <p className="break-all font-medium">{item.qualifiedName}</p>
                  <p className="whitespace-pre-wrap">{item.impactSummary}</p>
                  <References ids={item.evidenceIds} onSelect={navigateAnchor} />
                </li>
              ))}
            </ul>
            <h5 className="font-semibold">Migration checklist</h5>
            {analysis.migrationChecklist.length === 0 && <p>No advisory checklist returned.</p>}
            <ol className="list-decimal space-y-2 pl-5">
              {stableRows(analysis.migrationChecklist).map(({ item, key }, index) => (
                <li
                  key={key}
                  id={`risk-claim-step-${index}`}
                  tabIndex={-1}
                  className="archon-risk-claim"
                >
                  <p className="font-medium">{item.step}</p>
                  <p>{item.rationale}</p>
                  <References ids={item.evidenceIds} onSelect={navigateAnchor} />
                </li>
              ))}
            </ol>
          </>
        ) : (
          <>
            <p role="status">
              {analysis.status === 'insufficient_evidence'
                ? 'Insufficient evidence'
                : 'Degraded analysis'}{' '}
              · Risk unknown
            </p>
            <p>
              {analysis.status === 'insufficient_evidence'
                ? analysis.reasonCode
                : analysis.degradationReason}
            </p>
            <p>{analysis.explanation}</p>
            {analysis.model !== null && <p>Model: {analysis.model}</p>}
            <p>
              No validated AI recommendations are available. Deterministic facts remain available.
            </p>
          </>
        )}
        <h5 className="font-semibold">Limitations</h5>
        <ul className="list-disc space-y-1 pl-5">
          {stableRows(analysis.limitations).map(({ item, key }) => (
            <li key={key}>{item}</li>
          ))}
        </ul>
      </section>
      <section
        id="risk-report-evidence"
        tabIndex={-1}
        aria-label="Evidence coverage"
        className="archon-report-facts archon-risk-evidence space-y-2 rounded-md border border-slate-200 p-2"
      >
        <h4 className="font-semibold">Evidence coverage</h4>
        <p>
          Catalog membership and citation coordinates were structurally validated; they do not
          establish that every claim follows from the evidence. Raw model-input snippets are not
          included in this report.
        </p>
        <h5 className="font-semibold">Evidence catalog</h5>
        <p className="archon-analysis-muted text-sm">
          {cited.size} of {evidenceCatalog.length} catalog entries cited
        </p>
        {evidenceCatalog.length === 0 && <p>No eligible evidence catalog entries.</p>}
        <ul className="space-y-2">
          {evidenceCatalog.map((entry) => {
            const url = pinnedEvidenceUrl(repository, entry);
            return (
              <li
                key={entry.evidenceId}
                id={`risk-evidence-${entry.evidenceId}`}
                tabIndex={-1}
                data-selected={selectedEvidence === entry.evidenceId}
                className="archon-result archon-risk-evidence-entry min-w-0 rounded-md border border-slate-200 p-2"
              >
                <p className="font-medium">
                  {entry.evidenceId} · {entry.kind === 'node_snippet' ? entry.role : 'call site'} ·{' '}
                  {cited.has(entry.evidenceId) ? 'Cited' : 'Not cited'}
                </p>
                <p className="break-all">
                  {entry.filePath}:{entry.startLine}–{entry.endLine}
                </p>
                {entry.kind === 'node_snippet' ? (
                  <p className="break-all">{entry.qualifiedName}</p>
                ) : (
                  <p>Call-site line {entry.callSiteLine}</p>
                )}
                {claims.some((claim) => claim.ids.includes(entry.evidenceId)) && (
                  <div className="archon-risk-backlinks">
                    <p className="font-medium text-xs">Referenced by</p>
                    {claims
                      .filter((claim) => claim.ids.includes(entry.evidenceId))
                      .map((claim) => (
                        <a
                          key={claim.id}
                          href={`#${claim.id}`}
                          className="archon-risk-reference"
                          onClick={navigateAnchor}
                        >
                          {claim.label}
                        </a>
                      ))}
                  </div>
                )}
                {url === null ? (
                  <p>Commit-pinned link unavailable.</p>
                ) : (
                  <a
                    href={url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue-800 underline"
                  >
                    View {entry.evidenceId} on GitHub (new tab)
                  </a>
                )}
              </li>
            );
          })}
        </ul>
        <h5 className="font-semibold">Coverage breakdown</h5>
        <progress
          className="archon-risk-budget"
          aria-label="Model evidence byte budget"
          value={coverage.serializedModelEvidenceUtf8Bytes}
          max={coverage.maxModelEvidenceUtf8Bytes}
        />
        <p className="archon-analysis-muted text-xs">
          Byte-budget utilization, not an AI confidence score.
        </p>
        <dl className="archon-metrics grid grid-cols-2 gap-2 text-sm">
          <div>
            <dt>Available impacted nodes</dt>
            <dd>{coverage.availableImpactedNodes}</dd>
          </div>
          <div>
            <dt>Target candidates considered</dt>
            <dd>{coverage.targetCandidateConsidered}</dd>
          </div>
          <div>
            <dt>Selected impacted candidates</dt>
            <dd>{coverage.selectedImpactedNodeCandidates}</dd>
          </div>
          <div>
            <dt>Omitted by selection cap</dt>
            <dd>{coverage.omittedImpactedNodesBySelectionCap}</dd>
          </div>
          <div>
            <dt>Selected call sites</dt>
            <dd>{coverage.selectedCallSiteCandidates}</dd>
          </div>
          <div>
            <dt>Additional call sites beyond cap</dt>
            <dd>{coverage.additionalCallSitesBeyondCap ? 'Yes' : 'No'}</dd>
          </div>
          <div>
            <dt>Included target evidence</dt>
            <dd>{coverage.includedTargetEvidence}</dd>
          </div>
          <div>
            <dt>Included impacted evidence</dt>
            <dd>{coverage.includedImpactedNodeEvidence}</dd>
          </div>
          <div>
            <dt>Included call-site evidence</dt>
            <dd>{coverage.includedCallSiteEvidence}</dd>
          </div>
          <div>
            <dt>Excluded unavailable snippet</dt>
            <dd>{coverage.excludedUnavailableSnippet}</dd>
          </div>
          <div>
            <dt>Excluded duplicate</dt>
            <dd>{coverage.excludedDuplicate}</dd>
          </div>
          <div>
            <dt>Excluded missing or ambiguous provenance</dt>
            <dd>{coverage.excludedMissingOrAmbiguousProvenance}</dd>
          </div>
          <div>
            <dt>Excluded safety filter</dt>
            <dd>{coverage.excludedSafetyFilter}</dd>
          </div>
          <div>
            <dt>Excluded byte budget</dt>
            <dd>{coverage.excludedByteBudget}</dd>
          </div>
          <div>
            <dt>Model evidence UTF-8 bytes</dt>
            <dd>
              {coverage.serializedModelEvidenceUtf8Bytes} / {coverage.maxModelEvidenceUtf8Bytes}
            </dd>
          </div>
        </dl>
      </section>
    </div>
  );
}

export function RiskReportPanel({
  repository,
  target,
  hubThreshold,
  isCurrent,
  onUnavailable,
}: {
  readonly repository: Repository;
  readonly target: Pick<GraphNodeSummary, 'id' | 'nodeType' | 'qualifiedName' | 'filePath'>;
  readonly hubThreshold: number;
  readonly isCurrent: () => boolean;
  readonly onUnavailable: LifecycleRejection;
}): ReactElement {
  const { client, riskReports } = useApiSession();
  const [depth, setDepth] = useState(2);
  const [pending, setPending] = useState(false);
  const [report, setReport] = useState<RiskReportResponse | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(() => client.getCooldownStatus('risk-report'));
  const operationRef = useRef<AbortController | null>(null);
  const validSnapshot =
    /^[0-9a-f]{40}$/i.test(repository.commitSha) &&
    repository.graphPersistedAt.length > 0 &&
    repository.graphPersistedAt.length <= 64;
  useEffect(
    () => () => {
      const controller = operationRef.current;
      operationRef.current = null;
      controller?.abort();
    },
    [],
  );
  useEffect(() => {
    if (!cooldown.active || cooldown.blockedIndefinitely) return;
    const timer = setInterval(() => {
      setCooldown(client.getCooldownStatus('risk-report'));
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, [client, cooldown.active, cooldown.blockedIndefinitely]);

  async function generate(): Promise<void> {
    if (!isCurrent() || !validSnapshot || operationRef.current !== null) return;
    const currentCooldown = client.getCooldownStatus('risk-report');
    setCooldown(currentCooldown);
    if (currentCooldown.active) return;
    const controller = new AbortController();
    operationRef.current = controller;
    setPending(true);
    setReport(null);
    setMessage(null);
    try {
      const result = await riskReports.run(
        repository.repoId,
        target.id,
        { maxDepth: depth, hubThreshold },
        {
          signal: controller.signal,
          expectedSnapshot: {
            commitSha: repository.commitSha,
            graphPersistedAt: repository.graphPersistedAt,
          },
        },
      );
      if (operationRef.current !== controller || controller.signal.aborted || !isCurrent()) return;
      const facts = result.deterministic;
      if (
        facts.repository.owner !== repository.owner ||
        facts.repository.name !== repository.name ||
        facts.target.nodeType !== target.nodeType ||
        facts.target.qualifiedName !== target.qualifiedName ||
        facts.target.filePath !== target.filePath
      ) {
        throw new ApiClientError(
          { kind: 'protocol', code: 'RESPONSE_IDENTITY_MISMATCH', outcomeUncertain: true },
          'The report does not match the confirmed graph target.',
        );
      }
      setReport(result);
    } catch (error: unknown) {
      if (operationRef.current !== controller || !isCurrent()) return;
      if (error instanceof ApiClientError) {
        if (
          (error.detail.kind === 'http' &&
            [
              'REPO_NOT_FOUND',
              'REPO_EXPIRED',
              'REPO_SUPERSEDED',
              'GRAPH_NOT_READY',
              'LEGACY_GRAPH_UNAVAILABLE',
              'REPO_INGESTION_FAILED',
              'GRAPH_DATA_INTEGRITY_ERROR',
            ].includes(error.code)) ||
          error.code === 'RESPONSE_IDENTITY_MISMATCH'
        ) {
          onUnavailable(error);
        }
        setMessage(
          error.message +
            ('outcomeUncertain' in error.detail && error.detail.outcomeUncertain === true
              ? ' A provider attempt may already have been charged. No automatic retry.'
              : ' No automatic retry.'),
        );
      } else {
        setMessage(
          error instanceof RiskReportOperationBusyError
            ? 'A risk-report request is already pending. No request was queued.'
            : 'Unable to generate the risk report. No automatic retry.',
        );
      }
    } finally {
      if (operationRef.current === controller) {
        operationRef.current = null;
        setPending(false);
        setCooldown(client.getCooldownStatus('risk-report'));
      }
    }
  }
  return (
    <section
      aria-label="AI risk report"
      className="archon-panel archon-risk-panel min-w-0 space-y-2"
    >
      <h3 className="font-semibold">AI risk report</h3>
      <div className="archon-risk-target">
        <p className="archon-analysis-muted text-xs">Confirmed graph target</p>
        <p className="font-medium break-all">{target.qualifiedName}</p>
        <p className="archon-analysis-muted text-xs break-all">{target.filePath}</p>
      </div>
      <p>
        Generate an optional advisory report for the selected snapshot. Eligible requests may send
        bounded, safety-filtered evidence to the configured AI provider and consume quota.
        Cancelling or leaving this view cannot guarantee that a provider attempt was stopped or
        uncharged.
      </p>
      <label className="block">
        Report depth
        <select
          className="ml-2 rounded border border-slate-300 p-2"
          value={depth}
          disabled={pending}
          onChange={(event) => {
            const value = Number(event.target.value);
            if (!isCurrent() || ![1, 2, 3].includes(value)) return;
            setDepth(value);
            setReport(null);
            setMessage(null);
          }}
        >
          <option value={1}>1 hop</option>
          <option value={2}>2 hops</option>
          <option value={3}>3 hops</option>
        </select>
      </label>
      <p>Hub threshold: {hubThreshold}</p>
      {!validSnapshot && (
        <p>Risk reports require a confirmed commit SHA and graph timestamp. Refresh graph.</p>
      )}
      {cooldown.active && (
        <p role="status">
          {cooldown.blockedIndefinitely
            ? 'Risk-report cooldown has no finite deadline.'
            : `Risk-report cooldown: ${cooldown.displayRemainingSec}s remaining.`}{' '}
          No automatic retry.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={evidenceButtonClass}
          disabled={pending || !validSnapshot || cooldown.active}
          onClick={() => {
            void generate();
          }}
        >
          Generate risk report
        </button>
        {pending && (
          <button
            type="button"
            className={evidenceButtonClass}
            onClick={() => {
              operationRef.current?.abort();
            }}
          >
            Cancel risk report
          </button>
        )}
      </div>
      {pending && (
        <p role="status" className="archon-risk-operation-state">
          Generating risk report…
        </p>
      )}
      {message !== null && (
        <p role="alert" className="archon-risk-operation-state">
          {message}
        </p>
      )}
      {report !== null && <Report report={report} />}
    </section>
  );
}
