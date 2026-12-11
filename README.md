# Archon

**Understand your codebase. Change it with clarity.**

Archon is a codebase archaeology and change-impact analysis platform for public JavaScript and TypeScript repositories. It transforms a confirmed GitHub snapshot into an interactive architecture map, supports deterministic dependency investigation, and optionally assists discovery and risk assessment with Gemini.

Static `IMPORTS` and `CALLS` relationships are extracted from source, not inferred by a language model. Search rankings and AI advisories help investigate that structure; they are not proof of runtime behavior.

![Archon architecture workspace in dark appearance, captured from the production Chromium regression fixture](docs/screenshots/architecture-desktop.png)

_Actual application screenshot from a controlled browser fixture. No live repository ingestion or inference is implied by the screenshot._

## What you can do

| Capability           | Description                                                                                               |
| -------------------- | --------------------------------------------------------------------------------------------------------- |
| Repository ingestion | Submit a public GitHub repository and follow its confirmed job lifecycle.                                 |
| Architecture map     | Explore folder, file and function projections; pan, zoom, select and inspect nodes.                       |
| Change impact        | Trace bounded reverse dependencies across one to three hops and distinguish direct and transitive impact. |
| Hubs                 | Discover highly connected dependency targets using a configurable distinct-dependent threshold.           |
| Code search          | Retrieve repository-wide keyword, semantic or hybrid results with explicit index management.              |
| AI risk reports      | Request advisory assessments grounded in bounded stored source evidence and validated citations.          |

The interface includes light/dark appearance, a graph-first desktop workspace, compact mobile investigation views and keyboard navigation alternatives. See the [user guide](docs/user-guide.md) for workflows and screenshots.

## Architecture

```mermaid
flowchart LR
    Web[Next.js workspace] --> API[Fastify API]
    API --> DB[(PostgreSQL + pgvector)]
    API --> Redis[(Redis)]
    Redis --> Worker[BullMQ worker]
    Worker --> GitHub[GitHub snapshot]
    Worker --> Parser[Isolated parser child]
    Parser --> Core[ts-morph static analysis]
    Worker --> DB
    API -. Explicit advisory or embedding request .-> Gemini[Gemini API]
```

| Workspace         | Responsibility                                                                       |
| ----------------- | ------------------------------------------------------------------------------------ |
| `apps/web`        | Interactive graph and investigation interface.                                       |
| `apps/api`        | Validation, ingestion, graph queries, search and risk-report HTTP endpoints.         |
| `apps/worker`     | Queue processing, safe archive extraction, parser supervision and graph publication. |
| `packages/core`   | Deterministic static-analysis engine.                                                |
| `packages/db`     | PostgreSQL schema, migrations, queries and persistence.                              |
| `packages/shared` | Shared contracts, environment validation and parser IPC.                             |
| `scripts`         | Frozen evaluation references and benchmark tooling.                                  |

Read the [architecture guide](docs/architecture.md) for data flow, contracts and implementation limits.

## Local setup

Prerequisites: Node.js 24, npm 11, Git and Docker with Linux containers (Docker Desktop with WSL2 is the verified Windows setup). The final local validation used Node.js 24.14.0, npm 11.14.1, PostgreSQL 17 with pgvector and Redis 7.

From the repository root in PowerShell:

```powershell
if (-not (Test-Path .env)) {
    Copy-Item .env.example .env
}
```

Configure `.env` using the example. Set a read-only GitHub token on the server, align the database and Redis URLs with the Compose ports, and never commit real credentials. Leave embeddings disabled unless external code/query processing is acceptable. See [configuration and operational setup](docs/deployment.md) before running any service.

```powershell
npm ci
npm run docker:up
npm run db:migrate
npm run build
```

Run each command only after the preceding command succeeds. Wait for the development database and Redis health checks before migrating. Apply all five migrations to the intended development database only.

Start the API with its embedded worker in one terminal:

```powershell
$env:RUN_EMBEDDED_WORKER = 'true'
$env:WEB_ORIGIN = 'http://localhost:3000'
$env:PORT = '4000'
$env:TRUST_PROXY_HOPS = '0'
npm -w @archon/api run start
```

Start the frontend in a second terminal:

```powershell
$env:NEXT_PUBLIC_API_BASE_URL = 'http://localhost:4000'
npm -w @archon/web run dev
```

Open `http://localhost:3000`. The API currently binds to all interfaces; keep it on a trusted development network and restrict access at the network boundary. For external-worker operation, hosted prerequisites and configuration details, see the [deployment guide](docs/deployment.md).

## Engineering evidence

The final Phase 11.1 local working-source baseline passed all 923 historical regression identities after synchronizing the installed dependencies to the validated lockfile. The frontend and backend also passed formatting, typechecking, lint and production compilation.

| Regression category          | Passed |
| ---------------------------- | -----: |
| Unit                         |    821 |
| PostgreSQL/Redis integration |     84 |
| Production Chromium          |     18 |
| Total                        |    923 |

The fresh production npm audit reported zero findings. Four moderate development-tree entries remain associated with one legacy esbuild advisory; a temporary scoped exception requires reassessment before deployment. The [security guide](docs/security.md) describes the restrictions.

Historical sampled static-analysis results recovered 77/77 `IMPORTS` and 160/160 primary `CALLS` relationships with no sampled false positives. Broader `CALLS` recall was 98.16% (160/163). These results concern frozen annotations of 30 source files across three repositories, not universal parser accuracy. See the [evaluation methodology](scripts/README.md).

The [validation report](docs/validation.md) records exact evidence identifiers, responsive measurements, preliminary performance comparisons and limitations. The regression results are local, not a hosted-production certification. Remote CI and publication of this working-source baseline remain separate release gates.

## Documentation

| Guide                                      | Purpose                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------- |
| [User guide](docs/user-guide.md)           | Ingestion, navigation, impact, search and risk workflows.                 |
| [Architecture](docs/architecture.md)       | System components, graph semantics, persistence and API boundaries.       |
| [Security](docs/security.md)               | Untrusted input, credentials, AI evidence and dependency risk.            |
| [Validation](docs/validation.md)           | Regression results, benchmark methodology and evidence provenance.        |
| [Deployment](docs/deployment.md)           | Local configuration, operational checks and hosted release prerequisites. |
| [Project handoff](docs/project-handoff.md) | Current engineering baseline and maintenance checklist.                   |
| [Contributing](CONTRIBUTING.md)            | Development standards, verification and protected Git workflow.           |

Historical technical reports: [parser isolation](docs/phase-4-parser-isolation.md), [atomic graph persistence](docs/phase-5-graph-persistence.md), [graph queries](docs/phase-6-graph-queries.md), [AI risk reports](docs/phase-7-ai-risk-reports.md), [frontend](docs/phase-8-frontend.md), [change impact](docs/phase-9-change-impact.md), [semantic search](docs/phase-10-semantic-search.md) and [responsive interface](docs/phase-11-ui-redesign.md). These reports retain the results and qualifications of their respective checkpoints.

## Scope and limitations

Archon analyzes supported static relationships in public JS/TS repositories. Dynamic dispatch, arbitrary runtime behavior, unsupported patterns, external dependencies and skipped source may be incomplete. AI output is advisory; indexing can be partial, and provider quotas or billing may apply. No automatic source changes, private repository support, hosted deployment, universal accuracy, comprehensive accessibility certification or production capacity guarantee is claimed.

See [LICENSE](LICENSE) for the repository license.
