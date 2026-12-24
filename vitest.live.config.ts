import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: './test/containers.ts',
    include: ['test/live/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    testTimeout: 90_000,
    hookTimeout: 60_000,
  },
});
