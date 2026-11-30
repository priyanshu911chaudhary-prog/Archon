import {
  DEFAULT_MAX_CALL_SITE_SNIPPET_CHARS,
  DEFAULT_MAX_FILE_SNIPPET_CHARS,
  DEFAULT_MAX_SYMBOL_SNIPPET_CHARS,
  RISK_REPORT_MAX_CALL_SITE_CANDIDATES,
  RISK_REPORT_MAX_IMPACTED_NODE_CANDIDATES,
  SNIPPET_PROVENANCE_VERSION,
  riskReportInternalEvidenceBundleSchema,
  type BlastRadiusResponse,
  type RiskReportInternalCallSiteCandidate,
  type RiskReportInternalEvidenceBundle,
  type RiskReportInternalNodeCandidate,
  type SnippetProvenanceVersion,
} from '@archon/shared';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  assertBlastRadiusResponseBudget,
  executeBlastRadiusInTransaction,
  prepareBlastRadiusInput,
  validateBlastRadiusLimits,
  type BlastRadiusLimits,
  type GetBlastRadiusInput,
  type PreparedBlastRadiusInput,
} from './blast-radius.js';
import type { ArchonDatabase } from './client.js';
import {
  DEFAULT_GRAPH_READ_TX_TIMEOUT_CONFIG,
  GraphQueryError,
  ZERO_DEGREE_STATS,
  loadNodeIncomingDegrees,
  runBoundedReadTransaction,
  validateGraphQueryLimits,
  type GraphQueryLimits,
} from './graph-query-helpers.js';
import type { ArchonTransaction, TransactionTimeoutConfig } from './repository.js';
import { isEmptyJsTsRepository, nodes } from './schema.js';

/**
 * Input for deterministic risk-report internal evidence assembly (reuses blast-radius input shape).
 */
export type GetRiskReportEvidenceInput = GetBlastRadiusInput;

/**
 * Dedicated capability interface for server-internal risk-report evidence retrieval.
 * Kept separate from `GraphQueryRepository` so existing Phase 6 consumers remain untouched.
 */
export interface RiskReportEvidenceRepository {
  getRiskReportEvidence(
    input: GetRiskReportEvidenceInput,
  ): Promise<RiskReportInternalEvidenceBundle>;
}

/**
 * Conservative SQL UTF-8 byte ceilings guarding the DB-to-application wire boundary before
 * exact JavaScript UTF-16 code-unit validation. In UTF-8, the maximum byte-to-UTF-16-code-unit
 * ratio is strictly 3 bytes per code unit (BMP 3-byte characters; astral characters are 4 bytes
 * for 2 UTF-16 units = 2.0), so no valid snippet can ever exceed `3 * maxUtf16CodeUnits` bytes.
 */
const MAX_FILE_SNIPPET_UTF8_BYTES = DEFAULT_MAX_FILE_SNIPPET_CHARS * 3;
const MAX_SYMBOL_SNIPPET_UTF8_BYTES = DEFAULT_MAX_SYMBOL_SNIPPET_CHARS * 3;
const MAX_CALL_SITE_SNIPPET_UTF8_BYTES = DEFAULT_MAX_CALL_SITE_SNIPPET_CHARS * 3;
const CALL_SITE_PROBE_LIMIT = RISK_REPORT_MAX_CALL_SITE_CANDIDATES + 1;
const MIN_PG_INT32 = -2_147_483_648 as const;
const MAX_PG_INT32 = 2_147_483_647 as const;

interface SelectedCallSiteTuple {
  readonly ordinal: number;
  readonly sourceNodeId: string;
  readonly targetNodeId: string;
  readonly callSiteLine: number;
}

export interface RiskReportEvidenceTransactionResult {
  readonly blastResponse: BlastRadiusResponse;
  readonly rawBundle: RiskReportInternalEvidenceBundle;
}

function readRequiredString(row: Record<string, unknown>, col: string): string {
  const val = row[col];
  if (typeof val !== 'string' || val.length === 0) {
    throw new GraphQueryError(
      'GRAPH_CONTAINMENT_INVALID',
      'Persisted call-site evidence row is missing required text metadata.',
    );
  }
  return val;
}

