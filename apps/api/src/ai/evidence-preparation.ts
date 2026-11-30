import {
  RISK_REPORT_MAX_CALL_SITE_SNIPPET_CHARS,
  RISK_REPORT_MAX_IMPACTED_NODE_SNIPPET_CHARS,
  RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES,
  RISK_REPORT_MAX_TARGET_SNIPPET_CHARS,
  RISK_REPORT_TARGET_EVIDENCE_ID,
  countNodeSnippetRepresentedLines,
  riskReportDeterministicFactsSchema,
  riskReportModelEvidencePayloadSchema,
  type RiskReportDeterministicFacts,
  type RiskReportEvidenceCatalogEntry,
  type RiskReportInsufficientEvidenceReason,
  type RiskReportInternalEvidenceBundle,
  type RiskReportModelEvidencePayload,
  type RiskReportModelVisibleCallSiteEvidence,
  type RiskReportModelVisibleEvidenceItem,
  type RiskReportModelVisibleNodeEvidence,
} from '@archon/shared';
import {
  prepareEvidenceProvenance,
  type ProvenanceVerifiedCallSiteCandidate,
  type ProvenanceVerifiedNodeCandidate,
} from './evidence-provenance.js';
import { checkEvidenceMetadataSafety, redactEvidenceSnippet } from './evidence-redaction.js';

const DEFAULT_PREPARATION_INTEGRITY_MESSAGE =
  'Finalized risk-report evidence failed internal contract integrity validation.';

/**
 * Sanitized internal integrity error thrown when post-redaction/finalization invariants
 * unexpectedly fail. Never attaches raw snippets, paths, qualified names, or Zod issues.
 */
export class EvidencePreparationIntegrityError extends Error {
  readonly code = 'EVIDENCE_PREPARATION_INTEGRITY_ERROR' as const;

  constructor() {
    super(DEFAULT_PREPARATION_INTEGRITY_MESSAGE);
    this.name = 'EvidencePreparationIntegrityError';
  }
}

export type RiskReportInferenceEligibility =
  | { readonly status: 'eligible' }
  | {
      readonly status: 'insufficient_evidence';
      readonly reasonCode: RiskReportInsufficientEvidenceReason;
    };

/**
 * Final server-internal result of evidence provenance verification, redaction,
 * safety filtering, model clipping, dense ID assignment, and 32 KiB UTF-8 budgeting.
 *
 * `modelEvidence` is an internal redacted evidence payload only — NOT a complete provider
 * HTTP request, and must never be submitted to an LLM when `eligibility.status` is
 * `'insufficient_evidence'`.
 */
