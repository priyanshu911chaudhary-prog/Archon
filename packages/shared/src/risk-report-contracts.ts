import { z } from 'zod';
import {
  DEFAULT_MAX_CALL_SITE_SNIPPET_CHARS,
  DEFAULT_MAX_FILE_SNIPPET_CHARS,
  DEFAULT_MAX_SYMBOL_SNIPPET_CHARS,
  SNIPPET_PROVENANCE_VERSION,
  countCallSiteSnippetLineSlots,
  countNodeSnippetRepresentedLines,
  nodeTypeSchema,
  type NodeType,
} from './analysis-contracts.js';
import {
  DEFAULT_BLAST_RADIUS_MAX_DEPTH,
  MAX_BLAST_RADIUS_MAX_DEPTH,
  MIN_BLAST_RADIUS_MAX_DEPTH,
  blastRadiusPropagationModelSchema,
  type BlastRadiusResponse,
} from './blast-radius-contracts.js';
import { geminiModelIdentifierSchema } from './gemini-model-contract.js';
import {
  MAX_GRAPH_FILE_PATH_CHARS,
  MAX_HUB_THRESHOLD,
  MIN_HUB_THRESHOLD,
  normalizeCanonicalUuid,
  type RepositoryGraphViewResponse,
} from './graph-query-contracts.js';

// ---------------------------------------------------------------------------
// Bounded selection, per-field character limits, DB byte limits & UTF-8 budget
// ---------------------------------------------------------------------------

export const RISK_REPORT_MAX_TARGET_CANDIDATES = 1 as const;
export const RISK_REPORT_MAX_IMPACTED_NODE_CANDIDATES = 10 as const;
export const RISK_REPORT_MAX_CALL_SITE_CANDIDATES = 20 as const;
export const RISK_REPORT_MAX_CATALOG_ENTRIES = 31 as const;

/** Final model-visible snippet character limits (applied after provenance checks & redaction). */
export const RISK_REPORT_MAX_TARGET_SNIPPET_CHARS = DEFAULT_MAX_SYMBOL_SNIPPET_CHARS;
export const RISK_REPORT_MAX_IMPACTED_NODE_SNIPPET_CHARS = 1_500 as const;
export const RISK_REPORT_MAX_CALL_SITE_SNIPPET_CHARS = 300 as const;

/** Internal candidate retrieval character limits (preserving persisted snippets before redaction). */
export const RISK_REPORT_MAX_INTERNAL_NODE_SNIPPET_CHARS = DEFAULT_MAX_FILE_SNIPPET_CHARS;
export const RISK_REPORT_MAX_INTERNAL_CALL_SITE_SNIPPET_CHARS = DEFAULT_MAX_CALL_SITE_SNIPPET_CHARS;

/** Final serialized model-visible evidence payload cap in UTF-8 bytes (including metadata). */
export const RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES = 32 * 1024;
/** Persisted PostgreSQL `nodes.qualified_name` UTF-8 byte ceiling (authoritative, never silently truncated). */
export const RISK_REPORT_MAX_QUALIFIED_NAME_UTF8_BYTES = 2_048 as const;

export const RISK_REPORT_MAX_NAME_CHARS = 512 as const;
export const RISK_REPORT_MAX_FILE_PATH_CHARS = MAX_GRAPH_FILE_PATH_CHARS;
export const RISK_REPORT_MAX_SUMMARY_CHARS = 600 as const;
export const RISK_REPORT_MAX_EXPLANATION_CHARS = 2_000 as const;
export const RISK_REPORT_MAX_AFFECTED_COMPONENTS = 12 as const;
export const RISK_REPORT_MAX_COMPONENT_SUMMARY_CHARS = 400 as const;
export const RISK_REPORT_MAX_CHECKLIST_ITEMS = 10 as const;
export const RISK_REPORT_MAX_CHECKLIST_STEP_CHARS = 300 as const;
export const RISK_REPORT_MAX_CHECKLIST_RATIONALE_CHARS = 500 as const;
export const RISK_REPORT_MAX_EVIDENCE_REFS_PER_CLAIM = 10 as const;
export const RISK_REPORT_MAX_LIMITATIONS = 10 as const;
export const RISK_REPORT_MAX_LIMITATION_CHARS = 300 as const;
export const RISK_REPORT_MAX_STATUS_EXPLANATION_CHARS = 600 as const;

export const RISK_REPORT_EVIDENCE_KINDS = ['node_snippet', 'call_site'] as const;
export type RiskReportEvidenceKind = (typeof RISK_REPORT_EVIDENCE_KINDS)[number];

export const RISK_REPORT_NODE_EVIDENCE_ROLES = ['target', 'impacted_node'] as const;
export type RiskReportNodeEvidenceRole = (typeof RISK_REPORT_NODE_EVIDENCE_ROLES)[number];

export const RISK_REPORT_STATUSES = ['generated', 'insufficient_evidence', 'degraded'] as const;
export type RiskReportStatus = (typeof RISK_REPORT_STATUSES)[number];

export const RISK_REPORT_RISK_LEVELS = ['low', 'medium', 'high', 'unknown'] as const;
export type RiskReportRiskLevel = (typeof RISK_REPORT_RISK_LEVELS)[number];

export const RISK_REPORT_INSUFFICIENT_EVIDENCE_REASONS = [
  'NO_IMPACTED_NODES',
  'NO_ELIGIBLE_EVIDENCE',
  'NO_DEPENDENT_EVIDENCE',
] as const;
export type RiskReportInsufficientEvidenceReason =
  (typeof RISK_REPORT_INSUFFICIENT_EVIDENCE_REASONS)[number];

/**
 * HTTP 200 `degraded` responses are strictly reserved for exhausted output/citation
 * validation recovery. Provider infrastructure failures (unconfigured, unavailable,
 * timeout, quota exhaustion, admission saturation) map to distinct HTTP error codes.
 */
export const RISK_REPORT_DEGRADATION_REASONS = [
  'CITATION_VALIDATION_FAILED',
  'OUTPUT_SCHEMA_INVALID',
] as const;
export type RiskReportDegradationReason = (typeof RISK_REPORT_DEGRADATION_REASONS)[number];

/** `E0` is reserved exclusively for target node evidence; impacted nodes use `E1..E999`. */
export const RISK_REPORT_TARGET_EVIDENCE_ID = 'E0' as const;
export const RISK_REPORT_IMPACTED_NODE_EVIDENCE_ID_RE = /^E[1-9]\d{0,2}$/;
export const RISK_REPORT_NODE_EVIDENCE_ID_RE = /^E(?:0|[1-9]\d{0,2})$/;
export const RISK_REPORT_CALL_SITE_EVIDENCE_ID_RE = /^C[1-9]\d{0,2}$/;
export const RISK_REPORT_EVIDENCE_ID_RE = /^(?:E(?:0|[1-9]\d{0,2})|C[1-9]\d{0,2})$/;

const LOWER_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;

const canonicalRequestUuidSchema = z.string().transform((raw, ctx) => {
  const normalized = normalizeCanonicalUuid(raw);
  if (normalized === null) {
    ctx.addIssue({ code: 'custom', message: 'Expected valid UUID.' });
    return z.NEVER;
  }
  return normalized;
});

const lowerUuidSchema = z.string().regex(LOWER_UUID_RE, 'Expected canonical lowercase UUID.');
const nonNegIntSchema = z
  .number()
  .int()
  .min(0)
  .refine(Number.isSafeInteger, 'Must be a safe integer.');
const MAX_PG_INT32 = 2_147_483_647 as const;
const MAX_CALL_SITE_CONTEXT_RADIUS_LINES = 5 as const;

const posIntSchema = z
  .number()
  .int()
  .min(1)
  .refine(Number.isSafeInteger, 'Must be a safe integer.');
const pgPosIntSchema = z
  .number()
  .int()
  .min(1)
  .max(MAX_PG_INT32)
  .refine(Number.isSafeInteger, 'Must be a positive 32-bit PostgreSQL integer.');
const hopSchema = z.number().int().min(MIN_BLAST_RADIUS_MAX_DEPTH).max(MAX_BLAST_RADIUS_MAX_DEPTH);

function hasDisallowedVersionedSnippetChars(snippet: string): boolean {
  return snippet.includes('\u0000') || snippet.includes('\r');
}

