import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { DataSource } from 'typeorm';

import {
  BlockchainTransaction,
  Channel,
  SettlementCheckpoint,
} from '../../models';
import { TaskQueue } from '../constants';
import { encode, GetChannelService } from '../../channels';
import { ChannelPaymentStatus } from '@zkpay/core';
import { VaultFactory } from './vault.factory';

@Processor(TaskQueue.AutoSettlement)
export class SettlementTask extends WorkerHost {
  private readonly logger = new Logger(SettlementTask.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly channelService: GetChannelService,
    private readonly factory: VaultFactory
  ) {
    super();
  }

  async process(job: Job): Promise<any> {
    this.logger.log(`start ${job.id}`);

    const newCheckPoint = new Date();
    const lastCheckPoint = await this.getLastCheckPoint();

    const channels = await this.getChannelsByCheckpoint(
      lastCheckPoint,
      newCheckPoint
    );

    if (channels.length <= 0) {
      this.logger.log(
        `There is no new activity at checkpoint ${newCheckPoint} skipping...`
      );
      return;
    }

    await this.createNewCheckPoint(newCheckPoint);
    await this.settle(channels);

    this.logger.log(`completing ${job.id}`);
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job, error: Error) {
    this.logger.error(`${job.id} error: ${error}`);
  }

  private async getLastCheckPoint() {
    return this.dataSource.manager
      .createQueryBuilder(SettlementCheckpoint, 'checkpoint')
      .orderBy('checkpoint.timestamp', 'DESC')
      .getOne()
      .then((c) => c?.timestamp);
  }

  private createNewCheckPoint(checkpoint: Date) {
    return this.dataSource.manager.save(SettlementCheckpoint, {
      timestamp: checkpoint,
    });
  }

  async getChannelsByCheckpoint(
    lastCheckPoint: Date | undefined,
    newCheckPoint: Date
  ): Promise<Channel[]> {
    const queryBuilder = this.dataSource.manager
      .createQueryBuilder(Channel, 'channel')
      .distinct(true) // Ensure unique channels
      .innerJoin(
        BlockchainTransaction,
        'transaction',
        'channel.chainId = transaction.chainId AND channel.contractAddress = transaction.to'
      );

    if (lastCheckPoint) {
      queryBuilder.where(
        'transaction.createdAt >= :lastCheckPoint AND transaction.createdAt < :newCheckPoint',
        {
          lastCheckPoint,
          newCheckPoint,
        }
      );
    } else {
      queryBuilder.where('transaction.createdAt < :newCheckPoint', {
        newCheckPoint,
      });
    }

    return queryBuilder.getMany();
  }

  async settle(channels: Channel[]) {
    for (const channel of channels) {
      try {
        await this.settleForChannel(channel);
        this.logger.log(`Settled ${channel.id}`);
      } catch (error) {
        // NOTE: simply ignore on failure to prevent burning gas fee
        // manual process required for this case later.
        this.logger.error(
          `Settlement failed ${channel.id}: `,
          (error as any).message
        );
      }
    }
  }

  async settleForChannel(channel: Channel) {
    const id = encode(channel);
    const { status } = await this.channelService.get(id);

    if (status != ChannelPaymentStatus.Received) {
      throw new Error(`Channel ${channel.id} is not ready for settlement!`);
    }

    const tokenAddress = channel.getTokenAddress();
    const tokens = tokenAddress ? [tokenAddress] : [];
    await this.factory.issue(channel.chainId).collect(id, tokens);
  }
}
