import { finalityOf } from '@app/chain';
import type { RegistryClient } from '@zkpay/registry';

/** What is `depth` slots below the newest slot of that commitment is final. */
export interface FinalSlotRule {
  readonly commitment: 'finalized' | 'confirmed';
  readonly depth: bigint;
}

export function finalSlotRule(registry: RegistryClient, network: string): FinalSlotRule {
  const { tag, depth } = finalityOf(registry, network);
  const commitment = depth > 0n || tag === 'confirmed' ? 'confirmed' : 'finalized';
  return { commitment, depth };
}
