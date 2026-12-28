import type { RegistryClient } from '@zkpay/registry';
import type { Kms } from '../kms.js';

export type SigningKeyCurve = 'secp256k1' | 'ed25519';

export interface FamilySigningKeyEnvSpec {
  readonly curve: SigningKeyCurve;
  readonly kmsEnvVar: string;
  readonly localEnvVar: string;
  readonly localKeyId: string;
}

export interface FamilyKeyContext {
  readonly kms: Kms;
  readonly keyId: string;
}

export interface FamilySigningContext extends FamilyKeyContext {
  readonly registry: RegistryClient;
  /** Refuses a transaction whose highest cost is more than the wallet may still spend today. */
  readonly takeFromDailyCap: (network: string, wallet: string, cost: bigint) => Promise<void>;
}

export interface SigningFamilyDriver<
  Request = never,
  Result = unknown,
  Wallet extends string = string,
  CancelRequest = never,
  EvacuateRequest = never,
> {
  readonly family: string;
  readonly keyEnv: FamilySigningKeyEnvSpec;
  getAddress(context: FamilyKeyContext): Promise<Wallet>;
  /** Refuses with a `SigningPolicyError` whatever does more than sweep to the wallets of its ids. */
  signSweep(context: FamilySigningContext, request: Request): Promise<Result>;
  /** Optional: signs a same-nonce zero-value self-cancel replacement for nonce-based chains. */
  signCancel?(context: FamilySigningContext, request: CancelRequest): Promise<Result>;
  /** Optional: signs a rescue transfer to the configured `evacuateTo` address. */
  signEvacuate?(
    context: FamilyKeyContext,
    request: EvacuateRequest,
    evacuateTo: string | undefined,
  ): Promise<Result>;
}
