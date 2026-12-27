import { randomUUID } from 'node:crypto';
import { repeat, type StructuredLogger } from '@app/domain';
import { FlowProducer, Queue, UnrecoverableError, Worker, type Job } from 'bullmq';
import type { Redis } from 'ioredis';
import type { BalanceKey } from './adapter.js';
import type { SweepEconomics } from './economics.js';
import { errorMessageOf } from './error-policy.js';
import {
  UnrecoverableBatchError,
  type BatchExecutionResult,
  type CanSign,
  type SweepEngine,
} from './sweep-engine.js';
import type { SweepLease } from './sweep-lease.js';
import type { SweepStore } from './sweep-store.js';

const RENEW_LEASE_EVERY_MS = 10_000;
const BATCH_LOCK_DURATION_MS = 60_000;
const BATCH_STALLED_INTERVAL_MS = 30_000;
const DEFAULT_BATCH_MAX_ATTEMPTS = 5;
const DEFAULT_BATCH_RETRY_DELAY_MS = 10_000;
const FAILED_JOBS_KEPT = 100;

interface SerializedKey {
  readonly digestHex: string;
  readonly asset: string;
}

interface TickJobData {
  readonly network: string;
}

interface RunParentData {
  readonly network: string;
  readonly runId: string;
  readonly batchCount: number;
}

interface BatchChildData {
  readonly network: string;
  readonly runId: string;
  readonly batchIndex: number;
  readonly keys: readonly SerializedKey[];
}

export interface RunSummary {
  readonly runId: string;
  readonly batchCount: number;
  readonly completedBatches: number;
  readonly failedBatches: number;
}

export interface NetworkSweeperOptions {
  readonly network: string;
  readonly redis: Redis;
  readonly store: SweepStore;
  readonly economics: SweepEconomics;
  readonly lease: SweepLease;
  readonly engine: SweepEngine;
  readonly anchors: readonly Buffer[];
  readonly pollMs: number;
  readonly maxBatchAttempts?: number | undefined;
  readonly batchRetryDelayMs?: number | undefined;
  readonly logger: StructuredLogger;
}

/**
 * Per-network sweeper backed by BullMQ Parent/Child (`FlowProducer`):
 * - Repeatable `tick` scheduler (default 5 minutes) plans batches from Postgres.
 * - Parent `run` job tracks all child batch jobs (`ignoreDependencyOnFailure: true`) and
 *   immediately triggers a follow-up tick when a busy backlog remains in Postgres.
 * - Child `batch` jobs execute on a dedicated per-network worker whose concurrency comes from
 *   `adapter.capabilities.workerConcurrency` (1 for EVM sequential nonces; 8 for Solana/Sui),
 *   retrying up to `maxBatchAttempts` (5) times before giving up cleanly so a failing batch
 *   can never block subsequent batches.
 */
export class NetworkSweeper {
  readonly runsQueueName: string;
  readonly batchesQueueName: string;

  private readonly stopping = new AbortController();
  private readonly maxBatchAttempts: number;
  private readonly batchRetryDelayMs: number;
  private readonly runsQueue: Queue<TickJobData | RunParentData>;
  private readonly batchesQueue: Queue<BatchChildData, BatchExecutionResult>;
  private readonly flowProducer: FlowProducer;
  private runsWorker: Worker<TickJobData | RunParentData> | undefined;
  private batchesWorker: Worker<BatchChildData, BatchExecutionResult> | undefined;
  private runsRedis: Redis | undefined;
  private batchesRedis: Redis | undefined;
  private leaseLoop: Promise<void> = Promise.resolve();
  private started = false;

  constructor(private readonly options: NetworkSweeperOptions) {
    const slug = options.network.replaceAll(':', '-');
    this.runsQueueName = `zkpay-sweep-runs-${slug}`;
    this.batchesQueueName = `zkpay-sweep-batches-${slug}`;
    this.maxBatchAttempts = options.maxBatchAttempts ?? DEFAULT_BATCH_MAX_ATTEMPTS;
    this.batchRetryDelayMs = options.batchRetryDelayMs ?? DEFAULT_BATCH_RETRY_DELAY_MS;

    const queueOptions = { connection: options.redis, skipVersionCheck: true };
    this.runsQueue = new Queue(this.runsQueueName, queueOptions);
    this.batchesQueue = new Queue(this.batchesQueueName, queueOptions);
    this.flowProducer = new FlowProducer(queueOptions);

    const onQueueError = (error: Error): void => {
      this.options.logger.warn('sweeper_queue_error', { network: this.options.network, error });
    };
    this.runsQueue.on('error', onQueueError);
    this.batchesQueue.on('error', onQueueError);
  }

