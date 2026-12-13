'use client';

import { safeParseGitHubRepoUrl, type CreateRepoResponse } from '@archon/shared/browser';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactElement,
} from 'react';
import { ApiClientError } from '@/lib/api/client';
import type { CooldownSnapshot } from '@/lib/api/cooldown';
import { useApiSession } from '@/providers/api-session-provider';
import { ArrowRight, GitBranch } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

interface SubmissionNotice {
  readonly text: string;
  readonly uncertain: boolean;
  readonly invalidInput: boolean;
}

function submissionNotice(error: unknown): SubmissionNotice {
  if (error instanceof ApiClientError) {
    const detail = error.detail;
    return {
      text:
        detail.kind === 'cooldown' ? 'Submission is paused by a server cooldown.' : error.message,
      uncertain: 'outcomeUncertain' in detail && detail.outcomeUncertain === true,
      invalidInput: detail.kind === 'validation',
    };
  }
  return { text: 'Unable to confirm the submission result.', uncertain: true, invalidInput: false };
}

function cooldownCopy(cooldown: CooldownSnapshot): string {
  if (cooldown.blockedIndefinitely) {
    return 'The server supplied an exceptionally long cooldown. Submissions remain paused for this session.';
  }
  if (cooldown.exceedsAutomaticHorizon) {
    return 'An extended server cooldown is active. Submission stays disabled until the full wait expires.';
  }
  return `Server cooldown: ${String(cooldown.remainingSec ?? 0)} seconds remaining.`;
}

function destinationFor(result: CreateRepoResponse): string {
  return result.status === 'ready' ? `/repos/${result.repoId}` : `/jobs/${result.jobId}`;
}

