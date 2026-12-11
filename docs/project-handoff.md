# Archon engineering handoff

This guide is the current entry point for maintenance. It describes the final locally validated Phase 11.1 source baseline, not a published release or hosted deployment. The actual current source and execution evidence remain authoritative.

## Current status

| Area                          | Status                                                                                                     |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Ingestion and static analysis | Implemented; isolated parser and deterministic graph extraction.                                           |
| Persistence and graph queries | Implemented; atomic ready publication, ownership fencing and bounded structural queries.                   |
| Change impact and hubs        | Implemented; deterministic graph-derived facts and evidence inspection.                                    |
| AI risk reports               | Implemented; optional server-side provider with qualified semantic evidence.                               |
| Repository search             | Implemented; explicit keyword, semantic and hybrid retrieval and bounded indexing.                         |
| Responsive workspace          | Locally validated; graph-first navigation, compact mobile Search and report sections, keyboard entry/exit. |
| Dependency security           | Zero reported production findings; temporary development-only exception remains open.                      |
| Hosted deployment             | Not performed.                                                                                             |

The accepted engineering checkpoint contains 308 tracked source/configuration/documentation paths before this documentation update, with 25 approved working-tree modifications and no staged changes. Its committed parent is `7b0a70e35d22f4ba289f09cf543f72c38d8db4b0`; the accepted uncommitted working-source manifest SHA-256 is `1cf9a9386f22af713a0c2cc9432b0c98aeb193748917f12ea2bafb4bb412522c`. Do not represent the later validated working-source state as already present in that commit. The final local run passed 821 unit, 84 real-service integration and 18 production Chromium identities (923 total). The lockfile and installed dependency parity were verified. See [validation](validation.md) for the complete scope and evidence identifiers.

## Current technical references

- [README](../README.md): product overview and startup.
- [Architecture](architecture.md): ingestion, persistence, graph semantics, API contracts and state ownership.
- [User guide](user-guide.md): current interface and workflows.
- [Security](security.md): untrusted data, provider boundaries and residual dependency advisory.
- [Validation](validation.md): exact local evidence, responsive measurements and historical workload boundaries.
- [Deployment prerequisites](deployment.md): configuration, operational checks and remaining hosted gates.
- [Contributing](../CONTRIBUTING.md): review, test and publication discipline.

## Historical technical record

The detailed phase reports are retained at their respective historical checkpoints. Their earlier statements about future functionality, test counts, commit status or deployment plans must not override current implementation or the final validation report.

| Report                                                        | Historical scope                                                                         |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| [Parser isolation](phase-4-parser-isolation.md)               | Restricted parsing, subprocess supervision and frozen accuracy/resource evaluation.      |
| [Graph persistence](phase-5-graph-persistence.md)             | Ownership generations, atomic graph publication and Linux persistence benchmarks.        |
| [Graph queries](phase-6-graph-queries.md)                     | Semantic zoom, BFS, hubs and constrained query benchmarks.                               |
| [AI risk reports](phase-7-ai-risk-reports.md)                 | Evidence provenance, quotas, cache, structured inference and controlled live validation. |
| [Frontend](phase-8-frontend.md)                               | Interactive architecture workspace and historical live browser validation.               |
| [Change impact](phase-9-change-impact.md)                     | UI integration and qualified real-repository advisory observations.                      |
| [Semantic search](phase-10-semantic-search.md)                | Embeddings, known-target evaluation and controlled live retrieval.                       |
| [Responsive investigation interface](phase-11-ui-redesign.md) | Original responsive redesign and historical comparative performance.                     |
| [Evaluator and benchmarks](../scripts/README.md)              | Frozen source manifests, scoring methodology and reproduction constraints.               |

The prior [handoff at the committed baseline](https://github.com/priyanshu911chaudhary-prog/Archon/blob/7b0a70e35d22f4ba289f09cf543f72c38d8db4b0/docs/project-handoff.md) preserves its earlier milestone and external-evidence inventory. Raw historical experiment records and frozen target snapshots remain external to Git; retain them separately from sanitized documentation.

## Maintenance checklist

- Verify current revision, working tree, dependency lockfile and relevant source before proposing changes. Preserve immutable evaluation manifests and denominators.
- Keep the deterministic graph independent of semantic providers. Preserve exact graph identity, snapshot ownership, cancellation, request accounting, bounded work and explicit provider actions.
- Use scoped changes, documented contracts, relevant tests and independent review. Never weaken a regression assertion merely to achieve a passing count. Keep source normalization and PowerShell/POSIX compatibility.
- Protect credentials, use isolated integration resources, maintain normal CI and hooks, and review staged content and secrets before publication. Do not publish raw evidence or target repository copies.
- Report measured results separately from proposed targets; preserve known limitations and avoid repeating expensive live-provider evaluations without a concrete reason and authorization.
- Record new commit, merge and CI status only after verification. Reassess the development dependency exception before deployment.

## Remaining scope

The current local engineering baseline is complete. Release publication and remote CI verification, operational configuration, hosted smoke testing, resource sizing, monitoring, data retention and cost verification remain separate gates. Private repository support, live webhook synchronization, general runtime analysis and automated source changes are outside the current MVP. See [deployment prerequisites](deployment.md).