function validateVersionedNodeCandidateProvenance(
  c: {
    readonly nodeType: NodeType;
    readonly persistedStartLine: number | null;
    readonly persistedEndLine: number | null;
    readonly persistedSnippet: string | null;
    readonly snippetStartLine: number | null;
    readonly snippetEndLine: number | null;
    readonly snippetTruncated: boolean | null;
  },
  ctx: z.RefinementCtx,
): void {
  if (c.persistedSnippet === null) {
    ctx.addIssue({
      code: 'custom',
      path: ['persistedSnippet'],
      message: 'Versioned non-folder node candidate requires a non-null persistedSnippet.',
    });
    return;
  }
  if (hasDisallowedVersionedSnippetChars(c.persistedSnippet)) {
    ctx.addIssue({
      code: 'custom',
      path: ['persistedSnippet'],
      message:
        'Versioned node persistedSnippet must be LF-normalized without NUL or CR characters.',
    });
  }
  if (c.persistedStartLine === null || c.persistedEndLine === null) {
    ctx.addIssue({
      code: 'custom',
      path: ['persistedStartLine'],
      message:
        'Versioned non-folder node candidate requires non-null persistedStartLine and persistedEndLine.',
    });
    return;
  }
  if (c.nodeType === 'file' && c.persistedStartLine !== 1) {
    ctx.addIssue({
      code: 'custom',
      path: ['persistedStartLine'],
      message: 'Versioned file node candidate must have persistedStartLine equal to 1.',
    });
  }
  if (c.persistedEndLine < c.persistedStartLine) {
    return;
  }
  if (c.snippetTruncated === null) {
    ctx.addIssue({
      code: 'custom',
      path: ['snippetTruncated'],
      message: 'Versioned non-folder node candidate requires explicit boolean snippetTruncated.',
    });
    return;
  }

  if (c.persistedSnippet.length === 0) {
    if (c.snippetStartLine !== null || c.snippetEndLine !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['snippetStartLine'],
        message: 'Empty versioned node snippet must have null snippetStartLine and snippetEndLine.',
      });
    }
    if (c.nodeType === 'file' && !c.snippetTruncated && c.persistedEndLine !== 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['snippetTruncated'],
        message: 'Empty untruncated file node candidate must have persistedEndLine equal to 1.',
      });
    }
    return;
  }

  if (c.snippetStartLine === null || c.snippetEndLine === null) {
    ctx.addIssue({
      code: 'custom',
      path: ['snippetStartLine'],
      message:
        'Non-empty versioned node snippet requires non-null snippetStartLine and snippetEndLine.',
    });
    return;
  }
  if (c.snippetStartLine !== c.persistedStartLine) {
    ctx.addIssue({
      code: 'custom',
      path: ['snippetStartLine'],
      message: 'Node snippetStartLine must equal persistedStartLine.',
    });
  }
  if (c.snippetEndLine < c.snippetStartLine || c.snippetEndLine > c.persistedEndLine) {
    ctx.addIssue({
      code: 'custom',
      path: ['snippetEndLine'],
      message: 'Node snippetEndLine must fall within [snippetStartLine, persistedEndLine].',
    });
    return;
  }

  const representedLines = countNodeSnippetRepresentedLines(c.persistedSnippet);
  const rangeLines = c.snippetEndLine - c.snippetStartLine + 1;
  if (representedLines !== rangeLines) {
    ctx.addIssue({
      code: 'custom',
      path: ['snippetEndLine'],
      message: 'Node snippet represented line count must match [snippetStartLine, snippetEndLine].',
    });
  }

  if (c.nodeType === 'file') {
    const hasTrailingLf = c.persistedSnippet.endsWith('\n');
    if (!c.snippetTruncated) {
      const expectedEndLine = hasTrailingLf ? c.snippetEndLine + 1 : c.snippetEndLine;
      if (c.persistedEndLine !== expectedEndLine) {
        ctx.addIssue({
          code: 'custom',
          path: ['snippetEndLine'],
          message:
            'Complete file node snippet range does not match persistedEndLine under EOF-slot semantics.',
        });
      }
    } else if (hasTrailingLf && c.snippetEndLine >= c.persistedEndLine) {
      ctx.addIssue({
        code: 'custom',
        path: ['snippetEndLine'],
        message: 'Truncated file node snippet ending with LF must end before persistedEndLine.',
      });
    }
  } else if (!c.snippetTruncated && c.snippetEndLine !== c.persistedEndLine) {
    ctx.addIssue({
      code: 'custom',
      path: ['snippetEndLine'],
      message: 'Complete declaration node snippetEndLine must equal persistedEndLine.',
    });
  }
}

function validateVersionedCallSiteCandidateProvenance(
  c: {
    readonly callSiteLine: number;
    readonly persistedCallSiteSnippet: string;
    readonly callSiteSnippetStartLine: number | null;
    readonly callSiteSnippetEndLine: number | null;
    readonly callSiteSnippetTruncated: boolean | null;
  },
  ctx: z.RefinementCtx,
): void {
  if (hasDisallowedVersionedSnippetChars(c.persistedCallSiteSnippet)) {
    ctx.addIssue({
      code: 'custom',
      path: ['persistedCallSiteSnippet'],
      message:
        'Versioned call-site persistedCallSiteSnippet must be LF-normalized without NUL or CR characters.',
    });
  }
  if (c.callSiteSnippetTruncated === null) {
    ctx.addIssue({
      code: 'custom',
      path: ['callSiteSnippetTruncated'],
      message: 'Versioned call-site candidate requires explicit boolean callSiteSnippetTruncated.',
    });
    return;
  }

  if (c.persistedCallSiteSnippet.length === 0) {
    if (c.callSiteSnippetStartLine !== null || c.callSiteSnippetEndLine !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['callSiteSnippetStartLine'],
        message:
          'Empty versioned call-site snippet must have null callSiteSnippetStartLine and callSiteSnippetEndLine.',
      });
    }
    return;
  }

  if (c.callSiteSnippetStartLine === null || c.callSiteSnippetEndLine === null) {
    ctx.addIssue({
      code: 'custom',
      path: ['callSiteSnippetStartLine'],
      message:
        'Non-empty versioned call-site snippet requires non-null callSiteSnippetStartLine and callSiteSnippetEndLine.',
    });
    return;
  }
  if (c.callSiteSnippetEndLine < c.callSiteSnippetStartLine) {
    ctx.addIssue({
      code: 'custom',
      path: ['callSiteSnippetEndLine'],
      message: 'callSiteSnippetEndLine must be >= callSiteSnippetStartLine.',
    });
    return;
  }
  if (c.callSiteLine < c.callSiteSnippetStartLine || c.callSiteLine > c.callSiteSnippetEndLine) {
    ctx.addIssue({
      code: 'custom',
      path: ['callSiteLine'],
      message: 'callSiteLine must fall within [callSiteSnippetStartLine, callSiteSnippetEndLine].',
    });
  }
  if (c.callSiteLine - c.callSiteSnippetStartLine > MAX_CALL_SITE_CONTEXT_RADIUS_LINES) {
    ctx.addIssue({
      code: 'custom',
      path: ['callSiteSnippetStartLine'],
      message: `callSiteSnippetStartLine must be within ${String(MAX_CALL_SITE_CONTEXT_RADIUS_LINES)} lines before callSiteLine.`,
    });
  }
  if (c.callSiteSnippetEndLine - c.callSiteLine > MAX_CALL_SITE_CONTEXT_RADIUS_LINES) {
    ctx.addIssue({
      code: 'custom',
      path: ['callSiteSnippetEndLine'],
      message: `callSiteSnippetEndLine must be within ${String(MAX_CALL_SITE_CONTEXT_RADIUS_LINES)} lines after callSiteLine.`,
    });
  }
  const expectedMinCompleteStart = Math.max(1, c.callSiteLine - MAX_CALL_SITE_CONTEXT_RADIUS_LINES);
  if (!c.callSiteSnippetTruncated && c.callSiteSnippetStartLine !== expectedMinCompleteStart) {
    ctx.addIssue({
      code: 'custom',
      path: ['callSiteSnippetStartLine'],
      message: 'Untruncated call-site context window must start at Math.max(1, callSiteLine - 5).',
    });
  }

  const slotCount = countCallSiteSnippetLineSlots(c.persistedCallSiteSnippet);
  const rangeLines = c.callSiteSnippetEndLine - c.callSiteSnippetStartLine + 1;
  if (slotCount !== rangeLines) {
    ctx.addIssue({
      code: 'custom',
      path: ['callSiteSnippetEndLine'],
      message:
        'Call-site snippet line slot count must match [callSiteSnippetStartLine, callSiteSnippetEndLine].',
    });
  }
}
const nonFolderNodeTypeSchema = z.enum(['file', 'function', 'class', 'symbol']);

const qualifiedNameSchema = z
  .string()
  .min(1)
  .refine(
    (val) => new TextEncoder().encode(val).byteLength <= RISK_REPORT_MAX_QUALIFIED_NAME_UTF8_BYTES,
    `qualifiedName must not exceed ${String(RISK_REPORT_MAX_QUALIFIED_NAME_UTF8_BYTES)} UTF-8 bytes.`,
  );

const boundedNonEmptyText = (maxChars: number) =>
  z
    .string()
    .min(1)
    .max(maxChars)
    .refine((val) => val.trim().length > 0, 'Must contain non-whitespace text.');

export const riskReportNodeEvidenceIdSchema = z
  .string()
  .regex(RISK_REPORT_NODE_EVIDENCE_ID_RE, 'Expected node evidence ID (E0..E999).');

