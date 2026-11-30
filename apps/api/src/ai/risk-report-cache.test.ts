import {
  RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES,
  riskReportDeterministicFactsSchema,
  riskReportModelEvidencePayloadSchema,
  riskReportResponseSchema,
  type RiskReportDeterministicFacts,
  type RiskReportModelEvidencePayload,
  type RiskReportResponse,
} from '@archon/shared';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RISK_REPORT_CACHE_KEY_PREFIX,
  DEFAULT_RISK_REPORT_CACHE_MAX_OUTSTANDING,
  DEFAULT_RISK_REPORT_CACHE_TTL_SECONDS,
  MAX_RISK_REPORT_CACHE_OUTSTANDING,
  MAX_RISK_REPORT_CACHE_TIMEOUT_MS,
  MAX_RISK_REPORT_CACHE_TTL_SECONDS,
  MAX_RISK_REPORT_CACHE_VALUE_UTF8_BYTES,
  RISK_REPORT_CACHE_FORMAT_VERSION,
  RISK_REPORT_CACHE_GET_LUA,
  RISK_REPORT_CACHE_POLICY_VERSION,
  RiskReportCacheCancelledError,
  RiskReportCacheConfigError,
  computeRiskReportCacheFingerprint,
  createRedisRiskReportCacheStore,
  type RiskReportCacheRedisClient,
} from './risk-report-cache.js';

const REPO_ID = '11111111-1111-4111-8111-111111111111';
const TARGET_ID = '22222222-2222-4222-8222-222222222222';
const CALLER_ID = '33333333-3333-4333-8333-333333333333';
const EDGE_ID = '44444444-4444-4444-8444-444444444444';
const COMMIT_SHA = '9fed2eb2f3af672da9f7bf694b996df3831fc207';
const MODEL_ID = 'gemini-2.5-flash';

interface Deferred<T = unknown> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
}

function createDeferred<T = unknown>(): Deferred<T> {
  const callbacks: {
    resolve?: (value: T) => void;
    reject?: (reason: unknown) => void;
  } = {};
  const promise = new Promise<T>((resolve, reject) => {
    callbacks.resolve = resolve;
    callbacks.reject = reject;
  });
  if (callbacks.resolve === undefined || callbacks.reject === undefined) {
    throw new Error('Deferred initialization failed.');
  }
  return { promise, resolve: callbacks.resolve, reject: callbacks.reject };
}

function mkDeterministicFacts(overrides?: {
  readonly commitSha?: string;
  readonly graphPersistedAt?: string;
  readonly maxDepth?: number;
  readonly hubThreshold?: number;
  readonly excludedSafetyFilter?: number;
  readonly targetStartLine?: number;
  readonly targetEndLine?: number;
}): RiskReportDeterministicFacts {
  const excludedSafetyFilter = overrides?.excludedSafetyFilter ?? 0;
  return {
    repository: {
      repoId: REPO_ID,
      owner: 'acme',
      name: 'demo',
      commitSha: overrides?.commitSha ?? COMMIT_SHA,
      defaultBranch: 'main',
      status: 'ready',
      fileCount: 10,
      skippedFilesCount: 0,
      emptyJsTs: false,
      graphPersistedAt: overrides?.graphPersistedAt ?? '2026-11-28T12:00:00.000Z',
    },
    target: {
      id: TARGET_ID,
      repoId: REPO_ID,
      nodeType: 'function',
      name: 'targetFn',
      qualifiedName: 'src/core.ts::fn:targetFn',
      filePath: 'src/core.ts',
      isExported: true,
      seedFileCount: 0,
      seedExportedCallableCount: 0,
      excludedSubtreeNodeCount: 1,
    },
    blastRadius: {
      params: {
        maxDepth: overrides?.maxDepth ?? 2,
        hubThreshold: overrides?.hubThreshold ?? 30,
      },
      semantics: {
        propagationModel: 'calls_only',
        fileWidePropagationNote: 'Static reachability note.',
        containmentProjectionHops: 0,
        hubPredicate: 'inDegreeDistinct > hubThreshold',
        fileRollupHubPredicate: 'dependentFileCount > hubThreshold',
      },
      summary: {
        totalImpactedNodes: 1,
        directNodeCount: 1,
        transitiveNodeCount: 0,
        totalImpactedFiles: 1,
        directFileCount: 1,
        transitiveFileCount: 0,
        totalImpactedFolders: 1,
        directFolderCount: 1,
        transitiveFolderCount: 0,
        impactedNodeHubCount: 0,
        impactedFileRollupHubCount: 0,
        byHop: {
          '1': { nodes: 1, files: 1, folders: 1 },
          '2': { nodes: 0, files: 0, folders: 0 },
          '3': { nodes: 0, files: 0, folders: 0 },
        },
      },
    },
    evidenceCatalog: [
      {
        evidenceId: 'E0',
        kind: 'node_snippet',
        role: 'target',
        nodeId: TARGET_ID,
        nodeType: 'function',
        qualifiedName: 'src/core.ts::fn:targetFn',
        filePath: 'src/core.ts',
        startLine: overrides?.targetStartLine ?? 10,
        endLine: overrides?.targetEndLine ?? 12,
      },
      {
        evidenceId: 'C1',
        kind: 'call_site',
        edgeId: EDGE_ID,
        sourceNodeId: CALLER_ID,
        targetNodeId: TARGET_ID,
        filePath: 'src/caller.ts',
        callSiteLine: 6,
        startLine: 5,
        endLine: 7,
      },
    ],
    evidenceCoverage: {
      availableImpactedNodes: 1,
      targetCandidateConsidered: 1,
      selectedImpactedNodeCandidates: 1,
      omittedImpactedNodesBySelectionCap: 0,
      selectedCallSiteCandidates: 1,
      additionalCallSitesBeyondCap: false,
      includedTargetEvidence: 1,
      includedImpactedNodeEvidence: 0,
      includedCallSiteEvidence: 1,
      excludedUnavailableSnippet: 1 - excludedSafetyFilter,
      excludedDuplicate: 0,
      excludedMissingOrAmbiguousProvenance: 0,
      excludedSafetyFilter,
      excludedByteBudget: 0,
      serializedModelEvidenceUtf8Bytes: Buffer.byteLength(
        JSON.stringify(
          mkModelEvidence({
            startLine: overrides?.targetStartLine ?? 10,
            endLine: overrides?.targetEndLine ?? 12,
          }),
        ),
        'utf8',
      ),
      maxModelEvidenceUtf8Bytes: RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES,
    },
  };
}

