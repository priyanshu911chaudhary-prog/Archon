import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { analyzeRepository } from '@archon/core';
import {
  SNIPPET_PROVENANCE_VERSION,
  type ExtractedEdge,
  type ExtractedNode,
  type RiskReportInternalCallSiteCandidate,
  type RiskReportInternalEvidenceBundle,
  type RiskReportInternalNodeCandidate,
} from '@archon/shared';
import { describe, expect, it } from 'vitest';
import {
  EvidenceProvenanceIntegrityError,
  prepareEvidenceProvenance,
  type ProvenancePreparedEvidence,
} from './evidence-provenance.js';

const REPO_ID = '11111111-1111-4111-8111-111111111111';
const TARGET_ID = '22222222-2222-4222-8222-222222222222';
const COMMIT_SHA = '9fed2eb2f3af672da9f7bf694b996df3831fc207';

function mkUuid(prefix: string, index: number): string {
  return `${prefix}-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) {
    return value;
  }
  Object.freeze(value);
  const children: readonly unknown[] = Object.values(value);
  for (const child of children) {
    deepFreeze(child);
  }
  return value;
}

function prepareRawBundle(raw: unknown): ProvenancePreparedEvidence {
  return prepareEvidenceProvenance(raw as RiskReportInternalEvidenceBundle);
}

function mkTargetNode(
  overrides: Partial<RiskReportInternalNodeCandidate> = {},
): RiskReportInternalNodeCandidate {
  return {
    kind: 'node_snippet',
    role: 'target',
    nodeId: TARGET_ID,
    nodeType: 'function',
    qualifiedName: 'src/core.ts::fn:targetFn',
    filePath: 'src/core.ts',
    isExported: true,
    hop: 0,
    isHub: false,
    inDegreeDistinct: 1,
    persistedStartLine: 10,
    persistedEndLine: 12,
    persistedSnippet: '  export function targetFn() {\n    return 42;\n  }  ',
    snippetStartLine: 10,
    snippetEndLine: 12,
    snippetTruncated: false,
    ...overrides,
  };
}

function mkImpactedNode(
  index: number,
  overrides: Partial<RiskReportInternalNodeCandidate> = {},
): RiskReportInternalNodeCandidate {
  return {
    kind: 'node_snippet',
    role: 'impacted_node',
    nodeId: mkUuid('30000000', index),
    nodeType: 'function',
    qualifiedName: `src/caller${String(index)}.ts::fn:caller${String(index)}`,
    filePath: `src/caller${String(index)}.ts`,
    isExported: true,
    hop: 1,
    isHub: false,
    inDegreeDistinct: 0,
    persistedStartLine: 1,
    persistedEndLine: 1,
    persistedSnippet: `export function caller${String(index)}() { return targetFn(); }`,
    snippetStartLine: 1,
    snippetEndLine: 1,
    snippetTruncated: false,
    ...overrides,
  };
}

function mkCallSite(
  index: number,
  overrides: Partial<RiskReportInternalCallSiteCandidate> = {},
): RiskReportInternalCallSiteCandidate {
  return {
    kind: 'call_site',
    edgeId: mkUuid('40000000', index),
    sourceNodeId: mkUuid('30000000', index),
    targetNodeId: TARGET_ID,
    sourceQualifiedName: `src/caller${String(index)}.ts::fn:caller${String(index)}`,
    targetQualifiedName: 'src/core.ts::fn:targetFn',
    filePath: `src/caller${String(index)}.ts`,
    callSiteLine: 3,
    persistedCallSiteSnippet: 'line1\nline2\n  targetFn();\nline4\n',
    callSiteSnippetStartLine: 1,
    callSiteSnippetEndLine: 5,
    callSiteSnippetTruncated: false,
    ...overrides,
  };
}

function mkBundle(params: {
  readonly graphProvenanceVersion?: 1 | null;
  readonly targetNodeType?: RiskReportInternalEvidenceBundle['target']['nodeType'];
  readonly targetCandidate?: RiskReportInternalNodeCandidate | null;
  readonly impactedNodeCandidates?: readonly RiskReportInternalNodeCandidate[];
  readonly callSiteCandidates?: readonly RiskReportInternalCallSiteCandidate[];
  readonly totalImpactedNodes?: number;
  readonly additionalCallSitesBeyondCap?: boolean;
}): RiskReportInternalEvidenceBundle {
  const impacted = params.impactedNodeCandidates ?? [];
  const callSites = params.callSiteCandidates ?? [];
  const totalImpacted = params.totalImpactedNodes ?? impacted.length;
  const targetCandidate =
    params.targetCandidate !== undefined ? params.targetCandidate : mkTargetNode();
  const targetNodeType = params.targetNodeType ?? targetCandidate?.nodeType ?? 'function';

  return {
    graphProvenanceVersion:
      params.graphProvenanceVersion !== undefined
        ? params.graphProvenanceVersion
        : SNIPPET_PROVENANCE_VERSION,
    repository: {
      repoId: REPO_ID,
      owner: 'acme',
      name: 'demo',
      commitSha: COMMIT_SHA,
      defaultBranch: 'main',
      status: 'ready',
      fileCount: 10,
      skippedFilesCount: 0,
      emptyJsTs: false,
      graphPersistedAt: '2026-11-28T12:00:00.000Z',
    },
    target: {
      id: targetCandidate?.nodeId ?? TARGET_ID,
      repoId: REPO_ID,
      nodeType: targetNodeType,
      name: targetNodeType === 'folder' ? 'src' : 'targetFn',
      qualifiedName:
        targetCandidate?.qualifiedName ??
        (targetNodeType === 'folder' ? 'folder:src' : 'src/core.ts::fn:targetFn'),
      filePath: targetCandidate?.filePath ?? (targetNodeType === 'folder' ? 'src' : 'src/core.ts'),
      isExported: targetCandidate?.isExported ?? false,
      seedFileCount: targetNodeType === 'folder' ? 1 : 0,
      seedExportedCallableCount: targetNodeType === 'folder' ? 1 : 0,
      excludedSubtreeNodeCount: 1,
    },
    blastRadius: {
      params: { maxDepth: 2, hubThreshold: 30 },
      semantics: {
        propagationModel:
          targetNodeType === 'folder' || targetNodeType === 'file'
            ? 'conservative_file_wide_structural'
            : 'calls_only',
        fileWidePropagationNote: 'Static reachability note.',
        containmentProjectionHops: 0,
        hubPredicate: 'inDegreeDistinct > hubThreshold',
        fileRollupHubPredicate: 'dependentFileCount > hubThreshold',
      },
      summary: {
        totalImpactedNodes: totalImpacted,
        directNodeCount: totalImpacted,
        transitiveNodeCount: 0,
        totalImpactedFiles: totalImpacted,
        directFileCount: totalImpacted,
        transitiveFileCount: 0,
        totalImpactedFolders: totalImpacted > 0 ? 1 : 0,
        directFolderCount: totalImpacted > 0 ? 1 : 0,
        transitiveFolderCount: 0,
        impactedNodeHubCount: 0,
        impactedFileRollupHubCount: 0,
        byHop: {
          '1': {
            nodes: totalImpacted,
            files: totalImpacted,
            folders: totalImpacted > 0 ? 1 : 0,
          },
          '2': { nodes: 0, files: 0, folders: 0 },
          '3': { nodes: 0, files: 0, folders: 0 },
        },
      },
    },
    targetCandidate,
    impactedNodeCandidates: [...impacted],
    callSiteCandidates: [...callSites],
    omittedImpactedNodesBySelectionCap: totalImpacted - impacted.length,
    additionalCallSitesBeyondCap: params.additionalCallSitesBeyondCap ?? false,
  };
}

function mapExtractedNodeToCandidate(
  node: ExtractedNode,
  params: {
    readonly role: 'target' | 'impacted_node';
    readonly nodeId: string;
    readonly hop: number;
  },
): RiskReportInternalNodeCandidate {
  if (
    node.snippetStartLine === undefined ||
    node.snippetEndLine === undefined ||
    node.snippetTruncated === undefined
  ) {
    throw new Error('Expected explicit extracted node provenance.');
  }
  return {
    kind: 'node_snippet',
    role: params.role,
    nodeId: params.nodeId,
    nodeType: node.nodeType,
    qualifiedName: node.qualifiedName,
    filePath: node.filePath,
    isExported: node.isExported,
    hop: params.hop,
    isHub: false,
    inDegreeDistinct: params.role === 'target' ? 1 : 0,
    persistedStartLine: node.startLine,
    persistedEndLine: node.endLine,
    persistedSnippet: node.snippet,
    snippetStartLine: node.snippetStartLine,
    snippetEndLine: node.snippetEndLine,
    snippetTruncated: node.snippetTruncated,
  };
}

function mapExtractedCallToCandidate(
  edge: ExtractedEdge,
  params: {
    readonly edgeId: string;
    readonly sourceNodeId: string;
    readonly targetNodeId: string;
    readonly sourceFilePath: string;
  },
): RiskReportInternalCallSiteCandidate {
  if (
    edge.edgeType !== 'CALLS' ||
    edge.callSiteLine === null ||
    edge.callSiteSnippet === null ||
    edge.callSiteSnippetStartLine === undefined ||
    edge.callSiteSnippetEndLine === undefined ||
    edge.callSiteSnippetTruncated === undefined
  ) {
    throw new Error('Expected extracted CALLS edge with line and snippet.');
  }
  return {
    kind: 'call_site',
    edgeId: params.edgeId,
    sourceNodeId: params.sourceNodeId,
    targetNodeId: params.targetNodeId,
    sourceQualifiedName: edge.sourceQualifiedName,
    targetQualifiedName: edge.targetQualifiedName,
    filePath: params.sourceFilePath,
    callSiteLine: edge.callSiteLine,
    persistedCallSiteSnippet: edge.callSiteSnippet,
    callSiteSnippetStartLine: edge.callSiteSnippetStartLine,
    callSiteSnippetEndLine: edge.callSiteSnippetEndLine,
    callSiteSnippetTruncated: edge.callSiteSnippetTruncated,
  };
}

describe('apps/api/src/ai/evidence-provenance', () => {
  it('preserves canonical target -> impacted -> CALLS ordering, exact raw text, and complete/truncated/trailing-LF/asymmetric semantics', () => {
    const completeFileWithTrailingLf = mkImpactedNode(1, {
      nodeType: 'file',
      qualifiedName: 'file:src/eof.ts',
      filePath: 'src/eof.ts',
      isExported: false,
      persistedStartLine: 1,
      persistedEndLine: 3, // 2 content lines + trailing LF EOF slot
      persistedSnippet: '  const a = 1;\n  const b = 2;\n',
      snippetStartLine: 1,
      snippetEndLine: 2,
      snippetTruncated: false,
    });
    const truncatedRangeNode = mkImpactedNode(2, {
      persistedStartLine: 5,
      persistedEndLine: 12,
      persistedSnippet: 'export function partial() {\n  return 1;',
      snippetStartLine: 5,
      snippetEndLine: 6,
      snippetTruncated: true,
    });
    const truncatedSameLineNode = mkImpactedNode(3, {
      persistedStartLine: 8,
      persistedEndLine: 8,
      persistedSnippet: 'export const cut = "abc',
      snippetStartLine: 8,
      snippetEndLine: 8,
      snippetTruncated: true,
    });

    const completeTrailingSlotCall = mkCallSite(1, {
      callSiteLine: 3,
      persistedCallSiteSnippet: 'l1\nl2\n  targetFn();\nl4\n', // 5 slots: L1..L5
      callSiteSnippetStartLine: 1,
      callSiteSnippetEndLine: 5,
      callSiteSnippetTruncated: false,
    });
    const asymmetricClippedCall = mkCallSite(2, {
      callSiteLine: 10,
      persistedCallSiteSnippet: 'l9\n  targetFn();\nl11\nl12\nl13', // 1 above, 3 below
      callSiteSnippetStartLine: 9,
      callSiteSnippetEndLine: 13,
      callSiteSnippetTruncated: true,
    });

    const bundle = mkBundle({
      targetCandidate: mkTargetNode(),
      impactedNodeCandidates: [
        completeFileWithTrailingLf,
        truncatedRangeNode,
        truncatedSameLineNode,
      ],
      callSiteCandidates: [completeTrailingSlotCall, asymmetricClippedCall],
    });

    const prepared = prepareEvidenceProvenance(bundle);
    expect(prepared.graphProvenanceVersion).toBe(1);
    expect(
      prepared.verifiedCandidates.map((c) => (c.kind === 'node_snippet' ? c.nodeId : c.edgeId)),
    ).toEqual([
      TARGET_ID,
      completeFileWithTrailingLf.nodeId,
      truncatedRangeNode.nodeId,
      truncatedSameLineNode.nodeId,
      completeTrailingSlotCall.edgeId,
      asymmetricClippedCall.edgeId,
    ]);

    // Surrounding whitespace and trailing LF preserved verbatim without trimming
    expect(prepared.verifiedCandidates[0]).toEqual({
      kind: 'node_snippet',
      role: 'target',
      nodeId: TARGET_ID,
      nodeType: 'function',
      qualifiedName: 'src/core.ts::fn:targetFn',
      filePath: 'src/core.ts',
      isExported: true,
      hop: 0,
      isHub: false,
      inDegreeDistinct: 1,
      persistedStartLine: 10,
      persistedEndLine: 12,
      startLine: 10,
      endLine: 12,
      rawSnippet: '  export function targetFn() {\n    return 42;\n  }  ',
      ingestionTruncated: false,
    });
    expect(prepared.verifiedCandidates[1]).toMatchObject({
      nodeId: completeFileWithTrailingLf.nodeId,
      persistedStartLine: 1,
      persistedEndLine: 3,
      startLine: 1,
      endLine: 2,
      rawSnippet: '  const a = 1;\n  const b = 2;\n',
      ingestionTruncated: false,
    });
    expect(prepared.verifiedCandidates[2]).toMatchObject({
      nodeId: truncatedRangeNode.nodeId,
      persistedStartLine: 5,
      persistedEndLine: 12,
      startLine: 5,
      endLine: 6,
      ingestionTruncated: true,
    });
    expect(prepared.verifiedCandidates[3]).toMatchObject({
      nodeId: truncatedSameLineNode.nodeId,
      persistedStartLine: 8,
      persistedEndLine: 8,
      startLine: 8,
      endLine: 8,
      ingestionTruncated: true,
    });
    expect(prepared.verifiedCandidates[4]).toEqual({
      kind: 'call_site',
      edgeId: completeTrailingSlotCall.edgeId,
      sourceNodeId: completeTrailingSlotCall.sourceNodeId,
      targetNodeId: TARGET_ID,
      sourceQualifiedName: completeTrailingSlotCall.sourceQualifiedName,
      targetQualifiedName: completeTrailingSlotCall.targetQualifiedName,
      filePath: completeTrailingSlotCall.filePath,
      callSiteLine: 3,
      startLine: 1,
      endLine: 5,
      rawSnippet: 'l1\nl2\n  targetFn();\nl4\n',
      ingestionTruncated: false,
    });
    expect(prepared.verifiedCandidates[5]).toMatchObject({
      edgeId: asymmetricClippedCall.edgeId,
      callSiteLine: 10,
      startLine: 9,
      endLine: 13,
      rawSnippet: 'l9\n  targetFn();\nl11\nl12\nl13',
      ingestionTruncated: true,
    });

    expect(prepared.accounting).toEqual({
      targetCandidateConsidered: 1,
      availableImpactedNodes: 3,
      selectedImpactedNodeCandidates: 3,
      omittedImpactedNodesBySelectionCap: 0,
      selectedCallSiteCandidates: 2,
      additionalCallSitesBeyondCap: false,
      verifiedTargetCount: 1,
      verifiedImpactedNodeCount: 3,
      verifiedCallSiteCount: 2,
      excludedUnavailableSnippet: 0,
      excludedMissingOrAmbiguousProvenance: 0,
      excludedDuplicate: 0,
    });
  });

  it('enforces unavailable-before-historical exclusion precedence, folder/null targets, identical-text retention, caps, and zero/all-excluded accounting', () => {
    // 1. Folder target (targetCandidate === null) + explicit folder, empty, and whitespace-only candidates
    const folderImpacted = mkImpactedNode(1, {
      nodeType: 'folder',
      qualifiedName: 'folder:src/sub',
      filePath: 'src/sub',
      isExported: false,
      persistedStartLine: null,
      persistedEndLine: null,
      persistedSnippet: null,
      snippetStartLine: null,
      snippetEndLine: null,
      snippetTruncated: null,
    });
    const emptyImpacted = mkImpactedNode(2, {
      persistedStartLine: 1,
      persistedEndLine: 1,
      persistedSnippet: '',
      snippetStartLine: null,
      snippetEndLine: null,
      snippetTruncated: false,
    });
    const whitespaceImpacted = mkImpactedNode(3, {
      persistedStartLine: 4,
      persistedEndLine: 4,
      persistedSnippet: '   \t  ',
      snippetStartLine: 4,
      snippetEndLine: 4,
      snippetTruncated: false,
    });
    const emptyCall = mkCallSite(1, {
      persistedCallSiteSnippet: '',
      callSiteSnippetStartLine: null,
      callSiteSnippetEndLine: null,
      callSiteSnippetTruncated: true,
    });
    const whitespaceCall = mkCallSite(2, {
      callSiteLine: 5,
      persistedCallSiteSnippet: '   \t ',
      callSiteSnippetStartLine: 5,
      callSiteSnippetEndLine: 5,
      callSiteSnippetTruncated: true,
    });

    const allExcluded = prepareEvidenceProvenance(
      mkBundle({
        targetNodeType: 'folder',
        targetCandidate: null,
        impactedNodeCandidates: [folderImpacted, emptyImpacted, whitespaceImpacted],
        callSiteCandidates: [emptyCall, whitespaceCall],
      }),
    );
    expect(allExcluded.verifiedCandidates).toEqual([]);
    expect(allExcluded.accounting).toEqual({
      targetCandidateConsidered: 0,
      availableImpactedNodes: 3,
      selectedImpactedNodeCandidates: 3,
      omittedImpactedNodesBySelectionCap: 0,
      selectedCallSiteCandidates: 2,
      additionalCallSitesBeyondCap: false,
      verifiedTargetCount: 0,
      verifiedImpactedNodeCount: 0,
      verifiedCallSiteCount: 0,
      excludedUnavailableSnippet: 5,
      excludedMissingOrAmbiguousProvenance: 0,
      excludedDuplicate: 0,
    });

    // Mixed versioned partition: preserve usable target and later candidates without backfill.
    const mixed = prepareEvidenceProvenance(
      mkBundle({
        targetCandidate: mkTargetNode(),
        impactedNodeCandidates: [emptyImpacted, mkImpactedNode(3)],
        callSiteCandidates: [emptyCall, mkCallSite(3)],
      }),
    );
    expect(
      mixed.verifiedCandidates.map((c) => (c.kind === 'node_snippet' ? c.nodeId : c.edgeId)),
    ).toEqual([TARGET_ID, mkUuid('30000000', 3), mkUuid('40000000', 3)]);
    expect(mixed.accounting).toEqual({
      targetCandidateConsidered: 1,
      availableImpactedNodes: 2,
      selectedImpactedNodeCandidates: 2,
      omittedImpactedNodesBySelectionCap: 0,
      selectedCallSiteCandidates: 2,
      additionalCallSitesBeyondCap: false,
      verifiedTargetCount: 1,
      verifiedImpactedNodeCount: 1,
      verifiedCallSiteCount: 1,
      excludedUnavailableSnippet: 2,
      excludedMissingOrAmbiguousProvenance: 0,
      excludedDuplicate: 0,
    });

    const explicitFolder = prepareEvidenceProvenance(
      mkBundle({
        targetCandidate: { ...folderImpacted, role: 'target', hop: 0, nodeId: TARGET_ID },
      }),
    );
    expect(explicitFolder.verifiedCandidates).toEqual([]);
    expect(explicitFolder.accounting.targetCandidateConsidered).toBe(1);
    expect(explicitFolder.accounting.excludedUnavailableSnippet).toBe(1);

    // 2. Historical marker-NULL exclusion + unavailable-before-historical precedence
    const histBundle = mkBundle({
      graphProvenanceVersion: null,
      targetCandidate: mkTargetNode({
        persistedSnippet: null, // unavailable (null historical snippet)
        snippetStartLine: null,
        snippetEndLine: null,
        snippetTruncated: null,
      }),
      impactedNodeCandidates: [
        folderImpacted, // unavailable (folder)
        mkImpactedNode(2, {
          persistedSnippet: '', // unavailable (empty)
          snippetStartLine: null,
          snippetEndLine: null,
          snippetTruncated: null,
        }),
        mkImpactedNode(3, {
          persistedSnippet: 'export function usable() { return 1; }', // usable -> missing provenance
          snippetStartLine: null,
          snippetEndLine: null,
          snippetTruncated: null,
        }),
      ],
      callSiteCandidates: [
        mkCallSite(1, {
          persistedCallSiteSnippet: '   \n\t  ', // unavailable (whitespace-only)
          callSiteSnippetStartLine: null,
          callSiteSnippetEndLine: null,
          callSiteSnippetTruncated: null,
        }),
        mkCallSite(2, {
          persistedCallSiteSnippet: 'targetFn();', // usable -> missing provenance
          callSiteSnippetStartLine: null,
          callSiteSnippetEndLine: null,
          callSiteSnippetTruncated: null,
        }),
      ],
    });
    const histRes = prepareEvidenceProvenance(histBundle);
    expect(histRes.graphProvenanceVersion).toBeNull();
    expect(histRes.verifiedCandidates).toEqual([]);
    expect(histRes.accounting).toEqual({
      targetCandidateConsidered: 1,
      availableImpactedNodes: 3,
      selectedImpactedNodeCandidates: 3,
      omittedImpactedNodesBySelectionCap: 0,
      selectedCallSiteCandidates: 2,
      additionalCallSitesBeyondCap: false,
      verifiedTargetCount: 0,
      verifiedImpactedNodeCount: 0,
      verifiedCallSiteCount: 0,
      excludedUnavailableSnippet: 4,
      excludedMissingOrAmbiguousProvenance: 2,
      excludedDuplicate: 0,
    });

    // 3. Distinct identical-text node identities AND distinct same-line CALLS edges retained (no text deduplication)
    const identicalNodeA = mkImpactedNode(1, {
      qualifiedName: 'src/shared.ts::fn:a',
      filePath: 'src/shared.ts',
      persistedStartLine: 1,
      persistedEndLine: 1,
      persistedSnippet: 'foo(bar());',
      snippetStartLine: 1,
      snippetEndLine: 1,
      snippetTruncated: false,
    });
    const identicalNodeB = mkImpactedNode(2, {
      qualifiedName: 'src/shared.ts::fn:b',
      filePath: 'src/shared.ts',
      persistedStartLine: 1,
      persistedEndLine: 1,
      persistedSnippet: 'foo(bar());',
      snippetStartLine: 1,
      snippetEndLine: 1,
      snippetTruncated: false,
    });
    const sameLineCallA = mkCallSite(1, {
      sourceNodeId: identicalNodeA.nodeId,
      sourceQualifiedName: identicalNodeA.qualifiedName,
      targetNodeId: TARGET_ID,
      filePath: 'src/shared.ts',
      callSiteLine: 1,
      persistedCallSiteSnippet: 'foo(bar());',
      callSiteSnippetStartLine: 1,
      callSiteSnippetEndLine: 1,
      callSiteSnippetTruncated: false,
    });
    const sameLineCallB = mkCallSite(2, {
      sourceNodeId: identicalNodeA.nodeId,
      sourceQualifiedName: identicalNodeA.qualifiedName,
      targetNodeId: identicalNodeB.nodeId,
      targetQualifiedName: 'src/shared.ts::fn:b',
      filePath: 'src/shared.ts',
      callSiteLine: 1,
      persistedCallSiteSnippet: 'foo(bar());',
      callSiteSnippetStartLine: 1,
      callSiteSnippetEndLine: 1,
      callSiteSnippetTruncated: false,
    });
    const identicalRes = prepareEvidenceProvenance(
      mkBundle({
        targetCandidate: mkTargetNode(),
        impactedNodeCandidates: [identicalNodeA, identicalNodeB],
        callSiteCandidates: [sameLineCallA, sameLineCallB],
      }),
    );
    expect(identicalRes.verifiedCandidates).toHaveLength(5);
    expect(identicalRes.accounting.verifiedImpactedNodeCount).toBe(2);
    expect(identicalRes.accounting.verifiedCallSiteCount).toBe(2);
    expect(identicalRes.accounting.excludedDuplicate).toBe(0);

    // 4. Top-10 selection with omitted impacted nodes (14 total -> 4 omitted NOT counted as excluded) + 20 CALLS with cap overflow boolean
    const capRes = prepareEvidenceProvenance(
      mkBundle({
        targetCandidate: mkTargetNode(),
        impactedNodeCandidates: Array.from({ length: 10 }, (_, idx) => mkImpactedNode(idx + 1)),
        callSiteCandidates: Array.from({ length: 20 }, (_, idx) => mkCallSite(idx + 1)),
        totalImpactedNodes: 14,
        additionalCallSitesBeyondCap: true,
      }),
    );
    expect(capRes.verifiedCandidates).toHaveLength(31);
    expect(capRes.accounting).toEqual({
      targetCandidateConsidered: 1,
      availableImpactedNodes: 14,
      selectedImpactedNodeCandidates: 10,
      omittedImpactedNodesBySelectionCap: 4,
      selectedCallSiteCandidates: 20,
      additionalCallSitesBeyondCap: true,
      verifiedTargetCount: 1,
      verifiedImpactedNodeCount: 10,
      verifiedCallSiteCount: 20,
      excludedUnavailableSnippet: 0,
      excludedMissingOrAmbiguousProvenance: 0,
      excludedDuplicate: 0,
    });

    // 5. Zero impact with eligible target evidence preserves target without making final status decisions
    const zeroImpact = prepareEvidenceProvenance(
      mkBundle({
        targetCandidate: mkTargetNode(),
        impactedNodeCandidates: [],
        callSiteCandidates: [],
        totalImpactedNodes: 0,
      }),
    );
    expect(zeroImpact.verifiedCandidates).toHaveLength(1);
    expect(zeroImpact.accounting).toEqual({
      targetCandidateConsidered: 1,
      availableImpactedNodes: 0,
      selectedImpactedNodeCandidates: 0,
      omittedImpactedNodesBySelectionCap: 0,
      selectedCallSiteCandidates: 0,
      additionalCallSitesBeyondCap: false,
      verifiedTargetCount: 1,
      verifiedImpactedNodeCount: 0,
      verifiedCallSiteCount: 0,
      excludedUnavailableSnippet: 0,
      excludedMissingOrAmbiguousProvenance: 0,
      excludedDuplicate: 0,
    });
  });

  it('fails closed with sanitized EvidenceProvenanceIntegrityError across all malformed bundles without leaking secrets', () => {
    const secretSentinel = 'TOP_SECRET_SNIPPET_TOKEN_999';
    const validTarget = mkTargetNode({
      persistedSnippet: `export function targetFn() {\n  return "${secretSentinel}";\n}`,
    });
    const validImpacted1 = mkImpactedNode(1, {
      persistedSnippet: `export function caller1() { return "${secretSentinel}"; }`,
    });
    const validImpacted2 = mkImpactedNode(2);
    const validCall1 = mkCallSite(1, {
      persistedCallSiteSnippet: `l1\nl2\n  targetFn("${secretSentinel}");\nl4\n`,
    });
    const validCall2 = mkCallSite(2);

    const validControl = mkBundle({
      targetCandidate: validTarget,
      impactedNodeCandidates: [validImpacted1, validImpacted2],
      callSiteCandidates: [validCall1, validCall2],
    });
    expect(prepareEvidenceProvenance(validControl).verifiedCandidates).toHaveLength(5);

    const { graphProvenanceVersion: _omitVer, ...missingMarker } = validControl;
    const { snippetTruncated: _omitNodeProv, ...nodeMissingProp } = validTarget;
    const { callSiteSnippetTruncated: _omitCallProv, ...callMissingProp } = validCall1;

    const malformedCases: readonly { readonly name: string; readonly input: unknown }[] = [
      { name: 'missing marker', input: missingMarker },
      { name: 'unsupported version 2', input: { ...validControl, graphProvenanceVersion: 2 } },
      {
        name: 'unsupported version string',
        input: { ...validControl, graphProvenanceVersion: '1' },
      },
      {
        name: 'missing node provenance property',
        input: { ...validControl, targetCandidate: nodeMissingProp },
      },
      {
        name: 'missing CALLS provenance property',
        input: { ...validControl, callSiteCandidates: [callMissingProp, validCall2] },
      },
      {
        name: 'v1 marker with all-NULL node metadata',
        input: {
          ...validControl,
          targetCandidate: {
            ...validTarget,
            snippetStartLine: null,
            snippetEndLine: null,
            snippetTruncated: null,
          },
        },
      },
      {
        name: 'null marker with non-NULL row metadata',
        input: { ...validControl, graphProvenanceVersion: null },
      },
      {
        name: 'versioned non-folder NULL snippet',
        input: {
          ...validControl,
          targetCandidate: {
            ...validTarget,
            persistedSnippet: null,
            snippetStartLine: null,
            snippetEndLine: null,
            snippetTruncated: true,
          },
        },
      },
      {
        name: 'invalid node line count',
        input: {
          ...validControl,
          targetCandidate: { ...validTarget, persistedSnippet: `single("${secretSentinel}")` },
        },
      },
      {
        name: 'invalid CALLS anchor outside range',
        input: {
          ...validControl,
          callSiteCandidates: [{ ...validCall1, callSiteLine: 8 }, validCall2],
        },
      },
      {
        name: 'invalid CALLS context radius > 5',
        input: {
          ...validControl,
          callSiteCandidates: [
            {
              ...validCall1,
              callSiteLine: 10,
              persistedCallSiteSnippet: `1\n2\n3\n4\n5\n6\n${secretSentinel}`,
              callSiteSnippetStartLine: 4,
              callSiteSnippetEndLine: 10,
              callSiteSnippetTruncated: true,
            },
            validCall2,
          ],
        },
      },
      {
        name: 'CR corruption in versioned snippet',
        input: {
          ...validControl,
          targetCandidate: {
            ...validTarget,
            persistedSnippet: `line1\r\n${secretSentinel}\r\nline3`,
          },
        },
      },
      {
        name: 'NUL corruption in versioned CALLS snippet',
        input: {
          ...validControl,
          callSiteCandidates: [
            {
              ...validCall1,
              persistedCallSiteSnippet: `l1\nl2\n${secretSentinel}\u0000\nl4\n`,
            },
            validCall2,
          ],
        },
      },
      {
        name: 'duplicate impacted nodeId',
        input: {
          ...validControl,
          impactedNodeCandidates: [
            validImpacted1,
            { ...validImpacted2, nodeId: validImpacted1.nodeId },
          ],
        },
      },
      {
        name: 'duplicate CALLS edgeId',
        input: {
          ...validControl,
          callSiteCandidates: [validCall1, { ...validCall2, edgeId: validCall1.edgeId }],
        },
      },
      {
        name: 'target identity mismatch',
        input: {
          ...validControl,
          targetCandidate: { ...validTarget, filePath: 'src/mismatch.ts' },
        },
      },
      {
        name: 'incorrect impacted candidate count vs summary',
        input: {
          ...validControl,
          impactedNodeCandidates: [validImpacted1],
          omittedImpactedNodesBySelectionCap: 1,
        },
      },
      {
        name: 'malformed empty snippet fails before unavailable exclusion',
        input: {
          ...validControl,
          impactedNodeCandidates: [
            {
              ...validImpacted1,
              persistedSnippet: '',
              snippetStartLine: 1,
              snippetEndLine: 1,
              snippetTruncated: true,
            },
            validImpacted2,
          ],
        },
      },
      {
        name: 'malformed whitespace-only snippet fails before unavailable exclusion',
        input: {
          ...validControl,
          impactedNodeCandidates: [
            {
              ...validImpacted1,
              persistedSnippet: '   ',
              snippetStartLine: null,
              snippetEndLine: null,
              snippetTruncated: false,
            },
            validImpacted2,
          ],
        },
      },
    ];

    for (const tc of malformedCases) {
      let caught: unknown;
      try {
        prepareRawBundle(tc.input);
      } catch (err) {
        caught = err;
      }
      expect(caught, `Expected failure for case: ${tc.name}`).toBeInstanceOf(
        EvidenceProvenanceIntegrityError,
      );
      if (!(caught instanceof EvidenceProvenanceIntegrityError)) {
        throw new Error(`Expected EvidenceProvenanceIntegrityError for ${tc.name}`);
      }
      expect(caught.code).toBe('EVIDENCE_PROVENANCE_INTEGRITY_ERROR');
      expect(caught.message).toBe(
        'Internal risk-report evidence bundle failed provenance integrity validation.',
      );
      expect(caught.cause).toBeUndefined();
      expect(caught.message).not.toContain(secretSentinel);
      expect(JSON.stringify(caught)).not.toContain(secretSentinel);
    }
  });

  it('preserves frozen input immutability, determinism, and fresh candidate object allocation', () => {
    const target = mkTargetNode();
    const impacted = mkImpactedNode(1);
    const callSite = mkCallSite(1);
    const frozenInput = deepFreeze(
      mkBundle({
        targetCandidate: target,
        impactedNodeCandidates: [impacted],
        callSiteCandidates: [callSite],
      }),
    );

    const run1 = prepareEvidenceProvenance(frozenInput);
    const run2 = prepareEvidenceProvenance(frozenInput);

    expect(run1).toEqual(run2);
    expect(run1.verifiedCandidates).not.toBe(run2.verifiedCandidates);
    expect(run1.verifiedCandidates[0]).not.toBe(target);
    expect(run1.verifiedCandidates[1]).not.toBe(impacted);
    expect(run1.verifiedCandidates[2]).not.toBe(callSite);
  });

  it('verifies genuine @archon/core extractor output across LF, CRLF, bare CR, mixed line endings, U+2028/U+2029, astral surrogate-safe clipping, and asymmetric CALLS context', async () => {
    // 1. Parameterized line-ending & U+2028/U+2029 matrix (independently specified physical coordinates)
    const lineEndingCases: readonly {
      readonly label: string;
      readonly joiner: (lines: readonly string[]) => string;
    }[] = [
      { label: 'LF', joiner: (lines) => lines.join('\n') },
      { label: 'CRLF', joiner: (lines) => lines.join('\r\n') },
      { label: 'bare CR', joiner: (lines) => lines.join('\r') },
      {
        label: 'mixed LF+CRLF+CR',
        joiner: (lines) => {
          const seps = ['\r\n', '\r', '\n'];
          return lines
            .map((line, i) =>
              i + 1 < lines.length ? `${line}${seps[i % seps.length] ?? '\n'}` : line,
            )
            .join('');
        },
      },
    ];

    const targetLines = [
      'export function targetFn(): string {',
      '  const sep = "a\u2028b\u2029c";',
      '  return sep;',
      '}',
      '',
    ];
    const callerLines = [
      "import { targetFn } from './target.js';",
      'export function callerFn(): string {',
      '  return targetFn();',
      '}',
      '',
    ];

    for (const tc of lineEndingCases) {
      const wsDir = await mkdtemp(path.join(os.tmpdir(), 'archon-prov-eol-'));
      try {
        await mkdir(path.join(wsDir, 'src'), { recursive: true });
        await writeFile(path.join(wsDir, 'src', 'target.ts'), tc.joiner(targetLines), 'utf8');
        await writeFile(path.join(wsDir, 'src', 'caller.ts'), tc.joiner(callerLines), 'utf8');

        const analysis = await analyzeRepository({ rootDir: wsDir, skipLoadingLibFiles: true });
        expect(analysis.snippetProvenanceVersion, tc.label).toBe(1);

        const targetNode = analysis.nodes.find(
          (n) => n.qualifiedName === 'src/target.ts::fn:targetFn',
        );
        const callerNode = analysis.nodes.find(
          (n) => n.qualifiedName === 'src/caller.ts::fn:callerFn',
        );
        const callEdge = analysis.edges.find(
          (e) =>
            e.edgeType === 'CALLS' &&
            e.sourceQualifiedName === 'src/caller.ts::fn:callerFn' &&
            e.targetQualifiedName === 'src/target.ts::fn:targetFn',
        );
        expect(targetNode, `${tc.label}: targetFn`).toBeDefined();
        expect(callerNode, `${tc.label}: callerFn`).toBeDefined();
        expect(callEdge, `${tc.label}: CALLS edge`).toBeDefined();
        if (targetNode === undefined || callerNode === undefined || callEdge === undefined) {
          throw new Error(`Missing extracted fixture entities for ${tc.label}`);
        }

        const bundle = mkBundle({
          targetCandidate: mapExtractedNodeToCandidate(targetNode, {
            role: 'target',
            nodeId: TARGET_ID,
            hop: 0,
          }),
          impactedNodeCandidates: [
            mapExtractedNodeToCandidate(callerNode, {
              role: 'impacted_node',
              nodeId: mkUuid('50000000', 1),
              hop: 1,
            }),
          ],
          callSiteCandidates: [
            mapExtractedCallToCandidate(callEdge, {
              edgeId: mkUuid('60000000', 1),
              sourceNodeId: mkUuid('50000000', 1),
              targetNodeId: TARGET_ID,
              sourceFilePath: callerNode.filePath,
            }),
          ],
        });

        const prepared = prepareEvidenceProvenance(bundle);
        expect(prepared.accounting.verifiedTargetCount, tc.label).toBe(1);
        expect(prepared.accounting.verifiedImpactedNodeCount, tc.label).toBe(1);
        expect(prepared.accounting.verifiedCallSiteCount, tc.label).toBe(1);
        expect(prepared.verifiedCandidates[0], tc.label).toMatchObject({
          kind: 'node_snippet',
          startLine: 1,
          endLine: 4,
          persistedStartLine: 1,
          persistedEndLine: 4,
          ingestionTruncated: false,
          rawSnippet:
            'export function targetFn(): string {\n  const sep = "a\u2028b\u2029c";\n  return sep;\n}',
        });
        expect(prepared.verifiedCandidates[1], tc.label).toMatchObject({
          kind: 'node_snippet',
          startLine: 2,
          endLine: 4,
          ingestionTruncated: false,
          rawSnippet: 'export function callerFn(): string {\n  return targetFn();\n}',
        });
        expect(prepared.verifiedCandidates[2], tc.label).toMatchObject({
          kind: 'call_site',
          callSiteLine: 3,
          startLine: 1,
          endLine: 5,
          ingestionTruncated: false,
          rawSnippet:
            "import { targetFn } from './target.js';\nexport function callerFn(): string {\n  return targetFn();\n}\n",
        });
      } finally {
        await rm(wsDir, { recursive: true, force: true });
      }
    }

    // 2. Real extractor astral surrogate-safe truncation & complete + truncated asymmetric CALLS context
    const astralDir = await mkdtemp(path.join(os.tmpdir(), 'archon-prov-astral-'));
    try {
      await mkdir(path.join(astralDir, 'src'), { recursive: true });
      const greetSource = [
        'export function greet(): string {',
        `  return "${'🚀'.repeat(12)}";`,
        '}',
      ].join('\n');
      // Clipped CALLS at L2 (1..2) and L6 (6..10); long adjacent lines block expansion.
      const asymCallerSource = [
        "import { greet } from './target.js';",
        'export function earlyCall() { return greet(); }',
        `// ${'a'.repeat(85)}`,
        `// ${'b'.repeat(85)}`,
        `// ${'c'.repeat(85)}`,
        'export function clippedCall() { return greet(); }',
        '// s7',
        '// s8',
        '// s9',
        '// s10',
      ].join('\n');

      await writeFile(path.join(astralDir, 'src', 'target.ts'), greetSource, 'utf8');
      await writeFile(path.join(astralDir, 'src', 'caller.ts'), asymCallerSource, 'utf8');

      // The prefix before emoji is 44 UTF-16 units; cap 47 splits emoji #2 and backs up to 46.
      const analysis = await analyzeRepository({
        rootDir: astralDir,
        skipLoadingLibFiles: true,
        maxSymbolSnippetChars: 47,
        maxCallSiteSnippetChars: 95,
      });

      const greetNode = analysis.nodes.find((n) => n.qualifiedName === 'src/target.ts::fn:greet');
      const earlyNode = analysis.nodes.find(
        (n) => n.qualifiedName === 'src/caller.ts::fn:earlyCall',
      );
      const clippedNode = analysis.nodes.find(
        (n) => n.qualifiedName === 'src/caller.ts::fn:clippedCall',
      );
      const earlyCall = analysis.edges.find(
        (e) => e.edgeType === 'CALLS' && e.sourceQualifiedName === 'src/caller.ts::fn:earlyCall',
      );
      const clippedCall = analysis.edges.find(
        (e) => e.edgeType === 'CALLS' && e.sourceQualifiedName === 'src/caller.ts::fn:clippedCall',
      );

      expect(greetNode).toBeDefined();
      expect(earlyNode).toBeDefined();
      expect(clippedNode).toBeDefined();
      expect(earlyCall).toBeDefined();
      expect(clippedCall).toBeDefined();
      if (!greetNode || !earlyNode || !clippedNode || !earlyCall || !clippedCall) {
        throw new Error('Expected extracted astral and asymmetric fixture entities.');
      }

      // Independently assert extractor produced surrogate-safe truncated node & asymmetric truncated CALLS
      expect(greetNode.snippetTruncated).toBe(true);
      expect(greetNode.snippet).toBe('export function greet(): string {\n  return "🚀');
      expect(greetNode.snippetStartLine).toBe(1);
      expect(greetNode.snippetEndLine).toBe(2);
      expect(clippedCall.callSiteLine).toBe(6);
      expect(clippedCall.callSiteSnippetTruncated).toBe(true);
      expect(earlyCall).toMatchObject({
        targetQualifiedName: 'src/target.ts::fn:greet',
        callSiteLine: 2,
        callSiteSnippetStartLine: 1,
        callSiteSnippetEndLine: 2,
        callSiteSnippetTruncated: true,
        callSiteSnippet:
          "import { greet } from './target.js';\nexport function earlyCall() { return greet(); }",
      });
      expect(clippedCall).toMatchObject({
        targetQualifiedName: 'src/target.ts::fn:greet',
        callSiteSnippetStartLine: 6,
        callSiteSnippetEndLine: 10,
        callSiteSnippet:
          'export function clippedCall() { return greet(); }\n// s7\n// s8\n// s9\n// s10',
      });

      const bundle = mkBundle({
        targetCandidate: mapExtractedNodeToCandidate(greetNode, {
          role: 'target',
          nodeId: TARGET_ID,
          hop: 0,
        }),
        impactedNodeCandidates: [
          mapExtractedNodeToCandidate(earlyNode, {
            role: 'impacted_node',
            nodeId: mkUuid('51000000', 1),
            hop: 1,
          }),
          mapExtractedNodeToCandidate(clippedNode, {
            role: 'impacted_node',
            nodeId: mkUuid('51000000', 2),
            hop: 1,
          }),
        ],
        callSiteCandidates: [
          mapExtractedCallToCandidate(earlyCall, {
            edgeId: mkUuid('61000000', 1),
            sourceNodeId: mkUuid('51000000', 1),
            targetNodeId: TARGET_ID,
            sourceFilePath: earlyNode.filePath,
          }),
          mapExtractedCallToCandidate(clippedCall, {
            edgeId: mkUuid('61000000', 2),
            sourceNodeId: mkUuid('51000000', 2),
            targetNodeId: TARGET_ID,
            sourceFilePath: clippedNode.filePath,
          }),
        ],
      });

      const prepared = prepareEvidenceProvenance(bundle);
      expect(prepared.accounting.verifiedTargetCount).toBe(1);
      expect(prepared.accounting.verifiedImpactedNodeCount).toBe(2);
      expect(prepared.accounting.verifiedCallSiteCount).toBe(2);
      expect(prepared.verifiedCandidates[0]).toMatchObject({
        kind: 'node_snippet',
        startLine: 1,
        endLine: 2,
        persistedStartLine: 1,
        persistedEndLine: 3,
        rawSnippet: 'export function greet(): string {\n  return "🚀',
        ingestionTruncated: true,
      });

      expect(prepared.verifiedCandidates[3]).toMatchObject({
        kind: 'call_site',
        callSiteLine: 2,
        startLine: 1,
        endLine: 2,
        ingestionTruncated: true,
        rawSnippet:
          "import { greet } from './target.js';\nexport function earlyCall() { return greet(); }",
      });
      expect(prepared.verifiedCandidates[4]).toMatchObject({
        kind: 'call_site',
        callSiteLine: 6,
        startLine: 6,
        endLine: 10,
        ingestionTruncated: true,
        rawSnippet:
          'export function clippedCall() { return greet(); }\n// s7\n// s8\n// s9\n// s10',
      });
    } finally {
      await rm(astralDir, { recursive: true, force: true });
    }
  }, 20_000);
});
