import type { Network, RegistryClient } from '@zkpay/registry';
import type { RpcProviderPool } from '../provider-pool.js';
import type { ProviderEntry, ProviderTransport } from '../rpc-config.js';
import type { GetTransactionResult } from '../transaction.js';

export interface GetTransactionContext {
  readonly network: Network;
  readonly txHash: string;
  readonly pool: RpcProviderPool;
  readonly registry: RegistryClient;
  readonly confirmations?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface StoredSignInNonce {
  readonly family: string;
  readonly origin: string;
  readonly issuedAtMs: number;
  readonly address?: string;
  readonly challenge?: Readonly<Record<string, unknown>>;
}

export interface IssuedSignInChallenge {
  readonly stored: StoredSignInNonce;
  readonly responseExtra?: Readonly<Record<string, unknown>>;
}

export interface SignInChallengeContext {
  readonly nonce: string;
  readonly origin: string;
  readonly domain: string;
  readonly issuedAtIso: string;
  readonly nowMs: number;
  readonly address?: string;
  readonly nodeEnv: string;
  readonly registry: RegistryClient;
}

export interface VerifySignInContext {
  readonly stored: StoredSignInNonce;
  readonly nonce: string;
  readonly body: Record<string, unknown>;
  readonly nodeEnv: string;
  readonly registry: RegistryClient;
  readonly getPool: (caip2: string) => RpcProviderPool | undefined;
}

export interface VerifiedSignInResult {
  /** CAIP-10. */
  readonly account: string;
  readonly family: string;
  /** As the database holds it. */
  readonly address: string;
  /** CAIP-2. */
  readonly chain: string;
  readonly wallet: 'eoa' | 'contract';
  readonly expirationTime?: Date;
}

export interface VerifyTextSignatureContext {
  readonly address: string;
  readonly text: string;
  readonly signature: string;
  /** Without it a contract wallet cannot be checked, and only the signature of a key counts. */
  readonly pool?: RpcProviderPool | undefined;
}

/** Throws a 503 when a check needs the chain and no provider answers. */
export interface FamilyAuthDriver {
  issueSignInChallenge(ctx: SignInChallengeContext): IssuedSignInChallenge;
  extractSignInNonce(body: Record<string, unknown>): string;
  verifySignIn(ctx: VerifySignInContext): Promise<VerifiedSignInResult>;
  verifyTextSignature(ctx: VerifyTextSignatureContext): Promise<boolean>;
  /** Whether the key of the address still controls a wallet that signs as a contract. */
  canContractWalletMatchEoa?(ctx: {
    readonly chain: string;
    readonly address: string;
    readonly reader: unknown;
  }): Promise<boolean>;
}

export interface ChainFamilyDriver {
  readonly family: string;
  readonly auth: FamilyAuthDriver;
  createReader(pool: RpcProviderPool): unknown;
  getTransaction(ctx: GetTransactionContext): Promise<GetTransactionResult>;
  /** False when the provider cannot tell. */
  servesOtherNetwork(
    provider: ProviderEntry,
    network: Network,
    signal: AbortSignal,
  ): Promise<boolean>;
  inferPublicRpcTransport?(url: string): ProviderTransport;
  findConfigProblem?(providers: readonly ProviderEntry[]): string | undefined;
}
