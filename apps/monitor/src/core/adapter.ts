import type { RpcProviderPool } from '@app/chain';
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
  readonly method: string;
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
  readonly feeTo?: 'treasury' | 'destination';
  readonly executor?: string;
}

export interface FeeCollection {
  readonly txHash: string;
  /** CAIP-19. */
  readonly asset: string;
  readonly amount: bigint;
  readonly collectedBy: string;
}

export interface BlockData {
  readonly header: BlockHeader;
  readonly transfers: readonly BlockTransfer[];
  readonly settlements: readonly BlockSettlement[];
  /** Only from contracts that keep their fees until somebody collects them. */
  readonly feeCollections?: readonly FeeCollection[];
  /** Streamed before the provider's filter knew every address, so it must be read in full. */
  readonly incomplete?: boolean;
}

export interface BlockScanner {
  tip(atLeast: bigint): Promise<bigint>;
  /** With a `hash`, only that block will do, as nodes can have different ones at a height. */
  readBlock(height: bigint, hash?: string): Promise<BlockData>;
  listHeights?(from: bigint, to: bigint): Promise<readonly bigint[]>;
}

export interface HeaderLookup {
  headerAt(height: bigint): BlockHeader | undefined;
}

export interface FinalChain {
  readonly height: bigint;
  hashAt(height: bigint): Promise<string | null>;
}

export interface FinalityProver {
  readFinalChain(atLeast: bigint, known: HeaderLookup): Promise<FinalChain>;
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
  readonly finality: FinalityProver;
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
