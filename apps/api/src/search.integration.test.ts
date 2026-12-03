import { randomBytes, randomUUID } from 'node:crypto';
import {
  buildPoolConfig,
  createDbClient,
  nodeEmbeddings,
  nodes,
  repositories,
  runMigrations,
  type DbClient,
} from '@archon/db';
import { loadEnv, searchResponseSchema } from '@archon/shared';
import { eq } from 'drizzle-orm';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EmbeddingFailure, createGeminiEmbeddingProvider } from './ai/embedding-provider.js';
import { createRiskReportAdmissionController } from './ai/risk-report-admission.js';
import { createSearchService } from './services/search-service.js';

const snapshot = { commitSha: 'a'.repeat(40), graphPersistedAt: '2026-12-03T00:00:00.000Z' };
const vector = (position: number) =>
  Array.from({ length: 768 }, (_, index) => (index === position ? 1 : 0));

describe('Phase 10 indexing and search (PostgreSQL integration)', () => {
  const name = `archon_search_${randomBytes(8).toString('hex')}`;
  let admin: Pool | undefined;
  let client: DbClient | undefined;
  let created = false;
  beforeAll(async () => {
    const env = loadEnv();
    admin = new Pool(buildPoolConfig({ databaseUrl: env.DATABASE_URL, max: 1 }));
    await admin.query(`CREATE DATABASE "${name}"`);
    created = true;
    const url = new URL(env.DATABASE_URL);
    url.pathname = `/${name}`;
    client = createDbClient({ databaseUrl: url.toString() });
    await runMigrations(client.db);
  });
  afterAll(async () => {
    try {
      await client?.close();
    } finally {
      try {
        if (created) await admin?.query(`DROP DATABASE "${name}"`);
      } finally {
        await admin?.end();
      }
    }
  });
  it('indexes bounded resumable slices without duplicate provider calls and retrieves isolated keyword semantic and hybrid results with fallback', async () => {
    if (client === undefined) throw new Error('Missing search test database.');
    const db = client.db;
    const repoId = randomUUID();
    const otherRepoId = randomUUID();
    const repository = {
      githubUrl: 'https://github.com/acme/search',
      owner: 'acme',
      defaultBranch: 'main',
      commitSha: snapshot.commitSha,
      status: 'ready' as const,
      graphProvenanceVersion: 1,
      graphPersistedAt: new Date(snapshot.graphPersistedAt),
    };
    await db.insert(repositories).values([
      { ...repository, id: repoId, name: 'search' },
      { ...repository, id: otherRepoId, name: 'foreign' },
    ]);
    const files = Array.from({ length: 34 }, (_, i) => {
      const name = i === 0 ? 'persistence.ts' : `ordinary-${i}.ts`;
      return {
        id: randomUUID(),
        repoId,
        nodeType: 'file' as const,
        name,
        qualifiedName: `file:src/${name}`,
        filePath: `src/${name}`,
        startLine: 1,
        endLine: 1,
        contentHash: 'a'.repeat(64),
        snippet: i === 0 ? 'export const persistence = true;' : 'export const ordinary = true;',
        snippetStartLine: 1,
        snippetEndLine: 1,
        snippetTruncated: false,
      };
    });
    const target = files[0];
    if (target === undefined) throw new Error('Missing target.');
    const foreign = { ...target, id: randomUUID(), repoId: otherRepoId };
    await db.insert(nodes).values([...files, foreign]);
    const provider = {
      embedDocuments: vi.fn((texts: readonly string[]) =>
        Promise.resolve(texts.map((text) => vector(text.includes('persistence') ? 0 : 1))),
      ),
      embedQuery: vi.fn(() => Promise.resolve(vector(0))),
      waitForIdle: () => Promise.resolve(),
    };
    const makeService = (enabled: boolean) =>
      createSearchService({
        db,
        enabled,
        provider,
        indexAdmission: createRiskReportAdmissionController({ maxConcurrent: 1 }),
        readAdmission: createRiskReportAdmissionController({ maxConcurrent: 2 }),
      });
    const service = makeService(true);
    const signal = new AbortController().signal;
    expect((await service.status(repoId, signal)).indexedNodes).toBe(0);
    const identity = { ...snapshot, repoId };
    const first = await service.index(identity, signal);
    expect(first).toMatchObject({ indexedNodes: 32, totalNodes: 34, status: 'degraded' });
    const second = await service.index(identity, signal);
    expect(second).toMatchObject({ indexedNodes: 34, totalNodes: 34, status: 'ready' });
    expect(provider.embedDocuments).toHaveBeenCalledTimes(5);
    expect(provider.embedDocuments.mock.calls.flatMap(([texts]) => texts)).toHaveLength(34);
    await service.index(identity, signal);
    expect(provider.embedDocuments).toHaveBeenCalledTimes(5);
    await service.index({ ...snapshot, repoId: otherRepoId }, signal);
    const query = { ...snapshot, query: 'persistence', limit: 5 };
    for (const mode of ['keyword', 'semantic', 'hybrid'] as const) {
      const result = searchResponseSchema.parse(
        await service.search(repoId, { ...query, mode }, signal),
      );
      expect(result.mode).toBe(mode);
      expect(result.results[0]?.id).toBe(target.id);
      expect(result.results.some((row) => row.id === foreign.id)).toBe(false);
      expect(result.fallbackReason).toBeNull();
    }
    provider.embedQuery.mockRejectedValueOnce(new EmbeddingFailure('quota'));
    const fallback = await service.search(repoId, { ...query, mode: 'hybrid' }, signal);
    expect(fallback).toMatchObject({ mode: 'keyword', fallbackReason: 'provider_unavailable' });
    expect(fallback.results[0]?.id).toBe(target.id);
    const called = provider.embedQuery.mock.calls.length;
    const disabled = makeService(false);
    expect(await disabled.search(repoId, { ...query, mode: 'semantic' }, signal)).toMatchObject({
      mode: 'keyword',
      fallbackReason: 'disabled',
    });
    await expect(disabled.index(identity, signal)).rejects.toThrow('disabled');
    await expect(
      service.search(repoId, { ...query, commitSha: 'b'.repeat(40), mode: 'hybrid' }, signal),
    ).rejects.toThrow('stale');
    expect(provider.embedQuery).toHaveBeenCalledTimes(called);
    expect(
      (await db.select().from(repositories).where(eq(repositories.id, repoId)))[0]?.status,
    ).toBe('ready');
    await db.delete(repositories).where(eq(repositories.id, repoId));
    expect(
      await db.select().from(nodeEmbeddings).where(eq(nodeEmbeddings.repoId, repoId)),
    ).toHaveLength(0);
    expect(
      await db.select().from(nodeEmbeddings).where(eq(nodeEmbeddings.repoId, otherRepoId)),
    ).toHaveLength(1);
  });
  it('preserves completed batches after upstream 429 and blocks further paid indexing and queries during cooldown', async () => {
    if (client === undefined) throw new Error('Missing search test database.');
    const db = client.db;
    const repoId = randomUUID();
    await db.insert(repositories).values({
      id: repoId,
      githubUrl: 'https://github.com/acme/cooldown',
      owner: 'acme',
      name: 'cooldown',
      defaultBranch: 'main',
      commitSha: snapshot.commitSha,
      status: 'ready',
      graphProvenanceVersion: 1,
      graphPersistedAt: new Date(snapshot.graphPersistedAt),
    });
    const files = Array.from({ length: 10 }, (_, i) => ({
      id: randomUUID(),
      repoId,
      nodeType: 'file' as const,
      name: `cache-${i}.ts`,
      qualifiedName: `file:src/cache-${i}.ts`,
      filePath: `src/cache-${i}.ts`,
      startLine: 1,
      endLine: 1,
      contentHash: 'a'.repeat(64),
      snippet: 'export const cache = true;',
      snippetStartLine: 1,
      snippetEndLine: 1,
      snippetTruncated: false,
    }));
    await db.insert(nodes).values(files);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ embeddings: Array.from({ length: 8 }, () => ({ values: vector(0) })) }),
          { headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(new Response('private diagnostic', { status: 429 }));
    const reserveVector = vi.fn(() => Promise.resolve());
    const provider = createGeminiEmbeddingProvider({
      enabled: true,
      apiKey: 'synthetic-key',
      fetchImpl,
      reserveVector,
    });
    const service = createSearchService({
      db,
      enabled: true,
      provider,
      indexAdmission: createRiskReportAdmissionController({ maxConcurrent: 1 }),
      readAdmission: createRiskReportAdmissionController({ maxConcurrent: 2 }),
    });
    const signal = new AbortController().signal;
    const identity = { ...snapshot, repoId };
    const first = await service.index(identity, signal);
    expect(first).toMatchObject({
      status: 'degraded',
      indexedNodes: 8,
      totalNodes: 10,
      providerRetryAfterSec: 65,
    });
    const before = await db.select().from(nodeEmbeddings).where(eq(nodeEmbeddings.repoId, repoId));
    expect(before).toHaveLength(8);
    const blocked = await service.index(identity, signal);
    expect(blocked).toMatchObject({ status: 'degraded', indexedNodes: 8, totalNodes: 10 });
    expect(blocked.providerRetryAfterSec).toBeGreaterThan(0);
    const query = { ...snapshot, query: 'cache', limit: 5 };
    const fallback = searchResponseSchema.parse(
      await service.search(repoId, { ...query, mode: 'semantic' }, signal),
    );
    expect(fallback).toMatchObject({ mode: 'keyword', fallbackReason: 'provider_rate_limited' });
    expect(fallback.index.providerRetryAfterSec).toBeGreaterThan(0);
    const keyword = await service.search(repoId, { ...query, mode: 'keyword' }, signal);
    expect(keyword.mode).toBe('keyword');
    expect(keyword.results).toHaveLength(5);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(reserveVector).toHaveBeenCalledTimes(10);
    const after = await db.select().from(nodeEmbeddings).where(eq(nodeEmbeddings.repoId, repoId));
    expect(after).toEqual(expect.arrayContaining(before));
    expect(after).toHaveLength(8);
    await db.delete(repositories).where(eq(repositories.id, repoId));
  });
});
