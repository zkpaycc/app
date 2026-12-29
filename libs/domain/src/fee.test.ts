import { describe, expect, it } from 'vitest';
import { PROTOCOL_FEE_BPS, splitProtocolFee } from './fee.js';

describe('splitProtocolFee', () => {
  it('uses the 50 bps protocol fee rate', () => {
    expect(PROTOCOL_FEE_BPS).toBe(50n);
  });

  it.each([
    [0n, { merchant: 0n, fee: 0n }],
    [1n, { merchant: 0n, fee: 0n }],
    [2n, { merchant: 1n, fee: 1n }],
    [199n, { merchant: 198n, fee: 1n }],
    [200n, { merchant: 199n, fee: 1n }],
    [201n, { merchant: 199n, fee: 2n }],
    [10_000_000n, { merchant: 9_950_000n, fee: 50_000n }],
    [1_000_000_000n, { merchant: 995_000_000n, fee: 5_000_000n }],
  ])('splits %s cleanly rounding fee up', (amount, expected) => {
    expect(splitProtocolFee(amount)).toEqual(expected);
  });

  it('rejects negative amounts', () => {
    expect(() => splitProtocolFee(-1n)).toThrow(RangeError);
  });
});
