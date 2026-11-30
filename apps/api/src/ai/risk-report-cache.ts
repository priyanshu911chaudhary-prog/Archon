import { createHash } from 'node:crypto';
import {
  geminiModelIdentifierSchema,
  riskReportDeterministicFactsSchema,
  riskReportModelEvidencePayloadSchema,
  riskReportResponseSchema,
  type RiskReportDeterministicFacts,
  type RiskReportEvidenceCatalogEntry,
  type RiskReportModelEvidencePayload,
  type RiskReportModelVisibleEvidenceItem,
  type RiskReportResponse,
} from '@archon/shared';
import { z } from 'zod';

export const RISK_REPORT_CACHE_FORMAT_VERSION = 1 as const;
/**
 * Explicit cache/inference policy version included in every cache fingerprint and envelope.
 * Any future change to prompt wording, evidence selection, redaction, clipping, citation
 * validation, or limitation templates MUST bump this version to invalidate prior entries.
 */
export const RISK_REPORT_CACHE_POLICY_VERSION = 'risk-report-v2' as const;

export const DEFAULT_RISK_REPORT_CACHE_KEY_PREFIX = 'archon:cache:ai-risk-report:v1' as const;
export const DEFAULT_RISK_REPORT_CACHE_NAMESPACE = 'default' as const;
export const DEFAULT_RISK_REPORT_CACHE_TTL_SECONDS = 900 as const;
export const MAX_RISK_REPORT_CACHE_TTL_SECONDS = 900 as const;
export const MAX_RISK_REPORT_CACHE_VALUE_UTF8_BYTES = 256 * 1024;
export const DEFAULT_RISK_REPORT_CACHE_TIMEOUT_MS = 500 as const;
export const MAX_RISK_REPORT_CACHE_TIMEOUT_MS = 500 as const;
export const DEFAULT_RISK_REPORT_CACHE_MAX_OUTSTANDING = 8 as const;
export const MAX_RISK_REPORT_CACHE_OUTSTANDING = 64 as const;

const KEY_PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/;
const NAMESPACE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const POLICY_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export class RiskReportCacheConfigError extends Error {
  readonly code = 'AI_CACHE_CONFIG_INVALID' as const;

  constructor() {
    super('AI risk-report cache configuration or key input is invalid.');
    this.name = 'RiskReportCacheConfigError';
  }
}

export class RiskReportCacheCancelledError extends Error {
  readonly code = 'AI_CACHE_REQUEST_CANCELLED' as const;

  constructor() {
    super('AI risk-report cache operation was cancelled.');
    this.name = 'RiskReportCacheCancelledError';
  }
}

/**
 * Minimal structural Redis client interface directly satisfied by `ioredis` without casts or `any`.
 * Production wiring in Batch 7.4C must supply a dedicated lifecycle-owned client with offline
 * queuing disabled (`enableOfflineQueue: false`) and explicit command replay policy.
 */
export interface RiskReportCacheRedisClient {
  readonly status: string;
  eval(script: string, numberOfKeys: number, ...args: (string | number)[]): Promise<unknown>;
  set(key: string, value: string, expiryMode: 'EX', seconds: number): Promise<unknown>;
}

/**
 * Atomic single-key bounded Redis cache read script:
 * 1. Verifies `KEYS[1]` exists and has type `string`.
 * 2. Verifies `0 < PTTL <= ARGV[2]` at the atomic Redis read instant (never refreshes expiration
 *    on read; does not establish continuous freshness throughout subsequent service processing).
 * 3. Verifies `0 < STRLEN <= ARGV[1]` BEFORE executing `GET` to bound Redis-to-app wire payload.
 * 4. Never deletes malformed or oversized keys; returns `{ 1, val, pttl }` on hit or a 1-element
 *    status tuple (`{ 0 }`, `{ -1 }`, `{ -2 }`, `{ -3 }`, `{ -4 }`) on miss.
 */
