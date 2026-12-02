export const MIN_RETRY_AFTER_SEC = 1 as const;
export const MAX_AUTOMATIC_RETRY_HORIZON_SEC = 24 * 60 * 60;
export const MAX_AUTOMATIC_RETRY_HORIZON_MS = MAX_AUTOMATIC_RETRY_HORIZON_SEC * 1000;
export const DEFAULT_RATE_LIMIT_FALLBACK_SEC = 60 as const;
export const DEFAULT_SERVICE_BUSY_FALLBACK_SEC = 1 as const;

export type RetryGuidanceSource = 'details' | 'header' | 'fallback';

export type RetryGuidance =
  | {
      readonly kind: 'bounded';
      readonly source: RetryGuidanceSource;
      readonly retryAfterSec: number;
      readonly displayRetryAfterSec: number;
      readonly deadlineMs: number;
      readonly exceedsAutomaticHorizon: boolean;
      readonly automaticRetryBlocked: boolean;
    }
  | {
      readonly kind: 'unbounded';
      readonly source: RetryGuidanceSource;
      readonly retryAfterSec: null;
      readonly displayRetryAfterSec: typeof MAX_AUTOMATIC_RETRY_HORIZON_SEC;
      readonly deadlineMs: null;
      readonly exceedsAutomaticHorizon: true;
      readonly automaticRetryBlocked: true;
    };

export interface ResolveRetryGuidanceInput {
  readonly status: number;
  readonly code?: string;
  readonly headerValue: string | null;
  readonly detailsRetryAfterSec?: unknown;
  readonly nowMs: number;
  readonly wallNowMs?: number;
}

const DELTA_SECONDS_RE = /^\d+$/;
const IMF_FIXDATE_RE =
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;

const DAY_OF_WEEK_INDEX: Readonly<Record<string, number>> = Object.freeze({
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
});

const MONTH_INDEX: Readonly<Record<string, number>> = Object.freeze({
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
});

const SERVICE_BUSY_503_CODES = new Set<string>([
  'GRAPH_QUERY_BUSY',
  'AI_RISK_REPORT_BUSY',
  'SERVICE_UNAVAILABLE',
]);

function normalizeNowMs(nowMs: number): number | null {
  if (!Number.isFinite(nowMs)) {
    return null;
  }
  const truncated = Math.trunc(nowMs);
  if (!Number.isSafeInteger(truncated) || truncated < 0) {
    return null;
  }
  return truncated;
}

function buildGuidanceFromBigIntSeconds(
  rawSeconds: bigint,
  source: RetryGuidanceSource,
  nowMs: number,
): RetryGuidance {
  const effectiveSeconds = rawSeconds < 1n ? 1n : rawSeconds;
  const maxRepresentableSec = BigInt(Math.floor((Number.MAX_SAFE_INTEGER - nowMs) / 1000));

  if (effectiveSeconds > maxRepresentableSec) {
    return {
      kind: 'unbounded',
      source,
      retryAfterSec: null,
      displayRetryAfterSec: MAX_AUTOMATIC_RETRY_HORIZON_SEC,
      deadlineMs: null,
      exceedsAutomaticHorizon: true,
      automaticRetryBlocked: true,
    };
  }

  const retryAfterSec = Number(effectiveSeconds);
  const deadlineMs = nowMs + retryAfterSec * 1000;
  const exceedsAutomaticHorizon = retryAfterSec > MAX_AUTOMATIC_RETRY_HORIZON_SEC;

  return {
    kind: 'bounded',
    source,
    retryAfterSec,
    displayRetryAfterSec: Math.min(retryAfterSec, MAX_AUTOMATIC_RETRY_HORIZON_SEC),
    deadlineMs,
    exceedsAutomaticHorizon,
    automaticRetryBlocked: exceedsAutomaticHorizon,
  };
}

function buildBoundedFallback(seconds: number, nowMs: number): RetryGuidance {
  return buildGuidanceFromBigIntSeconds(BigInt(seconds), 'fallback', nowMs);
}

/**
 * Parses an RFC 9110 IMF-fixdate strictly (rejecting invalid calendar dates such as
 * Feb 30, out-of-range clock components, and mismatched day-of-week prefixes).
 */
