# Phase 7: Citation-Grounded Gemini Risk Reports

Phase 7 adds a backend migration-risk report endpoint over persisted deterministic dependency graphs. Static extraction remains independent of the model. The application resolves source identities and coordinates; model output is advisory, not proof of runtime behavior or permission to execute code.

**Acceptance decision (2026-11-30):** accepted with documented minor semantic caveats for the controlled synthetic workload. Git checkpoint, mandatory PR checks and merge are pending at authoring time. At the developer's direction, live end-to-end tests on the three frozen public repositories are deferred to Phase 7.9, after merge. No hosted deployment or real-repository AI benchmark is claimed.

## 1. Architecture and provenance

- Core and worker: physical line indexing and versioned node/call-site snippet provenance travel through validated parser IPC and graph persistence. Migration `0002_lyrical_weapon_omega.sql` adds nullable `snippet_start_line`, `snippet_end_line`, `snippet_truncated`, corresponding call-site columns, and `graph_provenance_version` plus CHECK constraints. New graph publication persists provenance atomically with the ready transition. Legacy absent provenance remains distinguishable; no invented coordinates are assigned.
- Database: bounded evidence retrieval reuses deterministic blast radius and authoritative persisted graph identities. Callable targets use reverse `CALLS`; file/folder targets retain conservative file-wide propagation. See [Phase 6 graph semantics](./phase-6-graph-queries.md). The service does not ask an LLM to discover graph edges.
- Evidence preparation: classify provenance and availability, redact sensitive patterns, trim within represented source coordinates, preserve the call-site anchor, deduplicate and track coverage/exclusions. Candidate ceilings are one target, ten impacted nodes and twenty call sites (31 total); model-visible snippet ceilings are 4,096 / 1,500 / 300 characters respectively. Final serialized evidence is bounded to 32 KiB UTF-8 including metadata. Bounded selection is not exhaustive context.
- Inference: resolve insufficient evidence before dispatch, consult the internal generated-report cache, reserve quota before each provider attempt, validate output schema and evidence references, and resolve citations from the server's evidence catalog. IDs `E0`, `E1…`, `C1…` refer to target, impacted node and call-site evidence. Affected qualified names must match cited dependent evidence. Public output separates deterministic facts, analysis and citations; internal raw snippets and cache metadata are not exposed as extra response fields.

## 2. HTTP contract and failure behavior

`POST /api/v1/repos/:repoId/nodes/:nodeId/risk-report` accepts normalized UUIDs, a strict JSON body (4 KiB route limit), `maxDepth` 1–3 (default 2) and optional `hubThreshold` 1–10,000 (omitted resolves to configured `HUB_THRESHOLD`, default 30). Unknown body fields and nonempty query parameters are rejected. Example body:

```json
{
  "maxDepth": 3,
  "hubThreshold": 30
}
```

Responses use `Cache-Control: no-store`, independent of the server-side Redis cache. The shared strict response schema is authoritative (`packages/shared/src/risk-report-contracts.ts`). HTTP 200 analysis variants:

| Status                  | Meaning                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------- |
| `generated`             | Valid structured model output with server-resolved evidence citations                 |
| `insufficient_evidence` | No impacted nodes, eligible evidence or dependent evidence; no invented report        |
| `degraded`              | Output schema or citation-validation recovery exhausted; deterministic facts retained |

Risk labels (`low`, `medium`, `high`, `unknown`) are advisory. Infrastructure failures do not become fabricated generated reports. Validation and existing graph readiness/budget errors retain safe HTTP semantics. Selected inference errors:

| HTTP | Code                          | Meaning                                                     |
| ---: | ----------------------------- | ----------------------------------------------------------- |
|  429 | `AI_QUOTA_EXHAUSTED`          | Local daily attempt allowance exhausted                     |
|  429 | `AI_PROVIDER_QUOTA_EXHAUSTED` | Upstream quota rejection                                    |
|  503 | `AI_QUOTA_UNAVAILABLE`        | Quota storage unavailable or timed out                      |
|  503 | `AI_PROVIDER_UNCONFIGURED`    | Provider configuration missing                              |
|  503 | `AI_PROVIDER_UNAVAILABLE`     | Sanitized upstream/transport failure                        |
|  503 | `AI_RISK_REPORT_BUSY`         | Admission saturated                                         |
|  503 | `SERVICE_UNAVAILABLE`         | Shutdown or cancellation where an HTTP response can be sent |
|  504 | `AI_PROVIDER_TIMEOUT`         | Provider timeout                                            |
|  504 | `AI_RISK_REPORT_TIMEOUT`      | Overall request deadline                                    |
|  500 | `INTERNAL_ERROR`              | Unexpected internal failure                                 |

