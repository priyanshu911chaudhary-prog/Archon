/**
 * Production Chromium shell smoke verification for Phase 8.1B.2b.
 *
 * Required synthetic sentinel environment variables (fail-closed; must all be nonempty,
 * without surrounding whitespace, and pairwise distinct):
 * - ARCHON_SMOKE_SENTINEL_GITHUB
 * - ARCHON_SMOKE_SENTINEL_GEMINI
 * - ARCHON_SMOKE_SENTINEL_POSTGRES
 * - ARCHON_SMOKE_SENTINEL_REDIS
 *
 * Qualification & scope limits:
 * - Browser-context route interception (`context.route`) and page listeners observe/block
 *   requests issued by the instrumented Chromium context only; they do NOT constitute an
 *   OS-level network firewall or sandbox.
 * - Sentinel scanning establishes absence of the four supplied synthetic tokens in the
 *   captured HTML, JS, and applicable RSC responses served during these scenarios; it is
 *   NOT an exhaustive proof of secret absence across unrequested artifacts.
 */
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
  repositoryGraphViewResponseSchema,
  riskReportResponseSchema,
  type RepositoryGraphViewResponse,
} from '@archon/shared/browser';
import {
  expect,
  test,
  type BrowserContext,
  type ConsoleMessage,
  type Page,
  type Request,
  type Response,
} from '@playwright/test';
import { parsePublicEnv } from '../src/lib/env.ts';
import { COMMIT_SHA, makeValidGeneratedResponse } from '../src/test/risk-report-fixture.ts';

const VALID_JOB_ID_UPPER = '11111111-1111-4111-8111-1111111111AA';
const VALID_JOB_ID_LOWER = '11111111-1111-4111-8111-1111111111aa';
const VALID_REPO_ID_UPPER = '22222222-2222-4222-8222-2222222222BB';
const VALID_REPO_ID_LOWER = '22222222-2222-4222-8222-2222222222bb';

const BODY_RECONCILE_TIMEOUT_MS = 10_000;

const REQUIRED_SENTINEL_ENV_VARS = [
  { label: 'github', envKey: 'ARCHON_SMOKE_SENTINEL_GITHUB' },
  { label: 'gemini', envKey: 'ARCHON_SMOKE_SENTINEL_GEMINI' },
  { label: 'postgres', envKey: 'ARCHON_SMOKE_SENTINEL_POSTGRES' },
  { label: 'redis', envKey: 'ARCHON_SMOKE_SENTINEL_REDIS' },
] as const;

interface SyntheticSentinel {
  readonly label: 'github' | 'gemini' | 'postgres' | 'redis';
  readonly value: string;
}

type RequestPolicyDecision =
  | {
      readonly allowed: true;
      readonly category:
        | 'app_route'
        | 'next_asset'
        | 'browser_favicon'
        | 'mock_submission'
        | 'mock_job'
        | 'mock_graph'
        | 'mock_risk'
        | 'mock_search';
    }
  | {
      readonly allowed: false;
      readonly reason:
        | 'invalid_url'
        | 'unexpected_origin'
        | 'unexpected_method'
        | 'prohibited_api_path'
        | 'unexpected_same_origin_path'
        | 'unexpected_app_request';
    };

type ScannedCategory = 'html' | 'js' | 'rsc';

interface ScannedResponseRecord {
  readonly id: number;
  readonly url: string;
  readonly status: number;
  readonly category: ScannedCategory;
  readonly body: string;
}

interface BodyReadErrorRecord {
  readonly id: number;
  readonly url: string;
  readonly status: number;
  readonly category: ScannedCategory;
  readonly errorMessage: string;
}

interface ConsoleErrorRecord {
  readonly text: string;
  readonly locationUrl: string;
}

interface BlockedRequestRecord {
  readonly method: string;
  readonly url: string;
  readonly reason: string;
}

interface ContextMonitor {
  readonly consoleErrors: ConsoleErrorRecord[];
  readonly pageErrors: string[];
  readonly requestFailures: string[];
  readonly unexpectedRequests: BlockedRequestRecord[];
  readonly redirectedRequests: string[];
  readonly observedPolicyViolations: BlockedRequestRecord[];
  readonly httpErrors: {
    readonly url: string;
    readonly status: number;
    readonly document: boolean;
  }[];
  readonly pendingRequests: Set<Request>;
  readonly webSocketUrls: string[];
  readonly scannedResponses: ScannedResponseRecord[];
  readonly bodyReadErrors: BodyReadErrorRecord[];
  readonly getScheduledBodyReads: () => number;
  readonly waitForPendingBodies: () => Promise<void>;
}

function loadRequiredSyntheticSentinels(): readonly SyntheticSentinel[] {
  const sentinels: SyntheticSentinel[] = [];
  const seenValues = new Set<string>();

  for (const spec of REQUIRED_SENTINEL_ENV_VARS) {
    const raw = process.env[spec.envKey];
    if (raw === undefined || raw.trim().length === 0) {
      throw new Error(
        `Missing or blank required synthetic sentinel environment variable: ${spec.envKey}.`,
      );
    }
    if (raw !== raw.trim()) {
      throw new Error(
        `Synthetic sentinel environment variable ${spec.envKey} must not contain leading or trailing whitespace.`,
      );
    }
    if (seenValues.has(raw)) {
      throw new Error(
        `Duplicate synthetic sentinel value detected for ${spec.envKey}; all four sentinels (GitHub, Gemini, PostgreSQL, Redis) must be distinct.`,
      );
    }
    seenValues.add(raw);
    sentinels.push({ label: spec.label, value: raw });
  }

  return sentinels;
}

function evaluateRequestPolicy(input: {
  readonly url: string;
  readonly method: string;
  readonly resourceType: string;
  readonly rsc?: boolean;
  readonly navigation?: boolean;
  readonly allowedOrigin: string;
  readonly allowedAppPaths: ReadonlySet<string>;
  readonly mockApiOrigin?: string;
  readonly mockJobOrigin?: string;
  readonly mockJobPath?: string;
  readonly mockGraphOrigin?: string;
  readonly mockGraphPaths?: readonly string[];
  readonly mockSearchOrigin?: string;
  readonly mockSearchPaths?: readonly string[];
  readonly mockRiskOrigin?: string;
  readonly mockRiskPath?: string;
}): RequestPolicyDecision {
  let parsed: URL;
  try {
    parsed = new URL(input.url);
  } catch {
    return { allowed: false, reason: 'invalid_url' };
  }

  // Only the explicitly configured submission test may intercept this exact API endpoint.
  if (
    input.mockApiOrigin !== undefined &&
    parsed.origin === input.mockApiOrigin &&
    parsed.pathname === '/api/v1/repos' &&
    parsed.search === '' &&
    parsed.hash === '' &&
    ((input.method === 'POST' && input.resourceType === 'fetch') || input.method === 'OPTIONS')
  ) {
    return { allowed: true, category: 'mock_submission' };
  }

  if (
    input.mockJobOrigin !== undefined &&
    parsed.origin === input.mockJobOrigin &&
    parsed.pathname === input.mockJobPath &&
    parsed.search === '' &&
    parsed.hash === '' &&
    input.method === 'GET' &&
    input.resourceType === 'fetch'
  ) {
    return { allowed: true, category: 'mock_job' };
  }
  if (
    input.mockGraphOrigin !== undefined &&
    parsed.origin === input.mockGraphOrigin &&
    input.mockGraphPaths?.includes(parsed.pathname + parsed.search) === true &&
    parsed.hash === '' &&
    input.method === 'GET' &&
    input.resourceType === 'fetch'
  ) {
    return { allowed: true, category: 'mock_graph' };
  }
  if (
    input.mockRiskOrigin !== undefined &&
    parsed.origin === input.mockRiskOrigin &&
    parsed.pathname === input.mockRiskPath &&
    parsed.search === '' &&
    parsed.hash === '' &&
    ((input.method === 'POST' && input.resourceType === 'fetch') || input.method === 'OPTIONS')
  ) {
    return { allowed: true, category: 'mock_risk' };
  }
  if (
    input.mockSearchOrigin !== undefined &&
    parsed.origin === input.mockSearchOrigin &&
    input.mockSearchPaths?.includes(parsed.pathname) === true &&
    parsed.search === '' &&
    parsed.hash === '' &&
    (input.method === 'OPTIONS' ||
      (input.resourceType === 'fetch' &&
        (parsed.pathname.endsWith('/embedding-status')
          ? input.method === 'GET'
          : input.method === 'POST')))
  )
    return { allowed: true, category: 'mock_search' };
  if (parsed.origin !== input.allowedOrigin) {
    return { allowed: false, reason: 'unexpected_origin' };
  }

  const method = input.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return { allowed: false, reason: 'unexpected_method' };
  }

  if (parsed.pathname === '/api' || parsed.pathname.startsWith('/api/')) {
    return { allowed: false, reason: 'prohibited_api_path' };
  }

  if (parsed.pathname.startsWith('/_next/static/')) {
    return { allowed: true, category: 'next_asset' };
  }

  if (
    parsed.pathname === '/favicon.ico' &&
    method === 'GET' &&
    (input.resourceType === 'other' || input.resourceType === 'image')
  ) {
    return { allowed: true, category: 'browser_favicon' };
  }

  if (input.allowedAppPaths.has(parsed.pathname)) {
    const deliberateDocument =
      input.navigation === true && input.resourceType === 'document' && parsed.search === '';
    const rscFetch =
      input.rsc === true &&
      input.resourceType === 'fetch' &&
      [...parsed.searchParams.keys()].every((key) => key === '_rsc');
    if (method === 'GET' && (deliberateDocument || rscFetch)) {
      return { allowed: true, category: 'app_route' };
    }
    return { allowed: false, reason: 'unexpected_app_request' };
  }

  return { allowed: false, reason: 'unexpected_same_origin_path' };
}

function classifyResponseForScan(response: Response): ScannedCategory | null {
  const status = response.status();
  if ((status >= 300 && status < 400) || status === 204 || status === 304) {
    return null;
  }

  const contentType = (response.headers()['content-type'] ?? '').toLowerCase();
  if (contentType.includes('text/html')) {
    return 'html';
  }

  let parsedUrl: URL | null;
  try {
    parsedUrl = new URL(response.url());
  } catch {
    parsedUrl = null;
  }

  const pathname = parsedUrl?.pathname ?? '';
  if (
    contentType.includes('javascript') ||
    contentType.includes('ecmascript') ||
    pathname.endsWith('.js') ||
    pathname.endsWith('.mjs')
  ) {
    return 'js';
  }

  const requestHeaders = response.request().headers();
  if (
    contentType.includes('text/x-component') ||
    requestHeaders.rsc === '1' ||
    parsedUrl?.searchParams.has('_rsc')
  ) {
    return 'rsc';
  }

  return null;
}

function jobMockBody(
  status: 'parsing' | 'cloning' | 'ready' | 'failed',
  progressPct: number,
): string {
  return JSON.stringify({
    jobId: VALID_JOB_ID_LOWER,
    repoId: VALID_REPO_ID_LOWER,
    status,
    progressPct,
    stats: { fileCount: 8, skippedFilesCount: 2, emptyJsTs: false },
  });
}

const graphPath = `/api/v1/repos/${VALID_REPO_ID_LOWER}/graph`;
const defaultGraphPath = `${graphPath}?level=file&includeImports=true`;
function graphMockBody(level: 'file' | 'folder' = 'file', includeImports = true): string {
  return JSON.stringify({
    repository: {
      repoId: VALID_REPO_ID_LOWER,
      owner: 'sample',
      name: 'architecture',
      commitSha: 'abc',
      defaultBranch: 'main',
      status: 'ready',
      fileCount: 1,
      skippedFilesCount: 2,
      emptyJsTs: false,
      graphPersistedAt: '2026-01-01T00:00:00.000Z',
    },
    view: {
      level,
      scopeNodeId: null,
      scopeFilePath: null,
      includeImports,
      hubThreshold: 47,
      complete: true,
    },
    counts: { returnedNodes: 1, returnedEdges: 0 },
    nodes: [
      {
        id: '33333333-3333-4333-8333-3333333333cc',
        nodeType: 'file',
        name: 'a.ts',
        qualifiedName: 'file:src/a.ts',
        filePath: 'src/a.ts',
        parentNodeId: null,
        isExported: false,
        startLine: 1,
        endLine: 2,
        inDegreeDistinct: 0,
        rawIncomingEdgeCount: 0,
        distinctImporterCount: 0,
        distinctCallerCount: 0,
        dependentFileCount: 0,
        isHub: false,
        isFileRollupHub: false,
      },
    ],
    edges: [],
  });
}

async function attachContextMonitors(
  context: BrowserContext,
  page: Page,
  options: {
    readonly allowedOrigin: string;
    readonly allowedAppPaths: readonly string[];
    readonly mockGraph?: {
      readonly origin: string;
      readonly paths: readonly string[];
      readonly respond: (request: Request) => string;
    };
    readonly mockJob?: {
      readonly origin: string;
      readonly path: string;
      readonly respond: (request: Request) => string;
    };
    readonly mockSearch?: {
      readonly origin: string;
      readonly paths: readonly string[];
      readonly respond: (request: Request) => string | Promise<string>;
    };
    readonly mockRisk?: {
      readonly origin: string;
      readonly path: string;
      readonly respond: (request: Request) => string | Promise<string>;
    };
    readonly mockSubmission?: {
      readonly origin: string;
      readonly respond: (request: Request) => { readonly status: number; readonly body: string };
    };
  },
): Promise<ContextMonitor> {
  const allowedAppPathSet = new Set<string>(options.allowedAppPaths);
  const consoleErrors: ConsoleErrorRecord[] = [];
  const pageErrors: string[] = [];
  const requestFailures: string[] = [];
  const unexpectedRequests: BlockedRequestRecord[] = [];
  const redirectedRequests: string[] = [];
  const observedPolicyViolations: BlockedRequestRecord[] = [];
  const httpErrors: ContextMonitor['httpErrors'] = [];
  const pendingRequests = new Set<Request>();
  const webSocketUrls: string[] = [];
  const scannedResponses: ScannedResponseRecord[] = [];
  const bodyReadErrors: BodyReadErrorRecord[] = [];
  const pendingBodyTasks: Promise<void>[] = [];
  let scheduledBodyReads = 0;

  const policyFor = (request: Request): RequestPolicyDecision =>
    evaluateRequestPolicy({
      url: request.url(),
      method: request.method(),
      resourceType: request.resourceType(),
      navigation: request.isNavigationRequest(),
      rsc: request.headers().rsc === '1',
      allowedOrigin: options.allowedOrigin,
      allowedAppPaths: allowedAppPathSet,
      mockApiOrigin: options.mockSubmission?.origin,
      mockJobOrigin: options.mockJob?.origin,
      mockJobPath: options.mockJob?.path,
      mockGraphOrigin: options.mockGraph?.origin,
      mockGraphPaths: options.mockGraph?.paths,
      mockSearchOrigin: options.mockSearch?.origin,
      mockSearchPaths: options.mockSearch?.paths,
      mockRiskOrigin: options.mockRisk?.origin,
      mockRiskPath: options.mockRisk?.path,
    });

  await context.routeWebSocket('**/*', async (socket) => {
    webSocketUrls.push(socket.url());
    await socket.close();
  });

  await context.route('**/*', async (route) => {
    const request = route.request();
    const decision = policyFor(request);

    if (!decision.allowed) {
      unexpectedRequests.push({
        method: request.method(),
        url: request.url(),
        reason: decision.reason,
      });
      await route.abort('blockedbyclient');
      return;
    }

    if (decision.category === 'mock_graph') {
      const mock = options.mockGraph;
      if (mock === undefined) throw new Error('Missing graph mock.');
      await route.fulfill({
        status: 200,
        body: mock.respond(request),
        headers: {
          'content-type': 'application/json',
          'access-control-allow-origin': options.allowedOrigin,
        },
      });
      return;
    }
    if (decision.category === 'mock_job') {
      const mock = options.mockJob;
      if (mock === undefined) throw new Error('Missing job mock.');
      await route.fulfill({
        status: 200,
        body: mock.respond(request),
        headers: {
          'content-type': 'application/json',
          'access-control-allow-origin': options.allowedOrigin,
        },
      });
      return;
    }
    if (decision.category === 'mock_search') {
      const mock = options.mockSearch;
      if (mock === undefined) throw new Error('Missing search mock.');
      const headers = {
        'access-control-allow-origin': options.allowedOrigin,
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'content-type',
      };
      if (request.method() === 'OPTIONS') await route.fulfill({ status: 204, headers });
      else
        await route.fulfill({
          status: 200,
          body: await mock.respond(request),
          headers: { ...headers, 'content-type': 'application/json' },
        });
      return;
    }
    if (decision.category === 'mock_risk') {
      const mock = options.mockRisk;
      if (mock === undefined) throw new Error('Missing risk-report mock.');
      const headers = {
        'access-control-allow-origin': options.allowedOrigin,
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'content-type',
        'access-control-expose-headers': 'Retry-After',
      };
      if (request.method() === 'OPTIONS') {
        await route.fulfill({ status: 204, headers });
      } else {
        await route.fulfill({
          status: 200,
          body: await mock.respond(request),
          headers: { ...headers, 'content-type': 'application/json' },
        });
      }
      return;
    }
    if (decision.category === 'mock_submission') {
      const mock = options.mockSubmission;
      if (mock === undefined) throw new Error('Missing submission mock.');
      const headers = {
        'access-control-allow-origin': options.allowedOrigin,
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'content-type',
        'access-control-expose-headers': 'Retry-After',
      };
      if (request.method() === 'OPTIONS') {
        await route.fulfill({ status: 204, headers });
      } else {
        const result = mock.respond(request);
        await route.fulfill({
          status: result.status,
          body: result.body,
          headers: { ...headers, 'content-type': 'application/json' },
        });
      }
      return;
    }

    // Browser-initiated /favicon.ico has no static asset in the minimal shell inventory;
    // fulfilling 204 avoids a spurious 404 console error without weakening real route/asset checks.
    if (decision.category === 'browser_favicon') {
      await route.fulfill({ status: 204, body: '' });
      return;
    }

    await route.continue();
  });

  context.on('request', (request: Request) => {
    pendingRequests.add(request);
    const decision = policyFor(request);
    if (!decision.allowed) {
      observedPolicyViolations.push({
        method: request.method(),
        url: request.url(),
        reason: decision.reason,
      });
    }
    const redirectedFrom = request.redirectedFrom();
    if (redirectedFrom !== null) {
      redirectedRequests.push(`${redirectedFrom.url()} -> ${request.url()}`);
    }
  });

  context.on('requestfinished', (request: Request) => {
    pendingRequests.delete(request);
  });

  context.on('requestfailed', (request: Request) => {
    pendingRequests.delete(request);
    requestFailures.push(
      `${request.method()} ${request.url()} (${request.failure()?.errorText ?? 'unknown'})`,
    );
  });

  context.on('response', (response: Response) => {
    const status = response.status();
    const url = response.url();
    if (status >= 400) {
      httpErrors.push({
        url,
        status,
        document:
          response.request().isNavigationRequest() &&
          response.request().resourceType() === 'document',
      });
    }
    if (status >= 300 && status < 400) {
      redirectedRequests.push(`HTTP ${String(status)} ${url}`);
    }

    let parsedOrigin: string | null;
    try {
      parsedOrigin = new URL(url).origin;
    } catch {
      parsedOrigin = null;
    }
    if (parsedOrigin !== options.allowedOrigin) {
      return;
    }

    const category = classifyResponseForScan(response);
    if (category === null) {
      return;
    }

    scheduledBodyReads += 1;
    const recordId = scheduledBodyReads;
    const readTask = response.text().then(
      (body) => {
        scannedResponses.push({
          id: recordId,
          url,
          status,
          category,
          body,
        });
      },
      (err: unknown) => {
        bodyReadErrors.push({
          id: recordId,
          url,
          status,
          category,
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      },
    );
    pendingBodyTasks.push(readTask);
  });

  page.on('websocket', (ws) => {
    webSocketUrls.push(ws.url());
  });

  page.on('console', (msg: ConsoleMessage) => {
    if (msg.type() === 'error') {
      consoleErrors.push({
        text: msg.text(),
        locationUrl: msg.location().url,
      });
    }
  });

  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });

  const waitForPendingBodies = async (): Promise<void> => {
    let settledCount = 0;
    while (settledCount < pendingBodyTasks.length) {
      const batch = pendingBodyTasks.slice(settledCount);
      settledCount = pendingBodyTasks.length;

      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.all(batch),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              reject(
                new Error(
                  `Timed out after ${String(BODY_RECONCILE_TIMEOUT_MS)} ms reconciling captured response bodies.`,
                ),
              );
            }, BODY_RECONCILE_TIMEOUT_MS);
          }),
        ]);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    }
  };

  return {
    consoleErrors,
    pageErrors,
    requestFailures,
    unexpectedRequests,
    redirectedRequests,
    observedPolicyViolations,
    httpErrors,
    pendingRequests,
    webSocketUrls,
    scannedResponses,
    bodyReadErrors,
    getScheduledBodyReads: () => scheduledBodyReads,
    waitForPendingBodies,
  };
}

