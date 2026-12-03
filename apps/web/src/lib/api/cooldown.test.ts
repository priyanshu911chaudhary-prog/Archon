import { describe, expect, it } from 'vitest';
import { COOLDOWN_SCOPES, createCooldownStore } from '@/lib/api/cooldown';
import {
  MAX_AUTOMATIC_RETRY_HORIZON_SEC,
  parseRetryAfterHeader,
  resolveRetryGuidance,
} from '@/lib/api/retry-after';

describe('apps/web cooldown store', () => {
  it('extends deadlines monotonically via max(existing, new) and never shortens an active cooldown', () => {
    let clockMs = 1_700_000_000_000;
    const store = createCooldownStore({
      origin: 'https://api.archon.example',
      nowMs: () => clockMs,
    });

    const first = parseRetryAfterHeader('60', store.nowMs());
    expect(first).not.toBeNull();
    if (first === null) throw new Error('Expected valid retry guidance.');

    const afterFirst = store.record('ingestion', first);
    expect(afterFirst.active).toBe(true);
    expect(afterFirst.deadlineMs).toBe(clockMs + 60_000);
    expect(afterFirst.remainingSec).toBe(60);

    // Later shorter error at t+10s (15s remaining -> t+25s) must NOT shorten t+60s deadline
    clockMs += 10_000;
    const shorter = parseRetryAfterHeader('15', store.nowMs());
    expect(shorter).not.toBeNull();
    if (shorter === null) throw new Error('Expected valid retry guidance.');

    const afterShorter = store.record('ingestion', shorter);
    expect(afterShorter.deadlineMs).toBe(1_700_000_060_000);
    expect(afterShorter.remainingSec).toBe(50);

    // Later longer error at t+10s (120s -> t+130s) DOES extend deadline
    const longer = parseRetryAfterHeader('120', store.nowMs());
    expect(longer).not.toBeNull();
    if (longer === null) throw new Error('Expected valid retry guidance.');

    const afterLonger = store.record('ingestion', longer);
    expect(afterLonger.deadlineMs).toBe(1_700_000_130_000);
    expect(afterLonger.remainingSec).toBe(120);
  });

  it('admits requests at the exact expiry boundary and does not extend on inspection', () => {
    let clockMs = 1_700_000_000_000;
    const store = createCooldownStore({
      origin: 'http://127.0.0.1:4000',
      nowMs: () => clockMs,
    });

    const guidance = parseRetryAfterHeader('10', store.nowMs());
    expect(guidance).not.toBeNull();
    if (guidance === null) throw new Error('Expected valid retry guidance.');
    store.record('job-read', guidance);

    // 1 ms before expiry -> still active, repeated inspection does not extend deadline
    clockMs += 9_999;
    const beforeExpiry1 = store.getStatus('job-read');
    const beforeExpiry2 = store.getStatus('job-read');
    expect(beforeExpiry1.active).toBe(true);
    expect(beforeExpiry1.remainingMs).toBe(1);
    expect(beforeExpiry1.remainingSec).toBe(1);
    expect(beforeExpiry2.deadlineMs).toBe(beforeExpiry1.deadlineMs);

    // Exact boundary -> expired and admitted
    clockMs += 1;
    const atExpiry = store.getStatus('job-read');
    expect(atExpiry.active).toBe(false);
    expect(atExpiry.deadlineMs).toBeNull();
    expect(atExpiry.remainingMs).toBe(0);
    expect(atExpiry.remainingSec).toBe(0);
  });

  it('isolates all four cooldown scopes independently without cross-bucket leakage', () => {
    const clockMs = 1_700_000_000_000;
    const store = createCooldownStore({
      origin: 'https://api.archon.example',
      nowMs: () => clockMs,
    });

    expect(COOLDOWN_SCOPES).toEqual([
      'ingestion',
      'job-read',
      'graph-read',
      'risk-report',
      'search',
    ]);

    const ingestGuidance = parseRetryAfterHeader('90', clockMs);
    const graphGuidance = parseRetryAfterHeader('15', clockMs);
    expect(ingestGuidance).not.toBeNull();
    expect(graphGuidance).not.toBeNull();
    if (ingestGuidance === null || graphGuidance === null)
      throw new Error('Expected valid retry guidance.');

    store.record('ingestion', ingestGuidance);
    store.record('graph-read', graphGuidance);

    const all = store.getAllStatuses();
    expect(all.ingestion.active).toBe(true);
    expect(all.ingestion.remainingSec).toBe(90);
    expect(all['job-read'].active).toBe(false);
    expect(all['graph-read'].active).toBe(true);
    expect(all['graph-read'].remainingSec).toBe(15);
    expect(all['risk-report'].active).toBe(false);
    expect(all.search.active).toBe(false);
    store.record('search', graphGuidance);
    expect(store.getStatus('search').active).toBe(true);
    expect(store.getStatus('risk-report').active).toBe(false);
  });

  it('preserves long (>24h) bounded deadlines and fails closed permanently for unbounded durations', () => {
    let clockMs = 1_700_000_000_000;
    const store = createCooldownStore({
      origin: 'https://api.archon.example',
      nowMs: () => clockMs,
    });

    // 48-hour representable deadline -> caps display at 24h, blocks automatic retry, preserves full 48h deadline
    const fortyEightHoursSec = MAX_AUTOMATIC_RETRY_HORIZON_SEC * 2;
    const longGuidance = parseRetryAfterHeader(String(fortyEightHoursSec), clockMs);
    expect(longGuidance).not.toBeNull();
    if (longGuidance === null) throw new Error('Expected valid retry guidance.');

    const longSnap = store.record('risk-report', longGuidance);
    expect(longSnap.active).toBe(true);
    expect(longSnap.blockedIndefinitely).toBe(false);
    expect(longSnap.exceedsAutomaticHorizon).toBe(true);
    expect(longSnap.automaticRetryBlocked).toBe(true);
    expect(longSnap.displayRemainingSec).toBe(MAX_AUTOMATIC_RETRY_HORIZON_SEC);
    expect(longSnap.remainingSec).toBe(fortyEightHoursSec);

    // After 25 hours, still blocked for 23 hours (did NOT allow early retry at 24h)
    clockMs += 25 * 60 * 60 * 1000;
    const midSnap = store.getStatus('risk-report');
    expect(midSnap.active).toBe(true);
    expect(midSnap.remainingSec).toBe(23 * 60 * 60);
    expect(midSnap.exceedsAutomaticHorizon).toBe(false);

    // Unrepresentable huge duration fails closed and cannot be shortened by later finite guidance
    const hugeGuidance = resolveRetryGuidance({
      status: 429,
      code: 'RATE_LIMITED',
      headerValue: '999999999999999999999999999999',
      nowMs: clockMs,
    });
    expect(hugeGuidance).not.toBeNull();
    if (hugeGuidance === null) throw new Error('Expected valid retry guidance.');

    const unboundedSnap = store.record('ingestion', hugeGuidance);
    expect(unboundedSnap.active).toBe(true);
    expect(unboundedSnap.blockedIndefinitely).toBe(true);
    expect(unboundedSnap.deadlineMs).toBeNull();
    expect(unboundedSnap.remainingMs).toBeNull();
    expect(unboundedSnap.automaticRetryBlocked).toBe(true);

    const shortAttempt = parseRetryAfterHeader('5', clockMs);
    expect(shortAttempt).not.toBeNull();
    if (shortAttempt === null) throw new Error('Expected valid retry guidance.');
    const stillUnbounded = store.record('ingestion', shortAttempt);
    expect(stillUnbounded.blockedIndefinitely).toBe(true);
  });

  it('prevents wall-clock rollback from authorizing an early request or inflating remaining duration', () => {
    let clockMs = 1_700_000_100_000;
    const store = createCooldownStore({
      origin: 'https://api.archon.example',
      nowMs: () => clockMs,
    });

    const guidance = parseRetryAfterHeader('60', store.nowMs());
    expect(guidance).not.toBeNull();
    if (guidance === null) throw new Error('Expected valid retry guidance.');
    store.record('ingestion', guidance);

    // Advance 20s -> 40s remaining
    clockMs += 20_000;
    expect(store.getStatus('ingestion').remainingSec).toBe(40);

    // Simulate NTP wall-clock rollback by 5 minutes -> monotonic high-water keeps 40s remaining
    clockMs -= 300_000;
    const rolledBack = store.getStatus('ingestion');
    expect(rolledBack.active).toBe(true);
    expect(rolledBack.remainingSec).toBe(40);

    // Clock recovers past original deadline -> expires cleanly
    clockMs = 1_700_000_160_000;
    expect(store.getStatus('ingestion').active).toBe(false);
  });

  it('isolates cooldown state per store instance without module-level singleton leakage', () => {
    const clockMs = 1_700_000_000_000;
    const storeA = createCooldownStore({
      origin: 'https://api-a.archon.example',
      nowMs: () => clockMs,
    });
    const storeB = createCooldownStore({
      origin: 'https://api-b.archon.example',
      nowMs: () => clockMs,
    });

    const guidance = parseRetryAfterHeader('60', clockMs);
    expect(guidance).not.toBeNull();
    if (guidance === null) throw new Error('Expected valid retry guidance.');
    storeA.record('ingestion', guidance);

    expect(storeA.getStatus('ingestion').active).toBe(true);
    expect(storeB.getStatus('ingestion').active).toBe(false);
  });

  it('uses elapsed time rather than forward or backward wall-clock changes to expire a cooldown', () => {
    let wall = 1_700_000_000_000;
    let elapsed = 100;
    const store = createCooldownStore({
      origin: 'https://api.archon.example',
      nowMs: () => wall,
      elapsedNowMs: () => elapsed,
    });
    const guidance = parseRetryAfterHeader('60', store.nowMs());
    if (guidance === null) throw new Error('Expected valid retry guidance.');
    store.record('ingestion', guidance);
    wall += 86400000;
    expect(store.getStatus('ingestion').remainingSec).toBe(60);
    wall -= 172800000;
    elapsed += 59999;
    expect(store.getStatus('ingestion').remainingMs).toBe(1);
    elapsed += 1;
    expect(store.getStatus('ingestion').active).toBe(false);
  });
});
