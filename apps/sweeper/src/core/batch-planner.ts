import type { PreparedBalance } from './adapter.js';

export interface BatchPlanOptions {
  readonly maxBatchSize: number;
  readonly maxBatchWeight?: bigint | undefined;
}

/**
 * Groups prepared balances into ordered batches respecting:
 * 1. Global / adapter `maxBatchSize` (e.g. 20 on EVM, 1 on Solana/Sui),
 * 2. Optional `maxBatchWeight` (e.g. 10_000_000n gas on EVM),
 * 3. Per-balance `maxBatchSize` bisection caps (a balance with `maxBatchSize = 1` runs solo
 *    without shrinking healthy batches).
 *
 * A single item whose weight exceeds `maxBatchWeight` still gets its own 1-item batch (for
 * example an EVM contract sweep between 10M and EIP-7825's 16.77M gas).
 */
export function planBatches<P extends PreparedBalance>(
  items: readonly P[],
  { maxBatchSize, maxBatchWeight }: BatchPlanOptions,
): P[][] {
  if (items.length === 0) return [];
  const cap = Math.max(1, maxBatchSize);
  if (cap === 1) return items.map((item) => [item]);

  const batches: P[][] = [];
  let remaining: P[] = [...items];

  while (remaining.length > 0) {
    const batch: P[] = [];
    let batchWeight = 0n;
    let batchLimit = cap;
    const deferred: P[] = [];

    for (const item of remaining) {
      const itemCap = item.balance.maxBatchSize ?? cap;
      const itemWeight = item.batchWeight ?? 0n;
      const nextLimit = Math.min(batchLimit, itemCap);

      if (batch.length === 0) {
        batch.push(item);
        batchWeight = itemWeight;
        batchLimit = nextLimit;
        continue;
      }

      // Never let a solo-isolated item shrink an already-started multi-item batch.
      if (itemCap === 1) {
        deferred.push(item);
        continue;
      }

      const fitsCount = batch.length + 1 <= nextLimit;
      const fitsWeight = maxBatchWeight === undefined || batchWeight + itemWeight <= maxBatchWeight;
      if (fitsCount && fitsWeight) {
        batch.push(item);
        batchWeight += itemWeight;
        batchLimit = nextLimit;
      } else {
        deferred.push(item);
      }
    }

    batches.push(batch);
    // Smallest deferred items go next so multiple large sweeps never block small ones twice.
    remaining = deferred.toSorted((a, b) =>
      compareBigInt(a.batchWeight ?? 0n, b.batchWeight ?? 0n),
    );
  }

  return batches;
}

function compareBigInt(a: bigint, b: bigint): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}
