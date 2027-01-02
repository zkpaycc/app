import { beforeEach, describe, expect, it } from 'vitest';
import type { BlockHeader } from './adapter.js';
import { KnownHeaders } from './known-headers.js';

const block = (number: bigint, fork: string, parentFork = fork): BlockHeader => ({
  number,
  hash: `${fork}${String(number)}`,
  parentNumber: number - 1n,
  parentHash: `${parentFork}${String(number - 1n)}`,
  time: new Date(0),
});

describe('KnownHeaders', () => {
  let headers: KnownHeaders;

  beforeEach(() => {
    headers = new KnownHeaders();
  });

  function rememberAll(from: bigint, to: bigint, fork = 'a'): void {
    for (let number = from; number <= to; number += 1n) headers.remember(block(number, fork));
  }

  it('has nothing against blocks that are built on each other, in any order', () => {
    for (const number of [3n, 1n, 2n]) {
      headers.remember(block(number, 'a'));
      expect(headers.isReplaced(block(number, 'a'))).toBe(false);
      expect(headers.isParentReplaced(block(number, 'a'))).toBe(false);
    }
  });

  it('knows a block as replaced once a block on top of it names another parent', () => {
    headers.remember(block(3n, 'b'));

    expect(headers.isReplaced(block(2n, 'a'))).toBe(true);
    expect(headers.isReplaced(block(2n, 'b'))).toBe(false);
  });

  it('knows that a parent was replaced, down to the block where the forks meet', () => {
    rememberAll(1n, 1_000n);

    expect(headers.isParentReplaced(block(1_001n, 'b'))).toBe(true);
    expect(headers.isParentReplaced(block(500n, 'b'))).toBe(true);
    expect(headers.isParentReplaced(block(499n, 'b', 'a'))).toBe(false);
  });

  it('takes a block that is built on the one that was read last at a height', () => {
    headers.remember(block(1n, 'a'));
    headers.remember(block(1n, 'b'));

    expect(headers.isParentReplaced(block(2n, 'a'))).toBe(true);
    expect(headers.isParentReplaced(block(2n, 'b'))).toBe(false);
  });

  it('forgets what it read long ago, also after a height far above the chain', () => {
    headers.remember(block(1_000_000n, 'b'));
    rememberAll(1n, 20_000n);

    expect(headers.isParentReplaced(block(1_000_001n, 'a'))).toBe(false);
    expect(headers.isParentReplaced(block(2n, 'b'))).toBe(true);

    rememberAll(20_001n, 20_001n);

    expect(headers.isParentReplaced(block(2n, 'b'))).toBe(false);
    expect(headers.isReplaced(block(0n, 'b'))).toBe(false);
  });
});
