import { randomBytes, randomUUID } from 'node:crypto';
import {
  DEFAULT_MAX_CALL_SITE_SNIPPET_CHARS,
  DEFAULT_MAX_FILE_SNIPPET_CHARS,
  DEFAULT_MAX_SYMBOL_SNIPPET_CHARS,
  RISK_REPORT_MAX_CALL_SITE_CANDIDATES,
  RISK_REPORT_MAX_IMPACTED_NODE_CANDIDATES,
  SNIPPET_PROVENANCE_VERSION,
  countNodeSnippetRepresentedLines,
  loadEnv,
  riskReportInternalEvidenceBundleSchema,
  type AnalysisOutput,
  type ExtractedEdge,
  type ExtractedNode,
} from '@archon/shared';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_BLAST_RADIUS_LIMITS, prepareBlastRadiusInput } from './blast-radius.js';
import {
  buildPoolConfig,
  createDbClient,
  sanitizeDatabaseTarget,
  type DbClient,
} from './client.js';
import {
  DEFAULT_GRAPH_QUERY_LIMITS,
  GraphQueryError,
  runBoundedReadTransaction,
} from './graph-query-helpers.js';
import { createGraphQueryRepository, type GraphQueryRepository } from './graph-query-repository.js';
import { runMigrations } from './migrate.js';
import { createIngestionRepository, type IngestionRepository } from './repository.js';
import {
  executeRiskReportEvidenceInTransaction,
  type RiskReportEvidenceRepository,
} from './risk-report-evidence.js';
import * as schema from './schema.js';
import { edges, nodes, repositories } from './schema.js';

const H1 = '1'.repeat(64);
const H2 = '2'.repeat(64);

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Timed out after ${String(timeoutMs)} ms waiting for ${label}.`));
    }, timeoutMs);
    timer.unref();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function replaceDatabaseName(databaseUrl: string, newDbName: string): string {
  const parsed = new URL(databaseUrl);
  parsed.pathname = `/${newDbName}`;
  return parsed.toString();
}

function makeOutput(
  outNodes: readonly ExtractedNode[],
  outEdges: readonly ExtractedEdge[],
): AnalysisOutput {
  const counts = { folder: 0, file: 0, function: 0, class: 0, symbol: 0 };
  for (const n of outNodes) counts[n.nodeType] += 1;
  return {
    snippetProvenanceVersion: SNIPPET_PROVENANCE_VERSION,
    nodes: outNodes,
    edges: outEdges,
    warnings: [],
    stats: {
      discoveredFilesCount: counts.file,
      parsedFilesCount: counts.file,
      skippedSyntaxErrorFilesCount: 0,
      skippedOversizedFilesCount: 0,
      configFilesCount: 0,
      folderNodeCount: counts.folder,
      fileNodeCount: counts.file,
      functionNodeCount: counts.function,
      classNodeCount: counts.class,
      symbolNodeCount: counts.symbol,
      importsEdgeCount: outEdges.filter((e) => e.edgeType === 'IMPORTS').length,
      callsEdgeCount: outEdges.filter((e) => e.edgeType === 'CALLS').length,
      totalBytesRead: 512,
      truncatedWarningsCount: 0,
    },
  };
}

function mkFolder(fp: string, parent: string | null): ExtractedNode {
  return {
    nodeType: 'folder',
    name: fp.split('/').at(-1) ?? fp,
    qualifiedName: `folder:${fp}`,
    filePath: fp,
    parentQualifiedName: parent,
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

/**
 * Builds a synthetic file node with explicit physical extent and exact represented-line provenance.
 * Defaults `endLine` to the snippet's complete line count (`snippetTruncated: false`); passing a
 * larger `endLine` explicitly marks the synthetic fixture snippet as a truncated prefix.
 */
function mkFile(
  fp: string,
  parent: string | null,
  snippet = `// ${fp}`,
  endLine?: number,
): ExtractedNode {
  const representedLines = countNodeSnippetRepresentedLines(snippet);
  const completeEndLine =
    snippet.length === 0 ? 1 : representedLines + (snippet.endsWith('\n') ? 1 : 0);
  const resolvedEndLine = endLine ?? completeEndLine;
  const snippetTruncated = resolvedEndLine > completeEndLine;
  return {
    nodeType: 'file',
    name: fp.split('/').at(-1) ?? fp,
    qualifiedName: `file:${fp}`,
    filePath: fp,
    parentQualifiedName: parent,
    isExported: false,
    startLine: 1,
    endLine: resolvedEndLine,
    contentHash: H1,
    snippet,
    snippetStartLine: snippet.length === 0 ? null : 1,
    snippetEndLine: snippet.length === 0 ? null : representedLines,
    snippetTruncated,
  };
}

/**
 * Builds a synthetic declaration node preserving exact asserted snippet strings.
 * Defaults `endLine` to the snippet's complete span (`snippetTruncated: false`); passing a
 * larger `endLine` explicitly marks the synthetic declaration snippet as truncated.
 */
function mkDecl(
  nodeType: 'function' | 'class' | 'symbol',
  fp: string,
  qn: string,
  parent: string,
  isExported: boolean,
  startLine: number,
  endLine?: number,
  snippet = `export function ${qn.split(':').at(-1) ?? 'fn'}() {}`,
): ExtractedNode {
  const representedLines = countNodeSnippetRepresentedLines(snippet);
  const completeEndLine = snippet.length === 0 ? startLine : startLine + representedLines - 1;
  const resolvedEndLine = endLine ?? completeEndLine;
  const snippetTruncated = snippet.length === 0 ? true : resolvedEndLine > completeEndLine;
  return {
    nodeType,
    name: qn.split(':').at(-1) ?? qn,
    qualifiedName: qn,
    filePath: fp,
    parentQualifiedName: parent,
    isExported,
    startLine,
    endLine: resolvedEndLine,
    contentHash: H2,
    snippet,
    snippetStartLine: snippet.length === 0 ? null : startLine,
    snippetEndLine: snippet.length === 0 ? null : completeEndLine,
    snippetTruncated,
  };
}

function mkImportEdge(sourceQualifiedName: string, targetQualifiedName: string): ExtractedEdge {
  return {
    sourceQualifiedName,
    targetQualifiedName,
    edgeType: 'IMPORTS',
    callSiteLine: null,
    callSiteSnippet: null,
    callSiteSnippetStartLine: null,
    callSiteSnippetEndLine: null,
    callSiteSnippetTruncated: null,
  };
}

/**
 * Builds a synthetically clipped single-line (or empty) CALLS edge for raw evidence retrieval tests
 * where the exact call-site snippet string is directly asserted.
 */
function mkClippedCallEdge(
  sourceQualifiedName: string,
  targetQualifiedName: string,
  callSiteLine: number,
  callSiteSnippet: string,
): ExtractedEdge {
  if (callSiteSnippet.includes('\n')) {
    throw new Error('mkClippedCallEdge requires a single-line or empty synthetic snippet.');
  }
  return {
    sourceQualifiedName,
    targetQualifiedName,
    edgeType: 'CALLS',
    callSiteLine,
    callSiteSnippet,
    callSiteSnippetStartLine: callSiteSnippet.length === 0 ? null : callSiteLine,
    callSiteSnippetEndLine: callSiteSnippet.length === 0 ? null : callSiteLine,
    callSiteSnippetTruncated: true,
  };
}

async function publishFixtureRepo(
  ingestionRepo: IngestionRepository,
  params: {
    readonly owner: string;
    readonly name: string;
    readonly commitSha: string;
    readonly output: AnalysisOutput;
    readonly ttlDays?: number;
    readonly now: Date;
  },
) {
  const created = await ingestionRepo.createOrGetActive({
    githubUrl: `https://github.com/${params.owner}/${params.name}`,
    owner: params.owner,
    name: params.name,
    defaultBranch: 'main',
    commitSha: params.commitSha,
    sizeKb: 50,
    ttlDays: params.ttlDays ?? 7,
    now: params.now,
  });
  const claimed = await ingestionRepo.claimIngestionAttempt({
    repoId: created.repository.id,
    jobId: created.job.id,
    bullmqJobId: created.job.id,
    commitSha: params.commitSha,
    attemptGeneration: 1,
    now: params.now,
  });
  if (claimed.outcome !== 'claimed') throw new Error('Expected claim');
  await ingestionRepo.transitionJobStage(claimed.ownership, {
    toStatus: 'building_graph',
    progressPct: 85,
    now: params.now,
  });
  const pub = await ingestionRepo.publishRepositoryGraph(claimed.ownership, {
    output: params.output,
    extractionStats: {
      supportedFilesCount: params.output.stats.discoveredFilesCount,
      skippedFilesCount: 0,
      oversizedSupportedFilesCount: 0,
    },
    now: params.now,
  });
  if (pub.outcome !== 'published') throw new Error('Expected published');
  expect(pub.repository.graphProvenanceVersion).toBe(SNIPPET_PROVENANCE_VERSION);
  return pub;
}

async function expectGraphError(promise: Promise<unknown>, code: string): Promise<GraphQueryError> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(GraphQueryError);
  if (!(caught instanceof GraphQueryError)) throw new Error('Expected GraphQueryError');
  expect(caught.code).toBe(code);
  return caught;
}

