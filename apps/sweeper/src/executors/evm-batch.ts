import { schemeConstants } from '@zkpay/sdk/evm';
import type { DueBalance } from '../sweep-store.js';
import type { SweepCall } from './evm-factory.js';

const { feeGas, feeOverhead } = schemeConstants();
/** The contract refuses to finish a sweep with less gas left, so that the fee can always be paid. */
const RESERVED_GAS = BigInt(Math.floor((feeGas * 64) / 63) + feeOverhead);
/** Blocks take a transaction of this size soon, also when they are busy. */
const GAS_PER_BATCH = 10_000_000n;
/** EIP-7825 allows no transaction to use more. */
export const MOST_GAS = 16_777_216n;
const SHARED_LANE = 'shared';

export interface SweepItem {
  readonly balance: DueBalance;
  readonly call: SweepCall;
  readonly gasAlone: bigint;
  /** The payout calls a contract, which can use up all gas that is left. */
  readonly runsCode: boolean;
}

/**
 * What is safe shares a transaction. What could spoil it for others goes alone, one of them in each
 * pass, so that a bad destination delays only itself.
 */
export function planBatches(items: readonly SweepItem[]): {
  readonly batches: readonly SweepItem[][];
  readonly left: readonly SweepItem[];
} {
  const { [SHARED_LANE]: shared = [], ...others } = Object.groupBy(items, laneOf);
  const [first = []] = Object.values(others);
  const batches = [shared, first].map(takeFitting).filter(({ length }) => length > 0);
  const taken = new Set(batches.flat());
  return { batches, left: items.filter((item) => !taken.has(item)) };
}

/** Most of the reserve is left over in the end, so it costs nothing. */
export function usedGasOf(gasAlone: bigint): bigint {
  return gasAlone > RESERVED_GAS ? gasAlone - RESERVED_GAS : gasAlone;
}

/** Every sweep needs the reserve while it runs, but all of them can use the same. */
export function gasLimitOf(items: readonly Pick<SweepItem, 'gasAlone'>[]): bigint {
  const used = items.reduce((sum, { gasAlone }) => sum + usedGasOf(gasAlone), 0n);
  const limit = (used * 5n) / 4n + RESERVED_GAS;
  return limit < MOST_GAS ? limit : MOST_GAS;
}

function laneOf({ balance, call, runsCode }: SweepItem): string {
  if (balance.attempts > 0) return `${call.digest}:${balance.asset}`;
  return runsCode ? call.destination : SHARED_LANE;
}

function takeFitting(items: readonly SweepItem[]): SweepItem[] {
  const taken: SweepItem[] = [];
  for (const item of items) {
    if (taken.length === 0 || gasLimitOf([...taken, item]) <= GAS_PER_BATCH) taken.push(item);
  }
  return taken;
}
