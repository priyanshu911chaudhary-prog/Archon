import {
  RISK_REPORT_MAX_LIMITATIONS,
  RISK_REPORT_MAX_LIMITATION_CHARS,
  geminiModelIdentifierSchema,
  riskReportLlmOutputSchema,
  riskReportResponseSchema,
  type RiskReportCitation,
  type RiskReportDegradationReason,
  type RiskReportDeterministicFacts,
  type RiskReportEvidenceCatalogEntry,
  type RiskReportInsufficientEvidenceReason,
  type RiskReportInternalEvidenceBundle,
  type RiskReportLlmOutput,
  type RiskReportModelEvidencePayload,
  type RiskReportModelVisibleEvidenceItem,
  type RiskReportResponse,
} from '@archon/shared';
import { prepareRiskReportEvidence } from './evidence-preparation.js';
import { redactEvidenceSnippet } from './evidence-redaction.js';
import {
  RISK_REPORT_MAX_PROVIDER_RESPONSE_UTF8_BYTES,
  RISK_REPORT_PROVIDER_MAX_TIMEOUT_MS,
  RiskReportProviderError,
  type RiskReportProvider,
  type RiskReportProviderAllowlistedContext,
  type RiskReportProviderCorrectionCategory,
  type RiskReportProviderPreDispatchContext,
} from './gemini-provider.js';

/**
 * Private control-flow error signalling that corrective retry (attempt 2) was suppressed
 * before dispatch because fewer than 4,000 ms remained on the shared deadline.
 */
class RetrySuppressedByDeadlineError extends Error {
  constructor() {
    super('Corrective retry suppressed by remaining deadline threshold.');
    this.name = 'RetrySuppressedByDeadlineError';
  }
}

export const RISK_REPORT_INFERENCE_TIMEOUT_MS = RISK_REPORT_PROVIDER_MAX_TIMEOUT_MS;
export const RISK_REPORT_MIN_RETRY_REMAINING_MS = 4_000 as const;

const DEFAULT_INFERENCE_INTEGRITY_MESSAGE =
  'Risk-report inference failed internal contract integrity validation.';

/**
 * Sanitized internal integrity error thrown on unexpected model-identity mismatches,
 * model-evidence/catalog inconsistencies, or final public-schema failures.
 * Never carries raw provider output, snippets, Zod issues, or untrusted causes.
 */
export class RiskReportInferenceIntegrityError extends Error {
  readonly code = 'RISK_REPORT_INFERENCE_INTEGRITY_ERROR' as const;

  constructor() {
    super(DEFAULT_INFERENCE_INTEGRITY_MESSAGE);
    this.name = 'RiskReportInferenceIntegrityError';
  }
}

export interface RiskReportProviderAttemptContext extends RiskReportProviderPreDispatchContext {
  readonly attempt: 1 | 2;
  readonly correctiveRetry: RiskReportProviderCorrectionCategory | null;
}

export interface RiskReportInferenceInput {
  readonly bundle: RiskReportInternalEvidenceBundle;
  readonly provider: RiskReportProvider;
  /** External caller or server-shutdown cancellation signal. */
  readonly signal?: AbortSignal;
  /**
   * Optional pre-dispatch hook invoked before each actual provider HTTP attempt
   * (after configuration, request validation, serialization, and byte-budget checks).
   * Never invoked for insufficient-evidence outcomes.
   */
  readonly onBeforeProviderAttempt?: (
    context: RiskReportProviderAttemptContext,
  ) => void | Promise<void>;
  /** Optional monotonic clock in milliseconds for deterministic tests (defaults to `performance.now`). */
  readonly nowMs?: () => number;
}

const INSUFFICIENT_EVIDENCE_EXPLANATIONS: Readonly<
  Record<RiskReportInsufficientEvidenceReason, string>
> = {
  NO_IMPACTED_NODES:
    'No static dependents were identified within the requested blast-radius depth; AI migration risk synthesis was skipped.',
  NO_ELIGIBLE_EVIDENCE:
    'Static dependents exist, but no source evidence remained eligible after provenance verification, safety filtering, and budgeting.',
  NO_DEPENDENT_EVIDENCE:
    'Static dependents exist, but only target evidence remained eligible; dependent code or call-site evidence is required for AI risk synthesis.',
};

