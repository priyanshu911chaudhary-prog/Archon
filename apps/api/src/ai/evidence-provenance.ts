import {
  riskReportInternalEvidenceBundleSchema,
  type NodeType,
  type RiskReportBlastRadiusFact,
  type RiskReportInternalCallSiteCandidate,
  type RiskReportInternalEvidenceBundle,
  type RiskReportInternalNodeCandidate,
  type RiskReportNodeEvidenceRole,
  type RiskReportRepositoryFact,
  type RiskReportTargetFact,
  type SnippetProvenanceVersion,
} from '@archon/shared';

const DEFAULT_INTEGRITY_ERROR_MESSAGE =
  'Internal risk-report evidence bundle failed provenance integrity validation.';

/**
 * Sanitized fail-closed integrity error thrown when an internal evidence bundle violates
 * structural, identity, accounting, or provenance invariants.
 * Never carries Zod issues, raw snippets, file paths, qualified names, or caller input.
 */
export class EvidenceProvenanceIntegrityError extends Error {
  readonly code = 'EVIDENCE_PROVENANCE_INTEGRITY_ERROR' as const;

  constructor() {
    super(DEFAULT_INTEGRITY_ERROR_MESSAGE);
    this.name = 'EvidenceProvenanceIntegrityError';
  }
}

export type ProvenanceVerifiedNodeType = Exclude<NodeType, 'folder'>;

export interface ProvenanceVerifiedNodeCandidate {
  readonly kind: 'node_snippet';
  readonly role: RiskReportNodeEvidenceRole;
  readonly nodeId: string;
  readonly nodeType: ProvenanceVerifiedNodeType;
  readonly qualifiedName: string;
  readonly filePath: string;
  readonly isExported: boolean;
  readonly hop: number;
  readonly isHub: boolean;
  readonly inDegreeDistinct: number;
  readonly persistedStartLine: number;
  readonly persistedEndLine: number;
  readonly startLine: number;
  readonly endLine: number;
  /**
   * INTERNAL, UNREDACTED persisted source snippet. Unsafe for direct LLM/provider submission
   * or public API exposure until downstream redaction, truncation, and byte-budget stages run.
   */
  readonly rawSnippet: string;
  readonly ingestionTruncated: boolean;
}

export interface ProvenanceVerifiedCallSiteCandidate {
  readonly kind: 'call_site';
  readonly edgeId: string;
  readonly sourceNodeId: string;
  readonly targetNodeId: string;
  readonly sourceQualifiedName: string;
  readonly targetQualifiedName: string;
  readonly filePath: string;
  readonly callSiteLine: number;
  readonly startLine: number;
  readonly endLine: number;
  /**
   * INTERNAL, UNREDACTED persisted call-site snippet window. Unsafe for direct LLM/provider
   * submission or public API exposure until downstream redaction, truncation, and budget stages run.
   */
  readonly rawSnippet: string;
  readonly ingestionTruncated: boolean;
}

export type ProvenanceVerifiedCandidate =
  ProvenanceVerifiedNodeCandidate | ProvenanceVerifiedCallSiteCandidate;

export interface ProvenanceAccounting {
  readonly targetCandidateConsidered: 0 | 1;
  readonly availableImpactedNodes: number;
  readonly selectedImpactedNodeCandidates: number;
  readonly omittedImpactedNodesBySelectionCap: number;
  readonly selectedCallSiteCandidates: number;
  readonly additionalCallSitesBeyondCap: boolean;
  readonly verifiedTargetCount: 0 | 1;
  readonly verifiedImpactedNodeCount: number;
  readonly verifiedCallSiteCount: number;
  readonly excludedUnavailableSnippet: number;
  readonly excludedMissingOrAmbiguousProvenance: number;
  readonly excludedDuplicate: 0;
}

/**
 * Pure server-internal output of provenance verification.
 * Verifies structural provenance metadata only; does NOT establish source authenticity,
 * semantic correctness, secret safety, final model eligibility, or citation entailment.
 */