export const RISK_REPORT_CACHE_GET_LUA = [
  'local maxBytes = tonumber(ARGV[1])',
  'local maxTtlMs = tonumber(ARGV[2])',
  'if not maxBytes or maxBytes < 1 or math.floor(maxBytes) ~= maxBytes then',
  '  return { -1 }',
  'end',
  'if not maxTtlMs or maxTtlMs < 1 or math.floor(maxTtlMs) ~= maxTtlMs then',
  '  return { -1 }',
  'end',
  "if redis.call('EXISTS', KEYS[1]) ~= 1 then",
  '  return { 0 }',
  'end',
  "local keyType = redis.call('TYPE', KEYS[1]).ok",
  "if keyType ~= 'string' then",
  '  return { -2 }',
  'end',
  "local pttl = redis.call('PTTL', KEYS[1])",
  'if not pttl or pttl <= 0 or pttl > maxTtlMs then',
  '  return { -3 }',
  'end',
  "local byteLen = redis.call('STRLEN', KEYS[1])",
  'if not byteLen or byteLen <= 0 or byteLen > maxBytes then',
  '  return { -4 }',
  'end',
  "local val = redis.call('GET', KEYS[1])",
  "if type(val) ~= 'string' then",
  '  return { 0 }',
  'end',
  'return { 1, val, pttl }',
].join('\n');

export interface RiskReportCacheFingerprintInput {
  readonly model: string;
  readonly deterministic: RiskReportDeterministicFacts;
  readonly modelEvidence: RiskReportModelEvidencePayload;
  readonly policyVersion?: string;
}

export interface CreateRedisRiskReportCacheStoreOptions {
  readonly client: RiskReportCacheRedisClient;
  readonly keyPrefix?: string;
  readonly deploymentNamespace?: string;
  readonly policyVersion?: string;
  readonly ttlSeconds?: number;
  readonly maxValueUtf8Bytes?: number;
  readonly defaultTimeoutMs?: number;
  readonly maxOutstandingCommands?: number;
  readonly nowMs?: () => number;
}

