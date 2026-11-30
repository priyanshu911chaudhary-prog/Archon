import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const API_DIST_INDEX = path.join(REPO_ROOT, 'apps', 'api', 'dist', 'index.js');
const WORKER_DIST_INDEX = path.join(REPO_ROOT, 'apps', 'worker', 'dist', 'index.js');
const CORE_DIST_INDEX = path.join(REPO_ROOT, 'packages', 'core', 'dist', 'index.js');
const DB_DIST_INDEX = path.join(REPO_ROOT, 'packages', 'db', 'dist', 'index.js');
const IOREDIS_DIST_INDEX = path.join(REPO_ROOT, 'node_modules', 'ioredis', 'built', 'index.js');
const PARSER_RUNNER_DIST = path.join(REPO_ROOT, 'apps', 'worker', 'dist', 'parser-runner.js');

const PARSER_INTEGRATION_DIST = path.join(
  REPO_ROOT,
  'apps',
  'worker',
  'dist',
  'parser-integration.js',
);

const LIFECYCLE_DIST = path.join(REPO_ROOT, 'apps', 'worker', 'dist', 'lifecycle.js');
const WORKER_RUNTIME_DIST = path.join(REPO_ROOT, 'apps', 'worker', 'dist', 'worker.js');
const API_SERVER_DIST = path.join(REPO_ROOT, 'apps', 'api', 'dist', 'server.js');
const API_EVIDENCE_PROVENANCE_DIST = path.join(
  REPO_ROOT,
  'apps',
  'api',
  'dist',
  'ai',
  'evidence-provenance.js',
);
const API_EVIDENCE_REDACTION_DIST = path.join(
  REPO_ROOT,
  'apps',
  'api',
  'dist',
  'ai',
  'evidence-redaction.js',
);
const API_EVIDENCE_PREPARATION_DIST = path.join(
  REPO_ROOT,
  'apps',
  'api',
  'dist',
  'ai',
  'evidence-preparation.js',
);
const API_GEMINI_PROVIDER_DIST = path.join(
  REPO_ROOT,
  'apps',
  'api',
  'dist',
  'ai',
  'gemini-provider.js',
);
const API_RISK_REPORT_INFERENCE_DIST = path.join(
  REPO_ROOT,
  'apps',
  'api',
  'dist',
  'ai',
  'risk-report-inference.js',
);
const API_RISK_REPORT_ADMISSION_DIST = path.join(
  REPO_ROOT,
  'apps',
  'api',
  'dist',
  'ai',
  'risk-report-admission.js',
);
const API_RISK_REPORT_QUOTA_DIST = path.join(
  REPO_ROOT,
  'apps',
  'api',
  'dist',
  'ai',
  'risk-report-quota.js',
);
const API_RISK_REPORT_CACHE_DIST = path.join(
  REPO_ROOT,
  'apps',
  'api',
  'dist',
  'ai',
  'risk-report-cache.js',
);
const API_RISK_REPORT_SERVICE_DIST = path.join(
  REPO_ROOT,
  'apps',
  'api',
  'dist',
  'services',
  'risk-report-service.js',
);
const API_RISK_REPORT_ROUTE_DIST = path.join(
  REPO_ROOT,
  'apps',
  'api',
  'dist',
  'routes',
  'risk-report.js',
);
const API_REDIS_RATE_LIMIT_STORE_DIST = path.join(
  REPO_ROOT,
  'apps',
  'api',
  'dist',
  'redis-rate-limit-store.js',
);
const API_RISK_REPORT_RUNTIME_DIST = path.join(
  REPO_ROOT,
  'apps',
  'api',
  'dist',
  'risk-report-runtime.js',
);
const API_INGESTION_ENQUEUER_DIST = path.join(
  REPO_ROOT,
  'apps',
  'api',
  'dist',
  'queue',
  'enqueuer.js',
);

interface ProbeOutput {
  readonly loadedUrls: readonly string[];
  readonly resolvedSpecifiers: readonly string[];
  readonly exportedKeys: readonly string[];
  readonly exportedFunctions: readonly string[];
  readonly serviceInfoValues: readonly string[];
  readonly coreEngineId: string | null;
  readonly importTimeFetchCalls: number;
  readonly readGeminiEnvKeys: readonly string[];
  readonly readAppConfigEnvKeys: readonly string[];
  readonly importTimeNetworkCalls: number;
  readonly importTimeListenCalls: number;
  readonly importTimeChildProcessCalls: number;
}

/**
 * Executes a fresh Node.js ESM child process to observe actual resolved/loaded module URLs
 * and import-time side effects:
 * - `instrumentImportTimeIo`: detects `globalThis.fetch` calls plus `process.env` reads (`get`/`has`)
 *   for Gemini keys and Archon's declared application configuration keys (`DATABASE_URL`, `REDIS_URL`,
 *   `GITHUB_TOKEN`, `GEMINI_API_KEY`, `GEMINI_MODEL`, `WEB_ORIGIN`, `INGEST_RATE_LIMIT_PER_HOUR`,
 *   `TRUST_PROXY_HOPS`, `MAX_SUPPORTED_FILES`, `MAX_REPO_SIZE_MB`, `HUB_THRESHOLD`,
 *   `RUN_EMBEDDED_WORKER`, `PORT`, `LOG_LEVEL`), while allowing legitimate third-party dependency
 *   env reads (e.g., `NODE_ENV`, `DEBUG`, `PG*`).
 * - `instrumentSideEffects`: additionally hooks `node:net`, `node:tls`, `node:http`, `node:https`,
 *   and `node:child_process` (`fork`, `spawn`, `exec`, `execFile`, `spawnSync`, `execFileSync`,
 *   `execSync`) via `createRequire` + `syncBuiltinESMExports()` before importing the target.
 */
