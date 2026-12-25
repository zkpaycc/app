import type { StructuredLogger } from '@app/domain';
import type { BlockQueue } from './block-queue.js';
import type { BlockStore } from './block-store.js';
import type {
  BlockHeader,
  BlockId,
  BlockScanner,
  PaymentLookup,
  ScannedBlock,
} from './families/adapter.js';
import type { KnownHeaders } from './known-headers.js';

/** Traces are left out while this many wait, or a slow provider would be ever further behind. */
const MOST_WAITING_TRACES = 1_000;

export interface BlockReaderOptions {
  readonly scanner: BlockScanner;
  readonly payments: PaymentLookup;
  readonly blocks: BlockQueue;
  readonly traces: BlockQueue<BlockId> | undefined;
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
    const { scanner, payments, known } = this.options;
    await this.save(await scanner.readBlock(height, payments, known.hashInNextBlock(height)));
  }

  /** After a reorg each block that was read again leads to its parent, down to where they meet. */
  async save(block: ScannedBlock): Promise<void> {
    const { header, needsTrace } = block;
    const { store, blocks, known, logger } = this.options;
    this.refuseReplaced(header);
    await store.save(block);
    this.savedAt = performance.now();
    known.remember(header);
    if (known.isParentReplaced(header)) {
      logger.info('monitor_reorg', { block: header.parentNumber.toString(10) });
      await blocks.add([{ number: header.parentNumber, hash: header.parentHash }]);
    }
    // The next block may have been read while this one was being stored.
    this.refuseReplaced(header);
    if (needsTrace === true) await this.queueTrace(header);
  }

  private refuseReplaced(header: BlockHeader): void {
    if (this.options.known.isReplaced(header)) {
      throw new Error('The block is not the one that the next block is built on');
    }
  }

  private async queueTrace({ number, hash }: BlockHeader): Promise<void> {
    const { traces, logger } = this.options;
    if (traces === undefined) return;
    if ((await traces.countUnread()) < MOST_WAITING_TRACES) await traces.add([{ number, hash }]);
    else logger.warn('monitor_trace_skipped', { block: number.toString(10) });
  }
}
