import { describe, expect, it } from 'vitest';
import * as shared from './index.js';

/**
 * Authoritative pre-change runtime export inventory captured from compiled
 * `packages/shared/dist/index.js` at baseline HEAD 76bb8f8901584fc773dde67513153ef8e1e4f062
 * (200 distinct runtime keys).
 */
const EXPECTED_ROOT_RUNTIME_EXPORTS = [
  'ANALYSIS_WARNING_CODES',
  'ARCHON_APP_NAME',
  'ARCHON_VERSION',
  'BLAST_RADIUS_PROPAGATION_MODELS',
  'BLAST_RADIUS_REASONS',
  'CORE_ANALYSIS_ERROR_CODES',
  'CORE_ENGINE_ID',
  'DEFAULT_BLAST_RADIUS_MAX_DEPTH',
  'DEFAULT_DEV_WEB_ORIGIN',
  'DEFAULT_GRAPH_PAGE_LIMIT',
  'DEFAULT_HUB_THRESHOLD',
  'DEFAULT_MAX_CALL_SITE_SNIPPET_CHARS',
  'DEFAULT_MAX_CONFIG_FILES',
  'DEFAULT_MAX_EXTENDS_DEPTH',
  'DEFAULT_MAX_FILE_BYTES',
  'DEFAULT_MAX_FILE_SNIPPET_CHARS',
  'DEFAULT_MAX_IPC_RESPONSE_BYTES',
  'DEFAULT_MAX_SUPPORTED_FILES',
  'DEFAULT_MAX_SYMBOL_SNIPPET_CHARS',
  'DEFAULT_MAX_TOTAL_BYTES',
  'DEFAULT_MAX_WARNINGS',
  'EDGE_DIRECTIONS',
  'EDGE_TYPES',
  'EDGE_TYPE_FILTERS',
  'EnvValidationError',
  'GEMINI_MODEL_ID_RE',
  'GRAPH_CURSOR_ENDPOINTS',
  'GRAPH_CURSOR_VERSION',
  'GRAPH_ZOOM_LEVELS',
  'GraphCursorValidationError',
  'HUB_DEGREE_METRICS',
  'HUB_SCOPES',
  'InvalidGitHubUrlError',
  'LOG_REDACT_PATHS',
  'MAX_BLAST_RADIUS_MAX_DEPTH',
  'MAX_GEMINI_MODEL_LENGTH',
  'MAX_GITHUB_URL_LENGTH',
  'MAX_GRAPH_CURSOR_CHARS',
  'MAX_GRAPH_FILE_PATH_CHARS',
  'MAX_GRAPH_PAGE_LIMIT',
  'MAX_HUB_THRESHOLD',
  'MAX_IPC_ERROR_MESSAGE_CHARS',
  'MAX_IPC_ROOT_DIR_CHARS',
  'MAX_WARNING_MESSAGE_CHARS',
  'MIN_BLAST_RADIUS_MAX_DEPTH',
  'MIN_HUB_THRESHOLD',
  'MIN_IPC_RESPONSE_BYTES',
  'NODE_TYPES',
  'NODE_TYPE_SORT_RANK',
  'PARSER_IPC_ERROR_KINDS',
  'PARSER_IPC_PROTOCOL_VERSION',
  'REDACTED_CENSOR',
  'RISK_REPORT_CALL_SITE_EVIDENCE_ID_RE',
  'RISK_REPORT_DEGRADATION_REASONS',
  'RISK_REPORT_EVIDENCE_ID_RE',
  'RISK_REPORT_EVIDENCE_KINDS',
  'RISK_REPORT_IMPACTED_NODE_EVIDENCE_ID_RE',
  'RISK_REPORT_INSUFFICIENT_EVIDENCE_REASONS',
  'RISK_REPORT_MAX_AFFECTED_COMPONENTS',
  'RISK_REPORT_MAX_CALL_SITE_CANDIDATES',
  'RISK_REPORT_MAX_CALL_SITE_SNIPPET_CHARS',
  'RISK_REPORT_MAX_CATALOG_ENTRIES',
  'RISK_REPORT_MAX_CHECKLIST_ITEMS',
  'RISK_REPORT_MAX_CHECKLIST_RATIONALE_CHARS',
  'RISK_REPORT_MAX_CHECKLIST_STEP_CHARS',
  'RISK_REPORT_MAX_COMPONENT_SUMMARY_CHARS',
  'RISK_REPORT_MAX_EVIDENCE_REFS_PER_CLAIM',
  'RISK_REPORT_MAX_EXPLANATION_CHARS',
  'RISK_REPORT_MAX_FILE_PATH_CHARS',
  'RISK_REPORT_MAX_IMPACTED_NODE_CANDIDATES',
  'RISK_REPORT_MAX_IMPACTED_NODE_SNIPPET_CHARS',
  'RISK_REPORT_MAX_INTERNAL_CALL_SITE_SNIPPET_CHARS',
  'RISK_REPORT_MAX_INTERNAL_NODE_SNIPPET_CHARS',
  'RISK_REPORT_MAX_LIMITATIONS',
  'RISK_REPORT_MAX_LIMITATION_CHARS',
  'RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES',
  'RISK_REPORT_MAX_NAME_CHARS',
  'RISK_REPORT_MAX_QUALIFIED_NAME_UTF8_BYTES',
  'RISK_REPORT_MAX_STATUS_EXPLANATION_CHARS',
  'RISK_REPORT_MAX_SUMMARY_CHARS',
  'RISK_REPORT_MAX_TARGET_CANDIDATES',
  'RISK_REPORT_MAX_TARGET_SNIPPET_CHARS',
  'RISK_REPORT_NODE_EVIDENCE_ID_RE',
  'RISK_REPORT_NODE_EVIDENCE_ROLES',
  'RISK_REPORT_RISK_LEVELS',
  'RISK_REPORT_STATUSES',
  'RISK_REPORT_TARGET_EVIDENCE_ID',
  'SAFE_IPC_ERROR_MESSAGES',
  'SNIPPET_PROVENANCE_VERSION',
  'analysisOutputSchema',
  'analysisStatsSchema',
  'analysisWarningCodeSchema',
  'analysisWarningSchema',
  'blastRadiusCallSiteSchema',
  'blastRadiusImpactedFileSchema',
  'blastRadiusImpactedFolderSchema',
  'blastRadiusImpactedNodeSchema',
  'blastRadiusPropagationModelSchema',
  'blastRadiusReasonSchema',
  'blastRadiusResponseSchema',
  'compareBlastRadiusCallSites',
  'compareBlastRadiusImpactedFiles',
  'compareBlastRadiusImpactedFolders',
  'compareBlastRadiusImpactedNodes',
  'compareGraphAggregatedEdges',
  'compareGraphNodeSummaries',
  'computeGraphCursorQueryHash',
  'coreAnalysisErrorCodeSchema',
  'countCallSiteSnippetLineSlots',
  'countNodeSnippetRepresentedLines',
  'createLogger',
  'decodeGraphCursor',
  'edgeDirectionSchema',
  'edgeTypeFilterSchema',
  'edgeTypeSchema',
  'encodeGraphCursor',
  'enforceIpcResponseByteBudget',
  'envSchema',
  'extractValidIpcRequestId',
  'extractedEdgeSchema',
  'extractedNodeSchema',
  'findRepoRoot',
  'geminiModelIdentifierSchema',
  'getSafeCoreAnalysisErrorMessage',
  'graphAggregatedEdgeSchema',
  'graphNodeSummarySchema',
  'graphPageMetadataSchema',
  'graphZoomLevelSchema',
  'hubNodeItemSchema',
  'hubScopeSchema',
  'hubsCursorKeySchema',
  'isCallableOrSymbolNodeType',
  'isCanonicalRepoRelativePosixPath',
  'isRepoConfigPath',
  'isSupportedSourcePath',
  'isValidAbsoluteRootDir',
  'loadEnv',
  'nodeAncestorSchema',
  'nodeChildrenCursorKeySchema',
  'nodeDetailResponseSchema',
  'nodeEdgeEvidenceItemSchema',
  'nodeEdgesCursorKeySchema',
  'nodeEdgesResponseSchema',
  'nodeTypeSchema',
  'normalizeCanonicalUuid',
  'normalizePosixPath',
  'parseEnv',
  'parseGitHubRepoUrl',
  'parseParserIpcRequest',
  'parseParserIpcResponse',
  'parserChildMetricsSchema',
  'parserIpcAnalysisInputSchema',
  'parserIpcErrorPayloadSchema',
  'parserIpcErrorResponseV2Schema',
  'parserIpcRequestV2Schema',
  'parserIpcResponseV2Schema',
  'parserIpcSuccessResponseV2Schema',
  'parserIpcUuidSchema',
  'repositoryGraphViewResponseSchema',
  'repositoryHubsResponseSchema',
  'riskReportAffectedComponentClaimSchema',
  'riskReportAnalysisSchema',
  'riskReportBlastRadiusFactSchema',
  'riskReportCallSiteCatalogEntrySchema',
  'riskReportCallSiteCitationSchema',
  'riskReportCallSiteEvidenceIdSchema',
  'riskReportCitationSchema',
  'riskReportClaimSchema',
  'riskReportDegradedAnalysisSchema',
  'riskReportDeterministicFactsSchema',
  'riskReportEvidenceCatalogEntrySchema',
  'riskReportEvidenceCoverageSchema',
  'riskReportEvidenceIdSchema',
  'riskReportExplanationClaimSchema',
  'riskReportGeneratedAnalysisSchema',
  'riskReportInsufficientEvidenceAnalysisSchema',
  'riskReportInternalCallSiteCandidateSchema',
  'riskReportInternalCandidateEvidenceSchema',
  'riskReportInternalEvidenceBundleSchema',
  'riskReportInternalNodeCandidateSchema',
  'riskReportLlmOutputSchema',
  'riskReportMigrationChecklistItemSchema',
  'riskReportModelEvidencePayloadSchema',
  'riskReportModelVisibleCallSiteEvidenceSchema',
  'riskReportModelVisibleEvidenceItemSchema',
  'riskReportModelVisibleNodeEvidenceSchema',
  'riskReportNodeCatalogEntrySchema',
  'riskReportNodeCitationSchema',
  'riskReportNodeEvidenceIdSchema',
  'riskReportRepositoryFactSchema',
  'riskReportRequestBodySchema',
  'riskReportRequestParamsSchema',
  'riskReportResponseSchema',
  'riskReportSourceRangeSchema',
  'riskReportTargetFactSchema',
  'safeParseGitHubRepoUrl',
  'sanitizeIpcErrorMessage',
  'sortBlastRadiusReasonsCanonical',
  'sortEdgeTypesCanonical',
  'validateAnalysisGraph',
] as const;

