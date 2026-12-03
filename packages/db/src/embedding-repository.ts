import {
  EMBEDDING_INPUT_VERSION,
  EMBEDDING_MAX_BATCH_SIZE,
  EMBEDDING_MODEL,
  normalizeCanonicalUuid,
  normalizeEmbeddingVector,
} from '@archon/shared';
import { and, eq, inArray } from 'drizzle-orm';
import type { ArchonDatabase } from './client.js';
import { runBoundedTransaction } from './repository.js';
import { assertEmbeddingClaim } from './search-repository.js';
import { nodeEmbeddings, nodes, repositories } from './schema.js';

export interface WriteEmbeddingBatchInput {
  readonly repoId: string;
  readonly token: string;
  readonly graphPersistedAt: Date;
  readonly commitSha: string;
  readonly items: readonly {
    readonly nodeId: string;
    readonly contentHash: string;
    readonly inputHash: string;
    readonly embedding: readonly number[];
  }[];
}

/**
 * Snapshot-bound atomic write. Caller must supply the vector for the prepared input.
 * No graph publication or status transition is performed here. The durable lease fences every write.
 */
export async function writeEmbeddingBatch(
  db: ArchonDatabase,
  input: WriteEmbeddingBatchInput,
): Promise<void> {
  const repoId = normalizeCanonicalUuid(input.repoId);
  const snapshotMs = input.graphPersistedAt.getTime();
  const commitSha = input.commitSha;
  if (
    repoId === null ||
    normalizeCanonicalUuid(input.token) !== input.token ||
    !Number.isFinite(snapshotMs) ||
    !/^[a-f0-9]{40}$/.test(commitSha) ||
    input.items.length < 1 ||
    input.items.length > EMBEDDING_MAX_BATCH_SIZE
  ) {
    throw new Error('Invalid embedding batch.');
  }
  const ids = new Set<string>();
  const rows = input.items.map((item) => {
    const nodeId = normalizeCanonicalUuid(item.nodeId);
    if (
      nodeId === null ||
      ids.has(nodeId) ||
      !/^[a-f0-9]{64}$/.test(item.contentHash) ||
      !/^[a-f0-9]{64}$/.test(item.inputHash)
    ) {
      throw new Error('Invalid embedding batch.');
    }
    ids.add(nodeId);
    return {
      repoId,
      nodeId,
      graphPersistedAt: new Date(snapshotMs),
      contentHash: item.contentHash,
      inputHash: item.inputHash,
      model: EMBEDDING_MODEL,
      inputVersion: EMBEDDING_INPUT_VERSION,
      embedding: normalizeEmbeddingVector(item.embedding),
    };
  });
  await runBoundedTransaction(db, async (tx) => {
    const [repo] = await tx
      .select()
      .from(repositories)
      .where(eq(repositories.id, repoId))
      .for('update');
    if (repo === undefined) throw new Error('Embedding snapshot unavailable.');
    if (
      repo.status !== 'ready' ||
      repo.graphProvenanceVersion !== 1 ||
      repo.commitSha !== commitSha ||
      repo.graphPersistedAt?.getTime() !== snapshotMs ||
      (repo.expiresAt !== null && repo.expiresAt.getTime() <= Date.now())
    ) {
      throw new Error('Embedding snapshot unavailable.');
    }
    await assertEmbeddingClaim(tx, repoId, input.token);
    const confirmed = await tx
      .select({
        id: nodes.id,
        contentHash: nodes.contentHash,
        nodeType: nodes.nodeType,
        snippetStartLine: nodes.snippetStartLine,
        snippetEndLine: nodes.snippetEndLine,
        snippetTruncated: nodes.snippetTruncated,
      })
      .from(nodes)
      .where(and(eq(nodes.repoId, repoId), inArray(nodes.id, [...ids])))
      .orderBy(nodes.id)
      .for('update');
    const byId = new Map(confirmed.map((node) => [node.id, node]));
    for (const row of rows) {
      const node = byId.get(row.nodeId);
      if (node === undefined) throw new Error('Embedding node unavailable.');
      if (
        node.nodeType === 'folder' ||
        node.contentHash !== row.contentHash ||
        node.snippetStartLine === null ||
        node.snippetEndLine === null ||
        node.snippetTruncated === null
      ) {
        throw new Error('Embedding node unavailable.');
      }
    }
    for (const row of rows) {
      await tx
        .insert(nodeEmbeddings)
        .values(row)
        .onConflictDoUpdate({
          target: [nodeEmbeddings.repoId, nodeEmbeddings.nodeId],
          set: {
            graphPersistedAt: row.graphPersistedAt,
            contentHash: row.contentHash,
            inputHash: row.inputHash,
            model: row.model,
            inputVersion: row.inputVersion,
            embedding: row.embedding,
            createdAt: new Date(),
          },
        });
    }
  });
}
