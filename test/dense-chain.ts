import type {
  BlockHeader,
  BlockRef,
  CandidateTransfer,
  FamilyAdapter,
  ScannedBlock,
  SweepFact,
} from '../apps/monitor/src/families/adapter.js';

/** A transaction that pays the deposit, sweeps it, or both. */
export interface DenseTransaction {
  readonly hash: string;
  /** The deposit it pays or sweeps, when that is not the one the chain was made with. */
  readonly watched?: WatchedAsset;
  readonly paid?: bigint;
  readonly swept?: bigint;
  /** Native coin sent to the deposit, which only `EvmNode` serves. */
  readonly paidNative?: bigint;
  /** Native coin a contract forwards to the deposit, which only a trace from `EvmNode` shows. */
  readonly paidInternally?: bigint;
  /** The transaction is in the block but moved nothing. */
  readonly failed?: boolean;
}

export interface DenseBlock {
  readonly hash: string;
  readonly parentHash: string;
  readonly transactions: readonly DenseTransaction[];
}

export interface DenseNodeState {
  readonly blocks: ReadonlyMap<number, DenseBlock>;
  readonly tip: number;
  readonly final: number;
}

export type DenseRequest = 'tip' | 'finalHead' | 'block' | 'fetchWindow' | 'finalBlockHash';

export interface WatchedAsset {
  readonly asset: string;
  readonly deposit: string;
  readonly depositBytes: Uint8Array;
}

/** An adapter for a chain without skipped heights, like EVM and Sui, serving scripted blocks. */
export class DenseChain implements FamilyAdapter {
  readonly family = 'eip155';
  readonly mode = 'block_follower' as const;
  readonly streamIsFinalized = false;
  final = 0;
  /** Heights the node answers `null` for. */
  readonly unreadable = new Set<number>();
  /** Requests this returns `true` for throw. */
  fails: (request: DenseRequest, height: number) => boolean = () => false;
  /** Requests this returns a state for are answered by a node that stands there. */
  answersFrom: (request: DenseRequest, height: number) => DenseNodeState | undefined = () =>
    undefined;

  private readonly blocks = new Map<number, DenseBlock>();
  private tipHeight = 0;
  private forks = 0;

  constructor(
    readonly network: string,
    readonly watched: WatchedAsset,
  ) {}

  addBlock(height: number, transactions: readonly DenseTransaction[] = []): void {
    this.blocks.set(height, {
      hash: `0x${height.toString(16)}f${String(this.forks)}`,
      parentHash: this.blocks.get(height - 1)?.hash ?? '0xbefore',
      transactions,
    });
    this.tipHeight = height;
  }

  rollBackTo(height: number): void {
    for (const above of [...this.blocks.keys()].filter((known) => known > height)) {
      this.blocks.delete(above);
    }
    this.tipHeight = height;
    this.forks += 1;
  }

  snapshot(): DenseNodeState {
    return { blocks: new Map(this.blocks), tip: this.tipHeight, final: this.final };
  }

  async tip(): Promise<BlockRef> {
    const { tip } = this.ask('tip', 0);
    return Promise.resolve({ number: BigInt(tip), hash: '' });
  }

  async finalHead(): Promise<BlockRef> {
    const { final } = this.ask('finalHead', 0);
    return Promise.resolve({ number: BigInt(final), hash: '' });
  }

  async block(ref: bigint | BlockRef): Promise<BlockHeader | null> {
    const height = Number(typeof ref === 'bigint' ? ref : ref.number);
    const block = this.ask('block', height).blocks.get(height);
    if (block === undefined || this.unreadable.has(height)) return Promise.resolve(null);
    return Promise.resolve(toHeader(height, block));
  }

  readonly finalBlockHash = async (at: bigint): Promise<string> => {
    const height = Number(at);
    const { blocks, final } = this.ask('finalBlockHash', height);
    const block = blocks.get(height);
    if (block === undefined || height > final || this.unreadable.has(height)) {
      throw new Error(`Block ${String(height)} is not known to be final`);
    }
    return Promise.resolve(block.hash);
  };

  async fetchWindow(from: bigint, to: bigint): Promise<(ScannedBlock | null)[]> {
    const heights = Array.from({ length: Number(to - from) + 1 }, (_, i) => Number(from) + i);
    return Promise.resolve(
      heights.map((height) => {
        const block = this.ask('fetchWindow', height).blocks.get(height);
        if (block === undefined || this.unreadable.has(height)) return null;
        return this.toFrame(toHeader(height, block), block.transactions);
      }),
    );
  }

  private ask(request: DenseRequest, height: number): DenseNodeState {
    if (this.fails(request, height)) throw new Error('HTTP 503');
    return this.answersFrom(request, height) ?? this.snapshot();
  }

  private toFrame(header: BlockHeader, transactions: readonly DenseTransaction[]): ScannedBlock {
    const candidates: CandidateTransfer[] = [];
    const sweepFacts: SweepFact[] = [];
    for (const { hash, paid, swept, failed, watched = this.watched } of transactions) {
      if (failed === true) continue;
      const common = {
        network: this.network,
        txHash: hash,
        blockNumber: header.number,
        blockHash: header.hash,
        blockTime: header.time,
        ...watched,
      };
      if (paid !== undefined) {
        candidates.push({
          ...common,
          source: 'log:0',
          amount: paid,
          succeeded: true,
          internal: false,
          method: 'log',
        });
      }
      if (swept !== undefined) {
        sweepFacts.push({
          ...common,
          source: 'log:1',
          kind: 'swept',
          merchantAmount: swept,
          feeAmount: 0n,
          feeTo: 'destination',
        });
      }
    }
    return { header, candidates, sweepFacts };
  }
}

export function toHeader(height: number, block: DenseBlock): BlockHeader {
  return {
    number: BigInt(height),
    hash: block.hash,
    parentHash: block.parentHash,
    time: new Date(1_766_200_000_000 + height * 1_000),
  };
}