const DEGRADED_EXPLANATIONS: Readonly<Record<RiskReportDegradationReason, string>> = {
  OUTPUT_SCHEMA_INVALID:
    'AI risk analysis could not be verified against the required output schema and safety constraints; deterministic blast-radius facts remain available.',
  CITATION_VALIDATION_FAILED:
    'AI risk analysis failed server-side evidence citation verification; deterministic blast-radius facts remain available.',
};

interface AuthoritativeEvidenceIndex {
  readonly byId: ReadonlyMap<
    string,
    {
      readonly modelItem: RiskReportModelVisibleEvidenceItem;
      readonly catalogEntry: RiskReportEvidenceCatalogEntry;
    }
  >;
  readonly orderedCatalog: readonly RiskReportEvidenceCatalogEntry[];
}

function assertNotCancelledOrExpired(
  signal: AbortSignal | undefined,
  deadlineMs: number,
  nowMs: () => number,
): number {
  if (signal?.aborted === true) {
    throw new RiskReportProviderError('AI_REQUEST_CANCELLED');
  }
  const remaining = deadlineMs - nowMs();
  if (remaining <= 0) {
    throw new RiskReportProviderError('AI_PROVIDER_TIMEOUT');
  }
  return remaining;
}

function buildAuthoritativeEvidenceIndex(
  modelEvidence: RiskReportModelEvidencePayload,
  evidenceCatalog: readonly RiskReportEvidenceCatalogEntry[],
): AuthoritativeEvidenceIndex {
  if (modelEvidence.items.length !== evidenceCatalog.length || evidenceCatalog.length === 0) {
    throw new RiskReportInferenceIntegrityError();
  }

  const byId = new Map<
    string,
    {
      readonly modelItem: RiskReportModelVisibleEvidenceItem;
      readonly catalogEntry: RiskReportEvidenceCatalogEntry;
    }
  >();

  for (let i = 0; i < evidenceCatalog.length; i += 1) {
    const modelItem = modelEvidence.items[i];
    const catalogEntry = evidenceCatalog[i];
    if (modelItem === undefined || catalogEntry === undefined) {
      throw new RiskReportInferenceIntegrityError();
    }
    if (
      modelItem.evidenceId !== catalogEntry.evidenceId ||
      modelItem.kind !== catalogEntry.kind ||
      modelItem.filePath !== catalogEntry.filePath ||
      modelItem.startLine !== catalogEntry.startLine ||
      modelItem.endLine !== catalogEntry.endLine ||
      byId.has(catalogEntry.evidenceId)
    ) {
      throw new RiskReportInferenceIntegrityError();
    }

    if (modelItem.kind === 'node_snippet' && catalogEntry.kind === 'node_snippet') {
      if (
        modelItem.role !== catalogEntry.role ||
        modelItem.nodeId !== catalogEntry.nodeId ||
        modelItem.nodeType !== catalogEntry.nodeType ||
        modelItem.qualifiedName !== catalogEntry.qualifiedName
      ) {
        throw new RiskReportInferenceIntegrityError();
      }
    } else if (modelItem.kind === 'call_site' && catalogEntry.kind === 'call_site') {
      if (
        modelItem.edgeId !== catalogEntry.edgeId ||
        modelItem.sourceNodeId !== catalogEntry.sourceNodeId ||
        modelItem.targetNodeId !== catalogEntry.targetNodeId ||
        modelItem.callSiteLine !== catalogEntry.callSiteLine
      ) {
        throw new RiskReportInferenceIntegrityError();
      }
    } else {
      throw new RiskReportInferenceIntegrityError();
    }

    byId.set(catalogEntry.evidenceId, { modelItem, catalogEntry });
  }

  return { byId, orderedCatalog: evidenceCatalog };
}

