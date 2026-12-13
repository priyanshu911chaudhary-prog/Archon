# Architecture

Archon separates deterministic extraction and structural queries from optional semantic assistance. The persisted graph is the authority for graph identity, relationships and impact facts; neither embedding ranking nor model output can introduce graph topology.

## System boundaries

```mermaid
flowchart TD
    Browser[Browser: Next.js / React] --> API[Fastify API]
    API --> Pg[(PostgreSQL 17 + pgvector)]
    API --> R[(Redis 7)]
    R --> W[BullMQ ingestion worker]
    W --> GH[Pinned GitHub archive]
    W --> C[Compiled Node parser child]
    C --> A[ts-morph extraction]
    C -->|Validated IPC| W
    W -->|Atomic publication| Pg
    API -->|Bounded evidence / explicit request| G[Gemini]
```

| Layer     | Key responsibility and source                                                                                 |
| --------- | ------------------------------------------------------------------------------------------------------------- |
| Browser   | `apps/web`: App Router, React, TanStack Query, React Flow, Dagre and native accessible controls.              |
| API       | `apps/api`: strict shared contracts, repository/job endpoints, graph reads, bounded search and risk requests. |
| Worker    | `apps/worker`: acquisition, safe extraction, parser adapter, fencing, cancellation and lifecycle ownership.   |
| Core      | `packages/core`: restricted virtual workspace, source inventory, deterministic nodes and edges.               |
| Storage   | `packages/db`: Drizzle, PostgreSQL schema, transactions, graph queries and vectors.                           |
| Contracts | `packages/shared`: server environment validation, browser-safe schemas and versioned parser IPC.              |

The browser imports the shared browser entry point rather than server-side environment, database or logging modules. Only the API origin is public configuration. Credentials remain server-side.

## Ingestion and persistence

1. `POST /api/v1/repos` accepts a validated public GitHub URL, resolves a commit, and creates or reuses a repository/job record. Verified persisted-ready and active snapshots can be reused. Legacy ready records lacking `graph_persisted_at` are recovered rather than treated as complete.
2. The queue enqueues the job under its canonical job identity. The worker claims a delivery generation based on BullMQ `attemptsStarted`, distinct from `attemptsMade` retry accounting. Stale attempts cannot overwrite newer ownership.
3. The worker retrieves the pinned archive, extracts into a bounded temporary workspace and tracks supported/oversized/skipped source. Target dependencies are never installed and target code is never executed.
4. A compiled Node.js parser subprocess receives a strict versioned request and a minimal environment. Production disables standard-library loading, sets a 256 MiB V8 old-space limit, a 60-second parser timeout and a 32 MiB serialized IPC response ceiling. These are not complete process-memory or OS-sandbox guarantees.
5. The parent validates graph identity, inventory, bounds and response integrity. It prepares bounded node/edge batches (200 nodes, 500 edges, 1 MiB variable-data ceilings) and publishes the graph atomically in PostgreSQL, including counts, provenance, `graph_persisted_at` and the `ready` transition at 100%.
6. Uncertain commit acknowledgement is reconciled using locked persisted state before retry/failure. Cancellation, heartbeat ownership, stale-job sweeping, expiration and shutdown are bounded. Workspace and resource cleanup must respect active child ownership.

The worker can run inside the API (`RUN_EMBEDDED_WORKER=true`) or as a separate process. Both modes share lifecycle ownership logic. See [parser isolation](phase-4-parser-isolation.md) and [graph persistence](phase-5-graph-persistence.md) for detailed contracts and historical resource measurements.

## Graph model and query semantics

| Concept       | Meaning                                                                                                     |
| ------------- | ----------------------------------------------------------------------------------------------------------- |
| Nodes         | Folders, files, functions, classes and symbols, with stable qualified identity and containment.             |
| `IMPORTS`     | Statically resolved internal file dependencies, including supported barrel hops and local aliases.          |
| `CALLS`       | Supported resolved internal call/constructor/JSX relationships; recursion may be represented.               |
| Containment   | Parent-child structure; not an extra fabricated call edge.                                                  |
| Stored source | Bounded snippets and physical line coordinates, with provenance and truncation information where available. |

The engine supports static ES module imports, re-exports, supported literal CommonJS patterns, local configuration aliases, supported functions/methods/constructors and unambiguous JSX component relationships. Recognized React wrappers and narrow function-object augmentations are supported. External/unresolved dependencies, ambiguous dynamic behavior, unsupported patterns and invalid source are not guessed. Source decoding is strict BOM-aware UTF-8/UTF-16; line numbers are one-indexed and hashes use normalized source content.

The graph endpoints expose complete bounded folder/file/function projections, with aggregation onto visible containers where appropriate and no dangling endpoints. Viewport pan/zoom is not semantic navigation. An import filter changes the requested projection; a layout direction change does not. Graph reads use bounded read-only consistent database transactions and admission controls; oversized work fails explicitly rather than silently truncating the structural answer.

Blast radius follows reverse dependencies for one to three hops, default two. Callable/class/symbol targets traverse reverse `CALLS`; file/folder targets conservatively seed target files and exported declarations. Distinct node states and shortest-hop categories prevent overlapping reasons from being counted as separate impacted nodes. File-wide propagation is structural reachability, not runtime certainty.

Hub status is based on distinct external incoming dependents strictly greater than the threshold (default 30). Raw edge-row count, importer/caller splits and dependent-file rollup are separate measures. A node with exactly 30 distinct incoming dependents is not a hub at threshold 30.

