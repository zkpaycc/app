import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: './test/containers.ts',
    fileParallelism: false,
    include: ['test/fork/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
