import type { RpcProviderPool } from '@app/chain';
import type { StructuredLogger } from '@app/domain';
import type { SigningService } from '@app/signing';
import type { RegistryClient } from '@zkpay/registry';

/**
 * Pure leaf contract between chain-agnostic orchestration (`core/`) and blockchain-specific
 * execution mechanics (`adapters/`).
 *
 * Adapters MUST NOT import `@app/db`, `bullmq`, or core orchestration modules.
 */

export interface TransferItem {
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

export type ItemKey = Pick<TransferItem, 'digest' | 'asset'>;

export interface ItemFailure extends ItemKey {
  readonly reason: string;
}

export type ItemRef = ItemKey & Pick<TransferItem, 'depositAddress'>;

/** Plain read-only view of a tracked transaction so adapters never depend on TypeORM. */
export interface TrackedTx {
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
  /** Maximum items packed into one on-chain transaction (20 for EVM/TON/TRON; 1 for Solana/Sui). */
  readonly maxBatchSize: number;
  /** Optional weight ceiling per batch (e.g. 10_000_000n gas on EVM). */
  readonly maxBatchWeight?: bigint;
  /** Maximum concurrent batch submission jobs for this network (1 on nonce chains; 16 on Solana/Sui). */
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

export interface AccountState {
  /** Native-coin balance the signer may spend (after any chain reserve and pending fee caps). */
  readonly spendableNative: bigint;
  /** If set, chain's latest nonce fell below a mined nonce and transactions from here on must be reopened. */
  readonly reorgFromNonce?: bigint;
  /**
   * Optional hint for single-pass deterministic callers (`runPassOnce`) that only one transaction
   * should run in the current pass (e.g. Sui consolidating owned gas coins into address balance).
   */
  readonly singleTxOnly?: boolean;
}

export interface PreparedItem {
  readonly item: TransferItem;
  /** Live on-chain transferable amount in asset smallest units. */
  readonly onChainAmount: bigint;
  /** Estimated native-coin cost of executing this item alone (used for economics margin check). */
  readonly estimatedCostNative: bigint;
  /** Worst-case native-coin fee cap for this item (used for signer affordability check). */
  readonly maxFeeNative: bigint;
  /** Optional packing weight (e.g. EVM gasLimit for this item). */
  readonly batchWeight?: bigint;
}

export type SimulationOutcome<P extends PreparedItem = PreparedItem> =
  | { readonly kind: 'ready'; readonly prepared: P }
  /** Already empty or below threshold on-chain — postpone without counting a failure. */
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
  /** Items inside an otherwise succeeded batch that failed individually. */
  readonly itemFailures?: readonly ItemFailure[];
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

export type TxStatus =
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
 * Pure chain execution adapter for one network.
 * Decides nothing about DB state, schedules, economics thresholds, retries, or giving up.
 */
export interface TxAdapter<
  Prepared extends PreparedItem = PreparedItem,
  State extends AccountState = AccountState,
> {
  readonly family: string;
  readonly network: string;
  readonly capabilities: AdapterCapabilities;

  getSignerAddress(): Promise<string>;

  /**
   * Reads chain/signer state before simulating or submitting transactions.
   * `pendingFeeCaps` is the sum of `fee_cap` across all currently pending txs of `signer`.
   * `pendingCount` is the number of currently pending txs of `signer`.
   */
  getAccountState(
    signer: string,
    pendingFeeCaps: bigint,
    pendingCount: number,
    items: readonly TransferItem[],
  ): Promise<State>;

  /** Reads live balance and simulates executing ONE item on-chain. */
  simulate(item: TransferItem, state: State): Promise<SimulationOutcome<Prepared>>;

  /** Builds and signs a transaction for 1..N prepared items. */
  buildAndSign(items: readonly Prepared[], state: State): Promise<SignedTx>;

  /** Single broadcast across all configured RPC providers. Never retries internally. */
  broadcast(rawTx: Buffer, txHash: string): Promise<BroadcastOutcome>;

  /** Checks on-chain status of one logical tracked transaction (and any replacement versions). */
  getTransactionStatus(
    versions: readonly TrackedTx[],
    items: readonly ItemRef[],
    signer: string,
  ): Promise<TxStatus>;

  /** Optional hook to release any adapter-held resource if submission aborts before broadcast. */
  releaseAccountState?(state: State): void;

  /** Optional (when `supportsReplacement` is true): builds & signs a fee-bumped replacement. */
  buildReplacement?(
    versions: readonly TrackedTx[],
    itemIds: readonly Buffer[],
    options: {
      readonly signer: string;
      readonly force: boolean;
      readonly bumpStep: number;
      readonly behindFeeCaps: bigint;
      readonly canSign?: () => boolean;
    },
  ): Promise<ReplacementOutcome>;

  /** Optional (when `supportsCancel` is true): builds & signs a 21k-gas 0-value self-cancel. */
  buildCancel?(
    versions: readonly TrackedTx[],
    options: {
      readonly signer: string;
      readonly bumpStep: number;
      readonly behindFeeCaps: bigint;
      readonly canSign?: () => boolean;
    },
  ): Promise<CancelOutcome>;
}

export interface AdapterOptions {
  readonly network: string;
  readonly pool: RpcProviderPool;
  readonly registry: RegistryClient;
  readonly signing: SigningService;
  readonly confirmations?: number | undefined;
  readonly logger: StructuredLogger;
}

export interface AdapterFactory {
  readonly family: string;
  createAdapter(options: AdapterOptions): TxAdapter;
}
