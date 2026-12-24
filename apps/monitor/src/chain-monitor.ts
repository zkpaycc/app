import { setTimeout as sleep } from 'node:timers/promises';
import { createLogger, type StructuredLogger } from '@app/domain';
import type { RegistryClient } from '@zkpay/registry';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { BlockFeed } from './block-feed.js';
import { BlockQueue, type BlockWorker } from './block-queue.js';
import { BlockReader } from './block-reader.js';
import { BlockStore } from './block-store.js';
import { confirmFinalBlocks } from './confirm-final-blocks.js';
import type { BlockStreamer, FamilyAdapter, ScannedBlock } from './families/adapter.js';
import { WatchedPayments } from './watched-payments.js';

const POLL_INTERVAL_MS = 4_000;
const CONFIRM_INTERVAL_MS = 5_000;
const MAX_RETRY_DELAY_MS = 30_000;
const DRAIN_CHECK_MS = 10;
const CONCURRENT_READS = 6;
const DEFAULT_REORG_WINDOW = 64;

export interface ChainMonitorOptions {
  readonly adapter: FamilyAdapter;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly registry: RegistryClient;
  readonly logger?: StructuredLogger;
  readonly firstBlock?: bigint;
  readonly pollIntervalMs?: number;
  /** Before a failed block is read again. Doubles with every attempt. */
  readonly retryDelayMs?: number;
}

/**
 * Watches one network. The feed queues new blocks, workers read them and store their transfers as
 * detected, and a loop of its own confirms transfers once their block is proven final. None of the
 * three waits for another.
 */
export class ChainMonitor {
  private readonly logger: StructuredLogger;
  private readonly payments: WatchedPayments;
  private readonly store: BlockStore;
  private readonly queue: BlockQueue;
  private readonly feed: BlockFeed;
  private readonly reader: BlockReader;
  private readonly stopping = new AbortController();
  private worker: BlockWorker | undefined;
  private loops: readonly Promise<void>[] = [];

  constructor(private readonly options: ChainMonitorOptions) {
    const { adapter, dataSource, redis, registry, firstBlock, retryDelayMs } = options;
    const { family, network, scanner } = adapter;
    const reorgWindow = registry.getNetwork(network)?.finality.reorgWindow ?? DEFAULT_REORG_WINDOW;
    this.logger = (options.logger ?? createLogger('monitor')).child({ network });
    this.payments = new WatchedPayments(dataSource, family, network);
    this.store = new BlockStore({ network, dataSource, redis, registry });
    this.queue = new BlockQueue({
      network,
      redis,
      retryDelayMs,
      onError: (error) => {
        this.logger.warn('monitor_queue_failed', { error });
      },
    });
    this.feed = new BlockFeed({
      scanner,
      queue: this.queue,
      logger: this.logger,
      reorgWindow: BigInt(reorgWindow),
      firstBlock,
    });
    this.reader = new BlockReader({
      scanner,
      payments: this.payments,
      queue: this.queue,
      store: this.store,
      logger: this.logger,
    });
  }

  start(): void {
    this.startWorker();
    const pollIntervalMs = this.options.pollIntervalMs ?? POLL_INTERVAL_MS;
    this.loops = [
      this.repeat('feed', pollIntervalMs, () => this.feedBlocks()),
      this.repeat('confirm', CONFIRM_INTERVAL_MS, () => this.confirmFinalBlocks()),
    ];
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    await Promise.all([...this.loops, this.worker?.close()]);
    await this.queue.close();
    this.options.adapter.close?.();
  }

  /** Reads all new blocks once and confirms what is final, without a stream. */
  async runOnce(): Promise<void> {
    this.startWorker();
    await this.feed.poll();
    while ((await this.queue.countReady()) > 0) await sleep(DRAIN_CHECK_MS);
    await this.confirmFinalBlocks();
  }

  private startWorker(): void {
    this.worker ??= this.queue.startWorker({
      concurrency: CONCURRENT_READS,
      process: (height) => this.reader.read(height),
      onGivenUp: (height, error) => {
        this.logger.warn('monitor_block_skipped', { block: height.toString(10), error });
      },
    });
  }

  /** Catches up by polling, then stays connected to the chain's stream if it has one. */
  private async feedBlocks(): Promise<void> {
    await this.feed.poll();
    const { streamer } = this.options.adapter;
    if (streamer !== undefined) await this.followStream(streamer);
  }

  private async followStream(streamer: BlockStreamer): Promise<void> {
    const { signal } = this.stopping;
    try {
      await streamer.stream({
        signal,
        payments: this.payments,
        resumeAfter: () => this.queue.readCursor(),
        onBlock: (block) => this.takeStreamed(block),
      });
    } catch (error) {
      if (!signal.aborted) this.logger.warn('monitor_stream_failed', { error });
    }
  }

  /** A streamed block is stored right away. One that cannot be goes the way of all others. */
  private async takeStreamed(block: ScannedBlock): Promise<void> {
    await this.reader.save(block).catch(() => this.queue.add([block.header.number]));
    await this.feed.passStreamed(block);
  }

  private confirmFinalBlocks(): Promise<void> {
    return confirmFinalBlocks({
      finality: this.options.adapter.finality,
      store: this.store,
      logger: this.logger,
      readTip: () => this.queue.readCursor(),
    });
  }

  private async repeat(name: string, intervalMs: number, run: () => Promise<void>): Promise<void> {
    const { signal } = this.stopping;
    let failures = 0;
    while (!signal.aborted) {
      const startedAt = Date.now();
      try {
        await run();
        failures = 0;
      } catch (error) {
        if (this.stopping.signal.aborted) return;
        failures += 1;
        this.logger.warn('monitor_loop_failed', { loop: name, failures, error });
      }
      const waitMs =
        failures > 0
          ? Math.min(intervalMs * 2 ** failures, MAX_RETRY_DELAY_MS)
          : Math.max(0, startedAt + intervalMs - Date.now());
      await sleep(waitMs, undefined, { signal }).catch(() => undefined);
    }
  }
}
