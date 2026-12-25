import type { PaymentEventData } from '../events/index.js';
import { canonicalTxHashForNetwork } from '../families/index.js';
import { projectSettlement, projectTransfer, type TransferRow } from '../projection/index.js';
import { goalOf, type PaymentTerms, type Received } from './payment-state.js';

export interface PaymentSoFar {
  /** In hex. */
  readonly digest: string;
  readonly terms: PaymentTerms;
  readonly received: Received;
}

export interface PaymentEvent {
  readonly type: string;
  readonly dedupeKey: string;
  readonly cause: Omit<PaymentEventData, 'payment'>;
}

export interface CountedTransfers {
  readonly received: Received;
  /** The block time of the transfer that completed the payment, if one of these did. */
  readonly paidAt: Date | null;
  readonly events: readonly PaymentEvent[];
}

export function countTransfers(
  payment: PaymentSoFar,
  transfers: readonly TransferRow[],
): CountedTransfers {
  const { terms } = payment;
  const goal = goalOf(terms);
  const events: PaymentEvent[] = [];
  let paidAt: Date | null = null;
  let { received } = payment;
  for (const transfer of transfers) {
    const before = received;
    received = addTransfer(terms, before, transfer);
    const types = listEventTypes(terms, transfer, before.confirmed, received.confirmed);
    events.push(...types.map((type) => eventOf(type, payment, transfer)));
    if (goal !== undefined && before.confirmed < goal.lowest && received.confirmed >= goal.lowest) {
      paidAt = transfer.blockTime;
    }
  }
  return { received, paidAt, events };
}

function addTransfer(
  { quoteExpiry }: PaymentTerms,
  received: Received,
  { amount, blockTime, match, status }: TransferRow,
): Received {
  if (match !== 'expected' || status !== 'confirmed') return received;
  const isInTime = quoteExpiry === null || blockTime <= quoteExpiry;
  return {
    ...received,
    confirmed: received.confirmed + BigInt(amount),
    inTime: received.inTime + (isInTime ? BigInt(amount) : 0n),
  };
}

function listEventTypes(
  terms: PaymentTerms,
  { match, status }: TransferRow,
  before: bigint,
  after: bigint,
): string[] {
  if (match === 'expected' && status === 'detected') return ['payment.seen'];
  if (status !== 'confirmed') return [];

  switch (match) {
    case 'expected':
      return ['payment.seen', ...listAmountEventTypes(terms, before, after)];
    case 'wrong_asset':
    case 'wrong_network':
      return [`payment.${match}`];
    case 'swept':
      return ['payment.forwarded'];
    case 'deferred':
      return ['payment.deferred'];
    default:
      return [];
  }
}

function listAmountEventTypes(terms: PaymentTerms, before: bigint, after: bigint): string[] {
  const goal = goalOf(terms);
  if (goal === undefined) return ['payment.confirmed'];
  if (after < goal.lowest) return after < terms.sweepThreshold ? [] : ['payment.partial'];
  return [
    ...(before < goal.lowest ? ['payment.confirmed'] : []),
    ...(before <= goal.amount && after > goal.amount ? ['payment.overpaid'] : []),
  ];
}

function eventOf(
  type: string,
  { digest, terms }: PaymentSoFar,
  transfer: TransferRow,
): PaymentEvent {
  const isOncePerPayment =
    type === 'payment.seen' || (type === 'payment.confirmed' && goalOf(terms) !== undefined);
  const key = isOncePerPayment ? digest : `${digest}:${keyOf(transfer)}`;
  return {
    type,
    dedupeKey: `${type}:${key}`,
    cause:
      transfer.direction === 'in'
        ? { transfer: projectTransfer(transfer) }
        : { settlement: projectSettlement(transfer) },
  };
}

function keyOf({ network, txHash, source }: TransferRow): string {
  return `${network}:${canonicalTxHashForNetwork(network, txHash)}:${source}`;
}
