import { beforeEach, describe, expect, it } from 'vitest';
import { RereadQueue } from './reread-queue.js';

describe('RereadQueue', () => {
  let queue: RereadQueue;

  beforeEach(() => {
    queue = new RereadQueue();
  });

  it('offers an added block at once, until it is read', () => {
    queue.add(7n, 1_000);
    expect(queue.due(1_000, 10)).toEqual([7n]);

    queue.succeeded(7n);
    expect(queue.due(1_000, 10)).toEqual([]);
  });

  it('waits longer after each failure and gives up after five more tries', () => {
    let now = 0;
    const waits: number[] = [];
    while (queue.failed(7n, now)) {
      const failedAt = now;
      while (queue.due(now, 10).length === 0) now += 1_000;
      waits.push(now - failedAt);
    }
    expect(waits).toEqual([2_000, 6_000, 18_000, 54_000, 162_000]);
    expect(queue.due(Infinity, 10)).toEqual([]);
  });

  it('keeps the wait of a block that is added again', () => {
    queue.failed(7n, 0);
    queue.add(7n, 0);
    expect(queue.due(1_999, 10)).toEqual([]);
  });

  it('offers no more blocks than asked for', () => {
    for (const height of [1n, 2n, 3n]) queue.add(height, 0);
    expect(queue.due(0, 2)).toEqual([1n, 2n]);
  });
});