function buildAllowlistedProviderContext(
  deterministic: RiskReportDeterministicFacts,
): RiskReportProviderAllowlistedContext {
  const s = deterministic.blastRadius.summary;
  const cov = deterministic.evidenceCoverage;
  return {
    targetNodeType: deterministic.target.nodeType,
    maxDepth: deterministic.blastRadius.params.maxDepth,
    hubThreshold: deterministic.blastRadius.params.hubThreshold,
    propagationModel: deterministic.blastRadius.semantics.propagationModel,
    blastRadiusSummary: {
      totalImpactedNodes: s.totalImpactedNodes,
      directNodeCount: s.directNodeCount,
      transitiveNodeCount: s.transitiveNodeCount,
      totalImpactedFiles: s.totalImpactedFiles,
      directFileCount: s.directFileCount,
      transitiveFileCount: s.transitiveFileCount,
      totalImpactedFolders: s.totalImpactedFolders,
      directFolderCount: s.directFolderCount,
      transitiveFolderCount: s.transitiveFolderCount,
      impactedNodeHubCount: s.impactedNodeHubCount,
      impactedFileRollupHubCount: s.impactedFileRollupHubCount,
      byHop: {
        '1': {
          nodes: s.byHop['1'].nodes,
          files: s.byHop['1'].files,
          folders: s.byHop['1'].folders,
        },
        '2': {
          nodes: s.byHop['2'].nodes,
          files: s.byHop['2'].files,
          folders: s.byHop['2'].folders,
        },
        '3': {
          nodes: s.byHop['3'].nodes,
          files: s.byHop['3'].files,
          folders: s.byHop['3'].folders,
        },
      },
    },
    evidenceCoverage: {
      availableImpactedNodes: cov.availableImpactedNodes,
      selectedImpactedNodeCandidates: cov.selectedImpactedNodeCandidates,
      omittedImpactedNodesBySelectionCap: cov.omittedImpactedNodesBySelectionCap,
      selectedCallSiteCandidates: cov.selectedCallSiteCandidates,
      additionalCallSitesBeyondCap: cov.additionalCallSitesBeyondCap,
      includedTargetEvidence: cov.includedTargetEvidence,
      includedImpactedNodeEvidence: cov.includedImpactedNodeEvidence,
      includedCallSiteEvidence: cov.includedCallSiteEvidence,
      excludedUnavailableSnippet: cov.excludedUnavailableSnippet,
      excludedMissingOrAmbiguousProvenance: cov.excludedMissingOrAmbiguousProvenance,
      excludedSafetyFilter: cov.excludedSafetyFilter,
      excludedByteBudget: cov.excludedByteBudget,
    },
  };
}

function buildServerLimitations(
  deterministic: RiskReportDeterministicFacts,
  modelEvidence: RiskReportModelEvidencePayload,
): readonly string[] {
  const cov = deterministic.evidenceCoverage;
  const limitations: string[] = [
    'Static IMPORTS and CALLS reachability does not guarantee runtime execution paths or failures.',
    'Selected source evidence is bounded, may have sensitive credentials redacted, and may omit relevant code context.',
    'Citation validation verifies evidence IDs and graph identity, not semantic entailment.',
  ];

  if (cov.omittedImpactedNodesBySelectionCap > 0) {
    limitations.push(
      `${String(cov.omittedImpactedNodesBySelectionCap)} additional impacted node(s) were omitted by the top-10 selection cap.`,
    );
  }
  if (cov.additionalCallSitesBeyondCap) {
    limitations.push('Additional direct call sites exist beyond the 20 call-site selection cap.');
  }
  if (cov.excludedMissingOrAmbiguousProvenance > 0) {
    limitations.push(
      `${String(cov.excludedMissingOrAmbiguousProvenance)} candidate(s) were excluded due to missing or historical snippet provenance.`,
    );
  }
  if (cov.excludedSafetyFilter > 0) {
    limitations.push(
      `${String(cov.excludedSafetyFilter)} candidate(s) were excluded by safety or redaction filtering.`,
    );
  }
  if (cov.excludedByteBudget > 0) {
    limitations.push(
      `${String(cov.excludedByteBudget)} candidate(s) were excluded by snippet length or serialized evidence byte budgets.`,
    );
  }
  if (cov.excludedUnavailableSnippet > 0) {
    limitations.push(
      `${String(cov.excludedUnavailableSnippet)} candidate(s) had no usable source snippet available.`,
    );
  }
  if (modelEvidence.items.some((item) => item.truncated)) {
    limitations.push('One or more included source snippets were truncated before analysis.');
  }

  const bounded = limitations.slice(0, RISK_REPORT_MAX_LIMITATIONS);
  for (const item of bounded) {
    if (item.length === 0 || item.length > RISK_REPORT_MAX_LIMITATION_CHARS) {
      throw new RiskReportInferenceIntegrityError();
    }
  }
  return bounded;
}

