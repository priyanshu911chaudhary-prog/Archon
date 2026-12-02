import { describe, expect, it } from 'vitest';
import { ApiClientError, type KnownHttpErrorCode } from '@/lib/api/client';
import { createCooldownStore } from '@/lib/api/cooldown';
import { resolveRetryGuidance } from '@/lib/api/retry-after';
import { graphRecoveryGuidance } from '@/lib/api/graph-recovery';

function http(code: KnownHttpErrorCode, status: number) {
  return new ApiClientError({ kind: 'http', code, status, retryGuidance: null }, 'RAW_SECRET');
}

describe('graph recovery guidance', () => {
  it('distinguishes lifecycle recovery from graph scope limits', () => {
    for (const code of [
      'REPO_EXPIRED',
      'LEGACY_GRAPH_UNAVAILABLE',
      'REPO_SUPERSEDED',
      'REPO_INGESTION_FAILED',
      'REPO_NOT_FOUND',
    ] as const) {
      expect(graphRecoveryGuidance(http(code, 409), 'graph')).toContain('Return home');
      expect(graphRecoveryGuidance(http(code, 409), 'node')).toContain(
        'Refreshing does not start a new analysis',
      );
    }
    expect(graphRecoveryGuidance(http('GRAPH_NOT_READY', 409), 'graph')).toContain(
      'associated analysis job',
    );
    for (const code of [
      'GRAPH_SCOPE_REQUIRED',
      'GRAPH_BUDGET_EXCEEDED',
      'GRAPH_RESPONSE_TOO_LARGE',
      'INVALID_SCOPE_NODE',
    ] as const) {
      expect(graphRecoveryGuidance(http(code, 422), 'graph')).toContain(
        'coarser projection or narrower scope',
      );
      expect(graphRecoveryGuidance(http(code, 422), 'node')).toContain('select a different node');
    }
  });
  it('describes cooldowns without promising an automatic retry', () => {
    const store = createCooldownStore({
      origin: 'http://localhost:4000',
      nowMs: () => 1000,
      elapsedNowMs: () => 0,
    });
    for (const headerValue of ['60', '999999999999999999999999999999']) {
      const guidance = resolveRetryGuidance({
        status: 429,
        code: 'RATE_LIMITED',
        headerValue,
        nowMs: 1000,
      });
      if (guidance === null) throw new Error('Expected retry guidance');
      const server = new ApiClientError(
        { kind: 'http', code: 'RATE_LIMITED', status: 429, retryGuidance: guidance },
        'RAW_SECRET',
      );
      const cooldown = store.record('graph-read', guidance);
      const local = new ApiClientError(
        { kind: 'cooldown', code: 'LOCAL_COOLDOWN_ACTIVE', scope: 'graph-read', cooldown },
        'RAW_SECRET',
      );
      for (const error of [server, local]) {
        expect(graphRecoveryGuidance(error, 'graph')).toContain('Respect the full server cooldown');
        expect(graphRecoveryGuidance(error, 'node')).toContain('No automatic retry is scheduled');
      }
    }
  });
  it('distinguishes cursor and missing node recovery from graph integrity errors', () => {
    expect(graphRecoveryGuidance(http('INVALID_CURSOR', 400), 'node')).toContain(
      'Restart inspection',
    );
    expect(graphRecoveryGuidance(http('NODE_NOT_FOUND', 404), 'node')).toContain(
      'Refresh the graph',
    );
    expect(graphRecoveryGuidance(http('GRAPH_DATA_INTEGRITY_ERROR', 500), 'graph')).toContain(
      'needs investigation',
    );
  });
  it('provides connection and protocol guidance without raw diagnostics', () => {
    const network = new ApiClientError(
      { kind: 'network', code: 'NETWORK_ERROR', outcomeUncertain: false },
      'RAW_SECRET',
    );
    const timeout = new ApiClientError(
      { kind: 'timeout', code: 'REQUEST_TIMEOUT', outcomeUncertain: false, timeoutMs: 1000 },
      'RAW_SECRET',
    );
    const protocol = new ApiClientError(
      { kind: 'protocol', code: 'INVALID_RESPONSE_SCHEMA' },
      'RAW_SECRET',
    );
    for (const error of [network, timeout]) {
      expect(graphRecoveryGuidance(error, 'graph')).toContain('Check the API connection');
      expect(graphRecoveryGuidance(error, 'node')).not.toContain('RAW_SECRET');
    }
    expect(graphRecoveryGuidance(protocol, 'graph')).toContain('could not be verified');
    expect(graphRecoveryGuidance(protocol, 'node')).not.toContain('RAW_SECRET');
  });
  it('uses safe explicit retry guidance for unknown failures', () => {
    expect(graphRecoveryGuidance(new Error('RAW_SECRET'), 'graph')).not.toContain('RAW_SECRET');
    expect(graphRecoveryGuidance(http('INTERNAL_ERROR', 500), 'node')).toContain(
      'Retry explicitly',
    );
  });
});
