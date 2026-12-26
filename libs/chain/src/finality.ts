import type { RegistryClient } from '@zkpay/registry';

export interface Finality {
  readonly tag: string;
  readonly depth: bigint;
  readonly reorgWindow: bigint;
}

export function finalityOf(registry: RegistryClient, network: string): Finality {
  const finality = registry.getNetwork(network)?.finality;
  const reorgWindow = BigInt(finality?.reorgWindow ?? 0);
  if (finality?.kind === 'tag' && typeof finality.value === 'string') {
    return { tag: finality.value, depth: 0n, reorgWindow };
  }
  if (finality?.kind === 'depth' && typeof finality.value === 'number') {
    return { tag: 'latest', depth: BigInt(finality.value), reorgWindow };
  }
  throw new Error(`No finality policy is known for ${network}`);
}
