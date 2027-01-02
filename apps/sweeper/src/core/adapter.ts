import type { RpcProviderPool } from '@app/chain';
import type { StructuredLogger } from '@app/domain';
import type { SigningService } from '@app/signing';
import type { RegistryClient } from '@zkpay/registry';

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
  readonly maxBatchSize: number;
  readonly maxBatchWeight?: bigint;
  readonly workerConcurrency: number;
  readonly accountModel: 'nonce' | 'expiry';
  readonly supportsReplacement: boolean;
  readonly supportsCancel: boolean;
  readonly synchronousFinality: boolean;
}

export interface AccountState {
  /** The fee caps of pending transactions and the reserve of the chain are already taken off. */
  readonly spendableNative: bigint;
  /** The next nonce on chain. A reorg dropped what we have as mined from there on. */
  readonly reorgFromNonce?: bigint;
  readonly singleTxOnly?: boolean;
}

export interface PreparedItem {
  readonly item: TransferItem;
  readonly onChainAmount: bigint;
  readonly estimatedCostNative: bigint;
  readonly batchWeight?: bigint;
}

export type SimulationOutcome<P extends PreparedItem = PreparedItem> =
  | { readonly kind: 'ready'; readonly prepared: P }
  | { readonly kind: 'skip'; readonly reason?: string }
  /** Counts as a failed attempt, so only for what the payment itself causes. */
  | { readonly kind: 'failed'; readonly reason: string };

export interface SignedTx {
  readonly signerAddress: string;
  readonly nonce?: string | null;
  readonly rawTx: Buffer;
  readonly txHash: string;
  readonly feeCap: bigint;
  readonly validUntil?: string | null;
}

export interface PreparedTx {
  readonly feeCap: bigint;
  sign(): Promise<SignedTx>;
}

/** Why a mined transaction failed when no payment in it is to blame. */
export type RevertCategory = 'item_changed' | 'chain_busy';

export interface MinedOutcome {
  readonly txHash: string;
  readonly succeeded: boolean;
  readonly revertReason?: string;
  readonly revertCategory?: RevertCategory;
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

export interface TxAdapter<
  Prepared extends PreparedItem = PreparedItem,
  State extends AccountState = AccountState,
> {
  readonly network: string;
  readonly capabilities: AdapterCapabilities;

  getSignerAddress(): Promise<string>;

  getAccountState(
    signer: string,
    pendingFeeCaps: bigint,
    pendingCount: number,
    items: readonly TransferItem[],
  ): Promise<State>;

  simulate(item: TransferItem, state: State): Promise<SimulationOutcome<Prepared>>;

  prepareTx(items: readonly Prepared[], state: State): Promise<PreparedTx>;

  batchGroupKey?(item: TransferItem): readonly string[];

  batchPartitionKey?(item: TransferItem): string;

  resolveAnchors?(options?: { readonly refresh?: boolean }): Promise<readonly Buffer[]>;

  broadcast(rawTx: Buffer, txHash: string): Promise<BroadcastOutcome>;

  /** `versions` are one transaction and its replacements, the oldest first. */
  getTransactionStatus(
    versions: readonly TrackedTx[],
    items: readonly ItemRef[],
    signer: string,
  ): Promise<TxStatus>;

  releaseAccountState?(state: State): void;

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
  readonly logger: StructuredLogger;
}

export interface AdapterFactory {
  readonly family: string;
  createAdapter(options: AdapterOptions): TxAdapter;
}