function runFreshImportProbeUrl(
  moduleUrl: string,
  options: {
    readonly instrumentImportTimeIo?: boolean;
    readonly instrumentSideEffects?: boolean;
  } = {},
): ProbeOutput {
  const enableIo =
    options.instrumentImportTimeIo === true || options.instrumentSideEffects === true;
  const enableSideEffects = options.instrumentSideEffects === true;

  const ioPrelude = enableIo
    ? [
        'const APP_CONFIG_ENV_KEYS = new Set([',
        '  "DATABASE_URL",',
        '  "REDIS_URL",',
        '  "GITHUB_TOKEN",',
        '  "GEMINI_API_KEY",',
        '  "GEMINI_MODEL",',
        '  "WEB_ORIGIN",',
        '  "INGEST_RATE_LIMIT_PER_HOUR",',
        '  "TRUST_PROXY_HOPS",',
        '  "MAX_SUPPORTED_FILES",',
        '  "MAX_REPO_SIZE_MB",',
        '  "HUB_THRESHOLD",',
        '  "RUN_EMBEDDED_WORKER",',
        '  "PORT",',
        '  "LOG_LEVEL",',
        ']);',
        'const recordEnvProp = (prop) => {',
        '  if (typeof prop !== "string") return;',
        '  if (prop.toUpperCase().includes("GEMINI")) readGeminiEnvKeys.add(prop);',
        '  if (APP_CONFIG_ENV_KEYS.has(prop)) readAppConfigEnvKeys.add(prop);',
        '};',
        'globalThis.fetch = () => {',
        '  importTimeFetchCalls += 1;',
        '  return Promise.reject(new Error("unexpected import-time fetch"));',
        '};',
        'const rawEnv = process.env;',
        'const envProxy = new Proxy(rawEnv, {',
        '  get(target, prop) {',
        '    recordEnvProp(prop);',
        '    return Reflect.get(target, prop, target);',
        '  },',
        '  has(target, prop) {',
        '    recordEnvProp(prop);',
        '    return Reflect.has(target, prop);',
        '  },',
        '});',
        'Object.defineProperty(process, "env", {',
        '  value: envProxy,',
        '  configurable: true,',
        '  enumerable: true,',
        '  writable: true,',
        '});',
      ]
    : [];

  const sideEffectPrelude = enableSideEffects
    ? [
        "import nodePath from 'node:path';",
        "import { createRequire, syncBuiltinESMExports } from 'node:module';",
        'const cjsRequire = createRequire(nodePath.join(process.cwd(), "package.json"));',
        'const netMod = cjsRequire("node:net");',
        'const tlsMod = cjsRequire("node:tls");',
        'const httpMod = cjsRequire("node:http");',
        'const httpsMod = cjsRequire("node:https");',
        'const cpMod = cjsRequire("node:child_process");',
        'const blockNet = (label) => function blockedNetworkOp() {',
        '  importTimeNetworkCalls += 1;',
        '  throw new Error(`unexpected import-time ${label}`);',
        '};',
        'netMod.Socket.prototype.connect = blockNet("Socket.connect");',
        'netMod.connect = blockNet("net.connect");',
        'netMod.createConnection = blockNet("net.createConnection");',
        'tlsMod.connect = blockNet("tls.connect");',
        'httpMod.request = blockNet("http.request");',
        'httpMod.get = blockNet("http.get");',
        'httpsMod.request = blockNet("https.request");',
        'httpsMod.get = blockNet("https.get");',
        'netMod.Server.prototype.listen = function blockedServerListen() {',
        '  importTimeListenCalls += 1;',
        '  throw new Error("unexpected import-time Server.listen");',
        '};',
        'for (const cpMethod of ["fork", "spawn", "exec", "execFile", "spawnSync", "execFileSync", "execSync"]) {',
        '  cpMod[cpMethod] = function blockedChildProcess() {',
        '    importTimeChildProcessCalls += 1;',
        '    throw new Error(`unexpected import-time child_process.${cpMethod}`);',
        '  };',
        '}',
        'syncBuiltinESMExports();',
      ]
    : [];

  const probeScript = [
    "import { registerHooks } from 'node:module';",
    ...sideEffectPrelude,
    'const loadedUrls = new Set();',
    'const resolvedSpecifiers = new Set();',
    'let importTimeFetchCalls = 0;',
    'const readGeminiEnvKeys = new Set();',
    'const readAppConfigEnvKeys = new Set();',
    'let importTimeNetworkCalls = 0;',
    'let importTimeListenCalls = 0;',
    'let importTimeChildProcessCalls = 0;',
    ...ioPrelude,
    'registerHooks({',
    '  resolve(specifier, context, nextResolve) {',
    '    resolvedSpecifiers.add(specifier);',
    '    const res = nextResolve(specifier, context);',
    '    if (res && typeof res.url === "string") loadedUrls.add(res.url);',
    '    return res;',
    '  },',
    '  load(url, context, nextLoad) {',
    '    loadedUrls.add(url);',
    '    return nextLoad(url, context);',
    '  },',
    '});',
    'const mod = await import(process.argv[1]);',
    'const serviceInfo = mod.API_SERVICE_INFO ?? mod.WORKER_SERVICE_INFO ?? null;',
    'const serviceInfoValues = serviceInfo && typeof serviceInfo === "object"',
    '  ? Object.values(serviceInfo).filter((v) => typeof v === "string")',
    '  : [];',
    'const coreEngineId = typeof mod.CORE_ENGINE_ID === "string" ? mod.CORE_ENGINE_ID : null;',
    'const exportedFunctions = Object.keys(mod).filter((k) => typeof mod[k] === "function");',
    'process.stdout.write(JSON.stringify({',
    '  loadedUrls: [...loadedUrls],',
    '  resolvedSpecifiers: [...resolvedSpecifiers],',
    '  exportedKeys: Object.keys(mod),',
    '  exportedFunctions,',
    '  serviceInfoValues,',
    '  coreEngineId,',
    '  importTimeFetchCalls,',
    '  readGeminiEnvKeys: [...readGeminiEnvKeys],',
    '  readAppConfigEnvKeys: [...readAppConfigEnvKeys],',
    '  importTimeNetworkCalls,',
    '  importTimeListenCalls,',
    '  importTimeChildProcessCalls,',
    '}));',
  ].join('\n');

  const stdout = execFileSync(
    process.execPath,
    ['--input-type=module', '-e', probeScript, moduleUrl],
    {
      cwd: REPO_ROOT,
      env: {
        NODE_ENV: 'test',
        ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}),
        ...(process.env.Path !== undefined ? { Path: process.env.Path } : {}),
        ...(process.env.SYSTEMROOT !== undefined ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
        ...(process.env.SystemRoot !== undefined ? { SystemRoot: process.env.SystemRoot } : {}),
      },
      encoding: 'utf8',
      timeout: 10_000,
    },
  );

  return JSON.parse(stdout) as ProbeOutput;
}

