import type { RegistryClient } from '@zkpay/registry';
import type { CandidateTransfer } from './families/adapter.js';

export interface MatchDecision {
  readonly match: 'expected' | 'wrong_network' | 'wrong_asset' | 'unknown_asset' | 'internal';
  /** The payment the transfer belongs to. An unknown asset belongs to none. */
  readonly digest: Buffer | null;
}

/** Decides what a transfer to a deposit on `network` means for its payment. */
export function matchCandidateTransfer(
  { asset, internal, payment }: CandidateTransfer,
  network: string,
  registry: RegistryClient,
): MatchDecision {
  const { digest } = payment;
  if (internal) return { match: 'internal', digest };
  if (registry.getAsset(asset)?.network !== network) return { match: 'unknown_asset', digest: null };
  if (network !== payment.network) return { match: 'wrong_network', digest };
  const isExpected = asset.toLowerCase() === payment.asset.toLowerCase();
  return { match: isExpected ? 'expected' : 'wrong_asset', digest };
}
