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

export default function HomePage(): ReactElement {
  return (
    <div className="mx-auto max-w-6xl space-y-4 sm:space-y-6">
      <div className="grid items-stretch gap-3 md:grid-cols-[1.05fr_1fr] md:gap-4">
        <section
          aria-labelledby="overview-heading"
          className="min-w-0 overflow-hidden rounded-2xl bg-slate-950 p-4 text-white sm:p-6"
        >
          <p className="text-xs font-semibold tracking-widest text-blue-200 uppercase">
            Software architecture intelligence
          </p>
          <h1 className="mt-1 text-3xl font-bold tracking-tight sm:text-4xl">{ARCHON_APP_NAME}</h1>
          <h2 id="overview-heading" className="mt-2 text-lg font-semibold leading-tight sm:text-xl">
            Understand your codebase. Change it with clarity.
          </h2>
          <p className="mt-2 text-xs leading-5 text-slate-200 sm:text-sm">
            {ARCHON_APP_NAME} builds static dependency graphs from public GitHub TypeScript and
            JavaScript repositories without executing target code or installing target dependencies.
            Deterministic structural truth remains strictly independent of downstream advisory AI
            explanations.
          </p>
          <p className="mt-0.5 text-xs leading-4 text-slate-200 sm:text-sm">
            Track ingestion progress, explore dependency graphs, and investigate change impact in
            the analyzed snapshot.
          </p>
        </section>
        <RepositorySubmission />
      </div>

      <div className="grid grid-cols-3 gap-2">
        <div className="archon-surface min-w-0 p-2 sm:p-3">
          <Network aria-hidden="true" className="mb-1 size-4 text-blue-700" />
          <p className="text-sm font-semibold">Explore</p>
          <p className="mt-0.5 text-xs leading-4 text-slate-600">Architecture and dependencies</p>
        </div>
        <div className="archon-surface min-w-0 p-2 sm:p-3">
          <Search aria-hidden="true" className="mb-1 size-4 text-blue-700" />
          <p className="text-sm font-semibold">Find code</p>
          <p className="mt-0.5 text-xs leading-4 text-slate-600">Repository-wide retrieval</p>
        </div>
        <div className="archon-surface min-w-0 p-2 sm:p-3">
          <GitBranch aria-hidden="true" className="mb-1 size-4 text-blue-700" />
          <p className="text-sm font-semibold">Assess impact</p>
          <p className="mt-0.5 text-xs leading-4 text-slate-600">Trace potential dependents</p>
        </div>
      </div>

      <section aria-labelledby="contracts-heading" className="archon-surface p-3 sm:p-4">
        <h2 id="contracts-heading" className="text-lg font-semibold text-slate-900">
          Authoritative Graph & Lifecycle Contracts
        </h2>
        <p className="mt-2 text-sm text-slate-700">
          Rendered directly from the browser-safe shared contract boundary. No backend network
          requests are made until submission.
        </p>

        <dl className="mt-3 grid grid-cols-2 gap-2 lg:grid-cols-3">
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5">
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

          <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5">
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

          <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5">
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

          <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5">
            <dt className="text-xs font-semibold text-slate-700">Default Hub Threshold</dt>
            <dd className="mt-1 font-mono text-xs font-semibold text-slate-900">
              {'>'} {DEFAULT_HUB_THRESHOLD} distinct dependents
            </dd>
          </div>

          <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5 col-span-2 lg:col-span-2">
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
