import { canonicalTxHashForNetwork } from '../families/index.js';
import type { TransferRow } from '../projection/index.js';
import { lowestPaidAmount, type PaymentTerms, type Received } from './payment-state.js';

export interface TransferEvent {
  readonly type: string;
  readonly dedupeKey: string;
}

export interface TransferChange {
  /** The payment's digest in hex. */
  readonly digest: string;
  readonly terms: PaymentTerms;
  /** What had arrived without this transfer. */
  readonly before: Received;
  readonly transfer: TransferRow;
}

export function addTransfer(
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

export function listTransferEvents(change: TransferChange): TransferEvent[] {
  const { digest, terms, transfer } = change;
  const perPayment = (type: string): TransferEvent => ({ type, dedupeKey: `${type}:${digest}` });
  const perTransfer = (type: string): TransferEvent => ({
    type,
    dedupeKey: `${type}:${digest}:${keyOf(transfer)}`,
  });

  if (transfer.match === 'expected' && transfer.status === 'detected') {
    return [perPayment('payment.seen')];
  }
  if (transfer.status !== 'confirmed') return [];

  switch (transfer.match) {
    case 'expected': {
      const isSingle = lowestPaidAmount(terms) !== undefined;
      return [
        perPayment('payment.seen'),
        ...listAmountEvents(change).map((type) =>
          isSingle && type === 'payment.confirmed' ? perPayment(type) : perTransfer(type),
        ),
      ];
    }
    case 'wrong_asset':
    case 'wrong_network':
      return [perTransfer(`payment.${transfer.match}`)];
    case 'swept':
      return [perTransfer('payment.forwarded')];
    case 'deferred':
      return [perTransfer('payment.deferred')];
    default:
      return [];
  }
}

function listAmountEvents({ terms, before, transfer }: TransferChange): string[] {
  const lowest = lowestPaidAmount(terms);
  if (lowest === undefined || terms.amount === null) return ['payment.confirmed'];

  const total = before.confirmed + BigInt(transfer.amount);
  if (total < lowest) return total < terms.sweepThreshold ? [] : ['payment.partial'];
  return [
    ...(before.confirmed < lowest ? ['payment.confirmed'] : []),
    ...(before.confirmed <= terms.amount && total > terms.amount ? ['payment.overpaid'] : []),
  ];
}

function keyOf({ network, txHash, source }: TransferRow): string {
  return `${network}:${canonicalTxHashForNetwork(network, txHash)}:${source}`;
}
