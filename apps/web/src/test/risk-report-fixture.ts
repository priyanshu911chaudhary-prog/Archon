import {
  RISK_REPORT_MAX_IMPACTED_NODE_CANDIDATES,
  RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES,
} from '@archon/shared/browser';

// Test-only public report fixtures, based on the accepted transport test contract.
export const REPO_ID = '11111111-1111-4111-8111-1111111111aa';
export const NODE_ID = '22222222-2222-4222-8222-2222222222bb';
const CALLER_ID = '33333333-3333-4333-8333-3333333333cc';
const EDGE_ID = '44444444-4444-4444-8444-4444444444dd';
export const COMMIT_SHA = '9fed2eb2f3af672da9f7bf694b996df3831fc207';
export const SERVER_LIMITATIONS = [
  'Static call-graph evidence does not establish runtime execution paths.',
];

export function makeDeterministicFacts(overrides?: {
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

export function makeValidGeneratedResponse(overrides?: {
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
