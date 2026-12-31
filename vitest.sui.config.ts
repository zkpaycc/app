import { defineConfig, mergeConfig } from 'vitest/config';
import base from './vitest.base.js';

export default mergeConfig(
  base,
  defineConfig({
    test: {
      globalSetup: ['./test/containers.ts', './test/sui/global-setup.ts'],
      fileParallelism: false,
      include: ['test/sui/**/*.test.ts'],
      testTimeout: 60_000,
      hookTimeout: 60_000,
    },
  }),
);