function runFreshImportProbe(
  entryFilePath: string,
  options: {
    readonly instrumentImportTimeIo?: boolean;
    readonly instrumentSideEffects?: boolean;
  } = {},
): ProbeOutput {
  if (!existsSync(entryFilePath)) {
    throw new Error(
      `Missing compiled entrypoint "${entryFilePath}". Run "npm run build" before running import-isolation tests.`,
    );
  }
  return runFreshImportProbeUrl(pathToFileURL(entryFilePath).href, options);
}

function matchesHeavyCompilerRuntime(
  urls: readonly string[],
  specifiers: readonly string[],
): boolean {
  const combined = [...urls, ...specifiers].map((s) => s.toLowerCase());
  return combined.some(
    (entry) =>
      entry.includes('/packages/core/dist/') ||
      entry.includes('@archon/core') ||
      entry.includes('ts-morph') ||
      entry.includes('/typescript/lib/typescript'),
  );
}

function matchesParserChild(urls: readonly string[], specifiers: readonly string[]): boolean {
  const combined = [...urls, ...specifiers].map((s) => s.toLowerCase());
  return combined.some((entry) => entry.includes('parser-child'));
}

function matchesProviderSdk(urls: readonly string[], specifiers: readonly string[]): boolean {
  const combined = [...urls, ...specifiers].map((s) => s.toLowerCase());
  return combined.some(
    (entry) =>
      entry.includes('@google/genai') ||
      entry.includes('openai') ||
      entry.includes('@anthropic-ai/sdk'),
  );
}

function matchesWorkerOrRedisRuntime(
  urls: readonly string[],
  specifiers: readonly string[],
): boolean {
  const combined = [...urls, ...specifiers].map((s) => s.toLowerCase());
  return combined.some(
    (entry) =>
      entry.includes('/apps/worker/dist/') ||
      entry.includes('@archon/worker') ||
      entry.includes('/node_modules/ioredis/') ||
      entry === 'ioredis' ||
      entry.includes('/node_modules/bullmq/') ||
      entry === 'bullmq',
  );
}

function isWorkerOrRedisModuleUrl(normalizedUrl: string): boolean {
  return (
    normalizedUrl.includes('/apps/worker/dist/') ||
    normalizedUrl.includes('/node_modules/@archon/worker/') ||
    normalizedUrl.includes('/node_modules/ioredis/') ||
    normalizedUrl.includes('/node_modules/bullmq/')
  );
}

function isWorkerOrRedisPackageSpecifier(normalizedSpecifier: string): boolean {
  return (
    normalizedSpecifier === '@archon/worker' ||
    normalizedSpecifier.startsWith('@archon/worker/') ||
    normalizedSpecifier === 'ioredis' ||
    normalizedSpecifier.startsWith('ioredis/') ||
    normalizedSpecifier === 'bullmq' ||
    normalizedSpecifier.startsWith('bullmq/')
  );
}

function collectWorkerOrRedisDependencyIdentities(probe: ProbeOutput): ReadonlySet<string> {
  const identities = new Set<string>();
  for (const rawUrl of probe.loadedUrls) {
    const normalizedUrl = rawUrl.trim().replace(/\\/g, '/').toLowerCase();
    if (isWorkerOrRedisModuleUrl(normalizedUrl)) {
      identities.add(`url:${normalizedUrl}`);
    }
  }
  for (const rawSpecifier of probe.resolvedSpecifiers) {
    const normalizedSpecifier = rawSpecifier.trim().replace(/\\/g, '/').toLowerCase();
    if (isWorkerOrRedisPackageSpecifier(normalizedSpecifier)) {
      identities.add(`spec:${normalizedSpecifier}`);
    }
  }
  return identities;
}

