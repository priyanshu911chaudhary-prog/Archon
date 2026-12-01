'use client';

import {
  ARCHON_APP_NAME,
  ARCHON_VERSION,
  DEFAULT_HUB_THRESHOLD,
  EDGE_TYPES,
  GRAPH_ZOOM_LEVELS,
  NODE_TYPES,
  REPOSITORY_STATUSES,
  isTerminalRepositoryStatus,
  sortEdgeTypesCanonical,
} from '@archon/shared/browser';
import type { ReactElement } from 'react';

const CANONICAL_EDGE_TYPES = sortEdgeTypesCanonical(EDGE_TYPES);
const TERMINAL_STATUSES = REPOSITORY_STATUSES.filter(isTerminalRepositoryStatus);

export default function HomePage(): ReactElement {
  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-50 focus:rounded-md focus:bg-slate-900 focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-white focus:outline-2 focus:outline-offset-2 focus:outline-slate-900"
      >
        Skip to main content
      </a>

      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-4 px-6 py-5">
          <div className="flex items-baseline gap-3">
            <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
              {ARCHON_APP_NAME}
            </h1>
            <span className="rounded-full border border-slate-300 bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-800">
              v{ARCHON_VERSION}
            </span>
          </div>
          <p className="text-sm font-medium text-slate-700">
            Software Architecture Intelligence Foundation
          </p>
        </div>
      </header>

      <main id="main-content" tabIndex={-1} className="mx-auto max-w-4xl space-y-8 px-6 py-10">
        <section
          aria-labelledby="overview-heading"
          className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs"
        >
          <h2 id="overview-heading" className="text-lg font-semibold text-slate-900">
            Deterministic Architecture Analysis for TypeScript and JavaScript
          </h2>
          <p className="mt-3 text-sm leading-6 text-slate-700">
            {ARCHON_APP_NAME} builds static dependency graphs from public GitHub TypeScript and
            JavaScript repositories without executing target code or installing target dependencies.
            Deterministic structural truth remains strictly independent of downstream advisory AI
            explanations.
          </p>
          <p className="mt-3 text-sm leading-6 text-slate-700">
            This frontend foundation establishes the Next.js App Router runtime and browser-safe
            shared contract boundary. Interactive repository submission, job progress tracking,
            semantic-zoom graph exploration, and change-impact views are planned for subsequent
            Phase 8 and Phase 9 batches.
          </p>
        </section>

        <section
          aria-labelledby="contracts-heading"
          className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs"
        >
          <h2 id="contracts-heading" className="text-lg font-semibold text-slate-900">
            Authoritative Graph & Lifecycle Contracts
          </h2>
          <p className="mt-2 text-sm text-slate-700">
            Rendered directly from the browser-safe shared contract boundary with zero backend
            network requests.
          </p>

          <dl className="mt-6 grid grid-cols-1 gap-6 sm:grid-cols-2">
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
              <dt className="text-xs font-semibold tracking-wide text-slate-700 uppercase">
                Semantic Zoom Levels
              </dt>
              <dd data-testid="zoom-levels" className="mt-2 flex flex-wrap gap-2">
                {GRAPH_ZOOM_LEVELS.map((level) => (
                  <span
                    key={level}
                    className="rounded-md border border-slate-300 bg-white px-2.5 py-1 font-mono text-xs text-slate-900"
                  >
                    {level}
                  </span>
                ))}
              </dd>
            </div>

            <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
              <dt className="text-xs font-semibold tracking-wide text-slate-700 uppercase">
                Extracted Node Types
              </dt>
              <dd data-testid="node-types" className="mt-2 flex flex-wrap gap-2">
                {NODE_TYPES.map((nodeType) => (
                  <span
                    key={nodeType}
                    className="rounded-md border border-slate-300 bg-white px-2.5 py-1 font-mono text-xs text-slate-900"
                  >
                    {nodeType}
                  </span>
                ))}
              </dd>
            </div>

            <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
              <dt className="text-xs font-semibold tracking-wide text-slate-700 uppercase">
                Dependency Edge Types
              </dt>
              <dd data-testid="edge-types" className="mt-2 flex flex-wrap gap-2">
                {CANONICAL_EDGE_TYPES.map((edgeType) => (
                  <span
                    key={edgeType}
                    className="rounded-md border border-slate-300 bg-white px-2.5 py-1 font-mono text-xs text-slate-900"
                  >
                    {edgeType}
                  </span>
                ))}
              </dd>
            </div>

            <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
              <dt className="text-xs font-semibold tracking-wide text-slate-700 uppercase">
                Default Hub Threshold
              </dt>
              <dd className="mt-2 font-mono text-sm font-semibold text-slate-900">
                &gt; {DEFAULT_HUB_THRESHOLD} distinct dependents
              </dd>
            </div>

            <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 sm:col-span-2">
              <dt className="text-xs font-semibold tracking-wide text-slate-700 uppercase">
                Terminal Repository Lifecycle States
              </dt>
              <dd data-testid="terminal-statuses" className="mt-2 flex flex-wrap gap-2">
                {TERMINAL_STATUSES.map((status) => (
                  <span
                    key={status}
                    className="rounded-md border border-slate-300 bg-white px-2.5 py-1 font-mono text-xs text-slate-900"
                  >
                    {status}
                  </span>
                ))}
              </dd>
            </div>
          </dl>
        </section>
      </main>

      <footer className="border-t border-slate-200 bg-white">
        <div className="mx-auto max-w-4xl px-6 py-4 text-xs text-slate-700">
          {ARCHON_APP_NAME} v{ARCHON_VERSION} — Frontend Foundation
        </div>
      </footer>
    </div>
  );
}
