import type { RegistryClient } from '@zkpay/registry';

export interface Finality {
  readonly tag: string;
  readonly depth: bigint;
}

export function finalityOf(registry: RegistryClient, network: string): Finality {
  const finality = registry.getNetwork(network)?.finality;
  if (finality?.kind === 'tag' && typeof finality.value === 'string') {
    return { tag: finality.value, depth: 0n };
  }
  if (finality?.kind === 'depth' && typeof finality.value === 'number') {
    return { tag: 'latest', depth: BigInt(finality.value) };
  }
  if (finality?.kind === 'commitment' && typeof finality.value === 'string') {
    return { tag: finality.value, depth: 0n };
  }
  if (finality?.kind === 'checkpoint') {
    return { tag: 'checkpoint', depth: 0n };
  }
  if (
    finality?.kind === 'solidified' ||
    finality?.kind === 'masterchain' ||
    finality?.kind === 'final'
  ) {
    return { tag: finality.kind, depth: 0n };
  }
  throw new Error(`No finality policy is known for ${network}`);
}
