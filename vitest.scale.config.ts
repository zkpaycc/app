import { defineConfig, mergeConfig } from 'vitest/config';
import base from './vitest.base.js';

export default mergeConfig(
  base,
  defineConfig({
    test: {
      globalSetup: './test/scale/setup.ts',
      fileParallelism: false,
      benchmark: { include: ['test/scale/**/*.bench.ts'] },
      reporters: ['verbose'],
      testTimeout: 120_000,
      hookTimeout: 120_000,
    },
  }),
);