export const riskReportCallSiteEvidenceIdSchema = z
  .string()
  .regex(RISK_REPORT_CALL_SITE_EVIDENCE_ID_RE, 'Expected call-site evidence ID (C1..C999).');

export const riskReportEvidenceIdSchema = z
  .string()
  .regex(RISK_REPORT_EVIDENCE_ID_RE, 'Expected evidence ID (E0..E999 or C1..C999).');

const uniqueNonEmptyEvidenceRefsSchema = z
  .array(riskReportEvidenceIdSchema)
  .min(1)
  .max(RISK_REPORT_MAX_EVIDENCE_REFS_PER_CLAIM)
  .refine((ids) => new Set(ids).size === ids.length, 'evidenceIds must not contain duplicates.');

export const riskReportSourceRangeSchema = z
  .object({
    startLine: posIntSchema,
    endLine: posIntSchema,
  })
  .strict()
  .refine((r) => r.endLine >= r.startLine, {
    path: ['endLine'],
    error: 'endLine must be greater than or equal to startLine.',
  });

// ---------------------------------------------------------------------------
// 1. Request Params & Body Contracts (POST /api/v1/repos/:repoId/nodes/:nodeId/risk-report)
// ---------------------------------------------------------------------------

export const riskReportRequestParamsSchema = z
  .object({
    repoId: canonicalRequestUuidSchema,
    nodeId: canonicalRequestUuidSchema,
  })
  .strict();

/**
 * Strict JSON request body. `hubThreshold` stays optional with NO default so the future
 * API service resolves omitted values from configured `env.HUB_THRESHOLD`.
 */
export const riskReportRequestBodySchema = z
  .object({
    maxDepth: hopSchema.default(DEFAULT_BLAST_RADIUS_MAX_DEPTH),
    hubThreshold: z.number().int().min(MIN_HUB_THRESHOLD).max(MAX_HUB_THRESHOLD).optional(),
  })
  .strict();

// ---------------------------------------------------------------------------
// 2. Shared Authoritative Deterministic Facts (Reusing Phase 6 Blast-Radius Semantics)
// ---------------------------------------------------------------------------

const hopBucketCountSchema = z
  .object({
    nodes: nonNegIntSchema,
    files: nonNegIntSchema,
    folders: nonNegIntSchema,
  })
  .strict();

export const riskReportRepositoryFactSchema = z
  .object({
    repoId: lowerUuidSchema,
    owner: z.string().min(1).max(RISK_REPORT_MAX_NAME_CHARS),
    name: z.string().min(1).max(RISK_REPORT_MAX_NAME_CHARS),
    commitSha: z.string().regex(COMMIT_SHA_RE, 'Expected 40-char commit SHA.'),
    defaultBranch: z.string().min(1).max(RISK_REPORT_MAX_NAME_CHARS),
    status: z.literal('ready'),
    fileCount: nonNegIntSchema,
    skippedFilesCount: nonNegIntSchema,
    emptyJsTs: z.boolean(),
    graphPersistedAt: z.string().min(1).max(64),
  })
  .strict();

export const riskReportTargetFactSchema = z
  .object({
    id: lowerUuidSchema,
    repoId: lowerUuidSchema,
    nodeType: nodeTypeSchema,
    name: z.string().min(1).max(RISK_REPORT_MAX_NAME_CHARS),
    qualifiedName: qualifiedNameSchema,
    filePath: z.string().min(1).max(RISK_REPORT_MAX_FILE_PATH_CHARS),
    isExported: z.boolean(),
    seedFileCount: nonNegIntSchema,
    seedExportedCallableCount: nonNegIntSchema,
    excludedSubtreeNodeCount: posIntSchema,
  })
  .strict();

export const riskReportBlastRadiusFactSchema = z
  .object({
    params: z
      .object({
        maxDepth: hopSchema,
        hubThreshold: z.number().int().min(MIN_HUB_THRESHOLD).max(MAX_HUB_THRESHOLD),
      })
      .strict(),
    semantics: z
      .object({
        propagationModel: blastRadiusPropagationModelSchema,
        fileWidePropagationNote: z.string().min(1).max(500),
        containmentProjectionHops: z.literal(0),
        hubPredicate: z.literal('inDegreeDistinct > hubThreshold'),
        fileRollupHubPredicate: z.literal('dependentFileCount > hubThreshold'),
      })
      .strict(),
    summary: z
      .object({
        totalImpactedNodes: nonNegIntSchema,
        directNodeCount: nonNegIntSchema,
        transitiveNodeCount: nonNegIntSchema,
        totalImpactedFiles: nonNegIntSchema,
        directFileCount: nonNegIntSchema,
        transitiveFileCount: nonNegIntSchema,
        totalImpactedFolders: nonNegIntSchema,
        directFolderCount: nonNegIntSchema,
        transitiveFolderCount: nonNegIntSchema,
        impactedNodeHubCount: nonNegIntSchema,
        impactedFileRollupHubCount: nonNegIntSchema,
        byHop: z
          .object({
            '1': hopBucketCountSchema,
            '2': hopBucketCountSchema,
            '3': hopBucketCountSchema,
          })
          .strict(),
      })
      .strict(),
  })
  .strict()
  .superRefine((br, ctx) => {
    const s = br.summary;
    const maxDepth = br.params.maxDepth;

    if (
      s.directNodeCount !== s.byHop['1'].nodes ||
      s.transitiveNodeCount !== s.byHop['2'].nodes + s.byHop['3'].nodes ||
      s.totalImpactedNodes !== s.directNodeCount + s.transitiveNodeCount
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['summary', 'totalImpactedNodes'],
        message: 'Node summary counts must match direct (hop 1) and transitive (hops 2-3) sums.',
      });
    }
    if (
      s.directFileCount !== s.byHop['1'].files ||
      s.transitiveFileCount !== s.byHop['2'].files + s.byHop['3'].files ||
      s.totalImpactedFiles !== s.directFileCount + s.transitiveFileCount
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['summary', 'totalImpactedFiles'],
        message: 'File summary counts must match direct (hop 1) and transitive (hops 2-3) sums.',
      });
    }
    if (
      s.directFolderCount !== s.byHop['1'].folders ||
      s.transitiveFolderCount !== s.byHop['2'].folders + s.byHop['3'].folders ||
      s.totalImpactedFolders !== s.directFolderCount + s.transitiveFolderCount
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['summary', 'totalImpactedFolders'],
        message: 'Folder summary counts must match direct (hop 1) and transitive (hops 2-3) sums.',
      });
    }
    if (s.impactedNodeHubCount > s.totalImpactedNodes) {
      ctx.addIssue({
        code: 'custom',
        path: ['summary', 'impactedNodeHubCount'],
        message: 'impactedNodeHubCount must not exceed totalImpactedNodes.',
      });
    }
    if (s.impactedFileRollupHubCount > s.totalImpactedFiles) {
      ctx.addIssue({
        code: 'custom',
        path: ['summary', 'impactedFileRollupHubCount'],
        message: 'impactedFileRollupHubCount must not exceed totalImpactedFiles.',
      });
    }
    if (
      maxDepth < 2 &&
      (s.byHop['2'].nodes !== 0 || s.byHop['2'].files !== 0 || s.byHop['2'].folders !== 0)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['summary', 'byHop', '2'],
        message: 'Hop 2 bucket counts must be zero when maxDepth < 2.',
      });
    }
    if (
      maxDepth < 3 &&
      (s.byHop['3'].nodes !== 0 || s.byHop['3'].files !== 0 || s.byHop['3'].folders !== 0)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['summary', 'byHop', '3'],
        message: 'Hop 3 bucket counts must be zero when maxDepth < 3.',
      });
    }
  });

// ---------------------------------------------------------------------------

// 3. Internal Candidate Evidence (DB -> Redaction/Finalization; NEVER public!)
// ---------------------------------------------------------------------------

