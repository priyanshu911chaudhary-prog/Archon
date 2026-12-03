import { ARCHON_APP_NAME, ARCHON_VERSION } from '@archon/shared/browser';
import type { Metadata } from 'next';
import type { ReactElement, ReactNode } from 'react';
import { AppShell } from '@/components/layout/app-shell';
import { getPublicEnv } from '@/lib/env';
import { ApiSessionProvider } from '@/providers/api-session-provider';
import { QueryProvider } from '@/providers/query-provider';
import './globals.css';

export const metadata: Metadata = {
  title: `${ARCHON_APP_NAME} — Software Architecture Intelligence`,
  description: `${ARCHON_APP_NAME} v${ARCHON_VERSION} maps static TypeScript and JavaScript dependency graphs and change impact across public repositories.`,
};

export interface RootLayoutProps {
  readonly children: ReactNode;
}

export default function RootLayout({ children }: RootLayoutProps): ReactElement {
  getPublicEnv();

  return (
    <html lang="en">
      <body className="min-h-screen bg-[var(--archon-background)] text-[var(--archon-foreground)] antialiased">
        <QueryProvider>
          <ApiSessionProvider>
            <AppShell>{children}</AppShell>
          </ApiSessionProvider>
        </QueryProvider>
      </body>
    </html>
  );
}