async function reconcileAndVerifySentinels(
  monitor: ContextMonitor,
  sentinels: readonly SyntheticSentinel[],
): Promise<void> {
  await expect
    .poll(() => monitor.pendingRequests.size, { timeout: BODY_RECONCILE_TIMEOUT_MS })
    .toBe(0);
  await monitor.waitForPendingBodies();
  expect(monitor.pendingRequests.size).toBe(0);

  expect(monitor.bodyReadErrors).toEqual([]);
  expect(monitor.scannedResponses).toHaveLength(monitor.getScheduledBodyReads());
  expect(new Set(monitor.scannedResponses.map((record) => record.id)).size).toBe(
    monitor.getScheduledBodyReads(),
  );

  const htmlResponses = monitor.scannedResponses.filter((r) => r.category === 'html');
  const jsResponses = monitor.scannedResponses.filter((r) => r.category === 'js');
  expect(htmlResponses.length).toBeGreaterThan(0);
  expect(jsResponses.length).toBeGreaterThan(0);

  // Scan every captured HTML, JS, and applicable RSC response body without requiring RSC
  // responses on scenarios where none are expected.
  for (const record of monitor.scannedResponses) {
    for (const sentinel of sentinels) {
      expect(
        record.body.includes(sentinel.value),
        `Synthetic ${sentinel.label} sentinel appeared in ${record.category} response (${record.url})`,
      ).toBe(false);
    }
  }
}

function assertCleanDiagnostics(
  monitor: ContextMonitor,
  expected404Urls: ReadonlySet<string> = new Set<string>(),
): void {
  expect(monitor.unexpectedRequests).toEqual([]);
  expect(monitor.observedPolicyViolations).toEqual([]);
  expect(
    monitor.httpErrors.filter(
      (entry) => !(entry.status === 404 && entry.document && expected404Urls.has(entry.url)),
    ),
  ).toEqual([]);
  expect(monitor.requestFailures).toEqual([]);
  expect(monitor.redirectedRequests).toEqual([]);
  expect(monitor.webSocketUrls).toEqual([]);
  expect(monitor.pageErrors).toEqual([]);

  const unexpectedConsoleErrors = monitor.consoleErrors.filter((entry) => {
    const isVerifiedIntentional404 =
      expected404Urls.has(entry.locationUrl) &&
      /^Failed to load resource: the server responded with a status of 404\b/.test(entry.text);
    return !isVerifiedIntentional404;
  });
  expect(unexpectedConsoleErrors).toEqual([]);
}

async function assertCoreLandmarks(page: Page): Promise<void> {
  await expect(page.getByRole('banner')).toHaveCount(1);
  await expect(page.getByRole('navigation', { name: 'Primary' })).toHaveCount(1);
  await expect(page.getByRole('main')).toHaveCount(1);
  await expect(page.getByRole('contentinfo')).toHaveCount(1);
  await expect(page.locator('h1')).toHaveCount(1);
}

