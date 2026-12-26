import { describe, expect, it } from 'vitest';
import {
  computeState,
  type PaymentFacts,
  type PaymentTerms,
  type Received,
} from './payment-state.js';

const single: PaymentTerms = {
  kind: 'single',
  amount: 100n,
  quoteExpiry: new Date('2026-01-01T00:00:00Z'),
  toleranceBps: 1_000,
  sweepThreshold: 20n,
};
const reusable: PaymentTerms = { ...single, kind: 'reusable', amount: null };

function received(confirmed: bigint, other: Partial<Received> = {}): Received {
  return { confirmed, inTime: confirmed, pending: 0n, ...other };
}

function factsWith(change: Partial<PaymentFacts> = {}): PaymentFacts {
  return {
    received: received(0n),
    hasWrongAsset: false,
    hasWrongNetwork: false,
    isUnswept: false,
    isBeingSwept: false,
    isRefused: false,
    hasForwardFailed: false,
    ...change,
  };
}

describe('the state of a payment', () => {
  it.each([
    ['nothing arrived', {}, 'waiting', []],
    ['money is on its way', { received: received(0n, { pending: 5n }) }, 'seen', []],
    ['another asset arrived', { hasWrongAsset: true }, 'wrong_asset', ['wrong_asset']],
    ['it was paid on another network', { hasWrongNetwork: true }, 'wrong_network', ['wrong_network']],
    [
      'the right money is on its way after a wrong asset',
      { hasWrongAsset: true, received: received(0n, { pending: 5n }) },
      'seen',
      ['wrong_asset'],
    ],
  ])('before any of it is final, when %s', (_, change, status, exceptions) => {
    expect(computeState(single, factsWith(change))).toMatchObject({ status, exceptions });
  });

  it.each([
    [19n, 'below_minimum', ['below_minimum']],
    [20n, 'partial', []],
    [89n, 'partial', []],
    [90n, 'paid_within_tolerance', []],
    [99n, 'paid_within_tolerance', []],
    [100n, 'paid', []],
    [101n, 'overpaid', ['overpaid']],
  ])('of 100 with 10%% tolerance, when %s arrived', (confirmed, status, exceptions) => {
    expect(computeState(single, factsWith({ received: received(confirmed) }))).toMatchObject({
      status,
      amountStatus: status,
      exceptions,
    });
  });

  it('accepts nothing less than the amount without a tolerance', () => {
    const facts = factsWith({ received: received(99n) });

    expect(computeState({ ...single, toleranceBps: 0 }, facts).status).toBe('partial');
  });

  it('is paid even when the whole amount is below the sweep threshold', () => {
    const facts = factsWith({ received: received(100n) });

    expect(computeState({ ...single, sweepThreshold: 1_000n }, facts)).toMatchObject({
      status: 'paid',
      exceptions: [],
    });
  });

  it('is late when less than enough had arrived by the end of the quote', () => {
    const facts = factsWith({ received: received(120n, { inTime: 89n }) });

    expect(computeState(single, facts)).toMatchObject({
      status: 'paid_late',
      exceptions: ['late', 'overpaid'],
    });
  });

  it('is not late when only a part beyond the amount came later', () => {
    const facts = factsWith({ received: received(120n, { inTime: 90n }) });

    expect(computeState(single, facts)).toMatchObject({
      status: 'overpaid',
      exceptions: ['overpaid'],
    });
  });

  it.each([
    [19n, ['below_minimum']],
    [20n, []],
  ])('never ends for an address that takes any amount, when %s arrived', (confirmed, exceptions) => {
    expect(computeState(reusable, factsWith({ received: received(confirmed) }))).toMatchObject({
      status: 'arrivals',
      exceptions,
    });
  });

  it.each(['reusable', 'per_customer'])('never ends for a %s payment that asks for an amount', (kind) => {
    const facts = factsWith({ received: received(100n) });

    expect(computeState({ ...single, kind }, facts)).toMatchObject({
      status: 'arrivals',
      exceptions: [],
    });
  });

  it('keeps a wrong asset next to a correct payment as an exception', () => {
    const facts = factsWith({ received: received(100n), hasWrongAsset: true });

    expect(computeState(single, facts)).toMatchObject({
      status: 'paid',
      exceptions: ['wrong_asset'],
    });
  });
});

describe('the settlement of a payment', () => {
  const paid = { received: received(100n) };

  it.each([
    ['nothing arrived', {}, 'none'],
    ['the money still waits in the deposit', { ...paid, isUnswept: true }, 'none'],
    ['a sweep is under way', { ...paid, isUnswept: true, isBeingSwept: true }, 'pending'],
    ['everything left the deposit', paid, 'forwarded'],
    ['only another asset is being swept', { ...paid, isBeingSwept: true }, 'forwarded'],
  ])('when %s', (_, change, settlementStatus) => {
    expect(computeState(single, factsWith(change))).toMatchObject({ settlementStatus });
  });

  it('is held when the destination refused a payout, whatever else is true', () => {
    const facts = factsWith({ ...paid, isRefused: true, isBeingSwept: true });

    expect(computeState(single, facts)).toEqual({
      status: 'held',
      amountStatus: 'paid',
      settlementStatus: 'held',
      exceptions: ['held'],
    });
  });

  it('has an exception when we cannot forward the money', () => {
    const facts = factsWith({ ...paid, isUnswept: true, hasForwardFailed: true });

    expect(computeState(single, facts)).toMatchObject({
      status: 'paid',
      settlementStatus: 'none',
      exceptions: ['forward_failed'],
    });
  });
});
