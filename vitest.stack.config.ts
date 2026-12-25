import { defineConfig, mergeConfig } from 'vitest/config';
import base from './vitest.base.js';

export default mergeConfig(
  base,
  defineConfig({
    test: {
      include: ['test/stack/**/*.test.ts'],
      globalSetup: './test/stack/setup.ts',
      fileParallelism: false,
      testTimeout: 120_000,
      hookTimeout: 120_000,
    },
  }),
);
