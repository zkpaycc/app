import { beforeEach, describe, expect, it } from 'vitest';
import type { BlockHeader } from './families/adapter.js';
import { ForkTracker } from './fork-tracker.js';

const block = (number: bigint, fork: string, parentFork = fork): BlockHeader => ({
  number,
  hash: `${fork}${String(number)}`,
  parentNumber: number - 1n,
  parentHash: `${parentFork}${String(number - 1n)}`,
  time: new Date(0),
});

describe('ForkTracker', () => {
  let forks: ForkTracker;

  beforeEach(() => {
    forks = new ForkTracker();
  });

  it('accepts blocks that are built on each other, in any order', () => {
    for (const number of [3n, 1n, 2n]) {
      expect(forks.isReplaced(block(number, 'a'))).toBe(false);
      expect(forks.add(block(number, 'a'))).toBe(false);
    }
  });

  it('tells that a parent was replaced, down to the block where the forks meet', () => {
    for (const number of [1n, 2n, 3n]) forks.add(block(number, 'a'));

    expect(forks.add(block(4n, 'b'))).toBe(true);
    expect(forks.add(block(3n, 'b'))).toBe(true);
    expect(forks.add(block(2n, 'b', 'a'))).toBe(false);
  });

  it('refuses the old block once its child was read', () => {
    forks.add(block(3n, 'b'));

    expect(forks.isReplaced(block(2n, 'a'))).toBe(true);
    expect(forks.isReplaced(block(2n, 'b'))).toBe(false);
  });

  it('forgets blocks that are too old to be replaced', () => {
    forks.add(block(3n, 'b'));
    forks.add(block(1_000n, 'b'));

    expect(forks.isReplaced(block(2n, 'a'))).toBe(false);
  });
});
