import { randomUUID } from 'node:crypto';
import {
  EMBEDDING_INPUT_VERSION,
  EMBEDDING_MODEL,
  SEARCH_MAX_INDEX_NODES,
  normalizeEmbeddingVector,
  type EmbeddingStatusResponse,
  type SearchSnapshot,
  type SearchResult,
  type NodeType,
} from '@archon/shared';
import { and, asc, desc, eq, gt, ne, sql } from 'drizzle-orm';
import type { ArchonDatabase } from './client.js';
import { runBoundedTransaction, type ArchonTransaction } from './repository.js';
import {
  embeddingLeases,
  nodeEmbeddings,
  nodes,
  repositories,
  type RepositoryRecord,
  type EmbeddingStatus,
} from './schema.js';

export class SearchRepositoryError extends Error {
  constructor(
    readonly code: 'missing' | 'not_ready' | 'expired' | 'stale' | 'busy' | 'budget' | 'legacy',
  ) {
    super(`Search repository unavailable: ${code}.`);
    this.name = 'SearchRepositoryError';
  }
}
export interface SearchIdentity extends SearchSnapshot {
  readonly repoId: string;
}
export interface EmbeddingClaim extends SearchIdentity {
  readonly token: string;
}
const nonFolder = (repoId: string) => and(eq(nodes.repoId, repoId), ne(nodes.nodeType, 'folder'));

async function lockedRepo(
  tx: ArchonTransaction,
  repoId: string,
  snapshot?: SearchSnapshot,
  write = false,
): Promise<RepositoryRecord & { graphPersistedAt: Date }> {
  const [repo] = await tx
    .select()
    .from(repositories)
    .where(eq(repositories.id, repoId))
    .for(write ? 'update' : 'share');
  if (repo === undefined) throw new SearchRepositoryError('missing');
  if (repo.status !== 'ready' || repo.graphPersistedAt === null)
    throw new SearchRepositoryError('not_ready');
  if (repo.expiresAt !== null && repo.expiresAt.getTime() <= Date.now())
    throw new SearchRepositoryError('expired');
  if (
    snapshot !== undefined &&
    (repo.commitSha !== snapshot.commitSha ||
      repo.graphPersistedAt.toISOString() !== snapshot.graphPersistedAt)
  )
    throw new SearchRepositoryError('stale');
  return { ...repo, graphPersistedAt: repo.graphPersistedAt };
}

export async function assertEmbeddingClaim(
  tx: ArchonTransaction,
  repoId: string,
  token: string,
): Promise<void> {
  const [lease] = await tx
    .select({ token: embeddingLeases.token })
    .from(embeddingLeases)
    .where(
      and(
        eq(embeddingLeases.repoId, repoId),
        eq(embeddingLeases.token, token),
        gt(embeddingLeases.leaseUntil, sql`clock_timestamp()`),
      ),
    );
  if (lease === undefined) throw new SearchRepositoryError('stale');
}

export async function claimEmbeddingIndex(
  db: ArchonDatabase,
  identity: SearchIdentity,
): Promise<EmbeddingClaim> {
  return runBoundedTransaction(db, async (tx) => {
    const repo = await lockedRepo(tx, identity.repoId, identity, true);
    if (repo.graphProvenanceVersion !== 1) throw new SearchRepositoryError('legacy');
    const [active] = await tx
      .select({ token: embeddingLeases.token })
      .from(embeddingLeases)
      .where(
        and(
          eq(embeddingLeases.repoId, repo.id),
          gt(embeddingLeases.leaseUntil, sql`clock_timestamp()`),
        ),
      );
    if (active !== undefined) throw new SearchRepositoryError('busy');
    const token = randomUUID();
    const leaseUntil = sql`clock_timestamp() + interval '90 seconds'`;
    await tx
      .insert(embeddingLeases)
      .values({ repoId: repo.id, token, leaseUntil })
      .onConflictDoUpdate({ target: embeddingLeases.repoId, set: { token, leaseUntil } });
    await tx
      .update(repositories)
      .set({ embeddingStatus: 'processing' })
      .where(eq(repositories.id, repo.id));
    return { ...identity, token };
  });
}

