import type {
  BlockHeader,
  BlockScanner,
  BlockStreamer,
  FamilyAdapter,
  FinalityProver,
  PaymentLookup,
  ScannedBlock,
} from '../apps/monitor/src/families/adapter.js';

export interface ScriptedTransfer {
  readonly txHash: string;
  readonly to: string;
  readonly asset: string;
  readonly amount: bigint;
  /** Sweeps the deposit instead of paying it. */
  readonly isSweep?: boolean;
}

interface ScriptedBlock {
  readonly header: BlockHeader;
  readonly transfers: readonly ScriptedTransfer[];
}

/** A chain with scripted blocks, and switches for the ways its nodes fall short. */
export class ScriptedChain implements FamilyAdapter, BlockScanner, FinalityProver {
  readonly scanner = this;
  readonly finality = this;
  readonly family = 'eip155';
  final = 0n;
  tipHeight = 0n;
  isDown = false;
  readonly unreadable = new Set<bigint>();
  readonly unprovable = new Set<bigint>();
  /** Blocks served without their last transfer, and known to be cut short. */
  readonly incomplete = new Set<bigint>();
  readonly reads: bigint[] = [];
  listHeights?: (from: bigint, to: bigint) => Promise<readonly bigint[]>;
  streamer?: BlockStreamer;

  private readonly blocks = new Map<bigint, ScriptedBlock>();
  private readonly staleReads = new Map<bigint, ScriptedBlock>();
  private forks = 0;

  constructor(readonly network: string) {}

  addBlock(number: bigint, transfers: readonly ScriptedTransfer[] = []): void {
    const parent = [...this.blocks.values()].at(-1)?.header;
    this.blocks.set(number, {
      header: {
        number,
        hash: `0x${number.toString(16)}f${String(this.forks)}`,
        parentHash: parent?.hash ?? '0xfirst',
        parentNumber: parent?.number ?? number - 1n,
        time: new Date(1_766_200_000_000 + Number(number) * 1_000),
      },
      transfers,
    });
    this.tipHeight = number;
  }

  addBlocks(from: bigint, to: bigint): void {
    for (let number = from; number <= to; number += 1n) this.addBlock(number);
  }

  /** The next read of `height` is answered by a node that has not seen what comes now. */
  lagOnce(height: bigint): void {
    const block = this.blocks.get(height);
    if (block !== undefined) this.staleReads.set(height, block);
  }

  rollBackTo(height: bigint): void {
    for (const number of [...this.blocks.keys()]) if (number > height) this.blocks.delete(number);
    this.tipHeight = height;
    this.forks += 1;
  }

  tip(): Promise<bigint> {
    return this.answer(() => this.tipHeight);
  }

  finalHeight(): Promise<bigint> {
    return this.answer(() => this.final);
  }

  finalBlockHash(height: bigint): Promise<string | null> {
    return this.answer(() => {
      if (this.unprovable.has(height)) throw new Error('No node can tell');
      return this.blocks.get(height)?.header.hash ?? null;
    });
  }

  async readBlock(number: bigint, payments: PaymentLookup): Promise<ScannedBlock> {
    this.reads.push(number);
    return this.serve(number, payments);
  }

  /** The block as a stream sends it. */
  streamed(number: bigint, payments: PaymentLookup): Promise<ScannedBlock> {
    return this.serve(number, payments);
  }

  private async serve(number: bigint, payments: PaymentLookup): Promise<ScannedBlock> {
    const block = await this.answer(() => {
      const stale = this.staleReads.get(number);
      this.staleReads.delete(number);
      const found = this.unreadable.has(number) ? undefined : (stale ?? this.blocks.get(number));
      if (found === undefined) throw new Error(`No node has block ${number.toString(10)}`);
      return found;
    });
    const mayMissPayments = this.incomplete.has(number);
    const transfers = mayMissPayments ? block.transfers.slice(0, -1) : block.transfers;
    const watched = await payments.byAddress(transfers.map(({ to }) => to));
    const matched = transfers.flatMap((transfer) => {
      const payment = watched.get(transfer.to);
      return payment === undefined ? [] : [{ ...transfer, source: 'log:0', payment }];
    });
    return {
      header: block.header,
      mayMissPayments,
      candidates: matched
        .filter(({ isSweep }) => isSweep !== true)
        .map((transfer) => ({ ...transfer, internal: false, method: 'log' })),
      sweepFacts: matched
        .filter(({ isSweep }) => isSweep === true)
        .map(({ amount, ...transfer }) => ({
          ...transfer,
          kind: 'swept',
          merchantAmount: amount,
          feeAmount: 0n,
          feeTo: 'destination',
        })),
    };
  }

  private async answer<T>(read: () => T): Promise<T> {
    await Promise.resolve();
    if (this.isDown) throw new Error('HTTP 503');
    return read();
  }
}
