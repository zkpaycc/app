import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Queue } from 'bullmq';
import { evmConfig } from '@zkpay/core';
import {
  TaskQueue,
  defaultJobOptions,
  settlementJobOptions,
} from './constants';
import { RedisMutex } from '../services/mutex';

@Injectable()
export class CronInitiatorService implements OnApplicationBootstrap {
  private readonly logger = new Logger(CronInitiatorService.name);
  private readonly mutexKey = 'cron-initiator-lock';

  constructor(
    @InjectQueue(TaskQueue.LatestBlockProcessor)
    private readonly latestBlockProcessor: Queue,
    @InjectQueue(TaskQueue.AutoSettlement)
    private readonly settlementQueue: Queue,
    private readonly redisMutex: RedisMutex
  ) {}

  async onApplicationBootstrap() {
    await this.safeInitCrons();
  }

  @Cron(CronExpression.EVERY_5_MINUTES)
  async handleAppCron() {
    await this.safeInitCrons();
  }

  private async safeInitCrons() {
    const release = await this.acquireLockWithRetry();

    try {
      await this.initBusinessCrons();
      await release();
      this.logger.log('Cron jobs verified/recreated');
    } catch (error) {
      this.logger.error(`Failed to init crons: ${(error as any)?.message}`);
    }
  }

  private async acquireLockWithRetry() {
    try {
      return await this.redisMutex.acquire(this.mutexKey, {
        lockTimeoutMs: 30_000, // Auto-release after 30s
        acquireTimeoutMs: 5_000, // Max 5s to acquire
        retryDelayMs: 500,
      });
    } catch (error) {
      this.logger.warn(
        `Lock acquisition failed (another instance is active?): ${
          (error as any)?.message
        }`
      );
      // eslint-disable-next-line @typescript-eslint/no-empty-function
      return async () => {}; // No-op fallback
    }
  }

  private async initBusinessCrons() {
    await Promise.allSettled([
      this.initLatestBlockProcessorCron(),
      this.initAutoSettlementCron(),
    ]);
  }

  private async initLatestBlockProcessorCron() {
    for (const chain of evmConfig.chains) {
      await this.latestBlockProcessor.upsertJobScheduler(
        `latest-block-${chain.chainId}-processor-cron`,
        { every: 10_000 },
        { data: { chainId: chain.chainId }, opts: defaultJobOptions }
      );
    }
  }

  private async initAutoSettlementCron() {
    await this.settlementQueue.upsertJobScheduler(
      'auto-settlement-cron',
      { every: 60_000 },
      { opts: settlementJobOptions }
    );
  }
}
