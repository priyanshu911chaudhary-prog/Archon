import { randomUUID } from 'node:crypto';
import {
  SNIPPET_PROVENANCE_VERSION,
  countNodeSnippetRepresentedLines,
  type AnalysisOutput,
  type AnalysisStats,
  type ExtractedEdge,
  type ExtractedNode,
} from '@archon/shared';
import { describe, expect, it } from 'vitest';
import {
  GRAPH_BATCH_MAX_BYTES,
  GRAPH_EDGE_BATCH_MAX_ROWS,
  GRAPH_NODE_BATCH_MAX_ROWS,
  GraphPersistenceValidationError,
  hasUnsafePgText,
  normalizeSnippetText,
  prepareGraphPersistencePlan,
  resolvePublicationCounts,
} from './graph-persistence.js';
import { MAX_QUALIFIED_NAME_UTF8_BYTES, isEmptyJsTsRepository } from './schema.js';

const REPO_ID = '00000000-0000-4000-8000-000000000001';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function makeOutput(
  nodes: readonly ExtractedNode[],
  edges: readonly ExtractedEdge[] = [],
  statsOverrides: Partial<AnalysisStats> = {},
): AnalysisOutput {
  let folderNodeCount = 0;
  let fileNodeCount = 0;
  let functionNodeCount = 0;
  let classNodeCount = 0;
  let symbolNodeCount = 0;
  for (const node of nodes) {
    switch (node.nodeType) {
      case 'folder':
        folderNodeCount += 1;
        break;
      case 'file':
        fileNodeCount += 1;
        break;
      case 'function':
        functionNodeCount += 1;
        break;
      case 'class':
        classNodeCount += 1;
        break;
      case 'symbol':
        symbolNodeCount += 1;
        break;
    }
  }
  const importsEdgeCount = edges.filter((e) => e.edgeType === 'IMPORTS').length;
  const callsEdgeCount = edges.filter((e) => e.edgeType === 'CALLS').length;

  return {
    snippetProvenanceVersion: SNIPPET_PROVENANCE_VERSION,
    nodes,
    edges,
    warnings: [],
    stats: {
      discoveredFilesCount: fileNodeCount,
      parsedFilesCount: fileNodeCount,
      skippedSyntaxErrorFilesCount: 0,
      skippedOversizedFilesCount: 0,
      configFilesCount: 0,
      folderNodeCount,
      fileNodeCount,
      functionNodeCount,
      classNodeCount,
      symbolNodeCount,
      importsEdgeCount,
      callsEdgeCount,
      totalBytesRead: 0,
      truncatedWarningsCount: 0,
      ...statsOverrides,
    },
  };
}

function makeFolder(name: string, parentQualifiedName: string | null = null): ExtractedNode {
  return {
    nodeType: 'folder',
    name,
    qualifiedName: `folder:${name}`,
    filePath: name,
    parentQualifiedName,
    isExported: false,
    startLine: null,
    endLine: null,
    contentHash: null,
    snippet: null,
    snippetStartLine: null,
    snippetEndLine: null,
    snippetTruncated: null,
  };
}

function makeFile(
  filePath: string,
  parentQualifiedName: string | null,
  snippet = 'export const x = 1;',
  qualifiedName = `file:${filePath}`,
  options: { readonly endLine?: number; readonly snippetTruncated?: boolean } = {},
): ExtractedNode {
  const representedLines = countNodeSnippetRepresentedLines(snippet);
  const completeEndLine =
    snippet.length === 0 ? 1 : representedLines + (snippet.endsWith('\n') ? 1 : 0);
  const endLine = options.endLine ?? completeEndLine;
  const snippetTruncated = options.snippetTruncated ?? endLine > completeEndLine;
  return {
    nodeType: 'file',
    name: filePath.split('/').at(-1) ?? filePath,
    qualifiedName,
    filePath,
    parentQualifiedName,
    isExported: false,
    startLine: 1,
    endLine,
    contentHash: HASH_A,
    snippet,
    snippetStartLine: snippet.length === 0 ? null : 1,
    snippetEndLine: snippet.length === 0 ? null : representedLines,
    snippetTruncated,
  };
}

function expectValidationReason(fn: () => unknown, reasonCode: string): Error {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(GraphPersistenceValidationError);
  if (!(caught instanceof GraphPersistenceValidationError)) {
    throw new Error('Expected GraphPersistenceValidationError');
  }
  expect(caught.reasonCode).toBe(reasonCode);
  return caught;
}

