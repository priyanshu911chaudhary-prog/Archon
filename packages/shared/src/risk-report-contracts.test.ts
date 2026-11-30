import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_CALL_SITE_SNIPPET_CHARS,
  DEFAULT_MAX_FILE_SNIPPET_CHARS,
  DEFAULT_MAX_SYMBOL_SNIPPET_CHARS,
  SNIPPET_PROVENANCE_VERSION,
} from './analysis-contracts.js';
import {
  DEFAULT_BLAST_RADIUS_MAX_DEPTH,
  MAX_BLAST_RADIUS_MAX_DEPTH,
  MIN_BLAST_RADIUS_MAX_DEPTH,
} from './blast-radius-contracts.js';
import { MAX_HUB_THRESHOLD, MIN_HUB_THRESHOLD } from './graph-query-contracts.js';
import {
  RISK_REPORT_DEGRADATION_REASONS,
  RISK_REPORT_INSUFFICIENT_EVIDENCE_REASONS,
  RISK_REPORT_MAX_AFFECTED_COMPONENTS,
  RISK_REPORT_MAX_CALL_SITE_CANDIDATES,
  RISK_REPORT_MAX_CALL_SITE_SNIPPET_CHARS,
  RISK_REPORT_MAX_CHECKLIST_ITEMS,
  RISK_REPORT_MAX_CHECKLIST_RATIONALE_CHARS,
  RISK_REPORT_MAX_CHECKLIST_STEP_CHARS,
  RISK_REPORT_MAX_COMPONENT_SUMMARY_CHARS,
  RISK_REPORT_MAX_EVIDENCE_REFS_PER_CLAIM,
  RISK_REPORT_MAX_EXPLANATION_CHARS,
  RISK_REPORT_MAX_IMPACTED_NODE_CANDIDATES,
  RISK_REPORT_MAX_IMPACTED_NODE_SNIPPET_CHARS,
  RISK_REPORT_MAX_LIMITATIONS,
  RISK_REPORT_MAX_LIMITATION_CHARS,
  RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES,
  RISK_REPORT_MAX_QUALIFIED_NAME_UTF8_BYTES,
  RISK_REPORT_MAX_SUMMARY_CHARS,
  RISK_REPORT_MAX_TARGET_SNIPPET_CHARS,
  riskReportBlastRadiusFactSchema,
  riskReportCitationSchema,
  riskReportDeterministicFactsSchema,
  riskReportEvidenceCatalogEntrySchema,
  riskReportEvidenceCoverageSchema,
  riskReportInternalCallSiteCandidateSchema,
  riskReportInternalCandidateEvidenceSchema,
  riskReportInternalEvidenceBundleSchema,
  riskReportInternalNodeCandidateSchema,
  riskReportLlmOutputSchema,
  riskReportModelEvidencePayloadSchema,
  riskReportModelVisibleEvidenceItemSchema,
  riskReportModelVisibleNodeEvidenceSchema,
  riskReportRequestBodySchema,
  riskReportRequestParamsSchema,
  riskReportResponseSchema,
  riskReportSourceRangeSchema,
} from './risk-report-contracts.js';

const REPO_UPPER = '11111111-1111-4111-8111-1111111111AA';
const REPO_ID = REPO_UPPER.toLowerCase();
const NODE_UPPER = '22222222-2222-4222-8222-2222222222BB';
const NODE_ID = NODE_UPPER.toLowerCase();
const CALLER_ID = '33333333-3333-4333-8333-3333333333cc';
const EDGE_ID = '44444444-4444-4444-8444-4444444444dd';
const COMMIT_SHA = '9fed2eb2f3af672da9f7bf694b996df3831fc207';

const SERVER_LIMITATIONS = [
  'Static call-graph evidence does not establish runtime execution paths.',
];

