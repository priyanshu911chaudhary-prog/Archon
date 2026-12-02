import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiClientError,
  GET_REQUEST_TIMEOUT_MS,
  MAX_API_RESPONSE_BYTES,
  POST_REQUEST_TIMEOUT_MS,
  createApiClient,
  type KnownHttpErrorCode,
} from '@/lib/api/client';
import { PublicEnvValidationError } from '@/lib/env';

const REPO_UPPER = '11111111-1111-4111-8111-1111111111AA';
const REPO_LOWER = '11111111-1111-4111-8111-1111111111aa';
const OTHER_REPO = '99999999-9999-4999-8999-999999999999';
const JOB_UPPER = '22222222-2222-4222-8222-2222222222BB';
const JOB_LOWER = '22222222-2222-4222-8222-2222222222bb';
const OTHER_JOB = '88888888-8888-4888-8888-888888888888';

function jsonRes(
  body: unknown,
  init: { readonly status?: number; readonly headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...(init.headers ?? {}),
    },
  });
}

async function expectApiError(promise: Promise<unknown>): Promise<ApiClientError> {
  try {
    await promise;
  } catch (err: unknown) {
    expect(err).toBeInstanceOf(ApiClientError);
    if (err instanceof ApiClientError) {
      return err;
    }
  }
  throw new Error('Expected ApiClientError to be thrown.');
}

