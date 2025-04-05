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
import { encode } from '../../api/channels';
import { GetChannelService } from '../../services';
import { ChannelPaymentStatus } from '@zkpay/core';
import { VaultFactory } from './vault.factory';
import { groupBy } from 'lodash';
import { ConfigService } from '@nestjs/config';

const defaultBatchSize = 20;

@Processor(TaskQueue.AutoSettlement)
export class SettlementTask extends WorkerHost {
  private readonly logger = new Logger(SettlementTask.name);

  constructor(
    private readonly configService: ConfigService,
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

  private async getChannelsByCheckpoint(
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

  private async settle(channels: Channel[]) {
    const channelsByChainId = groupBy(channels, 'chainId');
    for (const chainId in channelsByChainId) {
      const channelsInGroup = channelsByChainId[chainId].map(this.normalize);
      const channelsToProcess = await this.filterForValidChannels(
        channelsInGroup
      );

      try {
        if (channelsToProcess.length == 0) {
          continue;
        } else if (channelsToProcess.length == 1) {
          await this.settleForChannel(channelsToProcess[0]);
          this.logger.log(`Settled ${JSON.stringify(channelsToProcess)}`);
        } else {
          await this.settleForChannels(channelsToProcess);
          this.logger.log(`Settled ${JSON.stringify(channelsToProcess)}`);
        }
      } catch (error) {
        // NOTE: simply ignore on failure to prevent burning gas fee
        // manual process required for this case later.
        this.logger.error(
          `Settlement failed ${JSON.stringify(channelsToProcess)}: `,
          (error as any).message
        );
      }
    }
  }

  private async settleForChannel(
    channel: Channel & { channelPaymentId: string }
  ) {
    const tokenAddress = channel.getTokenAddress();
    const tokens = tokenAddress ? [tokenAddress] : [];
    await this.factory
      .issue(channel.chainId)
      .sweep({ id: channel.channelPaymentId, tokens });
  }

  private async settleForChannels(
    channels: (Channel & { channelPaymentId: string })[]
  ) {
    const batchSize =
      this.configService.get('SETTLEMENT_BATCH_SIZE') || defaultBatchSize;

    // Process channels in batches
    for (let i = 0; i < channels.length; i += batchSize) {
      const batch = channels.slice(i, i + batchSize);

      const chainId = channels[0].chainId;
      const vault = this.factory.issue(chainId);
      await vault.batchSweep(
        batch.map((c) => {
          const tokenAddress = c.getTokenAddress();
          const tokens = tokenAddress ? [tokenAddress] : [];
          return { id: c.channelPaymentId, tokens };
        }),
        true
      );
    }
  }

  private async isValidToProcess(id: string) {
    const { status } = await this.channelService.findById(id);

    return status == ChannelPaymentStatus.Received;
  }

  private async filterForValidChannels(
    channels: (Channel & { channelPaymentId: string })[]
  ) {
    const channelsToProcess = [];
    for (const channel of channels) {
      const valid = await this.isValidToProcess(channel.channelPaymentId);
      if (valid) {
        channelsToProcess.push(channel);
      } else {
        this.logger.warn(
          `Channel ${channel.id} is not ready for settlement, skip!`
        );
      }
    }

    return channelsToProcess;
  }

  private normalize(channel: Channel): Channel & { channelPaymentId: string } {
    return { ...channel, channelPaymentId: encode(channel) };
  }
}
