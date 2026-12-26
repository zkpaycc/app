import type { RegistryClient } from '@zkpay/registry';
import type { CandidateTransfer } from './families/adapter.js';

export interface MatchDecision {
  readonly match: 'expected' | 'wrong_network' | 'wrong_asset' | 'unknown_asset';
  /** The payment the transfer belongs to. An unknown asset belongs to none. */
  readonly digest: Buffer | null;
}

/** Anybody can make a token of any name, so only the registry tells which ones are real. */
export function isListed(asset: string, registry: RegistryClient): boolean {
  return registry.getAsset(asset) !== undefined;
}

/** Decides what a transfer to a deposit on `network` means for its payment. */
export function matchCandidateTransfer(
  { asset, payment }: CandidateTransfer,
  network: string,
  registry: RegistryClient,
): MatchDecision {
  const { digest } = payment;
  if (!isListed(asset, registry)) return { match: 'unknown_asset', digest: null };
  if (network !== payment.network) return { match: 'wrong_network', digest };
  const isExpected = asset.toLowerCase() === payment.asset.toLowerCase();
  return { match: isExpected ? 'expected' : 'wrong_asset', digest };
}
