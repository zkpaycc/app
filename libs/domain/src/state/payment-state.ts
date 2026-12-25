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
  readonly status: string;
  readonly amountStatus: string;
  readonly settlementStatus: string;
  readonly exceptions: readonly string[];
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

/** The least that counts as paid. `undefined` for a payment that takes any amount and never ends. */
export function lowestPaidAmount({ kind, amount, toleranceBps }: PaymentTerms): bigint | undefined {
  if (kind !== 'single' || amount === null) return undefined;
  return amount - (amount * BigInt(toleranceBps)) / 10_000n;
}

function amountStatusOf(terms: PaymentTerms, facts: PaymentFacts): string {
  const { received, hasWrongAsset, hasWrongNetwork } = facts;
  if (received.confirmed > 0n) return confirmedStatusOf(terms, received);
  if (received.pending > 0n) return 'seen';
  if (hasWrongAsset) return 'wrong_asset';
  return hasWrongNetwork ? 'wrong_network' : 'waiting';
}

function confirmedStatusOf(terms: PaymentTerms, received: Received): string {
  const lowest = lowestPaidAmount(terms);
  if (lowest === undefined || terms.amount === null) return 'arrivals';
  if (received.confirmed < lowest) {
    return received.confirmed < terms.sweepThreshold ? 'below_minimum' : 'partial';
  }
  if (received.inTime < lowest) return 'paid_late';
  if (received.confirmed > terms.amount) return 'overpaid';
  return received.confirmed < terms.amount ? 'paid_within_tolerance' : 'paid';
}

function settlementStatusOf(facts: PaymentFacts): string {
  if (facts.isRefused) return 'held';
  if (facts.received.confirmed > 0n && !facts.isUnswept) return 'forwarded';
  return facts.isBeingSwept ? 'pending' : 'none';
}

function exceptionsOf(terms: PaymentTerms, facts: PaymentFacts): string[] {
  const { confirmed, inTime } = facts.received;
  const lowest = lowestPaidAmount(terms);
  const isPaid = lowest !== undefined && confirmed >= lowest;
  const found = {
    below_minimum: confirmed > 0n && confirmed < terms.sweepThreshold && !isPaid,
    forward_failed: facts.hasForwardFailed,
    held: facts.isRefused,
    late: isPaid && inTime < lowest,
    overpaid: isPaid && terms.amount !== null && confirmed > terms.amount,
    wrong_asset: facts.hasWrongAsset,
    wrong_network: facts.hasWrongNetwork,
  };
  return Object.entries(found).flatMap(([exception, isTrue]) => (isTrue ? [exception] : []));
}
