import { describe, expect, it } from 'vitest';
import type { TransferRow } from '../projection/index.js';
import type { PaymentTerms, Received } from './payment-state.js';
import { addTransfer, listTransferEvents } from './transfer-events.js';

const DIGEST = 'ab'.repeat(32);
const QUOTE_END = new Date('2026-01-01T00:00:00Z');
const NOTHING: Received = { confirmed: 0n, inTime: 0n, pending: 0n };

const single: PaymentTerms = {
  kind: 'single',
  amount: 100n,
  quoteExpiry: QUOTE_END,
  toleranceBps: 1_000,
  sweepThreshold: 20n,
};
const reusable: PaymentTerms = { ...single, kind: 'reusable', amount: null };

function transferOf(change: Partial<TransferRow> = {}): TransferRow {
  return {
    network: 'eip155:8453',
    txHash: '0xAA',
    source: 'log:0',
    direction: 'in',
    asset: 'eip155:8453/slip44:60',
    amount: '100',
    feeAmount: '0',
    fromAddress: null,
    status: 'confirmed',
    blockNumber: '1',
    blockTime: QUOTE_END,
    match: 'expected',
    ...change,
  };
}

describe('the events of a transfer', () => {
  const typesOf = (terms: PaymentTerms, before: bigint, change: Partial<TransferRow>): string[] =>
    listTransferEvents({
      digest: DIGEST,
      terms,
      before: { ...NOTHING, confirmed: before },
      transfer: transferOf(change),
    }).map(({ type }) => type);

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
      listTransferEvents({
        digest: DIGEST,
        terms,
        before: NOTHING,
        transfer: transferOf({ amount: '101' }),
      }).map(({ dedupeKey }) => dedupeKey);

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
    ['late one second after it', new Date(QUOTE_END.getTime() + 1_000), 0n],
  ])('count a transfer as %s', (_, blockTime, inTime) => {
    expect(addTransfer(single, NOTHING, transferOf({ blockTime }))).toEqual({
      confirmed: 100n,
      inTime,
      pending: 0n,
    });
  });

  it('count every transfer as on time without a quote', () => {
    const transfer = transferOf({ blockTime: new Date('2030-01-01T00:00:00Z') });

    expect(addTransfer({ ...single, quoteExpiry: null }, NOTHING, transfer).inTime).toBe(100n);
  });

  it.each([
    { status: 'detected' },
    { status: 'dropped' },
    { match: 'wrong_asset' },
    { match: 'wrong_network' },
    { match: 'internal' },
    { direction: 'sweep' as const, match: 'swept' },
  ])('leave out a transfer with %o', (change) => {
    expect(addTransfer(single, NOTHING, transferOf(change))).toEqual(NOTHING);
  });
});
