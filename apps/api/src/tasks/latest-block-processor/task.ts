import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { DataSource } from 'typeorm';

import { Block, BlockStatus } from '../../models';
import { processBlockJobOptions, TaskQueue } from '../constants';
import { ChainConfig, getChainConfig } from '@zkpay/core';
import { ChainQueue } from './chain.queue';
import { EVMProviderFactory } from '../../services/transaction-parser';

export const latestBlockGap = 0;
export const blocksToProcessAtOnce = 300;

@Processor(TaskQueue.LatestBlockProcessor, {
  concurrency: 1, // only one job at a time to avoid race condition on the same network
})
export class LatestBlockProcessor extends WorkerHost {
  private readonly logger = new Logger(LatestBlockProcessor.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly chainQueue: ChainQueue,
    private readonly factory: EVMProviderFactory
  ) {
    super();
  }

  async process(job: Job): Promise<any> {
    this.logger.log(`start ${job.id} payload: ${JSON.stringify(job.data)}`);

    const chainId: number = job.data.chainId;
    const config = getChainConfig(chainId);
    if (!config) {
      this.logger.warn(`${chainId} is not supported, skip`);
      return;
    }

    const blocksToProcess = await this.listOfBlocksToProcess(config);

    await this.startProcessingBlocks(config, blocksToProcess);

    this.logger.log(`completing ${job.id}`);
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job, error: Error) {
    this.logger.error(`${job.id} error: ${error}`);
  }

  private async lastRecordedBLock(
    chain: ChainConfig
  ): Promise<number | undefined> {
    return this.dataSource.manager
      .findOne(Block, {
        where: {
          chainId: chain.chainId,
        },
        order: { number: 'DESC' },
      })
      .then((block) => block?.number);
  }

  private async listOfBlocksToProcess(chain: ChainConfig): Promise<number[]> {
    const recordedBlock = await this.lastRecordedBLock(chain);
    let networkBlock = await this.factory.issue(chain.chainId).getBlockNumber();

    networkBlock -= latestBlockGap;

    if (!recordedBlock) {
      return [networkBlock];
    }

    if (networkBlock <= recordedBlock) {
      return [];
    }

    const startBlock = recordedBlock + 1;
    const endBlock =
      networkBlock - startBlock > blocksToProcessAtOnce
        ? startBlock + blocksToProcessAtOnce
        : networkBlock;

    this.logger.log(
      `Blocks to process on ${chain.chainId}: start ${startBlock} end ${endBlock}`
    );

    return [...Array(endBlock - startBlock + 1).keys()].map(
      (x) => x + startBlock
    );
  }

  private async startProcessingBlocks(
    chain: ChainConfig,
    blocks: number[]
  ): Promise<void> {
    if (blocks.length <= 0) return;

    await this.dataSource.manager
      .createQueryBuilder()
      .insert()
      .into(Block)
      .values(
        blocks.map((number) => ({
          number,
          status: BlockStatus.Pending,
          attempt: 0,
          chainId: chain.chainId,
        }))
      )
      .orIgnore('number')
      .execute();

    await this.chainQueue.getQueue(chain.chainId).addBulk(
      blocks.map((block) => ({
        name: block.toString(),
        data: { chainId: chain.chainId, block: block },
        opts: processBlockJobOptions,
      }))
    );
  }
}
