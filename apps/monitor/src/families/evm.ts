import type { FamilyAdapter, MonitorFamilyInput } from './adapter.js';
import { EvmFinality } from './evm-finality.js';
import { EvmNetwork } from './evm-network.js';
import { EvmScanner } from './evm-scanner.js';
import { EvmTracer } from './evm-tracer.js';

export function createEvmAdapter({
  network: id,
  pool,
  registry,
  confirmations,
}: MonitorFamilyInput): FamilyAdapter {
  const network = new EvmNetwork(id, registry);
  const canTrace = pool.providers.some(({ capabilities }) => capabilities.trace);
  return {
    family: 'eip155',
    network: id,
    scanner: new EvmScanner(network, pool),
    finality: new EvmFinality(id, pool, registry, confirmations),
    ...(canTrace ? { tracer: new EvmTracer(network, pool) } : {}),
  };
}
