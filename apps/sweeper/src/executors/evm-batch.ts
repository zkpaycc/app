import type { DueBalance } from '../sweep-store.js';
import type { BatchedSweepCall } from './evm-factory.js';

/** Blocks take a transaction of this size soon, also when they are busy. */
const GAS_PER_BATCH = 10_000_000n;
/** EIP-7825 allows no transaction to use more. */
export const MOST_GAS = 16_777_216n;

export interface SweepItem {
  readonly balance: DueBalance;
  readonly call: BatchedSweepCall;
}

/**
 * Takes the first in any case, so that one that is too large for a batch goes alone. The smallest is
 * the first of those that are left, so that many large ones hold up the others only once.
 */
export function planBatch(items: readonly SweepItem[]): {
  readonly batch: readonly SweepItem[];
  readonly left: readonly SweepItem[];
} {
  const batch: SweepItem[] = [];
  const left: SweepItem[] = [];
  for (const item of items) {
    const hasRoom = batch.length === 0 || sumOfLimits([...batch, item]) <= GAS_PER_BATCH;
    (hasRoom ? batch : left).push(item);
  }
  return { batch, left: left.toSorted((a, b) => Number(a.call.gasLimit - b.call.gasLimit)) };
}

/** A call passes on at most 63/64 of the gas that is left, and gives no error when it is asked for more. */
export function gasLimitOf(items: readonly SweepItem[], overhead: bigint): bigint {
  const limit = ((sumOfLimits(items) + overhead) * 64n) / 63n;
  return limit < MOST_GAS ? limit : MOST_GAS;
}

function sumOfLimits(items: readonly SweepItem[]): bigint {
  return items.reduce((sum, { call }) => sum + call.gasLimit, 0n);
}
