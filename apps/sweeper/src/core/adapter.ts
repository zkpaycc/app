import type { RpcProviderPool } from '@app/chain';
import type { StructuredLogger } from '@app/domain';
import type { SigningService } from '@app/signing';
import type { RegistryClient } from '@zkpay/registry';

/**
 * Pure leaf contract between chain-agnostic sweeping business logic (`core/`)
 * and blockchain-specific mechanics (`adapters/`).
 *
 * Adapters MUST NOT import `@app/db`, `bullmq`, `SweepStore`, `SweepEconomics`,
 * `SweepLease`, `SweepEngine`, or `SweepFlow`.
 */

export interface DueBalance {
  readonly digest: Buffer;
  readonly asset: string;
  readonly threshold: bigint;
  readonly idBytes: Buffer;
  readonly depositAddress: string;
  readonly destination: Buffer;
  readonly attempts: number;
  readonly lastError: string | null;
  readonly maxBatchSize: number | null;
}

export type BalanceKey = Pick<DueBalance, 'digest' | 'asset'>;

export interface SweepFailure extends BalanceKey {
  readonly reason: string;
}

export type ClaimedBalance = BalanceKey & Pick<DueBalance, 'depositAddress'>;

/** Plain read-only view of an in-flight transaction row so adapters never depend on TypeORM. */
export interface InFlightRecord {
  readonly id: string;
  readonly network: string;
  readonly signerAddress: string;
  readonly nonce: string | null;
  readonly purpose: string;
  readonly rawTx: Buffer;
  readonly txHash: string;
  readonly feeCap: string;
  readonly validUntil: string | null;
  readonly status: string;
  readonly digests: readonly Buffer[];
  readonly replacesId: string | null;
  readonly broadcastAt: Date | null;
  readonly createdAt: Date;
}

export interface AdapterCapabilities {
  /** Maximum balances packed into one on-chain transaction (20 for EVM/TON/TRON; 1 for Solana/Sui). */
  readonly maxBatchSize: number;
  /** Optional weight ceiling per batch (e.g. 10_000_000n gas on EVM). */
  readonly maxBatchWeight?: bigint;
  /** Maximum concurrent batch submission jobs for this network (1 on nonce chains; 8 on Solana/Sui). */
  readonly workerConcurrency: number;
  /** 'nonce': sequential per-sender nonce; 'expiry': blockhash/epoch validity window. */
  readonly accountModel: 'nonce' | 'expiry';
  /** Whether the chain supports same-nonce fee-bump replacement (EVM: true). */
  readonly supportsReplacement: boolean;
  /** Whether the chain supports a cheap 0-value self-cancel replacement (EVM: true). */
  readonly supportsCancel: boolean;
  /** Whether broadcast returns final execution synchronously (Sui: true). */
  readonly synchronousFinality: boolean;
}

export interface SweepContext {
  /** Native-coin balance the operator wallet may spend (after any chain reserve and in-flight fee caps). */
  readonly spendableNative: bigint;
  /** If set, chain's latest nonce fell below a mined nonce and transactions from here on must be reopened. */
  readonly reorgFromNonce?: bigint;
  /**
   * Optional hint for single-pass deterministic callers (`runPassOnce`) that only one sweep should
   * run in the current pass (e.g. Sui consolidating owned gas coins into address balance).
   */
  readonly singleSweepOnly?: boolean;
}

export interface PreparedBalance {
  readonly balance: DueBalance;
  /** Live on-chain sweepable amount in asset smallest units. */
  readonly onChainAmount: bigint;
  /** Estimated native-coin cost of sweeping this balance alone (used for economics margin check). */
  readonly estimatedCostNative: bigint;
  /** Worst-case native-coin fee cap for this balance (used for wallet affordability check). */
  readonly maxFeeNative: bigint;
  /** Optional packing weight (e.g. EVM gasLimit for this item). */
  readonly batchWeight?: bigint;
}

export type InspectOutcome<P extends PreparedBalance = PreparedBalance> =
  | { readonly kind: 'ready'; readonly prepared: P }
  /** Already swept or below threshold on-chain — postpone without counting a failure. */
  | { readonly kind: 'skip'; readonly reason?: string }
  /** Simulation reverted, token/account frozen, or destination refused payout — count a failure. */
  | { readonly kind: 'failed'; readonly reason: string }
  /** No node could answer cleanly — postpone without counting a failure. */
  | { readonly kind: 'unavailable'; readonly reason: string };

export interface SignedTx {
  readonly signerAddress: string;
  readonly nonce?: string | null;
  readonly rawTx: Buffer;
  readonly txHash: string;
  readonly feeCap: bigint;
  readonly validUntil?: string | null;
}