function matchesApiRuntimeOrServer(
  urls: readonly string[],
  specifiers: readonly string[],
): boolean {
  const combined = [...urls, ...specifiers].map((s) => s.toLowerCase());
  return combined.some(
    (entry) =>
      entry.endsWith('/apps/api/dist/risk-report-runtime.js') ||
      entry.endsWith('/apps/api/dist/server.js') ||
      entry.includes('risk-report-runtime'),
  );
}

function matchesDatabaseOrWorkerRuntime(
  urls: readonly string[],
  specifiers: readonly string[],
): boolean {
  const combined = [...urls, ...specifiers].map((s) => s.toLowerCase());
  return combined.some(
    (entry) =>
      entry.includes('/packages/db/dist/') ||
      entry.includes('@archon/db') ||
      entry.includes('/node_modules/pg/') ||
      entry.includes('/node_modules/pg-pool/') ||
      entry.includes('/node_modules/drizzle-orm/') ||
      entry.includes('/apps/worker/dist/') ||
      entry.includes('@archon/worker') ||
      entry.includes('/node_modules/ioredis/') ||
      entry.includes('/node_modules/bullmq/') ||
      entry === 'pg' ||
      entry.startsWith('drizzle-orm'),
  );
}

function expectZeroImportTimeSideEffects(probe: ProbeOutput, label: string): void {
  expect(probe.importTimeFetchCalls, `${label} called fetch at import time`).toBe(0);
  expect(probe.readGeminiEnvKeys, `${label} read Gemini env at import time`).toEqual([]);
  expect(probe.readAppConfigEnvKeys, `${label} read app config env at import time`).toEqual([]);
  expect(probe.importTimeNetworkCalls, `${label} initiated network I/O at import time`).toBe(0);
  expect(probe.importTimeListenCalls, `${label} started a server listener at import time`).toBe(0);
  expect(probe.importTimeChildProcessCalls, `${label} spawned a child process at import time`).toBe(
    0,
  );
}