describe('RiskReportEvidenceRepository (PostgreSQL 17 integration)', () => {
  const testDbName = `archon_rre_test_${randomBytes(6).toString('hex')}`;
  let adminPool: Pool | undefined;
  let isolatedUrl: string | undefined;
  let clientA: DbClient | undefined;
  let clientB: DbClient | undefined;
  let ingestionRepo: IngestionRepository;
  let repo: GraphQueryRepository & RiskReportEvidenceRepository;

  beforeAll(async () => {
    const env = loadEnv();
    const adminTarget = sanitizeDatabaseTarget(env.DATABASE_URL);
    adminPool = new Pool(buildPoolConfig({ databaseUrl: env.DATABASE_URL, max: 2 }));
    try {
      await adminPool.query('SELECT 1');
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`PostgreSQL unreachable at ${adminTarget}: ${detail}`, { cause: err });
    }
    await adminPool.query(`CREATE DATABASE "${testDbName}"`);
    isolatedUrl = replaceDatabaseName(env.DATABASE_URL, testDbName);
    clientA = createDbClient({ databaseUrl: isolatedUrl, max: 6 });
    clientB = createDbClient({ databaseUrl: isolatedUrl, max: 6 });
    await runMigrations(clientA.db);
    ingestionRepo = createIngestionRepository(clientA.db);
    repo = createGraphQueryRepository(clientA.db);
  });

  afterAll(async () => {
    await clientA?.close();
    await clientB?.close();
    if (adminPool !== undefined) {
      try {
        // pg-pool.end() can resolve before all underlying sockets close.
        // Wait for server-confirmed disconnection instead of terminating
        // connections that may still be completing a graceful shutdown.
        const disconnectDeadline = Date.now() + 5_000;

        for (;;) {
          const result = await adminPool.query<{ remaining: number }>(
            'SELECT COUNT(*)::int AS remaining FROM pg_stat_activity WHERE datname = $1',
            [testDbName],
          );

          const remaining = result.rows[0]?.remaining;
          if (remaining === 0) {
            break;
          }

          if (remaining === undefined || Date.now() >= disconnectDeadline) {
            throw new Error('Test database connections did not drain before cleanup.');
          }

          await new Promise<void>((resolve) => {
            setTimeout(resolve, 25);
          });
        }

        await adminPool.query(`DROP DATABASE IF EXISTS "${testDbName}"`);
      } finally {
        await adminPool.end();
      }
    }
  });

  it('retrieves authoritative facts, target degrees, raw snippets, and direct call sites across callable, file, folder, and zero-impact leaf targets', async () => {
    if (clientA === undefined) throw new Error('Expected clientA');
    const t0 = new Date('2026-11-28T10:00:00.000Z');

    // Explicit capability interface assignment check
    const evidenceRepo: RiskReportEvidenceRepository = repo;
    const graphOnlyRepo: GraphQueryRepository = repo;
    expect(typeof evidenceRepo.getRiskReportEvidence).toBe('function');
    expect(typeof graphOnlyRepo.getBlastRadius).toBe('function');

    const gNodes: ExtractedNode[] = [
      mkFolder('src', null),
      mkFolder('src/pkg', 'folder:src'),
      mkFolder('src/ext', 'folder:src'),
      mkFile(
        'src/pkg/core.ts',
        'folder:src/pkg',
        '// core file snippet\nexport function pubFn() {}',
        12,
      ),
      mkDecl(
        'function',
        'src/pkg/core.ts',
        'src/pkg/core.ts::fn:pubFn',
        'file:src/pkg/core.ts',
        true,
        2,
        5,
        'export function pubFn() {\n  return pubFn();\n}',
      ),
      mkDecl(
        'function',
        'src/pkg/core.ts',
        'src/pkg/core.ts::fn:privFn',
        'file:src/pkg/core.ts',
        false,
        6,
        8,
        'function privFn() {}',
      ),
      mkFile('src/pkg/internal.ts', 'folder:src/pkg', '// internal sibling in target folder', 5),
      mkDecl(
        'function',
        'src/pkg/internal.ts',
        'src/pkg/internal.ts::fn:intraPkg',
        'file:src/pkg/internal.ts',
        true,
        1,
        3,
        'export function intraPkg() { pubFn(); }',
      ),
      mkFile(
        'src/ext/topLevel.ts',
        'folder:src/ext',
        'import { pubFn } from "../pkg/core";\npubFn();',
        2,
      ),
      mkFile('src/ext/consumer.ts', 'folder:src/ext', '// consumer file', 10),
      mkDecl(
        'function',
        'src/ext/consumer.ts',
        'src/ext/consumer.ts::fn:usePub',
        'file:src/ext/consumer.ts',
        true,
        1,
        6,
        'export function usePub() {\n  pubFn();\n}',
      ),
      mkFile('src/ext/transitive.ts', 'folder:src/ext', '// transitive caller file', 8),
      mkDecl(
        'function',
        'src/ext/transitive.ts',
        'src/ext/transitive.ts::fn:callUsePub',
        'file:src/ext/transitive.ts',
        true,
        1,
        4,
        'export function callUsePub() { usePub(); }',
      ),
      mkFile('src/ext/leaf.ts', 'folder:src/ext', '// isolated leaf file', 3),
      mkDecl(
        'function',
        'src/ext/leaf.ts',
        'src/ext/leaf.ts::fn:isolatedLeaf',
        'file:src/ext/leaf.ts',
        true,
        1,
        1,
        'export function isolatedLeaf() { return 1; }',
      ),
    ];
    const gEdges: ExtractedEdge[] = [
      // Self-recursion on pubFn (excluded from external impact & target inDegreeDistinct)
      mkClippedCallEdge(
        'src/pkg/core.ts::fn:pubFn',
        'src/pkg/core.ts::fn:pubFn',
        3,
        'return pubFn();',
      ),
      // Intra-pkg sibling call (excluded for folder:src/pkg target, included for callable/file target)
      mkClippedCallEdge(
        'src/pkg/internal.ts::fn:intraPkg',
        'src/pkg/core.ts::fn:pubFn',
        2,
        'pubFn();',
      ),
      // Top-level file-scope CALLS (complete 2-line file window) + IMPORTS from topLevel.ts
      mkImportEdge('file:src/ext/topLevel.ts', 'file:src/pkg/core.ts'),
      {
        sourceQualifiedName: 'file:src/ext/topLevel.ts',
        targetQualifiedName: 'src/pkg/core.ts::fn:pubFn',
        edgeType: 'CALLS',
        callSiteLine: 2,
        callSiteSnippet: 'import { pubFn } from "../pkg/core";\npubFn();',
        callSiteSnippetStartLine: 1,
        callSiteSnippetEndLine: 2,
        callSiteSnippetTruncated: false,
      },
      // External consumer calling pubFn (multiline 3-line clipped context 2..4 preserved raw) AND synthetically calling privFn (must NOT seed file/folder!)
      mkImportEdge('file:src/ext/consumer.ts', 'file:src/pkg/core.ts'),
      {
        sourceQualifiedName: 'src/ext/consumer.ts::fn:usePub',
        targetQualifiedName: 'src/pkg/core.ts::fn:pubFn',
        edgeType: 'CALLS',
        callSiteLine: 3,
        callSiteSnippet: 'line2\n  pubFn();\nline4',
        callSiteSnippetStartLine: 2,
        callSiteSnippetEndLine: 4,
        callSiteSnippetTruncated: true,
      },
      mkClippedCallEdge(
        'src/ext/consumer.ts::fn:usePub',
        'src/pkg/core.ts::fn:privFn',
        4,
        'privFn();',
      ),
      // Transitive hop-2 caller calling usePub (must NOT appear in direct callSiteCandidates!)
      mkClippedCallEdge(
        'src/ext/transitive.ts::fn:callUsePub',
        'src/ext/consumer.ts::fn:usePub',
        2,
        'usePub();',
      ),
    ];

    const pub = await publishFixtureRepo(ingestionRepo, {
      owner: 'rre-prop',
      name: 'semantics',
      commitSha: '1111111111111111111111111111111111111111',
      output: makeOutput(gNodes, gEdges),
      now: t0,
    });

    const dbNodes = await clientA.db
      .select()
      .from(nodes)
      .where(eq(nodes.repoId, pub.repository.id));
    const byQn = new Map(dbNodes.map((n) => [n.qualifiedName, n]));
    const pubFn = byQn.get('src/pkg/core.ts::fn:pubFn');
    const coreFile = byQn.get('file:src/pkg/core.ts');
    const pkgFolder = byQn.get('folder:src/pkg');
    const leafFn = byQn.get('src/ext/leaf.ts::fn:isolatedLeaf');
    if (!pubFn || !coreFile || !pkgFolder || !leafFn) throw new Error('Missing fixture nodes');

    // 1. Callable target: accurate target degree (3 distinct external callers: intraPkg, topLevel, usePub; self-call excluded), direct CALLS only
    const callableBundle = await evidenceRepo.getRiskReportEvidence({
      repoId: pub.repository.id.toUpperCase(),
      nodeId: pubFn.id.toUpperCase(),
      maxDepth: 2,
      hubThreshold: 2, // 3 > 2 => isHub: true
      now: t0,
    });
    expect(riskReportInternalEvidenceBundleSchema.safeParse(callableBundle).success).toBe(true);
    expect(callableBundle.graphProvenanceVersion).toBe(SNIPPET_PROVENANCE_VERSION);
    expect('graphProvenanceVersion' in callableBundle.repository).toBe(false);
    expect(callableBundle.repository.graphPersistedAt).toBe(t0.toISOString());
    expect(callableBundle.targetCandidate).toMatchObject({
      role: 'target',
      nodeId: pubFn.id,
      inDegreeDistinct: 3,
      isHub: true,
      persistedStartLine: 2,
      persistedEndLine: 5,
      persistedSnippet: 'export function pubFn() {\n  return pubFn();\n}',
      snippetStartLine: 2,
      snippetEndLine: 4,
      snippetTruncated: true,
    });
    expect(
      callableBundle.impactedNodeCandidates.find(
        (c) => c.qualifiedName === 'file:src/ext/topLevel.ts',
      ),
    ).toMatchObject({
      snippetStartLine: 1,
      snippetEndLine: 2,
      snippetTruncated: false,
    });
    // Direct call sites: strictly the 3 hop-1 callers (no self-call, no hop-2 callUsePub, no privFn)
    expect(
      callableBundle.callSiteCandidates.map((c) => [
        c.sourceQualifiedName,
        c.targetQualifiedName,
        c.callSiteLine,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ['src/ext/consumer.ts::fn:usePub', 'src/pkg/core.ts::fn:pubFn', 3],
        ['file:src/ext/topLevel.ts', 'src/pkg/core.ts::fn:pubFn', 2],
        ['src/pkg/internal.ts::fn:intraPkg', 'src/pkg/core.ts::fn:pubFn', 2],
      ]),
    );
    expect(callableBundle.callSiteCandidates).toHaveLength(3);
    const multiLineSite = callableBundle.callSiteCandidates.find(
      (c) => c.sourceQualifiedName === 'src/ext/consumer.ts::fn:usePub',
    );
    expect(multiLineSite).toMatchObject({
      persistedCallSiteSnippet: 'line2\n  pubFn();\nline4',
      filePath: 'src/ext/consumer.ts',
      callSiteSnippetStartLine: 2,
      callSiteSnippetEndLine: 4,
      callSiteSnippetTruncated: true,
    });
    const completeTopLevelSite = callableBundle.callSiteCandidates.find(
      (c) => c.sourceQualifiedName === 'file:src/ext/topLevel.ts',
    );
    expect(completeTopLevelSite).toMatchObject({
      callSiteSnippetStartLine: 1,
      callSiteSnippetEndLine: 2,
      callSiteSnippetTruncated: false,
    });

    // 2. File target: excludes private privFn call, preserves top-level file-scope CALLS & multiline snippet
    const fileBundle = await evidenceRepo.getRiskReportEvidence({
      repoId: pub.repository.id,
      nodeId: coreFile.id,
      maxDepth: 2,
      hubThreshold: 30,
      now: t0,
    });
    expect(riskReportInternalEvidenceBundleSchema.safeParse(fileBundle).success).toBe(true);
    expect(fileBundle.graphProvenanceVersion).toBe(SNIPPET_PROVENANCE_VERSION);
    expect(fileBundle.targetCandidate).toMatchObject({
      nodeId: coreFile.id,
      nodeType: 'file',
      inDegreeDistinct: 2, // topLevel.ts + consumer.ts IMPORTS
      isHub: false,
      persistedSnippet: '// core file snippet\nexport function pubFn() {}',
      snippetStartLine: 1,
      snippetEndLine: 2,
      snippetTruncated: true,
    });
    expect(
      fileBundle.callSiteCandidates.some((c) => c.targetQualifiedName.includes('privFn')),
    ).toBe(false);
    expect(
      fileBundle.callSiteCandidates.some(
        (c) => c.sourceQualifiedName === 'file:src/ext/topLevel.ts',
      ),
    ).toBe(true);

    // 3. Folder target: targetCandidate is strictly null, excludes intra-folder internal.ts::intraPkg
    const folderBundle = await evidenceRepo.getRiskReportEvidence({
      repoId: pub.repository.id,
      nodeId: pkgFolder.id,
      maxDepth: 2,
      now: t0,
    });
    expect(riskReportInternalEvidenceBundleSchema.safeParse(folderBundle).success).toBe(true);
    expect(folderBundle.graphProvenanceVersion).toBe(SNIPPET_PROVENANCE_VERSION);
    expect(folderBundle.targetCandidate).toBeNull();
    expect(folderBundle.callSiteCandidates.map((c) => c.sourceQualifiedName).sort()).toEqual([
      'file:src/ext/topLevel.ts',
      'src/ext/consumer.ts::fn:usePub',
    ]);

    // 4. Genuine zero-degree, zero-impact leaf target (distinct from NODE_NOT_FOUND)
    const leafBundle = await evidenceRepo.getRiskReportEvidence({
      repoId: pub.repository.id,
      nodeId: leafFn.id,
      maxDepth: 2,
      now: t0,
    });
    expect(riskReportInternalEvidenceBundleSchema.safeParse(leafBundle).success).toBe(true);
    expect(leafBundle.graphProvenanceVersion).toBe(SNIPPET_PROVENANCE_VERSION);
    expect(leafBundle.targetCandidate).toMatchObject({
      nodeId: leafFn.id,
      inDegreeDistinct: 0,
      isHub: false,
      persistedSnippet: 'export function isolatedLeaf() { return 1; }',
      snippetStartLine: 1,
      snippetEndLine: 1,
      snippetTruncated: false,
    });
    expect(leafBundle.blastRadius.summary.totalImpactedNodes).toBe(0);
    expect(leafBundle.impactedNodeCandidates).toEqual([]);
    expect(leafBundle.callSiteCandidates).toEqual([]);
    expect(leafBundle.omittedImpactedNodesBySelectionCap).toBe(0);
    expect(leafBundle.additionalCallSitesBeyondCap).toBe(false);
  });

  it('enforces canonical top-K impacted node selection, allows hop-1 callers outside top-10 to supply call-site evidence, and verifies exact 0/19/20/21+ call-site boundaries & tuple scoping', async () => {
    if (clientA === undefined) throw new Error('Expected clientA');
    const t0 = new Date('2026-11-28T10:30:00.000Z');

    // 1. Top-K test: 13 hop-1 importing files + 1 hop-1 caller ranked #14 (outside top 10!) supplying CALLS
    const topKNodes: ExtractedNode[] = [
      mkFolder('src', null),
      mkFile('src/target.ts', 'folder:src', 'export function tgt() {}'),
      mkDecl(
        'function',
        'src/target.ts',
        'src/target.ts::fn:tgt',
        'file:src/target.ts',
        true,
        1,
        1,
        'export function tgt() {}',
      ),
      // Helper hub feeder files so top-ranked files have higher inDegreeDistinct
      mkFile(
        'src/z_caller.ts',
        'folder:src',
        'import { tgt } from "./target";\nexport function lateCaller() { tgt(); }',
      ),
      mkDecl(
        'function',
        'src/z_caller.ts',
        'src/z_caller.ts::fn:lateCaller',
        'file:src/z_caller.ts',
        true,
        2,
        2,
        'export function lateCaller() { tgt(); }',
      ),
    ];
    const topKEdges: ExtractedEdge[] = [
      mkClippedCallEdge('src/z_caller.ts::fn:lateCaller', 'src/target.ts::fn:tgt', 2, 'tgt();'),
    ];
    for (let i = 1; i <= 12; i += 1) {
      const fp = `src/a${String(i).padStart(2, '0')}.ts`;
      topKNodes.push(mkFile(fp, 'folder:src', `// importer ${String(i)}`));
      topKEdges.push(mkImportEdge(`file:${fp}`, 'file:src/target.ts'));
    }
    // Give a05.ts 2 incoming imports from a01 & a02 so a05 ranks #1 by inDegreeDistinct (testing non-path tie-breaker)
    topKEdges.push(
      mkImportEdge('file:src/a01.ts', 'file:src/a05.ts'),
      mkImportEdge('file:src/a02.ts', 'file:src/a05.ts'),
    );

    const topKPub = await publishFixtureRepo(ingestionRepo, {
      owner: 'rre-topk',
      name: 'selection',
      commitSha: '2222222222222222222222222222222222222222',
      output: makeOutput(topKNodes, topKEdges),
      now: t0,
    });
    const topKDbNodes = await clientA.db
      .select()
      .from(nodes)
      .where(eq(nodes.repoId, topKPub.repository.id));
    const targetFile = topKDbNodes.find((n) => n.qualifiedName === 'file:src/target.ts');
    if (!targetFile) throw new Error('Expected targetFile');

    const topKNodeByQn = new Map(topKDbNodes.map((n) => [n.qualifiedName, n]));
    // Independently hand-derived top-10 ordering (all hop=1; a05 has inDegreeDistinct=2; remaining tied at 0 ordered by filePath ASC)
    const expectedTop10QualifiedNames = [
      'file:src/a05.ts',
      'file:src/a01.ts',
      'file:src/a02.ts',
      'file:src/a03.ts',
      'file:src/a04.ts',
      'file:src/a06.ts',
      'file:src/a07.ts',
      'file:src/a08.ts',
      'file:src/a09.ts',
      'file:src/a10.ts',
    ];
    const expectedTop10Ids = expectedTop10QualifiedNames.map((qn) => {
      const match = topKNodeByQn.get(qn);
      if (match === undefined) throw new Error(`Missing persisted top-K node: ${qn}`);
      return match.id;
    });

    const fullBlast = await repo.getBlastRadius({
      repoId: topKPub.repository.id,
      nodeId: targetFile.id,
      maxDepth: 1,
      now: t0,
    });
    expect(fullBlast.summary.totalImpactedNodes).toBe(14); // 12 aXX files + z_caller.ts + z_caller.ts::fn:lateCaller
    expect(fullBlast.impactedNodes.slice(0, 10).map((n) => n.id)).toEqual(expectedTop10Ids);

    const b1 = await repo.getRiskReportEvidence({
      repoId: topKPub.repository.id,
      nodeId: targetFile.id,
      maxDepth: 1,
      now: t0,
    });
    const b2 = await repo.getRiskReportEvidence({
      repoId: topKPub.repository.id,
      nodeId: targetFile.id,
      maxDepth: 1,
      now: t0,
    });
    expect(riskReportInternalEvidenceBundleSchema.safeParse(b1).success).toBe(true);
    expect(b1).toEqual(b2);
    expect(b1.impactedNodeCandidates).toHaveLength(RISK_REPORT_MAX_IMPACTED_NODE_CANDIDATES);
    expect(b1.impactedNodeCandidates.map((c) => c.qualifiedName)).toEqual(
      expectedTop10QualifiedNames,
    );
    expect(b1.impactedNodeCandidates.map((c) => c.nodeId)).toEqual(expectedTop10Ids);
    expect(b1.omittedImpactedNodesBySelectionCap).toBe(4);
    // z_caller.ts::fn:lateCaller is ranked outside top-10 impacted nodes, yet STILL supplies its hop-1 call site!
    expect(
      b1.impactedNodeCandidates.some((c) => c.qualifiedName === 'src/z_caller.ts::fn:lateCaller'),
    ).toBe(false);
    expect(b1.callSiteCandidates).toHaveLength(1);
    expect(b1.callSiteCandidates[0]?.sourceQualifiedName).toBe('src/z_caller.ts::fn:lateCaller');

    // Verify hubThreshold=1 elevates a05.ts to isHub=true (inDegreeDistinct=2 > 1) while preserving exact top-10 order
    const bHub = await repo.getRiskReportEvidence({
      repoId: topKPub.repository.id,
      nodeId: targetFile.id,
      maxDepth: 1,
      hubThreshold: 1,
      now: t0,
    });
    expect(riskReportInternalEvidenceBundleSchema.safeParse(bHub).success).toBe(true);
    expect(bHub.impactedNodeCandidates.map((c) => c.qualifiedName)).toEqual(
      expectedTop10QualifiedNames,
    );
    expect(bHub.impactedNodeCandidates.map((c) => c.nodeId)).toEqual(expectedTop10Ids);
    expect(bHub.impactedNodeCandidates[0]).toMatchObject({
      qualifiedName: 'file:src/a05.ts',
      isHub: true,
      inDegreeDistinct: 2,
    });
    expect(
      bHub.impactedNodeCandidates.slice(1).every((c) => !c.isHub && c.inDegreeDistinct === 0),
    ).toBe(true);
    expect(bHub.blastRadius.summary.impactedNodeHubCount).toBe(1);
    expect(bHub.blastRadius.summary.impactedFileRollupHubCount).toBe(1);
    expect(bHub.omittedImpactedNodesBySelectionCap).toBe(4);
    expect(bHub.callSiteCandidates).toHaveLength(1);
    expect(bHub.callSiteCandidates[0]?.sourceQualifiedName).toBe('src/z_caller.ts::fn:lateCaller');

    // 2. Exact 0 / 19 / 20 / 21 / 22 call-site cap boundaries with exact persisted edge ID & probe exclusion checks
    for (const [edgeCount, expectedSelected, expectedMore] of [
      [0, 0, false],
      [19, 19, false],
      [20, 20, false],
      [21, 20, true],
      [22, 20, true],
    ] as const) {
      const cNodes: ExtractedNode[] = [
        mkFolder('src', null),
        mkFile('src/t.ts', 'folder:src', 'export function t() {}'),
        mkDecl(
          'function',
          'src/t.ts',
          'src/t.ts::fn:t',
          'file:src/t.ts',
          true,
          1,
          1,
          'export function t() {}',
        ),
        mkFile('src/caller.ts', 'folder:src', 'export function caller() {}', 50),
        mkDecl(
          'function',
          'src/caller.ts',
          'src/caller.ts::fn:caller',
          'file:src/caller.ts',
          true,
          1,
          50,
          'export function caller() {}',
        ),
      ];
      const cEdges: ExtractedEdge[] = [];
      for (let line = 1; line <= edgeCount; line += 1) {
        cEdges.push(
          mkClippedCallEdge(
            'src/caller.ts::fn:caller',
            'src/t.ts::fn:t',
            line,
            `t(${String(line)})`,
          ),
        );
      }
      const cPub = await publishFixtureRepo(ingestionRepo, {
        owner: 'rre-cap',
        name: `sites-${String(edgeCount)}`,
        commitSha: String(edgeCount).padStart(2, '0').repeat(20),
        output: makeOutput(cNodes, cEdges),
        now: t0,
      });
      const cDbNodes = await clientA.db
        .select()
        .from(nodes)
        .where(eq(nodes.repoId, cPub.repository.id));
      const cDbEdges = (
        await clientA.db.select().from(edges).where(eq(edges.repoId, cPub.repository.id))
      ).sort((a, b) => (a.callSiteLine ?? 0) - (b.callSiteLine ?? 0));
      const tNode = cDbNodes.find((n) => n.qualifiedName === 'src/t.ts::fn:t');
      const callerNode = cDbNodes.find((n) => n.qualifiedName === 'src/caller.ts::fn:caller');
      if (!tNode || !callerNode) throw new Error('Expected tNode and callerNode');

      const res = await repo.getRiskReportEvidence({
        repoId: cPub.repository.id,
        nodeId: tNode.id,
        maxDepth: 1,
        now: t0,
      });
      expect(riskReportInternalEvidenceBundleSchema.safeParse(res).success).toBe(true);
      expect(res.callSiteCandidates).toHaveLength(expectedSelected);
      expect(res.additionalCallSitesBeyondCap).toBe(expectedMore);

      const expectedEdges = cDbEdges.slice(0, expectedSelected);
      expect(res.callSiteCandidates.map((s) => s.edgeId)).toEqual(expectedEdges.map((e) => e.id));
      expect(
        res.callSiteCandidates.map((s) => ({
          sourceNodeId: s.sourceNodeId,
          targetNodeId: s.targetNodeId,
          callSiteLine: s.callSiteLine,
          persistedCallSiteSnippet: s.persistedCallSiteSnippet,
        })),
      ).toEqual(
        expectedEdges.map((e, idx) => ({
          sourceNodeId: callerNode.id,
          targetNodeId: tNode.id,
          callSiteLine: idx + 1,
          persistedCallSiteSnippet: `t(${String(idx + 1)})`,
        })),
      );

      // Explicitly verify the 21st probe edge (and 22nd edge if present) is NOT returned as a selected candidate
      const returnedEdgeIds = new Set(res.callSiteCandidates.map((s) => s.edgeId));
      for (const excludedEdge of cDbEdges.slice(expectedSelected)) {
        expect(returnedEdgeIds.has(excludedEdge.id)).toBe(false);
      }
    }
    expect(RISK_REPORT_MAX_CALL_SITE_CANDIDATES).toBe(20);
  });

  it('handles empty snippets, exact UTF-16/Unicode boundaries, rejects malformed oversized DB rows, and enforces lifecycle gating & budgets', async () => {
    if (clientA === undefined) throw new Error('Expected clientA');
    const t0 = new Date('2026-11-28T11:00:00.000Z');
    const tPurge = new Date('2026-12-20T00:00:00.000Z');

    // Exact Unicode UTF-16 boundary fixture:
    // - File snippet: 8192 ASCII chars (exact cap)
    // - Target function snippet: 2048 astral emoji = 4096 UTF-16 units (8192 UTF-8 bytes, exact cap!)
    // - Caller function snippet: 4096 3-byte CJK chars = 4096 UTF-16 units (12288 UTF-8 bytes, exact cap!)
    // - Call-site snippet: 256 astral emoji = 512 UTF-16 units (1024 UTF-8 bytes, exact cap!)
    // - Empty snippet function: "" (legitimate empty string preserved!)
    const ascii8192File = 'a'.repeat(DEFAULT_MAX_FILE_SNIPPET_CHARS);
    const cjk8192File = '漢'.repeat(DEFAULT_MAX_FILE_SNIPPET_CHARS);
    const emoji4096Utf16 = '🚀'.repeat(DEFAULT_MAX_SYMBOL_SNIPPET_CHARS / 2);
    const cjk4096Utf16 = '漢'.repeat(DEFAULT_MAX_SYMBOL_SNIPPET_CHARS);
    const emoji512CallSite = '🚀'.repeat(DEFAULT_MAX_CALL_SITE_SNIPPET_CHARS / 2);
    const cjk512CallSite = '漢'.repeat(DEFAULT_MAX_CALL_SITE_SNIPPET_CHARS);
    expect(ascii8192File.length).toBe(8192);
    expect(cjk8192File.length).toBe(8192);
    expect(Buffer.byteLength(cjk8192File, 'utf8')).toBe(24_576);
    expect(emoji4096Utf16.length).toBe(4096);
    expect(cjk4096Utf16.length).toBe(4096);
    expect(Buffer.byteLength(cjk4096Utf16, 'utf8')).toBe(12_288);
    expect(emoji512CallSite.length).toBe(512);
    expect(cjk512CallSite.length).toBe(512);
    expect(Buffer.byteLength(cjk512CallSite, 'utf8')).toBe(1_536);

    const uniNodes: ExtractedNode[] = [
      mkFolder('src', null),
      mkFile('src/t.ts', 'folder:src', ascii8192File),
      mkDecl('function', 'src/t.ts', 'src/t.ts::fn:t', 'file:src/t.ts', true, 1, 1, emoji4096Utf16),
      mkFile('src/c1.ts', 'folder:src', cjk8192File, 3),
      mkDecl(
        'function',
        'src/c1.ts',
        'src/c1.ts::fn:c1',
        'file:src/c1.ts',
        true,
        1,
        3,
        cjk4096Utf16,
      ),
      mkFile('src/c2.ts', 'folder:src', '', 2),
      mkDecl('function', 'src/c2.ts', 'src/c2.ts::fn:c2', 'file:src/c2.ts', true, 1, 2, ''),
    ];
    const uniEdges: ExtractedEdge[] = [
      mkClippedCallEdge('src/c1.ts::fn:c1', 'src/t.ts::fn:t', 2, emoji512CallSite),
      mkClippedCallEdge('src/c1.ts::fn:c1', 'src/t.ts::fn:t', 3, cjk512CallSite),
      mkClippedCallEdge('src/c2.ts::fn:c2', 'src/t.ts::fn:t', 2, ''),
    ];
    const uniPub = await publishFixtureRepo(ingestionRepo, {
      owner: 'rre-uni',
      name: 'unicode',
      commitSha: '3333333333333333333333333333333333333333',
      output: makeOutput(uniNodes, uniEdges),
      ttlDays: 1,
      now: t0,
    });
    const uniDbNodes = await clientA.db
      .select()
      .from(nodes)
      .where(eq(nodes.repoId, uniPub.repository.id));
    const tFn = uniDbNodes.find((n) => n.qualifiedName === 'src/t.ts::fn:t');
    const tFile = uniDbNodes.find((n) => n.qualifiedName === 'file:src/t.ts');
    const c1File = uniDbNodes.find((n) => n.qualifiedName === 'file:src/c1.ts');
    const c1Fn = uniDbNodes.find((n) => n.qualifiedName === 'src/c1.ts::fn:c1');
    const c2File = uniDbNodes.find((n) => n.qualifiedName === 'file:src/c2.ts');
    const c2Fn = uniDbNodes.find((n) => n.qualifiedName === 'src/c2.ts::fn:c2');
    if (!tFn || !tFile || !c1File || !c1Fn || !c2File || !c2Fn) {
      throw new Error('Expected unicode nodes');
    }

    // Exact valid boundary assertions for function target, impacted functions, and call sites
    const uniBundle = await repo.getRiskReportEvidence({
      repoId: uniPub.repository.id,
      nodeId: tFn.id,
      maxDepth: 1,
      now: t0,
    });
    expect(riskReportInternalEvidenceBundleSchema.safeParse(uniBundle).success).toBe(true);
    expect(uniBundle.graphProvenanceVersion).toBe(SNIPPET_PROVENANCE_VERSION);
    expect(uniBundle.targetCandidate).toMatchObject({
      persistedSnippet: emoji4096Utf16,
      snippetStartLine: 1,
      snippetEndLine: 1,
      snippetTruncated: false,
    });
    expect(uniBundle.impactedNodeCandidates.find((c) => c.nodeId === c1Fn.id)).toMatchObject({
      persistedSnippet: cjk4096Utf16,
      snippetStartLine: 1,
      snippetEndLine: 1,
      snippetTruncated: true,
    });
    expect(uniBundle.impactedNodeCandidates.find((c) => c.nodeId === c2Fn.id)).toMatchObject({
      persistedSnippet: '',
      snippetStartLine: null,
      snippetEndLine: null,
      snippetTruncated: true,
    });
    expect(
      uniBundle.callSiteCandidates.find((c) => c.sourceNodeId === c1Fn.id && c.callSiteLine === 2),
    ).toMatchObject({
      persistedCallSiteSnippet: emoji512CallSite,
      callSiteSnippetStartLine: 2,
      callSiteSnippetEndLine: 2,
      callSiteSnippetTruncated: true,
    });
    expect(
      uniBundle.callSiteCandidates.find((c) => c.sourceNodeId === c1Fn.id && c.callSiteLine === 3),
    ).toMatchObject({
      persistedCallSiteSnippet: cjk512CallSite,
      callSiteSnippetStartLine: 3,
      callSiteSnippetEndLine: 3,
      callSiteSnippetTruncated: true,
    });
    expect(uniBundle.callSiteCandidates.find((c) => c.sourceNodeId === c2Fn.id)).toMatchObject({
      persistedCallSiteSnippet: '',
      callSiteSnippetStartLine: null,
      callSiteSnippetEndLine: null,
      callSiteSnippetTruncated: true,
    });

    // Exact valid boundary assertions for file target (8192 ASCII) & impacted files (8192 3-byte BMP = 24576B SQL ceiling & empty)
    const uniFileBundle = await repo.getRiskReportEvidence({
      repoId: uniPub.repository.id,
      nodeId: tFile.id,
      maxDepth: 1,
      now: t0,
    });
    expect(riskReportInternalEvidenceBundleSchema.safeParse(uniFileBundle).success).toBe(true);
    expect(uniFileBundle.targetCandidate).toMatchObject({
      persistedSnippet: ascii8192File,
      snippetStartLine: 1,
      snippetEndLine: 1,
      snippetTruncated: false,
    });
    expect(uniFileBundle.impactedNodeCandidates.find((c) => c.nodeId === c1File.id)).toMatchObject({
      persistedSnippet: cjk8192File,
      snippetStartLine: 1,
      snippetEndLine: 1,
      snippetTruncated: true,
    });
    expect(uniFileBundle.impactedNodeCandidates.find((c) => c.nodeId === c2File.id)).toMatchObject({
      persistedSnippet: '',
      snippetStartLine: null,
      snippetEndLine: null,
      snippetTruncated: true,
    });

    // Deliberate malformed oversized DB rows rejected loudly (never silently truncated or turned into null):
    // 1. Symbol snippet 4097 ASCII chars (within UTF-8 byte cap, caught by JS UTF-16 guard)
    await clientA.db
      .update(nodes)
      .set({ snippet: 'x'.repeat(4097) })
      .where(eq(nodes.id, tFn.id));
    await expectGraphError(
      repo.getRiskReportEvidence({
        repoId: uniPub.repository.id,
        nodeId: tFn.id,
        maxDepth: 1,
        now: t0,
      }),
      'GRAPH_CONTAINMENT_INVALID',
    );
    // 2. Symbol snippet 2049 astral emoji (4098 UTF-16 units)
    await clientA.db
      .update(nodes)
      .set({ snippet: '🚀'.repeat(2049) })
      .where(eq(nodes.id, tFn.id));
    await expectGraphError(
      repo.getRiskReportEvidence({
        repoId: uniPub.repository.id,
        nodeId: tFn.id,
        maxDepth: 1,
        now: t0,
      }),
      'GRAPH_CONTAINMENT_INVALID',
    );
    // 3. File snippet 30,000 bytes (stopped at SQL octet_length wire guard!)
    await clientA.db
      .update(nodes)
      .set({ snippet: 'z'.repeat(30_000) })
      .where(eq(nodes.id, tFile.id));
    await expectGraphError(
      repo.getRiskReportEvidence({
        repoId: uniPub.repository.id,
        nodeId: tFile.id,
        maxDepth: 1,
        now: t0,
      }),
      'GRAPH_CONTAINMENT_INVALID',
    );
    // Restore valid node snippets, then test oversized call-site snippet (513 ASCII & 2000 bytes)
    await clientA.db.update(nodes).set({ snippet: emoji4096Utf16 }).where(eq(nodes.id, tFn.id));
    await clientA.db.update(nodes).set({ snippet: 'ok' }).where(eq(nodes.id, tFile.id));
    await clientA.db
      .update(edges)
      .set({
        callSiteSnippet: 'y'.repeat(513),
        callSiteSnippetStartLine: sql`${edges.callSiteLine}`,
        callSiteSnippetEndLine: sql`${edges.callSiteLine}`,
        callSiteSnippetTruncated: true,
      })
      .where(eq(edges.repoId, uniPub.repository.id));
    await expectGraphError(
      repo.getRiskReportEvidence({
        repoId: uniPub.repository.id,
        nodeId: tFn.id,
        maxDepth: 1,
        now: t0,
      }),
      'GRAPH_CONTAINMENT_INVALID',
    );
    await clientA.db
      .update(edges)
      .set({ callSiteSnippet: 'y'.repeat(2_000) })
      .where(eq(edges.repoId, uniPub.repository.id));
    await expectGraphError(
      repo.getRiskReportEvidence({
        repoId: uniPub.repository.id,
        nodeId: tFn.id,
        maxDepth: 1,
        now: t0,
      }),
      'GRAPH_CONTAINMENT_INVALID',
    );
    await clientA.db
      .update(edges)
      .set({ callSiteSnippet: 'ok()' })
      .where(eq(edges.repoId, uniPub.repository.id));

    // Lifecycle gating matrix & budgets
    await expectGraphError(
      repo.getRiskReportEvidence({ repoId: randomUUID(), nodeId: tFn.id, now: t0 }),
      'REPO_NOT_FOUND',
    );
    await expectGraphError(
      repo.getRiskReportEvidence({ repoId: uniPub.repository.id, nodeId: randomUUID(), now: t0 }),
      'NODE_NOT_FOUND',
    );
    await expectGraphError(
      repo.getRiskReportEvidence({ repoId: uniPub.repository.id, nodeId: tFn.id, now: tPurge }),
      'REPO_EXPIRED',
    );

    const queued = await ingestionRepo.createOrGetActive({
      githubUrl: 'https://github.com/rre-gate/queued',
      owner: 'rre-gate',
      name: 'queued',
      defaultBranch: 'main',
      commitSha: '4444444444444444444444444444444444444444',
      sizeKb: 10,
      now: t0,
    });
    await expectGraphError(
      repo.getRiskReportEvidence({ repoId: queued.repository.id, nodeId: randomUUID(), now: t0 }),
      'GRAPH_NOT_READY',
    );
    await ingestionRepo.failQueuedJobOnEnqueueError({
      repoId: queued.repository.id,
      jobId: queued.job.id,
      now: t0,
    });
    await expectGraphError(
      repo.getRiskReportEvidence({ repoId: queued.repository.id, nodeId: randomUUID(), now: t0 }),
      'REPO_INGESTION_FAILED',
    );

    const legacy = await ingestionRepo.createOrGetActive({
      githubUrl: 'https://github.com/rre-gate/legacy',
      owner: 'rre-gate',
      name: 'legacy',
      defaultBranch: 'main',
      commitSha: '5555555555555555555555555555555555555555',
      sizeKb: 10,
      initialStatus: 'ready',
      now: t0,
    });
    expect(legacy.repository.graphProvenanceVersion).toBeNull();
    await expectGraphError(
      repo.getRiskReportEvidence({ repoId: legacy.repository.id, nodeId: randomUUID(), now: t0 }),
      'LEGACY_GRAPH_UNAVAILABLE',
    );
    await clientA.db
      .update(repositories)
      .set({ status: 'superseded' })
      .where(eq(repositories.id, legacy.repository.id));
    await expectGraphError(
      repo.getRiskReportEvidence({ repoId: legacy.repository.id, nodeId: randomUUID(), now: t0 }),
      'REPO_SUPERSEDED',
    );

    const verifiedEmpty = await ingestionRepo.createOrGetVerifiedEmpty({
      githubUrl: 'https://github.com/rre-gate/empty',
      owner: 'rre-gate',
      name: 'empty',
      defaultBranch: 'main',
      commitSha: '6666666666666666666666666666666666666666',
      sizeKb: 10,
      now: t0,
    });
    expect(verifiedEmpty.repository.graphProvenanceVersion).toBe(SNIPPET_PROVENANCE_VERSION);
    await expectGraphError(
      repo.getRiskReportEvidence({
        repoId: verifiedEmpty.repository.id,
        nodeId: randomUUID(),
        now: t0,
      }),
      'NODE_NOT_FOUND',
    );

    // Traversal budget, target-degree budget, and blast-radius response byte budget enforcement
    const tightBlastRepo = createGraphQueryRepository(clientA.db, {
      blastRadiusLimits: { maxCumulativeRawEdges: 1 },
    });
    await expectGraphError(
      tightBlastRepo.getRiskReportEvidence({
        repoId: uniPub.repository.id,
        nodeId: tFn.id,
        maxDepth: 1,
        now: t0,
      }),
      'BLAST_RADIUS_BUDGET_EXCEEDED',
    );
    const tightTargetDegRepo = createGraphQueryRepository(clientA.db, {
      limits: { maxScannedRawEdges: 1, maxReturnedEdges: 1 },
    });
    await expectGraphError(
      tightTargetDegRepo.getRiskReportEvidence({
        repoId: uniPub.repository.id,
        nodeId: tFn.id,
        maxDepth: 1,
        now: t0,
      }),
      'GRAPH_BUDGET_EXCEEDED',
    );
    const budgetParams = {
      repoId: uniPub.repository.id,
      nodeId: tFn.id,
      maxDepth: 1,
      hubThreshold: 30,
      now: t0,
    };
    const baseBlast = await repo.getBlastRadius(budgetParams);
    const exactBlastBytes = Buffer.byteLength(JSON.stringify(baseBlast), 'utf8');
    const baselineEvidence = await repo.getRiskReportEvidence(budgetParams);

    // Exact complete BlastRadiusResponse UTF-8 byte length MUST succeed and deeply equal baselineEvidence
    const exactByteRepo = createGraphQueryRepository(clientA.db, {
      blastRadiusLimits: { maxResponseBytes: exactBlastBytes },
    });
    const exactByteEvidence = await exactByteRepo.getRiskReportEvidence(budgetParams);
    expect(exactByteEvidence).toEqual(baselineEvidence);

    // Exact complete BlastRadiusResponse UTF-8 byte length minus 1 MUST reject with GRAPH_RESPONSE_TOO_LARGE
    const underByteRepo = createGraphQueryRepository(clientA.db, {
      blastRadiusLimits: { maxResponseBytes: exactBlastBytes - 1 },
    });
    await expectGraphError(
      underByteRepo.getRiskReportEvidence(budgetParams),
      'GRAPH_RESPONSE_TOO_LARGE',
    );
  });

  it('proves single-connection single-transaction bounded query execution, zero nested savepoints, and concurrent snapshot consistency for snippets', async () => {
    if (clientA === undefined || clientB === undefined || isolatedUrl === undefined) {
      throw new Error('Expected initialized clients and isolatedUrl');
    }
    const t0 = new Date('2026-11-28T12:00:00.000Z');

    const gNodes: ExtractedNode[] = [
      mkFolder('src', null),
      mkFile('src/base.ts', 'folder:src', 'export function base() { return "v1"; }'),
      mkDecl(
        'function',
        'src/base.ts',
        'src/base.ts::fn:base',
        'file:src/base.ts',
        true,
        1,
        1,
        'export function base() { return "v1"; }',
      ),
    ];
    const gEdges: ExtractedEdge[] = [];
    for (let i = 1; i <= 10; i += 1) {
      const fp = `src/c${String(i).padStart(2, '0')}.ts`;
      const qn = `${fp}::fn:c${String(i).padStart(2, '0')}`;
      gNodes.push(
        mkFile(fp, 'folder:src', `// v1 file ${String(i)}`, 2),
        mkDecl(
          'function',
          fp,
          qn,
          `file:${fp}`,
          true,
          1,
          2,
          `export function c${String(i)}() { base(); }`,
        ),
      );
      gEdges.push(mkClippedCallEdge(qn, 'src/base.ts::fn:base', 2, `base(); // v1-${String(i)}`));
    }
    const pub = await publishFixtureRepo(ingestionRepo, {
      owner: 'rre-tx',
      name: 'snapshot',
      commitSha: '7777777777777777777777777777777777777777',
      output: makeOutput(gNodes, gEdges),
      now: t0,
    });
    const dbNodes = await clientA.db
      .select()
      .from(nodes)
      .where(eq(nodes.repoId, pub.repository.id));
    const baseFn = dbNodes.find((n) => n.qualifiedName === 'src/base.ts::fn:base');
    if (!baseFn) throw new Error('Expected baseFn');

    // 1. Dedicated max=1 client + Drizzle query logger: proves 1 pool checkout, 0 SAVEPOINTs, 1 batch node query (not 11!), 1 call-site tuple query
    const singleClient = createDbClient({
      databaseUrl: isolatedUrl,
      max: 1,
      connectionTimeoutMillis: 1_000,
    });
    let acquireCount = 0;
    const onAcquire = () => {
      acquireCount += 1;
    };
    singleClient.pool.on('acquire', onAcquire);
    const loggedQueries: string[] = [];
    try {
      const loggedDb = drizzle(singleClient.pool, {
        schema,
        logger: {
          logQuery(query) {
            loggedQueries.push(query);
          },
        },
      });
      const loggedRepo = createGraphQueryRepository(loggedDb);
      const res = await loggedRepo.getRiskReportEvidence({
        repoId: pub.repository.id,
        nodeId: baseFn.id,
        maxDepth: 1,
        now: t0,
      });

      expect(acquireCount).toBe(1);
      expect(singleClient.pool.totalCount).toBe(1);
      expect(singleClient.pool.waitingCount).toBe(0);
      expect(res.impactedNodeCandidates).toHaveLength(10);
      expect(res.callSiteCandidates).toHaveLength(10);
      expect(loggedQueries.some((q) => /savepoint/i.test(q))).toBe(false);
      // Strictly 1 batched snippet query for all 11 nodes (1 target + 10 impacted) and 1 exact-tuple call-site query
      const nodeSnippetQueries = loggedQueries.filter((q) =>
        /octet_length\((?:"nodes"\.)?"snippet"\)/i.test(q),
      );
      const callSiteSnippetQueries = loggedQueries.filter((q) =>
        q.includes('octet_length(e.call_site_snippet)'),
      );
      expect(nodeSnippetQueries).toHaveLength(1);
      expect(callSiteSnippetQueries).toHaveLength(1);
    } finally {
      singleClient.pool.off('acquire', onAcquire);
      await singleClient.close();
    }

    // 2. Concurrent snapshot consistency + nested tx.transaction() detection:
    //    Connection A establishes REPEATABLE READ snapshot; Connection B mutates persisted snippets & commits;
    //    Connection A executes executeRiskReportEvidenceInTransaction and MUST observe original "v1" snippets!
    let markReady!: () => void;
    const snapshotReady = new Promise<void>((r) => {
      markReady = r;
    });
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => {
      releaseGate = r;
    });

    const prepared = prepareBlastRadiusInput({
      repoId: pub.repository.id,
      nodeId: baseFn.id,
      maxDepth: 1,
      now: t0,
    });
    let readErr: unknown = null;
    const snapPromise = runBoundedReadTransaction(clientA.db, async (tx) => {
      const check = await tx
        .select({ id: repositories.id })
        .from(repositories)
        .where(eq(repositories.id, pub.repository.id));
      expect(check).toHaveLength(1);
      markReady();
      await withTimeout(gate, 5_000, 'concurrent snippet gate');
      const nestedSpy = vi.spyOn(tx, 'transaction');
      try {
        const out = await executeRiskReportEvidenceInTransaction(
          tx,
          prepared,
          DEFAULT_GRAPH_QUERY_LIMITS,
          DEFAULT_BLAST_RADIUS_LIMITS,
        );
        expect(nestedSpy).not.toHaveBeenCalled();
        return out.rawBundle;
      } finally {
        nestedSpy.mockRestore();
      }
    }).catch((err: unknown) => {
      readErr = err;
      return null;
    });

    let mutatePromise: Promise<void> | undefined;
    try {
      await withTimeout(snapshotReady, 5_000, 'snapshot ready');
      mutatePromise = clientB.db.transaction(async (txB) => {
        await txB
          .update(nodes)
          .set({
            snippet: 'export function base() { return "MUTATED_V2"; }',
            snippetStartLine: 1,
            snippetEndLine: 1,
            snippetTruncated: true,
          })
          .where(eq(nodes.id, baseFn.id));
        await txB
          .update(edges)
          .set({
            callSiteSnippet: '// v2-ctx\nbase(); // MUTATED_V2',
            callSiteSnippetStartLine: 1,
            callSiteSnippetEndLine: 2,
            callSiteSnippetTruncated: false,
          })
          .where(eq(edges.repoId, pub.repository.id));
      });
      await withTimeout(mutatePromise, 5_000, 'concurrent snippet & provenance mutation');
    } finally {
      releaseGate();
      await Promise.allSettled([snapPromise, mutatePromise]);
    }

    const snapBundle = await snapPromise;
    expect(readErr).toBeNull();
    expect(riskReportInternalEvidenceBundleSchema.safeParse(snapBundle).success).toBe(true);
    expect(snapBundle?.graphProvenanceVersion).toBe(SNIPPET_PROVENANCE_VERSION);
    expect(snapBundle?.callSiteCandidates).toHaveLength(10);
    expect(snapBundle?.targetCandidate).toMatchObject({
      persistedSnippet: 'export function base() { return "v1"; }',
      snippetStartLine: 1,
      snippetEndLine: 1,
      snippetTruncated: false,
    });
    expect(
      snapBundle?.callSiteCandidates.every(
        (c) =>
          c.persistedCallSiteSnippet.includes('v1-') &&
          c.callSiteSnippetStartLine === 2 &&
          c.callSiteSnippetEndLine === 2 &&
          c.callSiteSnippetTruncated === true,
      ),
    ).toBe(true);

    // Subsequent fresh read observes committed V2 text AND mutated provenance metadata atomically
    const freshBundle = await repo.getRiskReportEvidence({
      repoId: pub.repository.id,
      nodeId: baseFn.id,
      maxDepth: 1,
      now: t0,
    });
    expect(riskReportInternalEvidenceBundleSchema.safeParse(freshBundle).success).toBe(true);
    expect(freshBundle.callSiteCandidates).toHaveLength(10);
    expect(freshBundle.targetCandidate).toMatchObject({
      persistedSnippet: 'export function base() { return "MUTATED_V2"; }',
      snippetStartLine: 1,
      snippetEndLine: 1,
      snippetTruncated: true,
    });
    expect(
      freshBundle.callSiteCandidates.every(
        (c) =>
          c.persistedCallSiteSnippet === '// v2-ctx\nbase(); // MUTATED_V2' &&
          c.callSiteSnippetStartLine === 1 &&
          c.callSiteSnippetEndLine === 2 &&
          c.callSiteSnippetTruncated === false,
      ),
    ).toBe(true);
  });

  it('rejects cross-repository target UUIDs and enforces strict repository-local node, edge, and snippet isolation (C2-C)', async () => {
    if (clientA === undefined) throw new Error('Expected clientA');
    const t0 = new Date('2026-11-28T12:30:00.000Z');

    const makeRepoOutput = (tag: 'REPO_A' | 'REPO_B'): AnalysisOutput =>
      makeOutput(
        [
          mkFolder('src', null),
          mkFile('src/shared.ts', 'folder:src', `// ${tag}_FILE_SHARED`, 3),
          mkDecl(
            'function',
            'src/shared.ts',
            'src/shared.ts::fn:run',
            'file:src/shared.ts',
            true,
            1,
            3,
            `export function run() { return "${tag}_TARGET_SNIPPET"; }`,
          ),
          mkFile('src/caller.ts', 'folder:src', `// ${tag}_FILE_CALLER`, 3),
          mkDecl(
            'function',
            'src/caller.ts',
            'src/caller.ts::fn:invoke',
            'file:src/caller.ts',
            true,
            1,
            3,
            `export function invoke() { return "${tag}_CALLER_SNIPPET"; }`,
          ),
        ],
        [
          mkClippedCallEdge(
            'src/caller.ts::fn:invoke',
            'src/shared.ts::fn:run',
            2,
            `run(); // ${tag}_CALLSITE`,
          ),
        ],
      );

    const pubA = await publishFixtureRepo(ingestionRepo, {
      owner: 'rre-iso',
      name: 'repo-a',
      commitSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      output: makeRepoOutput('REPO_A'),
      now: t0,
    });
    const pubB = await publishFixtureRepo(ingestionRepo, {
      owner: 'rre-iso',
      name: 'repo-b',
      commitSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      output: makeRepoOutput('REPO_B'),
      now: t0,
    });

    const nodesA = await clientA.db
      .select()
      .from(nodes)
      .where(eq(nodes.repoId, pubA.repository.id));
    const nodesB = await clientA.db
      .select()
      .from(nodes)
      .where(eq(nodes.repoId, pubB.repository.id));
    const edgesA = await clientA.db
      .select()
      .from(edges)
      .where(eq(edges.repoId, pubA.repository.id));
    const edgesB = await clientA.db
      .select()
      .from(edges)
      .where(eq(edges.repoId, pubB.repository.id));

    const targetA = nodesA.find((n) => n.qualifiedName === 'src/shared.ts::fn:run');
    const callerA = nodesA.find((n) => n.qualifiedName === 'src/caller.ts::fn:invoke');
    const targetB = nodesB.find((n) => n.qualifiedName === 'src/shared.ts::fn:run');
    const callerB = nodesB.find((n) => n.qualifiedName === 'src/caller.ts::fn:invoke');
    const edgeA = edgesA[0];
    const edgeB = edgesB[0];
    if (!targetA || !callerA || !targetB || !callerB || !edgeA || !edgeB) {
      throw new Error('Expected persisted nodes and edges for both isolation repositories');
    }

    // Cross-repository target UUID rejected with NODE_NOT_FOUND in both directions
    await expectGraphError(
      repo.getRiskReportEvidence({
        repoId: pubA.repository.id,
        nodeId: targetB.id,
        maxDepth: 1,
        now: t0,
      }),
      'NODE_NOT_FOUND',
    );
    await expectGraphError(
      repo.getRiskReportEvidence({
        repoId: pubB.repository.id,
        nodeId: targetA.id,
        maxDepth: 1,
        now: t0,
      }),
      'NODE_NOT_FOUND',
    );

    // Valid repository-local queries return strictly matching IDs and non-leaking snippet markers
    const bundleA = await repo.getRiskReportEvidence({
      repoId: pubA.repository.id,
      nodeId: targetA.id,
      maxDepth: 1,
      now: t0,
    });
    expect(riskReportInternalEvidenceBundleSchema.safeParse(bundleA).success).toBe(true);
    expect(bundleA.repository.repoId).toBe(pubA.repository.id);
    expect(bundleA.target.id).toBe(targetA.id);
    expect(bundleA.target.repoId).toBe(pubA.repository.id);
    expect(bundleA.targetCandidate).toMatchObject({
      nodeId: targetA.id,
      persistedSnippet: 'export function run() { return "REPO_A_TARGET_SNIPPET"; }',
    });
    expect(bundleA.impactedNodeCandidates.map((c) => c.nodeId)).toEqual([callerA.id]);
    expect(bundleA.impactedNodeCandidates[0]?.persistedSnippet).toBe(
      'export function invoke() { return "REPO_A_CALLER_SNIPPET"; }',
    );
    expect(bundleA.callSiteCandidates.map((c) => c.edgeId)).toEqual([edgeA.id]);
    expect(bundleA.callSiteCandidates[0]?.persistedCallSiteSnippet).toBe(
      'run(); // REPO_A_CALLSITE',
    );
    expect(JSON.stringify(bundleA)).not.toContain('REPO_B_');

    const bundleB = await repo.getRiskReportEvidence({
      repoId: pubB.repository.id,
      nodeId: targetB.id,
      maxDepth: 1,
      now: t0,
    });
    expect(riskReportInternalEvidenceBundleSchema.safeParse(bundleB).success).toBe(true);
    expect(bundleB.repository.repoId).toBe(pubB.repository.id);
    expect(bundleB.target.id).toBe(targetB.id);
    expect(bundleB.target.repoId).toBe(pubB.repository.id);
    expect(bundleB.targetCandidate).toMatchObject({
      nodeId: targetB.id,
      persistedSnippet: 'export function run() { return "REPO_B_TARGET_SNIPPET"; }',
    });
    expect(bundleB.impactedNodeCandidates.map((c) => c.nodeId)).toEqual([callerB.id]);
    expect(bundleB.impactedNodeCandidates[0]?.persistedSnippet).toBe(
      'export function invoke() { return "REPO_B_CALLER_SNIPPET"; }',
    );
    expect(bundleB.callSiteCandidates.map((c) => c.edgeId)).toEqual([edgeB.id]);
    expect(bundleB.callSiteCandidates[0]?.persistedCallSiteSnippet).toBe(
      'run(); // REPO_B_CALLSITE',
    );
    expect(JSON.stringify(bundleB)).not.toContain('REPO_A_');
  });

  it('prevents Cartesian call-site matching with adversarial overlapping source/target/line dimensions via exact-tuple SQL (C2-D)', async () => {
    if (clientA === undefined) throw new Error('Expected clientA');
    const t0 = new Date('2026-11-28T13:00:00.000Z');

    // Target file exports fnX & fnY plus unexported privZ.
    // Canonical caller order (hop=1, isHub=false, inDegreeDistinct=0): a_caller.ts < b_caller.ts
    //   Tuples #1..#19: (callerA -> fnX @ lines 1..19)
    //   Tuple  #20:     (callerB -> fnY @ line 1)
    //   Tuple  #21:     (callerB -> fnX @ line 2)  [probe row: sets additionalCallSitesBeyondCap=true, NOT returned]
    //   Tuple  #22:     (callerB -> fnY @ line 19) [adversarial decoy: callerB in #20/#21, fnY in #20, line 19 in #19!]
    //   Private edge:   (callerB -> privZ @ line 3) [unexported: excluded from file target blast radius]
    const advNodes: ExtractedNode[] = [
      mkFolder('src', null),
      mkFile(
        'src/target.ts',
        'folder:src',
        'export function fnX() {}\nexport function fnY() {}',
        20,
      ),
      mkDecl(
        'function',
        'src/target.ts',
        'src/target.ts::fn:fnX',
        'file:src/target.ts',
        true,
        1,
        5,
        'export function fnX() {}',
      ),
      mkDecl(
        'function',
        'src/target.ts',
        'src/target.ts::fn:fnY',
        'file:src/target.ts',
        true,
        6,
        10,
        'export function fnY() {}',
      ),
      mkDecl(
        'function',
        'src/target.ts',
        'src/target.ts::fn:privZ',
        'file:src/target.ts',
        false,
        11,
        15,
        'function privZ() {}',
      ),
      mkFile('src/a_caller.ts', 'folder:src', '// callerA file', 25),
      mkDecl(
        'function',
        'src/a_caller.ts',
        'src/a_caller.ts::fn:callerA',
        'file:src/a_caller.ts',
        true,
        1,
        25,
        'export function callerA() {}',
      ),
      mkFile('src/b_caller.ts', 'folder:src', '// callerB file', 25),
      mkDecl(
        'function',
        'src/b_caller.ts',
        'src/b_caller.ts::fn:callerB',
        'file:src/b_caller.ts',
        true,
        1,
        25,
        'export function callerB() {}',
      ),
    ];
    const advEdges: ExtractedEdge[] = [];
    for (let line = 1; line <= 19; line += 1) {
      advEdges.push(
        mkClippedCallEdge(
          'src/a_caller.ts::fn:callerA',
          'src/target.ts::fn:fnX',
          line,
          `callerA_fnX_L${String(line)}`,
        ),
      );
    }
    advEdges.push(
      mkClippedCallEdge(
        'src/b_caller.ts::fn:callerB',
        'src/target.ts::fn:fnY',
        1,
        'callerB_fnY_L1',
      ),
      mkClippedCallEdge(
        'src/b_caller.ts::fn:callerB',
        'src/target.ts::fn:fnX',
        2,
        'callerB_fnX_L2',
      ),
      mkClippedCallEdge(
        'src/b_caller.ts::fn:callerB',
        'src/target.ts::fn:fnY',
        19,
        'callerB_fnY_L19',
      ),
      mkClippedCallEdge(
        'src/b_caller.ts::fn:callerB',
        'src/target.ts::fn:privZ',
        3,
        'callerB_privZ_L3',
      ),
    );

    const advPub = await publishFixtureRepo(ingestionRepo, {
      owner: 'rre-adv',
      name: 'exact-tuple',
      commitSha: 'cccccccccccccccccccccccccccccccccccccccc',
      output: makeOutput(advNodes, advEdges),
      now: t0,
    });

    const dbNodes = await clientA.db
      .select()
      .from(nodes)
      .where(eq(nodes.repoId, advPub.repository.id));
    const dbEdges = await clientA.db
      .select()
      .from(edges)
      .where(eq(edges.repoId, advPub.repository.id));
    const nodeByQn = new Map(dbNodes.map((n) => [n.qualifiedName, n]));

    const targetFile = nodeByQn.get('file:src/target.ts');
    const fnX = nodeByQn.get('src/target.ts::fn:fnX');
    const fnY = nodeByQn.get('src/target.ts::fn:fnY');
    const privZ = nodeByQn.get('src/target.ts::fn:privZ');
    const callerA = nodeByQn.get('src/a_caller.ts::fn:callerA');
    const callerB = nodeByQn.get('src/b_caller.ts::fn:callerB');
    if (!targetFile || !fnX || !fnY || !privZ || !callerA || !callerB) {
      throw new Error('Expected adversarial fixture nodes');
    }

    const findPersistedEdge = (srcId: string, tgtId: string, line: number) => {
      const found = dbEdges.find(
        (e) => e.sourceNodeId === srcId && e.targetNodeId === tgtId && e.callSiteLine === line,
      );
      if (found === undefined) {
        throw new Error(`Missing persisted edge (${srcId} -> ${tgtId} @L${String(line)})`);
      }
      return found;
    };

    const expected20 = [
      ...Array.from({ length: 19 }, (_, idx) => {
        const line = idx + 1;
        const e = findPersistedEdge(callerA.id, fnX.id, line);
        return {
          edgeId: e.id,
          sourceNodeId: callerA.id,
          targetNodeId: fnX.id,
          callSiteLine: line,
          persistedCallSiteSnippet: `callerA_fnX_L${String(line)}`,
        };
      }),
      (() => {
        const e = findPersistedEdge(callerB.id, fnY.id, 1);
        return {
          edgeId: e.id,
          sourceNodeId: callerB.id,
          targetNodeId: fnY.id,
          callSiteLine: 1,
          persistedCallSiteSnippet: 'callerB_fnY_L1',
        };
      })(),
    ];
    const probeEdge21 = findPersistedEdge(callerB.id, fnX.id, 2);
    const adversarialEdge22 = findPersistedEdge(callerB.id, fnY.id, 19);
    const privateEdge = findPersistedEdge(callerB.id, privZ.id, 3);

    const loggedQueries: string[] = [];
    const loggedDb = drizzle(clientA.pool, {
      schema,
      logger: {
        logQuery(query) {
          loggedQueries.push(query);
        },
      },
    });
    const loggedRepo = createGraphQueryRepository(loggedDb);

    const res = await loggedRepo.getRiskReportEvidence({
      repoId: advPub.repository.id,
      nodeId: targetFile.id,
      maxDepth: 1,
      hubThreshold: 30,
      now: t0,
    });

    expect(riskReportInternalEvidenceBundleSchema.safeParse(res).success).toBe(true);
    expect(res.additionalCallSitesBeyondCap).toBe(true);
    expect(res.callSiteCandidates).toHaveLength(20);
    expect(
      res.callSiteCandidates.map((c) => ({
        edgeId: c.edgeId,
        sourceNodeId: c.sourceNodeId,
        targetNodeId: c.targetNodeId,
        callSiteLine: c.callSiteLine,
        persistedCallSiteSnippet: c.persistedCallSiteSnippet,
      })),
    ).toEqual(expected20);

    // 21st probe edge, 22nd adversarial Cartesian decoy, and private call edge MUST NOT be returned
    const returnedEdgeIds = new Set(res.callSiteCandidates.map((c) => c.edgeId));
    expect(returnedEdgeIds.has(probeEdge21.id)).toBe(false);
    expect(returnedEdgeIds.has(adversarialEdge22.id)).toBe(false);
    expect(returnedEdgeIds.has(privateEdge.id)).toBe(false);

    // Verify exact-tuple SQL join strategy was executed strictly once
    const callSiteSqls = loggedQueries.filter((q) =>
      q.includes('octet_length(e.call_site_snippet)'),
    );
    expect(callSiteSqls).toHaveLength(1);
    expect(callSiteSqls[0]).toMatch(/FROM\s*\(VALUES\s/i);
    expect(callSiteSqls[0]).toContain('e.source_node_id = req.source_node_id');
    expect(callSiteSqls[0]).toContain('e.target_node_id = req.target_node_id');
    expect(callSiteSqls[0]).toContain('e.call_site_line = req.call_site_line');
  });

  it('retrieves genuine historical marker-NULL evidence without breaking Phase 6 queries and rejects SQL-valid provenance corruption with sanitized errors (Batch 7.3A.2c)', async () => {
    if (clientA === undefined) throw new Error('Expected clientA');
    const t0 = new Date('2026-11-28T13:30:00.000Z');
    const secretSentinel = ['SECRET', 'PROV', 'CORRUPTION', 'SENTINEL', '73A2C'].join('_');
    const validTargetSnippet = `export function run() {\n  return "${secretSentinel}";\n}`;

    const mkProvGraph = (): AnalysisOutput =>
      makeOutput(
        [
          mkFolder('src', null),
          mkFile('src/target.ts', 'folder:src', validTargetSnippet, 5),
          mkDecl(
            'function',
            'src/target.ts',
            'src/target.ts::fn:run',
            'file:src/target.ts',
            true,
            1,
            5,
            validTargetSnippet,
          ),
          mkFile('src/caller.ts', 'folder:src', '// caller file', 15),
          mkDecl(
            'function',
            'src/caller.ts',
            'src/caller.ts::fn:invoke',
            'file:src/caller.ts',
            true,
            1,
            15,
            'export function invoke() { run(); }',
          ),
        ],
        [
          mkImportEdge('file:src/caller.ts', 'file:src/target.ts'),
          mkClippedCallEdge(
            'src/caller.ts::fn:invoke',
            'src/target.ts::fn:run',
            10,
            `run(); // ${secretSentinel}`,
          ),
        ],
      );

    // 1. Complete atomic historical simulation (clears repo marker AND every node/edge provenance triple together)
    const histPub = await publishFixtureRepo(ingestionRepo, {
      owner: 'rre-prov',
      name: 'historical-complete',
      commitSha: 'd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1',
      output: mkProvGraph(),
      now: t0,
    });
    await clientA.db.transaction(async (tx) => {
      await tx
        .update(repositories)
        .set({ graphProvenanceVersion: null })
        .where(eq(repositories.id, histPub.repository.id));
      await tx
        .update(nodes)
        .set({ snippetStartLine: null, snippetEndLine: null, snippetTruncated: null })
        .where(eq(nodes.repoId, histPub.repository.id));
      await tx
        .update(edges)
        .set({
          callSiteSnippetStartLine: null,
          callSiteSnippetEndLine: null,
          callSiteSnippetTruncated: null,
        })
        .where(eq(edges.repoId, histPub.repository.id));
    });

    const histNodes = await clientA.db
      .select()
      .from(nodes)
      .where(eq(nodes.repoId, histPub.repository.id));
    const histTarget = histNodes.find((n) => n.qualifiedName === 'src/target.ts::fn:run');
    const histCaller = histNodes.find((n) => n.qualifiedName === 'src/caller.ts::fn:invoke');
    if (!histTarget || !histCaller) throw new Error('Expected historical fixture nodes');

    // Ordinary Phase 6 graph queries remain completely unaffected for historical marker-NULL repos
    const histGraphView = await repo.getRepositoryGraph({
      repoId: histPub.repository.id,
      level: 'file',
      now: t0,
    });
    expect(histGraphView.nodes).toHaveLength(2);
    const histDetail = await repo.getNodeDetail({
      repoId: histPub.repository.id,
      nodeId: histTarget.id,
      now: t0,
    });
    expect(histDetail.node.snippet).toBe(validTargetSnippet);
    const histBlast = await repo.getBlastRadius({
      repoId: histPub.repository.id,
      nodeId: histTarget.id,
      maxDepth: 1,
      now: t0,
    });
    expect(histBlast.summary.totalImpactedNodes).toBe(1);

    // Internal evidence bundle returns marker=null and all 6 row provenance fields=null
    const histBundle = await repo.getRiskReportEvidence({
      repoId: histPub.repository.id,
      nodeId: histTarget.id,
      maxDepth: 1,
      now: t0,
    });
    expect(riskReportInternalEvidenceBundleSchema.safeParse(histBundle).success).toBe(true);
    expect(histBundle.graphProvenanceVersion).toBeNull();
    expect(histBundle.targetCandidate).toMatchObject({
      persistedSnippet: validTargetSnippet,
      snippetStartLine: null,
      snippetEndLine: null,
      snippetTruncated: null,
    });
    expect(histBundle.impactedNodeCandidates[0]).toMatchObject({
      snippetStartLine: null,
      snippetEndLine: null,
      snippetTruncated: null,
    });
    expect(histBundle.callSiteCandidates[0]).toMatchObject({
      callSiteSnippetStartLine: null,
      callSiteSnippetEndLine: null,
      callSiteSnippetTruncated: null,
    });

    expect(histBundle.impactedNodeCandidates).toHaveLength(1);
    expect(histBundle.callSiteCandidates).toHaveLength(1);

    const expectSanitizedIntegrityError = async (promise: Promise<unknown>): Promise<void> => {
      const err = await expectGraphError(promise, 'GRAPH_CONTAINMENT_INVALID');
      expect(err.message).toBe(
        'Assembled internal risk-report evidence failed contract validation.',
      );
      expect(err.message).not.toContain(secretSentinel);
      expect(err.message).not.toContain('src/target.ts');
      expect(err.details).toBeUndefined();
    };

    // 2. Historical marker-NULL repo with non-NULL node metadata (SQL-valid, caught by retrieval contract)
    await clientA.db
      .update(nodes)
      .set({ snippetStartLine: 1, snippetEndLine: 3, snippetTruncated: true })
      .where(eq(nodes.id, histTarget.id));
    await expectSanitizedIntegrityError(
      repo.getRiskReportEvidence({
        repoId: histPub.repository.id,
        nodeId: histTarget.id,
        maxDepth: 1,
        now: t0,
      }),
    );
    await clientA.db
      .update(nodes)
      .set({ snippetStartLine: null, snippetEndLine: null, snippetTruncated: null })
      .where(eq(nodes.id, histTarget.id));

    // 3. Historical marker-NULL repo with non-NULL CALLS metadata (SQL-valid, caught by retrieval contract)
    await clientA.db
      .update(edges)
      .set({
        callSiteSnippetStartLine: 10,
        callSiteSnippetEndLine: 10,
        callSiteSnippetTruncated: true,
      })
      .where(and(eq(edges.repoId, histPub.repository.id), eq(edges.edgeType, 'CALLS')));
    await expectSanitizedIntegrityError(
      repo.getRiskReportEvidence({
        repoId: histPub.repository.id,
        nodeId: histTarget.id,
        maxDepth: 1,
        now: t0,
      }),
    );

    // 4. Versioned repo corruption matrix (every mutation passes PostgreSQL 0002 CHECKs and reaches retrieval validation)
    const v1Pub = await publishFixtureRepo(ingestionRepo, {
      owner: 'rre-prov',
      name: 'versioned-corrupt',
      commitSha: 'd2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2',
      output: mkProvGraph(),
      now: t0,
    });
    const v1Nodes = await clientA.db
      .select()
      .from(nodes)
      .where(eq(nodes.repoId, v1Pub.repository.id));
    const v1Target = v1Nodes.find((n) => n.qualifiedName === 'src/target.ts::fn:run');
    if (!v1Target) throw new Error('Expected v1Target');

    // Positive control: validate the uncorrupted versioned graph before any mutations.
    const validBundle = await repo.getRiskReportEvidence({
      repoId: v1Pub.repository.id,
      nodeId: v1Target.id,
      maxDepth: 1,
      now: t0,
    });
    expect(validBundle.graphProvenanceVersion).toBe(SNIPPET_PROVENANCE_VERSION);
    expect(validBundle.impactedNodeCandidates).toHaveLength(1);
    expect(validBundle.callSiteCandidates).toHaveLength(1);

    // 4a. Versioned repo with a selected node row missing provenance (all-NULL triple)
    await clientA.db
      .update(nodes)
      .set({ snippetStartLine: null, snippetEndLine: null, snippetTruncated: null })
      .where(eq(nodes.id, v1Target.id));
    await expectSanitizedIntegrityError(
      repo.getRiskReportEvidence({
        repoId: v1Pub.repository.id,
        nodeId: v1Target.id,
        maxDepth: 1,
        now: t0,
      }),
    );
    await clientA.db
      .update(nodes)
      .set({ snippetStartLine: 1, snippetEndLine: 3, snippetTruncated: true })
      .where(eq(nodes.id, v1Target.id));

    // 4b. Versioned repo with a selected CALLS row missing provenance (all-NULL triple)
    await clientA.db
      .update(edges)
      .set({
        callSiteSnippetStartLine: null,
        callSiteSnippetEndLine: null,
        callSiteSnippetTruncated: null,
      })
      .where(and(eq(edges.repoId, v1Pub.repository.id), eq(edges.edgeType, 'CALLS')));
    await expectSanitizedIntegrityError(
      repo.getRiskReportEvidence({
        repoId: v1Pub.repository.id,
        nodeId: v1Target.id,
        maxDepth: 1,
        now: t0,
      }),
    );
    await clientA.db
      .update(edges)
      .set({
        callSiteSnippetStartLine: 10,
        callSiteSnippetEndLine: 10,
        callSiteSnippetTruncated: true,
      })
      .where(and(eq(edges.repoId, v1Pub.repository.id), eq(edges.edgeType, 'CALLS')));

    // 4c. Valid SQL range (1..3 within 1..5) with mismatched 1-line snippet text
    await clientA.db
      .update(nodes)
      .set({ snippet: `export function run() { return "${secretSentinel}"; }` })
      .where(eq(nodes.id, v1Target.id));
    await expectSanitizedIntegrityError(
      repo.getRiskReportEvidence({
        repoId: v1Pub.repository.id,
        nodeId: v1Target.id,
        maxDepth: 1,
        now: t0,
      }),
    );

    // 4d. CR corruption permitted by PostgreSQL text columns
    await clientA.db
      .update(nodes)
      .set({ snippet: `line1\r\n${secretSentinel}\r\nline3` })
      .where(eq(nodes.id, v1Target.id));
    await expectSanitizedIntegrityError(
      repo.getRiskReportEvidence({
        repoId: v1Pub.repository.id,
        nodeId: v1Target.id,
        maxDepth: 1,
        now: t0,
      }),
    );
    await clientA.db
      .update(nodes)
      .set({ snippet: validTargetSnippet })
      .where(eq(nodes.id, v1Target.id));

    // 4e. Invalid CALLS context window radius (10 - 4 = 6 > 5), valid under SQL CHECK but rejected by contract
    await clientA.db
      .update(edges)
      .set({
        callSiteSnippet: `l4\nl5\nl6\nl7\nl8\nl9\nrun(); // ${secretSentinel}`,
        callSiteSnippetStartLine: 4,
        callSiteSnippetEndLine: 10,
        callSiteSnippetTruncated: true,
      })
      .where(and(eq(edges.repoId, v1Pub.repository.id), eq(edges.edgeType, 'CALLS')));
    await expectSanitizedIntegrityError(
      repo.getRiskReportEvidence({
        repoId: v1Pub.repository.id,
        nodeId: v1Target.id,
        maxDepth: 1,
        now: t0,
      }),
    );
  });
});