export interface MinedOutcome {
  readonly txHash: string;
  readonly succeeded: boolean;
  readonly revertReason?: string;
  /** Balances inside an otherwise succeeded batch that failed individually (e.g. EVM SweepFailed/PayoutDeferred). */
  readonly itemFailures?: readonly SweepFailure[];
}

export type RefusalCategory =
  | 'nonce_stale'
  | 'nonce_ahead'
  | 'insufficient_funds'
  | 'replacement_underpriced'
  | 'precondition_failed'
  | 'permanent'
  | 'tx_rejected';

export type BroadcastOutcome =
  | { readonly kind: 'accepted' }
  | { readonly kind: 'finalized'; readonly outcome: MinedOutcome }
  | { readonly kind: 'refused'; readonly reason: string; readonly category: RefusalCategory }
  | { readonly kind: 'unclear'; readonly reason: string };

export type InFlightStatus =
  | { readonly kind: 'pending'; readonly shouldResend: boolean }
  | { readonly kind: 'mined'; readonly outcome: MinedOutcome }
  | { readonly kind: 'expired'; readonly reason: string; readonly isLifetimeExpiry?: boolean }
  | { readonly kind: 'reorged'; readonly fromNonce: bigint };

export type ReplacementOutcome =
  | { readonly kind: 'signed'; readonly tx: SignedTx }
  | { readonly kind: 'keep_waiting' }
  | {
      readonly kind: 'cannot_bump';
      readonly reason: string;
      readonly systemic: boolean;
      readonly error?: Error;
    };

export type CancelOutcome =
  | { readonly kind: 'signed'; readonly tx: SignedTx }
  | { readonly kind: 'cannot_cancel'; readonly reason: string };

/**
 * Pure chain adapter for one network.
 * Decides nothing about DB state, schedules, economics thresholds, retries, or giving up.
 */
export interface BlockchainSweepAdapter<
  Prepared extends PreparedBalance = PreparedBalance,
  Context extends SweepContext = SweepContext,
> {
  readonly family: string;
  readonly network: string;
  readonly capabilities: AdapterCapabilities;

  getOperatorAddress(): Promise<string>;

  /**
   * Reads chain/wallet state before inspecting or submitting balances.
   * `inFlightFeeCaps` is the sum of `fee_cap` across all currently in-flight txs of `wallet`.
   * `inFlightCount` is the number of currently in-flight txs of `wallet`.
   */
  readContext(
    wallet: string,
    inFlightFeeCaps: bigint,
    inFlightCount: number,
    balances: readonly DueBalance[],
  ): Promise<Context>;

  /** Reads live balance and simulates sweeping ONE balance on-chain. */
  inspectBalance(balance: DueBalance, context: Context): Promise<InspectOutcome<Prepared>>;

  /** Builds and signs a transaction for 1..N prepared balances (already checked for economics). */
  buildAndSign(items: readonly Prepared[], context: Context): Promise<SignedTx>;

  /** Single broadcast across all configured RPC providers. Never retries internally. */
  broadcast(rawTx: Buffer, txHash: string): Promise<BroadcastOutcome>;

  /** Checks on-chain state of one logical in-flight transaction (and any replacement versions). */
  checkInFlight(
    versions: readonly InFlightRecord[],
    claimedBalances: readonly ClaimedBalance[],
    wallet: string,
  ): Promise<InFlightStatus>;

  /** Optional hook to release any adapter-held resource (e.g. Sui coin-consolidation lock) if submission aborts before broadcast. */
  releaseContext?(context: Context): void;

  /** Optional (when `supportsReplacement` is true): builds & signs a fee-bumped replacement. */
  buildReplacement?(
    versions: readonly InFlightRecord[],
    paymentIds: readonly Buffer[],
    options: {
      readonly wallet: string;
      readonly force: boolean;
      readonly bumpStep: number;
      readonly behindFeeCaps: bigint;
      readonly canSign?: () => boolean;
    },
  ): Promise<ReplacementOutcome>;

  /** Optional (when `supportsCancel` is true): builds & signs a 21k-gas 0-value self-cancel. */
  buildCancel?(
    versions: readonly InFlightRecord[],
    options: {
      readonly wallet: string;
      readonly bumpStep: number;
      readonly behindFeeCaps: bigint;
      readonly canSign?: () => boolean;
    },
  ): Promise<CancelOutcome>;
}

export interface SweepAdapterOptions {
  readonly network: string;
  readonly pool: RpcProviderPool;
  readonly registry: RegistryClient;
  readonly signing: SigningService;
  readonly logger: StructuredLogger;
}

export interface SweepAdapterFactory {
  readonly family: string;
  createAdapter(options: SweepAdapterOptions): BlockchainSweepAdapter;
}
