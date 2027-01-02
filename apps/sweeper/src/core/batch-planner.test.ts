import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { PreparedItem, TransferItem } from './adapter.js';
import { partitionForBatching, planBatches } from './batch-planner.js';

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
    batchWeight,
  };
}

function transferOf(
  label: string,
  asset: string,
  destinationHex: string,
  options: {
    readonly attempts?: number;
    readonly maxBatchSize?: number | null;
    readonly partition?: string;
  } = {},
): TransferItem & { readonly label: string; readonly partition?: string } {
  return {
    label,
    ...(options.partition === undefined ? {} : { partition: options.partition }),
    digest: randomBytes(32),
    asset,
    threshold: 1n,
    idBytes: randomBytes(52),
    depositAddress: '0xdeposit',
    destination: Buffer.from(destinationHex.padStart(40, '0'), 'hex'),
    attempts: options.attempts ?? 0,
    lastError: null,
    maxBatchSize: options.maxBatchSize ?? null,
  };
}

describe('partitionForBatching', () => {
  const labels = (tiers: readonly (readonly { readonly label: string }[])[]): string[][] =>
    tiers.map((tier) => tier.map(({ label }) => label));

  it('separates fresh, retry, bisecting, and solo tiers and groups oldest-first without hex bias', () => {
    const items = [
      transferOf('fresh-ff-1', 'TOK_B', 'ff'),
      transferOf('solo-1', 'TOK_B', 'ff', { maxBatchSize: 1 }),
      transferOf('retry-aa-1', 'TOK_A', 'aa', { attempts: 1 }),
      transferOf('bisect-1', 'TOK_B', 'ff', { maxBatchSize: 5 }),
      transferOf('fresh-00-1', 'TOK_A', '00'),
      transferOf('fresh-01-1', 'TOK_B', '01'),
      transferOf('retry-bb-1', 'TOK_B', 'bb', { attempts: 2 }),
      transferOf('fresh-ff-2', 'TOK_B', 'ff'),
      transferOf('fresh-00-2', 'TOK_A', '00'),
      transferOf('retry-aa-2', 'TOK_A', 'aa', { attempts: 1 }),
      transferOf('bisect-2', 'TOK_A', '00', { maxBatchSize: 10 }),
      transferOf('solo-2', 'TOK_A', '00', { maxBatchSize: 1 }),
    ];

    const tiers = partitionForBatching(items, (i) => i, {
      maxBatchSize: 20,
      groupKey: (item) => [item.asset, item.destination.toString('hex')],
    });

    expect(labels(tiers)).toEqual([
      ['fresh-ff-1', 'fresh-ff-2', 'fresh-01-1', 'fresh-00-1', 'fresh-00-2'],
      ['retry-aa-1', 'retry-aa-2', 'retry-bb-1'],
      ['bisect-1', 'bisect-2'],
      ['solo-1', 'solo-2'],
    ]);
  });

  it('keeps 15 fresh and 3 retry items in separate batches even when maxBatchSize is 20', () => {
    const items = [
      ...Array.from({ length: 15 }, (_, i) => transferOf(`f${String(i)}`, 'TOK_A', 'aa')),
      ...Array.from({ length: 3 }, (_, i) =>
        transferOf(`r${String(i)}`, 'TOK_A', 'aa', { attempts: 1 }),
      ),
    ];

    const tiers = partitionForBatching(items, (i) => i, {
      maxBatchSize: 20,
      groupKey: (item) => [item.asset, item.destination.toString('hex')],
    });

    expect(tiers.map((tier) => tier.length)).toEqual([15, 3]);
    expect(tiers[0]?.every((item) => item.attempts === 0)).toBe(true);
    expect(tiers[1]?.every((item) => item.attempts === 1)).toBe(true);
  });

  it('supports single-level keys and preserves FIFO when groupKey is omitted', () => {
    const items = [
      transferOf('b1', 'TOK_B', '02'),
      transferOf('a1', 'TOK_A', '01'),
      transferOf('b2', 'TOK_B', '01'),
    ];

    expect(
      labels(
        partitionForBatching(items, (i) => i, {
          maxBatchSize: 20,
          groupKey: (item) => [item.asset],
        }),
      ),
    ).toEqual([['b1', 'b2', 'a1']]);

    expect(labels(partitionForBatching(items, (i) => i, { maxBatchSize: 20 }))).toEqual([
      ['b1', 'a1', 'b2'],
    ]);
  });

  it('separates items with different partitionKey even in the same tier and asset', () => {
    const items = [
      transferOf('r0-a', 'SUI', '01', { partition: 'reg0' }),
      transferOf('r1-a', 'SUI', '01', { partition: 'reg1' }),
      transferOf('r0-b', 'SUI', '02', { partition: 'reg0' }),
      transferOf('r1-b', 'SUI', '02', { partition: 'reg1', attempts: 1 }),
    ];

    const tiers = partitionForBatching(items, (i) => i, {
      maxBatchSize: 20,
      groupKey: (i) => [i.asset],
      partitionKey: (i) => (i as { readonly partition?: string }).partition ?? '',
    });

    expect(labels(tiers)).toEqual([['r0-a', 'r0-b'], ['r1-a'], ['r1-b']]);
  });

  it('leaves a single item or maxBatchSize=1 untouched', () => {
    const single = [transferOf('only', 'TOK_A', '01')];
    expect(
      partitionForBatching(single, (i) => i, { maxBatchSize: 20, groupKey: (i) => [i.asset] }),
    ).toEqual([single]);
    const two = [transferOf('b', 'TOK_B', '02'), transferOf('a', 'TOK_A', '01')];
    expect(
      partitionForBatching(two, (i) => i, { maxBatchSize: 1, groupKey: (i) => [i.asset] }),
    ).toEqual([two]);
  });
});

describe('planBatches', () => {
  it('makes batches of 20 at most', () => {
    const items = Array.from({ length: 55 }, () => itemOf(160_000n));
    const batches = planBatches(items, { maxBatchSize: 20, maxBatchWeight: 10_000_000n });

    expect(batches.map((b) => b.length)).toEqual([20, 20, 15]);
    expect(batches.flat()).toEqual(items);
  });

  it('always emits 1-item batches when maxBatchSize is 1 (Solana)', () => {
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

  it('never mixes items with different partitionKey in the same planned batch', () => {
    const a = { ...itemOf(10n), item: { ...itemOf(10n).item, depositAddress: 'reg0' } };
    const b = { ...itemOf(10n), item: { ...itemOf(10n).item, depositAddress: 'reg1' } };
    const c = { ...itemOf(10n), item: { ...itemOf(10n).item, depositAddress: 'reg0' } };

    const batches = planBatches([a, b, c], {
      maxBatchSize: 20,
      partitionKey: (item) => item.depositAddress,
    });

    expect(batches).toEqual([[a, c], [b]]);
  });
});
