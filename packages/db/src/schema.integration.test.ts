import { randomBytes, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadEnv } from '@archon/shared';
import { eq } from 'drizzle-orm';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildPoolConfig,
  createDbClient,
  sanitizeDatabaseTarget,
  type DbClient,
} from './client.js';
import { extractPgErrorInfo } from './errors.js';
import { writeEmbeddingBatch } from './embedding-repository.js';
import {
  claimEmbeddingIndex,
  finishEmbeddingIndex,
  readEmbeddingStatus,
} from './search-repository.js';
import { getMigrationsFolder, runMigrations } from './migrate.js';
import {
  MAX_QUALIFIED_NAME_UTF8_BYTES,
  edges,
  embeddingLeases,
  ingestionJobs,
  nodes,
  nodeEmbeddings,
  repositories,
} from './schema.js';

const PG_UNIQUE_VIOLATION = '23505';
const PG_CHECK_VIOLATION = '23514';
const PG_FK_VIOLATION = '23503';
const VALID_HASH = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

interface JournalFileShape {
  readonly version: string;
  readonly dialect: string;
  readonly entries: readonly {
    readonly idx: number;
    readonly version: string;
    readonly when: number;
    readonly tag: string;
    readonly breakpoints: boolean;
  }[];
}

function replaceDatabaseName(databaseUrl: string, newDbName: string): string {
  const parsed = new URL(databaseUrl);
  parsed.pathname = `/${newDbName}`;
  return parsed.toString();
}

async function expectPgError(
  operation: () => Promise<unknown>,
  expectedCode: string,
  expectedConstraint?: string,
): Promise<void> {
  let caught: unknown = null;
  try {
    await operation();
  } catch (err) {
    caught = err;
  }
  expect(caught).not.toBeNull();
  const info = extractPgErrorInfo(caught);
  expect(info.code).toBe(expectedCode);
  if (expectedConstraint !== undefined) {
    expect(info.constraint).toBe(expectedConstraint);
  }
}

async function createPhase4BaselineMigrationsDir(): Promise<string> {
  const realMigrationsDir = getMigrationsFolder();
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'archon-phase4-mig-'));
  const tempMetaDir = path.join(tempDir, 'meta');
  await mkdir(tempMetaDir, { recursive: true });

  await copyFile(
    path.join(realMigrationsDir, '0000_worthless_carmella_unuscione.sql'),
    path.join(tempDir, '0000_worthless_carmella_unuscione.sql'),
  );
  await copyFile(
    path.join(realMigrationsDir, 'meta', '0000_snapshot.json'),
    path.join(tempMetaDir, '0000_snapshot.json'),
  );

  const rawJournal = await readFile(path.join(realMigrationsDir, 'meta', '_journal.json'), 'utf8');
  const parsedJournal = JSON.parse(rawJournal) as JournalFileShape;
  const baselineEntry = parsedJournal.entries.find(
    (entry) => entry.idx === 0 && entry.tag === '0000_worthless_carmella_unuscione',
  );
  if (baselineEntry === undefined) {
    throw new Error('Missing migration 0000 journal entry.');
  }

  const baselineJournal: JournalFileShape = {
    version: parsedJournal.version,
    dialect: parsedJournal.dialect,
    entries: [baselineEntry],
  };
  await writeFile(
    path.join(tempMetaDir, '_journal.json'),
    `${JSON.stringify(baselineJournal, null, 2)}\n`,
    'utf8',
  );

  return tempDir;
}

async function createPhase5BaselineMigrationsDir(): Promise<string> {
  const realMigrationsDir = getMigrationsFolder();
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'archon-phase5-mig-'));
  const tempMetaDir = path.join(tempDir, 'meta');
  await mkdir(tempMetaDir, { recursive: true });

  await copyFile(
    path.join(realMigrationsDir, '0000_worthless_carmella_unuscione.sql'),
    path.join(tempDir, '0000_worthless_carmella_unuscione.sql'),
  );
  await copyFile(
    path.join(realMigrationsDir, '0001_faithful_molly_hayes.sql'),
    path.join(tempDir, '0001_faithful_molly_hayes.sql'),
  );
  await copyFile(
    path.join(realMigrationsDir, 'meta', '0000_snapshot.json'),
    path.join(tempMetaDir, '0000_snapshot.json'),
  );
  await copyFile(
    path.join(realMigrationsDir, 'meta', '0001_snapshot.json'),
    path.join(tempMetaDir, '0001_snapshot.json'),
  );

  const rawJournal = await readFile(path.join(realMigrationsDir, 'meta', '_journal.json'), 'utf8');
  const parsedJournal = JSON.parse(rawJournal) as JournalFileShape;
  const entry0 = parsedJournal.entries.find(
    (entry) => entry.idx === 0 && entry.tag === '0000_worthless_carmella_unuscione',
  );
  const entry1 = parsedJournal.entries.find(
    (entry) => entry.idx === 1 && entry.tag === '0001_faithful_molly_hayes',
  );
  if (entry0 === undefined || entry1 === undefined) {
    throw new Error('Missing migration 0000 or 0001 journal entries.');
  }

  const baselineJournal: JournalFileShape = {
    version: parsedJournal.version,
    dialect: parsedJournal.dialect,
    entries: [entry0, entry1],
  };
  await writeFile(
    path.join(tempMetaDir, '_journal.json'),
    `${JSON.stringify(baselineJournal, null, 2)}\n`,
    'utf8',
  );

  return tempDir;
}

