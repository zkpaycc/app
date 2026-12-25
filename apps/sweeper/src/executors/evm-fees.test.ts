import { describe, expect, it } from 'vitest';
import { offerFor, raiseOffer } from './evm-fees.js';

const GWEI = 1_000_000_000n;
const HIGHEST_FEE = 500n * GWEI;

describe('offerFor', () => {
  it('leaves room for the gas price to double', () => {
    expect(offerFor({ gasPrice: 10n * GWEI, tip: 2n * GWEI })).toEqual({
      maxFeePerGas: 22n * GWEI,
      maxPriorityFeePerGas: 2n * GWEI,
    });
  });

  it.each([
    ['a small tip although the node suggests next to none', 10n, GWEI / 1_000n],
    ['no more than 50 gwei as a tip', 80n * GWEI, 50n * GWEI],
  ])('offers %s', (_, tip, expected) => {
    expect(offerFor({ gasPrice: GWEI, tip }).maxPriorityFeePerGas).toBe(expected);
  });

  it('never offers more than our highest fee', () => {
    expect(offerFor({ gasPrice: 400n * GWEI, tip: GWEI }).maxFeePerGas).toBe(HIGHEST_FEE);
    expect(() => offerFor({ gasPrice: HIGHEST_FEE + 1n, tip: GWEI })).toThrow('more than we pay');
  });
});

describe('raiseOffer', () => {
  const offer = { maxFeePerGas: 20n * GWEI, maxPriorityFeePerGas: 2n * GWEI };

  it('leaves an offer alone that the market still takes', () => {
    expect(raiseOffer(offer, { gasPrice: 20n * GWEI, tip: 2n * GWEI })).toBeNull();
  });

  it('follows the market', () => {
    const market = { gasPrice: 40n * GWEI, tip: 5n * GWEI };
    expect(raiseOffer(offer, market)).toEqual(offerFor(market));
  });

  it.each([
    ['gas price', { gasPrice: 20n * GWEI + 1n, tip: 0n }],
    ['tip', { gasPrice: 0n, tip: 2n * GWEI + 1n }],
  ])('raises both parts by the eighth that nodes ask for when only the %s rose', (_, market) => {
    const raised = raiseOffer(offer, market);
    expect(raised?.maxFeePerGas).toBeGreaterThanOrEqual((offer.maxFeePerGas * 1125n) / 1000n);
    expect(raised?.maxPriorityFeePerGas).toBe((offer.maxPriorityFeePerGas * 113n) / 100n);
  });

  it('raises by a whole eighth where rounding would fall short', () => {
    expect(raiseOffer({ maxFeePerGas: 9n, maxPriorityFeePerGas: 9n }, { gasPrice: 10n, tip: 0n }))
      .toMatchObject({ maxPriorityFeePerGas: GWEI / 1_000n });
    const small = { maxFeePerGas: 30n * GWEI + 1n, maxPriorityFeePerGas: 30n * GWEI + 1n };
    const raised = raiseOffer(small, { gasPrice: 31n * GWEI, tip: 0n });
    expect((raised?.maxPriorityFeePerGas ?? 0n) * 1000n).toBeGreaterThanOrEqual(
      small.maxPriorityFeePerGas * 1125n,
    );
  });

  it.each([
    ['the market asks more than our highest fee', offer, HIGHEST_FEE + 1n],
    ['an eighth more is above it', { ...offer, maxFeePerGas: 450n * GWEI }, 451n * GWEI],
  ])('waits when %s', (_, current, gasPrice) => {
    expect(raiseOffer(current, { gasPrice, tip: GWEI })).toBeNull();
  });

  it('does not chase a tip above our highest one', () => {
    const highest = { maxFeePerGas: 200n * GWEI, maxPriorityFeePerGas: 50n * GWEI };
    expect(raiseOffer(highest, { gasPrice: 100n * GWEI, tip: 90n * GWEI })).toBeNull();
  });
});
