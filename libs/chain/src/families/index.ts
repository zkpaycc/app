import type { BackendFamily, PerFamily } from '@app/domain';
import type { RpcProviderPool } from '../provider-pool.js';
import {
  resolvePrimaryFamilyNetwork,
  type ChainFamilyDriver,
  type FamilyAuthDriver,
  type IssuedSignInChallenge,
  type SignInChallengeContext,
  type SolanaSignInInput,
  type StoredSignInNonce,
  type TransactionRequestContext,
  type TransactionRequestResult,
  type VerifiedSignInResult,
  type VerifySignInContext,
  type VerifyTextSignatureContext,
  type WrongNetworkRecoveryContext,
  type WrongNetworkRecoveryResult,
  type WrongNetworkRecoveryTransfer,
} from './contract.js';
import {
  createPoolEip155Reader,
  eip155ChainFamily,
  verifyEip155SignIn,
} from './eip155.js';
import {
  buildSolanaSignInText,
  createPoolSolanaReader,
  solanaChainFamily,
  verifyEd25519Signature,
  verifySolanaSignIn,
} from './solana.js';
import {
  buildSuiSignInText,
  createPoolSuiReader,
  suiChainFamily,
  verifySuiSignIn,
} from './sui.js';

export {
  buildSolanaSignInText,
  buildSuiSignInText,
  createPoolEip155Reader,
  createPoolSolanaReader,
  createPoolSuiReader,
  eip155ChainFamily,
  resolvePrimaryFamilyNetwork,
  solanaChainFamily,
  suiChainFamily,
  verifyEd25519Signature,
  verifyEip155SignIn,
  verifySolanaSignIn,
  verifySuiSignIn,
  type ChainFamilyDriver,
  type FamilyAuthDriver,
  type IssuedSignInChallenge,
  type SignInChallengeContext,
  type SolanaSignInInput,
  type StoredSignInNonce,
  type TransactionRequestContext,
  type TransactionRequestResult,
  type VerifiedSignInResult,
  type VerifySignInContext,
  type VerifyTextSignatureContext,
  type WrongNetworkRecoveryContext,
  type WrongNetworkRecoveryResult,
  type WrongNetworkRecoveryTransfer,
};

/**
 * Exhaustive compile-time table of read-only chain/auth drivers.
 * Adding a new entry to `BACKEND_FAMILIES` causes `tsc` to require its driver here.
 */
export const BUILTIN_CHAIN_FAMILIES: PerFamily<Readonly<Record<BackendFamily, ChainFamilyDriver>>> =
  Object.freeze({
    eip155: eip155ChainFamily,
    solana: solanaChainFamily,
    sui: suiChainFamily,
  });

const dynamicChainFamilies = new Map<string, ChainFamilyDriver>();

/**
 * Registers an extension `ChainFamilyDriver` at runtime (for plugin families and tests).
 * Returns a cleanup callback that restores prior state.
 */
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

export function listChainFamilies(): readonly ChainFamilyDriver[] {
  return [...Object.values(BUILTIN_CHAIN_FAMILIES), ...dynamicChainFamilies.values()];
}

export function createPoolReaderForFamily(
  family: string,
  pool: RpcProviderPool,
): unknown {
  return getChainFamily(family)?.createReader(pool);
}

export function getChainFamilyByTxRequestChannel(
  channel: string,
): ChainFamilyDriver | undefined {
  return listChainFamilies().find((d) => d.transactionRequestChannel === channel);
}