See `apps/api/src/routes/risk-report.ts` and `apps/api/src/services/risk-report-service.ts` for exact mappings and precedence. Shared graph readiness, expiry and budget semantics are described in the Phase 6 report.

## 3. Provider, cache, quota, admission and security

| Control                  | Production default / bound                                                                                |
| ------------------------ | --------------------------------------------------------------------------------------------------------- |
| Provider                 | Fixed Gemini HTTPS generateContent endpoint; plain model identifier; redirects rejected                   |
| Configuration            | `GEMINI_API_KEY` and `GEMINI_MODEL`; no live inference required for automated tests                       |
| Tested model             | `gemini-3.5-flash-lite` (Archon free-tier project, 2026-11-30)                                            |
| Deadline                 | 15 s overall service deadline, subordinate operations constrained by remaining time                       |
| Provider payload         | 96 KiB request, 128 KiB response, 8,192 output-token ceiling                                              |
| Attempts                 | At most two; corrective retry for invalid output/citations when time remains, not general transport retry |
| Local quota              | 200 daily provider-attempt reservations; atomic Redis UTC-day accounting                                  |
| HTTP risk-report limiter | Separate per-IP Redis bucket, 10 requests / hour; fail closed                                             |
| In-process AI admission  | 1 embedded / 2 standalone; bounded, fail-fast; separate from graph-query admission                        |
| Cache                    | Generated response only; 900 s TTL; 256 KiB value cap; bounded operations                                 |
| Cache policy             | `risk-report-v2`; format 1; key prefix `archon:cache:ai-risk-report:v1:default:`                          |

The SHA-256 cache fingerprint binds policy version, configured model, normalized request parameters, repository snapshot, deterministic facts, coverage and finalized redacted evidence with exact coordinates and truncation metadata. Policy v2 invalidates old v1 fingerprints without changing the key namespace or serialized format. Exact replay does not refresh TTL and does not reserve provider quota. Reservations are counted before dispatch; failed calls and corrective attempts consume allowance. Local quota is not proof of upstream receipt, token usage, billing or provider entitlement. Provider limits and free-tier availability must be rechecked before deployment.

Repository snippets/comments/identifiers are untrusted data, never instructions. The strengthened system instruction forbids invented side effects, distinguishes actual argument expressions from conditional guards, requests conditional change-impact wording and preserves uncertainty about redaction/truncation. These are probabilistic model controls, not a guarantee against prompt injection or hallucination. The server validates schema, evidence identities and dependent qualified names; it cannot mechanically prove semantic entailment. Never execute target code or model recommendations as part of report generation.

Provider credentials are supplied privately to the application, not to repository source or parser-child environments. Safe public errors and logs omit raw upstream bodies and credentials. Redaction is bounded pattern-based protection, not exhaustive secret detection. Live harnesses used masked input and disposable containers; privileged Docker operators can access container environment values while the container exists, and managed plaintext cannot be deterministically zeroized. Container removal proves absence, not erasure of all historical copies.

## 4. Automated verification

Accepted source snapshot: feature-branch HEAD `24a5c665149edb5acf22ce7690faa8ebae729399` plus 82 changed/untracked source files, including five reviewed Phase 7.5C corrections. The tested state was not identified by HEAD alone. The corrected image manifest below pins the actual source snapshot.

| Gate                                     | Recorded result                       |
| ---------------------------------------- | ------------------------------------- |
| Format, strict lint, typecheck and build | Passed                                |
| Unit suites                              | 469/469 tests, 52 suites              |
| Real-service integration suites          | 79/79 tests, 14 suites                |
| Total                                    | 548/548 tests, 66 suites              |
| Import isolation                         | 11/11 (included in unit total)        |
| Risk-report route integration            | 13/13 (included in integration total) |

Integration uses PostgreSQL 17 and Redis 7. The risk-report route suite requires a fresh, separate loopback disposable Redis, database 15, and an ownership marker `archon:test-infra:disposable-owner:v1`. Set `ARCHON_RISK_REPORT_TEST_REDIS_URL` to that instance's loopback URL ending in `/15`, and `ARCHON_RISK_REPORT_TEST_REDIS_OWNER_TOKEN` to the matching unique marker value. Verify marker-only state before and after the run, and remove only the owned disposable instance. Never point these settings at shared development or production Redis. Without these prerequisites the suite can skip; a green command alone does not establish 79 passing integration tests. The accepted recovery used `npx vitest run --config vitest.integration.config.ts --maxWorkers=1 --no-file-parallelism` with the owned Redis setup. See the integration test source for exact ownership and connection checks.

The original full test pass and the subsequent focused correction/full verification are preserved as separate evidence. An initial integration execution skipped 13 tests because dedicated Redis prerequisites were absent; the subsequent owned-Redis recovery passed all 79. The later final Git/CI gate is separate from this recorded result.