function mkModelEvidence(overrides?: {
  readonly snippet?: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly truncated?: boolean;
}): RiskReportModelEvidencePayload {
  return {
    items: [
      {
        evidenceId: 'E0',
        kind: 'node_snippet',
        role: 'target',
        nodeId: TARGET_ID,
        nodeType: 'function',
        qualifiedName: 'src/core.ts::fn:targetFn',
        filePath: 'src/core.ts',
        startLine: overrides?.startLine ?? 10,
        endLine: overrides?.endLine ?? 12,
        snippet: overrides?.snippet ?? 'export function targetFn() {\n  return 42;\n}',
        truncated: overrides?.truncated ?? false,
      },
      {
        evidenceId: 'C1',
        kind: 'call_site',
        edgeId: EDGE_ID,
        sourceNodeId: CALLER_ID,
        targetNodeId: TARGET_ID,
        sourceQualifiedName: 'src/caller.ts::fn:caller1',
        targetQualifiedName: 'src/core.ts::fn:targetFn',
        filePath: 'src/caller.ts',
        callSiteLine: 6,
        startLine: 5,
        endLine: 7,
        snippet: 'export function caller1() {\n  return targetFn();\n}',
        truncated: true,
      },
    ],
  };
}

function mkGeneratedResponse(
  summaryText = 'Changing targetFn impacts caller1.',
): RiskReportResponse {
  return {
    deterministic: mkDeterministicFacts(),
    analysis: {
      status: 'generated',
      model: MODEL_ID,
      riskLevel: 'medium',
      summary: { text: summaryText, evidenceIds: ['E0', 'C1'] },
      riskExplanation: {
        text: 'Direct caller invokes targetFn at line 6.',
        evidenceIds: ['C1'],
      },
      affectedComponents: [
        {
          qualifiedName: 'src/caller.ts::fn:caller1',
          impactSummary: 'Directly calls targetFn.',
          evidenceIds: ['C1'],
        },
      ],
      migrationChecklist: [
        {
          step: 'Verify caller1 compatibility.',
          rationale: 'Direct CALLS site at line 6.',
          evidenceIds: ['C1'],
        },
      ],
      limitations: [
        'Static IMPORTS and CALLS reachability does not guarantee runtime execution paths or failures.',
      ],
    },
    citations: [
      {
        evidenceId: 'E0',
        kind: 'node_snippet',
        nodeId: TARGET_ID,
        filePath: 'src/core.ts',
        startLine: 10,
        endLine: 12,
      },
      {
        evidenceId: 'C1',
        kind: 'call_site',
        edgeId: EDGE_ID,
        filePath: 'src/caller.ts',
        callSiteLine: 6,
        startLine: 5,
        endLine: 7,
      },
    ],
  };
}

/**
 * In-memory simulator mirroring the exact `RISK_REPORT_CACHE_GET_LUA` and `SET ... EX` contract
 * for unit tests only. Does NOT replace real Redis 7 integration verification (deferred to 7.4C).
 */
function createSimulatedCacheRedis(initialMs = 1_000_000) {
  let nowMs = initialMs;
  let status = 'ready';
  const entries = new Map<
    string,
    { type: 'string' | 'hash'; value: string; expiresAtMs: number | null }
  >();
  const evalCalls: {
    readonly script: string;
    readonly numKeys: number;
    readonly args: readonly (string | number)[];
  }[] = [];
  const setCalls: {
    readonly key: string;
    readonly value: string;
    readonly mode: string;
    readonly seconds: number;
  }[] = [];

  const client: RiskReportCacheRedisClient = {
    get status() {
      return status;
    },
    eval(script, numberOfKeys, ...args) {
      evalCalls.push({ script, numKeys: numberOfKeys, args });
      const key = String(args[0] ?? '');
      const maxBytes = Number(args[1] ?? 0);
      const maxTtlMs = Number(args[2] ?? 0);

      const entry = entries.get(key);
      if (entry === undefined) {
        return Promise.resolve([0]);
      }
      if (entry.type !== 'string') {
        return Promise.resolve([-2]);
      }
      const pttl = entry.expiresAtMs === null ? -1 : entry.expiresAtMs - nowMs;
      if (pttl <= 0 || pttl > maxTtlMs) {
        return Promise.resolve([-3]);
      }
      const byteLen = Buffer.byteLength(entry.value, 'utf8');
      if (byteLen <= 0 || byteLen > maxBytes) {
        return Promise.resolve([-4]);
      }
      return Promise.resolve([1, entry.value, pttl]);
    },
    set(key, value, expiryMode, seconds) {
      setCalls.push({ key, value, mode: expiryMode, seconds });
      entries.set(key, {
        type: 'string',
        value,
        expiresAtMs: nowMs + seconds * 1_000,
      });
      return Promise.resolve('OK');
    },
  };

  return {
    client,
    entries,
    evalCalls,
    setCalls,
    advanceMs: (deltaMs: number) => {
      nowMs += deltaMs;
    },
    setStatus: (nextStatus: string) => {
      status = nextStatus;
    },
  };
}