  /** Starts Valkey lease renewal, BullMQ workers, and the repeatable 5-minute scheduler. */
  start(): void {
    if (this.started) return;
    this.started = true;
    const { redis, pollMs, logger, network } = this.options;
    const concurrency = this.options.engine.capabilities.workerConcurrency;

    this.runsRedis = redis.duplicate({ maxRetriesPerRequest: null });
    this.batchesRedis = redis.duplicate({ maxRetriesPerRequest: null });

    this.runsWorker = new Worker<TickJobData | RunParentData>(
      this.runsQueueName,
      (job) => this.handleRunQueueJob(job),
      {
        connection: this.runsRedis,
        concurrency: 1,
        lockDuration: BATCH_LOCK_DURATION_MS,
        stalledInterval: BATCH_STALLED_INTERVAL_MS,
        skipVersionCheck: true,
      },
    );

    this.batchesWorker = new Worker<BatchChildData, BatchExecutionResult>(
      this.batchesQueueName,
      (job) => this.handleBatchJob(job),
      {
        connection: this.batchesRedis,
        concurrency,
        lockDuration: BATCH_LOCK_DURATION_MS,
        stalledInterval: BATCH_STALLED_INTERVAL_MS,
        skipVersionCheck: true,
      },
    );

    this.runsWorker.on('error', (error) => {
      logger.warn('sweeper_runs_worker_error', { network, error });
    });
    this.batchesWorker.on('error', (error) => {
      logger.warn('sweeper_batches_worker_error', { network, error });
    });
    this.batchesWorker.on('failed', (job, error) => {
      if (job === undefined) return;
      logger.warn('sweep_batch_failed', {
        network,
        run_id: job.data.runId,
        batch_index: job.data.batchIndex,
        attempt: job.attemptsMade,
        error,
      });
      const exhausted =
        job.attemptsMade >= (job.opts.attempts ?? this.maxBatchAttempts) ||
        error instanceof UnrecoverableError;
      if (exhausted) {
        void this.options.engine
          .handleBatchExhausted(deserializeKeys(job.data.keys), error)
          .catch((recordError: unknown) => {
            logger.warn('sweeper_batch_exhausted_record_failed', { network, error: recordError });
          });
      }
    });

    this.leaseLoop = this.keepLease();
    void this.runsQueue
      .upsertJobScheduler(
        'sweep-tick',
        { every: pollMs },
        {
          name: 'tick',
          data: { network },
          opts: { removeOnComplete: true, removeOnFail: FAILED_JOBS_KEPT },
        },
      )
      .then(() => this.triggerTick())
      .catch((error: unknown) => {
        logger.warn('sweeper_scheduler_register_failed', { network, error });
      });
  }

  /** Stops workers gracefully, closes BullMQ queues, and releases the Valkey lease. */
  async stop(): Promise<void> {
    this.stopping.abort();
    const forceCloseRuns = this.runsRedis !== undefined && this.runsRedis.status !== 'ready';
    const forceCloseBatches =
      this.batchesRedis !== undefined && this.batchesRedis.status !== 'ready';

    await Promise.allSettled([
      this.runsWorker?.close(forceCloseRuns),
      this.batchesWorker?.close(forceCloseBatches),
      this.leaseLoop,
    ]);
    this.runsRedis?.disconnect();
    this.batchesRedis?.disconnect();
    await Promise.allSettled([
      this.flowProducer.close(),
      this.runsQueue.close(),
      this.batchesQueue.close(),
    ]);
    await this.options.lease.release().catch(() => {});
  }

  /**
   * Triggers a single immediate scheduler tick through BullMQ (useful for tests and manual drains).
   */
  async triggerTick(jobId?: string): Promise<void> {
    await this.runsQueue.add(
      'tick',
      { network: this.options.network },
      {
        ...(jobId !== undefined && { jobId }),
        removeOnComplete: true,
        removeOnFail: FAILED_JOBS_KEPT,
      },
    );
  }

  /**
   * Deterministic single-pass execution without BullMQ polling delays (used by unit & fork tests).
   */
  async runPassOnce(): Promise<void> {
    if (!(await this.options.lease.renew())) return;
    await this.options.engine.runPassOnce(this.canSign);
  }

  /** Returns pending/active/delayed child batch job count (for observability & tests). */
  async countPendingBatches(): Promise<number> {
    return this.batchesQueue.getJobCountByTypes('wait', 'active', 'delayed');
  }