export interface PreparedRiskReportEvidence {
  readonly deterministic: RiskReportDeterministicFacts;
  readonly modelEvidence: RiskReportModelEvidencePayload;
  readonly eligibility: RiskReportInferenceEligibility;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function clipPrefixSurrogateSafe(
  text: string,
  maxChars: number,
): { readonly snippet: string; readonly clipped: boolean } {
  if (text.length <= maxChars) {
    return { snippet: text, clipped: false };
  }
  let end = maxChars;
  if (
    end > 0 &&
    isHighSurrogate(text.charCodeAt(end - 1)) &&
    isLowSurrogate(text.charCodeAt(end))
  ) {
    end -= 1;
  }
  return { snippet: text.slice(0, end), clipped: true };
}

function passesPostClipSafetyBoundary(snippet: string, finalTruncated: boolean): boolean {
  const recheck = redactEvidenceSnippet({
    rawSnippet: snippet,
    ingestionTruncated: finalTruncated,
  });
  return recheck.status === 'accepted' && !recheck.redacted && recheck.snippet === snippet;
}

type FinalizedNodeClipResult =
  | { readonly status: 'excluded_safety_filter' }
  | { readonly status: 'excluded_byte_budget' }
  | {
      readonly status: 'ready';
      readonly snippet: string;
      readonly startLine: number;
      readonly endLine: number;
      readonly truncated: boolean;
    };

function finalizeNodeCandidateSnippet(
  candidate: ProvenanceVerifiedNodeCandidate,
): FinalizedNodeClipResult {
  const metaCheck = checkEvidenceMetadataSafety([candidate.filePath, candidate.qualifiedName]);
  if (metaCheck.status !== 'safe') {
    return { status: 'excluded_safety_filter' };
  }

  const redacted = redactEvidenceSnippet({
    rawSnippet: candidate.rawSnippet,
    ingestionTruncated: candidate.ingestionTruncated,
  });
  if (redacted.status !== 'accepted') {
    return { status: 'excluded_safety_filter' };
  }

  const maxChars =
    candidate.role === 'target'
      ? RISK_REPORT_MAX_TARGET_SNIPPET_CHARS
      : RISK_REPORT_MAX_IMPACTED_NODE_SNIPPET_CHARS;
  const clipped = clipPrefixSurrogateSafe(redacted.snippet, maxChars);

  if (clipped.snippet.trim().length === 0) {
    return { status: 'excluded_byte_budget' };
  }

  const representedLines = countNodeSnippetRepresentedLines(clipped.snippet);
  if (representedLines < 1) {
    return { status: 'excluded_byte_budget' };
  }

  const finalStartLine = candidate.startLine;
  const finalEndLine = clipped.clipped ? finalStartLine + representedLines - 1 : candidate.endLine;

  if (
    finalEndLine < finalStartLine ||
    finalEndLine > candidate.endLine ||
    finalEndLine > candidate.persistedEndLine
  ) {
    throw new EvidencePreparationIntegrityError();
  }

  const finalTruncated = candidate.ingestionTruncated || clipped.clipped;
  if (clipped.clipped && !passesPostClipSafetyBoundary(clipped.snippet, finalTruncated)) {
    return { status: 'excluded_safety_filter' };
  }

  return {
    status: 'ready',
    snippet: clipped.snippet,
    startLine: finalStartLine,
    endLine: finalEndLine,
    truncated: finalTruncated,
  };
}

type FinalizedCallSiteClipResult =
  | { readonly status: 'excluded_safety_filter' }
  | { readonly status: 'excluded_byte_budget' }
  | {
      readonly status: 'ready';
      readonly snippet: string;
      readonly startLine: number;
      readonly endLine: number;
      readonly truncated: boolean;
    };

/**
 * Contracts a redacted verified CALLS context window to at most 300 UTF-16 units around
 * `callSiteLine` using complete lines only (never horizontally slicing the anchor line):
 * 1. If the complete redacted window fits (<= 300), retain it verbatim.
 * 2. Otherwise start with the complete anchor line; exclude under `excluded_byte_budget`
 *    if the anchor line itself exceeds 300 units or contains no non-whitespace text.
 * 3. Repeatedly expand by 1 adjacent contiguous line while `currentLen + 1 + nextLine.length <= 300`,
 *    balancing above/below distances with a fixed tie-break preferring the line above first,
 *    and allowing asymmetric expansion when only one side can fit.
 */
function finalizeCallSiteCandidateSnippet(
  candidate: ProvenanceVerifiedCallSiteCandidate,
): FinalizedCallSiteClipResult {
  const metaCheck = checkEvidenceMetadataSafety([
    candidate.filePath,
    candidate.sourceQualifiedName,
    candidate.targetQualifiedName,
  ]);
  if (metaCheck.status !== 'safe') {
    return { status: 'excluded_safety_filter' };
  }

  const redacted = redactEvidenceSnippet({
    rawSnippet: candidate.rawSnippet,
    ingestionTruncated: candidate.ingestionTruncated,
  });
  if (redacted.status !== 'accepted') {
    return { status: 'excluded_safety_filter' };
  }

  const slots = redacted.snippet.split('\n');
  const expectedSlots = candidate.endLine - candidate.startLine + 1;
  if (slots.length !== expectedSlots) {
    throw new EvidencePreparationIntegrityError();
  }

  const anchorIndex = candidate.callSiteLine - candidate.startLine;
  const anchorLine = slots[anchorIndex];
  if (anchorIndex < 0 || anchorIndex >= slots.length || anchorLine === undefined) {
    throw new EvidencePreparationIntegrityError();
  }
  if (anchorLine.trim().length === 0) {
    return { status: 'excluded_byte_budget' };
  }

  let finalSnippet: string;
  let finalStartLine: number;
  let finalEndLine: number;
  let modelTruncated: boolean;

  if (redacted.snippet.length <= RISK_REPORT_MAX_CALL_SITE_SNIPPET_CHARS) {
    finalSnippet = redacted.snippet;
    finalStartLine = candidate.startLine;
    finalEndLine = candidate.endLine;
    modelTruncated = false;
  } else {
    if (anchorLine.length > RISK_REPORT_MAX_CALL_SITE_SNIPPET_CHARS) {
      return { status: 'excluded_byte_budget' };
    }

    let lo = anchorIndex;
    let hi = anchorIndex;
    let currentLen = anchorLine.length;

    for (;;) {
      const aboveSlot = lo > 0 ? slots[lo - 1] : undefined;
      const belowSlot = hi + 1 < slots.length ? slots[hi + 1] : undefined;
      const canAbove =
        aboveSlot !== undefined &&
        currentLen + 1 + aboveSlot.length <= RISK_REPORT_MAX_CALL_SITE_SNIPPET_CHARS;
      const canBelow =
        belowSlot !== undefined &&
        currentLen + 1 + belowSlot.length <= RISK_REPORT_MAX_CALL_SITE_SNIPPET_CHARS;

      if (!canAbove && !canBelow) {
        break;
      }

      const aboveCount = anchorIndex - lo;
      const belowCount = hi - anchorIndex;
      const chooseAbove = canAbove && (!canBelow || aboveCount <= belowCount);

      if (chooseAbove) {
        lo -= 1;
        currentLen += 1 + aboveSlot.length;
      } else if (canBelow) {
        hi += 1;
        currentLen += 1 + belowSlot.length;
      } else {
        break;
      }
    }

    finalSnippet = slots.slice(lo, hi + 1).join('\n');
    finalStartLine = candidate.startLine + lo;
    finalEndLine = candidate.startLine + hi;
    modelTruncated = true;
  }

  const finalTruncated = candidate.ingestionTruncated || modelTruncated;
  if (modelTruncated && !passesPostClipSafetyBoundary(finalSnippet, finalTruncated)) {
    return { status: 'excluded_safety_filter' };
  }

  return {
    status: 'ready',
    snippet: finalSnippet,
    startLine: finalStartLine,
    endLine: finalEndLine,
    truncated: finalTruncated,
  };
}

function measureModelEvidenceUtf8Bytes(
  items: readonly RiskReportModelVisibleEvidenceItem[],
): number {
  return Buffer.byteLength(JSON.stringify({ items }), 'utf8');
}

function projectCatalogEntry(
  item: RiskReportModelVisibleEvidenceItem,
): RiskReportEvidenceCatalogEntry {
  if (item.kind === 'node_snippet') {
    return {
      evidenceId: item.evidenceId,
      kind: 'node_snippet',
      role: item.role,
      nodeId: item.nodeId,
      nodeType: item.nodeType,
      qualifiedName: item.qualifiedName,
      filePath: item.filePath,
      startLine: item.startLine,
      endLine: item.endLine,
    };
  }
  return {
    evidenceId: item.evidenceId,
    kind: 'call_site',
    edgeId: item.edgeId,
    sourceNodeId: item.sourceNodeId,
    targetNodeId: item.targetNodeId,
    filePath: item.filePath,
    callSiteLine: item.callSiteLine,
    startLine: item.startLine,
    endLine: item.endLine,
  };
}

/**
 * Pure, synchronous end-to-end evidence preparation pipeline:
 * 1. Validates the entire internal bundle fail-closed via `prepareEvidenceProvenance`.
 * 2. Processes verified candidates in canonical order (`target -> impacted -> CALLS`).
 * 3. Runs metadata safety checks, full-snippet credential redaction, surrogate-safe node
 *    prefix clipping (`4096`/`1500`), anchor-preserving CALLS window contraction (`300`),
 *    and post-clipping safety verification.
 * 4. Assigns dense `E0` / `E1..` / `C1..` IDs only on admission under the exact 32,768-byte
 *    real JSON UTF-8 evidence budget (greedy admission without backfill).
 * 5. Validates final model payload and deterministic facts against frozen shared schemas
 *    and computes exact four-case inference eligibility.
 */
export function prepareRiskReportEvidence(
  bundle: RiskReportInternalEvidenceBundle,
): PreparedRiskReportEvidence {
  const provenance = prepareEvidenceProvenance(bundle);

  const admittedItems: RiskReportModelVisibleEvidenceItem[] = [];
  let nextImpactedIndex = 1;
  let nextCallSiteIndex = 1;
  let includedTargetEvidence: 0 | 1 = 0;
  let includedImpactedNodeEvidence = 0;
  let includedCallSiteEvidence = 0;
  let excludedSafetyFilter = 0;
  let excludedByteBudget = 0;
  let admittedUtf8Bytes = 0;

  for (const candidate of provenance.verifiedCandidates) {
    if (candidate.kind === 'node_snippet') {
      const preparedNode = finalizeNodeCandidateSnippet(candidate);
      if (preparedNode.status === 'excluded_safety_filter') {
        excludedSafetyFilter += 1;
        continue;
      }
      if (preparedNode.status === 'excluded_byte_budget') {
        excludedByteBudget += 1;
        continue;
      }

      const tentativeId =
        candidate.role === 'target'
          ? RISK_REPORT_TARGET_EVIDENCE_ID
          : `E${String(nextImpactedIndex)}`;

      const tentativeItem: RiskReportModelVisibleNodeEvidence = {
        evidenceId: tentativeId,
        kind: 'node_snippet',
        role: candidate.role,
        nodeId: candidate.nodeId,
        nodeType: candidate.nodeType,
        qualifiedName: candidate.qualifiedName,
        filePath: candidate.filePath,
        startLine: preparedNode.startLine,
        endLine: preparedNode.endLine,
        snippet: preparedNode.snippet,
        truncated: preparedNode.truncated,
      };

      const proposedBytes = measureModelEvidenceUtf8Bytes([...admittedItems, tentativeItem]);
      if (proposedBytes > RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES) {
        excludedByteBudget += 1;
        continue;
      }

      admittedItems.push(tentativeItem);
      admittedUtf8Bytes = proposedBytes;
      if (candidate.role === 'target') {
        includedTargetEvidence = 1;
      } else {
        nextImpactedIndex += 1;
        includedImpactedNodeEvidence += 1;
      }
    } else {
      const preparedCall = finalizeCallSiteCandidateSnippet(candidate);
      if (preparedCall.status === 'excluded_safety_filter') {
        excludedSafetyFilter += 1;
        continue;
      }
      if (preparedCall.status === 'excluded_byte_budget') {
        excludedByteBudget += 1;
        continue;
      }

      const tentativeId = `C${String(nextCallSiteIndex)}`;
      const tentativeItem: RiskReportModelVisibleCallSiteEvidence = {
        evidenceId: tentativeId,
        kind: 'call_site',
        edgeId: candidate.edgeId,
        sourceNodeId: candidate.sourceNodeId,
        targetNodeId: candidate.targetNodeId,
        sourceQualifiedName: candidate.sourceQualifiedName,
        targetQualifiedName: candidate.targetQualifiedName,
        filePath: candidate.filePath,
        callSiteLine: candidate.callSiteLine,
        startLine: preparedCall.startLine,
        endLine: preparedCall.endLine,
        snippet: preparedCall.snippet,
        truncated: preparedCall.truncated,
      };

      const proposedBytes = measureModelEvidenceUtf8Bytes([...admittedItems, tentativeItem]);
      if (proposedBytes > RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES) {
        excludedByteBudget += 1;
        continue;
      }

      admittedItems.push(tentativeItem);
      admittedUtf8Bytes = proposedBytes;
      nextCallSiteIndex += 1;
      includedCallSiteEvidence += 1;
    }
  }

  // Empty finalized catalog reports 0 bytes per contract convention (distinct from 12-byte `{"items":[]}`).
  const serializedModelEvidenceUtf8Bytes = admittedItems.length === 0 ? 0 : admittedUtf8Bytes;

  const modelPayloadCheck = riskReportModelEvidencePayloadSchema.safeParse({
    items: admittedItems,
  });
  if (!modelPayloadCheck.success) {
    throw new EvidencePreparationIntegrityError();
  }

  const evidenceCatalog: RiskReportEvidenceCatalogEntry[] =
    modelPayloadCheck.data.items.map(projectCatalogEntry);

  const deterministicCheck = riskReportDeterministicFactsSchema.safeParse({
    repository: provenance.repository,
    target: provenance.target,
    blastRadius: provenance.blastRadius,
    evidenceCatalog,
    evidenceCoverage: {
      availableImpactedNodes: provenance.accounting.availableImpactedNodes,
      targetCandidateConsidered: provenance.accounting.targetCandidateConsidered,
      selectedImpactedNodeCandidates: provenance.accounting.selectedImpactedNodeCandidates,
      omittedImpactedNodesBySelectionCap: provenance.accounting.omittedImpactedNodesBySelectionCap,
      selectedCallSiteCandidates: provenance.accounting.selectedCallSiteCandidates,
      additionalCallSitesBeyondCap: provenance.accounting.additionalCallSitesBeyondCap,
      includedTargetEvidence,
      includedImpactedNodeEvidence,
      includedCallSiteEvidence,
      excludedUnavailableSnippet: provenance.accounting.excludedUnavailableSnippet,
      excludedDuplicate: provenance.accounting.excludedDuplicate,
      excludedMissingOrAmbiguousProvenance:
        provenance.accounting.excludedMissingOrAmbiguousProvenance,
      excludedSafetyFilter,
      excludedByteBudget,
      serializedModelEvidenceUtf8Bytes,
      maxModelEvidenceUtf8Bytes: RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES,
    },
  });
  if (!deterministicCheck.success) {
    throw new EvidencePreparationIntegrityError();
  }

  const totalImpacted = deterministicCheck.data.blastRadius.summary.totalImpactedNodes;
  const hasDependentEvidence = deterministicCheck.data.evidenceCatalog.some(
    (entry) => entry.kind === 'call_site' || entry.role === 'impacted_node',
  );

  let eligibility: RiskReportInferenceEligibility;
  if (totalImpacted === 0) {
    eligibility = { status: 'insufficient_evidence', reasonCode: 'NO_IMPACTED_NODES' };
  } else if (deterministicCheck.data.evidenceCatalog.length === 0) {
    eligibility = { status: 'insufficient_evidence', reasonCode: 'NO_ELIGIBLE_EVIDENCE' };
  } else if (!hasDependentEvidence) {
    eligibility = { status: 'insufficient_evidence', reasonCode: 'NO_DEPENDENT_EVIDENCE' };
  } else {
    eligibility = { status: 'eligible' };
  }

  return {
    deterministic: deterministicCheck.data,
    modelEvidence: modelPayloadCheck.data,
    eligibility,
  };
}
