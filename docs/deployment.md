# Configuration and deployment prerequisites

**Release status:** locally validated, not hosted. This guide describes the current startup interface and a release checklist; it is not evidence of a deployed service or authorization to deploy.

## Local development

Use Node.js 24, npm 11, Git and Docker with Linux containers. The verified Windows environment used PowerShell, Docker Desktop, PostgreSQL 17 with pgvector and Redis 7. See the [README](../README.md) for the quick start. Follow the repository's [contribution rules](../CONTRIBUTING.md) for quality gates and protected Git workflow.

Create `.env` from `.env.example` only if it does not already exist. Set private values locally and keep `.env` outside version control. The development Compose configuration publishes PostgreSQL and Redis to loopback with persistent named volumes; the example defaults to 5432 and 6379. A previously verified Windows environment used Redis host port 6380. Use the same chosen port in `REDIS_PORT` and `REDIS_URL`; do not assume one port fits every machine.

Run `npm ci` for a normal reviewed checkout. The final local security validation used a clean `npm ci --ignore-scripts` followed by scoped native rebuilds for `esbuild` and `msgpackr-extract`; ordinary setup uses the repository's supported installation and normal hooks. Do not use `npm audit fix --force` or bypass quality checks. The legacy development-server restriction in [Security](security.md) applies.

Start the development database and Redis using `npm run docker:up`. Wait for both to be healthy, confirm the connection target, apply all five SQL migrations with `npm run db:migrate`, and build with `npm run build`. `npm run db:generate` checks schema-to-migration generation; it is not a substitute for applying migrations to the intended database. Do not run destructive integration tests on this persistent development database.

## Configuration reference

The source schema `packages/shared/src/env.ts`, `.env.example` and browser environment parser are authoritative. Values below are defaults or local examples, not production credentials.

| Variable                                                                           | Purpose / default                                                                     |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `NODE_ENV`                                                                         | `development`, `test` or `production`; default development.                           |
| `PORT`                                                                             | API listener; default 4000.                                                           |
| `LOG_LEVEL`                                                                        | Structured logging; default info.                                                     |
| `DATABASE_URL`                                                                     | Required PostgreSQL connection URL. Use pgvector-capable PostgreSQL 17.               |
| `REDIS_URL`                                                                        | Required Redis connection URL.                                                        |
| `GITHUB_TOKEN`                                                                     | Required outside test mode; read-only public repository access.                       |
| `GEMINI_API_KEY`, `GEMINI_MODEL`                                                   | Server-only risk report configuration. Leave unset if not enabling inference.         |
| `EMBEDDINGS_ENABLED`                                                               | Opt-in embedding retrieval/indexing; default false.                                   |
| `EMBEDDING_DAILY_VECTOR_LIMIT`                                                     | Application UTC-day vector allowance; default 2,000.                                  |
| `WEB_ORIGIN`                                                                       | Exact frontend origin, required in production; local default `http://localhost:3000`. |
| `TRUST_PROXY_HOPS`                                                                 | Number of trusted proxy hops; schema default 1, set 0 for direct local access.        |
| `INGEST_RATE_LIMIT_PER_HOUR`                                                       | Per-IP ingestion rate default 5/hour.                                                 |
| `MAX_SUPPORTED_FILES`                                                              | Source cap; default and maximum 500.                                                  |
| `MAX_REPO_SIZE_MB`                                                                 | Repository byte cap in MiB; default and maximum 50.                                   |
| `HUB_THRESHOLD`                                                                    | Default distinct incoming-dependent threshold 30.                                     |
| `RUN_EMBEDDED_WORKER`                                                              | Run queue worker inside API; default false.                                           |
| `NEXT_PUBLIC_API_BASE_URL`                                                         | Browser-visible API origin, explicit for production builds/tests.                     |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `POSTGRES_PORT`, `REDIS_PORT` | Local Compose settings; align application URLs.                                       |

