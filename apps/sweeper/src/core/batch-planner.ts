import type { PreparedItem, TransferItem } from './adapter.js';

export interface BatchOrderOptions {
  readonly maxBatchSize: number;
  readonly groupKey?: ((item: TransferItem) => readonly string[]) | undefined;
  readonly partitionKey?: ((item: TransferItem) => string) | undefined;
}

export interface BatchPlanOptions {
  readonly maxBatchSize: number;
  readonly maxBatchWeight?: bigint | undefined;
  readonly partitionKey?: ((item: TransferItem) => string) | undefined;
}

/**
 * Partitions items into strict isolation tiers (`fresh`, `retry`, `bisecting`, `solo`) so retries,
 * bisecting items, and solo items never share a batch with fresh items. Within `fresh` and `retry`,
 * recursively co-locates items sharing `groupKey` prefixes in first-seen order so the group
 * containing the oldest waiting item always goes first.
 */
export function partitionForBatching<T>(
  items: readonly T[],
  itemOf: (entry: T) => TransferItem,
  { maxBatchSize, groupKey, partitionKey }: BatchOrderOptions,
): T[][] {
  if (items.length === 0) return [];
  if (maxBatchSize <= 1 || items.length === 1) return [[...items]];

  const fresh: T[] = [];
  const retry: T[] = [];
  const bisecting: T[] = [];
  const solo: T[] = [];

  for (const entry of items) {
    const item = itemOf(entry);
    if (item.maxBatchSize === 1) solo.push(entry);
    else if (item.maxBatchSize !== null && item.maxBatchSize < maxBatchSize) bisecting.push(entry);
    else if (item.attempts > 0) retry.push(entry);
    else fresh.push(entry);
  }

  const group = (tier: readonly T[]): T[] =>
    groupKey === undefined ? [...tier] : groupFirstSeen(tier, (e) => groupKey(itemOf(e)), 0);

  const partition = (tier: readonly T[], applyGroup: boolean): T[][] => {
    if (tier.length === 0) return [];
    if (partitionKey === undefined) return [applyGroup ? group(tier) : [...tier]];
    const buckets = new Map<string, T[]>();
    for (const entry of tier) {
      const key = partitionKey(itemOf(entry));
      let bucket = buckets.get(key);
      if (bucket === undefined) {
        bucket = [];
        buckets.set(key, bucket);
      }
      bucket.push(entry);
    }
    return [...buckets.values()].map((bucket) => (applyGroup ? group(bucket) : bucket));
  };

  return [
    ...partition(fresh, true),
    ...partition(retry, true),
    ...partition(bisecting, false),
    ...(solo.length > 0 ? [solo] : []),
  ];
}

function groupFirstSeen<T>(
  entries: readonly T[],
  keysOf: (entry: T) => readonly string[],
  depth: number,
): T[] {
  if (entries.length <= 1) return [...entries];
  const hasKey = entries.some((entry) => depth < keysOf(entry).length);
  if (!hasKey) return [...entries];

  const buckets = new Map<string, T[]>();
  const unkeyed: T[] = [];
  for (const entry of entries) {
    const key = keysOf(entry)[depth];
    if (key === undefined) {
      unkeyed.push(entry);
      continue;
    }
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      bucket = [];
      buckets.set(key, bucket);
    }
    bucket.push(entry);
  }

  const ordered: T[] = [];
  for (const bucket of buckets.values()) {
    ordered.push(...groupFirstSeen(bucket, keysOf, depth + 1));
  }
  ordered.push(...unkeyed);
  return ordered;
}

export function planBatches<P extends PreparedItem>(
  items: readonly P[],
  { maxBatchSize, maxBatchWeight, partitionKey }: BatchPlanOptions,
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
    let batchPartition: string | undefined;
    const deferred: P[] = [];

    for (const item of remaining) {
      const itemCap = item.item.maxBatchSize ?? cap;
      const itemWeight = item.batchWeight ?? 0n;
      const itemPartition = partitionKey?.(item.item);
      const nextLimit = Math.min(batchLimit, itemCap);

      if (batch.length === 0) {
        batch.push(item);
        batchWeight = itemWeight;
        batchLimit = nextLimit;
        batchPartition = itemPartition;
        continue;
      }

      if (itemCap === 1 || (partitionKey !== undefined && itemPartition !== batchPartition)) {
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
