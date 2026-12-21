import type { RegistryClient } from '@zkpay/registry';
import type { KeyBackend } from '../kms.js';

export type SigningKeyCurve = 'secp256k1' | 'ed25519';

export interface FamilySigningKeyEnvSpec {
  readonly curve: SigningKeyCurve;
  /** Cloud KMS key resource env var name (e.g. `KMS_EVM_KEY_NAME`). */
  readonly kmsEnvVar: string;
  /** Local-dev key env var name (e.g. `LOCAL_EVM_PRIVATE_KEY`). */
  readonly localEnvVar: string;
  /** Local-dev key id registered in `LocalDevKeyBackend`. */
  readonly localKeyId: string;
}

export interface FamilySigningContext {
  readonly backend: KeyBackend;
  readonly registry: RegistryClient;
  readonly keyId: string;
  readonly reserveGasCap: (network: string, estimatedFee: bigint) => void;
}

/**
 * Per-family sweep signing allowlist & transaction signing driver (`@app/signing`, `SWP-03`).
 * Strictly isolated from `apps/api` and `apps/monitor` (`D-167`).
 */
export interface SigningFamilyDriver<TReq = unknown, TRes = unknown> {
  readonly family: string;
  readonly keyEnv: FamilySigningKeyEnvSpec;
  signSweep(ctx: FamilySigningContext, request: TReq): Promise<TRes>;
}
