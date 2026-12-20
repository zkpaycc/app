import type { RpcProviderPool } from '@app/chain';
import type { SigningService } from '@app/signing';
import type { RegistryClient } from '@zkpay/registry';
import type { DataSource } from 'typeorm';
import type { DualSourcePriceReader } from './economics.js';
import { EvmSweepExecutor, type EvmSweeperNetworkConfig } from './executors/evm.js';
import {
  acquireOrRenewSweeperLease,
  releaseSweeperLease,
  selectSweepCandidates,
  type SweeperLease,
} from './selector.js';

export interface SweeperWorkerOptions {
  readonly network: string;
  readonly dataSource: DataSource;
  readonly pool: RpcProviderPool;
  readonly registry: RegistryClient;
  readonly signingService: SigningService;
  readonly holderId: string;
  readonly pollIntervalMs?: number;
  readonly evmConfig?: EvmSweeperNetworkConfig;
  readonly priceReader?: DualSourcePriceReader;
}

/**
 * Per-network single-writer sweeper worker (`SWP-01`, `SWP-03`, `SWP-04`, `D-167`):
 * acquires `sweeper_leases`, selects eligible confirmed unsettled pairs, runs receipt tracking +
 * fee bumping, and executes batches via the family executor.
 */
export class SweeperNetworkWorker {
  readonly network: string;
  private readonly ds: DataSource;
  private readonly registry: RegistryClient;
  private readonly holderId: string;
  private readonly pollIntervalMs: number;
  private readonly evmExecutor: EvmSweepExecutor | undefined;

  private lease: SweeperLease | null = null;
  private stopped = false;
  private loopTimer: ReturnType<typeof setInterval> | undefined;
  private leaseTimer: ReturnType<typeof setInterval> | undefined;
  private runningPass = false;

  constructor(options: SweeperWorkerOptions) {
    this.network = options.network;
    this.ds = options.dataSource;
    this.registry = options.registry;
    this.holderId = options.holderId;
    this.pollIntervalMs = options.pollIntervalMs ?? 5_000;

    if (options.evmConfig !== undefined) {
      this.evmExecutor = new EvmSweepExecutor({
        dataSource: options.dataSource,
        pool: options.pool,
        registry: options.registry,
        signingService: options.signingService,
        config: options.evmConfig,
        ...(options.priceReader !== undefined ? { priceReader: options.priceReader } : {}),
      });
    }
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.leaseTimer = setInterval(() => {
      void acquireOrRenewSweeperLease(this.ds, this.network, this.holderId).then((l) => {
        this.lease = l;
      });
    }, 10_000);
    this.leaseTimer.unref();

    this.loopTimer = setInterval(() => {
      void this.runPassOnce();
    }, this.pollIntervalMs);
    this.loopTimer.unref();

    await this.runPassOnce();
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
      const lease = await acquireOrRenewSweeperLease(this.ds, this.network, this.holderId);
      this.lease = lease;
      if (lease === null) {
        return { swept: 0, included: 0, bumped: 0 };
      }

      if (this.evmExecutor !== undefined) {
        const tracked = await this.evmExecutor.trackBroadcastTransactions();
        const candidates = await selectSweepCandidates(this.ds, this.registry, this.network, 50);
        const executed = await this.evmExecutor.executeCandidates(candidates);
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
    if (this.lease !== null) {
      await releaseSweeperLease(this.ds, this.lease);
      this.lease = null;
    }
  }
}
