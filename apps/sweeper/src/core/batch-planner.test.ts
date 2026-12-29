import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { PreparedItem } from './adapter.js';
import { planBatches } from './batch-planner.js';

function itemOf(batchWeight: bigint, maxBatchSize: number | null = null): PreparedItem {
  const digest = randomBytes(32);
  return {
    item: {
      digest,
      asset: 'eip155:1/slip44:60',
      threshold: 1n,
      idBytes: randomBytes(52),
      depositAddress: '0xdeposit',
      destination: randomBytes(20),
      attempts: 0,
      lastError: null,
      maxBatchSize,
    },
    onChainAmount: 1_000_000n,
    estimatedCostNative: 1_000n,
    maxFeeNative: 2_000n,
    batchWeight,
  };
}

describe('planBatches', () => {
  it('makes batches of 20 at most', () => {
    const items = Array.from({ length: 55 }, () => itemOf(160_000n));
    const batches = planBatches(items, { maxBatchSize: 20, maxBatchWeight: 10_000_000n });

    expect(batches.map((b) => b.length)).toEqual([20, 20, 15]);
    expect(batches.flat()).toEqual(items);
  });

  it('always emits 1-item batches when maxBatchSize is 1 (Solana/Sui)', () => {
    const items = Array.from({ length: 5 }, () => itemOf(100n));
    const batches = planBatches(items, { maxBatchSize: 1 });

    expect(batches).toEqual(items.map((item) => [item]));
  });

  it('respects maxBatchWeight and lets smaller sweeps pass over a large one', () => {
    const first = itemOf(160_000n);
    const large = itemOf(12_000_000n);
    const last = itemOf(160_000n);

    const batches = planBatches([first, large, last], {
      maxBatchSize: 20,
      maxBatchWeight: 10_000_000n,
    });

    expect(batches).toEqual([[first, last], [large]]);
  });

  it('gives a balance that is too heavy for a batch one of its own', () => {
    const first = itemOf(12_000_000n);
    const larger = itemOf(13_000_000n);
    const large = itemOf(11_000_000n);
    const small = itemOf(160_000n);

    const batches = planBatches([first, larger, large, small], {
      maxBatchSize: 20,
      maxBatchWeight: 10_000_000n,
    });

    expect(batches).toEqual([[first], [small], [large], [larger]]);
  });

  it('sweeps balances with a batch size of 1 alone and fills the other batches', () => {
    const a = itemOf(160_000n);
    const solo = itemOf(160_000n, 1);
    const b = itemOf(160_000n);
    const c = itemOf(160_000n);

    const batches = planBatches([a, solo, b, c], {
      maxBatchSize: 20,
      maxBatchWeight: 10_000_000n,
    });

    expect(batches).toEqual([[a, b, c], [solo]]);
  });

  it('keeps to the smaller batch size of a balance whose batch was split', () => {
    const items = Array.from({ length: 12 }, () => itemOf(160_000n, 5));
    const batches = planBatches(items, { maxBatchSize: 20, maxBatchWeight: 10_000_000n });

    expect(batches.map((b) => b.length)).toEqual([5, 5, 2]);
  });
});
