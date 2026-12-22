import type { RpcProviderPool } from '@app/chain';
import { createLogger, type StructuredLogger } from '@app/domain';
import type { SigningService } from '@app/signing';
import type { RegistryClient } from '@zkpay/registry';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import type { DualSourcePriceReader } from './economics.js';
import type { FamilySweepExecutor } from './executors/contract.js';
import type { EvmSweeperNetworkConfig } from './executors/evm.js';
import { createSweepExecutor } from './families/index.js';
import {
  acquireOrRenewSweeperLease,
  releaseSweeperLease,
  selectSweepCandidates,
  type SweeperLease,
} from './selector.js';

export interface SweeperWorkerOptions {
  readonly network: string;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly redisUrl?: string;
  readonly pool: RpcProviderPool;
  readonly registry: RegistryClient;
  readonly signingService: SigningService;
  readonly holderId: string;
  readonly pollIntervalMs?: number;
  /** Family-agnostic sweep executor. When omitted, resolved automatically from registry + `SWEEPER_FAMILIES`. */
  readonly executor?: FamilySweepExecutor;
  readonly evmConfig?: EvmSweeperNetworkConfig;
  readonly priceReader?: DualSourcePriceReader;
  readonly logger?: StructuredLogger;
}

/**
 * Per-network single-writer sweeper worker (`SWP-01`, `SWP-03`, `SWP-04`, `D-167`):
 * acquires atomic Redis fenced lease, selects eligible confirmed unsettled pairs from unified
 * `transfers`, runs receipt tracking + fee bumping, and delegates execution to any family
 * implementing `FamilySweepExecutor`.
 */
export class SweeperNetworkWorker {
  readonly network: string;
  readonly executor: FamilySweepExecutor | undefined;
  private readonly ds: DataSource;
  private readonly redis: Redis;
  private readonly registry: RegistryClient;
  private readonly holderId: string;
  private readonly pollIntervalMs: number;
  private readonly logger: StructuredLogger;

  private lease: SweeperLease | null = null;
  private stopped = false;
  private loopTimer: ReturnType<typeof setInterval> | undefined;
  private leaseTimer: ReturnType<typeof setInterval> | undefined;
  private runningPass = false;

  constructor(options: SweeperWorkerOptions) {
    this.network = options.network;
    this.ds = options.dataSource;
    this.redis = options.redis;
    this.registry = options.registry;
    this.holderId = options.holderId;
    this.pollIntervalMs = options.pollIntervalMs ?? 5_000;
    this.logger = options.logger ?? createLogger('sweeper');

    if (options.executor !== undefined) {
      this.executor = options.executor;
    } else {
      const net = options.registry.getNetwork(options.network);
      if (net !== undefined) {
        this.executor = createSweepExecutor(net.family, {
          network: options.network,
          dataSource: options.dataSource,
          redis: options.redis,
          ...(options.redisUrl !== undefined ? { redisUrl: options.redisUrl } : {}),
          pool: options.pool,
          providers: options.pool.providers,
          registry: options.registry,
          signingService: options.signingService,
          margin: options.evmConfig?.margin ?? 1.5,
          ...(options.priceReader !== undefined ? { priceReader: options.priceReader } : {}),
          ...(options.evmConfig !== undefined
            ? { evmNetworkConfigs: { [options.network]: options.evmConfig } }
            : {}),
        });
      }
    }
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.executor?.start?.();

    this.leaseTimer = setInterval(() => {
      void acquireOrRenewSweeperLease(this.redis, this.network, this.holderId)
        .then((l) => {
          this.lease = l;
        })
        .catch(() => {});
    }, 10_000);
    this.leaseTimer.unref();

    this.loopTimer = setInterval(() => {
      void this.runPassOnce().catch((err: unknown) => {
        this.logger.warn('sweeper_pass_error', {
          network: this.network,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, this.pollIntervalMs);
    this.loopTimer.unref();

    try {
      await this.runPassOnce();
    } catch (err) {
      this.logger.warn('sweeper_initial_pass_error', {
        network: this.network,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async runPassOnce(): Promise<{
    readonly swept: number;
    readonly included: number;
    readonly bumped: number;
  }> {
    if (this.stopped || this.runningPass) {
      return { swept: 0, included: 0, bumped: 0 };
    }
    this.runningPass = true;
    try {
      const lease = await acquireOrRenewSweeperLease(this.redis, this.network, this.holderId);
      this.lease = lease;
      if (lease === null) {
        return { swept: 0, included: 0, bumped: 0 };
      }

      if (this.executor !== undefined) {
        const tracked = await this.executor.trackBroadcastTransactions();
        const candidates = await selectSweepCandidates(
          this.ds,
          this.redis,
          this.registry,
          this.network,
          50,
        );
        const executed = await this.executor.executeCandidates(candidates);
        if (executed.sweptCount > 0 || tracked.included > 0 || tracked.bumped > 0) {
          this.logger.info('sweeper_pass_done', {
            network: this.network,
            candidates: candidates.length,
            swept: executed.sweptCount,
            included: tracked.included,
            bumped: tracked.bumped,
          });
        }
        return {
          swept: executed.sweptCount,
          included: tracked.included,
          bumped: tracked.bumped,
        };
      }

      return { swept: 0, included: 0, bumped: 0 };
    } finally {
      this.runningPass = false;
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.loopTimer !== undefined) {
      clearInterval(this.loopTimer);
      this.loopTimer = undefined;
    }
    if (this.leaseTimer !== undefined) {
      clearInterval(this.leaseTimer);
      this.leaseTimer = undefined;
    }
    await this.executor?.stop?.();
    if (this.lease !== null) {
      await releaseSweeperLease(this.redis, this.lease);
      this.lease = null;
    }
  }
}
