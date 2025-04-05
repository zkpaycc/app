import { HttpService } from '@nestjs/axios';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { firstValueFrom } from 'rxjs';
import { DataSource } from 'typeorm';

import { BlockchainTransaction, Channel, WebhookRecord } from '../../models';
import { TaskQueue } from '../constants';
import { encode } from '../../api/channels';
import { GetChannelService } from '../../services';
import { stringify } from 'safe-stable-stringify';
import { OperationWalletService } from '../../services/operation-wallet';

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
    private readonly dataSource: DataSource,
    private readonly httpService: HttpService,
    private readonly walletService: OperationWalletService,
    private readonly channelService: GetChannelService
  ) {
    super();
  }

  async process(job: Job): Promise<any> {
    this.logger.log(`start ${job.id} payload: ${JSON.stringify(job.data)}`);

    const data = await this.getChannel(job.data.id);
    if (!data) {
      return;
    }

    const url = data.webhookUrl!;

    const stringData = stringify(data); // make sure it sorted for deterministic stringify
    const payload = JSON.parse(stringData);
    this.logger.log(`trigger webhook ${url}: ${stringData}`);

    const { status: responseStatus, data: responseData } = await firstValueFrom(
      this.httpService.post(url, payload, {
        headers: {
          'x-signature': await this.walletService.signMessage(stringData),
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
      .getOne();

    if (!channel) {
      this.logger.warn(`Channel not found: ${transactionId}`);
      return null;
    }

    if (!channel.getWebhookUrl()) {
      this.logger.warn(
        `Channel does not have webhook config: ${JSON.stringify(
          channel.metadata
        )}`
      );
      return null;
    }

    const id = encode(channel);

    return await this.channelService.findById(id);
  }
}