function parseStrictImfFixdateMs(rawDate: string): number | null {
  const match = IMF_FIXDATE_RE.exec(rawDate);
  if (match === null) {
    return null;
  }

  const [, dowStr, dayStr, monthStr, yearStr, hourStr, minuteStr, secondStr] = match;
  if (
    dowStr === undefined ||
    dayStr === undefined ||
    monthStr === undefined ||
    yearStr === undefined ||
    hourStr === undefined ||
    minuteStr === undefined ||
    secondStr === undefined
  ) {
    return null;
  }

  const expectedDow = DAY_OF_WEEK_INDEX[dowStr];
  const monthIdx = MONTH_INDEX[monthStr];
  if (expectedDow === undefined || monthIdx === undefined) {
    return null;
  }

  const day = Number.parseInt(dayStr, 10);
  const year = Number.parseInt(yearStr, 10);
  const hour = Number.parseInt(hourStr, 10);
  const minute = Number.parseInt(minuteStr, 10);
  const second = Number.parseInt(secondStr, 10);

  if (day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }

  const utcMs = Date.UTC(year, monthIdx, day, hour, minute, second);
  if (!Number.isFinite(utcMs)) {
    return null;
  }

  const verify = new Date(utcMs);
  if (
    verify.getUTCFullYear() !== year ||
    verify.getUTCMonth() !== monthIdx ||
    verify.getUTCDate() !== day ||
    verify.getUTCHours() !== hour ||
    verify.getUTCMinutes() !== minute ||
    verify.getUTCSeconds() !== second ||
    verify.getUTCDay() !== expectedDow
  ) {
    return null;
  }

  return utcMs;
}

/**
 * Parses an HTTP `Retry-After` header value as either unsigned ASCII decimal delta-seconds
 * or a strict RFC 9110 IMF-fixdate relative to the response receipt clock (`nowMs`).
 */
export function parseRetryAfterHeader(
  rawHeader: string | null,
  nowMs: number,
  wallNowMs = nowMs,
): RetryGuidance | null {
  const normalizedNow = normalizeNowMs(nowMs);
  if (rawHeader === null || normalizedNow === null) {
    return null;
  }

  const trimmed = rawHeader.trim();
  if (trimmed.length === 0) {
    return null;
  }

  if (DELTA_SECONDS_RE.test(trimmed)) {
    const digits = trimmed.replace(/^0+(?=\d)/, '');
    const seconds = digits.length > 16 ? BigInt(Number.MAX_SAFE_INTEGER) : BigInt(digits);
    return buildGuidanceFromBigIntSeconds(seconds, 'header', normalizedNow);
  }

  const dateMs = parseStrictImfFixdateMs(trimmed);
  if (dateMs === null) {
    return null;
  }

  const normalizedWall = normalizeNowMs(wallNowMs);
  if (normalizedWall === null) return null;
  const diffMs = dateMs - normalizedWall;
  const seconds = diffMs <= 0 ? MIN_RETRY_AFTER_SEC : Math.max(1, Math.ceil(diffMs / 1000));
  return buildGuidanceFromBigIntSeconds(BigInt(seconds), 'header', normalizedNow);
}

/**
 * Validates `error.details.retryAfterSec` strictly as a positive safe integer.
 */
export function parseDetailsRetryAfterSec(rawValue: unknown, nowMs: number): RetryGuidance | null {
  const normalizedNow = normalizeNowMs(nowMs);
  if (
    normalizedNow === null ||
    typeof rawValue !== 'number' ||
    !Number.isSafeInteger(rawValue) ||
    rawValue < MIN_RETRY_AFTER_SEC
  ) {
    return null;
  }

  return buildGuidanceFromBigIntSeconds(BigInt(rawValue), 'details', normalizedNow);
}

/**
 * Resolves authoritative server retry guidance for HTTP 429 and 503 responses.
 * Prefers `details.retryAfterSec` when valid, falls back to `Retry-After` header, and takes
 * the longer server floor when both are valid and disagree so the client never retries early.
 */
export function resolveRetryGuidance(input: ResolveRetryGuidanceInput): RetryGuidance | null {
  if (input.status !== 429 && input.status !== 503) {
    return null;
  }

  const normalizedNow = normalizeNowMs(input.nowMs);
  if (normalizedNow === null) {
    return null;
  }

  const fromDetails = parseDetailsRetryAfterSec(input.detailsRetryAfterSec, normalizedNow);
  const fromHeader = parseRetryAfterHeader(
    input.headerValue,
    normalizedNow,
    input.wallNowMs ?? normalizedNow,
  );

  if (fromDetails !== null && fromHeader !== null) {
    if (fromDetails.kind === 'unbounded') {
      return fromDetails;
    }
    if (fromHeader.kind === 'unbounded') {
      return fromHeader;
    }
    return fromDetails.retryAfterSec >= fromHeader.retryAfterSec ? fromDetails : fromHeader;
  }

  if (fromDetails !== null) {
    return fromDetails;
  }

  if (fromHeader !== null) {
    return fromHeader;
  }

  if (input.status === 429) {
    return buildBoundedFallback(DEFAULT_RATE_LIMIT_FALLBACK_SEC, normalizedNow);
  }

  if (input.code === 'GITHUB_RATE_LIMITED') {
    return buildBoundedFallback(DEFAULT_RATE_LIMIT_FALLBACK_SEC, normalizedNow);
  }

  if (input.code !== undefined && SERVICE_BUSY_503_CODES.has(input.code)) {
    return buildBoundedFallback(DEFAULT_SERVICE_BUSY_FALLBACK_SEC, normalizedNow);
  }

  return null;
}
