import { builtinModules } from 'node:module';
import eslintReact from '@eslint-react/eslint-plugin';
import js from '@eslint/js';
import nextPlugin from '@next/eslint-plugin-next';
import { defineConfig, globalIgnores } from 'eslint/config';
import eslintConfigPrettier from 'eslint-config-prettier/flat';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

export default defineConfig([
  globalIgnores([
    '**/dist/**',
    '**/node_modules/**',
    '**/coverage/**',
    '**/.next/**',
    '**/.vitest/**',
    '**/playwright-report/**',
    '**/test-results/**',
    'packages/db/drizzle/**',
    'apps/web/next-env.d.ts',
  ]),

  {
    name: 'archon/js-configs',
    files: ['**/*.{js,mjs,cjs}'],
    extends: [js.configs.recommended],
  },

  {
    name: 'archon/ts-configs',
    files: ['**/*.config.{ts,mts,cts}'],
    extends: [js.configs.recommended, tseslint.configs.recommended],
  },

  {
    name: 'archon/workspace-ts-strict',
    files: ['apps/**/*.{ts,tsx}', 'packages/**/*.{ts,tsx}', 'scripts/**/*.ts'],
    ignores: ['**/*.config.{ts,mts,cts}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.strictTypeChecked,
      tseslint.configs.stylisticTypeChecked,
    ],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/restrict-template-expressions': [
        'error',
        { allowNumber: true, allowBoolean: true },
      ],
    },
  },

  {
    name: 'archon/web-react-next',
    files: ['apps/web/src/**/*.{ts,tsx}'],
    extends: [
      nextPlugin.configs['core-web-vitals'],
      reactHooks.configs.flat.recommended,
      eslintReact.configs['recommended-type-checked'],
    ],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    settings: {
      next: {
        rootDir: 'apps/web',
      },
    },
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@archon/shared',
              message:
                'Import browser-safe contracts from "@archon/shared/browser" in frontend code.',
            },
            {
              name: '@archon/db',
              message: 'Frontend code must not import database modules.',
            },
            {
              name: '@archon/core',
              message: 'Frontend code must not import static-analysis core modules.',
            },
            {
              name: '@archon/worker',
              message: 'Frontend code must not import worker modules.',
            },
            {
              name: '@archon/api',
              message: 'Frontend code must not import backend API modules.',
            },
            {
              name: 'dotenv',
              message: 'Frontend code must not import server environment loaders.',
            },
            {
              name: 'pino',
              message: 'Frontend code must not import server logging libraries.',
            },
            ...builtinModules.map((name) => ({
              name,
              message: 'Frontend code must not import Node.js built-in modules.',
            })),
          ],
          patterns: [
            {
              regex: '^node:',
              message: 'Frontend code must not import Node.js built-in modules.',
            },
            {
              regex: '^@archon/(?!shared/browser$)',
              message: 'Only "@archon/shared/browser" may be imported from Archon workspaces.',
            },
            {
              regex: '^(?:dotenv|pino|pg|drizzle-orm|ioredis|bullmq|ts-morph|typescript)(?:/|$)',
              message: 'Frontend code must not import backend runtime dependencies.',
            },
            {
              regex: '^(?:\\.\\.?/)+(?:packages/|apps/(?:api|worker)/|(?:api|worker)/)',
              message: 'Frontend code must not import backend workspaces by relative path.',
            },
          ],
        },
      ],
    },
  },

  {
    name: 'archon/web-e2e',
    files: ['apps/web/e2e/**/*.ts', 'apps/web/playwright.config.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@archon/shared',
              message: 'Import browser-safe contracts from "@archon/shared/browser" in E2E tests.',
            },
            {
              name: '@archon/db',
              message: 'Frontend E2E tests must not import database modules.',
            },
            {
              name: '@archon/core',
              message: 'Frontend E2E tests must not import static-analysis core modules.',
            },
            {
              name: '@archon/worker',
              message: 'Frontend E2E tests must not import worker modules.',
            },
            {
              name: '@archon/api',
              message: 'Frontend E2E tests must not import backend API modules.',
            },
            {
              name: 'dotenv',
              message: 'Frontend E2E tests must not import server environment loaders.',
            },
            {
              name: 'pino',
              message: 'Frontend E2E tests must not import server logging libraries.',
            },
          ],
          patterns: [
            {
              regex: '^@archon/(?!shared/browser$)',
              message: 'Only "@archon/shared/browser" may be imported from Archon workspaces.',
            },
            {
              regex: '^(?:dotenv|pino|pg|drizzle-orm|ioredis|bullmq|ts-morph|typescript)(?:/|$)',
              message: 'Frontend E2E tests must not import backend runtime dependencies.',
            },
            {
              regex: '^(?:\\.\\.?/)+(?:packages/|apps/(?:api|worker)/|(?:api|worker)/)',
              message: 'Frontend E2E tests must not import backend workspaces by relative path.',
            },
          ],
        },
      ],
    },
  },

  eslintConfigPrettier,
]);
