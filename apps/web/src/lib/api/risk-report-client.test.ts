import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RISK_REPORT_MAX_IMPACTED_NODE_CANDIDATES,
  RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES,
  riskReportResponseSchema,
} from '@archon/shared/browser';
import { createApiClient, POST_REQUEST_TIMEOUT_MS } from '@/lib/api/client';
import { MAX_RISK_REPORT_RESPONSE_BYTES } from '@/lib/api/risk-report-contracts';
import {
  createRiskReportOperation,
  RiskReportOperationBusyError,
} from '@/lib/api/risk-report-operation';

const ORIGIN = 'http://localhost:4000';
const REPO_ID = '11111111-1111-4111-8111-1111111111aa';
const NODE_ID = '22222222-2222-4222-8222-2222222222bb';
const CALLER_ID = '33333333-3333-4333-8333-3333333333cc';
const EDGE_ID = '44444444-4444-4444-8444-4444444444dd';
const COMMIT_SHA = '9fed2eb2f3af672da9f7bf694b996df3831fc207';
const SERVER_LIMITATIONS = [
  'Static call-graph evidence does not establish runtime execution paths.',
];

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

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('apps/web risk-report HTTP transport', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('dispatches exactly one canonical POST and preserves omitted threshold semantics', async () => {
    const report = makeValidGeneratedResponse();
    const fetchMock = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(jsonResponse(report)));
    const client = createApiClient({ apiBaseUrl: ORIGIN, fetchImpl: fetchMock });
    expect(riskReportResponseSchema.safeParse(report).success).toBe(true);
    await expect(
      client.generateRiskReport(REPO_ID.toUpperCase(), NODE_ID.toUpperCase()),
    ).resolves.toEqual(report);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `${ORIGIN}/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
    );
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: '{"maxDepth":2}',
    });
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('rejects invalid parameters and pre-dispatch cancellation without network activity', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const client = createApiClient({ apiBaseUrl: ORIGIN, fetchImpl: fetchMock });
    await expect(client.generateRiskReport('invalid', NODE_ID)).rejects.toMatchObject({
      code: 'INVALID_RISK_REPORT_REQUEST',
    });
    await expect(
      client.generateRiskReport(REPO_ID, NODE_ID, { maxDepth: 4 }),
    ).rejects.toMatchObject({ code: 'INVALID_RISK_REPORT_REQUEST' });
    await expect(
      client.generateRiskReport(REPO_ID, NODE_ID, { hubThreshold: 0 }),
    ).rejects.toMatchObject({ code: 'INVALID_RISK_REPORT_REQUEST' });
    const controller = new AbortController();
    controller.abort();
    await expect(
      client.generateRiskReport(REPO_ID, NODE_ID, {}, { signal: controller.signal }),
    ).rejects.toMatchObject({
      detail: { kind: 'cancelled', outcomeUncertain: false },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts explicit parameters and binds report identity to the confirmed snapshot', async () => {
    const report = makeValidGeneratedResponse();
    report.deterministic.blastRadius.params = { maxDepth: 3, hubThreshold: 45 };
    const fetchMock = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(jsonResponse(report)));
    const client = createApiClient({ apiBaseUrl: ORIGIN, fetchImpl: fetchMock });
    const expectedSnapshot = {
      commitSha: COMMIT_SHA,
      graphPersistedAt: report.deterministic.repository.graphPersistedAt,
    };
    await expect(
      client.generateRiskReport(
        REPO_ID,
        NODE_ID,
        { maxDepth: 3, hubThreshold: 45 },
        { expectedSnapshot },
      ),
    ).resolves.toEqual(report);
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe('{"maxDepth":3,"hubThreshold":45}');
    await expect(client.generateRiskReport(REPO_ID, NODE_ID)).rejects.toMatchObject({
      code: 'RESPONSE_IDENTITY_MISMATCH',
    });
    await expect(
      client.generateRiskReport(
        REPO_ID,
        NODE_ID,
        { maxDepth: 3, hubThreshold: 30 },
        { expectedSnapshot },
      ),
    ).rejects.toMatchObject({ code: 'RESPONSE_IDENTITY_MISMATCH' });
    await expect(
      client.generateRiskReport(
        REPO_ID,
        NODE_ID,
        { maxDepth: 3, hubThreshold: 45 },
        { expectedSnapshot: { ...expectedSnapshot, commitSha: 'a'.repeat(40) } },
      ),
    ).rejects.toMatchObject({ code: 'RESPONSE_IDENTITY_MISMATCH' });
    await expect(
      client.generateRiskReport(REPO_ID, CALLER_ID, { maxDepth: 3, hubThreshold: 45 }),
    ).rejects.toMatchObject({ code: 'RESPONSE_IDENTITY_MISMATCH' });
  });

  it('rejects missing, unknown, extra, and coordinate-mismatched citations as protocol errors', async () => {
    const report = makeValidGeneratedResponse();
    const missing = { ...report, citations: report.citations.slice(0, 1) };
    const wrongLine = {
      ...report,
      citations: report.citations.map((item) => ({ ...item, endLine: item.endLine + 1 })),
    };
    const unknown = {
      ...report,
      analysis: {
        ...report.analysis,
        summary: { ...report.analysis.summary, evidenceIds: ['E999', 'C1'] },
      },
    };
    const targetOnly = {
      ...report,
      analysis: {
        ...report.analysis,
        summary: { ...report.analysis.summary, evidenceIds: ['E0'] },
        riskExplanation: { ...report.analysis.riskExplanation, evidenceIds: ['E0'] },
        affectedComponents: [],
        migrationChecklist: [],
      },
      citations: report.citations.slice(0, 1),
    };
    const extra = {
      ...report,
      analysis: {
        ...report.analysis,
        summary: { ...report.analysis.summary, evidenceIds: ['C1'] },
        migrationChecklist: [],
      },
    };
    for (const bad of [missing, wrongLine, unknown, targetOnly, extra]) {
      expect(riskReportResponseSchema.safeParse(bad).success).toBe(true);
      const client = createApiClient({
        apiBaseUrl: ORIGIN,
        fetchImpl: () => Promise.resolve(jsonResponse(bad)),
      });
      await expect(client.generateRiskReport(REPO_ID, NODE_ID)).rejects.toMatchObject({
        detail: {
          code: 'INCONSISTENT_RISK_REPORT_RESPONSE',
          outcomeUncertain: true,
        },
      });
    }
  });

  it('retains insufficient-evidence and degraded responses as distinct successful statuses', async () => {
    const insufficient = {
      deterministic: makeDeterministicFacts({ emptyCatalog: true }),
      analysis: {
        status: 'insufficient_evidence',
        model: null,
        riskLevel: 'unknown',
        reasonCode: 'NO_IMPACTED_NODES',
        explanation: 'No impacted nodes were identified.',
        affectedComponents: [],
        migrationChecklist: [],
        limitations: SERVER_LIMITATIONS,
      },
      citations: [],
    };
    const degraded = {
      deterministic: makeDeterministicFacts(),
      analysis: {
        status: 'degraded',
        model: 'gemini-2.5-flash',
        riskLevel: 'unknown',
        degradationReason: 'CITATION_VALIDATION_FAILED',
        explanation: 'The generated output could not be validated.',
        affectedComponents: [],
        migrationChecklist: [],
        limitations: SERVER_LIMITATIONS,
      },
      citations: [],
    };
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(jsonResponse(insufficient))
      .mockResolvedValueOnce(jsonResponse(degraded));
    const client = createApiClient({ apiBaseUrl: ORIGIN, fetchImpl: fetchMock });
    await expect(client.generateRiskReport(REPO_ID, NODE_ID)).resolves.toEqual(insufficient);
    await expect(client.generateRiskReport(REPO_ID, NODE_ID)).resolves.toEqual(degraded);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects unexpected statuses, malformed schemas, and oversized public responses', async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(jsonResponse(makeValidGeneratedResponse(), 202))
      .mockResolvedValueOnce(jsonResponse({ private: 'secret-sentinel' }))
      .mockResolvedValueOnce(
        jsonResponse({}, 200, { 'content-length': String(MAX_RISK_REPORT_RESPONSE_BYTES + 1) }),
      );
    const client = createApiClient({ apiBaseUrl: ORIGIN, fetchImpl: fetchMock });
    for (const code of [
      'UNEXPECTED_HTTP_STATUS',
      'INVALID_RESPONSE_SCHEMA',
      'RESPONSE_TOO_LARGE',
    ]) {
      await expect(client.generateRiskReport(REPO_ID, NODE_ID)).rejects.toMatchObject({
        detail: { code, outcomeUncertain: true },
      });
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('normalizes risk-specific and shared lifecycle errors without leaking backend messages', async () => {
    const cases = [
      ['AI_QUOTA_EXHAUSTED', 429],
      ['AI_PROVIDER_QUOTA_EXHAUSTED', 429],
      ['AI_QUOTA_UNAVAILABLE', 503],
      ['AI_PROVIDER_UNCONFIGURED', 503],
      ['AI_PROVIDER_UNAVAILABLE', 503],
      ['AI_PROVIDER_TIMEOUT', 504],
      ['AI_RISK_REPORT_TIMEOUT', 504],
      ['AI_RISK_REPORT_BUSY', 503],
      ['REPO_EXPIRED', 410],
      ['NODE_NOT_FOUND', 404],
      ['GRAPH_NOT_READY', 409],
      ['BLAST_RADIUS_BUDGET_EXCEEDED', 422],
      ['GRAPH_QUERY_TIMEOUT', 504],
    ] as const;
    for (const [code, status] of cases) {
      const client = createApiClient({
        apiBaseUrl: ORIGIN,
        fetchImpl: () =>
          Promise.resolve(jsonResponse({ error: { code, message: 'secret-sentinel' } }, status)),
      });
      const request = client.generateRiskReport(REPO_ID, NODE_ID);
      await expect(request).rejects.toMatchObject({
        detail: { kind: 'http', code, status },
      });
      const failure: unknown = await request.catch((error: unknown) => error);
      if (!(failure instanceof Error)) throw new Error('Expected a risk-report request error');
      expect(failure.message).not.toContain('secret-sentinel');
    }
  });

  it('keeps risk-report cooldown independent and never retries automatically', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(
        jsonResponse({ error: { code: 'AI_QUOTA_EXHAUSTED', message: 'private' } }, 429, {
          'retry-after': '7200',
        }),
      ),
    );
    const client = createApiClient({ apiBaseUrl: ORIGIN, fetchImpl: fetchMock });
    await expect(client.generateRiskReport(REPO_ID, NODE_ID)).rejects.toMatchObject({
      code: 'AI_QUOTA_EXHAUSTED',
    });
    expect(client.getCooldownStatus('risk-report').active).toBe(true);
    expect(client.getCooldownStatus('graph-read').active).toBe(false);
    await expect(client.generateRiskReport(REPO_ID, NODE_ID)).rejects.toMatchObject({
      code: 'LOCAL_COOLDOWN_ACTIVE',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports uncertain outcomes on cancellation or timeout after POST dispatch', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<typeof globalThis.fetch>(() => new Promise<Response>(() => undefined));
    const client = createApiClient({ apiBaseUrl: ORIGIN, fetchImpl: fetchMock });
    const controller = new AbortController();
    const cancelled = expect(
      client.generateRiskReport(REPO_ID, NODE_ID, {}, { signal: controller.signal }),
    ).rejects.toMatchObject({
      detail: { kind: 'cancelled', outcomeUncertain: true },
    });
    controller.abort();
    await cancelled;
    const timedOut = expect(client.generateRiskReport(REPO_ID, NODE_ID)).rejects.toMatchObject({
      detail: { kind: 'timeout', outcomeUncertain: true, timeoutMs: POST_REQUEST_TIMEOUT_MS },
    });
    await vi.advanceTimersByTimeAsync(POST_REQUEST_TIMEOUT_MS);
    await timedOut;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects overlapping explicit operations without queuing and releases on settlement', async () => {
    const deferred = Promise.withResolvers<Response>();
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(deferred.promise)
      .mockImplementationOnce(() => new Promise<Response>(() => undefined));
    const client = createApiClient({ apiBaseUrl: ORIGIN, fetchImpl: fetchMock });
    const operation = createRiskReportOperation(client);
    const pending = operation.run(REPO_ID, NODE_ID);
    expect(operation.isPending()).toBe(true);
    await expect(operation.run(REPO_ID, CALLER_ID)).rejects.toBeInstanceOf(
      RiskReportOperationBusyError,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    deferred.resolve(jsonResponse(makeValidGeneratedResponse()));
    await expect(pending).resolves.toEqual(makeValidGeneratedResponse());
    expect(operation.isPending()).toBe(false);

    const controller = new AbortController();
    const cancelled = expect(
      operation.run(REPO_ID, NODE_ID, {}, { signal: controller.signal }),
    ).rejects.toMatchObject({ detail: { kind: 'cancelled', outcomeUncertain: true } });
    controller.abort();
    await cancelled;
    expect(operation.isPending()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