export interface ProvenancePreparedEvidence {
  readonly graphProvenanceVersion: SnippetProvenanceVersion | null;
  readonly repository: RiskReportRepositoryFact;
  readonly target: RiskReportTargetFact;
  readonly blastRadius: RiskReportBlastRadiusFact;
  readonly verifiedCandidates: readonly ProvenanceVerifiedCandidate[];
  readonly accounting: ProvenanceAccounting;
}

type NodeClassification =
  | { readonly status: 'excluded_unavailable' }
  | { readonly status: 'excluded_missing_provenance' }
  | { readonly status: 'verified'; readonly candidate: ProvenanceVerifiedNodeCandidate };

type CallSiteClassification =
  | { readonly status: 'excluded_unavailable' }
  | { readonly status: 'excluded_missing_provenance' }
  | { readonly status: 'verified'; readonly candidate: ProvenanceVerifiedCallSiteCandidate };

function classifyNodeCandidate(
  candidate: RiskReportInternalNodeCandidate,
  graphProvenanceVersion: SnippetProvenanceVersion | null,
): NodeClassification {
  if (
    candidate.nodeType === 'folder' ||
    candidate.persistedSnippet === null ||
    candidate.persistedSnippet.trim().length === 0
  ) {
    return { status: 'excluded_unavailable' };
  }

  if (graphProvenanceVersion === null) {
    return { status: 'excluded_missing_provenance' };
  }

  if (
    candidate.persistedStartLine === null ||
    candidate.persistedEndLine === null ||
    candidate.snippetStartLine === null ||
    candidate.snippetEndLine === null ||
    candidate.snippetTruncated === null
  ) {
    throw new EvidenceProvenanceIntegrityError();
  }

  return {
    status: 'verified',
    candidate: {
      kind: 'node_snippet',
      role: candidate.role,
      nodeId: candidate.nodeId,
      nodeType: candidate.nodeType,
      qualifiedName: candidate.qualifiedName,
      filePath: candidate.filePath,
      isExported: candidate.isExported,
      hop: candidate.hop,
      isHub: candidate.isHub,
      inDegreeDistinct: candidate.inDegreeDistinct,
      persistedStartLine: candidate.persistedStartLine,
      persistedEndLine: candidate.persistedEndLine,
      startLine: candidate.snippetStartLine,
      endLine: candidate.snippetEndLine,
      rawSnippet: candidate.persistedSnippet,
      ingestionTruncated: candidate.snippetTruncated,
    },
  };
}

function classifyCallSiteCandidate(
  candidate: RiskReportInternalCallSiteCandidate,
  graphProvenanceVersion: SnippetProvenanceVersion | null,
): CallSiteClassification {
  if (candidate.persistedCallSiteSnippet.trim().length === 0) {
    return { status: 'excluded_unavailable' };
  }

  if (graphProvenanceVersion === null) {
    return { status: 'excluded_missing_provenance' };
  }

  if (
    candidate.callSiteSnippetStartLine === null ||
    candidate.callSiteSnippetEndLine === null ||
    candidate.callSiteSnippetTruncated === null
  ) {
    throw new EvidenceProvenanceIntegrityError();
  }

  return {
    status: 'verified',
    candidate: {
      kind: 'call_site',
      edgeId: candidate.edgeId,
      sourceNodeId: candidate.sourceNodeId,
      targetNodeId: candidate.targetNodeId,
      sourceQualifiedName: candidate.sourceQualifiedName,
      targetQualifiedName: candidate.targetQualifiedName,
      filePath: candidate.filePath,
      callSiteLine: candidate.callSiteLine,
      startLine: candidate.callSiteSnippetStartLine,
      endLine: candidate.callSiteSnippetEndLine,
      rawSnippet: candidate.persistedCallSiteSnippet,
      ingestionTruncated: candidate.callSiteSnippetTruncated,
    },
  };
}

/**
 * Validates an internal risk-report evidence bundle fail-closed, partitions considered
 * candidates into verified vs. excluded dispositions in canonical order, and returns fresh
 * unredacted provenance-verified evidence with exact accounting.
 *
 * Security & scope boundary:
 * - Returned `rawSnippet` fields remain unredacted and unsafe for provider submission.
 * - Does NOT assign `E0`/`E1`/`C1` evidence IDs, redact secrets, apply final snippet budgets,
 *   or determine final risk-report status (`generated` vs. `insufficient_evidence`).
 * - Verifies structural provenance metadata only, not independent source authenticity.
 */
