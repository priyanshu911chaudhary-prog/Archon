import { randomBytes } from 'node:crypto';
import {
  RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES,
  loadEnv,
  riskReportResponseSchema,
  type RiskReportDeterministicFacts,
  type RiskReportModelEvidencePayload,
  type RiskReportResponse,
} from '@archon/shared';
import {
  closeRedisClient,
  createFastFailRedisClient,
  sanitizeRedisTarget,
  waitForRedisReady,
} from '@archon/worker';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  MAX_RISK_REPORT_CACHE_VALUE_UTF8_BYTES,
  RISK_REPORT_CACHE_FORMAT_VERSION,
  RISK_REPORT_CACHE_GET_LUA,
  RISK_REPORT_CACHE_POLICY_VERSION,
  computeRiskReportCacheFingerprint,
  createRedisRiskReportCacheStore,
} from './risk-report-cache.js';

const REDIS_TEST_DB = 15;
const REPO_ID = '11111111-1111-4111-8111-111111111111';
const TARGET_ID = '22222222-2222-4222-8222-222222222222';
const CALLER_ID = '33333333-3333-4333-8333-333333333333';
const EDGE_ID = '44444444-4444-4444-8444-444444444444';
const COMMIT_SHA = '9fed2eb2f3af672da9f7bf694b996df3831fc207';
const MODEL_ID = 'gemini-2.5-flash';

const storedEnvelopeSchema = z
  .object({
    formatVersion: z.literal(RISK_REPORT_CACHE_FORMAT_VERSION),
    policyVersion: z.string(),
    fingerprint: z.string(),
    response: riskReportResponseSchema,
  })
  .strict();

function replaceRedisDb(redisUrl: string, dbIndex: number): string {
  const parsed = new URL(redisUrl);
  parsed.pathname = `/${String(dbIndex)}`;
  return parsed.toString();
}

function readRedisInt(raw: unknown, label: string): number {
  if (typeof raw === 'number' && Number.isSafeInteger(raw)) {
    return raw;
  }
  if (typeof raw === 'string' && /^-?\d+$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isSafeInteger(parsed)) {
      return parsed;
    }
  }
  throw new Error(`Expected integer from Redis ${label}, received ${typeof raw}.`);
}

async function readRedisExpireTime(client: Redis, key: string): Promise<number> {
  const raw: unknown = await client.call('EXPIRETIME', key);
  return readRedisInt(raw, 'EXPIRETIME');
}

function isRedisClientClosed(client: Redis): boolean {
  return client.status === 'end';
}

async function confirmRedisClientClosed(client: Redis, timeoutMs = 3_000): Promise<void> {
  if (isRedisClientClosed(client)) {
    return;
  }
  if (client.status === 'ready') {
    await closeRedisClient(client, Math.min(timeoutMs, 1_500));
  }
  if (isRedisClientClosed(client)) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const onEnd = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      client.off('end', onEnd);
      if (isRedisClientClosed(client)) {
        resolve();
      } else {
        reject(
          new Error(
            `Redis client did not reach terminal 'end' status within ${String(timeoutMs)} ms (status: ${client.status}).`,
          ),
        );
      }
    }, timeoutMs);
    timer.unref();

    client.once('end', onEnd);
    client.disconnect(false);
    if (isRedisClientClosed(client)) {
      clearTimeout(timer);
      client.off('end', onEnd);
      resolve();
    }
  });
}

function mkModelEvidence(): RiskReportModelEvidencePayload {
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
        startLine: 10,
        endLine: 12,
        snippet: 'export function targetFn() {\n  return 42;\n}',
        truncated: false,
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

function mkDeterministicFacts(): RiskReportDeterministicFacts {
  return {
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
      params: { maxDepth: 2, hubThreshold: 30 },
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
        startLine: 10,
        endLine: 12,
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
      excludedUnavailableSnippet: 1,
      excludedDuplicate: 0,
      excludedMissingOrAmbiguousProvenance: 0,
      excludedSafetyFilter: 0,
      excludedByteBudget: 0,
      serializedModelEvidenceUtf8Bytes: Buffer.byteLength(
        JSON.stringify(mkModelEvidence()),
        'utf8',
      ),
      maxModelEvidenceUtf8Bytes: RISK_REPORT_MAX_MODEL_EVIDENCE_UTF8_BYTES,
    },
  };
}