export async function finishEmbeddingIndex(
  db: ArchonDatabase,
  claim: EmbeddingClaim,
  status: Exclude<EmbeddingStatus, 'processing' | 'pending'>,
): Promise<void> {
  await runBoundedTransaction(db, async (tx) => {
    await lockedRepo(tx, claim.repoId, claim, true);
    await assertEmbeddingClaim(tx, claim.repoId, claim.token);
    await tx
      .update(repositories)
      .set({ embeddingStatus: status })
      .where(eq(repositories.id, claim.repoId));
    await tx
      .delete(embeddingLeases)
      .where(and(eq(embeddingLeases.repoId, claim.repoId), eq(embeddingLeases.token, claim.token)));
  });
}

const matchingEmbedding = (repo: RepositoryRecord & { graphPersistedAt: Date }) =>
  and(
    eq(nodeEmbeddings.repoId, nodes.repoId),
    eq(nodeEmbeddings.nodeId, nodes.id),
    eq(nodeEmbeddings.graphPersistedAt, repo.graphPersistedAt),
    sql`${nodeEmbeddings.contentHash} = ${nodes.contentHash}`,
    sql`${repo.graphProvenanceVersion === 1}`,
    eq(nodeEmbeddings.model, EMBEDDING_MODEL),
    eq(nodeEmbeddings.inputVersion, EMBEDDING_INPUT_VERSION),
  );

export async function loadEmbeddingSources(db: ArchonDatabase, claim: EmbeddingClaim) {
  return runBoundedTransaction(db, async (tx) => {
    const repo = await lockedRepo(tx, claim.repoId, claim);
    await assertEmbeddingClaim(tx, claim.repoId, claim.token);
    // Never load unbounded or malformed oversized snippets from storage into the provider.
    const rows = await tx
      .select({
        id: nodes.id,
        nodeType: nodes.nodeType,
        filePath: sql<string>`case when octet_length(${nodes.filePath}) <= 4096 then ${nodes.filePath} else '' end`,
        qualifiedName: nodes.qualifiedName,
        contentHash: nodes.contentHash,
        snippet: sql<
          string | null
        >`case when octet_length(${nodes.snippet}) <= 32768 then ${nodes.snippet} else null end`,
        snippetStartLine: nodes.snippetStartLine,
        snippetEndLine: nodes.snippetEndLine,
        snippetTruncated: nodes.snippetTruncated,
        inputHash: nodeEmbeddings.inputHash,
      })
      .from(nodes)
      .leftJoin(nodeEmbeddings, matchingEmbedding(repo))
      .where(nonFolder(repo.id))
      .orderBy(asc(nodes.id))
      .limit(SEARCH_MAX_INDEX_NODES + 1);
    if (rows.length > SEARCH_MAX_INDEX_NODES) throw new SearchRepositoryError('budget');
    return rows;
  });
}

async function statusInTransaction(
  tx: ArchonTransaction,
  repo: RepositoryRecord & { graphPersistedAt: Date },
  enabled: boolean,
): Promise<EmbeddingStatusResponse> {
  const [counts] = await tx
    .select({
      totalNodes: sql<number>`count(*)::int`,
      indexedNodes: sql<number>`count(${nodeEmbeddings.nodeId})::int`,
    })
    .from(nodes)
    .leftJoin(nodeEmbeddings, matchingEmbedding(repo))
    .where(nonFolder(repo.id));
  if (counts === undefined) throw new SearchRepositoryError('stale');
  const [active] = await tx
    .select({ token: embeddingLeases.token })
    .from(embeddingLeases)
    .where(
      and(
        eq(embeddingLeases.repoId, repo.id),
        gt(embeddingLeases.leaseUntil, sql`clock_timestamp()`),
      ),
    );
  const status =
    (repo.embeddingStatus === 'processing' && active === undefined) ||
    (repo.embeddingStatus === 'ready' && counts.totalNodes !== counts.indexedNodes)
      ? 'degraded'
      : repo.embeddingStatus;
  return {
    repoId: repo.id,
    commitSha: repo.commitSha,
    graphPersistedAt: repo.graphPersistedAt.toISOString(),
    enabled,
    status,
    ...counts,
  };
}

export async function readEmbeddingStatus(
  db: ArchonDatabase,
  repoId: string,
  enabled: boolean,
): Promise<EmbeddingStatusResponse> {
  return runBoundedTransaction(db, async (tx) =>
    statusInTransaction(tx, await lockedRepo(tx, repoId), enabled),
  );
}

