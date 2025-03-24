import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Queue } from 'bullmq';

import { TaskQueue, defaultJobOptions } from './constants';
import { config } from '@zkpay/core';

@Injectable()
export class CronInitiatorService implements OnApplicationBootstrap {
  private readonly logger = new Logger(CronInitiatorService.name);

  constructor(
    @InjectQueue(TaskQueue.LatestBlockProcessor)
    private readonly latestBlockProcessor: Queue
  ) {}

  // app's lifecycle: will be called on application bootstrap.
  async onApplicationBootstrap() {
    await this.initBusinessCrons();
  }

  // app's scheduler: this is application level scheduler (per nestjs instance)
  // Its main purpose is to ensure that Bull's scheduler exists (due to our Redis's memory configuration, which might discard data under certain situations).
  @Cron(CronExpression.EVERY_6_HOURS)
  async handleAppCron() {
    await this.initBusinessCrons();
  }

  private async initBusinessCrons() {
    await this.initCronFetchingBlockNumber();
  }

  private async initCronFetchingBlockNumber() {
    this.logger.log('[initCronFetchingBlockNumber] running ...');

    for (const chain of config.chains) {
      await this.latestBlockProcessor.upsertJobScheduler(
        `cron-${chain.chainId}-process-latest-block`,
        {
          pattern: '*/1 * * * *',
        },
        {
          data: { chainId: chain.chainId },
          opts: defaultJobOptions,
        }
      );
    }

    this.logger.log('[initCronFetchingBlockNumber] End!');
  }
}
