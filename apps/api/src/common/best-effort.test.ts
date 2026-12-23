import { describe, expect, it } from 'vitest';
import { bestEffort } from './best-effort.js';

describe('bestEffort', () => {
  it('waits for the work to finish', async () => {
    let finished = false;
    await bestEffort('slow_write', async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      finished = true;
    });
    expect(finished).toBe(true);
  });

  it('swallows a rejected promise', async () => {
    await expect(
      bestEffort('failing_write', () => Promise.reject(new Error('redis down'))),
    ).resolves.toBeUndefined();
  });

  it('swallows a synchronous throw', async () => {
    await expect(
      bestEffort('throwing_write', () => {
        throw new Error('bad input');
      }),
    ).resolves.toBeUndefined();
  });

  it('gives up on work that never finishes', async () => {
    const startedAt = Date.now();
    await bestEffort('hanging_write', () => new Promise(() => {}), 50);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });
});
