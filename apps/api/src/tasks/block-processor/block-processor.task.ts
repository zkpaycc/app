import { OnWorkerEvent, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { DataSource } from 'typeorm';

import { Block, BlockStatus } from '../../models';
import { BlockProcessorService } from '../../services/block-processor';

export class BlockProcessorTask extends WorkerHost {
  private readonly logger = new Logger(BlockProcessorTask.name);

  constructor(
    protected readonly dataSource: DataSource,
    protected readonly processor: BlockProcessorService
  ) {
    super();
  }

  async process(job: Job): Promise<any> {
    this.logger.log(`start ${job.id} payload: ${JSON.stringify(job.data)}`);

    const { chainId, block } = job.data;
    if (!chainId || !block) {
      this.logger.warn(`${job.id}: invalid payload`);
      return;
    }

    await this.processor.process({ chainId, block });

    this.logger.log(`completing ${job.id}`);
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job, error: Error) {
    await this.dataSource.manager.update(
      Block,
      { chainId: job.data.chainId, number: job.data.block },
      { status: BlockStatus.NotAvailable, attempt: () => 'attempt + 1' }
    );

    this.logger.error(`${job.id} error: ${error}`);
  }
}
