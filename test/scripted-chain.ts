import type {
  BlockHeader,
  BlockId,
  BlockScanner,
  BlockStreamer,
  BlockTracer,
  FamilyAdapter,
  FinalChain,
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
  /** Only the trace of its block shows it. */
  readonly isTraced?: boolean;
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

  async readBlock(number: bigint, payments: PaymentLookup, hash?: string): Promise<ScannedBlock> {
    this.reads.push(number);
    const { header, transfers } = await this.find(number, hash);
    const shown = transfers.filter(({ isTraced }) => isTraced !== true);
    return { ...(await scan(header, shown, payments)), needsTrace: this.needsTraces };
  }

  /** The block as a stream sends it, also while no node answers. */
  async streamed(number: bigint, payments: PaymentLookup): Promise<ScannedBlock> {
    const block = this.blocks.get(number);
    if (block === undefined) throw new RangeError(`There is no block ${number.toString(10)}`);
    const { header, transfers } = block;
    const mayMissPayments = this.incomplete.has(number);
    const sent = mayMissPayments ? transfers.slice(0, -1) : transfers;
    return { ...(await scan(header, sent, payments)), mayMissPayments };
  }

  async traceBlock({ number, hash }: BlockId, payments: PaymentLookup): Promise<ScannedBlock> {
    const { header, transfers } = await this.answer(() => {
      const found = this.blocks.get(number);
      if (found?.header.hash !== hash || this.untraceable.has(number)) {
        throw new Error(`No node has a trace of block ${number.toString(10)}`);
      }
      return found;
    });
    const traced = transfers.filter(({ isTraced }) => isTraced === true);
    return scan(header, traced, payments);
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

async function scan(
  header: BlockHeader,
  transfers: readonly ScriptedTransfer[],
  payments: PaymentLookup,
): Promise<ScannedBlock> {
  const watched = await payments.byAddress(transfers.map(({ to }) => to));
  const matched = transfers.flatMap(({ to, txHash, asset, amount, isSweep = false }) => {
    const payment = watched.get(to);
    return payment === undefined
      ? []
      : [{ txHash, asset, amount, isSweep, source: 'log:0', payment }];
  });
  return {
    header,
    candidates: matched
      .filter(({ isSweep }) => !isSweep)
      .map((transfer) => ({ ...transfer, method: 'log' })),
    sweepFacts: matched
      .filter(({ isSweep }) => isSweep)
      .map(({ amount, ...transfer }) => ({
        ...transfer,
        kind: 'swept',
        merchantAmount: amount,
        feeAmount: 0n,
        feeTo: 'destination',
      })),
  };
}
