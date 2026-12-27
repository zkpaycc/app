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

export interface SolanaSignInInput {
  readonly domain: string;
  readonly address: string;
  readonly statement: string;
  readonly uri: string;
  readonly version: string;
  readonly chainId: string;
  readonly nonce: string;
  readonly issuedAt: string;
}

export interface StoredSignInNonce {
  readonly family: string;
  readonly origin: string;
  readonly issuedAtMs: number;
  readonly address?: string;
  readonly input?: SolanaSignInInput;
  readonly text?: string;
  readonly extra?: Readonly<Record<string, unknown>>;
}

export interface IssuedSignInChallenge {
  readonly stored: StoredSignInNonce;
  readonly responseExtra?: {
    readonly input?: SolanaSignInInput;
    readonly text?: string;
  };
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
  /** Only the networks that we serve have one. */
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
  /** Of the network where a contract wallet lives. Without it only the signature of a key counts. */
  readonly pool?: RpcProviderPool | undefined;
}

/** Throws a 503 when a check needs the chain and no provider answers. */
export interface FamilyAuthDriver {
  issueSignInChallenge(ctx: SignInChallengeContext): IssuedSignInChallenge;
  /** Reads the nonce of a request that is not checked yet, to look up what was issued for it. */
  extractSignInNonce(body: Record<string, unknown>): string;
  verifySignIn(ctx: VerifySignInContext): Promise<VerifiedSignInResult>;
  verifyTextSignature(ctx: VerifyTextSignatureContext): Promise<boolean>;
  /** Whether a wallet that signs as a contract is still controlled by the key of its address. */
  canContractWalletMatchEoa?(ctx: {
    readonly chain: string;
    readonly address: string;
    readonly reader: unknown;
  }): Promise<boolean>;
}

/** What one blockchain family needs to read its chains and check its wallets. Never holds a key. */
export interface ChainFamilyDriver {
  readonly family: string;
  readonly auth: FamilyAuthDriver;
  createReader(pool: RpcProviderPool): unknown;
  /** Pure generic lookup of one transaction by hash/digest on this family. */
  getTransaction(ctx: GetTransactionContext): Promise<GetTransactionResult>;
  /** Whether a provider says that it serves another chain. False when it cannot be asked. */
  servesOtherNetwork(
    provider: ProviderEntry,
    network: Network,
    signal: AbortSignal,
  ): Promise<boolean>;
  inferPublicRpcTransport?(url: string): ProviderTransport;
  /** Says what the providers of a network lack to serve payments. */
  findConfigProblem?(providers: readonly ProviderEntry[]): string | undefined;
}
