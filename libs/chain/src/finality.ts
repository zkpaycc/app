import type { RegistryClient } from '@zkpay/registry';

export interface Finality {
  readonly tag: string;
  readonly depth: bigint;
}

/**
 * Resolves the finality policy for a network.
 * When `confirmations` is configured (e.g. via `rpc-config.json`), uses numeric confirmation depth
 * from the tip (`tag: 'latest'`); otherwise falls back to the network's policy in `@zkpay/registry`.
 */
export function finalityOf(
  registry: RegistryClient,
  network: string,
  confirmations?: number,
): Finality {
  if (confirmations !== undefined) {
    if (!Number.isInteger(confirmations) || confirmations < 0) {
      throw new Error(`Invalid confirmation depth ${String(confirmations)} for ${network}`);
    }
    return { tag: 'latest', depth: BigInt(confirmations) };
  }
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
  throw new Error(`No finality policy is known for ${network}`);
}
