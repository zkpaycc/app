/**
 * Open-extensibility monitor adapter interface (`MON-01`, `MON-02`, `D-170`).
 * Adapters only read chains and return typed data; they NEVER write to Postgres directly.
 */

export type Family = string; // Open string per D-170; launch families: 'eip155' | 'solana' | 'sui'

export interface BlockRef {
  readonly number: bigint;
  readonly hash: string;
}

export interface BlockHeader extends BlockRef {
  readonly parentHash: string;
  /** Height of the parent on chains that skip heights; elsewhere it is `number - 1`. */
  readonly parentNumber?: bigint;
  readonly time: Date;
}

export interface CandidateTransfer {
  readonly network: string; // CAIP-2
  readonly txHash: string; // Family canonical form
  readonly source: string; // Transaction-local source key (`D-63`)
  readonly blockNumber: bigint;
  readonly blockHash: string;
  readonly blockTime: Date;
  readonly deposit: string; // Canonical deposit address
  readonly depositBytes: Uint8Array;
  readonly from?: string; // CAIP-10 display best-effort
  readonly asset: string; // CAIP-19
  readonly amount: bigint; // Atomic units
  readonly succeeded: boolean;
  readonly internal: boolean; // Adapter-tagged non-payer credit
  readonly method: string; // Open string (`D-170`): 'log' | 'tx' | 'trace' | 'eip7708' | 'delta' | 'bal' | ...
}

export interface WatchedDeposit {
  readonly digest: Buffer;
  readonly family: Family;
  readonly network: string; // Payment's home CAIP-2 network
  readonly deposit: string;
  readonly depositBytes: Buffer;
  readonly asset: string; // Payment's expected CAIP-19 asset
  readonly createdAt: Date;
}

export interface WatchSet {
  /** Fast O(1) synchronous Bloom pre-filter (`~50 ns`, zero allocations, zero false negatives). */
  mayContain(address: string): boolean;
  /** Synchronous lookup from the in-memory cache (always populated when `size <= lruCapacity`). */
  lookup(address: string): WatchedDeposit | undefined;
  /**
   * Authoritative O(1)/O(log N) resolution: checks Bloom filter -> bounded LRU cache -> indexed
   * Postgres lookup on `payments (family, watch_address)`. Scales to 10M+ permanent deposit addresses
   * in fixed memory with zero separate watch table.
   */
  resolve(address: string): Promise<WatchedDeposit | undefined>;
  /** Authoritative digest lookup (used to match Sui sweep events). */
  resolveByDigest?(digestHex: string): Promise<WatchedDeposit | undefined>;
  /**
   * Loads the deposits registered since the last call. Called before blocks are read, so a deposit
   * is known before the block that can pay it is searched.
   */
  syncSinceLast?(): Promise<void>;
  /** Returns `true` when zero addresses are watched so adapters can skip heavy log/receipt reads. */
  isEmpty(): boolean;
  all(): readonly WatchedDeposit[];
}

/** Lists what is watched, for a chain whose provider picks out the matching transactions. */
export interface WatchedAddressFeed {
  /** Every watched address, in pages. */
  addressPages(): AsyncIterable<readonly string[]>;
  /** Calls back with each address added until the returned function is called. */
  onAddressAdded(listener: (address: string) => void): () => void;
}

export interface SweepFact {
  readonly network: string;
  readonly txHash: string;
  readonly source: string;
  readonly blockNumber: bigint;
  readonly blockHash: string;
  readonly blockTime: Date;
  readonly deposit: string;
  readonly depositBytes: Uint8Array;
  readonly asset: string;
  readonly kind: 'swept' | 'deferred' | 'fee_unpaid' | 'failed' | 'deployed';
  readonly merchantAmount?: bigint;
  readonly feeAmount?: bigint;
  readonly feeTo?: 'treasury' | 'destination' | 'deposit';
  readonly sweptBy?: string;
  readonly failureReason?: string;
}

/**
 * Complete single-pass scan output for one block (header + transfers + sweep facts).
 * Unfinalized sweep facts go into `transfers (direction='sweep', status='detected')` during tip
 * ingestion, so no sweep is read again at finality. They only count as settlements once their block
 * is proven final (`SWP-05`, `D-173`).
 */
export interface ScannedBlock {
  readonly header: BlockHeader;
  readonly candidates: readonly CandidateTransfer[];
  readonly sweepFacts: readonly SweepFact[];
}

export interface StreamedBlock extends ScannedBlock {
  /** The provider chose the transactions before it knew every deposit, so the block is polled instead. */
  readonly mayMissPayments?: true;
}

/** Some transactions of a block could not be read; `readable` holds what the others contain. */
export class IncompleteBlockError extends Error {
  override readonly name = 'IncompleteBlockError';

