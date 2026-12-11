'use client';

import { ARCHON_APP_NAME, ARCHON_VERSION } from '@archon/shared/browser';
import Link from 'next/link';
import { Moon, Network, Sun } from 'lucide-react';
import { useState, type ReactElement, type ReactNode } from 'react';

export interface AppShellProps {
  readonly children: ReactNode;
}

export function AppShell({ children }: AppShellProps): ReactElement {
  const [dark, setDark] = useState(true);
  return (
    <div
      data-archon-theme={dark ? 'dark' : 'light'}
      className="archon-app flex min-h-screen min-w-0 flex-col bg-[var(--archon-background)] text-[var(--archon-foreground)]"
    >
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-50 focus:rounded-md focus:bg-slate-900 focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-white focus:outline-2 focus:outline-offset-2 focus:outline-slate-900"
      >
        Skip to main content
      </a>

      <header className="border-b border-[var(--archon-border)] bg-[var(--archon-surface)]">
        <div className="mx-auto flex w-full max-w-7xl flex-wrap items-center justify-between gap-2 px-3 py-2 sm:px-6">
          <div className="flex items-center gap-2">
            <Link
              href="/"
              className="inline-flex items-center gap-2 rounded-md text-lg font-semibold tracking-tight text-slate-900 hover:text-slate-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
            >
              <span className="grid size-8 place-items-center rounded-md bg-[var(--archon-selected)] text-[color:var(--archon-selected-text)]">
                <Network aria-hidden="true" className="size-5" />
              </span>
              {ARCHON_APP_NAME}
            </Link>
            <span className="rounded-md border border-[var(--archon-border)] bg-[var(--archon-soft)] px-2 py-0.5 text-xs font-medium text-slate-800">
              v{ARCHON_VERSION}
            </span>
          </div>

          <nav aria-label="Primary" className="flex items-center gap-2">
            <Link
              href="/"
              className="rounded-md px-2.5 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
            >
              Home
            </Link>
            <button
              type="button"
              aria-label="Dark appearance"
              aria-pressed={dark}
              className="archon-control inline-flex items-center gap-1.5 rounded-md border border-[var(--archon-interactive-border)] px-2.5 py-1.5 text-xs font-medium"
              onClick={() => {
                setDark((value) => !value);
              }}
            >
              {dark ? (
                <Sun aria-hidden="true" className="size-4" />
              ) : (
                <Moon aria-hidden="true" className="size-4" />
              )}
              <span className="hidden sm:inline">{dark ? 'Light' : 'Dark'}</span>
            </button>
          </nav>
        </div>
      </header>

      <main
        id="main-content"
        tabIndex={-1}
        className="archon-main mx-auto w-full max-w-7xl min-w-0 flex-1 px-3 py-3 focus:outline-none sm:px-6 sm:py-5"
      >
        {children}
      </main>

      <footer className="border-t border-[var(--archon-border)] bg-[var(--archon-surface)]">
        <div className="mx-auto flex w-full max-w-7xl flex-wrap items-center justify-between gap-2 px-4 py-3 sm:px-6 text-xs text-slate-700">
          <span>
            {ARCHON_APP_NAME} v{ARCHON_VERSION} — Software Architecture Intelligence
          </span>
          <span>Deterministic static graph analysis for public TS/JS repositories</span>
        </div>
      </footer>
    </div>
  );
}
