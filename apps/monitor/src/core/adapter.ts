import type { RpcProviderPool } from '@app/chain';
import type { RegistryClient } from '@zkpay/registry';

/**
 * Pure leaf contract between chain-agnostic monitor orchestration (`core/`) and blockchain-specific
 * reading mechanics (`adapters/`).
 *
 * Adapters MUST NOT import `@app/db`, `bullmq`, or core business modules.
 */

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

/** Optional sub-account metadata for chains where one owner can hold multiple token accounts. */
export interface ReceivingAccountRef {
  readonly account: string;
  readonly assetRef: string;
  readonly qualifier: string;
}

/** One observed native or token credit in a block. */
export interface BlockTransfer {
  readonly txHash: string;
  /** Stable per-transaction source locator (frozen identity in storage). */
  readonly source: string;
  /** Canonical recipient / owner address. */
  readonly to: string;
  /** CAIP-10 sender, when observable. */
  readonly from?: string;
  /** CAIP-19 asset identifier. */
  readonly asset: string;
  readonly amount: bigint;
  /** How the transfer was observed (`log`, `tx`, `eip7708`, `trace`, `delta`, `bal`). */
  readonly method: string;
  /**
   * Present on chains where one owner can hold funds in multiple token accounts so core can ask
   * `BlockAdapter.isCanonicalReceivingAccount` lazily for watched addresses only.
   */
  readonly accountRef?: ReceivingAccountRef;
}

/** One observed contract settlement / payout outcome in a block. */
export interface BlockSettlement {
  readonly txHash: string;
  readonly source: string;
  /** Canonical source/escrow address whose funds were settled or deferred. */
  readonly address: string;
  /** CAIP-19 asset identifier. */
  readonly asset: string;
  readonly kind: 'settled' | 'deferred';
  readonly payoutAmount: bigint;
  readonly feeAmount: bigint;
  readonly feeTo?: 'treasury' | 'destination';
  readonly executor?: string;
}

/** Pure blockchain data extracted from a single block, slot, or checkpoint. */
export interface BlockData {
  readonly header: BlockHeader;
  readonly transfers: readonly BlockTransfer[];
  readonly settlements: readonly BlockSettlement[];
  /** Streamed before the provider's server-side filter knew every address, so it must be read in full. */
  readonly incomplete?: boolean;
  /** Contracts may have transferred native value that only an execution trace reveals. */
  readonly needsTrace?: boolean;
}

export interface BlockScanner {
  /** The newest height. Asks the next node when one is below `atLeast`. */
  tip(atLeast: bigint): Promise<bigint>;
  /** With a `hash`, only that block will do, as nodes can have different ones at a height. */
  readBlock(height: bigint, hash?: string): Promise<BlockData>;
  /** Lists the heights that have a block, in order. Only for chains that skip heights. */
  listHeights?(from: bigint, to: bigint): Promise<readonly bigint[]>;
}

/** Finds transfers that a block itself does not show. Few providers can, and not as fast. */
export interface BlockTracer {
  traceBlock(block: BlockId): Promise<BlockData>;
}

export interface HeaderLookup {
  headerAt(height: bigint): BlockHeader | undefined;
}

/** The part of a chain that can no longer be replaced, up to `height`. */
export interface FinalChain {
  readonly height: bigint;
  /**
   * The hash of the block at `height`, or `null` when the chain has none there. Asking for the
   * highest first is the cheapest.
   */
  hashAt(height: bigint): Promise<string | null>;
}

export interface FinalityProver {
  /** Asks the next node when the final chain of one ends below `atLeast`. */
  readFinalChain(atLeast: bigint, known: HeaderLookup): Promise<FinalChain>;
}

/** Supplies pages of watched addresses for providers that filter streams server-side. */
export interface AddressFeed {
  addressPages(createdSince: Date): AsyncIterable<readonly string[]>;
}

export interface StreamSession {
  readonly signal: AbortSignal;
  readonly addresses: AddressFeed;
  /** The height to go on after, for a provider that can send every block since. */
  readonly resumeAfter: () => Promise<bigint | undefined>;
  readonly onBlock: (block: BlockData) => Promise<void>;
}

/** Has a provider push new blocks, whole or filtered to transactions touching watched addresses. */
export interface BlockStreamer {
  /** Runs until `signal` aborts or the connection ends. */
  stream(session: StreamSession): Promise<void>;
}

/**
 * Pure generic blockchain adapter for monitoring one network.
 * Adapters read and report blockchain facts; core queues, matches, retries, and stores.
 * A method that cannot give a full and certain answer throws, and is asked again later.
 */
export interface BlockAdapter {
  readonly family: string;
  readonly network: string;
  /** Every chain has one. With a stream, it reads the blocks that the stream left out. */
  readonly scanner: BlockScanner;
  readonly finality: FinalityProver;
  readonly tracer?: BlockTracer;
  /** Only when a configured provider can push blocks. Without it, the tip is polled. */
  readonly streamer?: BlockStreamer;
  /**
   * Optional chain-specific check for whether a matched transfer landed in the canonical receiving
   * sub-account (for example, a Solana associated token account). Called by core only after `to`
   * matches a watched address so unwatched transfers incur zero cryptographic overhead.
   */
  isCanonicalReceivingAccount?(transfer: BlockTransfer): boolean;
  close?(): void;
}

/** What the registry states about a chain that the chain itself can change. */
export interface ChainFact {
  readonly name: string;
  readonly expected: unknown;
  readonly read: () => Promise<unknown>;
}

export interface BlockAdapterOptions {
  readonly network: string;
  readonly pool: RpcProviderPool;
  readonly registry: RegistryClient;
  readonly confirmations?: number | undefined;
}

export interface BlockAdapterFactory {
  readonly family: string;
  createAdapter(options: BlockAdapterOptions): BlockAdapter;
  listFacts?(options: BlockAdapterOptions): readonly ChainFact[];
}
