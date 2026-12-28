import type {
  BlockAdapter,
  BlockData,
  BlockHeader,
  BlockId,
  BlockScanner,
  BlockStreamer,
  BlockTracer,
  FinalChain,
  FinalityProver,
} from '@app/monitor';

export interface ScriptedTransfer {
  readonly txHash: string;
  readonly to: string;
  readonly asset: string;
  readonly amount: bigint;
  /** Sweeps the deposit instead of paying it. */
  readonly isSweep?: boolean;
  /** Only the trace of its block shows it. */
  readonly isTraced?: boolean;
}

interface ScriptedBlock {
  readonly header: BlockHeader;
  readonly transfers: readonly ScriptedTransfer[];
}

/** A chain with scripted blocks, and switches for the ways its nodes fall short. */
export class ScriptedChain implements BlockAdapter, BlockScanner, FinalityProver {
  readonly scanner = this;
  readonly finality = this;
  readonly family = 'eip155';
  final = 0n;
  tipHeight = 0n;
  isDown = false;
  isClosed = false;
  readonly unreadable = new Set<bigint>();
  readonly unprovable = new Set<bigint>();
  /** Blocks streamed without their last transfer, and known to be cut short. */
  readonly incomplete = new Set<bigint>();
  readonly untraceable = new Set<bigint>();
  /** Whether logs leave out what contracts send. */
  needsTraces = true;
  readonly reads: bigint[] = [];
  listHeights?: (from: bigint, to: bigint) => Promise<readonly bigint[]>;
  streamer?: BlockStreamer;
  tracer?: BlockTracer;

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

  /** A node that has not seen what comes now answers the next read of `height` by its number. */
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

  async readFinalChain(): Promise<FinalChain> {
    const finalHeight = await this.answer(() => this.final);
    const hashAt = (height: bigint): Promise<string | null> =>
      this.answer(() => {
        if (this.unprovable.has(height)) throw new Error('No node can tell');
        return this.blocks.get(height)?.header.hash ?? null;
      });
    return { height: finalHeight, hashAt };
  }

  close(): void {
    this.isClosed = true;
  }

  async readBlock(number: bigint, hash?: string): Promise<BlockData> {
    this.reads.push(number);
    const { header, transfers } = await this.find(number, hash);
    const shown = transfers.filter(({ isTraced }) => isTraced !== true);
    return { ...toBlockData(header, shown), needsTrace: this.needsTraces };
  }

  /** The block as a stream sends it, also while no node answers. */
  streamed(number: bigint): BlockData {
    const block = this.blocks.get(number);
    if (block === undefined) throw new RangeError(`There is no block ${number.toString(10)}`);
    const { header, transfers } = block;
    const incomplete = this.incomplete.has(number);
    const sent = incomplete ? transfers.slice(0, -1) : transfers;
    return { ...toBlockData(header, sent), incomplete };
  }

  async traceBlock({ number, hash }: BlockId): Promise<BlockData> {
    const { header, transfers } = await this.answer(() => {
      const found = this.blocks.get(number);
      if (found?.header.hash !== hash || this.untraceable.has(number)) {
        throw new Error(`No node has a trace of block ${number.toString(10)}`);
      }
      return found;
    });
    const traced = transfers.filter(({ isTraced }) => isTraced === true);
    return toBlockData(header, traced);
  }

  private find(number: bigint, hash?: string): Promise<ScriptedBlock> {
    return this.answer(() => {
      const found = [this.staleReads.get(number), this.blocks.get(number)].find(
        (block) => block !== undefined && block.header.hash === (hash ?? block.header.hash),
      );
      if (found === undefined || this.unreadable.has(number)) {
        throw new Error(`No node has block ${number.toString(10)}`);
      }
      this.staleReads.delete(number);
      return found;
    });
  }

  private async answer<T>(read: () => T): Promise<T> {
    await Promise.resolve();
    if (this.isDown) throw new Error('HTTP 503');
    return read();
  }
}

function toBlockData(header: BlockHeader, transfers: readonly ScriptedTransfer[]): BlockData {
  return {
    header,
    transfers: transfers
      .filter(({ isSweep }) => isSweep !== true)
      .map(({ txHash, to, asset, amount }) => ({
        txHash,
        source: 'log:0',
        to,
        asset,
        amount,
        method: 'log',
      })),
    settlements: transfers
      .filter(({ isSweep }) => isSweep === true)
      .map(({ txHash, to, asset, amount }) => ({
        txHash,
        source: 'log:0',
        address: to,
        asset,
        kind: 'settled',
        payoutAmount: amount,
        feeAmount: 0n,
        feeTo: 'destination',
      })),
  };
}