export const riskReportInternalNodeCandidateSchema = z
  .object({
    kind: z.literal('node_snippet'),
    role: z.enum(RISK_REPORT_NODE_EVIDENCE_ROLES),
    nodeId: lowerUuidSchema,
    nodeType: nodeTypeSchema,
    qualifiedName: qualifiedNameSchema,
    filePath: z.string().min(1).max(RISK_REPORT_MAX_FILE_PATH_CHARS),
    isExported: z.boolean(),
    hop: z.number().int().min(0).max(MAX_BLAST_RADIUS_MAX_DEPTH),
    isHub: z.boolean(),
    inDegreeDistinct: nonNegIntSchema,
    persistedStartLine: pgPosIntSchema.nullable(),
    persistedEndLine: pgPosIntSchema.nullable(),
    persistedSnippet: z.string().max(RISK_REPORT_MAX_INTERNAL_NODE_SNIPPET_CHARS).nullable(),
    snippetStartLine: pgPosIntSchema.nullable(),
    snippetEndLine: pgPosIntSchema.nullable(),
    snippetTruncated: z.boolean().nullable(),
  })
  .strict()
  .superRefine((c, ctx) => {
    if (c.role === 'target' && c.hop !== 0) {
      ctx.addIssue({ code: 'custom', path: ['hop'], message: 'Target candidate must have hop 0.' });
    }
    if (c.role === 'impacted_node' && c.hop === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['hop'],
        message: 'Impacted node candidate must have hop >= 1.',
      });
    }
    if (c.nodeType === 'folder') {
      if (
        c.persistedStartLine !== null ||
        c.persistedEndLine !== null ||
        c.persistedSnippet !== null
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['persistedSnippet'],
          message: 'Folder candidate must have null line range and snippet.',
        });
      }
      if (c.snippetStartLine !== null || c.snippetEndLine !== null || c.snippetTruncated !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['snippetTruncated'],
          message: 'Folder candidate must have null snippet provenance fields.',
        });
      }
      return;
    }

    if (
      c.nodeType !== 'file' &&
      c.persistedSnippet !== null &&
      c.persistedSnippet.length > DEFAULT_MAX_SYMBOL_SNIPPET_CHARS
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['persistedSnippet'],
        message: `Declaration node persistedSnippet must not exceed ${String(DEFAULT_MAX_SYMBOL_SNIPPET_CHARS)} UTF-16 code units.`,
      });
    }
    if (
      c.persistedStartLine !== null &&
      c.persistedEndLine !== null &&
      c.persistedEndLine < c.persistedStartLine
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['persistedEndLine'],
        message: 'persistedEndLine must be >= persistedStartLine.',
      });
    }

    const hasAnyProvenance =
      c.snippetStartLine !== null || c.snippetEndLine !== null || c.snippetTruncated !== null;
    if (hasAnyProvenance) {
      validateVersionedNodeCandidateProvenance(c, ctx);
    }
  });

/**
 * Call-site candidate preserves the persisted `callSiteLine` anchor, raw persisted snippet,
 * and persisted extraction-time provenance window (`callSiteSnippetStartLine`,
 * `callSiteSnippetEndLine`, `callSiteSnippetTruncated`). Complete authoritative source-file
 * upper bounds are not present in this internal bundle and remain enforced during atomic
 * graph publication.
 */
export const riskReportInternalCallSiteCandidateSchema = z
  .object({
    kind: z.literal('call_site'),
    edgeId: lowerUuidSchema,
    sourceNodeId: lowerUuidSchema,
    targetNodeId: lowerUuidSchema,
    sourceQualifiedName: qualifiedNameSchema,
    targetQualifiedName: qualifiedNameSchema,
    filePath: z.string().min(1).max(RISK_REPORT_MAX_FILE_PATH_CHARS),
    callSiteLine: pgPosIntSchema,
    persistedCallSiteSnippet: z.string().max(RISK_REPORT_MAX_INTERNAL_CALL_SITE_SNIPPET_CHARS),
    callSiteSnippetStartLine: pgPosIntSchema.nullable(),
    callSiteSnippetEndLine: pgPosIntSchema.nullable(),
    callSiteSnippetTruncated: z.boolean().nullable(),
  })
  .strict()
  .superRefine((c, ctx) => {
    const hasAnyProvenance =
      c.callSiteSnippetStartLine !== null ||
      c.callSiteSnippetEndLine !== null ||
      c.callSiteSnippetTruncated !== null;
    if (hasAnyProvenance) {
      validateVersionedCallSiteCandidateProvenance(c, ctx);
    }
  });

export const riskReportInternalCandidateEvidenceSchema = z.discriminatedUnion('kind', [
  riskReportInternalNodeCandidateSchema,
  riskReportInternalCallSiteCandidateSchema,
]);

export const riskReportInternalEvidenceBundleSchema = z
  .object({
    graphProvenanceVersion: z.union([z.literal(SNIPPET_PROVENANCE_VERSION), z.null()]),
    repository: riskReportRepositoryFactSchema,
    target: riskReportTargetFactSchema,
    blastRadius: riskReportBlastRadiusFactSchema,
    targetCandidate: riskReportInternalNodeCandidateSchema.nullable(),
    impactedNodeCandidates: z
      .array(riskReportInternalNodeCandidateSchema)
      .max(RISK_REPORT_MAX_IMPACTED_NODE_CANDIDATES),
    callSiteCandidates: z
      .array(riskReportInternalCallSiteCandidateSchema)
      .max(RISK_REPORT_MAX_CALL_SITE_CANDIDATES),
    omittedImpactedNodesBySelectionCap: nonNegIntSchema,
    additionalCallSitesBeyondCap: z.boolean(),
  })
  .strict()
  .superRefine((bundle, ctx) => {
    if (bundle.target.repoId !== bundle.repository.repoId) {
      ctx.addIssue({
        code: 'custom',
        path: ['target', 'repoId'],
        message: 'target.repoId must match repository.repoId.',
      });
    }

    const isVersionedBundle = bundle.graphProvenanceVersion === SNIPPET_PROVENANCE_VERSION;

    const checkNodeBundleProvenance = (
      node: z.infer<typeof riskReportInternalNodeCandidateSchema>,
      pathPrefix: readonly (string | number)[],
    ): void => {
      const hasAnyProv =
        node.snippetStartLine !== null ||
        node.snippetEndLine !== null ||
        node.snippetTruncated !== null;
      if (!isVersionedBundle) {
        if (hasAnyProv) {
          ctx.addIssue({
            code: 'custom',
            path: [...pathPrefix, 'snippetTruncated'],
            message:
              'Historical graphProvenanceVersion=null bundle must not carry non-null node snippet provenance.',
          });
        }
      } else if (node.nodeType !== 'folder') {
        if (node.persistedSnippet === null) {
          ctx.addIssue({
            code: 'custom',
            path: [...pathPrefix, 'persistedSnippet'],
            message:
              'Versioned graphProvenanceVersion=1 bundle requires non-null persistedSnippet on every non-folder node candidate.',
          });
        }
        if (node.snippetTruncated === null) {
          ctx.addIssue({
            code: 'custom',
            path: [...pathPrefix, 'snippetTruncated'],
            message:
              'Versioned graphProvenanceVersion=1 bundle requires explicit snippet provenance on every non-folder node candidate.',
          });
        }
      }
    };

    if (bundle.targetCandidate !== null) {
      const tc = bundle.targetCandidate;
      if (tc.role !== 'target') {
        ctx.addIssue({
          code: 'custom',
          path: ['targetCandidate', 'role'],
          message: 'targetCandidate must have role "target".',
        });
      }
      if (
        tc.nodeId !== bundle.target.id ||
        tc.nodeType !== bundle.target.nodeType ||
        tc.qualifiedName !== bundle.target.qualifiedName ||
        tc.filePath !== bundle.target.filePath ||
        tc.isExported !== bundle.target.isExported
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['targetCandidate'],
          message: 'targetCandidate identity metadata must match authoritative target.',
        });
      }
      checkNodeBundleProvenance(tc, ['targetCandidate']);
    }

    const seenImpactedIds = new Set<string>();
    for (let i = 0; i < bundle.impactedNodeCandidates.length; i += 1) {
      const item = bundle.impactedNodeCandidates[i];
      if (item === undefined) continue;
      if (item.role !== 'impacted_node') {
        ctx.addIssue({
          code: 'custom',
          path: ['impactedNodeCandidates', i, 'role'],
          message: 'impactedNodeCandidates items must have role "impacted_node".',
        });
      }
      if (item.nodeId === bundle.target.id) {
        ctx.addIssue({
          code: 'custom',
          path: ['impactedNodeCandidates', i, 'nodeId'],
          message: 'Target node ID must not appear in impactedNodeCandidates.',
        });
      }
      if (seenImpactedIds.has(item.nodeId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['impactedNodeCandidates', i, 'nodeId'],
          message: 'Duplicate nodeId in impactedNodeCandidates.',
        });
      }
      seenImpactedIds.add(item.nodeId);
      checkNodeBundleProvenance(item, ['impactedNodeCandidates', i]);
    }

    const seenEdgeIds = new Set<string>();
    for (let i = 0; i < bundle.callSiteCandidates.length; i += 1) {
      const item = bundle.callSiteCandidates[i];
      if (item === undefined) continue;
      if (seenEdgeIds.has(item.edgeId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['callSiteCandidates', i, 'edgeId'],
          message: 'Duplicate edgeId in callSiteCandidates.',
        });
      }
      seenEdgeIds.add(item.edgeId);

      const hasAnyCallProv =
        item.callSiteSnippetStartLine !== null ||
        item.callSiteSnippetEndLine !== null ||
        item.callSiteSnippetTruncated !== null;
      if (!isVersionedBundle) {
        if (hasAnyCallProv) {
          ctx.addIssue({
            code: 'custom',
            path: ['callSiteCandidates', i, 'callSiteSnippetTruncated'],
            message:
              'Historical graphProvenanceVersion=null bundle must not carry non-null call-site provenance.',
          });
        }
      } else if (item.callSiteSnippetTruncated === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['callSiteCandidates', i, 'callSiteSnippetTruncated'],
          message:
            'Versioned graphProvenanceVersion=1 bundle requires explicit call-site provenance on every call-site candidate.',
        });
      }
    }

    const expectedSelected = Math.min(
      bundle.blastRadius.summary.totalImpactedNodes,
      RISK_REPORT_MAX_IMPACTED_NODE_CANDIDATES,
    );
    if (bundle.impactedNodeCandidates.length !== expectedSelected) {
      ctx.addIssue({
        code: 'custom',
        path: ['impactedNodeCandidates'],
        message: 'impactedNodeCandidates.length must equal Math.min(totalImpactedNodes, 10).',
      });
    }
    if (
      bundle.omittedImpactedNodesBySelectionCap !==
      bundle.blastRadius.summary.totalImpactedNodes - expectedSelected
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['omittedImpactedNodesBySelectionCap'],
        message:
          'omittedImpactedNodesBySelectionCap must equal totalImpactedNodes - selectedImpactedNodeCandidates.',
      });
    }
    if (
      bundle.additionalCallSitesBeyondCap &&
      bundle.callSiteCandidates.length < RISK_REPORT_MAX_CALL_SITE_CANDIDATES
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['additionalCallSitesBeyondCap'],
        message:
          'additionalCallSitesBeyondCap may only be true when callSiteCandidates reaches the cap of 20.',
      });
    }
  });

