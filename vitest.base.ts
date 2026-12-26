import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

function sourceIn(folder: 'apps' | 'libs'): string {
  return fileURLToPath(new URL(`${folder}/$1/src/index.ts`, import.meta.url));
}

/** What all suites share. They run the source of every package, so an old build cannot hide a change. */
export default defineConfig({
  resolve: {
    alias: [
      { find: /^@app\/(api|monitor|relay|sweeper)$/, replacement: sourceIn('apps') },
      { find: /^@app\/(.+)$/, replacement: sourceIn('libs') },
    ],
  },
  test: {
    globalSetup: './test/containers.ts',
    exclude: ['**/node_modules/**', '**/dist/**'],
  },
});