  constructor(
    readonly readable: ScannedBlock,
    /** The attempt reached its limit after making progress, so the next one gets further. */
    readonly hasMoreToRead: boolean,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/** A block that exists but could not be read in full. */
export class UnreadBlockError extends Error {
  override readonly name = 'UnreadBlockError';
  /** The part of the block that could be read, if any. */
  readonly readable: ScannedBlock | null;
  readonly hasMoreToRead: boolean;

  constructor(
    readonly blockNumber: bigint,
    /** A later block was read in the same pass, so the providers are up and this block is the problem. */
    readonly laterBlockRead: boolean,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.readable = cause instanceof IncompleteBlockError ? cause.readable : null;
    this.hasMoreToRead = cause instanceof IncompleteBlockError && cause.hasMoreToRead;
  }
}

/** One live connection to a chain. It ends when `signal` aborts and throws when it breaks. */
export interface BlockStream {
  readonly signal: AbortSignal;
  readonly watch: WatchSet & WatchedAddressFeed;
  /** The height read last, for a provider that can send every block since. */
  readonly resumeAfter: () => Promise<bigint | undefined>;
  readonly onBlock: (block: StreamedBlock) => Promise<void>;
}

export interface FamilyAdapter {
  readonly family: Family;
  readonly network: string;
  readonly mode: 'block_follower';
  /**
   * True for chains whose block/slot numbers can legitimately skip heights due to consensus
   * (e.g., Solana skipped slots), where continuity is proven cryptographically via `parentHash`
   * (`previousBlockhash === prev.blockhash`) rather than `height === prev + 1`.
   */
  readonly sparseBlockHeights?: boolean;
  /**
   * Whether frames delivered by `streamBlocks` are already irreversibly finalized
   * (default `true` for Sui checkpoints; `false` for Solana `confirmed` live streams where
   * transfers enter `detected` immediately and promote to `confirmed` as `finalHead()` advances).
   */
  readonly streamIsFinalized?: boolean;
  /** Asks the next node when one is below `expected`, and settles for less when they all are. */
  tip(expected?: bigint): Promise<BlockRef>;
  /**
   * Optional `knownTip` lets depth/checkpoint adapters compute finality with 0 extra RPC calls.
   * `expected` works as for `tip`.
   */
  finalHead(knownTip?: BlockRef, expected?: bigint): Promise<BlockRef>;
  /**
   * Reads the hash of the final chain's block at `height`, or `null` when it has none there, from a
   * node that itself counts `height` as final. Throws when no node can tell. Nothing is confirmed
   * without this answer. An adapter that only ever delivers final blocks has `null` here instead.
   */
  readonly finalBlockHash: ((height: bigint) => Promise<string | null>) | null;
  block(ref: bigint | BlockRef): Promise<BlockHeader | null>;
  /**
   * Batch single-pass block fetcher (header + transfers + sweep facts for `[fromHeight..toHeight]`).
   * Returning `null` for an entry signals a missing/unavailable block at that height. Chains with
   * `sparseBlockHeights` leave out heights without a block. When the first block of the window could
   * only be read in part, or not at all on a sparse chain, it throws `UnreadBlockError`. The result
   * may end early.
   */
  fetchWindow?(
    fromHeight: bigint,
    toHeight: bigint,
    watch: WatchSet,
  ): Promise<readonly (ScannedBlock | null)[]>;
  scan?(header: BlockHeader, watch: WatchSet): Promise<CandidateTransfer[]>;
  sweepFacts?(header: BlockHeader, watch: WatchSet): Promise<SweepFact[]>;
  /**
   * Pushes new blocks in order as the chain makes them. Blocks may be missing between two of them,
   * or before the first one, so the caller checks each parent and reads what is missing.
   */
  streamBlocks?(stream: BlockStream): Promise<void>;
  /** Optional teardown hook for closing persistent transports (HTTP/2 gRPC sessions). */
  close?(): Promise<void> | void;
}

// ---------------------------------------------------------------------------
// Frozen transfer & sweep source-key builders (`MON-02`, `SWP-05`, `D-63`)
// ---------------------------------------------------------------------------

export function buildEvmLogSource(txLocalLogIndex: number): string {
  return `log:${String(txLocalLogIndex)}`;
}

export function buildEvmNativeTxSource(): string {
  return 'tx';
}

export function buildEvmTraceSource(pathIndices: readonly number[]): string {
  return `trace:${pathIndices.map(String).join('.')}`;
}

/** `ordinal` tells apart several sweeps of one deposit in the same transaction. */
export function buildSolanaDeltaSource(account: string, ordinal = 1): string {
  return withOrdinal(`delta:${account}`, ordinal);
}

export function buildSolanaDeferredSource(account: string, ordinal = 1): string {
  return withOrdinal(`deferred:${account}`, ordinal);
}

function withOrdinal(source: string, ordinal: number): string {
  return ordinal === 1 ? source : `${source}:${String(ordinal)}`;
}

export function buildSuiBalanceSource(address: string, coinType: string): string {
  return `bal:${address.toLowerCase()}:${coinType}`;
}

export function buildSuiEventSource(eventIndex: number): string {
  return `event:${String(eventIndex)}`;
}

export function buildSuiFailedSweepSource(address: string, coinType: string): string {
  return `failed:${address.toLowerCase()}:${coinType}`;
}