// ---------------------------------------------------------------------------

// 4. Final Model-Visible Evidence (Post-Redaction, Post-Provenance, <= 32 KiB UTF-8)
// ---------------------------------------------------------------------------

export const riskReportModelVisibleNodeEvidenceSchema = z
  .object({
    evidenceId: riskReportNodeEvidenceIdSchema,
    kind: z.literal('node_snippet'),
    role: z.enum(RISK_REPORT_NODE_EVIDENCE_ROLES),
    nodeId: lowerUuidSchema,
    nodeType: nonFolderNodeTypeSchema,
    qualifiedName: qualifiedNameSchema,
    filePath: z.string().min(1).max(RISK_REPORT_MAX_FILE_PATH_CHARS),
    startLine: posIntSchema,
    endLine: posIntSchema,
    snippet: z.string().min(1).max(RISK_REPORT_MAX_TARGET_SNIPPET_CHARS),
    truncated: z.boolean(),
  })
  .strict()
  .superRefine((item, ctx) => {
    if (item.role === 'target' && item.evidenceId !== RISK_REPORT_TARGET_EVIDENCE_ID) {
      ctx.addIssue({
        code: 'custom',
        path: ['evidenceId'],
        message: 'Target node evidence must use evidenceId "E0".',
      });
    }
    if (
      item.role === 'impacted_node' &&
      !RISK_REPORT_IMPACTED_NODE_EVIDENCE_ID_RE.test(item.evidenceId)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['evidenceId'],
        message: 'Impacted node evidence must not use "E0" and must match E1..E999.',
      });
    }
    if (item.endLine < item.startLine) {
      ctx.addIssue({ code: 'custom', path: ['endLine'], message: 'endLine must be >= startLine.' });
    }
    if (
      item.role === 'impacted_node' &&
      item.snippet.length > RISK_REPORT_MAX_IMPACTED_NODE_SNIPPET_CHARS
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['snippet'],
        message: `Impacted node snippet must be <= ${String(RISK_REPORT_MAX_IMPACTED_NODE_SNIPPET_CHARS)} chars.`,
      });
    }
  });

export const riskReportModelVisibleCallSiteEvidenceSchema = z
  .object({
    evidenceId: riskReportCallSiteEvidenceIdSchema,
    kind: z.literal('call_site'),
    edgeId: lowerUuidSchema,
    sourceNodeId: lowerUuidSchema,
    targetNodeId: lowerUuidSchema,
    sourceQualifiedName: qualifiedNameSchema,
    targetQualifiedName: qualifiedNameSchema,
    filePath: z.string().min(1).max(RISK_REPORT_MAX_FILE_PATH_CHARS),
    callSiteLine: posIntSchema,
    startLine: posIntSchema,
    endLine: posIntSchema,
    snippet: z.string().min(1).max(RISK_REPORT_MAX_CALL_SITE_SNIPPET_CHARS),
    truncated: z.boolean(),
  })
  .strict()
  .superRefine((item, ctx) => {
    if (item.endLine < item.startLine) {
      ctx.addIssue({ code: 'custom', path: ['endLine'], message: 'endLine must be >= startLine.' });
    }
    if (item.callSiteLine < item.startLine || item.callSiteLine > item.endLine) {
      ctx.addIssue({
        code: 'custom',
        path: ['callSiteLine'],
        message: 'callSiteLine must fall within [startLine, endLine].',
      });
    }
  });

export const riskReportModelVisibleEvidenceItemSchema = z.discriminatedUnion('kind', [
  riskReportModelVisibleNodeEvidenceSchema,
  riskReportModelVisibleCallSiteEvidenceSchema,
]);

export const riskReportModelEvidencePayloadSchema = z
  .object({
    items: z.array(riskReportModelVisibleEvidenceItemSchema).max(RISK_REPORT_MAX_CATALOG_ENTRIES),
  })
  .strict()
  .superRefine((payload, ctx) => {
    const seenEvidenceIds = new Set<string>();
    const seenNodeIds = new Set<string>();
    const seenEdgeIds = new Set<string>();
    let targetCount = 0;
    let impactedNodeCount = 0;
    let callSiteCount = 0;

    for (let i = 0; i < payload.items.length; i += 1) {
      const item = payload.items[i];
      if (item === undefined) continue;
      if (seenEvidenceIds.has(item.evidenceId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['items', i, 'evidenceId'],
          message: 'Duplicate evidenceId in model-visible evidence payload.',
        });
      }
      seenEvidenceIds.add(item.evidenceId);

      if (item.kind === 'node_snippet') {
        if (seenNodeIds.has(item.nodeId)) {
          ctx.addIssue({
            code: 'custom',
            path: ['items', i, 'nodeId'],
            message: 'Duplicate nodeId in model-visible evidence payload.',
          });
        }
        seenNodeIds.add(item.nodeId);
        if (item.role === 'target') targetCount += 1;
        else impactedNodeCount += 1;
      } else {
        if (seenEdgeIds.has(item.edgeId)) {
          ctx.addIssue({
            code: 'custom',
            path: ['items', i, 'edgeId'],
            message: 'Duplicate edgeId in model-visible evidence payload.',
          });
        }
        seenEdgeIds.add(item.edgeId);
        callSiteCount += 1;
      }
    }

    if (targetCount > RISK_REPORT_MAX_TARGET_CANDIDATES) {
      ctx.addIssue({
        code: 'custom',
        path: ['items'],
        message: 'Model-visible evidence may contain at most 1 target node entry.',
      });
    }
    if (impactedNodeCount > RISK_REPORT_MAX_IMPACTED_NODE_CANDIDATES) {
      ctx.addIssue({
        code: 'custom',
        path: ['items'],
        message: `Model-visible evidence may contain at most ${String(RISK_REPORT_MAX_IMPACTED_NODE_CANDIDATES)} impacted-node entries.`,
      });
    }
    if (callSiteCount > RISK_REPORT_MAX_CALL_SITE_CANDIDATES) {
      ctx.addIssue({
        code: 'custom',
        path: ['items'],
        message: `Model-visible evidence may contain at most ${String(RISK_REPORT_MAX_CALL_SITE_CANDIDATES)} call-site entries.`,
      });
    }

    const utf8Bytes = new TextEncoder().encode(JSON.stringify(payload)).byteLength;
    if (utf8Bytes > RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES) {
      ctx.addIssue({
        code: 'custom',
        path: ['items'],
        message: `Serialized model-visible evidence exceeds ${String(RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES)} UTF-8 bytes.`,
      });
    }
  });

// ---------------------------------------------------------------------------

// 5. Server-Controlled Evidence Catalog, Coverage & Deterministic Facts (Public; ZERO Snippets)
// ---------------------------------------------------------------------------

export const riskReportNodeCatalogEntrySchema = z
  .object({
    evidenceId: riskReportNodeEvidenceIdSchema,
    kind: z.literal('node_snippet'),
    role: z.enum(RISK_REPORT_NODE_EVIDENCE_ROLES),
    nodeId: lowerUuidSchema,
    nodeType: nonFolderNodeTypeSchema,
    qualifiedName: qualifiedNameSchema,
    filePath: z.string().min(1).max(RISK_REPORT_MAX_FILE_PATH_CHARS),
    startLine: posIntSchema,
    endLine: posIntSchema,
  })
  .strict()
  .superRefine((e, ctx) => {
    if (e.role === 'target' && e.evidenceId !== RISK_REPORT_TARGET_EVIDENCE_ID) {
      ctx.addIssue({
        code: 'custom',
        path: ['evidenceId'],
        message: 'Target catalog entry must use evidenceId "E0".',
      });
    }
    if (
      e.role === 'impacted_node' &&
      !RISK_REPORT_IMPACTED_NODE_EVIDENCE_ID_RE.test(e.evidenceId)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['evidenceId'],
        message: 'Impacted node catalog entry must not use "E0" and must match E1..E999.',
      });
    }
    if (e.endLine < e.startLine) {
      ctx.addIssue({ code: 'custom', path: ['endLine'], message: 'endLine must be >= startLine.' });
    }
  });

