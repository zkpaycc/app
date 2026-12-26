import type { BlockStore } from './block-store.js';
import type { BlockId, BlockTracer, PaymentLookup } from './families/adapter.js';
import type { KnownHeaders } from './known-headers.js';

export interface TraceReaderOptions {
  readonly tracer: BlockTracer;
  readonly payments: PaymentLookup;
  readonly store: BlockStore;
  readonly known: KnownHeaders;
}

/** Adds to a stored block what only its trace shows. */
export class TraceReader {
  constructor(private readonly options: TraceReaderOptions) {}

  async read(block: BlockId): Promise<void> {
    const { tracer, payments, store, known } = this.options;
    const traced = await tracer.traceBlock(block, payments);
    if (!known.isReplaced(traced.header)) await store.save(traced);
  }
}
