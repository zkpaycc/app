import {
  PAYMENT_EXCEPTIONS,
  type AmountStatus,
  type PaymentException,
  type PaymentStatus,
  type SettlementStatus,
} from './payment-words.js';

export interface PaymentTerms {
  readonly kind: string;
  readonly amount: bigint | null;
  readonly quoteExpiry: Date | null;
  readonly toleranceBps: number;
  readonly sweepThreshold: bigint;
}

export interface Received {
  /** In final blocks, so it never shrinks. */
  readonly confirmed: bigint;
  /** The part of `confirmed` from blocks made before the quote ended. */
  readonly inTime: bigint;
  readonly pending: bigint;
}

export interface Goal {
  readonly amount: bigint;
  /** The least that counts as paid. */
  readonly lowest: bigint;
}

export interface PaymentFacts {
  readonly received: Received;
  readonly hasWrongAsset: boolean;
  readonly hasWrongNetwork: boolean;
  readonly isUnswept: boolean;
  readonly isBeingSwept: boolean;
  /** The destination refused a payout, and no sweep of that asset has worked since. */
  readonly isRefused: boolean;
  readonly hasForwardFailed: boolean;
}

export interface PaymentState {
  readonly status: PaymentStatus;
  readonly amountStatus: AmountStatus;
  readonly settlementStatus: SettlementStatus;
  readonly exceptions: readonly PaymentException[];
}

/** Lateness goes by the time of the blocks, never by the clock. */
export function computeState(terms: PaymentTerms, facts: PaymentFacts): PaymentState {
  const amountStatus = amountStatusOf(terms, facts);
  const settlementStatus = settlementStatusOf(facts);
  return {
    status: settlementStatus === 'held' ? 'held' : amountStatus,
    amountStatus,
    settlementStatus,
    exceptions: exceptionsOf(terms, facts),
  };
}

/** `undefined` for a payment that takes any amount and never ends. */
export function goalOf({ kind, amount, toleranceBps }: PaymentTerms): Goal | undefined {
  if (kind !== 'single' || amount === null) return undefined;
  return { amount, lowest: amount - (amount * BigInt(toleranceBps)) / 10_000n };
}

function amountStatusOf(terms: PaymentTerms, facts: PaymentFacts): AmountStatus {
  const { received, hasWrongAsset, hasWrongNetwork } = facts;
  if (received.confirmed > 0n) return confirmedStatusOf(terms, received);
  if (received.pending > 0n) return 'seen';
  if (hasWrongAsset) return 'wrong_asset';
  return hasWrongNetwork ? 'wrong_network' : 'waiting';
}

function confirmedStatusOf(terms: PaymentTerms, received: Received): AmountStatus {
  const goal = goalOf(terms);
  if (goal === undefined) return 'arrivals';
  if (received.confirmed < goal.lowest) {
    return received.confirmed < terms.sweepThreshold ? 'below_minimum' : 'partial';
  }
  if (received.inTime < goal.lowest) return 'paid_late';
  if (received.confirmed > goal.amount) return 'overpaid';
  return received.confirmed < goal.amount ? 'paid_within_tolerance' : 'paid';
}

function settlementStatusOf(facts: PaymentFacts): SettlementStatus {
  if (facts.isRefused) return 'held';
  if (facts.received.confirmed > 0n && !facts.isUnswept) return 'forwarded';
  return facts.isBeingSwept ? 'pending' : 'none';
}

function exceptionsOf(terms: PaymentTerms, facts: PaymentFacts): PaymentException[] {
  const { confirmed, inTime } = facts.received;
  const goal = goalOf(terms);
  const isPaid = goal !== undefined && confirmed >= goal.lowest;
  const found: Readonly<Record<PaymentException, boolean>> = {
    below_minimum: confirmed > 0n && confirmed < terms.sweepThreshold && !isPaid,
    forward_failed: facts.hasForwardFailed,
    held: facts.isRefused,
    late: isPaid && inTime < goal.lowest,
    overpaid: isPaid && confirmed > goal.amount,
    wrong_asset: facts.hasWrongAsset,
    wrong_network: facts.hasWrongNetwork,
  };
  return PAYMENT_EXCEPTIONS.filter((exception) => found[exception]);
}