export const riskReportCallSiteCatalogEntrySchema = z
  .object({
    evidenceId: riskReportCallSiteEvidenceIdSchema,
    kind: z.literal('call_site'),
    edgeId: lowerUuidSchema,
    sourceNodeId: lowerUuidSchema,
    targetNodeId: lowerUuidSchema,
    filePath: z.string().min(1).max(RISK_REPORT_MAX_FILE_PATH_CHARS),
    callSiteLine: posIntSchema,
    startLine: posIntSchema,
    endLine: posIntSchema,
  })
  .strict()
  .superRefine((e, ctx) => {
    if (e.endLine < e.startLine) {
      ctx.addIssue({ code: 'custom', path: ['endLine'], message: 'endLine must be >= startLine.' });
    }
    if (e.callSiteLine < e.startLine || e.callSiteLine > e.endLine) {
      ctx.addIssue({
        code: 'custom',
        path: ['callSiteLine'],
        message: 'callSiteLine must fall within [startLine, endLine].',
      });
    }
  });

export const riskReportEvidenceCatalogEntrySchema = z.discriminatedUnion('kind', [
  riskReportNodeCatalogEntrySchema,
  riskReportCallSiteCatalogEntrySchema,
]);

export const riskReportEvidenceCoverageSchema = z
  .object({
    availableImpactedNodes: nonNegIntSchema,
    targetCandidateConsidered: z.union([z.literal(0), z.literal(1)]),
    selectedImpactedNodeCandidates: z
      .number()
      .int()
      .min(0)
      .max(RISK_REPORT_MAX_IMPACTED_NODE_CANDIDATES),
    omittedImpactedNodesBySelectionCap: nonNegIntSchema,
    selectedCallSiteCandidates: z.number().int().min(0).max(RISK_REPORT_MAX_CALL_SITE_CANDIDATES),
    additionalCallSitesBeyondCap: z.boolean(),
    includedTargetEvidence: z.union([z.literal(0), z.literal(1)]),
    includedImpactedNodeEvidence: z
      .number()
      .int()
      .min(0)
      .max(RISK_REPORT_MAX_IMPACTED_NODE_CANDIDATES),
    includedCallSiteEvidence: z.number().int().min(0).max(RISK_REPORT_MAX_CALL_SITE_CANDIDATES),
    excludedUnavailableSnippet: nonNegIntSchema,
    excludedDuplicate: nonNegIntSchema,
    excludedMissingOrAmbiguousProvenance: nonNegIntSchema,
    excludedSafetyFilter: nonNegIntSchema,
    excludedByteBudget: nonNegIntSchema,
    serializedModelEvidenceUtf8Bytes: z
      .number()
      .int()
      .min(0)
      .max(RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES),
    maxModelEvidenceUtf8Bytes: z.literal(RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES),
  })
  .strict()
  .superRefine((c, ctx) => {
    const expectedSelected = Math.min(
      c.availableImpactedNodes,
      RISK_REPORT_MAX_IMPACTED_NODE_CANDIDATES,
    );
    if (c.selectedImpactedNodeCandidates !== expectedSelected) {
      ctx.addIssue({
        code: 'custom',
        path: ['selectedImpactedNodeCandidates'],
        message: 'selectedImpactedNodeCandidates must equal Math.min(availableImpactedNodes, 10).',
      });
    }
    if (c.omittedImpactedNodesBySelectionCap !== c.availableImpactedNodes - expectedSelected) {
      ctx.addIssue({
        code: 'custom',
        path: ['omittedImpactedNodesBySelectionCap'],
        message:
          'omittedImpactedNodesBySelectionCap must equal availableImpactedNodes - selectedImpactedNodeCandidates.',
      });
    }
    if (
      c.additionalCallSitesBeyondCap &&
      c.selectedCallSiteCandidates < RISK_REPORT_MAX_CALL_SITE_CANDIDATES
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['additionalCallSitesBeyondCap'],
        message:
          'additionalCallSitesBeyondCap may only be true when selectedCallSiteCandidates equals 20.',
      });
    }
    if (c.includedTargetEvidence > c.targetCandidateConsidered) {
      ctx.addIssue({
        code: 'custom',
        path: ['includedTargetEvidence'],
        message: 'includedTargetEvidence cannot exceed targetCandidateConsidered.',
      });
    }
    if (c.includedImpactedNodeEvidence > c.selectedImpactedNodeCandidates) {
      ctx.addIssue({
        code: 'custom',
        path: ['includedImpactedNodeEvidence'],
        message: 'includedImpactedNodeEvidence cannot exceed selectedImpactedNodeCandidates.',
      });
    }
    if (c.includedCallSiteEvidence > c.selectedCallSiteCandidates) {
      ctx.addIssue({
        code: 'custom',
        path: ['includedCallSiteEvidence'],
        message: 'includedCallSiteEvidence cannot exceed selectedCallSiteCandidates.',
      });
    }

    const totalSelected =
      c.targetCandidateConsidered + c.selectedImpactedNodeCandidates + c.selectedCallSiteCandidates;
    const totalDisposed =
      c.includedTargetEvidence +
      c.includedImpactedNodeEvidence +
      c.includedCallSiteEvidence +
      c.excludedUnavailableSnippet +
      c.excludedDuplicate +
      c.excludedMissingOrAmbiguousProvenance +
      c.excludedSafetyFilter +
      c.excludedByteBudget;
    if (totalDisposed !== totalSelected) {
      ctx.addIssue({
        code: 'custom',
        path: ['includedTargetEvidence'],
        message: 'Sum of included and excluded dispositions must equal total selected candidates.',
      });
    }
  });

export const riskReportDeterministicFactsSchema = z
  .object({
    repository: riskReportRepositoryFactSchema,
    target: riskReportTargetFactSchema,
    blastRadius: riskReportBlastRadiusFactSchema,
    evidenceCatalog: z
      .array(riskReportEvidenceCatalogEntrySchema)
      .max(RISK_REPORT_MAX_CATALOG_ENTRIES),
    evidenceCoverage: riskReportEvidenceCoverageSchema,
  })
  .strict()
  .superRefine((d, ctx) => {
    if (d.target.repoId !== d.repository.repoId) {
      ctx.addIssue({
        code: 'custom',
        path: ['target', 'repoId'],
        message: 'target.repoId must match repository.repoId.',
      });
    }
    if (d.evidenceCoverage.availableImpactedNodes !== d.blastRadius.summary.totalImpactedNodes) {
      ctx.addIssue({
        code: 'custom',
        path: ['evidenceCoverage', 'availableImpactedNodes'],
        message:
          'evidenceCoverage.availableImpactedNodes must equal blastRadius.summary.totalImpactedNodes.',
      });
    }

    const seenIds = new Set<string>();
    const seenNodeIds = new Set<string>();
    const seenEdgeIds = new Set<string>();
    let targetEntries = 0;
    let impactedNodeEntries = 0;
    let callEntries = 0;

    for (let i = 0; i < d.evidenceCatalog.length; i += 1) {
      const entry = d.evidenceCatalog[i];
      if (entry === undefined) continue;
      if (seenIds.has(entry.evidenceId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['evidenceCatalog', i, 'evidenceId'],
          message: 'Duplicate evidenceId in evidenceCatalog.',
        });
      }
      seenIds.add(entry.evidenceId);

      if (entry.kind === 'node_snippet') {
        if (seenNodeIds.has(entry.nodeId)) {
          ctx.addIssue({
            code: 'custom',
            path: ['evidenceCatalog', i, 'nodeId'],
            message: 'Duplicate nodeId in evidenceCatalog.',
          });
        }
        seenNodeIds.add(entry.nodeId);

        if (entry.role === 'target') {
          targetEntries += 1;
          if (
            entry.nodeId !== d.target.id ||
            entry.nodeType !== d.target.nodeType ||
            entry.qualifiedName !== d.target.qualifiedName ||
            entry.filePath !== d.target.filePath
          ) {
            ctx.addIssue({
              code: 'custom',
              path: ['evidenceCatalog', i],
              message: 'Target catalog entry identity must match authoritative target.',
            });
          }
        } else {
          impactedNodeEntries += 1;
          if (entry.nodeId === d.target.id) {
            ctx.addIssue({
              code: 'custom',
              path: ['evidenceCatalog', i, 'nodeId'],
              message: 'Target node ID must not appear as an impacted-node catalog entry.',
            });
          }
        }
      } else {
        if (seenEdgeIds.has(entry.edgeId)) {
          ctx.addIssue({
            code: 'custom',
            path: ['evidenceCatalog', i, 'edgeId'],
            message: 'Duplicate edgeId in evidenceCatalog.',
          });
        }
        seenEdgeIds.add(entry.edgeId);
        callEntries += 1;
      }
    }

    if (targetEntries > RISK_REPORT_MAX_TARGET_CANDIDATES) {
      ctx.addIssue({
        code: 'custom',
        path: ['evidenceCatalog'],
        message: 'evidenceCatalog may contain at most 1 target node entry.',
      });
    }
    if (impactedNodeEntries > RISK_REPORT_MAX_IMPACTED_NODE_CANDIDATES) {
      ctx.addIssue({
        code: 'custom',
        path: ['evidenceCatalog'],
        message: `evidenceCatalog may contain at most ${String(RISK_REPORT_MAX_IMPACTED_NODE_CANDIDATES)} impacted-node entries.`,
      });
    }
    if (callEntries > RISK_REPORT_MAX_CALL_SITE_CANDIDATES) {
      ctx.addIssue({
        code: 'custom',
        path: ['evidenceCatalog'],
        message: `evidenceCatalog may contain at most ${String(RISK_REPORT_MAX_CALL_SITE_CANDIDATES)} call-site entries.`,
      });
    }
    if (
      targetEntries !== d.evidenceCoverage.includedTargetEvidence ||
      impactedNodeEntries !== d.evidenceCoverage.includedImpactedNodeEvidence ||
      callEntries !== d.evidenceCoverage.includedCallSiteEvidence
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['evidenceCatalog'],
        message: 'evidenceCatalog role/kind counts must match evidenceCoverage included counts.',
      });
    }
  });

