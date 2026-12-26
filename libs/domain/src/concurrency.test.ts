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

  it('starts nothing after a failure', async () => {
    const started: string[] = [];
    const work = mapConcurrently(['refused', 'taken', 'next'], 2, async (item) => {
      started.push(item);
      await Promise.resolve();
      if (item === 'refused') throw new Error(item);
    });

    await expect(work).rejects.toThrow('refused');
    expect(started).toEqual(['refused', 'taken']);
  });

  it('fails with the first failure, once the items under way are done', async () => {
    const done: number[] = [];
    const work = mapConcurrently([10, 5, 1], 3, async (delay) => {
      await wait(delay);
      done.push(delay);
      if (delay < 10) throw new Error(`refused after ${String(delay)} ms`);
    });

    await expect(work).rejects.toThrow('refused after 1 ms');
    expect(done).toEqual([1, 5, 10]);
  });
});