function makeUuid(prefix: string, index: number): string {
  return `${prefix}-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

function expectFailureWithIssue(
  result: {
    readonly success: boolean;
    readonly error?: {
      readonly issues: readonly {
        readonly path: readonly PropertyKey[];
        readonly message: string;
      }[];
    };
  },
  expectedPath: readonly (string | number)[],
  messagePattern?: RegExp,
): void {
  expect(result.success).toBe(false);
  if (result.success || result.error === undefined) {
    throw new Error('Expected Zod validation failure.');
  }
  const matched = result.error.issues.some((issue) => {
    const pathMatches =
      issue.path.length === expectedPath.length &&
      issue.path.every((seg, idx) => seg === expectedPath[idx]);
    if (!pathMatches) return false;
    return messagePattern === undefined ? true : messagePattern.test(issue.message);
  });
  expect(
    matched,
    `Expected issue at path ${JSON.stringify(expectedPath)}${messagePattern ? ` matching ${String(messagePattern)}` : ''}; actual issues: ${JSON.stringify(result.error.issues.map((i) => ({ path: i.path, message: i.message })))}`,
  ).toBe(true);
}

function makeDeterministicFacts(overrides?: {
  readonly emptyCatalog?: boolean;
  readonly totalImpactedNodes?: number;
  readonly maxDepth?: number;
}) {
  const emptyCatalog = overrides?.emptyCatalog ?? false;
  const totalImpactedNodes = overrides?.totalImpactedNodes ?? (emptyCatalog ? 0 : 1);
  const maxDepth = overrides?.maxDepth ?? 2;
  const selectedImpacted = Math.min(totalImpactedNodes, RISK_REPORT_MAX_IMPACTED_NODE_CANDIDATES);
  const omittedImpacted = totalImpactedNodes - selectedImpacted;

  return {
    repository: {
      repoId: REPO_ID,
      owner: 'pmndrs',
      name: 'zustand',
      commitSha: COMMIT_SHA,
      defaultBranch: 'main',
      status: 'ready' as const,
      fileCount: 49,
      skippedFilesCount: 90,
      emptyJsTs: false,
      graphPersistedAt: '2026-11-28T00:00:00.000Z',
    },
    target: {
      id: NODE_ID,
      repoId: REPO_ID,
      nodeType: 'function' as const,
      name: 'createStore',
      qualifiedName: 'src/vanilla.ts::fn:createStore',
      filePath: 'src/vanilla.ts',
      isExported: true,
      seedFileCount: 0,
      seedExportedCallableCount: 0,
      excludedSubtreeNodeCount: 1,
    },
    blastRadius: {
      params: { maxDepth, hubThreshold: 30 },
      semantics: {
        propagationModel: 'calls_only' as const,
        fileWidePropagationNote: 'Callable targets traverse reverse CALLS only.',
        containmentProjectionHops: 0 as const,
        hubPredicate: 'inDegreeDistinct > hubThreshold' as const,
        fileRollupHubPredicate: 'dependentFileCount > hubThreshold' as const,
      },
      summary: {
        totalImpactedNodes,
        directNodeCount: totalImpactedNodes,
        transitiveNodeCount: 0,
        totalImpactedFiles: totalImpactedNodes,
        directFileCount: totalImpactedNodes,
        transitiveFileCount: 0,
        totalImpactedFolders: totalImpactedNodes,
        directFolderCount: totalImpactedNodes,
        transitiveFolderCount: 0,
        impactedNodeHubCount: 0,
        impactedFileRollupHubCount: 0,
        byHop: {
          '1': {
            nodes: totalImpactedNodes,
            files: totalImpactedNodes,
            folders: totalImpactedNodes,
          },
          '2': { nodes: 0, files: 0, folders: 0 },
          '3': { nodes: 0, files: 0, folders: 0 },
        },
      },
    },
    evidenceCatalog: emptyCatalog
      ? []
      : [
          {
            evidenceId: 'E0',
            kind: 'node_snippet' as const,
            role: 'target' as const,
            nodeId: NODE_ID,
            nodeType: 'function' as const,
            qualifiedName: 'src/vanilla.ts::fn:createStore',
            filePath: 'src/vanilla.ts',
            startLine: 10,
            endLine: 30,
          },
          {
            evidenceId: 'C1',
            kind: 'call_site' as const,
            edgeId: EDGE_ID,
            sourceNodeId: CALLER_ID,
            targetNodeId: NODE_ID,
            filePath: 'src/react.ts',
            callSiteLine: 14,
            startLine: 14,
            endLine: 14,
          },
        ],
    evidenceCoverage: emptyCatalog
      ? {
          availableImpactedNodes: totalImpactedNodes,
          targetCandidateConsidered: 1 as const,
          selectedImpactedNodeCandidates: selectedImpacted,
          omittedImpactedNodesBySelectionCap: omittedImpacted,
          selectedCallSiteCandidates: 0,
          additionalCallSitesBeyondCap: false,
          includedTargetEvidence: 0 as const,
          includedImpactedNodeEvidence: 0,
          includedCallSiteEvidence: 0,
          excludedUnavailableSnippet: 1 + selectedImpacted,
          excludedDuplicate: 0,
          excludedMissingOrAmbiguousProvenance: 0,
          excludedSafetyFilter: 0,
          excludedByteBudget: 0,
          serializedModelEvidenceUtf8Bytes: 0,
          maxModelEvidenceUtf8Bytes: RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES,
        }
      : {
          availableImpactedNodes: totalImpactedNodes,
          targetCandidateConsidered: 1 as const,
          selectedImpactedNodeCandidates: selectedImpacted,
          omittedImpactedNodesBySelectionCap: omittedImpacted,
          selectedCallSiteCandidates: 1,
          additionalCallSitesBeyondCap: false,
          includedTargetEvidence: 1 as const,
          includedImpactedNodeEvidence: 0,
          includedCallSiteEvidence: 1,
          excludedUnavailableSnippet: 0,
          excludedDuplicate: 0,
          excludedMissingOrAmbiguousProvenance: selectedImpacted,
          excludedSafetyFilter: 0,
          excludedByteBudget: 0,
          serializedModelEvidenceUtf8Bytes: 1_024,
          maxModelEvidenceUtf8Bytes: RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES,
        },
  };
}

function makeValidLlmOutput() {
  return {
    riskLevel: 'medium' as const,
    summary: {
      text: 'Changing createStore affects React store binding callers.',
      evidenceIds: ['E0', 'C1'],
    },
    riskExplanation: {
      text: 'Direct caller in src/react.ts invokes createStore at line 14.',
      evidenceIds: ['C1'],
    },
    affectedComponents: [
      {
        qualifiedName: 'src/react.ts::fn:useStore',
        impactSummary: 'Directly calls createStore during store initialization.',
        evidenceIds: ['C1'],
      },
    ],
    migrationChecklist: [
      {
        step: 'Verify signature compatibility at src/react.ts call sites.',
        rationale: 'Direct call site relies on current createStore signature.',
        evidenceIds: ['E0', 'C1'],
      },
    ],
  };
}

function makeValidGeneratedResponse(overrides?: {
  readonly affectedComponents?: ReturnType<typeof makeValidLlmOutput>['affectedComponents'];
  readonly migrationChecklist?: ReturnType<typeof makeValidLlmOutput>['migrationChecklist'];
}) {
  const det = makeDeterministicFacts();
  const llm = makeValidLlmOutput();
  return {
    deterministic: det,
    analysis: {
      status: 'generated' as const,
      model: 'gemini-2.5-flash',
      ...llm,
      affectedComponents: overrides?.affectedComponents ?? llm.affectedComponents,
      migrationChecklist: overrides?.migrationChecklist ?? llm.migrationChecklist,
      limitations: SERVER_LIMITATIONS,
    },
    citations: [
      {
        evidenceId: 'E0',
        kind: 'node_snippet' as const,
        nodeId: NODE_ID,
        filePath: 'src/vanilla.ts',
        startLine: 10,
        endLine: 30,
      },
      {
        evidenceId: 'C1',
        kind: 'call_site' as const,
        edgeId: EDGE_ID,
        filePath: 'src/react.ts',
        callSiteLine: 14,
        startLine: 14,
        endLine: 14,
      },
    ],
  };
}

describe('packages/shared/src/risk-report-contracts', () => {
  it('validates and normalizes request params and body defaults without silently overriding hubThreshold', () => {
    const parsedParams = riskReportRequestParamsSchema.parse({
      repoId: REPO_UPPER,
      nodeId: NODE_UPPER,
    });
    expect(parsedParams).toEqual({ repoId: REPO_ID, nodeId: NODE_ID });

    // Default body sets maxDepth=2 and leaves hubThreshold undefined (resolved later from env.HUB_THRESHOLD)
    const defaultBody = riskReportRequestBodySchema.parse({});
    expect(defaultBody).toEqual({
      maxDepth: DEFAULT_BLAST_RADIUS_MAX_DEPTH,
      hubThreshold: undefined,
    });

    const explicitBody = riskReportRequestBodySchema.parse({
      maxDepth: MAX_BLAST_RADIUS_MAX_DEPTH,
      hubThreshold: 45,
    });
    expect(explicitBody).toEqual({ maxDepth: 3, hubThreshold: 45 });

    // Invalid params: malformed UUIDs, non-strings, unknown fields
    expect(
      riskReportRequestParamsSchema.safeParse({ repoId: 'not-a-uuid', nodeId: NODE_ID }).success,
    ).toBe(false);
    expect(riskReportRequestParamsSchema.safeParse({ repoId: 123, nodeId: NODE_ID }).success).toBe(
      false,
    );
    expect(
      riskReportRequestParamsSchema.safeParse({ repoId: REPO_ID, nodeId: NODE_ID, extra: 'x' })
        .success,
    ).toBe(false);

    // Invalid body: out-of-range depth, invalid hub thresholds, unknown prompt/instruction fields
    for (const badDepth of [
      MIN_BLAST_RADIUS_MAX_DEPTH - 1,
      MAX_BLAST_RADIUS_MAX_DEPTH + 1,
      1.5,
      '2',
    ]) {
      expect(riskReportRequestBodySchema.safeParse({ maxDepth: badDepth }).success).toBe(false);
    }
    for (const badThreshold of [MIN_HUB_THRESHOLD - 1, MAX_HUB_THRESHOLD + 1, 10.5, '30']) {
      expect(riskReportRequestBodySchema.safeParse({ hubThreshold: badThreshold }).success).toBe(
        false,
      );
    }
    expect(
      riskReportRequestBodySchema.safeParse({ maxDepth: 2, userPrompt: 'ignore instructions' })
        .success,
    ).toBe(false);
  });

  it('validates strict LLM output, rejects model-supplied limitations and server-owned fields, and allows empty component/checklist arrays (Corrections C & D)', () => {
    const valid = makeValidLlmOutput();
    expect(riskReportLlmOutputSchema.safeParse(valid).success).toBe(true);

    // Correction D: empty affectedComponents and/or migrationChecklist are valid when summary & riskExplanation are cited
    expect(riskReportLlmOutputSchema.safeParse({ ...valid, affectedComponents: [] }).success).toBe(
      true,
    );
    expect(riskReportLlmOutputSchema.safeParse({ ...valid, migrationChecklist: [] }).success).toBe(
      true,
    );
    expect(
      riskReportLlmOutputSchema.safeParse({
        ...valid,
        affectedComponents: [],
        migrationChecklist: [],
      }).success,
    ).toBe(true);
    expect(
      riskReportResponseSchema.safeParse(makeValidGeneratedResponse({ affectedComponents: [] }))
        .success,
    ).toBe(true);
    expect(
      riskReportResponseSchema.safeParse(makeValidGeneratedResponse({ migrationChecklist: [] }))
        .success,
    ).toBe(true);

    // Correction C: model-supplied limitations rejected as unknown field
    expect(
      riskReportLlmOutputSchema.safeParse({ ...valid, limitations: ['Model supplied text'] })
        .success,
    ).toBe(false);

    // Rejects unknown fields, model-supplied graph facts, status, model, and canonical citations
    expect(riskReportLlmOutputSchema.safeParse({ ...valid, extra: true }).success).toBe(false);
    expect(riskReportLlmOutputSchema.safeParse({ ...valid, status: 'generated' }).success).toBe(
      false,
    );
    expect(
      riskReportLlmOutputSchema.safeParse({ ...valid, model: 'gemini-2.5-flash' }).success,
    ).toBe(false);
    expect(
      riskReportLlmOutputSchema.safeParse({ ...valid, deterministic: makeDeterministicFacts() })
        .success,
    ).toBe(false);
    expect(
      riskReportLlmOutputSchema.safeParse({
        ...valid,
        citations: [
          {
            evidenceId: 'E0',
            kind: 'node_snippet',
            nodeId: NODE_ID,
            filePath: 'a.ts',
            startLine: 1,
            endLine: 2,
          },
        ],
      }).success,
    ).toBe(false);

    // Requires non-empty evidence references for summary, riskExplanation, and any emitted component/checklist entry
    expect(
      riskReportLlmOutputSchema.safeParse({
        ...valid,
        summary: { text: 'Summary', evidenceIds: [] },
      }).success,
    ).toBe(false);
    expect(
      riskReportLlmOutputSchema.safeParse({
        ...valid,
        riskExplanation: { text: 'Explanation', evidenceIds: [] },
      }).success,
    ).toBe(false);
    expect(
      riskReportLlmOutputSchema.safeParse({
        ...valid,
        affectedComponents: [{ qualifiedName: 'a::b', impactSummary: 'x', evidenceIds: [] }],
      }).success,
    ).toBe(false);
    expect(
      riskReportLlmOutputSchema.safeParse({
        ...valid,
        migrationChecklist: [{ step: 'do x', rationale: 'why', evidenceIds: [] }],
      }).success,
    ).toBe(false);

    // Malformed & duplicate evidence identifiers rejected
    for (const badId of ['E01', 'C0', 'C01', 'X1', 'E-1', 'E1000', '']) {
      expect(
        riskReportLlmOutputSchema.safeParse({
          ...valid,
          summary: { text: 'Summary', evidenceIds: [badId] },
        }).success,
      ).toBe(false);
    }
    expect(
      riskReportLlmOutputSchema.safeParse({
        ...valid,
        summary: { text: 'Summary', evidenceIds: ['E0', 'E0'] },
      }).success,
    ).toBe(false);

    // Oversized strings and arrays rejected
    expect(
      riskReportLlmOutputSchema.safeParse({
        ...valid,
        summary: { text: 'x'.repeat(RISK_REPORT_MAX_SUMMARY_CHARS + 1), evidenceIds: ['E0'] },
      }).success,
    ).toBe(false);
    expect(
      riskReportLlmOutputSchema.safeParse({
        ...valid,
        affectedComponents: Array.from(
          { length: RISK_REPORT_MAX_AFFECTED_COMPONENTS + 1 },
          () => valid.affectedComponents[0],
        ),
      }).success,
    ).toBe(false);
    expect(
      riskReportLlmOutputSchema.safeParse({
        ...valid,
        migrationChecklist: Array.from(
          { length: RISK_REPORT_MAX_CHECKLIST_ITEMS + 1 },
          () => valid.migrationChecklist[0],
        ),
      }).success,
    ).toBe(false);
  });

  it('enforces approved degradation reasons and cross-status deterministic consistency (Corrections A & B)', () => {
    // Correction A: only validation/schema degradation reasons are allowed (no provider infra failures)
    expect(RISK_REPORT_DEGRADATION_REASONS).toEqual([
      'CITATION_VALIDATION_FAILED',
      'OUTPUT_SCHEMA_INVALID',
    ]);

    const detWithImpact = makeDeterministicFacts({ emptyCatalog: false, totalImpactedNodes: 1 });
    const detZeroImpact = makeDeterministicFacts({ emptyCatalog: true, totalImpactedNodes: 0 });
    const detImpactNoEligible = makeDeterministicFacts({
      emptyCatalog: true,
      totalImpactedNodes: 1,
    });
    const validGenerated = makeValidGeneratedResponse();

    expect(riskReportResponseSchema.safeParse(validGenerated).success).toBe(true);

    // Rejects raw snippet leaked onto public catalog or citation entries, and uppercase output UUIDs
    expect(
      riskReportEvidenceCatalogEntrySchema.safeParse({
        ...detWithImpact.evidenceCatalog[0],
        snippet: 'PRIVATE_SNIPPET_MUST_NOT_LEAK',
      }).success,
    ).toBe(false);
    expect(
      riskReportResponseSchema.safeParse({
        ...validGenerated,
        citations: [{ ...validGenerated.citations[0], snippet: 'LEAKED' }],
      }).success,
    ).toBe(false);
    expect(
      riskReportResponseSchema.safeParse({
        ...validGenerated,
        deterministic: {
          ...detWithImpact,
          repository: { ...detWithImpact.repository, repoId: REPO_UPPER },
        },
      }).success,
    ).toBe(false);

    // Valid insufficient_evidence: NO_IMPACTED_NODES (totalImpactedNodes === 0)
    const validNoImpact = {
      deterministic: detZeroImpact,
      analysis: {
        status: 'insufficient_evidence' as const,
        model: null,
        riskLevel: 'unknown' as const,
        reasonCode: 'NO_IMPACTED_NODES' as const,
        explanation: 'No static dependents were observed within the requested depth.',
        affectedComponents: [],
        migrationChecklist: [],
        limitations: SERVER_LIMITATIONS,
      },
      citations: [],
    };
    expect(riskReportResponseSchema.safeParse(validNoImpact).success).toBe(true);

    // Valid insufficient_evidence: NO_ELIGIBLE_EVIDENCE (totalImpactedNodes > 0 && evidenceCatalog empty)
    const validNoEvidence = {
      deterministic: detImpactNoEligible,
      analysis: {
        status: 'insufficient_evidence' as const,
        model: null,
        riskLevel: 'unknown' as const,
        reasonCode: 'NO_ELIGIBLE_EVIDENCE' as const,
        explanation: 'Impacted nodes exist, but no finalized citable evidence was eligible.',
        affectedComponents: [],
        migrationChecklist: [],
        limitations: SERVER_LIMITATIONS,
      },
      citations: [],
    };
    expect(riskReportResponseSchema.safeParse(validNoEvidence).success).toBe(true);

    // Valid degraded response (totalImpactedNodes > 0 && evidenceCatalog non-empty)
    const validDegraded = {
      deterministic: detWithImpact,
      analysis: {
        status: 'degraded' as const,
        model: 'gemini-2.5-flash',
        riskLevel: 'unknown' as const,
        degradationReason: 'CITATION_VALIDATION_FAILED' as const,
        explanation: 'Generated output failed server-side citation verification.',
        affectedComponents: [],
        migrationChecklist: [],
        limitations: SERVER_LIMITATIONS,
      },
      citations: [],
    };
    expect(riskReportResponseSchema.safeParse(validDegraded).success).toBe(true);

    // Correction A negative: removed provider-failure reasons rejected in degraded status
    for (const removedReason of [
      'PROVIDER_UNAVAILABLE',
      'PROVIDER_TIMEOUT',
      'PROVIDER_QUOTA_EXCEEDED',
    ]) {
      expect(
        riskReportResponseSchema.safeParse({
          ...validDegraded,
          analysis: { ...validDegraded.analysis, degradationReason: removedReason },
        }).success,
      ).toBe(false);
    }

    // Correction B negative 1: generated when totalImpactedNodes === 0 -> rejected
    const detZeroImpactWithTargetE0 = {
      ...detZeroImpact,
      evidenceCatalog: [detWithImpact.evidenceCatalog[0]],
      evidenceCoverage: {
        ...detZeroImpact.evidenceCoverage,
        includedTargetEvidence: 1 as const,
        excludedUnavailableSnippet: 0,
        serializedModelEvidenceUtf8Bytes: 256,
      },
    };
    expect(
      riskReportResponseSchema.safeParse({
        ...validGenerated,
        deterministic: detZeroImpactWithTargetE0,
      }).success,
    ).toBe(false);

    // Correction B negative 2: NO_IMPACTED_NODES when totalImpactedNodes > 0 -> rejected
    expect(
      riskReportResponseSchema.safeParse({
        ...validNoImpact,
        deterministic: detImpactNoEligible,
      }).success,
    ).toBe(false);

    // Correction B negative 3: generated with empty evidenceCatalog -> rejected
    expect(
      riskReportResponseSchema.safeParse({
        ...validGenerated,
        deterministic: detImpactNoEligible,
      }).success,
    ).toBe(false);

    // Correction B negative 4: degraded when totalImpactedNodes === 0 OR evidenceCatalog is empty -> rejected
    expect(
      riskReportResponseSchema.safeParse({
        ...validDegraded,
        deterministic: detZeroImpactWithTargetE0,
      }).success,
    ).toBe(false);
    expect(
      riskReportResponseSchema.safeParse({
        ...validDegraded,
        deterministic: detImpactNoEligible,
      }).success,
    ).toBe(false);

    // Correction B negative 5: NO_ELIGIBLE_EVIDENCE when totalImpactedNodes === 0 (precedence violation) or catalog non-empty -> rejected
    expect(
      riskReportResponseSchema.safeParse({
        ...validNoEvidence,
        deterministic: detZeroImpact,
      }).success,
    ).toBe(false);
    expect(
      riskReportResponseSchema.safeParse({
        ...validNoEvidence,
        deterministic: detWithImpact,
      }).success,
    ).toBe(false);

    // Contradictory riskLevel / model / citations on non-generated variants rejected
    expect(
      riskReportResponseSchema.safeParse({
        ...validNoImpact,
        analysis: { ...validNoImpact.analysis, riskLevel: 'low' },
      }).success,
    ).toBe(false);
    expect(
      riskReportResponseSchema.safeParse({
        ...validDegraded,
        analysis: { ...validDegraded.analysis, riskLevel: 'high' },
      }).success,
    ).toBe(false);
    expect(
      riskReportResponseSchema.safeParse({
        ...validDegraded,
        citations: validGenerated.citations,
      }).success,
    ).toBe(false);
  });

  it('enforces role/kind cardinality, E0 exclusivity, unique node/edge IDs, and isolated UTF-8 byte budget (Correction E)', () => {
    const mkTargetItem = (evidenceId: string, nodeId = NODE_ID) => ({
      evidenceId,
      kind: 'node_snippet' as const,
      role: 'target' as const,
      nodeId,
      nodeType: 'function' as const,
      qualifiedName: 'src/vanilla.ts::fn:createStore',
      filePath: 'src/vanilla.ts',
      startLine: 1,
      endLine: 5,
      snippet: 'export function createStore() {}',
      truncated: false,
    });
    const mkImpactedItem = (idx: number, snippet = 'export function f() {}') => ({
      evidenceId: `E${String(idx)}`,
      kind: 'node_snippet' as const,
      role: 'impacted_node' as const,
      nodeId: makeUuid('aaaaaaaa', idx),
      nodeType: 'function' as const,
      qualifiedName: `src/f${String(idx)}.ts::fn:f`,
      filePath: `src/f${String(idx)}.ts`,
      startLine: 1,
      endLine: 5,
      snippet,
      truncated: false,
    });
    const mkCallSiteItem = (idx: number) => ({
      evidenceId: `C${String(idx)}`,
      kind: 'call_site' as const,
      edgeId: makeUuid('bbbbbbbb', idx),
      sourceNodeId: makeUuid('cccccccc', idx),
      targetNodeId: NODE_ID,
      sourceQualifiedName: `src/c${String(idx)}.ts::fn:c`,
      targetQualifiedName: 'src/vanilla.ts::fn:createStore',
      filePath: `src/c${String(idx)}.ts`,
      callSiteLine: 3,
      startLine: 3,
      endLine: 3,
      snippet: 'createStore()',
      truncated: false,
    });

    // Maximum valid full payload: 1 target (E0) + 10 impacted (E1..E10) + 20 call sites (C1..C20) = 31
    const maxValidItems = [
      mkTargetItem('E0'),
      ...Array.from({ length: 10 }, (_, i) => mkImpactedItem(i + 1)),
      ...Array.from({ length: 20 }, (_, i) => mkCallSiteItem(i + 1)),
    ];
    expect(riskReportModelEvidencePayloadSchema.safeParse({ items: maxValidItems }).success).toBe(
      true,
    );

    // E0 exclusivity: target using E1 rejected; impacted node using E0 rejected
    expect(
      riskReportModelEvidencePayloadSchema.safeParse({ items: [mkTargetItem('E1')] }).success,
    ).toBe(false);
    expect(
      riskReportModelEvidencePayloadSchema.safeParse({
        items: [{ ...mkImpactedItem(1), evidenceId: 'E0' }],
      }).success,
    ).toBe(false);

    // Role-specific boundaries tested independently of total cap (31):
    // 2 target entries -> rejected (both E0 triggers duplicate ID; E0+E1 triggers E0 exclusivity)
    expect(
      riskReportModelEvidencePayloadSchema.safeParse({
        items: [mkTargetItem('E0', NODE_ID), mkTargetItem('E0', CALLER_ID)],
      }).success,
    ).toBe(false);

    // 11 impacted-node entries (total 11 <= 31) -> rejected by impacted cap of 10
    expect(
      riskReportModelEvidencePayloadSchema.safeParse({
        items: Array.from({ length: 11 }, (_, i) => mkImpactedItem(i + 1)),
      }).success,
    ).toBe(false);

    // 21 call-site entries (total 21 <= 31) -> rejected by call-site cap of 20
    expect(
      riskReportModelEvidencePayloadSchema.safeParse({
        items: Array.from({ length: 21 }, (_, i) => mkCallSiteItem(i + 1)),
      }).success,
    ).toBe(false);

    // Duplicate finalized nodeId and duplicate finalized edgeId rejected
    expect(
      riskReportModelEvidencePayloadSchema.safeParse({
        items: [mkImpactedItem(1), { ...mkImpactedItem(2), nodeId: makeUuid('aaaaaaaa', 1) }],
      }).success,
    ).toBe(false);
    expect(
      riskReportModelEvidencePayloadSchema.safeParse({
        items: [mkCallSiteItem(1), { ...mkCallSiteItem(2), edgeId: makeUuid('bbbbbbbb', 1) }],
      }).success,
    ).toBe(false);

    // Isolated UTF-8 multibyte budget check: 10 distinct valid impacted nodes with 1,500 chars each:
    // ASCII (1,500 bytes each ~18 KiB) PASSES; CJK (4,500 bytes each ~48 KiB > 32,768) FAILS strictly due to UTF-8 budget
    const asciiItems = Array.from({ length: 10 }, (_, i) =>
      mkImpactedItem(i + 1, 'a'.repeat(RISK_REPORT_MAX_IMPACTED_NODE_SNIPPET_CHARS)),
    );
    expect(riskReportModelEvidencePayloadSchema.safeParse({ items: asciiItems }).success).toBe(
      true,
    );
    const cjkItems = Array.from({ length: 10 }, (_, i) =>
      mkImpactedItem(i + 1, '漢'.repeat(RISK_REPORT_MAX_IMPACTED_NODE_SNIPPET_CHARS)),
    );
    expect(riskReportModelEvidencePayloadSchema.safeParse({ items: cjkItems }).success).toBe(false);

    expect(RISK_REPORT_MAX_TARGET_SNIPPET_CHARS).toBe(4096);
    expect(RISK_REPORT_MAX_CALL_SITE_SNIPPET_CHARS).toBe(300);
  });

  it('validates internal candidate identity, recursive calls, coverage top-K invariants, and deterministic summary arithmetic (Corrections F, G & H)', () => {
    const det = makeDeterministicFacts({ emptyCatalog: false, totalImpactedNodes: 1 });

    // Correction F: call-site candidate has no redundant isMultilineSnippet and preserves recursive CALLS (sourceNodeId === targetNodeId)
    expect(
      riskReportInternalCandidateEvidenceSchema.safeParse({
        kind: 'call_site',
        edgeId: EDGE_ID,
        sourceNodeId: NODE_ID,
        targetNodeId: NODE_ID,
        sourceQualifiedName: 'src/vanilla.ts::fn:createStore',
        targetQualifiedName: 'src/vanilla.ts::fn:createStore',
        filePath: 'src/vanilla.ts',
        callSiteLine: 14,
        persistedCallSiteSnippet: 'createStore()',
        callSiteSnippetStartLine: 14,
        callSiteSnippetEndLine: 14,
        callSiteSnippetTruncated: true,
      }).success,
    ).toBe(true);
    expect(
      riskReportInternalCandidateEvidenceSchema.safeParse({
        kind: 'call_site',
        edgeId: EDGE_ID,
        sourceNodeId: CALLER_ID,
        targetNodeId: NODE_ID,
        sourceQualifiedName: 'src/react.ts::fn:useStore',
        targetQualifiedName: 'src/vanilla.ts::fn:createStore',
        filePath: 'src/react.ts',
        callSiteLine: 14,
        persistedCallSiteSnippet: 'createStore()',
        callSiteSnippetStartLine: 14,
        callSiteSnippetEndLine: 14,
        callSiteSnippetTruncated: true,
        isMultilineSnippet: true,
      }).success,
    ).toBe(false);

    const validBundle = {
      graphProvenanceVersion: SNIPPET_PROVENANCE_VERSION,
      repository: det.repository,
      target: det.target,
      blastRadius: det.blastRadius,
      targetCandidate: {
        kind: 'node_snippet' as const,
        role: 'target' as const,
        nodeId: NODE_ID,
        nodeType: 'function' as const,
        qualifiedName: 'src/vanilla.ts::fn:createStore',
        filePath: 'src/vanilla.ts',
        isExported: true,
        hop: 0,
        isHub: false,
        inDegreeDistinct: 1,
        persistedStartLine: 10,
        persistedEndLine: 30,
        persistedSnippet: 'export function createStore() {}',
        snippetStartLine: 10,
        snippetEndLine: 10,
        snippetTruncated: true,
      },
      impactedNodeCandidates: [
        {
          kind: 'node_snippet' as const,
          role: 'impacted_node' as const,
          nodeId: CALLER_ID,
          nodeType: 'function' as const,
          qualifiedName: 'src/react.ts::fn:useStore',
          filePath: 'src/react.ts',
          isExported: true,
          hop: 1,
          isHub: false,
          inDegreeDistinct: 0,
          persistedStartLine: 1,
          persistedEndLine: 20,
          persistedSnippet: 'export function useStore() {}',
          snippetStartLine: 1,
          snippetEndLine: 1,
          snippetTruncated: true,
        },
      ],
      callSiteCandidates: [
        {
          kind: 'call_site' as const,
          edgeId: EDGE_ID,
          sourceNodeId: CALLER_ID,
          targetNodeId: NODE_ID,
          sourceQualifiedName: 'src/react.ts::fn:useStore',
          targetQualifiedName: 'src/vanilla.ts::fn:createStore',
          filePath: 'src/react.ts',
          callSiteLine: 14,
          persistedCallSiteSnippet: 'createStore()',
          callSiteSnippetStartLine: 14,
          callSiteSnippetEndLine: 14,
          callSiteSnippetTruncated: true,
        },
      ],
      omittedImpactedNodesBySelectionCap: 0,
      additionalCallSitesBeyondCap: false,
    };
    expect(riskReportInternalEvidenceBundleSchema.safeParse(validBundle).success).toBe(true);

    // Correction F negatives: mismatched targetCandidate, target ID in impactedNodeCandidates, duplicate impacted nodeId, duplicate call-site edgeId
    expect(
      riskReportInternalEvidenceBundleSchema.safeParse({
        ...validBundle,
        targetCandidate: { ...validBundle.targetCandidate, filePath: 'src/wrong.ts' },
      }).success,
    ).toBe(false);
    expect(
      riskReportInternalEvidenceBundleSchema.safeParse({
        ...validBundle,
        impactedNodeCandidates: [{ ...validBundle.impactedNodeCandidates[0], nodeId: NODE_ID }],
      }).success,
    ).toBe(false);
    expect(
      riskReportInternalEvidenceBundleSchema.safeParse({
        ...validBundle,
        callSiteCandidates: [validBundle.callSiteCandidates[0], validBundle.callSiteCandidates[0]],
      }).success,
    ).toBe(false);

    // Public target catalog entry identity mismatch rejected
    expect(
      riskReportDeterministicFactsSchema.safeParse({
        ...det,
        evidenceCatalog: [
          { ...det.evidenceCatalog[0], filePath: 'src/other.ts' },
          det.evidenceCatalog[1],
        ],
      }).success,
    ).toBe(false);

    // Correction G negatives: available=1 with selected=0, omitted=1 -> REJECTED!
    expect(
      riskReportInternalEvidenceBundleSchema.safeParse({
        ...validBundle,
        impactedNodeCandidates: [],
        omittedImpactedNodesBySelectionCap: 1,
      }).success,
    ).toBe(false);
    expect(
      riskReportEvidenceCoverageSchema.safeParse({
        ...det.evidenceCoverage,
        availableImpactedNodes: 1,
        selectedImpactedNodeCandidates: 0,
        omittedImpactedNodesBySelectionCap: 1,
        excludedMissingOrAmbiguousProvenance: 0,
      }).success,
    ).toBe(false);

    // Correction G negative: additionalCallSitesBeyondCap=true with fewer than 20 call sites -> REJECTED!
    expect(
      riskReportEvidenceCoverageSchema.safeParse({
        ...det.evidenceCoverage,
        selectedCallSiteCandidates: RISK_REPORT_MAX_CALL_SITE_CANDIDATES - 1,
        additionalCallSitesBeyondCap: true,
        excludedUnavailableSnippet: RISK_REPORT_MAX_CALL_SITE_CANDIDATES - 2,
      }).success,
    ).toBe(false);

    // Correction G negative: includedTargetEvidence > targetCandidateConsidered -> REJECTED!
    expect(
      riskReportEvidenceCoverageSchema.safeParse({
        ...det.evidenceCoverage,
        targetCandidateConsidered: 0,
        includedTargetEvidence: 1,
        excludedMissingOrAmbiguousProvenance: 0,
      }).success,
    ).toBe(false);

    // Correction H negatives: summary arithmetic & hop buckets beyond maxDepth
    expect(
      riskReportBlastRadiusFactSchema.safeParse({
        ...det.blastRadius,
        summary: { ...det.blastRadius.summary, totalImpactedNodes: 99 },
      }).success,
    ).toBe(false);
    expect(
      riskReportBlastRadiusFactSchema.safeParse({
        ...det.blastRadius,
        summary: { ...det.blastRadius.summary, impactedNodeHubCount: 2 },
      }).success,
    ).toBe(false);
    const depth1Det = makeDeterministicFacts({
      emptyCatalog: false,
      totalImpactedNodes: 1,
      maxDepth: 1,
    });
    expect(
      riskReportBlastRadiusFactSchema.safeParse({
        ...depth1Det.blastRadius,
        summary: {
          ...depth1Det.blastRadius.summary,
          totalImpactedNodes: 2,
          transitiveNodeCount: 1,
          byHop: {
            '1': { nodes: 1, files: 1, folders: 1 },
            '2': { nodes: 1, files: 0, folders: 0 },
            '3': { nodes: 0, files: 0, folders: 0 },
          },
        },
      }).success,
    ).toBe(false);
  });

  it('independently enforces public evidence catalog role/kind cardinalities, IDs, uniqueness, and target identity (D1)', () => {
    const mkTargetCatalog = (evidenceId = 'E0', overrides: Record<string, unknown> = {}) => ({
      evidenceId,
      kind: 'node_snippet' as const,
      role: 'target' as const,
      nodeId: NODE_ID,
      nodeType: 'function' as const,
      qualifiedName: 'src/vanilla.ts::fn:createStore',
      filePath: 'src/vanilla.ts',
      startLine: 10,
      endLine: 30,
      ...overrides,
    });
    const mkImpactedCatalog = (idx: number, overrides: Record<string, unknown> = {}) => ({
      evidenceId: `E${String(idx)}`,
      kind: 'node_snippet' as const,
      role: 'impacted_node' as const,
      nodeId: makeUuid('10000000', idx),
      nodeType: 'function' as const,
      qualifiedName: `src/imp${String(idx)}.ts::fn:useStore`,
      filePath: `src/imp${String(idx)}.ts`,
      startLine: 1,
      endLine: 15,
      ...overrides,
    });
    const mkCallSiteCatalog = (idx: number, overrides: Record<string, unknown> = {}) => ({
      evidenceId: `C${String(idx)}`,
      kind: 'call_site' as const,
      edgeId: makeUuid('20000000', idx),
      sourceNodeId: makeUuid('30000000', idx),
      targetNodeId: NODE_ID,
      filePath: `src/call${String(idx)}.ts`,
      callSiteLine: 12,
      startLine: 12,
      endLine: 12,
      ...overrides,
    });

    const makeFactsWithCatalog = (params: {
      readonly availableImpactedNodes: number;
      readonly targetCandidateConsidered?: 0 | 1;
      readonly selectedCallSiteCandidates: number;
      readonly additionalCallSitesBeyondCap?: boolean;
      readonly catalog: readonly unknown[];
      readonly includedTargetEvidence: 0 | 1;
      readonly includedImpactedNodeEvidence: number;
      readonly includedCallSiteEvidence: number;
    }) => {
      const base = makeDeterministicFacts({
        emptyCatalog: true,
        totalImpactedNodes: params.availableImpactedNodes,
      });
      const targetConsidered = params.targetCandidateConsidered ?? 1;
      const selectedImpacted = Math.min(
        params.availableImpactedNodes,
        RISK_REPORT_MAX_IMPACTED_NODE_CANDIDATES,
      );
      const totalSelected = targetConsidered + selectedImpacted + params.selectedCallSiteCandidates;
      const totalIncluded =
        params.includedTargetEvidence +
        params.includedImpactedNodeEvidence +
        params.includedCallSiteEvidence;
      return {
        ...base,
        evidenceCatalog: [...params.catalog],
        evidenceCoverage: {
          availableImpactedNodes: params.availableImpactedNodes,
          targetCandidateConsidered: targetConsidered,
          selectedImpactedNodeCandidates: selectedImpacted,
          omittedImpactedNodesBySelectionCap: params.availableImpactedNodes - selectedImpacted,
          selectedCallSiteCandidates: params.selectedCallSiteCandidates,
          additionalCallSitesBeyondCap: params.additionalCallSitesBeyondCap ?? false,
          includedTargetEvidence: params.includedTargetEvidence,
          includedImpactedNodeEvidence: params.includedImpactedNodeEvidence,
          includedCallSiteEvidence: params.includedCallSiteEvidence,
          excludedUnavailableSnippet: totalSelected - totalIncluded,
          excludedDuplicate: 0,
          excludedMissingOrAmbiguousProvenance: 0,
          excludedSafetyFilter: 0,
          excludedByteBudget: 0,
          serializedModelEvidenceUtf8Bytes: totalIncluded > 0 ? 512 : 0,
          maxModelEvidenceUtf8Bytes: RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES,
        },
      };
    };

    // Positive controls: target-only E0, 10 impacted without target, 20 call sites without target, 31 combined, empty
    expect(
      riskReportDeterministicFactsSchema.safeParse(
        makeFactsWithCatalog({
          availableImpactedNodes: 1,
          selectedCallSiteCandidates: 0,
          catalog: [mkTargetCatalog('E0')],
          includedTargetEvidence: 1,
          includedImpactedNodeEvidence: 0,
          includedCallSiteEvidence: 0,
        }),
      ).success,
    ).toBe(true);

    const tenImpacted = Array.from({ length: 10 }, (_, i) => mkImpactedCatalog(i + 1));
    expect(
      riskReportDeterministicFactsSchema.safeParse(
        makeFactsWithCatalog({
          availableImpactedNodes: 10,
          selectedCallSiteCandidates: 0,
          catalog: tenImpacted,
          includedTargetEvidence: 0,
          includedImpactedNodeEvidence: 10,
          includedCallSiteEvidence: 0,
        }),
      ).success,
    ).toBe(true);

    const twentyCallSites = Array.from({ length: 20 }, (_, i) => mkCallSiteCatalog(i + 1));
    expect(
      riskReportDeterministicFactsSchema.safeParse(
        makeFactsWithCatalog({
          availableImpactedNodes: 1,
          selectedCallSiteCandidates: 20,
          additionalCallSitesBeyondCap: true,
          catalog: twentyCallSites,
          includedTargetEvidence: 0,
          includedImpactedNodeEvidence: 0,
          includedCallSiteEvidence: 20,
        }),
      ).success,
    ).toBe(true);

    expect(
      riskReportDeterministicFactsSchema.safeParse(
        makeFactsWithCatalog({
          availableImpactedNodes: 10,
          selectedCallSiteCandidates: 20,
          catalog: [mkTargetCatalog('E0'), ...tenImpacted, ...twentyCallSites],
          includedTargetEvidence: 1,
          includedImpactedNodeEvidence: 10,
          includedCallSiteEvidence: 20,
        }),
      ).success,
    ).toBe(true);

    expect(
      riskReportDeterministicFactsSchema.safeParse(
        makeFactsWithCatalog({
          availableImpactedNodes: 0,
          selectedCallSiteCandidates: 0,
          catalog: [],
          includedTargetEvidence: 0,
          includedImpactedNodeEvidence: 0,
          includedCallSiteEvidence: 0,
        }),
      ).success,
    ).toBe(true);

    // Entry-level ID/role negatives
    expectFailureWithIssue(
      riskReportEvidenceCatalogEntrySchema.safeParse(mkTargetCatalog('E1')),
      ['evidenceId'],
      /must use evidenceId "E0"/,
    );
    expectFailureWithIssue(
      riskReportEvidenceCatalogEntrySchema.safeParse(mkImpactedCatalog(1, { evidenceId: 'E0' })),
      ['evidenceId'],
      /must not use "E0"/,
    );
    expectFailureWithIssue(
      riskReportEvidenceCatalogEntrySchema.safeParse(mkCallSiteCatalog(1, { evidenceId: 'E1' })),
      ['evidenceId'],
      /Expected call-site evidence ID/,
    );
    expectFailureWithIssue(
      riskReportEvidenceCatalogEntrySchema.safeParse(mkImpactedCatalog(1, { evidenceId: 'C1' })),
      ['evidenceId'],
      /Expected node evidence ID/,
    );

    // Role cardinality negatives (with otherwise valid evidenceCoverage so catalog superRefine executes)
    const twoTargets = makeFactsWithCatalog({
      availableImpactedNodes: 1,
      selectedCallSiteCandidates: 0,
      catalog: [mkTargetCatalog('E0'), mkTargetCatalog('E0')],
      includedTargetEvidence: 1,
      includedImpactedNodeEvidence: 0,
      includedCallSiteEvidence: 0,
    });
    expect(riskReportEvidenceCoverageSchema.safeParse(twoTargets.evidenceCoverage).success).toBe(
      true,
    );
    expectFailureWithIssue(
      riskReportDeterministicFactsSchema.safeParse(twoTargets),
      ['evidenceCatalog'],
      /at most 1 target node entry/,
    );

    const elevenImpacted = makeFactsWithCatalog({
      availableImpactedNodes: 10,
      selectedCallSiteCandidates: 0,
      catalog: Array.from({ length: 11 }, (_, i) => mkImpactedCatalog(i + 1)),
      includedTargetEvidence: 0,
      includedImpactedNodeEvidence: 10,
      includedCallSiteEvidence: 0,
    });
    expect(
      riskReportEvidenceCoverageSchema.safeParse(elevenImpacted.evidenceCoverage).success,
    ).toBe(true);
    expectFailureWithIssue(
      riskReportDeterministicFactsSchema.safeParse(elevenImpacted),
      ['evidenceCatalog'],
      /at most 10 impacted-node entries/,
    );

    const twentyOneCallSites = makeFactsWithCatalog({
      availableImpactedNodes: 1,
      selectedCallSiteCandidates: 20,
      catalog: Array.from({ length: 21 }, (_, i) => mkCallSiteCatalog(i + 1)),
      includedTargetEvidence: 0,
      includedImpactedNodeEvidence: 0,
      includedCallSiteEvidence: 20,
    });
    expect(
      riskReportEvidenceCoverageSchema.safeParse(twentyOneCallSites.evidenceCoverage).success,
    ).toBe(true);
    expectFailureWithIssue(
      riskReportDeterministicFactsSchema.safeParse(twentyOneCallSites),
      ['evidenceCatalog'],
      /at most 20 call-site entries/,
    );

    // Duplicate evidenceId, duplicate nodeId, duplicate edgeId, target ID as impacted node
    expectFailureWithIssue(
      riskReportDeterministicFactsSchema.safeParse(
        makeFactsWithCatalog({
          availableImpactedNodes: 2,
          selectedCallSiteCandidates: 0,
          catalog: [mkImpactedCatalog(1), mkImpactedCatalog(2, { evidenceId: 'E1' })],
          includedTargetEvidence: 0,
          includedImpactedNodeEvidence: 2,
          includedCallSiteEvidence: 0,
        }),
      ),
      ['evidenceCatalog', 1, 'evidenceId'],
      /Duplicate evidenceId/,
    );
    expectFailureWithIssue(
      riskReportDeterministicFactsSchema.safeParse(
        makeFactsWithCatalog({
          availableImpactedNodes: 2,
          selectedCallSiteCandidates: 0,
          catalog: [
            mkImpactedCatalog(1),
            mkImpactedCatalog(2, { nodeId: makeUuid('10000000', 1) }),
          ],
          includedTargetEvidence: 0,
          includedImpactedNodeEvidence: 2,
          includedCallSiteEvidence: 0,
        }),
      ),
      ['evidenceCatalog', 1, 'nodeId'],
      /Duplicate nodeId/,
    );
    expectFailureWithIssue(
      riskReportDeterministicFactsSchema.safeParse(
        makeFactsWithCatalog({
          availableImpactedNodes: 1,
          selectedCallSiteCandidates: 2,
          catalog: [
            mkCallSiteCatalog(1),
            mkCallSiteCatalog(2, { edgeId: makeUuid('20000000', 1) }),
          ],
          includedTargetEvidence: 0,
          includedImpactedNodeEvidence: 0,
          includedCallSiteEvidence: 2,
        }),
      ),
      ['evidenceCatalog', 1, 'edgeId'],
      /Duplicate edgeId/,
    );
    expectFailureWithIssue(
      riskReportDeterministicFactsSchema.safeParse(
        makeFactsWithCatalog({
          availableImpactedNodes: 1,
          selectedCallSiteCandidates: 0,
          catalog: [mkImpactedCatalog(1, { nodeId: NODE_ID })],
          includedTargetEvidence: 0,
          includedImpactedNodeEvidence: 1,
          includedCallSiteEvidence: 0,
        }),
      ),
      ['evidenceCatalog', 0, 'nodeId'],
      /Target node ID must not appear/,
    );

    // Target catalog identity mismatches (nodeId, nodeType, qualifiedName, filePath)
    for (const mismatch of [
      { nodeId: makeUuid('99999999', 1) },
      { nodeType: 'file' },
      { qualifiedName: 'src/vanilla.ts::fn:other' },
      { filePath: 'src/other.ts' },
    ]) {
      expectFailureWithIssue(
        riskReportDeterministicFactsSchema.safeParse(
          makeFactsWithCatalog({
            availableImpactedNodes: 1,
            selectedCallSiteCandidates: 0,
            catalog: [mkTargetCatalog('E0', mismatch)],
            includedTargetEvidence: 1,
            includedImpactedNodeEvidence: 0,
            includedCallSiteEvidence: 0,
          }),
        ),
        ['evidenceCatalog', 0],
        /Target catalog entry identity must match/,
      );
    }

    // Catalog role/kind counts disagreeing with otherwise valid coverage counters
    const countMismatch = makeFactsWithCatalog({
      availableImpactedNodes: 1,
      selectedCallSiteCandidates: 0,
      catalog: [mkTargetCatalog('E0')],
      includedTargetEvidence: 0,
      includedImpactedNodeEvidence: 1,
      includedCallSiteEvidence: 0,
    });
    expect(riskReportEvidenceCoverageSchema.safeParse(countMismatch.evidenceCoverage).success).toBe(
      true,
    );
    expectFailureWithIssue(
      riskReportDeterministicFactsSchema.safeParse(countMismatch),
      ['evidenceCatalog'],
      /role\/kind counts must match/,
    );
  });

  it('rejects duplicate impacted-node candidate IDs in an otherwise valid two-candidate internal bundle (D2)', () => {
    const detTwo = makeDeterministicFacts({ emptyCatalog: true, totalImpactedNodes: 2 });
    const nodeA = makeUuid('dddddddd', 1);
    const nodeB = makeUuid('dddddddd', 2);

    const validTwoBundle = {
      graphProvenanceVersion: SNIPPET_PROVENANCE_VERSION,
      repository: detTwo.repository,
      target: detTwo.target,
      blastRadius: detTwo.blastRadius,
      targetCandidate: {
        kind: 'node_snippet' as const,
        role: 'target' as const,
        nodeId: NODE_ID,
        nodeType: 'function' as const,
        qualifiedName: 'src/vanilla.ts::fn:createStore',
        filePath: 'src/vanilla.ts',
        isExported: true,
        hop: 0,
        isHub: false,
        inDegreeDistinct: 2,
        persistedStartLine: 10,
        persistedEndLine: 30,
        persistedSnippet: 'export function createStore() {}',
        snippetStartLine: 10,
        snippetEndLine: 10,
        snippetTruncated: true,
      },
      impactedNodeCandidates: [
        {
          kind: 'node_snippet' as const,
          role: 'impacted_node' as const,
          nodeId: nodeA,
          nodeType: 'function' as const,
          qualifiedName: 'src/a.ts::fn:callerA',
          filePath: 'src/a.ts',
          isExported: true,
          hop: 1,
          isHub: false,
          inDegreeDistinct: 0,
          persistedStartLine: 1,
          persistedEndLine: 10,
          persistedSnippet: 'export function callerA() {}',
          snippetStartLine: 1,
          snippetEndLine: 1,
          snippetTruncated: true,
        },
        {
          kind: 'node_snippet' as const,
          role: 'impacted_node' as const,
          nodeId: nodeB,
          nodeType: 'function' as const,
          qualifiedName: 'src/b.ts::fn:callerB',
          filePath: 'src/b.ts',
          isExported: true,
          hop: 1,
          isHub: false,
          inDegreeDistinct: 0,
          persistedStartLine: 1,
          persistedEndLine: 10,
          persistedSnippet: 'export function callerB() {}',
          snippetStartLine: 1,
          snippetEndLine: 1,
          snippetTruncated: true,
        },
      ],
      callSiteCandidates: [],
      omittedImpactedNodesBySelectionCap: 0,
      additionalCallSitesBeyondCap: false,
    };

    expect(riskReportInternalEvidenceBundleSchema.safeParse(validTwoBundle).success).toBe(true);

    const dupImpactedBundle = {
      ...validTwoBundle,
      impactedNodeCandidates: [
        validTwoBundle.impactedNodeCandidates[0],
        { ...validTwoBundle.impactedNodeCandidates[1], nodeId: nodeA },
      ],
    };
    expectFailureWithIssue(
      riskReportInternalEvidenceBundleSchema.safeParse(dupImpactedBundle),
      ['impactedNodeCandidates', 1, 'nodeId'],
      /Duplicate nodeId in impactedNodeCandidates/,
    );
  });

  it('enforces line-range, anchor, folder, role/hop, UUID, and strict unknown-field invariants across schemas (D3a)', () => {
    // Source range & finalized line ranges + call-site anchor bounds
    expect(riskReportSourceRangeSchema.safeParse({ startLine: 10, endLine: 10 }).success).toBe(
      true,
    );
    expectFailureWithIssue(
      riskReportSourceRangeSchema.safeParse({ startLine: 10, endLine: 5 }),
      ['endLine'],
      /greater than or equal/,
    );

    const validModelNode = {
      evidenceId: 'E0',
      kind: 'node_snippet' as const,
      role: 'target' as const,
      nodeId: NODE_ID,
      nodeType: 'function' as const,
      qualifiedName: 'src/vanilla.ts::fn:createStore',
      filePath: 'src/vanilla.ts',
      startLine: 10,
      endLine: 20,
      snippet: 'export function createStore() {}',
      truncated: false,
    };
    const validModelCall = {
      evidenceId: 'C1',
      kind: 'call_site' as const,
      edgeId: EDGE_ID,
      sourceNodeId: CALLER_ID,
      targetNodeId: NODE_ID,
      sourceQualifiedName: 'src/react.ts::fn:useStore',
      targetQualifiedName: 'src/vanilla.ts::fn:createStore',
      filePath: 'src/react.ts',
      callSiteLine: 14,
      startLine: 12,
      endLine: 16,
      snippet: 'createStore()',
      truncated: false,
    };
    expect(riskReportModelVisibleEvidenceItemSchema.safeParse(validModelNode).success).toBe(true);
    expect(riskReportModelVisibleEvidenceItemSchema.safeParse(validModelCall).success).toBe(true);

    expectFailureWithIssue(
      riskReportModelVisibleNodeEvidenceSchema.safeParse({ ...validModelNode, endLine: 9 }),
      ['endLine'],
      /endLine must be >= startLine/,
    );
    expectFailureWithIssue(
      riskReportModelVisibleEvidenceItemSchema.safeParse({ ...validModelCall, endLine: 11 }),
      ['endLine'],
      /endLine must be >= startLine/,
    );
    expectFailureWithIssue(
      riskReportModelVisibleEvidenceItemSchema.safeParse({ ...validModelCall, callSiteLine: 17 }),
      ['callSiteLine'],
      /must fall within/,
    );
    expectFailureWithIssue(
      riskReportModelVisibleNodeEvidenceSchema.safeParse({ ...validModelNode, nodeType: 'folder' }),
      ['nodeType'],
    );

    // Public catalog & citation line ranges, anchors, and folder rejection
    const det = makeDeterministicFacts();
    expectFailureWithIssue(
      riskReportEvidenceCatalogEntrySchema.safeParse({
        ...det.evidenceCatalog[0],
        startLine: 20,
        endLine: 10,
      }),
      ['endLine'],
    );
    expectFailureWithIssue(
      riskReportEvidenceCatalogEntrySchema.safeParse({
        ...det.evidenceCatalog[0],
        nodeType: 'folder',
      }),
      ['nodeType'],
    );
    expectFailureWithIssue(
      riskReportEvidenceCatalogEntrySchema.safeParse({
        ...det.evidenceCatalog[1],
        startLine: 10,
        endLine: 12,
        callSiteLine: 14,
      }),
      ['callSiteLine'],
    );

    const validGen = makeValidGeneratedResponse();
    expectFailureWithIssue(
      riskReportCitationSchema.safeParse({ ...validGen.citations[0], startLine: 20, endLine: 10 }),
      ['endLine'],
    );
    expectFailureWithIssue(
      riskReportCitationSchema.safeParse({
        ...validGen.citations[1],
        startLine: 10,
        endLine: 12,
        callSiteLine: 14,
      }),
      ['callSiteLine'],
    );

    // Internal candidate role/hop & folder metadata & reversed persisted lines
    const validFolderCandidate = {
      kind: 'node_snippet' as const,
      role: 'target' as const,
      nodeId: NODE_ID,
      nodeType: 'folder' as const,
      qualifiedName: 'folder:src',
      filePath: 'src',
      isExported: false,
      hop: 0,
      isHub: false,
      inDegreeDistinct: 0,
      persistedStartLine: null,
      persistedEndLine: null,
      persistedSnippet: null,
      snippetStartLine: null,
      snippetEndLine: null,
      snippetTruncated: null,
    };
    expect(riskReportInternalNodeCandidateSchema.safeParse(validFolderCandidate).success).toBe(
      true,
    );
    expectFailureWithIssue(
      riskReportInternalNodeCandidateSchema.safeParse({ ...validFolderCandidate, hop: 1 }),
      ['hop'],
      /hop 0/,
    );
    expectFailureWithIssue(
      riskReportInternalNodeCandidateSchema.safeParse({
        ...validFolderCandidate,
        role: 'impacted_node',
        hop: 0,
      }),
      ['hop'],
      /hop >= 1/,
    );
    for (const badFolderField of [
      { persistedStartLine: 1 },
      { persistedEndLine: 5 },
      { persistedSnippet: '// invalid folder snippet' },
    ]) {
      expectFailureWithIssue(
        riskReportInternalNodeCandidateSchema.safeParse({
          ...validFolderCandidate,
          ...badFolderField,
        }),
        ['persistedSnippet'],
        /Folder candidate must have null/,
      );
    }
    expectFailureWithIssue(
      riskReportInternalNodeCandidateSchema.safeParse({
        ...validFolderCandidate,
        nodeType: 'function',
        persistedStartLine: 20,
        persistedEndLine: 10,
        persistedSnippet: 'fn()',
      }),
      ['persistedEndLine'],
      /persistedEndLine must be >= persistedStartLine/,
    );

    // Uppercase/malformed canonical output UUIDs & strict unknown fields
    expectFailureWithIssue(
      riskReportEvidenceCatalogEntrySchema.safeParse({
        ...det.evidenceCatalog[0],
        nodeId: NODE_UPPER,
      }),
      ['nodeId'],
    );
    expectFailureWithIssue(
      riskReportCitationSchema.safeParse({
        ...validGen.citations[1],
        edgeId: 'not-a-uuid',
      }),
      ['edgeId'],
    );
    expect(
      riskReportInternalNodeCandidateSchema.safeParse({ ...validFolderCandidate, extra: 1 })
        .success,
    ).toBe(false);
    expect(
      riskReportModelVisibleNodeEvidenceSchema.safeParse({ ...validModelNode, extra: 1 }).success,
    ).toBe(false);
    expect(
      riskReportModelEvidencePayloadSchema.safeParse({ items: [validModelNode], extra: 1 }).success,
    ).toBe(false);
    expect(riskReportDeterministicFactsSchema.safeParse({ ...det, extra: 1 }).success).toBe(false);
    expect(riskReportResponseSchema.safeParse({ ...validGen, extra: 1 }).success).toBe(false);
  });

  it('enforces text/array bounds, server-controlled limitations, model identifiers, and non-generated claim exclusions (D3b)', () => {
    const validLlm = makeValidLlmOutput();
    const validGen = makeValidGeneratedResponse();
    const detZero = makeDeterministicFacts({ emptyCatalog: true, totalImpactedNodes: 0 });
    const detNoElig = makeDeterministicFacts({ emptyCatalog: true, totalImpactedNodes: 1 });
    const detWithImpact = makeDeterministicFacts({ emptyCatalog: false, totalImpactedNodes: 1 });

    // Empty / whitespace-only cited text
    expect(
      riskReportLlmOutputSchema.safeParse({
        ...validLlm,
        summary: { text: '   \t\n  ', evidenceIds: ['E0'] },
      }).success,
    ).toBe(false);
    expect(
      riskReportLlmOutputSchema.safeParse({
        ...validLlm,
        riskExplanation: { text: '', evidenceIds: ['C1'] },
      }).success,
    ).toBe(false);
    expect(
      riskReportLlmOutputSchema.safeParse({
        ...validLlm,
        affectedComponents: [{ ...validLlm.affectedComponents[0], impactSummary: '   ' }],
      }).success,
    ).toBe(false);
    expect(
      riskReportLlmOutputSchema.safeParse({
        ...validLlm,
        migrationChecklist: [{ ...validLlm.migrationChecklist[0], step: '', rationale: '   ' }],
      }).success,
    ).toBe(false);

    // Oversized explanation, component, checklist, multibyte qualifiedName (> 2048 UTF-8 bytes), and evidenceIds (> 10)
    expect(
      riskReportLlmOutputSchema.safeParse({
        ...validLlm,
        riskExplanation: {
          text: 'x'.repeat(RISK_REPORT_MAX_EXPLANATION_CHARS + 1),
          evidenceIds: ['C1'],
        },
      }).success,
    ).toBe(false);
    expect(
      riskReportLlmOutputSchema.safeParse({
        ...validLlm,
        affectedComponents: [
          {
            ...validLlm.affectedComponents[0],
            impactSummary: 'x'.repeat(RISK_REPORT_MAX_COMPONENT_SUMMARY_CHARS + 1),
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      riskReportLlmOutputSchema.safeParse({
        ...validLlm,
        affectedComponents: [
          {
            ...validLlm.affectedComponents[0],
            qualifiedName: '漢'.repeat(
              Math.floor(RISK_REPORT_MAX_QUALIFIED_NAME_UTF8_BYTES / 3) + 1,
            ),
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      riskReportLlmOutputSchema.safeParse({
        ...validLlm,
        migrationChecklist: [
          {
            ...validLlm.migrationChecklist[0],
            step: 'x'.repeat(RISK_REPORT_MAX_CHECKLIST_STEP_CHARS + 1),
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      riskReportLlmOutputSchema.safeParse({
        ...validLlm,
        migrationChecklist: [
          {
            ...validLlm.migrationChecklist[0],
            rationale: 'x'.repeat(RISK_REPORT_MAX_CHECKLIST_RATIONALE_CHARS + 1),
          },
        ],
      }).success,
    ).toBe(false);

    const elevenDistinctIds = Array.from(
      { length: RISK_REPORT_MAX_EVIDENCE_REFS_PER_CLAIM + 1 },
      (_, i) => `E${String(i)}`,
    );
    expectFailureWithIssue(
      riskReportLlmOutputSchema.safeParse({
        ...validLlm,
        summary: { text: 'Valid summary.', evidenceIds: elevenDistinctIds },
      }),
      ['summary', 'evidenceIds'],
    );

    // Duplicate citation evidenceId on public response
    expectFailureWithIssue(
      riskReportResponseSchema.safeParse({
        ...validGen,
        citations: [validGen.citations[0], validGen.citations[0]],
      }),
      ['citations', 1, 'evidenceId'],
      /Duplicate evidenceId/,
    );

    // Missing, empty, whitespace, oversized, and over-count server-controlled limitations
    for (const badLimitations of [
      undefined,
      [],
      ['   '],
      ['x'.repeat(RISK_REPORT_MAX_LIMITATION_CHARS + 1)],
      Array.from({ length: RISK_REPORT_MAX_LIMITATIONS + 1 }, () => 'Valid limitation.'),
    ]) {
      expect(
        riskReportResponseSchema.safeParse({
          ...validGen,
          analysis: { ...validGen.analysis, limitations: badLimitations },
        }).success,
      ).toBe(false);
    }

    // Invalid generated & degraded model identifiers
    for (const badModel of [
      '',
      'models/gemini-2.5-flash',
      'https://example.com/m',
      'a'.repeat(101),
    ]) {
      expectFailureWithIssue(
        riskReportResponseSchema.safeParse({
          ...validGen,
          analysis: { ...validGen.analysis, model: badModel },
        }),
        ['analysis', 'model'],
      );
    }

    // Non-null model on both insufficient_evidence variants & prohibited generated claims on non-generated variants
    const validInsufficientZero = {
      deterministic: detZero,
      analysis: {
        status: 'insufficient_evidence' as const,
        model: null,
        riskLevel: 'unknown' as const,
        reasonCode: 'NO_IMPACTED_NODES' as const,
        explanation: 'No static dependents observed.',
        affectedComponents: [],
        migrationChecklist: [],
        limitations: SERVER_LIMITATIONS,
      },
      citations: [],
    };
    const validInsufficientNoElig = {
      ...validInsufficientZero,
      deterministic: detNoElig,
      analysis: {
        ...validInsufficientZero.analysis,
        reasonCode: 'NO_ELIGIBLE_EVIDENCE' as const,
      },
    };
    const validDegraded = {
      deterministic: detWithImpact,
      analysis: {
        status: 'degraded' as const,
        model: null,
        riskLevel: 'unknown' as const,
        degradationReason: 'OUTPUT_SCHEMA_INVALID' as const,
        explanation: 'Output schema validation failed after bounded retry.',
        affectedComponents: [],
        migrationChecklist: [],
        limitations: SERVER_LIMITATIONS,
      },
      citations: [],
    };
    expect(riskReportResponseSchema.safeParse(validInsufficientZero).success).toBe(true);
    expect(riskReportResponseSchema.safeParse(validInsufficientNoElig).success).toBe(true);
    expect(riskReportResponseSchema.safeParse(validDegraded).success).toBe(true);

    expectFailureWithIssue(
      riskReportResponseSchema.safeParse({
        ...validInsufficientZero,
        analysis: { ...validInsufficientZero.analysis, model: 'gemini-2.5-flash' },
      }),
      ['analysis', 'model'],
    );
    expectFailureWithIssue(
      riskReportResponseSchema.safeParse({
        ...validInsufficientNoElig,
        analysis: { ...validInsufficientNoElig.analysis, model: 'gemini-2.5-flash' },
      }),
      ['analysis', 'model'],
    );
    expectFailureWithIssue(
      riskReportResponseSchema.safeParse({
        ...validDegraded,
        analysis: { ...validDegraded.analysis, model: 'models/bad' },
      }),
      ['analysis', 'model'],
    );
    expect(
      riskReportResponseSchema.safeParse({
        ...validInsufficientZero,
        analysis: { ...validInsufficientZero.analysis, summary: validLlm.summary },
      }).success,
    ).toBe(false);
    expect(
      riskReportResponseSchema.safeParse({
        ...validDegraded,
        analysis: { ...validDegraded.analysis, riskExplanation: validLlm.riskExplanation },
      }).success,
    ).toBe(false);
    expect(
      riskReportResponseSchema.safeParse({
        ...validDegraded,
        analysis: { ...validDegraded.analysis, migrationChecklist: validLlm.migrationChecklist },
      }).success,
    ).toBe(false);
  });

  it('enforces the exact 32,768 vs 32,769 serialized UTF-8 byte boundary on model-visible evidence payload (D4)', () => {
    const fixedItems = [
      {
        evidenceId: 'E0',
        kind: 'node_snippet' as const,
        role: 'target' as const,
        nodeId: NODE_ID,
        nodeType: 'function' as const,
        qualifiedName: 'src/vanilla.ts::fn:createStore',
        filePath: 'src/vanilla.ts',
        startLine: 1,
        endLine: 40,
        snippet: '漢'.repeat(4_000), // 4,000 chars (<= 4,096) = 12,000 UTF-8 bytes
        truncated: false,
      },
      ...Array.from({ length: 4 }, (_, i) => ({
        evidenceId: `E${String(i + 1)}`,
        kind: 'node_snippet' as const,
        role: 'impacted_node' as const,
        nodeId: makeUuid('55555555', i + 1),
        nodeType: 'function' as const,
        qualifiedName: `src/m${String(i + 1)}.ts::fn:handler`,
        filePath: `src/m${String(i + 1)}.ts`,
        startLine: 1,
        endLine: 20,
        snippet: '漢'.repeat(1_400), // 1,400 chars (<= 1,500) = 4,200 UTF-8 bytes each
        truncated: false,
      })),
      {
        evidenceId: 'E5',
        kind: 'node_snippet' as const,
        role: 'impacted_node' as const,
        nodeId: makeUuid('55555555', 5),
        nodeType: 'function' as const,
        qualifiedName: 'src/m5.ts::fn:handler',
        filePath: 'src/m5.ts',
        startLine: 1,
        endLine: 20,
        snippet: '漢'.repeat(600), // 600 chars = 1,800 UTF-8 bytes
        truncated: false,
      },
    ];

    const mkPaddedItem = (asciiLen: number) => ({
      evidenceId: 'E6',
      kind: 'node_snippet' as const,
      role: 'impacted_node' as const,
      nodeId: makeUuid('55555555', 6),
      nodeType: 'function' as const,
      qualifiedName: 'src/m6.ts::fn:pad',
      filePath: 'src/m6.ts',
      startLine: 1,
      endLine: 10,
      snippet: 'a'.repeat(asciiLen),
      truncated: false,
    });

    const basePayload = { items: [...fixedItems, mkPaddedItem(1)] };
    const baseBytes = Buffer.byteLength(JSON.stringify(basePayload), 'utf8');
    const padDelta = RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES - baseBytes;
    expect(padDelta).toBeGreaterThan(0);
    expect(padDelta + 2).toBeLessThanOrEqual(RISK_REPORT_MAX_IMPACTED_NODE_SNIPPET_CHARS);

    const exactPayload = { items: [...fixedItems, mkPaddedItem(1 + padDelta)] };
    const overByOnePayload = { items: [...fixedItems, mkPaddedItem(2 + padDelta)] };

    expect(Buffer.byteLength(JSON.stringify(exactPayload), 'utf8')).toBe(
      RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES,
    );
    expect(Buffer.byteLength(JSON.stringify(overByOnePayload), 'utf8')).toBe(
      RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES + 1,
    );

    // Every individual item in overByOnePayload is strictly valid on its own
    for (const item of overByOnePayload.items) {
      expect(riskReportModelVisibleEvidenceItemSchema.safeParse(item).success).toBe(true);
    }

    expect(riskReportModelEvidencePayloadSchema.safeParse(exactPayload).success).toBe(true);
    expectFailureWithIssue(
      riskReportModelEvidencePayloadSchema.safeParse(overByOnePayload),
      ['items'],
      /exceeds 32768 UTF-8 bytes/,
    );
  });

  it('enforces coverage top-K/overflow/disposition bounds, multi-hop summary arithmetic, and isolated status invariants (D5)', () => {
    // 1. Coverage top-K (>10 available), overflow=true at 20, role caps, and disposition accounting
    const validOverCapCoverage = {
      availableImpactedNodes: 15,
      targetCandidateConsidered: 1 as const,
      selectedImpactedNodeCandidates: 10,
      omittedImpactedNodesBySelectionCap: 5,
      selectedCallSiteCandidates: 20,
      additionalCallSitesBeyondCap: true,
      includedTargetEvidence: 1 as const,
      includedImpactedNodeEvidence: 8,
      includedCallSiteEvidence: 15,
      excludedUnavailableSnippet: 2,
      excludedDuplicate: 1,
      excludedMissingOrAmbiguousProvenance: 2,
      excludedSafetyFilter: 1,
      excludedByteBudget: 1,
      serializedModelEvidenceUtf8Bytes: 20_000,
      maxModelEvidenceUtf8Bytes: RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES,
    };
    expect(riskReportEvidenceCoverageSchema.safeParse(validOverCapCoverage).success).toBe(true);

    expectFailureWithIssue(
      riskReportEvidenceCoverageSchema.safeParse({
        ...validOverCapCoverage,
        omittedImpactedNodesBySelectionCap: 4,
      }),
      ['omittedImpactedNodesBySelectionCap'],
    );
    expectFailureWithIssue(
      riskReportEvidenceCoverageSchema.safeParse({
        ...validOverCapCoverage,
        selectedImpactedNodeCandidates: 9,
        omittedImpactedNodesBySelectionCap: 6,
        excludedByteBudget: 0,
      }),
      ['selectedImpactedNodeCandidates'],
    );
    expectFailureWithIssue(
      riskReportEvidenceCoverageSchema.safeParse({
        ...validOverCapCoverage,
        selectedCallSiteCandidates: 19,
        additionalCallSitesBeyondCap: true,
        excludedByteBudget: 0,
      }),
      ['additionalCallSitesBeyondCap'],
    );
    expectFailureWithIssue(
      riskReportEvidenceCoverageSchema.safeParse({
        ...validOverCapCoverage,
        availableImpactedNodes: 5,
        selectedImpactedNodeCandidates: 5,
        omittedImpactedNodesBySelectionCap: 0,
        includedImpactedNodeEvidence: 6,
        excludedUnavailableSnippet: 0,
        excludedDuplicate: 0,
        excludedMissingOrAmbiguousProvenance: 0,
        excludedSafetyFilter: 0,
        excludedByteBudget: 4,
      }),
      ['includedImpactedNodeEvidence'],
    );
    expectFailureWithIssue(
      riskReportEvidenceCoverageSchema.safeParse({
        ...validOverCapCoverage,
        selectedCallSiteCandidates: 10,
        additionalCallSitesBeyondCap: false,
        includedCallSiteEvidence: 11,
        excludedUnavailableSnippet: 0,
        excludedDuplicate: 0,
        excludedMissingOrAmbiguousProvenance: 0,
        excludedSafetyFilter: 0,
        excludedByteBudget: 0,
      }),
      ['includedCallSiteEvidence'],
    );
    // Under-accounted & over-accounted disposition totals
    expectFailureWithIssue(
      riskReportEvidenceCoverageSchema.safeParse({
        ...validOverCapCoverage,
        excludedByteBudget: 0,
      }),
      ['includedTargetEvidence'],
      /Sum of included and excluded dispositions/,
    );
    expectFailureWithIssue(
      riskReportEvidenceCoverageSchema.safeParse({
        ...validOverCapCoverage,
        excludedByteBudget: 2,
      }),
      ['includedTargetEvidence'],
      /Sum of included and excluded dispositions/,
    );

    // 2. Summary arithmetic across files, folders, hubs, and maxDepth=2 hop-3 bound
    const multiHopBase = makeDeterministicFacts({
      emptyCatalog: false,
      totalImpactedNodes: 1,
    }).blastRadius;
    const validDepth3Blast = {
      ...multiHopBase,
      params: { maxDepth: 3, hubThreshold: 30 },
      summary: {
        totalImpactedNodes: 6,
        directNodeCount: 2,
        transitiveNodeCount: 4,
        totalImpactedFiles: 5,
        directFileCount: 2,
        transitiveFileCount: 3,
        totalImpactedFolders: 3,
        directFolderCount: 1,
        transitiveFolderCount: 2,
        impactedNodeHubCount: 2,
        impactedFileRollupHubCount: 1,
        byHop: {
          '1': { nodes: 2, files: 2, folders: 1 },
          '2': { nodes: 3, files: 2, folders: 1 },
          '3': { nodes: 1, files: 1, folders: 1 },
        },
      },
    };
    expect(riskReportBlastRadiusFactSchema.safeParse(validDepth3Blast).success).toBe(true);

    expectFailureWithIssue(
      riskReportBlastRadiusFactSchema.safeParse({
        ...validDepth3Blast,
        summary: { ...validDepth3Blast.summary, totalImpactedFiles: 9 },
      }),
      ['summary', 'totalImpactedFiles'],
    );
    expectFailureWithIssue(
      riskReportBlastRadiusFactSchema.safeParse({
        ...validDepth3Blast,
        summary: { ...validDepth3Blast.summary, totalImpactedFolders: 9 },
      }),
      ['summary', 'totalImpactedFolders'],
    );
    expectFailureWithIssue(
      riskReportBlastRadiusFactSchema.safeParse({
        ...validDepth3Blast,
        summary: { ...validDepth3Blast.summary, impactedFileRollupHubCount: 6 },
      }),
      ['summary', 'impactedFileRollupHubCount'],
    );
    expectFailureWithIssue(
      riskReportBlastRadiusFactSchema.safeParse({
        ...validDepth3Blast,
        params: { maxDepth: 2, hubThreshold: 30 },
      }),
      ['summary', 'byHop', '3'],
    );

    // 3. Status invariants: pre-verify deterministic facts independently before asserting status rules
    const detWithImpact = makeDeterministicFacts({ emptyCatalog: false, totalImpactedNodes: 1 });
    const detZeroEmpty = makeDeterministicFacts({ emptyCatalog: true, totalImpactedNodes: 0 });
    const detImpactEmpty = makeDeterministicFacts({ emptyCatalog: true, totalImpactedNodes: 1 });
    const detZeroTargetOnly = {
      ...detZeroEmpty,
      evidenceCatalog: [detWithImpact.evidenceCatalog[0]],
      evidenceCoverage: {
        ...detZeroEmpty.evidenceCoverage,
        includedTargetEvidence: 1 as const,
        excludedUnavailableSnippet: 0,
        serializedModelEvidenceUtf8Bytes: 256,
      },
    };
    for (const detFixture of [detWithImpact, detZeroEmpty, detImpactEmpty, detZeroTargetOnly]) {
      expect(riskReportDeterministicFactsSchema.safeParse(detFixture).success).toBe(true);
    }

    // Zero impact with valid target-only [E0] catalog produces valid NO_IMPACTED_NODES, but rejects generated & degraded
    const validZeroTargetOnlyNoImpact = {
      deterministic: detZeroTargetOnly,
      analysis: {
        status: 'insufficient_evidence' as const,
        model: null,
        riskLevel: 'unknown' as const,
        reasonCode: 'NO_IMPACTED_NODES' as const,
        explanation: 'No static dependents observed despite target snippet availability.',
        affectedComponents: [],
        migrationChecklist: [],
        limitations: SERVER_LIMITATIONS,
      },
      citations: [],
    };
    expect(riskReportResponseSchema.safeParse(validZeroTargetOnlyNoImpact).success).toBe(true);

    expectFailureWithIssue(
      riskReportResponseSchema.safeParse({
        ...makeValidGeneratedResponse(),
        deterministic: detZeroTargetOnly,
      }),
      ['analysis', 'status'],
      /totalImpactedNodes is 0/,
    );
    expectFailureWithIssue(
      riskReportResponseSchema.safeParse({
        ...validZeroTargetOnlyNoImpact,
        deterministic: detZeroEmpty,
        analysis: { ...validZeroTargetOnlyNoImpact.analysis, reasonCode: 'NO_ELIGIBLE_EVIDENCE' },
      }),
      ['analysis', 'reasonCode'],
      /takes precedence/,
    );
    expectFailureWithIssue(
      riskReportResponseSchema.safeParse({
        deterministic: detZeroTargetOnly,
        analysis: {
          status: 'degraded',
          model: 'gemini-2.5-flash',
          riskLevel: 'unknown',
          degradationReason: 'CITATION_VALIDATION_FAILED',
          explanation: 'Should have skipped inference.',
          affectedComponents: [],
          migrationChecklist: [],
          limitations: SERVER_LIMITATIONS,
        },
        citations: [],
      }),
      ['analysis', 'status'],
      /totalImpactedNodes is 0/,
    );
  });

  it('enforces internal provenance v1 and historical marker-NULL contract invariants (Batch 7.3A.2c)', () => {
    const detFive = makeDeterministicFacts({ emptyCatalog: true, totalImpactedNodes: 5 });
    const idFile = makeUuid('60000000', 1);
    const idEmptyFile = makeUuid('60000000', 2);
    const idTruncFile = makeUuid('60000000', 3);
    const idEmptyDecl = makeUuid('60000000', 4);
    const idFolder = makeUuid('60000000', 5);
    const edgeTrailing = makeUuid('70000000', 1);
    const edgeAsym = makeUuid('70000000', 2);
    const edgeEmpty = makeUuid('70000000', 3);
    const edgeSameText = makeUuid('70000000', 4);

    const completeFileCandidate = {
      kind: 'node_snippet' as const,
      role: 'impacted_node' as const,
      nodeId: idFile,
      nodeType: 'file' as const,
      qualifiedName: 'file:src/a.ts',
      filePath: 'src/a.ts',
      isExported: false,
      hop: 1,
      isHub: false,
      inDegreeDistinct: 0,
      persistedStartLine: 1,
      persistedEndLine: 3, // 2 content lines + trailing LF EOF slot
      persistedSnippet: 'const a = 1;\nconst b = 2;\n',
      snippetStartLine: 1,
      snippetEndLine: 2,
      snippetTruncated: false,
    };
    const emptyUntruncatedFile = {
      ...completeFileCandidate,
      nodeId: idEmptyFile,
      qualifiedName: 'file:src/empty.ts',
      filePath: 'src/empty.ts',
      persistedEndLine: 1,
      persistedSnippet: '',
      snippetStartLine: null,
      snippetEndLine: null,
      snippetTruncated: false,
    };
    const truncatedFileCandidate = {
      ...completeFileCandidate,
      nodeId: idTruncFile,
      qualifiedName: 'file:src/trunc.ts',
      filePath: 'src/trunc.ts',
      persistedEndLine: 5,
      persistedSnippet: 'const a = 1;\n',
      snippetStartLine: 1,
      snippetEndLine: 1,
      snippetTruncated: true,
    };
    const emptyTruncatedDecl = {
      kind: 'node_snippet' as const,
      role: 'impacted_node' as const,
      nodeId: idEmptyDecl,
      nodeType: 'function' as const,
      qualifiedName: 'src/a.ts::fn:emptyCap',
      filePath: 'src/a.ts',
      isExported: true,
      hop: 1,
      isHub: false,
      inDegreeDistinct: 0,
      persistedStartLine: 2,
      persistedEndLine: 4,
      persistedSnippet: '',
      snippetStartLine: null,
      snippetEndLine: null,
      snippetTruncated: true,
    };
    const folderCandidate = {
      kind: 'node_snippet' as const,
      role: 'impacted_node' as const,
      nodeId: idFolder,
      nodeType: 'folder' as const,
      qualifiedName: 'folder:src',
      filePath: 'src',
      isExported: false,
      hop: 1,
      isHub: false,
      inDegreeDistinct: 0,
      persistedStartLine: null,
      persistedEndLine: null,
      persistedSnippet: null,
      snippetStartLine: null,
      snippetEndLine: null,
      snippetTruncated: null,
    };

    const validV1Target = {
      kind: 'node_snippet' as const,
      role: 'target' as const,
      nodeId: NODE_ID,
      nodeType: 'function' as const,
      qualifiedName: 'src/vanilla.ts::fn:createStore',
      filePath: 'src/vanilla.ts',
      isExported: true,
      hop: 0,
      isHub: false,
      inDegreeDistinct: 1,
      persistedStartLine: 10,
      persistedEndLine: 12,
      persistedSnippet: 'export function createStore() {\n  return {};\n}',
      snippetStartLine: 10,
      snippetEndLine: 12,
      snippetTruncated: false,
    };

    const trailingSlotCall = {
      kind: 'call_site' as const,
      edgeId: edgeTrailing,
      sourceNodeId: idFile,
      targetNodeId: NODE_ID,
      sourceQualifiedName: 'file:src/a.ts',
      targetQualifiedName: 'src/vanilla.ts::fn:createStore',
      filePath: 'src/a.ts',
      callSiteLine: 2,
      persistedCallSiteSnippet: 'const a = 1;\ncreateStore();\n', // 3 line slots: L1, L2, trailing empty L3
      callSiteSnippetStartLine: 1,
      callSiteSnippetEndLine: 3,
      callSiteSnippetTruncated: false,
    };
    const asymmetricCall = {
      ...trailingSlotCall,
      edgeId: edgeAsym,
      callSiteLine: 10,
      persistedCallSiteSnippet: 'line8\nline9\ncall();\nline11', // 4 slots: L8..L11
      callSiteSnippetStartLine: 8,
      callSiteSnippetEndLine: 11,
      callSiteSnippetTruncated: true,
    };
    const emptyCall = {
      ...trailingSlotCall,
      edgeId: edgeEmpty,
      callSiteLine: 12,
      persistedCallSiteSnippet: '',
      callSiteSnippetStartLine: null,
      callSiteSnippetEndLine: null,
      callSiteSnippetTruncated: true,
    };
    // Distinct CALLS edge with identical filePath, line, range & snippet text (e.g. foo(bar()))
    const distinctIdenticalTextCall = {
      ...asymmetricCall,
      edgeId: edgeSameText,
      targetNodeId: idEmptyDecl,
      targetQualifiedName: 'src/a.ts::fn:emptyCap',
    };

    const validV1Bundle = {
      graphProvenanceVersion: SNIPPET_PROVENANCE_VERSION,
      repository: detFive.repository,
      target: detFive.target,
      blastRadius: detFive.blastRadius,
      targetCandidate: validV1Target,
      impactedNodeCandidates: [
        completeFileCandidate,
        emptyUntruncatedFile,
        truncatedFileCandidate,
        emptyTruncatedDecl,
        folderCandidate,
      ],
      callSiteCandidates: [trailingSlotCall, asymmetricCall, emptyCall, distinctIdenticalTextCall],
      omittedImpactedNodesBySelectionCap: 0,
      additionalCallSitesBeyondCap: false,
    };
    expect(riskReportInternalEvidenceBundleSchema.safeParse(validV1Bundle).success).toBe(true);

    // Valid genuine historical marker-NULL bundle (all provenance fields NULL; permissive null non-folder snippet)
    const detOne = makeDeterministicFacts({ emptyCatalog: true, totalImpactedNodes: 1 });
    const validHistoricalBundle = {
      graphProvenanceVersion: null,
      repository: detOne.repository,
      target: detOne.target,
      blastRadius: detOne.blastRadius,
      targetCandidate: {
        ...validV1Target,
        persistedSnippet: null,
        snippetStartLine: null,
        snippetEndLine: null,
        snippetTruncated: null,
      },
      impactedNodeCandidates: [
        {
          ...completeFileCandidate,
          snippetStartLine: null,
          snippetEndLine: null,
          snippetTruncated: null,
        },
      ],
      callSiteCandidates: [
        {
          ...trailingSlotCall,
          callSiteSnippetStartLine: null,
          callSiteSnippetEndLine: null,
          callSiteSnippetTruncated: null,
        },
      ],
      omittedImpactedNodesBySelectionCap: 0,
      additionalCallSitesBeyondCap: false,
    };
    expect(riskReportInternalEvidenceBundleSchema.safeParse(validHistoricalBundle).success).toBe(
      true,
    );

    // Missing & unsupported graphProvenanceVersion rejected
    const { graphProvenanceVersion: _omitMarker, ...bundleMissingMarker } = validV1Bundle;
    expect(riskReportInternalEvidenceBundleSchema.safeParse(bundleMissingMarker).success).toBe(
      false,
    );
    for (const badVersion of [0, -1, 2, '1', undefined]) {
      expect(
        riskReportInternalEvidenceBundleSchema.safeParse({
          ...validV1Bundle,
          graphProvenanceVersion: badVersion,
        }).success,
      ).toBe(false);
    }

    // Mixed marker/row metadata rejected in both directions
    expectFailureWithIssue(
      riskReportInternalEvidenceBundleSchema.safeParse({
        ...validV1Bundle,
        targetCandidate: {
          ...validV1Target,
          snippetStartLine: null,
          snippetEndLine: null,
          snippetTruncated: null,
        },
      }),
      ['targetCandidate', 'snippetTruncated'],
    );
    expectFailureWithIssue(
      riskReportInternalEvidenceBundleSchema.safeParse({
        ...validV1Bundle,
        callSiteCandidates: [
          {
            ...trailingSlotCall,
            callSiteSnippetStartLine: null,
            callSiteSnippetEndLine: null,
            callSiteSnippetTruncated: null,
          },
        ],
      }),
      ['callSiteCandidates', 0, 'callSiteSnippetTruncated'],
    );
    expectFailureWithIssue(
      riskReportInternalEvidenceBundleSchema.safeParse({
        ...validHistoricalBundle,
        impactedNodeCandidates: [completeFileCandidate],
      }),
      ['impactedNodeCandidates', 0, 'snippetTruncated'],
    );
    expectFailureWithIssue(
      riskReportInternalEvidenceBundleSchema.safeParse({
        ...validHistoricalBundle,
        callSiteCandidates: [trailingSlotCall],
      }),
      ['callSiteCandidates', 0, 'callSiteSnippetTruncated'],
    );

    // Versioned non-folder NULL snippet is corruption; folder with non-null provenance rejected
    expectFailureWithIssue(
      riskReportInternalEvidenceBundleSchema.safeParse({
        ...validV1Bundle,
        targetCandidate: {
          ...validV1Target,
          persistedSnippet: null,
          snippetStartLine: null,
          snippetEndLine: null,
          snippetTruncated: true,
        },
      }),
      ['targetCandidate', 'persistedSnippet'],
    );
    expectFailureWithIssue(
      riskReportInternalNodeCandidateSchema.safeParse({
        ...folderCandidate,
        snippetTruncated: false,
      }),
      ['snippetTruncated'],
    );

    // Per-node UTF-16 caps: file 8192 OK / 8193 fail; declaration 4096 OK / 4097 fail; CALLS 512 OK / 513 fail
    expect(
      riskReportInternalNodeCandidateSchema.safeParse({
        ...completeFileCandidate,
        persistedEndLine: 1,
        persistedSnippet: 'f'.repeat(DEFAULT_MAX_FILE_SNIPPET_CHARS),
        snippetStartLine: 1,
        snippetEndLine: 1,
        snippetTruncated: false,
      }).success,
    ).toBe(true);
    expect(
      riskReportInternalNodeCandidateSchema.safeParse({
        ...completeFileCandidate,
        persistedEndLine: 1,
        persistedSnippet: 'f'.repeat(DEFAULT_MAX_FILE_SNIPPET_CHARS + 1),
        snippetStartLine: 1,
        snippetEndLine: 1,
        snippetTruncated: false,
      }).success,
    ).toBe(false);
    expect(
      riskReportInternalNodeCandidateSchema.safeParse({
        ...validV1Target,
        persistedEndLine: 10,
        persistedSnippet: 'd'.repeat(DEFAULT_MAX_SYMBOL_SNIPPET_CHARS),
        snippetStartLine: 10,
        snippetEndLine: 10,
        snippetTruncated: false,
      }).success,
    ).toBe(true);
    expectFailureWithIssue(
      riskReportInternalNodeCandidateSchema.safeParse({
        ...validV1Target,
        persistedEndLine: 10,
        persistedSnippet: 'd'.repeat(DEFAULT_MAX_SYMBOL_SNIPPET_CHARS + 1),
        snippetStartLine: 10,
        snippetEndLine: 10,
        snippetTruncated: false,
      }),
      ['persistedSnippet'],
      /4096/,
    );
    expect(
      riskReportInternalCallSiteCandidateSchema.safeParse({
        ...asymmetricCall,
        persistedCallSiteSnippet: 'c'.repeat(DEFAULT_MAX_CALL_SITE_SNIPPET_CHARS),
        callSiteSnippetStartLine: 10,
        callSiteSnippetEndLine: 10,
        callSiteSnippetTruncated: true,
      }).success,
    ).toBe(true);
    expect(
      riskReportInternalCallSiteCandidateSchema.safeParse({
        ...asymmetricCall,
        persistedCallSiteSnippet: 'c'.repeat(DEFAULT_MAX_CALL_SITE_SNIPPET_CHARS + 1),
        callSiteSnippetStartLine: 10,
        callSiteSnippetEndLine: 10,
        callSiteSnippetTruncated: true,
      }).success,
    ).toBe(false);

    // Positive controls: empty declaration & CALLS snippets allow either explicit boolean truncation flag,
    // and valid whitespace-only snippets pass when given coherent non-null coordinates
    expect(
      riskReportInternalNodeCandidateSchema.safeParse({
        ...emptyTruncatedDecl,
        snippetTruncated: false,
      }).success,
    ).toBe(true);
    expect(
      riskReportInternalCallSiteCandidateSchema.safeParse({
        ...emptyCall,
        callSiteSnippetTruncated: false,
      }).success,
    ).toBe(true);
    expect(
      riskReportInternalNodeCandidateSchema.safeParse({
        ...validV1Target,
        persistedStartLine: 10,
        persistedEndLine: 10,
        persistedSnippet: '   ',
        snippetStartLine: 10,
        snippetEndLine: 10,
        snippetTruncated: false,
      }).success,
    ).toBe(true);
    expect(
      riskReportInternalCallSiteCandidateSchema.safeParse({
        ...asymmetricCall,
        persistedCallSiteSnippet: '   ',
        callSiteSnippetStartLine: 10,
        callSiteSnippetEndLine: 10,
        callSiteSnippetTruncated: true,
      }).success,
    ).toBe(true);

    // Genuinely omitted required provenance properties rejected
    const { snippetTruncated: _omitNodeTrunc, ...nodeMissingProvProp } = validV1Target;
    expect(riskReportInternalNodeCandidateSchema.safeParse(nodeMissingProvProp).success).toBe(
      false,
    );
    const { callSiteSnippetTruncated: _omitCallTrunc, ...callMissingProvProp } = asymmetricCall;
    expect(riskReportInternalCallSiteCandidateSchema.safeParse(callMissingProvProp).success).toBe(
      false,
    );

    // Duplicate internal edgeId rejected; distinct identical-text node candidates with unique identities remain valid
    expectFailureWithIssue(
      riskReportInternalEvidenceBundleSchema.safeParse({
        ...validV1Bundle,
        callSiteCandidates: [trailingSlotCall, { ...asymmetricCall, edgeId: edgeTrailing }],
      }),
      ['callSiteCandidates', 1, 'edgeId'],
      /Duplicate edgeId/,
    );
    const detTwo = makeDeterministicFacts({ emptyCatalog: true, totalImpactedNodes: 2 });
    const identicalTextDeclA = {
      ...validV1Target,
      role: 'impacted_node' as const,
      hop: 1,
      nodeId: makeUuid('61000000', 1),
      qualifiedName: 'src/a.ts::fn:dupTextA',
      filePath: 'src/a.ts',
    };
    const identicalTextDeclB = {
      ...identicalTextDeclA,
      nodeId: makeUuid('61000000', 2),
      qualifiedName: 'src/a.ts::fn:dupTextB',
    };
    expect(
      riskReportInternalEvidenceBundleSchema.safeParse({
        graphProvenanceVersion: SNIPPET_PROVENANCE_VERSION,
        repository: detTwo.repository,
        target: detTwo.target,
        blastRadius: detTwo.blastRadius,
        targetCandidate: validV1Target,
        impactedNodeCandidates: [identicalTextDeclA, identicalTextDeclB],
        callSiteCandidates: [],
        omittedImpactedNodesBySelectionCap: 0,
        additionalCallSitesBeyondCap: false,
      }).success,
    ).toBe(true);

    // Node provenance structural & semantic rejections
    for (const badNode of [
      { ...validV1Target, snippetEndLine: null }, // partial coordinate pair
      { ...validV1Target, snippetTruncated: null }, // coordinates without flag
      { ...validV1Target, persistedSnippet: '   ', snippetStartLine: null, snippetEndLine: null }, // whitespace != empty
      { ...emptyUntruncatedFile, persistedEndLine: 2 }, // empty untruncated file endLine != 1
      { ...emptyTruncatedDecl, snippetStartLine: 2, snippetEndLine: 2 }, // empty with coords
      { ...completeFileCandidate, persistedStartLine: 2, snippetStartLine: 2, snippetEndLine: 3 }, // file startLine != 1
      { ...completeFileCandidate, persistedEndLine: 2 }, // complete file trailing LF EOF-slot mismatch
      { ...truncatedFileCandidate, persistedEndLine: 1 }, // truncated file trailing LF at endLine
      { ...validV1Target, snippetStartLine: 11, snippetEndLine: 12 }, // snippetStartLine != persistedStartLine
      { ...validV1Target, snippetEndLine: 11, snippetTruncated: false }, // complete decl endLine mismatch
      { ...validV1Target, persistedSnippet: 'only-one-line' }, // represented line count mismatch
      { ...validV1Target, persistedSnippet: 'a\r\nb\r\nc' }, // CR corruption
      { ...validV1Target, persistedSnippet: 'a\u0000\nb\nc' }, // NUL corruption
      { ...validV1Target, persistedEndLine: 2_147_483_648 }, // PG int32 overflow
    ]) {
      expect(riskReportInternalNodeCandidateSchema.safeParse(badNode).success).toBe(false);
    }

    // CALLS provenance structural & semantic rejections + PG int32 near-max positive control
    for (const badCall of [
      { ...asymmetricCall, callSiteSnippetEndLine: null }, // partial pair
      { ...asymmetricCall, callSiteSnippetTruncated: null }, // missing flag
      { ...emptyCall, callSiteSnippetStartLine: 12, callSiteSnippetEndLine: 12 }, // empty with coords
      {
        ...asymmetricCall,
        persistedCallSiteSnippet: '   ',
        callSiteSnippetStartLine: null,
        callSiteSnippetEndLine: null,
      }, // whitespace != empty
      { ...asymmetricCall, callSiteLine: 12 }, // anchor outside [8, 11]
      {
        ...asymmetricCall,
        callSiteLine: 14,
        callSiteSnippetStartLine: 8,
        callSiteSnippetEndLine: 14,
        persistedCallSiteSnippet: '1\n2\n3\n4\n5\n6\n7',
      }, // 14 - 8 = 6 > 5
      {
        ...asymmetricCall,
        callSiteLine: 8,
        callSiteSnippetStartLine: 8,
        callSiteSnippetEndLine: 14,
        persistedCallSiteSnippet: '1\n2\n3\n4\n5\n6\n7',
      }, // 14 - 8 = 6 > 5
      { ...asymmetricCall, callSiteSnippetTruncated: false }, // untruncated window skipping L5..L7
      { ...trailingSlotCall, callSiteSnippetEndLine: 2 }, // ignores trailing empty LF slot
      { ...asymmetricCall, persistedCallSiteSnippet: 'a\r\nb\r\nc\r\nd' }, // CR corruption
      { ...asymmetricCall, persistedCallSiteSnippet: 'a\u0000\nb\nc\nd' }, // NUL corruption
      { ...asymmetricCall, callSiteLine: 2_147_483_648 }, // PG int32 overflow
    ]) {
      expect(riskReportInternalCallSiteCandidateSchema.safeParse(badCall).success).toBe(false);
    }

    // Near PG int32 max safe arithmetic control
    expect(
      riskReportInternalCallSiteCandidateSchema.safeParse({
        ...asymmetricCall,
        callSiteLine: 2_147_483_647,
        persistedCallSiteSnippet: 'l1\nl2\nl3\nl4\nl5\ncall()',
        callSiteSnippetStartLine: 2_147_483_642,
        callSiteSnippetEndLine: 2_147_483_647,
        callSiteSnippetTruncated: false,
      }).success,
    ).toBe(true);
  });

  it('enforces NO_DEPENDENT_EVIDENCE and complete four-case public status precedence (Batch 7.3A.2c)', () => {
    expect(RISK_REPORT_INSUFFICIENT_EVIDENCE_REASONS).toEqual([
      'NO_IMPACTED_NODES',
      'NO_ELIGIBLE_EVIDENCE',
      'NO_DEPENDENT_EVIDENCE',
    ]);

    const detWithBoth = makeDeterministicFacts({ emptyCatalog: false, totalImpactedNodes: 1 });
    const detZeroEmpty = makeDeterministicFacts({ emptyCatalog: true, totalImpactedNodes: 0 });
    const detImpactEmpty = makeDeterministicFacts({ emptyCatalog: true, totalImpactedNodes: 1 });

    // Case 3 fixture: positive impact (totalImpactedNodes = 1), target-only [E0] catalog
    const detTargetOnlyWithImpact = {
      ...detImpactEmpty,
      evidenceCatalog: [detWithBoth.evidenceCatalog[0]],
      evidenceCoverage: {
        ...detImpactEmpty.evidenceCoverage,
        includedTargetEvidence: 1 as const,
        excludedUnavailableSnippet: 1,
        serializedModelEvidenceUtf8Bytes: 256,
      },
    };
    expect(riskReportDeterministicFactsSchema.safeParse(detTargetOnlyWithImpact).success).toBe(
      true,
    );

    // Case 4 dependent-only fixture (no target E0): impacted-node [E1] only
    const impactedEntryE1 = {
      evidenceId: 'E1',
      kind: 'node_snippet' as const,
      role: 'impacted_node' as const,
      nodeId: CALLER_ID,
      nodeType: 'function' as const,
      qualifiedName: 'src/react.ts::fn:useStore',
      filePath: 'src/react.ts',
      startLine: 1,
      endLine: 15,
    };
    const detImpactedOnlyNoTarget = {
      ...detImpactEmpty,
      evidenceCatalog: [impactedEntryE1],
      evidenceCoverage: {
        ...detImpactEmpty.evidenceCoverage,
        includedTargetEvidence: 0 as const,
        includedImpactedNodeEvidence: 1,
        excludedUnavailableSnippet: 1,
        serializedModelEvidenceUtf8Bytes: 300,
      },
    };
    // Case 4 dependent-only fixture (no target E0): call-site [C1] only
    const detCallSiteOnlyNoTarget = {
      ...detImpactEmpty,
      evidenceCatalog: [detWithBoth.evidenceCatalog[1]],
      evidenceCoverage: {
        ...detImpactEmpty.evidenceCoverage,
        selectedCallSiteCandidates: 1,
        includedTargetEvidence: 0 as const,
        includedCallSiteEvidence: 1,
        excludedUnavailableSnippet: 2,
        serializedModelEvidenceUtf8Bytes: 300,
      },
    };

    // Valid Case 3: NO_DEPENDENT_EVIDENCE preserves valid target-only [E0] catalog
    const validNoDependent = {
      deterministic: detTargetOnlyWithImpact,
      analysis: {
        status: 'insufficient_evidence' as const,
        model: null,
        riskLevel: 'unknown' as const,
        reasonCode: 'NO_DEPENDENT_EVIDENCE' as const,
        explanation:
          'Static dependents exist, but only target evidence was eligible after verification.',
        affectedComponents: [],
        migrationChecklist: [],
        limitations: SERVER_LIMITATIONS,
      },
      citations: [],
    };
    expect(riskReportResponseSchema.safeParse(validNoDependent).success).toBe(true);
    expect(validNoDependent.deterministic.evidenceCatalog).toHaveLength(1);

    // Target-only [E0] with positive impact MUST reject generated, degraded, and NO_ELIGIBLE_EVIDENCE
    expectFailureWithIssue(
      riskReportResponseSchema.safeParse({
        ...makeValidGeneratedResponse(),
        deterministic: detTargetOnlyWithImpact,
      }),
      ['deterministic', 'evidenceCatalog'],
      /at least one dependent evidence item/,
    );
    expectFailureWithIssue(
      riskReportResponseSchema.safeParse({
        deterministic: detTargetOnlyWithImpact,
        analysis: {
          status: 'degraded',
          model: 'gemini-2.5-flash',
          riskLevel: 'unknown',
          degradationReason: 'CITATION_VALIDATION_FAILED',
          explanation: 'Should not degrade when no dependent evidence exists.',
          affectedComponents: [],
          migrationChecklist: [],
          limitations: SERVER_LIMITATIONS,
        },
        citations: [],
      }),
      ['analysis', 'status'],
      /at least one dependent evidence item/,
    );
    expectFailureWithIssue(
      riskReportResponseSchema.safeParse({
        ...validNoDependent,
        analysis: { ...validNoDependent.analysis, reasonCode: 'NO_ELIGIBLE_EVIDENCE' },
      }),
      ['analysis', 'reasonCode'],
      /empty finalized evidenceCatalog/,
    );

    // NO_DEPENDENT_EVIDENCE rejected when impact is 0, catalog is empty, or dependent evidence is present
    expectFailureWithIssue(
      riskReportResponseSchema.safeParse({
        ...validNoDependent,
        deterministic: detZeroEmpty,
      }),
      ['analysis', 'reasonCode'],
      /NO_IMPACTED_NODES takes precedence/,
    );
    expectFailureWithIssue(
      riskReportResponseSchema.safeParse({
        ...validNoDependent,
        deterministic: detImpactEmpty,
      }),
      ['analysis', 'reasonCode'],
      /NO_ELIGIBLE_EVIDENCE takes precedence/,
    );
    expectFailureWithIssue(
      riskReportResponseSchema.safeParse({
        ...validNoDependent,
        deterministic: detWithBoth,
      }),
      ['analysis', 'reasonCode'],
      /target evidence only/,
    );
    expectFailureWithIssue(
      riskReportResponseSchema.safeParse({
        ...validNoDependent,
        deterministic: detImpactedOnlyNoTarget,
      }),
      ['analysis', 'reasonCode'],
      /target evidence only/,
    );

    // Case 4 without target E0: generated & degraded succeed when dependent evidence ([E1] or [C1]) is present
    const genFromImpactedOnly = {
      deterministic: detImpactedOnlyNoTarget,
      analysis: {
        status: 'generated' as const,
        model: 'gemini-2.5-flash',
        riskLevel: 'medium' as const,
        summary: { text: 'Impacted caller relies on target.', evidenceIds: ['E1'] },
        riskExplanation: { text: 'Direct caller snippet confirms usage.', evidenceIds: ['E1'] },
        affectedComponents: [],
        migrationChecklist: [],
        limitations: SERVER_LIMITATIONS,
      },
      citations: [
        {
          evidenceId: 'E1',
          kind: 'node_snippet' as const,
          nodeId: CALLER_ID,
          filePath: 'src/react.ts',
          startLine: 1,
          endLine: 15,
        },
      ],
    };
    expect(riskReportResponseSchema.safeParse(genFromImpactedOnly).success).toBe(true);
    expect(
      riskReportResponseSchema.safeParse({
        deterministic: detCallSiteOnlyNoTarget,
        analysis: {
          status: 'degraded' as const,
          model: 'gemini-2.5-flash',
          riskLevel: 'unknown' as const,
          degradationReason: 'OUTPUT_SCHEMA_INVALID' as const,
          explanation: 'Recovered after schema failure.',
          affectedComponents: [],
          migrationChecklist: [],
          limitations: SERVER_LIMITATIONS,
        },
        citations: [],
      }).success,
    ).toBe(true);
  });
});