function readRequiredInt(row: Record<string, unknown>, col: string): number {
  const val = row[col];
  if (typeof val === 'number' && Number.isSafeInteger(val)) {
    return val;
  }
  if (typeof val === 'string' && /^\d+$/.test(val)) {
    const parsed = Number.parseInt(val, 10);
    if (Number.isSafeInteger(parsed)) {
      return parsed;
    }
  }
  throw new GraphQueryError(
    'GRAPH_CONTAINMENT_INVALID',
    'Persisted call-site evidence row has invalid integer metadata.',
  );
}

function readRequiredBool(row: Record<string, unknown>, col: string): boolean {
  const val = row[col];
  if (typeof val === 'boolean') {
    return val;
  }
  throw new GraphQueryError(
    'GRAPH_CONTAINMENT_INVALID',
    'Persisted call-site evidence row has invalid boolean metadata.',
  );
}

function readNullableString(row: Record<string, unknown>, col: string): string | null {
  const val = row[col];
  if (val === null) {
    return null;
  }
  if (typeof val === 'string') {
    return val;
  }
  throw new GraphQueryError(
    'GRAPH_CONTAINMENT_INVALID',
    'Persisted call-site evidence row has invalid snippet metadata.',
  );
}

function readNullablePgInt32(row: Record<string, unknown>, col: string): number | null {
  if (!(col in row)) {
    throw new GraphQueryError(
      'GRAPH_CONTAINMENT_INVALID',
      'Persisted call-site evidence row is missing expected integer provenance metadata.',
    );
  }
  const val = row[col];
  if (val === null) {
    return null;
  }
  if (
    typeof val === 'number' &&
    Number.isSafeInteger(val) &&
    val >= MIN_PG_INT32 &&
    val <= MAX_PG_INT32
  ) {
    return val;
  }
  throw new GraphQueryError(
    'GRAPH_CONTAINMENT_INVALID',
    'Persisted call-site evidence row has invalid integer provenance metadata.',
  );
}

function readNullableBool(row: Record<string, unknown>, col: string): boolean | null {
  if (!(col in row)) {
    throw new GraphQueryError(
      'GRAPH_CONTAINMENT_INVALID',
      'Persisted call-site evidence row is missing expected boolean provenance metadata.',
    );
  }
  const val = row[col];
  if (val === null) {
    return null;
  }
  if (typeof val === 'boolean') {
    return val;
  }
  throw new GraphQueryError(
    'GRAPH_CONTAINMENT_INVALID',
    'Persisted call-site evidence row has invalid boolean provenance metadata.',
  );
}

function readRepositoryProvenanceVersion(
  rawVersion: number | null,
): SnippetProvenanceVersion | null {
  if (rawVersion === null) {
    return null;
  }
  if (rawVersion === SNIPPET_PROVENANCE_VERSION) {
    return SNIPPET_PROVENANCE_VERSION;
  }
  throw new GraphQueryError(
    'GRAPH_CONTAINMENT_INVALID',
    'Persisted repository carries an unsupported graph provenance version.',
  );
}

function assertValidPersistedNodeSnippet(
  nodeType: string,
  snippetOversized: boolean,
  snippet: string | null,
  startLine: number | null,
  endLine: number | null,
): void {
  if (snippetOversized) {
    throw new GraphQueryError(
      'GRAPH_CONTAINMENT_INVALID',
      'Persisted node snippet exceeds maximum allowed storage size.',
    );
  }
  if (nodeType === 'folder') {
    if (startLine !== null || endLine !== null || snippet !== null) {
      throw new GraphQueryError(
        'GRAPH_CONTAINMENT_INVALID',
        'Persisted folder node unexpectedly carries source lines or snippet text.',
      );
    }
    return;
  }
  if (startLine !== null && endLine !== null && endLine < startLine) {
    throw new GraphQueryError(
      'GRAPH_CONTAINMENT_INVALID',
      'Persisted node has an invalid line range.',
    );
  }
  if (snippet !== null) {
    const maxUtf16Units =
      nodeType === 'file' ? DEFAULT_MAX_FILE_SNIPPET_CHARS : DEFAULT_MAX_SYMBOL_SNIPPET_CHARS;
    if (snippet.length > maxUtf16Units) {
      throw new GraphQueryError(
        'GRAPH_CONTAINMENT_INVALID',
        'Persisted node snippet exceeds maximum allowed UTF-16 character bound.',
      );
    }
  }
}

