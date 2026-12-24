import type { FamilyAdapter } from './adapter.js';
import { EvmFinality } from './evm-finality.js';
import { EvmScanner, type EvmScannerOptions } from './evm-scanner.js';

export function createEvmAdapter(options: EvmScannerOptions): FamilyAdapter {
  const { network, pool, registry } = options;
  return {
    family: 'eip155',
    network,
    scanner: new EvmScanner(options),
    finality: new EvmFinality(network, pool, registry),
  };
}
