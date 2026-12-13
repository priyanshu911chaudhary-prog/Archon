# Validation and measured results

## Current local engineering baseline

The final Phase 11.1 main validation ran on 2026-12-11 UTC (2026-12-12 IST). It exercised the actual local main checkout after synchronizing installed dependencies to the authenticated lockfile. It is not a new hosted deployment, a live-provider acceptance run or evidence that this working-source state has already been published.

| Category                                     | Passed | Failed / skipped |
| -------------------------------------------- | -----: | ---------------: |
| Unit (Vitest; 88 files)                      |    821 |                0 |
| Integration (PostgreSQL and Redis; 15 files) |     84 |                0 |
| Production Chromium (one specification)      |     18 |                0 |
| Total                                        |    923 |                0 |

All 923 exact historical test identities were matched; the browser report recorded no flaky outcomes. Formatting, TypeScript, strict ESLint, backend compilation, production Next.js build, Drizzle generation and dependency parity passed. Integration used disposable PostgreSQL 17/pgvector and two owned Redis 7 containers; the final integration run took 11.47 seconds. All three containers were removed, the dedicated risk Redis ownership and database cleanup checks passed, and the receipt records private configuration restoration. The suite uses controlled provider behavior and browser API fixtures; it does not measure live inference latency.

The final baseline preserved all 308 tracked paths and 25 approved working-tree modifications. The committed parent (`7b0a70e35d22f4ba289f09cf543f72c38d8db4b0`) is not the same as the later validated uncommitted source inventory. The installed lockfile resolution of `minimatch` is 11.0.10. All 542 installed version records, 145 absent optional entries and six workspace links matched the accepted installation inventory; 11 migration/metadata files remained byte-identical. See [Security](security.md) for the fresh audit and residual development advisory.

## Test environment

| Component             | Recorded version / configuration                       |
| --------------------- | ------------------------------------------------------ |
| Host                  | Windows / PowerShell; Docker Desktop Linux containers. |
| Node.js / npm         | 24.14.0 / 11.14.1.                                     |
| TypeScript / Vitest   | 6.0.3 / 5.1.2.                                         |
| ESLint / Prettier     | 10.16.0 / 3.10.1.                                      |
| Next.js / React       | 16.4.6 / 19.3.1.                                       |
| Playwright / Chromium | 1.65.1 / 159.0.8154.6.                                 |
| Database / queue      | PostgreSQL 17 with pgvector / Redis 7 and BullMQ.      |

## Interface observations

The final main screenshots reproduce the quantitative fixture-specific layout targets. These are full document heights, not human task duration or measures of satisfaction.

| Scenario                                       | Reference height | Final main | Change | Target ceiling |
| ---------------------------------------------- | ---------------: | ---------: | -----: | -------------: |
| Mobile dense Search (20 results, 390 px width) |         5,533 px |   2,922 px | -47.2% |       3,000 px |
| Mobile Risk Report overview (390 px width)     |         3,917 px |   1,755 px | -55.2% |       2,000 px |
| Desktop dense Search (1,440 px width)          |         2,637 px |   1,542 px | -41.5% |       1,600 px |

The mobile references are the pre-remediation fixture measurements. The desktop reference is the intermediate defective candidate, not the earlier G-B workspace (1,458 px). The desktop fix positions visually concealed metadata within its own result row; the controlled reversible experiment retained all 20 results and workbench scroll height while removing the excess document overflow. Final footer bottom was 1,542.234375 px and document height 1,542 px.

The separate remediation audit examined 39 runtime observations and recorded no horizontal document overflow or detected hidden-region tab stops. The existing graph focus targets remain accessible; three new bypass/entry/exit controls avoid navigating every potential graph element. The browser checks exercise graph keyboard bypass, Escape, Search preview return focus, Risk citation/backlink and browser-history navigation, and graph identity preservation. Selected stable-theme text contrast checks for Search mode, graph direction and appearance all met 4.5:1 (observed range 6.79:1–19.90:1). Evidence link height was measured at 24 px in the remediation observations. These checks are targeted accessibility evidence, not WCAG certification or assistive-technology coverage across all user agents.

The [user guide](user-guide.md) includes authentic screenshots from the final main test archive. Screenshots use controlled fixtures and synthetic data; they are not live customer or provider evidence.

## Graph performance

The separate Windows isolated quality baseline and coordinated remediation comparison used the same original 500-node/1,000-edge browser timing scenario with four runs per variant. The workload measures navigation to complete graph DOM and zoom input to observed transform, including browser/test observation overhead. The final desktop-only positioning fix did not trigger another extended benchmark; the final main regression still checked the large graph's identities and interactions.

| Metric                              | Before median | Remediation median | Change |
| ----------------------------------- | ------------: | -----------------: | -----: |
| Navigation to complete graph DOM    |      893.4 ms |           868.1 ms | -2.83% |
| Zoom to observed viewport transform |      175.8 ms |           183.5 ms | +4.38% |

Navigation was slightly faster and zoom slightly slower in these samples. The small sample, different available system memory and potential initialization/caching effects do not establish a persistent speedup or regression. The graph topology remained complete.