describe('Graph schema and migrations (PostgreSQL integration)', () => {
  const suffix = randomBytes(6).toString('hex');
  const freshDbName = `archon_schema_fresh_${suffix}`;
  const upgradeDbName = `archon_schema_upgrade_${suffix}`;
  const upgrade0001DbName = `archon_schema_upgrade0001_${suffix}`;
  const createdDbNames: string[] = [];

  let baseDatabaseUrl = '';
  let adminPool: Pool | undefined;
  let freshClient: DbClient | undefined;
  let upgradeClient: DbClient | undefined;
  let upgrade0001Client: DbClient | undefined;
  let tempBaselineDir: string | undefined;
  let tempBaseline0001Dir: string | undefined;

  async function seedRepo(
    client: DbClient,
    overrides: Partial<typeof repositories.$inferInsert> = {},
  ): Promise<string> {
    const inserted = await client.db
      .insert(repositories)
      .values({
        githubUrl: 'https://github.com/acme/demo',
        owner: 'acme',
        name: `demo-${randomBytes(4).toString('hex')}`,
        defaultBranch: 'main',
        commitSha: randomBytes(20).toString('hex'),
        status: 'building_graph',
        ...overrides,
      })
      .returning({ id: repositories.id });

    const row = inserted[0];
    if (row === undefined) {
      throw new Error('Failed to insert test repository.');
    }
    return row.id;
  }

  beforeAll(async () => {
    const env = loadEnv();
    baseDatabaseUrl = env.DATABASE_URL;
    const target = sanitizeDatabaseTarget(baseDatabaseUrl);
    adminPool = new Pool(buildPoolConfig({ databaseUrl: baseDatabaseUrl, max: 2 }));

    try {
      await adminPool.query('SELECT 1');
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`PostgreSQL is unreachable at ${target}. Root cause: ${detail}`, {
        cause: err,
      });
    }

    await adminPool.query(`CREATE DATABASE "${freshDbName}"`);
    createdDbNames.push(freshDbName);
    freshClient = createDbClient({
      databaseUrl: replaceDatabaseName(baseDatabaseUrl, freshDbName),
      max: 5,
    });
    await runMigrations(freshClient.db);
  });

  afterAll(async () => {
    if (freshClient !== undefined) {
      await freshClient.close();
    }
    if (upgradeClient !== undefined) {
      await upgradeClient.close();
    }
    if (upgrade0001Client !== undefined) {
      await upgrade0001Client.close();
    }
    if (tempBaselineDir !== undefined) {
      await rm(tempBaselineDir, { recursive: true, force: true });
    }
    if (tempBaseline0001Dir !== undefined) {
      await rm(tempBaseline0001Dir, { recursive: true, force: true });
    }
    if (adminPool !== undefined) {
      try {
        // Wait for every isolated test database to drain before non-forced cleanup.
        for (const dbName of createdDbNames) {
          const disconnectDeadline = Date.now() + 5_000;

          for (;;) {
            const result = await adminPool.query<{ remaining: number }>(
              'SELECT COUNT(*)::int AS remaining FROM pg_stat_activity WHERE datname = $1',
              [dbName],
            );

            const remaining = result.rows[0]?.remaining;
            if (remaining === 0) {
              break;
            }

            if (remaining === undefined || Date.now() >= disconnectDeadline) {
              throw new Error('Test database connections did not drain before cleanup.');
            }

            await new Promise<void>((resolve) => {
              setTimeout(resolve, 25);
            });
          }

          await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}"`);
        }
      } finally {
        await adminPool.end();
      }
    }
  });

  it('upgrades a populated Phase 4 database cleanly, preserves historical rows, and repeats as a no-op', async () => {
    if (adminPool === undefined) {
      throw new Error('Expected initialized adminPool.');
    }

    await adminPool.query(`CREATE DATABASE "${upgradeDbName}"`);
    createdDbNames.push(upgradeDbName);
    upgradeClient = createDbClient({
      databaseUrl: replaceDatabaseName(baseDatabaseUrl, upgradeDbName),
      max: 3,
    });

    tempBaselineDir = await createPhase4BaselineMigrationsDir();
    await runMigrations(upgradeClient.db, tempBaselineDir);

    const migBefore = await upgradeClient.pool.query<{
      readonly hash: string;
      readonly created_at: string;
    }>('SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id ASC');
    expect(migBefore.rows).toHaveLength(1);
    const baselineHash = migBefore.rows[0]?.hash;
    expect(baselineHash).toBeDefined();

    // Populate genuine Phase 4 rows (ready + failed) using only Phase 4 columns
    const readyRepoId = randomUUID();
    const failedRepoId = randomUUID();
    const readyJobId = randomUUID();
    const failedJobId = randomUUID();

    await upgradeClient.pool.query(
      `INSERT INTO repositories
        (id, github_url, owner, name, default_branch, commit_sha, status, file_count, size_kb)
       VALUES
        ($1, 'https://github.com/acme/legacy-ready', 'acme', 'legacy-ready', 'main', $2, 'ready', 42, 500),
        ($3, 'https://github.com/acme/legacy-failed', 'acme', 'legacy-failed', 'main', $4, 'failed', 10, 120)`,
      [readyRepoId, 'a'.repeat(40), failedRepoId, 'b'.repeat(40)],
    );

    await upgradeClient.pool.query(
      `INSERT INTO ingestion_jobs
        (id, repo_id, stage, progress_pct, duration_ms, error_detail)
       VALUES
        ($1, $2, 'ready', 100, 1234, NULL),
        ($3, $4, 'failed', 20, 456, 'TARBALL_TIMEOUT')`,
      [readyJobId, readyRepoId, failedJobId, failedRepoId],
    );

    // Upgrade to full migration set (0000 through 0004).
    await runMigrations(upgradeClient.db);

    const migAfterUpgrade = await upgradeClient.pool.query<{
      readonly hash: string;
      readonly created_at: string;
    }>('SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id ASC');
    expect(migAfterUpgrade.rows).toHaveLength(5);
    expect(migAfterUpgrade.rows[0]?.hash).toBe(baselineHash);

    // Verify historical rows preserved with graph_persisted_at = NULL, graph_provenance_version = NULL, and attempt_generation = 0
    const [readyRepo] = await upgradeClient.db
      .select()
      .from(repositories)
      .where(eq(repositories.id, readyRepoId));
    expect(readyRepo?.status).toBe('ready');
    expect(readyRepo?.fileCount).toBe(42);
    expect(readyRepo?.graphPersistedAt).toBeNull();
    expect(readyRepo?.graphProvenanceVersion).toBeNull();

    const [failedRepo] = await upgradeClient.db
      .select()
      .from(repositories)
      .where(eq(repositories.id, failedRepoId));
    expect(failedRepo?.status).toBe('failed');
    expect(failedRepo?.graphPersistedAt).toBeNull();
    expect(failedRepo?.graphProvenanceVersion).toBeNull();

    const [readyJob] = await upgradeClient.db
      .select()
      .from(ingestionJobs)
      .where(eq(ingestionJobs.id, readyJobId));
    expect(readyJob?.stage).toBe('ready');
    expect(readyJob?.attemptGeneration).toBe(0);

    const [failedJob] = await upgradeClient.db
      .select()
      .from(ingestionJobs)
      .where(eq(ingestionJobs.id, failedJobId));
    expect(failedJob?.stage).toBe('failed');
    expect(failedJob?.errorDetail).toBe('TARBALL_TIMEOUT');
    expect(failedJob?.attemptGeneration).toBe(0);

    // Repeated migration-runner execution is a clean no-op
    await runMigrations(upgradeClient.db);
    const migAfterRepeat = await upgradeClient.pool.query<{ readonly id: number }>(
      'SELECT id FROM drizzle.__drizzle_migrations',
    );
    expect(migAfterRepeat.rows).toHaveLength(5);
  });

  it('accepts valid nodes, hierarchy, edges, Unicode, exact 2048B boundary, superseded status, and whole-repo cascade delete', async () => {
    if (freshClient === undefined) {
      throw new Error('Expected initialized freshClient.');
    }

    const repoA = await seedRepo(freshClient, {
      status: 'ready',
      graphPersistedAt: new Date('2026-11-27T10:00:00.000Z'),
    });
    const repoB = await seedRepo(freshClient, { status: 'building_graph' });

    // Verify superseded is valid on repositories and excluded from active partial unique index
    const sharedSha = 'c'.repeat(40);
    await seedRepo(freshClient, {
      owner: 'acme',
      name: 'superseded-demo',
      commitSha: sharedSha,
      status: 'superseded',
    });
    const replacementRepoId = await seedRepo(freshClient, {
      owner: 'acme',
      name: 'superseded-demo',
      commitSha: sharedSha,
      status: 'queued',
    });
    expect(replacementRepoId).toBeDefined();

    // Job for repoA to verify cascade deletion covers jobs too
    await freshClient.db.insert(ingestionJobs).values({
      repoId: repoA,
      stage: 'ready',
      progressPct: 100,
      attemptGeneration: 2,
    });

    const folderId = randomUUID();
    const file1Id = randomUUID();
    const file2Id = randomUUID();
    const classId = randomUUID();
    const fnId = randomUUID();
    const symId = randomUUID();
    const boundaryAsciiId = randomUUID();
    const boundaryUnicodeId = randomUUID();

    const exact2048Ascii = 'a'.repeat(MAX_QUALIFIED_NAME_UTF8_BYTES);
    // 512 * 4 UTF-8 bytes = 2048 UTF-8 bytes (1024 UTF-16 code units)
    const exact2048Rocket = '\u{1F680}'.repeat(512);
    expect(Buffer.byteLength(exact2048Ascii, 'utf8')).toBe(2048);
    expect(Buffer.byteLength(exact2048Rocket, 'utf8')).toBe(2048);

    await freshClient.db.insert(nodes).values([
      {
        id: folderId,
        repoId: repoA,
        nodeType: 'folder',
        name: 'src',
        qualifiedName: 'folder:src',
        filePath: 'src',
        parentNodeId: null,
        isExported: false,
        startLine: null,
        endLine: null,
        contentHash: null,
        snippet: null,
      },
      {
        id: file1Id,
        repoId: repoA,
        nodeType: 'file',
        name: 'helper.ts',
        qualifiedName: 'file:src/helper.ts',
        filePath: 'src/helper.ts',
        parentNodeId: folderId,
        isExported: false,
        startLine: 1,
        endLine: 10,
        contentHash: VALID_HASH,
        snippet: 'export function helper() { return "\u{1F680}"; }',
      },
      {
        id: file2Id,
        repoId: repoA,
        nodeType: 'file',
        name: 'index.ts',
        qualifiedName: 'file:src/index.ts',
        filePath: 'src/index.ts',
        parentNodeId: folderId,
        isExported: false,
        startLine: 1,
        endLine: 20,
        contentHash: VALID_HASH,
        snippet: '',
      },
      {
        id: classId,
        repoId: repoA,
        nodeType: 'class',
        name: 'Runner',
        qualifiedName: 'src/index.ts::class:Runner',
        filePath: 'src/index.ts',
        parentNodeId: file2Id,
        isExported: true,
        startLine: 2,
        endLine: 15,
        contentHash: VALID_HASH,
        snippet: 'export class Runner {}',
      },
      {
        id: fnId,
        repoId: repoA,
        nodeType: 'function',
        name: 'run',
        qualifiedName: 'src/index.ts::class:Runner::method:run',
        filePath: 'src/index.ts',
        parentNodeId: classId,
        isExported: false,
        startLine: 4,
        endLine: 12,
        contentHash: VALID_HASH,
        snippet: 'run() { return this.run(); }',
      },
      {
        id: symId,
        repoId: repoA,
        nodeType: 'symbol',
        name: 'Rocket\u{1F680}',
        qualifiedName: 'src/helper.ts::sym:Rocket\u{1F680}',
        filePath: 'src/helper.ts',
        parentNodeId: file1Id,
        isExported: true,
        startLine: 8,
        endLine: 8,
        contentHash: VALID_HASH,
        snippet: 'export const Rocket = "\u{1F680}";',
      },
      {
        id: boundaryAsciiId,
        repoId: repoA,
        nodeType: 'symbol',
        name: 'maxAscii',
        qualifiedName: exact2048Ascii,
        filePath: 'src/helper.ts',
        parentNodeId: file1Id,
        isExported: true,
        startLine: 9,
        endLine: 9,
        contentHash: VALID_HASH,
        snippet: 'export const maxAscii = 1;',
      },
      {
        id: boundaryUnicodeId,
        repoId: repoA,
        nodeType: 'symbol',
        name: 'maxUnicode',
        qualifiedName: exact2048Rocket,
        filePath: 'src/helper.ts',
        parentNodeId: file1Id,
        isExported: true,
        startLine: 10,
        endLine: 10,
        contentHash: VALID_HASH,
        snippet: 'export const maxUnicode = "\u{1F680}";',
      },
    ]);

    // Identical qualified_name in a different repository must succeed
    const repoBFolderId = randomUUID();
    await freshClient.db.insert(nodes).values({
      id: repoBFolderId,
      repoId: repoB,
      nodeType: 'folder',
      name: 'src',
      qualifiedName: 'folder:src',
      filePath: 'src',
      parentNodeId: null,
      isExported: false,
      startLine: null,
      endLine: null,
      contentHash: null,
      snippet: null,
    });

    // Valid IMPORTS, CALLS at different lines, and recursive CALLS
    await freshClient.db.insert(edges).values([
      {
        repoId: repoA,
        sourceNodeId: file2Id,
        targetNodeId: file1Id,
        edgeType: 'IMPORTS',
        callSiteLine: null,
        callSiteSnippet: null,
      },
      {
        repoId: repoA,
        sourceNodeId: fnId,
        targetNodeId: symId,
        edgeType: 'CALLS',
        callSiteLine: 5,
        callSiteSnippet: 'Rocket()',
      },
      {
        repoId: repoA,
        sourceNodeId: fnId,
        targetNodeId: symId,
        edgeType: 'CALLS',
        callSiteLine: 9,
        callSiteSnippet: 'Rocket()',
      },
      {
        repoId: repoA,
        sourceNodeId: fnId,
        targetNodeId: fnId,
        edgeType: 'CALLS',
        callSiteLine: 10,
        callSiteSnippet: 'this.run()',
      },
    ]);

    // Whole-repository cascade delete must remove jobs, edges, and multi-level node hierarchy
    await freshClient.db.delete(repositories).where(eq(repositories.id, repoA));

    expect(await freshClient.db.select().from(nodes).where(eq(nodes.repoId, repoA))).toHaveLength(
      0,
    );
    expect(await freshClient.db.select().from(edges).where(eq(edges.repoId, repoA))).toHaveLength(
      0,
    );
    expect(
      await freshClient.db.select().from(ingestionJobs).where(eq(ingestionJobs.repoId, repoA)),
    ).toHaveLength(0);

    // Repo B remains completely intact
    expect(await freshClient.db.select().from(nodes).where(eq(nodes.repoId, repoB))).toHaveLength(
      1,
    );
  });

  it('rejects all invalid repository, job, node, and edge states via PostgreSQL constraints', async () => {
    if (freshClient === undefined) {
      throw new Error('Expected initialized freshClient.');
    }
    const pool = freshClient.pool;
    const repoA = await seedRepo(freshClient, { status: 'building_graph' });
    const repoB = await seedRepo(freshClient, { status: 'building_graph' });

    const nodeA1 = randomUUID();
    const nodeA2 = randomUUID();
    const nodeB1 = randomUUID();

    await freshClient.db.insert(nodes).values([
      {
        id: nodeA1,
        repoId: repoA,
        nodeType: 'file',
        name: 'a1.ts',
        qualifiedName: 'file:a1.ts',
        filePath: 'a1.ts',
        parentNodeId: null,
        isExported: false,
        startLine: 1,
        endLine: 5,
        contentHash: VALID_HASH,
        snippet: 'export const a1 = 1;',
      },
      {
        id: nodeA2,
        repoId: repoA,
        nodeType: 'file',
        name: 'a2.ts',
        qualifiedName: 'file:a2.ts',
        filePath: 'a2.ts',
        parentNodeId: null,
        isExported: false,
        startLine: 1,
        endLine: 5,
        contentHash: VALID_HASH,
        snippet: 'export const a2 = 2;',
      },
      {
        id: nodeB1,
        repoId: repoB,
        nodeType: 'file',
        name: 'b1.ts',
        qualifiedName: 'file:b1.ts',
        filePath: 'b1.ts',
        parentNodeId: null,
        isExported: false,
        startLine: 1,
        endLine: 5,
        contentHash: VALID_HASH,
        snippet: 'export const b1 = 1;',
      },
    ]);

    // 1. Published timestamp on non-ready repository
    for (const nonReadyStatus of ['queued', 'building_graph', 'failed', 'superseded']) {
      await expectPgError(
        () =>
          pool.query(
            `INSERT INTO repositories
              (github_url, owner, name, default_branch, commit_sha, status, graph_persisted_at)
             VALUES ('https://github.com/acme/bad', 'acme', $1, 'main', $2, $3, now())`,
            [`bad-${nonReadyStatus}`, randomBytes(20).toString('hex'), nonReadyStatus],
          ),
        PG_CHECK_VIOLATION,
        'repositories_graph_persisted_at_check',
      );
    }

    // 2. Superseded is NOT permitted as an ingestion_jobs.stage
    await expectPgError(
      () =>
        pool.query(
          `INSERT INTO ingestion_jobs (repo_id, stage, progress_pct) VALUES ($1, 'superseded', 100)`,
          [repoA],
        ),
      PG_CHECK_VIOLATION,
      'ingestion_jobs_stage_check',
    );

    // 3. Negative attempt_generation
    await expectPgError(
      () =>
        pool.query(
          `INSERT INTO ingestion_jobs (repo_id, stage, progress_pct, attempt_generation)
           VALUES ($1, 'queued', 0, -1)`,
          [repoA],
        ),
      PG_CHECK_VIOLATION,
      'ingestion_jobs_attempt_generation_check',
    );

    // 4. Duplicate qualified_name within one repository
    await expectPgError(
      () =>
        pool.query(
          `INSERT INTO nodes
            (repo_id, node_type, name, qualified_name, file_path, is_exported, start_line, end_line, content_hash, snippet)
           VALUES ($1, 'file', 'dup.ts', 'file:a1.ts', 'dup.ts', false, 1, 1, $2, '')`,
          [repoA, VALID_HASH],
        ),
      PG_UNIQUE_VIOLATION,
      'nodes_repo_id_qualified_name_unique',
    );

    // 5. Empty qualified_name and qualified_name > 2048 UTF-8 bytes (ASCII + multi-byte)
    await expectPgError(
      () =>
        pool.query(
          `INSERT INTO nodes
            (repo_id, node_type, name, qualified_name, file_path, is_exported, start_line, end_line, content_hash, snippet)
           VALUES ($1, 'file', 'empty.ts', '', 'empty.ts', false, 1, 1, $2, '')`,
          [repoA, VALID_HASH],
        ),
      PG_CHECK_VIOLATION,
      'nodes_qualified_name_check',
    );

    for (const oversizedQn of ['a'.repeat(2049), '\u{1F680}'.repeat(513)]) {
      await expectPgError(
        () =>
          pool.query(
            `INSERT INTO nodes
              (repo_id, node_type, name, qualified_name, file_path, is_exported, start_line, end_line, content_hash, snippet)
             VALUES ($1, 'symbol', 'big', $2, 'a1.ts', true, 1, 1, $3, 'x')`,
            [repoA, oversizedQn, VALID_HASH],
          ),
        PG_CHECK_VIOLATION,
        'nodes_qualified_name_check',
      );
    }

    // 6. Invalid node_type and edge_type
    await expectPgError(
      () =>
        pool.query(
          `INSERT INTO nodes
            (repo_id, node_type, name, qualified_name, file_path, is_exported, start_line, end_line, content_hash, snippet)
           VALUES ($1, 'module', 'm', 'mod:m', 'm.ts', false, 1, 1, $2, 'x')`,
          [repoA, VALID_HASH],
        ),
      PG_CHECK_VIOLATION,
      'nodes_node_type_check',
    );

    // Unsupported edge types violate both CHECKs; PostgreSQL evaluates CHECKs
    // in name order, so the new provenance CHECK rejects this row first.
    await expectPgError(
      () =>
        pool.query(
          `INSERT INTO edges (repo_id, source_node_id, target_node_id, edge_type)
           VALUES ($1, $2, $3, 'EXTENDS')`,
          [repoA, nodeA1, nodeA2],
        ),
      PG_CHECK_VIOLATION,
      'edges_call_site_provenance_check',
    );

    // 7. Invalid folder metadata (exported, start_line, end_line, content_hash, snippet)
    const invalidFolderCases: readonly (readonly [
      boolean,
      number | null,
      number | null,
      string | null,
      string | null,
    ])[] = [
      [true, null, null, null, null],
      [false, 1, null, null, null],
      [false, null, 1, null, null],
      [false, null, null, VALID_HASH, null],
      [false, null, null, null, ''],
    ];
    for (let i = 0; i < invalidFolderCases.length; i += 1) {
      const tuple = invalidFolderCases[i];
      if (tuple === undefined) {
        continue;
      }
      await expectPgError(
        () =>
          pool.query(
            `INSERT INTO nodes
              (repo_id, node_type, name, qualified_name, file_path, is_exported, start_line, end_line, content_hash, snippet)
             VALUES ($1, 'folder', 'bad', $2, 'bad', $3, $4, $5, $6, $7)`,
            [repoA, `folder:bad-${String(i)}`, tuple[0], tuple[1], tuple[2], tuple[3], tuple[4]],
          ),
        PG_CHECK_VIOLATION,
        'nodes_folder_metadata_check',
      );
    }

    // 8. Missing non-folder metadata, invalid line ranges, and invalid content hashes
    const invalidNonFolderCases: readonly (readonly [
      number | null,
      number | null,
      string | null,
      string | null,
    ])[] = [
      [null, 5, VALID_HASH, 'x'],
      [1, null, VALID_HASH, 'x'],
      [1, 5, null, 'x'],
      [1, 5, VALID_HASH, null],
      [0, 5, VALID_HASH, 'x'],
      [5, 4, VALID_HASH, 'x'],
      [1, 5, 'A'.repeat(64), 'x'],
      [1, 5, 'a'.repeat(63), 'x'],
      [1, 5, 'g'.repeat(64), 'x'],
    ];
    for (let i = 0; i < invalidNonFolderCases.length; i += 1) {
      const tuple = invalidNonFolderCases[i];
      if (tuple === undefined) {
        continue;
      }
      await expectPgError(
        () =>
          pool.query(
            `INSERT INTO nodes
              (repo_id, node_type, name, qualified_name, file_path, is_exported, start_line, end_line, content_hash, snippet)
             VALUES ($1, 'function', 'badFn', $2, 'a1.ts', false, $3, $4, $5, $6)`,
            [repoA, `a1.ts::fn:bad-${String(i)}`, tuple[0], tuple[1], tuple[2], tuple[3]],
          ),
        PG_CHECK_VIOLATION,
        'nodes_non_folder_metadata_check',
      );
    }

    // 9. Self-parenting
    const selfId = randomUUID();
    await expectPgError(
      () =>
        pool.query(
          `INSERT INTO nodes
            (id, repo_id, node_type, name, qualified_name, file_path, parent_node_id, is_exported)
           VALUES ($1, $2, 'folder', 'self', 'folder:self', 'self', $1, false)`,
          [selfId, repoA],
        ),
      PG_CHECK_VIOLATION,
      'nodes_no_self_parent_check',
    );

    // 10. Cross-repository parent relationship
    await expectPgError(
      () =>
        pool.query(
          `INSERT INTO nodes
            (repo_id, node_type, name, qualified_name, file_path, parent_node_id, is_exported, start_line, end_line, content_hash, snippet)
           VALUES ($1, 'file', 'cross.ts', 'file:cross.ts', 'cross.ts', $2, false, 1, 1, $3, 'x')`,
          [repoA, nodeB1, VALID_HASH],
        ),
      PG_FK_VIOLATION,
      'nodes_repo_parent_fk',
    );

    // 11. Cross-repository source and target endpoints (tested independently)
    await expectPgError(
      () =>
        pool.query(
          `INSERT INTO edges (repo_id, source_node_id, target_node_id, edge_type)
           VALUES ($1, $2, $3, 'IMPORTS')`,
          [repoA, nodeB1, nodeA1],
        ),
      PG_FK_VIOLATION,
      'edges_repo_source_node_fk',
    );

    await expectPgError(
      () =>
        pool.query(
          `INSERT INTO edges (repo_id, source_node_id, target_node_id, edge_type)
           VALUES ($1, $2, $3, 'IMPORTS')`,
          [repoA, nodeA1, nodeB1],
        ),
      PG_FK_VIOLATION,
      'edges_repo_target_node_fk',
    );

    // 12. IMPORTS invalid metadata, self-IMPORTS, and duplicate IMPORTS
    await expectPgError(
      () =>
        pool.query(
          `INSERT INTO edges (repo_id, source_node_id, target_node_id, edge_type, call_site_line)
           VALUES ($1, $2, $3, 'IMPORTS', 1)`,
          [repoA, nodeA1, nodeA2],
        ),
      PG_CHECK_VIOLATION,
      'edges_imports_metadata_check',
    );

    await expectPgError(
      () =>
        pool.query(
          `INSERT INTO edges (repo_id, source_node_id, target_node_id, edge_type, call_site_snippet)
           VALUES ($1, $2, $3, 'IMPORTS', 'import x')`,
          [repoA, nodeA1, nodeA2],
        ),
      PG_CHECK_VIOLATION,
      'edges_imports_metadata_check',
    );

    await expectPgError(
      () =>
        pool.query(
          `INSERT INTO edges (repo_id, source_node_id, target_node_id, edge_type)
           VALUES ($1, $2, $2, 'IMPORTS')`,
          [repoA, nodeA1],
        ),
      PG_CHECK_VIOLATION,
      'edges_imports_metadata_check',
    );

    await pool.query(
      `INSERT INTO edges (repo_id, source_node_id, target_node_id, edge_type)
       VALUES ($1, $2, $3, 'IMPORTS')`,
      [repoA, nodeA1, nodeA2],
    );
    await expectPgError(
      () =>
        pool.query(
          `INSERT INTO edges (repo_id, source_node_id, target_node_id, edge_type)
           VALUES ($1, $2, $3, 'IMPORTS')`,
          [repoA, nodeA1, nodeA2],
        ),
      PG_UNIQUE_VIOLATION,
      'idx_edges_unique_imports',
    );

    // 13. CALLS with NULL line, nonpositive line, NULL snippet, and duplicate same-line CALLS
    await expectPgError(
      () =>
        pool.query(
          `INSERT INTO edges (repo_id, source_node_id, target_node_id, edge_type, call_site_line, call_site_snippet)
           VALUES ($1, $2, $3, 'CALLS', NULL, 'fn()')`,
          [repoA, nodeA1, nodeA2],
        ),
      PG_CHECK_VIOLATION,
      'edges_calls_metadata_check',
    );

    await expectPgError(
      () =>
        pool.query(
          `INSERT INTO edges (repo_id, source_node_id, target_node_id, edge_type, call_site_line, call_site_snippet)
           VALUES ($1, $2, $3, 'CALLS', 0, 'fn()')`,
          [repoA, nodeA1, nodeA2],
        ),
      PG_CHECK_VIOLATION,
      'edges_calls_metadata_check',
    );

    await expectPgError(
      () =>
        pool.query(
          `INSERT INTO edges (repo_id, source_node_id, target_node_id, edge_type, call_site_line, call_site_snippet)
           VALUES ($1, $2, $3, 'CALLS', 3, NULL)`,
          [repoA, nodeA1, nodeA2],
        ),
      PG_CHECK_VIOLATION,
      'edges_calls_metadata_check',
    );

    await pool.query(
      `INSERT INTO edges (repo_id, source_node_id, target_node_id, edge_type, call_site_line, call_site_snippet)
       VALUES ($1, $2, $3, 'CALLS', 7, 'a2()')`,
      [repoA, nodeA1, nodeA2],
    );
    await expectPgError(
      () =>
        pool.query(
          `INSERT INTO edges (repo_id, source_node_id, target_node_id, edge_type, call_site_line, call_site_snippet)
           VALUES ($1, $2, $3, 'CALLS', 7, 'a2()')`,
          [repoA, nodeA1, nodeA2],
        ),
      PG_UNIQUE_VIOLATION,
      'idx_edges_unique_calls',
    );
  });

  // Historical test identity is retained; the complete migration chain now has four entries.
  it('applies all three migrations on a fresh database with exact provenance columns, nullability, no defaults, and preserved constraints/indexes (Batch 7.3A.2a)', async () => {
    if (freshClient === undefined) {
      throw new Error('Expected initialized freshClient.');
    }

    const migRows = await freshClient.pool.query<{ readonly id: number }>(
      'SELECT id FROM drizzle.__drizzle_migrations ORDER BY id ASC',
    );
    expect(migRows.rows).toHaveLength(5);

    const colRes = await freshClient.pool.query<{
      readonly table_name: string;
      readonly column_name: string;
      readonly data_type: string;
      readonly is_nullable: string;
      readonly column_default: string | null;
    }>(
      `SELECT table_name, column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND (
           (table_name = 'repositories' AND column_name = 'graph_provenance_version')
           OR (table_name = 'nodes' AND column_name IN ('snippet_start_line', 'snippet_end_line', 'snippet_truncated'))
           OR (table_name = 'edges' AND column_name IN ('call_site_snippet_start_line', 'call_site_snippet_end_line', 'call_site_snippet_truncated'))
         )
       ORDER BY table_name ASC, column_name ASC`,
    );

    expect(colRes.rows).toEqual([
      {
        table_name: 'edges',
        column_name: 'call_site_snippet_end_line',
        data_type: 'integer',
        is_nullable: 'YES',
        column_default: null,
      },
      {
        table_name: 'edges',
        column_name: 'call_site_snippet_start_line',
        data_type: 'integer',
        is_nullable: 'YES',
        column_default: null,
      },
      {
        table_name: 'edges',
        column_name: 'call_site_snippet_truncated',
        data_type: 'boolean',
        is_nullable: 'YES',
        column_default: null,
      },
      {
        table_name: 'nodes',
        column_name: 'snippet_end_line',
        data_type: 'integer',
        is_nullable: 'YES',
        column_default: null,
      },
      {
        table_name: 'nodes',
        column_name: 'snippet_start_line',
        data_type: 'integer',
        is_nullable: 'YES',
        column_default: null,
      },
      {
        table_name: 'nodes',
        column_name: 'snippet_truncated',
        data_type: 'boolean',
        is_nullable: 'YES',
        column_default: null,
      },
      {
        table_name: 'repositories',
        column_name: 'graph_provenance_version',
        data_type: 'integer',
        is_nullable: 'YES',
        column_default: null,
      },
    ]);

    const conRes = await freshClient.pool.query<{ readonly conname: string }>(
      `SELECT conname
       FROM pg_constraint c
       JOIN pg_namespace n ON n.oid = c.connamespace
       WHERE n.nspname = 'public' AND c.contype = 'c'
       ORDER BY conname ASC`,
    );
    const checkNames = new Set(conRes.rows.map((r) => r.conname));
    for (const expectedCheck of [
      'repositories_status_check',
      'repositories_embedding_status_check',
      'repositories_graph_persisted_at_check',
      'repositories_graph_provenance_version_check',
      'ingestion_jobs_stage_check',
      'ingestion_jobs_progress_pct_check',
      'ingestion_jobs_attempt_generation_check',
      'nodes_node_type_check',
      'nodes_qualified_name_check',
      'nodes_no_self_parent_check',
      'nodes_folder_metadata_check',
      'nodes_non_folder_metadata_check',
      'nodes_snippet_provenance_check',
      'edges_edge_type_check',
      'edges_imports_metadata_check',
      'edges_calls_metadata_check',
      'edges_call_site_provenance_check',
    ]) {
      expect(checkNames.has(expectedCheck), `Missing CHECK constraint ${expectedCheck}`).toBe(true);
    }

    const fkRes = await freshClient.pool.query<{ readonly conname: string }>(
      `SELECT conname
       FROM pg_constraint c
       JOIN pg_namespace n ON n.oid = c.connamespace
       WHERE n.nspname = 'public' AND c.contype = 'f'
       ORDER BY conname ASC`,
    );
    expect(fkRes.rows.map((r) => r.conname)).toEqual([
      'edges_repo_id_repositories_id_fk',
      'edges_repo_source_node_fk',
      'edges_repo_target_node_fk',
      'embedding_leases_repo_id_repositories_id_fk',
      'ingestion_jobs_repo_id_repositories_id_fk',
      'node_embeddings_repo_node_fk',
      'nodes_repo_id_repositories_id_fk',
      'nodes_repo_parent_fk',
    ]);

    const idxRes = await freshClient.pool.query<{ readonly indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' ORDER BY indexname ASC`,
    );
    const indexNames = new Set(idxRes.rows.map((r) => r.indexname));
    for (const expectedIdx of [
      'idx_repos_active_owner_name_sha',
      'idx_ingestion_jobs_repo_created',
      'idx_nodes_repo_parent',
      'idx_nodes_repo_type',
      'idx_edges_unique_imports',
      'idx_edges_unique_calls',
      'idx_edges_reverse_lookup',
      'idx_edges_forward_lookup',
    ]) {
      expect(indexNames.has(expectedIdx), `Missing index ${expectedIdx}`).toBe(true);
    }
  });

  it('upgrades a genuinely populated 0001 baseline to 0002, preserves all historical rows verbatim with NULL provenance, and repeats as a no-op (Batch 7.3A.2a)', async () => {
    if (adminPool === undefined) {
      throw new Error('Expected initialized adminPool.');
    }

    await adminPool.query(`CREATE DATABASE "${upgrade0001DbName}"`);
    createdDbNames.push(upgrade0001DbName);
    upgrade0001Client = createDbClient({
      databaseUrl: replaceDatabaseName(baseDatabaseUrl, upgrade0001DbName),
      max: 3,
    });

    tempBaseline0001Dir = await createPhase5BaselineMigrationsDir();
    await runMigrations(upgrade0001Client.db, tempBaseline0001Dir);

    const migBefore = await upgrade0001Client.pool.query<{
      readonly hash: string;
      readonly created_at: string;
    }>('SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id ASC');
    expect(migBefore.rows).toHaveLength(2);

    // Seed genuine historical 0001 rows via raw SQL (never current whole-table Drizzle inserts)
    const nonEmptyRepoId = randomUUID();
    const emptyRepoId = randomUUID();
    const nonEmptyJobId = randomUUID();
    const emptyJobId = randomUUID();
    const folderId = randomUUID();
    const fileAId = randomUUID();
    const fileBId = randomUUID();
    const fnRunId = randomUUID();
    const fnHelperId = randomUUID();
    const impEdgeId = randomUUID();
    const callEdgeId = randomUUID();

    const fileASnippet = 'export function run() {\n  return helper("🚀");\n}\n';
    const fileBSnippet = 'export function helper(tag: string) {\n  return tag;\n}';
    const callSnippet = 'export function run() {\n  return helper("🚀");\n}';

    await upgrade0001Client.pool.query(
      `INSERT INTO repositories
        (id, github_url, owner, name, default_branch, commit_sha, status, embedding_status, is_sample, file_count, skipped_files_count, size_kb, graph_persisted_at, expires_at, created_at, updated_at)
       VALUES
        ($1, 'https://github.com/acme/p5-graph', 'acme', 'p5-graph', 'main', $2, 'ready', 'pending', false, 2, 1, 250, '2026-11-27T12:00:00.000Z', '2026-12-04T12:00:00.000Z', '2026-11-27T11:55:00.000Z', '2026-11-27T12:00:00.000Z'),
        ($3, 'https://github.com/acme/p5-empty', 'acme', 'p5-empty', 'main', $4, 'ready', 'pending', true, 0, 3, 12, '2026-11-27T12:05:00.000Z', NULL, '2026-11-27T12:05:00.000Z', '2026-11-27T12:05:00.000Z')`,
      [nonEmptyRepoId, 'd'.repeat(40), emptyRepoId, 'e'.repeat(40)],
    );

    await upgrade0001Client.pool.query(
      `INSERT INTO ingestion_jobs
        (id, repo_id, bullmq_job_id, stage, progress_pct, attempt_generation, started_at, finished_at, duration_ms, error_detail, created_at)
       VALUES
        ($1, $2, $1::uuid::text, 'ready', 100, 2, '2026-11-27T11:56:00.000Z', '2026-11-27T12:00:00.000Z', 240000, NULL, '2026-11-27T11:55:00.000Z'),
        ($3, $4, NULL, 'ready', 100, 0, '2026-11-27T12:05:00.000Z', '2026-11-27T12:05:00.000Z', 0, NULL, '2026-11-27T12:05:00.000Z')`,
      [nonEmptyJobId, nonEmptyRepoId, emptyJobId, emptyRepoId],
    );

    await upgrade0001Client.pool.query(
      `INSERT INTO nodes
        (id, repo_id, node_type, name, qualified_name, file_path, parent_node_id, is_exported, start_line, end_line, content_hash, snippet)
       VALUES
        ($1, $2, 'folder', 'src', 'folder:src', 'src', NULL, false, NULL, NULL, NULL, NULL),
        ($3, $2, 'file', 'a.ts', 'file:src/a.ts', 'src/a.ts', $1, false, 1, 4, $7, $8),
        ($4, $2, 'file', 'b.ts', 'file:src/b.ts', 'src/b.ts', $1, false, 1, 3, $7, $9),
        ($5, $2, 'function', 'run', 'src/a.ts::fn:run', 'src/a.ts', $3, true, 1, 3, $7, $10),
        ($6, $2, 'function', 'helper', 'src/b.ts::fn:helper', 'src/b.ts', $4, true, 1, 3, $7, $9)`,
      [
        folderId,
        nonEmptyRepoId,
        fileAId,
        fileBId,
        fnRunId,
        fnHelperId,
        VALID_HASH,
        fileASnippet,
        fileBSnippet,
        callSnippet,
      ],
    );

    await upgrade0001Client.pool.query(
      `INSERT INTO edges
        (id, repo_id, source_node_id, target_node_id, edge_type, call_site_line, call_site_snippet)
       VALUES
        ($1, $2, $3, $4, 'IMPORTS', NULL, NULL),
        ($5, $2, $6, $7, 'CALLS', 2, $8)`,
      [impEdgeId, nonEmptyRepoId, fileAId, fileBId, callEdgeId, fnRunId, fnHelperId, callSnippet],
    );

    const readHistoricalSnapshots = async (pool: Pool) => {
      const reposRes = await pool.query(
        `SELECT id, github_url, owner, name, default_branch, commit_sha, status, embedding_status,
                is_sample, file_count, skipped_files_count, size_kb, error_code, error_message,
                graph_persisted_at, expires_at, created_at, updated_at
         FROM repositories ORDER BY id ASC`,
      );
      const jobsRes = await pool.query(
        `SELECT id, repo_id, bullmq_job_id, stage, progress_pct, attempt_generation,
                started_at, finished_at, duration_ms, error_detail, created_at
         FROM ingestion_jobs ORDER BY id ASC`,
      );
      const nodesRes = await pool.query(
        `SELECT id, repo_id, node_type, name, qualified_name, file_path, parent_node_id,
                is_exported, start_line, end_line, content_hash, snippet
         FROM nodes ORDER BY id ASC`,
      );
      const edgesRes = await pool.query(
        `SELECT id, repo_id, source_node_id, target_node_id, edge_type, call_site_line, call_site_snippet
         FROM edges ORDER BY id ASC`,
      );
      return {
        repos: reposRes.rows,
        jobs: jobsRes.rows,
        nodes: nodesRes.rows,
        edges: edgesRes.rows,
      };
    };

    const beforeUpgrade = await readHistoricalSnapshots(upgrade0001Client.pool);

    // Apply migrations 0002 through 0004
    await runMigrations(upgrade0001Client.db);

    const migAfter = await upgrade0001Client.pool.query<{
      readonly hash: string;
      readonly created_at: string;
    }>('SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id ASC');
    expect(migAfter.rows).toHaveLength(5);
    expect(migAfter.rows[0]).toEqual(migBefore.rows[0]);
    expect(migAfter.rows[1]).toEqual(migBefore.rows[1]);

    // Every historical column across all 4 tables preserved verbatim
    const afterUpgrade = await readHistoricalSnapshots(upgrade0001Client.pool);
    expect(afterUpgrade).toEqual(beforeUpgrade);

    // Every newly introduced provenance column is NULL on all pre-existing rows (no silent v1 backfill)
    const postRepos = await upgrade0001Client.db.select().from(repositories);
    expect(postRepos).toHaveLength(2);
    expect(postRepos.every((r) => r.graphProvenanceVersion === null)).toBe(true);

    const postNodes = await upgrade0001Client.db.select().from(nodes);
    expect(postNodes).toHaveLength(5);
    expect(
      postNodes.every(
        (n) =>
          n.snippetStartLine === null && n.snippetEndLine === null && n.snippetTruncated === null,
      ),
    ).toBe(true);

    const postEdges = await upgrade0001Client.db.select().from(edges);
    expect(postEdges).toHaveLength(2);
    expect(
      postEdges.every(
        (e) =>
          e.callSiteSnippetStartLine === null &&
          e.callSiteSnippetEndLine === null &&
          e.callSiteSnippetTruncated === null,
      ),
    ).toBe(true);

    // Repeat migration execution is a clean no-op
    await runMigrations(upgrade0001Client.db);
    const migAfterRepeat = await upgrade0001Client.pool.query<{
      readonly hash: string;
      readonly created_at: string;
    }>('SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id ASC');
    expect(migAfterRepeat.rows).toEqual(migAfter.rows);
    expect(await readHistoricalSnapshots(upgrade0001Client.pool)).toEqual(beforeUpgrade);
  });

  it('enforces PostgreSQL NULL-safe provenance CHECK constraints on repositories, nodes, and edges (Batch 7.3A.2a)', async () => {
    if (freshClient === undefined) {
      throw new Error('Expected initialized freshClient.');
    }
    const pool = freshClient.pool;
    const t0 = new Date('2026-11-28T10:00:00.000Z');

    // === 1. Repository provenance marker: valid controls & single-mutation rejections ===
    const histReadyRepo = await seedRepo(freshClient, {
      status: 'ready',
      graphPersistedAt: t0,
      graphProvenanceVersion: null,
    });
    const v1ReadyRepo = await seedRepo(freshClient, {
      status: 'ready',
      graphPersistedAt: t0,
      graphProvenanceVersion: 1,
    });
    expect(histReadyRepo).toBeDefined();
    expect(v1ReadyRepo).toBeDefined();

    // Unsupported version markers on valid ready + persisted repo (0, -1, 2)
    for (const badVer of [0, -1, 2]) {
      await expectPgError(
        () =>
          pool.query(
            `INSERT INTO repositories
              (github_url, owner, name, default_branch, commit_sha, status, graph_persisted_at, graph_provenance_version)
             VALUES ('https://github.com/acme/prov', 'acme', $1, 'main', $2, 'ready', now(), $3)`,
            [`bad-ver-${String(badVer)}`, randomBytes(20).toString('hex'), badVer],
          ),
        PG_CHECK_VIOLATION,
        'repositories_graph_provenance_version_check',
      );
    }

    // Valid UPDATE mutation on existing v1 ready repo -> rejected by exact provenance constraint
    await expectPgError(
      () =>
        pool.query(`UPDATE repositories SET graph_provenance_version = 2 WHERE id = $1`, [
          v1ReadyRepo,
        ]),
      PG_CHECK_VIOLATION,
      'repositories_graph_provenance_version_check',
    );

    // Marker 1 on non-ready repository with NULL graph_persisted_at (passes graph_persisted_at_check, fails provenance check)
    for (const nonReadyStatus of ['queued', 'building_graph']) {
      await expectPgError(
        () =>
          pool.query(
            `INSERT INTO repositories
              (github_url, owner, name, default_branch, commit_sha, status, graph_persisted_at, graph_provenance_version)
             VALUES ('https://github.com/acme/prov', 'acme', $1, 'main', $2, $3, NULL, 1)`,
            [`nonready-${nonReadyStatus}`, randomBytes(20).toString('hex'), nonReadyStatus],
          ),
        PG_CHECK_VIOLATION,
        'repositories_graph_provenance_version_check',
      );
    }

    // Marker 1 on ready repository with NULL graph_persisted_at
    await expectPgError(
      () =>
        pool.query(
          `INSERT INTO repositories
            (github_url, owner, name, default_branch, commit_sha, status, graph_persisted_at, graph_provenance_version)
           VALUES ('https://github.com/acme/prov', 'acme', $1, 'main', $2, 'ready', NULL, 1)`,
          ['ready-no-ts', randomBytes(20).toString('hex')],
        ),
      PG_CHECK_VIOLATION,
      'repositories_graph_provenance_version_check',
    );

    // === 2. Node snippet provenance: valid controls (folder, legacy, empty T/F, whitespace-only, non-empty T/F) ===
    const folderId = randomUUID();
    const file1Id = randomUUID();
    const file2Id = randomUUID();
    const fn1Id = randomUUID();

    await freshClient.db.insert(nodes).values([
      {
        id: folderId,
        repoId: v1ReadyRepo,
        nodeType: 'folder',
        name: 'src',
        qualifiedName: 'folder:src',
        filePath: 'src',
        parentNodeId: null,
        isExported: false,
        startLine: null,
        endLine: null,
        contentHash: null,
        snippet: null,
        snippetStartLine: null,
        snippetEndLine: null,
        snippetTruncated: null,
      },
      {
        id: file1Id,
        repoId: v1ReadyRepo,
        nodeType: 'file',
        name: 'legacy.ts',
        qualifiedName: 'file:src/legacy.ts',
        filePath: 'src/legacy.ts',
        parentNodeId: folderId,
        isExported: false,
        startLine: 1,
        endLine: 5,
        contentHash: VALID_HASH,
        snippet: 'export const x = 1;',
        snippetStartLine: null,
        snippetEndLine: null,
        snippetTruncated: null,
      },
      {
        id: file2Id,
        repoId: v1ReadyRepo,
        nodeType: 'file',
        name: 'empty-false.ts',
        qualifiedName: 'file:src/empty-false.ts',
        filePath: 'src/empty-false.ts',
        parentNodeId: folderId,
        isExported: false,
        startLine: 1,
        endLine: 1,
        contentHash: VALID_HASH,
        snippet: '',
        snippetStartLine: null,
        snippetEndLine: null,
        snippetTruncated: false,
      },
      {
        repoId: v1ReadyRepo,
        nodeType: 'file',
        name: 'empty-true.ts',
        qualifiedName: 'file:src/empty-true.ts',
        filePath: 'src/empty-true.ts',
        parentNodeId: folderId,
        isExported: false,
        startLine: 1,
        endLine: 5,
        contentHash: VALID_HASH,
        snippet: '',
        snippetStartLine: null,
        snippetEndLine: null,
        snippetTruncated: true,
      },
      {
        repoId: v1ReadyRepo,
        nodeType: 'file',
        name: 'whitespace.ts',
        qualifiedName: 'file:src/whitespace.ts',
        filePath: 'src/whitespace.ts',
        parentNodeId: folderId,
        isExported: false,
        startLine: 1,
        endLine: 1,
        contentHash: VALID_HASH,
        snippet: '   ',
        snippetStartLine: 1,
        snippetEndLine: 1,
        snippetTruncated: false,
      },
      {
        id: fn1Id,
        repoId: v1ReadyRepo,
        nodeType: 'function',
        name: 'run',
        qualifiedName: 'src/legacy.ts::fn:run',
        filePath: 'src/legacy.ts',
        parentNodeId: file1Id,
        isExported: true,
        startLine: 2,
        endLine: 10,
        contentHash: VALID_HASH,
        snippet: 'export function run() {\n  return 1;\n}',
        snippetStartLine: 2,
        snippetEndLine: 6,
        snippetTruncated: true,
      },
      {
        repoId: v1ReadyRepo,
        nodeType: 'function',
        name: 'complete',
        qualifiedName: 'src/legacy.ts::fn:complete',
        filePath: 'src/legacy.ts',
        parentNodeId: file1Id,
        isExported: true,
        startLine: 2,
        endLine: 4,
        contentHash: VALID_HASH,
        snippet: 'export function complete() {\n  return 2;\n}',
        snippetStartLine: 2,
        snippetEndLine: 4,
        snippetTruncated: false,
      },
    ]);

    // Invalid folder provenance mutations
    for (const [idx, vals] of (
      [
        [null, null, false],
        [1, null, null],
        [null, 1, null],
        [1, 1, false],
      ] as const
    ).entries()) {
      await expectPgError(
        () =>
          pool.query(
            `INSERT INTO nodes
              (repo_id, node_type, name, qualified_name, file_path, is_exported, snippet_start_line, snippet_end_line, snippet_truncated)
             VALUES ($1, 'folder', 'badf', $2, 'badf', false, $3, $4, $5)`,
            [v1ReadyRepo, `folder:bad-prov-${String(idx)}`, vals[0], vals[1], vals[2]],
          ),
        PG_CHECK_VIOLATION,
        'nodes_snippet_provenance_check',
      );
    }

    // Invalid non-folder node provenance mutations (NULL-safety & structural range matrix)
    const invalidNodeCases: readonly (readonly [
      number, // start_line
      number, // end_line
      string, // snippet
      number | null, // snippet_start_line
      number | null, // snippet_end_line
      boolean | null, // snippet_truncated
    ])[] = [
      [2, 10, 'code', 2, null, false], // partial pair: missing end
      [2, 10, 'code', null, 5, false], // partial pair: missing start
      [2, 10, 'code', 2, 5, null], // coords without truncation flag
      [2, 10, 'code', null, null, true], // non-empty snippet with NULL coords + flag
      [1, 1, '   ', null, null, false], // whitespace-only != empty string
      [1, 1, '', 1, 1, false], // empty snippet claiming coordinates
      [1, 5, 'code', 0, 1, false], // nonpositive snippet_start_line
      [2, 10, 'code', 2, 1, true], // reversed snippet range
      [2, 10, 'code', 3, 5, true], // snippet_start_line !== start_line
      [2, 10, 'code', 2, 11, false], // snippet_end_line > end_line
    ];
    for (let i = 0; i < invalidNodeCases.length; i += 1) {
      const c = invalidNodeCases[i];
      if (c === undefined) continue;
      await expectPgError(
        () =>
          pool.query(
            `INSERT INTO nodes
              (repo_id, node_type, name, qualified_name, file_path, is_exported, start_line, end_line, content_hash, snippet, snippet_start_line, snippet_end_line, snippet_truncated)
             VALUES ($1, 'function', 'badn', $2, 'src/legacy.ts', false, $3, $4, $5, $6, $7, $8, $9)`,
            [
              v1ReadyRepo,
              `src/legacy.ts::fn:bad-prov-${String(i)}`,
              c[0],
              c[1],
              VALID_HASH,
              c[2],
              c[3],
              c[4],
              c[5],
            ],
          ),
        PG_CHECK_VIOLATION,
        'nodes_snippet_provenance_check',
      );
    }

    // === 3. Edge call-site provenance: valid controls (IMPORTS, legacy CALLS, empty T/F, non-empty T/F) ===
    await freshClient.db.insert(edges).values([
      {
        repoId: v1ReadyRepo,
        sourceNodeId: file1Id,
        targetNodeId: file2Id,
        edgeType: 'IMPORTS',
        callSiteLine: null,
        callSiteSnippet: null,
        callSiteSnippetStartLine: null,
        callSiteSnippetEndLine: null,
        callSiteSnippetTruncated: null,
      },
      {
        repoId: v1ReadyRepo,
        sourceNodeId: fn1Id,
        targetNodeId: fn1Id,
        edgeType: 'CALLS',
        callSiteLine: 3,
        callSiteSnippet: 'run()',
        callSiteSnippetStartLine: null,
        callSiteSnippetEndLine: null,
        callSiteSnippetTruncated: null,
      },
      {
        repoId: v1ReadyRepo,
        sourceNodeId: fn1Id,
        targetNodeId: fn1Id,
        edgeType: 'CALLS',
        callSiteLine: 4,
        callSiteSnippet: '',
        callSiteSnippetStartLine: null,
        callSiteSnippetEndLine: null,
        callSiteSnippetTruncated: true,
      },
      {
        repoId: v1ReadyRepo,
        sourceNodeId: fn1Id,
        targetNodeId: fn1Id,
        edgeType: 'CALLS',
        callSiteLine: 5,
        callSiteSnippet: '',
        callSiteSnippetStartLine: null,
        callSiteSnippetEndLine: null,
        callSiteSnippetTruncated: false,
      },
      {
        repoId: v1ReadyRepo,
        sourceNodeId: fn1Id,
        targetNodeId: fn1Id,
        edgeType: 'CALLS',
        callSiteLine: 6,
        callSiteSnippet: 'a\nrun()\nb',
        callSiteSnippetStartLine: 5,
        callSiteSnippetEndLine: 7,
        callSiteSnippetTruncated: false,
      },
      {
        repoId: v1ReadyRepo,
        sourceNodeId: fn1Id,
        targetNodeId: fn1Id,
        edgeType: 'CALLS',
        callSiteLine: 8,
        callSiteSnippet: 'run()',
        callSiteSnippetStartLine: 8,
        callSiteSnippetEndLine: 8,
        callSiteSnippetTruncated: true,
      },
    ]);

    // Invalid IMPORTS provenance mutations (use distinct valid pair file2Id -> file1Id to avoid unique violation)
    for (const vals of [
      [null, null, false],
      [1, null, null],
      [1, 1, false],
    ] as const) {
      await expectPgError(
        () =>
          pool.query(
            `INSERT INTO edges
              (repo_id, source_node_id, target_node_id, edge_type, call_site_snippet_start_line, call_site_snippet_end_line, call_site_snippet_truncated)
             VALUES ($1, $2, $3, 'IMPORTS', $4, $5, $6)`,
            [v1ReadyRepo, file2Id, file1Id, vals[0], vals[1], vals[2]],
          ),
        PG_CHECK_VIOLATION,
        'edges_call_site_provenance_check',
      );
    }

    // Invalid CALLS provenance mutations (unique call_site_line per case to avoid unique index conflicts)
    const invalidCallCases: readonly (readonly [
      number, // call_site_line
      string, // call_site_snippet
      number | null, // start
      number | null, // end
      boolean | null, // truncated
    ])[] = [
      [20, 'run()', 20, null, false], // partial pair: missing end
      [21, 'run()', null, 21, false], // partial pair: missing start
      [22, 'run()', 22, 22, null], // coords without truncation flag
      [23, 'run()', null, null, true], // non-empty snippet with NULL coords + flag
      [24, '  ', null, null, false], // whitespace-only != empty string
      [25, '', 25, 25, true], // empty snippet claiming coords
      [26, 'run()', 0, 26, false], // nonpositive start line
      [27, 'run()', 28, 26, false], // reversed range
      [28, 'run()', 29, 31, false], // anchor below range
      [35, 'run()', 30, 34, false], // anchor above range
    ];
    for (const c of invalidCallCases) {
      await expectPgError(
        () =>
          pool.query(
            `INSERT INTO edges
              (repo_id, source_node_id, target_node_id, edge_type, call_site_line, call_site_snippet, call_site_snippet_start_line, call_site_snippet_end_line, call_site_snippet_truncated)
             VALUES ($1, $2, $3, 'CALLS', $4, $5, $6, $7, $8)`,
            [v1ReadyRepo, fn1Id, fn1Id, c[0], c[1], c[2], c[3], c[4]],
          ),
        PG_CHECK_VIOLATION,
        'edges_call_site_provenance_check',
      );
    }
  });

  it('persists normalized snapshot-bound vectors atomically and isolates repositories with cascade cleanup', async () => {
    if (freshClient === undefined) throw new Error('Expected initialized freshClient.');
    const client = freshClient;
    const snapshot = new Date('2026-12-03T00:00:00.000Z');
    const sha = 'a'.repeat(40);
    const repoA = await seedRepo(client, {
      status: 'ready',
      graphProvenanceVersion: 1,
      graphPersistedAt: snapshot,
      commitSha: sha,
    });
    const repoB = await seedRepo(client, {
      status: 'ready',
      graphProvenanceVersion: 1,
      graphPersistedAt: snapshot,
    });
    const a = randomUUID();
    const b = randomUUID();
    await client.db.insert(nodes).values([
      {
        id: a,
        repoId: repoA,
        nodeType: 'file',
        name: 'a.ts',
        qualifiedName: 'file:a.ts',
        filePath: 'a.ts',
        startLine: 1,
        endLine: 1,
        contentHash: VALID_HASH,
        snippet: 'const a = 1;',
        snippetStartLine: 1,
        snippetEndLine: 1,
        snippetTruncated: false,
      },
      {
        id: b,
        repoId: repoB,
        nodeType: 'file',
        name: 'b.ts',
        qualifiedName: 'file:b.ts',
        filePath: 'b.ts',
        startLine: 1,
        endLine: 1,
        contentHash: VALID_HASH,
        snippet: 'const b = 1;',
        snippetStartLine: 1,
        snippetEndLine: 1,
        snippetTruncated: false,
      },
    ]);
    const embedding = Array.from({ length: 768 }, (_, i) => (i === 0 ? 2 : 0));
    const item = { nodeId: a, contentHash: VALID_HASH, inputHash: 'b'.repeat(64), embedding };
    const claim = await claimEmbeddingIndex(client.db, {
      repoId: repoA,
      graphPersistedAt: snapshot.toISOString(),
      commitSha: sha,
    });
    const input = {
      repoId: repoA,
      token: claim.token,
      graphPersistedAt: snapshot,
      commitSha: sha,
      items: [item],
    };
    await writeEmbeddingBatch(client.db, input);
    const [stored] = await client.db
      .select()
      .from(nodeEmbeddings)
      .where(eq(nodeEmbeddings.repoId, repoA));
    expect(stored?.embedding).toEqual(Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0)));
    expect(stored?.model).toBe('gemini-embedding-001');
    expect(stored?.inputVersion).toBe(1);
    await expect(
      writeEmbeddingBatch(client.db, {
        ...input,
        graphPersistedAt: new Date(snapshot.getTime() + 1),
      }),
    ).rejects.toThrow('Embedding snapshot unavailable.');
    await expect(
      writeEmbeddingBatch(client.db, {
        ...input,
        items: [
          { ...item, inputHash: 'c'.repeat(64) },
          { ...item, nodeId: b },
        ],
      }),
    ).rejects.toThrow('Embedding node unavailable.');
    const [unchanged] = await client.db
      .select()
      .from(nodeEmbeddings)
      .where(eq(nodeEmbeddings.repoId, repoA));
    expect(unchanged).toEqual(stored);
    if (stored === undefined) throw new Error('Missing stored embedding.');
    await expectPgError(
      () => client.db.insert(nodeEmbeddings).values({ ...stored, nodeId: b }),
      PG_FK_VIOLATION,
      'node_embeddings_repo_node_fk',
    );
    await expectPgError(
      () =>
        client.db
          .update(nodeEmbeddings)
          .set({ embedding: Array.from({ length: 768 }, () => 0) })
          .where(eq(nodeEmbeddings.repoId, repoA)),
      PG_CHECK_VIOLATION,
      'node_embeddings_unit_norm_check',
    );
    await writeEmbeddingBatch(client.db, {
      ...input,
      items: [{ ...item, inputHash: 'd'.repeat(64) }],
    });
    const updated = await client.db
      .select()
      .from(nodeEmbeddings)
      .where(eq(nodeEmbeddings.repoId, repoA));
    expect(updated).toHaveLength(1);
    expect(updated[0]?.inputHash).toBe('d'.repeat(64));
    const [repo] = await client.db.select().from(repositories).where(eq(repositories.id, repoA));
    expect(repo?.status).toBe('ready');
    expect(repo?.embeddingStatus).toBe('processing');
    await finishEmbeddingIndex(client.db, claim, 'ready');
    await client.db.delete(repositories).where(eq(repositories.id, repoA));
    expect(
      await client.db.select().from(nodeEmbeddings).where(eq(nodeEmbeddings.repoId, repoA)),
    ).toHaveLength(0);
    expect(await client.db.select().from(nodes).where(eq(nodes.repoId, repoB))).toHaveLength(1);
  });

  it('fences concurrent and expired embedding claims and cascades active lease deletion', async () => {
    if (freshClient === undefined) throw new Error('Expected initialized freshClient.');
    const client = freshClient;
    const snapshot = new Date('2026-12-03T00:00:00.000Z');
    const commitSha = 'c'.repeat(40);
    const repoId = await seedRepo(client, {
      status: 'ready',
      graphProvenanceVersion: 1,
      graphPersistedAt: snapshot,
      commitSha,
    });
    const identity = { repoId, commitSha, graphPersistedAt: snapshot.toISOString() };
    const contenders = await Promise.allSettled([
      claimEmbeddingIndex(client.db, identity),
      claimEmbeddingIndex(client.db, identity),
    ]);
    expect(contenders.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
    const winner = contenders.find((item) => item.status === 'fulfilled');
    if (winner === undefined) throw new Error('Missing winning lease.');
    expect((await readEmbeddingStatus(client.db, repoId, true)).status).toBe('processing');
    await client.db
      .update(embeddingLeases)
      .set({ leaseUntil: new Date(0) })
      .where(eq(embeddingLeases.repoId, repoId));
    expect((await readEmbeddingStatus(client.db, repoId, true)).status).toBe('degraded');
    const next = await claimEmbeddingIndex(client.db, identity);
    expect(next.token).not.toBe(winner.value.token);
    await expect(finishEmbeddingIndex(client.db, winner.value, 'failed')).rejects.toThrow('stale');
    await expect(
      writeEmbeddingBatch(client.db, {
        repoId,
        token: winner.value.token,
        commitSha,
        graphPersistedAt: snapshot,
        items: [
          {
            nodeId: randomUUID(),
            contentHash: VALID_HASH,
            inputHash: VALID_HASH,
            embedding: Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0)),
          },
        ],
      }),
    ).rejects.toThrow('stale');
    expect((await readEmbeddingStatus(client.db, repoId, true)).status).toBe('processing');
    await client.db.delete(repositories).where(eq(repositories.id, repoId));
    expect(
      await client.db.select().from(embeddingLeases).where(eq(embeddingLeases.repoId, repoId)),
    ).toHaveLength(0);
    await expect(finishEmbeddingIndex(client.db, next, 'ready')).rejects.toThrow('missing');
  });
});