describe('apps/web API transport client', () => {
  const originalApiBaseUrl = process.env.NEXT_PUBLIC_API_BASE_URL;

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalApiBaseUrl === undefined) {
      delete process.env.NEXT_PUBLIC_API_BASE_URL;
    } else {
      process.env.NEXT_PUBLIC_API_BASE_URL = originalApiBaseUrl;
    }
  });

  it('validates API origin lazily at factory invocation and rejects invalid origins without calling fetch', () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();

    process.env.NEXT_PUBLIC_API_BASE_URL = 'https://api.archon.example/';
    const fromEnv = createApiClient({ fetchImpl: fetchMock });
    expect(fromEnv.origin).toBe('https://api.archon.example');

    const fromExplicit = createApiClient({
      apiBaseUrl: 'http://127.0.0.1:4000/',
      fetchImpl: fetchMock,
    });
    expect(fromExplicit.origin).toBe('http://127.0.0.1:4000');

    expect(() =>
      createApiClient({ apiBaseUrl: 'http://api.archon.example', fetchImpl: fetchMock }),
    ).toThrow(PublicEnvValidationError);
    expect(() =>
      createApiClient({ apiBaseUrl: 'https://api.archon.example/v1', fetchImpl: fetchMock }),
    ).toThrow(PublicEnvValidationError);

    delete process.env.NEXT_PUBLIC_API_BASE_URL;
    expect(() => createApiClient({ fetchImpl: fetchMock })).toThrow(PublicEnvValidationError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends canonical POST and GET requests with exact headers, security options, and single fetch call', async () => {
    const captured: { readonly url: string; readonly init: RequestInit | undefined }[] = [];
    const fetchMock = vi.fn<typeof globalThis.fetch>((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      captured.push({ url, init });
      if (init?.method === 'POST') {
        return Promise.resolve(
          jsonRes(
            {
              repoId: REPO_UPPER,
              jobId: JOB_UPPER,
              status: 'queued',
              reused: false,
              extraIgnored: true,
            },
            { status: 202 },
          ),
        );
      }
      return Promise.resolve(
        jsonRes({
          jobId: JOB_UPPER,
          repoId: REPO_UPPER,
          status: 'parsing',
          progressPct: 40,
          stats: { fileCount: 12, skippedFilesCount: 3, emptyJsTs: false },
          extraIgnored: 'strip',
        }),
      );
    });

    const client = createApiClient({
      apiBaseUrl: 'https://api.archon.example/',
      fetchImpl: fetchMock,
    });

    const submitted = await client.submitRepository('  https://GitHub.com/PMNDRS/Zustand.git/  ');
    expect(submitted).toEqual({
      repoId: REPO_LOWER,
      jobId: JOB_LOWER,
      status: 'queued',
      reused: false,
    });

    const job = await client.getJob(JOB_UPPER, { expectedRepoId: REPO_UPPER });
    expect(job).toEqual({
      jobId: JOB_LOWER,
      repoId: REPO_LOWER,
      status: 'parsing',
      progressPct: 40,
      stats: { fileCount: 12, skippedFilesCount: 3, emptyJsTs: false },
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);

    const postReq = captured[0];
    expect(postReq?.url).toBe('https://api.archon.example/api/v1/repos');
    expect(postReq?.init?.method).toBe('POST');
    expect(postReq?.init?.credentials).toBe('omit');
    expect(postReq?.init?.redirect).toBe('error');
    expect(postReq?.init?.cache).toBe('no-store');
    expect(postReq?.init?.headers).toEqual({
      Accept: 'application/json',
      'Content-Type': 'application/json',
    });
    expect(postReq?.init?.body).toBe(
      JSON.stringify({ githubUrl: 'https://github.com/pmndrs/zustand' }),
    );

    const getReq = captured[1];
    expect(getReq?.url).toBe(`https://api.archon.example/api/v1/jobs/${JOB_LOWER}`);
    expect(getReq?.init?.method).toBe('GET');
    expect(getReq?.init?.credentials).toBe('omit');
    expect(getReq?.init?.redirect).toBe('error');
    expect(getReq?.init?.cache).toBe('no-store');
    expect(getReq?.init?.headers).toEqual({
      Accept: 'application/json',
    });
    expect(getReq?.init?.body).toBeUndefined();
  });

  it('rejects invalid local URL, jobId, and expectedRepoId before calling fetch without echoing raw input', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const client = createApiClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      fetchImpl: fetchMock,
    });

    const badUrlInput = 'https://evil.example/secret-token-input';
    const urlErr = await expectApiError(client.submitRepository(badUrlInput));
    expect(urlErr.detail).toEqual({ kind: 'validation', code: 'INVALID_GITHUB_URL' });
    expect(urlErr.message).not.toContain('secret-token-input');

    const badJobErr = await expectApiError(client.getJob('not-a-uuid-secret'));
    expect(badJobErr.detail).toEqual({ kind: 'validation', code: 'INVALID_JOB_ID' });
    expect(badJobErr.message).not.toContain('not-a-uuid-secret');

    const badRepoErr = await expectApiError(
      client.getJob(JOB_LOWER, { expectedRepoId: 'bad-repo-secret' }),
    );
    expect(badRepoErr.detail).toEqual({ kind: 'validation', code: 'INVALID_EXPECTED_REPO_ID' });
    expect(badRepoErr.message).not.toContain('bad-repo-secret');

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts valid POST 200/202 lifecycle states and rejects contradictory or terminal creation states', async () => {
    const validCases: readonly {
      readonly status: number;
      readonly body: {
        readonly repoId: string;
        readonly jobId: string;
        readonly status: string;
        readonly reused: boolean;
      };
    }[] = [
      {
        status: 200,
        body: { repoId: REPO_LOWER, jobId: JOB_LOWER, status: 'ready', reused: true },
      },
      {
        status: 202,
        body: { repoId: REPO_LOWER, jobId: JOB_LOWER, status: 'queued', reused: false },
      },
      {
        status: 202,
        body: { repoId: REPO_LOWER, jobId: JOB_LOWER, status: 'parsing', reused: true },
      },
      {
        status: 202,
        body: { repoId: REPO_LOWER, jobId: JOB_LOWER, status: 'ready', reused: false },
      },
    ];

    for (const tc of validCases) {
      const client = createApiClient({
        apiBaseUrl: 'http://127.0.0.1:4000',
        fetchImpl: () => Promise.resolve(jsonRes(tc.body, { status: tc.status })),
      });
      await expect(client.submitRepository('https://github.com/pmndrs/zustand')).resolves.toEqual(
        tc.body,
      );
    }

    const invalidCases: readonly {
      readonly status: number;
      readonly body: Record<string, unknown>;
      readonly expectedCode:
        'UNEXPECTED_HTTP_STATUS' | 'CONTRADICTORY_RESPONSE_STATE' | 'INVALID_RESPONSE_SCHEMA';
    }[] = [
      {
        status: 201,
        body: { repoId: REPO_LOWER, jobId: JOB_LOWER, status: 'queued', reused: false },
        expectedCode: 'UNEXPECTED_HTTP_STATUS',
      },
      {
        status: 200,
        body: { repoId: REPO_LOWER, jobId: JOB_LOWER, status: 'queued', reused: true },
        expectedCode: 'CONTRADICTORY_RESPONSE_STATE',
      },
      {
        status: 200,
        body: { repoId: REPO_LOWER, jobId: JOB_LOWER, status: 'ready', reused: false },
        expectedCode: 'CONTRADICTORY_RESPONSE_STATE',
      },
      {
        status: 202,
        body: { repoId: REPO_LOWER, jobId: JOB_LOWER, status: 'ready', reused: true },
        expectedCode: 'CONTRADICTORY_RESPONSE_STATE',
      },
      {
        status: 202,
        body: { repoId: REPO_LOWER, jobId: JOB_LOWER, status: 'failed', reused: false },
        expectedCode: 'CONTRADICTORY_RESPONSE_STATE',
      },
      {
        status: 202,
        body: { repoId: REPO_LOWER, jobId: JOB_LOWER, status: 'superseded', reused: false },
        expectedCode: 'CONTRADICTORY_RESPONSE_STATE',
      },
      {
        status: 202,
        body: { repoId: 'not-a-uuid', jobId: JOB_LOWER, status: 'queued', reused: false },
        expectedCode: 'INVALID_RESPONSE_SCHEMA',
      },
    ];

    for (const tc of invalidCases) {
      const client = createApiClient({
        apiBaseUrl: 'http://127.0.0.1:4000',
        fetchImpl: () => Promise.resolve(jsonRes(tc.body, { status: tc.status })),
      });
      const err = await expectApiError(
        client.submitRepository('https://github.com/pmndrs/zustand'),
      );
      expect(err.detail).toEqual({
        kind: 'protocol',
        code: tc.expectedCode,
        status: tc.status,
        outcomeUncertain: true,
      });
    }
  });

  it('validates GET /jobs across all statuses, progress regression, emptyJsTs, and identity mismatches', async () => {
    const statuses = [
      'queued',
      'cloning',
      'parsing',
      'building_graph',
      'ready',
      'failed',
      'superseded',
    ] as const;

    for (const status of statuses) {
      const client = createApiClient({
        apiBaseUrl: 'http://127.0.0.1:4000',
        fetchImpl: () =>
          Promise.resolve(
            jsonRes({
              jobId: JOB_UPPER,
              repoId: REPO_UPPER,
              status,
              progressPct: status === 'ready' ? 100 : 25,
              stats: { fileCount: 0, skippedFilesCount: 2, emptyJsTs: status === 'ready' },
              ...(status === 'failed'
                ? { error: { code: 'JOB_TIMEOUT', message: 'Timed out.' } }
                : {}),
            }),
          ),
      });
      const res = await client.getJob(JOB_LOWER);
      expect(res.status).toBe(status);
      expect(res.jobId).toBe(JOB_LOWER);
      expect(res.repoId).toBe(REPO_LOWER);
      expect(res.stats.emptyJsTs).toBe(status === 'ready');
    }

    // Progress regression (e.g., worker retry: 70 -> 15) is permitted without client fabrication
    let step = 0;
    const regressClient = createApiClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      fetchImpl: () => {
        step += 1;
        return Promise.resolve(
          jsonRes({
            jobId: JOB_LOWER,
            repoId: REPO_LOWER,
            status: 'cloning',
            progressPct: step === 1 ? 70 : 15,
            stats: { fileCount: 0, skippedFilesCount: 0, emptyJsTs: false },
          }),
        );
      },
    });
    expect((await regressClient.getJob(JOB_LOWER)).progressPct).toBe(70);
    expect((await regressClient.getJob(JOB_LOWER)).progressPct).toBe(15);

    // Mismatched response jobId or expectedRepoId rejected
    const wrongJobClient = createApiClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      fetchImpl: () =>
        Promise.resolve(
          jsonRes({
            jobId: OTHER_JOB,
            repoId: REPO_LOWER,
            status: 'queued',
            progressPct: 0,
            stats: { fileCount: 0, skippedFilesCount: 0, emptyJsTs: false },
          }),
        ),
    });
    const wrongJobErr = await expectApiError(wrongJobClient.getJob(JOB_LOWER));
    expect(wrongJobErr.detail).toEqual({
      kind: 'protocol',
      code: 'RESPONSE_IDENTITY_MISMATCH',
      status: 200,
    });

    const wrongRepoClient = createApiClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      fetchImpl: () =>
        Promise.resolve(
          jsonRes({
            jobId: JOB_LOWER,
            repoId: OTHER_REPO,
            status: 'queued',
            progressPct: 0,
            stats: { fileCount: 0, skippedFilesCount: 0, emptyJsTs: false },
          }),
        ),
    });
    const wrongRepoErr = await expectApiError(
      wrongRepoClient.getJob(JOB_LOWER, { expectedRepoId: REPO_LOWER }),
    );
    expect(wrongRepoErr.detail).toEqual({
      kind: 'protocol',
      code: 'RESPONSE_IDENTITY_MISMATCH',
      status: 200,
    });
  });

  it('normalizes all 18 known HTTP error codes safely while stripping raw server copy and unknown fields', async () => {
    const sentinel = 'RAW_SECRET_SENTINEL_DO_NOT_LEAK_82A';
    const knownCases: readonly {
      readonly status: number;
      readonly code: KnownHttpErrorCode;
      readonly details?: Record<string, unknown>;
      readonly expectedDetails?: Record<string, unknown>;
      readonly headers?: Record<string, string>;
    }[] = [
      { status: 400, code: 'INVALID_URL' },
      {
        status: 400,
        code: 'VALIDATION_ERROR',
        details: { issues: [{ path: '/githubUrl', message: sentinel }] },
      },
      { status: 400, code: 'BAD_REQUEST' },
      { status: 413, code: 'PAYLOAD_TOO_LARGE' },
      { status: 415, code: 'UNSUPPORTED_MEDIA_TYPE' },
      { status: 404, code: 'REPO_NOT_FOUND_OR_PRIVATE' },
      { status: 422, code: 'REPO_EMPTY' },
      { status: 451, code: 'REPO_BLOCKED' },
      {
        status: 422,
        code: 'REPO_TOO_LARGE',
        details: { sizeKb: 60000, maxRepoSizeMb: 50, rogue: sentinel },
        expectedDetails: { sizeKb: 60000, maxRepoSizeMb: 50 },
      },
      {
        status: 422,
        code: 'FILE_LIMIT_EXCEEDED',
        details: {
          truncated: true,
          supportedFileCount: 512,
          maxSupportedFiles: 500,
          bad: sentinel,
        },
        expectedDetails: { truncated: true, supportedFileCount: 512, maxSupportedFiles: 500 },
      },
      { status: 503, code: 'GITHUB_RATE_LIMITED', headers: { 'retry-after': '90' } },
      { status: 502, code: 'GITHUB_UPSTREAM_ERROR' },
      {
        status: 429,
        code: 'RATE_LIMITED',
        details: { retryAfterSec: 120, leaked: sentinel },
        expectedDetails: { retryAfterSec: 120 },
        headers: { 'retry-after': '120' },
      },
      { status: 503, code: 'QUEUE_UNAVAILABLE' },
      { status: 503, code: 'DATABASE_ERROR' },
      { status: 500, code: 'DATABASE_ERROR' },
      { status: 500, code: 'INTERNAL_ERROR' },
      { status: 404, code: 'JOB_NOT_FOUND' },
      { status: 404, code: 'NOT_FOUND' },
    ];

    for (const tc of knownCases) {
      const client = createApiClient({
        apiBaseUrl: 'http://127.0.0.1:4000',
        nowMs: () => 1_700_000_000_000,
        fetchImpl: () =>
          Promise.resolve(
            jsonRes(
              {
                error: {
                  code: tc.code,
                  message: `Server message containing ${sentinel}`,
                  ...(tc.details !== undefined ? { details: tc.details } : {}),
                },
              },
              { status: tc.status, headers: tc.headers },
            ),
          ),
      });

      const err = await expectApiError(
        tc.code === 'JOB_NOT_FOUND'
          ? client.getJob(JOB_LOWER)
          : client.submitRepository('https://github.com/pmndrs/zustand'),
      );

      expect(err.detail.kind).toBe('http');
      if (err.detail.kind === 'http') {
        expect(err.detail.code).toBe(tc.code);
        expect(err.detail.status).toBe(tc.status);
        expect(err.detail.details).toEqual(tc.expectedDetails);
      }
      expect(err.message).not.toContain(sentinel);
      expect(err.message.toLowerCase()).not.toContain('sample repo');
      expect(JSON.stringify(err.detail)).not.toContain(sentinel);
    }
  });

  it('falls back to generic safe HTTP errors on unknown or status-mismatched codes, HTML bodies, and 3xx responses', async () => {
    const rogueCode = 'ROGUE_SECRET_CODE_999';

    // Unknown error code
    const unknownClient = createApiClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      fetchImpl: () =>
        Promise.resolve(
          jsonRes({ error: { code: rogueCode, message: 'Internal leak' } }, { status: 500 }),
        ),
    });
    const unknownErr = await expectApiError(unknownClient.getJob(JOB_LOWER));
    expect(unknownErr.detail).toEqual({
      kind: 'http',
      code: 'HTTP_ERROR',
      status: 500,
      retryGuidance: null,
    });
    expect(unknownErr.message).not.toContain(rogueCode);

    // Mismatched (status, code) pair: 404 claiming RATE_LIMITED
    const mismatchClient = createApiClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      fetchImpl: () =>
        Promise.resolve(
          jsonRes({ error: { code: 'RATE_LIMITED', message: 'Spoofed' } }, { status: 404 }),
        ),
    });
    const mismatchErr = await expectApiError(mismatchClient.getJob(JOB_LOWER));
    expect(mismatchErr.detail).toEqual({
      kind: 'http',
      code: 'HTTP_ERROR',
      status: 404,
      retryGuidance: null,
    });

    // HTML 503 proxy page with valid Retry-After preserves status and Retry-After
    const htmlErrorClient = createApiClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      nowMs: () => 1_700_000_000_000,
      fetchImpl: () =>
        Promise.resolve(
          new Response('<html><body>503 Upstream Proxy</body></html>', {
            status: 503,
            headers: {
              'content-type': 'text/html',
              'retry-after': '42',
            },
          }),
        ),
    });
    const htmlErr = await expectApiError(
      htmlErrorClient.submitRepository('https://github.com/pmndrs/zustand'),
    );
    expect(htmlErr.detail.kind).toBe('http');
    if (htmlErr.detail.kind === 'http') {
      expect(htmlErr.detail.code).toBe('HTTP_ERROR');
      expect(htmlErr.detail.status).toBe(503);
      expect(htmlErr.detail.retryGuidance).toMatchObject({
        kind: 'bounded',
        source: 'header',
        retryAfterSec: 42,
      });
    }

    // 3xx status must never be parsed as success
    const redirectClient = createApiClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      fetchImpl: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              jobId: JOB_LOWER,
              repoId: REPO_LOWER,
              status: 'ready',
              progressPct: 100,
              stats: { fileCount: 1, skippedFilesCount: 0, emptyJsTs: false },
            }),
            { status: 302, headers: { 'content-type': 'application/json' } },
          ),
        ),
    });
    const redirErr = await expectApiError(redirectClient.getJob(JOB_LOWER));
    expect(redirErr.detail).toEqual({
      kind: 'http',
      code: 'HTTP_ERROR',
      status: 302,
      retryGuidance: null,
    });
  });

  it('rejects non-JSON media types, empty/invalid JSON, invalid UTF-8, and oversized 2xx responses while accepting +json subtypes', async () => {
    // Accepts application/problem+json or structured +json subtypes on valid 200
    const plusJsonClient = createApiClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      fetchImpl: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              jobId: JOB_LOWER,
              repoId: REPO_LOWER,
              status: 'queued',
              progressPct: 0,
              stats: { fileCount: 0, skippedFilesCount: 0, emptyJsTs: false },
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/vnd.archon+json; charset=utf-8' },
            },
          ),
        ),
    });
    expect((await plusJsonClient.getJob(JOB_LOWER)).status).toBe('queued');

    // Non-JSON media type on 200
    const badMediaClient = createApiClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      fetchImpl: () =>
        Promise.resolve(
          new Response('{}', { status: 200, headers: { 'content-type': 'text/plain' } }),
        ),
    });
    expect((await expectApiError(badMediaClient.getJob(JOB_LOWER))).detail).toEqual({
      kind: 'protocol',
      code: 'INVALID_CONTENT_TYPE',
      status: 200,
    });

    // Empty body and malformed JSON
    for (const rawBody of ['', '{broken-json']) {
      const badJsonClient = createApiClient({
        apiBaseUrl: 'http://127.0.0.1:4000',
        fetchImpl: () =>
          Promise.resolve(
            new Response(rawBody, { status: 200, headers: { 'content-type': 'application/json' } }),
          ),
      });
      expect((await expectApiError(badJsonClient.getJob(JOB_LOWER))).detail).toEqual({
        kind: 'protocol',
        code: 'INVALID_JSON',
        status: 200,
      });
    }

    // Invalid UTF-8 byte sequence
    const invalidUtf8Stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0xff, 0xfe, 0xfd]));
        controller.close();
      },
    });
    const utf8Client = createApiClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      fetchImpl: () =>
        Promise.resolve(
          new Response(invalidUtf8Stream, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        ),
    });
    expect((await expectApiError(utf8Client.getJob(JOB_LOWER))).detail).toEqual({
      kind: 'protocol',
      code: 'INVALID_UTF8',
      status: 200,
    });

    // Early Content-Length oversize rejection
    const headerOversizeClient = createApiClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      fetchImpl: () =>
        Promise.resolve(
          new Response('{}', {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'content-length': String(MAX_API_RESPONSE_BYTES + 1),
            },
          }),
        ),
    });
    expect((await expectApiError(headerOversizeClient.getJob(JOB_LOWER))).detail).toEqual({
      kind: 'protocol',
      code: 'RESPONSE_TOO_LARGE',
      status: 200,
    });

    // Chunked stream oversize rejection even when Content-Length is absent or understated
    let cancelCalled = false;
    const chunkedOversizeStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_API_RESPONSE_BYTES));
        controller.enqueue(new Uint8Array([0x20]));
      },
      cancel() {
        cancelCalled = true;
      },
    });
    const streamOversizeClient = createApiClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      fetchImpl: () =>
        Promise.resolve(
          new Response(chunkedOversizeStream, {
            status: 200,
            headers: { 'content-type': 'application/json', 'content-length': '10' },
          }),
        ),
    });
    expect((await expectApiError(streamOversizeClient.getJob(JOB_LOWER))).detail).toEqual({
      kind: 'protocol',
      code: 'RESPONSE_TOO_LARGE',
      status: 200,
    });
    expect(cancelCalled).toBe(true);
    expect(chunkedOversizeStream.locked).toBe(false);
  });

  it('enforces GET 12s and POST 20s deadlines across headers and body streaming without hanging on non-cooperative mocks', async () => {
    vi.useFakeTimers();

    // 1. GET deadline against a non-cooperative fetch mock that ignores AbortSignal and resolves late
    let lateResolve: ((res: Response) => void) | undefined;
    const getClient = createApiClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      fetchImpl: () =>
        new Promise<Response>((resolve) => {
          lateResolve = resolve;
        }),
    });

    const getPromise = expectApiError(getClient.getJob(JOB_LOWER));
    await vi.advanceTimersByTimeAsync(GET_REQUEST_TIMEOUT_MS);
    const getTimeoutErr = await getPromise;
    expect(getTimeoutErr.detail).toEqual({
      kind: 'timeout',
      code: 'REQUEST_TIMEOUT',
      timeoutMs: GET_REQUEST_TIMEOUT_MS,
      outcomeUncertain: false,
    });

    // Late 429 response after timeout settlement must NOT mutate cooldown store
    lateResolve?.(
      jsonRes(
        { error: { code: 'RATE_LIMITED', message: 'Late', details: { retryAfterSec: 60 } } },
        { status: 429, headers: { 'retry-after': '60' } },
      ),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(getClient.getCooldownStatus('job-read').active).toBe(false);

    // 2. POST deadline covering stalled body consumption -> outcomeUncertain: true
    let bodyCancelCalled = false;
    const hangingBodyStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"partial":'));
      },
      cancel() {
        bodyCancelCalled = true;
      },
    });
    const postClient = createApiClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      fetchImpl: () =>
        Promise.resolve(
          new Response(hangingBodyStream, {
            status: 202,
            headers: { 'content-type': 'application/json' },
          }),
        ),
    });

    const postPromise = expectApiError(
      postClient.submitRepository('https://github.com/pmndrs/zustand'),
    );
    await vi.advanceTimersByTimeAsync(POST_REQUEST_TIMEOUT_MS);
    const postTimeoutErr = await postPromise;
    expect(postTimeoutErr.detail).toEqual({
      kind: 'timeout',
      code: 'REQUEST_TIMEOUT',
      timeoutMs: POST_REQUEST_TIMEOUT_MS,
      outcomeUncertain: true,
    });
    expect(bodyCancelCalled).toBe(true);
  });

  it('discriminates caller cancellation before fetch, in flight, and during body read via first-cause latch', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const client = createApiClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      fetchImpl: fetchMock,
    });

    // Pre-aborted signal prevents fetch entirely
    const preAborted = new AbortController();
    preAborted.abort();
    const preErr = await expectApiError(
      client.submitRepository('https://github.com/pmndrs/zustand', { signal: preAborted.signal }),
    );
    expect(preErr.detail).toEqual({
      kind: 'cancelled',
      code: 'REQUEST_CANCELLED',
      outcomeUncertain: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();

    // Caller abort during body read cancels reader and sets outcomeUncertain: true for POST
    const inFlightCaller = new AbortController();
    let streamCancelled = false;
    const pausedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{'));
      },
      cancel() {
        streamCancelled = true;
      },
    });
    const inFlightClient = createApiClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      fetchImpl: () =>
        Promise.resolve(
          new Response(pausedStream, {
            status: 202,
            headers: { 'content-type': 'application/json' },
          }),
        ),
    });

    const pendingPost = expectApiError(
      inFlightClient.submitRepository('https://github.com/pmndrs/zustand', {
        signal: inFlightCaller.signal,
      }),
    );
    await Promise.resolve();
    inFlightCaller.abort();
    const cancelErr = await pendingPost;
    expect(cancelErr.detail).toEqual({
      kind: 'cancelled',
      code: 'REQUEST_CANCELLED',
      outcomeUncertain: true,
    });
    expect(streamCancelled).toBe(true);
  });

  it('cleans up abort listeners and timers on settlement and handles late non-cooperative rejections safely', async () => {
    vi.useFakeTimers();

    const caller = new AbortController();
    const addSpy = vi.spyOn(caller.signal, 'addEventListener');
    const removeSpy = vi.spyOn(caller.signal, 'removeEventListener');

    let lateReject: ((err: Error) => void) | undefined;
    const client = createApiClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      fetchImpl: () =>
        new Promise<Response>((_resolve, reject) => {
          lateReject = reject;
        }),
    });

    const pending = expectApiError(client.getJob(JOB_LOWER, { signal: caller.signal }));
    expect(addSpy).toHaveBeenCalledTimes(1);

    caller.abort();
    const err = await pending;
    expect(err.detail.kind).toBe('cancelled');
    expect(removeSpy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    // Late rejection from non-cooperative fetch mock must not cause an unhandled rejection
    lateReject?.(new Error('late network crash'));
    await Promise.resolve();
    await Promise.resolve();
  });

  it('classifies transport rejections as network errors with zero automatic retries and marks POST uncertain', async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValue(new TypeError('Failed to fetch'));
    const client = createApiClient({
      apiBaseUrl: 'https://api.archon.example',
      fetchImpl: fetchMock,
    });

    const getErr = await expectApiError(client.getJob(JOB_LOWER));
    expect(getErr.detail).toEqual({
      kind: 'network',
      code: 'NETWORK_ERROR',
      outcomeUncertain: false,
    });

    const postErr = await expectApiError(
      client.submitRepository('https://github.com/pmndrs/zustand'),
    );
    expect(postErr.detail).toEqual({
      kind: 'network',
      code: 'NETWORK_ERROR',
      outcomeUncertain: true,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('enforces ingestion cooldown preflight without fetch while keeping job-read independent', async () => {
    let clockMs = 1_700_000_000_000;
    const fetchMock = vi.fn<typeof globalThis.fetch>((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/api/v1/repos')) {
        return Promise.resolve(
          jsonRes(
            {
              error: {
                code: 'RATE_LIMITED',
                message: 'Rate limited.',
                details: { retryAfterSec: 45 },
              },
            },
            { status: 429, headers: { 'retry-after': '45' } },
          ),
        );
      }
      return Promise.resolve(
        jsonRes({
          jobId: JOB_LOWER,
          repoId: REPO_LOWER,
          status: 'queued',
          progressPct: 0,
          stats: { fileCount: 0, skippedFilesCount: 0, emptyJsTs: false },
        }),
      );
    });

    const client = createApiClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      fetchImpl: fetchMock,
      nowMs: () => clockMs,
    });

    // 1. POST hits 429 -> records 45s ingestion cooldown
    const rateErr = await expectApiError(
      client.submitRepository('https://github.com/pmndrs/zustand'),
    );
    expect(rateErr.detail.kind).toBe('http');
    if (rateErr.detail.kind === 'http') {
      expect(rateErr.detail.cooldownScope).toBe('ingestion');
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 2. Second POST (even for a different repo) is blocked locally without fetch or extending cooldown
    clockMs += 10_000;
    const cooldownErr = await expectApiError(
      client.submitRepository('https://github.com/vercel/nextjs-subscription-payments'),
    );
    expect(cooldownErr.detail.kind).toBe('cooldown');
    if (cooldownErr.detail.kind === 'cooldown') {
      expect(cooldownErr.detail.scope).toBe('ingestion');
      expect(cooldownErr.detail.cooldown.remainingSec).toBe(35);
      expect(cooldownErr.detail.cooldown.deadlineMs).toBe(1_700_000_045_000);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 3. GET /jobs remains unaffected by ingestion cooldown
    const jobRes = await client.getJob(JOB_LOWER);
    expect(jobRes.status).toBe('queued');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(client.getCooldownStatus('ingestion').remainingSec).toBe(35);
    expect(client.getCooldownStatus('job-read').active).toBe(false);
  });

  it('does not erase an active cooldown when a concurrent successful response completes afterwards', async () => {
    const clockMs = 1_700_000_000_000;
    let resolveFirstSuccess: ((res: Response) => void) | undefined;
    let callNum = 0;

    const client = createApiClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      nowMs: () => clockMs,
      fetchImpl: () => {
        callNum += 1;
        if (callNum === 1) {
          return new Promise<Response>((resolve) => {
            resolveFirstSuccess = resolve;
          });
        }
        return Promise.resolve(
          jsonRes(
            {
              error: {
                code: 'GITHUB_RATE_LIMITED',
                message: 'GitHub rate limit.',
              },
            },
            { status: 503, headers: { 'retry-after': '90' } },
          ),
        );
      },
    });

    // Start two concurrent POSTs before cooldown exists
    const req1 = client.submitRepository('https://github.com/pmndrs/zustand');
    const req2 = expectApiError(client.submitRepository('https://github.com/shadcn-ui/taxonomy'));

    const err2 = await req2;
    expect(err2.detail.kind).toBe('http');
    expect(client.getCooldownStatus('ingestion').active).toBe(true);
    expect(client.getCooldownStatus('ingestion').remainingSec).toBe(90);

    // Concurrent req1 now succeeds -> must NOT clear req2's recorded cooldown
    resolveFirstSuccess?.(
      jsonRes(
        { repoId: REPO_LOWER, jobId: JOB_LOWER, status: 'ready', reused: true },
        { status: 200 },
      ),
    );
    expect((await req1).reused).toBe(true);
    expect(client.getCooldownStatus('ingestion').active).toBe(true);
    expect(client.getCooldownStatus('ingestion').remainingSec).toBe(90);
    expect(client.getAllCooldownStatuses().ingestion.active).toBe(true);
  });

  it('retains observed header guidance or conservative 429 fallback when an error body stalls', async () => {
    vi.useFakeTimers();
    for (const retryAfter of ['120', null]) {
      let cancelled = 0;
      const stream = new ReadableStream<Uint8Array>({
        cancel() {
          cancelled += 1;
        },
      });
      const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
        new Response(stream, {
          status: 429,
          headers: {
            'content-type': 'application/json',
            ...(retryAfter === null ? {} : { 'retry-after': retryAfter }),
          },
        }),
      );
      const client = createApiClient({ fetchImpl: fetchMock, apiBaseUrl: 'http://127.0.0.1:4000' });
      const pending = expectApiError(client.getJob(JOB_LOWER));
      await vi.advanceTimersByTimeAsync(GET_REQUEST_TIMEOUT_MS);
      expect((await pending).detail.kind).toBe('timeout');
      expect(client.getCooldownStatus('job-read').active).toBe(true);
      expect(client.getCooldownStatus('job-read').remainingMs).toBeGreaterThan(0);
      expect(client.getCooldownStatus('ingestion').active).toBe(false);
      expect((await expectApiError(client.getJob(JOB_LOWER))).detail.kind).toBe('cooldown');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(cancelled).toBe(1);
      expect(stream.locked).toBe(false);
    }
  });

  it('accepts exactly 64 KiB and releases already-closed oversized and failed stream readers', async () => {
    const json = JSON.stringify({
      jobId: JOB_LOWER,
      repoId: REPO_LOWER,
      status: 'queued',
      progressPct: 0,
      stats: { fileCount: 0, skippedFilesCount: 0, emptyJsTs: false },
    });
    const exact = json + ' '.repeat(MAX_API_RESPONSE_BYTES - json.length);
    for (const extra of [0, 1]) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(exact + ' '.repeat(extra)));
          controller.close();
        },
      });
      const client = createApiClient({
        apiBaseUrl: 'http://127.0.0.1:4000',
        fetchImpl: () =>
          Promise.resolve(
            new Response(stream, { headers: { 'content-type': 'application/json' } }),
          ),
      });
      if (extra === 0) expect((await client.getJob(JOB_LOWER)).status).toBe('queued');
      else
        expect((await expectApiError(client.getJob(JOB_LOWER))).detail).toMatchObject({
          kind: 'protocol',
          code: 'RESPONSE_TOO_LARGE',
        });
      expect(stream.locked).toBe(false);
    }
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('private stream error'));
      },
    });
    const failed = createApiClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      fetchImpl: () =>
        Promise.resolve(new Response(broken, { headers: { 'content-type': 'application/json' } })),
    });
    expect((await expectApiError(failed.getJob(JOB_LOWER))).detail.kind).toBe('network');
    expect(broken.locked).toBe(false);
  });

  it('preserves valid retry headers on malformed, invalid UTF-8, and oversized HTTP error bodies', async () => {
    for (const body of [
      '{broken',
      new Uint8Array([0xff]),
      ' '.repeat(MAX_API_RESPONSE_BYTES + 1),
    ]) {
      const client = createApiClient({
        apiBaseUrl: 'http://127.0.0.1:4000',
        fetchImpl: () =>
          Promise.resolve(
            new Response(body, {
              status: 429,
              headers: { 'content-type': 'application/json', 'retry-after': '120' },
            }),
          ),
        nowMs: () => 1000,
      });
      expect((await expectApiError(client.getJob(JOB_LOWER))).detail).toMatchObject({
        kind: 'http',
        status: 429,
        retryGuidance: { retryAfterSec: 120 },
      });
      expect(client.getCooldownStatus('job-read').remainingSec).toBe(120);
    }
  });

  it('rejects invalid job schema, progress and counts without fabricating valid data', async () => {
    const base = {
      jobId: JOB_LOWER,
      repoId: REPO_LOWER,
      status: 'queued',
      progressPct: 0,
      stats: { fileCount: 0, skippedFilesCount: 0, emptyJsTs: false },
    };
    for (const body of [
      { ...base, progressPct: 101 },
      { ...base, progressPct: -1 },
      { ...base, progressPct: 1.5 },
      { ...base, stats: { ...base.stats, fileCount: -1 } },
      { ...base, stats: { ...base.stats, skippedFilesCount: 1.5 } },
      { ...base, status: 'invented' },
    ]) {
      const client = createApiClient({
        apiBaseUrl: 'http://127.0.0.1:4000',
        fetchImpl: () => Promise.resolve(jsonRes(body)),
      });
      expect((await expectApiError(client.getJob(JOB_LOWER))).detail).toMatchObject({
        kind: 'protocol',
        code: 'INVALID_RESPONSE_SCHEMA',
      });
    }
  });

  it('applies service-busy fallback only to recognized 503 codes and preserves truthful extended cooldown copy', async () => {
    for (const code of [
      'GRAPH_QUERY_BUSY',
      'AI_RISK_REPORT_BUSY',
      'SERVICE_UNAVAILABLE',
      'UNKNOWN_BUSY',
    ]) {
      const client = createApiClient({
        apiBaseUrl: 'http://127.0.0.1:4000',
        nowMs: () => 1000,
        fetchImpl: () =>
          Promise.resolve(jsonRes({ error: { code, message: 'private' } }, { status: 503 })),
      });
      await expectApiError(client.getJob(JOB_LOWER));
      expect(client.getCooldownStatus('job-read').remainingSec).toBe(
        code === 'UNKNOWN_BUSY' ? 0 : 1,
      );
    }
    const long = createApiClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      nowMs: () => 1000,
      fetchImpl: () =>
        Promise.resolve(
          jsonRes(
            { error: { code: 'RATE_LIMITED', message: 'private' } },
            { status: 429, headers: { 'retry-after': '172800' } },
          ),
        ),
    });
    await expectApiError(long.submitRepository('https://github.com/pmndrs/zustand'));
    const error = await expectApiError(long.submitRepository('https://github.com/pmndrs/zustand'));
    expect(error.message).not.toContain('86400');
    expect(error.message).toContain('full server wait');
    expect(long.getCooldownStatus('ingestion').remainingSec).toBe(172800);
  });

  it('latches the first abort cause while awaiting headers and removes timers and listeners on success', async () => {
    vi.useFakeTimers();
    for (const callerFirst of [true, false]) {
      const caller = new AbortController();
      const client = createApiClient({
        apiBaseUrl: 'http://127.0.0.1:4000',
        fetchImpl: () => new Promise<Response>(() => undefined),
      });
      const pending = expectApiError(client.getJob(JOB_LOWER, { signal: caller.signal }));
      if (callerFirst) caller.abort();
      await vi.advanceTimersByTimeAsync(GET_REQUEST_TIMEOUT_MS);
      if (!callerFirst) caller.abort();
      expect((await pending).detail.kind).toBe(callerFirst ? 'cancelled' : 'timeout');
      expect(vi.getTimerCount()).toBe(0);
    }
    const caller = new AbortController();
    const add = vi.spyOn(caller.signal, 'addEventListener');
    const remove = vi.spyOn(caller.signal, 'removeEventListener');
    const client = createApiClient({
      apiBaseUrl: 'http://127.0.0.1:4000',
      fetchImpl: () =>
        Promise.resolve(
          jsonRes({
            jobId: JOB_LOWER,
            repoId: REPO_LOWER,
            status: 'queued',
            progressPct: 0,
            stats: { fileCount: 0, skippedFilesCount: 0, emptyJsTs: false },
          }),
        ),
    });
    await client.getJob(JOB_LOWER, { signal: caller.signal });
    expect(add).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports uncertain POST delivery for malformed success and server failures without automatic retries', async () => {
    for (const response of [
      new Response('{bad', { status: 202, headers: { 'content-type': 'application/json' } }),
      jsonRes({ error: { code: 'INTERNAL_ERROR', message: 'private' } }, { status: 500 }),
    ]) {
      const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response);
      const client = createApiClient({ apiBaseUrl: 'http://127.0.0.1:4000', fetchImpl: fetchMock });
      expect(
        (await expectApiError(client.submitRepository('https://github.com/pmndrs/zustand'))).detail,
      ).toMatchObject({ outcomeUncertain: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });
});
