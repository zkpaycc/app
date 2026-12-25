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

/**
 * Confirms the stored transfers of every block that the final chain has, and drops those of blocks it
 * left out. A block that cannot be proven yet stays as it is and is asked for again next time.
 */
export async function confirmFinalBlocks(options: ConfirmOptions): Promise<void> {
  const { finality, store, known, logger } = options;
  const oldest = await store.oldestPendingHeight();
  if (oldest === undefined) return;
  const chain = await finality.readFinalChain(oldest, known);

  const unproven: { readonly block: BlockId; readonly error: unknown }[] = [];
  const settle = async (block: BlockId): Promise<void> => {
    try {
      const isFinal = (await chain.hashAt(block.number)) === block.hash;
      await (isFinal ? store.confirm(block) : store.drop(block));
    } catch (error) {
      unproven.push({ block, error });
    }
  };
  for await (const blocks of store.pendingBlocks(chain.height)) {
    const failuresBefore = unproven.length;
    await mapConcurrently(blocks, CONCURRENT_PROOFS, settle);
    if (unproven.length - failuresBefore === blocks.length) break;
  }

  const [first] = unproven;
  if (first !== undefined) {
    logger.warn('monitor_blocks_unproven', {
      blocks: unproven.length,
      newest: first.block.number.toString(10),
      error: first.error,
    });
  }
}
