import { resultOf, type BatchAnswers, type RpcProviderPool } from '@app/chain';
import type { BlockHeader, BlockId, HeaderLookup } from '../../core/adapter.js';
import { toHeader, toHex, type RpcBlock } from './evm-rpc.js';

/** The rest of a long way is left for the next walk, so that newer blocks do not wait for it. */
const MOST_HEADERS_READ = 1_200;

export interface WalkCache {
  get(key: string): BlockId | undefined;
  set(key: string, value: BlockId): unknown;
}

export interface ParentWalkOptions {
  readonly pool: RpcProviderPool;
  readonly known: HeaderLookup;
  /** The lowest block that earlier walks came to, by the hash of the head they started from. */
  readonly earlierWalks: WalkCache;
}

/**
 * Follows the parent hashes down from a final head. The number of a block proves nothing, because a
 * provider can answer it from a node on another fork.
 */
export class ParentWalk {
  private reached: Promise<BlockId>;
  /** The lowest block that is proven by an earlier walk whose head this one has passed. */
  private shortcut: BlockId | undefined;
  private readonly ownHeaders: Map<string, BlockHeader>;
  private readsLeft = MOST_HEADERS_READ;

  constructor(
    private readonly head: BlockHeader,
    private readonly options: ParentWalkOptions,
  ) {
    this.reached = Promise.resolve(head);
    this.ownHeaders = new Map([[head.hash, head]]);
  }

  /** Goes on from the block that the last call came to, and fails where that one failed. */
  async hashAt(height: bigint): Promise<string> {
    this.reached = this.reached.then((block) => this.goDown(block, height));
    return (await this.reached).hash;
  }

  private async goDown(from: BlockId, height: bigint): Promise<BlockId> {
    let block: BlockId = from.number < height ? this.head : from;
    try {
      while (block.number > height) {
        const below = this.findShortcut(block, height) ?? this.findParent(block);
        if (below === undefined) await this.readHeaders(block, height);
        else block = below;
      }
    } finally {
      this.options.earlierWalks.set(this.head.hash, block);
    }
    return block;
  }

  private findShortcut({ number, hash }: BlockId, height: bigint): BlockId | undefined {
    const found = this.options.earlierWalks.get(hash);
    if (found !== undefined && found.number < (this.shortcut?.number ?? number)) {
      this.shortcut = found;
    }
    const { shortcut } = this;
    const leadsOn = shortcut !== undefined && shortcut.number >= height && shortcut.number < number;
    return leadsOn ? shortcut : undefined;
  }

  private findParent({ number, hash }: BlockId): BlockId | undefined {
    const known = this.options.known.headerAt(number);
    const header = known?.hash === hash ? known : this.ownHeaders.get(hash);
    return header && { number: header.parentNumber, hash: header.parentHash };
  }

  /** Reads the header of `block` and, in the same request, those that are missing below it. */
  private async readHeaders(block: BlockId, height: bigint): Promise<void> {
    const count = this.countMissing(block.number, height);
    if (this.readsLeft < count) {
      const distance = (block.number - height).toString(10);
      throw new Error(`Block ${height.toString(10)} is proven later, ${distance} blocks are left`);
    }
    this.readsLeft -= count;
    const headers = await this.options.pool.jsonRpcBatch(
      Array.from({ length: count }, (_, index) => ({
        method: 'eth_getBlockByNumber',
        params: [toHex(block.number - BigInt(index)), false],
      })),
      { methodClass: 'finality' },
      (answers: HeaderAnswers) => toChain(block, answers),
    );
    for (const header of headers) this.ownHeaders.set(header.hash, header);
  }

  private countMissing(from: bigint, height: bigint): number {
    const { pool, known } = this.options;
    const most = Math.min(pool.getMaxBatchSize(), Number(from - height));
    let count = 1;
    while (count < most && known.headerAt(from - BigInt(count)) === undefined) count += 1;
    return count;
  }
}

type HeaderAnswers = BatchAnswers<readonly (RpcBlock | null)[]>;

function toChain(top: BlockId, answers: HeaderAnswers): readonly BlockHeader[] {
  let expectedHash = top.hash;
  return answers.map((answer) => {
    const block = resultOf(answer);
    if (block === null) throw new Error(`The node lacks a block below ${top.number.toString(10)}`);
    const header = toHeader(block);
    if (header.hash !== expectedHash) {
      throw new Error(`Block ${header.number.toString(10)} is not on the final chain`);
    }
    expectedHash = header.parentHash;
    return header;
  });
}
