import { defineConfig, mergeConfig } from 'vitest/config';
import base from './vitest.base.js';

export default mergeConfig(
  base,
  defineConfig({
    ssr: { resolve: { conditions: ['openapi', 'module', 'node', 'development|production'] } },
    test: {
      fileParallelism: false,
      include: [
        'libs/*/src/**/*.test.ts',
        'apps/*/src/**/*.test.ts',
        'src/**/*.test.ts',
        'tools/**/*.test.ts',
      ],
      testTimeout: 30_000,
      hookTimeout: 30_000,
    },
  }),
);
