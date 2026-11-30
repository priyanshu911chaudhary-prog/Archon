import { describe, expect, it } from 'vitest';
import {
  ANALYSIS_WARNING_CODES,
  ARCHON_APP_NAME,
  ARCHON_VERSION,
  CORE_ANALYSIS_ERROR_CODES,
  CORE_ENGINE_ID,
  EDGE_TYPES,
  MAX_WARNING_MESSAGE_CHARS,
  NODE_TYPES,
  SNIPPET_PROVENANCE_VERSION,
  analysisOutputSchema,
  validateAnalysisGraph,
  type AnalysisOutput,
  type ExtractedEdge,
  type ExtractedNode,
} from './index.js';

const VALID_SHA256 = 'a'.repeat(64);

function makeEmptyOutput(): AnalysisOutput {
  return {
    nodes: [],
    edges: [],
    warnings: [],
    stats: {
      discoveredFilesCount: 0,
      parsedFilesCount: 0,
      skippedSyntaxErrorFilesCount: 0,
      skippedOversizedFilesCount: 0,
      configFilesCount: 0,
      folderNodeCount: 0,
      fileNodeCount: 0,
      functionNodeCount: 0,
      classNodeCount: 0,
      symbolNodeCount: 0,
      importsEdgeCount: 0,
      callsEdgeCount: 0,
      totalBytesRead: 0,
      truncatedWarningsCount: 0,
    },
  };
}

function makeValidGraph(): AnalysisOutput {
  const nodes: readonly ExtractedNode[] = [
    {
      nodeType: 'folder',
      name: 'src',
      qualifiedName: 'folder:src',
      filePath: 'src',
      parentQualifiedName: null,
      isExported: false,
      startLine: null,
      endLine: null,
      contentHash: null,
      snippet: null,
    },
    {
      nodeType: 'file',
      name: 'a.ts',
      qualifiedName: 'file:src/a.ts',
      filePath: 'src/a.ts',
      parentQualifiedName: 'folder:src',
      isExported: false,
      startLine: 1,
      endLine: 5,
      contentHash: VALID_SHA256,
      snippet: '',
    },
    {
      nodeType: 'file',
      name: 'b.ts',
      qualifiedName: 'file:src/b.ts',
      filePath: 'src/b.ts',
      parentQualifiedName: 'folder:src',
      isExported: false,
      startLine: 1,
      endLine: 3,
      contentHash: VALID_SHA256,
      snippet: 'export const x = 1;',
    },
    {
      nodeType: 'function',
      name: 'recurse',
      qualifiedName: 'src/a.ts::fn:recurse',
      filePath: 'src/a.ts',
      parentQualifiedName: 'file:src/a.ts',
      isExported: true,
      startLine: 2,
      endLine: 5,
      contentHash: VALID_SHA256,
      snippet: '',
    },
  ];
  const edges: readonly ExtractedEdge[] = [
    {
      sourceQualifiedName: 'file:src/a.ts',
      targetQualifiedName: 'file:src/b.ts',
      edgeType: 'IMPORTS',
      callSiteLine: null,
      callSiteSnippet: null,
    },
    {
      sourceQualifiedName: 'src/a.ts::fn:recurse',
      targetQualifiedName: 'src/a.ts::fn:recurse',
      edgeType: 'CALLS',
      callSiteLine: 4,
      callSiteSnippet: '',
    },
  ];
  return {
    nodes,
    edges,
    warnings: [
      {
        code: 'SYNTAX_ERROR',
        filePath: 'src/broken.ts',
        message: 'Syntax error at line 1',
        line: 1,
      },
      {
        code: 'INVALID_TSCONFIG',
        filePath: 'tsconfig.json',
        message: 'Ignored invalid tsconfig',
      },
    ],
    stats: {
      discoveredFilesCount: 3,
      parsedFilesCount: 2,
      skippedSyntaxErrorFilesCount: 1,
      skippedOversizedFilesCount: 0,
      configFilesCount: 1,
      folderNodeCount: 1,
      fileNodeCount: 2,
      functionNodeCount: 1,
      classNodeCount: 0,
      symbolNodeCount: 0,
      importsEdgeCount: 1,
      callsEdgeCount: 1,
      totalBytesRead: 120,
      truncatedWarningsCount: 0,
    },
  };
}

