import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_SRC_DIR = path.resolve(ROOT_DIR, 'apps/web/src');
const WEB_TEST_SETUP = path.resolve(ROOT_DIR, 'apps/web/src/test/setup.ts');

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'backend',
          environment: 'node',
          include: [
            'packages/**/src/**/*.test.ts',
            'apps/**/src/**/*.test.ts',
            'scripts/**/*.test.ts',
          ],
          exclude: [
            '**/dist/**',
            '**/node_modules/**',
            '**/.next/**',
            '**/coverage/**',
            '**/*.integration.test.ts',
            'apps/web/**',
          ],
        },
      },
      {
        plugins: [react()],
        resolve: {
          alias: {
            '@': WEB_SRC_DIR,
          },
        },
        test: {
          name: 'web',
          environment: 'jsdom',
          include: ['apps/web/src/**/*.test.{ts,tsx}'],
          exclude: [
            '**/dist/**',
            '**/node_modules/**',
            '**/.next/**',
            '**/coverage/**',
            '**/*.integration.test.{ts,tsx}',
            'apps/web/e2e/**',
          ],
          setupFiles: [WEB_TEST_SETUP],
        },
      },
    ],
  },
});
