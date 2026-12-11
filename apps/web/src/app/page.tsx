'use client';

import {
  ARCHON_APP_NAME,
  DEFAULT_HUB_THRESHOLD,
  EDGE_TYPES,
  GRAPH_ZOOM_LEVELS,
  NODE_TYPES,
  REPOSITORY_STATUSES,
  isTerminalRepositoryStatus,
  sortEdgeTypesCanonical,
} from '@archon/shared/browser';
import type { ReactElement } from 'react';
import { Network, Search, GitBranch } from 'lucide-react';
import { RepositorySubmission } from '@/components/repositories/repository-submission';

const CANONICAL_EDGE_TYPES = sortEdgeTypesCanonical(EDGE_TYPES);
const TERMINAL_STATUSES = REPOSITORY_STATUSES.filter(isTerminalRepositoryStatus);

function ArchitectureIllustration(): ReactElement {
  return (
    <figure className="min-w-0 overflow-hidden rounded-2xl border border-[var(--archon-border)] bg-[var(--archon-surface)]">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--archon-border)] px-4 py-3 text-xs">
        <span className="font-mono font-medium text-[color:var(--archon-foreground)]">
          Architecture map
        </span>
        <span className="text-[color:var(--archon-muted)]">Illustrative example</span>
      </div>
      <div className="bg-[var(--archon-stage)] p-3 sm:p-5">
        <svg aria-hidden="true" viewBox="0 0 520 340" className="block h-auto w-full" fill="none">
          <defs>
            <pattern id="landing-map-grid" width="20" height="20" patternUnits="userSpaceOnUse">
              <circle
                cx="1"
                cy="1"
                r="0.8"
                fill="var(--archon-interactive-border)"
                opacity="0.35"
              />
            </pattern>
            <marker
              id="landing-import-arrow"
              markerWidth="7"
              markerHeight="7"
              refX="6"
              refY="3"
              orient="auto"
            >
              <path d="M0 0 L6 3 L0 6" fill="var(--archon-fact)" />
            </marker>
            <marker
              id="landing-call-arrow"
              markerWidth="7"
              markerHeight="7"
              refX="6"
              refY="3"
              orient="auto"
            >
              <path d="M0 0 L6 3 L0 6" fill="var(--archon-primary)" />
            </marker>
          </defs>
          <rect width="520" height="340" fill="url(#landing-map-grid)" />
          <g stroke="var(--archon-fact)" strokeWidth="2" markerEnd="url(#landing-import-arrow)">
            <path d="M260 76 V101 H110 V127" />
            <path d="M260 76 V101 H410 V127" />
          </g>
          <g
            stroke="var(--archon-primary)"
            strokeWidth="2"
            strokeDasharray="5 4"
            markerEnd="url(#landing-call-arrow)"
          >
            <path d="M110 188 V220 H260 V252" />
            <path d="M410 188 V220 H260 V252" />
          </g>
          {[
            { x: 167, y: 16, kind: 'FILE', name: 'app.ts' },
            { x: 17, y: 128, kind: 'FILE', name: 'service.ts' },
            { x: 317, y: 128, kind: 'FILE', name: 'routes.ts' },
            { x: 167, y: 253, kind: 'FILE', name: 'validation.ts' },
          ].map(({ x, y, kind, name }) => (
            <g key={name} transform={`translate(${x} ${y})`}>
              <rect
                width="186"
                height="60"
                rx="8"
                fill="var(--archon-surface)"
                stroke={
                  name === 'validation.ts'
                    ? 'var(--archon-primary)'
                    : 'var(--archon-interactive-border)'
                }
              />
              <rect
                x="12"
                y="12"
                width="5"
                height="36"
                rx="2"
                fill={name === 'validation.ts' ? 'var(--archon-primary)' : 'var(--archon-fact)'}
              />
              <text
                x="28"
                y="25"
                fill="var(--archon-muted)"
                fontSize="10"
                fontWeight="600"
                letterSpacing="1"
              >
                {kind}
              </text>
              <text
                x="28"
                y="44"
                fill="var(--archon-foreground)"
                fontSize="14"
                fontFamily="monospace"
              >
                {name}
              </text>
            </g>
          ))}
        </svg>
      </div>
      <figcaption className="space-y-2 border-t border-[var(--archon-border)] px-4 py-3 text-xs leading-5 text-[color:var(--archon-muted)]">
        <span className="flex flex-wrap gap-x-5 gap-y-1">
          <span className="inline-flex items-center gap-2">
            <span aria-hidden="true" className="w-5 border-t-2 border-[var(--archon-fact)]" />{' '}
            IMPORTS
          </span>
          <span className="inline-flex items-center gap-2">
            <span
              aria-hidden="true"
              className="w-5 border-t-2 border-dashed border-[var(--archon-primary)]"
            />{' '}
            CALLS
          </span>
        </span>
        <span className="block">
          Illustration only, not analyzed repository data. Arrows point from dependent to
          dependency: app.ts imports service.ts and routes.ts; both illustrate calls to code in
          validation.ts at file scope.
        </span>
      </figcaption>
    </figure>
  );
}

