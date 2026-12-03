import { describe, expect, it, vi } from 'vitest';
import { createEmbeddingQuota, createGeminiEmbeddingProvider } from './embedding-provider.js';
import type { RiskReportQuotaRedisClient } from './risk-report-quota.js';

const vector = Array.from({ length: 768 }, (_, i) => (i === 0 ? 2 : 0));
const signal = () => new AbortController().signal;
const jsonResponse = (data: unknown) =>
  new Response(JSON.stringify(data), {
    headers: { 'content-type': 'application/json' },
  });
const reserved = () => Promise.resolve();

describe('Phase 10 embedding REST provider', () => {
  it('uses the pinned model, code retrieval task, exact batch order and one quota permit per vector', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ embeddings: [{ values: vector }, { values: vector.map((x) => -x) }] }),
      )
      .mockResolvedValueOnce(jsonResponse({ embedding: { values: vector } }));
    const reserveVector = vi.fn(reserved);
    const provider = createGeminiEmbeddingProvider({
      enabled: true,
      apiKey: 'synthetic-key',
      fetchImpl,
      reserveVector,
    });
    const documents = await provider.embedDocuments(
      ['first document', 'second document'],
      signal(),
      5000,
    );
    expect(documents[0]?.[0]).toBe(1);
    expect(documents[1]?.[0]).toBe(-1);
    expect((await provider.embedQuery('find code', signal(), 5000))[0]).toBe(1);
    expect(reserveVector).toHaveBeenCalledTimes(3);
    const first = fetchImpl.mock.calls[0];
    const second = fetchImpl.mock.calls[1];
    expect(first?.[0]).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:batchEmbedContents',
    );
    expect(second?.[0]).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent',
    );
    expect(first?.[1]?.redirect).toBe('error');
    expect(first?.[1]?.headers).toEqual({
      'content-type': 'application/json',
      'x-goog-api-key': 'synthetic-key',
    });
    const rawDocument = first?.[1]?.body;
    const rawQuery = second?.[1]?.body;
    if (typeof rawDocument !== 'string' || typeof rawQuery !== 'string')
      throw new Error('Missing request body.');
    const documentBody: unknown = JSON.parse(rawDocument);
    const queryBody: unknown = JSON.parse(rawQuery);
    expect(documentBody).toEqual({
      requests: ['first document', 'second document'].map((text) => ({
        model: 'models/gemini-embedding-001',
        content: { parts: [{ text }] },
        taskType: 'RETRIEVAL_DOCUMENT',
        outputDimensionality: 768,
      })),
    });
    expect(queryBody).toEqual({
      model: 'models/gemini-embedding-001',
      content: { parts: [{ text: 'find code' }] },
      taskType: 'CODE_RETRIEVAL_QUERY',
      outputDimensionality: 768,
    });
  });

  it('blocks disabled, unsafe, oversized and cancelled requests before quota or fetch', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const reserveVector = vi.fn(reserved);
    const disabled = createGeminiEmbeddingProvider({
      enabled: false,
      apiKey: 'synthetic-key',
      fetchImpl,
      reserveVector,
    });
    await expect(disabled.embedQuery('find code', signal(), 5000)).rejects.toThrow('disabled');
    const provider = createGeminiEmbeddingProvider({
      enabled: true,
      apiKey: 'synthetic-key',
      fetchImpl,
      reserveVector,
    });
    await expect(provider.embedQuery('ghp_' + 'x'.repeat(36), signal(), 5000)).rejects.toThrow(
      'invalid_input',
    );
    await expect(
      provider.embedDocuments(
        Array.from({ length: 9 }, () => 'code'),
        signal(),
        5000,
      ),
    ).rejects.toThrow('invalid_input');
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(provider.embedQuery('code', cancelled.signal, 5000)).rejects.toThrow('cancelled');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(reserveVector).not.toHaveBeenCalled();
  });

  it('rejects malformed vectors, wrong response counts and provider errors without retry', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ embedding: { values: vector.slice(1) } }))
      .mockResolvedValueOnce(jsonResponse({ embeddings: [{ values: vector }] }))
      .mockResolvedValueOnce(
        jsonResponse({ embedding: { values: Array.from({ length: 768 }, () => 0) } }),
      )
      .mockResolvedValueOnce(new Response('SECRET_PROVIDER_DIAGNOSTIC', { status: 429 }));
    const provider = createGeminiEmbeddingProvider({
      enabled: true,
      apiKey: 'synthetic-key',
      fetchImpl,
      reserveVector: reserved,
    });
    await expect(provider.embedQuery('find code', signal(), 5000)).rejects.toThrow(
      'invalid_response',
    );
    await expect(provider.embedDocuments(['a', 'b'], signal(), 5000)).rejects.toThrow(
      'invalid_response',
    );
    await expect(provider.embedQuery('find code', signal(), 5000)).rejects.toThrow(
      'invalid_response',
    );
    await expect(provider.embedQuery('find code', signal(), 5000)).rejects.toThrow(
      'provider_quota',
    );
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('fails closed on quota failure and uses a separate Redis key', async () => {
    const evalMock = vi
      .fn<RiskReportQuotaRedisClient['eval']>()
      .mockResolvedValue([1, 1, 9, 60, 20790]);
    const quota = createEmbeddingQuota({ status: 'ready', eval: evalMock }, 10);
    await quota(signal(), 1000);
    expect(evalMock.mock.calls[0]?.[2]).toBe('archon:quota:embedding-vector:v1:default');
    const fetchImpl = vi.fn<typeof fetch>();
    const provider = createGeminiEmbeddingProvider({
      enabled: true,
      apiKey: 'synthetic-key',
      fetchImpl,
      reserveVector: createEmbeddingQuota({ status: 'end', eval: evalMock }, 10),
    });
    await expect(provider.embedQuery('find code', signal(), 5000)).rejects.toThrow(
      'quota_unavailable',
    );
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(evalMock).toHaveBeenCalledTimes(1);
  });

  it('retains admission after cancellation until a non-cooperative transport settles', async () => {
    let settle!: (response: Response) => void;
    let dispatched!: () => void;
    const started = new Promise<void>((resolve) => {
      dispatched = resolve;
    });
    const pending = new Promise<Response>((resolve) => {
      settle = resolve;
    });
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(() => {
      dispatched();
      return pending;
    });
    const provider = createGeminiEmbeddingProvider({
      enabled: true,
      apiKey: 'synthetic-key',
      fetchImpl,
      reserveVector: reserved,
    });
    const controller = new AbortController();
    const work = provider.embedQuery('find code', controller.signal, 5000);
    await started;
    controller.abort();
    await expect(work).rejects.toThrow('cancelled');
    await expect(provider.embedQuery('find code', signal(), 5000)).rejects.toThrow('busy');
    settle(jsonResponse({ embedding: { values: vector } }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    fetchImpl.mockResolvedValueOnce(jsonResponse({ embedding: { values: vector } }));
    expect((await provider.embedQuery('find code', signal(), 5000))[0]).toBe(1);
  });

  it('enforces a deadline even when fetch ignores cancellation and rejects new work until settlement', async () => {
    vi.useFakeTimers();
    try {
      let settle!: (response: Response) => void;
      let dispatched!: () => void;
      const started = new Promise<void>((resolve) => {
        dispatched = resolve;
      });
      const pending = new Promise<Response>((resolve) => {
        settle = resolve;
      });
      const fetchImpl = vi.fn<typeof fetch>().mockImplementation(() => {
        dispatched();
        return pending;
      });
      const provider = createGeminiEmbeddingProvider({
        enabled: true,
        apiKey: 'synthetic-key',
        fetchImpl,
        reserveVector: reserved,
      });
      const work = provider.embedQuery('find code', signal(), 5000);
      const rejection = expect(work).rejects.toThrow('timeout');
      await started;
      await vi.advanceTimersByTimeAsync(5000);
      await rejection;
      await expect(provider.embedQuery('find code', signal(), 5000)).rejects.toThrow('busy');
      settle(jsonResponse({ embedding: { values: vector } }));
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects invalid UTF-8 and oversized decoded response bodies', async () => {
    const headers = { 'content-type': 'application/json' };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(new Uint8Array([0xff]), { headers }))
      .mockResolvedValueOnce(new Response('x'.repeat(512 * 1024 + 1), { headers }));
    const provider = createGeminiEmbeddingProvider({
      enabled: true,
      apiKey: 'synthetic-key',
      fetchImpl,
      reserveVector: reserved,
    });
    await expect(provider.embedQuery('find code', signal(), 5000)).rejects.toThrow(
      'invalid_response',
    );
    await expect(provider.embedQuery('find code', signal(), 5000)).rejects.toThrow(
      'invalid_response',
    );
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
  it('blocks document and query charges during upstream cooldown and permits explicit work after expiry', async () => {
    vi.useFakeTimers();
    try {
      const reserveVector = vi.fn(reserved);
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response('private diagnostic', { status: 429, headers: { 'retry-after': '90' } }),
        )
        .mockResolvedValueOnce(jsonResponse({ embedding: { values: vector } }));
      const provider = createGeminiEmbeddingProvider({
        enabled: true,
        apiKey: 'synthetic-key',
        fetchImpl,
        reserveVector,
      });
      await expect(provider.embedDocuments(['a', 'b'], signal(), 5000)).rejects.toMatchObject({
        code: 'provider_quota',
        retryAfterSec: 90,
      });
      await expect(provider.embedQuery('find code', signal(), 5000)).rejects.toMatchObject({
        code: 'provider_quota',
        retryAfterSec: 90,
      });
      await vi.advanceTimersByTimeAsync(89_000);
      await expect(provider.embedDocuments(['a'], signal(), 5000)).rejects.toMatchObject({
        code: 'provider_quota',
        retryAfterSec: 1,
      });
      expect(reserveVector).toHaveBeenCalledTimes(2);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect((await provider.embedQuery('find code', signal(), 5000))[0]).toBe(1);
      expect(reserveVector).toHaveBeenCalledTimes(3);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
  it('bounds malformed short and extended upstream retry guidance without retrying', async () => {
    vi.useFakeTimers();
    try {
      for (const [header, expected] of [
        ['invalid', 65],
        ['0', 65],
        ['999999999999999999999999', 86400],
        [new Date(Date.now() + 120000).toUTCString(), 120],
      ] as const) {
        const reserveVector = vi.fn(reserved);
        const fetchImpl = vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(
            new Response('private diagnostic', { status: 429, headers: { 'retry-after': header } }),
          );
        const provider = createGeminiEmbeddingProvider({
          enabled: true,
          apiKey: 'synthetic-key',
          fetchImpl,
          reserveVector,
        });
        await expect(provider.embedQuery('find code', signal(), 5000)).rejects.toMatchObject({
          code: 'provider_quota',
          retryAfterSec: expected,
        });
        await expect(provider.embedQuery('find code', signal(), 5000)).rejects.toMatchObject({
          code: 'provider_quota',
          retryAfterSec: expected,
        });
        expect(reserveVector).toHaveBeenCalledTimes(1);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
      }
    } finally {
      vi.useRealTimers();
    }
  });
  it('retains cooldown when a cancelled noncooperative dispatch returns rate limited', async () => {
    let settle!: (response: Response) => void;
    let dispatched!: () => void;
    const started = new Promise<void>((resolve) => {
      dispatched = resolve;
    });
    const pending = new Promise<Response>((resolve) => {
      settle = resolve;
    });
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(() => {
      dispatched();
      return pending;
    });
    const reserveVector = vi.fn(reserved);
    const provider = createGeminiEmbeddingProvider({
      enabled: true,
      apiKey: 'synthetic-key',
      fetchImpl,
      reserveVector,
    });
    const controller = new AbortController();
    const work = provider.embedQuery('find code', controller.signal, 5000);
    const rejection = expect(work).rejects.toThrow('cancelled');
    await started;
    controller.abort();
    await rejection;
    settle(new Response('private diagnostic', { status: 429 }));
    await provider.waitForIdle();
    await expect(provider.embedDocuments(['document'], signal(), 5000)).rejects.toMatchObject({
      code: 'provider_quota',
    });
    expect(reserveVector).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
