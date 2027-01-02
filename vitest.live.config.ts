import { defineConfig, mergeConfig } from 'vitest/config';
import base from './vitest.base.js';

export default mergeConfig(
  base,
  defineConfig({
    test: {
      include: ['test/live/**/*.test.ts'],
      testTimeout: 180_000,
      hookTimeout: 60_000,
    },
  }),
);