See [graph query contracts](phase-6-graph-queries.md) for cursor formats, exact parameters, budgets and transaction boundaries.

## Database evolution

| Migration | Purpose                                                                          |
| --------- | -------------------------------------------------------------------------------- |
| `0000`    | Repositories, ingestion jobs and lifecycle constraints.                          |
| `0001`    | Nodes/edges, persisted graph marker, ownership generation and graph constraints. |
| `0002`    | Versioned node and call-site snippet provenance.                                 |
| `0003`    | pgvector extension and snapshot-bound embeddings.                                |
| `0004`    | Per-repository embedding ownership leases.                                       |

All five SQL migrations are applied in order. The final validation also verified the 11-file migration inventory (SQL and Drizzle metadata); no schema change was needed for the interface refactor. The database enforces repository-scoped identities, containment and edge integrity. The graph publication timestamp distinguishes confirmed persisted graphs from legacy states. See `packages/db/drizzle/` and `packages/db/src/schema.ts`.

## HTTP surface

Paths are relative to `/api/v1`. Graph reads have corresponding HEAD handlers; request and response contracts are defined in shared schemas.

| Method | Path                                        | Responsibility                                       |
| ------ | ------------------------------------------- | ---------------------------------------------------- |
| GET    | `/health`                                   | Database/Redis health, worker mode and uptime.       |
| POST   | `/repos`                                    | Submit a public repository (`githubUrl`).            |
| GET    | `/jobs/:jobId`                              | Confirmed lifecycle, progress and sanitized errors.  |
| GET    | `/repos/:repoId/graph`                      | Folder/file/function projection.                     |
| GET    | `/repos/:repoId/nodes/:nodeId`              | Node details, source excerpt and paginated children. |
| GET    | `/repos/:repoId/nodes/:nodeId/edges`        | Paginated incoming/outgoing edge evidence.           |
| GET    | `/repos/:repoId/nodes/:nodeId/blast-radius` | Bounded deterministic reverse-edge impact.           |
| GET    | `/repos/:repoId/hubs`                       | Distinct-degree or file-rollup hubs.                 |
| POST   | `/repos/:repoId/nodes/:nodeId/risk-report`  | Facts plus optional validated advisory.              |
| GET    | `/repos/:repoId/embedding-status`           | Snapshot-bound embedding coverage.                   |
| POST   | `/repos/:repoId/embeddings`                 | One bounded explicit indexing slice.                 |
| POST   | `/repos/:repoId/search`                     | Ranked keyword, semantic or hybrid discovery.        |

Readiness, expiration, scope, invalid identity, provider cooldown and admission failures remain explicit. API response errors are sanitized. Consult [risk report](phase-7-ai-risk-reports.md) and [search](phase-10-semantic-search.md) contracts for request fields and error behavior.

## Semantic assistance

**Search:** explicit indexing prepares provenance-checked, redacted and clipped stored excerpts. The fixed Gemini embedding model is `gemini-embedding-001` (768 dimensions). Vectors are bound to the repository, graph snapshot, model/input version and fingerprints. PostgreSQL uses exact cosine-distance retrieval; keyword scoring remains available independently, and hybrid uses reciprocal rank fusion. Indexing processes at most 32 missing vectors per explicit slice and preserves completed batches. Index coverage is not a relevance/confidence score. The UI requests 20 results; the API allows up to 30. Keyword fallback is labelled with its actual mode and reason.

**Risk reports:** retrieve deterministic impact and bounded evidence in a consistent snapshot; prepare a provenance-checked catalog, check sufficiency, consult the internal generated-report cache, reserve provider quota and validate structured Gemini output and citations. The catalog ceiling is 31 entries (target, up to ten impacted nodes and twenty call sites), with a 32 KiB model-visible serialized evidence envelope. Public reports separate facts, advisory analysis and evidence; the server resolves source coordinates. Structural citation validity is not semantic entailment. Provider attempts may be charged even if a client cancels or a request times out.

## Frontend state and ownership

The graph-first desktop workspace docks investigation next to the map; narrower views switch focus between mounted owners. Selection, visited views, local Explorer, graph projection, Search and advisory request state are distinct. Layout resizing preserves manual viewport center/scale where applicable; explicit Fit restores automatic fitting. The Graph Help and keyboard bypass controls provide alternative navigation without disabling graph nodes and edges.

Search preview does not change primary selection or issue a network request. Inspect selects a visible node or opens off-view inspection without inventing topology. Changing query/mode or refreshing the graph invalidates obsolete results. Explicit Search close clears result/status/error/inspection state but retains query and mode within the mounted owner; closing is disabled during a pending action. Hiding the workbench or switching activity does not implicitly close or cancel Search.

Impact and Hubs are exclusive overlay modes. Hidden activity state remains owned by its mounted component; explicit close/reset and graph lifecycle invalidation govern clearing. Risk reports are target/snapshot-bound, have explicit generation and cancellation, and keep deterministic facts separate from advisory content. On narrow screens, report section navigation exposes Overview, Advisory and Evidence with citation/backlink focus; desktop preserves the expanded view.

## Non-goals and next steps

Private repository access, general runtime execution analysis, automatic patches, repository webhooks and hosted deployment are outside the current validated scope. The [validation report](validation.md) distinguishes controlled local evidence from unverified production capacity and the [security guide](security.md) details residual risks.
