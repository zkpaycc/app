import type { BackendFamily, PerFamily } from '@app/domain';
import type { RpcProviderPool } from '../provider-pool.js';
import type { ChainFamilyDriver } from './contract.js';
import { eip155ChainFamily } from './eip155.js';
import { solanaChainFamily } from './solana.js';
import { suiChainFamily } from './sui.js';

export * from './contract.js';
export { buildSolanaSignInText } from './solana-sign-in.js';

/** `tsc` asks for the driver here when a family is added to `BACKEND_FAMILIES`. */
export const BUILTIN_CHAIN_FAMILIES: PerFamily<Readonly<Record<BackendFamily, ChainFamilyDriver>>> =
  Object.freeze({
    eip155: eip155ChainFamily,
    solana: solanaChainFamily,
    sui: suiChainFamily,
  });

const dynamicChainFamilies = new Map<string, ChainFamilyDriver>();

/** Adds a family at runtime. Returns a function that takes it out again. */
export function registerChainFamily(driver: ChainFamilyDriver): () => void {
  if (driver.family in BUILTIN_CHAIN_FAMILIES) {
    throw new RangeError(`Cannot override built-in chain family "${driver.family}"`);
  }
  const previous = dynamicChainFamilies.get(driver.family);
  dynamicChainFamilies.set(driver.family, driver);
  return () => {
    if (previous === undefined) {
      dynamicChainFamilies.delete(driver.family);
    } else {
      dynamicChainFamilies.set(driver.family, previous);
    }
  };
}

export function getChainFamily(family: string): ChainFamilyDriver | undefined {
  return (
    (BUILTIN_CHAIN_FAMILIES as Readonly<Record<string, ChainFamilyDriver>>)[family] ??
    dynamicChainFamilies.get(family)
  );
}

export function hasChainFamily(family: string): boolean {
  return getChainFamily(family) !== undefined;
}

export function createPoolReaderForFamily(family: string, pool: RpcProviderPool): unknown {
  return getChainFamily(family)?.createReader(pool);
}
