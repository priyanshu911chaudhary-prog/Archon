# Phase 11 — Responsive Investigation Interface

## Scope and architecture

The frontend prioritizes the confirmed repository graph and groups related investigation controls around it. The redesign preserves the existing Fastify API, BullMQ ingestion pipeline, PostgreSQL schema, graph contracts, deterministic graph algorithms, query identities and explicit provider-operation boundaries. It does not introduce a database migration or new backend endpoint.

The App Router retains the existing route structure, canonical identifier validation, session and query providers. Shared presentation controls use native button and input semantics, Class Variance Authority, clsx and Tailwind Merge. Lucide supplies icons; Radix Dialog supplies graph help with keyboard dismissal and focus restoration. React Flow, Dagre and TanStack Query retain their existing versions. The frozen dependency change adds eight direct packages and 44 lockfile records without upgrading or removing existing resolved packages. Some of the selected primitives are available for future presentation work but are not used by every screen.

## Using the interface

1. Submit a supported public JavaScript/TypeScript GitHub repository from the landing page. The job page displays the last confirmed lifecycle stage and authoritative progress, not an estimated completion time. Failed and superseded jobs have distinct status treatments.
2. Open the confirmed architecture workspace. Use folder, file or function projections and visited-view navigation to change scope. Pan, zoom and fit the graph without requesting a new projection. Select a node for investigation; the local node browser provides a keyboard-accessible alternative to the canvas.
3. Inspect stored source and incoming/outgoing dependency evidence. Use the impact and hub controls explicitly to investigate structural change propagation. A node labelled “Not a direct neighbor” may still be transitively related.
4. Open repository code search and select keyword, semantic or hybrid retrieval. Check embedding coverage and continue indexing explicitly when needed. Partial indexing and provider fallback remain labelled; opening the panel alone does not request indexing or retrieval.
5. Generate an advisory report explicitly when desired. Deterministic structural facts remain separate from Gemini analysis and citation evidence. Risk reports and embedding-backed operations may consume provider quota and process bounded, redacted evidence externally.

The desktop workspace places the graph alongside a contextual investigation column. Narrow screens stack panels and offer investigation shortcuts and return-to-map navigation. Light and dark appearance are controlled by the application shell; appearance defaults to light on reload. Graph help describes the analyzed snapshot and interaction modes.

## Verification

The isolated Windows release candidate passed 807 unit tests, 84 integration tests using disposable PostgreSQL and Redis resources, and 16 Chromium tests using controlled browser API fixtures. All 903 historical Phase 10 regression identities were retained; four additional unit tests cover controls, input references, theme continuity and graph help. The candidate also passed formatting, backend compilation, route generation, frontend and browser typechecking, full ESLint and the production frontend build. No provider credentials were supplied to the browser capture. The test-owned PostgreSQL and two Redis containers were removed after integration testing.

The same 32 runtime/configuration/test replacement payloads were subsequently applied to the local feature branch; all 275 unrelated original paths retained their source hashes. Local application passed the dependency installation and compilation/quality gates. The complete 907-test suite was not repeated in the actual development checkout. The validation is not a new hosted or live-provider acceptance run.

| Regression category | Phase 10 | Phase 11 |
| ------------------- | -------: | -------: |
| Unit                |      803 |      807 |
| Integration         |       84 |       84 |
| Chromium            |       16 |       16 |
| Total               |      903 |      907 |

## Responsive observations

The original and refined browser captures used a controlled four-file dependency fixture. Initial drawable canvas visibility increased from zero to 77.60% on desktop (1440 × 900), 98.12% on tablet (768 × 1024) and 93.07% on mobile (390 × 844). Drawable widths changed from 796/668/306 pixels to 973/716/346 pixels, respectively. The mobile zoom controls measure 40 × 40 pixels and are initially visible. All 66 final candidate screenshots had no document-level horizontal overflow.

Mobile document scroll displacement during the scripted node-selection and impact-activation actions decreased from 1,483/871 pixels to 18/0 pixels. These measurements start from the located controls and are not end-to-end human task-completion measurements. The fitted graph may still contain very small labels; zoom, pan and node browsing are alternatives. Narrow-screen investigation panels remain stacked.

## Comparative large-graph measurements

The final refinement and its immediately preceding R2 workspace candidate were measured sequentially on the same Windows stage, Chromium and synthetic 500-node/1,000-edge fixture. Each build had one warm-up and five measured trials. The complete graph was retained in every trial.

| Metric                      |          R2 | Final refinement | Change |
| --------------------------- | ----------: | ---------------: | -----: |
| Median render time          |  1,058.6 ms |       1,031.8 ms |  -2.5% |
| Median zoom response        |    121.4 ms |         146.5 ms | +20.7% |
| Generated static JS and CSS | 1,344,851 B |      1,346,577 B | +0.13% |
| Estimated gzip total        |   412,013 B |        412,380 B | +0.09% |

The zoom slowdown is a recorded release consideration. Five sequential trials do not establish a persistent regression or a statistically powered latency estimate. Asset counts cover all generated static JavaScript and CSS, not per-route transfer sizes. The measurements compare the final refinement to R2, not the original Phase 10 implementation; they do not establish overall performance improvement.

## Security and remaining limits

The candidate npm audit reported zero production findings and the same four moderate development findings associated with the existing Drizzle Kit/esbuild dependency chain. No new findings were reported at that checkpoint. Audit results may change as vulnerability databases are updated.

The checks cover keyboard activation, focus, responsive overflow and selected light/dark interactions; they do not constitute comprehensive WCAG certification or human usability testing. Individual semantic assertion-level review of all constraining source and tests remains incomplete. A complete historical compiled-build hash inventory is unavailable. These limitations, the observed zoom slowdown and live-product evaluation scope must remain explicit in the release review. Cloud deployment is outside this frontend change.