test.describe('Archon Phase 8.1B.2b production Chromium shell smoke', () => {
  test('renders home foundation shell, landmarks, metadata, keyboard skip activation, and blocks unexpected network traffic', async ({
    context,
    page,
    baseURL,
  }) => {
    const sentinels = loadRequiredSyntheticSentinels();
    expect(baseURL).toBeDefined();
    if (baseURL === undefined) {
      throw new Error('Playwright baseURL must be defined.');
    }
    const allowedOrigin = new URL(baseURL).origin;
    const monitor = await attachContextMonitors(context, page, {
      allowedOrigin,
      allowedAppPaths: ['/'],
    });

    const response = await page.goto('/', { waitUntil: 'load' });
    expect(response?.status()).toBe(200);

    await expect(page).toHaveTitle(`${ARCHON_APP_NAME} — Software Architecture Intelligence`);
    await assertCoreLandmarks(page);

    await expect(page.getByRole('heading', { level: 1, name: ARCHON_APP_NAME })).toBeVisible();
    await expect(page.getByText(`v${ARCHON_VERSION}`, { exact: true })).toBeVisible();
    await expect(
      page.getByText(/Deterministic structural truth remains strictly independent/i),
    ).toBeVisible();

    const headingTags = await page
      .getByRole('heading')
      .evaluateAll((elements) => elements.map((el) => el.tagName));
    expect(headingTags).toEqual(['H1', 'H2', 'H2', 'H2', 'H2', 'H2']);

    for (const level of GRAPH_ZOOM_LEVELS) {
      await expect(page.getByTestId('zoom-levels').getByText(level, { exact: true })).toBeVisible();
    }
    for (const nodeType of NODE_TYPES) {
      await expect(
        page.getByTestId('node-types').getByText(nodeType, { exact: true }),
      ).toBeVisible();
    }
    for (const edgeType of sortEdgeTypesCanonical(EDGE_TYPES)) {
      await expect(
        page.getByTestId('edge-types').getByText(edgeType, { exact: true }),
      ).toBeVisible();
    }
    await expect(page.getByText(`> ${DEFAULT_HUB_THRESHOLD} distinct dependents`)).toBeVisible();
    for (const status of REPOSITORY_STATUSES.filter(isTerminalRepositoryStatus)) {
      await expect(
        page.getByTestId('terminal-statuses').getByText(status, { exact: true }),
      ).toBeVisible();
    }

    await expect(page.locator('canvas')).toHaveCount(0);
    await expect(page.getByRole('textbox', { name: 'GitHub repository URL' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Analyze repository' })).toBeEnabled();
    await expect(page.getByRole('form', { name: 'Analyze a repository' })).toHaveCount(1);

    await expect(
      page.getByRole('region', { name: 'How Archon works' }).getByRole('listitem'),
    ).toHaveCount(4);
    await expect(page.getByText(/Illustration only, not analyzed repository data/)).toBeVisible();
    await page.screenshot({
      path: test.info().outputPath('phase-b-landing-desktop-dark.png'),
      fullPage: true,
    });

    // Real Chromium keyboard skip-link activation
    await page.keyboard.press('Tab');
    const skipLink = page.getByRole('link', { name: 'Skip to main content' });
    await expect(skipLink).toBeFocused();
    await expect(skipLink).toBeVisible();
    await page.keyboard.press('Enter');
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.id ?? null))
      .toBe('main-content');

    await reconcileAndVerifySentinels(monitor, sentinels);
    assertCleanDiagnostics(monitor);

    // Negative control: verify pure policy rules AND live browser-context interception block
    // unexpected external origins, same-origin /api/* paths, and non-GET/HEAD methods without
    // making real external network requests or adding production test hooks.
    const allowedHomeSet = new Set<string>(['/']);
    expect(
      evaluateRequestPolicy({
        url: 'https://blocked-negative-control.invalid/probe',
        method: 'GET',
        resourceType: 'fetch',
        allowedOrigin,
        allowedAppPaths: allowedHomeSet,
      }),
    ).toEqual({ allowed: false, reason: 'unexpected_origin' });
    expect(
      evaluateRequestPolicy({
        url: `${allowedOrigin}/api/v1/health`,
        method: 'GET',
        resourceType: 'fetch',
        allowedOrigin,
        allowedAppPaths: allowedHomeSet,
      }),
    ).toEqual({ allowed: false, reason: 'prohibited_api_path' });
    expect(
      evaluateRequestPolicy({
        url: `${allowedOrigin}/`,
        method: 'POST',
        resourceType: 'fetch',
        allowedOrigin,
        allowedAppPaths: allowedHomeSet,
      }),
    ).toEqual({ allowed: false, reason: 'unexpected_method' });

    const probeOutcomes = await page.evaluate(async () => {
      const attempt = async (
        input: string,
        init?: RequestInit,
      ): Promise<'rejected' | 'resolved'> => {
        try {
          await fetch(input, init);
          return 'resolved';
        } catch {
          return 'rejected';
        }
      };
      return {
        external: await attempt('https://blocked-negative-control.invalid/probe'),
        sameOriginApi: await attempt('/api/v1/health'),
        sameOriginPost: await attempt('/', { method: 'POST' }),
      };
    });

    expect(probeOutcomes).toEqual({
      external: 'rejected',
      sameOriginApi: 'rejected',
      sameOriginPost: 'rejected',
    });
    expect(monitor.unexpectedRequests).toEqual([
      {
        method: 'GET',
        url: 'https://blocked-negative-control.invalid/probe',
        reason: 'unexpected_origin',
      },
      {
        method: 'GET',
        url: `${allowedOrigin}/api/v1/health`,
        reason: 'prohibited_api_path',
      },
      {
        method: 'POST',
        url: `${allowedOrigin}/`,
        reason: 'unexpected_method',
      },
    ]);
    await expect
      .poll(() => monitor.pendingRequests.size, { timeout: BODY_RECONCILE_TIMEOUT_MS })
      .toBe(0);
    expect(monitor.observedPolicyViolations).toEqual(monitor.unexpectedRequests);
    expect(monitor.requestFailures).toHaveLength(3);
    expect(monitor.redirectedRequests).toEqual([]);
    expect(monitor.webSocketUrls).toEqual([]);
    expect(monitor.pageErrors).toEqual([]);
    expect(monitor.httpErrors).toEqual([]);
    await reconcileAndVerifySentinels(monitor, sentinels);
  });

  test('renders responsively on narrow viewport without horizontal overflow', async ({
    context,
    page,
    baseURL,
  }) => {
    const sentinels = loadRequiredSyntheticSentinels();
    expect(baseURL).toBeDefined();
    if (baseURL === undefined) {
      throw new Error('Playwright baseURL must be defined.');
    }
    const allowedOrigin = new URL(baseURL).origin;
    const monitor = await attachContextMonitors(context, page, {
      allowedOrigin,
      allowedAppPaths: ['/'],
    });

    await page.setViewportSize({ width: 390, height: 844 });
    const response = await page.goto('/', { waitUntil: 'load' });
    expect(response?.status()).toBe(200);

    await assertCoreLandmarks(page);
    await expect(page.getByRole('heading', { level: 1, name: ARCHON_APP_NAME })).toBeVisible();
    await expect(
      page.getByRole('heading', { level: 2, name: /Authoritative Graph & Lifecycle Contracts/i }),
    ).toBeVisible();

    const overflowPx = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflowPx).toBeLessThanOrEqual(1);
    await page.screenshot({
      path: test.info().outputPath('phase-b-landing-mobile-dark.png'),
      fullPage: true,
    });
    await page.getByRole('button', { name: 'Dark appearance' }).click();
    await expect(page.getByRole('button', { name: 'Dark appearance' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    ).toBeLessThanOrEqual(1);
    await page.screenshot({
      path: test.info().outputPath('phase-b-landing-mobile-light.png'),
      fullPage: true,
    });

    await reconcileAndVerifySentinels(monitor, sentinels);
    assertCleanDiagnostics(monitor);
  });

  test('renders confirmed job and repository graph routes for valid UUIDs and navigates back home', async ({
    context,
    page,
    baseURL,
  }) => {
    const sentinels = loadRequiredSyntheticSentinels();
    expect(baseURL).toBeDefined();
    if (baseURL === undefined) {
      throw new Error('Playwright baseURL must be defined.');
    }
    const allowedOrigin = new URL(baseURL).origin;
    const jobPath = `/jobs/${VALID_JOB_ID_UPPER}`;
    const repoPath = `/repos/${VALID_REPO_ID_UPPER}`;
    const monitor = await attachContextMonitors(context, page, {
      allowedOrigin,
      allowedAppPaths: ['/', jobPath, repoPath],
      mockGraph: {
        origin: parsePublicEnv(process.env.NEXT_PUBLIC_API_BASE_URL).apiBaseUrl,
        paths: [defaultGraphPath],
        respond: () => graphMockBody(),
      },
      mockJob: {
        origin: parsePublicEnv(process.env.NEXT_PUBLIC_API_BASE_URL).apiBaseUrl,
        path: `/api/v1/jobs/${VALID_JOB_ID_LOWER}`,
        respond: () => jobMockBody('ready', 100),
      },
    });

    const jobRes = await page.goto(jobPath, { waitUntil: 'load' });
    expect(jobRes?.status()).toBe(200);
    await assertCoreLandmarks(page);
    await expect(
      page.getByRole('heading', { level: 1, name: 'Ingestion Job Progress' }),
    ).toBeVisible();
    await expect(page.getByText(VALID_JOB_ID_LOWER)).toBeVisible();
    await expect(page.getByRole('link', { name: 'Open repository workspace' })).toBeVisible();
    await expect(page.getByText(/must still verify current graph availability/i)).toBeVisible();

    await reconcileAndVerifySentinels(monitor, sentinels);
    const repoRes = await page.goto(repoPath, { waitUntil: 'load' });
    expect(repoRes?.status()).toBe(200);
    await assertCoreLandmarks(page);
    await expect(
      page.getByRole('heading', { level: 1, name: 'Repository Architecture Map' }),
    ).toBeVisible();
    await expect(page.getByText(VALID_REPO_ID_LOWER)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'sample/architecture' })).toBeVisible();

    await reconcileAndVerifySentinels(monitor, sentinels);
    await page.evaluate(() => {
      document.documentElement.dataset.archonSmokeDocument = 'preserved';
    });
    await page.getByRole('link', { name: 'Return to Home' }).click();
    await expect(page).toHaveURL(`${allowedOrigin}/`);
    expect(await page.evaluate(() => document.documentElement.dataset.archonSmokeDocument)).toBe(
      'preserved',
    );
    await expect(page.getByRole('heading', { level: 1, name: ARCHON_APP_NAME })).toBeVisible();
    await assertCoreLandmarks(page);

    await reconcileAndVerifySentinels(monitor, sentinels);
    assertCleanDiagnostics(monitor);
  });

  test('returns 404 not-found UI for malformed route identifiers and unknown paths', async ({
    context,
    page,
    baseURL,
  }) => {
    const sentinels = loadRequiredSyntheticSentinels();
    expect(baseURL).toBeDefined();
    if (baseURL === undefined) {
      throw new Error('Playwright baseURL must be defined.');
    }
    const allowedOrigin = new URL(baseURL).origin;
    const monitor = await attachContextMonitors(context, page, {
      allowedOrigin,
      allowedAppPaths: ['/', '/nonexistent-route', '/jobs/not-a-uuid', '/repos/not-a-uuid'],
    });
    const expected404Urls = new Set<string>();

    // 1. Unknown ordinary path: strict HTTP 404 + not-found UI
    const unknownRes = await page.goto('/nonexistent-route', { waitUntil: 'load' });
    expect(unknownRes?.status()).toBe(404);
    if (unknownRes !== null) {
      expected404Urls.add(unknownRes.url());
    }
    await assertCoreLandmarks(page);
    await expect(page.getByRole('heading', { level: 1, name: 'Page Not Found' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Return to Home' })).toHaveAttribute('href', '/');

    // 2. Malformed job identifier (no loading.tsx boundary): non-streamed HTTP 404 + not-found UI
    await reconcileAndVerifySentinels(monitor, sentinels);
    const badJobRes = await page.goto('/jobs/not-a-uuid', { waitUntil: 'load' });
    expect(badJobRes?.status()).toBe(404);
    if (badJobRes !== null) {
      expected404Urls.add(badJobRes.url());
    }
    await assertCoreLandmarks(page);
    await expect(page.getByRole('heading', { level: 1, name: 'Page Not Found' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Return to Home' })).toHaveAttribute('href', '/');

    // 3. Malformed repository identifier (segment has loading.tsx): not-found UI with either
    //    HTTP 404 OR documented Next.js streamed HTTP 200 carrying robots noindex metadata
    await reconcileAndVerifySentinels(monitor, sentinels);
    const badRepoRes = await page.goto('/repos/not-a-uuid', { waitUntil: 'load' });
    const badRepoStatus = badRepoRes?.status();
    expect(badRepoStatus === 404 || badRepoStatus === 200).toBe(true);
    if (badRepoRes !== null && badRepoStatus === 404) {
      expected404Urls.add(badRepoRes.url());
    }
    await assertCoreLandmarks(page);
    await expect(page.getByRole('heading', { level: 1, name: 'Page Not Found' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Return to Home' })).toHaveAttribute('href', '/');
    if (badRepoStatus === 200) {
      const robotsMeta = page.locator('meta[name="robots"]');
      const readRobotsDirectives = async (): Promise<string[]> =>
        robotsMeta.evaluateAll((elements) =>
          elements.flatMap((element) =>
            (element.getAttribute('content') ?? '')
              .toLowerCase()
              .split(/[,\s]+/)
              .filter(Boolean),
          ),
        );
      await expect.poll(readRobotsDirectives).toContain('noindex');
      const directives = await readRobotsDirectives();
      expect(directives).toContain('noindex');
      expect(directives).not.toContain('index');
      expect(directives).not.toContain('all');
      console.log('Streamed not-found robots directives:', directives);
    }

    // Client-side navigation back home from not-found UI
    await reconcileAndVerifySentinels(monitor, sentinels);
    await page.evaluate(() => {
      document.documentElement.dataset.archonSmokeDocument = 'preserved';
    });
    await page.getByRole('link', { name: 'Return to Home' }).click();
    await expect(page).toHaveURL(`${allowedOrigin}/`);
    expect(await page.evaluate(() => document.documentElement.dataset.archonSmokeDocument)).toBe(
      'preserved',
    );
    await expect(page.getByRole('heading', { level: 1, name: ARCHON_APP_NAME })).toBeVisible();
    await assertCoreLandmarks(page);

    await reconcileAndVerifySentinels(monitor, sentinels);
    assertCleanDiagnostics(monitor, expected404Urls);
  });

  test('submits only on user action and navigates by validated queued or ready status with mocked API responses', async ({
    context,
    page,
    baseURL,
  }) => {
    const sentinels = loadRequiredSyntheticSentinels();
    if (baseURL === undefined) throw new Error('Playwright baseURL must be defined.');
    const allowedOrigin = new URL(baseURL).origin;
    const apiOrigin = parsePublicEnv(process.env.NEXT_PUBLIC_API_BASE_URL).apiBaseUrl;
    expect(apiOrigin).not.toBe(allowedOrigin);
    const jobPath = `/jobs/${VALID_JOB_ID_LOWER}`;
    const repoPath = `/repos/${VALID_REPO_ID_LOWER}`;
    const canonicalUrl = 'https://github.com/pmndrs/zustand';
    const cases = [
      { status: 202, lifecycle: 'queued', reused: false, path: jobPath },
      { status: 202, lifecycle: 'parsing', reused: true, path: jobPath },
      { status: 200, lifecycle: 'ready', reused: true, path: repoPath },
      { status: 202, lifecycle: 'ready', reused: false, path: repoPath },
    ] as const;
    const requests: string[] = [];
    const monitor = await attachContextMonitors(context, page, {
      allowedOrigin,
      allowedAppPaths: ['/', jobPath, repoPath],
      mockGraph: {
        origin: parsePublicEnv(process.env.NEXT_PUBLIC_API_BASE_URL).apiBaseUrl,
        paths: [defaultGraphPath],
        respond: () => graphMockBody(),
      },
      mockJob: {
        origin: apiOrigin,
        path: `/api/v1/jobs/${VALID_JOB_ID_LOWER}`,
        respond: () => jobMockBody('ready', 100),
      },
      mockSubmission: {
        origin: apiOrigin,
        respond: (request) => {
          const fixture = cases[requests.length];
          if (fixture === undefined) throw new Error('Unexpected extra submission.');
          const body = request.postData();
          expect(body).toBe(JSON.stringify({ githubUrl: canonicalUrl }));
          expect(request.headers()['content-type']).toContain('application/json');
          requests.push(body ?? '');
          return {
            status: fixture.status,
            body: JSON.stringify({
              repoId: VALID_REPO_ID_UPPER,
              jobId: VALID_JOB_ID_UPPER,
              status: fixture.lifecycle,
              reused: fixture.reused,
            }),
          };
        },
      },
    });
    for (const [index, fixture] of cases.entries()) {
      const response = await page.goto('/', { waitUntil: 'load' });
      expect(response?.status()).toBe(200);
      const input = page.getByRole('textbox', { name: 'GitHub repository URL' });
      const button = page.getByRole('button', { name: 'Analyze repository' });
      await expect(input).toBeVisible();
      expect(requests).toHaveLength(index);
      if (index === 0) {
        await input.fill('https://evil.example/not-github');
        await button.click();
        const submissionError = page.locator('#submission-error[role="alert"]');
        await expect(submissionError).toBeVisible();
        await expect(submissionError).toContainText('Enter a valid public GitHub repository URL');
        await expect(input).toBeFocused();
        expect(requests).toHaveLength(0);
      }
      await input.fill('  https://GitHub.com/PMNDRS/Zustand.git/  ');
      await page.evaluate(() => {
        document.documentElement.dataset.archonSmokeDocument = 'preserved';
      });
      await input.press('Enter');
      await expect(page).toHaveURL(`${allowedOrigin}${fixture.path}`);
      if (fixture.path === jobPath)
        await expect(page.getByRole('link', { name: 'Open repository workspace' })).toBeVisible();
      else await expect(page.getByRole('heading', { name: 'sample/architecture' })).toBeVisible();
      await assertCoreLandmarks(page);
      expect(await page.evaluate(() => document.documentElement.dataset.archonSmokeDocument)).toBe(
        'preserved',
      );
      expect(requests).toHaveLength(index + 1);
      await reconcileAndVerifySentinels(monitor, sentinels);
      assertCleanDiagnostics(monitor);
    }
    expect(requests).toHaveLength(4);
  });
  test('polls authoritative job progress including regression and stops on ready before explicit workspace navigation', async ({
    context,
    page,
    baseURL,
  }) => {
    const sentinels = loadRequiredSyntheticSentinels();
    if (baseURL === undefined) throw new Error('Playwright baseURL must be defined.');
    const allowedOrigin = new URL(baseURL).origin;
    const jobPath = `/jobs/${VALID_JOB_ID_LOWER}`;
    const repoPath = `/repos/${VALID_REPO_ID_LOWER}`;
    const fixtures = [
      jobMockBody('parsing', 65),
      jobMockBody('cloning', 20),
      jobMockBody('ready', 100),
    ];
    let requests = 0;
    const monitor = await attachContextMonitors(context, page, {
      allowedOrigin,
      allowedAppPaths: ['/', jobPath, repoPath],
      mockGraph: {
        origin: parsePublicEnv(process.env.NEXT_PUBLIC_API_BASE_URL).apiBaseUrl,
        paths: [defaultGraphPath],
        respond: () => graphMockBody(),
      },
      mockJob: {
        origin: parsePublicEnv(process.env.NEXT_PUBLIC_API_BASE_URL).apiBaseUrl,
        path: `/api/v1/jobs/${VALID_JOB_ID_LOWER}`,
        respond: () => {
          const fixture = fixtures[requests];
          requests += 1;
          if (fixture === undefined) throw new Error('Unexpected poll after terminal state.');
          return fixture;
        },
      },
    });
    await page.goto(jobPath, { waitUntil: 'load' });
    await expect(page.getByRole('progressbar')).toHaveAttribute('value', '65');
    await expect(page.getByRole('progressbar')).toHaveAttribute('value', '20');
    const open = page.getByRole('link', { name: 'Open repository workspace' });
    await expect(open).toBeVisible();
    await expect(page.getByRole('progressbar')).toHaveAttribute('value', '100');
    await expect(page.getByTestId('browser-monitor-phase')).toHaveText('Monitoring complete');
    await page.screenshot({
      path: test.info().outputPath('phase-b-job-ready-desktop.png'),
      fullPage: true,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    ).toBeLessThanOrEqual(1);
    await page.evaluate(() => {
      window.scrollTo(0, 0);
    });
    await expect(open).toBeInViewport({ ratio: 1 });
    await page.screenshot({
      path: test.info().outputPath('phase-b-job-ready-mobile.png'),
      fullPage: true,
    });
    await page.setViewportSize({ width: 1280, height: 720 });
    await expect(page).toHaveURL(`${allowedOrigin}${jobPath}`);
    expect(requests).toBe(3);
    await open.click();
    await expect(page).toHaveURL(`${allowedOrigin}${repoPath}`);
    await expect(page.getByRole('heading', { name: 'sample/architecture' })).toBeVisible();
    await assertCoreLandmarks(page);
    expect(requests).toBe(3);
    await reconcileAndVerifySentinels(monitor, sentinels);
    assertCleanDiagnostics(monitor);
  });
  test('preserves a reported active job across responsive and appearance changes', async ({
    context,
    page,
    baseURL,
  }) => {
    const sentinels = loadRequiredSyntheticSentinels();
    if (baseURL === undefined) throw new Error('Playwright baseURL must be defined.');
    const allowedOrigin = new URL(baseURL).origin;
    const jobPath = `/jobs/${VALID_JOB_ID_LOWER}`;
    const monitor = await attachContextMonitors(context, page, {
      allowedOrigin,
      allowedAppPaths: ['/', jobPath],
      mockJob: {
        origin: parsePublicEnv(process.env.NEXT_PUBLIC_API_BASE_URL).apiBaseUrl,
        path: `/api/v1/jobs/${VALID_JOB_ID_LOWER}`,
        respond: () => jobMockBody('parsing', 65),
      },
    });
    await page.goto(jobPath, { waitUntil: 'load' });
    const current = page
      .getByRole('list', { name: 'Analysis stages' })
      .locator('[aria-current="step"]');
    await expect(current).toContainText('Parsing source files');
    await expect(page.getByRole('progressbar')).toHaveAttribute('value', '65');
    await expect(page.getByRole('region', { name: 'Browser monitoring' })).toBeVisible();
    await page.screenshot({
      path: test.info().outputPath('phase-b-job-active-desktop-dark.png'),
      fullPage: true,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: 'Dark appearance' }).click();
    await expect(page.getByRole('button', { name: 'Dark appearance' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await expect(current).toContainText('Parsing source files');
    await expect(page.getByRole('progressbar')).toHaveAttribute('value', '65');
    await expect(page.getByRole('link', { name: 'Open repository workspace' })).toHaveCount(0);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    ).toBeLessThanOrEqual(1);
    await page.screenshot({
      path: test.info().outputPath('phase-b-job-active-mobile-light.png'),
      fullPage: true,
    });
    await expect(page.getByTestId('browser-monitor-phase')).toHaveText('Waiting for next check');
    await page.getByRole('link', { name: 'Return to Home' }).click();
    await expect(page).toHaveURL(`${allowedOrigin}/`);
    await reconcileAndVerifySentinels(monitor, sentinels);
    assertCleanDiagnostics(monitor);
  });
  test('loads validated repository graph and refetches only explicit projection and import changes', async ({
    context,
    page,
    baseURL,
  }) => {
    const sentinels = loadRequiredSyntheticSentinels();
    if (baseURL === undefined) throw new Error('Playwright baseURL must be defined.');
    const allowedOrigin = new URL(baseURL).origin;
    const repoPath = `/repos/${VALID_REPO_ID_LOWER}`;
    const paths = [
      defaultGraphPath,
      `${graphPath}?level=folder&includeImports=true`,
      `${graphPath}?level=folder&includeImports=false`,
    ];
    const requests: string[] = [];
    const monitor = await attachContextMonitors(context, page, {
      allowedOrigin,
      allowedAppPaths: ['/', repoPath],
      mockGraph: {
        origin: parsePublicEnv(process.env.NEXT_PUBLIC_API_BASE_URL).apiBaseUrl,
        paths,
        respond: (request) => {
          const url = new URL(request.url());
          requests.push(url.pathname + url.search);
          return graphMockBody(
            url.searchParams.get('level') === 'folder' ? 'folder' : 'file',
            url.searchParams.get('includeImports') === 'true',
          );
        },
      },
    });
    await page.goto(repoPath, { waitUntil: 'load' });
    await expect(page.getByRole('heading', { name: 'sample/architecture' })).toBeVisible();
    expect(requests).toEqual(paths.slice(0, 1));
    await page.getByRole('button', { name: 'folder', exact: true }).click();
    await expect.poll(() => requests).toEqual(paths.slice(0, 2));
    await expect(page.getByRole('heading', { name: 'sample/architecture' })).toBeVisible();
    await page.getByRole('checkbox', { name: 'Include imports' }).uncheck();
    await expect.poll(() => requests).toEqual(paths);
    await expect(page.getByRole('heading', { name: 'sample/architecture' })).toBeVisible();
    await assertCoreLandmarks(page);
    await reconcileAndVerifySentinels(monitor, sentinels);
    assertCleanDiagnostics(monitor);
  });
  test('renders a real directed graph and changes viewport without graph mutation or network requests', async ({
    context,
    page,
    baseURL,
  }) => {
    const sentinels = loadRequiredSyntheticSentinels();
    if (baseURL === undefined) throw new Error('Playwright baseURL must be defined.');
    const allowedOrigin = new URL(baseURL).origin;
    const repoPath = `/repos/${VALID_REPO_ID_LOWER}`;
    const initial = repositoryGraphViewResponseSchema.parse(JSON.parse(graphMockBody()));
    const first = initial.nodes[0];
    if (first === undefined) throw new Error('Missing graph fixture node.');
    const second = {
      ...first,
      id: '44444444-4444-4444-8444-4444444444dd',
      name: 'b.ts',
      qualifiedName: 'file:src/b.ts',
      filePath: 'src/b.ts',
      inDegreeDistinct: 1,
      rawIncomingEdgeCount: 1,
      distinctImporterCount: 1,
      dependentFileCount: 1,
    };
    const fixture: RepositoryGraphViewResponse = {
      ...initial,
      repository: { ...initial.repository, fileCount: 2 },
      counts: { returnedNodes: 2, returnedEdges: 1 },
      nodes: [first, second],
      edges: [
        {
          sourceNodeId: first.id,
          targetNodeId: second.id,
          edgeTypes: ['IMPORTS'],
          importEdgeCount: 1,
          callEdgeCount: 0,
          distinctCallPairs: 0,
          minCallSiteLine: null,
          isSelfEdge: false,
        },
      ],
    };
    const requests: string[] = [];
    const monitor = await attachContextMonitors(context, page, {
      allowedOrigin,
      allowedAppPaths: ['/', repoPath],
      mockGraph: {
        origin: parsePublicEnv(process.env.NEXT_PUBLIC_API_BASE_URL).apiBaseUrl,
        paths: [defaultGraphPath],
        respond: (request) => {
          const url = new URL(request.url());
          requests.push(url.pathname + url.search);
          return JSON.stringify(fixture);
        },
      },
    });
    await page.goto(repoPath, { waitUntil: 'load' });
    const canvas = page.getByRole('region', { name: 'Interactive dependency graph' });
    await expect(canvas).toBeVisible();
    await expect(canvas.locator('.react-flow__node')).toHaveCount(2);
    await page.screenshot({
      path: test.info().outputPath('phase-c-graph-desktop-dark.png'),
      fullPage: true,
    });
    const edge = canvas.locator('.react-flow__edge-path');
    await expect(edge).toHaveCount(1);
    await expect(edge).toHaveAttribute('d', /^M/);
    await expect(edge).toHaveAttribute('marker-end', /url/);
    await expect(edge).toHaveCSS('stroke-dasharray', /^5px,?\s+4px$/);
    const viewport = canvas.locator('.react-flow__viewport');
    await expect(viewport).toHaveCSS('transform', /matrix/);
    const before = await viewport.evaluate((element) => getComputedStyle(element).transform);
    await canvas.getByRole('button', { name: /zoom out/i }).click();
    await expect
      .poll(() => viewport.evaluate((element) => getComputedStyle(element).transform))
      .not.toBe(before);
    const zoomed = await viewport.evaluate((element) => getComputedStyle(element).transform);
    await canvas.getByRole('button', { name: /fit view/i }).click();
    await expect
      .poll(() => viewport.evaluate((element) => getComputedStyle(element).transform))
      .not.toBe(zoomed);
    await expect(canvas.locator('.react-flow__node')).toHaveCount(2);
    await expect(edge).toHaveCount(1);
    const camera = () =>
      viewport.evaluate((element) => {
        const drawable = element.closest('.archon-drawable');
        if (!drawable) throw new Error('Missing drawable');
        const matrix = new DOMMatrixReadOnly(getComputedStyle(element).transform);
        return {
          zoom: matrix.a,
          centerX: (drawable.clientWidth / 2 - matrix.e) / matrix.a,
          centerY: (drawable.clientHeight / 2 - matrix.f) / matrix.a,
          width: drawable.clientWidth,
        };
      });
    const fittedCamera = await camera();
    await canvas.getByRole('button', { name: /zoom out/i }).click();
    await expect.poll(async () => (await camera()).zoom).toBeLessThan(fittedCamera.zoom);
    const manualCamera = await camera();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect
      .poll(async () => {
        const next = await camera();
        return (
          next.width !== manualCamera.width &&
          Math.abs(next.zoom - manualCamera.zoom) < 0.0001 &&
          Math.abs(next.centerX - manualCamera.centerX) < 3 &&
          Math.abs(next.centerY - manualCamera.centerY) < 3
        );
      })
      .toBe(true);
    await canvas.getByRole('button', { name: /fit view/i }).click();
    await expect
      .poll(() =>
        canvas.locator('.archon-drawable').evaluate((drawable) => {
          const box = drawable.getBoundingClientRect();
          return [...drawable.querySelectorAll('.react-flow__node')].every((node) => {
            const rect = node.getBoundingClientRect();
            return (
              rect.left >= box.left - 2 &&
              rect.right <= box.right + 2 &&
              rect.top >= box.top - 2 &&
              rect.bottom <= box.bottom + 2
            );
          });
        }),
      )
      .toBe(true);
    await expect(canvas.locator('.react-flow__node')).toHaveCount(2);
    await expect(edge).toHaveCount(1);
    await canvas.scrollIntoViewIfNeeded();
    await page.screenshot({
      path: test.info().outputPath('phase-ga-graph-mobile.png'),
      fullPage: true,
    });
    expect(requests).toEqual([defaultGraphPath]);
    await assertCoreLandmarks(page);
    await reconcileAndVerifySentinels(monitor, sentinels);
    assertCleanDiagnostics(monitor);
  });
  test('retains a complete 500-file graph through bounded grid layout and viewport interaction', async ({
    context,
    page,
    baseURL,
  }, testInfo) => {
    test.setTimeout(90000);
    const sentinels = loadRequiredSyntheticSentinels();
    if (baseURL === undefined) throw new Error('Playwright baseURL must be defined.');
    const repoPath = `/repos/${VALID_REPO_ID_LOWER}`;
    const initial = repositoryGraphViewResponseSchema.parse(JSON.parse(graphMockBody()));
    const first = initial.nodes[0];
    if (first === undefined) throw new Error('Missing graph fixture node.');
    const count = 500;
    const idFor = (index: number): string =>
      `55555555-5555-4555-8555-${index.toString(16).padStart(12, '0')}`;
    const nodes = Array.from({ length: count }, (_, index) => ({
      ...first,
      id: idFor(index),
      name: `file-${index}.ts`,
      qualifiedName: `file:src/file-${index}.ts`,
      filePath: `src/file-${index}.ts`,
      inDegreeDistinct: 2,
      rawIncomingEdgeCount: 2,
      distinctImporterCount: 2,
      dependentFileCount: 2,
    }));
    const edges: RepositoryGraphViewResponse['edges'] = nodes.flatMap((node, index) =>
      [1, 2].map((offset): RepositoryGraphViewResponse['edges'][number] => ({
        sourceNodeId: node.id,
        targetNodeId: idFor((index + offset) % count),
        edgeTypes: ['IMPORTS'],
        importEdgeCount: 1,
        callEdgeCount: 0,
        distinctCallPairs: 0,
        minCallSiteLine: null,
        isSelfEdge: false,
      })),
    );
    const fixture = repositoryGraphViewResponseSchema.parse({
      ...initial,
      repository: { ...initial.repository, fileCount: count },
      counts: { returnedNodes: count, returnedEdges: edges.length },
      nodes,
      edges,
    });
    const requests: string[] = [];
    const monitor = await attachContextMonitors(context, page, {
      allowedOrigin: new URL(baseURL).origin,
      allowedAppPaths: ['/', repoPath],
      mockGraph: {
        origin: parsePublicEnv(process.env.NEXT_PUBLIC_API_BASE_URL).apiBaseUrl,
        paths: [defaultGraphPath],
        respond: (request) => {
          const url = new URL(request.url());
          requests.push(url.pathname + url.search);
          return JSON.stringify(fixture);
        },
      },
    });
    const start = performance.now();
    await page.goto(repoPath, { waitUntil: 'load' });
    const canvas = page.getByRole('region', { name: 'Interactive dependency graph' });
    await expect(
      canvas.getByText('Grid layout used for this larger graph. All nodes and edges are retained.'),
    ).toBeVisible({ timeout: 20000 });
    await expect(canvas.locator('.react-flow__node')).toHaveCount(count, { timeout: 20000 });
    await expect(canvas.locator('.react-flow__edge-path')).toHaveCount(edges.length, {
      timeout: 20000,
    });
    const renderMs = performance.now() - start;
    const renderedNodeIds = await canvas
      .locator('.react-flow__node')
      .evaluateAll((elements) => elements.map((element) => element.getAttribute('data-id')).sort());
    expect(renderedNodeIds).toEqual(nodes.map((node) => node.id).sort());
    const renderedEdgeIds = await canvas
      .locator('.react-flow__edge')
      .evaluateAll((elements) => elements.map((element) => element.getAttribute('data-id')).sort());
    expect(renderedEdgeIds).toEqual(
      edges.map((edge) => `${edge.sourceNodeId}:${edge.targetNodeId}`).sort(),
    );
    await page.screenshot({
      path: test.info().outputPath('phase-c-large-graph-desktop-dark.png'),
      fullPage: true,
    });
    const viewport = canvas.locator('.react-flow__viewport');
    const before = await viewport.evaluate((element) => getComputedStyle(element).transform);
    const zoomStart = performance.now();
    await canvas.getByRole('button', { name: /zoom in/i }).click();
    await expect
      .poll(() => viewport.evaluate((element) => getComputedStyle(element).transform), {
        timeout: 10000,
      })
      .not.toBe(before);
    const zoomMs = performance.now() - zoomStart;
    // Exploratory interaction-frame and heap observations, separate from the historical timings.
    const heap = () =>
      page.evaluate(() => {
        const memory = (performance as Performance & { memory?: { usedJSHeapSize: number } })
          .memory;
        return memory?.usedJSHeapSize ?? null;
      });
    const heapBefore = await heap();
    const frameWindow = page.evaluate(
      () =>
        new Promise<number[]>((resolve) => {
          const gaps: number[] = [];
          let previous: number | null = null;
          function sample(now: number): void {
            if (previous !== null) gaps.push(now - previous);
            previous = now;
            if (gaps.length === 45) resolve(gaps);
            else requestAnimationFrame(sample);
          }
          requestAnimationFrame(sample);
        }),
    );
    for (let repeat = 0; repeat < 3; repeat += 1) {
      await canvas.getByRole('button', { name: /zoom out/i }).click();
      await canvas.getByRole('button', { name: /zoom in/i }).click();
    }
    const frameGaps = await frameWindow;
    const heapAfter = await heap();
    await testInfo.attach('gc-graph-interaction-observations.json', {
      body: JSON.stringify({ nodes: count, edges: edges.length, frameGaps, heapBefore, heapAfter }),
      contentType: 'application/json',
    });
    const bypass = canvas.getByRole('button', { name: 'Skip graph elements' });
    const exit = canvas.getByRole('button', { name: 'Return to graph controls' });
    const entry = canvas.getByRole('button', { name: 'Focus viewport controls' });
    await bypass.focus();
    await page.keyboard.press('Enter');
    await expect(exit).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(entry).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(canvas.getByRole('button', { name: /zoom in/i })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(exit).toBeFocused();
    await canvas.locator('.react-flow__node').first().focus();
    await page.keyboard.press('Escape');
    await expect(exit).toBeFocused();
    await canvas.locator('.react-flow__edge').first().focus();
    await page.keyboard.press('Escape');
    await expect(exit).toBeFocused();
    await expect(canvas.locator('.react-flow__node')).toHaveCount(count);
    await expect(canvas.locator('.react-flow__edge-path')).toHaveCount(edges.length);
    expect(requests).toEqual([defaultGraphPath]);
    await assertCoreLandmarks(page);
    await reconcileAndVerifySentinels(monitor, sentinels);
    assertCleanDiagnostics(monitor);
    await testInfo.attach('graph-performance.json', {
      body: JSON.stringify({
        nodes: count,
        edges: edges.length,
        navigationToCompleteDomMs: renderMs,
        zoomToTransformMs: zoomMs,
      }),
      contentType: 'application/json',
    });
  });

  test('supports keyboard viewport controls and reciprocal graph edges on a narrow screen', async ({
    context,
    page,
    baseURL,
  }) => {
    const sentinels = loadRequiredSyntheticSentinels();
    if (baseURL === undefined) throw new Error('Playwright baseURL must be defined.');
    await page.setViewportSize({ width: 390, height: 844 });
    const repoPath = `/repos/${VALID_REPO_ID_LOWER}`;
    const initial = repositoryGraphViewResponseSchema.parse(JSON.parse(graphMockBody()));
    const first = initial.nodes[0];
    if (first === undefined) throw new Error('Missing graph fixture node.');
    const a = {
      ...first,
      inDegreeDistinct: 1,
      rawIncomingEdgeCount: 1,
      distinctImporterCount: 1,
      dependentFileCount: 1,
    };
    const b = {
      ...a,
      id: '44444444-4444-4444-8444-4444444444dd',
      name: 'b.ts',
      qualifiedName: 'file:src/b.ts',
      filePath: 'src/b.ts',
    };
    const edges: RepositoryGraphViewResponse['edges'] = [
      {
        sourceNodeId: a.id,
        targetNodeId: b.id,
        edgeTypes: ['IMPORTS'],
        importEdgeCount: 1,
        callEdgeCount: 0,
        distinctCallPairs: 0,
        minCallSiteLine: null,
        isSelfEdge: false,
      },
      {
        sourceNodeId: b.id,
        targetNodeId: a.id,
        edgeTypes: ['IMPORTS'],
        importEdgeCount: 1,
        callEdgeCount: 0,
        distinctCallPairs: 0,
        minCallSiteLine: null,
        isSelfEdge: false,
      },
    ];
    const fixture = repositoryGraphViewResponseSchema.parse({
      ...initial,
      repository: { ...initial.repository, fileCount: 2 },
      counts: { returnedNodes: 2, returnedEdges: 2 },
      nodes: [a, b],
      edges,
    });
    const requests: string[] = [];
    const monitor = await attachContextMonitors(context, page, {
      allowedOrigin: new URL(baseURL).origin,
      allowedAppPaths: ['/', repoPath],
      mockGraph: {
        origin: parsePublicEnv(process.env.NEXT_PUBLIC_API_BASE_URL).apiBaseUrl,
        paths: [defaultGraphPath],
        respond: (request) => {
          const url = new URL(request.url());
          requests.push(url.pathname + url.search);
          return JSON.stringify(fixture);
        },
      },
    });
    await page.goto(repoPath, { waitUntil: 'load' });
    const canvas = page.getByRole('region', { name: 'Interactive dependency graph' });
    await expect(canvas.locator('.react-flow__node')).toHaveCount(2);
    const paths = canvas.locator('.react-flow__edge-path');
    await expect(paths).toHaveCount(2);
    const geometries = await paths.evaluateAll((elements) =>
      elements.map((element) => element.getAttribute('d')),
    );
    expect(new Set(geometries).size).toBe(2);
    for (const geometry of geometries) expect(geometry).toMatch(/^M/);
    const zoomIn = canvas.getByRole('button', { name: /zoom in/i });
    const zoomOut = canvas.getByRole('button', { name: /zoom out/i });
    await zoomIn.focus();
    await expect(zoomIn).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(zoomOut).toBeFocused();
    const viewport = canvas.locator('.react-flow__viewport');
    const before = await viewport.evaluate((element) => getComputedStyle(element).transform);
    await page.keyboard.press('Enter');
    await expect
      .poll(() => viewport.evaluate((element) => getComputedStyle(element).transform))
      .not.toBe(before);
    await page.keyboard.press('Delete');
    await expect(canvas.locator('.react-flow__node')).toHaveCount(2);
    await expect(paths).toHaveCount(2);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    expect(requests).toEqual([defaultGraphPath]);
    await assertCoreLandmarks(page);
    await reconcileAndVerifySentinels(monitor, sentinels);
    assertCleanDiagnostics(monitor);
  });
  test('explores folder and file scopes by graph controls and restores visited views', async ({
    context,
    page,
    baseURL,
  }) => {
    const sentinels = loadRequiredSyntheticSentinels();
    if (baseURL === undefined) throw new Error('Playwright baseURL must be defined.');
    const repoPath = `/repos/${VALID_REPO_ID_LOWER}`;
    const initial = repositoryGraphViewResponseSchema.parse(JSON.parse(graphMockBody()));
    const first = initial.nodes[0];
    if (first === undefined) throw new Error('Missing file fixture.');
    const folder = {
      ...first,
      id: '44444444-4444-4444-8444-4444444444dd',
      nodeType: 'folder' as const,
      name: 'src',
      qualifiedName: 'folder:src',
      filePath: 'src',
      startLine: null,
      endLine: null,
      dependentFileCount: null,
      isFileRollupHub: null,
    };
    const file = { ...first, parentNodeId: folder.id };
    const callable = {
      ...file,
      id: '55555555-5555-4555-8555-5555555555ee',
      nodeType: 'function' as const,
      name: 'run',
      qualifiedName: 'function:src/a.ts:run',
      parentNodeId: file.id,
      dependentFileCount: null,
      isFileRollupHub: null,
    };
    const fixture = (
      level: RepositoryGraphViewResponse['view']['level'],
      nodes: RepositoryGraphViewResponse['nodes'],
      includeImports: boolean,
      scopeNodeId: string | null = null,
      scopeFilePath: string | null = null,
    ): RepositoryGraphViewResponse =>
      repositoryGraphViewResponseSchema.parse({
        ...initial,
        view: { ...initial.view, level, scopeNodeId, scopeFilePath, includeImports },
        nodes,
        counts: { returnedNodes: nodes.length, returnedEdges: 0 },
      });
    const folderPath = `${graphPath}?level=folder&includeImports=true`;
    const scopedFilePath = `${graphPath}?level=file&scopeNodeId=${folder.id}&includeImports=true`;
    const functionPath = `${graphPath}?level=function&scopeNodeId=${file.id}&includeImports=true`;
    const filteredFunctionPath = `${graphPath}?level=function&scopeNodeId=${file.id}&includeImports=false`;
    const filteredFilePath = `${graphPath}?level=file&scopeNodeId=${folder.id}&includeImports=false`;
    const unscopedFilteredPath = `${graphPath}?level=file&includeImports=false`;
    const responses = new Map<string, RepositoryGraphViewResponse>([
      [defaultGraphPath, fixture('file', [file], true)],
      [folderPath, fixture('folder', [folder], true)],
      [scopedFilePath, fixture('file', [file], true, folder.id)],
      [functionPath, fixture('function', [file, callable], true, file.id, file.filePath)],
      [filteredFunctionPath, fixture('function', [file, callable], false, file.id, file.filePath)],
      [filteredFilePath, fixture('file', [file], false, folder.id)],
      [unscopedFilteredPath, fixture('file', [file], false)],
    ]);
    const requests: string[] = [];
    const monitor = await attachContextMonitors(context, page, {
      allowedOrigin: new URL(baseURL).origin,
      allowedAppPaths: ['/', repoPath],
      mockGraph: {
        origin: parsePublicEnv(process.env.NEXT_PUBLIC_API_BASE_URL).apiBaseUrl,
        paths: [...responses.keys()],
        respond: (request) => {
          const url = new URL(request.url());
          const key = url.pathname + url.search;
          requests.push(key);
          const body = responses.get(key);
          if (body === undefined) throw new Error('Unexpected navigation request.');
          return JSON.stringify(body);
        },
      },
    });
    await page.goto(repoPath, { waitUntil: 'load' });
    const canvas = page.getByRole('region', { name: 'Interactive dependency graph' });
    const heading = page.getByRole('heading', { name: 'Graph navigation' });
    const back = page.getByRole('button', { name: 'Back to previous view' });
    const fileExplore = canvas.getByRole('button', {
      name: 'Explore src/a.ts on graph',
      exact: true,
    });
    await expect(fileExplore).toBeVisible();
    await expect(back).toBeDisabled();
    await page.getByRole('button', { name: 'folder', exact: true }).click();
    const folderExplore = canvas.getByRole('button', { name: 'Explore src on graph', exact: true });
    await expect(folderExplore).toBeVisible();
    await folderExplore.focus();
    await expect(folderExplore).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(heading).toBeFocused();
    await expect(page.getByText('Scope: src', { exact: true })).toBeVisible();
    await expect(fileExplore).toBeVisible();
    await fileExplore.click();
    await expect(heading).toBeFocused();
    await expect(page.getByText('Scope: src/a.ts', { exact: true })).toBeVisible();
    await expect(canvas.locator('.react-flow__node')).toHaveCount(2);
    await expect(canvas.getByRole('button', { name: /^Explore / })).toHaveCount(0);
    await page.getByRole('checkbox', { name: 'Include imports' }).uncheck();
    await expect
      .poll(() => requests)
      .toEqual([defaultGraphPath, folderPath, scopedFilePath, functionPath, filteredFunctionPath]);
    await expect(canvas.locator('.react-flow__node')).toHaveCount(2);
    await back.click();
    await expect(page.getByText('Scope: src', { exact: true })).toBeVisible();
    await expect(fileExplore).toBeVisible();
    await expect(page.getByRole('checkbox', { name: 'Include imports' })).not.toBeChecked();
    await page.getByRole('button', { name: 'Return to visit 1: All files', exact: true }).click();
    await expect(fileExplore).toBeVisible();
    await expect(back).toBeDisabled();
    await expect(page.getByRole('button', { name: /^Return to visit/ })).toHaveCount(0);
    await expect(page.getByText('Scope: src', { exact: true })).toHaveCount(0);
    expect(requests).toEqual([
      defaultGraphPath,
      folderPath,
      scopedFilePath,
      functionPath,
      filteredFunctionPath,
      filteredFilePath,
      unscopedFilteredPath,
    ]);
    await assertCoreLandmarks(page);
    await reconcileAndVerifySentinels(monitor, sentinels);
    assertCleanDiagnostics(monitor);
  });
  test('selects graph nodes by pointer and keyboard, paginates details, preserves selection on layout changes and clears on navigation', async ({
    context,
    page,
    baseURL,
  }) => {
    const sentinels = loadRequiredSyntheticSentinels();
    if (baseURL === undefined) throw new Error('Playwright baseURL must be defined.');
    const repoPath = `/repos/${VALID_REPO_ID_LOWER}`;
    const initial = repositoryGraphViewResponseSchema.parse(JSON.parse(graphMockBody()));
    const first = initial.nodes[0];
    if (first === undefined) throw new Error('Missing graph fixture.');
    const a = {
      ...first,
      inDegreeDistinct: 1,
      rawIncomingEdgeCount: 1,
      distinctImporterCount: 1,
      dependentFileCount: 1,
    };
    const b = {
      ...a,
      id: '44444444-4444-4444-8444-4444444444dd',
      name: 'b.ts',
      qualifiedName: 'file:src/b.ts',
      filePath: 'src/b.ts',
    };
    const edge = (
      sourceNodeId: string,
      targetNodeId: string,
    ): RepositoryGraphViewResponse['edges'][number] => ({
      sourceNodeId,
      targetNodeId,
      edgeTypes: ['IMPORTS'],
      importEdgeCount: 1,
      callEdgeCount: 0,
      distinctCallPairs: 0,
      minCallSiteLine: null,
      isSelfEdge: false,
    });
    const fixture = repositoryGraphViewResponseSchema.parse({
      ...initial,
      repository: { ...initial.repository, fileCount: 2 },
      counts: { returnedNodes: 2, returnedEdges: 2 },
      nodes: [a, b],
      edges: [edge(a.id, b.id), edge(b.id, a.id)],
    });
    const filtered = repositoryGraphViewResponseSchema.parse({
      ...fixture,
      view: { ...fixture.view, includeImports: false },
      counts: { returnedNodes: 2, returnedEdges: 0 },
      edges: [],
    });
    const detailPath = (id: string) =>
      `/api/v1/repos/${VALID_REPO_ID_LOWER}/nodes/${id}?hubThreshold=47&childrenLimit=20`;
    const secondPage = `${detailPath(a.id)}&childrenCursor=page2`;
    const filteredPath = `${graphPath}?level=file&includeImports=false`;
    const child = (index: number) => ({
      ...first,
      id: `55555555-5555-4555-8555-${String(index).padStart(12, '0')}`,
      nodeType: 'function' as const,
      name: `child-${index}`,
      qualifiedName: `function:src/a.ts:child-${index}`,
      parentNodeId: a.id,
      dependentFileCount: null,
      isFileRollupHub: null,
    });
    const detail = (
      node: typeof a,
      items: RepositoryGraphViewResponse['nodes'],
      totalCount: number,
      nextCursor: string | null,
    ) => ({
      node: {
        id: node.id,
        repoId: VALID_REPO_ID_LOWER,
        nodeType: node.nodeType,
        name: node.name,
        qualifiedName: node.qualifiedName,
        filePath: node.filePath,
        parentNodeId: node.parentNodeId,
        isExported: node.isExported,
        startLine: node.startLine,
        endLine: node.endLine,
        contentHash: null,
        snippet: 'ARCHON_INSPECTOR_SNIPPET_NOT_RENDERED',
      },
      ancestors: [],
      degree: {
        inDegreeDistinct: 1,
        rawIncomingEdgeCount: 1,
        outDegreeDistinct: 1,
        rawOutgoingEdgeCount: 1,
        distinctImporterCount: 1,
        distinctCallerCount: 0,
        dependentFileCount: 1,
        hubThreshold: 47,
        isHub: false,
        isFileRollupHub: false,
      },
      children: {
        items,
        totalCount,
        page: { limit: 20, hasMore: nextCursor !== null, nextCursor },
      },
    });
    const responses = new Map<string, string>([
      [defaultGraphPath, JSON.stringify(fixture)],
      [
        detailPath(a.id),
        JSON.stringify(
          detail(
            a,
            Array.from({ length: 20 }, (_, i) => child(i + 1)),
            21,
            'page2',
          ),
        ),
      ],
      [secondPage, JSON.stringify(detail(a, [child(21)], 21, null))],
      [detailPath(b.id), JSON.stringify(detail(b, [], 0, null))],
      [filteredPath, JSON.stringify(filtered)],
    ]);
    const requests: string[] = [];
    const monitor = await attachContextMonitors(context, page, {
      allowedOrigin: new URL(baseURL).origin,
      allowedAppPaths: ['/', repoPath],
      mockGraph: {
        origin: parsePublicEnv(process.env.NEXT_PUBLIC_API_BASE_URL).apiBaseUrl,
        paths: [...responses.keys()],
        respond: (request) => {
          const url = new URL(request.url());
          const key = url.pathname + url.search;
          requests.push(key);
          const body = responses.get(key);
          if (body === undefined) throw new Error('Unexpected selection request.');
          return body;
        },
      },
    });
    await page.goto(repoPath, { waitUntil: 'load' });
    const canvas = page.getByRole('region', { name: 'Interactive dependency graph' });
    const inspector = page.getByRole('region', { name: 'Node inspector' });
    const selectA = canvas.getByRole('button', {
      name: 'Select file:src/a.ts on graph',
      exact: true,
    });
    const selectB = canvas.getByRole('button', {
      name: 'Select file:src/b.ts on graph',
      exact: true,
    });
    await expect(canvas.locator('.react-flow__node')).toHaveCount(2);
    await expect(canvas.locator('.react-flow__edge-path')).toHaveCount(2);
    await expect(inspector).toHaveCount(0);
    await selectA.click();
    await expect(selectA).toHaveAttribute('aria-pressed', 'true');
    await expect(
      canvas.getByText('Visible direct neighbors: 1 incoming · 1 outgoing · 0 self edges.', {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      canvas.locator('.react-flow__node [data-selection-role="reciprocal"]'),
    ).toHaveCount(1);
    await expect(canvas.locator('.react-flow__edge g[data-selection-role="incoming"]')).toHaveCount(
      1,
    );
    await expect(canvas.locator('.react-flow__edge g[data-selection-role="outgoing"]')).toHaveCount(
      1,
    );
    await expect(inspector.getByText('Showing children 1–20 of 21.')).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Select file:src/a.ts from preview' }),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText('ARCHON_INSPECTOR_SNIPPET_NOT_RENDERED')).toHaveCount(0);
    await inspector.getByRole('button', { name: 'Next children page' }).click();
    await expect(inspector.getByText('Showing children 21–21 of 21.')).toBeVisible();
    const paths = canvas.locator('.react-flow__edge-path');
    const before = await paths.evaluateAll((elements) =>
      elements.map((element) => element.getAttribute('d')),
    );
    await page.getByRole('button', { name: 'Top to bottom', exact: true }).click();
    await expect
      .poll(() =>
        paths.evaluateAll((elements) => elements.map((element) => element.getAttribute('d'))),
      )
      .not.toEqual(before);
    await expect(selectA).toHaveAttribute('aria-pressed', 'true');
    await expect(inspector.getByText('Showing children 21–21 of 21.')).toBeVisible();
    expect(requests).toEqual([defaultGraphPath, detailPath(a.id), secondPage]);
    await canvas.getByRole('button', { name: 'Clear graph selection' }).click();
    await expect(inspector).toHaveCount(0);
    await expect(selectA).toHaveAttribute('aria-pressed', 'false');
    await selectB.focus();
    await expect(selectB).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(selectB).toHaveAttribute('aria-pressed', 'true');
    await expect(inspector.getByRole('heading', { name: 'b.ts', exact: true })).toBeVisible();
    await expect(inspector.getByText('No direct children.')).toBeVisible();
    await page.getByRole('checkbox', { name: 'Include imports' }).uncheck();
    await expect(canvas.locator('.react-flow__node')).toHaveCount(2);
    await expect(canvas.locator('.react-flow__edge-path')).toHaveCount(0);
    await expect(selectA).toHaveAttribute('aria-pressed', 'false');
    await expect(selectB).toHaveAttribute('aria-pressed', 'false');
    await expect(inspector).toHaveCount(0);
    expect(requests).toEqual([
      defaultGraphPath,
      detailPath(a.id),
      secondPage,
      detailPath(b.id),
      filteredPath,
    ]);
    await assertCoreLandmarks(page);
    await reconcileAndVerifySentinels(monitor, sentinels);
    assertCleanDiagnostics(monitor);
  });

  test('browses all confirmed nodes by keyboard and search on a narrow screen and recovers explicitly from an invalid response', async ({
    context,
    page,
    baseURL,
  }) => {
    test.setTimeout(90000);
    const sentinels = loadRequiredSyntheticSentinels();
    if (baseURL === undefined) throw new Error('Playwright baseURL must be defined.');
    const repoPath = `/repos/${VALID_REPO_ID_LOWER}`;
    await page.setViewportSize({ width: 390, height: 844 });
    const initial = repositoryGraphViewResponseSchema.parse(JSON.parse(graphMockBody()));
    const first = initial.nodes[0];
    if (first === undefined) throw new Error('Missing graph fixture node.');
    const count = 150;
    const idFor = (index: number): string =>
      `55555555-5555-4555-8555-${index.toString(16).padStart(12, '0')}`;
    const nodes = Array.from({ length: count }, (_, index) => ({
      ...first,
      id: idFor(index),
      name: `file-${index}.ts`,
      qualifiedName: `file:src/file-${index}.ts`,
      filePath: `src/file-${index}.ts`,
      inDegreeDistinct: 2,
      rawIncomingEdgeCount: 2,
      distinctImporterCount: 2,
      dependentFileCount: 2,
    }));
    const edges: RepositoryGraphViewResponse['edges'] = nodes.flatMap((node, index) =>
      [1, 2].map((offset): RepositoryGraphViewResponse['edges'][number] => ({
        sourceNodeId: node.id,
        targetNodeId: idFor((index + offset) % count),
        edgeTypes: ['IMPORTS'],
        importEdgeCount: 1,
        callEdgeCount: 0,
        distinctCallPairs: 0,
        minCallSiteLine: null,
        isSelfEdge: false,
      })),
    );
    const fixture = repositoryGraphViewResponseSchema.parse({
      ...initial,
      repository: { ...initial.repository, fileCount: count },
      counts: { returnedNodes: count, returnedEdges: edges.length },
      nodes,
      edges,
    });
    const requests: string[] = [];
    const monitor = await attachContextMonitors(context, page, {
      allowedOrigin: new URL(baseURL).origin,
      allowedAppPaths: ['/', repoPath],
      mockGraph: {
        origin: parsePublicEnv(process.env.NEXT_PUBLIC_API_BASE_URL).apiBaseUrl,
        paths: [defaultGraphPath],
        respond: (request) => {
          const url = new URL(request.url());
          requests.push(url.pathname + url.search);
          return requests.length === 2
            ? JSON.stringify({ unexpected: 'ARCHON_INVALID_RESPONSE_MARKER' })
            : JSON.stringify(fixture);
        },
      },
    });
    await page.goto(repoPath, { waitUntil: 'load' });
    const canvas = page.locator('#repository-map [aria-label="Interactive dependency graph"]');
    const preview = page.getByRole('region', { name: 'Graph node preview' });
    const search = preview.getByRole('searchbox', { name: 'Search graph nodes' });
    const bypass = page.getByRole('button', { name: 'Browse nodes without using the canvas' });
    await expect(canvas.locator('.react-flow__node')).toHaveCount(count, { timeout: 20000 });
    await expect(canvas.locator('.react-flow__edge-path')).toHaveCount(edges.length, {
      timeout: 20000,
    });
    await bypass.focus();
    await expect(bypass).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(search).toBeFocused();
    await expect(preview.getByRole('listitem')).toHaveCount(100);
    const next = preview.getByRole('button', { name: 'Next nodes page' });
    await next.click();
    await expect(preview.getByRole('listitem')).toHaveCount(50);
    await expect(preview.getByText('Page 2 of 2', { exact: true })).toBeVisible();
    await expect(next).toBeDisabled();
    await expect(
      preview.getByRole('button', {
        name: 'Select file:src/file-149.ts from preview',
        exact: true,
      }),
    ).toBeVisible();
    await search.fill('FILE-149.TS');
    await expect(preview.getByRole('listitem')).toHaveCount(1);
    await expect(
      preview.getByRole('button', {
        name: 'Select file:src/file-149.ts from preview',
        exact: true,
      }),
    ).toBeVisible();
    await search.fill('no-match-archon');
    await expect(preview.getByText('No graph nodes match your search.')).toBeVisible();
    await expect(canvas.locator('.react-flow__node')).toHaveCount(count);
    await expect(canvas.locator('.react-flow__edge-path')).toHaveCount(edges.length);
    expect(requests).toEqual([defaultGraphPath]);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await page.getByRole('button', { name: 'Refresh graph', exact: true }).click();
    const alert = page
      .getByRole('alert')
      .filter({ hasText: 'The response could not be verified.' });
    await expect(alert).toBeVisible();
    await expect(canvas).toHaveCount(0);
    await expect(preview).toHaveCount(0);
    await expect(page.getByText('ARCHON_INVALID_RESPONSE_MARKER', { exact: false })).toHaveCount(0);
    expect(requests).toEqual([defaultGraphPath, defaultGraphPath]);
    await page.getByRole('button', { name: 'Refresh graph', exact: true }).click();
    await expect(canvas.locator('.react-flow__node')).toHaveCount(count, { timeout: 20000 });
    await bypass.click();
    await expect(search).toHaveValue('');
    await expect(preview.getByRole('listitem')).toHaveCount(100);
    await expect(alert).toHaveCount(0);
    expect(requests).toEqual([defaultGraphPath, defaultGraphPath, defaultGraphPath]);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await assertCoreLandmarks(page);
    await reconcileAndVerifySentinels(monitor, sentinels);
    assertCleanDiagnostics(monitor);
  });

  test('explores deterministic impact hubs and literal stored evidence through explicit browser controls', async ({
    context,
    page,
    baseURL,
  }) => {
    test.setTimeout(90000);
    const sentinels = loadRequiredSyntheticSentinels();
    if (baseURL === undefined) throw new Error('Playwright baseURL must be defined.');
    const repoPath = `/repos/${VALID_REPO_ID_LOWER}`;
    const graph = repositoryGraphViewResponseSchema.parse(JSON.parse(graphMockBody()));
    const node = graph.nodes[0];
    if (node === undefined) throw new Error('Missing graph fixture.');
    const root = `/api/v1/repos/${VALID_REPO_ID_LOWER}`;
    const detailPath = `${root}/nodes/${node.id}?hubThreshold=47&childrenLimit=20`;
    const impactPath = `${root}/nodes/${node.id}/blast-radius?maxDepth=2&hubThreshold=47`;
    const hubPath = `${root}/hubs?threshold=47&scope=all&limit=20`;
    const edgePath = `${root}/nodes/${node.id}/edges?direction=incoming&edgeType=all&limit=20`;
    const snippet = '<img src=x onerror=alert(1)>';
    const detail = {
      node: {
        id: node.id,
        repoId: VALID_REPO_ID_LOWER,
        nodeType: node.nodeType,
        name: node.name,
        qualifiedName: node.qualifiedName,
        filePath: node.filePath,
        parentNodeId: node.parentNodeId,
        isExported: node.isExported,
        startLine: node.startLine,
        endLine: node.endLine,
        contentHash: null,
        snippet,
      },
      ancestors: [],
      degree: {
        inDegreeDistinct: 0,
        rawIncomingEdgeCount: 0,
        outDegreeDistinct: 0,
        rawOutgoingEdgeCount: 0,
        distinctImporterCount: 0,
        distinctCallerCount: 0,
        dependentFileCount: 0,
        hubThreshold: 47,
        isHub: false,
        isFileRollupHub: false,
      },
      children: { items: [], totalCount: 0, page: { limit: 20, hasMore: false, nextCursor: null } },
    };
    const impact = {
      target: {
        id: node.id,
        repoId: VALID_REPO_ID_LOWER,
        nodeType: 'file',
        name: node.name,
        qualifiedName: node.qualifiedName,
        filePath: node.filePath,
        isExported: false,
        seedFileCount: 1,
        seedExportedCallableCount: 0,
        excludedSubtreeNodeCount: 1,
      },
      params: { maxDepth: 2, hubThreshold: 47 },
      semantics: {
        propagationModel: 'conservative_file_wide_structural',
        fileWidePropagationNote: 'Conservative structural impact.',
        containmentProjectionHops: 0,
        hubPredicate: 'inDegreeDistinct > hubThreshold',
        fileRollupHubPredicate: 'dependentFileCount > hubThreshold',
      },
      completeness: {
        complete: true,
        traversalStrategy: 'bounded_reverse_frontier_bfs',
        visitedFileStates: 1,
        visitedCallableStates: 0,
        virtualExportedTargetsExpanded: 0,
        cumulativeRawEdgesScanned: 0,
        totalEvidenceItems: 0,
      },
      summary: {
        totalImpactedNodes: 0,
        directNodeCount: 0,
        transitiveNodeCount: 0,
        totalImpactedFiles: 0,
        directFileCount: 0,
        transitiveFileCount: 0,
        totalImpactedFolders: 0,
        directFolderCount: 0,
        transitiveFolderCount: 0,
        impactedNodeHubCount: 0,
        impactedFileRollupHubCount: 0,
        byHop: {
          '1': { nodes: 0, files: 0, folders: 0 },
          '2': { nodes: 0, files: 0, folders: 0 },
          '3': { nodes: 0, files: 0, folders: 0 },
        },
      },
      impactedNodes: [],
      impactedFiles: [],
      impactedFolders: [],
    };
    const responses = new Map([
      [defaultGraphPath, JSON.stringify(graph)],
      [detailPath, JSON.stringify(detail)],
      [impactPath, JSON.stringify(impact)],
      [
        hubPath,
        JSON.stringify({
          threshold: 47,
          scope: 'all',
          degreeMetric: 'distinct_dependent_nodes',
          totalHubs: 0,
          items: [],
          page: { limit: 20, hasMore: false, nextCursor: null },
        }),
      ],
      [
        edgePath,
        JSON.stringify({
          nodeId: node.id,
          direction: 'incoming',
          edgeType: 'all',
          peerNodeId: null,
          items: [],
          page: { limit: 20, hasMore: false, nextCursor: null },
        }),
      ],
    ]);
    const requests: string[] = [];
    const monitor = await attachContextMonitors(context, page, {
      allowedOrigin: new URL(baseURL).origin,
      allowedAppPaths: ['/', repoPath],
      mockGraph: {
        origin: parsePublicEnv(process.env.NEXT_PUBLIC_API_BASE_URL).apiBaseUrl,
        paths: [...responses.keys()],
        respond: (request) => {
          const url = new URL(request.url());
          const key = url.pathname + url.search;
          requests.push(key);
          const body = responses.get(key);
          if (body === undefined) throw new Error('Unexpected fixture request.');
          return body;
        },
      },
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(repoPath, { waitUntil: 'load' });
    const changeImpact = page.getByRole('region', { name: 'Change impact exploration' });
    await page.getByRole('button', { name: 'Open Impact activity' }).click();
    await expect(changeImpact.getByRole('button', { name: 'Analyze blast radius' })).toBeDisabled();
    expect(requests).toEqual([defaultGraphPath]);
    await page.getByRole('button', { name: 'Focus structural explorer' }).click();
    await page.getByRole('button', { name: 'Select file:src/a.ts from preview' }).click();
    const inspector = page.getByRole('region', { name: 'Node inspector' });
    await expect(inspector.getByRole('heading', { name: 'a.ts', exact: true })).toBeVisible();
    const workbenchHeading = page.locator('.archon-workbench-header h2');
    await expect(workbenchHeading).toBeFocused();
    await page.getByRole('button', { name: 'Focus architecture map' }).click();
    const graphSelection = page.getByRole('button', { name: 'Select file:src/a.ts on graph' });
    await graphSelection.focus();
    await graphSelection.press('Enter');
    await expect(workbenchHeading).toBeFocused();
    await expect(inspector.getByRole('heading', { name: 'a.ts', exact: true })).toBeVisible();
    expect(requests).toEqual([defaultGraphPath, detailPath]);
    await page.screenshot({
      path: test.info().outputPath('phase-c-inspect-mobile-dark.png'),
      fullPage: true,
    });
    await expect(inspector.getByText(snippet, { exact: true })).toHaveCount(0);
    await inspector.getByRole('button', { name: 'Show stored excerpt' }).click();
    await expect(inspector.getByText(snippet, { exact: true })).toBeVisible();
    await expect(inspector.locator('img')).toHaveCount(0);
    await inspector.getByRole('button', { name: 'Inspect stored edges' }).click();
    await expect(inspector.getByText('No matching stored edges.')).toBeVisible();
    await page.getByRole('button', { name: 'Open Impact activity' }).click();
    await changeImpact.getByRole('button', { name: 'Analyze blast radius' }).click();
    await expect(changeImpact.getByText('Hop 1: 0 nodes')).toBeVisible();
    await expect(
      changeImpact.getByText(/potential impact, not proven runtime behavior/),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Open Hubs activity' }).click();
    expect(requests).toEqual([defaultGraphPath, detailPath, edgePath, impactPath]);
    await changeImpact.getByRole('button', { name: 'Explore repository hubs' }).click();
    await expect(changeImpact.getByText('No hubs for this scope and threshold.')).toBeVisible();
    await expect(changeImpact.getByText('Hop 1: 0 nodes')).toHaveCount(0);
    expect(requests).toEqual([defaultGraphPath, detailPath, edgePath, impactPath, hubPath]);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await page.getByRole('button', { name: 'Refresh graph' }).click();
    await page.getByRole('button', { name: 'Open Impact activity' }).click();
    await expect(changeImpact.getByRole('button', { name: 'Analyze blast radius' })).toBeDisabled();
    await expect(inspector).toHaveCount(0);
    expect(requests).toEqual([
      defaultGraphPath,
      detailPath,
      edgePath,
      impactPath,
      hubPath,
      defaultGraphPath,
    ]);
    await assertCoreLandmarks(page);
    await reconcileAndVerifySentinels(monitor, sentinels);
    assertCleanDiagnostics(monitor);
  });

  test('visualizes confirmed impact and hubs without changing graph topology or issuing implicit reads', async ({
    context,
    page,
    baseURL,
  }) => {
    test.setTimeout(90000);
    const sentinels = loadRequiredSyntheticSentinels();
    if (baseURL === undefined) throw new Error('Playwright baseURL must be defined.');
    const repoPath = `/repos/${VALID_REPO_ID_LOWER}`;
    const graph = repositoryGraphViewResponseSchema.parse(JSON.parse(graphMockBody()));
    const node = graph.nodes[0];
    if (node === undefined) throw new Error('Missing graph fixture.');
    const peer = {
      ...node,
      id: '44444444-4444-4444-8444-4444444444dd',
      name: 'b.ts',
      qualifiedName: 'file:src/b.ts',
      filePath: 'src/b.ts',
      inDegreeDistinct: 96,
      rawIncomingEdgeCount: 96,
      distinctImporterCount: 96,
      dependentFileCount: 96,
      isHub: true,
      isFileRollupHub: true,
    };
    const outside = {
      ...peer,
      id: '55555555-5555-4555-8555-5555555555ee',
      name: 'c.ts',
      qualifiedName: 'file:src/c.ts',
      filePath: 'src/c.ts',
      inDegreeDistinct: 48,
      rawIncomingEdgeCount: 48,
      distinctImporterCount: 48,
      dependentFileCount: 48,
    };
    graph.repository.fileCount = 3;
    graph.nodes.push(peer);
    graph.edges.push({
      sourceNodeId: peer.id,
      targetNodeId: node.id,
      edgeTypes: ['IMPORTS'],
      importEdgeCount: 1,
      callEdgeCount: 0,
      distinctCallPairs: 0,
      minCallSiteLine: null,
      isSelfEdge: false,
    });
    graph.counts = { returnedNodes: 2, returnedEdges: 1 };
    const root = `/api/v1/repos/${VALID_REPO_ID_LOWER}`;
    const detailPath = `${root}/nodes/${node.id}?hubThreshold=47&childrenLimit=20`;
    const impactPath = `${root}/nodes/${node.id}/blast-radius?maxDepth=2&hubThreshold=47`;
    const hubPath = `${root}/hubs?threshold=47&scope=all&limit=20`;
    const edgePath = `${root}/nodes/${node.id}/edges?direction=incoming&edgeType=all&limit=20`;
    const snippet = '<img src=x onerror=alert(1)>';
    const detail = {
      node: {
        id: node.id,
        repoId: VALID_REPO_ID_LOWER,
        nodeType: node.nodeType,
        name: node.name,
        qualifiedName: node.qualifiedName,
        filePath: node.filePath,
        parentNodeId: node.parentNodeId,
        isExported: node.isExported,
        startLine: node.startLine,
        endLine: node.endLine,
        contentHash: null,
        snippet,
      },
      ancestors: [],
      degree: {
        inDegreeDistinct: 0,
        rawIncomingEdgeCount: 0,
        outDegreeDistinct: 0,
        rawOutgoingEdgeCount: 0,
        distinctImporterCount: 0,
        distinctCallerCount: 0,
        dependentFileCount: 0,
        hubThreshold: 47,
        isHub: false,
        isFileRollupHub: false,
      },
      children: { items: [], totalCount: 0, page: { limit: 20, hasMore: false, nextCursor: null } },
    };
    const impact = {
      target: {
        id: node.id,
        repoId: VALID_REPO_ID_LOWER,
        nodeType: 'file',
        name: node.name,
        qualifiedName: node.qualifiedName,
        filePath: node.filePath,
        isExported: false,
        seedFileCount: 1,
        seedExportedCallableCount: 0,
        excludedSubtreeNodeCount: 1,
      },
      params: { maxDepth: 2, hubThreshold: 47 },
      semantics: {
        propagationModel: 'conservative_file_wide_structural',
        fileWidePropagationNote: 'Conservative structural impact.',
        containmentProjectionHops: 0,
        hubPredicate: 'inDegreeDistinct > hubThreshold',
        fileRollupHubPredicate: 'dependentFileCount > hubThreshold',
      },
      completeness: {
        complete: true,
        traversalStrategy: 'bounded_reverse_frontier_bfs',
        visitedFileStates: 3,
        visitedCallableStates: 0,
        virtualExportedTargetsExpanded: 0,
        cumulativeRawEdgesScanned: 2,
        totalEvidenceItems: 0,
      },
      summary: {
        totalImpactedNodes: 2,
        directNodeCount: 1,
        transitiveNodeCount: 1,
        totalImpactedFiles: 2,
        directFileCount: 1,
        transitiveFileCount: 1,
        totalImpactedFolders: 0,
        directFolderCount: 0,
        transitiveFolderCount: 0,
        impactedNodeHubCount: 2,
        impactedFileRollupHubCount: 2,
        byHop: {
          '1': { nodes: 1, files: 1, folders: 0 },
          '2': { nodes: 1, files: 1, folders: 0 },
          '3': { nodes: 0, files: 0, folders: 0 },
        },
      },
      impactedNodes: [
        {
          ...peer,
          hop: 1,
          reasons: ['imports_file'],
          viaNodeIds: [node.id],
          callSiteCount: 0,
          callSites: [],
        },
        {
          ...outside,
          hop: 2,
          reasons: ['imports_file'],
          viaNodeIds: [peer.id],
          callSiteCount: 0,
          callSites: [],
        },
      ],
      impactedFiles: [peer, outside].map((item, index) => ({
        fileNodeId: item.id,
        name: item.name,
        qualifiedName: item.qualifiedName,
        filePath: item.filePath,
        parentNodeId: item.parentNodeId,
        minHop: index + 1,
        reasons: ['imports_file'],
        viaNodeIds: [index === 0 ? node.id : peer.id],
        impactedCallableCount: 0,
        inDegreeDistinct: item.inDegreeDistinct,
        rawIncomingEdgeCount: item.rawIncomingEdgeCount,
        dependentFileCount: item.dependentFileCount,
        isHub: item.isHub,
        isFileRollupHub: item.isFileRollupHub,
      })),
      impactedFolders: [],
    };
    const responses = new Map([
      [defaultGraphPath, JSON.stringify(graph)],
      [detailPath, JSON.stringify(detail)],
      [impactPath, JSON.stringify(impact)],
      [
        hubPath,
        JSON.stringify({
          threshold: 47,
          scope: 'all',
          degreeMetric: 'distinct_dependent_nodes',
          totalHubs: 2,
          items: [
            { ...peer, hubDegree: 96 },
            { ...outside, hubDegree: 48 },
          ],
          page: { limit: 20, hasMore: false, nextCursor: null },
        }),
      ],
      [
        edgePath,
        JSON.stringify({
          nodeId: node.id,
          direction: 'incoming',
          edgeType: 'all',
          peerNodeId: null,
          items: [],
          page: { limit: 20, hasMore: false, nextCursor: null },
        }),
      ],
    ]);
    const requests: string[] = [];
    const monitor = await attachContextMonitors(context, page, {
      allowedOrigin: new URL(baseURL).origin,
      allowedAppPaths: ['/', repoPath],
      mockGraph: {
        origin: parsePublicEnv(process.env.NEXT_PUBLIC_API_BASE_URL).apiBaseUrl,
        paths: [...responses.keys()],
        respond: (request) => {
          const url = new URL(request.url());
          const key = url.pathname + url.search;
          requests.push(key);
          const body = responses.get(key);
          if (body === undefined) throw new Error('Unexpected fixture request.');
          return body;
        },
      },
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(repoPath, { waitUntil: 'load' });
    const changeImpact = page.getByRole('region', { name: 'Change impact exploration' });
    const legend = page.getByRole('region', { name: 'Confirmed analysis highlighting' });
    const canvas = page.getByRole('region', { name: 'Interactive dependency graph' });
    const marked = canvas.locator('[data-analysis-mark]');
    const nodes = canvas.locator('.archon-graph-node');
    const edges = canvas.locator('.react-flow__edge');
    await expect(nodes).toHaveCount(2);
    await expect(edges).toHaveCount(1);
    await expect(marked).toHaveCount(0);
    await page.getByRole('button', { name: 'Select file:src/a.ts from preview' }).click();
    await expect(
      page
        .getByRole('region', { name: 'Node inspector' })
        .getByRole('heading', { name: 'a.ts', exact: true }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Open Impact activity' }).click();
    expect(requests).toEqual([defaultGraphPath, detailPath]);
    await changeImpact.getByRole('button', { name: 'Analyze blast radius' }).click();
    await expect(changeImpact.getByText('Hop 1: 1 nodes')).toBeVisible();
    await expect(changeImpact.getByText('Hop 2: 1 nodes')).toBeVisible();
    await expect(legend).toContainText('Blast radius · nodes: 1 of 2 results in graph');
    await expect(marked).toHaveCount(1);
    await expect(marked).toHaveAttribute('data-analysis-mark', 'hop-1');
    await expect(marked).toContainText('b.ts');
    await expect(nodes).toHaveCount(2);
    await expect(edges).toHaveCount(1);
    await page.screenshot({
      path: test.info().outputPath('phase-d-impact-compact-dark.png'),
      fullPage: true,
    });
    await page.getByRole('button', { name: 'Expand workbench' }).click();
    await expect(changeImpact.getByText('Hop 2: 1 nodes')).toBeVisible();
    await changeImpact
      .getByRole('region', { name: 'Impact by minimum hop' })
      .scrollIntoViewIfNeeded();
    await page.screenshot({
      path: test.info().outputPath('phase-d-impact-expanded-dark.png'),
      fullPage: true,
    });
    await changeImpact.getByRole('button', { name: 'files', exact: true }).click();
    await expect(legend).toContainText('Blast radius · files: 1 of 2 results in graph');
    await changeImpact.getByRole('button', { name: 'folders', exact: true }).click();
    await expect(marked).toHaveCount(0);
    await expect(changeImpact.getByText('No impact in the selected category.')).toBeVisible();
    await changeImpact.getByRole('button', { name: 'nodes', exact: true }).click();
    await expect(marked).toHaveCount(1);
    await page.getByRole('button', { name: 'Compact workbench' }).click();
    await page.getByRole('button', { name: 'Hide workbench' }).click();
    await expect(marked).toHaveCount(1);
    await page.getByRole('button', { name: 'Open Impact activity' }).click();
    await expect(changeImpact.getByText('Hop 1: 1 nodes')).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: 'Focus architecture map' }).click();
    await expect(marked).toHaveCount(1);
    await page.getByRole('button', { name: 'Open Impact activity' }).click();
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);
    await changeImpact
      .getByRole('region', { name: 'Impact by minimum hop' })
      .scrollIntoViewIfNeeded();
    await page.screenshot({
      path: test.info().outputPath('phase-d-impact-mobile-dark.png'),
      fullPage: true,
    });
    await page.getByRole('button', { name: 'Open Hubs activity' }).click();
    expect(requests).toEqual([defaultGraphPath, detailPath, impactPath]);
    await page.getByRole('button', { name: 'Focus architecture map' }).click();
    await expect(marked).toHaveAttribute('data-analysis-mark', 'hop-1');
    await page.getByRole('button', { name: 'Open Hubs activity' }).click();
    await changeImpact.getByRole('button', { name: 'Explore repository hubs' }).click();
    await expect(changeImpact.getByText('2 hubs · Distinct dependent nodes > 47')).toBeVisible();
    await page.getByRole('button', { name: 'Focus architecture map' }).click();
    await expect(legend).toContainText('Hubs · page 1: 1 of 2 results in graph');
    await expect(marked).toHaveAttribute('data-analysis-mark', 'hub-result');
    await page.getByRole('button', { name: 'Open Hubs activity' }).click();
    await page.getByRole('button', { name: 'Dark appearance' }).click();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.screenshot({
      path: test.info().outputPath('phase-d-hubs-compact-light.png'),
      fullPage: true,
    });
    await page.getByRole('button', { name: 'Expand workbench' }).click();
    await expect(changeImpact.getByRole('list', { name: 'Ranked hub results' })).toBeVisible();
    await changeImpact.getByRole('list', { name: 'Ranked hub results' }).scrollIntoViewIfNeeded();
    await page.screenshot({
      path: test.info().outputPath('phase-d-hubs-expanded-light.png'),
      fullPage: true,
    });
    await changeImpact.getByRole('button', { name: 'Close hubs' }).click();
    await expect(marked).toHaveCount(0);
    await expect(legend).toHaveCount(0);
    await expect(nodes).toHaveCount(2);
    await expect(edges).toHaveCount(1);
    expect(requests).toEqual([defaultGraphPath, detailPath, impactPath, hubPath]);
    await assertCoreLandmarks(page);
    await reconcileAndVerifySentinels(monitor, sentinels);
    assertCleanDiagnostics(monitor);
  });

  test('generates advisory risk reports only on explicit action with validated citations and resets on graph refresh', async ({
    context,
    page,
    baseURL,
  }) => {
    test.setTimeout(90000);
    const sentinels = loadRequiredSyntheticSentinels();
    if (baseURL === undefined) throw new Error('Playwright baseURL must be defined.');
    const repoPath = `/repos/${VALID_REPO_ID_LOWER}`;
    const apiOrigin = parsePublicEnv(process.env.NEXT_PUBLIC_API_BASE_URL).apiBaseUrl;
    const graph = repositoryGraphViewResponseSchema.parse(JSON.parse(graphMockBody()));
    graph.repository.commitSha = COMMIT_SHA;
    const node = graph.nodes[0];
    if (node === undefined) throw new Error('Missing graph fixture.');
    const root = `/api/v1/repos/${VALID_REPO_ID_LOWER}`;
    const detailPath = `${root}/nodes/${node.id}?hubThreshold=47&childrenLimit=20`;
    const riskPath = `${root}/nodes/${node.id}/risk-report`;
    const snippet = 'const source = 1;';
    const detail = {
      node: {
        id: node.id,
        repoId: VALID_REPO_ID_LOWER,
        nodeType: node.nodeType,
        name: node.name,
        qualifiedName: node.qualifiedName,
        filePath: node.filePath,
        parentNodeId: node.parentNodeId,
        isExported: node.isExported,
        startLine: node.startLine,
        endLine: node.endLine,
        contentHash: null,
        snippet,
      },
      ancestors: [],
      degree: {
        inDegreeDistinct: 0,
        rawIncomingEdgeCount: 0,
        outDegreeDistinct: 0,
        rawOutgoingEdgeCount: 0,
        distinctImporterCount: 0,
        distinctCallerCount: 0,
        dependentFileCount: 0,
        hubThreshold: 47,
        isHub: false,
        isFileRollupHub: false,
      },
      children: { items: [], totalCount: 0, page: { limit: 20, hasMore: false, nextCursor: null } },
    };
    const fixture = makeValidGeneratedResponse();
    const literal = '<img src=x onerror=alert(1)>';
    const report = riskReportResponseSchema.parse({
      ...fixture,
      deterministic: {
        ...fixture.deterministic,
        repository: graph.repository,
        target: {
          ...fixture.deterministic.target,
          id: node.id,
          repoId: VALID_REPO_ID_LOWER,
          nodeType: node.nodeType,
          name: node.name,
          qualifiedName: node.qualifiedName,
          filePath: node.filePath,
          isExported: node.isExported,
          seedFileCount: 1,
        },
        blastRadius: {
          ...fixture.deterministic.blastRadius,
          params: { maxDepth: 2, hubThreshold: 47 },
          semantics: {
            ...fixture.deterministic.blastRadius.semantics,
            propagationModel: 'conservative_file_wide_structural',
            fileWidePropagationNote: 'Conservative structural impact.',
          },
        },
        evidenceCatalog: fixture.deterministic.evidenceCatalog.map((item) =>
          item.kind === 'node_snippet'
            ? {
                ...item,
                nodeId: node.id,
                nodeType: node.nodeType,
                qualifiedName: node.qualifiedName,
                filePath: node.filePath,
                startLine: 1,
                endLine: 2,
              }
            : { ...item, sourceNodeId: '55555555-5555-4555-8555-5555555555ee' },
        ),
      },
      analysis: { ...fixture.analysis, summary: { ...fixture.analysis.summary, text: literal } },
      citations: fixture.citations.map((item) =>
        item.kind === 'node_snippet'
          ? { ...item, nodeId: node.id, filePath: node.filePath, startLine: 1, endLine: 2 }
          : item,
      ),
    });
    const releaseRisk = Promise.withResolvers<undefined>();
    const reads: string[] = [];
    const writes: string[] = [];
    const monitor = await attachContextMonitors(context, page, {
      allowedOrigin: new URL(baseURL).origin,
      allowedAppPaths: ['/', repoPath],
      mockGraph: {
        origin: apiOrigin,
        paths: [defaultGraphPath, detailPath],
        respond: (request) => {
          const url = new URL(request.url());
          const key = url.pathname + url.search;
          reads.push(key);
          if (key === defaultGraphPath) return JSON.stringify(graph);
          if (key === detailPath) return JSON.stringify(detail);
          throw new Error('Unexpected read.');
        },
      },
      mockRisk: {
        origin: apiOrigin,
        path: riskPath,
        respond: async (request) => {
          const body = request.postData();
          expect(body).toBe('{"maxDepth":2,"hubThreshold":47}');
          writes.push(body ?? '');
          await releaseRisk.promise;
          return JSON.stringify(report);
        },
      },
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(repoPath, { waitUntil: 'load' });
    const panel = page.getByRole('region', { name: 'AI risk report' });
    await expect(panel).toHaveCount(0);
    await page.getByRole('button', { name: 'Select file:src/a.ts from preview' }).click();
    await expect(
      page
        .getByRole('region', { name: 'Node inspector' })
        .getByRole('heading', { name: 'a.ts', exact: true }),
    ).toBeVisible();
    await page.screenshot({
      path: test.info().outputPath('phase-c-inspect-desktop-dark.png'),
      fullPage: true,
    });
    await page.getByRole('button', { name: 'Open AI Risk activity' }).click();
    await expect(panel.getByRole('button', { name: 'Generate risk report' })).toBeEnabled();
    expect(writes).toEqual([]);
    await panel.getByRole('button', { name: 'Generate risk report' }).click();
    try {
      await expect.poll(() => writes.length).toBe(1);
      await page.getByRole('button', { name: 'Open Search and Index activity' }).click();
      await expect(panel).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Open repository search' })).toBeEnabled();
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole('button', { name: 'Dark appearance' }).click();
      await page.getByRole('button', { name: 'Hide workbench' }).click();
      await expect(
        page.getByRole('button', { name: 'Open Search and Index activity' }),
      ).toBeFocused();
      await page.getByRole('button', { name: 'Open AI Risk activity' }).click();
      await expect(panel.getByRole('button', { name: 'Cancel risk report' })).toBeEnabled();
      await expect(panel.getByRole('button', { name: 'Generate risk report' })).toBeDisabled();
      expect(writes).toHaveLength(1);
      expect(reads).toEqual([defaultGraphPath, detailPath]);
    } finally {
      releaseRisk.resolve(undefined);
    }
    await expect(panel.getByRole('region', { name: 'Deterministic report facts' })).toBeVisible();
    await expect(panel.getByRole('region', { name: 'Advisory AI analysis' })).toHaveCount(0);
    await expect(panel.getByRole('region', { name: 'Evidence coverage' })).toHaveCount(0);
    await panel.getByRole('link', { name: 'Overview', exact: true }).click();
    expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeLessThanOrEqual(
      2000,
    );
    await page.screenshot({
      path: test.info().outputPath('phase-gc-risk-overview-mobile-light.png'),
      fullPage: true,
    });
    await panel.getByRole('link', { name: 'Advisory', exact: true }).click();
    await expect(panel.getByRole('region', { name: 'Advisory AI analysis' })).toBeVisible();
    await page.screenshot({
      path: test.info().outputPath('phase-c-risk-mobile-light.png'),
      fullPage: true,
    });
    await expect(panel.locator('#risk-report-overview')).toHaveCount(1);
    await expect(panel.getByText(literal, { exact: true })).toBeVisible();
    await expect(panel.locator('img')).toHaveCount(0);
    await expect(panel.getByRole('link', { name: 'Evidence E0' }).first()).toHaveAttribute(
      'href',
      '#risk-evidence-E0',
    );
    const citationLink = panel.getByRole('link', { name: 'Evidence E0' }).first();
    await citationLink.focus();
    await expect(citationLink).toBeFocused();
    await citationLink.press('Enter');
    await expect(panel.locator('#risk-evidence-E0')).toBeFocused();
    await expect(page).toHaveURL(/#risk-evidence-E0$/);
    await expect(panel.locator('#risk-evidence-E0')).toBeVisible();
    await expect(panel.locator('#risk-evidence-E0')).toHaveAttribute('data-selected', 'true');
    await expect(panel.getByRole('region', { name: 'Advisory AI analysis' })).toHaveCount(0);
    await expect(panel.getByRole('link', { name: 'View E0 on GitHub (new tab)' })).toHaveAttribute(
      'href',
      `https://github.com/sample/architecture/blob/${COMMIT_SHA}/src/a.ts#L1-L2`,
    );
    await page.screenshot({
      path: test.info().outputPath('phase-gc-risk-evidence-mobile-light.png'),
      fullPage: true,
    });
    await panel
      .locator('#risk-evidence-E0')
      .getByRole('link', { name: 'Summary', exact: true })
      .click();
    await expect(panel.locator('#risk-claim-summary')).toBeFocused();
    await expect(page).toHaveURL(/#risk-claim-summary$/);
    await page.goBack();
    await expect(page).toHaveURL(/#risk-evidence-E0$/);
    await expect(panel.locator('#risk-evidence-E0')).toBeFocused();
    await page.goForward();
    await expect(page).toHaveURL(/#risk-claim-summary$/);
    await expect(panel.locator('#risk-claim-summary')).toBeFocused();
    await panel.getByRole('link', { name: 'Overview', exact: true }).click();
    await expect(panel.getByRole('progressbar', { name: 'Hop 1 nodes' })).toHaveAttribute(
      'value',
      '1',
    );
    await page.screenshot({
      path: test.info().outputPath('phase-e-risk-mobile-light.png'),
      fullPage: true,
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await panel.getByRole('link', { name: 'Overview', exact: true }).click();
    await page.screenshot({
      path: test.info().outputPath('phase-e-risk-compact-light.png'),
      fullPage: true,
    });
    await page.getByRole('button', { name: 'Expand workbench' }).click();
    await panel.getByRole('link', { name: 'Advisory', exact: true }).click();
    await expect(panel.getByRole('region', { name: 'Advisory AI analysis' })).toBeVisible();
    await expect(panel.getByRole('region', { name: 'Evidence coverage' })).toBeVisible();
    const advisoryBox = await panel
      .getByRole('region', { name: 'Advisory AI analysis' })
      .boundingBox();
    const evidenceBox = await panel
      .getByRole('region', { name: 'Evidence coverage' })
      .boundingBox();
    if (advisoryBox === null || evidenceBox === null)
      throw new Error('Missing report layout geometry.');
    expect(evidenceBox.x).toBeGreaterThanOrEqual(advisoryBox.x + advisoryBox.width - 1);
    expect(Math.abs(evidenceBox.y - advisoryBox.y)).toBeLessThanOrEqual(2);
    await page.screenshot({
      path: test.info().outputPath('phase-e-risk-expanded-light.png'),
      fullPage: true,
    });
    await page.getByRole('button', { name: 'Dark appearance' }).click();
    await expect(page.getByRole('button', { name: 'Dark appearance' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await panel.getByRole('link', { name: 'Advisory', exact: true }).click();
    await page.screenshot({
      path: test.info().outputPath('phase-e-risk-expanded-dark.png'),
      fullPage: true,
    });
    await page.getByRole('button', { name: 'Compact workbench' }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: 'Hide workbench' }).click();
    await page.getByRole('button', { name: 'Open AI Risk activity' }).click();
    await expect(panel.locator('#risk-evidence-E0')).toHaveAttribute('data-selected', 'true');
    await expect(panel.getByRole('region', { name: 'Advisory AI analysis' })).toBeVisible();

    expect(writes).toEqual(['{"maxDepth":2,"hubThreshold":47}']);
    expect(reads).toEqual([defaultGraphPath, detailPath]);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await page.getByRole('button', { name: 'Refresh graph' }).click();
    await expect(panel).toHaveCount(0);
    await page.getByRole('button', { name: 'Open Impact activity' }).click();
    await expect(page.getByRole('button', { name: 'Analyze blast radius' })).toBeDisabled();
    expect(reads).toEqual([defaultGraphPath, detailPath, defaultGraphPath]);
    expect(writes).toHaveLength(1);
    await assertCoreLandmarks(page);
    await reconcileAndVerifySentinels(monitor, sentinels);
    assertCleanDiagnostics(monitor);
  });
});

test.describe('Archon Phase 10 repository search', () => {
  test('searches and indexes only on explicit action with labelled fallback and clears results on graph refresh', async ({
    context,
    page,
    baseURL,
  }) => {
    if (baseURL === undefined) throw new Error('Missing base URL.');
    const sentinels = loadRequiredSyntheticSentinels();
    const apiOrigin = parsePublicEnv(process.env.NEXT_PUBLIC_API_BASE_URL).apiBaseUrl;
    const repoPath = `/repos/${VALID_REPO_ID_LOWER}`;
    const initial = repositoryGraphViewResponseSchema.parse(JSON.parse(graphMockBody()));
    const graph = { ...initial, repository: { ...initial.repository, commitSha: COMMIT_SHA } };
    const snapshot = { commitSha: COMMIT_SHA, graphPersistedAt: graph.repository.graphPersistedAt };
    const prefix = `/api/v1/repos/${VALID_REPO_ID_LOWER}`;
    const status = {
      ...snapshot,
      repoId: VALID_REPO_ID_LOWER,
      enabled: true,
      status: 'degraded',
      totalNodes: 2,
      indexedNodes: 1,
    };
    test.setTimeout(120000);
    const releaseIndex = Promise.withResolvers<undefined>();
    const requests: string[] = [];
    const monitor = await attachContextMonitors(context, page, {
      allowedOrigin: new URL(baseURL).origin,
      allowedAppPaths: ['/', repoPath],
      mockGraph: {
        origin: apiOrigin,
        paths: [defaultGraphPath],
        respond: () => JSON.stringify(graph),
      },
      mockSearch: {
        origin: apiOrigin,
        paths: [`${prefix}/embedding-status`, `${prefix}/embeddings`, `${prefix}/search`],
        respond: async (request) => {
          const pathname = new URL(request.url()).pathname;
          requests.push(pathname);
          if (pathname.endsWith('/embedding-status')) return JSON.stringify(status);
          if (pathname.endsWith('/embeddings')) {
            expect(request.postData()).toBe(JSON.stringify(snapshot));
            await releaseIndex.promise;
            return JSON.stringify({ ...status, status: 'ready', indexedNodes: 2 });
          }
          if (
            request.postData() ===
            JSON.stringify({ ...snapshot, query: 'dense', mode: 'keyword', limit: 20 })
          ) {
            return JSON.stringify({
              ...snapshot,
              repoId: VALID_REPO_ID_LOWER,
              requestedMode: 'keyword',
              mode: 'keyword',
              fallbackReason: null,
              index: { ...status, status: 'ready', totalNodes: 20, indexedNodes: 20 },
              results: Array.from({ length: 20 }, (_, i) => {
                const name = `function_${String(i + 1)}_${'longIdentifier'.repeat(5)}`;
                const filePath = `src/${'nested-directory/'.repeat(8)}file-${String(i + 1)}.ts`;
                return {
                  id: `55555555-5555-4555-8555-${String(i + 1).padStart(12, '0')}`,
                  nodeType: 'function',
                  name,
                  qualifiedName: `function:${filePath}:${name}`,
                  filePath,
                  startLine: 1,
                  endLine: 2,
                  keywordRank: i + 1,
                  semanticRank: null,
                };
              }),
            });
          }
          expect(request.postData()).toBe(
            JSON.stringify({ ...snapshot, query: 'cache', mode: 'hybrid', limit: 20 }),
          );
          return JSON.stringify({
            ...snapshot,
            repoId: VALID_REPO_ID_LOWER,
            requestedMode: 'hybrid',
            mode: 'keyword',
            fallbackReason: 'provider_unavailable',
            index: { ...status, status: 'ready', indexedNodes: 2 },
            results: [
              {
                id: '33333333-3333-4333-8333-3333333333cc',
                nodeType: 'file',
                name: 'a.ts',
                qualifiedName: 'file:src/a.ts',
                filePath: 'src/a.ts',
                startLine: 1,
                endLine: 2,
                keywordRank: 1,
                semanticRank: null,
              },
            ],
          });
        },
      },
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(repoPath, { waitUntil: 'load' });
    await page.getByRole('button', { name: 'Open Search and Index activity' }).click();
    const panel = page.getByRole('region', { name: 'Repository code search' });
    await panel.getByRole('button', { name: 'Open repository search' }).click();
    expect(requests).toEqual([]);
    await expect(panel.getByText('Index status not checked.')).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Show index controls' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    await expect(panel.getByRole('button', { name: 'Check index status' })).toHaveCount(0);
    await panel.getByRole('button', { name: 'Show index controls' }).click();
    await panel.getByRole('button', { name: 'Check index status' }).click();
    await expect(panel.getByText('1 of 2 nodes indexed.')).toBeVisible();
    await expect(panel.getByText('50.0%')).toBeVisible();
    await panel
      .getByRole('region', { name: 'Embedding index management' })
      .scrollIntoViewIfNeeded();
    await page.screenshot({
      path: test.info().outputPath('phase-f-index-mobile.png'),
      fullPage: true,
    });
    await panel.getByRole('button', { name: 'Hide index controls' }).click();
    await expect(panel.getByText('1 of 2 nodes indexed.')).toBeVisible();
    await panel.getByRole('button', { name: 'Show index controls' }).click();
    expect(requests).toHaveLength(1);
    await panel.getByRole('button', { name: 'Index or continue' }).click();
    try {
      await expect.poll(() => requests.length).toBe(2);
      await expect(panel.getByRole('button', { name: 'Close repository search' })).toBeDisabled();
      await page.getByRole('button', { name: 'Open Hubs activity' }).click();
      await page.getByRole('button', { name: 'Hide workbench' }).click();
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.getByRole('button', { name: 'Dark appearance' }).click();
      await page.getByRole('button', { name: 'Open Search and Index activity' }).click();
      await expect(panel.getByRole('button', { name: 'Close repository search' })).toBeDisabled();
      await expect(panel.getByRole('button', { name: 'Cancel search operation' })).toBeEnabled();
      expect(requests).toHaveLength(2);
    } finally {
      releaseIndex.resolve(undefined);
    }
    await expect(panel.getByText('2 of 2 nodes indexed.')).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await panel.getByRole('searchbox', { name: 'Repository search query' }).fill('cache');
    await panel.getByRole('radio', { name: 'hybrid' }).check();
    await panel.getByRole('button', { name: 'Search repository' }).click();
    await expect(
      panel.getByText('Keyword fallback: The embedding provider is unavailable.'),
    ).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Inspect a.ts' })).toBeVisible();
    const preview = panel.getByRole('region', { name: 'Search result preview' });
    await expect(panel.getByText('Keyword rank: 1 · Semantic rank: —')).toBeVisible();
    await panel.getByRole('button', { name: 'Preview a.ts' }).click();
    await expect(preview.getByRole('heading', { name: 'Result details' })).toBeFocused();
    await expect(panel.getByRole('list', { name: 'Server-ranked results' })).toHaveCount(0);
    await expect(preview.getByText('file:src/a.ts')).toBeVisible();
    await expect(preview.getByText('src/a.ts:1–2')).toBeVisible();
    await expect(panel.locator('button[aria-label="Preview a.ts"]')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(preview.getByRole('button', { name: 'Inspect previewed node' })).toBeVisible();
    await preview.scrollIntoViewIfNeeded();
    await page.screenshot({
      path: test.info().outputPath('phase-f-search-mobile-light.png'),
      fullPage: true,
    });
    expect(requests).toEqual([
      `${prefix}/embedding-status`,
      `${prefix}/embeddings`,
      `${prefix}/search`,
    ]);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await page.screenshot({
      path: test.info().outputPath('phase-c-search-mobile-light.png'),
      fullPage: true,
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await panel.getByRole('region', { name: 'Ranked search results' }).scrollIntoViewIfNeeded();
    await page.screenshot({
      path: test.info().outputPath('phase-f-search-compact-light.png'),
      fullPage: true,
    });
    await page.screenshot({
      path: test.info().outputPath('phase-c-search-desktop-light.png'),
      fullPage: true,
    });
    const workspace = page.locator('.archon-ide-grid');
    const workbenchGeometry = () =>
      workspace.evaluate((grid) => {
        const map = grid.querySelector('.archon-ide-map');
        const workbench = grid.querySelector('.archon-ide-workbench');
        const rail = grid.querySelector('.archon-activity-rail');
        if (!map || !workbench || !rail) throw new Error('Missing workspace region');
        const g = grid.getBoundingClientRect();
        const m = map.getBoundingClientRect();
        const w = workbench.getBoundingClientRect();
        const r = rail.getBoundingClientRect();
        return {
          aligned: Math.abs(w.top - m.top) <= 2,
          docked: m.right <= w.left + 2,
          overlaps: Math.min(m.right, w.right) - Math.max(m.left, w.left) > 0,
          inside: w.left >= g.left - 2 && w.right <= r.left + 2 && w.bottom <= g.bottom + 2,
          mapWidth: m.width,
          workbenchWidth: w.width,
          railClear: w.right <= r.left + 2 && m.right <= r.left + 2,
        };
      });
    await expect
      .poll(workbenchGeometry)
      .toMatchObject({ aligned: true, docked: true, inside: true });
    const compactGeometry = await workbenchGeometry();
    await page.getByRole('button', { name: 'Expand workbench' }).click();
    await expect(panel.getByRole('region', { name: 'Ranked search results' })).toBeVisible();
    await expect.poll(workbenchGeometry).toMatchObject({
      aligned: true,
      docked: true,
      overlaps: false,
      inside: true,
      railClear: true,
    });
    const expandedGeometry = await workbenchGeometry();
    expect(expandedGeometry.workbenchWidth).toBeGreaterThan(compactGeometry.workbenchWidth);
    expect(expandedGeometry.mapWidth).toBeGreaterThanOrEqual(260);
    const resultGeometry = () =>
      panel.locator('.archon-search-investigation').evaluate((region) => {
        const list = region.querySelector('ol');
        const detail = region.querySelector('.archon-search-preview');
        if (!list || !detail) throw new Error('Missing search result regions');
        const l = list.getBoundingClientRect();
        const d = detail.getBoundingClientRect();
        return { aligned: Math.abs(l.top - d.top) <= 2, sideBySide: l.right <= d.left + 2 };
      });
    await expect.poll(resultGeometry).toMatchObject({ aligned: true, sideBySide: true });
    await expect(preview.getByText('file:src/a.ts')).toBeVisible();
    await page.getByRole('button', { name: 'Hide workbench' }).click();
    await page.getByRole('button', { name: 'Open Search and Index activity' }).click();
    await expect(preview.getByText('file:src/a.ts')).toBeVisible();
    expect(requests).toHaveLength(3);
    await preview.scrollIntoViewIfNeeded();
    await page.screenshot({
      path: test.info().outputPath('phase-f-search-expanded-light.png'),
      fullPage: true,
    });
    await page.getByRole('button', { name: 'Dark appearance' }).click();
    await expect(page.getByRole('button', { name: 'Dark appearance' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(preview.getByText('file:src/a.ts')).toBeVisible();
    await preview.scrollIntoViewIfNeeded();
    await page.screenshot({
      path: test.info().outputPath('phase-f-search-expanded-dark.png'),
      fullPage: true,
    });
    await page.getByRole('button', { name: 'Dark appearance' }).click();
    await page.screenshot({
      path: test.info().outputPath('phase-c-search-expanded-light.png'),
      fullPage: true,
    });
    const responsiveGeometry = () =>
      workspace.evaluate((grid) => {
        const map = grid.querySelector('.archon-ide-map');
        const workbench = grid.querySelector('.archon-ide-workbench');
        const rail = grid.querySelector('.archon-activity-rail');
        const drawable = map?.querySelector('.archon-drawable');
        if (!map || !workbench || !rail || !drawable) throw new Error('Missing responsive regions');
        const m = map.getBoundingClientRect();
        const w = workbench.getBoundingClientRect();
        const r = rail.getBoundingClientRect();
        const d = drawable.getBoundingClientRect();
        const nodes = [...drawable.querySelectorAll('.react-flow__node')];
        const intersects = (a: DOMRect, b: DOMRect) =>
          Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
          Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
        return {
          noOverlap: !intersects(m, w) && !intersects(r, w) && !intersects(r, m),
          noOverflow: document.documentElement.scrollWidth <= window.innerWidth,
          focusedFirst: window.innerWidth >= 1280 || r.bottom <= w.top + 2,
          mapHidden: getComputedStyle(map).visibility === 'hidden',
          workbenchHidden: getComputedStyle(workbench).display === 'none',
          nodeCount: nodes.length,
          edgeCount: drawable.querySelectorAll('.react-flow__edge').length,
          fitted: nodes.every((node) => {
            const n = node.getBoundingClientRect();
            return (
              n.left >= d.left - 2 &&
              n.right <= d.right + 2 &&
              n.top >= d.top - 2 &&
              n.bottom <= d.bottom + 2
            );
          }),
        };
      });
    const topology = await responsiveGeometry();
    expect(topology.nodeCount).toBeGreaterThan(0);
    for (const [width, height] of [
      [320, 568],
      [390, 844],
      [768, 1024],
      [1024, 768],
      [1280, 800],
      [1440, 900],
      [1920, 1080],
    ] as const) {
      await page.setViewportSize({ width, height });
      await expect.poll(responsiveGeometry).toMatchObject({
        noOverlap: true,
        noOverflow: true,
        focusedFirst: true,
        mapHidden: width < 1280,
        workbenchHidden: false,
        nodeCount: topology.nodeCount,
        edgeCount: topology.edgeCount,
        ...(width >= 1280 ? { fitted: true } : {}),
      });
      if (width < 1280) {
        await page.getByRole('button', { name: 'Focus architecture map' }).click();
        await expect.poll(responsiveGeometry).toMatchObject({
          noOverflow: true,
          mapHidden: false,
          workbenchHidden: true,
          nodeCount: topology.nodeCount,
          edgeCount: topology.edgeCount,
          fitted: true,
        });
        await page.getByRole('button', { name: 'Open Search and Index activity' }).click();
        await expect(preview.getByText('file:src/a.ts')).toBeVisible();
      }
      if (width === 390) {
        expect(
          await page.evaluate(() => document.documentElement.scrollHeight),
        ).toBeLessThanOrEqual(2257);
      }
      if (width === 390 || width === 1024 || width === 1440) {
        await workspace.scrollIntoViewIfNeeded();
        await page.screenshot({
          path: test.info().outputPath(`phase-ga-search-${width}.png`),
          fullPage: true,
        });
      }
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: 'Focus architecture map' }).click();
    await expect(workspace).toHaveAttribute('data-focus', 'graph');
    await page.screenshot({
      path: test.info().outputPath('phase-ga-focus-mobile.png'),
      fullPage: true,
    });
    await page.getByRole('button', { name: 'Focus structural explorer' }).click();
    await expect(workspace).toHaveAttribute('data-focus', 'explorer');
    await page.getByRole('button', { name: 'Open Search and Index activity' }).click();
    await expect(workspace).toHaveAttribute('data-focus', 'investigation');
    await expect(preview.getByText('file:src/a.ts')).toBeVisible();
    expect(requests).toHaveLength(3);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole('button', { name: 'Compact workbench' }).click();
    await page.getByRole('button', { name: 'Refresh graph' }).click();
    await page.getByRole('button', { name: 'Open Search and Index activity' }).click();
    await expect(panel.getByRole('button', { name: 'Open repository search' })).toBeVisible();
    await expect(panel.getByRole('region', { name: 'Ranked search results' })).toHaveCount(0);
    expect(requests).toHaveLength(3);
    // Separate explicit dense retrieval after all historical request assertions.
    await panel.getByRole('button', { name: 'Open repository search' }).click();
    await panel.getByRole('searchbox', { name: 'Repository search query' }).fill('dense');
    await panel.getByRole('radio', { name: 'keyword' }).check();
    await panel.getByRole('button', { name: 'Search repository' }).click();
    const rows = panel.getByRole('list', { name: 'Server-ranked results' }).getByRole('listitem');
    await expect(rows).toHaveCount(20);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await rows.last().scrollIntoViewIfNeeded();
      await expect(
        panel.getByRole('searchbox', { name: 'Repository search query' }),
      ).toBeInViewport();
      for (const rank of [1, 10, 20]) {
        await expect(
          rows.nth(rank - 1).getByText(`Keyword rank: ${rank} · Semantic rank: —`),
        ).toBeVisible();
      }
      if (width === 390) {
        expect(
          await page.evaluate(() => document.documentElement.scrollHeight),
        ).toBeLessThanOrEqual(3000);
        await page.screenshot({
          path: test.info().outputPath('phase-gc-dense-search-list-390.png'),
          fullPage: true,
        });
      }
      await rows
        .last()
        .getByRole('button', { name: /^Preview / })
        .click();
      await expect(preview.getByText('20', { exact: true })).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
      if (width === 1440) {
        const geometry = await page.evaluate(() => {
          const footer = document.querySelector('footer');
          if (!footer) throw new Error('Missing application footer');
          return {
            height: document.documentElement.scrollHeight,
            footerBottom: footer.getBoundingClientRect().bottom + window.scrollY,
          };
        });
        expect(geometry.height).toBeLessThanOrEqual(1600);
        expect(Math.abs(geometry.height - geometry.footerBottom)).toBeLessThanOrEqual(2);
        await test.info().attach('gc5w-desktop-geometry.json', {
          body: JSON.stringify(geometry),
          contentType: 'application/json',
        });
      }
      await page.screenshot({
        path: test.info().outputPath(`phase-gb-dense-search-${String(width)}.png`),
        fullPage: true,
      });
      if (width === 390) {
        await expect(panel.getByRole('list', { name: 'Server-ranked results' })).toHaveCount(0);
        await expect(preview.getByRole('button', { name: 'Next result' })).toBeDisabled();
        await preview.getByRole('button', { name: 'Previous result' }).click();
        await expect(preview.getByText('19', { exact: true })).toBeVisible();
        await preview.getByRole('button', { name: 'Next result' }).click();
        await expect(preview.getByText('20', { exact: true })).toBeVisible();
      }
      await preview.getByRole('button', { name: 'Clear preview' }).click();
      await expect(rows).toHaveCount(20);
      await expect(rows.last().getByRole('button', { name: /^Preview / })).toBeFocused();
    }
    expect(requests).toEqual([
      `${prefix}/embedding-status`,
      `${prefix}/embeddings`,
      `${prefix}/search`,
      `${prefix}/search`,
    ]);
    // Actual theme attribute and opaque selected-control colors, after CSS state settles.
    await page.setViewportSize({ width: 1440, height: 900 });
    const themeToggle = page.getByRole('button', { name: 'Dark appearance' });
    for (const theme of ['light', 'dark'] as const) {
      const themeRoot = page.locator('.archon-app');
      if ((await themeRoot.getAttribute('data-archon-theme')) !== theme) await themeToggle.click();
      await expect(themeRoot).toHaveAttribute('data-archon-theme', theme);
      const selectedLayout = page.getByRole('button', { name: 'Left to right', exact: true });
      await expect(selectedLayout).toHaveAttribute('aria-pressed', 'true');
      const targets = [
        {
          label: 'search-mode',
          locator: panel.locator('.archon-search-modes label[data-active="true"]'),
        },
        { label: 'layout-direction', locator: selectedLayout },
        { label: 'appearance-toggle', locator: themeToggle },
      ];
      for (const target of targets) {
        const appearance = await target.locator.evaluate((element) => {
          const style = getComputedStyle(element);
          function luminance(color: string): number {
            const values = color.match(/[\d.]+/g)?.map(Number);
            if (values?.length !== 3) throw new Error(`Expected opaque RGB: ${color}`);
            const linear = values.map((value) => {
              const channel = value / 255;
              return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
            });
            return (
              0.2126 * (linear[0] ?? 0) + 0.7152 * (linear[1] ?? 0) + 0.0722 * (linear[2] ?? 0)
            );
          }
          const fg = luminance(style.color);
          const bg = luminance(style.backgroundColor);
          return {
            foreground: style.color,
            background: style.backgroundColor,
            contrast: (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05),
          };
        });
        expect(appearance.contrast).toBeGreaterThanOrEqual(4.5);
        await test.info().attach(`gc-contrast-${target.label}-${theme}.json`, {
          body: JSON.stringify(appearance),
          contentType: 'application/json',
        });
      }
    }
    await reconcileAndVerifySentinels(monitor, sentinels);
    assertCleanDiagnostics(monitor);
  });
});
