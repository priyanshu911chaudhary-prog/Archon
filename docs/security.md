# Security and data handling

Archon treats repository source, archive contents, snippets, queries and model output as untrusted data. This document describes implemented boundaries and operational restrictions, not a penetration-test report or security guarantee.

## Trust boundaries

| Surface              | Control and limitation                                                                                                                                                             |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Repository ingestion | Validated public GitHub URLs, pinned commit archives, bounded extraction and source inventory. Target dependencies are not installed and target code is not executed.              |
| Parser               | Fixed compiled entry point, minimal child environment, validated IPC, memory/time/size bounds and confirmed termination ownership. Process isolation is not a complete OS sandbox. |
| PostgreSQL           | Strict graph validation, repository-scoped identities, bounded transactions, delivery-generation fencing and atomic publication.                                                   |
| HTTP                 | Strict request/response contracts, bounded graph work, CORS, security headers, scoped rate limiting, admission limits and sanitized failures.                                      |
| Frontend             | Browser-safe schemas, literal source/model text, explicit operation ownership and validated commit-pinned source URLs.                                                             |
| Provider             | Server-side credentials, explicit user actions, bounded redaction/evidence preparation, quota reservation, deadlines, validated output and independent cache controls.             |

CORS and rate limiting are not authentication. The current MVP handles public repositories and does not implement a private-repository authorization model. Do not expose the service as an unrestricted public production endpoint without reviewing abuse controls, access, network isolation and data retention.

## Credentials and configuration

- Keep `GITHUB_TOKEN`, `GEMINI_API_KEY`, `DATABASE_URL` and `REDIS_URL` on the server. Never put them in `NEXT_PUBLIC_*` variables or commit real `.env` files.
- Use a least-privilege, read-only GitHub credential for public repository acquisition. Restrict API and database network exposure; the current API listener binds to `0.0.0.0`.
- Set `WEB_ORIGIN` to the exact intended frontend origin. Configure `TRUST_PROXY_HOPS` to match the real trusted proxy topology; use zero for direct local access. Do not trust arbitrary forwarded headers.
- Use dedicated least-privilege database and Redis credentials. Do not reuse local example passwords or expose Compose services publicly.
- Keep raw experiment reports and repository snapshots outside Git. Commit only reviewed source, documentation and explicitly sanitized fixture screenshots. Keep required secret-scanning and CI checks enabled.

## External AI processing

Gemini is a runtime feature, not a source of deterministic dependency truth. Risk reports may transmit bounded redacted stored excerpts with structural context; the model-visible evidence envelope is at most 32 KiB including metadata. Embedding indexing may send eligible excerpts clipped to a bounded 2,048-byte input envelope. Semantic/hybrid queries may be sent to the configured provider; unsafe queries are not silently forwarded. Do not enter secrets into repository Search. Keyword retrieval is available without an AI credential.

Redaction and structural citation checks cannot guarantee removal of every sensitive value, immunity to prompt injection or semantic correctness. Treat generated risk labels and recommendations as advisory, inspect linked evidence independently, and never automatically execute a model recommendation. Confirm that external processing of public source and queries is acceptable before enabling provider features. Provider terms, retention, quotas and charges must be checked for the actual account before deployment.

Application quotas reserve usage before provider dispatch and are not provider billing caps. Failed or uncertain attempts may consume quota. Client cancellation is not proof that provider work was stopped. Embedding cooldowns are process-local, not durable across restart or coordinated across replicas. Stored graph snapshots, evidence and embeddings are subject to the implemented repository lifecycle; a hosted retention and deletion policy must be established separately.

## Dependency audit and residual risk

The final local main validation (2026-12-11 UTC) synchronized installed dependencies to the authenticated lockfile. The transitive `minimatch` resolution was corrected from 11.0.9 to 11.0.10. The fresh audits recorded:

| Severity | Production tree | Complete tree |
| -------- | --------------: | ------------: |
| Critical |               0 |             0 |
| High     |               0 |             0 |
| Moderate |               0 |             4 |
| Low      |               0 |             0 |
| Total    |               0 |             4 |

Zero reported production npm audit findings means the registry audit reported no known matching production advisories at that checkpoint. It does not certify the entire application, installed machine or future dependency tree.

### Temporary development dependency exception

**Status: temporarily accepted; unresolved.** [GHSA-67mh-4wv8-2f99](https://github.com/advisories/GHSA-67mh-4wv8-2f99) is a moderate advisory (CVSS 5.3) concerning cross-origin requests to an affected esbuild development server. The four reported entries represent a single underlying advisory and its dependency chain:

```text
drizzle-kit -> @esbuild-kit/esm-loader -> @esbuild-kit/core-utils -> esbuild
```

The affected nested esbuild resolution is 0.18.20 under `@esbuild-kit/core-utils`. This is a development dependency chain, not an accepted production vulnerability. The audit's proposed Drizzle Kit 0.18.1 downgrade crosses the declared compatibility range and was not applied. Ordinary measured Drizzle generation did not observe the legacy loader chain; that observation does not prove nonreachability in every execution path.

The accepted exception is limited to this exact chain and requires all of the following:

- Zero reported production npm audit findings.
- No use of the affected legacy development-server functionality.
- No forced dependency downgrade or blanket audit suppression.
- Explicit documentation of residual risk and retention of normal security checks.
- Reassessment before deployment, when a compatible correction becomes available, or if a new advisory appears.

Re-run `npm audit --omit=dev` and `npm audit` on the exact lockfile before release. Review full records, not only severity totals or command exit codes. The existing CI threshold is high/critical; it does not replace this explicit moderate-advisory disposition. An unexpected finding requires investigation, not automatic acceptance under this exception.

## Validation boundaries

Automated regression coverage includes controlled upstream failures, bounded SQL/Redis operations, parser lifecycle, stale snapshots and browser request accounting. It does not establish comprehensive penetration testing, arbitrary archive safety, hosted isolation, complete data erasure or protection against all malicious code or model output. See [validation](validation.md) for the exact tested scope and [deployment prerequisites](deployment.md) for the outstanding operational gates.
