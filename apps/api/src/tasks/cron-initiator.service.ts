import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Queue } from 'bullmq';

import {
  TaskQueue,
  defaultJobOptions,
  settlementJobOptions,
} from './constants';
import { config } from '@zkpay/core';

@Injectable()
export class CronInitiatorService implements OnApplicationBootstrap {
  private readonly logger = new Logger(CronInitiatorService.name);

  constructor(
    @InjectQueue(TaskQueue.LatestBlockProcessor)
    private readonly latestBlockProcessor: Queue,
    @InjectQueue(TaskQueue.AutoSettlement)
    private readonly settlementQueue: Queue
  ) {}

  // app's lifecycle: will be called on application bootstrap.
  async onApplicationBootstrap() {
    await this.initBusinessCrons();
  }

  // app's scheduler: this is application level scheduler (per nestjs instance)
  // Its main purpose is to ensure that Bull's scheduler exists (due to our Redis's memory configuration, which might discard data under certain situations).
  @Cron(CronExpression.EVERY_5_MINUTES)
  async handleAppCron() {
    await this.initBusinessCrons();
  }

  private async initBusinessCrons() {
    await this.initLatestBlockProcessorCron();
    await this.initAutoSettlementCron();
  }

  private async initLatestBlockProcessorCron() {
    this.logger.log('[initLatestBlockProcessorCron] running ...');

    for (const chain of config.chains) {
      await this.latestBlockProcessor.upsertJobScheduler(
        `latest-block-${chain.chainId}-processor-cron`,
        {
          every: 10_000, // 10s
        },
        {
          data: { chainId: chain.chainId },
          opts: defaultJobOptions,
        }
      );
    }

    this.logger.log('[initLatestBlockProcessorCron] End!');
  }

  private async initAutoSettlementCron() {
    this.logger.log('[initAutoSettlementCron] running ...');

    await this.settlementQueue.upsertJobScheduler(
      `auto-settlement-cron`,
      {
        every: 60_000, // 60s
      },
      {
        opts: settlementJobOptions,
      }
    );

    this.logger.log('[initAutoSettlementCron] End!');
  }
}