/**
 * Selects up to 21 distinct direct (hop-1) call-site tuples across ALL hop-1 impacted nodes
 * (not limited to the top-10 node candidates).
 *
 * Deterministic call-site ordering policy:
 * 1. Canonical hop-1 impacted caller order (`BlastRadiusResponse.impactedNodes`, already sorted by
 *    `compareBlastRadiusImpactedNodes`: `hop ASC, isHub DESC, inDegreeDistinct DESC, filePath ASC,
 *    qualifiedName ASC, id ASC`).
 * 2. Within each caller, canonical call-site order (`compareBlastRadiusCallSites`:
 *    `callSiteLine ASC, viaNodeId ASC`).
 */
function selectDirectCallSiteTuples(
  blastResponse: BlastRadiusResponse,
): readonly SelectedCallSiteTuple[] {
  const tuples: SelectedCallSiteTuple[] = [];
  const seen = new Set<string>();

  for (const impacted of blastResponse.impactedNodes) {
    if (impacted.hop !== 1) {
      continue;
    }
    for (const site of impacted.callSites) {
      const key = `${impacted.id}\0${site.viaNodeId}\0${String(site.callSiteLine)}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      tuples.push({
        ordinal: tuples.length + 1,
        sourceNodeId: impacted.id,
        targetNodeId: site.viaNodeId,
        callSiteLine: site.callSiteLine,
      });
      if (tuples.length >= CALL_SITE_PROBE_LIMIT) {
        return tuples;
      }
    }
  }

  return tuples;
}

async function loadCallSiteCandidatesByTuples(
  tx: ArchonTransaction,
  repoId: string,
  selectedTuples: readonly SelectedCallSiteTuple[],
): Promise<{
  readonly candidates: readonly RiskReportInternalCallSiteCandidate[];
  readonly additionalCallSitesBeyondCap: boolean;
}> {
  if (selectedTuples.length === 0) {
    return { candidates: [], additionalCallSitesBeyondCap: false };
  }

  const tupleValuesSql = sql.join(
    selectedTuples.map(
      (t) =>
        sql`(${t.ordinal}::int, ${t.sourceNodeId}::uuid, ${t.targetNodeId}::uuid, ${t.callSiteLine}::int)`,
    ),
    sql`, `,
  );

  const execRes = await tx.execute(sql`
    SELECT
      req.ord AS ord,
      e.id AS edge_id,
      e.source_node_id AS source_node_id,
      e.target_node_id AS target_node_id,
      e.call_site_line AS call_site_line,
      (e.call_site_snippet IS NOT NULL AND octet_length(e.call_site_snippet) > ${MAX_CALL_SITE_SNIPPET_UTF8_BYTES}) AS snippet_oversized,
      CASE
        WHEN e.call_site_snippet IS NOT NULL AND octet_length(e.call_site_snippet) <= ${MAX_CALL_SITE_SNIPPET_UTF8_BYTES}
          THEN e.call_site_snippet
        ELSE NULL
      END AS call_site_snippet,
      e.call_site_snippet_start_line AS call_site_snippet_start_line,
      e.call_site_snippet_end_line AS call_site_snippet_end_line,
      e.call_site_snippet_truncated AS call_site_snippet_truncated,
      src.qualified_name AS source_qualified_name,
      src.file_path AS source_file_path,
      tgt.qualified_name AS target_qualified_name
    FROM (VALUES ${tupleValuesSql}) AS req(ord, source_node_id, target_node_id, call_site_line)
    INNER JOIN edges e
      ON e.repo_id = ${repoId}::uuid
      AND e.edge_type = 'CALLS'
      AND e.source_node_id = req.source_node_id
      AND e.target_node_id = req.target_node_id
      AND e.call_site_line = req.call_site_line
    INNER JOIN nodes src
      ON src.repo_id = e.repo_id
      AND src.id = e.source_node_id
    INNER JOIN nodes tgt
      ON tgt.repo_id = e.repo_id
      AND tgt.id = e.target_node_id
    ORDER BY req.ord ASC, e.id ASC
    LIMIT ${CALL_SITE_PROBE_LIMIT + 1}
  `);

  if (execRes.rows.length !== selectedTuples.length) {
    throw new GraphQueryError(
      'GRAPH_CONTAINMENT_INVALID',
      'Persisted call-site evidence count did not match selected blast-radius call-site tuples.',
    );
  }

  const allVerified: RiskReportInternalCallSiteCandidate[] = [];
  for (let i = 0; i < selectedTuples.length; i += 1) {
    const expected = selectedTuples[i];
    const row = execRes.rows[i];
    if (expected === undefined || row === undefined) {
      throw new GraphQueryError(
        'GRAPH_CONTAINMENT_INVALID',
        'Persisted call-site evidence row was unexpectedly absent.',
      );
    }

    const ord = readRequiredInt(row, 'ord');
    const edgeId = readRequiredString(row, 'edge_id').toLowerCase();
    const sourceNodeId = readRequiredString(row, 'source_node_id').toLowerCase();
    const targetNodeId = readRequiredString(row, 'target_node_id').toLowerCase();
    const callSiteLine = readRequiredInt(row, 'call_site_line');
    const snippetOversized = readRequiredBool(row, 'snippet_oversized');
    const callSiteSnippet = readNullableString(row, 'call_site_snippet');
    const callSiteSnippetStartLine = readNullablePgInt32(row, 'call_site_snippet_start_line');
    const callSiteSnippetEndLine = readNullablePgInt32(row, 'call_site_snippet_end_line');
    const callSiteSnippetTruncated = readNullableBool(row, 'call_site_snippet_truncated');
    const sourceQualifiedName = readRequiredString(row, 'source_qualified_name');
    const sourceFilePath = readRequiredString(row, 'source_file_path');
    const targetQualifiedName = readRequiredString(row, 'target_qualified_name');

    if (
      ord !== expected.ordinal ||
      sourceNodeId !== expected.sourceNodeId ||
      targetNodeId !== expected.targetNodeId ||
      callSiteLine !== expected.callSiteLine
    ) {
      throw new GraphQueryError(
        'GRAPH_CONTAINMENT_INVALID',
        'Persisted call-site evidence row did not match expected tuple identity.',
      );
    }
    if (snippetOversized || callSiteSnippet === null) {
      throw new GraphQueryError(
        'GRAPH_CONTAINMENT_INVALID',
        'Persisted call-site snippet is missing or exceeds maximum allowed storage size.',
      );
    }
    if (callSiteSnippet.length > DEFAULT_MAX_CALL_SITE_SNIPPET_CHARS) {
      throw new GraphQueryError(
        'GRAPH_CONTAINMENT_INVALID',
        'Persisted call-site snippet exceeds maximum allowed UTF-16 character bound.',
      );
    }

    allVerified.push({
      kind: 'call_site',
      edgeId,
      sourceNodeId,
      targetNodeId,
      sourceQualifiedName,
      targetQualifiedName,
      filePath: sourceFilePath,
      callSiteLine,
      persistedCallSiteSnippet: callSiteSnippet,
      callSiteSnippetStartLine,
      callSiteSnippetEndLine,
      callSiteSnippetTruncated,
    });
  }

  // Note: the 21st probe row (if present) has undergone tuple identity, ordinal, wire byte-cap,
  // UTF-16 length, and strict scalar provenance decoding above; full bundle-level semantic
  // provenance validation applies to the <= 20 returned candidates.
  const additionalCallSitesBeyondCap = allVerified.length > RISK_REPORT_MAX_CALL_SITE_CANDIDATES;
  const candidates = additionalCallSitesBeyondCap
    ? allVerified.slice(0, RISK_REPORT_MAX_CALL_SITE_CANDIDATES)
    : allVerified;

  return { candidates, additionalCallSitesBeyondCap };
}

/**
 * Package-internal single-snapshot evidence assembler executing strictly inside a caller-owned
 * `REPEATABLE READ READ ONLY` transaction.
 *
 * Resource accounting note:
 * - Target incoming-degree enrichment (for non-folder targets only) uses `graphQueryLimits` as
 *   a separate bounded evidence-retrieval allowance and does NOT alter Phase 6 blast-radius
 *   `completeness.cumulativeRawEdgesScanned`.
 * - Caller must enforce `assertBlastRadiusResponseBudget(blastResponse, blastRadiusLimits)` and
 *   validate `rawBundle` against `riskReportInternalEvidenceBundleSchema` after the transaction.
 */
export async function executeRiskReportEvidenceInTransaction(
  tx: ArchonTransaction,
  preparedInput: PreparedBlastRadiusInput,
  rawGraphQueryLimits: GraphQueryLimits,
  rawBlastRadiusLimits: BlastRadiusLimits,
): Promise<RiskReportEvidenceTransactionResult> {
  const graphQueryLimits = validateGraphQueryLimits(rawGraphQueryLimits);
  const blastRadiusLimits = validateBlastRadiusLimits(rawBlastRadiusLimits);

  const {
    repository,
    target,
    response: blastResponse,
  } = await executeBlastRadiusInTransaction(tx, preparedInput, blastRadiusLimits);

  if (repository.graphPersistedAt === null) {
    throw new GraphQueryError(
      'GRAPH_CONTAINMENT_INVALID',
      'Persisted ready repository is missing graphPersistedAt timestamp.',
    );
  }
  const graphProvenanceVersion = readRepositoryProvenanceVersion(repository.graphProvenanceVersion);

  const isFolderTarget = target.nodeType === 'folder';
  const selectedImpactedNodes = blastResponse.impactedNodes.slice(
    0,
    RISK_REPORT_MAX_IMPACTED_NODE_CANDIDATES,
  );
  const omittedImpactedNodesBySelectionCap =
    blastResponse.summary.totalImpactedNodes - selectedImpactedNodes.length;

  // 1. Target incoming degree (non-folder targets only; bounded separately via graphQueryLimits)
  const targetDegreeMap = isFolderTarget
    ? null
    : await loadNodeIncomingDegrees(
        tx,
        repository.id,
        [target.id],
        graphQueryLimits,
        'GRAPH_BUDGET_EXCEEDED',
      );
  const targetDegree = targetDegreeMap?.get(target.id) ?? ZERO_DEGREE_STATS;

  // 2. Single batched node-snippet retrieval for non-folder target + up to 10 selected impacted nodes
  const nodeIdsToFetch = [
    ...(isFolderTarget ? [] : [target.id]),
    ...selectedImpactedNodes.map((n) => n.id),
  ];

  const fetchedNodesById = new Map<
    string,
    {
      readonly id: string;
      readonly nodeType: string;
      readonly qualifiedName: string;
      readonly filePath: string;
      readonly isExported: boolean;
      readonly startLine: number | null;
      readonly endLine: number | null;
      readonly snippetOversized: boolean;
      readonly snippet: string | null;
      readonly snippetStartLine: number | null;
      readonly snippetEndLine: number | null;
      readonly snippetTruncated: boolean | null;
    }
  >();

  if (nodeIdsToFetch.length > 0) {
    const nodeRows = await tx
      .select({
        id: nodes.id,
        nodeType: nodes.nodeType,
        qualifiedName: nodes.qualifiedName,
        filePath: nodes.filePath,
        isExported: nodes.isExported,
        startLine: nodes.startLine,
        endLine: nodes.endLine,
        snippetOversized: sql<boolean>`${nodes.snippet} IS NOT NULL AND octet_length(${nodes.snippet}) > CASE WHEN ${nodes.nodeType} = 'file' THEN ${MAX_FILE_SNIPPET_UTF8_BYTES}::integer ELSE ${MAX_SYMBOL_SNIPPET_UTF8_BYTES}::integer END`,
        snippet: sql<
          string | null
        >`CASE WHEN ${nodes.snippet} IS NOT NULL AND octet_length(${nodes.snippet}) <= CASE WHEN ${nodes.nodeType} = 'file' THEN ${MAX_FILE_SNIPPET_UTF8_BYTES}::integer ELSE ${MAX_SYMBOL_SNIPPET_UTF8_BYTES}::integer END THEN ${nodes.snippet} ELSE NULL END`,
        snippetStartLine: nodes.snippetStartLine,
        snippetEndLine: nodes.snippetEndLine,
        snippetTruncated: nodes.snippetTruncated,
      })
      .from(nodes)
      .where(and(eq(nodes.repoId, repository.id), inArray(nodes.id, nodeIdsToFetch)))
      .limit(nodeIdsToFetch.length + 1);

    if (nodeRows.length !== nodeIdsToFetch.length) {
      throw new GraphQueryError(
        'GRAPH_CONTAINMENT_INVALID',
        'One or more selected risk-report evidence nodes were absent in the active snapshot.',
      );
    }

    for (const row of nodeRows) {
      fetchedNodesById.set(row.id.toLowerCase(), {
        ...row,
        id: row.id.toLowerCase(),
      });
    }
  }

  let targetCandidate: RiskReportInternalNodeCandidate | null = null;
  if (!isFolderTarget) {
    const fetchedTarget = fetchedNodesById.get(target.id.toLowerCase());
    if (
      fetchedTarget?.nodeType !== target.nodeType ||
      fetchedTarget.qualifiedName !== target.qualifiedName ||
      fetchedTarget.filePath !== target.filePath ||
      fetchedTarget.isExported !== target.isExported
    ) {
      throw new GraphQueryError(
        'GRAPH_CONTAINMENT_INVALID',
        'Persisted target node metadata was inconsistent inside the active snapshot.',
      );
    }
    assertValidPersistedNodeSnippet(
      fetchedTarget.nodeType,
      fetchedTarget.snippetOversized,
      fetchedTarget.snippet,
      fetchedTarget.startLine,
      fetchedTarget.endLine,
    );
    targetCandidate = {
      kind: 'node_snippet',
      role: 'target',
      nodeId: target.id.toLowerCase(),
      nodeType: target.nodeType,
      qualifiedName: target.qualifiedName,
      filePath: target.filePath,
      isExported: target.isExported,
      hop: 0,
      isHub: targetDegree.inDegreeDistinct > preparedInput.hubThreshold,
      inDegreeDistinct: targetDegree.inDegreeDistinct,
      persistedStartLine: fetchedTarget.startLine,
      persistedEndLine: fetchedTarget.endLine,
      persistedSnippet: fetchedTarget.snippet,
      snippetStartLine: fetchedTarget.snippetStartLine,
      snippetEndLine: fetchedTarget.snippetEndLine,
      snippetTruncated: fetchedTarget.snippetTruncated,
    };
  }

  // Reconstruct impacted node candidates in exact canonical blast-radius order
  const impactedNodeCandidates: RiskReportInternalNodeCandidate[] = [];
  for (const impacted of selectedImpactedNodes) {
    const fetched = fetchedNodesById.get(impacted.id.toLowerCase());
    if (
      fetched?.nodeType !== impacted.nodeType ||
      fetched.qualifiedName !== impacted.qualifiedName ||
      fetched.filePath !== impacted.filePath ||
      fetched.isExported !== impacted.isExported
    ) {
      throw new GraphQueryError(
        'GRAPH_CONTAINMENT_INVALID',
        'Persisted impacted node metadata was inconsistent inside the active snapshot.',
      );
    }
    assertValidPersistedNodeSnippet(
      fetched.nodeType,
      fetched.snippetOversized,
      fetched.snippet,
      fetched.startLine,
      fetched.endLine,
    );
    impactedNodeCandidates.push({
      kind: 'node_snippet',
      role: 'impacted_node',
      nodeId: impacted.id.toLowerCase(),
      nodeType: impacted.nodeType,
      qualifiedName: impacted.qualifiedName,
      filePath: impacted.filePath,
      isExported: impacted.isExported,
      hop: impacted.hop,
      isHub: impacted.isHub,
      inDegreeDistinct: impacted.inDegreeDistinct,
      persistedStartLine: fetched.startLine,
      persistedEndLine: fetched.endLine,
      persistedSnippet: fetched.snippet,
      snippetStartLine: fetched.snippetStartLine,
      snippetEndLine: fetched.snippetEndLine,
      snippetTruncated: fetched.snippetTruncated,
    });
  }

  // 3. Single exact-tuple call-site query (<= 21 tuples across all hop-1 impacted callers)
  const selectedTuples = selectDirectCallSiteTuples(blastResponse);
  const { candidates: callSiteCandidates, additionalCallSitesBeyondCap } =
    await loadCallSiteCandidatesByTuples(tx, repository.id, selectedTuples);

  const rawBundle: RiskReportInternalEvidenceBundle = {
    graphProvenanceVersion,
    repository: {
      repoId: repository.id.toLowerCase(),
      owner: repository.owner,
      name: repository.name,
      commitSha: repository.commitSha,
      defaultBranch: repository.defaultBranch,
      status: 'ready',
      fileCount: repository.fileCount,
      skippedFilesCount: repository.skippedFilesCount,
      emptyJsTs: isEmptyJsTsRepository(repository),
      graphPersistedAt: repository.graphPersistedAt.toISOString(),
    },
    target: {
      ...blastResponse.target,
      id: blastResponse.target.id.toLowerCase(),
      repoId: blastResponse.target.repoId.toLowerCase(),
    },
    blastRadius: {
      params: blastResponse.params,
      semantics: blastResponse.semantics,
      summary: blastResponse.summary,
    },
    targetCandidate,
    impactedNodeCandidates,
    callSiteCandidates: [...callSiteCandidates],
    omittedImpactedNodesBySelectionCap,
    additionalCallSitesBeyondCap,
  };

  return { blastResponse, rawBundle };
}

/**
 * Executes single-snapshot risk-report internal evidence assembly inside one bounded
 * `REPEATABLE READ READ ONLY` transaction, enforces the original blast-radius serialized
 * response byte budget after transaction completion, and validates the returned internal
 * bundle against `riskReportInternalEvidenceBundleSchema`.
 */
export async function executeRiskReportEvidenceQuery(
  db: ArchonDatabase,
  input: GetRiskReportEvidenceInput,
  graphQueryLimits: GraphQueryLimits,
  blastRadiusLimits: BlastRadiusLimits,
  timeouts: TransactionTimeoutConfig = DEFAULT_GRAPH_READ_TX_TIMEOUT_CONFIG,
): Promise<RiskReportInternalEvidenceBundle> {
  const prepared = prepareBlastRadiusInput(input);
  const validatedGraphLimits = validateGraphQueryLimits(graphQueryLimits);
  const validatedBlastLimits = validateBlastRadiusLimits(blastRadiusLimits);

  const { blastResponse, rawBundle } = await runBoundedReadTransaction(
    db,
    (tx) =>
      executeRiskReportEvidenceInTransaction(
        tx,
        prepared,
        validatedGraphLimits,
        validatedBlastLimits,
      ),
    timeouts,
  );

  assertBlastRadiusResponseBudget(blastResponse, validatedBlastLimits);

  const validated = riskReportInternalEvidenceBundleSchema.safeParse(rawBundle);
  if (!validated.success) {
    throw new GraphQueryError(
      'GRAPH_CONTAINMENT_INVALID',
      'Assembled internal risk-report evidence failed contract validation.',
    );
  }

  return validated.data;
}
