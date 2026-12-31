import { setTimeout as sleep } from 'node:timers/promises';
import { createLogger, repeat, type StructuredLogger } from '@app/domain';
import type { RegistryClient } from '@zkpay/registry';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import type { BlockAdapter, BlockData, BlockStreamer } from './adapter.js';
import { BlockCursor } from './block-cursor.js';
import { BlockFeed } from './block-feed.js';
import { BlockProcessor } from './block-processor.js';
import { BlockQueue } from './block-queue.js';
import { BlockReader } from './block-reader.js';
import { BlockStore } from './block-store.js';
import { confirmFinalBlocks } from './confirm-final-blocks.js';
import { KnownHeaders } from './known-headers.js';
import { WatchedPayments } from './watched-payments.js';

const POLL_INTERVAL_MS = 4_000;
const CONFIRM_INTERVAL_MS = 5_000;
const MAX_RETRY_DELAY_MS = 30_000;
const DRAIN_CHECK_MS = 10;
const DEFAULT_REORG_WINDOW = 64;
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

export class ChainMonitor {
  private readonly logger: StructuredLogger;
  private readonly payments: WatchedPayments;
  private readonly store: BlockStore;
  private readonly cursor: BlockCursor;
  private readonly known = new KnownHeaders();
  private readonly blocks: BlockQueue;
  private readonly feed: BlockFeed;
  private readonly reader: BlockReader;
  private readonly stopping = new AbortController();
  private loops: readonly Promise<void>[] = [];
  private confirmedAt = performance.now();

  constructor(private readonly options: ChainMonitorOptions) {
    const { adapter, dataSource, redis, registry, firstBlock } = options;
    const { family, network, scanner } = adapter;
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
    this.blocks = new BlockQueue({
      name: `zkpay-blocks-${network.replaceAll(':', '-')}`,
      redis,
      retryDelayMs: options.retryDelayMs,
      read: ({ number }) => this.reader.read(number),
      onGivenUp: ({ number }, error) => {
        this.logger.warn('monitor_block_skipped', { block: number.toString(10), error });
      },
      onError: (error) => {
        this.logger.warn('monitor_queue_failed', { queue: 'block', error });
      },
    });
    const { blocks } = this;
    this.reader = new BlockReader({ scanner, processor, blocks, store, known, logger });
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
    await Promise.all([...this.loops, this.blocks.stopReading()]);
    await this.blocks.close();
    this.options.adapter.close?.();
  }

  isMakingProgress(): boolean {
    const since = performance.now() - STANDSTILL_AFTER_MS;
    return this.reader.lastSavedAt >= since && this.confirmedAt >= since;
  }

  async runOnce(): Promise<void> {
    this.blocks.startReading();
    await this.feed.poll();
    while ((await this.blocks.countReady()) > 0) await sleep(DRAIN_CHECK_MS);
    await this.confirmFinalBlocks();
  }

  private startReading(): void {
    this.blocks.startReading();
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