describe('compiled entrypoint import isolation (Batch 4.3B.1)', () => {
  it('imports compiled API and Worker entrypoints with preserved service info without loading @archon/core, ts-morph, or bundled TypeScript', () => {
    const apiProbe = runFreshImportProbe(API_DIST_INDEX);
    expect(apiProbe.exportedKeys).toContain('API_SERVICE_INFO');
    expect(apiProbe.serviceInfoValues).toContain('archon-core');
    expect(
      matchesHeavyCompilerRuntime(apiProbe.loadedUrls, apiProbe.resolvedSpecifiers),
      `API entrypoint unexpectedly loaded heavy compiler runtime: ${JSON.stringify(apiProbe.loadedUrls)}`,
    ).toBe(false);

    const workerProbe = runFreshImportProbe(WORKER_DIST_INDEX);
    expect(workerProbe.exportedKeys).toContain('WORKER_SERVICE_INFO');
    expect(workerProbe.serviceInfoValues).toContain('archon-core');
    expect(
      matchesHeavyCompilerRuntime(workerProbe.loadedUrls, workerProbe.resolvedSpecifiers),
      `Worker entrypoint unexpectedly loaded heavy compiler runtime: ${JSON.stringify(workerProbe.loadedUrls)}`,
    ).toBe(false);
  }, 30_000);

  it('positive control: detects heavy compiler runtime loading when importing compiled @archon/core', () => {
    const coreProbe = runFreshImportProbe(CORE_DIST_INDEX);
    expect(coreProbe.coreEngineId).toBe('archon-core');
    expect(matchesHeavyCompilerRuntime(coreProbe.loadedUrls, coreProbe.resolvedSpecifiers)).toBe(
      true,
    );
    expect(coreProbe.loadedUrls.some((url) => url.toLowerCase().includes('ts-morph'))).toBe(true);
  });
  it('imports compiled parser-runner directly without loading @archon/core, parser-child, ts-morph, or bundled TypeScript', () => {
    const runnerProbe = runFreshImportProbe(PARSER_RUNNER_DIST);
    expect(runnerProbe.exportedKeys).toContain('createParserRunner');
    expect(runnerProbe.exportedKeys).toContain('ParserRunnerError');
    expect(
      matchesHeavyCompilerRuntime(runnerProbe.loadedUrls, runnerProbe.resolvedSpecifiers),
      `parser-runner unexpectedly loaded heavy compiler runtime: ${JSON.stringify(runnerProbe.loadedUrls)}`,
    ).toBe(false);
    expect(
      runnerProbe.loadedUrls.some((url) => url.toLowerCase().includes('parser-child')),
      `parser-runner must not import parser-child at runtime: ${JSON.stringify(runnerProbe.loadedUrls)}`,
    ).toBe(false);
  }, 15_000);

  it('imports compiled parser-integration directly without loading @archon/core, parser-child, ts-morph, or bundled TypeScript', () => {
    const integrationProbe = runFreshImportProbe(PARSER_INTEGRATION_DIST);
    expect(integrationProbe.exportedKeys).toContain('createProductionParserAdapter');
    expect(integrationProbe.exportedKeys).toContain('classifyParserRunnerError');
    expect(integrationProbe.exportedKeys).toContain('preflightProductionParserEntrypoint');
    expect(
      matchesHeavyCompilerRuntime(integrationProbe.loadedUrls, integrationProbe.resolvedSpecifiers),
      `parser-integration unexpectedly loaded heavy compiler runtime: ${JSON.stringify(integrationProbe.loadedUrls)}`,
    ).toBe(false);
    expect(
      integrationProbe.loadedUrls.some((url) => url.toLowerCase().includes('parser-child')),
      `parser-integration must not import parser-child at runtime: ${JSON.stringify(integrationProbe.loadedUrls)}`,
    ).toBe(false);
  }, 15_000);
  it('imports compiled lifecycle, standalone worker, and API server modules without starting services or loading @archon/core, parser-child, ts-morph, or bundled TypeScript', () => {
    for (const targetPath of [LIFECYCLE_DIST, WORKER_RUNTIME_DIST, API_SERVER_DIST]) {
      const probe = runFreshImportProbe(targetPath);
      expect(
        matchesHeavyCompilerRuntime(probe.loadedUrls, probe.resolvedSpecifiers),
        `${targetPath} unexpectedly loaded heavy compiler runtime: ${JSON.stringify(probe.loadedUrls)}`,
      ).toBe(false);
      expect(
        probe.loadedUrls.some((url) => url.toLowerCase().includes('parser-child')),
        `${targetPath} must not import parser-child at runtime: ${JSON.stringify(probe.loadedUrls)}`,
      ).toBe(false);
    }
  }, 20_000);

  it('imports compiled API evidence-provenance verifier without loading @archon/core, ts-morph, TypeScript, parser-child, @archon/db, or PostgreSQL runtime', () => {
    const provProbe = runFreshImportProbe(API_EVIDENCE_PROVENANCE_DIST);
    expect(provProbe.exportedFunctions).toContain('prepareEvidenceProvenance');
    expect(provProbe.exportedKeys).toContain('EvidenceProvenanceIntegrityError');
    expect(
      matchesHeavyCompilerRuntime(provProbe.loadedUrls, provProbe.resolvedSpecifiers),
      `evidence-provenance unexpectedly loaded heavy compiler runtime: ${JSON.stringify(provProbe.loadedUrls)}`,
    ).toBe(false);
    expect(
      provProbe.loadedUrls.some((url) => url.toLowerCase().includes('parser-child')) ||
        provProbe.resolvedSpecifiers.some((spec) => spec.toLowerCase().includes('parser-child')),
      `evidence-provenance must not import parser-child at runtime: ${JSON.stringify(provProbe.loadedUrls)}`,
    ).toBe(false);
    expect(
      matchesDatabaseOrWorkerRuntime(provProbe.loadedUrls, provProbe.resolvedSpecifiers),
      `evidence-provenance must not load @archon/db, PostgreSQL, Redis, or worker runtimes: ${JSON.stringify(provProbe.loadedUrls)}`,
    ).toBe(false);
  }, 15_000);

  it('imports compiled API evidence-redaction and evidence-preparation modules without loading compiler, parser-child, database, Redis, worker, or provider SDK runtimes', () => {
    const targets = [
      {
        label: 'evidence-redaction',
        distPath: API_EVIDENCE_REDACTION_DIST,
        requiredFunctions: ['redactEvidenceSnippet', 'checkEvidenceMetadataSafety'],
      },
      {
        label: 'evidence-preparation',
        distPath: API_EVIDENCE_PREPARATION_DIST,
        requiredFunctions: ['prepareRiskReportEvidence'],
      },
    ] as const;

    for (const target of targets) {
      const probe = runFreshImportProbe(target.distPath);
      for (const fnName of target.requiredFunctions) {
        expect(probe.exportedFunctions, `${target.label} missing ${fnName}`).toContain(fnName);
      }
      expect(
        matchesHeavyCompilerRuntime(probe.loadedUrls, probe.resolvedSpecifiers),
        `${target.label} unexpectedly loaded heavy compiler runtime: ${JSON.stringify(probe.loadedUrls)}`,
      ).toBe(false);
      expect(
        probe.loadedUrls.some((url) => url.toLowerCase().includes('parser-child')) ||
          probe.resolvedSpecifiers.some((spec) => spec.toLowerCase().includes('parser-child')),
        `${target.label} must not import parser-child at runtime: ${JSON.stringify(probe.loadedUrls)}`,
      ).toBe(false);
      expect(
        matchesDatabaseOrWorkerRuntime(probe.loadedUrls, probe.resolvedSpecifiers),
        `${target.label} must not load @archon/db, PostgreSQL, Redis, or worker runtimes: ${JSON.stringify(probe.loadedUrls)}`,
      ).toBe(false);
      expect(
        [...probe.loadedUrls, ...probe.resolvedSpecifiers]
          .map((s) => s.toLowerCase())
          .some((entry) => entry.includes('@google/genai') || entry.includes('openai')),
        `${target.label} must not load provider SDKs at runtime: ${JSON.stringify(probe.loadedUrls)}`,
      ).toBe(false);
    }
  }, 15_000);

  it('imports compiled API gemini-provider and risk-report-inference modules without loading compiler, parser-child, database, Redis, worker, or provider SDK runtimes, global fetch calls, or Gemini environment reads', () => {
    const targets = [
      {
        label: 'gemini-provider',
        distPath: API_GEMINI_PROVIDER_DIST,
        requiredFunctions: [
          'createGeminiRiskReportProvider',
          'buildGeminiGenerateContentBody',
          'assertProviderRequestByteBudget',
        ],
      },
      {
        label: 'risk-report-inference',
        distPath: API_RISK_REPORT_INFERENCE_DIST,
        requiredFunctions: ['runRiskReportInference'],
      },
    ] as const;

    // Positive control: proves probe detects both import-time fetch calls and GEMINI_* env reads
    const positiveControlCode = [
      'export const leakedKey = process.env.GEMINI_API_KEY ?? null;',
      'void globalThis.fetch("https://example.invalid").catch(() => undefined);',
    ].join('\n');
    const positiveProbe = runFreshImportProbeUrl(
      `data:text/javascript;base64,${Buffer.from(positiveControlCode, 'utf8').toString('base64')}`,
      { instrumentImportTimeIo: true },
    );
    expect(positiveProbe.importTimeFetchCalls).toBe(1);
    expect(positiveProbe.readGeminiEnvKeys).toContain('GEMINI_API_KEY');

    for (const target of targets) {
      const probe = runFreshImportProbe(target.distPath, { instrumentImportTimeIo: true });
      expect(probe.importTimeFetchCalls, `${target.label} invoked fetch at import time`).toBe(0);
      expect(
        probe.readGeminiEnvKeys,
        `${target.label} read Gemini env credentials at import time`,
      ).toEqual([]);
      for (const fnName of target.requiredFunctions) {
        expect(probe.exportedFunctions, `${target.label} missing ${fnName}`).toContain(fnName);
      }
      expect(
        matchesHeavyCompilerRuntime(probe.loadedUrls, probe.resolvedSpecifiers),
        `${target.label} unexpectedly loaded heavy compiler runtime: ${JSON.stringify(probe.loadedUrls)}`,
      ).toBe(false);
      expect(
        probe.loadedUrls.some((url) => url.toLowerCase().includes('parser-child')) ||
          probe.resolvedSpecifiers.some((spec) => spec.toLowerCase().includes('parser-child')),
        `${target.label} must not import parser-child at runtime: ${JSON.stringify(probe.loadedUrls)}`,
      ).toBe(false);
      expect(
        matchesDatabaseOrWorkerRuntime(probe.loadedUrls, probe.resolvedSpecifiers),
        `${target.label} must not load @archon/db, PostgreSQL, Redis, or worker runtimes: ${JSON.stringify(probe.loadedUrls)}`,
      ).toBe(false);
      expect(
        [...probe.loadedUrls, ...probe.resolvedSpecifiers]
          .map((s) => s.toLowerCase())
          .some((entry) => entry.includes('@google/genai') || entry.includes('openai')),
        `${target.label} must not load provider SDKs at runtime: ${JSON.stringify(probe.loadedUrls)}`,
      ).toBe(false);
    }
  }, 15_000);

  it('imports all compiled pure AI and evidence modules without loading compiler, parser-child, database, Redis, worker, or provider SDK runtimes or triggering import-time side effects', () => {
    // Positive controls: verify DB and ioredis module detectors trigger while themselves causing zero unintended I/O
    const dbPosProbe = runFreshImportProbe(DB_DIST_INDEX, { instrumentSideEffects: true });
    expect(
      matchesDatabaseOrWorkerRuntime(dbPosProbe.loadedUrls, dbPosProbe.resolvedSpecifiers),
    ).toBe(true);
    expectZeroImportTimeSideEffects(dbPosProbe, 'packages/db positive control');

    const redisPosProbe = runFreshImportProbe(IOREDIS_DIST_INDEX, { instrumentSideEffects: true });
    expect(
      matchesDatabaseOrWorkerRuntime(redisPosProbe.loadedUrls, redisPosProbe.resolvedSpecifiers),
    ).toBe(true);
    expect(
      matchesWorkerOrRedisRuntime(redisPosProbe.loadedUrls, redisPosProbe.resolvedSpecifiers),
    ).toBe(true);
    expectZeroImportTimeSideEffects(redisPosProbe, 'ioredis positive control');

    const pureTargets = [
      {
        label: 'evidence-provenance',
        distPath: API_EVIDENCE_PROVENANCE_DIST,
        requiredFunctions: ['prepareEvidenceProvenance'],
      },
      {
        label: 'evidence-redaction',
        distPath: API_EVIDENCE_REDACTION_DIST,
        requiredFunctions: ['redactEvidenceSnippet', 'checkEvidenceMetadataSafety'],
      },
      {
        label: 'evidence-preparation',
        distPath: API_EVIDENCE_PREPARATION_DIST,
        requiredFunctions: ['prepareRiskReportEvidence'],
      },
      {
        label: 'gemini-provider',
        distPath: API_GEMINI_PROVIDER_DIST,
        requiredFunctions: [
          'createGeminiRiskReportProvider',
          'buildGeminiGenerateContentBody',
          'assertProviderRequestByteBudget',
        ],
      },
      {
        label: 'risk-report-inference',
        distPath: API_RISK_REPORT_INFERENCE_DIST,
        requiredFunctions: ['runRiskReportInference'],
      },
      {
        label: 'risk-report-admission',
        distPath: API_RISK_REPORT_ADMISSION_DIST,
        requiredFunctions: ['createRiskReportAdmissionController'],
      },
      {
        label: 'risk-report-quota',
        distPath: API_RISK_REPORT_QUOTA_DIST,
        requiredFunctions: ['createRedisRiskReportQuotaStore'],
      },
      {
        label: 'risk-report-cache',
        distPath: API_RISK_REPORT_CACHE_DIST,
        requiredFunctions: ['createRedisRiskReportCacheStore', 'computeRiskReportCacheFingerprint'],
      },
    ] as const;

    for (const target of pureTargets) {
      const probe = runFreshImportProbe(target.distPath, { instrumentSideEffects: true });
      for (const fnName of target.requiredFunctions) {
        expect(probe.exportedFunctions, `${target.label} missing ${fnName}`).toContain(fnName);
      }
      expect(
        matchesHeavyCompilerRuntime(probe.loadedUrls, probe.resolvedSpecifiers),
        `${target.label} loaded heavy compiler runtime`,
      ).toBe(false);
      expect(
        matchesParserChild(probe.loadedUrls, probe.resolvedSpecifiers),
        `${target.label} loaded parser-child`,
      ).toBe(false);
      expect(
        matchesDatabaseOrWorkerRuntime(probe.loadedUrls, probe.resolvedSpecifiers),
        `${target.label} loaded DB/Redis/worker runtime: ${JSON.stringify(probe.loadedUrls)}`,
      ).toBe(false);
      expect(
        matchesProviderSdk(probe.loadedUrls, probe.resolvedSpecifiers),
        `${target.label} loaded provider SDK`,
      ).toBe(false);
      expectZeroImportTimeSideEffects(probe, target.label);
    }
  }, 30_000);

  it('verifies compiled service, route, rate-limit-store, and public API barrel boundaries without expanding beyond the existing ingestion enqueuer dependency set or causing import-time side effects', () => {
    const serviceAndRouteTargets = [
      {
        label: 'risk-report-service',
        distPath: API_RISK_REPORT_SERVICE_DIST,
        requiredFunctions: ['createRiskReportService'],
      },
      {
        label: 'routes/risk-report',
        distPath: API_RISK_REPORT_ROUTE_DIST,
        requiredFunctions: ['registerRiskReportRoute'],
      },
      {
        label: 'redis-rate-limit-store',
        distPath: API_REDIS_RATE_LIMIT_STORE_DIST,
        requiredFunctions: ['createRedisRateLimitStore', 'createInspectedRedisRateLimitStore'],
      },
    ] as const;

    for (const target of serviceAndRouteTargets) {
      const probe = runFreshImportProbe(target.distPath, { instrumentSideEffects: true });
      for (const fnName of target.requiredFunctions) {
        expect(probe.exportedFunctions, `${target.label} missing ${fnName}`).toContain(fnName);
      }
      expect(
        matchesHeavyCompilerRuntime(probe.loadedUrls, probe.resolvedSpecifiers),
        `${target.label} loaded heavy compiler runtime`,
      ).toBe(false);
      expect(
        matchesParserChild(probe.loadedUrls, probe.resolvedSpecifiers),
        `${target.label} loaded parser-child`,
      ).toBe(false);
      expect(
        matchesWorkerOrRedisRuntime(probe.loadedUrls, probe.resolvedSpecifiers),
        `${target.label} unexpectedly loaded worker/ioredis/bullmq runtime: ${JSON.stringify(probe.loadedUrls)}`,
      ).toBe(false);
      expect(
        matchesProviderSdk(probe.loadedUrls, probe.resolvedSpecifiers),
        `${target.label} loaded provider SDK`,
      ).toBe(false);
      expect(
        matchesApiRuntimeOrServer(probe.loadedUrls, probe.resolvedSpecifiers),
        `${target.label} loaded risk-report-runtime or server`,
      ).toBe(false);
      expectZeroImportTimeSideEffects(probe, target.label);
    }

    // Probe the existing compiled ingestion enqueuer to derive its legitimate
    // @archon/worker, ioredis, and bullmq dependency set independently.
    const enqueuerProbe = runFreshImportProbe(API_INGESTION_ENQUEUER_DIST, {
      instrumentSideEffects: true,
    });
    expect(enqueuerProbe.exportedFunctions).toContain('createBullMqIngestionEnqueuer');
    expect(enqueuerProbe.exportedFunctions).toContain('createStubIngestionEnqueuer');
    expect(
      matchesHeavyCompilerRuntime(enqueuerProbe.loadedUrls, enqueuerProbe.resolvedSpecifiers),
    ).toBe(false);
    expect(matchesParserChild(enqueuerProbe.loadedUrls, enqueuerProbe.resolvedSpecifiers)).toBe(
      false,
    );
    expect(matchesProviderSdk(enqueuerProbe.loadedUrls, enqueuerProbe.resolvedSpecifiers)).toBe(
      false,
    );
    expect(
      matchesApiRuntimeOrServer(enqueuerProbe.loadedUrls, enqueuerProbe.resolvedSpecifiers),
      `Ingestion enqueuer must not import risk-report-runtime or server: ${JSON.stringify(enqueuerProbe.loadedUrls)}`,
    ).toBe(false);
    expectZeroImportTimeSideEffects(enqueuerProbe, 'apps/api/dist/queue/enqueuer.js');
    const enqueuerWorkerOrRedisDeps = collectWorkerOrRedisDependencyIdentities(enqueuerProbe);

    // Public API barrel intentionally re-exports createBullMqIngestionEnqueuer from ./queue/enqueuer.js,
    // but must NOT expand into risk-report-runtime, server composition, or any additional
    // @archon/worker, ioredis, or bullmq module identities beyond the enqueuer's dependency set.
    const apiIndexProbe = runFreshImportProbe(API_DIST_INDEX, { instrumentSideEffects: true });
    expect(apiIndexProbe.exportedKeys).toContain('API_SERVICE_INFO');
    expect(apiIndexProbe.exportedFunctions).toContain('buildApp');
    expect(apiIndexProbe.exportedFunctions).toContain('createBullMqIngestionEnqueuer');
    expect(
      matchesHeavyCompilerRuntime(apiIndexProbe.loadedUrls, apiIndexProbe.resolvedSpecifiers),
    ).toBe(false);
    expect(matchesParserChild(apiIndexProbe.loadedUrls, apiIndexProbe.resolvedSpecifiers)).toBe(
      false,
    );
    expect(matchesProviderSdk(apiIndexProbe.loadedUrls, apiIndexProbe.resolvedSpecifiers)).toBe(
      false,
    );
    expect(
      matchesApiRuntimeOrServer(apiIndexProbe.loadedUrls, apiIndexProbe.resolvedSpecifiers),
      `Public API barrel must not import risk-report-runtime or server: ${JSON.stringify(apiIndexProbe.loadedUrls)}`,
    ).toBe(false);
    const apiIndexWorkerOrRedisDeps = collectWorkerOrRedisDependencyIdentities(apiIndexProbe);
    const unexpectedApiIndexWorkerOrRedisDeps = [...apiIndexWorkerOrRedisDeps]
      .filter((identity) => !enqueuerWorkerOrRedisDeps.has(identity))
      .sort();
    expect(
      unexpectedApiIndexWorkerOrRedisDeps,
      `Public API barrel loaded unexpected @archon/worker, ioredis, or bullmq dependencies beyond apps/api/dist/queue/enqueuer.js: ${JSON.stringify(unexpectedApiIndexWorkerOrRedisDeps)}`,
    ).toEqual([]);
    expectZeroImportTimeSideEffects(apiIndexProbe, 'apps/api/dist/index.js');
  }, 25_000);

  it('imports compiled production composition (risk-report-runtime) and server entrypoints without starting services, network I/O, listeners, child processes, fetch, app-config env reads, compiler, parser-child, or provider SDKs', () => {
    // Positive control: prove ESM BOTH named imports and default imports trigger side-effect detectors,
    // and Archon app-config env keys are distinguished from third-party/runtime env keys (NODE_ENV, PGHOST).
    const sideEffectPositiveCode = [
      "import net, { createConnection, createServer } from 'node:net';",
      "import http, { request as httpRequest } from 'node:http';",
      "import cp, { fork, spawn, execFile } from 'node:child_process';",
      'export const envReads = [',
      '  process.env.DATABASE_URL,',
      '  process.env.REDIS_URL,',
      '  process.env.GITHUB_TOKEN,',
      '  process.env.GEMINI_API_KEY,',
      '  process.env.GEMINI_MODEL,',
      '  "WEB_ORIGIN" in process.env,',
      '  process.env.NODE_ENV,',
      '  process.env.PGHOST,',
      '];',
      'void globalThis.fetch("https://example.invalid").catch(() => undefined);',
      'try { createConnection(6379, "127.0.0.1"); } catch {}',
      'try { net.connect(6379, "127.0.0.1"); } catch {}',
      'try { httpRequest("http://127.0.0.1:4000"); } catch {}',
      'try { http.get("http://127.0.0.1:4000"); } catch {}',
      'try { createServer().listen(0, "127.0.0.1"); } catch {}',
      'try { net.createServer().listen(0, "127.0.0.1"); } catch {}',
      'try { fork("nonexistent.js"); } catch {}',
      'try { spawn("node", ["-v"]); } catch {}',
      'try { execFile("node", ["-v"]); } catch {}',
      'try { cp.execFileSync("node", ["-v"]); } catch {}',
      'try { cp.spawnSync("node", ["-v"]); } catch {}',
    ].join('\n');
    const posProbe = runFreshImportProbeUrl(
      `data:text/javascript;base64,${Buffer.from(sideEffectPositiveCode, 'utf8').toString('base64')}`,
      { instrumentSideEffects: true },
    );
    expect(posProbe.importTimeFetchCalls).toBe(1);
    expect(posProbe.readGeminiEnvKeys).toEqual(
      expect.arrayContaining(['GEMINI_API_KEY', 'GEMINI_MODEL']),
    );
    expect(posProbe.readAppConfigEnvKeys).toEqual(
      expect.arrayContaining([
        'DATABASE_URL',
        'REDIS_URL',
        'GITHUB_TOKEN',
        'GEMINI_API_KEY',
        'GEMINI_MODEL',
        'WEB_ORIGIN',
      ]),
    );
    expect(posProbe.readAppConfigEnvKeys).not.toContain('NODE_ENV');
    expect(posProbe.readAppConfigEnvKeys).not.toContain('PGHOST');
    expect(posProbe.importTimeNetworkCalls).toBe(4);
    expect(posProbe.importTimeListenCalls).toBe(2);
    expect(posProbe.importTimeChildProcessCalls).toBe(5);

    const compositionTargets = [
      {
        label: 'risk-report-runtime',
        distPath: API_RISK_REPORT_RUNTIME_DIST,
        requiredFunctions: ['createRiskReportProductionRuntime'],
      },
      {
        label: 'server',
        distPath: API_SERVER_DIST,
        requiredFunctions: ['startServer'],
      },
    ] as const;

    for (const target of compositionTargets) {
      const probe = runFreshImportProbe(target.distPath, { instrumentSideEffects: true });
      for (const fnName of target.requiredFunctions) {
        expect(probe.exportedFunctions, `${target.label} missing ${fnName}`).toContain(fnName);
      }
      expect(
        matchesHeavyCompilerRuntime(probe.loadedUrls, probe.resolvedSpecifiers),
        `${target.label} loaded heavy compiler runtime`,
      ).toBe(false);
      expect(
        matchesParserChild(probe.loadedUrls, probe.resolvedSpecifiers),
        `${target.label} loaded parser-child`,
      ).toBe(false);
      expect(
        matchesProviderSdk(probe.loadedUrls, probe.resolvedSpecifiers),
        `${target.label} loaded provider SDK`,
      ).toBe(false);
      expectZeroImportTimeSideEffects(probe, target.label);
    }
  }, 25_000);
});