export function RepositorySubmission(): ReactElement {
  const session = useApiSession();
  const router = useRouter();
  const snapshot = useSyncExternalStore(
    session.subscribe,
    session.getSnapshot,
    session.getSnapshot,
  );
  const [url, setUrl] = useState('');
  const [notice, setNotice] = useState<SubmissionNotice | null>(null);
  const [destination, setDestination] = useState<string | null>(null);
  const [monitoringUnavailable, setMonitoringUnavailable] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const activeRef = useRef<AbortController | null>(null);
  const completedRef = useRef(false);

  useLayoutEffect(
    () => () => {
      activeRef.current?.abort();
    },
    [],
  );
  useEffect(() => {
    if (!snapshot.cooldown.active || snapshot.cooldown.blockedIndefinitely) return;
    const interval = setInterval(() => {
      session.refresh();
    }, 1000);
    return () => {
      clearInterval(interval);
    };
  }, [session, snapshot.cooldown.active, snapshot.cooldown.blockedIndefinitely]);

  async function submit(): Promise<void> {
    if (completedRef.current || activeRef.current !== null) return;
    const parsed = safeParseGitHubRepoUrl(url);
    if (!parsed.ok) {
      setNotice({
        text: 'Enter a valid public GitHub repository URL (https://github.com/owner/repo).',
        uncertain: false,
        invalidInput: true,
      });
      inputRef.current?.focus();
      return;
    }
    const release = session.acquire();
    if (release === null) return;
    const controller = new AbortController();
    activeRef.current = controller;
    setNotice(null);
    try {
      const result = await session.client.submitRepository(parsed.value.canonicalUrl, {
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      // Bind the validated POST identity before the job route can start polling.
      // A confirmed submission must never be retried because local monitoring is unavailable.
      if (result.status !== 'ready') {
        try {
          session.polling.forJob(result.jobId, result.repoId);
        } catch {
          completedRef.current = true;
          setMonitoringUnavailable(true);
          setNotice({
            text: 'Submission confirmed, but job monitoring is unavailable in this session. Open a new application session to continue.',
            uncertain: false,
            invalidInput: false,
          });
          return;
        }
      }
      const next = destinationFor(result);
      completedRef.current = true;
      setDestination(next);
      // A failed or interrupted client-side navigation must not resubmit the mutation.
      try {
        router.push(next);
      } catch {
        /* The confirmed destination link remains available. */
      }
    } catch (error: unknown) {
      if (!controller.signal.aborted) setNotice(submissionNotice(error));
    } finally {
      activeRef.current = null;
      release();
    }
  }

  const onSubmit: NonNullable<ComponentProps<'form'>['onSubmit']> = (event) => {
    event.preventDefault();
    void submit();
  };

  const blocked =
    snapshot.pending || snapshot.cooldown.active || destination !== null || monitoringUnavailable;
  const invalid = notice?.invalidInput ?? false;
  return (
    <section
      aria-labelledby="submission-heading"
      className="min-w-0 rounded-xl border border-[var(--archon-interactive-border)] bg-[var(--archon-surface)] p-3 sm:p-5"
    >
      <span
        aria-hidden="true"
        className="mb-2 grid size-8 place-items-center rounded-lg bg-[var(--archon-selected)] text-[color:var(--archon-selected-text)]"
      >
        <GitBranch className="size-5" />
      </span>
      <h2 id="submission-heading" className="text-xl font-semibold tracking-tight text-slate-900">
        Analyze a repository
      </h2>
      <p id="repository-url-help" className="mt-1 text-sm leading-5 text-slate-700">
        Enter a public GitHub repository to begin static TypeScript and JavaScript dependency
        analysis.
      </p>
      <form
        aria-labelledby="submission-heading"
        aria-busy={snapshot.pending}
        onSubmit={onSubmit}
        noValidate
        className="mt-4 space-y-3"
      >
        <label htmlFor="repository-url" className="block text-sm font-medium text-slate-900">
          GitHub repository URL
        </label>
        <div className="flex min-w-0 flex-col gap-2 sm:flex-row">
          <Input
            ref={inputRef}
            id="repository-url"
            type="text"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            value={url}
            onChange={(event) => {
              setUrl(event.target.value);
              if (invalid) setNotice(null);
            }}
            placeholder="https://github.com/owner/repository"
            aria-invalid={invalid}
            aria-describedby={
              invalid ? 'repository-url-help submission-error' : 'repository-url-help'
            }
            disabled={snapshot.pending || destination !== null || monitoringUnavailable}
            className="w-full flex-1 font-mono"
          />
          <Button type="submit" disabled={blocked} className="w-full shrink-0 sm:w-auto">
            Analyze repository <ArrowRight aria-hidden="true" className="size-4" />
          </Button>
        </div>
        {snapshot.pending && (
          <p role="status" className="text-sm text-slate-700">
            Submitting repository…
          </p>
        )}
        {snapshot.cooldown.active && (
          <p className="text-sm text-slate-700">{cooldownCopy(snapshot.cooldown)}</p>
        )}
        {notice !== null && (
          <div
            id="submission-error"
            role="alert"
            className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-900"
          >
            <p>{notice.text}</p>
            {notice.uncertain && (
              <p className="mt-1">
                The server may have accepted the request. Nothing will retry automatically. A new
                submission is an explicit new request.
              </p>
            )}
          </div>
        )}
        {destination !== null && (
          <p role="status" className="text-sm text-slate-700">
            Submission confirmed.{' '}
            <Link href={destination} prefetch={false} className="font-semibold underline">
              Continue to result
            </Link>
            .
          </p>
        )}
      </form>
      <p className="mt-4 border-t border-[var(--archon-border)] pt-3 text-xs leading-5 text-slate-600">
        Public repositories only. Static analysis does not execute the repository or install its
        dependencies.
      </p>
      <p className="mt-2 text-xs leading-5 text-[color:var(--archon-muted)]">
        Supported source extensions: .ts, .tsx, .js, .jsx, .mjs, .cjs. Server limits can be lower
        than the configured ceilings of 500 supported source files and 50 MiB repository size.
        Eligibility is checked by the server.
      </p>
    </section>
  );
}