// ---------------------------------------------------------------------------

// 6. Strict LLM-Generated Output Contract (Structural Only; No Server-Owned Fields)
// ---------------------------------------------------------------------------

export const riskReportClaimSchema = z
  .object({
    text: boundedNonEmptyText(RISK_REPORT_MAX_SUMMARY_CHARS),
    evidenceIds: uniqueNonEmptyEvidenceRefsSchema,
  })
  .strict();

export const riskReportExplanationClaimSchema = z
  .object({
    text: boundedNonEmptyText(RISK_REPORT_MAX_EXPLANATION_CHARS),
    evidenceIds: uniqueNonEmptyEvidenceRefsSchema,
  })
  .strict();

export const riskReportAffectedComponentClaimSchema = z
  .object({
    qualifiedName: qualifiedNameSchema,
    impactSummary: boundedNonEmptyText(RISK_REPORT_MAX_COMPONENT_SUMMARY_CHARS),
    evidenceIds: uniqueNonEmptyEvidenceRefsSchema,
  })
  .strict();

export const riskReportMigrationChecklistItemSchema = z
  .object({
    step: boundedNonEmptyText(RISK_REPORT_MAX_CHECKLIST_STEP_CHARS),
    rationale: boundedNonEmptyText(RISK_REPORT_MAX_CHECKLIST_RATIONALE_CHARS),
    evidenceIds: uniqueNonEmptyEvidenceRefsSchema,
  })
  .strict();

/**
 * Strict structural contract for raw Gemini JSON output. Excludes all server-owned fields
 * (deterministic graph facts, status, model, canonical citations, file paths, line ranges).
 * Note: Structural validation alone does NOT prove catalog membership or semantic entailment.
 */
export const riskReportLlmOutputSchema = z
  .object({
    riskLevel: z.enum(RISK_REPORT_RISK_LEVELS),
    summary: riskReportClaimSchema,
    riskExplanation: riskReportExplanationClaimSchema,
    affectedComponents: z
      .array(riskReportAffectedComponentClaimSchema)
      .max(RISK_REPORT_MAX_AFFECTED_COMPONENTS),
    migrationChecklist: z
      .array(riskReportMigrationChecklistItemSchema)
      .max(RISK_REPORT_MAX_CHECKLIST_ITEMS),
  })
  .strict();

// ---------------------------------------------------------------------------
// 7. Canonical Citations & Discriminated Public Risk-Report Response
// ---------------------------------------------------------------------------

export const riskReportNodeCitationSchema = z
  .object({
    evidenceId: riskReportNodeEvidenceIdSchema,
    kind: z.literal('node_snippet'),
    nodeId: lowerUuidSchema,
    filePath: z.string().min(1).max(RISK_REPORT_MAX_FILE_PATH_CHARS),
    startLine: posIntSchema,
    endLine: posIntSchema,
  })
  .strict()
  .refine((c) => c.endLine >= c.startLine, {
    path: ['endLine'],
    error: 'endLine must be >= startLine.',
  });

export const riskReportCallSiteCitationSchema = z
  .object({
    evidenceId: riskReportCallSiteEvidenceIdSchema,
    kind: z.literal('call_site'),
    edgeId: lowerUuidSchema,
    filePath: z.string().min(1).max(RISK_REPORT_MAX_FILE_PATH_CHARS),
    callSiteLine: posIntSchema,
    startLine: posIntSchema,
    endLine: posIntSchema,
  })
  .strict()
  .superRefine((c, ctx) => {
    if (c.endLine < c.startLine) {
      ctx.addIssue({ code: 'custom', path: ['endLine'], message: 'endLine must be >= startLine.' });
    }
    if (c.callSiteLine < c.startLine || c.callSiteLine > c.endLine) {
      ctx.addIssue({
        code: 'custom',
        path: ['callSiteLine'],
        message: 'callSiteLine must fall within [startLine, endLine].',
      });
    }
  });

export const riskReportCitationSchema = z.discriminatedUnion('kind', [
  riskReportNodeCitationSchema,
  riskReportCallSiteCitationSchema,
]);

export const riskReportGeneratedAnalysisSchema = z
  .object({
    status: z.literal('generated'),
    model: geminiModelIdentifierSchema,
    riskLevel: z.enum(RISK_REPORT_RISK_LEVELS),
    summary: riskReportClaimSchema,
    riskExplanation: riskReportExplanationClaimSchema,
    affectedComponents: z
      .array(riskReportAffectedComponentClaimSchema)
      .max(RISK_REPORT_MAX_AFFECTED_COMPONENTS),
    migrationChecklist: z
      .array(riskReportMigrationChecklistItemSchema)
      .max(RISK_REPORT_MAX_CHECKLIST_ITEMS),
    limitations: z
      .array(boundedNonEmptyText(RISK_REPORT_MAX_LIMITATION_CHARS))
      .min(1)
      .max(RISK_REPORT_MAX_LIMITATIONS),
  })
  .strict();

export const riskReportInsufficientEvidenceAnalysisSchema = z
  .object({
    status: z.literal('insufficient_evidence'),
    model: z.null(),
    riskLevel: z.literal('unknown'),
    reasonCode: z.enum(RISK_REPORT_INSUFFICIENT_EVIDENCE_REASONS),
    explanation: boundedNonEmptyText(RISK_REPORT_MAX_STATUS_EXPLANATION_CHARS),
    affectedComponents: z.array(z.never()).length(0),
    migrationChecklist: z.array(z.never()).length(0),
    limitations: z
      .array(boundedNonEmptyText(RISK_REPORT_MAX_LIMITATION_CHARS))
      .min(1)
      .max(RISK_REPORT_MAX_LIMITATIONS),
  })
  .strict();

export const riskReportDegradedAnalysisSchema = z
  .object({
    status: z.literal('degraded'),
    model: geminiModelIdentifierSchema.nullable(),
    riskLevel: z.literal('unknown'),
    degradationReason: z.enum(RISK_REPORT_DEGRADATION_REASONS),
    explanation: boundedNonEmptyText(RISK_REPORT_MAX_STATUS_EXPLANATION_CHARS),
    affectedComponents: z.array(z.never()).length(0),
    migrationChecklist: z.array(z.never()).length(0),
    limitations: z
      .array(boundedNonEmptyText(RISK_REPORT_MAX_LIMITATION_CHARS))
      .min(1)
      .max(RISK_REPORT_MAX_LIMITATIONS),
  })
  .strict();

export const riskReportAnalysisSchema = z.discriminatedUnion('status', [
  riskReportGeneratedAnalysisSchema,
  riskReportInsufficientEvidenceAnalysisSchema,
  riskReportDegradedAnalysisSchema,
]);

/**
 * Validated public risk-report response.
 * Status & insufficient-evidence reason precedence:
 * 1. `NO_IMPACTED_NODES`: `totalImpactedNodes === 0` (takes precedence even if catalog is empty or target-only).
 * 2. `NO_ELIGIBLE_EVIDENCE`: `totalImpactedNodes > 0 && evidenceCatalog.length === 0`.
 * 3. `NO_DEPENDENT_EVIDENCE`: `totalImpactedNodes > 0 && evidenceCatalog` contains target evidence only (no `impacted_node` or `call_site`).
 * 4. `generated` / `degraded`: `totalImpactedNodes > 0` and at least one dependent (`impacted_node` or `call_site`) catalog item.
 */
