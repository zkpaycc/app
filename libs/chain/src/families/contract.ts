import type { RegistryClient } from '@zkpay/registry';
import type { RpcProviderPool } from '../provider-pool.js';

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
  readonly t: number; // issued ms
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
  readonly enabledNetworks: readonly string[];
  readonly registry: RegistryClient;
  readonly getRpcUrl: (caip2: string) => string | undefined;
  readonly now?: Date;
}

export interface VerifiedSignInResult {
  readonly account: string; // CAIP-10 with stored canonical address form
  readonly family: string;
  readonly address: string; // stored canonical address form
  readonly chain: string; // CAIP-2
  readonly wallet: 'eoa' | 'contract';
  readonly expirationTime?: Date;
}

export interface VerifyTextSignatureContext {
  readonly address: string;
  readonly text: string;
  readonly signature: string;
  readonly rpcUrl?: string;
}

export interface FamilyAuthDriver {
  /** Builds the nonce challenge stored in Redis + any family-specific fields returned to the client. */
  issueSignInChallenge(ctx: SignInChallengeContext): IssuedSignInChallenge;
  /** Extracts the single-use nonce from `POST /v2/auth/sessions` body before atomic `GETDEL`. */
  extractSignInNonce(body: Record<string, unknown>): string;
  /** Verifies a wallet sign-in payload and returns the canonical CAIP-10 identity. */
  verifySignIn(ctx: VerifySignInContext): Promise<VerifiedSignInResult>;
  /** Verifies a wallet-signed text statement (owner action signatures & wallet-join invites). */
  verifyTextSignature(ctx: VerifyTextSignatureContext): Promise<boolean>;
  /**
   * Optional check allowing a contract-wallet signature to match an EOA wallet row
   * (e.g. EIP-7702 `0xef0100` delegation designator on EVM, `D-173`).
   */
  canContractWalletMatchEoa?(ctx: {
    readonly chain: string;
    readonly address: string;
    readonly reader: unknown;
  }): Promise<boolean>;
}

export interface WrongNetworkRecoveryTransfer {
  readonly source: string;
  readonly asset: string;
  readonly amount: bigint;
  readonly from: string | null;
  readonly match: 'wrong_network' | 'unknown_asset';
}

export interface WrongNetworkRecoveryContext {
  readonly network: string;
  readonly txHash: string;
  readonly depositAddress: string;
  readonly pool: RpcProviderPool;
  readonly registry: RegistryClient;
}

export interface WrongNetworkRecoveryResult {
  readonly txHash: string;
  readonly blockNumber: bigint;
  readonly blockHash: string;
  readonly blockTime: Date;
  readonly transfers: readonly WrongNetworkRecoveryTransfer[];
}

export interface TransactionRequestContext {
  readonly payerAccount: string;
  readonly network: string;
  readonly depositAddress: string;
  readonly asset: string;
  readonly amount: string | null;
  readonly digestBytes: Buffer;
  readonly pool: RpcProviderPool;
}

export interface TransactionRequestResult {
  readonly transaction: string;
  readonly message: string;
}

/**
 * Read-only chain, wallet auth, and API helper driver for one blockchain family (`@app/chain`).
 * Holds ZERO signing keys and NEVER imports `@app/signing` (`D-167`).
 */
export interface ChainFamilyDriver {
  readonly family: string;
  /** Creates a read-only `@zkpay/core` `FamilyReader` backed by an `RpcProviderPool`. */
  createReader(pool: RpcProviderPool): unknown;
  /** Wallet sign-in (CAIP-122) & owner action text-signature verification for this family. */
  readonly auth: FamilyAuthDriver;
  /** Optional wrong-network transaction receipt recovery (`POST /v2/payments/:key/recover`). */
  recoverWrongNetworkTransfer?(
    ctx: WrongNetworkRecoveryContext,
  ): Promise<WrongNetworkRecoveryResult>;
  /** Optional server-assisted transaction request builder (e.g. Solana Pay `/api/solana/tx/:digest`). */
  readonly transactionRequestChannel?: string;
  buildTransactionRequest?(ctx: TransactionRequestContext): Promise<TransactionRequestResult>;
}

/**
 * Resolves the primary CAIP-2 network for `family` matching `isTestnet` from the loaded registry
 * snapshot (preferring enabled networks when configured). Never hardcodes chain IDs.
 */
export function resolvePrimaryFamilyNetwork(
  registry: RegistryClient,
  family: string,
  isTestnet: boolean,
  enabledNetworks: readonly string[] = [],
): string | undefined {
  const familyNets = registry.listNetworks({ family });
  if (familyNets.length === 0) return undefined;

  if (enabledNetworks.length > 0) {
    const enabledSet = new Set(enabledNetworks);
    const enabledMatch = familyNets.find(
      (n) => enabledSet.has(n.caip2) && n.testnet === isTestnet,
    );
    if (enabledMatch !== undefined) return enabledMatch.caip2;
  }

  const modeMatch = familyNets.find((n) => n.testnet === isTestnet);
  if (modeMatch !== undefined) return modeMatch.caip2;

  return familyNets[0]?.caip2;
}
