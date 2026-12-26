import { setTimeout as wait } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { mapConcurrently } from './concurrency.js';

describe('mapConcurrently', () => {
  it('returns the results in the order of the items', async () => {
    const results = await mapConcurrently([20, 5, 10], 3, async (delay) => {
      await wait(delay);
      return delay * 2;
    });

    expect(results).toEqual([40, 10, 20]);
  });

  it('never works on more items at once than the limit', async () => {
    let running = 0;
    let most = 0;
    await mapConcurrently([1, 2, 3, 4, 5, 6, 7], 3, async () => {
      running += 1;
      most = Math.max(most, running);
      await wait(1);
      running -= 1;
    });

    expect(most).toBe(3);
  });

  it('starts nothing after a failure, and fails once the items under way are done', async () => {
    const started: number[] = [];
    const finished: number[] = [];
    const work = mapConcurrently([10, 1, 5, 5], 2, async (delay) => {
      started.push(delay);
      await wait(delay);
      if (delay === 1) throw new Error('refused');
      finished.push(delay);
    });

    await expect(work).rejects.toThrow('refused');
    expect(started).toEqual([10, 1]);
    expect(finished).toEqual([10]);
  });
});