function isGeneratedProseSafe(text: string): boolean {
  const check = redactEvidenceSnippet({ rawSnippet: text, ingestionTruncated: false });
  return check.status === 'accepted' && !check.redacted && check.snippet === text;
}

function projectCanonicalCitation(entry: RiskReportEvidenceCatalogEntry): RiskReportCitation {
  if (entry.kind === 'node_snippet') {
    return {
      evidenceId: entry.evidenceId,
      kind: 'node_snippet',
      nodeId: entry.nodeId,
      filePath: entry.filePath,
      startLine: entry.startLine,
      endLine: entry.endLine,
    };
  }
  return {
    evidenceId: entry.evidenceId,
    kind: 'call_site',
    edgeId: entry.edgeId,
    filePath: entry.filePath,
    callSiteLine: entry.callSiteLine,
    startLine: entry.startLine,
    endLine: entry.endLine,
  };
}

type ModelOutputValidationResult =
  | {
      readonly ok: true;
      readonly llmOutput: RiskReportLlmOutput;
      readonly citations: readonly RiskReportCitation[];
    }
  | {
      readonly ok: false;
      readonly reason: RiskReportDegradationReason;
    };

/**
 * Validates raw provider JSON text against `riskReportLlmOutputSchema`, checks every generated
 * prose field for safety/credentials, validates catalog membership, dependent-evidence presence,
 * and `affectedComponents[].qualifiedName` identity matching, and builds canonical citations.
 *
 * Limitation: Identity and catalog membership verification does NOT establish semantic entailment.
 */
function validateModelOutputAndCitations(
  rawJsonText: string,
  index: AuthoritativeEvidenceIndex,
): ModelOutputValidationResult {
  if (Buffer.byteLength(rawJsonText, 'utf8') > RISK_REPORT_MAX_PROVIDER_RESPONSE_UTF8_BYTES) {
    return { ok: false, reason: 'OUTPUT_SCHEMA_INVALID' };
  }

  let parsedJson: unknown;

  try {
    parsedJson = JSON.parse(rawJsonText);
  } catch {
    return {
      ok: false,
      reason: 'OUTPUT_SCHEMA_INVALID',
    };
  }

  const parsedLlm = riskReportLlmOutputSchema.safeParse(parsedJson);
  if (!parsedLlm.success) {
    return { ok: false, reason: 'OUTPUT_SCHEMA_INVALID' };
  }
  const llm = parsedLlm.data;

  // Treat all model-generated prose as untrusted; reject unsafe or credential-bearing claims
  const generatedTexts: string[] = [llm.summary.text, llm.riskExplanation.text];
  for (const comp of llm.affectedComponents) {
    generatedTexts.push(comp.impactSummary);
  }
  for (const item of llm.migrationChecklist) {
    generatedTexts.push(item.step, item.rationale);
  }
  for (const text of generatedTexts) {
    if (!isGeneratedProseSafe(text)) {
      return { ok: false, reason: 'OUTPUT_SCHEMA_INVALID' };
    }
  }

  const referencedIds = new Set<string>();

  const validateEvidenceIdList = (ids: readonly string[]): boolean => {
    for (const id of ids) {
      const record = index.byId.get(id);
      if (record === undefined) {
        return false;
      }
      referencedIds.add(id);
    }
    return true;
  };

  if (
    !validateEvidenceIdList(llm.summary.evidenceIds) ||
    !validateEvidenceIdList(llm.riskExplanation.evidenceIds)
  ) {
    return { ok: false, reason: 'CITATION_VALIDATION_FAILED' };
  }

  for (const comp of llm.affectedComponents) {
    if (!validateEvidenceIdList(comp.evidenceIds)) {
      return { ok: false, reason: 'CITATION_VALIDATION_FAILED' };
    }

    const matchesCitedDependentIdentity = comp.evidenceIds.some((id) => {
      const record = index.byId.get(id);
      if (record === undefined) {
        return false;
      }
      if (record.modelItem.kind === 'node_snippet') {
        return (
          record.modelItem.role === 'impacted_node' &&
          record.modelItem.qualifiedName === comp.qualifiedName
        );
      }
      return record.modelItem.sourceQualifiedName === comp.qualifiedName;
    });

    if (!matchesCitedDependentIdentity) {
      return { ok: false, reason: 'CITATION_VALIDATION_FAILED' };
    }
  }

  for (const step of llm.migrationChecklist) {
    if (!validateEvidenceIdList(step.evidenceIds)) {
      return { ok: false, reason: 'CITATION_VALIDATION_FAILED' };
    }
  }

  const hasDependentReference = index.orderedCatalog.some(
    (entry) =>
      referencedIds.has(entry.evidenceId) &&
      (entry.kind === 'call_site' || entry.role === 'impacted_node'),
  );
  if (!hasDependentReference) {
    return { ok: false, reason: 'CITATION_VALIDATION_FAILED' };
  }

  const citations: RiskReportCitation[] = [];
  for (const entry of index.orderedCatalog) {
    if (referencedIds.has(entry.evidenceId)) {
      citations.push(projectCanonicalCitation(entry));
    }
  }

  if (citations.length !== referencedIds.size) {
    throw new RiskReportInferenceIntegrityError();
  }

  return { ok: true, llmOutput: llm, citations };
}