export interface RiskReportCacheGetInput {
  readonly fingerprint: string;
  readonly expectedModel: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export type RiskReportCacheMissReason =
  | 'not_found'
  | 'unavailable'
  | 'timeout'
  | 'invalid_entry'
  | 'oversized'
  | 'expired_or_invalid_ttl'
  | 'mismatch';

export type RiskReportCacheGetResult =
  | {
      readonly status: 'hit';
      readonly response: RiskReportResponse;
      /** Remaining TTL observed atomically at Redis read time (not guaranteed across later processing). */
      readonly remainingTtlMs: number;
    }
  | {
      readonly status: 'miss';
      readonly reason: RiskReportCacheMissReason;
    };

export interface RiskReportCacheSetInput {
  readonly fingerprint: string;
  readonly response: RiskReportResponse;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export type RiskReportCacheSetFailureReason =
  'not_generated' | 'oversized' | 'unavailable' | 'timeout' | 'invalid_input' | 'rejected';

export type RiskReportCacheSetResult =
  | { readonly stored: true; readonly utf8Bytes: number }
  | { readonly stored: false; readonly reason: RiskReportCacheSetFailureReason };

export interface RiskReportCacheStore {
  readonly keyPrefix: string;
  readonly deploymentNamespace: string;
  readonly policyVersion: string;
  readonly ttlSeconds: number;
  readonly maxValueUtf8Bytes: number;
  readonly defaultTimeoutMs: number;
  readonly maxOutstandingCommands: number;
  readonly getOutstandingCommands: () => number;
  readonly buildKey: (fingerprint: string) => string;
  readonly get: (input: RiskReportCacheGetInput) => Promise<RiskReportCacheGetResult>;
  readonly set: (input: RiskReportCacheSetInput) => Promise<RiskReportCacheSetResult>;
}

const cacheEnvelopeSchema = z
  .object({
    formatVersion: z.literal(RISK_REPORT_CACHE_FORMAT_VERSION),
    policyVersion: z.string().regex(POLICY_VERSION_RE),
    fingerprint: z.string().regex(SHA256_HEX_RE),
    response: riskReportResponseSchema,
  })
  .strict();

function validateSafeInt(raw: unknown, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < min || raw > max) {
    throw new RiskReportCacheConfigError();
  }
  return raw;
}

function validatePattern(raw: unknown, pattern: RegExp): string {
  if (typeof raw !== 'string' || !pattern.test(raw)) {
    throw new RiskReportCacheConfigError();
  }
  return raw;
}

function canonicalizeCatalogEntry(
  entry: RiskReportEvidenceCatalogEntry,
): RiskReportEvidenceCatalogEntry {
  if (entry.kind === 'node_snippet') {
    return {
      evidenceId: entry.evidenceId,
      kind: 'node_snippet',
      role: entry.role,
      nodeId: entry.nodeId,
      nodeType: entry.nodeType,
      qualifiedName: entry.qualifiedName,
      filePath: entry.filePath,
      startLine: entry.startLine,
      endLine: entry.endLine,
    };
  }
  return {
    evidenceId: entry.evidenceId,
    kind: 'call_site',
    edgeId: entry.edgeId,
    sourceNodeId: entry.sourceNodeId,
    targetNodeId: entry.targetNodeId,
    filePath: entry.filePath,
    callSiteLine: entry.callSiteLine,
    startLine: entry.startLine,
    endLine: entry.endLine,
  };
}

function canonicalizeModelEvidenceItem(
  item: RiskReportModelVisibleEvidenceItem,
): RiskReportModelVisibleEvidenceItem {
  if (item.kind === 'node_snippet') {
    return {
      evidenceId: item.evidenceId,
      kind: 'node_snippet',
      role: item.role,
      nodeId: item.nodeId,
      nodeType: item.nodeType,
      qualifiedName: item.qualifiedName,
      filePath: item.filePath,
      startLine: item.startLine,
      endLine: item.endLine,
      snippet: item.snippet,
      truncated: item.truncated,
    };
  }
  return {
    evidenceId: item.evidenceId,
    kind: 'call_site',
    edgeId: item.edgeId,
    sourceNodeId: item.sourceNodeId,
    targetNodeId: item.targetNodeId,
    sourceQualifiedName: item.sourceQualifiedName,
    targetQualifiedName: item.targetQualifiedName,
    filePath: item.filePath,
    callSiteLine: item.callSiteLine,
    startLine: item.startLine,
    endLine: item.endLine,
    snippet: item.snippet,
    truncated: item.truncated,
  };
}

/**
 * Computes a deterministic SHA-256 hex cache fingerprint over an explicit fixed-field-order
 * projection of the cache policy version, configured model, normalized request parameters,
 * complete deterministic facts, and complete finalized model evidence (including exact redacted
 * snippets, coordinates, and truncation flags). Excludes request wall-clock time and timeouts.
 */
export function computeRiskReportCacheFingerprint(input: RiskReportCacheFingerprintInput): string {
  const modelCheck = geminiModelIdentifierSchema.safeParse(input.model);
  const detCheck = riskReportDeterministicFactsSchema.safeParse(input.deterministic);
  const evCheck = riskReportModelEvidencePayloadSchema.safeParse(input.modelEvidence);
  const policyVersion = validatePattern(
    input.policyVersion ?? RISK_REPORT_CACHE_POLICY_VERSION,
    POLICY_VERSION_RE,
  );

  if (!modelCheck.success || !detCheck.success || !evCheck.success) {
    throw new RiskReportCacheConfigError();
  }

  const d = detCheck.data;
  const r = d.repository;
  const t = d.target;
  const b = d.blastRadius;
  const s = b.summary;
  const cov = d.evidenceCoverage;

  const canonicalPayload = {
    formatVersion: RISK_REPORT_CACHE_FORMAT_VERSION,
    policyVersion,
    model: modelCheck.data,
    request: {
      repoId: r.repoId,
      nodeId: t.id,
      maxDepth: b.params.maxDepth,
      hubThreshold: b.params.hubThreshold,
    },
    repository: {
      repoId: r.repoId,
      owner: r.owner,
      name: r.name,
      commitSha: r.commitSha,
      defaultBranch: r.defaultBranch,
      status: r.status,
      fileCount: r.fileCount,
      skippedFilesCount: r.skippedFilesCount,
      emptyJsTs: r.emptyJsTs,
      graphPersistedAt: r.graphPersistedAt,
    },
    target: {
      id: t.id,
      repoId: t.repoId,
      nodeType: t.nodeType,
      name: t.name,
      qualifiedName: t.qualifiedName,
      filePath: t.filePath,
      isExported: t.isExported,
      seedFileCount: t.seedFileCount,
      seedExportedCallableCount: t.seedExportedCallableCount,
      excludedSubtreeNodeCount: t.excludedSubtreeNodeCount,
    },
    blastRadius: {
      params: {
        maxDepth: b.params.maxDepth,
        hubThreshold: b.params.hubThreshold,
      },
      semantics: {
        propagationModel: b.semantics.propagationModel,
        fileWidePropagationNote: b.semantics.fileWidePropagationNote,
        containmentProjectionHops: b.semantics.containmentProjectionHops,
        hubPredicate: b.semantics.hubPredicate,
        fileRollupHubPredicate: b.semantics.fileRollupHubPredicate,
      },
      summary: {
        totalImpactedNodes: s.totalImpactedNodes,
        directNodeCount: s.directNodeCount,
        transitiveNodeCount: s.transitiveNodeCount,
        totalImpactedFiles: s.totalImpactedFiles,
        directFileCount: s.directFileCount,
        transitiveFileCount: s.transitiveFileCount,
        totalImpactedFolders: s.totalImpactedFolders,
        directFolderCount: s.directFolderCount,
        transitiveFolderCount: s.transitiveFolderCount,
        impactedNodeHubCount: s.impactedNodeHubCount,
        impactedFileRollupHubCount: s.impactedFileRollupHubCount,
        byHop: {
          '1': {
            nodes: s.byHop['1'].nodes,
            files: s.byHop['1'].files,
            folders: s.byHop['1'].folders,
          },
          '2': {
            nodes: s.byHop['2'].nodes,
            files: s.byHop['2'].files,
            folders: s.byHop['2'].folders,
          },
          '3': {
            nodes: s.byHop['3'].nodes,
            files: s.byHop['3'].files,
            folders: s.byHop['3'].folders,
          },
        },
      },
    },
    evidenceCatalog: d.evidenceCatalog.map(canonicalizeCatalogEntry),
    evidenceCoverage: {
      availableImpactedNodes: cov.availableImpactedNodes,
      targetCandidateConsidered: cov.targetCandidateConsidered,
      selectedImpactedNodeCandidates: cov.selectedImpactedNodeCandidates,
      omittedImpactedNodesBySelectionCap: cov.omittedImpactedNodesBySelectionCap,
      selectedCallSiteCandidates: cov.selectedCallSiteCandidates,
      additionalCallSitesBeyondCap: cov.additionalCallSitesBeyondCap,
      includedTargetEvidence: cov.includedTargetEvidence,
      includedImpactedNodeEvidence: cov.includedImpactedNodeEvidence,
      includedCallSiteEvidence: cov.includedCallSiteEvidence,
      excludedUnavailableSnippet: cov.excludedUnavailableSnippet,
      excludedDuplicate: cov.excludedDuplicate,
      excludedMissingOrAmbiguousProvenance: cov.excludedMissingOrAmbiguousProvenance,
      excludedSafetyFilter: cov.excludedSafetyFilter,
      excludedByteBudget: cov.excludedByteBudget,
      serializedModelEvidenceUtf8Bytes: cov.serializedModelEvidenceUtf8Bytes,
      maxModelEvidenceUtf8Bytes: cov.maxModelEvidenceUtf8Bytes,
    },
    modelEvidence: {
      items: evCheck.data.items.map(canonicalizeModelEvidenceItem),
    },
  };

  return createHash('sha256').update(JSON.stringify(canonicalPayload), 'utf8').digest('hex');
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

type CommandWaitOutcome =
  | { readonly kind: 'resolved'; readonly raw: unknown }
  | { readonly kind: 'rejected' }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'timeout' };

function parseLuaGetReply(
  raw: unknown,
  maxTtlMs: number,
):
  | { readonly status: 'hit'; readonly value: string; readonly pttlMs: number }
  | { readonly status: 'miss'; readonly reason: RiskReportCacheMissReason } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { status: 'miss', reason: 'invalid_entry' };
  }
  const code: unknown = raw[0];
  if (typeof code !== 'number' || !Number.isSafeInteger(code)) {
    return { status: 'miss', reason: 'invalid_entry' };
  }
  if (code === 0) {
    return raw.length === 1
      ? { status: 'miss', reason: 'not_found' }
      : { status: 'miss', reason: 'invalid_entry' };
  }
  if (code === -3) {
    return raw.length === 1
      ? { status: 'miss', reason: 'expired_or_invalid_ttl' }
      : { status: 'miss', reason: 'invalid_entry' };
  }
  if (code === -4) {
    return raw.length === 1
      ? { status: 'miss', reason: 'oversized' }
      : { status: 'miss', reason: 'invalid_entry' };
  }
  if (code === -1 || code === -2) {
    return { status: 'miss', reason: 'invalid_entry' };
  }
  if (code !== 1 || raw.length !== 3) {
    return { status: 'miss', reason: 'invalid_entry' };
  }
  const value: unknown = raw[1];
  const pttl: unknown = raw[2];
  if (
    typeof value !== 'string' ||
    typeof pttl !== 'number' ||
    !Number.isSafeInteger(pttl) ||
    pttl <= 0 ||
    pttl > maxTtlMs
  ) {
    return { status: 'miss', reason: 'invalid_entry' };
  }
  return { status: 'hit', value, pttlMs: pttl };
}

