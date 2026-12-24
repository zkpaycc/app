import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: './test/containers.ts',
    fileParallelism: false,
    include: [
      'libs/*/src/**/*.test.ts',
      'apps/*/src/**/*.test.ts',
      'src/**/*.test.ts',
      'tools/**/*.test.ts',
    ],
    exclude: ['**/node_modules/**', '**/dist/**'],
    testTimeout: 30_000,
  },
});