Two additional trials at each smaller size provided exploratory scaling observations:

| Synthetic workload      | Median DOM readiness | Median zoom response | Trials |
| ----------------------- | -------------------: | -------------------: | -----: |
| 50 nodes / 100 edges    |             556.4 ms |              74.2 ms |      2 |
| 250 nodes / 500 edges   |             692.3 ms |             122.7 ms |      2 |
| 500 nodes / 1,000 edges |             868.1 ms |             183.5 ms |      4 |

The short smaller-graph frame and heap observations do not prove sustained 60 FPS, leak-free operation or a production latency percentile. No graph layout algorithm rewrite was needed for the final correction.

## Historical measured workloads

Historical experiments remain separate from the current 923-test result. The following numbers are preserved from the linked reports; they were not rerun as part of the final main validation.

| Experiment                                              | Observed result                                                                                           | Interpretation                                                                                                                                       |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Static extraction evaluation](../scripts/README.md)    | 77/77 imports; 160/160 primary calls; 160/163 broader calls; no sampled false positives.                  | Purposive 30-file sample of 234 inventoried source files on three pinned repositories, using frozen AI-assisted annotations. Not universal accuracy. |
| [Phase 4 parser isolation](phase-4-parser-isolation.md) | 194.95 MiB peak under 512 MiB Linux cgroup; three sequential live ingestions.                             | Historical no-op graph handoff; not current persistence or simultaneous load.                                                                        |
| [Phase 5 persistence](phase-5-graph-persistence.md)     | 211.11 MiB pre-shutdown peak; 11/11 sequential jobs.                                                      | Standalone local-tarball ingestion; not sustained or hosted capacity.                                                                                |
| [Phase 6 graph queries](phase-6-graph-queries.md)       | 700/700 valid primary blast-radius responses; per-workload p95 6.00–48.86 ms.                             | Local Docker bounded workloads, not hosted latency.                                                                                                  |
| [Phase 7 risk inference](phase-7-ai-risk-reports.md)    | Three cold synthetic observations 2.65–4.03 s; exact replay 55.86 ms.                                     | Qualified advisory semantics; not p95 or concurrent parser/inference capacity.                                                                       |
| [Phase 9 live browser](phase-9-change-impact.md)        | One Zustand observation; 32 impacted nodes, 15 cited evidence identities, cold 3.691 s and replay 173 ms. | Structural citation validity does not prove semantic entailment.                                                                                     |
| [Phase 10 search](phase-10-semantic-search.md)          | Mean Recall@10: keyword 76.39%, semantic 100%, hybrid 87.50%; median requests 80.24, 580.49, 637.29 ms.   | Twelve known-target queries, 315 indexed nodes, 36 retrievals; not exhaustive relevance or hosted performance.                                       |

The [Phase 8 frontend report](phase-8-frontend.md) and [Phase 11 responsive report](phase-11-ui-redesign.md) record their own historical browser runs and comparative measurements. Different workloads, variants, cache states and methods must not be treated as a single comparable speed series.

## Evidence identifiers

The raw validation archives and execution reports are retained outside Git. The following SHA-256 digests identify the exact historical main validation evidence, not files bundled into the repository.

| Record                                | SHA-256                                                            |
| ------------------------------------- | ------------------------------------------------------------------ |
| Accepted main working-source manifest | `1cf9a9386f22af713a0c2cc9432b0c98aeb193748917f12ea2bafb4bb412522c` |
| Final main validation archive         | `5c22b0b9a9845e71642574bdc0a24d92fe68a4d3742d6400e0996bced954f8de` |
| Main validation receipt               | `3524b079120e4de6bcb997459449ba1825899c27f6b1316fb9623debb0b5aa88` |
| Unit JSON report                      | `d8596b70902cb0ec3111ebe33409629b290bbdee69e51db72694329eb75ea50e` |
| Integration JSON report               | `f7bc2d92b5e6ef8a64d7e32dd51639b0262598453e6205f64e3c8fc682ed0c6e` |
| Chromium JSON report                  | `a4f2937e80c193077d7d2d34db19d0524e6c6efc5e097fcd361ce8f5e6cb2c3a` |
| Production npm audit                  | `a3c807826826b527de87d06d6ad41f6d9a4ad6c20604641b9e3ac9a113f348af` |
| Complete npm audit                    | `409dd7c0dcee15e995568a3c82db1638dff740ee668f9a8dd6bf65c7899f89b1` |

## Reproduction and release limits

Use the [contributing guide](../CONTRIBUTING.md) and [CI workflow](../.github/workflows/ci.yml) for quality commands, controlled production Chromium configuration and disposable integration infrastructure. Verify exact source and dependency versions, inspect full test reports rather than counts alone, and reject skipped or missing identities. Historical external benchmark controllers are not all committed, so a fresh clone does not reproduce every archived experiment automatically. Do not rerun paid provider benchmarks without a reason and separate budget approval.

The local checkpoint establishes neither cloud readiness nor universal static/semantic accuracy, complete WCAG compliance, security certification, reliable production p95 latency, long-duration memory retention or simultaneous ingestion/inference capacity. Release publication, remote CI and hosted verification remain separate gates.
