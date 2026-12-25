import type { BackendFamily, PerFamily } from '@app/domain';
import type { SweepExecutor, SweepExecutorOptions } from '../executors/contract.js';
import { EvmSweepExecutor } from '../executors/evm.js';
import { SolanaSweepExecutor } from '../executors/solana.js';
import { SuiSweepExecutor } from '../executors/sui.js';

export interface SweeperFamilyFactory {
  readonly family: string;
  createExecutor(options: SweepExecutorOptions): SweepExecutor;
}

export const BUILTIN_SWEEPER_FAMILIES: PerFamily<
  Readonly<Record<BackendFamily, SweeperFamilyFactory>>
> = Object.freeze({
  eip155: {
    family: 'eip155',
    createExecutor: (options) => new EvmSweepExecutor(options),
  },
  solana: {
    family: 'solana',
    createExecutor: (options) => new SolanaSweepExecutor(options),
  },
  sui: {
    family: 'sui',
    createExecutor: (options) => new SuiSweepExecutor(options),
  },
});

const addedFamilies = new Map<string, SweeperFamilyFactory>();

export function registerSweeperFamily(factory: SweeperFamilyFactory): () => void {
  const { family } = factory;
  if (family in BUILTIN_SWEEPER_FAMILIES) {
    throw new RangeError(`Cannot override built-in sweeper family "${family}"`);
  }
  const previous = addedFamilies.get(family);
  addedFamilies.set(family, factory);
  return () => {
    if (previous === undefined) addedFamilies.delete(family);
    else addedFamilies.set(family, previous);
  };
}

export function getSweeperFamily(family: string): SweeperFamilyFactory | undefined {
  return (
    (BUILTIN_SWEEPER_FAMILIES as Readonly<Record<string, SweeperFamilyFactory>>)[family] ??
    addedFamilies.get(family)
  );
}
