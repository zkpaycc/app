import { mapConcurrently, type StructuredLogger } from '@app/domain';
import type { BlockScanner } from './adapter.js';
import type { BlockQueue } from './block-queue.js';
import type { BlockStore } from './block-store.js';
import { reportDispute, type CheckedBlock, type TransactionCheck } from './transaction-check.js';

const CONCURRENT_BLOCKS = 6;

export interface BlockConfirmerOptions {
  readonly scanner: Pick<BlockScanner, 'finalHeight'>;
  readonly store: BlockStore;
  readonly check: TransactionCheck;
  readonly blocks: BlockQueue;
  readonly logger: StructuredLogger;
}

interface UnprovenBlock {
  readonly block: CheckedBlock;
  readonly error: unknown;
}

export class BlockConfirmer {
  /** Those of the round before, as nodes behind one address can be out of step for a moment. */
  private disputed: ReadonlySet<string> = new Set();

  constructor(private readonly options: BlockConfirmerOptions) {}

  /** Returns `false` when blocks should be final and not one of them could be proven. */
  async confirm(): Promise<boolean> {
    const { scanner, store, logger } = this.options;
    if (!(await store.hasPending())) return true;
    const disputed = new Set<string>();
    const settle = async (block: CheckedBlock): Promise<UnprovenBlock | null> => {
      try {
        await this.settle(block, disputed);
        return null;
      } catch (error) {
        return { block, error };
      }
    };

    const unproven: UnprovenBlock[] = [];
    let settled = 0;
    for await (const blocks of store.pendingBlocks(await scanner.finalHeight())) {
      const outcomes = await mapConcurrently(blocks, CONCURRENT_BLOCKS, settle);
      const failed = outcomes.filter((outcome) => outcome !== null);
      unproven.push(...failed);
      settled += blocks.length - failed.length;
      if (failed.length === blocks.length) break;
    }
    this.disputed = disputed;

    const [newest] = unproven;
    if (newest === undefined) return true;
    logger.warn('monitor_blocks_unproven', {
      blocks: unproven.length,
      newest: newest.block.number.toString(10),
      error: newest.error,
    });
    return settled > 0;
  }

  private async settle(block: CheckedBlock, disputed: Set<string>): Promise<void> {
    const { store, check, blocks, logger } = this.options;
    const judged = await check.judge(block, await store.pendingMoves(block));
    const confirmed = judged.filter(({ status }) => status === 'confirmed');
    const dropped = judged.filter((transaction) => transaction.status === 'dropped');
    await store.settle(block, 'confirmed', confirmed.flatMap(({ moves }) => moves));
    await store.settle(block, 'dropped', dropped.flatMap(({ moves }) => moves));
    const toRead = dropped.flatMap(({ foundAt }) =>
      foundAt.length > 0 ? foundAt : [block.number],
    );
    await blocks.add(toRead.map((number) => ({ number })));
    for (const { txHash } of judged.filter(({ status }) => status === 'disputed')) {
      disputed.add(txHash);
      if (this.disputed.has(txHash)) reportDispute(logger, block.number, txHash);
    }
    const unknown = judged.find((transaction) => transaction.status === 'unknown');
    if (unknown !== undefined) throw unknown.error;
  }
}
