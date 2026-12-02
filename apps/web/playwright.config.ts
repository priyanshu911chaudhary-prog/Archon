import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';
import { parsePublicEnv } from './src/lib/env.ts';

const WEB_DIR = path.dirname(fileURLToPath(import.meta.url));
const SMOKE_HOST = '127.0.0.1';
const DEFAULT_SMOKE_PORT = 3100;

function resolveSmokePort(rawPort: string | undefined): number {
  if (rawPort === undefined || rawPort.trim() === '') {
    return DEFAULT_SMOKE_PORT;
  }
  const trimmed = rawPort.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new RangeError('ARCHON_SMOKE_PORT must be an integer between 1024 and 65535.');
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1024 || parsed > 65535) {
    throw new RangeError('ARCHON_SMOKE_PORT must be an integer between 1024 and 65535.');
  }
  return parsed;
}

/**
 * Explicit environment overrides passed to Playwright's `webServer.env`.
 *
 * Note: Playwright merges `webServer.env` with the inherited parent `process.env`.
 * This object therefore supplies explicit production/port/origin overrides ONLY and does
 * NOT establish an environment allowlist or guarantee secret isolation on its own.
 * True secret isolation requires invoking the build and Playwright from a sanitized child
 * environment without `.env` files.
 */
function buildServerEnvOverrides(port: number, apiBaseUrl: string): Record<string, string> {
  return {
    NODE_ENV: 'production',
    NEXT_TELEMETRY_DISABLED: '1',
    HOSTNAME: SMOKE_HOST,
    PORT: String(port),
    NEXT_PUBLIC_API_BASE_URL: apiBaseUrl,
  };
}

const smokePort = resolveSmokePort(process.env.ARCHON_SMOKE_PORT);
const explicitApiBaseUrl = parsePublicEnv(process.env.NEXT_PUBLIC_API_BASE_URL).apiBaseUrl;
const baseURL = `http://${SMOKE_HOST}:${String(smokePort)}`;

export default defineConfig({
  testDir: './e2e',
  testMatch: /.*\.spec\.ts/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 30_000,
  expect: {
    timeout: 10_000,
  },
  outputDir: './test-results',
  reporter: [['list'], ['html', { open: 'never', outputFolder: './playwright-report' }]],
  use: {
    baseURL,
    serviceWorkers: 'block',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
      },
    },
  ],
  webServer: {
    command: `npm exec --no -- next start --hostname ${SMOKE_HOST} --port ${String(smokePort)}`,
    cwd: WEB_DIR,
    url: baseURL,
    reuseExistingServer: false,
    timeout: 60_000,
    stdout: 'pipe',
    stderr: 'pipe',
    env: buildServerEnvOverrides(smokePort, explicitApiBaseUrl),
  },
});
