import type { BackendFamily, PerFamily } from '@app/domain';
import type {
  FamilyKeyContext,
  FamilySigningContext,
  FamilySigningKeyEnvSpec,
  SigningFamilyDriver,
  SigningKeyCurve,
} from './contract.js';
import {
  eip155SigningDriver,
  signEip155PlainTransfer,
  validateEip155SweepTx,
  type Eip155EvacuateTxRequest,
  type Eip155ReplacementContext,
  type Eip155SweepTxRequest,
  type SignedEip155Tx,
  type UnsignedEip155SweepTxRequest,
} from './eip155.js';
import {
  SOLANA_COMPUTE_BUDGET_PROGRAM_ID,
  solanaSigningDriver,
  validateSolanaSweepInstructions,
  type SolanaInstructionSummary,
  type SolanaSweepAllowlistRequest,
  type SolanaSweepSignRequest,
} from './solana.js';
import {
  computeSuiSecp256k1Digest,
  formatSuiSecp256k1SerializedSignature,
  suiSigningDriver,
  validateSuiSweepCalls,
  type SignedSuiTx,
  type SuiMoveCallSummary,
  type SuiSweepSignRequest,
} from './sui.js';

export {
  SOLANA_COMPUTE_BUDGET_PROGRAM_ID,
  computeSuiSecp256k1Digest,
  eip155SigningDriver,
  formatSuiSecp256k1SerializedSignature,
  signEip155PlainTransfer,
  solanaSigningDriver,
  suiSigningDriver,
  validateEip155SweepTx,
  validateSolanaSweepInstructions,
  validateSuiSweepCalls,
  type Eip155EvacuateTxRequest,
  type Eip155ReplacementContext,
  type Eip155SweepTxRequest,
  type FamilyKeyContext,
  type FamilySigningContext,
  type FamilySigningKeyEnvSpec,
  type SignedEip155Tx,
  type SignedSuiTx,
  type SigningFamilyDriver,
  type SigningKeyCurve,
  type SolanaInstructionSummary,
  type SolanaSweepAllowlistRequest,
  type SolanaSweepSignRequest,
  type SuiMoveCallSummary,
  type SuiSweepSignRequest,
  type UnsignedEip155SweepTxRequest,
};

/**
 * Exhaustive compile-time registry of sweep signing drivers.
 * Adding a new entry to `BACKEND_FAMILIES` causes `tsc` to require its signing driver here.
 */
export const BUILTIN_SIGNING_FAMILIES: PerFamily<
  Readonly<Record<BackendFamily, SigningFamilyDriver<never>>>
> = Object.freeze({
  eip155: eip155SigningDriver,
  solana: solanaSigningDriver,
  sui: suiSigningDriver,
});

const dynamicSigningFamilies = new Map<string, SigningFamilyDriver>();

/**
 * Registers an extension `SigningFamilyDriver` at runtime (for plugin families and tests).
 * Returns a cleanup callback that restores prior state.
 */
export function registerSigningFamily(driver: SigningFamilyDriver): () => void {
  if (driver.family in BUILTIN_SIGNING_FAMILIES) {
    throw new RangeError(`Cannot override built-in signing family "${driver.family}"`);
  }
  const previous = dynamicSigningFamilies.get(driver.family);
  dynamicSigningFamilies.set(driver.family, driver);
  return () => {
    if (previous === undefined) {
      dynamicSigningFamilies.delete(driver.family);
    } else {
      dynamicSigningFamilies.set(driver.family, previous);
    }
  };
}

export function getSigningFamily(family: string): SigningFamilyDriver | undefined {
  return (
    (BUILTIN_SIGNING_FAMILIES as Readonly<Record<string, SigningFamilyDriver>>)[family] ??
    dynamicSigningFamilies.get(family)
  );
}

export function listSigningFamilies(): readonly SigningFamilyDriver[] {
  return [
    ...(Object.values(BUILTIN_SIGNING_FAMILIES) as SigningFamilyDriver[]),
    ...dynamicSigningFamilies.values(),
  ];
}
