# Phase 10 — Repository Semantic Search

## Scope

Archon supports repository-local keyword, semantic and hybrid retrieval over a confirmed persisted graph. Static extraction, dependency edges and deterministic impact analysis remain independent of embeddings. Search is advisory discovery, not proof of a call relationship or change impact.

## Architecture and usage

The production workspace (`apps/web/src/components/repositories/search-panel.tsx`) opens on explicit action, reads index status on request, and binds search and indexing to the repository ID, commit SHA and graph persistence timestamp. Query or mode changes and graph refresh clear obsolete results and inspections. A result can select a visible graph node or open the node inspector outside the current projection. No automatic indexing, paid search or provider retries are scheduled.

Set `EMBEDDINGS_ENABLED=true` and a server-side `GEMINI_API_KEY` to enable indexing and semantic retrieval. `EMBEDDING_DAILY_VECTOR_LIMIT` defaults to 2000 vector reservations per UTC day. This is an application allowance, not provider quota or a billing cap. Keyword mode needs no AI credentials. Keep the API on a trusted network and never expose secrets in browser variables. Ensure provider processing of code and queries is acceptable before opting in; redaction is bounded and cannot guarantee removal of every sensitive value.

`packages/shared/src/search-contracts.ts` defines the strict browser-safe request and response contracts. `apps/api/src/routes/search.ts` validates HTTP inputs, `apps/api/src/services/search-service.ts` coordinates indexing/retrieval, `apps/api/src/ai/embedding-input.ts` prepares verified stored excerpts, and `apps/api/src/ai/embedding-provider.ts` implements bounded Gemini REST transport. The database search layer persists and retrieves vectors using PostgreSQL and pgvector.

## Indexing, persistence and ranking

- Migration 0003 enables pgvector and creates `node_embeddings`; migration 0004 adds `embedding_leases`. Apply all five migrations in order before using search. Existing migrations are preserved.
- Document inputs are provenance-checked file/function/class/symbol excerpts, not folders. Redaction precedes UTF-8 clipping to a 2048-byte envelope including metadata. SHA-256 fingerprints bind prepared text to model, input version and task. Unsafe or unavailable inputs can be skipped.
- The fixed model is `gemini-embedding-001`, using `RETRIEVAL_DOCUMENT` and `CODE_RETRIEVAL_QUERY` tasks with 768-dimensional normalized vectors. No target repository code is executed. Vectors are bound to repository/node identity, graph timestamp and content/input fingerprints.
- Indexing uses a repository ownership lease (90 seconds), up to 2000 source nodes, at most 32 missing vectors per explicit slice, at most eight vectors per provider request, and a 45-second scheduling budget with up to 12 seconds per provider call. This scheduling budget is not a strict HTTP deadline. Completed batches are persisted independently, and matching prepared inputs are reused on continuation.
- Keyword matching uses case-insensitive substring scoring over bounded terms in name, path/qualified name and stored snippet. Semantic retrieval uses exact pgvector cosine distance over eligible stored vectors. Hybrid combines up to 60 candidates per branch with reciprocal rank fusion (k = 60), deterministic UUID tie-breaking and a maximum of 30 returned results. Retrieval is bounded to repositories with at most 10,000 searchable nodes; no HNSW/IVFFlat index is claimed.
- Status and search responses disclose partial index coverage. Unavailable embedding retrieval, disabled embeddings or unsafe queries fall back to keyword with an explicit reason. Query text is not silently redacted and sent upstream. The query is limited to 512 UTF-8 bytes.

## HTTP contracts and operational limits

All paths are under `/api/v1/repos/:repoId`. POST bodies require JSON; query parameters are rejected. Responses are `Cache-Control: no-store`.

| Method | Path suffix         | Purpose                     | Per-IP limit |
| ------ | ------------------- | --------------------------- | ------------ |
| GET    | `/embedding-status` | Read confirmed index status | 120/minute   |
| POST   | `/embeddings`       | Index one bounded slice     | 30/hour      |
| POST   | `/search`           | Retrieve ranked results     | 60/minute    |

The indexing body contains `commitSha` (40 lowercase hexadecimal characters) and `graphPersistedAt` (canonical ISO UTC timestamp with milliseconds). The search body adds `query`, `mode` (`keyword`, `semantic` or `hybrid`, default hybrid), and `limit` (1–30, default 20). Use the actual snapshot from the graph response. Stale snapshots are rejected before paid retrieval. Results contain node identity, name/type/path/line coordinates and nullable keyword/semantic ranks, not raw embeddings or stored source text. Status includes indexed/total counts, enabled flag, lifecycle status and optional bounded `providerRetryAfterSec` guidance.

