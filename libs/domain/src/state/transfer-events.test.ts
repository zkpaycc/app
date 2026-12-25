import { describe, expect, it } from 'vitest';
import { GOLDEN_ARRIVAL } from '../../../../test/golden-payment.js';
import type { TransferRow } from '../projection/index.js';
import type { PaymentTerms } from './payment-state.js';
import { countTransfers, type CountedTransfers } from './transfer-events.js';

type Change = Partial<TransferRow>;

const DIGEST = 'ab'.repeat(32);
const QUOTE_END = new Date('2026-01-01T00:00:00Z');
const AFTER_QUOTE_END = new Date('2026-01-01T00:00:01Z');

const single: PaymentTerms = {
  kind: 'single',
  amount: 100n,
  quoteExpiry: QUOTE_END,
  toleranceBps: 1_000,
  sweepThreshold: 20n,
};
const reusable: PaymentTerms = { ...single, kind: 'reusable', amount: null };

function count(
  terms: PaymentTerms,
  before: bigint,
  ...changes: readonly Change[]
): CountedTransfers {
  return countTransfers(
    { digest: DIGEST, terms, received: { confirmed: before, inTime: before, pending: 5n } },
    changes.map((change) => ({
      ...GOLDEN_ARRIVAL,
      amount: '100',
      blockTime: QUOTE_END,
      ...change,
    })),
  );
}

describe('the events of a transfer', () => {
  const typesOf = (terms: PaymentTerms, before: bigint, change: Change): string[] =>
    count(terms, before, change).events.map(({ type }) => type);

  it.each([
    ['is seen before it is final', 0n, { status: 'detected' }, ['payment.seen']],
    ['was dropped by a reorg', 0n, { status: 'dropped' }, []],
    ['is too little to forward', 0n, { amount: '19' }, ['payment.seen']],
    ['pays a part', 0n, { amount: '20' }, ['payment.seen', 'payment.partial']],
    ['pays another part', 20n, { amount: '1' }, ['payment.seen', 'payment.partial']],
    ['completes the payment', 20n, { amount: '70' }, ['payment.seen', 'payment.confirmed']],
    ['tops up a payment within tolerance', 90n, { amount: '10' }, ['payment.seen']],
    [
      'pays too much at once',
      0n,
      { amount: '101' },
      ['payment.seen', 'payment.confirmed', 'payment.overpaid'],
    ],
    ['comes on top of a full payment', 100n, { amount: '1' }, ['payment.seen', 'payment.overpaid']],
    ['comes on top of an overpaid one', 101n, { amount: '1' }, ['payment.seen']],
  ])('that %s', (_, before, change, types) => {
    expect(typesOf(single, before, change)).toEqual(types);
  });

  it.each([
    [{ match: 'wrong_asset' }, ['payment.wrong_asset']],
    [{ match: 'wrong_network' }, ['payment.wrong_network']],
    [{ match: 'wrong_asset', status: 'detected' }, []],
    [{ match: 'internal' }, []],
    [{ direction: 'sweep' as const, match: 'swept' }, ['payment.forwarded']],
    [{ direction: 'sweep' as const, match: 'deferred' }, ['payment.deferred']],
    [{ direction: 'sweep' as const, match: 'swept', status: 'detected' }, []],
  ])('tell what a transfer with %o did', (change, types) => {
    expect(typesOf(single, 0n, change)).toEqual(types);
  });

  it('confirm every arrival at an address that takes any amount', () => {
    expect(typesOf(reusable, 500n, { amount: '1' })).toEqual(['payment.seen', 'payment.confirmed']);
  });

  it('are named so that each can be stored only once', () => {
    const keysOf = (terms: PaymentTerms): string[] =>
      count(terms, 0n, { amount: '101', txHash: '0xAA', source: 'log:0' }).events.map(
        ({ dedupeKey }) => dedupeKey,
      );

    expect(keysOf(single)).toEqual([
      `payment.seen:${DIGEST}`,
      `payment.confirmed:${DIGEST}`,
      `payment.overpaid:${DIGEST}:eip155:8453:0xaa:log:0`,
    ]);
    expect(keysOf(reusable)).toEqual([
      `payment.seen:${DIGEST}`,
      `payment.confirmed:${DIGEST}:eip155:8453:0xaa:log:0`,
    ]);
  });
});

describe('the totals of a payment', () => {
  it.each([
    ['on time in the last second of the quote', QUOTE_END, 100n],
    ['late one second after it', AFTER_QUOTE_END, 0n],
  ])('count a transfer as %s', (_, blockTime, inTime) => {
    expect(count(single, 0n, { blockTime }).received).toEqual({
      confirmed: 100n,
      inTime,
      pending: 5n,
    });
  });

  it('count every transfer as on time without a quote', () => {
    const withoutQuote = { ...single, quoteExpiry: null };

    expect(count(withoutQuote, 0n, { blockTime: AFTER_QUOTE_END }).received.inTime).toBe(100n);
  });

  it.each([
    { status: 'detected' },
    { status: 'dropped' },
    { match: 'wrong_asset' },
    { match: 'wrong_network' },
    { match: 'internal' },
    { direction: 'sweep' as const, match: 'swept' },
  ])('leave out a transfer with %o', (change) => {
    expect(count(single, 7n, change).received).toEqual({ confirmed: 7n, inTime: 7n, pending: 5n });
  });
});

describe('the time a payment was paid', () => {
  const seconds = (second: number): Date => new Date(Date.UTC(2026, 0, 1, 0, 0, second));

  it('is that of the block that completed it', () => {
    const { paidAt } = count(
      single,
      0n,
      { amount: '40', blockTime: seconds(1) },
      { amount: '50', blockTime: seconds(2) },
      { amount: '10', blockTime: seconds(3) },
    );

    expect(paidAt).toEqual(seconds(2));
  });

  it.each([
    ['only a part of it arrived', single, 0n, { amount: '89' }],
    ['it was complete before', single, 90n, { amount: '10' }],
    ['it takes any amount', reusable, 0n, { amount: '100' }],
  ])('is not known when %s', (_, terms, before, change) => {
    expect(count(terms, before, change).paidAt).toBeNull();
  });
});
