import { setTimeout as sleep } from 'node:timers/promises';
import { createLogger, type StructuredLogger } from '@app/domain';
import type { RegistryClient } from '@zkpay/registry';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { BlockFollower } from './block-follower.js';
import { BlockStore } from './block-store.js';
import { confirmFinalBlocks } from './confirm-final-blocks.js';
import type { FamilyAdapter } from './families/adapter.js';
import { WatchedPayments } from './watched-payments.js';

const POLL_INTERVAL_MS = 4_000;
const CONFIRM_INTERVAL_MS = 5_000;
const MAX_RETRY_DELAY_MS = 30_000;
const DEFAULT_REORG_WINDOW = 64;

export interface ChainMonitorOptions {
  readonly adapter: FamilyAdapter;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly registry: RegistryClient;
  readonly logger?: StructuredLogger;
  readonly firstBlock?: bigint;
  readonly pollIntervalMs?: number;
}

/**
 * Watches one network with two loops that never wait for each other: one stores the transfers of new
 * blocks as detected, the other confirms them once their block is proven final.
 */
export class ChainMonitor {
  private readonly follower: BlockFollower;
  private readonly store: BlockStore;
  private readonly logger: StructuredLogger;
  private readonly stopping = new AbortController();
  private loops: readonly Promise<void>[] = [];

  constructor(private readonly options: ChainMonitorOptions) {
    const { adapter, dataSource, redis, registry, firstBlock } = options;
    const { family, network } = adapter;
    const reorgWindow = registry.getNetwork(network)?.finality.reorgWindow ?? DEFAULT_REORG_WINDOW;
    this.logger = (options.logger ?? createLogger('monitor')).child({ network });
    this.store = new BlockStore({ network, dataSource, redis, registry });
    this.follower = new BlockFollower({
      adapter,
      store: this.store,
      payments: new WatchedPayments(dataSource, family, network),
      logger: this.logger,
      reorgWindow: BigInt(reorgWindow),
      ...(firstBlock !== undefined ? { firstBlock } : {}),
    });
  }

  start(): void {
    const pollIntervalMs = this.options.pollIntervalMs ?? POLL_INTERVAL_MS;
    this.loops = [
      this.repeat('follow', pollIntervalMs, () => this.follower.follow(this.stopping.signal)),
      this.repeat('confirm', CONFIRM_INTERVAL_MS, () => this.confirmFinalBlocks()),
    ];
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    await Promise.all(this.loops);
    this.options.adapter.close?.();
  }

  /** One round of both loops, without a stream. */
  async runOnce(): Promise<void> {
    await this.follower.readNewBlocks(this.stopping.signal);
    await this.confirmFinalBlocks();
  }

  private confirmFinalBlocks(): Promise<void> {
    return confirmFinalBlocks(this.options.adapter, this.store, this.logger, (height) =>
      this.follower.rereadAround(height),
    );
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
