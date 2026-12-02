# Phase 9 — Change Impact and Advisory Risk Reports

## Purpose

The architecture workspace supports structural change-impact exploration for a confirmed public JavaScript/TypeScript repository snapshot. Deterministic graph queries remain independent of Gemini. Generated assessments are optional and advisory; they do not predict runtime behavior with certainty.

## Architecture

| Layer                    | Responsibility                                                                                                                    |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| Shared browser contracts | Strict public risk request and response schemas, without server environment imports                                               |
| API transport            | Canonical graph reads and risk-report POST, bounded responses, cancellation, sanitized errors, scoped cooldowns                   |
| Workspace                | Confirmed graph snapshot, explicit selection, semantic navigation, refresh and stale-view invalidation                            |
| Change impact            | Server-calculated blast radius, shortest-hop counts, local paging, repository hubs and separate evidence inspection               |
| Source evidence          | Persisted excerpts and incoming/outgoing edge evidence, explicitly revealed as literal text                                       |
| Risk reports             | Explicit generation, independent request gate, deterministic facts, advisory analysis, coverage and validated citation navigation |

The existing backend, database schema and dependency graph extraction remain unchanged by Phase 9's UI integration. Source excerpts are stored excerpts, not guaranteed complete file contents. Graph view membership is not the same as the full impact set: out-of-view impacted nodes can be inspected without fabricating canvas topology.

## Usage

1. Submit a supported public GitHub repository and wait for its confirmed graph.
2. Select a node on the canvas or in the local node browser.
3. Explicitly analyze blast radius at depth 1–3. Callable targets follow reverse calls; file and folder targets use conservative structural propagation.
4. Browse impacted nodes, files and folders, or explicitly load repository hubs. Hub counts use the confirmed threshold and distinguish callable degree from file rollups.
5. Reveal stored source excerpts or load edge evidence when needed.
6. For a selected target with a confirmed commit SHA and graph timestamp, explicitly generate an AI risk report. Eligible requests can transmit bounded, safety-filtered evidence to the configured Gemini provider and consume quota.
7. Review deterministic facts separately from generated summaries, explanations, affected components and migration suggestions. Follow evidence references and commit-pinned GitHub links when available.

## Request lifecycle and safety

- Risk generation uses `POST /api/v1/repos/:repoId/nodes/:nodeId/risk-report`, with depth and the confirmed hub threshold. The client validates the returned repository, snapshot and target and checks citation identities and coordinates against the public catalog.
- The mounted application session admits one local pending risk request; it does not queue or automatically retry. Cancellation or a transport timeout cannot guarantee that a provider attempt was stopped or uncharged.
- Selecting another target or refreshing the graph discards obsolete report state. Repository lifecycle rejection requires explicit revalidation.
- Generated, insufficient-evidence and degraded results remain distinct. Non-generated results do not supply validated recommendations.
- Source and model strings are rendered as text. Source links use validated repository identity, commit and encoded path segments, not model-generated URLs.
- Structural citation validation does not prove semantic entailment. Evidence selection, provenance and byte budgets can omit relevant context. Static extraction does not resolve arbitrary dynamic dispatch or all runtime dependencies.

## Verified regression scope

The final local hardening checkpoint recorded 867 passing regression tests: 773 unit tests (78 files), 79 PostgreSQL/Redis integration tests (14 files), and 15 production Chromium scenarios. All 828 Phase 8 regression identities were preserved, with 39 Phase 9 additions. Separate component key namespaces resolved the duplicate React key warning; the integrated target-change lifecycle regression passed and the final unit output contained zero duplicate-key warnings. Formatting, typechecking, lint and production build passed.

The Chromium regression scenarios use mocked API responses where applicable; integration tests exercise real disposable PostgreSQL and Redis with controlled provider behavior. The 500-node / 1,000-edge Chromium scenario retained complete graph DOM parity and recorded 1,860.49 ms navigation to complete DOM and 379.04 ms zoom to transform. These are single local observations, not comparative or hosted performance guarantees.

The fresh production dependency audit reported zero findings. The full audit reported four moderate findings in the development-only `drizzle-kit` / `@esbuild-kit/esm-loader` / `@esbuild-kit/core-utils` / `esbuild` chain (GHSA-67mh-4wv8-2f99), with zero high or critical findings. No dependency or migration changes were made in Phase 9.

## Controlled live-stack verification

A separate local production-frontend browser scenario on December 2, 2026 UTC used the compiled API with embedded worker, real GitHub ingestion, disposable PostgreSQL (three migrations), disposable Redis and live `gemini-3.5-flash-lite`. The workload was `pmndrs/zustand` at commit `5d66d53be80363b94491868b41325ea058fd16bb`, target `src/vanilla.ts`, depth 2, hub threshold 30. It parsed 49 files and skipped 90; the file projection contained 49 nodes and 83 edges.

| Structural impact | Direct | Transitive | Total |
| ----------------- | -----: | ---------: | ----: |
| Nodes             |     20 |         12 |    32 |
| Files             |     17 |          9 |    26 |
| Folders           |      4 |          4 |     8 |

| Report observation                 |                Result |
| ---------------------------------- | --------------------: |
| Cold generation                    |           3,691.46 ms |
| Warm cached replay                 |             173.09 ms |
| Provider reservations, cold / warm |                 1 / 0 |
| Evidence catalog entries           |                    31 |
| Unique cited evidence identities   |                    15 |
| Cited claims and recommendations   |                    14 |
| Citation references                |                    29 |
| Serialized model evidence          | 32,522 / 32,768 bytes |

The deterministic report summary matched the separately retrieved impact summary. Cold and warm public responses were byte-identical, and cache TTL decreased rather than resetting. The scenario verified literal stored excerpt inspection, edge and hub responses, citation navigation, graph-refresh invalidation and narrow viewport behavior. It recorded zero browser diagnostics and blocked requests, scanned 21 client assets and 32 browser responses, and recorded closure of both owned processes and removal of both disposable containers. The API exited naturally with code 0; the web process was terminated with SIGTERM.

The generated medium-risk assessment identified store creation and middleware/binding concerns. Statements about the entire repository or all middleware are broader than the measured structural impact and must be treated as advisory, not verified runtime consequences. The public report exposes citation metadata rather than the original model input snippets, so independent semantic entailment is not established by these artifacts. Evidence selection omitted 22 impacted nodes, additional call sites exceeded the cap, and included source snippets were truncated. Citation identities and coordinates were structurally consistent with the public catalog.

The live workload is one observation, not a p95 latency, universal accuracy, security or capacity claim. Browser request monitoring and captured-response scanning are limited to the instrumented context and observed assets. Remote CI, merge and hosted deployment are separate from this local verification.

## Related documentation

- [Graph query semantics](./phase-6-graph-queries.md)
- [AI risk report API and evidence provenance](./phase-7-ai-risk-reports.md)
- [Frontend architecture](./phase-8-frontend.md)
