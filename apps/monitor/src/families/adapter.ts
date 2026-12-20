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
  lookup(address: string): WatchedDeposit | undefined;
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

export interface PolledAddressBatch {
  readonly transfers: readonly CandidateTransfer[];
  readonly finalizedTransfers: readonly CandidateTransfer[];
  readonly finalizedSweepFacts: readonly SweepFact[];
  readonly newestSignature?: string;
  readonly newestFinalizedSignature?: string;
}

export interface FamilyAdapter {
  readonly family: Family;
  readonly network: string;
  readonly mode: 'block_follower' | 'address_poller';
  tip(): Promise<BlockRef>;
  finalHead(): Promise<BlockRef>;
  block(ref: bigint | BlockRef): Promise<BlockHeader | null>;
  scan?(header: BlockHeader, watch: WatchSet): Promise<CandidateTransfer[]>;
  sweepFacts?(header: BlockHeader, watch: WatchSet): Promise<SweepFact[]>;
  poll?(
    address: string,
    sinceFinalizedSignature: string | undefined,
    watch: WatchSet,
  ): Promise<PolledAddressBatch>;
  subscribe?(
    watch: WatchSet,
    onTransfer: (t: CandidateTransfer) => Promise<void>,
  ): Promise<() => Promise<void>>;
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