const metadata = {
  id: nodes.id,
  nodeType: nodes.nodeType,
  name: nodes.name,
  qualifiedName: nodes.qualifiedName,
  filePath: nodes.filePath,
  startLine: nodes.startLine,
  endLine: nodes.endLine,
};
type Metadata = Omit<SearchResult, 'keywordRank' | 'semanticRank'>;
function validMetadata(row: {
  id: string;
  nodeType: NodeType;
  name: string;
  qualifiedName: string;
  filePath: string;
  startLine: number | null;
  endLine: number | null;
}): Metadata {
  if (row.nodeType === 'folder' || row.startLine === null || row.endLine === null)
    throw new SearchRepositoryError('stale');
  return { ...row, nodeType: row.nodeType, startLine: row.startLine, endLine: row.endLine };
}

/** Fixed RRF constant, stable UUID tie break, no score masquerading as confidence. */
export function fuseSearchRanks(
  keyword: readonly Metadata[],
  semantic: readonly Metadata[],
  limit: number,
): SearchResult[] {
  const byId = new Map<string, SearchResult>();
  keyword.forEach((row, i) => {
    byId.set(row.id, { ...row, keywordRank: i + 1, semanticRank: null });
  });
  semantic.forEach((row, i) => {
    const prior = byId.get(row.id);
    byId.set(row.id, { ...row, keywordRank: prior?.keywordRank ?? null, semanticRank: i + 1 });
  });
  const score = (row: SearchResult) =>
    (row.keywordRank === null ? 0 : 1 / (60 + row.keywordRank)) +
    (row.semanticRank === null ? 0 : 1 / (60 + row.semanticRank));
  return [...byId.values()]
    .sort((a, b) => score(b) - score(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, limit);
}

export async function retrieveSearch(
  db: ArchonDatabase,
  identity: SearchIdentity,
  query: string,
  mode: 'keyword' | 'semantic' | 'hybrid',
  vector: readonly number[] | null,
  limit: number,
  enabled: boolean,
): Promise<{
  index: EmbeddingStatusResponse;
  mode: 'keyword' | 'semantic' | 'hybrid';
  results: SearchResult[];
}> {
  return runBoundedTransaction(db, async (tx) => {
    const repo = await lockedRepo(tx, identity.repoId, identity);
    const index = await statusInTransaction(tx, repo, enabled);
    if (index.totalNodes > 10000) throw new SearchRepositoryError('budget');
    const actualMode =
      mode !== 'keyword' &&
      (vector === null || index.indexedNodes === 0 || repo.graphProvenanceVersion !== 1)
        ? 'keyword'
        : mode;
    const terms = [...new Set(query.toLowerCase().split(/\s+/u).filter(Boolean))].slice(0, 12);
    if (terms.length === 0) throw new SearchRepositoryError('budget');
    const keywordScore = sql<number>`(${sql.join(
      terms.map(
        (term) =>
          sql`(case when strpos(lower(${nodes.name}), ${term}) > 0 then 4 else 0 end + case when strpos(lower(${nodes.filePath} || ' ' || ${nodes.qualifiedName}), ${term}) > 0 then 2 else 0 end + case when strpos(lower(left(${nodes.snippet}, 8192)), ${term}) > 0 then 1 else 0 end)`,
      ),
      sql` + `,
    )})`;
    const keyword =
      actualMode === 'semantic'
        ? []
        : (
            await tx
              .select(metadata)
              .from(nodes)
              .where(and(nonFolder(repo.id), sql`${keywordScore} > 0`))
              .orderBy(desc(keywordScore), asc(nodes.id))
              .limit(60)
          ).map(validMetadata);
    let semantic: Metadata[] = [];
    if (actualMode !== 'keyword' && vector !== null) {
      if (index.indexedNodes > SEARCH_MAX_INDEX_NODES) throw new SearchRepositoryError('budget');
      const literal = JSON.stringify(normalizeEmbeddingVector(vector));
      const distance = sql<number>`${nodeEmbeddings.embedding} <=> ${literal}::vector`;
      semantic = (
        await tx
          .select(metadata)
          .from(nodeEmbeddings)
          .innerJoin(nodes, matchingEmbedding(repo))
          .where(and(eq(nodeEmbeddings.repoId, repo.id), nonFolder(repo.id)))
          .orderBy(asc(distance), asc(nodes.id))
          .limit(60)
      ).map(validMetadata);
    }
    return { index, mode: actualMode, results: fuseSearchRanks(keyword, semantic, limit) };
  });
}
