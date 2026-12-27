import { setTimeout as sleep } from 'node:timers/promises';
import { createLogger, repeat, type StructuredLogger } from '@app/domain';
import type { RegistryClient } from '@zkpay/registry';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import type { BlockAdapter, BlockData, BlockStreamer } from './adapter.js';
import { BlockCursor } from './block-cursor.js';
import { BlockFeed } from './block-feed.js';
import { BlockProcessor } from './block-processor.js';
import { BlockQueue, type QueuedBlock } from './block-queue.js';
import { BlockReader } from './block-reader.js';
import { BlockStore } from './block-store.js';
import { confirmFinalBlocks } from './confirm-final-blocks.js';
import { KnownHeaders } from './known-headers.js';
import { TraceReader, type TracedBlock } from './trace-reader.js';
import { WatchedPayments } from './watched-payments.js';

const POLL_INTERVAL_MS = 4_000;
const CONFIRM_INTERVAL_MS = 5_000;
const MAX_RETRY_DELAY_MS = 30_000;
const DRAIN_CHECK_MS = 10;
const DEFAULT_REORG_WINDOW = 64;
/** Every chain makes many blocks in this time. */
const STANDSTILL_AFTER_MS = 5 * 60_000;

export interface ChainMonitorOptions {
  readonly adapter: BlockAdapter;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly registry: RegistryClient;
  readonly logger?: StructuredLogger;
  readonly firstBlock?: bigint;
  readonly pollIntervalMs?: number;
  readonly retryDelayMs?: number;
}

/**
 * Watches one network. The feed queues new blocks, which are read several at once and stored with
 * their transfers as detected. A chain with a stream has them sent, and only those it left out are
 * read. What only their traces show is added later. A loop of its own confirms transfers once their
 * block is proven final. None of these waits for another.
 */
export class ChainMonitor {
  private readonly logger: StructuredLogger;
  private readonly payments: WatchedPayments;
  private readonly store: BlockStore;
  private readonly cursor: BlockCursor;
  private readonly known = new KnownHeaders();
  private readonly blocks: BlockQueue;
  private readonly traces: BlockQueue<TracedBlock> | undefined;
  private readonly feed: BlockFeed;
  private readonly reader: BlockReader;
  private readonly stopping = new AbortController();
  private loops: readonly Promise<void>[] = [];
  private confirmedAt = performance.now();

  constructor(private readonly options: ChainMonitorOptions) {
    const { adapter, dataSource, redis, registry, firstBlock } = options;
    const { family, network, scanner, tracer } = adapter;
    const reorgWindow = registry.getNetwork(network)?.finality.reorgWindow ?? DEFAULT_REORG_WINDOW;
    this.logger = (options.logger ?? createLogger('monitor')).child({ network });
    this.payments = new WatchedPayments({ family, network, dataSource, registry });
    this.store = new BlockStore({ network, dataSource, registry });
    this.cursor = new BlockCursor(network, redis);
    const { payments, store, known, cursor, logger } = this;
    const processor = new BlockProcessor({
      payments,
      isCanonicalReceivingAccount: adapter.isCanonicalReceivingAccount?.bind(adapter),
      logger,
    });
    const traceReader = tracer && new TraceReader({ tracer, processor, store, known });
    this.traces = traceReader && this.openQueue('trace', (block) => traceReader.read(block));
    this.blocks = this.openQueue('block', ({ number }) => this.reader.read(number));
    const { blocks, traces } = this;
    this.reader = new BlockReader({ scanner, processor, blocks, traces, store, known, logger });
    this.feed = new BlockFeed({
      scanner,
      queue: blocks,
      cursor,
      logger,
      reorgWindow: BigInt(reorgWindow),
      firstBlock,
    });
  }

  start(): void {
    this.startReading();
    const { adapter, pollIntervalMs = POLL_INTERVAL_MS } = this.options;
    const { streamer } = adapter;
    this.loops = [
      this.repeat('feed', pollIntervalMs, () => this.feed.poll()),
      this.repeat('confirm', CONFIRM_INTERVAL_MS, () => this.confirmFinalBlocks()),
      ...(streamer === undefined
        ? []
        : [this.repeat('stream', pollIntervalMs, () => this.followStream(streamer))]),
    ];
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    await Promise.all([...this.loops, ...this.queues.map((queue) => queue.stopReading())]);
    await Promise.all(this.queues.map((queue) => queue.close()));
    this.options.adapter.close?.();
  }

  isMakingProgress(): boolean {
    const since = performance.now() - STANDSTILL_AFTER_MS;
    return this.reader.lastSavedAt >= since && this.confirmedAt >= since;
  }

  /** Reads all new blocks once and confirms what is final, without a stream. */
  async runOnce(): Promise<void> {
    this.startReading();
    await this.feed.poll();
    for (const queue of this.queues) {
      while ((await queue.countReady()) > 0) await sleep(DRAIN_CHECK_MS);
    }
    await this.confirmFinalBlocks();
  }

  /** In the order in which a block passes them. */
  private get queues(): readonly (BlockQueue | BlockQueue<TracedBlock>)[] {
    return this.traces === undefined ? [this.blocks] : [this.blocks, this.traces];
  }

  private startReading(): void {
    for (const queue of this.queues) queue.startReading();
  }

  private openQueue<Block extends QueuedBlock>(
    kind: 'block' | 'trace',
    read: (block: Block) => Promise<void>,
  ): BlockQueue<Block> {
    const { adapter, redis, retryDelayMs } = this.options;
    return new BlockQueue({
      name: `zkpay-${kind}s-${adapter.network.replaceAll(':', '-')}`,
      redis,
      retryDelayMs,
      read,
      onGivenUp: ({ number }, error) => {
        this.logger.warn(`monitor_${kind}_skipped`, { block: number.toString(10), error });
      },
      onError: (error) => {
        this.logger.warn('monitor_queue_failed', { queue: kind, error });
      },
    });
  }

  private async followStream(streamer: BlockStreamer): Promise<void> {
    const { signal } = this.stopping;
    try {
      await streamer.stream({
        signal,
        addresses: this.payments,
        resumeAfter: () => this.feed.resumeAfter(),
        onBlock: (block) => this.takeStreamed(block),
      });
    } catch (error) {
      if (!signal.aborted) this.logger.warn('monitor_stream_failed', { error });
    } finally {
      this.feed.endStream();
    }
  }

  /** A streamed block is stored right away. One that cannot be, or is not whole, gets read. */
  private async takeStreamed(block: BlockData): Promise<void> {
    const { number } = block.header;
    let mustBeRead = block.incomplete === true;
    try {
      await this.reader.save(block, new Date());
    } catch (error) {
      this.logger.warn('monitor_streamed_block_unsaved', { block: number.toString(10), error });
      mustBeRead = true;
    }
    if (mustBeRead) await this.blocks.add([{ number }]);
    this.feed.addStreamed(block);
  }

  private async confirmFinalBlocks(): Promise<void> {
    const isGettingAhead = await confirmFinalBlocks({
      finality: this.options.adapter.finality,
      store: this.store,
      known: this.known,
      logger: this.logger,
    });
    if (isGettingAhead) this.confirmedAt = performance.now();
  }

  private repeat(loop: string, everyMs: number, run: () => Promise<void>): Promise<void> {
    const { signal } = this.stopping;
    return repeat(run, {
      everyMs,
      longestWaitMs: MAX_RETRY_DELAY_MS,
      signal,
      onError: (error, failures) => {
        if (!signal.aborted) this.logger.warn('monitor_loop_failed', { loop, failures, error });
      },
    });
  }
}
