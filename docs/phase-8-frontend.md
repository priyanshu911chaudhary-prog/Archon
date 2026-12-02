# Phase 8: Interactive Architecture Workspace

## Scope and architecture

The frontend uses Next.js App Router, React, Tailwind CSS, TanStack Query, React Flow and Dagre. It consumes browser-safe shared Zod contracts through `@archon/shared/browser`; backend database, logging and environment modules are excluded from that public import boundary. API origin is configured via `NEXT_PUBLIC_API_BASE_URL`. Provider credentials remain server-side.

- `/` submits public repository URLs explicitly; queued jobs navigate to `/jobs/[jobId]`, while confirmed ready repositories navigate to `/repos/[repoId]`.
- Job polling is bounded and based on validated server status. Terminal responses stop polling; no progress is fabricated.
- The workspace reads confirmed folder/file/function projections, supports explicit import filtering, drill navigation and bounded history. Request identities prevent stale results from replacing the current view.
- Graph layout uses a deterministic bounded grid for large views and Dagre for eligible smaller views. Direction and viewport changes do not request another graph. The complete confirmed graph is retained.
- Selection highlights incoming/outgoing dependencies and synchronizes the canvas, node preview and inspector. Child details use cursor pagination with a twenty-page bound. The inspector does not yet expose source snippets or advisory reports.
- Drill targets are derived in a linear scan. Local case-insensitive node search and pages of at most 100 nodes provide an alternative to canvas navigation; filtering the preview does not mutate the graph or request additional graph data.
- Keyboard-accessible controls, focus transfer to node search, live announcements, responsive wrapping and sanitized error recovery improve access. Graph errors hide unconfirmed data; explicit recovery respects existing cooldowns and request limits.

## Verified implementation checkpoint

Commit `bc587768e3d4447bd6b5851b4f54fb2d913e84dc`, tree `cb42f6e1023a85ce4e3c22df17c2c80fe475dc15` (265 tracked files). Local acceptance on Windows, 2026-12-02, passed formatting, strict ESLint, TypeScript and production build.

| Suite                                             | Passed | Files |
| ------------------------------------------------- | -----: | ----: |
| Unit                                              |    736 |    75 |
| PostgreSQL/Redis integration                      |     79 |    14 |
| Production Chromium with controlled API responses |     13 |     1 |
| Total                                             |    828 |    90 |

All accepted identities were preserved, with no skipped integration or browser tests. Production audit returned zero findings; the full audit recorded four findings. Twenty-one client assets were checked for synthetic markers with zero hits. Browser tests include complete graph identity checks, keyboard and pointer controls, selection lifecycle, explicit error recovery and a 390-pixel viewport. These checks are not comprehensive WCAG compliance or an exhaustive security audit.

## Performance

The balanced crossover used four production-build blocks (candidate, original, original, candidate), three independent Chromium runs per block, the same 500-node/1,000-edge fixture, one worker and zero retries. All twelve samples passed. Median navigation-to-complete-DOM time was 2,065.03 ms original versus 1,818.44 ms candidate (11.94% lower); median zoom-to-transform time was 340.12 ms versus 312.80 ms (8.03% lower). Earlier separate batches showed worse candidate timings; system-load differences were plausible, not proven. Six samples per variant and build/cache variability limit causal and generalization claims. The final acceptance run recorded 1,471.29 ms and 294.50 ms respectively; it is one observation, not a percentile benchmark.

## Real full-stack acceptance

A separate authenticated live browser run used production Next.js and a real compiled test-mode Fastify backend with the embedded BullMQ worker, disposable PostgreSQL 17 and Redis 7, and actual GitHub archive ingestion. The first attempt was blocked by exhausted unauthenticated GitHub quota; an authenticated retry passed without source changes. No live Gemini inference was invoked.

| Observation                                         | Result                                     |
| --------------------------------------------------- | ------------------------------------------ |
| Repository                                          | `pmndrs/zustand`                           |
| Snapshot                                            | `5d66d53be80363b94491868b41325ea058fd16bb` |
| Ingestion                                           | Ready, 100%                                |
| Parsed / skipped files                              | 49 / 90                                    |
| Persisted raw edges                                 | 696                                        |
| File projection                                     | 49 nodes, 83 edges                         |
| Inspected file                                      | `src/vanilla.ts`, 8 children               |
| Scoped function projection                          | 9 nodes, 1 edge                            |
| Browser page/console errors and unexpected requests | 0                                          |

Graph API and DOM identities matched; search made no graph requests, inspection and semantic drill/history restoration passed, and the narrow viewport did not overflow horizontally. Three migrations were applied; the API shut down gracefully and both disposable containers were removed. The 265 committed source hashes were preserved. The exact token was not found in 21 scanned client assets; this is a bounded check, not a credential-security proof.

## Reproduction and release boundary

Use the root README for local startup and the CI workflow for isolated integration and browser test configuration. Browser smoke tests require four distinct synthetic sentinel values and an explicit public API origin; no provider key is needed. The risk-report integration suite requires its own disposable Redis DB 15 and matching ownership marker. Never run it against shared or production Redis. Historical external runners and raw evidence are not tracked; the exact live run cannot be reconstructed from a fresh clone alone. The acceptance evidence receipts are retained externally:

- Regression: SHA-256 `62e3f3fb07f3b1f26b3d594fd277e47084ef59ea88c82ea5a8464c6b655250cf`.
- Commit: SHA-256 `465249b469ef3807d139dbe64f74b3883a896dcc2b343e281d4bdc44cd84fc8b`.
- Live stack: SHA-256 `f6e3c126c933010448911a4d6c40fc8446d5a2061b6f9d3ba10d9014dbcf1300`.

Remote CI and merge are separate release gates. Hosted performance, broad browser compatibility, complete accessibility compliance and Phase 9 impact/risk-report presentation remain outside this acceptance.