## 5. Controlled live acceptance (Phase 7.5)

### Methodology and image identity

The original 7.5A/B runs checked migrations, fixture provenance, cache/rate limit/quota behavior and the complete synthetic live workflow. Semantic review found unsupported side effects and incorrect guard-variable argument-flow claims in the initial R5 report. Phase 7.5C strengthened grounding instructions, added regression tests, bumped the cache policy to v2 and rebuilt a derived immutable image with forced TypeScript compilation. The previous image/evidence was preserved.

- Corrected image: `archon-phase75c-app:20261130-212157-2868c338efd3`.
- Image ID: `sha256:bc83c65691fbfa9fd3a40d304b99ffe12993e4bca365a043ab0e672343b70412`.
- Embedded source manifest SHA-256: `c432a32cacad33db87e6434eea9e004ca9fa99a7a6855798f2851979f6875da0` (173 source entries, 82 checkpoint files).
- Linux x64, Node 24.14.0; actual compiled Fastify application with embedded worker enabled; separate fresh PostgreSQL 17 and Redis 7 resources. Three migrations, four tables and 25 verified constraints; directly seeded synthetic fixture with nine files, 26 graph nodes and ten edges. This is not repository ingestion or active parser execution.
- Application cgroup limit 512 MiB, swap disabled; external data stores excluded from measured cgroup. Sequential requests, 61 s cold-request pacing, isolated resource names, masked credential entry, verified ownership and cleanup. Ordinary Docker bridge egress is not a destination-restricted firewall.

### Final uninterrupted five-scenario run

Run `13372db4cd4e`, recorded 2026-11-30, exit 0; machine classification `AUTOMATED_VALIDATION_PASSED_PENDING_SEMANTIC_REVIEW`. Independent review is recorded here, not by editing the machine report.

| Scenario                | HTTP | Latency (ms) | Reservations | Reviewer verdict                          |
| ----------------------- | ---: | -----------: | -----------: | ----------------------------------------- |
| R1 — isolatedLeaf       |  200 |        70.13 |            0 | Pass: NO_IMPACTED_NODES                   |
| R2 — parseConfig        |  200 |     2,648.03 |            1 | Pass: direct caller, conditional contract |
| R3 — parseConfig replay |  200 |        55.86 |            0 | Pass: exact body, unchanged expiry        |
| R4 — validateSession    |  200 |     2,958.49 |            1 | Pass with caveat: transitive flow         |
| R5 — dispatchJob        |  200 |     4,029.91 |            1 | Pass with caveats: actual argument flow   |

All five passed automated schema, deterministic parity, structural citation and quota checks. The three cold reports completed on the first attempt, mean 3.21 s (n = 3). The observed R2/R3 speedup is approximately 47.4x; these are single-run round-trip observations, not p95, a statistical accuracy estimate or a production SLA. Redis started at 194/200 and ended at 197/200, exactly three reservations. Cache replay preserved the expiration timestamp; R3 made no additional reservation.

Targeted successful R2/R3 run `2e9beed461a2` independently reproduced direct report and exact replay with one reservation, final quota 197 from seed 196, 85.59 MiB peak and 326 samples. Earlier targeted R4 run `6ce32d9485f3` produced a grounded R5 but failed R2 with provider unavailability; it is partial evidence, not a complete success.

### Semantic acceptance and caveats

- R1 returned insufficient evidence and no invented migration advice. R2 correctly described default-port handling and `initApp` consuming the returned `port` property; its risk judgment was conditional on return-contract preservation. R3 exactly replayed R2.
- R4 correctly described the validation boolean flowing through `requireAuth` to `handleAccountRequest`, but overgeneralized the effect of any contract/behavior change.
- R5 correctly described string concatenation and the conditional job-name expression in `runBillingSync`, with the endpoint as the second argument. It did not repeat the original unsupported side-effect/direct credential-argument claims. The audit endpoint is a variable initialized with a literal, not itself a literal argument expression; the new report also overstates the consequences of any signature/behavior change. Redacted endpoint userinfo is not proof that no credential data exists in the original endpoint.
- Review verdict: accepted with minor wording caveats. Four known synthetic secret values were absent in the reviewed final archive; this does not prove universal redaction or semantic accuracy. Citation validation proves identity and structure, not factual entailment. Static reachability does not establish runtime failures.

### Resource and cleanup observations

Final full run: kernel cgroup peak 89,550,848 bytes (85.40 MiB, 16.68% of 512 MiB), 865 samples, median 250 ms, largest gap 255 ms; zero swap, memory-limit/OOM events and restarts. Application exited naturally with code 0 after SIGTERM; all run-owned containers, volumes and networks were confirmed absent, no unresolved Docker operations remained, and all 82 baseline files were preserved with zero staged files. Sampler/helper overhead contributes to measured memory. No post-removal cgroup measurement or hosted performance guarantee is claimed.

