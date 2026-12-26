import type { StructuredLogger } from '@app/domain';
import type { Network } from '@zkpay/registry';
import { CHAIN_FAMILIES } from './families/index.js';
import { RpcProviderPool } from './provider-pool.js';
import type { ProviderEntry } from './rpc-config.js';

/** Leaves out a provider that serves another chain, which a wrong URL in the config can bring. */
export function createProviderPool({
  network,
  ...options
}: {
  readonly network: Network;
  readonly providers: readonly ProviderEntry[];
  readonly answerWithinMs?: number;
  readonly logger?: StructuredLogger;
}): RpcProviderPool {
  const family = CHAIN_FAMILIES.get(network.family);
  if (family === undefined) {
    throw new Error(`No chain driver for ${network.caip2}`);
  }
  return new RpcProviderPool({
    ...options,
    network: network.caip2,
    servesOtherNetwork: (provider, signal) => family.servesOtherNetwork(provider, network, signal),
  });
}
