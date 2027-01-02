import { highest, type CompanyAnswer } from '@app/chain';
import type {
  BlockAdapter,
  BlockData,
  BlockHeader,
  BlockMoves,
  BlockScanner,
  BlockStreamer,
  TransactionQuestion,
  TransactionView,
} from '@app/monitor';

export interface ScriptedTransfer {
  readonly txHash: string;
  readonly to: string;
  readonly asset: string;
  readonly amount: bigint;
  readonly isSweep?: boolean;
  readonly isDeferred?: boolean;
  readonly from?: string;
  readonly fee?: bigint;
}

interface ScriptedBlock {
  readonly header: BlockHeader;
  readonly transfers: readonly ScriptedTransfer[];
}

const FIRST_BLOCK_AT = Math.floor(Date.now() / 1_000) * 1_000 - 100_000;

/** What the nodes of one company show. */
export class ScriptedChain implements BlockAdapter, BlockScanner {
  readonly scanner = this;
  readonly family = 'eip155';
  final = 0n;
  tipHeight = 0n;
  isDown = false;
  isClosed = false;
  /** As on Solana and Sui, where a transaction names only its height. */
  namesBlockHashes = true;
  readonly unreadable = new Set<bigint>();
  readonly incomplete = new Set<bigint>();
  readonly reads: bigint[] = [];
  readonly questions: TransactionQuestion[] = [];
  /** Transactions whose lookup fails, though the nodes are up. */
  readonly silentAbout = new Set<string>();
  /** Transactions that a lookup does not find, though their block has them. */
  readonly overlooked = new Set<string>();
  /** The other companies, which are only asked what they show of a transaction. */
  others: readonly ScriptedChain[] = [];
  listHeights?: (from: bigint, to: bigint) => Promise<readonly bigint[]>;
  streamer?: BlockStreamer;

  private readonly blocks = new Map<bigint, ScriptedBlock>();
  private readonly staleReads = new Map<bigint, ScriptedBlock>();
  private forks = 0;

  constructor(
    readonly network: string,
    readonly providerName = 'sender',
  ) {}

  addBlock(
    number: bigint,
    transfers: readonly ScriptedTransfer[] = [],
    { secondsLate = 0 }: { readonly secondsLate?: number } = {},
  ): void {
    const parent = [...this.blocks.values()].at(-1)?.header;
    this.blocks.set(number, {
      header: {
        number,
        hash: `0x${number.toString(16)}f${String(this.forks)}`,
        parentHash: parent?.hash ?? '0xfirst',
        parentNumber: parent?.number ?? number - 1n,
        time: new Date(FIRST_BLOCK_AT + (Number(number) + secondsLate) * 1_000),
      },
      transfers,
    });
    this.tipHeight = number;
  }

  addBlocks(from: bigint, to: bigint): void {
    for (let number = from; number <= to; number += 1n) this.addBlock(number);
  }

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
    const companies = [this, ...this.others].filter(({ isDown }) => !isDown);
    return companies.length === 0
      ? Promise.reject(new Error('HTTP 503'))
      : Promise.resolve(highest(companies.map(({ final }) => final)));
  }

  close(): void {
    this.isClosed = true;
  }

  async readBlock(number: bigint, hash?: string): Promise<BlockData> {
    this.reads.push(number);
    const { header, transfers } = await this.find(number, hash);
    return { header, providerName: this.providerName, ...toMoves(transfers) };
  }

  async *viewTransaction(
    question: TransactionQuestion,
  ): AsyncGenerator<CompanyAnswer<TransactionView>> {
    this.questions.push(question);
    const silent: CompanyAnswer<never>[] = [];
    for (const company of [this, ...this.others]) {
      if (company.providerName === question.besides) continue;
      let value: TransactionView;
      try {
        value = await company.show(question.txHash);
      } catch (error) {
        silent.push({ status: company.isDown ? 'down' : 'failed', reason: error as Error });
        continue;
      }
      yield { status: 'answered', value };
    }
    yield* silent;
  }

  streamed(number: bigint): BlockData {
    const block = this.blocks.get(number);
    if (block === undefined) throw new RangeError(`There is no block ${number.toString(10)}`);
    const { header, transfers } = block;
    const incomplete = this.incomplete.has(number);
    const sent = incomplete ? transfers.slice(0, -1) : transfers;
    return { header, providerName: this.providerName, ...toMoves(sent), incomplete };
  }

  private show(txHash: string): Promise<TransactionView> {
    return this.answer(() => {
      if (this.silentAbout.has(txHash)) throw new Error(`${this.providerName} does not answer`);
      for (const { header, transfers } of [...this.blocks.values()].toReversed()) {
        if (this.overlooked.has(txHash)) break;
        const shown = transfers.filter((transfer) => transfer.txHash === txHash);
        if (shown.length === 0) continue;
        const { number: height, hash, time } = header;
        const blockHash = this.namesBlockHashes ? { blockHash: hash } : {};
        return {
          finalHeight: this.final,
          found: { height, time, ...blockHash, ...toMoves(shown) },
        };
      }
      return { finalHeight: this.final, found: null };
    });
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

function toMoves(transfers: readonly ScriptedTransfer[]): BlockMoves {
  return {
    transfers: transfers
      .filter(({ isSweep }) => isSweep !== true)
      .map(({ txHash, to, asset, amount, from }) => ({
        txHash,
        source: 'log:0',
        to,
        asset,
        amount,
        ...(from === undefined ? {} : { from }),
      })),
    settlements: transfers
      .filter(({ isSweep }) => isSweep === true)
      .map(({ txHash, to, asset, amount, from, fee = 0n, isDeferred = false }) => ({
        txHash,
        source: 'log:0',
        address: to,
        asset,
        kind: isDeferred ? 'deferred' : 'settled',
        payoutAmount: amount,
        feeAmount: fee,
        ...(from === undefined ? {} : { executor: from }),
      })),
  };
}
