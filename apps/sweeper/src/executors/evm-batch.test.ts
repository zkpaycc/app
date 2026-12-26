import { randomBytes } from 'node:crypto';
import { getAddress, toHex, zeroAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import type { DueBalance } from '../sweep-store.js';
import { gasLimitOf, planBatches, type SweepItem } from './evm-batch.js';

const GAS_OF_ONE_SWEEP = 310_000n;
const RESERVE = 178_428n;
const LARGEST_LIMIT = 16_777_216n;

function itemOf({
  gasAlone = GAS_OF_ONE_SWEEP,
  attempts = 0,
  runsCode = false,
  destination = randomBytes(20),
}: {
  gasAlone?: bigint;
  attempts?: number;
  runsCode?: boolean;
  destination?: Buffer;
} = {}): SweepItem {
  const digest = randomBytes(32);
  return {
    balance: { digest, asset: 'eip155:1/slip44:60', attempts } as DueBalance,
    call: { destination: getAddress(toHex(destination)), digest: toHex(digest), assets: [zeroAddress] },
    gasAlone,
    runsCode,
  };
}

const itemsOf = (count: number, change?: Parameters<typeof itemOf>[0]): SweepItem[] =>
  Array.from({ length: count }, () => itemOf(change));

describe('gasLimitOf', () => {
  it('covers what every sweep uses with a quarter on top, and once what the last one must leave over', () => {
    const used = 50n * (GAS_OF_ONE_SWEEP - RESERVE);
    expect(gasLimitOf(itemsOf(50))).toBe((used * 5n) / 4n + RESERVE);
  });

  it('counts a sweep in full that needs less than what has to be left over', () => {
    const item = itemOf();
    expect(gasLimitOf([item, itemOf({ gasAlone: 60_000n })]) - gasLimitOf([item])).toBe(75_000n);
  });

  it('stays below what one transaction may use', () => {
    expect(gasLimitOf([itemOf({ gasAlone: LARGEST_LIMIT - 1n })])).toBe(LARGEST_LIMIT);
  });
});

describe('planBatches', () => {
  it('sends sweeps that cannot hurt each other in one transaction', () => {
    const items = itemsOf(50);
    expect(planBatches(items)).toEqual({ batches: [items], left: [] });
  });

  it('keeps a transaction within its share of a block, and leaves the rest for the next pass', () => {
    const items = itemsOf(50, { gasAlone: 540_000n });
    const { batches, left } = planBatches(items);
    expect(batches).toHaveLength(1);
    expect(gasLimitOf(batches[0] ?? [])).toBeLessThanOrEqual(10_000_000n);
    expect(gasLimitOf([...(batches[0] ?? []), ...left.slice(0, 1)])).toBeGreaterThan(10_000_000n);
    expect([...(batches[0] ?? []), ...left]).toEqual(items);
  });

  it('sends a sweep that needs more than its share alone', () => {
    const heavy = itemOf({ gasAlone: 12_000_000n });
    const light = itemOf();
    expect(planBatches([heavy, light])).toEqual({ batches: [[heavy]], left: [light] });
  });

  it('keeps payouts that run the code of a merchant, and sweeps that failed, away from the others', () => {
    const plain = itemsOf(2);
    const contract = randomBytes(20);
    const toContract = itemsOf(2, { runsCode: true, destination: contract });
    const toOther = itemOf({ runsCode: true });
    const [failed, failedToo] = itemsOf(2, { attempts: 1, destination: contract }) as [
      SweepItem,
      SweepItem,
    ];

    expect(planBatches([failed, ...toContract, ...plain, toOther, failedToo])).toEqual({
      batches: [plain, [failed], toContract, [toOther], [failedToo]],
      left: [],
    });
  });

  it('sends seven of those in a pass, the first ones, next to what is shared', () => {
    const toContracts = itemsOf(9, { runsCode: true });
    const plain = itemsOf(2);

    expect(planBatches([...toContracts, ...plain])).toEqual({
      batches: [plain, ...toContracts.slice(0, 7).map((item) => [item])],
      left: toContracts.slice(7),
    });
    expect(planBatches(toContracts).batches).toHaveLength(7);
  });
});