export function prepareEvidenceProvenance(
  bundle: RiskReportInternalEvidenceBundle,
): ProvenancePreparedEvidence {
  const parsed = riskReportInternalEvidenceBundleSchema.safeParse(bundle);
  if (!parsed.success) {
    throw new EvidenceProvenanceIntegrityError();
  }

  const data = parsed.data;
  const graphProvenanceVersion = data.graphProvenanceVersion;

  const targetCandidateConsidered: 0 | 1 = data.targetCandidate === null ? 0 : 1;
  const availableImpactedNodes = data.blastRadius.summary.totalImpactedNodes;
  const selectedImpactedNodeCandidates = data.impactedNodeCandidates.length;
  const omittedImpactedNodesBySelectionCap = data.omittedImpactedNodesBySelectionCap;
  const selectedCallSiteCandidates = data.callSiteCandidates.length;
  const additionalCallSitesBeyondCap = data.additionalCallSitesBeyondCap;

  const verifiedCandidates: ProvenanceVerifiedCandidate[] = [];
  let verifiedTargetCount: 0 | 1 = 0;
  let verifiedImpactedNodeCount = 0;
  let verifiedCallSiteCount = 0;
  let excludedUnavailableSnippet = 0;
  let excludedMissingOrAmbiguousProvenance = 0;

  // 1. Target candidate (if present; folder targets normally have targetCandidate === null)
  if (data.targetCandidate !== null) {
    const result = classifyNodeCandidate(data.targetCandidate, graphProvenanceVersion);
    if (result.status === 'verified') {
      verifiedCandidates.push(result.candidate);
      verifiedTargetCount = 1;
    } else if (result.status === 'excluded_unavailable') {
      excludedUnavailableSnippet += 1;
    } else {
      excludedMissingOrAmbiguousProvenance += 1;
    }
  }

  // 2. Impacted node candidates in canonical order supplied by DB retrieval
  for (const impacted of data.impactedNodeCandidates) {
    const result = classifyNodeCandidate(impacted, graphProvenanceVersion);
    if (result.status === 'verified') {
      verifiedCandidates.push(result.candidate);
      verifiedImpactedNodeCount += 1;
    } else if (result.status === 'excluded_unavailable') {
      excludedUnavailableSnippet += 1;
    } else {
      excludedMissingOrAmbiguousProvenance += 1;
    }
  }

  // 3. Direct call-site candidates in canonical order supplied by DB retrieval
  for (const callSite of data.callSiteCandidates) {
    const result = classifyCallSiteCandidate(callSite, graphProvenanceVersion);
    if (result.status === 'verified') {
      verifiedCandidates.push(result.candidate);
      verifiedCallSiteCount += 1;
    } else if (result.status === 'excluded_unavailable') {
      excludedUnavailableSnippet += 1;
    } else {
      excludedMissingOrAmbiguousProvenance += 1;
    }
  }

  const totalConsidered =
    targetCandidateConsidered + selectedImpactedNodeCandidates + selectedCallSiteCandidates;
  const totalVerified = verifiedTargetCount + verifiedImpactedNodeCount + verifiedCallSiteCount;
  if (
    totalConsidered !==
    totalVerified + excludedUnavailableSnippet + excludedMissingOrAmbiguousProvenance
  ) {
    throw new EvidenceProvenanceIntegrityError();
  }

  return {
    graphProvenanceVersion,
    repository: data.repository,
    target: data.target,
    blastRadius: data.blastRadius,
    verifiedCandidates,
    accounting: {
      targetCandidateConsidered,
      availableImpactedNodes,
      selectedImpactedNodeCandidates,
      omittedImpactedNodesBySelectionCap,
      selectedCallSiteCandidates,
      additionalCallSitesBeyondCap,
      verifiedTargetCount,
      verifiedImpactedNodeCount,
      verifiedCallSiteCount,
      excludedUnavailableSnippet,
      excludedMissingOrAmbiguousProvenance,
      excludedDuplicate: 0,
    },
  };
}