Gemini model identifiers and provider quotas must be selected and checked for the actual account. Risk generation and fixed `gemini-embedding-001` retrieval are separate features. The application allowance does not guarantee free provider usage. Keep all credentials in server configuration, never in public Next.js variables.

## Service topology

For local operation, one API process with an embedded worker is convenient:

```powershell
$env:RUN_EMBEDDED_WORKER = 'true'
$env:TRUST_PROXY_HOPS = '0'
npm -w @archon/api run start
```

Alternatively, use an external worker. Set `RUN_EMBEDDED_WORKER=false` for the API and start `npm -w @archon/worker run start` in a separate terminal with the same intended database and queue configuration. The API and worker use compiled entry points; rebuild first after changing application sources. Avoid starting an extra standalone worker unintentionally when using the embedded configuration.

For the production frontend locally, set `NEXT_PUBLIC_API_BASE_URL` before `npm run build`, and start with `npm -w @archon/web run start`. The browser public origin is part of the build configuration; rebuild when it changes. The frontend uses port 3000 by default. The API binds all interfaces, so restrict its network accessibility explicitly.

Verify `GET /api/v1/health`: HTTP 200 means the configured health probes passed; HTTP 503 indicates degradation. The response reports database and Redis status, worker mode and uptime. This endpoint is not an exhaustive readiness check for every job or provider. Stop service processes gracefully before stopping local infrastructure; respect ownership and do not delete a workspace while an active child may still use it.

## Test isolation

Quality commands include `npm run format:check`, `npm run typecheck`, `npm run lint`, `npm test` and `npm run build`. Production Chromium tests use a production build, controlled API responses, the explicit public API origin and four distinct synthetic marker values. The tests must not inherit live secrets or load a real `.env`. The exact CI environment and browser installation command are defined in [the CI workflow](../.github/workflows/ci.yml).

Integration tests require separate disposable PostgreSQL and Redis resources, compiled backend output and a dedicated risk-report Redis instance using DB 15 and a matching ownership marker. The [Phase 7 integration requirements](phase-7-ai-risk-reports.md#4-automated-verification) and the CI workflow define the ownership contract. Never point `npm run test:integration` at development, shared or production databases. Verify that no tests are skipped and that test-owned resources are removed. A passing subset is not the complete 84-test integration baseline.

## Hosted deployment gate

Deployment is planned; no hosted service, cloud price or free-tier capacity has been verified for this release. Earlier planning considered a hosted Next.js frontend, API/embedded worker, managed PostgreSQL and managed Redis. Provider selection, current quotas and pricing require separate assessment. Preserve the zero-cost MVP goal without claiming a service will remain free indefinitely.

Before deployment:

1. Publish the reviewed source through an authorized feature branch and pull request. Confirm mandatory CI quality, integration, Chromium, audit and secret-scan checks on the actual revision. Keep the 923-test local identity baseline and reject skipped tests.
2. Reassess the temporary development dependency exception and fresh dependency audits; stop if an unapproved advisory appears.
3. Verify service support for Node.js, PostgreSQL 17 with pgvector, Redis/BullMQ semantics, database connections, TLS, required process lifetime and persistent queue behavior. Apply migrations safely against the intended database after a backup and rollback plan.
4. Select secure network boundaries, exact frontend/API origins, HTTPS, trusted proxy settings, least-privilege credentials, access/abuse controls and secret management. Set explicit rate and quota policies.
5. Establish resource sizing and observability for API, worker, parser child and frontend, including memory, queue age, failure counts, quota/cooldown state and graceful shutdown. Historical local memory measurements are not capacity guarantees.
6. Establish data retention, expiration, backup/restore, failure recovery and provider data-processing policies. Verify expected behavior across restarts; process-local cooldowns are not replica-coordinated.
7. Perform authorized hosted health, ingestion, graph, Search and advisory smoke tests against appropriate disposable or designated test resources. Record actual evidence, cost and operational limits; do not infer production success from local tests.

Release documentation should name the verified revision and hosted endpoints only after those checks pass. See [validation](validation.md) for the current local evidence boundary.
