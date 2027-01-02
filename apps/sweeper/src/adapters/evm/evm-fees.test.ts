import { describe, expect, it } from 'vitest';
import { cancelOfferFor, offerFor, raiseOffer } from './evm-fees.js';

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

  it('forces a stale bump even when offer already meets the market', () => {
    const raised = raiseOffer(offer, { gasPrice: 10n * GWEI, tip: GWEI }, { force: true });
    expect(raised?.maxFeePerGas).toBeGreaterThanOrEqual((offer.maxFeePerGas * 113n) / 100n);
    expect(raised?.maxPriorityFeePerGas).toBeGreaterThanOrEqual(
      (offer.maxPriorityFeePerGas * 113n) / 100n,
    );
  });

  it('raises the offer more with every replacement that failed: 13%, 25%, 50%, then 100%', () => {
    const market = { gasPrice: 25n * GWEI, tip: GWEI };
    const step0 = raiseOffer(offer, market, { force: true, bumpStep: 0 });
    const step1 = raiseOffer(offer, market, { force: true, bumpStep: 1 });
    const step2 = raiseOffer(offer, market, { force: true, bumpStep: 2 });
    const step3 = raiseOffer(offer, market, { force: true, bumpStep: 3 });

    expect(step0).not.toBeNull();
    expect(step1).not.toBeNull();
    expect(step2).not.toBeNull();
    expect(step3).not.toBeNull();
    expect(step1?.maxPriorityFeePerGas ?? 0n).toBeGreaterThan(step0?.maxPriorityFeePerGas ?? 0n);
    expect(step2?.maxPriorityFeePerGas ?? 0n).toBeGreaterThan(step1?.maxPriorityFeePerGas ?? 0n);
    expect(step3?.maxPriorityFeePerGas ?? 0n).toBeGreaterThan(step2?.maxPriorityFeePerGas ?? 0n);
  });
});

describe('cancelOfferFor', () => {
  const offer = { maxFeePerGas: 20n * GWEI, maxPriorityFeePerGas: 2n * GWEI };

  it('produces a valid >= 12.5% replacement fee bounded by HIGHEST_FEE_PER_GAS', () => {
    const cancel = cancelOfferFor(offer, { gasPrice: 10n * GWEI, tip: GWEI });
    expect(cancel?.maxFeePerGas).toBeGreaterThanOrEqual((offer.maxFeePerGas * 1125n) / 1000n);
    expect(cancel?.maxPriorityFeePerGas).toBeGreaterThanOrEqual(
      (offer.maxPriorityFeePerGas * 1125n) / 1000n,
    );
    expect(cancel?.maxFeePerGas).toBeLessThanOrEqual(HIGHEST_FEE);
  });

  it('returns null when bumping would exceed HIGHEST_FEE_PER_GAS', () => {
    expect(
      cancelOfferFor({ maxFeePerGas: 460n * GWEI, maxPriorityFeePerGas: 10n * GWEI }, {
        gasPrice: 10n * GWEI,
        tip: GWEI,
      }),
    ).toBeNull();
  });

  it('honors a per-network maxFeePerGas cap', () => {
    const cap = 50n * GWEI;
    expect(offerFor({ gasPrice: 40n * GWEI, tip: GWEI }, cap).maxFeePerGas).toBe(cap);
    expect(() => offerFor({ gasPrice: cap + 1n, tip: GWEI }, cap)).toThrow('more than we pay');
    expect(
      raiseOffer({ maxFeePerGas: 45n * GWEI, maxPriorityFeePerGas: GWEI }, { gasPrice: 46n * GWEI, tip: GWEI }, {}, cap),
    ).toBeNull();
  });
});
