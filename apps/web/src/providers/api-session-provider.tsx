'use client';

import { createContext, use, useState, type ReactElement, type ReactNode } from 'react';
import { createApiClient, type ApiClient } from '@/lib/api/client';
import type { CooldownSnapshot } from '@/lib/api/cooldown';
import {
  createRiskReportOperation,
  type RiskReportOperation,
} from '@/lib/api/risk-report-operation';
import { createJobPollingRegistry, type JobPollingRegistry } from '@/lib/api/job-polling';

interface SubmissionSnapshot {
  readonly pending: boolean;
  readonly cooldown: CooldownSnapshot;
}

interface ApiSession {
  readonly client: ApiClient;
  readonly polling: JobPollingRegistry;
  readonly riskReports: RiskReportOperation;
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => SubmissionSnapshot;
  refresh(): void;
  acquire(): (() => void) | null;
}

/** One client and synchronous submission gate per mounted application, never a server singleton. */
export function createApiSession(client: ApiClient): ApiSession {
  const listeners = new Set<() => void>();
  let snapshot: SubmissionSnapshot = {
    pending: false,
    cooldown: client.getCooldownStatus('ingestion'),
  };
  function publish(pending: boolean): void {
    const cooldown = client.getCooldownStatus('ingestion');
    if (
      snapshot.pending === pending &&
      snapshot.cooldown.active === cooldown.active &&
      snapshot.cooldown.deadlineMs === cooldown.deadlineMs &&
      snapshot.cooldown.remainingSec === cooldown.remainingSec &&
      snapshot.cooldown.blockedIndefinitely === cooldown.blockedIndefinitely
    )
      return;
    snapshot = { pending, cooldown };
    for (const listener of listeners) listener();
  }
  return {
    client,
    polling: createJobPollingRegistry(client),
    riskReports: createRiskReportOperation(client),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    refresh() {
      publish(snapshot.pending);
    },
    acquire() {
      publish(snapshot.pending);
      if (snapshot.pending || snapshot.cooldown.active) return null;
      publish(true);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        publish(false);
      };
    },
  };
}

const ApiSessionContext = createContext<ApiSession | null>(null);

export function ApiSessionProvider({ children }: { readonly children: ReactNode }): ReactElement {
  const [session] = useState(() => createApiSession(createApiClient()));
  return <ApiSessionContext value={session}>{children}</ApiSessionContext>;
}

export function useApiSession(): ApiSession {
  const session = use(ApiSessionContext);
  if (session === null) throw new Error('ApiSessionProvider is required.');
  return session;
}
