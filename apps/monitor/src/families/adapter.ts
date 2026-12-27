import { createHash } from 'node:crypto';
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

export interface WatchedPayment {
  readonly digest: Buffer;
  /** The network the payment was asked for on. */
  readonly network: string;
  /** The asset the payment was asked for in, as CAIP-19. */
  readonly asset: string;
  /** The deposit address as `payments.watch_address` holds it. */
  readonly address: string;
  readonly addressBytes: Buffer;
}

/** Finds the payments behind the addresses of a block. Keys are written as `payments` holds them. */
export interface PaymentLookup {
  byAddress(addresses: Iterable<string>): Promise<ReadonlyMap<string, WatchedPayment>>;
  /** Pages of deposit addresses, for a provider that filters transactions on its side. */
  addressPages(createdSince: Date): AsyncIterable<readonly string[]>;
}

export interface CandidateTransfer {
  readonly txHash: string;
  /** Tells the transfers of one transaction apart, in the frozen form of the builders below. */
  readonly source: string;
  readonly payment: WatchedPayment;
  /** CAIP-10, where the chain tells. */
  readonly from?: string;
  /** CAIP-19. */
  readonly asset: string;
  readonly amount: bigint;
  /** How the transfer was found, such as `log`, `tx` or `trace`. */
  readonly method: string;
}

export interface SweepFact {
  readonly txHash: string;
  readonly source: string;
  readonly payment: WatchedPayment;
  readonly asset: string;
  readonly kind: 'swept' | 'deferred';
  readonly merchantAmount: bigint;
  readonly feeAmount: bigint;
  readonly feeTo?: 'treasury' | 'destination';
  readonly sweptBy?: string;
}

export interface ScannedBlock {
  readonly header: BlockHeader;
  readonly candidates: readonly CandidateTransfer[];
  readonly sweepFacts: readonly SweepFact[];
  /** It was picked from a stream before the provider knew every address, so it has to be read. */
  readonly mayMissPayments?: boolean;
  /** Contracts can have sent coin in it that only its trace shows. */
  readonly needsTrace?: boolean;
}

export interface BlockScanner {
  /** The newest height. Asks the next node when one is below `atLeast`. */
  tip(atLeast: bigint): Promise<bigint>;
  /** With a `hash`, only that block will do, as nodes can have different ones at a height. */
  readBlock(height: bigint, payments: PaymentLookup, hash?: string): Promise<ScannedBlock>;
  /** Lists the heights that have a block, in order. Only for chains that skip heights. */
  listHeights?(from: bigint, to: bigint): Promise<readonly bigint[]>;
}

/** Finds the payments that a block does not show itself. Few providers can, and not as fast. */
export interface BlockTracer {
  traceBlock(block: BlockId, payments: PaymentLookup): Promise<ScannedBlock>;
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

export interface StreamSession {
  readonly signal: AbortSignal;
  readonly payments: PaymentLookup;
  /** The height to go on after, for a provider that can send every block since. */
  readonly resumeAfter: () => Promise<bigint | undefined>;
  readonly onBlock: (block: ScannedBlock) => Promise<void>;
}

/** Has a provider push new blocks, whole or with only the transactions that touch our deposits. */
export interface BlockStreamer {
  /** Runs until `signal` aborts or the connection ends. */
  stream(session: StreamSession): Promise<void>;
}

/**
 * All the monitor needs to know about a chain. Adapters read, the monitor queues, retries and
 * stores. A method that cannot give a full and certain answer throws, and is asked again later.
 */
export interface FamilyAdapter {
  readonly family: string;
  readonly network: string;
  /** Every chain has one. With a stream, it reads the blocks that the stream left out. */
  readonly scanner: BlockScanner;
  readonly finality: FinalityProver;
  readonly tracer?: BlockTracer;
  /** Only when a configured provider can push blocks. Without it, the tip is polled. */
  readonly streamer?: BlockStreamer;
  close?(): void;
}

/** What the registry says about a chain that the chain itself can change. */
export interface ChainFact {
  readonly name: string;
  readonly expected: unknown;
  readonly read: () => Promise<unknown>;
}

export interface MonitorFamilyInput {
  readonly network: string;
  readonly pool: RpcProviderPool;
  readonly registry: RegistryClient;
  readonly confirmations?: number | undefined;
}

// Source keys are part of a transfer's identity in the database, so their format is frozen.

export function buildEvmLogSource(txLocalLogIndex: number): string {
  return `log:${String(txLocalLogIndex)}`;
}

export function buildEvmNativeTxSource(): string {
  return 'tx';
}

export function buildEvmTraceSource(pathIndices: readonly number[]): string {
  return `trace:${pathIndices.map(String).join('.')}`;
}

export function buildSolanaBalanceSource(account: string): string {
  return `delta:${account}`;
}

/** `ordinal` tells apart several sweeps of one deposit in the same transaction. */
export function buildSolanaSweepSource(deposit: string, ordinal: number): string {
  return withOrdinal(`delta:${deposit}`, ordinal);
}

export function buildSolanaDeferredSource(deposit: string, ordinal: number): string {
  return withOrdinal(`deferred:${deposit}`, ordinal);
}

function withOrdinal(source: string, ordinal: number): string {
  return ordinal === 1 ? source : `${source}:${String(ordinal)}`;
}

export function buildSuiBalanceSource(address: string, coinType: string): string {
  return `bal:${address.toLowerCase()}:${hashOf(coinType)}`;
}

export function buildSuiEventSource(eventIndex: number): string {
  return `event:${String(eventIndex)}`;
}

export function buildSuiFailedSweepSource(address: string, coinType: string): string {
  return `failed:${address.toLowerCase()}:${hashOf(coinType)}`;
}

/** The type of a coin can be longer than the index of the keys takes. */
function hashOf(coinType: string): string {
  return createHash('sha256').update(coinType).digest('hex');
}
