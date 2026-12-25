export interface BlockHeader {
  readonly number: bigint;
  readonly hash: string;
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
  byDigest(digests: Iterable<string>): Promise<ReadonlyMap<string, WatchedPayment>>;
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
  /** Moved by a sweep rather than sent by a payer. */
  readonly internal: boolean;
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
  /** What the block holds is right, but a part could not be read, so it has to be read again. */
  readonly mayMissPayments?: boolean;
}

/** Reads the chain by height. */
export interface BlockScanner {
  /** The newest height. Asks the next node when one is below `atLeast`. */
  tip(atLeast: bigint): Promise<bigint>;
  readBlock(height: bigint, payments: PaymentLookup): Promise<ScannedBlock>;
  /** Lists the heights that have a block, in order. Only for chains that skip heights. */
  listHeights?(from: bigint, to: bigint): Promise<readonly bigint[]>;
}

/** Tells which blocks can no longer be replaced. */
export interface FinalityProver {
  /** The newest final height. Asks the next node when one is below `atLeast`. */
  finalHeight(atLeast: bigint): Promise<bigint>;
  /** The hash of the final chain's block at `height`, or `null` when it has none there. */
  finalBlockHash(height: bigint): Promise<string | null>;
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
  /** Only when a configured provider can push blocks. Without it, the tip is polled. */
  readonly streamer?: BlockStreamer;
  close?(): void;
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