  private readonly canSign: CanSign = () =>
    !this.stopping.signal.aborted && this.options.lease.isHeld;

  private async handleRunQueueJob(job: Job<TickJobData | RunParentData>): Promise<unknown> {
    if (job.name === 'run') {
      return this.handleParentRunComplete(job as Job<RunParentData>);
    }
    return this.handleTick();
  }

  private async handleTick(): Promise<{ readonly runId?: string; readonly batchCount: number }> {
    const { lease, engine, network, logger } = this.options;
    if (!(await lease.renew())) return { batchCount: 0 };

    // Do not overlap runs while a previous run's child batches are still draining
    const pendingBatches = await this.countPendingBatches();
    if (pendingBatches > 0) {
      return { batchCount: 0 };
    }

    const planned = await engine.planRun(this.canSign);
    if (planned.batches.length === 0) return { batchCount: 0 };

    const runId = randomUUID();
    await this.flowProducer.add({
      name: 'run',
      queueName: this.runsQueueName,
      data: { network, runId, batchCount: planned.batches.length },
      opts: {
        removeOnComplete: true,
        removeOnFail: FAILED_JOBS_KEPT,
      },
      children: planned.batches.map((keys, batchIndex) => ({
        name: 'batch',
        queueName: this.batchesQueueName,
        data: {
          network,
          runId,
          batchIndex,
          keys: serializeKeys(keys),
        },
        opts: {
          attempts: this.maxBatchAttempts,
          backoff: { type: 'exponential', delay: this.batchRetryDelayMs },
          ignoreDependencyOnFailure: true,
          removeOnComplete: true,
          removeOnFail: { count: FAILED_JOBS_KEPT },
        },
      })),
    });

    logger.info('sweep_run_scheduled', {
      network,
      run_id: runId,
      batches: planned.batches.length,
    });
    return { runId, batchCount: planned.batches.length };
  }

  private async handleBatchJob(
    job: Job<BatchChildData, BatchExecutionResult>,
  ): Promise<BatchExecutionResult> {
    const { lease, engine } = this.options;
    if (!lease.isHeld && !(await lease.renew())) {
      return { status: 'skipped' };
    }
    try {
      return await engine.executeBatch(deserializeKeys(job.data.keys), this.canSign, {
        followToTerminal: true,
        signal: this.stopping.signal,
      });
    } catch (error) {
      if (error instanceof UnrecoverableBatchError) {
        throw new UnrecoverableError(errorMessageOf(error));
      }
      throw error;
    }
  }

  private async handleParentRunComplete(job: Job<RunParentData>): Promise<RunSummary> {
    const { network, runId, batchCount } = job.data;
    const { store, economics, anchors, logger } = this.options;
    const [childrenValues, ignoredFailures] = await Promise.all([
      job.getChildrenValues<BatchExecutionResult>(),
      job.getIgnoredChildrenFailures(),
    ]);
    const completedBatches = Object.keys(childrenValues).length;
    const failedBatches = Object.keys(ignoredFailures).length;
    const summary: RunSummary = { runId, batchCount, completedBatches, failedBatches };

    logger.info('sweep_run_completed', {
      network,
      run_id: runId,
      batches: batchCount,
      completed_batches: completedBatches,
      failed_batches: failedBatches,
    });

    // If a busy backlog still has due balances in Postgres, trigger the next tick immediately
    if (!this.stopping.signal.aborted && (await this.options.lease.renew())) {
      const thresholds = await economics.readThresholds();
      if (await store.hasMoreDue(thresholds, anchors)) {
        await this.triggerTick(`drain-${runId}`);
      }
    }
    return summary;
  }

  /** Keeps the Valkey lease alive while long batches or runs execute. */
  private keepLease(): Promise<void> {
    const { network, lease, logger } = this.options;
    return repeat(() => lease.renew(), {
      everyMs: RENEW_LEASE_EVERY_MS,
      longestWaitMs: RENEW_LEASE_EVERY_MS,
      signal: this.stopping.signal,
      onError: (error) => {
        logger.warn('sweep_lease_not_renewed', { network, error });
      },
    });
  }
}

function serializeKeys(keys: readonly BalanceKey[]): SerializedKey[] {
  return keys.map(({ digest, asset }) => ({ digestHex: digest.toString('hex'), asset }));
}

function deserializeKeys(keys: readonly SerializedKey[]): BalanceKey[] {
  return keys.map(({ digestHex, asset }) => ({ digest: Buffer.from(digestHex, 'hex'), asset }));
}
