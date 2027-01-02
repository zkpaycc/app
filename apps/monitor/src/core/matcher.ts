import { canonicalizeAssetFilter } from '@app/domain';
import type { RegistryClient } from '@zkpay/registry';
import type { CandidateTransfer } from './block-processor.js';

export interface MatchDecision {
  readonly match: 'expected' | 'wrong_network' | 'wrong_asset' | 'unknown_asset';
  readonly digest: Buffer | null;
}

export function isListed(asset: string, registry: RegistryClient): boolean {
  return registry.getAsset(asset) !== undefined;
}

export function matchCandidateTransfer(
  { asset, payment }: CandidateTransfer,
  network: string,
  registry: RegistryClient,
): MatchDecision {
  const { digest } = payment;
  if (!isListed(asset, registry)) return { match: 'unknown_asset', digest: null };
  if (network !== payment.network) return { match: 'wrong_network', digest };
  const isExpected = canonicalizeAssetFilter(asset) === canonicalizeAssetFilter(payment.asset);
  return { match: isExpected ? 'expected' : 'wrong_asset', digest };
}
