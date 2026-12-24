import type { ProviderEntry, RpcProviderPool } from '@app/chain';
import type { BackendFamily, PerFamily } from '@app/domain';
import type { RegistryClient } from '@zkpay/registry';
import type { FamilyAdapter } from './adapter.js';
import { probeEvmChainCapabilities, type ChainWatchProbeReport } from './evm-probe.js';
import { EvmMonitorAdapter } from './evm.js';
import { SolanaMonitorAdapter } from './solana.js';
import { SuiMonitorAdapter } from './sui.js';

export type { ChainWatchProbeReport };

export interface ChainWatchProbeInput {
  readonly network: string;
  readonly pool: RpcProviderPool;
  readonly registry: RegistryClient;
}

export interface CreateMonitorAdapterInput {
  readonly network: string;
  readonly pool: RpcProviderPool;
  readonly providers: readonly ProviderEntry[];
  readonly registry: RegistryClient;
}

export interface MonitorFamilyFactory {
  readonly family: string;
  createAdapter(input: CreateMonitorAdapterInput): FamilyAdapter;
  probeCapabilities?(input: ChainWatchProbeInput): Promise<ChainWatchProbeReport>;
}

/**
 * Exhaustive compile-time registry of monitor adapter factories.
 * Adding a new entry to `BACKEND_FAMILIES` causes `tsc` to require its monitor factory here.
 */
export const BUILTIN_MONITOR_FAMILIES: PerFamily<
  Readonly<Record<BackendFamily, MonitorFamilyFactory>>
> = Object.freeze({
  eip155: {
    family: 'eip155',
    createAdapter({ network, pool, providers, registry }) {
      return new EvmMonitorAdapter({
        network,
        pool,
        registry,
        enableTraces: providers.some((p) => p.capabilities.trace),
      });
    },
    probeCapabilities({ network, pool, registry }) {
      return probeEvmChainCapabilities(network, pool, registry);
    },
  },
  solana: {
    family: 'solana',
    createAdapter({ network, pool, registry }) {
      return new SolanaMonitorAdapter({
        network,
        pool,
        registry,
      });
    },
  },
  sui: {
    family: 'sui',
    createAdapter({ network, pool, registry }) {
      return new SuiMonitorAdapter({
        network,
        pool,
        registry,
      });
    },
  },
});

const dynamicMonitorFamilies = new Map<string, MonitorFamilyFactory>();

/**
 * Registers an extension `MonitorFamilyFactory` at runtime (for plugin families and tests).
 * Returns a cleanup callback that restores prior state.
 */
export function registerMonitorFamily(factory: MonitorFamilyFactory): () => void {
  if (factory.family in BUILTIN_MONITOR_FAMILIES) {
    throw new RangeError(`Cannot override built-in monitor family "${factory.family}"`);
  }
  const previous = dynamicMonitorFamilies.get(factory.family);
  dynamicMonitorFamilies.set(factory.family, factory);
  return () => {
    if (previous === undefined) {
      dynamicMonitorFamilies.delete(factory.family);
    } else {
      dynamicMonitorFamilies.set(factory.family, previous);
    }
  };
}

export function getMonitorFamily(family: string): MonitorFamilyFactory | undefined {
  return (
    (BUILTIN_MONITOR_FAMILIES as Readonly<Record<string, MonitorFamilyFactory>>)[family] ??
    dynamicMonitorFamilies.get(family)
  );
}

export function createMonitorAdapter(
  family: string,
  input: CreateMonitorAdapterInput,
): FamilyAdapter | undefined {
  return getMonitorFamily(family)?.createAdapter(input);
}
