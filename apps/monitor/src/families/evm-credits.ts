import { getAddress } from 'viem';
import type { CandidateTransfer, WatchedPayment } from './adapter.js';

/** A transfer to any address, before it is known whether that is a deposit. */
export interface EvmCredit extends Omit<CandidateTransfer, 'payment'> {
  readonly from: string;
  readonly to: string;
}

export function toCandidates(
  network: string,
  credits: readonly EvmCredit[],
  watched: ReadonlyMap<string, WatchedPayment>,
): CandidateTransfer[] {
  return credits.flatMap(({ to, from, ...credit }) => {
    const payment = watched.get(to);
    if (payment === undefined) return [];
    return [{ ...credit, from: `${network}:${getAddress(from)}`, payment }];
  });
}