describe('analysis-contracts (shared graph DTOs & semantic validation)', () => {
  it('preserves exact CORE_ENGINE_ID, ARCHON_APP_NAME, ARCHON_VERSION, and enum constants', () => {
    expect(CORE_ENGINE_ID).toBe('archon-core');
    expect(ARCHON_APP_NAME.length).toBeGreaterThan(0);
    expect(ARCHON_VERSION.length).toBeGreaterThan(0);
    expect(NODE_TYPES).toEqual(['folder', 'file', 'function', 'class', 'symbol']);
    expect(EDGE_TYPES).toEqual(['IMPORTS', 'CALLS']);
    expect(ANALYSIS_WARNING_CODES).toEqual([
      'SYNTAX_ERROR',
      'UNREADABLE_FILE',
      'UNSAFE_SYMLINK_SKIPPED',
      'OVERSIZED_FILE_SKIPPED',
      'INVALID_TSCONFIG',
      'TSCONFIG_TRAVERSAL_IGNORED',
      'TSCONFIG_CIRCULAR_EXTENDS',
      'TSCONFIG_EXTENDS_DEPTH_EXCEEDED',
      'CONFIG_LIMIT_EXCEEDED',
    ]);
    expect(CORE_ANALYSIS_ERROR_CODES).toEqual([
      'INVALID_WORKSPACE',
      'PATH_TRAVERSAL_REJECTED',
      'FILE_LIMIT_EXCEEDED',
      'SIZE_LIMIT_EXCEEDED',
    ]);
  });

  it('accepts valid graphs with empty snippets, nullable folder fields, optional warning line, and recursive CALLS self-edges', () => {
    const valid = makeValidGraph();
    expect(analysisOutputSchema.safeParse(valid).success).toBe(true);
    expect(validateAnalysisGraph(valid)).toEqual({ valid: true, violations: [] });
  });

  it('accepts an empty graph with zero counts cleanly', () => {
    const empty = makeEmptyOutput();
    expect(analysisOutputSchema.safeParse(empty).success).toBe(true);
    expect(validateAnalysisGraph(empty)).toEqual({ valid: true, violations: [] });
  });

  it('rejects invalid node/edge/warning kinds, missing fields, and unexpected extra properties', () => {
    const base = makeValidGraph();

    expect(
      analysisOutputSchema.safeParse({
        ...base,
        extraRootField: true,
      }).success,
    ).toBe(false);

    expect(
      analysisOutputSchema.safeParse({
        ...base,
        nodes: [{ ...base.nodes[0], nodeType: 'interface' }],
      }).success,
    ).toBe(false);

    expect(
      analysisOutputSchema.safeParse({
        ...base,
        edges: [{ ...base.edges[0], edgeType: 'EXTENDS' }],
      }).success,
    ).toBe(false);

    expect(
      analysisOutputSchema.safeParse({
        ...base,
        warnings: [{ code: 'TSCONFIG_ERROR', filePath: 'tsconfig.json', message: 'bad' }],
      }).success,
    ).toBe(false);

    expect(
      analysisOutputSchema.safeParse({
        ...base,
        warnings: [
          {
            code: 'SYNTAX_ERROR',
            filePath: 'src/a.ts',
            message: 'x'.repeat(MAX_WARNING_MESSAGE_CHARS + 1),
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('detects missing parent/edge references, self-imports, duplicate edges, and bad metadata in validateAnalysisGraph', () => {
    const base = makeValidGraph();
    const impEdge = base.edges[0];
    const callEdge = base.edges[1];
    if (impEdge === undefined || callEdge === undefined) {
      throw new Error('Expected fixture edges.');
    }

    // Missing parentQualifiedName
    const missingParent: AnalysisOutput = {
      ...base,
      nodes: base.nodes.map((n) =>
        n.qualifiedName === 'file:src/a.ts' ? { ...n, parentQualifiedName: 'folder:missing' } : n,
      ),
    };
    expect(validateAnalysisGraph(missingParent).valid).toBe(false);

    // Missing edge endpoint
    const missingEndpoint: AnalysisOutput = {
      ...base,
      edges: [
        ...base.edges,
        {
          sourceQualifiedName: 'file:src/a.ts',
          targetQualifiedName: 'file:src/nonexistent.ts',
          edgeType: 'IMPORTS',
          callSiteLine: null,
          callSiteSnippet: null,
        },
      ],
      stats: { ...base.stats, importsEdgeCount: 2 },
    };
    expect(validateAnalysisGraph(missingEndpoint).valid).toBe(false);

    // Self-import rejected (while recursive CALLS self-edge remains valid)
    const selfImport: AnalysisOutput = {
      ...base,
      edges: [
        {
          sourceQualifiedName: 'file:src/a.ts',
          targetQualifiedName: 'file:src/a.ts',
          edgeType: 'IMPORTS',
          callSiteLine: null,
          callSiteSnippet: null,
        },
        callEdge,
      ],
    };
    expect(validateAnalysisGraph(selfImport).valid).toBe(false);

    // Duplicate CALLS edge on same line rejected
    const dupCall: AnalysisOutput = {
      ...base,
      edges: [impEdge, callEdge, callEdge],
      stats: { ...base.stats, callsEdgeCount: 2 },
    };
    expect(validateAnalysisGraph(dupCall).valid).toBe(false);
  });

  it('detects inconsistent per-type node/edge counts and over-cap snippets in validateAnalysisGraph', () => {
    const base = makeValidGraph();
    const impEdge = base.edges[0];
    const callEdge = base.edges[1];
    if (impEdge === undefined || callEdge === undefined) {
      throw new Error('Expected fixture edges.');
    }

    const wrongCounts: AnalysisOutput = {
      ...base,
      stats: { ...base.stats, functionNodeCount: 99 },
    };
    expect(validateAnalysisGraph(wrongCounts).valid).toBe(false);

    const wrongParsedSum: AnalysisOutput = {
      ...base,
      stats: { ...base.stats, discoveredFilesCount: 10 },
    };
    expect(validateAnalysisGraph(wrongParsedSum).valid).toBe(false);

    const overCapCallSnippet: AnalysisOutput = {
      ...base,
      edges: [
        impEdge,
        {
          ...callEdge,
          callSiteSnippet: 'x'.repeat(25),
        },
      ],
    };
    expect(validateAnalysisGraph(overCapCallSnippet, { maxCallSiteSnippetChars: 20 }).valid).toBe(
      false,
    );
  });

  it('enforces all-or-nothing snippetProvenanceVersion=1 invariants while preserving legacy compatibility', () => {
    function requireFixture<T>(value: T | undefined): T {
      if (value === undefined) {
        throw new Error('Required graph fixture entry is missing.');
      }
      return value;
    }

    const fileALines: readonly string[] = [
      "import { helper } from './b';",
      'export function run(n: number) {',
      '  const a = 1;',
      '  const b = 2;',
      '  const c = 3;',
      '  const d = 4;',
      '  if (n <= 0) return helper();',
      '  return run(n - 1);',
      '  // tail 1',
      '  // tail 2',
      '}',
    ];
    // 11 content lines + trailing LF -> 12 physical lines (line 12 is empty EOF slot)
    const fileASnippet = `${fileALines.join('\n')}\n`;
    const runDeclSnippet = fileALines.slice(1, 11).join('\n');
    const fileBSnippet = 'export function helper() { return 1; }';
    // Complete intended ±5 window around line 8 in 12-line file is lines 3..12 (includes empty EOF slot 12)
    const callLine8CompleteWindow = `${fileALines.slice(2, 11).join('\n')}\n`;

    function makeValidVersionedGraph(): AnalysisOutput {
      const nodes: readonly ExtractedNode[] = [
        {
          nodeType: 'folder',
          name: 'src',
          qualifiedName: 'folder:src',
          filePath: 'src',
          parentQualifiedName: null,
          isExported: false,
          startLine: null,
          endLine: null,
          contentHash: null,
          snippet: null,
          snippetStartLine: null,
          snippetEndLine: null,
          snippetTruncated: null,
        },
        {
          nodeType: 'file',
          name: 'a.ts',
          qualifiedName: 'file:src/a.ts',
          filePath: 'src/a.ts',
          parentQualifiedName: 'folder:src',
          isExported: false,
          startLine: 1,
          endLine: 12,
          contentHash: VALID_SHA256,
          snippet: fileASnippet,
          snippetStartLine: 1,
          snippetEndLine: 11,
          snippetTruncated: false,
        },
        {
          nodeType: 'file',
          name: 'b.ts',
          qualifiedName: 'file:src/b.ts',
          filePath: 'src/b.ts',
          parentQualifiedName: 'folder:src',
          isExported: false,
          startLine: 1,
          endLine: 1,
          contentHash: VALID_SHA256,
          snippet: fileBSnippet,
          snippetStartLine: 1,
          snippetEndLine: 1,
          snippetTruncated: false,
        },
        {
          nodeType: 'function',
          name: 'run',
          qualifiedName: 'src/a.ts::fn:run',
          filePath: 'src/a.ts',
          parentQualifiedName: 'file:src/a.ts',
          isExported: true,
          startLine: 2,
          endLine: 11,
          contentHash: VALID_SHA256,
          snippet: runDeclSnippet,
          snippetStartLine: 2,
          snippetEndLine: 11,
          snippetTruncated: false,
        },
      ];
      const edges: readonly ExtractedEdge[] = [
        {
          sourceQualifiedName: 'file:src/a.ts',
          targetQualifiedName: 'file:src/b.ts',
          edgeType: 'IMPORTS',
          callSiteLine: null,
          callSiteSnippet: null,
          callSiteSnippetStartLine: null,
          callSiteSnippetEndLine: null,
          callSiteSnippetTruncated: null,
        },
        {
          sourceQualifiedName: 'src/a.ts::fn:run',
          targetQualifiedName: 'src/a.ts::fn:run',
          edgeType: 'CALLS',
          callSiteLine: 8,
          callSiteSnippet: callLine8CompleteWindow,
          callSiteSnippetStartLine: 3,
          callSiteSnippetEndLine: 12,
          callSiteSnippetTruncated: false,
        },
      ];
      return {
        snippetProvenanceVersion: SNIPPET_PROVENANCE_VERSION,
        nodes,
        edges,
        warnings: [],
        stats: {
          discoveredFilesCount: 2,
          parsedFilesCount: 2,
          skippedSyntaxErrorFilesCount: 0,
          skippedOversizedFilesCount: 0,
          configFilesCount: 0,
          folderNodeCount: 1,
          fileNodeCount: 2,
          functionNodeCount: 1,
          classNodeCount: 0,
          symbolNodeCount: 0,
          importsEdgeCount: 1,
          callsEdgeCount: 1,
          totalBytesRead: 200,
          truncatedWarningsCount: 0,
        },
      };
    }

    // Legacy compatibility (no provenance marker, no provenance properties)
    const legacy = makeValidGraph();
    expect(validateAnalysisGraph(legacy)).toEqual({ valid: true, violations: [] });
    expect(validateAnalysisGraph(legacy, { requireSnippetProvenance: true }).valid).toBe(false);

    // Empty versioned graph with marker passes both schema and requireSnippetProvenance
    const emptyV1: AnalysisOutput = {
      ...makeEmptyOutput(),
      snippetProvenanceVersion: SNIPPET_PROVENANCE_VERSION,
    };
    expect(analysisOutputSchema.safeParse(emptyV1).success).toBe(true);
    expect(validateAnalysisGraph(emptyV1, { requireSnippetProvenance: true })).toEqual({
      valid: true,
      violations: [],
    });

    // Valid control v1 graph (covers single-line file without LF, multiline file with trailing LF EOF slot,
    // complete declaration, IMPORTS null provenance, and EOF-bounded complete CALLS window)
    const validV1 = makeValidVersionedGraph();
    expect(analysisOutputSchema.safeParse(validV1).success).toBe(true);
    expect(validateAnalysisGraph(validV1, { requireSnippetProvenance: true })).toEqual({
      valid: true,
      violations: [],
    });

    // Unsupported version rejected in both schema and semantic validator (no casts)
    expect(
      analysisOutputSchema.safeParse({ ...validV1, snippetProvenanceVersion: 2 }).success,
    ).toBe(false);
    const badVersionGraph: AnalysisOutput = { ...validV1 };
    Object.defineProperty(badVersionGraph, 'snippetProvenanceVersion', {
      value: 2,
      enumerable: true,
      configurable: true,
    });
    expect(validateAnalysisGraph(badVersionGraph).valid).toBe(false);

    // Legacy output supplying row provenance rejected; v1 missing row provenance rejected
    expect(
      validateAnalysisGraph({
        ...legacy,
        nodes: [
          { ...requireFixture(legacy.nodes[0]), snippetStartLine: null },
          ...legacy.nodes.slice(1),
        ],
      }).valid,
    ).toBe(false);
    expect(
      validateAnalysisGraph({
        ...validV1,
        nodes: [{ ...requireFixture(legacy.nodes[0]) }, ...validV1.nodes.slice(1)],
      }).valid,
    ).toBe(false);

    // Folder & IMPORTS non-null provenance rejected; empty snippet with non-null coords rejected
    expect(
      validateAnalysisGraph({
        ...validV1,
        nodes: [
          { ...requireFixture(validV1.nodes[0]), snippetTruncated: false },
          ...validV1.nodes.slice(1),
        ],
      }).valid,
    ).toBe(false);
    expect(
      validateAnalysisGraph({
        ...validV1,
        edges: [
          { ...requireFixture(validV1.edges[0]), callSiteSnippetTruncated: false },
          requireFixture(validV1.edges[1]),
        ],
      }).valid,
    ).toBe(false);
    expect(
      validateAnalysisGraph({
        ...validV1,
        nodes: [
          requireFixture(validV1.nodes[0]),
          requireFixture(validV1.nodes[1]),
          {
            ...requireFixture(validV1.nodes[2]),
            snippet: '',
            snippetStartLine: 1,
            snippetEndLine: 1,
            snippetTruncated: true,
          },
          requireFixture(validV1.nodes[3]),
        ],
      }).valid,
    ).toBe(false);

    // Mismatched node represented lines, anchor outside snippet, and mismatched CALLS line slots rejected
    expect(
      validateAnalysisGraph({
        ...validV1,
        nodes: [
          requireFixture(validV1.nodes[0]),
          requireFixture(validV1.nodes[1]),
          { ...requireFixture(validV1.nodes[2]), endLine: 2, snippetEndLine: 2 },
          requireFixture(validV1.nodes[3]),
        ],
      }).valid,
    ).toBe(false);
    expect(
      validateAnalysisGraph({
        ...validV1,
        edges: [
          requireFixture(validV1.edges[0]),
          {
            ...requireFixture(validV1.edges[1]),
            callSiteSnippet: 'a\nb',
            callSiteSnippetStartLine: 9,
            callSiteSnippetEndLine: 10,
            callSiteSnippetTruncated: true,
          },
        ],
      }).valid,
    ).toBe(false);
    expect(
      validateAnalysisGraph({
        ...validV1,
        edges: [
          requireFixture(validV1.edges[0]),
          {
            ...requireFixture(validV1.edges[1]),
            callSiteSnippet: 'line8();\n',
            callSiteSnippetStartLine: 8,
            callSiteSnippetEndLine: 8, // 2 LF-separated slots vs 1-line span
            callSiteSnippetTruncated: true,
          },
        ],
      }).valid,
    ).toBe(false);
  });

  it('enforces file/declaration truncation consistency, CALLS source-file bounds, and ±5 context-window bounds (Batch 7.3A.1a.5)', () => {
    function requireNode(nodes: readonly ExtractedNode[], qn: string): ExtractedNode {
      const match = nodes.find((n) => n.qualifiedName === qn);
      if (match === undefined) {
        throw new Error(`Missing test node ${qn}`);
      }
      return match;
    }

    const lines15: readonly string[] = Array.from({ length: 15 }, (_, idx) => {
      const lineNo = idx + 1;
      if (lineNo === 1) return "import { helper } from './b';";
      if (lineNo === 2) return 'export function topCaller() { return helper(); }';
      if (lineNo === 8) return 'export function midCaller() { return helper(); }';
      return `const line${String(lineNo)} = ${String(lineNo)};`;
    });

    function makeHardeningControl(): AnalysisOutput {
      const nodes: readonly ExtractedNode[] = [
        {
          nodeType: 'folder',
          name: 'src',
          qualifiedName: 'folder:src',
          filePath: 'src',
          parentQualifiedName: null,
          isExported: false,
          startLine: null,
          endLine: null,
          contentHash: null,
          snippet: null,
          snippetStartLine: null,
          snippetEndLine: null,
          snippetTruncated: null,
        },
        {
          nodeType: 'file',
          name: 'a.ts',
          qualifiedName: 'file:src/a.ts',
          filePath: 'src/a.ts',
          parentQualifiedName: 'folder:src',
          isExported: false,
          startLine: 1,
          endLine: 15,
          contentHash: VALID_SHA256,
          snippet: lines15.join('\n'),
          snippetStartLine: 1,
          snippetEndLine: 15,
          snippetTruncated: false,
        },
        {
          nodeType: 'file',
          name: 'b.ts',
          qualifiedName: 'file:src/b.ts',
          filePath: 'src/b.ts',
          parentQualifiedName: 'folder:src',
          isExported: false,
          startLine: 1,
          endLine: 1,
          contentHash: VALID_SHA256,
          snippet: 'export function helper() { return 1; }',
          snippetStartLine: 1,
          snippetEndLine: 1,
          snippetTruncated: false,
        },
        {
          nodeType: 'function',
          name: 'topCaller',
          qualifiedName: 'src/a.ts::fn:topCaller',
          filePath: 'src/a.ts',
          parentQualifiedName: 'file:src/a.ts',
          isExported: true,
          startLine: 2,
          endLine: 2,
          contentHash: VALID_SHA256,
          snippet: lines15[1] ?? '',
          snippetStartLine: 2,
          snippetEndLine: 2,
          snippetTruncated: false,
        },
        {
          nodeType: 'function',
          name: 'midCaller',
          qualifiedName: 'src/a.ts::fn:midCaller',
          filePath: 'src/a.ts',
          parentQualifiedName: 'file:src/a.ts',
          isExported: true,
          startLine: 8,
          endLine: 8,
          contentHash: VALID_SHA256,
          snippet: lines15[7] ?? '',
          snippetStartLine: 8,
          snippetEndLine: 8,
          snippetTruncated: false,
        },
        {
          nodeType: 'function',
          name: 'helper',
          qualifiedName: 'src/b.ts::fn:helper',
          filePath: 'src/b.ts',
          parentQualifiedName: 'file:src/b.ts',
          isExported: true,
          startLine: 1,
          endLine: 1,
          contentHash: VALID_SHA256,
          snippet: 'export function helper() { return 1; }',
          snippetStartLine: 1,
          snippetEndLine: 1,
          snippetTruncated: false,
        },
      ];
      const edges: readonly ExtractedEdge[] = [
        {
          sourceQualifiedName: 'src/a.ts::fn:topCaller',
          targetQualifiedName: 'src/b.ts::fn:helper',
          edgeType: 'CALLS',
          callSiteLine: 2,
          // Complete BOF-bounded window (lines 1..7) extending outside 1-line topCaller declaration
          callSiteSnippet: lines15.slice(0, 7).join('\n'),
          callSiteSnippetStartLine: 1,
          callSiteSnippetEndLine: 7,
          callSiteSnippetTruncated: false,
        },
        {
          sourceQualifiedName: 'src/a.ts::fn:midCaller',
          targetQualifiedName: 'src/b.ts::fn:helper',
          edgeType: 'CALLS',
          callSiteLine: 8,
          // Complete ±5 interior window (lines 3..13)
          callSiteSnippet: lines15.slice(2, 13).join('\n'),
          callSiteSnippetStartLine: 3,
          callSiteSnippetEndLine: 13,
          callSiteSnippetTruncated: false,
        },
      ];
      return {
        snippetProvenanceVersion: SNIPPET_PROVENANCE_VERSION,
        nodes,
        edges,
        warnings: [],
        stats: {
          discoveredFilesCount: 2,
          parsedFilesCount: 2,
          skippedSyntaxErrorFilesCount: 0,
          skippedOversizedFilesCount: 0,
          configFilesCount: 0,
          folderNodeCount: 1,
          fileNodeCount: 2,
          functionNodeCount: 3,
          classNodeCount: 0,
          symbolNodeCount: 0,
          importsEdgeCount: 0,
          callsEdgeCount: 2,
          totalBytesRead: 300,
          truncatedWarningsCount: 0,
        },
      };
    }

    function makeSingleFileOutput(fileNode: ExtractedNode): AnalysisOutput {
      return {
        snippetProvenanceVersion: SNIPPET_PROVENANCE_VERSION,
        nodes: [
          {
            ...fileNode,
            qualifiedName: `file:${fileNode.name}`,
            filePath: fileNode.name,
            parentQualifiedName: null,
          },
        ],
        edges: [],
        warnings: [],
        stats: {
          discoveredFilesCount: 1,
          parsedFilesCount: 1,
          skippedSyntaxErrorFilesCount: 0,
          skippedOversizedFilesCount: 0,
          configFilesCount: 0,
          folderNodeCount: 0,
          fileNodeCount: 1,
          functionNodeCount: 0,
          classNodeCount: 0,
          symbolNodeCount: 0,
          importsEdgeCount: 0,
          callsEdgeCount: 0,
          totalBytesRead: 10,
          truncatedWarningsCount: 0,
        },
      };
    }

    // Control passes
    const control = makeHardeningControl();
    expect(validateAnalysisGraph(control, { requireSnippetProvenance: true })).toEqual({
      valid: true,
      violations: [],
    });

    // 1-5: File positive controls (single-line no LF, multiline trailing LF, genuinely empty, newline-only, truncated ending on LF)
    const baseFile = requireNode(control.nodes, 'file:src/b.ts');
    expect(
      validateAnalysisGraph(makeSingleFileOutput(baseFile), {
        requireSnippetProvenance: true,
      }),
    ).toEqual({ valid: true, violations: [] });

    expect(
      validateAnalysisGraph(
        makeSingleFileOutput({
          ...baseFile,
          startLine: 1,
          endLine: 1,
          snippet: '',
          snippetStartLine: null,
          snippetEndLine: null,
          snippetTruncated: false,
        }),
        { requireSnippetProvenance: true },
      ),
    ).toEqual({ valid: true, violations: [] });

    expect(
      validateAnalysisGraph(
        makeSingleFileOutput({
          ...baseFile,
          startLine: 1,
          endLine: 3,
          snippet: '\n\n',
          snippetStartLine: 1,
          snippetEndLine: 2,
          snippetTruncated: false,
        }),
        { requireSnippetProvenance: true },
      ),
    ).toEqual({ valid: true, violations: [] });

    expect(
      validateAnalysisGraph(
        makeSingleFileOutput({
          ...baseFile,
          startLine: 1,
          endLine: 5,
          snippet: 'const a = 1;\nconst b = 2;\n',
          snippetStartLine: 1,
          snippetEndLine: 2,
          snippetTruncated: true,
        }),
        { requireSnippetProvenance: true },
      ),
    ).toEqual({ valid: true, violations: [] });

    // 6: Invalid complete files claiming unseen physical lines.
    // Assert the exact provenance violation, not an unrelated graph error.
    expect(
      validateAnalysisGraph(
        makeSingleFileOutput({
          ...baseFile,
          startLine: 1,
          endLine: 3,
          snippet: 'export const x = 1;',
          snippetStartLine: 1,
          snippetEndLine: 1,
          snippetTruncated: false,
        }),
      ),
    ).toEqual({
      valid: false,
      violations: [
        'Complete file node "file:b.ts" endLine (3) is inconsistent with snippetEndLine (1).',
      ],
    });

    expect(
      validateAnalysisGraph(
        makeSingleFileOutput({
          ...baseFile,
          startLine: 1,
          endLine: 5,
          snippet: '',
          snippetStartLine: null,
          snippetEndLine: null,
          snippetTruncated: false,
        }),
      ),
    ).toEqual({
      valid: false,
      violations: [
        'Empty untruncated file node "file:b.ts" must have startLine=1 and endLine=1 (found 1..5).',
      ],
    });

    expect(
      validateAnalysisGraph(
        makeSingleFileOutput({
          ...baseFile,
          startLine: 1,
          endLine: 1,
          snippet: 'export const x = 1;\n',
          snippetStartLine: 1,
          snippetEndLine: 1,
          snippetTruncated: false,
        }),
      ),
    ).toEqual({
      valid: false,
      violations: [
        'Complete file node "file:b.ts" endLine (1) is inconsistent with snippetEndLine (1) plus trailing LF EOF slot.',
      ],
    });

    // 7: Invalid complete declaration claiming unseen lines (including refusing file EOF-slot adjustment on declarations)
    const midFn = requireNode(control.nodes, 'src/a.ts::fn:midCaller');
    expect(
      validateAnalysisGraph({
        ...control,
        nodes: control.nodes.map((n) =>
          n.qualifiedName === midFn.qualifiedName
            ? {
                ...n,
                startLine: 8,
                endLine: 10,
                snippet: 'export function midCaller() {\n  return helper();',
                snippetStartLine: 8,
                snippetEndLine: 9,
                snippetTruncated: false,
              }
            : n,
        ),
      }).valid,
    ).toBe(false);
    expect(
      validateAnalysisGraph({
        ...control,
        nodes: control.nodes.map((n) =>
          n.qualifiedName === midFn.qualifiedName
            ? {
                ...n,
                startLine: 8,
                endLine: 9,
                snippet: 'export function midCaller() {}\n',
                snippetStartLine: 8,
                snippetEndLine: 8,
                snippetTruncated: false,
              }
            : n,
        ),
      }).valid,
    ).toBe(false);

    // 8-11: Valid CALLS variants (asymmetric truncated, center-line clipped, 1-line complete-bounds truncated, empty truncated with in-range anchor)
    const midEdge = control.edges[1];
    const topEdge = control.edges[0];
    if (midEdge === undefined || topEdge === undefined) {
      throw new Error('Expected control CALLS edges');
    }

    // Asymmetric truncated window (lines 6..11 around anchor 8)
    expect(
      validateAnalysisGraph({
        ...control,
        edges: [
          topEdge,
          {
            ...midEdge,
            callSiteSnippet: lines15.slice(5, 11).join('\n'),
            callSiteSnippetStartLine: 6,
            callSiteSnippetEndLine: 11,
            callSiteSnippetTruncated: true,
          },
        ],
      }),
    ).toEqual({ valid: true, violations: [] });

    // Center-line clipped window (8..8, truncated: true)
    expect(
      validateAnalysisGraph({
        ...control,
        edges: [
          topEdge,
          {
            ...midEdge,
            callSiteSnippet: 'return helper();',
            callSiteSnippetStartLine: 8,
            callSiteSnippetEndLine: 8,
            callSiteSnippetTruncated: true,
          },
        ],
      }),
    ).toEqual({ valid: true, violations: [] });

    // Truncated CALLS window whose line bounds match complete 1-line file bounds (center line char-clipped)
    expect(
      validateAnalysisGraph({
        ...control,
        edges: [
          topEdge,
          {
            sourceQualifiedName: 'src/b.ts::fn:helper',
            targetQualifiedName: 'src/b.ts::fn:helper',
            edgeType: 'CALLS',
            callSiteLine: 1,
            callSiteSnippet: 'helper()',
            callSiteSnippetStartLine: 1,
            callSiteSnippetEndLine: 1,
            callSiteSnippetTruncated: true,
          },
        ],
      }),
    ).toEqual({ valid: true, violations: [] });

    // Empty truncated CALLS snippet with in-range anchor
    expect(
      validateAnalysisGraph({
        ...control,
        edges: [
          topEdge,
          {
            ...midEdge,
            callSiteSnippet: '',
            callSiteSnippetStartLine: null,
            callSiteSnippetEndLine: null,
            callSiteSnippetTruncated: true,
          },
        ],
      }),
    ).toEqual({ valid: true, violations: [] });

    // 12: Invalid anchor beyond source file extent (both non-empty and empty snippet)
    const anchorBeyondNonEmpty = validateAnalysisGraph({
      ...control,
      edges: [
        topEdge,
        {
          ...midEdge,
          callSiteLine: 16,
          callSiteSnippet: 'helper();',
          callSiteSnippetStartLine: 16,
          callSiteSnippetEndLine: 16,
          callSiteSnippetTruncated: true,
        },
      ],
    });
    expect(anchorBeyondNonEmpty.valid).toBe(false);
    expect(anchorBeyondNonEmpty.violations.some((v) => v.includes('outside source file'))).toBe(
      true,
    );

    const anchorBeyondEmpty = validateAnalysisGraph({
      ...control,
      edges: [
        topEdge,
        {
          ...midEdge,
          callSiteLine: 16,
          callSiteSnippet: '',
          callSiteSnippetStartLine: null,
          callSiteSnippetEndLine: null,
          callSiteSnippetTruncated: true,
        },
      ],
    });
    expect(anchorBeyondEmpty.valid).toBe(false);
    expect(anchorBeyondEmpty.violations.some((v) => v.includes('outside source file'))).toBe(true);

    // 13: Invalid snippet range beyond source file extent (within ±5 of anchor 14, but exceeds 15-line file)
    const rangeBeyondFile = validateAnalysisGraph({
      ...control,
      edges: [
        topEdge,
        {
          ...midEdge,
          callSiteLine: 14,
          callSiteSnippet: 'a\nb\nc\nd',
          callSiteSnippetStartLine: 13,
          callSiteSnippetEndLine: 16,
          callSiteSnippetTruncated: true,
        },
      ],
    });
    expect(rangeBeyondFile.valid).toBe(false);
    expect(rangeBeyondFile.violations.some((v) => v.includes('outside source file'))).toBe(true);

    // 14 & 15: Invalid context exceeding 5 lines above or below anchor
    const tooFarAbove = validateAnalysisGraph({
      ...control,
      edges: [
        topEdge,
        {
          ...midEdge,
          callSiteLine: 8,
          callSiteSnippet: lines15.slice(1, 8).join('\n'),
          callSiteSnippetStartLine: 2, // 8 - 2 = 6 > 5
          callSiteSnippetEndLine: 8,
          callSiteSnippetTruncated: true,
        },
      ],
    });
    expect(tooFarAbove.valid).toBe(false);
    expect(tooFarAbove.violations.some((v) => v.includes('context window'))).toBe(true);

    const tooFarBelow = validateAnalysisGraph({
      ...control,
      edges: [
        topEdge,
        {
          ...midEdge,
          callSiteLine: 8,
          callSiteSnippet: lines15.slice(7, 14).join('\n'),
          callSiteSnippetStartLine: 8,
          callSiteSnippetEndLine: 14, // 14 - 8 = 6 > 5
          callSiteSnippetTruncated: true,
        },
      ],
    });
    expect(tooFarBelow.valid).toBe(false);
    expect(tooFarBelow.violations.some((v) => v.includes('context window'))).toBe(true);

    // 16: Invalid incomplete window marked untruncated
    const incompleteUntruncated = validateAnalysisGraph({
      ...control,
      edges: [
        topEdge,
        {
          ...midEdge,
          callSiteSnippet: lines15.slice(5, 11).join('\n'),
          callSiteSnippetStartLine: 6,
          callSiteSnippetEndLine: 11,
          callSiteSnippetTruncated: false,
        },
      ],
    });
    expect(incompleteUntruncated.valid).toBe(false);
    expect(incompleteUntruncated.violations.some((v) => v.includes('marked untruncated'))).toBe(
      true,
    );

    // 17: Invalid missing source-file identity, ambiguous source-file identity, and folder source endpoint
    const missingSourceFile = validateAnalysisGraph({
      ...control,
      nodes: control.nodes.map((n) =>
        n.qualifiedName === 'src/a.ts::fn:midCaller' ? { ...n, filePath: 'src/ghost.ts' } : n,
      ),
    });
    expect(missingSourceFile.valid).toBe(false);
    expect(
      missingSourceFile.violations.some((v) => v.includes('missing authoritative source file')),
    ).toBe(true);

    const fileANode = requireNode(control.nodes, 'file:src/a.ts');
    const ambiguousSourceFile = validateAnalysisGraph({
      ...control,
      nodes: [
        ...control.nodes,
        { ...fileANode, qualifiedName: 'file:src/a.ts#duplicate-file-path' },
      ],
      stats: {
        ...control.stats,
        discoveredFilesCount: 3,
        parsedFilesCount: 3,
        fileNodeCount: 3,
      },
    });
    expect(ambiguousSourceFile.valid).toBe(false);
    expect(ambiguousSourceFile.violations.some((v) => v.includes('ambiguous source file'))).toBe(
      true,
    );

    const folderSourceCall = validateAnalysisGraph({
      ...control,
      edges: [
        topEdge,
        {
          ...midEdge,
          sourceQualifiedName: 'folder:src',
        },
      ],
    });
    expect(folderSourceCall.valid).toBe(false);
    expect(folderSourceCall.violations.some((v) => v.includes('folder node'))).toBe(true);

    // Overflow-safe boundary check near Number.MAX_SAFE_INTEGER
    const maxSafe = Number.MAX_SAFE_INTEGER;
    const nearMaxControl: AnalysisOutput = {
      snippetProvenanceVersion: SNIPPET_PROVENANCE_VERSION,
      nodes: [
        {
          nodeType: 'file',
          name: 'hi.ts',
          qualifiedName: 'file:hi.ts',
          filePath: 'hi.ts',
          parentQualifiedName: null,
          isExported: false,
          startLine: maxSafe - 2,
          endLine: maxSafe,
          contentHash: VALID_SHA256,
          snippet: 'a\nb\nc',
          snippetStartLine: maxSafe - 2,
          snippetEndLine: maxSafe,
          snippetTruncated: false,
        },
      ],
      edges: [
        {
          sourceQualifiedName: 'file:hi.ts',
          targetQualifiedName: 'file:hi.ts',
          edgeType: 'CALLS',
          callSiteLine: maxSafe - 1,
          callSiteSnippet: 'a\nb\nc',
          callSiteSnippetStartLine: maxSafe - 2,
          callSiteSnippetEndLine: maxSafe,
          callSiteSnippetTruncated: false,
        },
      ],
      warnings: [],
      stats: {
        discoveredFilesCount: 1,
        parsedFilesCount: 1,
        skippedSyntaxErrorFilesCount: 0,
        skippedOversizedFilesCount: 0,
        configFilesCount: 0,
        folderNodeCount: 0,
        fileNodeCount: 1,
        functionNodeCount: 0,
        classNodeCount: 0,
        symbolNodeCount: 0,
        importsEdgeCount: 0,
        callsEdgeCount: 1,
        totalBytesRead: 5,
        truncatedWarningsCount: 0,
      },
    };
    expect(validateAnalysisGraph(nearMaxControl, { requireSnippetProvenance: true })).toEqual({
      valid: true,
      violations: [],
    });
  });
});
