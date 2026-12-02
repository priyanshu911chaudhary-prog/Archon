import {
  riskReportRequestBodySchema,
  riskReportRequestParamsSchema,
  riskReportResponseSchema,
  type RiskReportResponse,
} from '@archon/shared/browser';

// The public response is not the 32 KiB model-input or 256 KiB cache-value payload.
export const MAX_RISK_REPORT_RESPONSE_BYTES = 2 * 1024 * 1024;

export interface RiskReportOptions {
  readonly maxDepth?: number;
  readonly hubThreshold?: number;
}

export interface RiskReportSnapshot {
  readonly commitSha: string;
  readonly graphPersistedAt: string;
}

export type RiskReportContractErrorCode =
  | 'INVALID_RISK_REPORT_REQUEST'
  | 'INVALID_RESPONSE_SCHEMA'
  | 'RESPONSE_IDENTITY_MISMATCH'
  | 'INCONSISTENT_RISK_REPORT_RESPONSE';

export class RiskReportContractError extends Error {
  constructor(readonly code: RiskReportContractErrorCode) {
    super(code);
    this.name = 'RiskReportContractError';
  }
}

function requireIdentity(ok: boolean): asserts ok {
  if (!ok) throw new RiskReportContractError('RESPONSE_IDENTITY_MISMATCH');
}

function requireConsistency(ok: boolean): asserts ok {
  if (!ok) throw new RiskReportContractError('INCONSISTENT_RISK_REPORT_RESPONSE');
}

/**
 * Verify the public projection of the server's evidence references.
 * This is structural validation, not semantic verification of generated prose.
 */
function verifyCitations(result: RiskReportResponse): void {
  const { analysis, citations, deterministic } = result;
  if (analysis.status !== 'generated') return;

  const referenced = new Set([
    ...analysis.summary.evidenceIds,
    ...analysis.riskExplanation.evidenceIds,
    ...analysis.affectedComponents.flatMap((item) => item.evidenceIds),
    ...analysis.migrationChecklist.flatMap((item) => item.evidenceIds),
  ]);
  const catalog = new Map(deterministic.evidenceCatalog.map((item) => [item.evidenceId, item]));
  requireConsistency(citations.length === referenced.size);
  let hasDependentReference = false;

  for (const citation of citations) {
    const item = catalog.get(citation.evidenceId);
    requireConsistency(item !== undefined && referenced.delete(citation.evidenceId));
    requireConsistency(
      citation.filePath === item.filePath &&
        citation.startLine === item.startLine &&
        citation.endLine === item.endLine,
    );
    if (citation.kind === 'node_snippet' && item.kind === 'node_snippet') {
      requireConsistency(citation.nodeId === item.nodeId);
      if (item.role === 'impacted_node') hasDependentReference = true;
    } else if (citation.kind === 'call_site' && item.kind === 'call_site') {
      requireConsistency(
        citation.edgeId === item.edgeId && citation.callSiteLine === item.callSiteLine,
      );
      hasDependentReference = true;
    } else {
      throw new RiskReportContractError('INCONSISTENT_RISK_REPORT_RESPONSE');
    }
  }
  requireConsistency(referenced.size === 0 && hasDependentReference);
}

function isValidSnapshot(value: unknown): value is RiskReportSnapshot {
  return (
    typeof value === 'object' &&
    value !== null &&
    'commitSha' in value &&
    typeof value.commitSha === 'string' &&
    /^[0-9a-f]{40}$/i.test(value.commitSha) &&
    'graphPersistedAt' in value &&
    typeof value.graphPersistedAt === 'string' &&
    value.graphPersistedAt.length > 0 &&
    value.graphPersistedAt.length <= 64
  );
}

export interface RiskReportRequest {
  readonly path: string;
  readonly bodyJson: string;
  readonly parse: (body: unknown) => RiskReportResponse;
}

export function riskReportRequest(
  repoId: string,
  nodeId: string,
  options: RiskReportOptions = {},
  expectedSnapshot?: RiskReportSnapshot,
): RiskReportRequest {
  const params = riskReportRequestParamsSchema.safeParse({ repoId, nodeId });
  const body = riskReportRequestBodySchema.safeParse(options);
  if (!params.success || !body.success) {
    throw new RiskReportContractError('INVALID_RISK_REPORT_REQUEST');
  }
  const { repoId: repo, nodeId: node } = params.data;
  const { maxDepth, hubThreshold } = body.data;
  const snapshot = expectedSnapshot === undefined ? undefined : { ...expectedSnapshot };
  if (snapshot !== undefined && !isValidSnapshot(snapshot)) {
    throw new RiskReportContractError('INVALID_RISK_REPORT_REQUEST');
  }

  return {
    path: `/api/v1/repos/${repo}/nodes/${node}/risk-report`,
    bodyJson: JSON.stringify(body.data),
    parse: (raw) => {
      const parsed = riskReportResponseSchema.safeParse(raw);
      if (!parsed.success) throw new RiskReportContractError('INVALID_RESPONSE_SCHEMA');
      const result = parsed.data;
      const { repository, target, blastRadius } = result.deterministic;
      requireIdentity(
        repository.repoId === repo &&
          target.repoId === repo &&
          target.id === node &&
          blastRadius.params.maxDepth === maxDepth &&
          (hubThreshold === undefined || blastRadius.params.hubThreshold === hubThreshold),
      );
      if (snapshot !== undefined) {
        requireIdentity(
          repository.commitSha === snapshot.commitSha &&
            repository.graphPersistedAt === snapshot.graphPersistedAt,
        );
      }
      verifyCitations(result);
      return result;
    },
  };
}