### Historical failure and reservation accounting

| Run                 | Local reservations | Outcome                                         |
| ------------------- | -----------------: | ----------------------------------------------- |
| Original Phase 7.5B |                  3 | Technical pass; semantic correction required    |
| Targeted R1         |                  1 | Provider unavailable                            |
| Targeted R2         |                  0 | Stale internal probe pin before dispatch        |
| Targeted R3         |                  0 | Quota range check rejected seed before dispatch |
| Targeted R4         |                  2 | R5 success, R2 provider unavailable             |
| Remaining R2/R3     |                  1 | Automated pass                                  |
| Final full          |                  3 | Automated pass and independent acceptance       |
| Total               |                 10 | Local reservations, not upstream billing        |

Infrastructure rehearsals consumed no provider reservations. The developer authorized additional bounded test requests beyond the original six-reservation experimental allowance; production quota/retry policies did not change. Recovery runner defects were external to the production implementation. One earlier upstream 503 was corroborated by AI Studio; the later sanitized provider failure does not independently establish the exact upstream HTTP status.

## 6. Evidence provenance and reproduction boundary

The final combined evidence archive `archon-phase-7-final-evidence-20261130-233929.zip` contains 36 evidence files plus an integrity manifest; its SHA-256 is `7e2ffc817a83a6c94d99aff4dc6569fdfc6b8b972dffb53267ff394e2bff1dc2`. All 36 manifest lengths and hashes and ZIP CRC were independently verified. It contains the targeted and final full reports, raw responses, prepared fixture/oracle records, citation/semantic packets, quota/cache audits, telemetry and cleanup. Preserve original machine reports unchanged.

Earlier evidence: `archon-phase-7-5a2-verified-evidence.zip` SHA-256 `dc4178efcfd1f0341b2821fdae4a1110479b4d8e5a20b37ebf89f22220a0dc55`; original live `archon-phase-7-5b-live-evidence-0222f80b7402.zip` SHA-256 `1a6822212fff6b275c768a59c0f13eb84f43e5e2926ee32aa49a07e0c92cd5a4`. Store these externally, with original checkpoint files and runner packages. Do not commit raw experimental records, credentials, downloaded snapshots or compiled artifacts.

Final external runner `Archon-7.5C.4-final-full-R1.zip`, component-manifest SHA-256 `3337e12e548fb5d842208fd846cee0d2288c90fcc674492904cbd55f2cb16e2f`. It validates immutable image/source pins, rehearses disposable infrastructure without a key, and requires explicit single-use live authorization. Historical harnesses and evidence are not part of this repository; a fresh clone alone is insufficient for exact historical reproduction. Do not delete authorization locks or blindly rerun historical scripts. Fresh reproductions require newly owned resources, current quota authorization and independent review.

## 7. Historical follow-up scope and subsequent status

The planned Phase 7.9 workload targeted these frozen public repository snapshots:

| Repository                            | Pinned commit                              |
| ------------------------------------- | ------------------------------------------ |
| `pmndrs/zustand`                      | `9fed2eb2f3af672da9f7bf694b996df3831fc207` |
| `vercel/nextjs-subscription-payments` | `bdd0813206e47e6b218d42f15a7976c8a0d3c3eb` |
| `shadcn-ui/taxonomy`                  | `298a8857c7128a0d121e7f699dfd729f23b3966d` |

Historical parser/persistence/query benchmarks on these repositories are not Phase 7 live AI validation. Reuse verified snapshots, compare compatible graph projections and frozen sampled scores without changing denominators, select representative direct/transitive/complex targets before inference, independently review generated claims and measure ingestion, inference/cache, quota and resource use. No code modification is required to start that validation. Investigate any actual failure separately.

The controlled 512 MiB result measures an idle embedded worker plus sequential AI traffic. It does not establish simultaneous ingestion/parser/inference capacity, long-duration memory retention, hosted free-tier feasibility, broad prompt-injection resistance or the PRD sub-8-second p95 target. At the Phase 7.5 checkpoint these frontend and deployment milestones remained future work. Subsequently, Phase 7.9 received technical acceptance with semantic qualifications (external report `archon-phase-7-9f-independent-review-93472091d797.json`, SHA-256 `ee07861e5ef9042e775eca5fe1ce063821d30ae397b076b4a925ad0e8a8e02de`). Phase 8 frontend implementation and local acceptance are recorded in [the frontend report](./phase-8-frontend.md). Change-impact presentation, embeddings/search and hosted deployment remain future scope.
