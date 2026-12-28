import { defineConfig } from 'vitest/config';
import base from './vitest.base.js';

const UNIT_TESTS = [
  'libs/domain/src/**/*.test.ts',
  'libs/signing/src/**/*.test.ts',
  'libs/chain/src/**/*.test.ts',
  'libs/http/src/**/*.test.ts',
  'tools/**/*.test.ts',
];

export default defineConfig({
  ...(base.resolve !== undefined ? { resolve: base.resolve } : {}),
  ssr: { resolve: { conditions: ['openapi', 'module', 'node', 'development|production'] } },
  test: {
    exclude: ['**/node_modules/**', '**/dist/**'],
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          fileParallelism: true,
          include: UNIT_TESTS,
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          fileParallelism: false,
          ...(base.test?.globalSetup !== undefined ? { globalSetup: base.test.globalSetup } : {}),
          include: [
            'libs/*/src/**/*.test.ts',
            'apps/*/src/**/*.test.ts',
            'src/**/*.test.ts',
            'tools/**/*.test.ts',
          ],
          exclude: [...UNIT_TESTS, '**/node_modules/**', '**/dist/**'],
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
    ],
  },
});
