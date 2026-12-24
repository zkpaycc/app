import type { StructuredLogger } from '@app/domain';
import type { BlockQueue } from './block-queue.js';
import type { BlockStore } from './block-store.js';
import type { BlockScanner, PaymentLookup, ScannedBlock } from './families/adapter.js';
import { ForkTracker } from './fork-tracker.js';

export interface BlockReaderOptions {
  readonly scanner: BlockScanner;
  readonly payments: PaymentLookup;
  readonly queue: BlockQueue;
  readonly store: BlockStore;
  readonly logger: StructuredLogger;
}

/** Reads one block and stores what it holds. Throws when the block has to be read again. */
export class BlockReader {
  private readonly forks = new ForkTracker();

  constructor(private readonly options: BlockReaderOptions) {}

  async read(height: bigint): Promise<void> {
    await this.save(await this.options.scanner.readBlock(height, this.options.payments));
  }

  /** After a reorg each block that was read again leads to its parent, down to where they meet. */
  async save(block: ScannedBlock): Promise<void> {
    const { header, mayMissPayments } = block;
    const { store, queue, logger } = this.options;
    if (this.forks.isReplaced(header)) {
      throw new Error('The block is not the one that the next block is built on');
    }
    await store.save(block);
    const isParentReplaced = this.forks.add(header);
    if (isParentReplaced) {
      logger.info('monitor_reorg', { block: header.parentNumber.toString(10) });
      await queue.addReplaced(header.parentNumber, header.parentHash);
    }
    if (mayMissPayments === true) {
      throw new Error('Some payments of the block could not be read');
    }
  }
}
