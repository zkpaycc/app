/**
 * Open-extensibility monitor adapter interface (`MON-01`, `MON-02`, `D-170`).
 * Adapters only read chains and return typed data; they NEVER write to Postgres directly.
 */

export type Family = string; // Open string per D-170; launch families: 'eip155' | 'solana' | 'sui'

export interface BlockRef {
  readonly number: bigint;
  readonly hash: string;
}

export interface BlockRange {
  readonly from: bigint;
  readonly to: bigint;
}

export interface BlockHeader extends BlockRef {
  readonly parentHash: string;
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

export interface WatchedAccountEntry {
  readonly address: string;
  readonly kind: 'deposit' | 'ata' | 'jetton_wallet' | 'reference';
  readonly asset: string | null;
}

export interface WatchedDeposit {
  readonly digest: Buffer;
  readonly family: Family;
  readonly network: string; // Payment's home CAIP-2 network
  readonly deposit: string;
  readonly depositBytes: Buffer;
  readonly asset: string; // Payment's expected CAIP-19 asset
  readonly accounts: readonly WatchedAccountEntry[];
  readonly tier: 'hot' | 'warm' | 'cold';
  readonly registeredAt: Date;
}

export interface WatchSet {
  /** Fast O(1) synchronous Bloom pre-filter (`~50 ns`, zero allocations, zero false negatives). */
  mayContain(address: string): boolean;
  /** Synchronous lookup from the in-memory cache (always populated when `size <= lruCapacity`). */
  lookup(address: string): WatchedDeposit | undefined;
  /**
   * Authoritative O(1)/O(log N) resolution: checks Bloom filter -> bounded LRU cache -> indexed
   * Postgres lookup. Scales to 10M+ permanent deposit addresses in fixed memory.
   */
  resolve(address: string): Promise<WatchedDeposit | undefined>;
  /** Authoritative digest lookup (used by Solana program-level sweep log decoding). */
  resolveByDigest?(digestHex: string): Promise<WatchedDeposit | undefined>;
  /** Returns `true` when zero addresses are watched so adapters can skip heavy log/receipt reads. */
  isEmpty(): boolean;
  all(): readonly WatchedDeposit[];
  hot(): readonly WatchedDeposit[];
  byTier(tier: 'hot' | 'warm' | 'cold'): readonly WatchedDeposit[];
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
 * Storing `sweepFacts` during tip ingestion eliminates 100% of finality-pass RPC calls while
 * still promoting `settlements` strictly at canonical finality (`SWP-05`, `D-173`).
 */
export interface ScannedBlock {
  readonly header: BlockHeader;
  readonly candidates: readonly CandidateTransfer[];
  readonly sweepFacts: readonly SweepFact[];
}

export interface PolledAddressBatch {
  readonly transfers: readonly CandidateTransfer[];
  readonly finalizedTransfers: readonly CandidateTransfer[];
  readonly finalizedSweepFacts: readonly SweepFact[];
  readonly newestSignature?: string;
  readonly newestFinalizedSignature?: string;
}

export interface ProgramSweepPollResult {
  readonly transfers: readonly CandidateTransfer[];
  readonly finalizedTransfers: readonly CandidateTransfer[];
  readonly finalizedSweepFacts: readonly SweepFact[];
  readonly newestFinalizedSignature?: string;
}

export interface FamilyAdapter {
  readonly family: Family;
  readonly network: string;
  readonly mode: 'block_follower' | 'address_poller';
  /**
   * True for chains whose block/slot numbers can legitimately skip heights due to consensus
   * (e.g., Solana skipped slots), where continuity is proven cryptographically via `parentHash`
   * (`previousBlockhash === prev.blockhash`) rather than `height === prev + 1`.
   */
  readonly sparseBlockHeights?: boolean;
  /**
   * Whether frames delivered by `subscribeCheckpoints` are already irreversibly finalized
   * (default `true` for Sui checkpoints; `false` for Solana `confirmed` live streams where
   * transfers enter `detected` immediately and promote to `confirmed` as `finalHead()` advances).
   */
  readonly streamIsFinalized?: boolean;
  tip(): Promise<BlockRef>;
  /** Optional `knownTip` lets depth/checkpoint adapters compute finality with 0 extra RPC calls. */
  finalHead(knownTip?: BlockRef): Promise<BlockRef>;
  block(ref: bigint | BlockRef): Promise<BlockHeader | null>;
  /**
   * Batch single-pass block fetcher (header + transfers + sweep facts for `[fromHeight..toHeight]`).
   * Returning `null` for an entry signals a missing/unavailable block at that height.
   */
  fetchWindow?(
    fromHeight: bigint,
    toHeight: bigint,
    watch: WatchSet,
  ): Promise<readonly (ScannedBlock | null)[]>;
  scan?(header: BlockHeader, watch: WatchSet): Promise<CandidateTransfer[]>;
  sweepFacts?(header: BlockHeader, watch: WatchSet): Promise<SweepFact[]>;
  poll?(
    address: string,
    sinceFinalizedSignature: string | undefined,
    watch: WatchSet,
    options?: { readonly hasPendingUnfinalized?: boolean },
  ): Promise<PolledAddressBatch>;
  /** O(1) program-level sweep & pay-and-sweep watcher (Solana `zkpayProgramId`). */
  pollProgramSweeps?(
    sinceFinalizedSignature: string | undefined,
    watch: WatchSet,
  ): Promise<ProgramSweepPollResult>;
  /** Batched balance check (Solana `getMultipleAccounts`, up to 100 accounts/call) for warm/cold tiers. */
  checkAccountBalances?(addresses: readonly string[]): Promise<ReadonlyMap<string, bigint>>;
  /** Live push-stream hook (`D-170`) for Sui gRPC `SubscribeCheckpoints` or Solana Yellowstone gRPC. */
  subscribeCheckpoints?(
    signal: AbortSignal,
    onFrame: (frame: ScannedBlock) => Promise<void>,
    watch: WatchSet,
  ): Promise<void>;
  subscribe?(
    watch: WatchSet,
    onTransfer: (t: CandidateTransfer) => Promise<void>,
  ): Promise<() => Promise<void>>;
  /** Optional teardown hook for closing persistent transports (HTTP/2 gRPC sessions, WebSockets). */
  close?(): Promise<void> | void;
}

// ---------------------------------------------------------------------------
// Frozen transfer & settlement source-key builders (`MON-02`, `SWP-05`, `D-63`)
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

export function buildSolanaDeltaSource(account: string): string {
  return `delta:${account}`;
}

export function buildSolanaDeferredSource(account: string): string {
  return `deferred:${account}`;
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
