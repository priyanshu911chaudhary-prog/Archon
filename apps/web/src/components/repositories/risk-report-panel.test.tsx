import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { riskReportResponseSchema } from '@archon/shared/browser';
import { RiskReportPanel, pinnedEvidenceUrl } from '@/components/repositories/risk-report-panel';
import { ApiSessionProvider } from '@/providers/api-session-provider';
import {
  COMMIT_SHA,
  NODE_ID,
  REPO_ID,
  SERVER_LIMITATIONS,
  makeDeterministicFacts,
  makeValidGeneratedResponse,
} from '@/test/risk-report-fixture';

const repository = makeDeterministicFacts().repository;

function response(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function panel(
  options: {
    readonly commitSha?: string;
    readonly key?: string;
    readonly isCurrent?: () => boolean;
    readonly onUnavailable?: () => void;
  } = {},
) {
  return (
    <ApiSessionProvider>
      <RiskReportPanel
        key={options.key ?? 'original'}
        repository={{ ...repository, commitSha: options.commitSha ?? COMMIT_SHA }}
        target={makeDeterministicFacts().target}
        hubThreshold={30}
        isCurrent={options.isCurrent ?? (() => true)}
        onUnavailable={options.onUnavailable ?? (() => undefined)}
      />
    </ApiSessionProvider>
  );
}

function generate(): void {
  fireEvent.click(screen.getByRole('button', { name: 'Generate risk report' }));
}

describe('Phase 9 advisory risk report', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('requires explicit activation and a confirmed snapshot', () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const mounted = render(panel({ commitSha: 'abc' }));
    expect(screen.getByRole('button', { name: 'Generate risk report' })).toBeDisabled();
    mounted.rerender(panel());
    expect(screen.getByRole('button', { name: 'Generate risk report' })).toBeEnabled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('renders separately labelled facts and cited advisory claims from one canonical POST', async () => {
    const report = makeValidGeneratedResponse();
    expect(riskReportResponseSchema.safeParse(report).success).toBe(true);
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response(report));
    render(panel());
    generate();
    expect(await screen.findByRole('region', { name: 'Advisory AI analysis' })).toBeVisible();
    expect(screen.getByRole('region', { name: 'Deterministic report facts' })).toBeVisible();
    expect(screen.getByText(report.analysis.summary.text)).toBeVisible();
    expect(screen.getByText(report.analysis.migrationChecklist[0]?.step ?? '')).toBeVisible();
    expect(screen.getAllByRole('link', { name: 'Evidence E0' })[0]).toHaveAttribute(
      'href',
      '#risk-evidence-E0',
    );
    expect(screen.getByRole('link', { name: 'View C1 on GitHub (new tab)' })).toHaveAttribute(
      'href',
      `https://github.com/pmndrs/zustand/blob/${COMMIT_SHA}/src/react.ts#L14-L14`,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `http://localhost:4000/api/v1/repos/${REPO_ID}/nodes/${NODE_ID}/risk-report`,
    );
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe('{"maxDepth":2,"hubThreshold":30}');
  });

  it('clears a report when depth changes and requires another explicit request', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(makeValidGeneratedResponse()));
    render(panel());
    generate();
    await screen.findByRole('region', { name: 'Advisory AI analysis' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Report depth' }), {
      target: { value: '3' },
    });
    expect(screen.queryByRole('region', { name: 'Advisory AI analysis' })).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps insufficient evidence and degraded analysis distinct from generated advice', async () => {
    const insufficient = {
      deterministic: makeDeterministicFacts({ emptyCatalog: true }),
      analysis: {
        status: 'insufficient_evidence',
        model: null,
        riskLevel: 'unknown',
        reasonCode: 'NO_IMPACTED_NODES',
        explanation: 'No impacted nodes were identified.',
        affectedComponents: [],
        migrationChecklist: [],
        limitations: SERVER_LIMITATIONS,
      },
      citations: [],
    };
    const degraded = {
      deterministic: makeDeterministicFacts(),
      analysis: {
        status: 'degraded',
        model: 'gemini-2.5-flash',
        riskLevel: 'unknown',
        degradationReason: 'CITATION_VALIDATION_FAILED',
        explanation: 'The generated output could not be validated.',
        affectedComponents: [],
        migrationChecklist: [],
        limitations: SERVER_LIMITATIONS,
      },
      citations: [],
    };
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(insufficient))
      .mockResolvedValueOnce(response(degraded));
    render(panel());
    generate();
    expect(await screen.findByText('Insufficient evidence · Risk unknown')).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Migration checklist' })).not.toBeInTheDocument();
    generate();
    expect(await screen.findByText('Degraded analysis · Risk unknown')).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Migration checklist' })).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('blocks overlapping clicks and communicates uncertain cancellation without automatic retry', async () => {
    const deferred = Promise.withResolvers<Response>();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(deferred.promise);
    render(panel());
    generate();
    generate();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel risk report' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'provider attempt may already have been charged',
    );
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await act(async () => {
      deferred.resolve(response(makeValidGeneratedResponse()));
      await deferred.promise;
    });
    expect(screen.queryByRole('region', { name: 'Advisory AI analysis' })).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('aborts on target remount and never displays late results in the replacement panel', async () => {
    const deferred = Promise.withResolvers<Response>();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(deferred.promise);
    const mounted = render(panel());
    generate();
    mounted.rerender(panel({ key: 'replacement' }));
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await act(async () => {
      deferred.resolve(response(makeValidGeneratedResponse()));
      await deferred.promise;
    });
    expect(screen.queryByRole('region', { name: 'Advisory AI analysis' })).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('honors risk-report cooldown and hides untrusted backend diagnostics', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      response({ error: { code: 'AI_QUOTA_EXHAUSTED', message: 'private-sentinel' } }, 429, {
        'retry-after': '7200',
      }),
    );
    render(panel());
    generate();
    expect(await screen.findByRole('alert')).toHaveTextContent('daily AI attempt quota');
    expect(screen.queryByText(/private-sentinel/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Generate risk report' })).toBeDisabled();
    generate();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects a mismatched snapshot and requests graph revalidation', async () => {
    const onUnavailable = vi.fn<() => void>();
    const report = makeValidGeneratedResponse();
    report.deterministic.repository.commitSha = 'a'.repeat(40);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response(report));
    render(panel({ onUnavailable }));
    generate();
    await waitFor(() => {
      expect(onUnavailable).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByRole('region', { name: 'Advisory AI analysis' })).not.toBeInTheDocument();
  });

  it('rejects repository metadata inconsistent with the confirmed graph even when its UUID matches', async () => {
    const onUnavailable = vi.fn<() => void>();
    const report = makeValidGeneratedResponse();
    report.deterministic.repository.name = 'other-repository';
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response(report));
    render(panel({ onUnavailable }));
    generate();
    await waitFor(() => {
      expect(onUnavailable).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByRole('region', { name: 'Advisory AI analysis' })).not.toBeInTheDocument();
  });

  it('invalidates the graph on a repository lifecycle rejection without retrying', async () => {
    const onUnavailable = vi.fn<() => void>();
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        response({ error: { code: 'REPO_EXPIRED', message: 'private' } }, 410),
      );
    render(panel({ onUnavailable }));
    generate();
    await waitFor(() => {
      expect(onUnavailable).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByRole('region', { name: 'Advisory AI analysis' })).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects inconsistent citations and renders no unverified recommendations', async () => {
    const report = makeValidGeneratedResponse();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response({ ...report, citations: [] }));
    render(panel());
    generate();
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Advisory AI analysis' })).not.toBeInTheDocument();
  });

  it('constructs only safe commit-pinned evidence links and encodes path segments', () => {
    const entry = makeDeterministicFacts().evidenceCatalog[0];
    if (entry === undefined) throw new Error('Missing evidence fixture');
    expect(pinnedEvidenceUrl(repository, { ...entry, filePath: 'src/a #?.ts' })).toBe(
      `https://github.com/pmndrs/zustand/blob/${COMMIT_SHA}/src/a%20%23%3F.ts#L10-L30`,
    );
    for (const filePath of [
      '../secret',
      'src/../secret',
      '/absolute',
      'src\\escape',
      'src//a.ts',
    ]) {
      expect(pinnedEvidenceUrl(repository, { ...entry, filePath })).toBeNull();
    }
    expect(pinnedEvidenceUrl({ ...repository, commitSha: 'main' }, entry)).toBeNull();
    expect(pinnedEvidenceUrl({ ...repository, owner: 'evil/owner' }, entry)).toBeNull();
  });

  it('renders generated markup as text without executing or creating elements', async () => {
    const report = makeValidGeneratedResponse();
    const literal = '<img src=x onerror=alert(1)>';
    report.analysis.summary.text = literal;
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response(report));
    const mounted = render(panel());
    generate();
    expect(await screen.findByText(literal)).toBeVisible();
    expect(mounted.container.querySelector('img')).toBeNull();
  });

  it('navigates validated claim references and backlinks without new requests', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(makeValidGeneratedResponse()));
    render(panel());
    generate();
    await screen.findByRole('region', { name: 'Advisory AI analysis' });
    const reference = screen.getAllByRole('link', { name: 'Evidence C1' })[0];
    if (reference === undefined) throw new Error('Missing citation link');
    fireEvent.click(reference);
    const entry = document.getElementById('risk-evidence-C1');
    expect(entry).toHaveAttribute('data-selected', 'true');
    expect(entry?.querySelector('a[href="#risk-claim-explanation"]')).toHaveTextContent(
      'Risk explanation',
    );
    expect(document.getElementById('risk-claim-explanation')).toHaveAttribute('tabindex', '-1');
    expect(screen.getByRole('link', { name: 'Overview' })).toHaveAttribute(
      'href',
      '#risk-report-overview',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('visualizes exact category hop counts and byte budgets including zero impact', async () => {
    const generated = makeValidGeneratedResponse();
    const insufficient = {
      deterministic: makeDeterministicFacts({ emptyCatalog: true }),
      analysis: {
        status: 'insufficient_evidence',
        model: null,
        riskLevel: 'unknown',
        reasonCode: 'NO_IMPACTED_NODES',
        explanation: 'No impacted nodes were identified.',
        affectedComponents: [],
        migrationChecklist: [],
        limitations: SERVER_LIMITATIONS,
      },
      citations: [],
    };
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(generated))
      .mockResolvedValueOnce(response(insufficient));
    render(panel());
    generate();
    const hop = await screen.findByRole('progressbar', { name: 'Hop 1 nodes' });
    expect(hop).toHaveAttribute('value', '1');
    expect(hop).toHaveAttribute('max', '1');
    fireEvent.change(screen.getByRole('combobox', { name: 'Impact category' }), {
      target: { value: 'folders' },
    });
    expect(screen.getByRole('progressbar', { name: 'Hop 2 folders' })).toHaveAttribute(
      'value',
      '0',
    );
    const budget = screen.getByRole('progressbar', { name: 'Model evidence byte budget' });
    expect(budget).toHaveAttribute(
      'value',
      String(generated.deterministic.evidenceCoverage.serializedModelEvidenceUtf8Bytes),
    );
    expect(budget).toHaveAttribute(
      'max',
      String(generated.deterministic.evidenceCoverage.maxModelEvidenceUtf8Bytes),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    generate();
    expect(await screen.findByText('No impact in the selected category.')).toBeVisible();
    expect(screen.getByRole('progressbar', { name: 'Hop 1 nodes' })).toHaveAttribute('value', '0');
    expect(screen.getByRole('progressbar', { name: 'Model evidence byte budget' })).toHaveAttribute(
      'value',
      '0',
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