describe('packages/db/src/graph-persistence', () => {
  it('rejects malformed identity text & NUL bytes, normalizes snippet surrogates via toWellFormed(), and enforces 2048 UTF-8 byte qualifiedName limit', () => {
    expect(hasUnsafePgText('hello 🚀 नमस्ते 日本語')).toBe(false);
    expect(hasUnsafePgText('has\u0000nul')).toBe(true);
    expect(hasUnsafePgText('lone-high-\uD800-tail')).toBe(true);
    expect(hasUnsafePgText('lone-high-end-\uD800')).toBe(true);
    expect(hasUnsafePgText('lone-low-\uDC00-mid')).toBe(true);

    // Snippet lone surrogates normalize cleanly to U+FFFD without throwing
    expect(normalizeSnippetText('ok \uD800 mid \uDC00 🚀')).toBe('ok \uFFFD mid \uFFFD 🚀');

    // Exact 2048 UTF-8 byte qualified name passes; 2049 multi-byte UTF-8 fails
    const exact2048 = 'a'.repeat(MAX_QUALIFIED_NAME_UTF8_BYTES);
    const planExact = prepareGraphPersistencePlan(
      REPO_ID,
      makeOutput([makeFile('src/exact.ts', null, 'export const s = "bad\uD800surr";', exact2048)]),
    );
    expect(planExact.nodeCount).toBe(1);
    expect(planExact.nodeBatches[0]?.[0]?.snippet).toBe('export const s = "bad\uFFFDsurr";');

    const overByteMultiByte = 'अ'.repeat(683);
    expect(Buffer.byteLength(overByteMultiByte, 'utf8')).toBe(2049);
    expectValidationReason(
      () =>
        prepareGraphPersistencePlan(
          REPO_ID,
          makeOutput([makeFile('src/over.ts', null, 'ok', overByteMultiByte)]),
        ),
      'INVALID_QUALIFIED_NAME_BYTES',
    );

    // Malformed identity text (lone surrogate or NUL in name/filePath/qualifiedName) is REJECTED
    expectValidationReason(
      () =>
        prepareGraphPersistencePlan(
          REPO_ID,
          makeOutput([makeFile('src/bad\uD800name.ts', null, 'ok')]),
        ),
      'UNSAFE_TEXT_VALUE',
    );

    // NUL byte in snippet is REJECTED without echoing secret text
    const secret = 'SECRET_SNIPPET_WITH_NUL_123';
    const nulErr = expectValidationReason(
      () =>
        prepareGraphPersistencePlan(
          REPO_ID,
          makeOutput([makeFile('src/nul.ts', null, `${secret}\u0000`)]),
        ),
      'UNSAFE_TEXT_VALUE',
    );
    expect(nulErr.message).not.toContain(secret);

    // CALLS snippet lone surrogate is normalized via toWellFormed(); CALLS NUL is rejected
    const f1 = makeFile('src/a.ts', null, 'const first = 1;\ncall("\uD800");');
    const f2 = makeFile('src/b.ts', null);
    const callPlan = prepareGraphPersistencePlan(
      REPO_ID,
      makeOutput(
        [f1, f2],
        [
          {
            sourceQualifiedName: f1.qualifiedName,
            targetQualifiedName: f2.qualifiedName,
            edgeType: 'CALLS',
            callSiteLine: 2,
            callSiteSnippet: 'const first = 1;\ncall("\uD800");',
            callSiteSnippetStartLine: 1,
            callSiteSnippetEndLine: 2,
            callSiteSnippetTruncated: false,
          },
        ],
      ),
    );
    expect(callPlan.edgeBatches[0]?.[0]?.callSiteSnippet).toBe('const first = 1;\ncall("\uFFFD");');
    expect(callPlan.edgeBatches[0]?.[0]?.callSiteSnippetStartLine).toBe(1);
    expect(callPlan.edgeBatches[0]?.[0]?.callSiteSnippetEndLine).toBe(2);
    expect(callPlan.edgeBatches[0]?.[0]?.callSiteSnippetTruncated).toBe(false);

    expectValidationReason(
      () =>
        prepareGraphPersistencePlan(
          REPO_ID,
          makeOutput(
            [f1, f2],
            [
              {
                sourceQualifiedName: f1.qualifiedName,
                targetQualifiedName: f2.qualifiedName,
                edgeType: 'CALLS',
                callSiteLine: 2,
                callSiteSnippet: 'call("\u0000")',
                callSiteSnippetStartLine: 2,
                callSiteSnippetEndLine: 2,
                callSiteSnippetTruncated: true,
              },
            ],
          ),
        ),
      'UNSAFE_TEXT_VALUE',
    );
  });

  it('rejects duplicate qualified names, missing/self/cyclic parents, invalid/duplicate edges, and inconsistent stats/metadata', () => {
    const f1 = makeFile('src/a.ts', null);
    expectValidationReason(
      () => prepareGraphPersistencePlan(REPO_ID, makeOutput([f1, f1])),
      'DUPLICATE_QUALIFIED_NAME',
    );

    expectValidationReason(
      () => prepareGraphPersistencePlan(REPO_ID, makeOutput([makeFile('src/a.ts', 'folder:nope')])),
      'MISSING_PARENT_NODE',
    );

    expectValidationReason(
      () =>
        prepareGraphPersistencePlan(REPO_ID, makeOutput([makeFile('src/a.ts', 'file:src/a.ts')])),
      'SELF_PARENT_NODE',
    );

    const cycA = makeFolder('a', 'folder:c');
    const cycB = makeFolder('b', 'folder:a');
    const cycC = makeFolder('c', 'folder:b');
    expectValidationReason(
      () => prepareGraphPersistencePlan(REPO_ID, makeOutput([cycA, cycB, cycC])),
      'PARENT_CYCLE_DETECTED',
    );

    // Mismatched stats rejected cleanly without echoing secrets
    expectValidationReason(
      () => prepareGraphPersistencePlan(REPO_ID, makeOutput([f1], [], { fileNodeCount: 99 })),
      'INVALID_GRAPH_STATS',
    );
    expectValidationReason(
      () => prepareGraphPersistencePlan(REPO_ID, makeOutput([f1], [], { discoveredFilesCount: 5 })),
      'INVALID_GRAPH_STATS',
    );
    // Unnormalized CR in snippet rejected
    expectValidationReason(
      () =>
        prepareGraphPersistencePlan(REPO_ID, makeOutput([makeFile('src/cr.ts', null, 'a\r\nb')])),
      'INVALID_NODE_METADATA',
    );

    const f2 = makeFile('src/b.ts', null);
    expectValidationReason(
      () =>
        prepareGraphPersistencePlan(
          REPO_ID,
          makeOutput(
            [f1],
            [
              {
                sourceQualifiedName: f1.qualifiedName,
                targetQualifiedName: 'file:src/missing.ts',
                edgeType: 'IMPORTS',
                callSiteLine: null,
                callSiteSnippet: null,
                callSiteSnippetStartLine: null,
                callSiteSnippetEndLine: null,
                callSiteSnippetTruncated: null,
              },
            ],
          ),
        ),
      'MISSING_EDGE_ENDPOINT',
    );

    expectValidationReason(
      () =>
        prepareGraphPersistencePlan(
          REPO_ID,
          makeOutput(
            [f1],
            [
              {
                sourceQualifiedName: f1.qualifiedName,
                targetQualifiedName: f1.qualifiedName,
                edgeType: 'IMPORTS',
                callSiteLine: null,
                callSiteSnippet: null,
                callSiteSnippetStartLine: null,
                callSiteSnippetEndLine: null,
                callSiteSnippetTruncated: null,
              },
            ],
          ),
        ),
      'SELF_IMPORT_EDGE',
    );

    const impEdge: ExtractedEdge = {
      sourceQualifiedName: f1.qualifiedName,
      targetQualifiedName: f2.qualifiedName,
      edgeType: 'IMPORTS',
      callSiteLine: null,
      callSiteSnippet: null,
      callSiteSnippetStartLine: null,
      callSiteSnippetEndLine: null,
      callSiteSnippetTruncated: null,
    };
    expectValidationReason(
      () => prepareGraphPersistencePlan(REPO_ID, makeOutput([f1, f2], [impEdge, impEdge])),
      'DUPLICATE_EDGE',
    );
  });

  it('orders children strictly after parents even when input is reversed and preallocates resolved UUIDs', () => {
    const root = makeFolder('src', null);
    const sub = makeFolder('src/nested', root.qualifiedName);
    const runSource = 'export function run() {\n  return run();\n}';
    const file = makeFile('src/nested/index.ts', sub.qualifiedName, runSource);
    const fn: ExtractedNode = {
      nodeType: 'function',
      name: 'run',
      qualifiedName: 'src/nested/index.ts::fn:run',
      filePath: 'src/nested/index.ts',
      parentQualifiedName: file.qualifiedName,
      isExported: true,
      startLine: 1,
      endLine: 3,
      contentHash: HASH_B,
      snippet: runSource,
      snippetStartLine: 1,
      snippetEndLine: 3,
      snippetTruncated: false,
    };

    const plan = prepareGraphPersistencePlan(
      randomUUID(),
      makeOutput(
        [fn, file, sub, root],
        [
          {
            sourceQualifiedName: fn.qualifiedName,
            targetQualifiedName: fn.qualifiedName,
            edgeType: 'CALLS',
            callSiteLine: 2,
            callSiteSnippet: runSource,
            callSiteSnippetStartLine: 1,
            callSiteSnippetEndLine: 3,
            callSiteSnippetTruncated: false,
          },
        ],
      ),
    );

    expect(plan.nodeCount).toBe(4);
    expect(plan.edgeCount).toBe(1);
    const flatNodes = plan.nodeBatches.flat();
    expect(flatNodes.map((n) => n.qualifiedName)).toEqual([
      root.qualifiedName,
      sub.qualifiedName,
      file.qualifiedName,
      fn.qualifiedName,
    ]);

    const seenIds = new Set<string>();
    for (const row of flatNodes) {
      expect(row.id).toBeDefined();
      if (row.parentNodeId !== null && row.parentNodeId !== undefined) {
        expect(seenIds.has(row.parentNodeId)).toBe(true);
      }
      if (row.id !== undefined) {
        seenIds.add(row.id);
      }
    }

    const edge = plan.edgeBatches.flat()[0];
    expect(edge?.sourceNodeId).toBe(flatNodes[3]?.id);
    expect(edge?.targetNodeId).toBe(flatNodes[3]?.id);
  });

  it('enforces row limits (200 / 500), strict 1 MiB byte budget, and rejects oversized singleton batches', () => {
    const manyNodes: ExtractedNode[] = Array.from({ length: 450 }, (_, i) =>
      i === 0
        ? makeFile('src/f0.ts', null, 'x', 'file:src/f0.ts', {
            endLine: 1_100,
            snippetTruncated: true,
          })
        : makeFile(`src/f${String(i)}.ts`, null, 'x'),
    );
    const manyEdges: ExtractedEdge[] = Array.from({ length: 1_100 }, (_, i) => ({
      sourceQualifiedName: manyNodes[0]?.qualifiedName ?? 'file:src/f0.ts',
      targetQualifiedName: manyNodes[1]?.qualifiedName ?? 'file:src/f1.ts',
      edgeType: 'CALLS',
      callSiteLine: i + 1,
      callSiteSnippet: 'call()',
      callSiteSnippetStartLine: i + 1,
      callSiteSnippetEndLine: i + 1,
      callSiteSnippetTruncated: true,
    }));

    const rowPlan = prepareGraphPersistencePlan(REPO_ID, makeOutput(manyNodes, manyEdges));
    expect(rowPlan.nodeBatches.map((b) => b.length)).toEqual([
      GRAPH_NODE_BATCH_MAX_ROWS,
      GRAPH_NODE_BATCH_MAX_ROWS,
      50,
    ]);
    expect(rowPlan.edgeBatches.map((b) => b.length)).toEqual([
      GRAPH_EDGE_BATCH_MAX_ROWS,
      GRAPH_EDGE_BATCH_MAX_ROWS,
      100,
    ]);

    const largeSnippet = 'x'.repeat(8_192);
    const heavyNodes: ExtractedNode[] = Array.from({ length: 200 }, (_, i) =>
      makeFile(`src/heavy-${String(i)}.ts`, null, largeSnippet),
    );
    const bytePlan = prepareGraphPersistencePlan(REPO_ID, makeOutput(heavyNodes));
    expect(bytePlan.nodeBatches.length).toBeGreaterThanOrEqual(2);
    expect(bytePlan.nodeBatches.flat()).toHaveLength(200);

    // Oversized singleton record exceeding maxBatchBytes MUST be rejected (not squeezed into a singleton batch)
    expectValidationReason(
      () =>
        prepareGraphPersistencePlan(
          REPO_ID,
          makeOutput([makeFile('src/singleton.ts', null, 'x'.repeat(2_048))]),
          { maxBatchBytes: 512 },
        ),
      'OVERSIZED_BATCH_RECORD',
    );

    // Caller cannot configure maxBatchBytes above the 1 MiB ceiling
    expect(() =>
      prepareGraphPersistencePlan(REPO_ID, makeOutput([]), {
        maxBatchBytes: GRAPH_BATCH_MAX_BYTES + 1,
      }),
    ).toThrow(/maxBatchBytes/);
  });

  it('validates parser counts against extraction inventory, computes exact fileCount/skippedFilesCount, and derives emptyJsTs from zero supported sources', () => {
    const persistedNow = new Date('2026-11-27T18:00:00.000Z');

    // 1. Genuinely empty JS/TS repo with unsupported files & an oversized config file
    const emptyCounts = resolvePublicationCounts(
      {
        supportedFilesCount: 0,
        skippedFilesCount: 3, // README.md + main.py + oversized package.json
        oversizedSupportedFilesCount: 0,
        oversizedSkippedFilesCount: 1,
      },
      makeOutput([]),
    );
    expect(emptyCounts).toEqual({
      fileCount: 0,
      skippedFilesCount: 3,
      extractedNotParsedCount: 0,
    });
    expect(
      isEmptyJsTsRepository({
        status: 'ready',
        fileCount: emptyCounts.fileCount,
        graphPersistedAt: persistedNow,
      }),
    ).toBe(true);

    // 2. All-oversized supported sources (0 extracted, 2 oversized supported sources + 1 README)
    const allOversized = resolvePublicationCounts(
      {
        supportedFilesCount: 0,
        skippedFilesCount: 3,
        oversizedSupportedFilesCount: 2,
        oversizedSkippedFilesCount: 2,
      },
      makeOutput([]),
    );
    expect(allOversized).toEqual({
      fileCount: 2,
      skippedFilesCount: 3,
      extractedNotParsedCount: 0,
    });
    expect(
      isEmptyJsTsRepository({
        status: 'ready',
        fileCount: allOversized.fileCount,
        graphPersistedAt: persistedNow,
      }),
    ).toBe(false);

    // 3. All-syntax-invalid supported sources (2 extracted, 2 syntax-invalid + 1 README)
    const allSyntaxInvalid = resolvePublicationCounts(
      {
        supportedFilesCount: 2,
        skippedFilesCount: 1,
        oversizedSupportedFilesCount: 0,
        oversizedSkippedFilesCount: 0,
      },
      makeOutput([], [], { discoveredFilesCount: 2, skippedSyntaxErrorFilesCount: 2 }),
    );
    expect(allSyntaxInvalid).toEqual({
      fileCount: 2,
      skippedFilesCount: 3,
      extractedNotParsedCount: 2,
    });
    expect(
      isEmptyJsTsRepository({
        status: 'ready',
        fileCount: allSyntaxInvalid.fileCount,
        graphPersistedAt: persistedNow,
      }),
    ).toBe(false);

    // 4. Mixed-source repo: 2 parsed + 1 syntax-invalid + 1 unreadable + 1 extractor-oversized .ts + 1 oversized config + 1 README
    const mixedOutput: AnalysisOutput = {
      ...makeOutput([makeFile('src/a.ts', null), makeFile('src/b.ts', null)], [], {
        discoveredFilesCount: 3,
        parsedFilesCount: 2,
        skippedSyntaxErrorFilesCount: 1,
      }),
      warnings: [
        {
          code: 'UNREADABLE_FILE',
          filePath: 'src/unreadable.ts',
          message: 'Permission denied',
        },
      ],
    };
    const mixedCounts = resolvePublicationCounts(
      {
        supportedFilesCount: 4, // a.ts + b.ts + broken.ts + unreadable.ts
        skippedFilesCount: 3, // README.md + oversized huge.ts + oversized package.json
        oversizedSupportedFilesCount: 1,
        oversizedSkippedFilesCount: 2,
      },
      mixedOutput,
    );
    expect(mixedCounts).toEqual({
      fileCount: 5, // 4 extracted + 1 oversized supported
      skippedFilesCount: 5, // 3 extraction skips + 2 extracted not parsed (broken + unreadable)
      extractedNotParsedCount: 2,
    });

    // 5. Rejects inconsistent parser/extraction counts instead of masking with Math.max()
    // Parser claims more files than extracted
    expectValidationReason(
      () =>
        resolvePublicationCounts(
          {
            supportedFilesCount: 1,
            skippedFilesCount: 0,
            oversizedSupportedFilesCount: 0,
          },
          makeOutput([makeFile('src/a.ts', null), makeFile('src/b.ts', null)]),
        ),
      'INVALID_GRAPH_STATS',
    );
    // Parser silently dropped extracted files without warnings or oversized counts
    expectValidationReason(
      () =>
        resolvePublicationCounts(
          {
            supportedFilesCount: 2,
            skippedFilesCount: 0,
            oversizedSupportedFilesCount: 0,
          },
          makeOutput([makeFile('src/a.ts', null)]),
        ),
      'INVALID_GRAPH_STATS',
    );
    // Impossible extraction subset bounds
    expectValidationReason(
      () =>
        resolvePublicationCounts(
          {
            supportedFilesCount: 0,
            skippedFilesCount: 1,
            oversizedSupportedFilesCount: 2,
            oversizedSkippedFilesCount: 1,
          },
          makeOutput([]),
        ),
      'INVALID_GRAPH_STATS',
    );
  });

  it('requires provenance v1, copies all node/edge provenance fields verbatim without mutating input, and rejects invalid provenance or file bounds (Batch 7.3A.2b.1)', () => {
    const tenLines = Array.from(
      { length: 10 },
      (_, idx) => `const line${String(idx + 1)} = ${String(idx + 1)};`,
    );
    const fileAText = tenLines.join('\n');
    const truncatedFileAPrefix = `${tenLines.slice(0, 3).join('\n')}\n`;
    const asymCallWindow = tenLines.slice(2, 7).join('\n'); // lines 3..7 around callSiteLine 6

    const folderNode = makeFolder('src', null);
    const fileANode: ExtractedNode = {
      nodeType: 'file',
      name: 'a.ts',
      qualifiedName: 'file:src/a.ts',
      filePath: 'src/a.ts',
      parentQualifiedName: folderNode.qualifiedName,
      isExported: false,
      startLine: 1,
      endLine: 10,
      contentHash: HASH_A,
      snippet: truncatedFileAPrefix,
      snippetStartLine: 1,
      snippetEndLine: 3,
      snippetTruncated: true,
    };
    const emptyFileNode: ExtractedNode = makeFile('src/empty.ts', folderNode.qualifiedName, '');
    const declCompleteNode: ExtractedNode = {
      nodeType: 'function',
      name: 'caller',
      qualifiedName: 'src/a.ts::fn:caller',
      filePath: 'src/a.ts',
      parentQualifiedName: fileANode.qualifiedName,
      isExported: true,
      startLine: 4,
      endLine: 7,
      contentHash: HASH_B,
      snippet: tenLines.slice(3, 7).join('\n'),
      snippetStartLine: 4,
      snippetEndLine: 7,
      snippetTruncated: false,
    };
    const emptyTruncatedDecl: ExtractedNode = {
      nodeType: 'symbol',
      name: 'ZERO_CAP',
      qualifiedName: 'src/a.ts::sym:ZERO_CAP',
      filePath: 'src/a.ts',
      parentQualifiedName: fileANode.qualifiedName,
      isExported: true,
      startLine: 9,
      endLine: 9,
      contentHash: HASH_B,
      snippet: '',
      snippetStartLine: null,
      snippetEndLine: null,
      snippetTruncated: true,
    };
    const classNode: ExtractedNode = {
      nodeType: 'class',
      name: 'Svc',
      qualifiedName: 'src/a.ts::class:Svc',
      filePath: 'src/a.ts',
      parentQualifiedName: fileANode.qualifiedName,
      isExported: true,
      startLine: 1,
      endLine: 3,
      contentHash: HASH_B,
      snippet: `${tenLines[0] ?? ''}\n`,
      snippetStartLine: 1,
      snippetEndLine: 1,
      snippetTruncated: true,
    };

    const importsEdge: ExtractedEdge = {
      sourceQualifiedName: fileANode.qualifiedName,
      targetQualifiedName: emptyFileNode.qualifiedName,
      edgeType: 'IMPORTS',
      callSiteLine: null,
      callSiteSnippet: null,
      callSiteSnippetStartLine: null,
      callSiteSnippetEndLine: null,
      callSiteSnippetTruncated: null,
    };
    const asymCallsEdge: ExtractedEdge = {
      sourceQualifiedName: declCompleteNode.qualifiedName,
      targetQualifiedName: classNode.qualifiedName,
      edgeType: 'CALLS',
      callSiteLine: 6,
      callSiteSnippet: asymCallWindow,
      callSiteSnippetStartLine: 3,
      callSiteSnippetEndLine: 7,
      callSiteSnippetTruncated: true,
    };
    const emptyCallsEdge: ExtractedEdge = {
      sourceQualifiedName: declCompleteNode.qualifiedName,
      targetQualifiedName: emptyTruncatedDecl.qualifiedName,
      edgeType: 'CALLS',
      callSiteLine: 7,
      callSiteSnippet: '',
      callSiteSnippetStartLine: null,
      callSiteSnippetEndLine: null,
      callSiteSnippetTruncated: true,
    };

    const validControl = makeOutput(
      [folderNode, fileANode, emptyFileNode, declCompleteNode, emptyTruncatedDecl, classNode],
      [importsEdge, asymCallsEdge, emptyCallsEdge],
    );
    const beforeSnapshot = JSON.stringify(validControl);

    // 1. Valid version-1 graph copies exact provenance values & preserves original input unmodified
    const plan = prepareGraphPersistencePlan(REPO_ID, validControl);
    expect(plan.graphProvenanceVersion).toBe(SNIPPET_PROVENANCE_VERSION);
    expect(JSON.stringify(validControl)).toBe(beforeSnapshot);
    expect(fileAText.split('\n')).toHaveLength(10);

    const nodesByQn = new Map(plan.nodeBatches.flat().map((n) => [n.qualifiedName, n]));
    expect(nodesByQn.get('folder:src')).toMatchObject({
      snippetStartLine: null,
      snippetEndLine: null,
      snippetTruncated: null,
    });
    expect(nodesByQn.get('file:src/a.ts')).toMatchObject({
      snippetStartLine: 1,
      snippetEndLine: 3,
      snippetTruncated: true,
    });
    expect(nodesByQn.get('file:src/empty.ts')).toMatchObject({
      snippet: '',
      snippetStartLine: null,
      snippetEndLine: null,
      snippetTruncated: false,
    });
    expect(nodesByQn.get('src/a.ts::fn:caller')).toMatchObject({
      snippetStartLine: 4,
      snippetEndLine: 7,
      snippetTruncated: false,
    });
    expect(nodesByQn.get('src/a.ts::sym:ZERO_CAP')).toMatchObject({
      snippet: '',
      snippetStartLine: null,
      snippetEndLine: null,
      snippetTruncated: true,
    });

    const flatEdges = plan.edgeBatches.flat();
    expect(flatEdges[0]).toMatchObject({
      edgeType: 'IMPORTS',
      callSiteSnippetStartLine: null,
      callSiteSnippetEndLine: null,
      callSiteSnippetTruncated: null,
    });
    expect(flatEdges[1]).toMatchObject({
      edgeType: 'CALLS',
      callSiteLine: 6,
      callSiteSnippetStartLine: 3,
      callSiteSnippetEndLine: 7,
      callSiteSnippetTruncated: true,
    });
    expect(flatEdges[2]).toMatchObject({
      edgeType: 'CALLS',
      callSiteLine: 7,
      callSiteSnippet: '',
      callSiteSnippetStartLine: null,
      callSiteSnippetEndLine: null,
      callSiteSnippetTruncated: true,
    });

    // 2. Empty graph with snippetProvenanceVersion: 1 succeeds
    const emptyPlan = prepareGraphPersistencePlan(REPO_ID, makeOutput([]));
    expect(emptyPlan.graphProvenanceVersion).toBe(1);
    expect(emptyPlan.nodeCount).toBe(0);
    expect(emptyPlan.edgeCount).toBe(0);

    // 3. Missing top-level version, unsupported version, and bypass attempt via validationLimits rejected
    const { snippetProvenanceVersion: _omitVer, ...missingVerOutput } = validControl;
    expectValidationReason(
      () => prepareGraphPersistencePlan(REPO_ID, missingVerOutput),
      'INVALID_SNIPPET_PROVENANCE',
    );
    expectValidationReason(
      () =>
        prepareGraphPersistencePlan(REPO_ID, missingVerOutput, {
          validationLimits: { requireSnippetProvenance: false },
        }),
      'INVALID_SNIPPET_PROVENANCE',
    );

    const unsupportedVerOutput: AnalysisOutput = { ...validControl };
    Object.defineProperty(unsupportedVerOutput, 'snippetProvenanceVersion', {
      value: 2,
      enumerable: true,
      configurable: true,
    });
    expectValidationReason(
      () => prepareGraphPersistencePlan(REPO_ID, unsupportedVerOutput),
      'INVALID_SNIPPET_PROVENANCE',
    );

    // 4. Missing or partial row provenance rejected (folder, node, IMPORTS, CALLS)
    const { snippetTruncated: _omitTrunc, ...nodeMissingTrunc } = declCompleteNode;
    expectValidationReason(
      () =>
        prepareGraphPersistencePlan(REPO_ID, {
          ...validControl,
          nodes: validControl.nodes.map((n) =>
            n.qualifiedName === declCompleteNode.qualifiedName ? nodeMissingTrunc : n,
          ),
        }),
      'INVALID_SNIPPET_PROVENANCE',
    );
    expectValidationReason(
      () =>
        prepareGraphPersistencePlan(REPO_ID, {
          ...validControl,
          nodes: validControl.nodes.map((n) =>
            n.nodeType === 'folder' ? { ...n, snippetTruncated: false } : n,
          ),
        }),
      'INVALID_SNIPPET_PROVENANCE',
    );
    expectValidationReason(
      () =>
        prepareGraphPersistencePlan(REPO_ID, {
          ...validControl,
          edges: validControl.edges.map((e) =>
            e.edgeType === 'IMPORTS' ? { ...e, callSiteSnippetTruncated: false } : e,
          ),
        }),
      'INVALID_SNIPPET_PROVENANCE',
    );
    const { callSiteSnippetEndLine: _omitCallEnd, ...callMissingEnd } = asymCallsEdge;
    expectValidationReason(
      () =>
        prepareGraphPersistencePlan(REPO_ID, {
          ...validControl,
          edges: [importsEdge, callMissingEnd, emptyCallsEdge],
        }),
      'INVALID_SNIPPET_PROVENANCE',
    );

    // 5. Inconsistent represented line count, CALLS range excluding anchor, and >±5 context window rejected
    expectValidationReason(
      () =>
        prepareGraphPersistencePlan(REPO_ID, {
          ...validControl,
          nodes: validControl.nodes.map((n) =>
            n.qualifiedName === declCompleteNode.qualifiedName ? { ...n, snippetEndLine: 6 } : n,
          ),
        }),
      'INVALID_SNIPPET_PROVENANCE',
    );
    expectValidationReason(
      () =>
        prepareGraphPersistencePlan(REPO_ID, {
          ...validControl,
          edges: [
            importsEdge,
            {
              ...asymCallsEdge,
              callSiteLine: 8, // outside 3..7
            },
            emptyCallsEdge,
          ],
        }),
      'INVALID_SNIPPET_PROVENANCE',
    );
    expectValidationReason(
      () =>
        prepareGraphPersistencePlan(REPO_ID, {
          ...validControl,
          edges: [
            importsEdge,
            {
              ...asymCallsEdge,
              callSiteLine: 7,
              callSiteSnippet: tenLines.slice(0, 7).join('\n'),
              callSiteSnippetStartLine: 1, // 7 - 1 = 6 > 5
              callSiteSnippetEndLine: 7,
              callSiteSnippetTruncated: true,
            },
            emptyCallsEdge,
          ],
        }),
      'INVALID_SNIPPET_PROVENANCE',
    );

    // 6. Narrow persistence-specific file startLine === 1 invariant & PostgreSQL 32-bit int overflow
    const badFileStart: ExtractedNode = {
      ...emptyFileNode,
      startLine: 2,
      endLine: 2,
      snippet: 'const x = 1;',
      snippetStartLine: 2,
      snippetEndLine: 2,
      snippetTruncated: false,
    };
    expectValidationReason(
      () => prepareGraphPersistencePlan(REPO_ID, makeOutput([folderNode, badFileStart])),
      'INVALID_NODE_METADATA',
    );
    const pgIntOverflow = 2_147_483_648;
    const overflowDecl: ExtractedNode = {
      ...declCompleteNode,
      snippetEndLine: pgIntOverflow,
    };
    expectValidationReason(
      () =>
        prepareGraphPersistencePlan(REPO_ID, {
          ...validControl,
          nodes: validControl.nodes.map((n) =>
            n.qualifiedName === declCompleteNode.qualifiedName ? overflowDecl : n,
          ),
        }),
      'INVALID_SNIPPET_PROVENANCE',
    );
  });
});
