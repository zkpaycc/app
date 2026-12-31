import type { BlockAdapter, BlockAdapterOptions } from '../../core/adapter.js';
import { EvmFinality } from './evm-finality.js';
import { EvmNetwork } from './evm-network.js';
import { EvmScanner } from './evm-scanner.js';

export function createEvmAdapter({
  network: id,
  pool,
  registry,
}: BlockAdapterOptions): BlockAdapter {
  const network = new EvmNetwork(id, registry);
  return {
    family: 'eip155',
    network: id,
    scanner: new EvmScanner(network, pool),
    finality: new EvmFinality(id, pool, registry),
  };
}
