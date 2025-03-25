import { HttpService } from '@nestjs/axios';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { firstValueFrom } from 'rxjs';
import { DataSource } from 'typeorm';

import { BlockchainTransaction, Channel, WebhookRecord } from '../../models';
import { TaskQueue } from '../constants';
import { GetChannelService, encode } from '../../channels';
import { Wallet } from 'ethers';
import { ConfigService } from '@nestjs/config';
import { stringify } from 'safe-stable-stringify';

@Processor(TaskQueue.WebhookTransaction, {
  concurrency: 5,
  limiter: {
    max: 10,
    duration: 1000,
  },
})
export class WebhookTransactionTask extends WorkerHost {
  private readonly logger = new Logger(WebhookTransactionTask.name);

  constructor(
    private readonly configService: ConfigService,
    private readonly dataSource: DataSource,
    private readonly httpService: HttpService,
    private readonly channelService: GetChannelService
  ) {
    super();
  }

  async process(job: Job): Promise<any> {
    this.logger.log(`start ${job.id} payload: ${JSON.stringify(job.data)}`);
    const mnemonic = this.configService.getOrThrow('MNEMONIC_PHRASE');

    const data = await this.getChannel(job.data.id);
    if (!data) {
      this.logger.warn(
        `${job.id} there is no linked webhook for transaction ${JSON.stringify(
          data
        )}`
      );
      return;
    }

    const url = data.webhookUrl!;

    const stringData = stringify(data); // make sure it sorted for deterministic stringify
    const payload = JSON.parse(stringData);
    this.logger.log(`trigger webhook ${url}: ${stringData}`);

    const wallet = Wallet.fromPhrase(mnemonic);
    const { status: responseStatus, data: responseData } = await firstValueFrom(
      this.httpService.post(url, payload, {
        headers: {
          'x-signature': wallet.signMessageSync(stringData),
        },
      })
    );

    await this.dataSource.manager.save(WebhookRecord, {
      referenceId: job.data.id,
      url,
      requestData: JSON.stringify(data),
      responseStatus: responseStatus,
      responseData: JSON.stringify(responseData),
    });

    this.logger.log(`completing ${job.id}`);
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job, error: Error) {
    this.logger.error(`${job.id} error: ${error}`);
  }

  private async getChannel(transactionId: string) {
    const channel = await this.dataSource.manager
      .createQueryBuilder(Channel, 'channel')
      .innerJoin(
        BlockchainTransaction,
        'transaction',
        'channel.chainId = transaction.chainId AND channel.contractAddress = transaction.to'
      )
      .where('transaction.id = :transactionId', { transactionId })
      .andWhere("channel.metadata->>'webhookUrl' IS NOT NULL")
      .getOne();

    if (!channel) {
      return channel;
    }

    const id = encode(channel);

    return await this.channelService.get(id);
  }
}