describe('shared package metadata', () => {
  it('exports non-empty app name and semver version', () => {
    expect(shared.ARCHON_APP_NAME).toBe('Archon');
    expect(shared.ARCHON_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe('shared package root public export preservation', () => {
  it('preserves the exact 200-key pre-change root runtime export surface without additions or removals', () => {
    const actualKeys = Object.keys(shared).sort();
    expect(EXPECTED_ROOT_RUNTIME_EXPORTS).toHaveLength(200);
    expect(actualKeys).toEqual([...EXPECTED_ROOT_RUNTIME_EXPORTS]);
  });

  it('preserves metadata, cursor, graph-schema, and server-only runtime exports from root index', () => {
    expect(shared.ARCHON_APP_NAME).toBe('Archon');
    expect(shared.ARCHON_VERSION).toBe('0.1.0');

    expect(shared.GRAPH_CURSOR_VERSION).toBe(1);
    expect(shared.GRAPH_CURSOR_ENDPOINTS).toEqual(['node_children', 'node_edges', 'hubs']);
    expect(typeof shared.GraphCursorValidationError).toBe('function');
    expect(typeof shared.computeGraphCursorQueryHash).toBe('function');
    expect(typeof shared.encodeGraphCursor).toBe('function');
    expect(typeof shared.decodeGraphCursor).toBe('function');
    expect(typeof shared.nodeChildrenCursorKeySchema.safeParse).toBe('function');
    expect(typeof shared.nodeEdgesCursorKeySchema.safeParse).toBe('function');
    expect(typeof shared.hubsCursorKeySchema.safeParse).toBe('function');

    expect(typeof shared.repositoryGraphViewResponseSchema.safeParse).toBe('function');
    expect(typeof shared.nodeDetailResponseSchema.safeParse).toBe('function');
    expect(typeof shared.nodeEdgesResponseSchema.safeParse).toBe('function');
    expect(typeof shared.repositoryHubsResponseSchema.safeParse).toBe('function');
    expect(typeof shared.blastRadiusResponseSchema.safeParse).toBe('function');

    expect(typeof shared.loadEnv).toBe('function');
    expect(typeof shared.parseEnv).toBe('function');
    expect(typeof shared.findRepoRoot).toBe('function');
    expect(typeof shared.createLogger).toBe('function');
    expect(typeof shared.parseParserIpcRequest).toBe('function');
    expect(typeof shared.parseParserIpcResponse).toBe('function');
    expect(typeof shared.enforceIpcResponseByteBudget).toBe('function');
    expect(typeof shared.riskReportResponseSchema.safeParse).toBe('function');
  });
});
