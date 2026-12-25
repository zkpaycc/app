import type { BackendFamily, PerFamily } from '@app/domain';
import type { ChainFact, FamilyAdapter, MonitorFamilyInput } from './adapter.js';
import { listEvmFacts } from './evm-facts.js';
import { createEvmAdapter } from './evm.js';
import { createSolanaAdapter } from './solana.js';
import { createSuiAdapter } from './sui.js';

export interface MonitorFamilyFactory {
  readonly family: string;
  createAdapter(input: MonitorFamilyInput): FamilyAdapter;
  listFacts?(input: MonitorFamilyInput): readonly ChainFact[];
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
    createAdapter: createEvmAdapter,
    listFacts: listEvmFacts,
  },
  solana: {
    family: 'solana',
    createAdapter: createSolanaAdapter,
  },
  sui: {
    family: 'sui',
    createAdapter: createSuiAdapter,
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
  input: MonitorFamilyInput,
): FamilyAdapter | undefined {
  return getMonitorFamily(family)?.createAdapter(input);
}
