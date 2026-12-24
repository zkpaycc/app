import type { StructuredLogger } from '@app/domain';
import type { BlockId, BlockStore } from './block-store.js';
import { mapConcurrently } from './concurrency.js';
import type { FinalityProver } from './families/adapter.js';

const MAX_BLOCKS_PER_ROUND = 100;
const CONCURRENT_PROOFS = 6;

export interface ConfirmOptions {
  readonly finality: FinalityProver;
  readonly store: BlockStore;
  readonly logger: StructuredLogger;
  readonly readTip: () => Promise<bigint | undefined>;
}

/**
 * Confirms the stored transfers of every block that the final chain has, and drops those of blocks it
 * left out. A block no node can tell about stays as it is and is asked for again next time.
 */
export async function confirmFinalBlocks(options: ConfirmOptions): Promise<void> {
  const { finality, store, logger } = options;
  const oldest = await store.oldestPendingHeight();
  if (oldest === undefined) return;
  const finalHeight = await finality.finalHeight(oldest);
  const blocks = await store.listPendingBlocks(finalHeight, MAX_BLOCKS_PER_ROUND);
  if (blocks.length === 0) return;
  const tip = (await options.readTip()) ?? finalHeight;

  const settle = async (block: BlockId): Promise<void> => {
    try {
      const finalHash = await finality.finalBlockHash(block.number);
      if (finalHash === block.hash) {
        await store.confirm(block, tip);
      } else {
        await store.drop(block);
      }
    } catch (error) {
      logger.warn('monitor_block_unconfirmed', { block: block.number.toString(10), error });
    }
  };
  await mapConcurrently(blocks, CONCURRENT_PROOFS, settle);
}
