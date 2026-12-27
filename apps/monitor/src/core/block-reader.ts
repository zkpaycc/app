import type { StructuredLogger } from '@app/domain';
import type { BlockData, BlockScanner } from './adapter.js';
import type { BlockProcessor } from './block-processor.js';
import type { BlockQueue } from './block-queue.js';
import type { BlockStore } from './block-store.js';
import type { KnownHeaders } from './known-headers.js';
import type { TracedBlock } from './trace-reader.js';

/** Traces are left out while this many wait, or a slow provider would be ever further behind. */
const MOST_WAITING_TRACES = 1_000;

export interface BlockReaderOptions {
  readonly scanner: BlockScanner;
  readonly processor: BlockProcessor;
  readonly blocks: BlockQueue;
  readonly traces: BlockQueue<TracedBlock> | undefined;
  readonly store: BlockStore;
  readonly known: KnownHeaders;
  readonly logger: StructuredLogger;
}

/** Reads one block and stores what it holds. Throws when the block has to be read again. */
export class BlockReader {
  private savedAt = performance.now();

  constructor(private readonly options: BlockReaderOptions) {}

  get lastSavedAt(): number {
    return this.savedAt;
  }

  async read(height: bigint): Promise<void> {
    const { scanner, known } = this.options;
    const readAt = new Date();
    const block = await scanner.readBlock(height, known.hashInNextBlock(height));
    await this.save(block, readAt);
  }

  /** After a reorg each block that was read again leads to its parent, down to where they meet. */
  async save(block: BlockData, readAt: Date): Promise<void> {
    const { header, needsTrace } = block;
    const { processor, store, blocks, known, logger } = this.options;
    if (known.isReplaced(header)) {
      throw new Error('The block is not the one that the next block is built on');
    }
    known.remember(header);
    await store.save(await processor.match(block), readAt);
    this.savedAt = performance.now();
    if (known.isParentReplaced(header)) {
      logger.info('monitor_reorg', { block: header.parentNumber.toString(10) });
      await blocks.add([{ number: header.parentNumber, hash: header.parentHash }]);
    }
    if (needsTrace === true) await this.queueTrace({ number: header.number, hash: header.hash, readAt });
  }

  private async queueTrace(block: TracedBlock): Promise<void> {
    const { traces, logger } = this.options;
    if (traces === undefined) return;
    if ((await traces.countUnread()) < MOST_WAITING_TRACES) await traces.add([block]);
    else logger.warn('monitor_trace_skipped', { block: block.number.toString(10) });
  }
}