Indexing is fail-closed on rate-limit storage failure; read routes use fail-open rate limiting. Paid dispatch requires an independent atomic Redis vector quota reservation, with no refund or automatic retry for failed/uncertain attempts. A single provider instance retains admission until transport settles. An upstream 429 establishes a monotonic cooldown of at least 65 seconds, honoring bounded Retry-After guidance up to 24 hours. Known cooldown blocks new quota reservations and dispatches; keyword retrieval remains available. Cooldown is process-local, not shared across replicas or durable across restart. A daily provider quota or billing cap may require operator intervention.

## Frozen live retrieval evaluation (2026-12-03)

The evaluation used two public, exact GitHub snapshots and historical source annotations. Every target was checked in the persisted graph before paid retrieval. The oracle was frozen before results; SHA-256:

`050c7ad6e042a4c0f8f63ee27a072b92c535ff953303d298750912b22f047671`

| Repository                          | Commit                                     | Eligible/indexed nodes |
| ----------------------------------- | ------------------------------------------ | ---------------------: |
| pmndrs/zustand                      | `9fed2eb2f3af672da9f7bf694b996df3831fc207` |                155/155 |
| vercel/nextjs-subscription-payments | `bdd0813206e47e6b218d42f15a7976c8a0d3c3eb` |                160/160 |

Twelve queries (four identifier, eight natural-language) and 19 known-target judgments were evaluated in all three modes, with rotating mode order and a top-ten result limit. The following table preserves the frozen query text and exact qualified target identities. Source references are the existing [Zustand annotations](../scripts/ground-truth/zustand.json) and [subscription payments annotations](../scripts/ground-truth/nextjs-subscription-payments.json).

| ID  | Query                                                           | Known targets                                                                                                                 |
| --- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Z01 | createJSONStorage                                               | `src/middleware/persist.ts::fn:createJSONStorage`                                                                             |
| Z02 | useStoreWithEqualityFn                                          | `src/traditional.ts::fn:useStoreWithEqualityFn`                                                                               |
| Z03 | create a state container without React                          | `src/vanilla.ts::fn:createStore`, `src/vanilla.ts::fn:createStoreImpl`                                                        |
| Z04 | compare two iterables for shallow equality                      | `src/vanilla/shallow.ts::fn:compareIterables`, `src/vanilla/shallow.ts::fn:shallow`                                           |
| Z05 | adapt synchronous or asynchronous storage results to a thenable | `src/middleware/persist.ts::fn:toThenable`, `src/middleware/persist.ts::fn:toSyncThenable`                                    |
| Z06 | initialize browser local storage for persisted state            | `src/middleware/persist.ts::fn:createJSONStorage`, `src/middleware/persist.ts::fn:persistImpl`                                |
| P01 | deletePriceRecord                                               | `utils/supabase/admin.ts::fn:deletePriceRecord`                                                                               |
| P02 | getDefaultSignInView                                            | `utils/auth-helpers/settings.ts::fn:getDefaultSignInView`                                                                     |
| P03 | synchronize a changed subscription from a payment webhook       | `utils/supabase/admin.ts::fn:manageSubscriptionStatusChange`, `app/api/webhooks/route.ts::fn:POST`                            |
| P04 | render a form for recovering a forgotten password               | `components/ui/AuthForms/ForgotPassword.tsx::fn:ForgotPassword`                                                               |
| P05 | retrieve the currently signed in account                        | `utils/supabase/queries.ts::sym:getUser`                                                                                      |
| P06 | render subscription plans and product prices                    | `components/ui/Pricing/Pricing.tsx::fn:Pricing`, `app/page.tsx::fn:PricingPage`, `utils/supabase/queries.ts::sym:getProducts` |

Recall@k is the fraction of frozen targets found within the first k results, averaged equally over queries. MRR@10 is the mean reciprocal rank of the first known target, or zero when absent from the top ten. Other results are not judged irrelevant; precision and exhaustive relevance are not established. Fallbacks are not counted as successful semantic retrieval.

| Metric                 |   Keyword |   Semantic |    Hybrid |
| ---------------------- | --------: | ---------: | --------: |
| Recall@1               |    41.67% |     56.94% |    48.61% |
| Recall@5               |    65.28% |     87.50% |    72.22% |
| Recall@10              |    76.39% |       100% |    87.50% |
| MRR@10                 |    0.6188 |     0.8264 |    0.7528 |
| Median request latency |  80.24 ms |  580.49 ms | 637.29 ms |
| P95 request latency    | 123.93 ms | 1064.69 ms | 920.27 ms |

Latency uses the conventional sample median (average of middle observations) and nearest-rank P95. The external benchmark receipt used a nearest-rank 50th percentile labelled median. Each mode has only 12 observations; intentional pacing is excluded from request timing. These are exploratory local Windows/Docker measurements, not hosted latency guarantees.