export const riskReportResponseSchema = z
  .object({
    deterministic: riskReportDeterministicFactsSchema,
    analysis: riskReportAnalysisSchema,
    citations: z.array(riskReportCitationSchema).max(RISK_REPORT_MAX_CATALOG_ENTRIES),
  })
  .strict()
  .superRefine((resp, ctx) => {
    const seenCitationIds = new Set<string>();
    for (let i = 0; i < resp.citations.length; i += 1) {
      const cit = resp.citations[i];
      if (cit === undefined) continue;
      if (seenCitationIds.has(cit.evidenceId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['citations', i, 'evidenceId'],
          message: 'Duplicate evidenceId in citations.',
        });
      }
      seenCitationIds.add(cit.evidenceId);
    }

    const totalImpacted = resp.deterministic.blastRadius.summary.totalImpactedNodes;
    const catalogLen = resp.deterministic.evidenceCatalog.length;
    const hasDependentEvidence = resp.deterministic.evidenceCatalog.some(
      (entry) => entry.kind === 'call_site' || entry.role === 'impacted_node',
    );

    if (resp.analysis.status === 'generated') {
      if (totalImpacted === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['analysis', 'status'],
          message: 'Generated analysis is not permitted when totalImpactedNodes is 0.',
        });
      }
      if (catalogLen === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['deterministic', 'evidenceCatalog'],
          message: 'Generated risk report requires non-empty evidenceCatalog.',
        });
      } else if (!hasDependentEvidence) {
        ctx.addIssue({
          code: 'custom',
          path: ['deterministic', 'evidenceCatalog'],
          message:
            'Generated risk report requires at least one dependent evidence item (impacted_node or call_site).',
        });
      }
      if (resp.citations.length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['citations'],
          message: 'Generated risk report requires at least one validated citation.',
        });
      }
    } else if (resp.analysis.status === 'insufficient_evidence') {
      if (resp.citations.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['citations'],
          message: 'Non-generated status "insufficient_evidence" must have empty citations.',
        });
      }
      if (resp.analysis.reasonCode === 'NO_IMPACTED_NODES' && totalImpacted > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['analysis', 'reasonCode'],
          message: 'NO_IMPACTED_NODES is only permitted when totalImpactedNodes is 0.',
        });
      }
      if (resp.analysis.reasonCode === 'NO_ELIGIBLE_EVIDENCE') {
        if (totalImpacted === 0) {
          ctx.addIssue({
            code: 'custom',
            path: ['analysis', 'reasonCode'],
            message:
              'NO_IMPACTED_NODES takes precedence over NO_ELIGIBLE_EVIDENCE when totalImpactedNodes is 0.',
          });
        }
        if (catalogLen > 0) {
          ctx.addIssue({
            code: 'custom',
            path: ['analysis', 'reasonCode'],
            message: 'NO_ELIGIBLE_EVIDENCE requires an empty finalized evidenceCatalog.',
          });
        }
      }
      if (resp.analysis.reasonCode === 'NO_DEPENDENT_EVIDENCE') {
        if (totalImpacted === 0) {
          ctx.addIssue({
            code: 'custom',
            path: ['analysis', 'reasonCode'],
            message:
              'NO_IMPACTED_NODES takes precedence over NO_DEPENDENT_EVIDENCE when totalImpactedNodes is 0.',
          });
        }
        if (catalogLen === 0) {
          ctx.addIssue({
            code: 'custom',
            path: ['analysis', 'reasonCode'],
            message:
              'NO_ELIGIBLE_EVIDENCE takes precedence over NO_DEPENDENT_EVIDENCE when evidenceCatalog is empty.',
          });
        } else if (hasDependentEvidence) {
          ctx.addIssue({
            code: 'custom',
            path: ['analysis', 'reasonCode'],
            message:
              'NO_DEPENDENT_EVIDENCE is only permitted when evidenceCatalog contains target evidence only (no impacted_node or call_site items).',
          });
        }
      }
    } else {
      if (resp.citations.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['citations'],
          message: 'Non-generated status "degraded" must have empty citations.',
        });
      }
      if (totalImpacted === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['analysis', 'status'],
          message: 'Degraded analysis is not permitted when totalImpactedNodes is 0.',
        });
      }
      if (catalogLen === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['analysis', 'status'],
          message: 'Degraded analysis is not permitted when evidenceCatalog is empty.',
        });
      } else if (!hasDependentEvidence) {
        ctx.addIssue({
          code: 'custom',
          path: ['analysis', 'status'],
          message:
            'Degraded analysis requires at least one dependent evidence item (impacted_node or call_site).',
        });
      }
    }
  });

// ---------------------------------------------------------------------------

// Exported TypeScript Types & Phase 6 Compile-Time Drift Guards
// ---------------------------------------------------------------------------

export type RiskReportSourceRange = z.infer<typeof riskReportSourceRangeSchema>;
export type RiskReportRequestParams = z.infer<typeof riskReportRequestParamsSchema>;
export type RiskReportRequestBody = z.infer<typeof riskReportRequestBodySchema>;
export type RiskReportRepositoryFact = z.infer<typeof riskReportRepositoryFactSchema>;
export type RiskReportTargetFact = z.infer<typeof riskReportTargetFactSchema>;
export type RiskReportBlastRadiusFact = z.infer<typeof riskReportBlastRadiusFactSchema>;
export type RiskReportInternalNodeCandidate = z.infer<typeof riskReportInternalNodeCandidateSchema>;
export type RiskReportInternalCallSiteCandidate = z.infer<
  typeof riskReportInternalCallSiteCandidateSchema
>;
export type RiskReportInternalCandidateEvidence = z.infer<
  typeof riskReportInternalCandidateEvidenceSchema
>;
export type RiskReportInternalEvidenceBundle = z.infer<
  typeof riskReportInternalEvidenceBundleSchema
>;
export type RiskReportModelVisibleNodeEvidence = z.infer<
  typeof riskReportModelVisibleNodeEvidenceSchema
>;
export type RiskReportModelVisibleCallSiteEvidence = z.infer<
  typeof riskReportModelVisibleCallSiteEvidenceSchema
>;
export type RiskReportModelVisibleEvidenceItem = z.infer<
  typeof riskReportModelVisibleEvidenceItemSchema
>;
export type RiskReportModelEvidencePayload = z.infer<typeof riskReportModelEvidencePayloadSchema>;
export type RiskReportNodeCatalogEntry = z.infer<typeof riskReportNodeCatalogEntrySchema>;
export type RiskReportCallSiteCatalogEntry = z.infer<typeof riskReportCallSiteCatalogEntrySchema>;
export type RiskReportEvidenceCatalogEntry = z.infer<typeof riskReportEvidenceCatalogEntrySchema>;
export type RiskReportEvidenceCoverage = z.infer<typeof riskReportEvidenceCoverageSchema>;
export type RiskReportDeterministicFacts = z.infer<typeof riskReportDeterministicFactsSchema>;
export type RiskReportClaim = z.infer<typeof riskReportClaimSchema>;
export type RiskReportExplanationClaim = z.infer<typeof riskReportExplanationClaimSchema>;
export type RiskReportAffectedComponentClaim = z.infer<
  typeof riskReportAffectedComponentClaimSchema
>;
export type RiskReportMigrationChecklistItem = z.infer<
  typeof riskReportMigrationChecklistItemSchema
>;
export type RiskReportLlmOutput = z.infer<typeof riskReportLlmOutputSchema>;
export type RiskReportCitation = z.infer<typeof riskReportCitationSchema>;
export type RiskReportGeneratedAnalysis = z.infer<typeof riskReportGeneratedAnalysisSchema>;
export type RiskReportInsufficientEvidenceAnalysis = z.infer<
  typeof riskReportInsufficientEvidenceAnalysisSchema
>;
export type RiskReportDegradedAnalysis = z.infer<typeof riskReportDegradedAnalysisSchema>;
export type RiskReportAnalysis = z.infer<typeof riskReportAnalysisSchema>;
export type RiskReportResponse = z.infer<typeof riskReportResponseSchema>;

type AssertAssignable<To, From extends To> = [To, From];
type _CheckRepoFact = AssertAssignable<
  RepositoryGraphViewResponse['repository'],
  RiskReportRepositoryFact
>;
type _CheckTargetFact = AssertAssignable<BlastRadiusResponse['target'], RiskReportTargetFact>;
type _CheckBlastParams = AssertAssignable<
  BlastRadiusResponse['params'],
  RiskReportBlastRadiusFact['params']
>;
type _CheckBlastSemantics = AssertAssignable<
  BlastRadiusResponse['semantics'],
  RiskReportBlastRadiusFact['semantics']
>;
type _CheckBlastSummary = AssertAssignable<
  BlastRadiusResponse['summary'],
  RiskReportBlastRadiusFact['summary']
>;
type _CheckNodeType = AssertAssignable<NodeType, RiskReportTargetFact['nodeType']>;
export type _RiskReportContractDriftChecks = readonly [
  _CheckRepoFact,
  _CheckTargetFact,
  _CheckBlastParams,
  _CheckBlastSemantics,
  _CheckBlastSummary,
  _CheckNodeType,
];
