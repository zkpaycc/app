import type { StructuredLogger } from '@app/domain';
import type { BlockId, BlockStore } from './block-store.js';
import { mapConcurrently } from './concurrency.js';
import type { FamilyAdapter } from './families/adapter.js';

const MAX_BLOCKS_PER_ROUND = 100;
const CONCURRENT_PROOFS = 6;

/**
 * Confirms the stored transfers of every block that the final chain has. Those of blocks it left out
 * are dropped and looked for again nearby. A block no node can tell about stays as it is and is asked for again next time.
 */
export async function confirmFinalBlocks(
  adapter: FamilyAdapter,
  store: BlockStore,
  logger: StructuredLogger,
  rereadAround: (height: bigint) => Promise<void>,
): Promise<void> {
  const oldest = await store.oldestPendingHeight();
  if (oldest === undefined) return;
  const finalHeight = await adapter.finalHeight(oldest);
  const blocks = await store.listPendingBlocks(finalHeight, MAX_BLOCKS_PER_ROUND);

  const settle = async (block: BlockId): Promise<void> => {
    try {
      const finalHash = await adapter.finalBlockHash(block.number);
      if (finalHash === block.hash) {
        await store.confirm(block);
        return;
      }
      await rereadAround(block.number);
      await store.drop(block);
    } catch (error) {
      logger.warn('monitor_block_unconfirmed', { block: block.number.toString(10), error });
    }
  };
  await mapConcurrently(blocks, CONCURRENT_PROOFS, settle);
}
