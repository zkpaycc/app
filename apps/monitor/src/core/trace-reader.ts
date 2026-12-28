import type { BlockId, BlockTracer } from './adapter.js';
import type { BlockProcessor } from './block-processor.js';
import type { BlockStore } from './block-store.js';
import type { KnownHeaders } from './known-headers.js';

export interface TraceReaderOptions {
  readonly tracer: BlockTracer;
  readonly processor: BlockProcessor;
  readonly store: BlockStore;
  readonly known: KnownHeaders;
}

export interface TracedBlock extends BlockId {
  readonly readAt: Date;
}

export class TraceReader {
  constructor(private readonly options: TraceReaderOptions) {}

  async read(block: TracedBlock): Promise<void> {
    const { tracer, processor, store, known } = this.options;
    const traced = await tracer.traceBlock(block);
    if (!known.isReplaced(block)) await store.save(await processor.match(traced), block.readAt);
  }
}
