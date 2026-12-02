import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RATE_LIMIT_FALLBACK_SEC,
  DEFAULT_SERVICE_BUSY_FALLBACK_SEC,
  MAX_AUTOMATIC_RETRY_HORIZON_SEC,
  parseDetailsRetryAfterSec,
  parseRetryAfterHeader,
  resolveRetryGuidance,
} from '@/lib/api/retry-after';

const BASE_NOW_MS = Date.UTC(2026, 11, 2, 10, 0, 0); // Wed, 02 Dec 2026 10:00:00 GMT

describe('apps/web retry-after parser and resolver', () => {
  it('parses valid delta-seconds headers, clamps zero to 1 second, and preserves deadlines beyond 24h', () => {
    expect(parseRetryAfterHeader('0', BASE_NOW_MS)).toEqual({
      kind: 'bounded',
      source: 'header',
      retryAfterSec: 1,
      displayRetryAfterSec: 1,
      deadlineMs: BASE_NOW_MS + 1000,
      exceedsAutomaticHorizon: false,
      automaticRetryBlocked: false,
    });

    expect(parseRetryAfterHeader('  45  ', BASE_NOW_MS)).toEqual({
      kind: 'bounded',
      source: 'header',
      retryAfterSec: 45,
      displayRetryAfterSec: 45,
      deadlineMs: BASE_NOW_MS + 45_000,
      exceedsAutomaticHorizon: false,
      automaticRetryBlocked: false,
    });

    const twoDaysSec = MAX_AUTOMATIC_RETRY_HORIZON_SEC * 2;
    expect(parseRetryAfterHeader(String(twoDaysSec), BASE_NOW_MS)).toEqual({
      kind: 'bounded',
      source: 'header',
      retryAfterSec: twoDaysSec,
      displayRetryAfterSec: MAX_AUTOMATIC_RETRY_HORIZON_SEC,
      deadlineMs: BASE_NOW_MS + twoDaysSec * 1000,
      exceedsAutomaticHorizon: true,
      automaticRetryBlocked: true,
    });
  });

  it('parses strict RFC 9110 IMF-fixdate headers, ceils fractional differences, and clamps past dates to 1s', () => {
    // 15.2 seconds in the future -> ceils to 16 seconds
    const receiptWithFraction = BASE_NOW_MS - 200;
    const targetFuture = 'Wed, 02 Dec 2026 10:00:15 GMT';
    expect(parseRetryAfterHeader(targetFuture, receiptWithFraction)).toEqual({
      kind: 'bounded',
      source: 'header',
      retryAfterSec: 16,
      displayRetryAfterSec: 16,
      deadlineMs: receiptWithFraction + 16_000,
      exceedsAutomaticHorizon: false,
      automaticRetryBlocked: false,
    });

    // Past date -> clamps to minimum 1 second
    const pastDate = 'Wed, 02 Dec 2026 09:59:00 GMT';
    expect(parseRetryAfterHeader(pastDate, BASE_NOW_MS)).toEqual({
      kind: 'bounded',
      source: 'header',
      retryAfterSec: 1,
      displayRetryAfterSec: 1,
      deadlineMs: BASE_NOW_MS + 1000,
      exceedsAutomaticHorizon: false,
      automaticRetryBlocked: false,
    });
  });

  it('rejects malformed delta-seconds, non-IMF dates, invalid calendar dates, and wrong weekdays', () => {
    const invalidHeaders: readonly (string | null)[] = [
      null,
      '',
      '   ',
      '-5',
      '+5',
      '1.5',
      '1e3',
      '0x10',
      '10s',
      '10 20',
      'NaN',
      'Infinity',
      '2026-12-02T10:05:00Z',
      'Thu, 02 Dec 2026 10:05:00 GMT', // wrong day-of-week (Dec 2 2026 is Wed)
      'Tue, 30 Feb 2027 10:00:00 GMT', // invalid calendar date
      'Wed, 02 Dec 2026 25:00:00 GMT', // invalid hour
      'Wed, 02 Dec 2026 10:00:60 GMT', // invalid second
      'Wed, 02 Dec 2026 10:05:00 UTC', // non-GMT timezone token
    ];

    for (const raw of invalidHeaders) {
      expect(parseRetryAfterHeader(raw, BASE_NOW_MS), `Expected "${String(raw)}" to be null`).toBe(
        null,
      );
    }

    for (const badDetails of [undefined, null, 0, -10, 1.5, '60', Number.NaN, Infinity]) {
      expect(parseDetailsRetryAfterSec(badDetails, BASE_NOW_MS)).toBeNull();
    }
  });

  it('fails closed as unbounded when a syntactically valid duration overflows representable deadlines', () => {
    const hugeHeader = '999999999999999999999999999999';
    expect(parseRetryAfterHeader(hugeHeader, BASE_NOW_MS)).toEqual({
      kind: 'unbounded',
      source: 'header',
      retryAfterSec: null,
      displayRetryAfterSec: MAX_AUTOMATIC_RETRY_HORIZON_SEC,
      deadlineMs: null,
      exceedsAutomaticHorizon: true,
      automaticRetryBlocked: true,
    });

    // Must NOT fall back to 60s on 429 when header is syntactically valid but unrepresentably huge
    const resolved = resolveRetryGuidance({
      status: 429,
      code: 'RATE_LIMITED',
      headerValue: hugeHeader,
      nowMs: BASE_NOW_MS,
    });
    expect(resolved).toEqual({
      kind: 'unbounded',
      source: 'header',
      retryAfterSec: null,
      displayRetryAfterSec: MAX_AUTOMATIC_RETRY_HORIZON_SEC,
      deadlineMs: null,
      exceedsAutomaticHorizon: true,
      automaticRetryBlocked: true,
    });

    // Huge safe integer in details that overflows ms timestamp also fails closed
    expect(parseDetailsRetryAfterSec(Number.MAX_SAFE_INTEGER, BASE_NOW_MS)).toEqual({
      kind: 'unbounded',
      source: 'details',
      retryAfterSec: null,
      displayRetryAfterSec: MAX_AUTOMATIC_RETRY_HORIZON_SEC,
      deadlineMs: null,
      exceedsAutomaticHorizon: true,
      automaticRetryBlocked: true,
    });
  });

  it('prefers details.retryAfterSec when equal or longer and adopts header when header is longer', () => {
    expect(
      resolveRetryGuidance({
        status: 429,
        code: 'RATE_LIMITED',
        headerValue: '30',
        detailsRetryAfterSec: 30,
        nowMs: BASE_NOW_MS,
      }),
    ).toMatchObject({ kind: 'bounded', source: 'details', retryAfterSec: 30 });

    expect(
      resolveRetryGuidance({
        status: 429,
        code: 'RATE_LIMITED',
        headerValue: '30',
        detailsRetryAfterSec: 75,
        nowMs: BASE_NOW_MS,
      }),
    ).toMatchObject({ kind: 'bounded', source: 'details', retryAfterSec: 75 });

    expect(
      resolveRetryGuidance({
        status: 429,
        code: 'RATE_LIMITED',
        headerValue: '120',
        detailsRetryAfterSec: 30,
        nowMs: BASE_NOW_MS,
      }),
    ).toMatchObject({ kind: 'bounded', source: 'header', retryAfterSec: 120 });

    expect(
      resolveRetryGuidance({
        status: 429,
        code: 'RATE_LIMITED',
        headerValue: '999999999999999999999999',
        detailsRetryAfterSec: 30,
        nowMs: BASE_NOW_MS,
      }),
    ).toMatchObject({ kind: 'unbounded', source: 'header', automaticRetryBlocked: true });
  });

  it('applies exact fallback policy for 429 and 503 codes without fabricating waits for transient 503 or other statuses', () => {
    expect(
      resolveRetryGuidance({
        status: 429,
        code: 'RATE_LIMITED',
        headerValue: null,
        nowMs: BASE_NOW_MS,
      }),
    ).toMatchObject({
      kind: 'bounded',
      source: 'fallback',
      retryAfterSec: DEFAULT_RATE_LIMIT_FALLBACK_SEC,
    });

    expect(
      resolveRetryGuidance({
        status: 503,
        code: 'GITHUB_RATE_LIMITED',
        headerValue: null,
        nowMs: BASE_NOW_MS,
      }),
    ).toMatchObject({
      kind: 'bounded',
      source: 'fallback',
      retryAfterSec: DEFAULT_RATE_LIMIT_FALLBACK_SEC,
    });

    expect(
      resolveRetryGuidance({
        status: 503,
        code: 'SERVICE_UNAVAILABLE',
        headerValue: null,
        nowMs: BASE_NOW_MS,
      }),
    ).toMatchObject({
      kind: 'bounded',
      source: 'fallback',
      retryAfterSec: DEFAULT_SERVICE_BUSY_FALLBACK_SEC,
    });

    // Transient 503 without Retry-After must NOT fabricate a cooldown
    expect(
      resolveRetryGuidance({
        status: 503,
        code: 'QUEUE_UNAVAILABLE',
        headerValue: null,
        nowMs: BASE_NOW_MS,
      }),
    ).toBeNull();
    expect(
      resolveRetryGuidance({
        status: 503,
        code: 'DATABASE_ERROR',
        headerValue: null,
        nowMs: BASE_NOW_MS,
      }),
    ).toBeNull();

    // Explicit Retry-After on an unknown/malformed 503 or 429 IS honored
    expect(
      resolveRetryGuidance({
        status: 503,
        code: 'HTTP_ERROR',
        headerValue: '25',
        nowMs: BASE_NOW_MS,
      }),
    ).toMatchObject({ kind: 'bounded', source: 'header', retryAfterSec: 25 });

    // Non-429/503 statuses never produce retry guidance even with a header
    expect(
      resolveRetryGuidance({
        status: 500,
        code: 'INTERNAL_ERROR',
        headerValue: '30',
        nowMs: BASE_NOW_MS,
      }),
    ).toBeNull();
  });

  it('fails closed when fallback deadlines overflow and interprets HTTP dates using the separate wall clock', () => {
    expect(
      resolveRetryGuidance({
        status: 429,
        headerValue: null,
        nowMs: Number.MAX_SAFE_INTEGER - 500,
      }),
    ).toMatchObject({ kind: 'unbounded', source: 'fallback', deadlineMs: null });
    expect(parseRetryAfterHeader('Wed, 02 Dec 2026 10:00:15 GMT', 1000, BASE_NOW_MS)).toMatchObject(
      { deadlineMs: 16000, retryAfterSec: 15 },
    );
    expect(parseRetryAfterHeader('9'.repeat(10000), BASE_NOW_MS)).toMatchObject({
      kind: 'unbounded',
    });
  });
});
