import { randomBytes } from 'node:crypto';
import { getAddress, toHex, zeroAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import type { DueBalance } from '../sweep-store.js';
import { gasLimitOf, planBatch, type SweepItem } from './evm-batch.js';

const MOST_OF_A_BATCH = 10_000_000n;
const MOST_OF_A_TRANSACTION = 16_777_216n;
const OVERHEAD = 400_000n;

function itemOf(gasLimit: bigint): SweepItem {
  const digest = randomBytes(32);
  return {
    balance: { digest, asset: 'eip155:1/slip44:60' } as DueBalance,
    call: {
      destination: getAddress(toHex(randomBytes(20))),
      digest: toHex(digest),
      assets: [zeroAddress],
      gasLimit,
    },
  };
}

const itemsOf = (count: number, gasLimit: bigint): SweepItem[] =>
  Array.from({ length: count }, () => itemOf(gasLimit));

const sumOf = (items: readonly SweepItem[]): bigint =>
  items.reduce((sum, { call }) => sum + call.gasLimit, 0n);

/** Lets every sweep burn all it may, and tells whether each one still got its whole limit. */
function eachGetsItsLimit(items: readonly SweepItem[]): boolean {
  let left = gasLimitOf(items, OVERHEAD) - OVERHEAD;
  return items.every(({ call: { gasLimit } }) => {
    const mostThatACallPassesOn = (left * 63n) / 64n;
    left -= gasLimit;
    return mostThatACallPassesOn >= gasLimit;
  });
}

describe('gasLimitOf', () => {
  it.each([
    ['one sweep that needs a lot', itemsOf(1, 12_000_000n)],
    ['many sweeps', itemsOf(50, 160_000n)],
    ['a large sweep behind small ones', [...itemsOf(20, 80_000n), itemOf(6_000_000n)]],
    ['a large sweep before a small one', [itemOf(9_000_000n), itemOf(80_000n)]],
  ])('is enough for %s when every one before it burns all its gas', (_, items) => {
    expect(eachGetsItsLimit(items)).toBe(true);
  });

  it('stays below what one transaction may use', () => {
    expect(gasLimitOf([itemOf(MOST_OF_A_TRANSACTION)], 0n)).toBe(MOST_OF_A_TRANSACTION);
  });
});

describe('planBatch', () => {
  it('sweeps in one transaction what has room in it', () => {
    const items = itemsOf(50, 160_000n);
    expect(planBatch(items)).toEqual({ batch: items, left: [] });
  });

  it('fills a transaction with those that have waited longest', () => {
    const items = itemsOf(50, 675_000n);
    const { batch, left } = planBatch(items);

    expect([...batch, ...left]).toEqual(items);
    expect(sumOf(batch)).toBeLessThanOrEqual(MOST_OF_A_BATCH);
    expect(sumOf(items.slice(0, batch.length + 1))).toBeGreaterThan(MOST_OF_A_BATCH);
  });

  it('passes over a sweep that has no room, for later ones that have', () => {
    const [first, large, last] = [itemOf(160_000n), itemOf(12_000_000n), itemOf(160_000n)];
    expect(planBatch([first, large, last])).toEqual({ batch: [first, last], left: [large] });
  });

  it('sweeps alone what is too large for a batch, and lets the smallest go next', () => {
    const [first, large, larger] = [itemOf(12_000_000n), itemOf(11_000_000n), itemOf(13_000_000n)];
    const small = itemOf(160_000n);
    expect(planBatch([first, larger, large, small])).toEqual({
      batch: [first],
      left: [small, large, larger],
    });
  });
});