Natural-language Recall@10 was 64.58% keyword, 100% semantic and 81.25% hybrid. Exact identifier Recall@10 was 100% for all three modes, while keyword had 100% Recall@1. Semantic retrieval improved overall Recall@10 by 23.61 percentage points over keyword. Hybrid missed the webhook `POST` target in P03 and `getUser` in P05 despite their recovery by semantic retrieval. Unweighted fusion can favor candidates appearing in both lists; ranking weights were not tuned on this evaluation.

An initial run stopped on the thirteenth provider request (HTTP 429) after persisting 96 vectors and reserving 104 units. The disposable infrastructure was removed. The successful paced run regenerated the index and executed 36 retrievals without fallback: 315 document vectors, 24 query vectors, 40 document and 24 query requests, all HTTP 200. Completed-index reactivation preserved vector digests with zero additional charges. Pacing was at least 65 seconds between indexing slices and 8.5 seconds between paid queries, with an index-to-query gap. Active indexing request time was 71.46 seconds; peak sampled API RSS was 351.84 MiB. These measurements exclude other process-tree memory and do not establish a 512 MiB production capacity guarantee.

## Production browser and regression acceptance

The local Phase 10 technical checkpoint passed formatting, strict lint, typechecking, production builds, explicit Drizzle no-diff verification and 903 regression tests (803 unit, 84 PostgreSQL/Redis integration, 16 Chromium). All 867 Phase 9 regression identities were preserved. Controlled upstream HTTP 429 integration tests established completed-batch preservation and cooldown quota protection without paid calls.

A separate production browser run used the real compiled API, embedded ingestion worker, Next.js, Chromium, disposable PostgreSQL 17/pgvector and Redis 7, and the same pinned Zustand snapshot. One explicit slice indexed 32/155 nodes (20.65%); keyword, semantic and hybrid returned 8, 20 and 20 validated results, respectively, with no fallbacks. Six upstream HTTP 200 requests consumed 34 vector reservations. Visible file and off-view function inspection, keyboard activation, obsolete-result clearing, partial coverage display, and refresh were verified. At 390 × 844 there was no horizontal overflow. The harness recorded zero unexpected browser network requests, diagnostics or credential-marker detections in 21 client assets and 25 scanned responses. Both owned processes closed and both disposable containers were removed. The API was restricted to loopback by the harness, not by a new production binding feature.

Single-run browser request latencies were 92.79 ms keyword, 998.10 ms semantic and 795.46 ms hybrid; indexing took 7.50 seconds. This is functional acceptance with a partial index, not another quality benchmark. The two known Z03 targets were outside the indexed slice and were not returned in the paid search responses. Across the interrupted D1, successful D1 and browser runs, 477 application vector reservations were recorded; actual provider billing was not measured.

## Limitations and evidence

- The oracle is a small purposive, source-annotated known-target set, not an exhaustive or held-out human relevance assessment. No universal search accuracy, large-scale vector performance or hosted deployment is claimed.
- Indexing is explicit and bounded, and partial coverage may omit relevant code. Hybrid ranking improvement needs a fresh validation set; cooldown coordination across replicas and restart persistence remain future operational work.
- Production dependency audit had zero findings at the checkpoint. Four existing moderate development-only findings originate from esbuild advisory [GHSA-67mh-4wv8-2f99](https://github.com/advisories/GHSA-67mh-4wv8-2f99) through drizzle-kit. The proposed breaking downgrade was not applied.
- Raw benchmark evidence is retained outside the repository. Recorded vector normalization/digest checks are not independent reconstruction of raw vectors; some receipt-bound operational logs were not independently inspected. The acceptance scope is local, with remote CI and merge separate.

Evidence identifiers (SHA-256 of local acceptance receipts):

| Record                      | Digest                                                             |
| --------------------------- | ------------------------------------------------------------------ |
| D1 live retrieval           | `005da457f84152a0f31a50157e7d0fbb64698a70d4c54aa2ea6129d781d1ca8d` |
| D2A regression and security | `1525b217f015b0c7b3bbc1cb91dcd17708c0facdec4765a5be0d84b8525c7cc3` |
| D2B real browser            | `d62fea26ee59d3715b7e7c61270e3cbbe57e9262b40838143f1497c12e548fd0` |

For reproduction, use the pinned repositories and frozen queries above, validate all target identities before retrieval, index to full coverage for D1-style quality measurement, record actual modes, quota deltas and ranked identities, and recompute per-query and macro metrics. Use isolated disposable PostgreSQL/Redis and explicit provider budget authorization. Live provider behavior and ranking can vary; do not repeat paid evaluation without a concrete reason. The external benchmark controller and raw responses are not part of the committed test suite.
