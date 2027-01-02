import type { CompanyAnswer, RpcProviderPool } from '@app/chain';
import type { RegistryClient } from '@zkpay/registry';

export interface BlockId {
  readonly number: bigint;
  readonly hash: string;
}

export interface BlockHeader extends BlockId {
  readonly parentHash: string;
  /** `number - 1`, except on chains that skip heights. */
  readonly parentNumber: bigint;
  readonly time: Date;
}

export interface ReceivingAccountRef {
  readonly account: string;
  readonly assetRef: string;
  readonly qualifier: string;
}

export interface BlockTransfer {
  readonly txHash: string;
  readonly source: string;
  /** The bare address, unlike `from`. */
  readonly to: string;
  /** CAIP-10. Left out when the chain does not show it. */
  readonly from?: string;
  /** CAIP-19. */
  readonly asset: string;
  readonly amount: bigint;
  readonly accountRef?: ReceivingAccountRef;
}

export interface BlockSettlement {
  readonly txHash: string;
  readonly source: string;
  readonly address: string;
  readonly asset: string;
  readonly kind: 'settled' | 'deferred';
  readonly payoutAmount: bigint;
  readonly feeAmount: bigint;
  readonly executor?: string;
}

export interface FeeCollection {
  readonly txHash: string;
  /** CAIP-19. */
  readonly asset: string;
  readonly amount: bigint;
  readonly collectedBy: string;
}

export interface BlockMoves {
  readonly transfers: readonly BlockTransfer[];
  readonly settlements: readonly BlockSettlement[];
}

export interface BlockData extends BlockMoves {
  readonly header: BlockHeader;
  readonly providerName: string;
  /** Only from contracts that keep their fees until somebody collects them. */
  readonly feeCollections?: readonly FeeCollection[];
  /** Streamed before the provider's filter knew every address, so it must be read in full. */
  readonly incomplete?: boolean;
}

export interface TransactionQuestion {
  readonly txHash: string;
  readonly height: bigint;
  /** The name of a provider whose company has been heard already, and is not asked. */
  readonly besides?: string | undefined;
}

export interface TransactionView {
  readonly finalHeight: bigint;
  readonly found: TransactionMoves | null;
}

export interface TransactionMoves extends BlockMoves {
  readonly height: bigint;
  /** Left out when nodes name only the height. */
  readonly blockHash?: string;
  /** Can be left out when the transaction is at another height than the one in the question. */
  readonly time?: Date;
}

export interface BlockScanner {
  tip(atLeast: bigint): Promise<bigint>;
  /** The newest block that any node calls final. */
  finalHeight(): Promise<bigint>;
  /** With a `hash`, only that block will do, as nodes can have different ones at a height. */
  readBlock(height: bigint, hash?: string): Promise<BlockData>;
  listHeights?(from: bigint, to: bigint): Promise<readonly bigint[]>;
  /**
   * One provider of each company answers, and only when the caller asks for the next view. Those that
   * do not answer come last, and one whose newest block is old counts as one of them.
   */
  viewTransaction(question: TransactionQuestion): AsyncIterable<CompanyAnswer<TransactionView>>;
}

export interface AddressFeed {
  addressPages(createdSince: Date): AsyncIterable<readonly string[]>;
}

export interface StreamSession {
  readonly signal: AbortSignal;
  readonly addresses: AddressFeed;
  readonly resumeAfter: () => Promise<bigint | undefined>;
  readonly onBlock: (block: BlockData) => Promise<void>;
}

export interface BlockStreamer {
  stream(session: StreamSession): Promise<void>;
}

/** A method that cannot give a full and certain answer has to throw, and is asked again later. */
export interface BlockAdapter {
  readonly family: string;
  readonly network: string;
  readonly scanner: BlockScanner;
  readonly streamer?: BlockStreamer;
  isCanonicalReceivingAccount?(transfer: BlockTransfer): boolean;
  close?(): void;
}

export interface ChainFact {
  readonly name: string;
  readonly expected: unknown;
  readonly read: () => Promise<unknown>;
}

export interface BlockAdapterOptions {
  readonly network: string;
  readonly pool: RpcProviderPool;
  readonly registry: RegistryClient;
}

export interface BlockAdapterFactory {
  readonly family: string;
  createAdapter(options: BlockAdapterOptions): BlockAdapter;
  listFacts?(options: BlockAdapterOptions): readonly ChainFact[];
}
