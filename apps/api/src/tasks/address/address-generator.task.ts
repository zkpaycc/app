import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Repository } from 'typeorm';
import { computeAddressOnChain, decode } from '@zkpay/core';
import { Job } from 'bullmq';

import { TaskQueue } from '../constants';
import { InjectRepository } from '@nestjs/typeorm';
import { Channel } from '../../models';

@Processor(TaskQueue.ChannelAddress)
export class ChannelAddressGeneratorTask extends WorkerHost {
  private readonly logger = new Logger(ChannelAddressGeneratorTask.name);

  constructor(
    @InjectRepository(Channel)
    private repository: Repository<Channel>
  ) {
    super();
  }

  async process(job: Job): Promise<any> {
    this.logger.log(`start ${job.id} payload: ${JSON.stringify(job.data)}`);

    const id: string = job.data.id;
    const { chainId, target, salt } = decode(id);

    const contractAddress = await computeAddressOnChain(id);
    await this.repository.update(
      { id: Number(salt), chainId, targetAddress: target },
      { contractAddress }
    );

    this.logger.log(`completing ${job.id}`);
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job, error: Error) {
    this.logger.error(`${job.id} error: ${error}`);
  }
}
