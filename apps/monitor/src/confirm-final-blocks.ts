import { mapConcurrently, type StructuredLogger } from '@app/domain';
import type { BlockStore } from './block-store.js';
import type { BlockId, FinalityProver, HeaderLookup } from './families/adapter.js';

const CONCURRENT_PROOFS = 6;

export interface ConfirmOptions {
  readonly finality: FinalityProver;
  readonly store: BlockStore;
  readonly known: HeaderLookup;
  readonly logger: StructuredLogger;
}

interface UnprovenBlock {
  readonly block: BlockId;
  readonly error: unknown;
}

/**
 * Confirms the stored transfers of every block that the final chain has, and drops those of blocks it
 * left out. A block that cannot be proven yet stays as it is and is asked for again next time.
 *
 * Returns `false` when blocks should be final and not one of them could be proven.
 */
export async function confirmFinalBlocks(options: ConfirmOptions): Promise<boolean> {
  const { finality, store, known, logger } = options;
  const oldest = await store.oldestPendingHeight();
  if (oldest === undefined) return true;
  const chain = await finality.readFinalChain(oldest, known);

  const settle = async (block: BlockId): Promise<UnprovenBlock | null> => {
    try {
      const isFinal = (await chain.hashAt(block.number)) === block.hash;
      await (isFinal ? store.confirm(block) : store.drop(block));
      return null;
    } catch (error) {
      return { block, error };
    }
  };

  const unproven: UnprovenBlock[] = [];
  let settled = 0;
  for await (const blocks of store.pendingBlocks(chain.height)) {
    const outcomes = await mapConcurrently(blocks, CONCURRENT_PROOFS, settle);
    const failed = outcomes.filter((outcome) => outcome !== null);
    unproven.push(...failed);
    settled += blocks.length - failed.length;
    if (failed.length === blocks.length) break;
  }

  const [newest] = unproven;
  if (newest === undefined) return true;
  logger.warn('monitor_blocks_unproven', {
    blocks: unproven.length,
    newest: newest.block.number.toString(10),
    error: newest.error,
  });
  return settled > 0;
}