/**
 * Creates a fail-open, bounded-command, size-bounded Redis cache store for validated
 * generated risk reports. Does not connect, read environment variables, or close its client.
 */
export function createRedisRiskReportCacheStore(
  options: CreateRedisRiskReportCacheStoreOptions,
): RiskReportCacheStore {
  const keyPrefix = validatePattern(
    options.keyPrefix ?? DEFAULT_RISK_REPORT_CACHE_KEY_PREFIX,
    KEY_PREFIX_RE,
  );
  const deploymentNamespace = validatePattern(
    options.deploymentNamespace ?? DEFAULT_RISK_REPORT_CACHE_NAMESPACE,
    NAMESPACE_RE,
  );
  const policyVersion = validatePattern(
    options.policyVersion ?? RISK_REPORT_CACHE_POLICY_VERSION,
    POLICY_VERSION_RE,
  );
  const ttlSeconds = validateSafeInt(
    options.ttlSeconds ?? DEFAULT_RISK_REPORT_CACHE_TTL_SECONDS,
    1,
    MAX_RISK_REPORT_CACHE_TTL_SECONDS,
  );
  const maxValueUtf8Bytes = validateSafeInt(
    options.maxValueUtf8Bytes ?? MAX_RISK_REPORT_CACHE_VALUE_UTF8_BYTES,
    1,
    MAX_RISK_REPORT_CACHE_VALUE_UTF8_BYTES,
  );
  const defaultTimeoutMs = validateSafeInt(
    options.defaultTimeoutMs ?? DEFAULT_RISK_REPORT_CACHE_TIMEOUT_MS,
    1,
    MAX_RISK_REPORT_CACHE_TIMEOUT_MS,
  );
  const maxOutstandingCommands = validateSafeInt(
    options.maxOutstandingCommands ?? DEFAULT_RISK_REPORT_CACHE_MAX_OUTSTANDING,
    1,
    MAX_RISK_REPORT_CACHE_OUTSTANDING,
  );

  const maxTtlMs = ttlSeconds * 1_000;
  const client = options.client;
  const readClock = options.nowMs ?? (() => performance.now());
  const nowMs = (): number => {
    const value = readClock();
    if (!Number.isFinite(value)) {
      throw new RiskReportCacheConfigError();
    }
    return value;
  };
  let outstandingCommands = 0;

  const buildKey = (fingerprint: string): string => {
    const validFingerprint = validatePattern(fingerprint, SHA256_HEX_RE);
    return `${keyPrefix}:${deploymentNamespace}:${validFingerprint}`;
  };

  const resolveEffectiveTimeoutMs = (rawTimeoutMs: number | undefined): number => {
    if (rawTimeoutMs === undefined) {
      return defaultTimeoutMs;
    }
    if (typeof rawTimeoutMs !== 'number' || !Number.isFinite(rawTimeoutMs)) {
      throw new RiskReportCacheConfigError();
    }
    return Math.min(rawTimeoutMs, defaultTimeoutMs);
  };

  const runBoundedCommand = async (
    submit: () => Promise<unknown>,
    signal: AbortSignal | undefined,
    deadlineMs: number,
  ): Promise<CommandWaitOutcome> => {
    // Recheck cancellation and remaining absolute budget immediately before command submission
    if (isSignalAborted(signal)) {
      return { kind: 'cancelled' };
    }
    if (deadlineMs - nowMs() <= 0) {
      return { kind: 'timeout' };
    }
    if (client.status !== 'ready' || outstandingCommands >= maxOutstandingCommands) {
      return { kind: 'rejected' };
    }
    if (isSignalAborted(signal)) {
      return { kind: 'cancelled' };
    }
    if (nowMs() >= deadlineMs) {
      return { kind: 'timeout' };
    }

    outstandingCommands += 1;

    let rawPromise: Promise<unknown>;
    try {
      rawPromise = Promise.resolve(submit());
    } catch {
      outstandingCommands = Math.max(0, outstandingCommands - 1);
      return { kind: 'rejected' };
    }

    let releasedOutstanding = false;
    const releaseOnce = (): void => {
      if (!releasedOutstanding) {
        releasedOutstanding = true;
        outstandingCommands = Math.max(0, outstandingCommands - 1);
      }
    };

    // Track underlying Redis command settlement independently of caller timeout/cancellation
    // and observe any late rejection to prevent unhandled rejections.
    const trackedPromise = rawPromise.then(
      (raw) => {
        releaseOnce();
        return { ok: true as const, raw };
      },
      () => {
        releaseOnce();
        return { ok: false as const };
      },
    );

    return new Promise<CommandWaitOutcome>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (signal !== undefined) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const finish = (outcome: CommandWaitOutcome): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(outcome);
      };

      const onAbort = (): void => {
        finish({ kind: 'cancelled' });
      };

      const remainingBeforeWait = deadlineMs - nowMs();
      if (remainingBeforeWait <= 0) {
        finish({ kind: 'timeout' });
        return;
      }

      if (signal !== undefined) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(
        () => {
          finish({ kind: 'timeout' });
        },
        Math.max(1, Math.ceil(remainingBeforeWait)),
      );
      timer.unref();

      void trackedPromise.then((res) => {
        try {
          if (isSignalAborted(signal)) {
            finish({ kind: 'cancelled' });
            return;
          }
          if (nowMs() >= deadlineMs) {
            finish({ kind: 'timeout' });
            return;
          }
          if (res.ok) {
            finish({ kind: 'resolved', raw: res.raw });
          } else {
            finish({ kind: 'rejected' });
          }
        } catch {
          finish({ kind: 'rejected' });
        }
      });
    });
  };

  const get = async (input: RiskReportCacheGetInput): Promise<RiskReportCacheGetResult> => {
    const signal = input.signal;
    if (isSignalAborted(signal)) {
      throw new RiskReportCacheCancelledError();
    }
    const effectiveTimeoutMs = resolveEffectiveTimeoutMs(input.timeoutMs);
    if (effectiveTimeoutMs <= 0) {
      return { status: 'miss', reason: 'timeout' };
    }
    const deadlineMs = nowMs() + effectiveTimeoutMs;

    const modelCheck = geminiModelIdentifierSchema.safeParse(input.expectedModel);
    if (!SHA256_HEX_RE.test(input.fingerprint) || !modelCheck.success) {
      return { status: 'miss', reason: 'invalid_entry' };
    }

    const redisKey = buildKey(input.fingerprint);
    const outcome = await runBoundedCommand(
      () => client.eval(RISK_REPORT_CACHE_GET_LUA, 1, redisKey, maxValueUtf8Bytes, maxTtlMs),
      signal,
      deadlineMs,
    );

    if (outcome.kind === 'cancelled' || isSignalAborted(signal)) {
      throw new RiskReportCacheCancelledError();
    }
    if (outcome.kind === 'timeout' || nowMs() >= deadlineMs) {
      return { status: 'miss', reason: 'timeout' };
    }
    if (outcome.kind === 'rejected') {
      return { status: 'miss', reason: 'unavailable' };
    }

    const reply = parseLuaGetReply(outcome.raw, maxTtlMs);
    if (reply.status === 'miss') {
      return reply;
    }

    // Recheck UTF-8 byte ceiling before JSON.parse
    if (Buffer.byteLength(reply.value, 'utf8') > maxValueUtf8Bytes) {
      return { status: 'miss', reason: 'oversized' };
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(reply.value);
    } catch {
      return { status: 'miss', reason: 'invalid_entry' };
    }

    const envelopeCheck = cacheEnvelopeSchema.safeParse(parsedJson);
    if (!envelopeCheck.success) {
      return { status: 'miss', reason: 'invalid_entry' };
    }

    const envelope = envelopeCheck.data;
    if (
      envelope.policyVersion !== policyVersion ||
      envelope.fingerprint !== input.fingerprint ||
      envelope.response.analysis.status !== 'generated' ||
      envelope.response.analysis.model !== modelCheck.data
    ) {
      return { status: 'miss', reason: 'mismatch' };
    }

    // Recheck cancellation (taking precedence) and absolute monotonic deadline before returning hit
    if (isSignalAborted(signal)) {
      throw new RiskReportCacheCancelledError();
    }
    if (nowMs() >= deadlineMs) {
      return { status: 'miss', reason: 'timeout' };
    }

    return {
      status: 'hit',
      response: envelope.response,
      remainingTtlMs: reply.pttlMs,
    };
  };

  const set = async (input: RiskReportCacheSetInput): Promise<RiskReportCacheSetResult> => {
    const signal = input.signal;
    if (isSignalAborted(signal)) {
      throw new RiskReportCacheCancelledError();
    }
    const effectiveTimeoutMs = resolveEffectiveTimeoutMs(input.timeoutMs);
    if (effectiveTimeoutMs <= 0) {
      return { stored: false, reason: 'timeout' };
    }
    const deadlineMs = nowMs() + effectiveTimeoutMs;

    if (!SHA256_HEX_RE.test(input.fingerprint)) {
      return { stored: false, reason: 'invalid_input' };
    }

    const responseCheck = riskReportResponseSchema.safeParse(input.response);
    if (!responseCheck.success) {
      return { stored: false, reason: 'invalid_input' };
    }
    if (responseCheck.data.analysis.status !== 'generated') {
      return { stored: false, reason: 'not_generated' };
    }

    const serialized = JSON.stringify({
      formatVersion: RISK_REPORT_CACHE_FORMAT_VERSION,
      policyVersion,
      fingerprint: input.fingerprint,
      response: responseCheck.data,
    });
    const utf8Bytes = Buffer.byteLength(serialized, 'utf8');
    if (utf8Bytes > maxValueUtf8Bytes) {
      return { stored: false, reason: 'oversized' };
    }

    const redisKey = buildKey(input.fingerprint);
    const outcome = await runBoundedCommand(
      () => client.set(redisKey, serialized, 'EX', ttlSeconds),
      signal,
      deadlineMs,
    );

    if (outcome.kind === 'cancelled' || isSignalAborted(signal)) {
      throw new RiskReportCacheCancelledError();
    }
    if (outcome.kind === 'timeout' || nowMs() >= deadlineMs) {
      return { stored: false, reason: 'timeout' };
    }
    if (outcome.kind === 'rejected') {
      return { stored: false, reason: 'unavailable' };
    }
    if (outcome.raw !== 'OK') {
      return { stored: false, reason: 'rejected' };
    }

    return { stored: true, utf8Bytes };
  };

  return {
    keyPrefix,
    deploymentNamespace,
    policyVersion,
    ttlSeconds,
    maxValueUtf8Bytes,
    defaultTimeoutMs,
    maxOutstandingCommands,
    getOutstandingCommands: () => outstandingCommands,
    buildKey,
    get,
    set,
  };
}