function finalizePublicResponse(candidateResponse: unknown): RiskReportResponse {
  const validated = riskReportResponseSchema.safeParse(candidateResponse);
  if (!validated.success) {
    throw new RiskReportInferenceIntegrityError();
  }
  return validated.data;
}

/**
 * Orchestrates complete risk-report inference under a single shared 15,000 ms monotonic deadline:
 * 1. Invokes `prepareRiskReportEvidence(bundle)` (never bypassing provenance/redaction/budgeting).
 * 2. Returns `insufficient_evidence` immediately with zero provider calls when ineligible.
 * 3. Invokes the configured provider with strictly allowlisted facts and validated `modelEvidence`.
 * 4. Performs at most one static corrective retry on `OUTPUT_SCHEMA_INVALID` or
 *    `CITATION_VALIDATION_FAILED` when >= 4,000 ms remain on the original deadline.
 * 5. Returns a frozen-schema-validated `generated`, `insufficient_evidence`, or `degraded` response.
 */
export async function runRiskReportInference(
  input: RiskReportInferenceInput,
): Promise<RiskReportResponse> {
  const nowMs = input.nowMs ?? (() => performance.now());
  const deadlineMs = nowMs() + RISK_REPORT_INFERENCE_TIMEOUT_MS;

  assertNotCancelledOrExpired(input.signal, deadlineMs, nowMs);

  const prepared = prepareRiskReportEvidence(input.bundle);

  assertNotCancelledOrExpired(input.signal, deadlineMs, nowMs);

  const limitations = buildServerLimitations(prepared.deterministic, prepared.modelEvidence);

  if (prepared.eligibility.status === 'insufficient_evidence') {
    const reasonCode = prepared.eligibility.reasonCode;
    const response = finalizePublicResponse({
      deterministic: prepared.deterministic,
      analysis: {
        status: 'insufficient_evidence',
        model: null,
        riskLevel: 'unknown',
        reasonCode,
        explanation: INSUFFICIENT_EVIDENCE_EXPLANATIONS[reasonCode],
        affectedComponents: [],
        migrationChecklist: [],
        limitations: [...limitations],
      },
      citations: [],
    });
    assertNotCancelledOrExpired(input.signal, deadlineMs, nowMs);
    return response;
  }

  const evidenceIndex = buildAuthoritativeEvidenceIndex(
    prepared.modelEvidence,
    prepared.deterministic.evidenceCatalog,
  );

  if (input.provider.configuredModel === null) {
    throw new RiskReportProviderError('AI_PROVIDER_UNCONFIGURED');
  }
  const modelCheck = geminiModelIdentifierSchema.safeParse(input.provider.configuredModel);
  if (!modelCheck.success) {
    throw new RiskReportInferenceIntegrityError();
  }
  const expectedModel = modelCheck.data;

  const providerContext = buildAllowlistedProviderContext(prepared.deterministic);

  let lastValidationFailure: RiskReportDegradationReason | null = null;
  const attempts: readonly (1 | 2)[] = [1, 2];

  for (const attempt of attempts) {
    const remainingMs = assertNotCancelledOrExpired(input.signal, deadlineMs, nowMs);

    if (attempt === 2 && remainingMs < RISK_REPORT_MIN_RETRY_REMAINING_MS) {
      break;
    }

    const correctiveRetry = lastValidationFailure;
    const dispatchState = { operationalHookRejected: false };
    let providerResult: { readonly model: string; readonly rawJsonText: string } | undefined;
    try {
      providerResult = await input.provider.generateRiskReportJson({
        context: providerContext,
        modelEvidence: prepared.modelEvidence,
        ...(correctiveRetry !== null ? { correctiveRetry } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
        timeoutMs: remainingMs,
        // Always install the internal pre-dispatch guard so the 4,000 ms retry threshold is
        // enforced before and after any external hook (and even when no external hook is supplied).
        onBeforeDispatch: async (dispatchCtx) => {
          const remainingBeforeHook = assertNotCancelledOrExpired(input.signal, deadlineMs, nowMs);
          if (attempt === 2 && remainingBeforeHook < RISK_REPORT_MIN_RETRY_REMAINING_MS) {
            throw new RetrySuppressedByDeadlineError();
          }
          if (input.onBeforeProviderAttempt !== undefined) {
            try {
              await input.onBeforeProviderAttempt({
                ...dispatchCtx,
                remainingTimeoutMs: remainingBeforeHook,
                attempt,
                correctiveRetry,
              });
            } catch (err: unknown) {
              dispatchState.operationalHookRejected = true;
              throw err;
            }
            const remainingAfterHook = assertNotCancelledOrExpired(input.signal, deadlineMs, nowMs);
            if (attempt === 2 && remainingAfterHook < RISK_REPORT_MIN_RETRY_REMAINING_MS) {
              throw new RetrySuppressedByDeadlineError();
            }
          }
        },
      });
    } catch (err: unknown) {
      if (err instanceof RetrySuppressedByDeadlineError) {
        assertNotCancelledOrExpired(input.signal, deadlineMs, nowMs);
        break;
      }
      assertNotCancelledOrExpired(input.signal, deadlineMs, nowMs);
      if (dispatchState.operationalHookRejected) {
        throw err;
      }
      if (err instanceof RiskReportProviderError && err.code === 'AI_PROVIDER_OUTPUT_INVALID') {
        lastValidationFailure = 'OUTPUT_SCHEMA_INVALID';
        continue;
      }
      throw err;
    }

    assertNotCancelledOrExpired(input.signal, deadlineMs, nowMs);

    if (providerResult.model !== expectedModel) {
      throw new RiskReportInferenceIntegrityError();
    }

    const validation = validateModelOutputAndCitations(providerResult.rawJsonText, evidenceIndex);
    assertNotCancelledOrExpired(input.signal, deadlineMs, nowMs);

    if (validation.ok) {
      const generatedResponse = finalizePublicResponse({
        deterministic: prepared.deterministic,
        analysis: {
          status: 'generated',
          model: expectedModel,
          riskLevel: validation.llmOutput.riskLevel,
          summary: validation.llmOutput.summary,
          riskExplanation: validation.llmOutput.riskExplanation,
          affectedComponents: validation.llmOutput.affectedComponents,
          migrationChecklist: validation.llmOutput.migrationChecklist,
          limitations: [...limitations],
        },
        citations: [...validation.citations],
      });
      assertNotCancelledOrExpired(input.signal, deadlineMs, nowMs);
      return generatedResponse;
    }

    lastValidationFailure = validation.reason;
  }

  assertNotCancelledOrExpired(input.signal, deadlineMs, nowMs);

  if (lastValidationFailure === null) {
    throw new RiskReportInferenceIntegrityError();
  }

  const degradedResponse = finalizePublicResponse({
    deterministic: prepared.deterministic,
    analysis: {
      status: 'degraded',
      model: expectedModel,
      riskLevel: 'unknown',
      degradationReason: lastValidationFailure,
      explanation: DEGRADED_EXPLANATIONS[lastValidationFailure],
      affectedComponents: [],
      migrationChecklist: [],
      limitations: [...limitations],
    },
    citations: [],
  });
  assertNotCancelledOrExpired(input.signal, deadlineMs, nowMs);
  return degradedResponse;
}