const workflow = [
  { title: 'Submit a repository', detail: 'Paste a public GitHub repository URL.' },
  {
    title: 'Extract structure',
    detail: 'Clone and parse eligible source files without executing them.',
  },
  { title: 'Build the graph', detail: 'Organize extracted nodes and dependency relationships.' },
  {
    title: 'Investigate',
    detail: 'Open the workspace to verify graph availability, inspect, search and assess impact.',
  },
] as const;

export default function HomePage(): ReactElement {
  return (
    <div className="mx-auto max-w-6xl space-y-6 pb-6 sm:space-y-10">
      <div className="grid items-center gap-4 pt-3 lg:grid-cols-[1fr_0.94fr] lg:gap-10 lg:pt-10">
        <div className="min-w-0 space-y-4">
          <section aria-labelledby="overview-heading" className="space-y-3">
            <p className="text-xs font-semibold tracking-widest text-[color:var(--archon-primary)] uppercase">
              Software architecture intelligence
            </p>
            <h1 className="text-lg font-semibold tracking-tight">{ARCHON_APP_NAME}</h1>
            <h2
              id="overview-heading"
              className="max-w-xl text-3xl leading-[1.08] font-semibold tracking-tight sm:text-5xl"
            >
              Understand your codebase. Change it with clarity.
            </h2>
            <p className="max-w-xl text-sm leading-5 text-[color:var(--archon-muted)] sm:text-base">
              {ARCHON_APP_NAME} builds static dependency graphs from public GitHub TypeScript and
              JavaScript repositories without executing target code or installing target
              dependencies. Deterministic structural truth remains strictly independent of
              downstream advisory AI explanations.
            </p>
            <p className="text-sm leading-5 text-[color:var(--archon-muted)]">
              Track ingestion progress, explore dependency graphs, and investigate change impact in
              the analyzed snapshot.
            </p>
          </section>
          <RepositorySubmission />
        </div>
        <ArchitectureIllustration />
      </div>

      <section
        aria-labelledby="workflow-heading"
        className="border-t border-[var(--archon-border)] pt-4 sm:pt-8"
      >
        <p className="text-xs font-semibold tracking-widest text-[color:var(--archon-primary)] uppercase">
          From repository to insight
        </p>
        <h2
          id="workflow-heading"
          className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl"
        >
          How Archon works
        </h2>
        <ol className="mt-3 grid grid-cols-2 gap-3 lg:grid-cols-4">
          {workflow.map((step, index) => (
            <li
              key={step.title}
              className="min-w-0 border-t-2 border-[var(--archon-interactive-border)] pt-2"
            >
              <span className="font-mono text-xs font-semibold text-[color:var(--archon-primary)]">
                0{index + 1}
              </span>
              <p className="mt-2 font-semibold">{step.title}</p>
              <p className="mt-1 text-sm leading-5 text-[color:var(--archon-muted)]">
                {step.detail}
              </p>
            </li>
          ))}
        </ol>
      </section>

      <section
        aria-labelledby="capabilities-heading"
        className="border-t border-[var(--archon-border)] pt-4 sm:pt-8"
      >
        <p className="text-xs font-semibold tracking-widest text-[color:var(--archon-primary)] uppercase">
          One connected investigation
        </p>
        <h2
          id="capabilities-heading"
          className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl"
        >
          Explore the architecture, not just the files
        </h2>
        <div className="mt-3 grid gap-px overflow-hidden rounded-xl border border-[var(--archon-border)] bg-[var(--archon-border)] md:grid-cols-2">
          <div className="min-w-0 bg-[var(--archon-surface)] p-3 sm:p-5">
            <Network aria-hidden="true" className="size-6 text-[color:var(--archon-fact)]" />
            <p className="mt-3 text-lg font-semibold">Explore architecture</p>
            <p className="mt-2 text-sm leading-5 text-[color:var(--archon-muted)]">
              Navigate structural scope, inspect nodes, and follow stored source and relationship
              evidence.
            </p>
            <div
              className="mt-3 flex flex-wrap items-center gap-2 font-mono text-xs"
              role="group"
              aria-label="Examples of structural levels"
            >
              {['Folder', 'File', 'Function'].map((level) => (
                <span
                  key={level}
                  className="rounded border border-[var(--archon-border)] bg-[var(--archon-soft)] px-3 py-2"
                >
                  {level}
                </span>
              ))}
            </div>
          </div>
          <div className="min-w-0 bg-[var(--archon-surface)] p-3 sm:p-5">
            <GitBranch aria-hidden="true" className="size-6 text-[color:var(--archon-fact)]" />
            <p className="mt-3 text-lg font-semibold">Assess change impact</p>
            <p className="mt-2 text-sm leading-5 text-[color:var(--archon-muted)]">
              Trace potential dependents with Blast Radius, and identify structural concentration
              with Hub Detection.
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-2 text-xs font-medium">
              <span className="rounded border border-[var(--archon-border)] px-3 py-2">Target</span>
              <span aria-hidden="true">→</span>
              <span className="rounded border border-[var(--archon-border)] px-3 py-2">
                Direct impact
              </span>
              <span aria-hidden="true">→</span>
              <span className="rounded border border-[var(--archon-border)] px-3 py-2">
                Transitive impact
              </span>
            </div>
            <p className="mt-2 text-xs text-[color:var(--archon-muted)]">
              Reverse-dependency traversal, not additional graph edges.
            </p>
          </div>
          <div className="min-w-0 bg-[var(--archon-surface)] p-3 sm:p-5">
            <Search aria-hidden="true" className="size-6 text-[color:var(--archon-semantic)]" />
            <p className="mt-3 text-lg font-semibold">Find relevant code</p>
            <p className="mt-2 text-sm leading-5 text-[color:var(--archon-muted)]">
              Retrieve ranked results across the analyzed snapshot. Semantic and hybrid retrieval
              depend on configured embedding support and index readiness.
            </p>
            <div className="mt-3 flex flex-wrap gap-2 text-xs font-medium">
              {['Keyword', 'Semantic', 'Hybrid'].map((mode) => (
                <span
                  key={mode}
                  className="rounded border border-[var(--archon-border)] bg-[var(--archon-soft)] px-3 py-2"
                >
                  {mode}
                </span>
              ))}
            </div>
          </div>
          <div className="min-w-0 bg-[var(--archon-surface)] p-3 sm:p-5">
            <p className="text-xs font-semibold tracking-widest text-[color:var(--archon-advisory)] uppercase">
              Optional AI advisory
            </p>
            <p className="mt-3 text-lg font-semibold">Investigate risk with evidence</p>
            <p className="mt-2 text-sm leading-5 text-[color:var(--archon-muted)]">
              When configured, request an advisory risk report with evidence citations and migration
              considerations. Structural facts remain independent.
            </p>
            <div className="mt-3 grid grid-cols-1 gap-2 text-xs font-medium sm:grid-cols-2">
              <span className="rounded border border-[var(--archon-border)] border-l-2 border-l-[var(--archon-fact)] px-3 py-2">
                Deterministic facts
              </span>
              <span className="rounded border border-[var(--archon-border)] border-l-2 border-l-[var(--archon-advisory)] px-3 py-2">
                AI interpretation
              </span>
            </div>
          </div>
        </div>
      </section>

      <section
        aria-labelledby="contracts-heading"
        className="border-t border-[var(--archon-border)] pt-4 sm:pt-8"
      >
        <h2 id="contracts-heading" className="text-lg font-semibold text-slate-900">
          Authoritative Graph & Lifecycle Contracts
        </h2>
        <p className="mt-2 text-sm text-slate-700">
          Rendered directly from the browser-safe shared contract boundary. No backend network
          requests are made until submission.
        </p>

        <dl className="mt-3 grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-[var(--archon-border)] bg-[var(--archon-border)] sm:grid-cols-2 lg:grid-cols-3">
          <div className="min-w-0 bg-[var(--archon-surface)] p-3">
            <dt className="text-xs font-semibold text-slate-700">Semantic Zoom Levels</dt>
            <dd data-testid="zoom-levels" className="mt-1 flex flex-wrap gap-1">
              {GRAPH_ZOOM_LEVELS.map((level) => (
                <span
                  key={level}
                  className="rounded-md border border-slate-300 bg-white px-1.5 py-0.5 font-mono text-xs text-slate-900"
                >
                  {level}
                </span>
              ))}
            </dd>
          </div>

          <div className="min-w-0 bg-[var(--archon-surface)] p-3">
            <dt className="text-xs font-semibold text-slate-700">Extracted Node Types</dt>
            <dd data-testid="node-types" className="mt-1 flex flex-wrap gap-1">
              {NODE_TYPES.map((nodeType) => (
                <span
                  key={nodeType}
                  className="rounded-md border border-slate-300 bg-white px-1.5 py-0.5 font-mono text-xs text-slate-900"
                >
                  {nodeType}
                </span>
              ))}
            </dd>
          </div>

          <div className="min-w-0 bg-[var(--archon-surface)] p-3">
            <dt className="text-xs font-semibold text-slate-700">Dependency Edge Types</dt>
            <dd data-testid="edge-types" className="mt-1 flex flex-wrap gap-1">
              {CANONICAL_EDGE_TYPES.map((edgeType) => (
                <span
                  key={edgeType}
                  className="rounded-md border border-slate-300 bg-white px-1.5 py-0.5 font-mono text-xs text-slate-900"
                >
                  {edgeType}
                </span>
              ))}
            </dd>
          </div>

          <div className="min-w-0 bg-[var(--archon-surface)] p-3">
            <dt className="text-xs font-semibold text-slate-700">Default Hub Threshold</dt>
            <dd className="mt-1 font-mono text-xs font-semibold text-slate-900">
              {'>'} {DEFAULT_HUB_THRESHOLD} distinct dependents
            </dd>
          </div>

          <div className="min-w-0 bg-[var(--archon-surface)] p-3 sm:col-span-2">
            <dt className="text-xs font-semibold text-slate-700">
              Terminal Repository Lifecycle States
            </dt>
            <dd data-testid="terminal-statuses" className="mt-1 flex flex-wrap gap-1">
              {TERMINAL_STATUSES.map((status) => (
                <span
                  key={status}
                  className="rounded-md border border-slate-300 bg-white px-1.5 py-0.5 font-mono text-xs text-slate-900"
                >
                  {status}
                </span>
              ))}
            </dd>
          </div>
        </dl>
      </section>
    </div>
  );
}