describe('apps/api/src/ai/risk-report-cache', () => {
  it('validates configuration bounds and computes deterministic, invalidation-sensitive SHA-256 fingerprints', () => {
    const sim = createSimulatedCacheRedis();
    const store = createRedisRiskReportCacheStore({ client: sim.client });
    expect(store.keyPrefix).toBe(DEFAULT_RISK_REPORT_CACHE_KEY_PREFIX);
    expect(store.ttlSeconds).toBe(DEFAULT_RISK_REPORT_CACHE_TTL_SECONDS);
    expect(store.maxValueUtf8Bytes).toBe(MAX_RISK_REPORT_CACHE_VALUE_UTF8_BYTES);
    expect(store.maxOutstandingCommands).toBe(DEFAULT_RISK_REPORT_CACHE_MAX_OUTSTANDING);

    for (const badConfig of [
      { ttlSeconds: 0 },
      { ttlSeconds: MAX_RISK_REPORT_CACHE_TTL_SECONDS + 1 },
      { maxValueUtf8Bytes: 0 },
      { maxValueUtf8Bytes: MAX_RISK_REPORT_CACHE_VALUE_UTF8_BYTES + 1 },
      { defaultTimeoutMs: 0 },
      { defaultTimeoutMs: MAX_RISK_REPORT_CACHE_TIMEOUT_MS + 1 },
      { maxOutstandingCommands: 0 },
      { maxOutstandingCommands: MAX_RISK_REPORT_CACHE_OUTSTANDING + 1 },
      { keyPrefix: 'bad key' },
      { deploymentNamespace: 'bad/ns' },
      { policyVersion: 'bad policy' },
    ]) {
      expect(() => createRedisRiskReportCacheStore({ client: sim.client, ...badConfig })).toThrow(
        RiskReportCacheConfigError,
      );
    }

    const baseDet = mkDeterministicFacts();
    const baseEv = mkModelEvidence();
    const fp1 = computeRiskReportCacheFingerprint({
      model: MODEL_ID,
      deterministic: baseDet,
      modelEvidence: baseEv,
    });
    const fp2 = computeRiskReportCacheFingerprint({
      model: MODEL_ID,
      deterministic: mkDeterministicFacts(),
      modelEvidence: mkModelEvidence(),
    });
    expect(fp1).toMatch(/^[0-9a-f]{64}$/);
    expect(fp1).toBe(fp2);
    expect(store.buildKey(fp1)).toBe(`${DEFAULT_RISK_REPORT_CACHE_KEY_PREFIX}:default:${fp1}`);

    // Meaningful invalidation dimensions MUST change the fingerprint
    const variants: readonly { readonly label: string; readonly fp: string }[] = [
      {
        label: 'policyVersion change',
        fp: computeRiskReportCacheFingerprint({
          model: MODEL_ID,
          deterministic: baseDet,
          modelEvidence: baseEv,
          policyVersion: 'risk-report-v1',
        }),
      },
      {
        label: 'model change',
        fp: computeRiskReportCacheFingerprint({
          model: 'gemini-2.5-pro',
          deterministic: baseDet,
          modelEvidence: baseEv,
        }),
      },
      {
        label: 'graphPersistedAt change',
        fp: computeRiskReportCacheFingerprint({
          model: MODEL_ID,
          deterministic: mkDeterministicFacts({ graphPersistedAt: '2026-11-29T00:00:00.000Z' }),
          modelEvidence: baseEv,
        }),
      },
      {
        label: 'maxDepth change',
        fp: computeRiskReportCacheFingerprint({
          model: MODEL_ID,
          deterministic: mkDeterministicFacts({ maxDepth: 3 }),
          modelEvidence: baseEv,
        }),
      },
      {
        label: 'hubThreshold change',
        fp: computeRiskReportCacheFingerprint({
          model: MODEL_ID,
          deterministic: mkDeterministicFacts({ hubThreshold: 15 }),
          modelEvidence: baseEv,
        }),
      },
      {
        label: 'coverage change',
        fp: computeRiskReportCacheFingerprint({
          model: MODEL_ID,
          deterministic: mkDeterministicFacts({ excludedSafetyFilter: 1 }),
          modelEvidence: baseEv,
        }),
      },
      {
        label: 'redacted snippet change with unchanged catalog',
        fp: computeRiskReportCacheFingerprint({
          model: MODEL_ID,
          deterministic: baseDet,
          modelEvidence: mkModelEvidence({
            snippet: 'export function targetFn() {\n  return 99;\n}',
          }),
        }),
      },
      {
        label: 'truncation flag change',
        fp: computeRiskReportCacheFingerprint({
          model: MODEL_ID,
          deterministic: baseDet,
          modelEvidence: mkModelEvidence({ truncated: true }),
        }),
      },
    ];

    for (const variant of variants) {
      expect(variant.fp, variant.label).not.toBe(fp1);
    }
  });

  it('performs atomic expiring writes, bounded Lua reads without extending TTL, and rejects non-generated or mismatched entries', async () => {
    const sim = createSimulatedCacheRedis(1_000_000);
    const store = createRedisRiskReportCacheStore({
      client: sim.client,
      deploymentNamespace: 'prod',
      ttlSeconds: 900,
    });
    const det = mkDeterministicFacts();
    const ev = mkModelEvidence();
    const fp = computeRiskReportCacheFingerprint({
      model: MODEL_ID,
      deterministic: det,
      modelEvidence: ev,
    });
    const response = mkGeneratedResponse();

    // Miss before write
    expect(await store.get({ fingerprint: fp, expectedModel: MODEL_ID })).toEqual({
      status: 'miss',
      reason: 'not_found',
    });

    // Atomic SET with EX 900
    const writeRes = await store.set({ fingerprint: fp, response });
    expect(writeRes.stored).toBe(true);
    expect(sim.setCalls).toHaveLength(1);
    expect(sim.setCalls[0]?.key).toBe(`${DEFAULT_RISK_REPORT_CACHE_KEY_PREFIX}:prod:${fp}`);
    expect(sim.setCalls[0]?.mode).toBe('EX');
    expect(sim.setCalls[0]?.seconds).toBe(900);

    // Read after 120s returns hit and does NOT extend expiration
    sim.advanceMs(120_000);
    const hit1 = await store.get({ fingerprint: fp, expectedModel: MODEL_ID });
    expect(hit1).toEqual({
      status: 'hit',
      response,
      remainingTtlMs: 780_000,
    });
    expect(sim.evalCalls.at(-1)?.script).toBe(RISK_REPORT_CACHE_GET_LUA);
    expect(sim.evalCalls.at(-1)?.args).toEqual([
      `${DEFAULT_RISK_REPORT_CACHE_KEY_PREFIX}:prod:${fp}`,
      MAX_RISK_REPORT_CACHE_VALUE_UTF8_BYTES,
      900_000,
    ]);

    sim.advanceMs(10_000);
    const hit2 = await store.get({ fingerprint: fp, expectedModel: MODEL_ID });
    expect(hit2.status).toBe('hit');
    if (hit2.status === 'hit') {
      expect(hit2.remainingTtlMs).toBe(770_000);
    }

    // Wrong expectedModel -> mismatch miss
    expect(await store.get({ fingerprint: fp, expectedModel: 'gemini-2.5-pro' })).toEqual({
      status: 'miss',
      reason: 'mismatch',
    });

    // Degraded and insufficient_evidence responses are NEVER written to cache
    const degradedResponse: RiskReportResponse = {
      deterministic: det,
      analysis: {
        status: 'degraded',
        model: MODEL_ID,
        riskLevel: 'unknown',
        degradationReason: 'CITATION_VALIDATION_FAILED',
        explanation: 'Citation validation failed.',
        affectedComponents: [],
        migrationChecklist: [],
        limitations: ['Static reachability only.'],
      },
      citations: [],
    };
    expect(await store.set({ fingerprint: fp, response: degradedResponse })).toEqual({
      stored: false,
      reason: 'not_generated',
    });
    expect(sim.setCalls).toHaveLength(1);
  });

  it('enforces exact UTF-8 byte cap on both write and read and fails open on malformed, wrong-type, or invalid-TTL Redis entries', async () => {
    const sim = createSimulatedCacheRedis(1_000_000);
    const det = mkDeterministicFacts();
    const ev = mkModelEvidence();
    const fp = computeRiskReportCacheFingerprint({
      model: MODEL_ID,
      deterministic: det,
      modelEvidence: ev,
    });
    const response = mkGeneratedResponse();
    const envelopeJson = JSON.stringify({
      formatVersion: RISK_REPORT_CACHE_FORMAT_VERSION,
      policyVersion: RISK_REPORT_CACHE_POLICY_VERSION,
      fingerprint: fp,
      response,
    });
    const exactBytes = Buffer.byteLength(envelopeJson, 'utf8');

    // Exact cap passes; exact cap - 1 rejects write before Redis SET
    const exactStore = createRedisRiskReportCacheStore({
      client: sim.client,
      maxValueUtf8Bytes: exactBytes,
    });
    expect(await exactStore.set({ fingerprint: fp, response })).toEqual({
      stored: true,
      utf8Bytes: exactBytes,
    });

    const tightStore = createRedisRiskReportCacheStore({
      client: sim.client,
      maxValueUtf8Bytes: exactBytes - 1,
    });
    const setCountBefore = sim.setCalls.length;
    expect(await tightStore.set({ fingerprint: fp, response })).toEqual({
      stored: false,
      reason: 'oversized',
    });
    expect(sim.setCalls).toHaveLength(setCountBefore);

    // Oversized stored value rejected inside Lua STRLEN check before bulk GET
    expect(await tightStore.get({ fingerprint: fp, expectedModel: MODEL_ID })).toEqual({
      status: 'miss',
      reason: 'oversized',
    });

    // Missing TTL (-1), expired TTL (<= 0), excessive TTL (> 900s), wrong key type, corrupt JSON, policy mismatch
    const key = exactStore.buildKey(fp);
    sim.entries.set(key, { type: 'hash', value: envelopeJson, expiresAtMs: 1_500_000 });
    expect(await exactStore.get({ fingerprint: fp, expectedModel: MODEL_ID })).toEqual({
      status: 'miss',
      reason: 'invalid_entry',
    });

    sim.entries.set(key, { type: 'string', value: envelopeJson, expiresAtMs: null });
    expect(await exactStore.get({ fingerprint: fp, expectedModel: MODEL_ID })).toEqual({
      status: 'miss',
      reason: 'expired_or_invalid_ttl',
    });

    sim.entries.set(key, { type: 'string', value: envelopeJson, expiresAtMs: 1_000_000 });
    expect(await exactStore.get({ fingerprint: fp, expectedModel: MODEL_ID })).toEqual({
      status: 'miss',
      reason: 'expired_or_invalid_ttl',
    });

    sim.entries.set(key, { type: 'string', value: envelopeJson, expiresAtMs: 2_000_000 });
    expect(await exactStore.get({ fingerprint: fp, expectedModel: MODEL_ID })).toEqual({
      status: 'miss',
      reason: 'expired_or_invalid_ttl',
    });

    sim.entries.set(key, { type: 'string', value: '{not-valid-json', expiresAtMs: 1_500_000 });
    expect(await exactStore.get({ fingerprint: fp, expectedModel: MODEL_ID })).toEqual({
      status: 'miss',
      reason: 'invalid_entry',
    });

    const wrongPolicy = JSON.stringify({
      formatVersion: RISK_REPORT_CACHE_FORMAT_VERSION,
      policyVersion: 'old-policy-v0',
      fingerprint: fp,
      response,
    });
    sim.entries.set(key, { type: 'string', value: wrongPolicy, expiresAtMs: 1_500_000 });
    expect(await exactStore.get({ fingerprint: fp, expectedModel: MODEL_ID })).toEqual({
      status: 'miss',
      reason: 'mismatch',
    });
  });

  it('bounds unresolved Redis commands across cancellation/timeouts, fails open on disconnects, observes late rejections, and recovers once settled', async () => {
    const pending: Deferred[] = [];
    let evalSubmits = 0;
    let setSubmits = 0;
    let status = 'ready';

    const client: RiskReportCacheRedisClient = {
      get status() {
        return status;
      },
      eval() {
        evalSubmits += 1;
        const d = createDeferred();
        pending.push(d);
        return d.promise;
      },
      set() {
        setSubmits += 1;
        const d = createDeferred();
        pending.push(d);
        return d.promise;
      },
    };

    const store = createRedisRiskReportCacheStore({
      client,
      maxOutstandingCommands: 2,
      defaultTimeoutMs: 500,
    });
    const fp = 'a'.repeat(64);
    const response = mkGeneratedResponse();

    // 1. Disconnected client submits zero commands and fails open
    status = 'reconnecting';
    expect(await store.get({ fingerprint: fp, expectedModel: MODEL_ID })).toEqual({
      status: 'miss',
      reason: 'unavailable',
    });
    expect(await store.set({ fingerprint: fp, response })).toEqual({
      stored: false,
      reason: 'unavailable',
    });
    expect(evalSubmits).toBe(0);
    expect(setSubmits).toBe(0);
    status = 'ready';

    // 2. Pre-aborted signal propagates RiskReportCacheCancelledError with zero Redis commands
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      store.get({ fingerprint: fp, expectedModel: MODEL_ID, signal: preAborted.signal }),
    ).rejects.toBeInstanceOf(RiskReportCacheCancelledError);
    expect(evalSubmits).toBe(0);

    // 3. In-flight cancellation propagates cancellation and retains unresolved-command accounting
    const ctrl = new AbortController();
    const getPromise = store.get({
      fingerprint: fp,
      expectedModel: MODEL_ID,
      signal: ctrl.signal,
      timeoutMs: 500,
    });
    expect(evalSubmits).toBe(1);
    expect(store.getOutstandingCommands()).toBe(1);
    ctrl.abort();
    await expect(getPromise).rejects.toBeInstanceOf(RiskReportCacheCancelledError);
    expect(store.getOutstandingCommands()).toBe(1);

    // 4. Local cache timeout returns fail-open result and retains 2nd unresolved-command slot
    const setPromise = store.set({ fingerprint: fp, response, timeoutMs: 15 });
    expect(setSubmits).toBe(1);
    expect(store.getOutstandingCommands()).toBe(2);
    expect(await setPromise).toEqual({ stored: false, reason: 'timeout' });
    expect(store.getOutstandingCommands()).toBe(2);

    // 5. Capacity (2/2) full -> subsequent call fails open immediately without submitting (zero retries)
    expect(await store.get({ fingerprint: fp, expectedModel: MODEL_ID })).toEqual({
      status: 'miss',
      reason: 'unavailable',
    });
    expect(evalSubmits).toBe(1);

    // 6. Late resolution & late rejection settle cleanly without unhandled rejections and restore capacity
    pending[0]?.resolve([0]);
    pending[1]?.reject(new Error('late redis error with secret://cred'));
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getOutstandingCommands()).toBe(0);

    const recoveredPromise = store.get({ fingerprint: fp, expectedModel: MODEL_ID });
    expect(evalSubmits).toBe(2);
    pending[2]?.resolve([0]);
    expect(await recoveredPromise).toEqual({ status: 'miss', reason: 'not_found' });
    expect(store.getOutstandingCommands()).toBe(0);
  });

  it('enforces multibyte UTF-8 ceilings, strict Lua tuple shapes, commit/coordinate invalidation, insufficient-evidence rejection, absolute deadlines, late-hit rejection, and sync/async failures', async () => {
    const sim = createSimulatedCacheRedis(1_000_000);
    const det = mkDeterministicFacts();
    const ev = mkModelEvidence();
    const fp = computeRiskReportCacheFingerprint({
      model: MODEL_ID,
      deterministic: det,
      modelEvidence: ev,
    });

    // 1. Commit SHA change and consistent coordinate shift (both catalog & modelEvidence) change fingerprint
    expect(
      computeRiskReportCacheFingerprint({
        model: MODEL_ID,
        deterministic: mkDeterministicFacts({ commitSha: 'a'.repeat(40) }),
        modelEvidence: ev,
      }),
    ).not.toBe(fp);
    expect(
      computeRiskReportCacheFingerprint({
        model: MODEL_ID,
        deterministic: mkDeterministicFacts({ targetStartLine: 20, targetEndLine: 22 }),
        modelEvidence: mkModelEvidence({ startLine: 20, endLine: 22 }),
      }),
    ).not.toBe(fp);

    // 2. Multibyte Unicode UTF-8 byte boundary (CJK chars = 3 UTF-8 bytes each, distinct from string.length)
    const cjkResponse = mkGeneratedResponse('漢'.repeat(100));
    const cjkEnvelope = JSON.stringify({
      formatVersion: RISK_REPORT_CACHE_FORMAT_VERSION,
      policyVersion: RISK_REPORT_CACHE_POLICY_VERSION,
      fingerprint: fp,
      response: cjkResponse,
    });
    const cjkUtf8Bytes = Buffer.byteLength(cjkEnvelope, 'utf8');
    expect(cjkUtf8Bytes).toBeGreaterThan(cjkEnvelope.length);

    const cjkExactStore = createRedisRiskReportCacheStore({
      client: sim.client,
      maxValueUtf8Bytes: cjkUtf8Bytes,
    });
    expect(await cjkExactStore.set({ fingerprint: fp, response: cjkResponse })).toEqual({
      stored: true,
      utf8Bytes: cjkUtf8Bytes,
    });

    expect(riskReportDeterministicFactsSchema.safeParse(det).success).toBe(true);
    expect(riskReportModelEvidencePayloadSchema.safeParse(ev).success).toBe(true);
    expect(riskReportResponseSchema.safeParse(cjkResponse).success).toBe(true);

    // Multibyte UTF-8 read at exact cap succeeds; 1-byte-under cap fails both write and read
    expect(await cjkExactStore.get({ fingerprint: fp, expectedModel: MODEL_ID })).toEqual({
      status: 'hit',
      response: cjkResponse,
      remainingTtlMs: DEFAULT_RISK_REPORT_CACHE_TTL_SECONDS * 1_000,
    });

    const cjkOneUnderStore = createRedisRiskReportCacheStore({
      client: sim.client,
      maxValueUtf8Bytes: cjkUtf8Bytes - 1,
    });
    expect(await cjkOneUnderStore.set({ fingerprint: fp, response: cjkResponse })).toEqual({
      stored: false,
      reason: 'oversized',
    });
    expect(await cjkOneUnderStore.get({ fingerprint: fp, expectedModel: MODEL_ID })).toEqual({
      status: 'miss',
      reason: 'oversized',
    });

    // 3. Valid insufficient_evidence response is rejected for storage
    const insufficientResponse: RiskReportResponse = {
      deterministic: {
        ...det,
        blastRadius: {
          ...det.blastRadius,
          summary: {
            totalImpactedNodes: 0,
            directNodeCount: 0,
            transitiveNodeCount: 0,
            totalImpactedFiles: 0,
            directFileCount: 0,
            transitiveFileCount: 0,
            totalImpactedFolders: 0,
            directFolderCount: 0,
            transitiveFolderCount: 0,
            impactedNodeHubCount: 0,
            impactedFileRollupHubCount: 0,
            byHop: {
              '1': { nodes: 0, files: 0, folders: 0 },
              '2': { nodes: 0, files: 0, folders: 0 },
              '3': { nodes: 0, files: 0, folders: 0 },
            },
          },
        },
        evidenceCatalog: [],
        evidenceCoverage: {
          ...det.evidenceCoverage,
          availableImpactedNodes: 0,
          selectedImpactedNodeCandidates: 0,
          selectedCallSiteCandidates: 0,
          includedTargetEvidence: 0,
          includedCallSiteEvidence: 0,
          excludedUnavailableSnippet: 1,
          serializedModelEvidenceUtf8Bytes: 0,
        },
      },
      analysis: {
        status: 'insufficient_evidence',
        model: null,
        riskLevel: 'unknown',
        reasonCode: 'NO_IMPACTED_NODES',
        explanation: 'No static dependents observed.',
        affectedComponents: [],
        migrationChecklist: [],
        limitations: ['Static reachability only.'],
      },
      citations: [],
    };
    expect(await cjkExactStore.set({ fingerprint: fp, response: insufficientResponse })).toEqual({
      stored: false,
      reason: 'not_generated',
    });

    // 4. Wrong formatVersion and wrong embedded fingerprint in envelope -> miss
    const key = cjkExactStore.buildKey(fp);
    sim.entries.set(key, {
      type: 'string',
      value: JSON.stringify({
        formatVersion: 2,
        policyVersion: RISK_REPORT_CACHE_POLICY_VERSION,
        fingerprint: fp,
        response: cjkResponse,
      }),
      expiresAtMs: 1_500_000,
    });
    expect(await cjkExactStore.get({ fingerprint: fp, expectedModel: MODEL_ID })).toEqual({
      status: 'miss',
      reason: 'invalid_entry',
    });

    sim.entries.set(key, {
      type: 'string',
      value: JSON.stringify({
        formatVersion: RISK_REPORT_CACHE_FORMAT_VERSION,
        policyVersion: RISK_REPORT_CACHE_POLICY_VERSION,
        fingerprint: 'b'.repeat(64),
        response: cjkResponse,
      }),
      expiresAtMs: 1_500_000,
    });
    expect(await cjkExactStore.get({ fingerprint: fp, expectedModel: MODEL_ID })).toEqual({
      status: 'miss',
      reason: 'mismatch',
    });

    // 5. Malformed Lua responses (including extra elements on miss tuples) -> invalid_entry
    for (const badReply of [
      null,
      'OK',
      [],
      ['1', cjkEnvelope, 1000],
      [0, 'extra'],
      [-3, 123],
      [-4, 'extra'],
      [-1],
      [-2],
      [1, cjkEnvelope],
      [1, cjkEnvelope, 1000, 'extra'],
      [1, 123, 1000],
      [1, cjkEnvelope, 0],
      [1, cjkEnvelope, 900_001],
      [99],
    ]) {
      const badStore = createRedisRiskReportCacheStore({
        client: {
          status: 'ready',
          eval: () => Promise.resolve(badReply),
          set: () => Promise.resolve('OK'),
        },
      });
      expect(await badStore.get({ fingerprint: fp, expectedModel: MODEL_ID })).toEqual({
        status: 'miss',
        reason: 'invalid_entry',
      });
    }

    // 6. Sync submission throws & async Redis rejections fail open and restore outstandingCommands
    const syncFailStore = createRedisRiskReportCacheStore({
      client: {
        status: 'ready',
        eval() {
          throw new Error('sync eval boom secret://cred');
        },
        set() {
          throw new Error('sync set boom secret://cred');
        },
      },
    });
    expect(await syncFailStore.get({ fingerprint: fp, expectedModel: MODEL_ID })).toEqual({
      status: 'miss',
      reason: 'unavailable',
    });
    expect(await syncFailStore.set({ fingerprint: fp, response: cjkResponse })).toEqual({
      stored: false,
      reason: 'unavailable',
    });
    expect(syncFailStore.getOutstandingCommands()).toBe(0);

    const asyncFailStore = createRedisRiskReportCacheStore({
      client: {
        status: 'ready',
        eval: () => Promise.reject(new Error('READONLY secret://cred')),
        set: () => Promise.reject(new Error('READONLY secret://cred')),
      },
    });
    expect(await asyncFailStore.get({ fingerprint: fp, expectedModel: MODEL_ID })).toEqual({
      status: 'miss',
      reason: 'unavailable',
    });
    expect(await asyncFailStore.set({ fingerprint: fp, response: cjkResponse })).toEqual({
      stored: false,
      reason: 'unavailable',
    });
    expect(asyncFailStore.getOutstandingCommands()).toBe(0);

    // 7. Absolute deadline elapsed before returning hit & late Redis hit cannot authorize a cache hit
    let clock = 5_000;
    const lateHitDeferred = createDeferred();
    const timedStore = createRedisRiskReportCacheStore({
      client: {
        status: 'ready',
        eval: () => lateHitDeferred.promise,
        set: () => Promise.resolve('OK'),
      },
      nowMs: () => clock,
    });
    const pendingGet = timedStore.get({
      fingerprint: fp,
      expectedModel: MODEL_ID,
      timeoutMs: 20,
    });
    expect(await pendingGet).toEqual({ status: 'miss', reason: 'timeout' });
    // Late valid Redis hit arrives after caller timeout -> settles accounting without authorizing a hit
    lateHitDeferred.resolve([1, cjkEnvelope, 500_000]);
    await Promise.resolve();
    await Promise.resolve();
    expect(timedStore.getOutstandingCommands()).toBe(0);

    // Monotonic clock expires during Redis eval/set submission and waiting -> miss/stored:false (timeout)
    clock = 10_000;
    const submitExpiredStore = createRedisRiskReportCacheStore({
      client: {
        status: 'ready',
        eval: () => {
          clock += 600;
          return Promise.resolve([1, cjkEnvelope, 500_000]);
        },
        set: () => {
          clock += 600;
          return Promise.resolve('OK');
        },
      },
      nowMs: () => clock,
    });
    expect(
      await submitExpiredStore.get({ fingerprint: fp, expectedModel: MODEL_ID, timeoutMs: 500 }),
    ).toEqual({ status: 'miss', reason: 'timeout' });
    clock = 20_000;
    expect(
      await submitExpiredStore.set({ fingerprint: fp, response: cjkResponse, timeoutMs: 500 }),
    ).toEqual({ stored: false, reason: 'timeout' });
  });

  it('rejects expiry before submission and after Redis settlement, and rejects post-read cancellation', async () => {
    const fp = computeRiskReportCacheFingerprint({
      model: MODEL_ID,
      deterministic: mkDeterministicFacts(),
      modelEvidence: mkModelEvidence(),
    });
    const response = mkGeneratedResponse();
    const envelope = JSON.stringify({
      formatVersion: RISK_REPORT_CACHE_FORMAT_VERSION,
      policyVersion: RISK_REPORT_CACHE_POLICY_VERSION,
      fingerprint: fp,
      response,
    });
    let clock = 1_000;
    let submitted = 0;
    const preSubmitStore = createRedisRiskReportCacheStore({
      client: {
        get status() {
          clock += 600;
          return 'ready';
        },
        eval() {
          submitted += 1;
          return Promise.resolve([0]);
        },
        set() {
          submitted += 1;
          return Promise.resolve('OK');
        },
      },
      nowMs: () => clock,
    });
    expect(await preSubmitStore.get({ fingerprint: fp, expectedModel: MODEL_ID })).toEqual({
      status: 'miss',
      reason: 'timeout',
    });
    expect(await preSubmitStore.set({ fingerprint: fp, response })).toEqual({
      stored: false,
      reason: 'timeout',
    });
    expect(submitted).toBe(0);
    expect(preSubmitStore.getOutstandingCommands()).toBe(0);

    // The fake reply's value is accessed only when the settled Redis result is decoded.
    // Advance elapsed time during that post-read processing, not inside eval().
    const lateReply: unknown[] = [1, envelope, 500_000];
    Object.defineProperty(lateReply, '1', {
      get() {
        clock += 600;
        return envelope;
      },
    });
    const postReadStore = createRedisRiskReportCacheStore({
      client: {
        status: 'ready',
        eval: () => Promise.resolve(lateReply),
        set: () => Promise.resolve('OK'),
      },
      nowMs: () => clock,
    });
    expect(await postReadStore.get({ fingerprint: fp, expectedModel: MODEL_ID })).toEqual({
      status: 'miss',
      reason: 'timeout',
    });
    expect(postReadStore.getOutstandingCommands()).toBe(0);

    const ctrl = new AbortController();
    const cancelledReply: unknown[] = [1, envelope, 500_000];
    Object.defineProperty(cancelledReply, '1', {
      get() {
        ctrl.abort();
        return envelope;
      },
    });
    const postReadCancelStore = createRedisRiskReportCacheStore({
      client: {
        status: 'ready',
        eval: () => Promise.resolve(cancelledReply),
        set: () => Promise.resolve('OK'),
      },
      nowMs: () => clock,
    });
    await expect(
      postReadCancelStore.get({ fingerprint: fp, expectedModel: MODEL_ID, signal: ctrl.signal }),
    ).rejects.toBeInstanceOf(RiskReportCacheCancelledError);
    expect(postReadCancelStore.getOutstandingCommands()).toBe(0);
  });

  it('invalidates prior risk-report-v1 cache entries under default risk-report-v2 policy without deleting old keys or altering TTL/format/prefix', async () => {
    expect(RISK_REPORT_CACHE_POLICY_VERSION).toBe('risk-report-v2');
    expect(RISK_REPORT_CACHE_FORMAT_VERSION).toBe(1);
    expect(DEFAULT_RISK_REPORT_CACHE_KEY_PREFIX).toBe('archon:cache:ai-risk-report:v1');
    expect(DEFAULT_RISK_REPORT_CACHE_TTL_SECONDS).toBe(900);

    const sim = createSimulatedCacheRedis(2_000_000);
    const v1Store = createRedisRiskReportCacheStore({
      client: sim.client,
      policyVersion: 'risk-report-v1',
    });
    const v2Store = createRedisRiskReportCacheStore({
      client: sim.client,
    });

    expect(v2Store.policyVersion).toBe('risk-report-v2');
    expect(v2Store.ttlSeconds).toBe(900);
    expect(v2Store.keyPrefix).toBe(DEFAULT_RISK_REPORT_CACHE_KEY_PREFIX);

    const det = mkDeterministicFacts();
    const ev = mkModelEvidence();
    const response = mkGeneratedResponse();

    const v1Fp = computeRiskReportCacheFingerprint({
      model: MODEL_ID,
      deterministic: det,
      modelEvidence: ev,
      policyVersion: 'risk-report-v1',
    });
    const v2Fp = computeRiskReportCacheFingerprint({
      model: MODEL_ID,
      deterministic: det,
      modelEvidence: ev,
    });
    expect(v2Fp).not.toBe(v1Fp);

    // 1. A previously written v1 entry does not satisfy a v2 lookup and is not destructively deleted
    expect((await v1Store.set({ fingerprint: v1Fp, response })).stored).toBe(true);
    const v1Key = v1Store.buildKey(v1Fp);
    const oldEntry = sim.entries.get(v1Key);
    expect(oldEntry).toBeDefined();
    expect(await v2Store.get({ fingerprint: v2Fp, expectedModel: MODEL_ID })).toEqual({
      status: 'miss',
      reason: 'not_found',
    });
    expect(sim.entries.get(v1Key)).toEqual(oldEntry);

    // 2. A v1 envelope deliberately placed under the v2 key is rejected as mismatch without deletion
    const v2Key = v2Store.buildKey(v2Fp);
    sim.entries.set(v2Key, {
      type: 'string',
      value: JSON.stringify({
        formatVersion: RISK_REPORT_CACHE_FORMAT_VERSION,
        policyVersion: 'risk-report-v1',
        fingerprint: v2Fp,
        response,
      }),
      expiresAtMs: 2_900_000,
    });
    expect(await v2Store.get({ fingerprint: v2Fp, expectedModel: MODEL_ID })).toEqual({
      status: 'miss',
      reason: 'mismatch',
    });
    expect(sim.entries.has(v2Key)).toBe(true);

    // 3. A valid v2 write and read succeed without extending absolute expiration
    const writeRes = await v2Store.set({ fingerprint: v2Fp, response });
    expect(writeRes.stored).toBe(true);
    const storedEntry = sim.entries.get(v2Key);
    expect(storedEntry?.expiresAtMs).toBe(2_900_000);
    expect(sim.setCalls).toHaveLength(2);
    expect(sim.setCalls[1]).toMatchObject({ key: v2Key, mode: 'EX', seconds: 900 });
    expect(JSON.parse(storedEntry?.value ?? 'null') as unknown).toEqual({
      formatVersion: 1,
      policyVersion: 'risk-report-v2',
      fingerprint: v2Fp,
      response,
    });

    sim.advanceMs(60_000);
    const hitRes = await v2Store.get({ fingerprint: v2Fp, expectedModel: MODEL_ID });
    expect(hitRes).toEqual({
      status: 'hit',
      response,
      remainingTtlMs: 840_000,
    });
    expect(sim.entries.get(v2Key)?.expiresAtMs).toBe(2_900_000);
    expect(sim.setCalls).toHaveLength(2);
    expect(sim.entries.get(v1Key)).toEqual(oldEntry);
    expect(v2Store.getOutstandingCommands()).toBe(0);
  });
});
