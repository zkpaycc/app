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

export interface FamilyKeyContext {
  readonly backend: KeyBackend;
  readonly keyId: string;
}

export interface FamilySigningContext extends FamilyKeyContext {
  readonly registry: RegistryClient;
  /** Refuses a transaction whose highest cost is more than the wallet may still spend today. */
  readonly takeFromDailyCap: (network: string, wallet: string, cost: bigint) => Promise<void>;
}

export interface SigningFamilyDriver<TReq = unknown, TRes = unknown> {
  readonly family: string;
  readonly keyEnv: FamilySigningKeyEnvSpec;
  getAddress?(ctx: FamilyKeyContext): Promise<string>;
  signSweep(ctx: FamilySigningContext, request: TReq): Promise<TRes>;
}