function mkGeneratedResponse(
  summaryText = 'Changing targetFn impacts caller1 at line 6.',
): RiskReportResponse {
  const response: RiskReportResponse = {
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
  expect(riskReportResponseSchema.safeParse(response).success).toBe(true);
  return response;
}

describe('Redis risk-report generated cache (real Redis 7 integration)', () => {
  const runSuffix = randomBytes(6).toString('hex');
  const keyPrefix = `archon_test_cache_${runSuffix}`;
  const trackedKeys = new Set<string>();
  const trackedClients: Redis[] = [];

  let testRedisUrl = '';
  let adminClient: Redis | undefined;

  function requireAdminClient(): Redis {
    if (adminClient === undefined) {
      throw new Error('Expected initialized adminClient.');
    }

    return adminClient;
  }

  const createTrackedRiskReportClient = (options?: {
    readonly lazyConnect?: boolean;
    readonly reconnect?: boolean;
  }): Redis => {
    const client = createFastFailRedisClient({
      redisUrl: testRedisUrl,
      commandPolicy: 'risk-report',
      reconnect: options?.reconnect ?? true,
      lazyConnect: options?.lazyConnect ?? false,
    });
    trackedClients.push(client);
    return client;
  };

  beforeAll(async () => {
    const env = loadEnv();
    const target = sanitizeRedisTarget(env.REDIS_URL);
    testRedisUrl = replaceRedisDb(env.REDIS_URL, REDIS_TEST_DB);

    adminClient = createTrackedRiskReportClient({ reconnect: false });
    try {
      await waitForRedisReady(adminClient, 5_000);
      const pong: string = await adminClient.ping();
      if (pong !== 'PONG') {
        throw new Error(`Unexpected PING reply: ${pong}`);
      }
    } catch {
      throw new Error(
        `Redis is unreachable at ${target}. Check REDIS_URL in .env and run npm run docker:up.`,
      );
    }
  });

  afterAll(async () => {
    const cleanupErrors: unknown[] = [];

    if (trackedKeys.size > 0) {
      if (adminClient?.status !== 'ready') {
        cleanupErrors.push(
          new Error('Cannot clean up tracked Redis keys: admin client is unavailable.'),
        );
      } else {
        try {
          await adminClient.del(...trackedKeys);
        } catch (err) {
          cleanupErrors.push(err);
        }
      }
    }

    for (const client of trackedClients) {
      try {
        await confirmRedisClientClosed(client);
      } catch (err) {
        cleanupErrors.push(err);
      }
    }

    if (cleanupErrors.length > 0) {
      throw new AggregateError(cleanupErrors, 'Cache Redis integration test cleanup failed.');
    }
  });

  it('stores validated generated reports atomically with EX, reads via bounded Lua across independent clients without refreshing TTL, and refuses non-generated responses', async () => {
    const adminClient = requireAdminClient();

    const clientA = createTrackedRiskReportClient();
    const clientB = createTrackedRiskReportClient();
    await Promise.all([waitForRedisReady(clientA), waitForRedisReady(clientB)]);

    const namespace = `roundtrip_${randomBytes(4).toString('hex')}`;
    const storeA = createRedisRiskReportCacheStore({
      client: clientA,
      keyPrefix,
      deploymentNamespace: namespace,
      ttlSeconds: 900,
    });
    const storeB = createRedisRiskReportCacheStore({
      client: clientB,
      keyPrefix,
      deploymentNamespace: namespace,
      ttlSeconds: 900,
    });

    const det = mkDeterministicFacts();
    const ev = mkModelEvidence();
    const fp = computeRiskReportCacheFingerprint({
      model: MODEL_ID,
      deterministic: det,
      modelEvidence: ev,
    });
    const key = storeA.buildKey(fp);
    trackedKeys.add(key);

    // 1. Missing key -> miss (not_found)
    expect(await storeB.get({ fingerprint: fp, expectedModel: MODEL_ID })).toEqual({
      status: 'miss',
      reason: 'not_found',
    });

    // 2. Atomic SET ... EX 900 writes string key matching versioned envelope
    const generated = mkGeneratedResponse();
    const setRes = await storeA.set({ fingerprint: fp, response: generated });
    expect(setRes.stored).toBe(true);
    expect(await adminClient.type(key)).toBe('string');

    const rawStored = await adminClient.get(key);
    if (rawStored === null) {
      throw new Error('Expected stored cache value.');
    }
    const parsedEnvelope = storedEnvelopeSchema.parse(JSON.parse(rawStored));
    expect(parsedEnvelope).toEqual({
      formatVersion: RISK_REPORT_CACHE_FORMAT_VERSION,
      policyVersion: RISK_REPORT_CACHE_POLICY_VERSION,
      fingerprint: fp,
      response: generated,
    });

    const expireTimeBefore = await readRedisExpireTime(adminClient, key);
    expect(expireTimeBefore).toBeGreaterThan(0);

    // 3. Independent store reads hit without refreshing absolute expiration
    const hit1 = await storeB.get({ fingerprint: fp, expectedModel: MODEL_ID });
    expect(hit1.status).toBe('hit');
    if (hit1.status === 'hit') {
      expect(hit1.response).toEqual(generated);
      expect(hit1.remainingTtlMs).toBeGreaterThan(0);
      expect(hit1.remainingTtlMs).toBeLessThanOrEqual(900_000);
    }

    const hit2 = await storeA.get({ fingerprint: fp, expectedModel: MODEL_ID });
    expect(hit2.status).toBe('hit');
    expect(await readRedisExpireTime(adminClient, key)).toBe(expireTimeBefore);

    // 4. Degraded and insufficient_evidence responses do not create cache entries
    const degradedKey = storeA.buildKey('d'.repeat(64));
    const insufficientKey = storeA.buildKey('e'.repeat(64));
    trackedKeys.add(degradedKey);
    trackedKeys.add(insufficientKey);

    const degraded: RiskReportResponse = {
      deterministic: det,
      analysis: {
        status: 'degraded',
        model: MODEL_ID,
        riskLevel: 'unknown',
        degradationReason: 'OUTPUT_SCHEMA_INVALID',
        explanation: 'Output schema validation failed.',
        affectedComponents: [],
        migrationChecklist: [],
        limitations: ['Static reachability only.'],
      },
      citations: [],
    };
    const insufficient: RiskReportResponse = {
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
    expect(riskReportResponseSchema.safeParse(degraded).success).toBe(true);
    expect(riskReportResponseSchema.safeParse(insufficient).success).toBe(true);

    expect(await storeA.set({ fingerprint: 'd'.repeat(64), response: degraded })).toEqual({
      stored: false,
      reason: 'not_generated',
    });
    expect(await storeA.set({ fingerprint: 'e'.repeat(64), response: insufficient })).toEqual({
      stored: false,
      reason: 'not_generated',
    });
    expect(await adminClient.exists(degradedKey)).toBe(0);
    expect(await adminClient.exists(insufficientKey)).toBe(0);
  });

  it('enforces real multibyte UTF-8 byte caps on write and read and rejects >256 KiB values inside Redis Lua before GET', async () => {
    const adminClient = requireAdminClient();

    const client = createTrackedRiskReportClient();
    await waitForRedisReady(client);

    const namespace = `bytes_${randomBytes(4).toString('hex')}`;
    const cjkResponse = mkGeneratedResponse(`影響分析: ${'漢'.repeat(120)}`);
    const fp = '1'.repeat(64);
    const serializedEnvelope = JSON.stringify({
      formatVersion: RISK_REPORT_CACHE_FORMAT_VERSION,
      policyVersion: RISK_REPORT_CACHE_POLICY_VERSION,
      fingerprint: fp,
      response: cjkResponse,
    });
    const exactBytes = Buffer.byteLength(serializedEnvelope, 'utf8');
    expect(exactBytes).toBeGreaterThan(serializedEnvelope.length);

    const exactStore = createRedisRiskReportCacheStore({
      client,
      keyPrefix,
      deploymentNamespace: namespace,
      maxValueUtf8Bytes: exactBytes,
    });
    const oneUnderStore = createRedisRiskReportCacheStore({
      client,
      keyPrefix,
      deploymentNamespace: namespace,
      maxValueUtf8Bytes: exactBytes - 1,
    });

    const exactKey = exactStore.buildKey(fp);
    trackedKeys.add(exactKey);

    // Exact cap write & read succeed
    expect(await exactStore.set({ fingerprint: fp, response: cjkResponse })).toEqual({
      stored: true,
      utf8Bytes: exactBytes,
    });
    const exactHit = await exactStore.get({ fingerprint: fp, expectedModel: MODEL_ID });
    expect(exactHit.status).toBe('hit');
    if (exactHit.status === 'hit') {
      expect(exactHit.response).toEqual(cjkResponse);
    }

    // 1-byte-under store rejects write before SET and rejects preseeded exactBytes value via Lua STRLEN
    const overFp = '2'.repeat(64);
    const overKey = oneUnderStore.buildKey(overFp);
    trackedKeys.add(overKey);
    expect(await oneUnderStore.set({ fingerprint: overFp, response: cjkResponse })).toEqual({
      stored: false,
      reason: 'oversized',
    });
    expect(await adminClient.exists(overKey)).toBe(0);
    expect(await oneUnderStore.get({ fingerprint: fp, expectedModel: MODEL_ID })).toEqual({
      status: 'miss',
      reason: 'oversized',
    });

    // Preseeded value above absolute production 262,144-byte ceiling returns small [-4] tuple (never the bulk string)
    const prodStore = createRedisRiskReportCacheStore({
      client,
      keyPrefix,
      deploymentNamespace: namespace,
    });
    const hugeFp = '3'.repeat(64);
    const hugeKey = prodStore.buildKey(hugeFp);
    trackedKeys.add(hugeKey);
    await adminClient.set(
      hugeKey,
      'a'.repeat(MAX_RISK_REPORT_CACHE_VALUE_UTF8_BYTES + 1),
      'EX',
      300,
    );

    const rawLuaReply: unknown = await client.eval(
      RISK_REPORT_CACHE_GET_LUA,
      1,
      hugeKey,
      MAX_RISK_REPORT_CACHE_VALUE_UTF8_BYTES,
      900_000,
    );
    expect(rawLuaReply).toEqual([-4]);
    expect(await prodStore.get({ fingerprint: hugeFp, expectedModel: MODEL_ID })).toEqual({
      status: 'miss',
      reason: 'oversized',
    });
  });

  it('rejects missing or excessive expirations and observes real short-TTL expiration via bounded polling', async () => {
    const adminClient = requireAdminClient();

    const client = createTrackedRiskReportClient();
    await waitForRedisReady(client);

    const namespace = `ttl_${randomBytes(4).toString('hex')}`;
    const store = createRedisRiskReportCacheStore({
      client,
      keyPrefix,
      deploymentNamespace: namespace,
      ttlSeconds: 900,
    });
    const response = mkGeneratedResponse();

    // 1. Missing TTL (no EX) -> expired_or_invalid_ttl
    const noTtlFp = '4'.repeat(64);
    const noTtlKey = store.buildKey(noTtlFp);
    trackedKeys.add(noTtlKey);
    await adminClient.set(
      noTtlKey,
      JSON.stringify({
        formatVersion: RISK_REPORT_CACHE_FORMAT_VERSION,
        policyVersion: RISK_REPORT_CACHE_POLICY_VERSION,
        fingerprint: noTtlFp,
        response,
      }),
    );
    expect(await store.get({ fingerprint: noTtlFp, expectedModel: MODEL_ID })).toEqual({
      status: 'miss',
      reason: 'expired_or_invalid_ttl',
    });

    // 2. Excessive TTL (1200s > 900s) -> expired_or_invalid_ttl
    const highTtlFp = '5'.repeat(64);
    const highTtlKey = store.buildKey(highTtlFp);
    trackedKeys.add(highTtlKey);
    await adminClient.set(
      highTtlKey,
      JSON.stringify({
        formatVersion: RISK_REPORT_CACHE_FORMAT_VERSION,
        policyVersion: RISK_REPORT_CACHE_POLICY_VERSION,
        fingerprint: highTtlFp,
        response,
      }),
      'EX',
      1_200,
    );
    expect(await store.get({ fingerprint: highTtlFp, expectedModel: MODEL_ID })).toEqual({
      status: 'miss',
      reason: 'expired_or_invalid_ttl',
    });

    // 3. Real short-TTL expiration (ttlSeconds: 2) confirmed via bounded polling
    const shortStore = createRedisRiskReportCacheStore({
      client,
      keyPrefix,
      deploymentNamespace: `${namespace}_short`,
      ttlSeconds: 2,
    });
    const shortFp = '6'.repeat(64);
    const shortKey = shortStore.buildKey(shortFp);
    trackedKeys.add(shortKey);

    expect((await shortStore.set({ fingerprint: shortFp, response })).stored).toBe(true);
    const initialHit = await shortStore.get({ fingerprint: shortFp, expectedModel: MODEL_ID });
    expect(initialHit.status).toBe('hit');

    const pollDeadline = Date.now() + 5_000;
    let expired = false;
    while (Date.now() < pollDeadline) {
      const check = await shortStore.get({ fingerprint: shortFp, expectedModel: MODEL_ID });
      if (check.status === 'miss' && check.reason === 'not_found') {
        expired = true;
        break;
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 50);
        t.unref();
      });
    }
    expect(expired).toBe(true);
    expect(await adminClient.exists(shortKey)).toBe(0);
  });

  it('treats corrupt or mismatched preseeded Redis entries as misses without automatically deleting them', async () => {
    const adminClient = requireAdminClient();

    const client = createTrackedRiskReportClient();
    await waitForRedisReady(client);

    const namespace = `corrupt_${randomBytes(4).toString('hex')}`;
    const store = createRedisRiskReportCacheStore({
      client,
      keyPrefix,
      deploymentNamespace: namespace,
      ttlSeconds: 900,
    });
    const validResponse = mkGeneratedResponse();

    const cases: readonly {
      readonly label: string;
      readonly fp: string;
      readonly expectedReason: 'invalid_entry' | 'mismatch';
      readonly seed: (key: string) => Promise<void>;
      readonly verifyPreserved: (key: string) => Promise<void>;
    }[] = [
      {
        label: 'wrong key type (hash)',
        fp: 'a1'.repeat(32),
        expectedReason: 'invalid_entry',
        seed: async (key) => {
          await adminClient.hset(key, 'k', 'v');
          await adminClient.expire(key, 300);
        },
        verifyPreserved: async (key) => {
          expect(await adminClient.type(key)).toBe('hash');
          expect(await adminClient.hget(key, 'k')).toBe('v');
        },
      },
      {
        label: 'malformed JSON string',
        fp: 'a2'.repeat(32),
        expectedReason: 'invalid_entry',
        seed: async (key) => {
          await adminClient.set(key, '{not-json', 'EX', 300);
        },
        verifyPreserved: async (key) => {
          expect(await adminClient.get(key)).toBe('{not-json');
        },
      },
      {
        label: 'wrong format version',
        fp: 'a3'.repeat(32),
        expectedReason: 'invalid_entry',
        seed: async (key) => {
          await adminClient.set(
            key,
            JSON.stringify({
              formatVersion: 2,
              policyVersion: RISK_REPORT_CACHE_POLICY_VERSION,
              fingerprint: 'a3'.repeat(32),
              response: validResponse,
            }),
            'EX',
            300,
          );
        },
        verifyPreserved: async (key) => {
          expect(await adminClient.exists(key)).toBe(1);
        },
      },
      {
        label: 'wrong policy version',
        fp: 'a4'.repeat(32),
        expectedReason: 'mismatch',
        seed: async (key) => {
          await adminClient.set(
            key,
            JSON.stringify({
              formatVersion: RISK_REPORT_CACHE_FORMAT_VERSION,
              policyVersion: 'old-policy-v0',
              fingerprint: 'a4'.repeat(32),
              response: validResponse,
            }),
            'EX',
            300,
          );
        },
        verifyPreserved: async (key) => {
          expect(await adminClient.exists(key)).toBe(1);
        },
      },
      {
        label: 'wrong embedded fingerprint',
        fp: 'a5'.repeat(32),
        expectedReason: 'mismatch',
        seed: async (key) => {
          await adminClient.set(
            key,
            JSON.stringify({
              formatVersion: RISK_REPORT_CACHE_FORMAT_VERSION,
              policyVersion: RISK_REPORT_CACHE_POLICY_VERSION,
              fingerprint: 'ff'.repeat(32),
              response: validResponse,
            }),
            'EX',
            300,
          );
        },
        verifyPreserved: async (key) => {
          expect(await adminClient.exists(key)).toBe(1);
        },
      },
      {
        label: 'wrong model in cached generated response',
        fp: 'a6'.repeat(32),
        expectedReason: 'mismatch',
        seed: async (key) => {
          const otherModelResponse: RiskReportResponse = {
            ...validResponse,
            analysis:
              validResponse.analysis.status === 'generated'
                ? { ...validResponse.analysis, model: 'gemini-2.5-pro' }
                : validResponse.analysis,
          };
          await adminClient.set(
            key,
            JSON.stringify({
              formatVersion: RISK_REPORT_CACHE_FORMAT_VERSION,
              policyVersion: RISK_REPORT_CACHE_POLICY_VERSION,
              fingerprint: 'a6'.repeat(32),
              response: otherModelResponse,
            }),
            'EX',
            300,
          );
        },
        verifyPreserved: async (key) => {
          expect(await adminClient.exists(key)).toBe(1);
        },
      },
      {
        label: 'non-generated (degraded) response stored in envelope',
        fp: 'a7'.repeat(32),
        expectedReason: 'mismatch',
        seed: async (key) => {
          const degraded: RiskReportResponse = {
            deterministic: validResponse.deterministic,
            analysis: {
              status: 'degraded',
              model: MODEL_ID,
              riskLevel: 'unknown',
              degradationReason: 'CITATION_VALIDATION_FAILED',
              explanation: 'Degraded.',
              affectedComponents: [],
              migrationChecklist: [],
              limitations: ['Static reachability only.'],
            },
            citations: [],
          };
          await adminClient.set(
            key,
            JSON.stringify({
              formatVersion: RISK_REPORT_CACHE_FORMAT_VERSION,
              policyVersion: RISK_REPORT_CACHE_POLICY_VERSION,
              fingerprint: 'a7'.repeat(32),
              response: degraded,
            }),
            'EX',
            300,
          );
        },
        verifyPreserved: async (key) => {
          expect(await adminClient.exists(key)).toBe(1);
        },
      },
      {
        label: 'invalid public response schema (unexpected rawSnippet field)',
        fp: 'a8'.repeat(32),
        expectedReason: 'invalid_entry',
        seed: async (key) => {
          await adminClient.set(
            key,
            JSON.stringify({
              formatVersion: RISK_REPORT_CACHE_FORMAT_VERSION,
              policyVersion: RISK_REPORT_CACHE_POLICY_VERSION,
              fingerprint: 'a8'.repeat(32),
              response: { ...validResponse, rawSnippet: 'forbidden' },
            }),
            'EX',
            300,
          );
        },
        verifyPreserved: async (key) => {
          expect(await adminClient.exists(key)).toBe(1);
        },
      },
    ];

    for (const tc of cases) {
      const key = store.buildKey(tc.fp);
      trackedKeys.add(key);
      await tc.seed(key);

      expect(await store.get({ fingerprint: tc.fp, expectedModel: MODEL_ID }), tc.label).toEqual({
        status: 'miss',
        reason: tc.expectedReason,
      });
      // Corrupt entries must NOT be automatically deleted
      await tc.verifyPreserved(key);
    }
    expect(store.getOutstandingCommands()).toBe(0);
  });

  it('fails open on disconnected risk-report Redis client without throwing or creating keys', async () => {
    const adminClient = requireAdminClient();

    const disconnectedClient = createTrackedRiskReportClient({ reconnect: false });
    await waitForRedisReady(disconnectedClient);
    await confirmRedisClientClosed(disconnectedClient);
    expect(disconnectedClient.status).toBe('end');

    const store = createRedisRiskReportCacheStore({
      client: disconnectedClient,
      keyPrefix,
      deploymentNamespace: `disc_${randomBytes(4).toString('hex')}`,
    });
    const fp = 'f'.repeat(64);
    const key = store.buildKey(fp);
    trackedKeys.add(key);

    expect(await store.get({ fingerprint: fp, expectedModel: MODEL_ID })).toEqual({
      status: 'miss',
      reason: 'unavailable',
    });
    expect(await store.set({ fingerprint: fp, response: mkGeneratedResponse() })).toEqual({
      stored: false,
      reason: 'unavailable',
    });
    expect(store.getOutstandingCommands()).toBe(0);
    expect(await adminClient.exists(key)).toBe(0);
  });
});
